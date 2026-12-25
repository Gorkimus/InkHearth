import { Router } from 'express';
import { readSessionCookie, sessionUser } from '../auth.js';
import { config } from '../config.js';
import { assertFetchableUrl, readStreamCapped } from '../url-guard.js';

const r = Router();

// Same-origin re-serving of remote cover art, so the tier board's canvas
// export can paint every cover. The main CDNs (assets.hardcover.app, books
// .google.com) send no CORS headers — an <img> on the page displays them
// fine, but a crossOrigin image load for canvas drawing is refused, and the
// export degraded to letter tiles for exactly those books. The server
// fetches instead and hands the bytes back same-origin, keeping the canvas
// exportable (untainted). Host-whitelisted: this must never become an open
// proxy. Lives OUTSIDE /api on purpose — the service worker's offline cache
// owns that prefix and these bytes aren't account data — so it does its own
// session check.

const BUILTIN_HOSTS = new Set([
  'assets.hardcover.app',
  'covers.openlibrary.org',
  'books.google.com',
  'm.media-amazon.com',
]);
const EXTRA_HOSTS = new Set(config.coverProxyExtraHosts || []);

// Built-in CDNs require https:// and standard port (u.host === u.hostname);
// admin-configured COVER_PROXY_EXTRA_HOSTS may specify host:port (e.g. smoke mock).
const isExtraHost = (u) => EXTRA_HOSTS.has(u.host) || (!u.port && EXTRA_HOSTS.has(u.hostname));
const isBuiltinHost = (u) => u.protocol === 'https:' && (
  BUILTIN_HOSTS.has(u.host) || /^is\d+-ssl\.mzstatic\.com$/i.test(u.host)
);
const isAllowedTarget = (u) => (u.protocol === 'https:' || u.protocol === 'http:')
  && (isBuiltinHost(u) || isExtraHost(u));

// Raster types only: an image response this route never needs to be anything
// a canvas can't draw, and excluding svg keeps script-carrying markup out.
const ALLOWED_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif']);
const MAX_BYTES = 10 * 1024 * 1024;
const bad = (m) => Object.assign(new Error(m), { status: 400 });

r.get('/cover-proxy', async (req, res) => {
  if (!sessionUser(readSessionCookie(req))) return res.status(401).json({ error: 'not signed in' });
  let target;
  try { target = new URL(String(req.query.url || '')); } catch { return res.status(400).json({ error: 'bad url' }); }
  if (!isAllowedTarget(target)) return res.status(400).json({ error: 'host not allowed' });
  try {
    let cur = target;
    let upstream;
    for (let hop = 0; ; hop++) {
      if (!isAllowedTarget(cur)) throw new Error('redirect host not allowed');
      if (!isExtraHost(cur)) await assertFetchableUrl(cur.href, bad, { label: 'cover proxy URLs' });
      upstream = await fetch(cur, { signal: AbortSignal.timeout(10_000), redirect: 'manual' });
      if (upstream.status >= 300 && upstream.status < 400 && hop < 3) {
        const loc = upstream.headers.get('location');
        if (!loc) break;
        cur = new URL(loc, cur);
        continue;
      }
      break;
    }
    const type = (upstream.headers.get('content-type') || '').split(';')[0].trim();
    if (!upstream.ok || !ALLOWED_TYPES.has(type)) throw new Error('upstream image rejected');
    const buf = await readStreamCapped(upstream, MAX_BYTES, () => new Error('too large'));
    res.setHeader('Content-Type', type);
    res.set({
      // Cover URLs are stable content addresses (edition/<id>/<uuid>.jpg) —
      // the browser may hold them for a week instead of re-fetching per export.
      'Cache-Control': 'private, max-age=604800',
      'X-Content-Type-Options': 'nosniff',
      // If navigated to directly: render, run nothing (an <img> embed ignores
      // response CSP, so this costs nothing there).
      'Content-Security-Policy': 'sandbox; default-src \'none\'',
    });
    res.send(buf);
  } catch {
    res.status(502).json({ error: 'cover fetch failed' });
  }
});

export default r;
