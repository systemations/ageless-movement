self.addEventListener('install', event => event.waitUntil(self.skipWaiting()));
self.addEventListener('activate', event => event.waitUntil(self.clients.claim()));

const reminderLink = /^\/reminders\/open\/[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
const reminderPaths = new Set(['/home', '/home?checkin=daily', '/progress?view=checkin']);
function reminderPath(path) {
  const workout = typeof path === 'string'
    && (/^\/workout\/[1-9]\d*$/.test(path) || /^\/explore\?workout=[1-9]\d*$/.test(path));
  return reminderPaths.has(path) || workout || (typeof path === 'string' && reminderLink.test(path))
    ? path : '/home';
}

self.addEventListener('push', event => {
  let message;
  try { message = event.data?.json(); }
  catch { return; }

  const proposed = event.notification || message?.notification || message;
  if (!proposed) return;
  const data = proposed.data || message || {};
  const id = proposed.tag?.match(/^am-reminder-([a-f0-9-]+)$/)?.[1];
  const path = reminderPath(data.url || message?.url || (id ? `/reminders/open/${id}` : null));

  event.waitUntil((async () => {
    await self.registration.showNotification(proposed.title || 'Ageless Movement', {
      body: proposed.body,
      icon: '/am-logo-192.png',
      tag: proposed.tag,
      navigate: new URL(path, self.location.origin).href,
      data: { url: path, testId: data.testId, testKind: data.testKind },
    });

    // Keep the latest confirmation for each test on this device only.
    if (data.testId && ['workout_reminder', 'weekly_checkin'].includes(data.testKind)) {
      const receipts = await caches.open('ams-push-test-receipts');
      await receipts.put(`/push-test-receipts/${data.testKind}`, new Response(data.testId));
    }
  })());
});

self.addEventListener('notificationclick', event => {
  event.notification.close();
  event.waitUntil((async () => {
    const id = event.notification.tag?.match(/^am-reminder-([a-f0-9-]+)$/)?.[1];
    const path = reminderPath(event.notification.data?.url || (id ? `/reminders/open/${id}` : null));
    const target = new URL(path, self.location.origin).href;
    try {
      const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
      const existing = windows.find(client => client.url === target)
        || windows.find(client => new URL(client.url).origin === self.location.origin);
      if (existing) {
        const destination = existing.url === target ? existing : await existing.navigate(target);
        if (destination) return await destination.focus();
      }
    } catch {
      // A suspended window can reject navigation or focus. Try a fresh one.
    }
    return self.clients.openWindow(target);
  })());
});
