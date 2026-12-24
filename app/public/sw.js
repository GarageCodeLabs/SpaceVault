self.addEventListener('push', (event) => {
  const data = event.data ? event.data.json() : { title: 'SpaceVault', body: 'New Space activity' };
  event.waitUntil(
    self.registration.showNotification(data.title || 'SpaceVault', {
      body: data.body || '',
      tag: data.tag || 'spacevault',
      data: { url: data.url || '/' }
    })
  );
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const target = event.notification.data?.url || '/';
  event.waitUntil(
    clients.matchAll({ type: 'window', includeUncontrolled: true }).then((list) => {
      for (const client of list) {
        if ('focus' in client) {
          client.navigate(target);
          return client.focus();
        }
      }
      return clients.openWindow(target);
    })
  );
});
