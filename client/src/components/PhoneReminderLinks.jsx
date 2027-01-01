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

function ReminderSheet({ reminders, onDismiss }) {
  const dialog = useRef(null);
  useEffect(() => {
    const sheet = dialog.current;
    sheet.showModal();
    return () => sheet.close();
  }, []);

  return (
    <dialog
      ref={dialog}
      className="phone-reminder-sheet"
      aria-labelledby="phone-reminder-heading"
      onCancel={event => {
        event.preventDefault();
        onDismiss();
      }}
      onClick={event => { if (event.target === event.currentTarget) onDismiss(); }}
    >
      <div className="phone-reminder-sheet-content">
        <div className="phone-reminder-sheet-header">
          <h2 id="phone-reminder-heading">Recent reminders</h2>
          <button type="button" className="btn-secondary" onClick={onDismiss}>Close</button>
        </div>
        {reminders.map(reminder => (
          <Link
            key={reminder.id}
            className="phone-reminder-sheet-link"
            to={`/reminders/open/${reminder.id}`}
            state={{ fromReminderList: true }}
          >
            <span>
              <strong>{reminderAction[reminder.kind]}</strong>
              {reminder.body && <small>{reminder.body}</small>}
            </span>
            <span aria-hidden="true">›</span>
          </Link>
        ))}
      </div>
    </dialog>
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
    <ReminderSheet
      reminders={reminders}
      onDismiss={() => {
        reminders.forEach(reminder => dismissed.current.add(reminder.id));
        setReminders([]);
      }}
    />
  );
}
