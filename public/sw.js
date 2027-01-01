// InkHearth service worker — deliberately boring. Network-first for
// everything, and with `cache: 'no-cache'` so the browser revalidates assets
// (ETag 304s are cheap) instead of serving its own stale copies for hours —
// deploys must reach users on their next load, not 4 hours later. The cache
// exists to make the app installable, keep the static shell offline, and —
// since bt-api-v1 — keep non-sensitive GET /api responses readable offline.

const CACHE = 'bt-static-v3';
const API_CACHE = 'bt-api-v1';
const ASSETS = ['/manifest.webmanifest', '/icons/icon-192.png', '/icons/icon-512.png'];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(ASSETS)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE && k !== API_CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

// GET /api responses are per-account (the session cookie selects the data),
// so the runtime cache must never survive an account switch. authEpoch
// ensures any in-flight GET that started before a logout/login never writes
// stale data back into API_CACHE after the wipe.
const AUTH_CLEARING = [
  '/api/auth/login',
  '/api/auth/logout',
  '/api/auth/logout-all',
  '/api/auth/invite/accept',
  '/api/auth/reset/accept',
];

// Sensitive or real-time endpoints must never be cached in bt-api-v1.
const NO_CACHE_API = (pathname) =>
  pathname === '/api/meta'
  || pathname === '/api/health'
  || pathname.startsWith('/api/admin/')
  || pathname.startsWith('/api/auth/')
  || pathname === '/api/account/export'
  || pathname === '/api/account/llm';

let authEpoch = 0;

self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  // Leave cross-origin requests (external cover CDNs, etc.) to the browser:
  // re-fetching them inside the SW hits CSP connect-src 'self' and breaks
  // external <img> loads in Chrome.
  if (url.origin !== location.origin) return;
  if (!url.pathname.startsWith('/api/')) {
    if (e.request.method !== 'GET') return;
    // Skip caching private cover-proxy bytes in the static shell cache.
    const cacheableShell = !url.pathname.startsWith('/cover-proxy');
    e.respondWith(
      fetch(new Request(e.request, { cache: 'no-cache' }))
        .then((res) => {
          if (cacheableShell && res.ok) {
            const clone = res.clone();
            caches.open(CACHE).then((c) => c.put(e.request, clone)).catch(() => {});
          }
          return res;
        })
        .catch(() => caches.match(e.request, { ignoreSearch: true }).then((r) => r || Response.error()))
    );
    return;
  }

  // API writes: try the network; offline, fail with a structured body the
  // app's api() helper surfaces as a toast instead of hanging forever.
  if (e.request.method !== 'GET') {
    const isAuthSwitch = AUTH_CLEARING.includes(url.pathname);
    if (isAuthSwitch) authEpoch++;
    e.respondWith(
      fetch(e.request).then(async (res) => {
        if (isAuthSwitch) {
          authEpoch++;
          await caches.delete(API_CACHE);
        }
        return res;
      }).catch(async () => {
        // Offline switch (e.g. logout while unreachable): wipe anyway, then
        // fail with a structured body the app's api() helper surfaces as a toast.
        if (isAuthSwitch) {
          authEpoch++;
          await caches.delete(API_CACHE);
        }
        return new Response(
          JSON.stringify({ error: 'offline — change not saved' }),
          { status: 503, headers: { 'Content-Type': 'application/json' } }
        );
      })
    );
    return;
  }

  // API reads: network-first with a runtime fallback for non-sensitive reads.
  if (NO_CACHE_API(url.pathname)) {
    e.respondWith(fetch(e.request).catch(() => Response.error()));
    return;
  }
  const reqEpoch = authEpoch;
  e.respondWith(
    fetch(new Request(e.request, { cache: 'no-cache' }))
      .then((res) => {
        if (res.ok && reqEpoch === authEpoch) {
          const clone = res.clone();
          caches.open(API_CACHE).then((c) => {
            if (reqEpoch === authEpoch) return c.put(e.request, clone);
          }).catch(() => {});
        }
        return res;
      })
      .catch(() => caches.match(e.request).then((r) => r || Response.error()))
  );
});
