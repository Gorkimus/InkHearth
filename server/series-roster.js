// Shared Hardcover series roster cache reader/fetcher and ladder counter.
// Uses the same `series_cache` table and ladder rules as Series Journey so
// Goals and Series Journey always agree on how many published books a series has.
import { db } from './db.js';
import { tzYear } from './streak.js';
import { seriesRosters } from './metadata/hardcover.js';
import { isNoiseTitle, hardcoverEnabled } from './metadata/index.js';

export const seriesCacheKey = (name) =>
  String(name || '').toLowerCase().replace(/[’‘`´]/g, "'").replace(/\s+/g, ' ').trim();

const NON_LATIN_SCRIPT = /[\u0400-\u04FF\u0600-\u06FF\u0590-\u05FF\u3040-\u30FF\u4E00-\u9FFF\uAC00-\uD7AF\u0370-\u03FF]/;

// English-only + non-compilation guard applied to both fresh and legacy cached
// Hardcover roster entries.
export function isEligibleRosterEntry(r) {
  if (!r || !Number.isFinite(r.position)) return false;
  if (r.compilation) return false;
  const lang = String(r.language || '').toLowerCase().trim();
  if (lang && lang !== 'en') return false;
  if (!lang && NON_LATIN_SCRIPT.test(r.title || '')) return false;
  if (isNoiseTitle(r.title)) return false;
  return true;
}

// Per-user series total-book overrides (`series_overrides.total_books`).
// Case-insensitive lookup by trimmed series name; setting null clears the
// override and prunes the row if no rating override remains.
export function getSeriesTotalOverridesMap(uid) {
  const map = new Map();
  const rows = db.prepare(
    'SELECT series_name, total_books FROM series_overrides WHERE user_id=? AND total_books IS NOT NULL'
  ).all(uid);
  for (const r of rows) {
    const key = String(r.series_name || '').trim().toLowerCase();
    if (key && Number.isInteger(r.total_books) && r.total_books > 0) map.set(key, r.total_books);
  }
  return map;
}

export function setSeriesTotalOverride(uid, seriesName, totalBooks) {
  const name = String(seriesName || '').trim();
  if (!name) return;
  const existing = db.prepare(
    'SELECT id, series_name, rating FROM series_overrides WHERE user_id=? AND lower(series_name)=lower(?)'
  ).get(uid, name);
  const val = totalBooks === null || totalBooks === undefined || totalBooks === ''
    ? null
    : Math.round(Number(totalBooks));
  if (val !== null && (!Number.isInteger(val) || val < 1 || val > 1000)) {
    throw Object.assign(new Error('series total_books must be an integer 1-1000'), { status: 400 });
  }
  if (val === null) {
    if (!existing) return;
    if (existing.rating) {
      db.prepare('UPDATE series_overrides SET total_books=NULL WHERE id=?').run(existing.id);
    } else {
      db.prepare('DELETE FROM series_overrides WHERE id=?').run(existing.id);
    }
    return;
  }
  if (existing) {
    db.prepare('UPDATE series_overrides SET total_books=? WHERE id=?').run(val, existing.id);
  } else {
    db.prepare('INSERT INTO series_overrides (user_id, series_name, total_books) VALUES (?,?,?)')
      .run(uid, name, val);
  }
}

const normalizeCached = (parsed, name) => {
  if (!Array.isArray(parsed) || !parsed.length) return [];
  return Array.isArray(parsed[0]?.roster)
    ? parsed
    : [{ id: null, name, roster: parsed.filter((r) => r && Number.isFinite(r.position)) }];
};

/**
 * Synchronous read from `series_cache` (accepts stale entries too — fast and
 * zero-network for /stats and /goals loads).
 */
export function readCachedRosters(name) {
  const key = seriesCacheKey(name);
  if (!key) return null;
  const row = db.prepare('SELECT books FROM series_cache WHERE series_key=?').get(key);
  if (!row) return null;
  try {
    return normalizeCached(JSON.parse(row.books), name);
  } catch {
    return null;
  }
}

/**
 * Batch synchronous read from `series_cache` for a collection of series names
 * (1 SQL query instead of N per-series lookups in /stats and /goals).
 * Returns Map<seriesCacheKey, normalizedRosters[]>.
 */
export function readCachedRostersBatch(names) {
  const out = new Map();
  const keyToName = new Map();
  for (const name of names || []) {
    const key = seriesCacheKey(name);
    if (key && !keyToName.has(key)) keyToName.set(key, name);
  }
  const keys = [...keyToName.keys()];
  if (!keys.length) return out;
  for (let i = 0; i < keys.length; i += 400) {
    const chunk = keys.slice(i, i + 400);
    const rows = db.prepare(
      `SELECT series_key, books FROM series_cache WHERE series_key IN (${chunk.map(() => '?').join(',')})`
    ).all(...chunk);
    for (const row of rows) {
      try {
        out.set(row.series_key, normalizeCached(JSON.parse(row.books), keyToName.get(row.series_key)));
      } catch { /* ignore malformed cache row */ }
    }
  }
  return out;
}

/**
 * Ensure `series_cache` has a fresh roster for `name` (fetches from Hardcover
 * on demand if missing/expired, never throws).
 */
export async function ensureSeriesRosterCached(name) {
  const key = seriesCacheKey(name);
  if (!key) return null;
  const row = db.prepare('SELECT books, fetched_at FROM series_cache WHERE series_key=?').get(key);
  if (row) {
    try {
      const parsed = normalizeCached(JSON.parse(row.books), name);
      const days = parsed.length ? 7 : 1;
      const cutoff = new Date(Date.now() - days * 86400000).toISOString().replace('T', ' ').slice(0, 19);
      if (row.fetched_at > cutoff) return parsed;
    } catch { /* refetch */ }
  }
  if (!hardcoverEnabled()) return readCachedRosters(name);
  let timer;
  try {
    const rosters = await Promise.race([
      seriesRosters(name),
      new Promise((_, rej) => { timer = setTimeout(() => rej(new Error('timeout')), 8000); }),
    ]);
    if (rosters === null) return readCachedRosters(name);
    db.prepare(`INSERT INTO series_cache (series_key, books) VALUES (?,?)
      ON CONFLICT(series_key) DO UPDATE SET books=excluded.books, fetched_at=datetime('now')`)
      .run(key, JSON.stringify(rosters));
    return rosters;
  } catch {
    return readCachedRosters(name);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Compute the published book count for a series from cached Hardcover rosters
 * + the user's shelf rows (mirrors Series Journey's ladder rules).
 * Returns an integer count or null if no roster matches.
 */
export function computeSeriesLadderCount(candidates, shelfRows = []) {
  if (!Array.isArray(candidates) || !candidates.length) return null;
  const myIds = new Set(shelfRows.map((r) => r.hardcover_id).filter(Boolean));

  const rosterRaw = [];
  for (const c of candidates) {
    if (c.roster?.some((r) => myIds.has(r.hardcover_id))) rosterRaw.push(...c.roster);
  }
  // If none of the user's shelf rows have a hardcover_id yet, fall back to the
  // sole candidate roster when unambiguous (1 candidate).
  if (!rosterRaw.length && candidates.length === 1 && candidates[0].roster?.length) {
    rosterRaw.push(...candidates[0].roster);
  }
  if (!rosterRaw.length) return null;

  const curYear = tzYear();
  const releasedOnly = (r) => !r.release_year || r.release_year <= curYear;
  const cleaned = rosterRaw.filter((r) => isEligibleRosterEntry(r) && releasedOnly(r));

  const normT = (t) => String(t || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  const variants = new Set();
  for (const a of cleaned) {
    for (const b of cleaned) {
      if (a === b) continue;
      const na = normT(a.title);
      const nb = normT(b.title);
      if (na.length > nb.length + 3 && nb.length >= 10 && na.includes(nb)) variants.add(a);
    }
  }

  const byPosition = new Map();
  for (const r of cleaned) {
    if (variants.has(r)) continue;
    const prev = byPosition.get(r.position);
    if (!prev || (r.users_count || 0) > (prev.users_count || 0)) byPosition.set(r.position, r);
  }
  const all = [...byPosition.values()].sort((a, b) => a.position - b.position);

  for (const b of shelfRows) {
    const pos = Number(b.series_order);
    if (!Number.isFinite(pos) || pos < 0.5) continue;
    if (all.some((r) => r.position === pos)) continue;
    all.push({
      position: pos,
      hardcover_id: b.hardcover_id,
      title: b.title,
      author: b.author,
      release_year: b.published_year ?? null,
      users_count: 0,
      mine: true,
    });
  }
  all.sort((a, b) => a.position - b.position);
  for (const r of all) {
    if (r.hardcover_id && myIds.has(r.hardcover_id)) r.mine = true;
  }

  // Whole numbers + half steps from 0.5 upward (e.g. #0.5 The Eleventh Metal,
  // #3.5 Secret History), plus any finer decimal the member owns on their
  // shelf (e.g. #1.75 The Emperor's Soul).
  const slots = all.filter((r) => r.position >= 0.5
    && (Number.isInteger(r.position) || r.position % 1 === 0.5 || r.mine));
  let roster = slots.length ? slots : all.filter((r) => r.position > 0);

  if (roster.length > 1) {
    let lastMine = -1;
    roster.forEach((r, i) => { if (r.mine) lastMine = i; });
    let end = -1;
    for (let i = 1; i < roster.length; i++) {
      if (roster[i].position - roster[i - 1].position > 1 && i > lastMine) { end = i; break; }
    }
    if (end !== -1) roster = roster.slice(0, end);
  }

  return roster.length || null;
}
