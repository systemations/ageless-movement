import { useState, useEffect } from 'react';
import { useSearchParams } from 'react-router-dom';
import { useAuth } from '../../context/AuthContext';
import WorkoutPlayer from './WorkoutPlayer';
import FollowAlongPlayer from './FollowAlongPlayer';
import ExerciseDetailModal from '../../components/ExerciseDetailModal';
import ExerciseThumb, { getExerciseLabel } from '../../components/ExerciseThumb';
import FavButton from '../../components/FavButton';
import WorkoutThumb from '../../components/WorkoutThumb';
import { localIso } from '../../lib/weekDates';
import { getWarmupRest, getWorkoutBlocks, getWorkoutSections, getWorkoutSteps } from '../../lib/workoutBlocks';
import { formatTargetWeight, formatLastLogged, formatEffort } from '../../lib/prescribedWeight';

const BLOCK_COLORS = {
  standard: '#FF8C00',
  warmup: '#FFD60A',
  superset: '#0A84FF',
  triset: '#30D158',
  circuit: '#FF9500',
  amrap: '#FF453A',
  tabata: '#FF375F',
  emom: '#BF5AF2',
  notes: '#8E8E93',
};

const BLOCK_LABELS = {
  standard: 'Straight Sets',
  regular: 'Straight Sets',
  warmup: 'Warm Up',
  superset: 'Superset',
  triset: 'Triset',
  giant: 'Giant set',
  circuit: 'Circuit',
  amrap: 'AMRAP',
  tabata: 'Tabata',
  emom: 'EMOM',
  notes: 'Notes',
};

const BLOCK_HELP = {
  standard: 'Do one set of this exercise, take the prescribed rest, then repeat. Finish all its sets before moving on.',
  superset: 'A superset groups exercises back to back. Complete all exercises in this block, take the prescribed rest, then repeat.',
  triset: 'Do three exercises back to back to complete one round. Take the prescribed rest after the round, then repeat.',
  circuit: 'Complete every exercise in the circuit in order, then take the prescribed rest before the next round.',
};

// Bright yellow is unreadable on the light-mode page, so the warm-up accent
// drops to a darker goldenrod in light mode. Other block colours read fine.
const getBlockColor = (type) => {
  if (type === 'warmup') {
    const light = typeof document !== 'undefined' && document.documentElement.getAttribute('data-theme') === 'light';
    return light ? '#B8860B' : '#FFD60A';
  }
  return BLOCK_COLORS[type] || '#FF8C00';
};
const getBlockLabel = (type, label, sets = 1) => {
  let typeName = BLOCK_LABELS[type] || type?.toUpperCase() || 'Block';
  // Straight-set blocks pluralise off the actual set count: "Straight Set" vs "Straight Sets".
  if (type === 'regular' || type === 'standard') {
    typeName = `Straight Set${Number(sets) > 1 ? 's' : ''}`;
  }
  return label ? `${label} - ${typeName}` : typeName;
};

const formatRest = secs => `${Math.floor(secs / 60)}:${String(secs % 60).padStart(2, '0')}`;

function BlockRest({ label, seconds }) {
  return (
    <div className="workout-block-rest">
      <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
        <circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/>
      </svg>
      {label} · {formatRest(seconds)}
    </div>
  );
}

