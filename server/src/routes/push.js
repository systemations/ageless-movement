import { Router } from 'express';
import rateLimit from 'express-rate-limit';
import pool from '../db/pool.js';
import { authenticateToken, requireRole } from '../middleware/auth.js';
import { parsePushSubscription, pushIdentity, queueTestPush, testPushResults } from '../lib/webPush.js';

import { localDay } from '../lib/localDay.js';
import { getPendingScheduledWorkouts, shiftScheduleDate } from '../lib/workoutSchedule.js';

const router = Router();

function appOrigin(req) {
  try {
    return new URL(`${req.protocol}://${req.get('host')}`).origin;
  } catch {
    return null;
  }
}
router.use(authenticateToken, requireRole('client'), (req, res, next) => {
  if (!req.user.sid) {
    return res.status(409).json({ error: 'Sign in again to enable phone notifications.' });
  }
  next();
});

router.get('/config', (req, res) => {
  const enabled = pool.query(`
    SELECT 1 FROM web_push_subscriptions WHERE user_id = ? AND session_id = ? LIMIT 1
  `, [req.user.id, req.user.sid]).rows.length > 0;
  res.set('Cache-Control', 'no-store').json({ publicKey: pushIdentity().publicKey, enabled });
});

router.put('/subscription', (req, res) => {
  const subscription = parsePushSubscription(req.body?.subscription);
  if (!subscription) return res.status(400).json({ error: 'This push subscription is unsupported.' });
  const { id, sid } = req.user;
  pool.transaction(() => {
    pool.query(`
      DELETE FROM web_push_subscriptions WHERE endpoint = ? AND (user_id <> ? OR session_id <> ?)
    `, [subscription.endpoint, id, sid]);
    pool.query(`
      INSERT INTO web_push_subscriptions (user_id, session_id, endpoint, p256dh, auth, app_origin)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(endpoint) DO UPDATE SET p256dh = excluded.p256dh, auth = excluded.auth,
        app_origin = excluded.app_origin
    `, [id, sid, subscription.endpoint, subscription.p256dh, subscription.auth, appOrigin(req)]);

    const timezone = req.body?.timezone;
    if (typeof timezone === 'string' && timezone && timezone.length <= 64) {
      try {
        const zone = new Intl.DateTimeFormat('en', { timeZone: timezone }).resolvedOptions().timeZone;
        pool.query('UPDATE client_profiles SET timezone = ? WHERE user_id = ?', [zone, id]);
      } catch (error) {
        if (!(error instanceof RangeError)) throw error;
      }
    }
  });
  res.json({ enabled: true });
});

router.delete('/subscription', (req, res) => {
  pool.query('DELETE FROM web_push_subscriptions WHERE user_id = ? AND session_id = ?', [req.user.id, req.user.sid]);
  res.json({ enabled: false });
});

const testLimiter = rateLimit({
  windowMs: 10 * 60 * 1000,
  limit: 3,
  keyGenerator: req => String(req.user.id),
  message: { error: 'Please wait a few minutes before sending another test.' },
  standardHeaders: true,
  legacyHeaders: false,
});

router.post('/test', testLimiter, (req, res) => {
  const subscription = pool.query(`
    SELECT id FROM web_push_subscriptions WHERE user_id = ? AND session_id = ? AND endpoint = ?
  `, [req.user.id, req.user.sid, typeof req.body?.endpoint === 'string' ? req.body.endpoint : '']).rows[0];
  if (!subscription) return res.status(409).json({ error: 'Turn on phone notifications on this device first.' });
  pool.query('UPDATE web_push_subscriptions SET app_origin = ? WHERE id = ?', [appOrigin(req), subscription.id]);
  const profile = pool.query('SELECT timezone FROM client_profiles WHERE user_id = ?', [req.user.id]).rows[0];
  const today = localDay(null, profile?.timezone || 'Europe/Dublin');
  let workout;
  for (let offset = 0; offset < 14 && !workout; offset++) {
    const date = shiftScheduleDate(today, offset);
    const [next] = getPendingScheduledWorkouts(req.user.id, date);
    if (next) workout = { ...next, scheduled_date: date };
  }
  const testId = queueTestPush(subscription.id, req.user.sid, workout);
  res.status(202).json({ queued: true, testId });
});

const reminderLinkId = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;

const reminderLinksForSession = `
  FROM web_push_reminder_links r
  JOIN web_push_subscriptions ps ON ps.id = r.subscription_id
  WHERE ps.user_id = ? AND ps.session_id = ? AND r.expires_at > unixepoch()
`;

router.get('/reminders', (req, res) => {
  const rows = pool.query(`
    SELECT r.id, r.body, r.kind
    ${reminderLinksForSession}
      AND r.delivered_at >= unixepoch() - 1800 AND r.opened_via IS NULL
    ORDER BY r.delivered_at DESC LIMIT 3
  `, [req.user.id, req.user.sid]).rows;
  res.set('Cache-Control', 'no-store').json({ reminders: rows });
});

router.post('/reminders/:id', (req, res) => {
  if (!reminderLinkId.test(req.params.id)) return res.status(404).json({ error: 'Reminder expired.' });
  const reminder = pool.query(`
    SELECT r.id, r.destination
    ${reminderLinksForSession} AND r.id = ?
  `, [req.user.id, req.user.sid, req.params.id]).rows[0];
  if (!reminder) return res.status(404).json({ error: 'Reminder expired.' });
  const source = req.body?.source === 'app' ? 'app' : 'notification';
  pool.query('UPDATE web_push_reminder_links SET opened_via = COALESCE(opened_via, ?) WHERE id = ?', [source, reminder.id]);
  res.set('Cache-Control', 'no-store').json({ destination: reminder.destination });
});

router.get('/test/:id', (req, res) => {
  const results = testPushResults(req.params.id, req.user.sid);
  const links = pool.query(`
    SELECT r.kind, r.id, r.opened_via
    ${reminderLinksForSession} AND r.is_test = 1 AND r.occurrence = ?
  `, [req.user.id, req.user.sid, req.params.id]).rows;
  res.set('Cache-Control', 'no-store').json({ results, links });
});

export default router;
