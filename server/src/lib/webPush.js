import { randomUUID } from 'node:crypto';
import webPush from 'web-push';
import pool from '../db/pool.js';
import { getPendingScheduledWorkouts } from './workoutSchedule.js';

const PUSH_SUBJECT = 'mailto:admin@handsdan.com';
const SEND_TIMEOUT_MS = 5000;
const MAX_ATTEMPTS = 3;
const tests = new Map();

export const pushReminders = {
  workout_reminder: {
    title: 'Workout reminder',
    body: 'Check your calendar.',
    url: '/home',
  },
  daily_checkin: {
    title: 'Daily check-in',
    body: '',
    url: '/home?checkin=daily',
  },
  weekly_checkin: {
    title: 'Weekly check-in',
    body: '',
    url: '/progress?view=checkin',
  },
};

export function pushIdentity() {
  const read = () => pool.query('SELECT public_key, private_key FROM web_push_identity WHERE id = 1').rows[0];
  let keys = read();
  if (!keys) {
    const fresh = webPush.generateVAPIDKeys();
    pool.query(
      'INSERT OR IGNORE INTO web_push_identity (id, public_key, private_key) VALUES (1, ?, ?)',
      [fresh.publicKey, fresh.privateKey],
    );
    keys = read();
  }
  return { subject: PUSH_SUBJECT, publicKey: keys.public_key, privateKey: keys.private_key };
}

export function parsePushSubscription(value) {
  if (typeof value?.endpoint !== 'string' || value.endpoint.length > 4096) return null;
  let endpoint;
  try { endpoint = new URL(value.endpoint); }
  catch { return null; }
  const host = endpoint.hostname;
  const isSupported = host.endsWith('.push.apple.com')
    || host === 'fcm.googleapis.com'
    || host === 'updates.push.services.mozilla.com';
  if (!isSupported || endpoint.protocol !== 'https:' || endpoint.port
      || endpoint.username || endpoint.password || endpoint.hash || endpoint.pathname === '/') return null;

  const { p256dh, auth } = value.keys || {};
  const validKey = (key, size) => typeof key === 'string'
    && /^[A-Za-z0-9_-]+={0,2}$/.test(key)
    && Buffer.from(key, 'base64url').length === size;
  if (!validKey(p256dh, 65) || !validKey(auth, 16)) return null;
  return { endpoint: endpoint.href, p256dh, auth };
}

export function workoutReminder(workout) {
  const base = pushReminders.workout_reminder;
  if (!workout) return base;
  const { workout_id, title, scheduled_time } = workout;
  let body = title.replace(/^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun):\s*/i, '');
  if (scheduled_time) {
    const [hour, minute] = scheduled_time.split(':').map(Number);
    const clock = `${hour % 12 || 12}:${String(minute).padStart(2, '0')} ${hour < 12 ? 'am' : 'pm'}`;
    body = `${body} · ${clock}`;
  }
  return { ...base, body, url: `/workout/${workout_id}` };
}

function workoutContext(workout) {
  return workout ? JSON.stringify({
    workout_id: workout.workout_id,
    title: workout.title,
    scheduled_date: workout.scheduled_date,
    scheduled_time: workout.scheduled_time,
  }) : null;
}

export function queueReminderPush(userId, kind, occurrence, workout) {
  if (!Object.hasOwn(pushReminders, kind)) return;
  pool.query(`
    INSERT OR IGNORE INTO web_push_deliveries
      (subscription_id, kind, occurrence, available_at, expires_at, workout_context)
    SELECT ps.id, ?, ?, unixepoch(), unixepoch() + 3600, ?
    FROM web_push_subscriptions ps
    JOIN sessions s ON s.id = ps.session_id AND s.user_id = ps.user_id AND s.revoked_at IS NULL
    WHERE ps.user_id = ?
  `, [kind, occurrence, workoutContext(workout), userId]);
}

export function queueTestPush(subscriptionId, sessionId, workout) {
  const now = Math.floor(Date.now() / 1000);
  const testId = randomUUID();
  pool.transaction(() => {
    for (const [kind, delay] of [['workout_reminder', 12], ['weekly_checkin', 17]]) {
      pool.query(`
        INSERT OR IGNORE INTO web_push_deliveries
          (subscription_id, kind, occurrence, is_test, available_at, expires_at, workout_context)
        VALUES (?, ?, ?, 1, ?, ?, ?)
      `, [subscriptionId, kind, testId, now + delay, now + 180, kind === 'workout_reminder' ? workoutContext(workout) : null]);
    }
  });
  tests.set(testId, {
    sessionId,
    expiresAt: now + 240,
    results: { workout_reminder: 'Queued', weekly_checkin: 'Queued' },
  });
  return testId;
}

export function testPushResults(testId, sessionId) {
  const test = tests.get(testId);
  return test?.sessionId === sessionId ? test.results : null;
}

function makeReminderLink(job, reminder) {
  const expiresAt = Math.floor(Date.now() / 1000) + (job.is_test ? 900 : 86_400);
  const identity = [job.subscription_id, job.kind, job.occurrence, job.is_test];
  pool.query(`
    INSERT INTO web_push_reminder_links
      (id, subscription_id, kind, occurrence, is_test, body, destination, expires_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(subscription_id, kind, occurrence, is_test) DO NOTHING
  `, [randomUUID(), ...identity, reminder.body, reminder.url, expiresAt]);
  return pool.query(`
    SELECT id FROM web_push_reminder_links
    WHERE subscription_id = ? AND kind = ? AND occurrence = ? AND is_test = ?
  `, identity).rows[0].id;
}

