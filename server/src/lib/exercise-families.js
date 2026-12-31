import pool from '../db/pool.js';

const FAMILIES = [
  {
    name: 'Cossack Squat',
    base: 65,
    bodyweightName: 'Cossack Squat (Bodyweight)',
    weightedId: 1416,
    legacyVideo: '771322608',
    neutral: [1359, 1569, 1575],
    weighted: [1376, 1385, 1416, 1480, 1543, 1594, 1627, 1629],
  },
  {
    name: 'Bulgarian Split Squat',
    base: 51,
    bodyweightName: 'Bulgarian Split Squat (Bodyweight)',
    weightedName: 'Bulgarian Split Squat (Weighted)',
    legacyVideo: '771314689',
    neutral: [1090, 1451, 1801],
    weighted: [],
  },
  {
    name: 'Front Foot Elevated Split Squat',
    base: 2085,
    bodyweightId: 2085,
    weightedId: 2087,
    legacyVideo: '768740397',
    neutral: [],
    weighted: [1475, 1491],
  },
];

export function loadExerciseFamilies() {
  const rows = pool.query(`
    SELECT e.id, e.name, e.body_part, e.equipment, e.description, e.exercise_type,
           e.tags, e.demo_video_url, COALESCE(s.square_url, e.thumbnail_url) AS thumbnail_url,
           s.wide_url AS demo_still_url
    FROM exercises e
    LEFT JOIN exercise_demo_stills s ON s.exercise_id = e.id AND s.source_url = e.demo_video_url
    WHERE e.status = 'published' AND (
      e.id IN (65, 51, 1416, 2085, 2087) OR e.name IN (
        'Cossack Squat (Bodyweight)', 'Bulgarian Split Squat (Bodyweight)', 'Bulgarian Split Squat (Weighted)'
      )
    )
  `).rows;

  return FAMILIES.flatMap(family => {
    const base = rows.find(row => row.id === family.base);
    const bodyweight = rows.find(row => row.id === family.bodyweightId || row.name === family.bodyweightName);
    const weighted = rows.find(row => row.id === family.weightedId || row.name === family.weightedName);
    if (!base || !bodyweight || !weighted) return [];
    const variants = [
      {
        ...bodyweight,
        demo_variation: 'Bodyweight',
        demo_setup_only: bodyweight.demo_video_url === 'https://vimeo.com/771314689#t=7s&end=32s'
          || (family.base === 2085 && bodyweight.demo_video_url?.includes('vimeo.com/789365651')),
      },
      { ...weighted, body_part: weighted.body_part || base.body_part, demo_variation: 'Weighted' },
    ];
    const ids = new Set([base.id, ...variants.map(row => row.id), ...family.neutral, ...family.weighted]);
    return [{ ...family, ids, variants }];
  });
}

// Search terms such as "weighted cossack squat" still match every legacy row
// in that family, while the resulting card opens on the requested variation.
export function exerciseLibrarySearch(search) {
  const original = String(search || '').trim();
  const query = original
    .replace(/^(?:lightly\s+)?(?:weighted|unweighted|body\s*weight)\s+/i, '')
    .replace(/\s+(?:lightly\s+)?(?:weighted|unweighted|body\s*weight)$/i, '');
  if (/^(?:rear|back)[ -]foot[ -]elevated split squats?$/i.test(query)) return 'Bulgarian Split Squat';
  const frontStep = query.replace(/^front[ -]foot[ -]elevated/i, 'Front Foot Elevated');
  return /^(?:cossack(?: squats?)?|(?:bulgarian|front foot elevated) split squats?)$/i.test(frontStep)
    ? frontStep : original;
}

export function groupExerciseResults(rows, families, search) {
  const onlyBodyweight = /\b(?:unweighted|body\s*weight)\b/i.test(search || '');
  const wantsWeighted = !onlyBodyweight && /\bweighted\b/i.test(search || '');
  const seen = new Set();

  return rows.flatMap(row => {
    const family = families.find(item => item.ids.has(row.id));
    if (!family) return [row];
    if (seen.has(family.base)) return [];
    seen.add(family.base);

    const [bodyweight, weighted] = family.variants;
    const selected = wantsWeighted ? weighted : bodyweight;
    return [{
      ...selected,
      id: family.base,
      name: family.name,
      thumbnail_url: selected.thumbnail_url || weighted.thumbnail_url,
      selected_variant_id: selected.id,
      variants: family.variants,
    }];
  });
}

function prescribedVariation(row, family, id) {
  const [bodyweight, weighted] = family.variants;
  const name = row.name || '';
  const target = String(row.prescribed_weight || '').trim();
  const notes = row.notes || '';

  if ((id === bodyweight.id && id !== family.base)
    || /\b(?:unweighted|body\s*weight)\b/i.test(`${name} ${target}`)
    || /^\s*(?:load:\s*)?(?:unweighted|body\s*weight)\b/i.test(notes)) return bodyweight;
  if (id === weighted.id || family.weighted.includes(id)) return weighted;

  // Legacy workouts can prescribe load in the notes while using the same
  // exercise ID. Historical logs are independent of the coach's current target.
  const numericTarget = Number.parseFloat(target);
  if (/\bload:\s*(?:db|kb|barbell|weighted)(?:\b|_)/i.test(notes)
    || /\b(?:choose|hold|add|use|increase) (?:a |the )?(?:light |moderate |heavy )?(?:weight|dumbbells?|kettlebells?)\b/i.test(notes)
    || numericTarget > 0
    || /\b(?:db|kb|dumbbells?|kettlebells?|weighted)(?:\b|_)/i.test(target)) return weighted;

  return bodyweight;
}

export function attachExerciseFamilyDemos(exercises, families) {
  const withDemo = (row, id) => {
    if (!row) return row;
    const family = families.find(item => item.ids.has(id));
    if (!family) return row;
    const variant = prescribedVariation(row, family, id);
    const source = row.demo_video_url;
    // Some personalised workouts carry their own demo. Preserve a coach's
    // custom source while replacing snapshots of the shared legacy recording.
    if (source && source !== variant.demo_video_url
      && !family.variants.some(item => item.demo_video_url === source)
      && !new RegExp(`vimeo\\.com/(?:video/|manage/videos/)?${family.legacyVideo}(?:[/?#]|$)`).test(source)) {
      return row;
    }

    return {
      ...row,
      demo_video_url: variant.demo_video_url,
      thumbnail_url: variant.thumbnail_url,
      demo_still_url: variant.demo_still_url,
      demo_variation: variant.demo_variation,
      demo_setup_only: variant.demo_setup_only,
    };
  };

  return exercises.map(row => {
    const exercise = withDemo(row, row?.exercise_id);
    if (!Array.isArray(exercise?.alternatives)) return exercise;
    return {
      ...exercise,
      alternatives: exercise.alternatives.map(alt => withDemo(alt, alt.alternative_id)),
    };
  });
}
