// Metadata re-pull: bring a book's objective fields up to Hardcover's
// canonical copy. Series/genres/year are OVERWRITTEN (HC is the source of
// truth and the whole point of a re-pull); lengths stay fill-if-empty so
// corrected values survive; the cover follows overwriteCover — the bulk
// backfill keeps it fill-if-empty, while an explicit single-book re-pull
// sets it, because pressing the button on ONE book is deliberate intent
// ("this cover is wrong — replace it") and must actually replace it.
// title/author/tags/tiers/events are never touched. Degrades to
// {matched:false} on any HC failure — a re-pull must never 500 or mangle a book.
import { db } from '../db.js';
import { searchGoogleBooks } from '../metadata/google-books.js';
import { lookupAudibleAudio } from '../metadata/audible-search.js';
import { candidateAgreesWithAnchor } from '../metadata/agreement.js';
import { mapGenres } from '../genres-vocab.js';
import { parseJsonArr } from '../jsonarr.js';
import { bookAuthors, hcAuthors, mergeCoAuthors } from '../authors.js';
import { bookSeries, hcAllSeries } from '../series.js';
import { ensureSeriesRosterCached } from '../series-roster.js';
import {
  hardcoverBookById, hardcoverLookup, pickSeries, genresFrom, moodsFrom,
  hcDailyCapped, hcDailyCap,
} from '../metadata/hardcover-import.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Google Books genres for a book, strictly canonical (mapGenres drops
// unknowns and collapses breadcrumb variants) and held to the anchor via
// candidateAgreesWithAnchor so short titles can't pull genres from unrelated
// works. Null when Google fails — callers distinguish "checked, found
// nothing" (stamp synced) from "couldn't check" (leave for a retry).
async function googleGenresFor(book, { anchor = null, bypassCache = false } = {}) {
  if (!book.title) return null;
  const effAnchor = anchor || { title: book.title, author: book.author };
  const q = `intitle:${effAnchor.title}${effAnchor.author ? ` inauthor:${effAnchor.author}` : ''}`;
  let hits;
  try {
    hits = await searchGoogleBooks(q, { bypassCache });
  } catch (err) {
    console.warn(`[book-refresh] Google genres for "${book.title}" failed: ${err.message}`);
    return null;
  }
  const hit = hits.find((h) => candidateAgreesWithAnchor(effAnchor, h));
  return hit ? mapGenres(hit.genres) : [];
}

// HC-first union: Hardcover's crowd-ranked genres lead, Google adds whatever
// they know that HC didn't, and the whole list stays inside the canonical
// vocabulary (mapGenres already dropped unknowns on both sides).
const unionGenres = (hcGenres, gbGenres) =>
  [...new Set([...hcGenres, ...(gbGenres || []).filter((g) => !hcGenres.includes(g))])].slice(0, 6);

