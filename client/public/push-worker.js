self.addEventListener('install', event => event.waitUntil(self.skipWaiting()));
self.addEventListener('activate', event => event.waitUntil(self.clients.claim()));

self.addEventListener('push', event => {
  if (!event.data) return;
  let message;
  try { message = event.data.json(); }
  catch { return; }

  event.waitUntil((async () => {
    await self.registration.showNotification(message.title || 'Ageless Movement', {
      body: message.body,
      icon: '/am-logo-192.png',
      tag: message.tag,
      data: { url: message.url },
    });

    // Keep the latest confirmation for each test on this device only.
    if (message.testId && ['workout_reminder', 'weekly_checkin'].includes(message.testKind)) {
      const receipts = await caches.open('ams-push-test-receipts');
      await receipts.put(`/push-test-receipts/${message.testKind}`, new Response(message.testId));
    }
  })());
});

self.addEventListener('notificationclick', event => {
  event.notification.close();
  event.waitUntil((async () => {
    const path = event.notification.data?.url;
    const allowed = new Set(['/home', '/progress?view=checkin']);
    const target = new URL(allowed.has(path) ? path : '/home', self.location.origin).href;
    const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    const existing = windows.find(client => client.url === target)
      || windows.find(client => new URL(client.url).origin === self.location.origin);
    if (existing) {
      const destination = existing.url === target ? existing : await existing.navigate(target);
      if (destination) return destination.focus();
    }
    return self.clients.openWindow(target);
  })());
});
