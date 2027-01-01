// Training block importer (coach area).
//
// Takes one plain JSON "block file" (format in BLOCK-IMPORT.md) and writes a
// whole training block for one client: a private program, its phases and
// workouts, the enrolment, the training block with its phases, schedule,
// scans, bloods, nutrition framework, supplements and tests.
//
// Rules it keeps:
//   - Everything is checked before anything is written, and every problem is
//     reported at once (not just the first).
//   - A check-only run ("dry run") does the full import inside a transaction
//     and rolls it back, so its report is exactly what a real run would do.
//   - A real run takes a database backup first, then writes in ONE
//     transaction. Any failure rolls the lot back.
//   - It only ever touches rows that belong to this block and this client.
//
// The file can come from anywhere (written by hand, exported by a tool, or
// produced by an AI assistant). Imported workouts are ordinary workouts, so
// they stay editable in the coach workout builder afterwards.
import path from 'path';
import pool, { backupDatabase } from '../db/pool.js';

export const BLOCK_FORMAT = 'ageless-block/1';

const MAX_WEEKS = 52;
const MAX_WORKOUTS = 600;
const MAX_EXERCISES_PER_WORKOUT = 80;
const GROUP_TYPES = new Set(['standard', 'regular', 'warmup', 'superset', 'triset', 'tri_set', 'circuit', 'contrast', 'amrap', 'tabata', 'emom']);
const DAYS_OF_WEEK = new Set(['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday']);

const isObj = (v) => v != null && typeof v === 'object' && !Array.isArray(v);
const str = (v, max = 500) => {
  if (v == null) return null;
  const s = String(v).trim();
  return s ? s.slice(0, max) : null;
};
const int = (v) => {
  if (v == null || v === '') return null;
  const n = Number(v);
  return Number.isInteger(n) ? n : NaN;
};
const isIsoDate = (s) => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(`${s}T00:00:00Z`));
const dayOfWeekUtc = (s) => new Date(`${s}T00:00:00Z`).getUTCDay(); // 0 = Sunday

// Normalise the per-side flag to what the coach builder stores: 'none' or a
// short word shown after the reps ("10 reps / side").
function normPerSide(v) {
  if (v == null || v === false || v === 0 || v === '') return 'none';
  if (v === true || v === 1) return 'side';
  const s = String(v).trim().toLowerCase();
  if (s === '0' || s === 'none' || s === 'false') return 'none';
  if (s === '1' || s === 'true' || s === 'per side' || s === 'per_side') return 'side';
  return s.slice(0, 20);
}

// The block tables were first made by a one-off script, not at server boot, so
// a database that never ran it may lack them. Created here on demand. Runs
// inside the import transaction, so a check-only run leaves no trace.
const tableExists = (name) => pool.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?", [name]).rows.length > 0;
const columnExists = (table, col) => pool.query('SELECT 1 FROM pragma_table_info(?) WHERE name = ?', [table, col]).rows.length > 0;

function ensureBlockTables() {
  const make = (sql) => pool.query(sql);
  make(`CREATE TABLE IF NOT EXISTS training_blocks (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER REFERENCES users(id), program_id INTEGER REFERENCES programs(id), name TEXT, start_date TEXT, end_date TEXT, duration_weeks INTEGER, created_at TEXT DEFAULT (datetime('now')))`);
  make(`CREATE TABLE IF NOT EXISTS block_phases (id INTEGER PRIMARY KEY AUTOINCREMENT, block_id INTEGER REFERENCES training_blocks(id) ON DELETE CASCADE, phase_id INTEGER REFERENCES program_phases(id), name TEXT, weeks TEXT, theme TEXT, intensity_pct_min INTEGER, intensity_pct_max INTEGER, volume_rating TEXT, plyo_allowance TEXT, progression_notes TEXT, scan_required TEXT, bloods_required INTEGER DEFAULT 0)`);
  make(`CREATE TABLE IF NOT EXISTS phase_calorie_targets (id INTEGER PRIMARY KEY AUTOINCREMENT, block_phase_id INTEGER REFERENCES block_phases(id), training_day_kcal INTEGER, rest_day_kcal INTEGER)`);
  make(`CREATE TABLE IF NOT EXISTS weekly_schedule (id INTEGER PRIMARY KEY AUTOINCREMENT, block_id INTEGER REFERENCES training_blocks(id), day_of_week TEXT NOT NULL, time_slot TEXT, session_type TEXT, session_ref TEXT, workout_id INTEGER REFERENCES workouts(id), duration_min INTEGER)`);
  make(`CREATE TABLE IF NOT EXISTS scan_schedule (id INTEGER PRIMARY KEY AUTOINCREMENT, block_id INTEGER REFERENCES training_blocks(id), week_number INTEGER, scan_type TEXT, status TEXT, rule TEXT, completed_at TEXT)`);
  make(`CREATE TABLE IF NOT EXISTS bloods_schedule (id INTEGER PRIMARY KEY AUTOINCREMENT, block_id INTEGER REFERENCES training_blocks(id), week_number INTEGER, panel TEXT, cadence TEXT, status TEXT DEFAULT 'pending', completed_at TEXT)`);
  make(`CREATE TABLE IF NOT EXISTS nutrition_frameworks (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER REFERENCES users(id), block_id INTEGER REFERENCES training_blocks(id), style TEXT, constraints TEXT, daily_macros TEXT, protein_per_kg TEXT, hydration_l_min REAL, electrolytes TEXT, alcohol_policy TEXT, created_at TEXT DEFAULT (datetime('now')))`);
  make(`CREATE TABLE IF NOT EXISTS supplements (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER REFERENCES users(id), name TEXT NOT NULL, dose TEXT, timing TEXT, rationale TEXT, is_conditional INTEGER DEFAULT 0, conditional_trigger TEXT, double_on_days TEXT, created_at TEXT DEFAULT (datetime('now')), section TEXT, section_order INTEGER DEFAULT 0, sort_order INTEGER DEFAULT 0, notes TEXT, is_client_added INTEGER DEFAULT 0, block_id INTEGER)`);
  make(`CREATE TABLE IF NOT EXISTS athlete_tests (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER REFERENCES users(id), name TEXT NOT NULL, cadence TEXT, test_type TEXT, protocol TEXT, created_at TEXT DEFAULT (datetime('now')), block_id INTEGER)`);
  for (const t of ['supplements', 'athlete_tests']) {
    if (!columnExists(t, 'block_id')) make(`ALTER TABLE ${t} ADD COLUMN block_id INTEGER`);
  }
}

