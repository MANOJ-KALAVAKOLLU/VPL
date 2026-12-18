const CACHE = 'vpl-shell-v1';
const SHELL = ['/', '/index.html', '/summary.js', '/manifest.webmanifest', '/icons/icon-192.png', '/icons/icon-512.png', '/icons/icon-maskable-512.png', '/icons/apple-touch-icon.png'];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(SHELL)).then(() => self.skipWaiting()));
});
self.addEventListener('activate', e => {
  e.waitUntil(caches.keys().then(keys => Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k)))).then(() => self.clients.claim()));
});
// Network-first for every same-origin GET (navigation and static files) so a new deploy is picked up
// immediately; the cache is only a fallback when the network is down or slow to answer.
function networkFirst(req, fallbackKey) {
  return fetch(req).then(res => {
    if (res && res.ok && res.type === 'basic') {
      const copy = res.clone();
      caches.open(CACHE).then(c => c.put(fallbackKey || req, copy)).catch(() => {});
    }
    return res;
  }).catch(() => caches.match(fallbackKey || req).then(hit => hit || (req.mode === 'navigate' ? caches.match('/') : undefined)));
}
self.addEventListener('fetch', e => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== location.origin) return;
  // Live traffic and admin are never served from cache.
  if (url.pathname.startsWith('/socket.io/') || url.pathname.startsWith('/api/') || url.pathname.startsWith('/admin')) return;
  if (req.mode === 'navigate') { e.respondWith(networkFirst(req, '/index.html')); return; }
  e.respondWith(networkFirst(req));
});
