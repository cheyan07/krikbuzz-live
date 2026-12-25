const version = 'krik-shell-dev';
self.addEventListener('install', (e) =>
  e.waitUntil(
    (async () => {
      const shell = await caches.open(version);
      const page = await fetch('/', { cache: 'reload' });
      if (!page.ok) throw Error('Shell unavailable');
      await shell.addAll([
        '/icon.svg',
        '/app.webmanifest',
        /* precache */
      ]);
      await shell.put('/', page);
      await self.skipWaiting();
    })(),
  ),
);
self.addEventListener('activate', (e) =>
  e.waitUntil(
    (async () => {
      for (const key of await caches.keys())
        if (key.startsWith('krik-shell-') && key !== version) await caches.delete(key);
      await self.clients.claim();
    })(),
  ),
);
self.addEventListener('fetch', (e) => {
  const req = e.request,
    url = new URL(req.url);
  if (
    url.origin !== self.location.origin ||
    req.method !== 'GET' ||
    url.pathname.startsWith('/api/')
  )
    return;
  if (req.mode === 'navigate')
    e.respondWith(fetch(req).catch(() => caches.match('/', { ignoreVary: true })));
  else if (
    url.pathname.startsWith('/assets/') ||
    ['/icon.svg', '/app.webmanifest'].includes(url.pathname)
  )
    e.respondWith(
      (async () => {
        const cache = await caches.open(version);
        const old = await cache.match(req, { ignoreVary: true });
        if (old) return old;
        const res = await fetch(req);
        if (res.ok) await cache.put(req, res.clone());
        return res;
      })(),
    );
});
self.addEventListener('push', (e) => {
  if (!e.data) return;
  const { text, seq } = e.data.json();
  e.waitUntil(
    self.registration.showNotification('Wicket! · Krikbuzz Live', {
      body: text,
      tag: 'demo-' + seq,
      icon: '/icon.svg',
    }),
  );
});
self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  e.waitUntil(self.clients.openWindow('/'));
});