// ---------------------------------------------------------------------------
// Step 1: shape checks. No database access. Returns a cleaned copy.
// ---------------------------------------------------------------------------
export function validateBlockFile(file, { mode = 'client' } = {}) {
  const programMode = mode === 'program';
  const errors = [];
  const warnings = [];
  const err = (m) => { if (errors.length < 200) errors.push(m); };
  const warn = (m) => { if (warnings.length < 200) warnings.push(m); };

  if (!isObj(file)) return { errors: ['The file is not a block file (expected one JSON object).'], warnings, block: null };
  if (file.format !== BLOCK_FORMAT) err(`"format" must be "${BLOCK_FORMAT}" (found ${JSON.stringify(file.format ?? null)}).`);

  const b = isObj(file.block) ? file.block : {};
  if (!isObj(file.block)) err('"block" is missing.');
  const title = str(b.title, 200);
  if (!title) err('block.title is missing.');
  const weeks = int(b.duration_weeks);
  if (!(weeks >= 1 && weeks <= MAX_WEEKS)) err(`block.duration_weeks must be a whole number from 1 to ${MAX_WEEKS}.`);
  // A plain program has no dates. A client block needs both.
  const needDates = !programMode;
  if (needDates && !isIsoDate(b.start_date)) err('block.start_date must be a date like 2027-01-04.');
  if (needDates && !isIsoDate(b.end_date)) err('block.end_date must be a date like 2027-04-17.');
  if (needDates && isIsoDate(b.start_date) && isIsoDate(b.end_date)) {
    if (b.end_date < b.start_date) err('block.end_date is before block.start_date.');
    if (dayOfWeekUtc(b.start_date) !== 1) warn(`The block starts on ${b.start_date}, which is not a Monday. Day 1 of each week will fall on that weekday.`);
    if (weeks >= 1) {
      const lastDay = new Date(Date.parse(`${b.start_date}T00:00:00Z`) + (weeks * 7 - 1) * 86400e3).toISOString().slice(0, 10);
      if (b.end_date > lastDay) warn(`block.end_date (${b.end_date}) is after the last day of week ${weeks} (${lastDay}).`);
    }
  }
  const okWeeks = weeks >= 1 && weeks <= MAX_WEEKS;

  // ---- phases: every week belongs to exactly one phase
  const phases = [];
  const weekToPhase = new Map();
  if (programMode && file.phases == null) {
    // A plain program may have no phases.
  } else if (!Array.isArray(file.phases) || file.phases.length === 0) {
    err('"phases" is missing. Add at least one phase that lists its weeks.');
  } else {
    file.phases.forEach((p, i) => {
      const at = `phases[${i + 1}]`;
      if (!isObj(p)) { err(`${at} is not an object.`); return; }
      const name = str(p.name, 200);
      if (!name) err(`${at}.name is missing.`);
      const pw = Array.isArray(p.weeks) ? p.weeks.map(int) : null;
      if (!pw || pw.length === 0 || pw.some((w) => !(w >= 1))) { err(`${at}.weeks must be a list of week numbers, for example [1, 2, 3].`); return; }
      for (const w of pw) {
        if (okWeeks && w > weeks) err(`${at} lists week ${w}, but the block has ${weeks} weeks.`);
        if (weekToPhase.has(w)) err(`Week ${w} is in more than one phase.`);
        weekToPhase.set(w, i);
      }
      phases.push({
        name: name || `Phase ${i + 1}`,
        weeks: pw,
        theme: str(p.theme, 500),
        volume_rating: str(p.volume_rating, 50),
        plyo_allowance: str(p.plyo_allowance, 200),
        progression_notes: str(p.progression_notes, 1000),
        scan_required: str(p.scan_required, 100),
        bloods_required: p.bloods_required ? 1 : 0,
        intensity_pct_min: Number.isFinite(Number(p.intensity_pct_min)) && p.intensity_pct_min != null ? Number(p.intensity_pct_min) : null,
        intensity_pct_max: Number.isFinite(Number(p.intensity_pct_max)) && p.intensity_pct_max != null ? Number(p.intensity_pct_max) : null,
        training_day_kcal: p.training_day_kcal != null ? int(p.training_day_kcal) : null,
        rest_day_kcal: p.rest_day_kcal != null ? int(p.rest_day_kcal) : null,
      });
    });
    if (okWeeks) {
      const missing = [];
      for (let w = 1; w <= weeks; w++) if (!weekToPhase.has(w)) missing.push(w);
      if (missing.length) err(`These weeks are not in any phase: ${missing.join(', ')}.`);
    }
  }

  // ---- new library exercises
  const newExercises = [];
  const newNames = new Set();
  if (file.new_exercises != null && !Array.isArray(file.new_exercises)) err('"new_exercises" must be a list.');
  (Array.isArray(file.new_exercises) ? file.new_exercises : []).forEach((e, i) => {
    const name = isObj(e) ? str(e.name, 200) : null;
    if (!name) { err(`new_exercises[${i + 1}].name is missing.`); return; }
    if (newNames.has(name.toLowerCase())) { err(`new_exercises lists "${name}" twice.`); return; }
    newNames.add(name.toLowerCase());
    newExercises.push({
      name,
      description: str(e.description, 2000),
      body_part: str(e.body_part, 200),
      equipment: str(e.equipment, 200),
      exercise_type: str(e.exercise_type, 50) || 'Strength',
    });
  });

  // ---- workouts
  const workouts = [];
  const slotCount = new Map();
  if (!Array.isArray(file.workouts) || file.workouts.length === 0) {
    err('"workouts" is missing or empty.');
  } else if (file.workouts.length > MAX_WORKOUTS) {
    err(`Too many workouts (${file.workouts.length}). The limit is ${MAX_WORKOUTS}.`);
  } else {
    file.workouts.forEach((w, i) => {
      if (!isObj(w)) { err(`workouts[${i + 1}] is not an object.`); return; }
      const week = int(w.week);
      const day = int(w.day);
      const at = `Week ${w.week ?? '?'} day ${w.day ?? '?'} (workouts[${i + 1}])`;
      if (!(week >= 1) || (okWeeks && week > weeks)) err(`${at}: "week" must be from 1 to ${okWeeks ? weeks : 'the number of weeks'}.`);
      if (!(day >= 1 && day <= 7)) err(`${at}: "day" must be from 1 to 7.`);
      const wTitle = str(w.title, 200);
      if (!wTitle) err(`${at}: "title" is missing.`);
      const mins = w.duration_mins != null ? int(w.duration_mins) : null;
      if (Number.isNaN(mins)) err(`${at}: "duration_mins" must be a whole number.`);
      const key = `${week}:${day}`;
      slotCount.set(key, (slotCount.get(key) || 0) + 1);

      const exs = [];
      if (!Array.isArray(w.exercises)) {
        err(`${at}: "exercises" must be a list.`);
      } else if (w.exercises.length > MAX_EXERCISES_PER_WORKOUT) {
        err(`${at}: too many exercises (${w.exercises.length}). The limit is ${MAX_EXERCISES_PER_WORKOUT}.`);
      } else {
        if (w.exercises.length === 0) warn(`${at}: has no exercises.`);
        w.exercises.forEach((e, j) => {
          const eat = `${at}, exercise ${j + 1}`;
          if (!isObj(e)) { err(`${eat} is not an object.`); return; }
          const exId = e.exercise_id != null ? int(e.exercise_id) : null;
          const exName = str(e.exercise ?? e.name, 200);
          if (exId == null && !exName) { err(`${eat}: give "exercise" (the library name) or "exercise_id".`); return; }
          if (Number.isNaN(exId) || (exId != null && exId < 1)) { err(`${eat}: "exercise_id" must be a whole number.`); return; }
          const sets = e.sets != null ? int(e.sets) : 1;
          if (!(sets >= 1 && sets <= 50)) err(`${eat} (${exName || exId}): "sets" must be from 1 to 50.`);
          const secs = e.duration_secs != null ? int(e.duration_secs) : null;
          if (Number.isNaN(secs) || (secs != null && secs < 1)) err(`${eat} (${exName || exId}): "duration_secs" must be a whole number of seconds.`);
          const reps = str(e.reps, 40);
          if (!reps && !secs) err(`${eat} (${exName || exId}): give "reps" or "duration_secs".`);
          const groupType = (str(e.group_type, 30) || 'standard').toLowerCase();
          const hasRest = e.rest_secs != null && e.rest_secs !== '';
          const rest = hasRest ? int(e.rest_secs) : groupType === 'warmup' ? 0 : 60;
          if (!(rest >= 0 && rest <= 3600)) err(`${eat} (${exName || exId}): "rest_secs" must be from 0 to 3600.`);
          if (!GROUP_TYPES.has(groupType)) warn(`${eat} (${exName || exId}): group_type "${groupType}" is not one the builder knows.`);
          const numOrNull = (v, lo, hi, label) => {
            if (v == null || v === '') return null;
            const n = int(v);
            if (!(n >= lo && n <= hi)) { err(`${eat} (${exName || exId}): "${label}" must be from ${lo} to ${hi}.`); return null; }
            return n;
          };
          exs.push({
            exercise_id: exId,
            exercise: exName,
            sets,
            reps: secs ? null : reps,
            duration_secs: secs,
            rest_secs: rest,
            rest_is_explicit: Number(hasRest),
            group_type: groupType,
            group_label: str(e.group_label, 40),
            notes: str(e.notes, 1000),
            tempo: str(e.tempo, 20),
            rir: numOrNull(e.rir, 0, 10, 'rir'),
            rpe: numOrNull(e.rpe, 1, 10, 'rpe'),
            per_side: normPerSide(e.per_side),
            tracking_type: str(e.tracking_type, 30) || (secs ? 'Duration' : 'Repetitions'),
            prescribed_weight: str(e.prescribed_weight, 40),
          });
        });
      }
      workouts.push({
        week, day,
        title: wTitle || 'Workout',
        description: str(w.description, 4000),
        duration_mins: mins,
        workout_type: str(w.workout_type, 30) || 'strength',
        intensity: str(w.intensity, 30),
        exercises: exs,
      });
    });
    for (const [key, n] of slotCount) {
      if (n > 1) { const [wk, d] = key.split(':'); warn(`Week ${wk} day ${d} has ${n} workouts. Today's session shows one workout per day.`); }
    }
  }

  // ---- optional sections
  const list = (name) => {
    if (file[name] == null) return [];
    if (!Array.isArray(file[name])) { err(`"${name}" must be a list.`); return []; }
    return file[name];
  };
  const weekInRange = (w) => w >= 1 && (!okWeeks || w <= weeks);

  const schedule = [];
  list('weekly_schedule').forEach((s, i) => {
    const day = isObj(s) ? String(s.day_of_week || '').trim().toLowerCase() : '';
    if (!DAYS_OF_WEEK.has(day)) { err(`weekly_schedule[${i + 1}].day_of_week must be a weekday name, for example "tuesday".`); return; }
    const dur = s.duration_min != null ? int(s.duration_min) : null;
    if (Number.isNaN(dur)) { err(`weekly_schedule[${i + 1}].duration_min must be a whole number.`); return; }
    schedule.push({ day_of_week: day, time_slot: str(s.time_slot, 20), session_type: str(s.session_type, 50), session_ref: str(s.session_ref, 200), duration_min: dur });
  });

  const scans = [];
  list('scans').forEach((s, i) => {
    const wk = isObj(s) ? int(s.week_number ?? s.week) : null;
    if (!weekInRange(wk)) { err(`scans[${i + 1}]: "week_number" is not a week of this block.`); return; }
    scans.push({ week_number: wk, scan_type: str(s.scan_type, 100), rule: str(s.rule, 500) });
  });

  const bloods = [];
  list('bloods').forEach((s, i) => {
    const wk = isObj(s) ? int(s.week_number ?? s.week) : null;
    if (!weekInRange(wk)) { err(`bloods[${i + 1}]: "week_number" is not a week of this block.`); return; }
    bloods.push({ week_number: wk, panel: str(s.panel, 1000), cadence: str(s.cadence, 50) });
  });

  let nutrition = null;
  if (file.nutrition != null) {
    if (!isObj(file.nutrition)) err('"nutrition" must be an object.');
    else {
      const n = file.nutrition;
      if (n.constraints != null && !Array.isArray(n.constraints)) err('nutrition.constraints must be a list of short rules.');
      if (n.daily_macros != null && !isObj(n.daily_macros)) err('nutrition.daily_macros must be an object, for example {"kcal": 2450, "protein_g": 200}.');
      nutrition = {
        style: str(n.style, 500),
        constraints: Array.isArray(n.constraints) ? n.constraints.map((c) => str(c, 300)).filter(Boolean) : null,
        daily_macros: isObj(n.daily_macros) ? n.daily_macros : null,
        protein_per_kg: str(n.protein_per_kg, 100),
        hydration_l_min: n.hydration_l_min != null && Number.isFinite(Number(n.hydration_l_min)) ? Number(n.hydration_l_min) : null,
        electrolytes: str(n.electrolytes, 500),
        alcohol_policy: str(n.alcohol_policy, 500),
      };
    }
  }

  const supplements = [];
  list('supplements').forEach((s, i) => {
    const name = isObj(s) ? str(s.name, 200) : null;
    if (!name) { err(`supplements[${i + 1}].name is missing.`); return; }
    supplements.push({
      name, dose: str(s.dose, 200), timing: str(s.timing, 200), rationale: str(s.rationale, 1000),
      section: str(s.section, 100), section_order: int(s.section_order) || 0,
    });
  });

  const tests = [];
  list('tests').forEach((t, i) => {
    const name = isObj(t) ? str(t.name, 200) : null;
    if (!name) { err(`tests[${i + 1}].name is missing.`); return; }
    tests.push({ name, cadence: str(t.cadence, 200), test_type: str(t.test_type, 60), protocol: str(t.protocol, 2000) });
  });

  let profileTargets = null;
  if (file.profile_targets != null) {
    if (!isObj(file.profile_targets)) err('"profile_targets" must be an object.');
    else {
      const t = file.profile_targets;
      const pick = (k, lo, hi) => {
        if (t[k] == null) return null;
        const n = int(t[k]);
        if (!(n >= lo && n <= hi)) { err(`profile_targets.${k} must be a whole number from ${lo} to ${hi}.`); return null; }
        return n;
      };
      profileTargets = { kcal: pick('kcal', 800, 8000), protein_g: pick('protein_g', 0, 600), carbs_g: pick('carbs_g', 0, 1200), fat_g: pick('fat_g', 0, 500) };
      if (Object.values(profileTargets).every((v) => v == null)) profileTargets = null;
    }
  }

  // Parts that only make sense for one client. A plain program skips them.
  if (programMode) {
    const perClient = [
      ['weekly_schedule', schedule.length], ['scans', scans.length], ['bloods', bloods.length], ['nutrition', nutrition ? 1 : 0],
      ['supplements', supplements.length], ['tests', tests.length], ['profile_targets', profileTargets ? 1 : 0],
    ].filter(([, n]) => n > 0).map(([k]) => k);
    if (perClient.length) warn(`Skipped, because these belong to one client and this is a plain program: ${perClient.join(', ')}. Import the file from a client's Workout tab to load them.`);
    if (b.start_date != null || b.end_date != null) warn('The dates in the file are ignored for a plain program.');
  }

  const block = {
    title,
    name: str(b.name, 200) || title,
    description: str(b.description, 2000),
    start_date: b.start_date,
    end_date: b.end_date,
    duration_weeks: weeks,
    workouts_per_week: b.workouts_per_week != null ? int(b.workouts_per_week) : null,
    phases, weekToPhase, newExercises, workouts, schedule, scans, bloods, nutrition, supplements, tests, profileTargets,
  };
  return { errors, warnings, block: errors.length ? null : block };
}

