const ROUND_BLOCKS = new Set(['superset', 'triset', 'giant']);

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
    // Some program imports store a shared B, others store B1/B2/B3.
    const label = ROUND_BLOCKS.has(type) ? rawLabel?.replace(/^([A-Z]+)\d+$/i, '$1') : rawLabel;
    const last = blocks[blocks.length - 1];

    if (label && last?.label === label && last.type === type) {
      last.exercises.push(exercise);
    } else {
      blocks.push({ type, label, exercises: [exercise] });
    }
  }

  return blocks.map(block => {
    const first = block.exercises[0];
    const config = settings.find(item => item?.label === block.label);
    const runsRounds = ROUND_BLOCKS.has(block.type) && block.exercises.length > 1;
    const savedRest = block.exercises.map(exercise => seconds(exercise.rest_secs)).find(secs => secs != null);

    return {
      ...block,
      runsRounds,
      configured: Boolean(config),
      sets: runsRounds ? Math.max(...block.exercises.map(setCount)) : first.sets,
      restBetweenRounds: runsRounds
        ? (config ? seconds(config.settings?.restBetweenRounds) ?? 0 : savedRest ?? 0)
        : 0,
      restAfter: config
        ? seconds(config.restAfter) ?? 0
        : savedRest ?? (runsRounds ? 0 : 30),
    };
  });
}

export function getWorkoutSteps(blocks) {
  return blocks.flatMap((block, blockIndex) => {
    if (!block.runsRounds) {
      return block.exercises.map((exercise, exerciseIndex) => ({
        exercise, exerciseIndex, block, blockIndex, round: null,
        restSecs: seconds(exercise.rest_secs) ?? 30,
      }));
    }

    const steps = [];
    for (let round = 1; round <= block.sets; round++) {
      const exercises = block.exercises.filter(exercise => setCount(exercise) >= round);
      exercises.forEach((exercise, index) => {
        const endsRound = index === exercises.length - 1;
        let restSecs = block.configured ? seconds(exercise.rest_secs) ?? 0 : 0;
        if (endsRound) {
          restSecs = round < block.sets
            ? block.restBetweenRounds
            : blockIndex < blocks.length - 1 ? block.restAfter : 0;
        }
        steps.push({
          exercise, exerciseIndex: block.exercises.indexOf(exercise), block, blockIndex, round, endsRound, restSecs,
        });
      });
    }
    return steps;
  });
}
