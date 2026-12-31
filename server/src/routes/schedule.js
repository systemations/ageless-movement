import { Router } from 'express';
import pool from '../db/pool.js';
import { authenticateToken } from '../middleware/auth.js';
import { excludeHiddenDrafts } from '../lib/member-catalog.js';
import { getScheduledForDate } from '../lib/workoutSchedule.js';

const router = Router();

// GET /api/schedule?date=YYYY-MM-DD
router.get('/', authenticateToken, (req, res) => {
  try {
    const date = req.query.date;
    if (!date) return res.status(400).json({ error: 'date query param required (YYYY-MM-DD)' });
    const workouts = getScheduledForDate(req.user.id, date);

    // Include logged workouts for this date (from "Log Other Workout" or completed workouts)
    const loggedWorkouts = pool.query(`
      SELECT
        wl.id AS log_id,
        wl.workout_id,
        wl.duration_mins,
        wl.notes,
        wl.completed,
        wl.created_at,
        'logged' AS source,
        COALESCE(w.title, 'Other Workout') AS title,
        w.image_url,
        w.body_parts,
        w.workout_type
      FROM workout_logs wl
      LEFT JOIN workouts w ON wl.workout_id = w.id AND wl.workout_id IS NOT NULL
      WHERE wl.user_id = ? AND wl.date = ?
      ORDER BY wl.created_at
    `, [req.user.id, date]).rows;

    // Check rest day
    const restDay = pool.query(
      'SELECT id FROM user_rest_days WHERE user_id = ? AND date = ?',
      [req.user.id, date]
    ).rows[0];

    res.json({ date, workouts, logged_workouts: loggedWorkouts, is_rest_day: !!restDay });
  } catch (err) {
    console.error('Schedule get error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

// GET /api/schedule/week?start=YYYY-MM-DD
router.get('/week', authenticateToken, (req, res) => {
  try {
    const start = req.query.start;
    if (!start) return res.status(400).json({ error: 'start query param required (YYYY-MM-DD)' });
    const dates = [];
    const base = new Date(start + 'T00:00:00');
    for (let i = 0; i < 7; i++) {
      const d = new Date(base);
      d.setDate(base.getDate() + i);
      dates.push(d.toISOString().split('T')[0]);
    }
    const byDate = {};
    dates.forEach(d => { byDate[d] = { count: 0, completed_count: 0, logged_count: 0, is_rest_day: false }; });

    // User-added entries
    const placeholders = dates.map(() => '?').join(',');
    const userRows = pool.query(
      `SELECT usw.scheduled_date, COUNT(*) as count, SUM(usw.completed) as completed_count
       FROM user_scheduled_workouts usw
       JOIN workouts w ON w.id = usw.workout_id
       WHERE usw.user_id = ? AND usw.scheduled_date IN (${placeholders}) AND ${excludeHiddenDrafts('w')}
       GROUP BY usw.scheduled_date`,
      [req.user.id, ...dates]
    ).rows;
    userRows.forEach(r => {
      byDate[r.scheduled_date].count += r.count;
      byDate[r.scheduled_date].completed_count += r.completed_count || 0;
    });

    // Logged workouts (from Log Other Workout / completed via explore)
    const loggedRows = pool.query(
      `SELECT date, COUNT(*) as count
       FROM workout_logs
       WHERE user_id = ? AND date IN (${placeholders})
       GROUP BY date`,
      [req.user.id, ...dates]
    ).rows;
    loggedRows.forEach(r => {
      if (byDate[r.date]) byDate[r.date].logged_count = r.count;
    });

    // Rest days
    const restRows = pool.query(
      `SELECT date FROM user_rest_days WHERE user_id = ? AND date IN (${placeholders})`,
      [req.user.id, ...dates]
    ).rows;
    restRows.forEach(r => {
      if (byDate[r.date]) byDate[r.date].is_rest_day = true;
    });

    // Program-driven + block-driven: count per day, respecting reschedules
    dates.forEach(d => {
      const workouts = getScheduledForDate(req.user.id, d);
      const prescribedCount = workouts.filter(w => w.source === 'program' || w.source === 'block').length;
      byDate[d].count += prescribedCount;
    });

    res.json({ week: byDate });
  } catch (err) {
    console.error('Schedule week error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

// POST /api/schedule
// Body: { workout_id, scheduled_date, sort_order? }
router.post('/', authenticateToken, (req, res) => {
  try {
    const { workout_id, scheduled_date, sort_order } = req.body;
    if (!workout_id || !scheduled_date) {
      return res.status(400).json({ error: 'workout_id and scheduled_date required' });
    }
    const workout = pool.query(
      `SELECT id FROM workouts w WHERE w.id = ? AND ${excludeHiddenDrafts('w')}`, [workout_id]
    ).rows[0];
    if (!workout) return res.status(404).json({ error: 'Workout not found' });
    // Reject duplicates: a workout can only appear once per day, whether it's
    // program-suggested, block-prescribed, or already user-added.
    const alreadyScheduled = getScheduledForDate(req.user.id, scheduled_date)
      .some(w => w.workout_id === workout_id);
    if (alreadyScheduled) {
      return res.status(409).json({ error: 'This workout is already scheduled for that day.' });
    }
    let order = sort_order;
    if (typeof order !== 'number') {
      const existing = pool.query(
        'SELECT COUNT(*) as c FROM user_scheduled_workouts WHERE user_id = ? AND scheduled_date = ?',
        [req.user.id, scheduled_date]
      ).rows[0];
      order = existing?.c || 0;
    }
    const result = pool.query(
      `INSERT INTO user_scheduled_workouts (user_id, workout_id, scheduled_date, sort_order)
       VALUES (?, ?, ?, ?) RETURNING id`,
      [req.user.id, workout_id, scheduled_date, order]
    );
    res.json({ id: result.rows[0].id, success: true });
  } catch (err) {
    console.error('Schedule post error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

// GET /api/schedule/recent-workouts
// Returns the user's recently logged unique workouts (for quick-add shortlist)
router.get('/recent-workouts', authenticateToken, (req, res) => {
  try {
    const rows = pool.query(`
      SELECT DISTINCT
        w.id AS workout_id,
        w.title,
        w.image_url,
        w.duration_mins,
        w.body_parts,
        w.workout_type,
        MAX(wl.date) AS last_logged
      FROM workout_logs wl
      JOIN workouts w ON wl.workout_id = w.id
      WHERE wl.user_id = ? AND wl.workout_id != 0
      GROUP BY w.id
      ORDER BY last_logged DESC
      LIMIT 10
    `, [req.user.id]).rows;
    res.json({ workouts: rows });
  } catch (err) {
    console.error('Recent workouts error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

// POST /api/schedule/rest-day
// Body: { date: 'YYYY-MM-DD' }
router.post('/rest-day', authenticateToken, (req, res) => {
  try {
    const { date } = req.body;
    if (!date) return res.status(400).json({ error: 'date required' });
    pool.query(
      'INSERT OR IGNORE INTO user_rest_days (user_id, date) VALUES (?, ?)',
      [req.user.id, date]
    );
    // Auto-remove user-added scheduled workouts for this date.
    // Prescribed (program/block) workouts are pattern-based and handled by
    // the rest-day short-circuit in getScheduledForDate.
    pool.query(
      'DELETE FROM user_scheduled_workouts WHERE user_id = ? AND scheduled_date = ?',
      [req.user.id, date]
    );
    res.json({ success: true });
  } catch (err) {
    console.error('Rest day post error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

// POST /api/schedule/suppress
// Body: { workout_id, date }. Hides a prescribed workout for that date.
router.post('/suppress', authenticateToken, (req, res) => {
  try {
    const { workout_id, date } = req.body;
    if (!workout_id || !date) return res.status(400).json({ error: 'workout_id and date required' });
    pool.query(
      'INSERT OR IGNORE INTO workout_suppressions (user_id, workout_id, date) VALUES (?, ?, ?)',
      [req.user.id, workout_id, date]
    );
    res.json({ success: true });
  } catch (err) {
    console.error('Suppress error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

// DELETE /api/schedule/suppress?workout_id=X&date=Y - undo a suppression
router.delete('/suppress', authenticateToken, (req, res) => {
  try {
    const { workout_id, date } = req.query;
    if (!workout_id || !date) return res.status(400).json({ error: 'workout_id and date required' });
    pool.query(
      'DELETE FROM workout_suppressions WHERE user_id = ? AND workout_id = ? AND date = ?',
      [req.user.id, Number(workout_id), date]
    );
    res.json({ success: true });
  } catch (err) {
    console.error('Unsuppress error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

// DELETE /api/schedule/rest-day?date=YYYY-MM-DD
router.delete('/rest-day', authenticateToken, (req, res) => {
  try {
    const date = req.query.date;
    if (!date) return res.status(400).json({ error: 'date required' });
    pool.query(
      'DELETE FROM user_rest_days WHERE user_id = ? AND date = ?',
      [req.user.id, date]
    );
    res.json({ success: true });
  } catch (err) {
    console.error('Rest day delete error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

// DELETE /api/schedule/:id
router.delete('/:id', authenticateToken, (req, res) => {
  try {
    const row = pool.query('SELECT user_id FROM user_scheduled_workouts WHERE id = ?', [req.params.id]).rows[0];
    if (!row) return res.status(404).json({ error: 'Not found' });
    if (row.user_id !== req.user.id) return res.status(403).json({ error: 'Forbidden' });
    pool.query('DELETE FROM user_scheduled_workouts WHERE id = ?', [req.params.id]);
    res.json({ success: true });
  } catch (err) {
    console.error('Schedule delete error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

// PATCH /api/schedule/:id/complete
router.patch('/:id/complete', authenticateToken, (req, res) => {
  try {
    const { completed = true } = req.body;
    const row = pool.query('SELECT user_id FROM user_scheduled_workouts WHERE id = ?', [req.params.id]).rows[0];
    if (!row) return res.status(404).json({ error: 'Not found' });
    if (row.user_id !== req.user.id) return res.status(403).json({ error: 'Forbidden' });
    pool.query(
      'UPDATE user_scheduled_workouts SET completed = ?, completed_at = ? WHERE id = ?',
      [completed ? 1 : 0, completed ? new Date().toISOString() : null, req.params.id]
    );
    res.json({ success: true });
  } catch (err) {
    console.error('Schedule complete error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

// POST /api/schedule/reschedule
// Move a program workout to a different day.
// Body: {
//   workout_id, program_id,
//   original_date (YYYY-MM-DD),
//   new_date (YYYY-MM-DD),
//   permanent (boolean) -- true = all future weeks, false = just this week
// }
router.post('/reschedule', authenticateToken, (req, res) => {
  try {
    const { workout_id, program_id, original_date, new_date, permanent } = req.body;
    if (!workout_id || !program_id || !original_date || !new_date) {
      return res.status(400).json({ error: 'workout_id, program_id, original_date, and new_date required' });
    }

    const isPermanent = permanent ? 1 : 0;

    if (isPermanent) {
      // Calculate the new day_number from the new_date relative to the week start
      // day_number 1 = Monday ... 7 = Sunday
      const newDateObj = new Date(new_date + 'T00:00:00');
      const jsDay = newDateObj.getDay(); // 0=Sun ... 6=Sat
      const newDayNumber = jsDay === 0 ? 7 : jsDay; // convert to 1=Mon...7=Sun

      // Remove any existing reschedule for this workout
      pool.query(
        'DELETE FROM workout_reschedules WHERE user_id = ? AND workout_id = ? AND permanent = 1',
        [req.user.id, workout_id]
      );

      // Also clean up any one-off reschedules for this workout since permanent takes over
      pool.query(
        'DELETE FROM workout_reschedules WHERE user_id = ? AND workout_id = ? AND permanent = 0',
        [req.user.id, workout_id]
      );

      pool.query(
        `INSERT INTO workout_reschedules (user_id, program_id, workout_id, original_date, new_date, new_day_number, permanent)
         VALUES (?, ?, ?, ?, ?, ?, 1)`,
        [req.user.id, program_id, workout_id, original_date, new_date, newDayNumber]
      );

      res.json({ success: true, mode: 'permanent', new_day_number: newDayNumber });
    } else {
      // One-off: remove any existing one-off for this workout + original_date
      pool.query(
        'DELETE FROM workout_reschedules WHERE user_id = ? AND workout_id = ? AND permanent = 0 AND original_date = ?',
        [req.user.id, workout_id, original_date]
      );

      pool.query(
        `INSERT INTO workout_reschedules (user_id, program_id, workout_id, original_date, new_date, permanent)
         VALUES (?, ?, ?, ?, ?, 0)`,
        [req.user.id, program_id, workout_id, original_date, new_date]
      );

      res.json({ success: true, mode: 'one_off' });
    }
  } catch (err) {
    console.error('Reschedule error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

// DELETE /api/schedule/reschedule/:workoutId
// Undo a permanent reschedule -- revert workout to its original day
router.delete('/reschedule/:workoutId', authenticateToken, (req, res) => {
  try {
    pool.query(
      'DELETE FROM workout_reschedules WHERE user_id = ? AND workout_id = ?',
      [req.user.id, req.params.workoutId]
    );
    res.json({ success: true });
  } catch (err) {
    console.error('Undo reschedule error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

export default router;
