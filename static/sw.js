// Service worker: keeps the app usable with no cell or Wi-Fi.
// - App shell (page, scripts, icons, peaks, MapLibre library, label fonts): served from the
//   network when it's reachable, otherwise from the copy saved here.
// - Last forecast seen (/api/forecast): network first, saved copy when offline.
// - Map tiles (USGS topo/imagery, AWS terrain): if a route's offline download saved the tile,
//   it's served from that saved copy; otherwise it comes from the network as usual. Tiles are
//   only saved by an explicit "Download offline map" for a route (see routes.js), never while
//   just browsing, so storage stays bounded to the areas you chose.
// Works only where service workers are allowed: https pages, or http://localhost.

const SHELL = 'bc-shell-v1';
const SHELL_URLS = ['/', '/routes.js', '/manifest.json', '/peaks.json',
  '/icons/icon-192.png', '/icons/icon-512.png', '/icons/favicon-32.png', '/icons/apple-touch-icon.png'];
const LIB_URLS = [
  'https://cdnjs.cloudflare.com/ajax/libs/maplibre-gl/4.7.1/maplibre-gl.js',
  'https://cdnjs.cloudflare.com/ajax/libs/maplibre-gl/4.7.1/maplibre-gl.css',
  'https://demotiles.maplibre.org/font/Open%20Sans%20Semibold/0-255.pbf',
];
const LIB_HOSTS = ['cdnjs.cloudflare.com', 'cdn.jsdelivr.net', 'unpkg.com', 'demotiles.maplibre.org'];

self.addEventListener('install', e => {
  e.waitUntil((async () => {
    const c = await caches.open(SHELL);
    // Best effort: one missing file (e.g. a CDN hiccup) shouldn't stop the worker installing.
    await Promise.all([...SHELL_URLS, ...LIB_URLS].map(u => c.add(u).catch(() => {})));
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', e => {
  e.waitUntil((async () => {
    for (const k of await caches.keys())
      if (k.startsWith('bc-shell-') && k !== SHELL) await caches.delete(k);
    await self.clients.claim();
  })());
});

function isTile(u) {
  return u.hostname === 'basemap.nationalmap.gov'
      || (u.hostname === 's3.amazonaws.com' && u.pathname.startsWith('/elevation-tiles-prod/'));
}

async function networkFirst(req, fallbackUrl) {
  try {
    const resp = await fetch(req);
    if (resp.ok) {
      const c = await caches.open(SHELL);
      c.put(req, resp.clone()).catch(() => {});
    }
    return resp;
  } catch (err) {
    const hit = await caches.match(req, { ignoreVary: true })
             || (fallbackUrl && await caches.match(fallbackUrl, { ignoreVary: true }));
    if (hit) return hit;
    throw err;
  }
}

async function cacheFirst(req, store) {
  // ignoreVary: tile/CDN servers send "Vary: Origin", and a saved copy should match
  // whichever page or script asked for it.
  const hit = await caches.match(req.url, { ignoreVary: true });
  if (hit) return hit;
  const resp = await fetch(req);
  if (store && resp.ok) {
    const c = await caches.open(SHELL);
    c.put(req.url, resp.clone()).catch(() => {});
  }
  return resp;
}

self.addEventListener('fetch', e => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const u = new URL(req.url);
  if (u.origin === self.location.origin) {
    if (u.pathname === '/api/forecast') return e.respondWith(networkFirst(req));
    if (u.pathname.startsWith('/api/')) return;           // live-only data: normal network
    if (req.mode === 'navigate') return e.respondWith(networkFirst(req, '/'));
    if (SHELL_URLS.includes(u.pathname) || u.pathname.startsWith('/icons/'))
      return e.respondWith(networkFirst(req));
    return;
  }
  if (isTile(u)) return e.respondWith(cacheFirst(req, false));
  if (LIB_HOSTS.includes(u.hostname)) return e.respondWith(cacheFirst(req, true));
});