export async function refreshBookMetadata(book, { overwriteCover = false, bypassCache = false } = {}) {
  let b = null;
  const knownId = book.hardcover_id
    ?? (book.source_provider === 'hardcover' ? Number(book.source_id) : null);
  try {
    if (knownId) b = await hardcoverBookById(knownId, { bypassCache });
    if (!b) b = await hardcoverLookup(book.title, book.author, null, { bypassCache });
  } catch (err) {
    console.warn(`[book-refresh] "${book.title}" lookup failed: ${err.message}`);
    return { matched: false, changed: [] };
  }
  if (!b) return { matched: false, changed: [] };
  // Anchor secondary providers (Google Books, Audible/Audnexus) to Hardcover's
  // canonical title + author when available, falling back to the shelf row.
  const hcAuthorList = hcAuthors(b);
  const anchor = {
    title: b.title || book.title,
    author: hcAuthorList.join(', ') || book.author || null,
  };
  // All series memberships from Hardcover (with stay-put guard on the user's
  // existing primary series); index 0 syncs into series_name / series_order.
  const curSeries = bookSeries(book);
  const allSeries = hcAllSeries(b, book.title, curSeries);
  const primarySeries = allSeries[0] || null;
  const hcGenres = genresFrom(b);
  // Cross-check with Google on every refresh: HC-first union, so books HC
  // tagged sparsely pick up what Google knows. A Google failure keeps the
  // HC-only list and leaves genres_synced_at for the background reconciler.
  const gbGenres = await googleGenresFor(book, { anchor, bypassCache });
  const genres = unionGenres(hcGenres, gbGenres);
  const moods = moodsFrom(b);
  const set = {};
  const changed = [];
  // [column, hcValue, overwrite]
  const candidates = [
    ['series_name', primarySeries?.name || null, true],
    ['series_order', primarySeries?.order ?? null, true],
    ['published_year', b.release_year || null, true],
    ['page_count', b.pages || null, false],
    ['audio_runtime_minutes', b.audio_seconds ? Math.round(b.audio_seconds / 60) : null, false],
    // cover_locked: the member picked that cover deliberately (the panel's
    // 🖼 picker stores the bytes locally and flags the book) — even an
    // explicit re-pull keeps it; unlock + re-pull is the way back to HC's.
    ['cover_url', b.cached_image?.url || null, overwriteCover && !book.cover_locked],
  ];
  for (const [column, value, overwrite] of candidates) {
    if (value === null || value === undefined || value === '') continue;
    if (!overwrite && book[column] !== null && book[column] !== undefined && book[column] !== '') continue;
    if (book[column] === value) continue;
    set[column] = value;
    changed.push(column);
  }
  if (allSeries.length && JSON.stringify(allSeries) !== JSON.stringify(curSeries)) {
    set.series = JSON.stringify(allSeries);
    if (!changed.includes('series')) changed.push('series');
  }
  if (genres.length && JSON.stringify(genres) !== (book.genres || '[]')) {
    set.genres = JSON.stringify(genres);
    changed.push('genres');
  }
  // The Google cross-check ran, so reconciliation happened — stamp it either
  // way, or the background reconciler redoes the same work later.
  if (gbGenres !== null) {
    set.genres_synced_at = new Date().toISOString().slice(0, 19).replace('T', ' ');
  }
  if (moods.length && JSON.stringify(moods) !== (book.moods || '[]')) {
    set.moods = JSON.stringify(moods);
    changed.push('moods');
  }
  if (!book.hardcover_id && b.id) {
    set.hardcover_id = b.id;
    changed.push('hardcover_id');
  }
  // Explicit single-book re-pull (overwriteCover === true): fill missing
  // co-authors when Hardcover's author list is a strict superset of the
  // book's current author(s), without ever overwriting a hand-edited author.
  if (overwriteCover) {
    const upgraded = mergeCoAuthors(bookAuthors(book), hcAuthorList);
    if (upgraded) {
      set.author = upgraded.join(', ');
      set.authors = JSON.stringify(upgraded);
      changed.push('authors');
    }
  }
  if (Object.keys(set).length) {
    const assignments = Object.keys(set).map((c) => `${c}=?`).join(', ');
    db.prepare(`UPDATE books SET ${assignments} WHERE id=?`).run(...Object.values(set), book.id);
  }
  // Fill missing audiobook runtime/narrator from Audible/Audnexus (fill-if-empty).
  const afterHc = { ...book, ...set };
  if (!afterHc.audio_runtime_minutes || !afterHc.narrator) {
    const audioChanged = await audibleFallbackFill(afterHc, { anchor, bypassCache });
    for (const c of audioChanged) if (!changed.includes(c)) changed.push(c);
  }
  // On explicit single-book re-pull, also warm the series roster cache for every
  // series the book belongs to so Goals and Series Journey stay up to date.
  if (overwriteCover) {
    for (const s of bookSeries(afterHc)) {
      await ensureSeriesRosterCached(s.name);
    }
  }
  return { matched: true, changed, cover_locked: !!book.cover_locked };
}

// Audible / Audnexus fallback: fills missing audio_runtime_minutes and narrator
// (strictly fill-if-empty — never overwrites ABS runtimes or hand-edited values),
// verified against the book's anchor and cached in SQLite.
export async function audibleFallbackFill(book, { anchor = null, bypassCache = false } = {}) {
  const targets = ['audio_runtime_minutes', 'narrator']
    .filter((c) => book[c] === null || book[c] === undefined || book[c] === '');
  if (!targets.length || !book.title) return [];
  let hit;
  try {
    hit = await lookupAudibleAudio(book.title, book.author, { anchor, bypassCache });
  } catch (err) {
    console.warn(`[book-refresh] Audnexus fallback for "${book.title}" failed: ${err.message}`);
    return [];
  }
  if (!hit) return [];
  const set = {}, changed = [];
  for (const c of targets) {
    const val = hit[c];
    if (val === null || val === undefined || val === '') continue;
    set[c] = val;
    changed.push(c);
  }
  if (Object.keys(set).length) {
    const assignments = Object.keys(set).map((c) => `${c}=?`).join(', ');
    db.prepare(`UPDATE books SET ${assignments} WHERE id=?`).run(...Object.values(set), book.id);
  }
  return changed;
}

