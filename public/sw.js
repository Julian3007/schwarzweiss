// Notifications only. Nothing is cached: the game needs the server anyway, and so a new version always shows up at once.
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));
self.addEventListener('push', (e) => {
  let m = {};
  try { m = e.data.json(); } catch { /* shown without a text */ }
  e.waitUntil(self.registration.showNotification(m.title || 'Schwarzweiß', { body: m.body || '', tag: m.tag, renotify: !!m.tag, icon: '/icon-512.png', data: { url: m.url || '#/' } }));
});
self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  const url = new URL(`/${String(e.notification.data?.url || '').replace(/^[^#]*/, '')}`, self.location.origin).href; // only ever a place in this app
  e.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(async (list) => {
    const open = list[0];
    if (!open) return self.clients.openWindow(url);
    await open.focus().catch(() => {});
    open.postMessage({ go: new URL(url).hash });
  }));
});
