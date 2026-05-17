// Service worker — handles push notifications and notification clicks

self.addEventListener('push', event => {
  if (!event.data) return;

  let data = {};
  try { data = event.data.json(); } catch (_) { return; }

  event.waitUntil(
    self.registration.showNotification(data.title || 'New charge', {
      body:    data.body  || '',
      icon:    '/icon-192.png',
      badge:   '/icon-192.png',
      tag:     data.txId  || 'chase-tx',   // replaces previous notification for same tx
      data:    { txId: data.txId },
      vibrate: [200, 100, 200],
      actions: [{ action: 'categorize', title: 'Categorize now' }],
    })
  );
});

self.addEventListener('notificationclick', event => {
  event.notification.close();

  event.waitUntil(
    clients.matchAll({ type: 'window', includeUncontrolled: true }).then(list => {
      // Focus an existing tab if one is open
      for (const client of list) {
        if (client.url.includes(self.location.origin) && 'focus' in client) {
          return client.focus();
        }
      }
      // Otherwise open a new tab
      return clients.openWindow('/');
    })
  );
});

// Pass-through fetch (no caching — we want fresh data always)
self.addEventListener('fetch', event => {
  event.respondWith(fetch(event.request));
});