// Google Books fallback: when Hardcover has no profile for a book (novellas,
// niche editions, "hardcover_excluded" picks), a re-pull can still fetch the
// missing cover, page count and year from Google. Strictly fill-if-empty —
// Google metadata is the second source here and must never overwrite anything
// the user (or HC) already provided. Requires anchor agreement (title + author)
// so a same-ish title can't pull a stranger's data in; returns changed columns.
export async function googleFallbackFill(book, { bypassCache = false } = {}) {
  const targets = ['cover_url', 'page_count', 'published_year']
    .filter((c) => book[c] === null || book[c] === undefined || book[c] === '');
  if (!targets.length || !book.title) return [];
  const anchor = { title: book.title, author: book.author };
  const q = `intitle:${book.title}${book.author ? ` inauthor:${book.author}` : ''}`;
  let hits;
  try {
    hits = await searchGoogleBooks(q, { bypassCache });
  } catch (err) {
    console.warn(`[book-refresh] Google fallback for "${book.title}" failed: ${err.message}`);
    return [];
  }
  const hit = hits.find((h) => candidateAgreesWithAnchor(anchor, h));
  if (!hit) return [];
  const values = {
    cover_url: hit.cover_url || null,
    page_count: hit.page_count || null,
    published_year: hit.published_year || null,
  };
  const set = {}, changed = [];
  for (const c of targets) {
    const val = values[c];
    if (val === null || val === undefined || val === '') continue;
    set[c] = val;
    changed.push(c);
  }
  if (Object.keys(set).length) {
    const assignments = Object.keys(set).map((c) => `${c}=?`).join(', ');
    db.prepare(`UPDATE books SET ${assignments} WHERE id=?`).run(...Object.values(set), book.id);
  }
  return changed;
}

// Mark a book as having had a re-pull attempt (successful or not). The
// needs-re-pull flag defers to this stamp: once sources have been consulted
// and couldn't supply the missing bits, the badge would be permanent noise.
export const stampRefreshed = (id) =>
  db.prepare("UPDATE books SET metadata_refreshed_at=datetime('now') WHERE id=?").run(id);

// Bulk job: re-pull the whole library (paced by the shared HC client, ~400ms
// per call). Default only touches books missing a series, HC link, or moods
// that have never been re-pulled — the metadata stamp bounds the work, so
// books whose sources simply lack the data don't get re-fetched forever.
// Books flagged "no Hardcover profile" are skipped: every attempt would miss.
// all_users (admin sweep — the jobs route gates book_refresh to admins)
// walks every member in one job; it's the recovery path for imports that
// landed bare while the daily cap was exhausted.
export async function runBookRefresh({ only_missing = true, all_users = false } = {}, report, uid) {
  const uids = all_users
    ? db.prepare('SELECT id FROM users ORDER BY id').all().map((u) => u.id)
    : [uid];
  const totals = { candidates: 0, matched: 0, updated: 0, unmatched: [], users: uids.length };
  for (const [ui, u] of uids.entries()) {
    const books = db.prepare('SELECT * FROM books WHERE user_id=? ORDER BY id').all(u);
    const targets = books.filter((b) => !b.hardcover_excluded
      && (!only_missing || (!b.metadata_refreshed_at
        && (!b.hardcover_id || !b.series_name || !b.moods))));
    totals.candidates += targets.length;
    for (let i = 0; i < targets.length; i++) {
      const book = targets[i];
      // The daily cap kills every HC call until it resets — stamping these
      // books as attempted would evict them from every future only_missing
      // sweep, so the run stops cleanly where it stands. The result names
      // the reset time; re-run the sweep after it.
      if (hcDailyCapped()) {
        totals.capped = true;
        totals.cap_resets_at = hcDailyCap.resetAt;
        return totals;
      }
      report(Math.round(((ui + i / Math.max(1, targets.length)) / uids.length) * 100),
        `${ui + 1}/${uids.length} members · ${i + 1}/${targets.length}: ${book.title}`);
      const result = await refreshBookMetadata(book);
      stampRefreshed(book.id);
      if (result.matched) {
        totals.matched += 1;
        if (result.changed.length) totals.updated += 1;
      } else {
        totals.unmatched.push(book.title);
      }
    }
  }
  return totals;
}

// Background genre reconciler — the scheduled poller's workhorse. Walks books
// never cross-checked against Google Books (oldest first), merges Google's
// canonical genres into the stored HC list, and stamps the check. A Google
// failure leaves the stamp NULL so the next cycle retries that book; a clean
// "Google has nothing" stamps too, or the same book would be re-fetched
// forever. Budget-capped per tick so a whole-library backfill can't
// monopolize the process — the next cycle resumes where this one stopped.
export async function reconcileGenresBatch({ budgetMs = 5 * 60 * 1000 } = {}) {
  const pending = db.prepare(
    'SELECT id, title, author, genres FROM books WHERE genres_synced_at IS NULL ORDER BY id'
  ).all();
  let stamped = 0, merged = 0;
  const start = Date.now();
  for (const book of pending) {
    if (Date.now() - start > budgetMs) break;
    const gb = await googleGenresFor(book);
    if (gb !== null) {
      db.prepare("UPDATE books SET genres=?, genres_synced_at=datetime('now') WHERE id=?")
        .run(JSON.stringify(unionGenres(parseJsonArr(book.genres), gb)), book.id);
      stamped++;
      if (gb.length) merged++;
    }
    // Paced even on failure — a Google outage must not hot-loop the quota.
    await sleep(700);
  }
  return { found: pending.length, stamped, merged };
}