export default function WorkoutOverview({ workoutId, onBack, previewMode = false, prefillScheduleDate = null }) {
  const { token } = useAuth();
  const [data, setData] = useState(null);
  const [showAlternatives, setShowAlternatives] = useState(null);
  const [playing, setPlaying] = useState(false);
  const [openBlockHelp, setOpenBlockHelp] = useState(null);
  const [showSchedule, setShowSchedule] = useState(false);
  const [scheduleDate, setScheduleDate] = useState(() => prefillScheduleDate || localIso(new Date()));
  const [scheduling, setScheduling] = useState(false);
  const [scheduleTime, setScheduleTime] = useState('');
  const [scheduleMsg, setScheduleMsg] = useState('');
  const [swappedExercises, setSwappedExercises] = useState({});
  const [searchParams, setSearchParams] = useSearchParams();
  const [localSlot, setLocalSlot] = useState(null);
  const linkedOverview = searchParams.get('workout') === String(workoutId);
  const selectedSlot = linkedOverview ? Number(searchParams.get('slot')) : localSlot;
  const selectSlot = (id) => {
    if (!linkedOverview) {
      setLocalSlot(id);
      return;
    }
    const params = new URLSearchParams(searchParams);
    if (id) params.set('slot', String(id));
    else params.delete('slot');
    setSearchParams(params, { replace: true });
  };
  // Client dose overrides keyed by workout_exercise_id. Non-null values are
  // this-session-only duration targets the client picked for themselves -
  // they replace the coach's prescribed duration without touching modality.
  // Logged to workout_logs on complete so the coach sees what the client did.
  const [durationOverrides, setDurationOverrides] = useState({});

  useEffect(() => {
    fetch(`/api/explore/workouts/${workoutId}`, {
      headers: { Authorization: `Bearer ${token}` },
    })
      .then(r => r.json())
      .then(setData)
      .catch(console.error);
  }, [workoutId]);

  if (playing && data) {
    if (data.workout?.workout_type === 'follow_along') {
      return <FollowAlongPlayer workout={data.workout} completed={data.completed_today} onBack={() => setPlaying(false)} />;
    }
    // Apply client-side per-exercise overrides (swap + duration tweak) to
    // the exercise list before handing it to the player. The coach's
    // template is untouched on the server - these mutations are session-
    // scoped and get logged alongside the completion.
    const exercisesForPlayer = (data.exercises || []).map(ex => {
      const swap = swappedExercises[ex.id];
      let out = ex;
      if (swap) {
        out = {
          ...ex,
          name: swap.name,
          // Target and history belong to the original exercise, not the swap
          prescribed_weight: null,
          last_logged: null,
          // Alt's own metric overrides win over the primary's
          reps: swap.reps || ex.reps,
          duration_secs: swap.duration_secs ?? ex.duration_secs,
          meta_duration_secs: swap.duration_secs ?? ex.meta_duration_secs,
          tracking_type: swap.tracking_type || ex.tracking_type,
          meta_tracking_type: swap.tracking_type || ex.meta_tracking_type,
          interval_structure: Array.isArray(swap.interval_structure) && swap.interval_structure.length > 0
            ? swap.interval_structure
            : ex.interval_structure,
          thumbnail_url: swap.thumbnail_url || ex.thumbnail_url,
          demo_video_url: swap.demo_video_url || null,
          demo_still_url: swap.demo_still_url || null,
          demo_variation: swap.demo_variation || null,
          demo_setup_only: swap.demo_setup_only || false,
          _swapped_to: swap.name,
        };
      }
      // Client duration override stacks on top of swap.
      if (durationOverrides[ex.id] != null) {
        out = {
          ...out,
          duration_secs: durationOverrides[ex.id],
          meta_duration_secs: durationOverrides[ex.id],
          _client_duration_override: durationOverrides[ex.id],
        };
      }
      return out;
    });
    return <WorkoutPlayer workout={data.workout} exercises={exercisesForPlayer} completed={data.completed_today} onBack={() => setPlaying(false)} />;
  }

  if (!data) return (
    <div className="page-content" style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', minHeight: '60vh' }}>
      <div className="spinner" />
    </div>
  );

  // Defensive: if the API returned an error payload or missing fields,
  // render a friendly fallback instead of crashing on destructure.
  if (data.error || !data.workout || !Array.isArray(data.exercises)) {
    return (
      <div className="page-content" style={{ padding: 24, textAlign: 'center' }}>
        <h2 style={{ fontSize: 18, fontWeight: 700, marginBottom: 8 }}>Workout unavailable</h2>
        <p style={{ fontSize: 13, color: 'var(--text-secondary)', marginBottom: 20 }}>
          {data.error || "We couldn't load this workout. Please try again."}
        </p>
        <button
          onClick={onBack}
          style={{
            padding: '10px 20px', borderRadius: 10, border: 'none',
            background: 'var(--accent)', color: '#fff',
            fontSize: 14, fontWeight: 700, cursor: 'pointer',
          }}
        >Back</button>
      </div>
    );
  }

  const { workout, exercises } = data;
  const isFollowAlong = workout?.workout_type === 'follow_along';

  const groups = getWorkoutBlocks(exercises, workout.block_settings);
  const sections = getWorkoutSections(groups);
  const hasWarmup = sections.some(section => section.warmup);
  const plannedRoundRest = getWorkoutSteps(groups).filter(step => step.endsRound);
  const mainExerciseStill = !isFollowAlong && groups
    .filter(group => !['warmup', 'notes'].includes(group.type))
    .flatMap(group => group.exercises)
    .find(ex => ex.demo_still_url && !ex.demo_setup_only)?.demo_still_url;

  const formatDurationSecs = (secs) => {
    if (!secs || secs <= 0) return '';
    if (secs >= 60 && secs % 60 === 0) return `${secs / 60} min`;
    if (secs >= 60) {
      const m = Math.floor(secs / 60);
      const s = secs % 60;
      return `${m}:${String(s).padStart(2, '0')}`;
    }
    return `${secs}s`;
  };

  const formatTracking = (ex) => {
    // Interval phase list trumps every other metric display. A cardio row
    // with phases gets a short summary like "5 phases · 40 min" or
    // "5 × (3:00 / 2:00)". Player steps through the phases.
    if (Array.isArray(ex.interval_structure) && ex.interval_structure.length > 0) {
      return formatIntervalSummary(ex.interval_structure);
    }
    const tt = ex.meta_tracking_type || ex.tracking_type || 'Repetitions';
    const val = String(ex.reps || '');
    const sideRaw = ex.meta_per_side || ex.per_side;
    const side = sideRaw != null ? String(sideRaw) : '';
    const sideLabel = side && side !== 'none' ? ` / ${side.replace(/_/g, ' ')}` : '';
    const looksLikeTime = val.includes(':') || val.endsWith('s') || val.endsWith('m');
    if (tt === 'Duration' || tt === 'duration' || looksLikeTime) {
      // Prefer explicit duration_secs over whatever is in reps (which may
      // just be a leftover default like "10" for cardio rows).
      const durSecs = ex.meta_duration_secs || ex.duration_secs;
      if (durSecs) return formatDurationSecs(durSecs) + sideLabel;
      return val + sideLabel;
    }
    if (tt === 'Calories' || tt === 'calories') return val + ' cal' + sideLabel;
    if (tt === 'Distance' || tt === 'Meters') return val + 'm' + sideLabel;
    return /^to failure$/i.test(val) ? val + sideLabel : val + ' reps' + sideLabel;
  };

  // Render a concise human-readable summary of an interval phase list.
  // Collapses uniform patterns ("5 × 3:00 / 2:00") but falls back to a
  // phase count + total duration for irregular structures (pyramids).
  function formatIntervalSummary(phases) {
    const total = phases.reduce((s, p) => s + (Number(p.duration_secs) || 0), 0);
    const totalLabel = formatDurationSecs(total);
    if (phases.length === 1) {
      return totalLabel; // steady state / fartlek
    }
    // Detect uniform N × (work/rest) pattern: work phases share duration,
    // rest phases share duration, phases alternate work/rest.
    const workPhases = phases.filter(p => p.intensity !== 'rest');
    const restPhases = phases.filter(p => p.intensity === 'rest');
    if (workPhases.length > 1 && workPhases.every(p => p.duration_secs === workPhases[0].duration_secs) &&
        restPhases.every(p => p.duration_secs === (restPhases[0]?.duration_secs))) {
      const w = formatDurationSecs(workPhases[0].duration_secs);
      if (restPhases.length === 0) return `${workPhases.length} × ${w} (${totalLabel} total)`;
      const r = formatDurationSecs(restPhases[0].duration_secs);
      return `${workPhases.length} × ${w} / ${r} (${totalLabel} total)`;
    }
    return `${phases.length} phases · ${totalLabel}`;
  }

  const handleSwap = (originalExId, alt) => {
    setSwappedExercises(prev => ({ ...prev, [originalExId]: alt }));
    setShowAlternatives(null);
  };

  const handleResetSwap = (originalExId) => {
    setSwappedExercises(prev => {
      const next = { ...prev };
      delete next[originalExId];
      return next;
    });
    setShowAlternatives(null);
  };

  // Get display exercise (swapped or original)
  const getDisplayExercise = (ex) => {
    const swap = swappedExercises[ex.id];
    const durOverride = durationOverrides[ex.id];
    let out = ex;
    if (swap) {
      out = {
        ...ex,
        name: swap.name,
        // Target and history belong to the original exercise, not the swap
        prescribed_weight: null,
        last_logged: null,
        reps: swap.reps || ex.reps,
        duration_secs: swap.duration_secs ?? ex.duration_secs,
        meta_duration_secs: swap.duration_secs ?? ex.meta_duration_secs,
        tracking_type: swap.tracking_type || ex.tracking_type,
        meta_tracking_type: swap.tracking_type || ex.meta_tracking_type,
        interval_structure: Array.isArray(swap.interval_structure) && swap.interval_structure.length > 0
          ? swap.interval_structure
          : ex.interval_structure,
        thumbnail_url: swap.thumbnail_url || ex.thumbnail_url,
        demo_video_url: swap.demo_video_url || null,
        demo_still_url: swap.demo_still_url || null,
        demo_variation: swap.demo_variation || null,
        demo_setup_only: swap.demo_setup_only || false,
      };
    }
    if (durOverride != null) {
      out = { ...out, duration_secs: durOverride, meta_duration_secs: durOverride, _client_duration_override: durOverride };
    }
    return out;
  };

  const detailGroup = groups.find(group => group.exercises.some(ex => ex.id === selectedSlot));
  const detailExercise = detailGroup && getDisplayExercise(detailGroup.exercises.find(ex => ex.id === selectedSlot));

  return (
    <div className="page-content" style={{ paddingBottom: 100 }}>
      {/* Back + Actions row */}
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 16 }}>
        <button aria-label="Back" onClick={onBack} style={{
          width: 36, height: 36, borderRadius: '50%', background: 'var(--accent)',
          display: 'flex', alignItems: 'center', justifyContent: 'center', border: 'none', flexShrink: 0,
        }}>
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="#fff" strokeWidth="2.5"><polyline points="15 18 9 12 15 6"/></svg>
        </button>
        {/* Favourite heart - saves this workout to the client's Favourites tab */}
        <div style={{
          width: 40, height: 40, borderRadius: '50%', background: 'var(--bg-card)',
          display: 'flex', alignItems: 'center', justifyContent: 'center', border: '1px solid var(--divider)',
        }}>
          <FavButton
            itemType="workout"
            itemId={workout.id}
            itemTitle={workout.title}
            itemMeta={`${workout.duration_mins} mins · ${workout.body_parts || ''}`}
            size={18}
          />
        </div>
      </div>

      {/* Hero Card */}
      <div style={{
        background: 'var(--bg-card)', borderRadius: 16,
        marginBottom: 20, position: 'relative', overflow: 'hidden',
      }}>
        {/* Poster - full-width above the title. WorkoutThumb falls back to
            a light coloured gradient card with the workout title if no image. */}
        <WorkoutThumb
          title={workout.title}
          thumbnailUrl={workout.image_url || mainExerciseStill}
          aspectRatio="16/9"
          borderRadius={0}
          titleFontSize={28}
        />
        <div style={{ padding: '20px 20px 24px', position: 'relative' }}>
        <div style={{ position: 'absolute', top: -20, right: -20, width: 120, height: 120, borderRadius: '50%', border: '1px solid rgba(61,255,210,0.08)' }} />
        <h1 style={{ fontSize: 24, fontWeight: 800, marginBottom: 12, lineHeight: 1.2 }}>{workout.title}</h1>

        {/* Metadata */}
        <div style={{ display: 'flex', gap: 16, marginBottom: 12, flexWrap: 'wrap' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="var(--text-secondary)" strokeWidth="2"><circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/></svg>
            <span style={{ fontSize: 13, color: 'var(--text-secondary)' }}>{workout.duration_mins} mins</span>
          </div>
          {workout.intensity && (
            <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="var(--text-secondary)" strokeWidth="2"><path d="M18 20V10M12 20V4M6 20v-6"/></svg>
              <span style={{ fontSize: 13, color: 'var(--text-secondary)' }}>{workout.intensity}</span>
            </div>
          )}
          <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
            {isFollowAlong ? (
              <>
                <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="var(--text-secondary)" strokeWidth="2"><polygon points="23 7 16 12 23 17 23 7"/><rect x="1" y="5" width="15" height="14" rx="2"/></svg>
                <span style={{ fontSize: 13, color: 'var(--text-secondary)' }}>Follow Along Video</span>
              </>
            ) : (
              <>
                <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="var(--text-secondary)" strokeWidth="2"><path d="M16 4h2a2 2 0 012 2v14a2 2 0 01-2 2H6a2 2 0 01-2-2V6a2 2 0 012-2h2"/><rect x="8" y="2" width="8" height="4" rx="1"/></svg>
                <span style={{ fontSize: 13, color: 'var(--text-secondary)' }}>{exercises.length} exercises</span>
              </>
            )}
          </div>
        </div>

        {/* Body part tags */}
        {workout.body_parts && (
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginBottom: workout.description ? 12 : 0 }}>
            {workout.body_parts.split(',').map(p => (
              <span key={p} style={{
                fontSize: 11, background: 'rgba(255,140,0,0.1)', color: 'var(--accent)',
                padding: '4px 10px', borderRadius: 20, fontWeight: 600,
              }}>
                {p.trim()}
              </span>
            ))}
          </div>
        )}

        {/* Equipment - show as pills like body parts, more prominent than the old line */}
        {workout.equipment && (
          <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginBottom: workout.description ? 12 : 0, alignItems: 'center' }}>
            <span style={{ fontSize: 11, color: 'var(--text-tertiary)', fontWeight: 600, textTransform: 'uppercase', letterSpacing: 0.5, marginRight: 4 }}>
              Equipment:
            </span>
            {workout.equipment.split(',').map(e => (
              <span key={e} style={{
                fontSize: 11, background: 'rgba(61,255,210,0.1)', color: 'var(--accent-mint)',
                padding: '4px 10px', borderRadius: 20, fontWeight: 600,
              }}>
                {e.trim()}
              </span>
            ))}
          </div>
        )}

        {workout.description && (
          <p style={{ fontSize: 13, color: 'var(--text-secondary)', lineHeight: 1.5 }}>
            {workout.description}
          </p>
        )}
        </div>
      </div>

      {/* Start CTA - in flow right under the description (was pinned to the
          bottom, which sat awkwardly on the web app). */}
      <div style={{ display: 'flex', gap: 10, marginBottom: 24 }}>
        {previewMode ? (
          <button className="btn-primary" onClick={() => setShowSchedule(true)} style={{ fontSize: 17, flex: 1 }}>
            Add to Schedule
          </button>
        ) : (
          <button className="btn-primary" onClick={() => setPlaying(true)} style={{ fontSize: 17, flex: 1 }}>
            Start
          </button>
        )}
      </div>

      {/* Exercise List (skipped for follow-along workouts) */}
      {!isFollowAlong && sections.map(({ warmup, blocks }, sectionIndex) => (
        <section key={sectionIndex} className="workout-section">
          {hasWarmup && <h2 className="workout-section-heading">{warmup ? 'Warm-up' : 'Main workout'}</h2>}
          <div
            className={warmup ? 'workout-warmup-card' : undefined}
            style={warmup ? { '--block-color': getBlockColor('warmup') } : undefined}
          >
            {blocks.map(({ block: group, index: gi }) => {
              const soloRound = !group.runsRounds && ['superset', 'triset', 'giant', 'circuit'].includes(group.type);
              const displayType = soloRound ? 'standard' : group.type;
              const blockColor = getBlockColor(displayType);
              const blockLabel = getBlockLabel(displayType, group.label, group.sets);
              const blockHelp = BLOCK_HELP[displayType === 'regular' ? 'standard' : displayType];
              const hasNextBlock = gi < groups.length - 1;
              const roundSteps = plannedRoundRest.filter(step => step.blockIndex === gi);
              const betweenRounds = roundSteps.slice(0, -1);
              const finalRoundRest = roundSteps.at(-1)?.restSecs ?? 0;
              const uniformRoundRest = betweenRounds.length && betweenRounds.every(step => step.restSecs === betweenRounds[0].restSecs)
                ? betweenRounds[0].restSecs : 0;
              const uniformAfterEveryRound = uniformRoundRest > 0 && finalRoundRest === uniformRoundRest;

              return (
                <div
                  key={gi}
                  className={warmup ? 'workout-warmup-block' : `workout-block${group.type ? ' workout-labeled-block' : ''}`}
                  style={{ '--block-color': blockColor }}
                >
                  {/* Block header */}
                  {!warmup && group.type && (
                    <div style={{
                      display: 'flex', alignItems: 'center', justifyContent: 'space-between',
                      marginBottom: 12, paddingBottom: 8,
                      borderBottom: `1px solid var(--divider)`,
                    }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                        <div style={{
                          width: 8, height: 8, borderRadius: '50%',
                          background: blockColor,
                        }} />
                        <span style={{
                          fontSize: 13, fontWeight: 700, color: blockColor,
                          textTransform: 'uppercase', letterSpacing: 0.5,
                        }}>
                          {blockLabel}
                        </span>
                        {blockHelp && (
                          <button
                            type="button"
                            className="block-info"
                            aria-label={`About ${blockLabel}`}
                            aria-expanded={openBlockHelp === gi}
                            aria-controls={`block-help-${gi}`}
                            onClick={() => setOpenBlockHelp(openBlockHelp === gi ? null : gi)}
                          ><span aria-hidden="true">i</span></button>
                        )}
                      </div>
                      <span style={{ fontSize: 12, fontWeight: 500, color: 'var(--text-tertiary)' }}>
                        {group.sets} {group.runsRounds ? (group.sets === 1 ? 'round' : 'rounds') : (group.sets === 1 ? 'set' : 'sets')}
                      </span>
                    </div>
                  )}

                  {blockHelp && openBlockHelp === gi && (
                    <p id={`block-help-${gi}`} className="block-help">{blockHelp}</p>
                  )}

                  {warmup && group.label && !/^(?:[a-z]|warm[ -]?up)$/i.test(group.label) && (
                    <h3 className="workout-warmup-label">{group.label}</h3>
                  )}
                  {group.exercises.map((originalEx, exIdx) => {
                    const ex = getDisplayExercise(originalEx);
                    const isSwapped = !!swappedExercises[originalEx.id];
                    const positionLabel = getExerciseLabel(gi, exIdx, group.exercises.length, group.label);
                    const warmupRest = warmup ? getWarmupRest(originalEx, group) : null;
                    const hasNextExercise = exIdx < group.exercises.length - 1 || hasNextBlock;

                    return (
                      <div
                        key={originalEx.id}
                        onClick={() => selectSlot(ex.id)}
                        style={{
                          display: 'flex', alignItems: 'center', gap: 12, padding: '12px 0',
                          borderBottom: '1px solid rgba(255,255,255,0.04)',
                          cursor: 'pointer',
                        }}
                      >
                        {(!warmup || (ex.demo_variation && ex.thumbnail_url)) && (
                          <ExerciseThumb
                            name={ex.name}
                            thumbnailUrl={ex.demo_variation ? ex.thumbnail_url : undefined}
                            label={positionLabel}
                            color={blockColor}
                            size={42}
                            borderRadius={8}
                          />
                        )}

                        {/* Content */}
                        <div style={{ flex: 1, minWidth: 0 }}>
                          <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginBottom: 2 }}>
                            <p style={{ fontSize: 14, fontWeight: 600 }}>{ex.name}</p>
                            {isSwapped && (
                              <span style={{
                                fontSize: 9, fontWeight: 700, color: blockColor || 'var(--accent)',
                                background: `${blockColor || 'var(--accent)'}20`,
                                padding: '1px 6px', borderRadius: 4, textTransform: 'uppercase',
                              }}>swapped</span>
                            )}
                          </div>
                          <p style={{ fontSize: 12, color: 'var(--text-secondary)' }}>
                            {warmup && Number(ex.sets) > 1 ? `${ex.sets} sets · ` : ''}
                            {formatTracking(ex)}
                          </p>
                          {warmupRest?.betweenSets > 0 && (
                            <p className="workout-warmup-rest">Rest {formatRest(warmupRest.betweenSets)} between sets</p>
                          )}
                          {warmupRest?.after > 0 && hasNextExercise && (
                            <p className="workout-warmup-rest">Rest {formatRest(warmupRest.after)} after this exercise</p>
                          )}
                          {(ex.tempo || ex.modality) && (
                            <p style={{ fontSize: 11, color: 'var(--text-tertiary)', marginTop: 2 }}>
                              {[ex.tempo, ex.modality].filter(Boolean).join(' - ')}
                            </p>
                          )}
                          {formatEffort(ex) && (
                            <p style={{ fontSize: 11, color: 'var(--text-secondary)', marginTop: 2 }}>
                              Effort: {formatEffort(ex)}
                            </p>
                          )}
                          {(formatTargetWeight(ex) || formatLastLogged(ex)) && (
                            <p style={{ fontSize: 11, marginTop: 2 }}>
                              {formatTargetWeight(ex) && (
                                <span style={{ color: 'var(--accent)', fontWeight: 700 }}>Target {formatTargetWeight(ex)}</span>
                              )}
                              {formatTargetWeight(ex) && formatLastLogged(ex) && <span style={{ color: 'var(--text-tertiary)' }}> · </span>}
                              {formatLastLogged(ex) && (
                                <span style={{ color: 'var(--text-tertiary)' }}>Last {formatLastLogged(ex)}</span>
                              )}
                            </p>
                          )}
                        </div>

                        {/* Swap button */}
                        {originalEx.alternatives && originalEx.alternatives.length > 0 && (
                          <button
                            onClick={(e) => { e.stopPropagation(); setShowAlternatives({ ...originalEx, _label: positionLabel, _color: blockColor || '#FF8C00' }); }}
                            style={{
                              background: 'none', border: 'none', padding: 6, cursor: 'pointer',
                              color: isSwapped ? (blockColor || 'var(--accent)') : 'var(--text-tertiary)',
                              opacity: isSwapped ? 1 : 0.5,
                            }}
                          >
                            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                              <path d="M1 4v6h6M23 20v-6h-6"/><path d="M20.49 9A9 9 0 005.64 5.64L1 10m22 4l-4.64 4.36A9 9 0 013.51 15"/>
                            </svg>
                          </button>
                        )}
                      </div>
                    );
                  })}

                  {uniformRoundRest > 0 && (
                    <BlockRest label={uniformAfterEveryRound ? 'Rest after each round' : 'Rest between rounds'} seconds={uniformRoundRest} />
                  )}
                  {uniformRoundRest === 0 && betweenRounds.filter(step => step.restSecs > 0).map(step => (
                    <BlockRest key={step.round} label={`Rest after round ${step.round}`} seconds={step.restSecs} />
                  ))}
                  {finalRoundRest > 0 && !uniformAfterEveryRound && (
                    <BlockRest label={group.sets > 1 ? 'Rest after the final round' : 'Rest after the round'} seconds={finalRoundRest} />
                  )}
                  {!group.runsRounds && group.type && group.restAfter > 0 && hasNextBlock && (
                    <BlockRest label={warmup ? 'Rest before the next block' : 'Rest'} seconds={group.restAfter} />
                  )}
                </div>
              );
            })}
          </div>
        </section>
      ))}

      {/* Alternatives Bottom Sheet */}
      {showAlternatives && (
        <div style={{
          position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.6)', zIndex: 200,
          display: 'flex', alignItems: 'flex-end',
        }} onClick={() => setShowAlternatives(null)}>
          <div style={{
            background: 'var(--bg-card)', borderRadius: '20px 20px 0 0', width: '100%',
            maxWidth: 480, margin: '0 auto', padding: '12px 16px 32px',
            maxHeight: '60vh', overflow: 'auto',
          }} onClick={e => e.stopPropagation()}>
            <div style={{ width: 40, height: 4, borderRadius: 2, background: 'var(--divider)', margin: '0 auto 16px' }} />
            <h3 style={{ fontSize: 18, fontWeight: 700, textAlign: 'center', marginBottom: 4 }}>Swap Exercise</h3>
            <p style={{ fontSize: 12, color: 'var(--text-tertiary)', textAlign: 'center', marginBottom: 16 }}>
              Choose an alternative for this exercise
            </p>

            {/* Current / Primary */}
            <p style={{ fontSize: 11, fontWeight: 700, color: 'var(--accent-orange)', marginBottom: 8, letterSpacing: 0.5 }}>
              {swappedExercises[showAlternatives.id] ? 'ORIGINAL' : 'CURRENT'}
            </p>
            <div
              onClick={() => handleResetSwap(showAlternatives.id)}
              style={{
                display: 'flex', alignItems: 'center', gap: 12, padding: '12px',
                borderRadius: 12, marginBottom: 16, cursor: 'pointer',
                background: !swappedExercises[showAlternatives.id] ? 'rgba(255,140,0,0.08)' : 'transparent',
                border: !swappedExercises[showAlternatives.id] ? '1px solid rgba(255,140,0,0.2)' : '1px solid var(--divider)',
              }}
            >
              <ExerciseThumb name={showAlternatives.name} label={showAlternatives._label} color={showAlternatives._color} size={48} borderRadius={10} />
              <div style={{ flex: 1 }}>
                <p style={{ fontSize: 14, fontWeight: 600 }}>{showAlternatives.name}</p>
                <p style={{ fontSize: 12, color: 'var(--text-secondary)' }}>{formatTracking(showAlternatives)}</p>
              </div>
              {!swappedExercises[showAlternatives.id] && (
                <div style={{
                  width: 22, height: 22, borderRadius: '50%', background: 'var(--accent)',
                  display: 'flex', alignItems: 'center', justifyContent: 'center',
                }}>
                  <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="#fff" strokeWidth="3"><polyline points="20 6 9 17 4 12"/></svg>
                </div>
              )}
            </div>

            {/* Alternatives */}
            <p style={{ fontSize: 11, fontWeight: 700, color: 'var(--text-tertiary)', marginBottom: 8, letterSpacing: 0.5 }}>ALTERNATIVES</p>
            {showAlternatives.alternatives.map((alt) => {
              const isSelected = swappedExercises[showAlternatives.id]?.id === alt.id;
              return (
                <div
                  key={alt.id}
                  onClick={() => handleSwap(showAlternatives.id, alt)}
                  style={{
                    display: 'flex', alignItems: 'center', gap: 12, padding: '12px',
                    borderRadius: 12, marginBottom: 8, cursor: 'pointer',
                    background: isSelected ? 'rgba(255,140,0,0.08)' : 'transparent',
                    border: isSelected ? '1px solid rgba(255,140,0,0.2)' : '1px solid var(--divider)',
                    transition: 'all 0.15s ease',
                  }}
                >
                  <ExerciseThumb name={alt.name} size={48} borderRadius={10} />
                  <div style={{ flex: 1 }}>
                    <p style={{ fontSize: 14, fontWeight: 600 }}>{alt.name}</p>
                    <p style={{ fontSize: 12, color: 'var(--text-secondary)' }}>
                      {alt.reps || showAlternatives.reps} reps
                    </p>
                  </div>
                  {isSelected ? (
                    <div style={{
                      width: 22, height: 22, borderRadius: '50%', background: 'var(--accent)',
                      display: 'flex', alignItems: 'center', justifyContent: 'center',
                    }}>
                      <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="#fff" strokeWidth="3"><polyline points="20 6 9 17 4 12"/></svg>
                    </div>
                  ) : (
                    <span style={{
                      fontSize: 11, fontWeight: 600, color: 'var(--accent)',
                      padding: '4px 10px', borderRadius: 20,
                      background: 'rgba(255,140,0,0.1)',
                    }}>Use</span>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* Exercise Detail Modal */}
      {detailExercise && (
        <ExerciseDetailModal
          exercise={detailExercise}
          keepTabsVisible={linkedOverview}
          showExerciseRest={!detailGroup.runsRounds && detailGroup.type !== 'warmup'}
          onClose={() => selectSlot(null)}
          onSwap={(alt) => {
            if (alt === null) {
              handleResetSwap(detailExercise.id);
            } else {
              handleSwap(detailExercise.id, alt);
            }
          }}
          clientDurationOverride={durationOverrides[detailExercise.id] ?? null}
          onSetDurationOverride={(secs) => {
            setDurationOverrides(prev => {
              const next = { ...prev };
              if (secs == null) delete next[detailExercise.id];
              else next[detailExercise.id] = secs;
              return next;
            });
          }}
        />
      )}

      {/* Add to Schedule bottom sheet */}
      {showSchedule && (
        <div
          onClick={() => { if (!scheduling) { setShowSchedule(false); setScheduleMsg(''); } }}
          style={{
            position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.6)', zIndex: 200,
            display: 'flex', alignItems: 'flex-end',
          }}
        >
          <div
            onClick={e => e.stopPropagation()}
            style={{
              background: 'var(--bg-card)', borderRadius: '20px 20px 0 0',
              width: '100%', maxWidth: 480, margin: '0 auto', padding: '16px 20px 32px',
            }}
          >
            <div style={{ width: 40, height: 4, borderRadius: 2, background: 'var(--divider)', margin: '0 auto 16px' }} />
            <h3 style={{ fontSize: 18, fontWeight: 700, marginBottom: 6 }}>Add to Schedule</h3>
            <p style={{ fontSize: 13, color: 'var(--text-secondary)', marginBottom: 16 }}>
              Pick a day and an optional start time for <strong style={{ color: 'var(--text-primary)' }}>{workout.title}</strong>.
            </p>

            <label style={{ fontSize: 11, color: 'var(--text-tertiary)', fontWeight: 600, textTransform: 'uppercase', letterSpacing: 0.5, display: 'block', marginBottom: 6 }}>
              Date
            </label>
            <input
              type="date"
              value={scheduleDate}
              onChange={e => setScheduleDate(e.target.value)}
              style={{
                width: '100%', padding: '12px 14px', borderRadius: 10,
                border: '1px solid var(--divider)', background: 'var(--bg-primary)',
                color: 'var(--text-primary)', fontSize: 15, marginBottom: 8,
                colorScheme: 'dark',
              }}
            />

            {/* Quick shortcuts */}
            <div style={{ display: 'flex', gap: 8, marginBottom: 16 }}>
              {[
                { label: 'Today', offset: 0 },
                { label: 'Tomorrow', offset: 1 },
                { label: 'In 3 days', offset: 3 },
                { label: 'Next week', offset: 7 },
              ].map(opt => (
                <button
                  key={opt.label}
                  onClick={() => {
                    const d = new Date();
                    d.setDate(d.getDate() + opt.offset);
                    setScheduleDate(localIso(d));
                  }}
                  style={{
                    flex: 1, padding: '8px 4px', borderRadius: 8,
                    background: 'var(--bg-primary)', border: '1px solid var(--divider)',
                    color: 'var(--text-secondary)', fontSize: 11, fontWeight: 600, cursor: 'pointer',
                  }}
                >{opt.label}</button>
              ))}
            </div>

            <label htmlFor="new-workout-time" style={{ display: 'block', fontSize: 13, marginBottom: 6 }}>
              Start time (optional)
            </label>
            <input
              id="new-workout-time" type="time" value={scheduleTime}
              onChange={e => setScheduleTime(e.target.value)}
              style={{
                width: '100%', maxWidth: '100%', minWidth: 0, boxSizing: 'border-box',
                appearance: 'none', minHeight: 44, padding: '8px 12px', borderRadius: 10,
                border: '1px solid var(--divider)', background: 'var(--bg-primary)',
                color: 'var(--text-primary)', fontSize: 16, marginBottom: 16,
              }}
            />

            {scheduleMsg && (
              <p style={{ fontSize: 13, color: 'var(--accent-mint)', textAlign: 'center', marginBottom: 10 }}>
                {scheduleMsg}
              </p>
            )}

            <button
              onClick={async () => {
                setScheduling(true);
                try {
                  const res = await fetch('/api/schedule', {
                    method: 'POST',
                    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
                    body: JSON.stringify({ workout_id: workout.id, scheduled_date: scheduleDate, scheduled_time: scheduleTime || null }),
                  });
                  if (res.ok) {
                    setScheduleMsg(`Added to ${scheduleDate}`);
                    setTimeout(() => { setShowSchedule(false); setScheduleMsg(''); }, 900);
                  } else {
                    const data = await res.json().catch(() => ({}));
                    setScheduleMsg(data.error || 'Could not add the workout. Try again.');
                  }
                } catch (err) {
                  setScheduleMsg('Network error');
                }
                setScheduling(false);
              }}
              disabled={scheduling || !scheduleDate}
              className="btn-primary"
              style={{ fontSize: 15, opacity: scheduling ? 0.5 : 1 }}
            >
              {scheduling ? 'Adding…' : 'Add to Schedule'}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