// ---------------------------------------------------------------------------
// Step 2: match every exercise to the library. Reads only.
// ---------------------------------------------------------------------------
function resolveExercises(block, errors, warnings) {
  const newByName = new Map(block.newExercises.map((e) => [e.name.toLowerCase(), e]));
  const byId = new Map();
  const byName = new Map();
  const noVideo = new Set();
  const unused = new Set(newByName.keys());

  const lookupId = (id) => {
    if (!byId.has(id)) byId.set(id, pool.query('SELECT id, name, demo_video_url FROM exercises WHERE id = ?', [id]).rows[0] || null);
    return byId.get(id);
  };
  const lookupName = (name) => {
    const key = name.toLowerCase();
    if (!byName.has(key)) byName.set(key, pool.query('SELECT id, name, demo_video_url FROM exercises WHERE lower(trim(name)) = ? ORDER BY id', [key]).rows);
    return byName.get(key);
  };
  const hasVideo = (row) => !!(row.demo_video_url && String(row.demo_video_url).trim());
  const seenErr = new Set();
  const once = (m) => { if (!seenErr.has(m)) { seenErr.add(m); if (errors.length < 200) errors.push(m); } };

  for (const w of block.workouts) {
    for (const e of w.exercises) {
      if (e.exercise_id != null) {
        const row = lookupId(e.exercise_id);
        if (!row) { once(`Exercise id ${e.exercise_id}${e.exercise ? ` ("${e.exercise}")` : ''} is not in the library.`); continue; }
        if (e.exercise && row.name.trim().toLowerCase() !== e.exercise.toLowerCase()) {
          once(`Exercise id ${e.exercise_id} is "${row.name}" in this library, but the file calls it "${e.exercise}".`);
          continue;
        }
        e._id = row.id; e._name = row.name;
        if (!hasVideo(row)) noVideo.add(row.name);
        continue;
      }
      const key = e.exercise.toLowerCase();
      const rows = lookupName(e.exercise);
      if (rows.length === 1) {
        e._id = rows[0].id; e._name = rows[0].name;
        if (!hasVideo(rows[0])) noVideo.add(rows[0].name);
        unused.delete(key);
      } else if (rows.length > 1) {
        once(`"${e.exercise}" matches ${rows.length} library exercises (ids ${rows.map((r) => r.id).join(', ')}). Use "exercise_id" to say which one.`);
      } else if (newByName.has(key)) {
        e._newKey = key; e._name = newByName.get(key).name;
        noVideo.add(newByName.get(key).name);
        unused.delete(key);
      } else {
        once(`"${e.exercise}" is not in the exercise library. Fix the name, or list it under "new_exercises" to add it.`);
      }
    }
  }
  // Which listed new exercises are really new (not already in the library)?
  const toCreate = [];
  for (const [key, e] of newByName) {
    if (unused.has(key)) { warnings.push(`new_exercises lists "${e.name}" but no workout uses it. It will not be added.`); continue; }
    const rows = lookupName(e.name);
    if (rows.length === 0) toCreate.push(e);
  }
  return { toCreate, noVideo: [...noVideo].sort() };
}

