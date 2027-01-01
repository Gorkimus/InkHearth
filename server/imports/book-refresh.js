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
  hardcoverBookById, hardcoverBooksByIds, hardcoverLookup, pickSeries,
  genresFrom, moodsFrom, hcDailyCapped, hcDailyCap, hcReserveReached,
  hardcoverEnabled,
} from '../metadata/hardcover-import.js';
import { isFieldLocked } from '../locks.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const normIsbn13 = (v) => {
  const d = String(v ?? '').replace(/[^0-9]/g, '');
  return d.length === 13 ? d : null;
};
const normAsin = (v) => {
  const s = String(v ?? '').trim().toUpperCase();
  return /^[A-Z0-9]{10}$/.test(s) ? s : null;
};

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

// Apply a fetched Hardcover book object onto a shelf row, respecting per-field
// locks. Shared by single-book refresh and batched matched-book sweeps.
export async function applyHardcoverBook(book, b, {
  overwriteCover = false,
  bypassCache = false,
  checkGoogle = true,
  checkAudible = true,
} = {}) {
  if (!b) return { matched: false, changed: [] };
  // Anchor secondary providers (Google Books, Audible/Audnexus) to Hardcover's
  // canonical title + author when available, falling back to the shelf row.
  const hcAuthorList = hcAuthors(b);
  const hcIsbn13 = normIsbn13(b.isbn13 ?? b.isbn);
  const anchor = {
    title: b.title || book.title,
    author: hcAuthorList.join(', ') || book.author || null,
    isbn: hcIsbn13 || book.isbn13 || null,
  };
  // All series memberships from Hardcover (with stay-put guard on the user's
  // existing primary series); index 0 syncs into series_name / series_order.
  const curSeries = bookSeries(book);
  const allSeries = hcAllSeries(b, book.title, curSeries);
  const primarySeries = allSeries[0] || null;
  const hcGenres = genresFrom(b);
  const genresLocked = isFieldLocked(book, 'genres');
  // Cross-check with Google on every refresh unless genres are locked or the
  // caller skipped Google (e.g. batched sweep on a book already genre-synced).
  const gbGenres = (!genresLocked && checkGoogle)
    ? await googleGenresFor(book, { anchor, bypassCache })
    : null;
  const genres = unionGenres(hcGenres, gbGenres);
  const moods = moodsFrom(b);
  const set = {};
  const changed = [];
  // [column, hcValue, overwrite, lockField]
  const candidates = [
    ['published_year', b.release_year || null, true, 'published_year'],
    ['page_count', b.pages || null, false, 'page_count'],
    ['audio_runtime_minutes', b.audio_seconds ? Math.round(b.audio_seconds / 60) : null, false, 'audio_runtime_minutes'],
    // cover_locked / locked_fields 'cover': never touch cover_url when locked.
    ['cover_url', b.cached_image?.url || null, overwriteCover, 'cover'],
    ['isbn13', hcIsbn13, false, 'isbn13'],
  ];
  for (const [column, value, overwrite, lockField] of candidates) {
    if (value === null || value === undefined || value === '') continue;
    if (isFieldLocked(book, lockField)) continue;
    if (!overwrite && book[column] !== null && book[column] !== undefined && book[column] !== '') continue;
    if (book[column] === value) continue;
    set[column] = value;
    changed.push(column);
  }
  if (!isFieldLocked(book, 'series') && allSeries.length && JSON.stringify(allSeries) !== JSON.stringify(curSeries)) {
    set.series = JSON.stringify(allSeries);
    set.series_name = primarySeries?.name || null;
    set.series_order = primarySeries?.order ?? null;
    if (!changed.includes('series')) changed.push('series');
  }
  if (!genresLocked && genres.length && JSON.stringify(genres) !== (book.genres || '[]')) {
    set.genres = JSON.stringify(genres);
    changed.push('genres');
  }
  // The Google cross-check ran, so reconciliation happened — stamp it either
  // way, or the background reconciler redoes the same work later.
  if (!genresLocked && gbGenres !== null) {
    set.genres_synced_at = new Date().toISOString().slice(0, 19).replace('T', ' ');
  }
  if (!isFieldLocked(book, 'moods') && moods.length && JSON.stringify(moods) !== (book.moods || '[]')) {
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
  if (overwriteCover && !isFieldLocked(book, 'authors')) {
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
  // Fill missing audiobook runtime/narrator/asin from Audible/Audnexus (fill-if-empty).
  const afterHc = { ...book, ...set };
  if (checkAudible && ((!afterHc.audio_runtime_minutes && !isFieldLocked(afterHc, 'audio_runtime_minutes'))
    || (!afterHc.narrator && !isFieldLocked(afterHc, 'narrator'))
    || (!afterHc.asin && !isFieldLocked(afterHc, 'asin')))) {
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
  return { matched: true, changed, cover_locked: isFieldLocked(book, 'cover') };
}

export async function refreshBookMetadata(book, { overwriteCover = false, bypassCache = false } = {}) {
  let b = null;
  const knownId = book.hardcover_id
    ?? (book.source_provider === 'hardcover' ? Number(book.source_id) : null);
  try {
    if (knownId) b = await hardcoverBookById(knownId, { bypassCache });
    if (!b) b = await hardcoverLookup(book.title, book.author, book.isbn13 || null, { bypassCache });
  } catch (err) {
    console.warn(`[book-refresh] "${book.title}" lookup failed: ${err.message}`);
    return { matched: false, changed: [] };
  }
  return applyHardcoverBook(book, b, { overwriteCover, bypassCache });
}

// Audible / Audnexus fallback: fills missing audio_runtime_minutes, narrator,
// and asin (strictly fill-if-empty and unlocked — never overwrites ABS runtimes
// or hand-edited values), verified against the book's anchor and cached in SQLite.
export async function audibleFallbackFill(book, { anchor = null, bypassCache = false } = {}) {
  const targets = ['audio_runtime_minutes', 'narrator', 'asin']
    .filter((c) => !isFieldLocked(book, c) && (book[c] === null || book[c] === undefined || book[c] === ''));
  if (!targets.length || !book.title) return [];
  let hit;
  try {
    hit = await lookupAudibleAudio(book.title, book.author, {
      anchor,
      asin: book.asin || undefined,
      bypassCache,
    });
  } catch (err) {
    console.warn(`[book-refresh] Audnexus fallback for "${book.title}" failed: ${err.message}`);
    return [];
  }
  if (!hit) return [];
  const values = {
    audio_runtime_minutes: hit.audio_runtime_minutes ?? null,
    narrator: hit.narrator || null,
    asin: normAsin(hit.asin),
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

// Google Books fallback: when Hardcover has no profile for a book (novellas,
// niche editions, "hardcover_excluded" picks), a re-pull can still fetch the
// missing cover, page count, year, and isbn13 from Google. Strictly fill-if-empty
// and respects field locks — Google metadata is the second source here and must
// never overwrite anything the user (or HC) already provided. Requires anchor
// agreement (title + author) so a same-ish title can't pull a stranger's data
// in; returns changed columns.
export async function googleFallbackFill(book, { bypassCache = false } = {}) {
  const lockKey = { cover_url: 'cover', page_count: 'page_count', published_year: 'published_year', isbn13: 'isbn13' };
  const targets = ['cover_url', 'page_count', 'published_year', 'isbn13']
    .filter((c) => !isFieldLocked(book, lockKey[c]) && (book[c] === null || book[c] === undefined || book[c] === ''));
  if (!targets.length || !book.title) return [];
  const anchor = { title: book.title, author: book.author, isbn: book.isbn13 || null };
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
    isbn13: normIsbn13(hit.isbn13 ?? hit.isbn),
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

// True when a book is missing at least one unlocked metadata field that
// Hardcover can supply (including empty JSON arrays '[]' on genres/moods).
export function bookHasMissingMetadata(b) {
  if (!b.hardcover_id && !b.hardcover_excluded) return true;
  if ((!b.cover_url || !String(b.cover_url).trim()) && !isFieldLocked(b, 'cover')) return true;
  if (!b.word_count && !b.page_count && !b.audio_runtime_minutes
    && (!isFieldLocked(b, 'page_count') || !isFieldLocked(b, 'audio_runtime_minutes'))) return true;
  if (parseJsonArr(b.genres).length === 0 && !isFieldLocked(b, 'genres')) return true;
  if (parseJsonArr(b.moods).length === 0 && !isFieldLocked(b, 'moods')) return true;
  if (!b.published_year && !isFieldLocked(b, 'published_year')) return true;
  if (!b.series_name && !isFieldLocked(b, 'series')) return true;
  return false;
}

// Shared selector for book_refresh, hc_catchup, and dry-run previews so
// preview counts match actual job execution. When `retry_older_days` is set,
// books with missing fields whose last refresh attempt is older than N days
// become eligible again instead of being permanently skipped.
export function selectBookRefreshTargets({
  only_missing = true,
  all_users = false,
  user_id = null,
  retry_older_days = null,
} = {}) {
  const uids = all_users
    ? db.prepare('SELECT id FROM users ORDER BY id').all().map((u) => u.id)
    : (user_id ? [Number(user_id)] : []);
  if (!uids.length) return { uids: [], matched: [], unmatched: [] };

  const cutoff = retry_older_days && Number(retry_older_days) > 0
    ? new Date(Date.now() - Number(retry_older_days) * 86400_000).toISOString().slice(0, 19).replace('T', ' ')
    : null;

  const matched = [];
  const unmatched = [];
  for (const u of uids) {
    const books = db.prepare('SELECT * FROM books WHERE user_id=? ORDER BY id').all(u);
    for (const b of books) {
      if (b.hardcover_excluded) continue;
      if (only_missing) {
        if (!bookHasMissingMetadata(b)) continue;
        if (b.metadata_refreshed_at && (!cutoff || b.metadata_refreshed_at > cutoff)) continue;
      }
      const knownId = b.hardcover_id
        ?? (b.source_provider === 'hardcover' && Number.isInteger(Number(b.source_id)) ? Number(b.source_id) : null);
      if (knownId) matched.push({ ...b, _knownHcId: Number(knownId) });
      else unmatched.push(b);
    }
  }
  return { uids, matched, unmatched };
}

// Bulk job: re-pull books against Hardcover.
// Phase 1 batches all books that already have a hardcover_id (50 IDs = 1 API
// call) so refreshing hundreds of matched books uses only a handful of calls.
// Phase 2 looks up unmatched books (hardcover_id IS NULL) one by one.
// Stops cleanly on Hardcover's daily cap, quota reserve, or cooperative cancel.
export async function runBookRefresh({
  only_missing = true,
  all_users = false,
  retry_older_days = null,
  reserve = 0,
  bypass_cache = false,
  max_unmatched = null,
} = {}, report = () => {}, uid = null, token = null) {
  const { uids, matched, unmatched } = selectBookRefreshTargets({
    only_missing,
    all_users,
    user_id: uid,
    retry_older_days,
  });
  const unmatchedSlice = max_unmatched && Number(max_unmatched) > 0
    ? unmatched.slice(0, Math.round(Number(max_unmatched)))
    : unmatched;
  const totalCount = matched.length + unmatchedSlice.length;
  const totals = {
    candidates: totalCount,
    matched_candidates: matched.length,
    unmatched_candidates: unmatchedSlice.length,
    matched: 0,
    updated: 0,
    api_calls: 0,
    unmatched: [],
    users: uids.length,
    cancelled: false,
  };
  if (!totalCount) return totals;

  let processed = 0;

  // Phase 1: Batched fetch for books that already have a Hardcover ID (50/call).
  if (matched.length && hardcoverEnabled()) {
    report(2, `Fetching ${matched.length} matched books in batches…`);
    const ids = matched.map((b) => b._knownHcId);
    const batch = await hardcoverBooksByIds(ids, {
      bypassCache: Boolean(bypass_cache),
      batchSize: 50,
      reserve,
      token,
    });
    totals.api_calls += batch.apiCalls;

    for (const book of matched) {
      if (token?.cancelled?.()) { totals.cancelled = true; return totals; }
      const hcBook = batch.books.get(book._knownHcId) || null;
      // If we stopped early due to cap/reserve and this ID wasn't fetched, leave unstamped.
      if (!hcBook && (batch.capped || batch.reserveHit)) continue;
      processed += 1;
      report(Math.round((processed / Math.max(1, totalCount)) * 100),
        `Matched ${processed}/${totalCount}: ${book.title}`);
      if (hcBook) {
        // In batched sweeps, avoid burning Google Books quota on books that
        // already have genres or were already Google-reconciled.
        const needGoogle = parseJsonArr(book.genres).length === 0 && !book.genres_synced_at;
        const result = await applyHardcoverBook(book, hcBook, {
          overwriteCover: false,
          bypassCache: Boolean(bypass_cache),
          checkGoogle: needGoogle,
          checkAudible: false,
        });
        stampRefreshed(book.id);
        if (result.matched) {
          totals.matched += 1;
          if (result.changed.length) totals.updated += 1;
        }
      } else {
        stampRefreshed(book.id);
        totals.unmatched.push(book.title);
      }
    }

    if (batch.capped) {
      totals.capped = true;
      totals.cap_resets_at = hcDailyCap.resetAt;
      return totals;
    }
    if (batch.reserveHit) {
      totals.reserve_hit = true;
      return totals;
    }
  }

  // Phase 2: Individual lookup for books without a Hardcover ID yet.
  for (let i = 0; i < unmatchedSlice.length; i++) {
    if (token?.cancelled?.()) { totals.cancelled = true; return totals; }
    if (hcDailyCapped()) {
      totals.capped = true;
      totals.cap_resets_at = hcDailyCap.resetAt;
      return totals;
    }
    if (reserve > 0 && hcReserveReached(reserve)) {
      totals.reserve_hit = true;
      return totals;
    }
    const book = unmatchedSlice[i];
    processed += 1;
    report(Math.round((processed / Math.max(1, totalCount)) * 100),
      `Unmatched ${i + 1}/${unmatchedSlice.length}: ${book.title}`);
    const result = await refreshBookMetadata(book, { bypassCache: Boolean(bypass_cache) });
    stampRefreshed(book.id);
    if (result.matched) {
      totals.matched += 1;
      if (result.changed.length) totals.updated += 1;
    } else {
      totals.unmatched.push(book.title);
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
    'SELECT id, title, author, genres, locked_fields, cover_locked FROM books WHERE genres_synced_at IS NULL ORDER BY id'
  ).all();
  let stamped = 0, merged = 0;
  const start = Date.now();
  for (const book of pending) {
    if (Date.now() - start > budgetMs) break;
    if (isFieldLocked(book, 'genres')) continue;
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