function recordTest(job, result) {
  const test = job.is_test && tests.get(job.occurrence);
  if (test) test.results[job.kind] = result;
}

function providerError(error) {
  let reason;
  try { reason = JSON.parse(error.body)?.reason; } catch {}
  const status = error.statusCode || error.code || 'network error';
  return typeof reason === 'string' && /^[a-z0-9_-]{1,60}$/i.test(reason)
    ? `${status} ${reason}`
    : String(status);
}

function finishDelivery(id) {
  pool.query('DELETE FROM web_push_deliveries WHERE id = ?', [id]);
}

async function sendDelivery(job, vapidDetails) {
  pool.query(`
    UPDATE web_push_deliveries
    SET attempts = attempts + 1, available_at = unixepoch() + 60
    WHERE id = ? AND attempts = ? AND available_at <= unixepoch()
  `, [job.id, job.attempts]);
  // The pool returns no rows for UPDATE. SQLite reports the claim via changes().
  if (pool.query('SELECT changes() AS count').rows[0].count !== 1) return;

  let workout = job.workout_context ? JSON.parse(job.workout_context) : null;
  if (!job.is_test && job.kind === 'workout_reminder') {
    const current = workout && getPendingScheduledWorkouts(job.user_id, workout.scheduled_date)
      .find(entry => entry.workout_id === workout.workout_id && entry.scheduled_time === workout.scheduled_time);
    if (!current) {
      finishDelivery(job.id);
      return;
    }
    workout = current;
  }
  const reminder = job.kind === 'workout_reminder' ? workoutReminder(workout) : pushReminders[job.kind];
  const subscription = parsePushSubscription({
    endpoint: job.endpoint, keys: { p256dh: job.p256dh, auth: job.auth },
  });
  if (!subscription || !reminder) {
    recordTest(job, 'Invalid subscription');
    finishDelivery(job.id);
    return;
  }

  let preferences = {};
  try { preferences = JSON.parse(job.reminder_preferences) || {}; } catch {}
  if (!job.is_test && preferences[job.kind] === false) {
    finishDelivery(job.id);
    return;
  }

  const title = job.is_test ? `Test: ${reminder.title}` : reminder.title;
  const linkId = makeReminderLink(job, reminder);
  const path = `/reminders/open/${linkId}`;
  const tag = `am-reminder-${linkId}`;
  const data = { url: path, ...(job.is_test ? { testId: job.occurrence, testKind: job.kind } : {}) };
  const payload = { title, tag, body: reminder.body, ...data };
  if (job.app_origin) {
    // Give WebKit the navigation target directly for real and test alerts.
    // Legacy browsers read the same target through the worker.
    payload.web_push = 8030;
    payload.notification = {
      title,
      tag,
      body: reminder.body,
      navigate: new URL(path, job.app_origin).href,
      icon: new URL('/am-logo-192.png', job.app_origin).href,
      data,
    };
  }
  try {
    await webPush.sendNotification(
      { endpoint: subscription.endpoint, keys: { p256dh: subscription.p256dh, auth: subscription.auth } },
      JSON.stringify(payload),
      { vapidDetails, timeout: SEND_TIMEOUT_MS, TTL: job.is_test ? 180 : 3600, urgency: job.is_test ? 'high' : 'normal' },
    );
    pool.query('UPDATE web_push_reminder_links SET delivered_at = unixepoch() WHERE id = ?', [linkId]);
    recordTest(job, 'Accepted by push service');
    finishDelivery(job.id);
  } catch (error) {
    const code = error.statusCode;
    const result = providerError(error);
    recordTest(job, `Delivery error: ${result}`);
    if (code === 404 || code === 410) {
      pool.query('DELETE FROM web_push_subscriptions WHERE id = ?', [job.subscription_id]);
      finishDelivery(job.id);
    } else if (job.attempts + 1 >= MAX_ATTEMPTS || (code >= 400 && code < 500 && code !== 429)) {
      finishDelivery(job.id);
      console.warn('[push] Delivery failed:', result);
    }
  }
}

export async function deliverPendingPushes() {
  const now = Math.floor(Date.now() / 1000);
  for (const [id, test] of tests) {
    if (test.expiresAt <= now) tests.delete(id);
  }
  pool.query('DELETE FROM web_push_deliveries WHERE expires_at <= unixepoch()');
  pool.query('DELETE FROM web_push_reminder_links WHERE expires_at <= unixepoch()');
  const jobs = pool.query(`
    SELECT d.*, ps.user_id, ps.endpoint, ps.p256dh, ps.auth, ps.app_origin, cp.reminder_preferences
    FROM web_push_deliveries d
    JOIN web_push_subscriptions ps ON ps.id = d.subscription_id
    JOIN sessions s ON s.id = ps.session_id AND s.user_id = ps.user_id AND s.revoked_at IS NULL
    JOIN client_profiles cp ON cp.user_id = ps.user_id AND COALESCE(cp.status, 'active') = 'active'
    WHERE d.available_at <= unixepoch()
    ORDER BY d.available_at, d.id
    LIMIT 20
  `).rows;
  if (jobs.length === 0) return;
  const vapidDetails = pushIdentity();
  await Promise.all(jobs.map(job => sendDelivery(job, vapidDetails)));
}
