// Match reminders to the client’s local schedule. Record each occurrence
// atomically with its in-app notification and any queued phone deliveries.
import pool from '../db/pool.js';
import { isBetaMode } from '../lib/settings.js';
import { getPendingScheduledWorkouts, shiftScheduleDate } from '../lib/workoutSchedule.js';
import { deliverPendingPushes, queueReminderPush, workoutReminder } from '../lib/webPush.js';

const POLL_INTERVAL_MS = 60 * 1000;
const TICK_WINDOW_MIN = 5;
const DEFAULT_TIMEZONE = 'Europe/Dublin';

// ---- Beta checklist reminder -------------------------------------------
// A personalised DM dropped into each beta tester's team inbox, nudging them
// through the checklist. First nudge 48h after they sign up, then every 72h.
// Auto-stops for a tester once they've submitted any feedback. The whole thing
// is gated by the global beta_mode flag (coach flips it off when beta ends).
const BETA_KIND          = 'beta_checklist';
const BETA_FIRST_HOURS   = 48;
const BETA_REPEAT_HOURS  = 72;
const BETA_SENDER_ID     = 2;   // Coach Dan - so the DM reads as from the team
const BETA_QUIET_START   = 8;   // only send between 08:00 and 21:00 local
const BETA_QUIET_END     = 21;

export const betaFirstName = (name) => (name || '').trim().split(/\s+/)[0] || 'there';
// SQLite stores timestamps as 'YYYY-MM-DD HH:MM:SS' in UTC.
const parseUtc = (s) => (s ? Date.parse(s.replace(' ', 'T') + 'Z') : NaN);

export function betaMessage(firstName, isFirst) {
  if (isFirst) {
    return `Hi ${firstName}, welcome to the Ageless Movement beta. Thanks for being one of our first testers. When you have a moment, here is what would help us most:\n\n`
      + `1. Finish onboarding and your movement assessment\n`
      + `2. Start a program from Explore (try AMS Ground Zero)\n`
      + `3. Do and log a workout, and give the rest timer a go\n`
      + `4. Log a workout you did outside the app ("Log Other Workout")\n`
      + `5. Have a browse of Explore: a follow-along, recipe or event\n`
      + `6. Book your free Testimonial Recording (optional, but a big help)\n`
      + `7. Send us one piece of feedback. Open "Feedback & Testimonials" in your Messages to share a bug, idea or testimonial.\n\n`
      + `You can grab the full guide as a PDF in that section too. Reply here any time, I read every message. Dan`;
  }
  return `Hi ${firstName}, a quick beta nudge. No pressure at all, but if you get a chance we would love you to try a workout and send one piece of feedback. `
    + `Open "Feedback & Testimonials" in your Messages to share. Your input genuinely shapes what we build next. Thanks, Dan`;
}

// Per-kind schedule definition. Each entry says "what time + which
// weekday should this reminder fire" plus the payload to write. Kind
// keys mirror the toggles in client_profiles.reminder_preferences.
//
// weekday: 1-7 ISO (Mon..Sun) or '*' for every day.
// hour/minute: target local time.
// title/body: rendered into the in-app notification when fired.
const SCHEDULE = {
  weekly_checkin: {
    weekday: 7,                     // Sunday
    hour: 10, minute: 0,
    title: 'Time for your weekly check-in',
    body: 'Take 2 minutes to log how the week went so we can see your trend.',
    cta_label: 'Open check-in',
    cta_url: '/progress?view=checkin',
    skipIf: (userId, ymd) => !!pool.query(
      "SELECT 1 FROM checkins WHERE user_id = ? AND date BETWEEN date(?, '-6 days') AND ? LIMIT 1",
      [userId, ymd, ymd],
    ).rows[0],
  },
  daily_checkin: {
    weekday: '*',
    hour: 18, minute: 0,
    pushOnly: true,
    skipIf: (userId, ymd) => !!pool.query(`
      SELECT 1 FROM habit_entries WHERE user_id = ? AND date = ?
      UNION ALL
      SELECT 1 FROM notification_reads nr
      JOIN in_app_notifications n ON n.id = nr.notification_id AND n.kind = 'daily_checkin'
      WHERE nr.user_id = ? AND nr.occurrence_date = ?
        AND (nr.dismissed_at IS NOT NULL OR nr.completed_at IS NOT NULL)
      LIMIT 1
    `, [userId, ymd, userId, ymd]).rows[0],
  },
  supplement_reminder: {
    weekday: '*',
    hour: 8, minute: 0,
    title: 'Daily supplements',
    body: 'A quick nudge to take your supplement stack for the day.',
    cta_label: 'Open supplements',
    cta_url: '/home',
  },
};

