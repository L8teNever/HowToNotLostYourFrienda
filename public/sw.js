// Service Worker: speichert nur die App selbst (~200 KB) für schnellen Start.
// Kartenkacheln werden bewusst NICHT gespeichert – die App soll kaum Speicher belegen.
// Bei Änderungen an Dateien VERSION hochzählen, dann aktualisiert sich die App selbst.
const VERSION = 'v10';
const CACHE = `ff-${VERSION}`;
const SHELL = [
  '/', '/css/app.css?v=10', '/manifest.webmanifest', '/icons/icon.svg', '/icons/icon-192.png',
  '/js/main.js?v=10', '/js/api.js?v=10', '/js/session.js?v=10', '/js/wakelock.js?v=10', '/js/geo.js?v=10',
  '/js/map.js?v=10', '/js/follow.js?v=10', '/js/polyline.js?v=10',
  '/vendor/leaflet/leaflet.js', '/vendor/leaflet/leaflet.css',
];

self.addEventListener('install', (e) => {
  // cache: 'reload' = am HTTP-Cache vorbei direkt vom Server, damit ein Update wirklich frisch ist
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL.map((u) => new Request(u, { cache: 'reload' })))).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  // Nur eigene GET-Anfragen, keine API, keine Kacheln
  if (e.request.method !== 'GET' || url.origin !== location.origin || url.pathname.startsWith('/api/')) return;

  if (e.request.mode === 'navigate') {
    // Seite: erst Netz (immer aktuell), offline aus dem Cache
    e.respondWith(fetch(e.request).catch(() => caches.match('/')));
    return;
  }
  // Dateien: aus dem Cache, sonst Netz
  e.respondWith(caches.match(e.request).then((hit) => hit || fetch(e.request)));
});
