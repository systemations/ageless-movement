import { randomUUID } from 'node:crypto';
import webPush from 'web-push';
import pool from '../db/pool.js';

const PUSH_SUBJECT = 'mailto:admin@handsdan.com';
const SEND_TIMEOUT_MS = 5000;
const MAX_ATTEMPTS = 3;
const tests = new Map();

export const pushReminders = {
  workout_reminder: {
    title: 'Workout reminder',
    body: 'You have a workout scheduled today.',
    url: '/home',
  },
  daily_checkin: {
    title: 'Daily check-in',
    body: 'Take a moment to log how you’re doing today.',
    url: '/home',
  },
  weekly_checkin: {
    title: 'Weekly check-in',
    body: 'Take a moment to record your progress for the week.',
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

export function queueReminderPush(userId, kind, localDate) {
  if (!Object.hasOwn(pushReminders, kind)) return;
  pool.query(`
    INSERT OR IGNORE INTO web_push_deliveries
      (subscription_id, kind, occurrence, available_at, expires_at)
    SELECT ps.id, ?, ?, unixepoch(), unixepoch() + 3600
    FROM web_push_subscriptions ps
    JOIN sessions s ON s.id = ps.session_id AND s.user_id = ps.user_id AND s.revoked_at IS NULL
    WHERE ps.user_id = ?
  `, [kind, localDate, userId]);
}

export function queueTestPush(subscriptionId, sessionId) {
  const now = Math.floor(Date.now() / 1000);
  const testId = randomUUID();
  pool.transaction(() => {
    for (const [kind, delay] of [['workout_reminder', 12], ['weekly_checkin', 17]]) {
      pool.query(`
        INSERT OR IGNORE INTO web_push_deliveries
          (subscription_id, kind, occurrence, is_test, available_at, expires_at)
        VALUES (?, ?, ?, 1, ?, ?)
      `, [subscriptionId, kind, testId, now + delay, now + 180]);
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

  const reminder = pushReminders[job.kind];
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
  const tag = `am-${job.kind}-${job.occurrence}`;
  const data = { url: reminder.url, ...(job.is_test ? { testId: job.occurrence, testKind: job.kind } : {}) };
  const payload = { title, tag, body: reminder.body, ...data };
  if (job.app_origin) {
    // WebKit can present this even if the service worker is unavailable.
    payload.web_push = 8030;
    payload.mutable = Boolean(job.is_test);
    payload.notification = {
      title,
      tag,
      body: reminder.body,
      navigate: new URL(reminder.url, job.app_origin).href,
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
  const jobs = pool.query(`
    SELECT d.*, ps.endpoint, ps.p256dh, ps.auth, ps.app_origin, cp.reminder_preferences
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
