// Persistent SQLite cache for external metadata lookups (Hardcover, Google
// Books, Audible/Audnexus). Survives container restarts and shares lookups
// across household members so repeat imports/refreshes don't burn API quota.
//
// Rules:
//   - Transient errors (429, 5xx, network timeout) are NEVER cached.
//   - Clean "not found" results get a short 6h TTL so missing books don't
//     hammer quota on every sweep.
//   - Backlist hits live 14 days; current/upcoming-year releases cap at 3 days
//     while early metadata settles.
//   - Manual single-book refreshes pass `bypassCache: true` and overwrite the
//     cached row with the fresh answer.
import { db } from '../db.js';

export const TTL_HIT_MS = 14 * 24 * 60 * 60 * 1000;
export const TTL_NEW_RELEASE_MS = 3 * 24 * 60 * 60 * 1000;
export const TTL_MISS_MS = 6 * 60 * 60 * 1000;
export const STALE_GRACE_MS = 30 * 24 * 60 * 60 * 1000;
export const MAX_CACHE_ROWS = 3000;

const sqliteUtc = (ms) => new Date(ms).toISOString().slice(0, 19).replace('T', ' ');

function parseSqliteUtcMs(ts) {
  if (!ts) return NaN;
  const s = String(ts).trim();
  const iso = s.includes('T')
    ? (s.endsWith('Z') ? s : `${s}Z`)
    : `${s.replace(' ', 'T')}Z`;
  return Date.parse(iso);
}

export function ttlForBook(publishedYear, found = true) {
  if (!found) return TTL_MISS_MS;
  const yr = Number(publishedYear);
  if (Number.isFinite(yr) && yr >= new Date().getFullYear()) return TTL_NEW_RELEASE_MS;
  return TTL_HIT_MS;
}

export function getCached(key, { allowStale = false, staleGraceMs = STALE_GRACE_MS } = {}) {
  try {
    const row = db.prepare(
      'SELECT payload, expires_at FROM metadata_cache WHERE cache_key=?'
    ).get(key);
    if (!row) return { hit: false, stale: false, value: null };
    const expiresMs = parseSqliteUtcMs(row.expires_at);
    const now = Date.now();
    if (Number.isFinite(expiresMs) && expiresMs > now) {
      return { hit: true, stale: false, value: JSON.parse(row.payload) };
    }
    const grace = Math.max(0, Number(staleGraceMs) || 0);
    if (allowStale && Number.isFinite(expiresMs) && expiresMs > now - grace) {
      return { hit: true, stale: true, value: JSON.parse(row.payload) };
    }
    return { hit: false, stale: false, value: null };
  } catch {
    return { hit: false, stale: false, value: null };
  }
}

export function setCached(key, provider, value, ttlMs = TTL_HIT_MS) {
  try {
    const now = Date.now();
    db.prepare(`
      INSERT INTO metadata_cache (cache_key, provider, payload, fetched_at, expires_at)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(cache_key) DO UPDATE SET
        provider=excluded.provider,
        payload=excluded.payload,
        fetched_at=excluded.fetched_at,
        expires_at=excluded.expires_at
    `).run(key, provider, JSON.stringify(value), sqliteUtc(now), sqliteUtc(now + ttlMs));
  } catch { /* cache write is best-effort */ }
}

export async function withMetadataCache(
  key,
  provider,
  fetcher,
  { bypassCache = false, onlyIfCached = false, staleGraceMs = STALE_GRACE_MS, ttlFor } = {}
) {
  if (onlyIfCached) {
    const cached = getCached(key, { allowStale: true, staleGraceMs });
    return cached.hit ? cached.value : null;
  }
  if (!bypassCache) {
    const cached = getCached(key);
    if (cached.hit) return cached.value;
  }
  try {
    const value = await fetcher();
    const ttlMs = typeof ttlFor === 'function'
      ? ttlFor(value)
      : (value ? TTL_HIT_MS : TTL_MISS_MS);
    setCached(key, provider, value, ttlMs);
    return value;
  } catch (err) {
    const stale = getCached(key, { allowStale: true, staleGraceMs });
    if (stale.hit && stale.value !== null && (!Array.isArray(stale.value) || stale.value.length > 0)) {
      return stale.value;
    }
    throw err;
  }
}

export function pruneMetadataCache() {
  const nowStr = sqliteUtc(Date.now());
  // Drop already-expired negative/empty misses immediately so they don't
  // sit around waiting out the 30-day stale-grace window.
  let deleted = db.prepare(
    "DELETE FROM metadata_cache WHERE expires_at <= ? AND payload IN ('null', '[]')"
  ).run(nowStr).changes;
  const staleCutoff = sqliteUtc(Date.now() - STALE_GRACE_MS);
  deleted += db.prepare('DELETE FROM metadata_cache WHERE expires_at <= ?').run(staleCutoff).changes;
  const total = db.prepare('SELECT COUNT(*) n FROM metadata_cache').get().n;
  if (total > MAX_CACHE_ROWS) {
    const excess = total - MAX_CACHE_ROWS;
    deleted += db.prepare(`
      DELETE FROM metadata_cache
      WHERE cache_key IN (
        SELECT cache_key FROM metadata_cache ORDER BY fetched_at ASC LIMIT ?
      )
    `).run(excess).changes;
  }
  return deleted;
}
