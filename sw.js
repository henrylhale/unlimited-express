// Network-first service worker: always tries for the latest version, falls back to the
// last cached copy when offline or when the network takes more than a few seconds.
const CACHE = 'unlimited-express-v1';

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET' || new URL(req.url).origin !== self.location.origin) return;
  e.respondWith((async () => {
    const cache = await caches.open(CACHE);
    const net = fetch(req).then((res) => {
      if (res.ok) cache.put(req, res.clone());
      return res;
    });
    const cached = await cache.match(req, { ignoreSearch: true });
    if (!cached) return net;
    const slow = new Promise((resolve) => setTimeout(() => resolve(cached), 4000));
    return Promise.race([net.catch(() => cached), slow]);
  })());
});