// ---------------------------------------------------------------------------
// Earlier import of the same block for this client, and what stands in the
// way of replacing it.
// ---------------------------------------------------------------------------
function findExisting(block, clientId, coachId) {
  if (!tableExists('training_blocks')) return [];
  return pool.query(
    `SELECT p.id FROM programs p
      WHERE p.title = ? AND p.coach_id = ?
        AND (EXISTS (SELECT 1 FROM training_blocks tb WHERE tb.program_id = p.id AND tb.user_id = ?)
          OR EXISTS (SELECT 1 FROM client_programs cp WHERE cp.program_id = p.id AND cp.user_id = ?))
      ORDER BY p.id`,
    [block.title, coachId, clientId, clientId],
  ).rows.map((r) => r.id);
}

// The workout builder keeps a timed exercise's time as text in `reps` ("0:30")
// and drops duration_secs when it saves. Writing both means the time survives
// an edit in the builder.
function timeText(secs) {
  if (!secs) return null;
  return `${Math.floor(secs / 60)}:${String(secs % 60).padStart(2, '0')}`;
}

// A plain program loaded earlier under the same title by this coach. Programs
// that back a client block are left to the client import.
function findExistingProgram(block, coachId) {
  const hasBlocks = tableExists('training_blocks');
  return pool.query(
    `SELECT p.id FROM programs p WHERE p.title = ? AND p.coach_id = ?
       ${hasBlocks ? 'AND NOT EXISTS (SELECT 1 FROM training_blocks tb WHERE tb.program_id = p.id)' : ''}
      ORDER BY p.id`,
    [block.title, coachId],
  ).rows.map((r) => r.id);
}