// Returns { weekday: 1-7, hour, minute, ymd } for "now" in `tz`.
// 'en-CA' locale gives ISO-style YYYY-MM-DD without juggling parts.
function nowInTz(timeZone, now = new Date()) {
  const options = {
    timeZone,
    weekday: 'short', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  };
  let formatter;
  try { formatter = new Intl.DateTimeFormat('en-CA', options); }
  catch (error) {
    if (!(error instanceof RangeError)) throw error;
    formatter = new Intl.DateTimeFormat('en-CA', { ...options, timeZone: DEFAULT_TIMEZONE });
  }
  const parts = formatter.formatToParts(now);
  const get = (t) => parts.find(p => p.type === t)?.value;
  const hour = parseInt(get('hour'), 10);
  const minute = parseInt(get('minute'), 10);
  const wdMap = { Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6, Sun: 7 };
  return {
    weekday: wdMap[get('weekday')] || null,
    hour,
    minute,
    ymd: `${get('year')}-${get('month')}-${get('day')}`,
  };
}

// Returns true if `now` (hour, minute) is within TICK_WINDOW_MIN of
// the schedule target. Catches the case where the server boots a few
// minutes late or a tick is missed because of a long GC.
function withinFireWindow(now, target) {
  const nowMin = now.hour * 60 + now.minute;
  const tgtMin = target.hour * 60 + target.minute;
  const delta = nowMin - tgtMin;
  return delta >= 0 && delta <= TICK_WINDOW_MIN;
}

function deliver(userId, kind, schedule, ymd, inApp, push, workout) {
  const workoutKey = workout ? `:${workout.workout_id}:${workout.scheduled_time || 'default'}` : '';
  pool.transaction(() => {
    pool.query(`
      INSERT INTO reminder_log (user_id, reminder_kind, fired_local_date, payload_json)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(user_id, reminder_kind, fired_local_date) DO NOTHING
    `, [userId, kind + workoutKey, ymd, JSON.stringify({ title: schedule.title, body: schedule.body })]);
    if (pool.query('SELECT changes() AS count').rows[0].count !== 1) return;
    if (inApp) {
      pool.query(`
        INSERT INTO in_app_notifications
          (kind, title, body, cta_label, cta_url, audience, audience_user_id, recurrence, active, ends_at)
        VALUES ('custom', ?, ?, ?, ?, 'user', ?, 'none', 1, ?)
      `, [schedule.title, schedule.body, schedule.cta_label, schedule.cta_url, userId,
        workout ? new Date(Date.now() + 3600_000).toISOString().slice(0, 19).replace('T', ' ') : null]);
    }
    if (push) queueReminderPush(userId, kind, ymd + workoutKey, workout);
  });
}

const WORKOUT_LEAD_MIN = 30;
const UNTIMED_WORKOUT_REMINDER = { hour: 7, minute: 30 };

function deliverWorkoutReminders(userId, local, inApp, push) {
  const send = (workout, date) => {
    const reminder = workoutReminder(workout);
    deliver(userId, 'workout_reminder', {
      ...reminder, cta_label: 'Open workout', cta_url: reminder.url,
    }, date, inApp, push, { ...workout, scheduled_date: date });
  };

  const localMinute = local.hour * 60 + local.minute;
  for (const offset of [0, 1]) {
    const date = shiftScheduleDate(local.ymd, offset);
    const candidateTimes = pool.query(`
      SELECT workout_id, scheduled_time FROM user_workout_times
      WHERE user_id = ? AND scheduled_date = ?
    `, [userId, date]).rows;
    const due = new Set(candidateTimes.filter(({ scheduled_time }) => {
      const [hour, minute] = scheduled_time.split(':').map(Number);
      const target = offset * 1440 + hour * 60 + minute - WORKOUT_LEAD_MIN;
      return localMinute >= target && localMinute <= target + WORKOUT_LEAD_MIN;
    }).map(entry => entry.workout_id));
    const untimedDue = offset === 0 && withinFireWindow(local, UNTIMED_WORKOUT_REMINDER);
    if (due.size === 0 && !untimedDue) continue;
    const workouts = getPendingScheduledWorkouts(userId, date);
    for (const workout of workouts) {
      if (due.has(workout.workout_id)) send(workout, date);
    }
    if (untimedDue) {
      const untimed = workouts.find(workout => !workout.scheduled_time);
      if (untimed) send(untimed, date);
    }
  }
}

