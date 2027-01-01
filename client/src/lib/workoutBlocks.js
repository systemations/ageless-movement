const ROUND_BLOCKS = new Set(['superset', 'triset', 'giant', 'circuit']);

function blockType(type) {
  if (type === 'tri_set') return 'triset';
  if (type === 'giant_set') return 'giant';
  return type;
}

function seconds(value) {
  if (value == null || value === '') return null;
  const clock = typeof value === 'string' && value.match(/^(\d+):(\d{2})$/);
  const total = clock ? Number(clock[1]) * 60 + Number(clock[2]) : Number(value);
  return Number.isFinite(total) && total >= 0 ? total : null;
}

function setCount(exercise) {
  return Math.max(1, Math.trunc(Number(exercise.sets)) || 1);
}

function parseSettings(value) {
  try {
    const parsed = typeof value === 'string' ? JSON.parse(value) : value;
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export function getWorkoutBlocks(exercises, blockSettings) {
  const settings = parseSettings(blockSettings);
  const blocks = [];

  for (const exercise of exercises) {
    const type = blockType(exercise.group_type);
    const rawLabel = exercise.group_label?.trim();
    // Some imports use B1/B2/B3, or put the same qualifier on each slot.
    // Leave sub-labels like A1A alone so a standalone opener stays separate.
    const label = ROUND_BLOCKS.has(type)
      ? rawLabel?.replace(/^([A-Z]+)\d+(\s+\([^()]+\))?$/i, '$1$2')
      : rawLabel;
    const last = blocks.at(-1);

    if (label && last?.label === label && last.type === type) {
      last.exercises.push(exercise);
    } else {
      blocks.push({ type, label, exercises: [exercise] });
    }
  }

  return blocks.map(block => {
    const first = block.exercises[0];
    const config = settings.find(item => item?.label === block.label);
    const rounds = Number(config?.settings?.rounds);
    const configuredRounds = block.type === 'circuit' && Number.isInteger(rounds) && rounds > 0 && rounds <= 50
      ? rounds : 0;
    const runsRounds = ROUND_BLOCKS.has(block.type) && (block.exercises.length > 1 || configuredRounds > 0);
    const savedRests = block.exercises.map(exercise => seconds(exercise.rest_secs));
    const roundRest = savedRests.findLast(secs => secs > 0) ?? 0;

    return {
      ...block,
      runsRounds,
      configured: Boolean(config),
      configuredRounds,
      sets: runsRounds ? configuredRounds || Math.max(...block.exercises.map(setCount)) : setCount(first),
      restBetweenRounds: runsRounds ? (config ? seconds(config.settings?.restBetweenRounds) ?? 0 : roundRest) : 0,
      restAfter: config
        ? seconds(config.restAfter) ?? 0
        : block.type === 'warmup' ? 0
          : runsRounds ? roundRest : savedRests[0] ?? 30,
    };
  });
}

export function getWorkoutSections(blocks) {
  const sections = [];
  blocks.forEach((block, index) => {
    const warmup = block.type === 'warmup';
    if (sections.at(-1)?.warmup !== warmup) sections.push({ warmup, blocks: [] });
    sections.at(-1).blocks.push({ block, index });
  });
  return sections;
}

export function getWarmupRest(exercise, block) {
  const rest = seconds(exercise.rest_secs) ?? 0;
  // The personal builder stores transition rest separately from block rest.
  if (block.configured) return { betweenSets: 0, after: rest };
  if (setCount(exercise) > 1) return { betweenSets: rest, after: 0 };
  // Older coach rows used the same 30 for the default and an entered value.
  // New coach and imported rows record when the value was actually specified.
  const after = rest === 30 && !exercise.rest_is_explicit ? 0 : rest;
  return { betweenSets: 0, after };
}

export function getWorkoutSteps(blocks) {
  return blocks.flatMap((block, blockIndex) => {
    const hasNextBlock = blockIndex < blocks.length - 1;
    if (block.type === 'warmup') {
      return block.exercises.flatMap((exercise, exerciseIndex) => {
        const { betweenSets, after } = getWarmupRest(exercise, block);
        const lastExercise = exerciseIndex === block.exercises.length - 1;
        const transitionRest = lastExercise && !hasNextBlock
          ? 0 : after + (lastExercise ? block.restAfter : 0);
        const base = { exercise, exerciseIndex, block, blockIndex, round: null };
        if (!betweenSets) return [{ ...base, restSecs: transitionRest }];
        const sets = setCount(exercise);
        return Array.from({ length: sets }, (_, index) => ({
          ...base, setNumber: index + 1, restSecs: index < sets - 1 ? betweenSets : transitionRest,
        }));
      });
    }

    if (!block.runsRounds) {
      return block.exercises.map((exercise, exerciseIndex) => ({
        exercise, exerciseIndex, block, blockIndex, round: null,
        restSecs: seconds(exercise.rest_secs) ?? 30,
      }));
    }

    const steps = [];
    for (let round = 1; round <= block.sets; round++) {
      // An explicit circuit round count applies to the full circuit. Legacy
      // rounds still respect each exercise's own set count.
      const exercises = block.configuredRounds
        ? block.exercises : block.exercises.filter(exercise => setCount(exercise) >= round);
      const isLastRound = round === block.sets;
      const betweenExercises = block.configured
        ? exercises.slice(0, -1).reduce((total, exercise) => total + (seconds(exercise.rest_secs) ?? 0), 0)
        : 0;
      const restAfterRound = isLastRound
        ? (hasNextBlock ? block.restAfter + betweenExercises : 0)
        : block.restBetweenRounds + betweenExercises;
      exercises.forEach((exercise, index) => {
        const endsRound = index === exercises.length - 1;
        steps.push({
          exercise, exerciseIndex: block.exercises.indexOf(exercise), block, blockIndex, round, endsRound,
          restSecs: endsRound ? restAfterRound : 0,
        });
      });
    }
    return steps;
  });
}
