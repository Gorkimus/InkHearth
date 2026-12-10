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
export const MAX_CACHE_ROWS = 5000;

const sqliteUtc = (ms) => new Date(ms).toISOString().slice(0, 19).replace('T', ' ');

export function ttlForBook(publishedYear, found = true) {
  if (!found) return TTL_MISS_MS;
  const yr = Number(publishedYear);
  if (Number.isFinite(yr) && yr >= new Date().getFullYear()) return TTL_NEW_RELEASE_MS;
  return TTL_HIT_MS;
}

export function getCached(key) {
  try {
    const row = db.prepare(
      "SELECT payload FROM metadata_cache WHERE cache_key=? AND expires_at > datetime('now')"
    ).get(key);
    if (!row) return { hit: false, value: null };
    return { hit: true, value: JSON.parse(row.payload) };
  } catch {
    return { hit: false, value: null };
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

export async function withMetadataCache(key, provider, fetcher, { bypassCache = false, ttlFor } = {}) {
  if (!bypassCache) {
    const cached = getCached(key);
    if (cached.hit) return cached.value;
  }
  const value = await fetcher();
  const ttlMs = typeof ttlFor === 'function'
    ? ttlFor(value)
    : (value ? TTL_HIT_MS : TTL_MISS_MS);
  setCached(key, provider, value, ttlMs);
  return value;
}

export function pruneMetadataCache() {
  let deleted = db.prepare("DELETE FROM metadata_cache WHERE expires_at <= datetime('now')").run().changes;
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
