import { useRef, useState } from 'react';
import { useAuth } from '../../context/AuthContext';
import { modal } from '../../components/Modal';

// Coach tool: load a block file (format in BLOCK-IMPORT.md). With a clientId
// it loads a whole training block for that client. Without one it loads a
// plain program into the library, as a draft. Picking a file only checks it.
// Nothing is written until the coach presses Import and confirms.
const MAX_FILE_BYTES = 4.5 * 1024 * 1024;

const SUMMARY_ROWS = [
  ['weeks', 'Weeks'],
  ['phases', 'Phases'],
  ['workouts', 'Workouts'],
  ['workout_exercises', 'Exercise rows'],
  ['exercises_with_target_weight', 'Rows with a target weight'],
  ['exercises_without_video', 'Exercises with no video'],
];
const CLIENT_ROWS = [
  ['schedule_rows', 'Weekly schedule rows'],
  ['scans', 'Scans'],
  ['bloods', 'Blood tests'],
  ['supplements', 'Supplements'],
  ['tests', 'Tests'],
];

export default function BlockImportPanel({ clientId, clientName, onImported }) {
  const { token } = useAuth();
  const programMode = !clientId;
  const url = programMode ? '/api/content/programs/import' : `/api/coach/clients/${clientId}/blocks/import`;
  const rows = programMode ? SUMMARY_ROWS : [...SUMMARY_ROWS, ...CLIENT_ROWS];
  const fileRef = useRef(null);
  const [fileName, setFileName] = useState('');
  const [block, setBlock] = useState(null);
  const [report, setReport] = useState(null);
  const [problem, setProblem] = useState('');
  const [busy, setBusy] = useState('');
  const [replace, setReplace] = useState(false);
  const [done, setDone] = useState(null);

  const send = async (blockFile, { dryRun, replaceFlag }) => {
    const res = await fetch(url, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ block: blockFile, dry_run: dryRun, replace: replaceFlag }),
    });
    let data = null;
    try { data = await res.json(); } catch { /* not JSON */ }
    if (!data || !Array.isArray(data.errors)) {
      throw new Error(res.status === 413 ? 'The file is too big for the server.' : `The server could not check the file (HTTP ${res.status}).`);
    }
    return data;
  };

  const check = async (blockFile, replaceFlag) => {
    setBusy('check'); setProblem(''); setReport(null);
    try {
      setReport(await send(blockFile, { dryRun: true, replaceFlag }));
    } catch (err) {
      setProblem(err.message);
    } finally {
      setBusy('');
    }
  };

  const onPick = async (e) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    setDone(null); setReport(null); setBlock(null); setReplace(false); setProblem(''); setFileName(file.name);
    if (file.size > MAX_FILE_BYTES) { setProblem('That file is too big (over 4.5 MB).'); return; }
    let parsed;
    try {
      parsed = JSON.parse(await file.text());
    } catch {
      setProblem('That file is not valid JSON, so it cannot be read as a block file.');
      return;
    }
    setBlock(parsed);
    await check(parsed, false);
  };

  const toggleReplace = async (next) => {
    setReplace(next);
    if (block) await check(block, next);
  };

  const runImport = async () => {
    if (!block || !report?.ok) return;
    const s = report.summary;
    const ok = await modal.confirm(
      (programMode
        ? `Add "${s.title}" to your programs as a draft? ${s.workouts} workouts over ${s.weeks} weeks. Members cannot see it until you publish it.`
        : `Load "${s.title}" for ${clientName || 'this client'}? ${s.workouts} workouts, ${s.start_date} to ${s.end_date}.`)
      + (s.replaces_earlier_load ? ' This replaces the earlier load.' : '')
      + ' A backup of the database is taken first.',
    );
    if (!ok) return;
    setBusy('import'); setProblem('');
    try {
      const result = await send(block, { dryRun: false, replaceFlag: replace });
      if (result.ok && result.written) {
        setDone(result); setReport(null); setBlock(null); setFileName(''); setReplace(false);
        if (onImported) onImported(result);
      } else {
        setReport(result);
      }
    } catch (err) {
      setProblem(`${err.message} Nothing was written.`);
    } finally {
      setBusy('');
    }
  };

  const s = report?.summary;
  const box = { background: 'var(--bg-card)', borderRadius: 12, padding: 16 };
  const small = { fontSize: 12, color: 'var(--text-secondary)', margin: 0 };
  const btn = (primary, disabled) => ({
    padding: '9px 16px', borderRadius: 10, border: primary ? 'none' : '1px solid var(--divider)',
    background: primary ? 'var(--accent)' : 'transparent', color: primary ? '#fff' : 'var(--text-primary)',
    fontSize: 13, fontWeight: 700, cursor: disabled ? 'default' : 'pointer', opacity: disabled ? 0.5 : 1,
  });

  return (
    <div style={box}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
        <div>
          <h3 style={{ fontSize: 15, fontWeight: 700, margin: 0 }}>{programMode ? 'Import a program' : 'Import a training block'}</h3>
          <p style={{ ...small, marginTop: 4 }}>
            {programMode
              ? 'Loads a whole program (phases, workouts, exercises) from a block file. It is added as a draft, with no client and no dates.'
              : 'Loads a full block (phases, workouts, schedule, supplements, tests) from a block file.'}
            {' '}Choosing a file only checks it. Workouts stay editable in the workout builder afterwards.
          </p>
        </div>
        <div>
          <input ref={fileRef} type="file" accept=".json,application/json" onChange={onPick} style={{ display: 'none' }} />
          <button type="button" onClick={() => fileRef.current?.click()} disabled={!!busy} style={btn(false, !!busy)}>
            {fileName ? 'Choose another file' : 'Choose block file'}
          </button>
        </div>
      </div>

      {fileName && <p style={{ ...small, marginTop: 12 }}>File: <strong style={{ color: 'var(--text-primary)' }}>{fileName}</strong></p>}
      {busy === 'check' && <p style={{ ...small, marginTop: 12 }}>Checking the file...</p>}
      {problem && <p role="alert" style={{ fontSize: 13, color: 'var(--error)', marginTop: 12 }}>{problem}</p>}

      {done && (
        <div role="status" style={{ marginTop: 12, padding: 12, borderRadius: 10, border: '1px solid var(--accent-mint)' }}>
          <p style={{ fontSize: 13, fontWeight: 700, margin: 0 }}>
            {programMode ? `Added "${done.summary.title}" as a ${done.summary.status}` : `Loaded "${done.summary.title}" for ${done.summary.client}`}: {done.summary.workouts} workouts, {done.summary.workout_exercises} exercise rows.
          </p>
          <p style={{ ...small, marginTop: 4 }}>Backup taken before the load: {done.backup}</p>
        </div>
      )}

      {report && report.errors.length > 0 && (
        <div role="alert" style={{ marginTop: 12 }}>
          <p style={{ fontSize: 13, fontWeight: 700, color: 'var(--error)', margin: 0 }}>
            This file cannot be imported yet. {report.errors.length} thing{report.errors.length === 1 ? '' : 's'} to fix:
          </p>
          <ul style={{ margin: '6px 0 0', paddingLeft: 18 }}>
            {report.errors.map((m, i) => <li key={i} style={{ fontSize: 13, marginBottom: 4 }}>{m}</li>)}
          </ul>
        </div>
      )}

      {report && report.needs_replace && (
        <label style={{ display: 'flex', alignItems: 'center', gap: 8, marginTop: 12, fontSize: 13, cursor: 'pointer' }}>
          <input type="checkbox" checked={replace} disabled={!!busy} onChange={(e) => toggleReplace(e.target.checked)} />
          Replace the earlier load
        </label>
      )}

      {report && report.ok && s && (
        <div style={{ marginTop: 12 }}>
          <p style={{ fontSize: 13, fontWeight: 700, margin: 0 }}>
            {programMode ? `Ready to add "${s.title}" to your programs as a draft.` : `Ready to load "${s.title}" for ${s.client}. ${s.start_date} to ${s.end_date}.`}
          </p>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(170px, 1fr))', gap: 6, marginTop: 8 }}>
            {rows.map(([key, label]) => (
              <div key={key} style={{ display: 'flex', justifyContent: 'space-between', gap: 8, fontSize: 12, padding: '6px 10px', borderRadius: 8, background: 'var(--bg-primary)' }}>
                <span style={{ color: 'var(--text-secondary)' }}>{label}</span>
                <strong>{s[key]}</strong>
              </div>
            ))}
          </div>
          {s.new_exercises.length > 0 && (
            <p style={{ ...small, marginTop: 8 }}>
              Adds {s.new_exercises.length} new exercise{s.new_exercises.length === 1 ? '' : 's'} to the library: {s.new_exercises.join(', ')}.
            </p>
          )}
          {(s.nutrition_framework || s.profile_targets_set) && (
            <p style={{ ...small, marginTop: 4 }}>
              {[s.nutrition_framework && 'Sets the nutrition framework for the block', s.profile_targets_set && "Changes this client's calorie and macro targets"].filter(Boolean).join('. ')}.
            </p>
          )}
          {report.warnings.length > 0 && (
            <ul style={{ margin: '8px 0 0', paddingLeft: 18 }}>
              {report.warnings.map((m, i) => <li key={i} style={{ fontSize: 12, color: 'var(--text-secondary)', marginBottom: 4 }}>{m}</li>)}
            </ul>
          )}
          <div style={{ marginTop: 12 }}>
            <button type="button" onClick={runImport} disabled={!!busy} style={btn(true, !!busy)}>
              {busy === 'import' ? 'Importing...' : s.replaces_earlier_load ? 'Replace and import' : programMode ? 'Import program' : 'Import block'}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
