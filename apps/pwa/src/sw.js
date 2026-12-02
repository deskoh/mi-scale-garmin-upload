// Service worker: makes the app open offline. The build (vite.config.ts) replaces the two placeholders below with
// the list of built files and a version hash. Garmin requests (the proxy) always go to the network.
/// <reference lib="webworker" />

const PRECACHE = /** @type {string[]} */ (self.__PRECACHE__);
const VERSION = /** @type {string} */ (self.__VERSION__);
const CACHE = `scale-garmin-${VERSION}`;

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(CACHE)
      .then((cache) => cache.addAll(PRECACHE.map((url) => new Request(url, { cache: 'reload' }))))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => k.startsWith('scale-garmin-') && k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (event) => {
  const request = event.request;
  const url = new URL(request.url);
  if (request.method !== 'GET' || url.origin !== self.location.origin || url.pathname.includes('/garmin-proxy/')) return;

  if (request.mode === 'navigate') {
    // Network first so a new version shows up right away; the cached shell when offline.
    event.respondWith(
      fetch(request).catch(async () => (await caches.match(request, { ignoreSearch: true })) ?? (await caches.match('./')) ?? Response.error()),
    );
    return;
  }
  // Built assets have hashed names, so the cached copy is always right.
  event.respondWith(caches.match(request, { ignoreSearch: true }).then((hit) => hit ?? fetch(request)));
});
