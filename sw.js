// Steady service worker — offline support.
// Bump CACHE whenever the asset list changes to force a clean update.
const CACHE = 'steady-v50';
const ASSETS = [
  './',
  './index.html',
  './reader.html',
  './dashboard.html',
  './dropbox-sync.js',
  './clip-audio.js',
  './lame.min.js',
  './steady-theme.css',
  './steady-tokens.css',
  './steady-theme.js',
  './steady-time.js',
  './pdf.min.js',
  './pdf.worker.min.js',
  './manifest.webmanifest',
  './icon-192.png',
  './icon-512.png',
  './icon-maskable-512.png'
];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(ASSETS)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', e => {
  e.waitUntil(
    caches.keys()
      .then(keys => Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', e => {
  const req = e.request;
  if (req.method !== 'GET') return;

  // The page itself: network-first so updates appear when online, cache as fallback offline.
  if (req.mode === 'navigate') {
    e.respondWith(
      fetch(req)
        .then(res => { const copy = res.clone(); caches.open(CACHE).then(c => c.put('./index.html', copy)); return res; })
        .catch(() => caches.match('./index.html'))
    );
    return;
  }

  // Everything else (icons, manifest): cache-first, fall back to network.
  e.respondWith(caches.match(req).then(hit => hit || fetch(req)));
});
