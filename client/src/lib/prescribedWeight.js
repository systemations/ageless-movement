// Helpers for the coach's target weight on a workout exercise and the
// client's last logged sets for it (sent by GET /api/explore/workouts/:id).

// "60" -> "60 kg", "57.5kg" -> "57.5 kg", "bodyweight" stays as written.
export function formatTargetWeight(ex) {
  const raw = ex?.prescribed_weight == null ? '' : String(ex.prescribed_weight).trim();
  if (!raw) return '';
  const m = raw.match(/^(\d+(?:[.,]\d+)?)\s*(kg|kgs)?$/i);
  return m ? `${m[1].replace(',', '.')} kg` : raw;
}

// Number to prefill the log with, or null when the target is not a plain number.
export function targetWeightNumber(ex) {
  const raw = ex?.prescribed_weight == null ? '' : String(ex.prescribed_weight).trim();
  const m = raw.match(/^(\d+(?:[.,]\d+)?)\s*(kg|kgs)?$/i);
  return m ? parseFloat(m[1].replace(',', '.')) : null;
}

const shortDate = (iso) => {
  const d = new Date(`${iso}T00:00:00`);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleDateString('en-AU', { day: 'numeric', month: 'short' });
};

// "57.5 kg x 8 (28 Dec)" from the heaviest set of the last session, or ''.
export function formatLastLogged(ex) {
  const sets = ex?.last_logged?.sets;
  if (!Array.isArray(sets) || sets.length === 0) return '';
  const top = sets.reduce((a, b) => ((Number(b.weight) || 0) > (Number(a.weight) || 0) ? b : a), sets[0]);
  const w = Number(top.weight) || 0;
  if (w <= 0) return '';
  const when = shortDate(ex.last_logged.date);
  return `${w} kg x ${top.reps}${when ? ` (${when})` : ''}`;
}

// Weight to prefill for a given set: the target if numeric, else what was
// lifted on that set last time, else 0.
export function prefillWeight(ex, setIndex) {
  const target = targetWeightNumber(ex);
  if (target != null) return target;
  const sets = ex?.last_logged?.sets;
  if (Array.isArray(sets) && sets.length) {
    const s = sets[Math.min(setIndex, sets.length - 1)];
    return Number(s?.weight) || 0;
  }
  return 0;
}

// The effort the coach asked for, from reps in reserve (RIR) and RPE:
// "2 reps in reserve", "RPE 8", or both joined with " · ". '' when neither is set.
export function formatEffort(ex) {
  const num = (v) => (v == null || v === '' || Number.isNaN(Number(v)) ? null : Number(v));
  const rir = num(ex?.rir);
  const rpe = num(ex?.rpe);
  const parts = [];
  if (rir != null && rir >= 0) parts.push(`${rir} ${rir === 1 ? 'rep' : 'reps'} in reserve`);
  if (rpe != null && rpe > 0) parts.push(`RPE ${rpe}`);
  return parts.join(' · ');
}