function replaceBlockers(programIds, maxEnrolled = 1) {
  const out = [];
  const count = (sql, id) => pool.query(sql, [id]).rows[0].n;
  for (const pid of programIds) {
    const logs = count('SELECT COUNT(*) AS n FROM workout_logs WHERE workout_id IN (SELECT id FROM workouts WHERE program_id = ?)', pid);
    if (logs) out.push(`${logs} logged session${logs === 1 ? ' already belongs' : 's already belong'} to this block. Replacing it would cut ${logs === 1 ? 'it' : 'them'} loose from ${logs === 1 ? 'its workout' : 'their workouts'}.`);
    const others = count('SELECT COUNT(DISTINCT user_id) AS n FROM client_programs WHERE program_id = ?', pid);
    if (others > maxEnrolled) {
      out.push(maxEnrolled === 0
        ? `${others} client${others === 1 ? ' is' : 's are'} enrolled in it. Replacing it would drop ${others === 1 ? 'that enrolment' : 'those enrolments'}.`
        : `${others} clients are enrolled in this block's program. It can only be replaced when one client uses it.`);
    }
    const chal = count('SELECT COUNT(*) AS n FROM challenge_workouts WHERE workout_id IN (SELECT id FROM workouts WHERE program_id = ?)', pid);
    if (chal) out.push(`${chal} of its workouts are used in a challenge.`);
    for (const t of ['weekly_meal_plans', 'meal_day_templates', 'swap_options']) {
      if (!tableExists(t) || !tableExists('training_blocks')) continue;
      const n = count(`SELECT COUNT(*) AS n FROM ${t} WHERE block_id IN (SELECT id FROM training_blocks WHERE program_id = ?)`, pid);
      if (n) out.push(`${n} meal plan row${n === 1 ? '' : 's'} (${t}) are tied to this block.`);
    }
  }
  return out;
}

