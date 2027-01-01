import { useEffect, useRef, useState } from 'react';
import { Link, Navigate, useLocation, useNavigate, useParams } from 'react-router-dom';
import { useAuth } from '../context/AuthContext';
import { isReminderLink } from '../lib/reminderLinks';
import { isInstalledPhoneApp, registerPushWorker } from '../lib/pushWorker';

const reminderAction = {
  workout_reminder: 'Open workout',
  daily_checkin: 'Open daily check-in',
  weekly_checkin: 'Open weekly check-in',
};

export function OpenPhoneReminder() {
  const { id } = useParams();
  const location = useLocation();
  const navigate = useNavigate();
  const { token } = useAuth();
  const [error, setError] = useState('');
  const path = location.pathname;
  const source = location.state?.fromReminderList ? 'app' : 'notification';

  useEffect(() => {
    if (!isReminderLink(path)) return;
    const controller = new AbortController();
    setError('');
    fetch(`/api/push/reminders/${id}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ source }),
      signal: controller.signal,
    }).then(async response => {
      if (response.status === 404) throw new Error('This reminder has expired.');
      if (!response.ok) throw new Error('Could not open this reminder.');
      const { destination } = await response.json();
      navigate(destination, { replace: true, state: { reminderOpenedAt: Date.now() } });
    }).catch(err => {
      if (!controller.signal.aborted) setError(err.message);
    });
    return () => controller.abort();
  }, [id, path, source, token, navigate]);

  if (!isReminderLink(path)) return <Navigate to="/home" replace />;
  if (!error) return <div className="loading-screen"><div className="spinner" /></div>;
  return (
    <div className="page-content">
      <p role="status">{error}</p>
      <Link to="/home">Back to Home</Link>
    </div>
  );
}

export default function PhoneReminderLinks() {
  const { user, token } = useAuth();
  const location = useLocation();
  const [reminders, setReminders] = useState([]);
  const dismissed = useRef(new Set());
  const active = user?.role === 'client' && isInstalledPhoneApp()
    && globalThis.Notification?.permission === 'granted';
  const hide = isReminderLink(location.pathname) || location.pathname.startsWith('/onboarding');
  const openedAt = location.state?.reminderOpenedAt || 0;

  useEffect(() => {
    if (!active || !('serviceWorker' in navigator)) return;
    navigator.serviceWorker.getRegistration().then(registration => {
      if (registration) return registerPushWorker();
    }).catch(() => {});
  }, [active]);

  useEffect(() => {
    if (!active || hide || Date.now() - openedAt < 1500) setReminders([]);
    if (!active || hide) return;
    let alive = true;
    let pending = false;
    const controller = new AbortController();
    const refresh = async () => {
      if (document.visibilityState === 'hidden' || pending || Date.now() - openedAt < 1500) return;
      pending = true;
      try {
        const response = await fetch('/api/push/reminders', {
          headers: { Authorization: `Bearer ${token}` },
          signal: controller.signal,
        });
        if (!response.ok) return;
        const { reminders: recent } = await response.json();
        if (alive) setReminders(recent.filter(reminder => !dismissed.current.has(reminder.id)));
      } catch {
        // The normal app remains usable if recent reminders cannot be loaded.
      } finally {
        pending = false;
      }
    };
    refresh();
    document.addEventListener('visibilitychange', refresh);
    window.addEventListener('focus', refresh);
    window.addEventListener('pageshow', refresh);
    return () => {
      alive = false;
      controller.abort();
      document.removeEventListener('visibilitychange', refresh);
      window.removeEventListener('focus', refresh);
      window.removeEventListener('pageshow', refresh);
    };
  }, [active, hide, openedAt, token]);

  if (!active || hide || reminders.length === 0) return null;
  return (
    <aside aria-label="Recent reminders" className="card" style={{
      position: 'fixed', zIndex: 205, bottom: 'calc(var(--nav-height) + env(safe-area-inset-bottom, 0px) + 16px)',
      left: '50%', transform: 'translateX(-50%)', width: 'calc(100% - 32px)', maxWidth: 448,
      padding: '12px 16px', boxShadow: '0 8px 32px rgba(0,0,0,.22)',
    }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
        <strong>Recent reminders</strong>
        <button type="button" className="btn-secondary" style={{ width: 'auto', padding: '6px 9px', fontSize: 12 }}
          onClick={() => {
            reminders.forEach(reminder => dismissed.current.add(reminder.id));
            setReminders([]);
          }}>Dismiss</button>
      </div>
      {reminders.map(reminder => (
        <Link key={reminder.id} to={`/reminders/open/${reminder.id}`} state={{ fromReminderList: true }} style={{
          display: 'block', padding: '8px 0', borderTop: '1px solid var(--divider)', marginTop: 4,
          color: 'var(--text-primary)', textDecoration: 'none',
        }}>
          <span style={{ fontWeight: 700 }}>{reminderAction[reminder.kind]}</span>
          {reminder.body && <span style={{ display: 'block', color: 'var(--text-secondary)', fontSize: 13 }}>
            {reminder.body}
          </span>}
        </Link>
      ))}
    </aside>
  );
}
