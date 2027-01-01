import { useState } from 'react';
import { useAuth } from '../context/AuthContext';
import { invalidateTodayCache } from './EnhancedToday';
import { formatWorkoutTime } from '../lib/weekDates';

export function WorkoutTimeButton({ workout, onEdit }) {
  return (
    <button
      type="button"
      aria-label={`Set start time for ${workout.title}`}
      onTouchStart={event => event.stopPropagation()}
      onClick={event => {
        event.stopPropagation();
        onEdit();
      }}
      style={{
        background: 'var(--bg-primary)', border: '1px solid var(--divider)', borderRadius: 8,
        marginTop: 4, padding: '6px 10px', color: 'var(--text-primary)',
        fontSize: 12, fontWeight: 600, cursor: 'pointer',
      }}
    >
      {workout.scheduled_time ? formatWorkoutTime(workout.scheduled_time) : 'Set time'}
    </button>
  );
}

export default function WorkoutTimeEditor({ workout, date, onClose, onSaved }) {
  const { token } = useAuth();
  const [time, setTime] = useState(workout.scheduled_time || '');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const dateLabel = new Date(date + 'T12:00:00').toLocaleDateString(undefined, {
    weekday: 'short', day: 'numeric', month: 'short',
  });

  const save = async (scheduledTime) => {
    setError('');
    setSaving(true);
    try {
      const res = await fetch('/api/schedule/time', {
        method: 'PUT',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ workout_id: workout.workout_id, scheduled_date: date, scheduled_time: scheduledTime }),
      });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        throw new Error(data.error || 'Could not save the workout time.');
      }
      invalidateTodayCache();
      onSaved();
      onClose();
    } catch (err) {
      setError(err.message);
    } finally {
      setSaving(false);
    }
  };

  return (
    <div style={{
      position: 'fixed', inset: 0, zIndex: 400, background: 'rgba(0,0,0,0.6)',
      display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 20,
    }}>
      <form
        role="dialog" aria-modal="true" aria-labelledby="workout-time-heading"
        onSubmit={event => { event.preventDefault(); if (time) save(time); }}
        onKeyDown={event => { if (event.key === 'Escape' && !saving) onClose(); }}
        style={{
          background: 'var(--bg-card)', border: '1px solid var(--divider)', borderRadius: 16,
          width: '100%', maxWidth: 400, padding: 20,
        }}
      >
        <h2 id="workout-time-heading" style={{ fontSize: 18, marginBottom: 6 }}>Plan workout time</h2>
        <p style={{ color: 'var(--text-secondary)', fontSize: 14, marginBottom: 14 }}>
          {dateLabel} · {workout.title}
        </p>
        <label htmlFor="workout-start-time" style={{ display: 'block', fontSize: 14, marginBottom: 6 }}>
          Start time
        </label>
        <input
          id="workout-start-time" type="time" value={time} disabled={saving}
          onChange={event => setTime(event.target.value)}
          style={{
            display: 'block', width: '100%', maxWidth: '100%', minWidth: 0, boxSizing: 'border-box',
            appearance: 'none', minHeight: 44, padding: '8px 12px', borderRadius: 10,
            border: '1px solid var(--divider)', background: 'var(--bg-primary)',
            color: 'var(--text-primary)', fontSize: 16,
          }}
        />
        <p style={{ color: 'var(--text-secondary)', fontSize: 13, margin: '10px 0 16px' }}>
          If workout reminders are on, you’ll get one 30 minutes before your planned start.
        </p>
        {error && <p role="alert" style={{ marginBottom: 12 }}>{error}</p>}
        <button type="submit" className="btn-primary" disabled={!time || saving}>
          {saving ? 'Saving…' : 'Save time'}
        </button>
        <div style={{ display: 'flex', gap: 12, justifyContent: 'space-between', marginTop: 12 }}>
          <button type="button" className="btn-secondary" onClick={onClose} disabled={saving}>Cancel</button>
          {workout.scheduled_time && (
            <button type="button" className="btn-secondary" onClick={() => save(null)} disabled={saving}>
              Remove time
            </button>
          )}
        </div>
      </form>
    </div>
  );
}
