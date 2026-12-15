// Kauā Fragrances service worker — enables install + basic offline.
// Only same-origin GETs are handled; Firebase/Google/font requests pass through
// untouched so realtime data and auth are never cached.
const CACHE = 'kaua-v4';
// Content-hashed build files never change under the same name.
const HASHED = /-[A-Z0-9]{8}\.(?:js|mjs|css|woff2?|png|jpe?g|webp|svg)$/;
const CORE = [
  '/', '/index.html', '/manifest.webmanifest',
  '/logo-mark-208.png',
  '/icon-192.png', '/icon-512.png',
  '/placeholder-men.jpg', '/placeholder-women.jpg',
];

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(CACHE).then((c) => c.addAll(CORE)).catch(() => {}));
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k)))),
  );
  self.clients.claim();
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return; // never touch Firebase/fonts/etc.
  if (url.pathname.indexOf('/api/') === 0) return; // API responses are never cached

  // SPA navigations: try network, fall back to cached shell when offline.
  if (req.mode === 'navigate') {
    event.respondWith(
      fetch(req).then((res) => {
        // only a good HTML page may become the offline shell (not an error page or a token page)
        const type = (res && res.headers.get('Content-Type')) || '';
        if (res && res.ok && type.indexOf('text/html') !== -1) caches.open(CACHE).then((c) => c.put('/', res.clone())).catch(() => {});
        return res;
      }).catch(() => caches.match('/').then((r) => r || caches.match('/index.html'))),
    );
    return;
  }

  // Hashed bundles: cache-first, no background re-download on every visit.
  if (HASHED.test(url.pathname)) {
    event.respondWith(
      caches.match(req).then((cached) => cached || fetch(req).then((res) => {
        const type = (res && res.headers.get('Content-Type')) || '';
        if (res && res.status === 200 && type.indexOf('text/html') === -1) {
          const copy = res.clone();
          caches.open(CACHE).then((c) => c.put(req, copy)).catch(() => {});
        }
        return res;
      })),
    );
    return;
  }

  // Other static assets: serve from cache, refresh in the background.
  event.respondWith(
    caches.match(req).then((cached) => {
      const network = fetch(req).then((res) => {
        if (res && res.status === 200) {
          const copy = res.clone();
          caches.open(CACHE).then((c) => c.put(req, copy)).catch(() => {});
        }
        return res;
      }).catch(() => cached);
      return cached || network;
    }),
  );
});
