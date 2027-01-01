self.addEventListener('push', event => {
  if (!event.data) return;
  let message;
  try { message = event.data.json(); }
  catch { return; }

  event.waitUntil(self.registration.showNotification(message.title || 'Ageless Movement', {
    body: message.body,
    icon: '/am-logo-192.png',
    tag: message.tag,
    data: { url: message.url },
  }));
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
