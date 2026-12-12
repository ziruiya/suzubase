// B2-G X-W6: Web Push service worker. Scope: push display + click
// deep-linking only — deliberately NO fetch handler, so page loads,
// API traffic and offline behaviour are completely unaffected.
self.addEventListener('push', (event) => {
  let data = {};
  if (event.data) {
    try { data = event.data.json(); } catch {
      data = { title: 'SuzuBase', body: event.data.text() };
    }
  }
  const title = data.title || 'SuzuBase';
  const options = {
    body: data.body || '',
    tag: data.notificationId || undefined,
    data: { url: data.url || '/', notificationId: data.notificationId || null },
  };
  event.waitUntil(self.registration.showNotification(title, options));
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const target = (event.notification.data && event.notification.data.url) || '/';
  event.waitUntil((async () => {
    const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const client of windows) {
      try {
        await client.focus();
        if ('navigate' in client) await client.navigate(target);
        return;
      } catch { /* fall through to opening a new window */ }
    }
    await self.clients.openWindow(target);
  })());
});
