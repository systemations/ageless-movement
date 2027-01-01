import pool from '../db/pool.js';
import { excludeHiddenDrafts } from './member-catalog.js';

export function shiftScheduleDate(date, days) {
  const target = new Date(date + 'T00:00:00Z');
  target.setUTCDate(target.getUTCDate() + days);
  return target.toISOString().slice(0, 10);
}

export function isScheduleDate(date) {
  return typeof date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(date)
    && Number.isFinite(Date.parse(date)) && shiftScheduleDate(date, 0) === date;
}

export function isWorkoutTime(time) {
  return typeof time === 'string' && /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(time);
}

export function writeWorkoutTime(userId, date, workoutId, time) {
  if (time == null) {
    pool.query('DELETE FROM user_workout_times WHERE user_id = ? AND scheduled_date = ? AND workout_id = ?',
      [userId, date, workoutId]);
    return;
  }
  pool.query(`
    INSERT INTO user_workout_times (user_id, scheduled_date, workout_id, scheduled_time)
    VALUES (?, ?, ?, ?)
    ON CONFLICT(user_id, scheduled_date, workout_id) DO UPDATE SET scheduled_time = excluded.scheduled_time
  `, [userId, date, workoutId, time]);
}

export function getPendingScheduledWorkouts(userId, date) {
  const completed = new Set(pool.query(
    'SELECT workout_id FROM workout_logs WHERE user_id = ? AND date = ? AND completed = 1',
    [userId, date],
  ).rows.map(row => row.workout_id));
  return getScheduledForDate(userId, date).filter(entry => entry.workout_id
    && !entry.completed && !completed.has(entry.workout_id));
}

// ─── Default weekday convention ─────────────────────────────────────────
// Programs carry a raw `day_number` on each workout - in older seeds that's
// literally "day N after enrollment starts", in newer seeds it matches
// calendar weekdays. Rather than trust the raw value we normalise at
// display time: sort a week's workouts by day_number, assign session
// indexes 1..N, and map each session to a weekday using this table.
//
//   1 workout per week  → Mon
//   2 workouts per week → Tue, Thu
//   3 workouts per week → Mon, Wed, Fri
//   4 workouts per week → Mon, Tue, Thu, Fri
//   5 workouts per week → Mon-Fri
//   6 workouts per week → Mon-Sat
//   7 workouts per week → Mon-Sun
//
// Weekday integers: 1 = Mon, 2 = Tue, ..., 7 = Sun. Clients can shift
// their own sessions away from the default via user_scheduled_workouts
// and workout_reschedules (the override paths below still work).
const DEFAULT_WEEKDAYS = {
  1: [1],
  2: [2, 4],
  3: [1, 3, 5],
  4: [1, 2, 4, 5],
  5: [1, 2, 3, 4, 5],
  6: [1, 2, 3, 4, 5, 6],
  7: [1, 2, 3, 4, 5, 6, 7],
};

function cleanDateStr(s) {
  if (!s) return null;
  // "YYYY-MM-DD" | "YYYY-MM-DDTHH:MM:SS.sssZ" | "YYYY-MM-DD HH:MM:SS"
  return String(s).split(/[T ]/)[0];
}

// Monday of the week containing the given date. JS getDay() returns
// 0 for Sun so we normalise to 1=Mon..7=Sun before subtracting.
function mondayOf(dateStr) {
  const clean = cleanDateStr(dateStr);
  const d = new Date(clean + 'T12:00:00'); // mid-day avoids DST edge cases
  const dow = d.getDay() === 0 ? 7 : d.getDay();
  d.setDate(d.getDate() - (dow - 1));
  return d;
}