export function runReminderTick(nowUtc = new Date()) {
  const profiles = pool.query(`
    SELECT cp.user_id, cp.reminder_preferences, cp.timezone,
      EXISTS (
        SELECT 1 FROM web_push_subscriptions ps
        JOIN sessions s ON s.id = ps.session_id AND s.user_id = ps.user_id AND s.revoked_at IS NULL
        WHERE ps.user_id = cp.user_id
      ) AS has_push
    FROM client_profiles cp
    JOIN users u ON u.id = cp.user_id
    WHERE u.role = 'client' AND COALESCE(cp.status, 'active') = 'active'
  `).rows;

  for (const profile of profiles) {
    const { user_id: userId, reminder_preferences, has_push: hasPush } = profile;
    let prefs;
    try { prefs = JSON.parse(reminder_preferences) || {}; }
    catch { continue; }
    const local = nowInTz(profile.timezone || DEFAULT_TIMEZONE, nowUtc);

    const workoutInApp = prefs.workout_reminder === true;
    const workoutPush = hasPush && prefs.workout_reminder !== false;
    if (workoutInApp || workoutPush) {
      try {
        deliverWorkoutReminders(userId, local, workoutInApp, workoutPush);
      } catch (error) {
        console.error(`[reminders] workout delivery failed for user ${userId}:`, error.message);
      }
    }

    for (const [kind, schedule] of Object.entries(SCHEDULE)) {
      const inApp = !schedule.pushOnly && prefs[kind] === true;
      const push = hasPush && kind !== 'supplement_reminder' && prefs[kind] !== false;
      if (!inApp && !push) continue;
      if (schedule.weekday !== '*' && schedule.weekday !== local.weekday) continue;
      if (!withinFireWindow(local, schedule)) continue;
      try {
        if (!schedule.skipIf?.(userId, local.ymd)) {
          deliver(userId, kind, schedule, local.ymd, inApp, push);
        }
      } catch (error) {
        console.error(`[reminders] ${kind} delivery failed for user ${userId}:`, error.message);
      }
    }
  }
}

// Walk beta testers and drop the checklist DM into their team inbox when due.
export function runBetaChecklistTick() {
  if (!isBetaMode()) return;
  const nowUtc = Date.now();

  // Active clients who have NOT yet sent feedback (sending feedback = done,
  // so we stop nudging them). Pull tz for a polite send window.
  const clients = pool.query(`
    SELECT u.id, u.name, cp.created_at, cp.timezone
      FROM users u
      JOIN client_profiles cp ON cp.user_id = u.id
     WHERE u.role = 'client'
       AND COALESCE(cp.status, 'active') = 'active'
       AND NOT EXISTS (SELECT 1 FROM feedback f WHERE f.user_id = u.id)
  `).rows;

  for (const c of clients) {
    const tz = c.timezone || DEFAULT_TIMEZONE;
    const local = nowInTz(tz);
    if (local.hour < BETA_QUIET_START || local.hour >= BETA_QUIET_END) continue;

    const count = pool.query(
      'SELECT COUNT(*) AS n FROM reminder_log WHERE user_id = ? AND reminder_kind = ?',
      [c.id, BETA_KIND],
    ).rows[0].n;

    let due;
    if (count === 0) {
      const anchor = parseUtc(c.created_at);
      due = Number.isFinite(anchor) && (nowUtc - anchor) >= BETA_FIRST_HOURS * 3600e3;
    } else {
      const last = pool.query(
        'SELECT fired_at_utc FROM reminder_log WHERE user_id = ? AND reminder_kind = ? ORDER BY fired_at_utc DESC LIMIT 1',
        [c.id, BETA_KIND],
      ).rows[0];
      const lastMs = parseUtc(last?.fired_at_utc);
      due = Number.isFinite(lastMs) && (nowUtc - lastMs) >= BETA_REPEAT_HOURS * 3600e3;
    }
    if (!due) continue;

    const convo = pool.query('SELECT id FROM conversations WHERE client_id = ? LIMIT 1', [c.id]).rows[0];
    if (!convo) continue;

    // Idempotency: UNIQUE(user, kind, date) caps it at one send per day.
    try {
      pool.query(
        'INSERT INTO reminder_log (user_id, reminder_kind, fired_local_date, payload_json) VALUES (?, ?, ?, ?)',
        [c.id, BETA_KIND, local.ymd, JSON.stringify({ nudge: count + 1 })],
      );
    } catch (err) {
      if (/UNIQUE/i.test(err.message || '')) continue;
      throw err;
    }

    pool.query(
      "INSERT INTO messages (conversation_id, sender_id, content, message_type) VALUES (?, ?, ?, 'text')",
      [convo.id, BETA_SENDER_ID, betaMessage(betaFirstName(c.name), count === 0)],
    );
    console.log(`[beta] checklist nudge #${count + 1} -> user ${c.id}`);
  }
}

export function startReminderJobRunner() {
  // First run fires 5s after boot to catch any minute we just missed
  // while the server was restarting. Then every POLL_INTERVAL_MS.
  const tick = () => {
    try { runReminderTick(); runBetaChecklistTick(); }
    catch (error) { console.error('[reminders] Scheduler failed:', error.message); }
  };
  const sendPushes = () => deliverPendingPushes().catch(error => console.error('[push] Delivery queue failed:', error.message));
  setInterval(sendPushes, 5000);
  setTimeout(tick, 5000);
  setInterval(tick, POLL_INTERVAL_MS);
}
