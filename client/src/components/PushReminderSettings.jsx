import { useEffect, useState } from 'react';
import { useAuth } from '../context/AuthContext';
import { isInstalledPhoneApp, registerPushWorker } from '../lib/pushWorker';

function pushKey(publicKey) {
  const base64 = publicKey.replace(/-/g, '+').replace(/_/g, '/');
  return Uint8Array.from(atob(base64), char => char.charCodeAt(0));
}

export default function PushReminderSettings() {
  const { token } = useAuth();
  const [setup, setSetup] = useState(null);
  const [enabled, setEnabled] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [test, setTest] = useState(null);
  const [permission, setPermission] = useState(() => globalThis.Notification?.permission);
  const ios = /iPhone|iPad|iPod/.test(navigator.userAgent)
    || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  const needsInstall = ios && !isInstalledPhoneApp();
  const supported = window.isSecureContext && 'serviceWorker' in navigator
    && 'PushManager' in window && 'Notification' in window;

  const request = async (path, options = {}) => {
    const res = await fetch(`/api/push/${path}`, {
      ...options,
      headers: {
        Authorization: `Bearer ${token}`,
        ...(options.body ? { 'Content-Type': 'application/json' } : {}),
      },
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Phone notifications are temporarily unavailable.');
    return data;
  };

  useEffect(() => {
    if (!token || needsInstall || !supported) return;
    let cancelled = false;
    const checkPermission = () => setPermission(Notification.permission);
    window.addEventListener('focus', checkPermission);
    Promise.all([
      registerPushWorker(),
      request('config'),
    ]).then(async ([registration, config]) => {
      const subscription = await registration.pushManager.getSubscription();
      if (cancelled) return;
      setEnabled(Boolean(subscription && config.enabled));
      setSetup({ registration, publicKey: pushKey(config.publicKey) });
    }).catch(error => {
      if (!cancelled) setMessage(error.message);
    });
    return () => {
      cancelled = true;
      window.removeEventListener('focus', checkPermission);
    };
  }, [token, needsInstall, supported]);

  useEffect(() => {
    if (!test || !('caches' in window)) return;
    let active = true;
    const checkReceipts = async () => {
      try {
        const cache = await caches.open('ams-push-test-receipts');
        const visible = await setup.registration.getNotifications().catch(() => []);
        const results = await Promise.all(['workout_reminder', 'weekly_checkin'].map(async kind => {
          const reply = await cache.match(`/push-test-receipts/${kind}`);
          return await reply?.text() === test.id
            || visible.some(notification => notification.data?.testId === test.id && notification.data?.testKind === kind);
        }));
        if (!active) return;
        if (Date.now() < test.statusAfter && !results.every(Boolean)) return;
        const status = await request(`test/${test.id}`);
        if (!active) return;
        const kinds = ['workout_reminder', 'weekly_checkin'];
        const directOpens = (status.links ?? []).filter(link => link.opened_via === 'notification').length;
        const opened = (status.links ?? []).filter(link => link.opened_via).length;
        const accepted = kinds.filter(kind => status.results?.[kind] === 'Accepted by push service').length;
        const received = results.filter(Boolean).length;
        if (opened === 2) {
          setMessage(`${directOpens} of 2 alerts opened directly.`);
          setTest(null);
        } else if (accepted === 2 || received === 2) {
          setMessage(received === 2 ? 'Both test alerts reached this phone.' : 'Both test alerts were sent.');
        } else if (status.results) {
          setMessage(`Workout: ${status.results.workout_reminder}. Check-in: ${status.results.weekly_checkin}.`);
        }
        if (Date.now() >= test.deadline) setTest(null);
      } catch {
        if (active) setTest(null);
      }
    };
    const timer = setInterval(checkReceipts, 5000);
    document.addEventListener('visibilitychange', checkReceipts);
    checkReceipts();
    return () => {
      active = false;
      clearInterval(timer);
      document.removeEventListener('visibilitychange', checkReceipts);
    };
  }, [test]);

  const turnOn = async () => {
    setBusy(true);
    setMessage('');
    try {
      // Call subscribe directly in the click handler to preserve iOS user activation.
      const subscription = await setup.registration.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: setup.publicKey,
      });
      await request('subscription', {
        method: 'PUT',
        body: JSON.stringify({
          subscription,
          timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
        }),
      });
      setEnabled(true);
    } catch (error) {
      setMessage(Notification.permission === 'denied'
        ? 'To allow notifications, open this app’s notification settings on your device.'
        : (error.message || 'Could not turn on phone notifications.'));
    } finally {
      setPermission(Notification.permission);
      setBusy(false);
    }
  };

  const turnOff = async () => {
    setBusy(true);
    setMessage('');
    try {
      await request('subscription', { method: 'DELETE' });
      setEnabled(false);
      const subscription = await setup.registration.pushManager.getSubscription();
      if (subscription) await subscription.unsubscribe();
    } catch (error) {
      setMessage(error.message);
    } finally {
      setBusy(false);
    }
  };

  const sendTest = async () => {
    setBusy(true);
    setMessage('');
    try {
      const subscription = await setup.registration.pushManager.getSubscription();
      if (!subscription) {
        setEnabled(false);
        throw new Error('Turn on notifications on this device to send another test.');
      }
      const { testId } = await request('test', { method: 'POST', body: JSON.stringify({ endpoint: subscription.endpoint }) });
      setTest({ id: testId, statusAfter: Date.now() + 25000, deadline: Date.now() + 185000 });
      setMessage('Test alerts queued.');
    } catch (error) {
      setMessage(error.message);
    } finally {
      setBusy(false);
    }
  };

  const available = !needsInstall && supported;
  return (
    <section className="card" style={{ marginBottom: 12 }}>
      <h2 style={{ fontSize: 16, marginBottom: 6 }}>Phone notifications</h2>
      <p style={{ fontSize: 13, color: 'var(--text-secondary)', marginBottom: 12 }}>
        {needsInstall
          ? 'Open Ageless Movement from your iPhone Home Screen to turn on notifications.'
          : !supported
            ? 'Phone notifications are unavailable in this browser.'
            : 'Get workout and check-in reminders on this device.'}
      </p>
      {available && permission === 'denied' && (
        <p style={{ fontSize: 13, color: 'var(--text-secondary)' }}>
          Notifications are blocked in your device settings.
        </p>
      )}
      {available && setup && (
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
          {enabled ? (
            <>
              <button type="button" className="btn-secondary" disabled={busy} onClick={turnOff}>Turn off</button>
              <button type="button" className="btn-primary" disabled={busy || permission === 'denied'} onClick={sendTest}>Send test notifications</button>
            </>
          ) : (
            <button type="button" className="btn-primary" disabled={busy || permission === 'denied'} onClick={turnOn}>Turn on notifications</button>
          )}
        </div>
      )}
      {message && <p role="status" style={{ fontSize: 13, marginTop: 10 }}>{message}</p>}
    </section>
  );
}