function deleteExisting(programIds, block, clientId) {
  const run = (sql, params) => pool.query(sql, params);
  for (const pid of programIds) {
    const blockIds = clientId == null ? [] : pool.query('SELECT id FROM training_blocks WHERE program_id = ?', [pid]).rows.map((r) => r.id);
    for (const bid of blockIds) {
      run('DELETE FROM phase_calorie_targets WHERE block_phase_id IN (SELECT id FROM block_phases WHERE block_id = ?)', [bid]);
      for (const t of ['block_phases', 'weekly_schedule', 'scan_schedule', 'bloods_schedule', 'nutrition_frameworks']) {
        run(`DELETE FROM ${t} WHERE block_id = ?`, [bid]);
      }
      run('DELETE FROM supplements WHERE block_id = ? AND COALESCE(is_client_added, 0) = 0', [bid]);
      run('DELETE FROM athlete_tests WHERE block_id = ?', [bid]);
      run('DELETE FROM training_blocks WHERE id = ?', [bid]);
    }
    run('DELETE FROM workout_exercise_meta WHERE workout_exercise_id IN (SELECT we.id FROM workout_exercises we JOIN workouts w ON w.id = we.workout_id WHERE w.program_id = ?)', [pid]);
    run('DELETE FROM workout_exercises WHERE workout_id IN (SELECT id FROM workouts WHERE program_id = ?)', [pid]);
    run('DELETE FROM workouts WHERE program_id = ?', [pid]);
    run('DELETE FROM client_programs WHERE program_id = ?', [pid]);
    run('DELETE FROM program_phases WHERE program_id = ?', [pid]);
    run('DELETE FROM programs WHERE id = ?', [pid]);
  }
  if (clientId == null) return;
  // Rows from loads made before supplements and tests carried a block link
  // (the one-off script marked supplements with notes = 'block:<title>').
  run("DELETE FROM supplements WHERE user_id = ? AND block_id IS NULL AND COALESCE(is_client_added, 0) = 0 AND notes = ?", [clientId, `block:${block.title}`]);
  for (const t of block.tests) {
    run('DELETE FROM athlete_tests WHERE user_id = ? AND block_id IS NULL AND name = ? AND COALESCE(test_type, \'\') = ?', [clientId, t.name, t.test_type || '']);
  }
}

// ---------------------------------------------------------------------------
// The import itself.
// ---------------------------------------------------------------------------
const DRY_RUN_ROLLBACK = Symbol('dry-run rollback');