function isoDate(d) {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

// Compute the calendar date for a program workout's scheduled session
// under the default-weekdays convention.
function computeSessionDate(startedAt, weekNumber, sessionIndex, workoutsPerWeek) {
  const mapping = DEFAULT_WEEKDAYS[workoutsPerWeek]
    || DEFAULT_WEEKDAYS[Math.max(1, Math.min(7, workoutsPerWeek || 3))];
  const weekday = mapping[Math.min(sessionIndex - 1, mapping.length - 1)];
  const week1Monday = mondayOf(startedAt);
  const target = new Date(week1Monday);
  target.setDate(week1Monday.getDate() + (weekNumber - 1) * 7 + weekday - 1);
  return isoDate(target);
}

// Helper: fetch workouts prescribed for a user on a given date.
// Two sources merged:
//   1. Program-driven -- if the user is enrolled in a program, its workouts
//      follow the program's weekday pattern once enrolled. Imported blocks
//      use the sheet's day offsets from the assigned start date.
//      Respects workout_reschedules:
//       - permanent overrides shift the day_number for all future weeks
//       - one-off overrides move a specific date's workout to a new date
//   2. user_scheduled_workouts -- explicit additive entries the client
//      added on top. These don't override the program; both show up together.
//
// Returns a flat array with a `source` field ('program' | 'user') so the
// UI can distinguish and gate remove-buttons accordingly.
export function getScheduledForDate(userId, date) {
  // Short-circuit: rest days have no prescribed or user-added workouts.
  // Logged workouts are still returned by the endpoint separately since those
  // represent history that cannot be un-done.
  const restDay = pool.query(
    'SELECT id FROM user_rest_days WHERE user_id = ? AND date = ?',
    [userId, date]
  ).rows[0];
  if (restDay) return [];

  // 1. Get all program workouts for this user's enrolments, then filter by
  //    computed date in JS using the default-weekdays convention.
  //    (Previous SQL used raw day_number as a literal day offset, which
  //    ignored the Tue/Thu + Mon/Wed/Fri default. We now normalise in JS.)
  const allProgramWorkouts = pool.query(`
    SELECT
      NULL AS schedule_id,
      ? AS scheduled_date,
      0 AS sort_order,
      0 AS completed,
      NULL AS completed_at,
      'program' AS source,
      w.id AS workout_id,
      w.title,
      w.description,
      w.duration_mins,
      w.intensity,
      w.body_parts,
      w.equipment,
      w.workout_type,
      w.image_url,
      w.video_url,
      w.program_id,
      w.week_number,
      w.day_number,
      p.title AS program_title,
      p.workouts_per_week,
      cp.id AS enrollment_id,
      cp.started_at,
      EXISTS (
        SELECT 1 FROM training_blocks tb
        WHERE tb.user_id = cp.user_id AND tb.program_id = cp.program_id
          AND tb.start_date = DATE(cp.started_at)
      ) AS has_dated_block
    FROM client_programs cp
    JOIN programs p ON cp.program_id = p.id
    JOIN workouts w ON w.program_id = cp.program_id
    WHERE cp.user_id = ? AND DATE(cp.started_at) <= ?
      AND ${excludeHiddenDrafts('w')}
    ORDER BY cp.id, w.week_number, w.day_number
  `, [date, userId, date]).rows;

  // Group workouts by (enrolment, week) so we can index sessions 1..N
  // within the week and map them to weekdays per DEFAULT_WEEKDAYS.
  const weekBuckets = new Map();
  for (const w of allProgramWorkouts) {
    const key = `${w.enrollment_id}|${w.week_number}`;
    if (!weekBuckets.has(key)) weekBuckets.set(key, []);
    weekBuckets.get(key).push(w);
  }

  const programWorkouts = [];
  for (const bucket of weekBuckets.values()) {
    bucket.sort((a, b) => a.day_number - b.day_number);
    bucket.forEach((w, idx) => {
      const sessionIndex = idx + 1;
      // Imported training blocks carry the sheet's actual day offsets.
      const start = new Date(cleanDateStr(w.started_at) + 'T12:00:00');
      start.setDate(start.getDate() + (w.week_number - 1) * 7 + w.day_number - 1);
      const target = w.has_dated_block
        ? isoDate(start)
        : computeSessionDate(w.started_at, w.week_number, sessionIndex, w.workouts_per_week);
      if (target === date) programWorkouts.push({ ...w, session_index: sessionIndex });
    });
  }

  // 2. Permanent reschedules: `new_day_number` is reinterpreted as the
  //    new target weekday (1=Mon..7=Sun). Compute the target date from
  //    started_at + week offset + weekday, in JS.
  const permRescheduleRows = pool.query(`
    SELECT
      w.id AS workout_id,
      w.title, w.description, w.duration_mins, w.intensity,
      w.body_parts, w.equipment, w.workout_type, w.image_url, w.video_url,
      w.program_id, w.week_number, w.day_number,
      p.title AS program_title,
      cp.id AS enrollment_id,
      cp.started_at,
      wr.new_day_number AS overridden_day
    FROM workout_reschedules wr
    JOIN workouts w ON wr.workout_id = w.id
    JOIN client_programs cp ON cp.program_id = w.program_id AND cp.user_id = wr.user_id
    JOIN programs p ON cp.program_id = p.id
    WHERE wr.user_id = ?
      AND wr.permanent = 1
      AND ${excludeHiddenDrafts('w')}
  `, [userId]).rows;

  const permanentMovedIn = [];
  for (const w of permRescheduleRows) {
    const weekday = Math.max(1, Math.min(7, w.overridden_day || 1));
    const monday = mondayOf(w.started_at);
    const target = new Date(monday);
    target.setDate(monday.getDate() + (w.week_number - 1) * 7 + (weekday - 1));
    if (isoDate(target) === date && date >= cleanDateStr(w.started_at)) {
      permanentMovedIn.push({
        schedule_id: null,
        scheduled_date: date,
        sort_order: 0,
        completed: 0,
        completed_at: null,
        source: 'program',
        ...w,
      });
    }
  }

  // 3. Check for one-off reschedules that move a workout TO this date
  const oneOffMovedIn = pool.query(`
    SELECT
      NULL AS schedule_id,
      ? AS scheduled_date,
      0 AS sort_order,
      0 AS completed,
      NULL AS completed_at,
      'program' AS source,
      w.id AS workout_id,
      w.title,
      w.description,
      w.duration_mins,
      w.intensity,
      w.body_parts,
      w.equipment,
      w.workout_type,
      w.image_url,
      w.video_url,
      w.program_id,
      w.week_number,
      w.day_number,
      p.title AS program_title,
      cp.id AS enrollment_id,
      1 AS is_rescheduled
    FROM workout_reschedules wr
    JOIN workouts w ON wr.workout_id = w.id
    JOIN client_programs cp ON cp.program_id = w.program_id AND cp.user_id = wr.user_id
    JOIN programs p ON cp.program_id = p.id
    WHERE wr.user_id = ?
      AND wr.permanent = 0
      AND wr.new_date = ?
      AND ${excludeHiddenDrafts('w')}
  `, [date, userId, date]).rows;

  // 4. Filter out workouts that have been moved AWAY from this date
  //    a) permanent reschedules: the original day_number no longer applies
  const permanentRescheduleWorkoutIds = new Set(
    pool.query(
      `SELECT workout_id FROM workout_reschedules WHERE user_id = ? AND permanent = 1`,
      [userId]
    ).rows.map(r => r.workout_id)
  );

  //    b) one-off reschedules: specific original_date matches today
  const oneOffMovedAway = new Set(
    pool.query(
      `SELECT workout_id FROM workout_reschedules WHERE user_id = ? AND permanent = 0 AND original_date = ?`,
      [userId, date]
    ).rows.map(r => r.workout_id)
  );

  // Filter the default program workouts
  const filteredProgram = programWorkouts.filter(w => {
    // If this workout has a permanent reschedule, skip it from default position
    if (permanentRescheduleWorkoutIds.has(w.workout_id)) return false;
    // If this workout was one-off moved away from this date, skip it
    if (oneOffMovedAway.has(w.workout_id)) return false;
    return true;
  });

  // Combine: filtered defaults + permanently moved in + one-off moved in
  const allProgram = [
    ...filteredProgram,
    ...permanentMovedIn.filter(w => !oneOffMovedAway.has(w.workout_id)),
    ...oneOffMovedIn,
  ];

  // User-added workouts
  const userWorkouts = pool.query(`
    SELECT
      usw.id AS schedule_id,
      usw.scheduled_date,
      usw.sort_order,
      usw.completed,
      usw.completed_at,
      'user' AS source,
      w.id AS workout_id,
      w.title,
      w.description,
      w.duration_mins,
      w.intensity,
      w.body_parts,
      w.equipment,
      w.workout_type,
      w.image_url,
      w.video_url,
      w.program_id,
      w.week_number,
      w.day_number,
      (SELECT title FROM programs WHERE id = w.program_id) AS program_title
    FROM user_scheduled_workouts usw
    JOIN workouts w ON usw.workout_id = w.id
    WHERE usw.user_id = ? AND usw.scheduled_date = ? AND ${excludeHiddenDrafts('w')}
    ORDER BY usw.sort_order, usw.id
  `, [userId, date]).rows;

  // Training block workouts (block-based weekly schedule)
  // These are prescribed via the coach's training_block + weekly_schedule,
  // not via client_programs. Must be included so the day-detail sheet matches
  // what the homepage "Today's Sessions" shows.
  const dayOfWeekStr = new Date(date + 'T12:00:00').toLocaleDateString('en-US', { weekday: 'long' }).toLowerCase();
  const block = pool.query(
    `SELECT id FROM training_blocks
     WHERE user_id = ? AND start_date <= ? AND end_date >= ?
     ORDER BY start_date DESC LIMIT 1`,
    [userId, date, date]
  ).rows[0];

  const blockWorkouts = block ? pool.query(`
    SELECT
      NULL AS schedule_id,
      ? AS scheduled_date,
      ws.id AS sort_order,
      0 AS completed,
      NULL AS completed_at,
      'block' AS source,
      w.id AS workout_id,
      COALESCE(w.title, ws.session_ref) AS title,
      w.description,
      COALESCE(w.duration_mins, ws.duration_min) AS duration_mins,
      w.intensity,
      w.body_parts,
      w.equipment,
      COALESCE(w.workout_type, ws.session_type) AS workout_type,
      w.image_url,
      w.video_url,
      w.program_id,
      w.week_number,
      w.day_number,
      ws.session_type,
      ws.time_slot,
      ws.session_ref,
      (SELECT title FROM programs WHERE id = w.program_id) AS program_title
    FROM weekly_schedule ws
    LEFT JOIN workouts w ON ws.workout_id = w.id
    WHERE ws.block_id = ? AND ws.day_of_week = ? AND ${excludeHiddenDrafts('w')}
  `, [date, block.id, dayOfWeekStr]).rows : [];

  // Apply one-off suppressions: user has explicitly deleted a prescribed
  // workout occurrence for this date via the planner's bin icon.
  const suppressedIds = new Set(
    pool.query(
      'SELECT workout_id FROM workout_suppressions WHERE user_id = ? AND date = ?',
      [userId, date]
    ).rows.map(r => r.workout_id)
  );
  const filterSuppressed = (list) => list.filter(w => !w.workout_id || !suppressedIds.has(w.workout_id));

  // Dedupe by workout_id: a workout should appear at most once per day.
  // Priority: user-added > block-prescribed > program-suggested.
  // (User explicitly chose it; block is coach-scheduled; program is passive suggestion.)
  const combined = [
    ...filterSuppressed(userWorkouts),
    ...filterSuppressed(blockWorkouts),
    ...filterSuppressed(allProgram),
  ];
  const seen = new Set();
  const deduped = [];
  for (const w of combined) {
    const key = w.workout_id ?? `ref:${w.session_ref || ''}`;
    if (seen.has(key)) continue;
    seen.add(key);
    deduped.push(w);
  }

  const times = new Map(pool.query(
    'SELECT workout_id, scheduled_time FROM user_workout_times WHERE user_id = ? AND scheduled_date = ?',
    [userId, date],
  ).rows.map(entry => [entry.workout_id, entry.scheduled_time]));

  // Keep the established source order for workouts without a start time.
  return [
    ...deduped.filter(w => w.source === 'program'),
    ...deduped.filter(w => w.source === 'user'),
    ...deduped.filter(w => w.source === 'block'),
  ].map(w => ({ ...w, scheduled_time: times.get(w.workout_id) ?? null }))
    .sort((a, b) => (a.scheduled_time ?? '24:00').localeCompare(b.scheduled_time ?? '24:00'));
}