export function importBlock({ mode = 'client', clientId = null, coachId, file, dryRun = true, replace = false, publish = false }) {
  const programMode = mode === 'program';
  const { errors, warnings, block } = validateBlockFile(file, { mode });
  const fail = (extra = {}) => ({ ok: false, dry_run: !!dryRun, written: false, errors, warnings, ...extra });
  if (!block) return fail();

  let client = null;
  if (!programMode) {
    client = pool.query("SELECT id, name FROM users WHERE id = ? AND role = 'client'", [clientId]).rows[0];
    if (!client) { errors.push('Client not found.'); return fail(); }
  }

  const { toCreate, noVideo } = resolveExercises(block, errors, warnings);

  const existing = programMode ? findExistingProgram(block, coachId) : findExisting(block, clientId, coachId);
  let needsReplace = false;
  if (existing.length) {
    needsReplace = true;
    const blockers = replaceBlockers(existing, programMode ? 0 : 1);
    const where = programMode ? 'in your programs' : 'for this client';
    if (blockers.length) {
      errors.push(`"${block.title}" is already loaded ${where} and cannot be replaced: ${blockers.join(' ')}`);
    } else if (!replace) {
      errors.push(programMode
        ? `A program called "${block.title}" is already in your programs. Tick "Replace the earlier load" to delete that one and load this file in its place.`
        : `"${block.title}" is already loaded ${where}. Tick "Replace the earlier load" to load it again.`);
    }
  }
  if (errors.length) return fail({ needs_replace: needsReplace });

  const overlap = (programMode || !tableExists('training_blocks')) ? [] : pool.query(
    `SELECT name, start_date, end_date FROM training_blocks
      WHERE user_id = ? AND start_date <= ? AND end_date >= ?
        AND (program_id IS NULL OR program_id NOT IN (${existing.map(() => '?').join(',') || 'NULL'}))`,
    [clientId, block.end_date, block.start_date, ...existing],
  ).rows;
  for (const o of overlap) warnings.push(`This client already has a block on overlapping dates: "${o.name}" (${o.start_date} to ${o.end_date}). The newest start date wins on the Today screen.`);
  if (noVideo.length) warnings.push(`${noVideo.length} exercise${noVideo.length === 1 ? ' has' : 's have'} no demo video: ${noVideo.slice(0, 40).join(', ')}${noVideo.length > 40 ? ', ...' : ''}.`);

  let backup = null;
  if (!dryRun) backup = path.basename(backupDatabase()); // VACUUM INTO cannot run inside a transaction

  let summary = null;
  const ins = (sql, params) => pool.query(`${sql} RETURNING id`, params).rows[0].id;

  try {
    pool.transaction(() => {
      if (!programMode) ensureBlockTables();
      if (existing.length) deleteExisting(existing, block, programMode ? null : clientId);

      // ---- new library exercises
      const newIds = new Map();
      for (const e of toCreate) {
        newIds.set(e.name.toLowerCase(), ins(
          "INSERT INTO exercises (name, description, body_part, equipment, exercise_type, status) VALUES (?, ?, ?, ?, ?, 'published')",
          [e.name, e.description || 'Added by a block import. No video yet.', e.body_part, e.equipment, e.exercise_type],
        ));
      }
      const exerciseIdFor = (e) => {
        if (e._id) return e._id;
        if (newIds.has(e._newKey)) return newIds.get(e._newKey);
        // Listed as new but already in the library (matched by name).
        const row = pool.query('SELECT id FROM exercises WHERE lower(trim(name)) = ? ORDER BY id LIMIT 1', [e._newKey]).rows[0];
        if (!row) throw new Error(`Exercise "${e._name}" could not be matched.`);
        return row.id;
      };

      // ---- program and its phases
      const contentStatus = (!programMode || publish) ? 'published' : 'draft';
      const perWeek = new Map();
      for (const w of block.workouts) perWeek.set(w.week, (perWeek.get(w.week) || 0) + 1);
      const workoutsPerWeek = block.workouts_per_week >= 1 ? block.workouts_per_week : Math.max(...perWeek.values());
      const programId = ins(
        'INSERT INTO programs (coach_id, title, description, duration_weeks, workouts_per_week, visible, featured, status) VALUES (?, ?, ?, ?, ?, ?, 0, ?)',
        // A client block is a private program: published so it can be used,
        // hidden so it never shows in Explore. A plain program is a draft
        // (members cannot see it) until the coach publishes it.
        [coachId, block.title, block.description, block.duration_weeks, workoutsPerWeek, programMode ? 1 : 0, contentStatus],
      );
      const phaseIds = block.phases.map((p, i) => ins(
        'INSERT INTO program_phases (program_id, phase_number, title, weeks) VALUES (?, ?, ?, ?)',
        [programId, i + 1, p.name, p.weeks.length],
      ));

      // ---- workouts
      let nExercises = 0;
      for (const w of block.workouts) {
        const workoutId = ins(
          "INSERT INTO workouts (program_id, phase_id, week_number, day_number, title, description, duration_mins, intensity, workout_type, visible, status) VALUES (?, ?, ?, ?, ?, ?, ?, COALESCE(?, 'Medium'), ?, 1, ?)",
          [programId, phaseIds[block.weekToPhase.get(w.week)] ?? null, w.week, w.day, w.title, w.description, w.duration_mins, w.intensity, w.workout_type, contentStatus],
        );
        w.exercises.forEach((e, order) => {
          const weId = ins(
            'INSERT INTO workout_exercises (workout_id, exercise_id, order_index, sets, reps, duration_secs, rest_secs, rest_is_explicit, group_type, group_label, notes, prescribed_weight) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
            [workoutId, exerciseIdFor(e), order, e.sets, e.reps ?? timeText(e.duration_secs), e.duration_secs, e.rest_secs, e.rest_is_explicit, e.group_type, e.group_label, e.notes, e.prescribed_weight],
          );
          pool.query(
            "INSERT INTO workout_exercise_meta (workout_exercise_id, tempo, rir, rpe, per_side, time_based, duration_secs, tracking_type, setwise_variation) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'fixed')",
            [weId, e.tempo, e.rir, e.rpe, e.per_side, e.duration_secs ? 1 : 0, e.duration_secs, e.tracking_type],
          );
          nExercises++;
        });
      }

      // ---- enrolment and the block (client imports only)
      let blockId = null;
      let targetsSet = false;
      if (!programMode) {
      pool.query(
        'INSERT INTO client_programs (user_id, program_id, current_week, current_day, started_at, completed_workouts, total_workouts) VALUES (?, ?, 1, 1, ?, 0, ?)',
        [clientId, programId, block.start_date, block.workouts.length],
      );
      blockId = ins(
        'INSERT INTO training_blocks (user_id, program_id, name, start_date, end_date, duration_weeks) VALUES (?, ?, ?, ?, ?, ?)',
        [clientId, programId, block.name, block.start_date, block.end_date, block.duration_weeks],
      );
      block.phases.forEach((p, i) => {
        const bpId = ins(
          'INSERT INTO block_phases (block_id, phase_id, name, weeks, theme, intensity_pct_min, intensity_pct_max, volume_rating, plyo_allowance, progression_notes, scan_required, bloods_required) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
          [blockId, phaseIds[i], p.name, JSON.stringify(p.weeks), p.theme, p.intensity_pct_min, p.intensity_pct_max, p.volume_rating, p.plyo_allowance, p.progression_notes, p.scan_required, p.bloods_required],
        );
        if (p.training_day_kcal != null || p.rest_day_kcal != null) {
          pool.query('INSERT INTO phase_calorie_targets (block_phase_id, training_day_kcal, rest_day_kcal) VALUES (?, ?, ?)',
            [bpId, p.training_day_kcal ?? p.rest_day_kcal, p.rest_day_kcal ?? p.training_day_kcal]);
        }
      });
      for (const s of block.schedule) {
        pool.query('INSERT INTO weekly_schedule (block_id, day_of_week, time_slot, session_type, session_ref, workout_id, duration_min) VALUES (?, ?, ?, ?, ?, NULL, ?)',
          [blockId, s.day_of_week, s.time_slot, s.session_type, s.session_ref, s.duration_min]);
      }
      for (const s of block.scans) {
        pool.query("INSERT INTO scan_schedule (block_id, week_number, scan_type, status, rule) VALUES (?, ?, ?, 'pending', ?)", [blockId, s.week_number, s.scan_type, s.rule]);
      }
      for (const s of block.bloods) {
        pool.query("INSERT INTO bloods_schedule (block_id, week_number, panel, cadence, status) VALUES (?, ?, ?, ?, 'pending')", [blockId, s.week_number, s.panel, s.cadence || 'once']);
      }
      if (block.nutrition) {
        const n = block.nutrition;
        pool.query(
          'INSERT INTO nutrition_frameworks (user_id, block_id, style, constraints, daily_macros, protein_per_kg, hydration_l_min, electrolytes, alcohol_policy) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
          [clientId, blockId, n.style, n.constraints ? JSON.stringify(n.constraints) : null, n.daily_macros ? JSON.stringify(n.daily_macros) : null, n.protein_per_kg, n.hydration_l_min, n.electrolytes, n.alcohol_policy],
        );
      }
      block.supplements.forEach((s, i) => {
        pool.query(
          'INSERT INTO supplements (user_id, block_id, name, dose, timing, rationale, is_conditional, section, section_order, sort_order, notes, is_client_added) VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, 0)',
          [clientId, blockId, s.name, s.dose, s.timing, s.rationale, s.section, s.section_order, i, `block:${block.title}`],
        );
      });
      for (const t of block.tests) {
        pool.query('INSERT INTO athlete_tests (user_id, block_id, name, cadence, test_type, protocol) VALUES (?, ?, ?, ?, ?, ?)',
          [clientId, blockId, t.name, t.cadence, t.test_type, t.protocol]);
      }

      // ---- profile targets (optional)
      if (block.profileTargets) {
        const t = block.profileTargets;
        const prof = pool.query('SELECT user_id FROM client_profiles WHERE user_id = ?', [clientId]).rows[0];
        if (!prof) {
          warnings.push('profile_targets were skipped: this client has no profile yet.');
        } else {
          pool.query(
            'UPDATE client_profiles SET calorie_target = COALESCE(?, calorie_target), protein_target = COALESCE(?, protein_target), carbs_target = COALESCE(?, carbs_target), fat_target = COALESCE(?, fat_target), targets_custom = 1 WHERE user_id = ?',
            [t.kcal, t.protein_g, t.carbs_g, t.fat_g, clientId],
          );
          targetsSet = true;
        }
      }

      } // end client-only part

      // ---- read back what was written, inside the transaction
      const n = (sql, params) => pool.query(sql, params).rows[0].n;
      const got = {
        workouts: n('SELECT COUNT(*) AS n FROM workouts WHERE program_id = ?', [programId]),
        workout_exercises: n('SELECT COUNT(*) AS n FROM workout_exercises we JOIN workouts w ON w.id = we.workout_id WHERE w.program_id = ?', [programId]),
        orphans: n('SELECT COUNT(*) AS n FROM workout_exercises we JOIN workouts w ON w.id = we.workout_id LEFT JOIN exercises e ON e.id = we.exercise_id WHERE w.program_id = ? AND e.id IS NULL', [programId]),
        meta: n('SELECT COUNT(*) AS n FROM workout_exercise_meta m JOIN workout_exercises we ON we.id = m.workout_exercise_id JOIN workouts w ON w.id = we.workout_id WHERE w.program_id = ?', [programId]),
        phases: n('SELECT COUNT(*) AS n FROM program_phases WHERE program_id = ?', [programId]),
        block_phases: programMode ? 0 : n('SELECT COUNT(*) AS n FROM block_phases WHERE block_id = ?', [blockId]),
      };
      const want = { workouts: block.workouts.length, workout_exercises: nExercises, orphans: 0, meta: nExercises, phases: block.phases.length, block_phases: programMode ? 0 : block.phases.length };
      for (const k of Object.keys(want)) {
        if (got[k] !== want[k]) throw new Error(`Import check failed: ${k} is ${got[k]}, expected ${want[k]}. Nothing was written.`);
      }

      summary = {
        mode: programMode ? 'program' : 'client',
        client: client ? client.name : null,
        status: contentStatus,
        title: block.title,
        start_date: programMode ? null : block.start_date,
        end_date: programMode ? null : block.end_date,
        weeks: block.duration_weeks,
        phases: got.phases,
        workouts: got.workouts,
        workout_exercises: got.workout_exercises,
        exercises_with_target_weight: block.workouts.reduce((a, w) => a + w.exercises.filter((e) => e.prescribed_weight).length, 0),
        new_exercises: toCreate.map((e) => e.name),
        exercises_without_video: noVideo.length,
        schedule_rows: programMode ? 0 : block.schedule.length,
        scans: programMode ? 0 : block.scans.length,
        bloods: programMode ? 0 : block.bloods.length,
        nutrition_framework: !programMode && !!block.nutrition,
        supplements: programMode ? 0 : block.supplements.length,
        tests: programMode ? 0 : block.tests.length,
        profile_targets_set: targetsSet,
        replaces_earlier_load: existing.length > 0,
        program_id: dryRun ? null : programId,
        block_id: dryRun ? null : blockId,
      };
      if (dryRun) throw DRY_RUN_ROLLBACK;
    });
  } catch (e) {
    if (e !== DRY_RUN_ROLLBACK) throw e;
  }

  return { ok: true, dry_run: !!dryRun, written: !dryRun, errors: [], warnings, needs_replace: needsReplace, backup, summary };
}
