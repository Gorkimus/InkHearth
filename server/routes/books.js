import { Router } from 'express';
import { existsSync, mkdirSync, writeFileSync, readdirSync, unlinkSync } from 'node:fs';
import path from 'node:path';
import { db, currentUserId } from '../db.js';
import { config } from '../config.js';
import { assertFetchableUrl } from '../url-guard.js';
import { noteReadingDay } from '../streak.js';
import { notifyCircleFinish } from '../notify.js';
import { announceFinish, announceStart } from '../discord.js';
import { searchMetadata, enrichWithHardcover, hardcoverEnabled, isNoiseTitle } from '../metadata/index.js';
import { fetchVolumes, searchGoogleBooks } from '../metadata/google-books.js';
import { searchOpenLibrary } from '../metadata/openlibrary.js';
import { seriesRosters } from '../metadata/hardcover.js';
import { bookInfo } from '../metadata/book-info.js';
import { hardcoverLookup, hardcoverByIsbn, hardcoverEditionCovers, pickSeries, genresFrom, moodsFrom, normTags } from '../metadata/hardcover-import.js';
import { searchAudibleCovers } from '../metadata/audible-search.js';
import { mapGenres } from '../genres-vocab.js';
import { fetchJson } from '../metadata/fetch.js';
import { resolveLlm } from '../llm.js';
import { parseJsonArr } from '../jsonarr.js';
import { bookAuthors, normalizeAuthors, hcAuthors } from '../authors.js';
import { bookSeries, normalizeSeries, hcAllSeries } from '../series.js';
import {
  readCachedRosters, computeSeriesLadderCount, isEligibleRosterEntry,
  getSeriesTotalOverridesMap, setSeriesTotalOverride,
} from '../series-roster.js';
import { refreshBookMetadata, googleFallbackFill, audibleFallbackFill, stampRefreshed } from '../imports/book-refresh.js';
import { multiRefreshBook } from '../imports/multi-refresh.js';
import { mergeUnified } from '../search-merge.js';
import { invalidateWorkGraph } from '../works.js';
import { searchShelves, hydrateCatalogMatches, circleRatingsForBook, readModalRatingsScope } from './members.js';

const r = Router();

const bad = (msg) => Object.assign(new Error(msg), { status: 400 });

const normTitle = (s) => (s || '').toLowerCase().replace(/[^a-z0-9]+/g, '');

const localToday = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

function parseBook(row) {
  if (!row) return row;
  return {
    ...row,
    authors: bookAuthors(row),
    series: bookSeries(row),
    genres: parseJsonArr(row.genres),
    moods: parseJsonArr(row.moods),
    tags: parseJsonArr(row.tags),
    // Missing Hardcover enrichment — a re-pull (POST /books/:id/refresh) can
    // still fetch cover, lengths, series, genres and moods. Surfaces as the
    // library's ↻ badge and the "Needs re-pull" filter. The flag defers to the
    // metadata stamp (set on every re-pull attempt): once sources have been
    // consulted and genuinely lack the data — HC entries with no lengths, no
    // mood tags, no cover — the badge would be permanent noise, so it stops.
    // Books marked hardcover_excluded have no HC profile at all (novellas,
    // niche editions) — they opt out of the flag entirely.
    needs_refresh: !row.hardcover_excluded && !row.metadata_refreshed_at && (!row.hardcover_id || !row.cover_url
      || (!row.page_count && !row.audio_runtime_minutes)),
    hardcover_excluded: !!row.hardcover_excluded,
    cover_locked: !!row.cover_locked,
  };
}

// ---------- meta ----------

r.get('/meta', (req, res) => {
  res.json({
    user: req.user ? { id: req.user.id, name: req.user.name, is_admin: !!req.user.is_admin } : null,
    hardcover_enabled: hardcoverEnabled(),
    // Can THIS signed-in user generate recommendations (own key or shared)?
    llm_enabled: !!resolveLlm(req.user?.id),
    build: config.startedAt, // changes on every server restart → SPA update toast
    // undefined on production → key omitted from the payload entirely
    label: config.instanceLabel || undefined,
    discord_invite_url: config.discord.inviteUrl || undefined,
    export_brand_url: config.exportBrandUrl || undefined,
  });
});

// ---------- search / books ----------

r.get('/search', async (req, res, next) => {
  // Quotes mean the member wants the full phrase — strip them and force the
  // exact (name-gated) paths for this search. Typed unquoted stays forgiving.
  const quoted = /^"(.+)"$/.exec((req.query.q || '').trim());
  const q = (quoted ? quoted[1] : (req.query.q || '')).trim();
  const exact = req.query.exact === '1' || Boolean(quoted);
  if (q.length < 2) return res.json({ results: [] });
  const SEARCH_FIELDS = ['all', 'title', 'author', 'series'];
  const field = SEARCH_FIELDS.includes(req.query.field) ? req.query.field : 'all';
  try {
    // Samples, anthologies and boxed sets are filtered out unless the client's
    // "collections & samples" toggle asks for them; owned books are hidden
    // unless the "include books already in library" toggle asks for them.
    const { results: found, noiseHidden } = await searchMetadata(q, {
      includeCollections: req.query.collections === '1',
      field,
      exact, // click-through deep links and quoted queries: name-gated
    });
    const uid = currentUserId();
    const hideOwned = req.query.owned !== '1';
    const ownedRows = hideOwned
      ? db.prepare('SELECT title, author, source_provider, source_id FROM books WHERE user_id=?').all(uid)
      : [];
    const bySource = new Set(ownedRows
      .filter((b) => b.source_provider && b.source_id)
      .map((b) => `${b.source_provider}|${b.source_id}`));
    const byTitleAuthor = new Set(ownedRows.map((b) => `${normTitle(b.title)}|${normTitle(b.author)}`));
    const results = found.filter((r) => {
      if (r.provider && r.source_id && bySource.has(`${r.provider}|${r.source_id}`)) return false;
      return !byTitleAuthor.has(`${normTitle(r.title)}|${normTitle(r.author)}`);
    });
    // Exact mode on the free-text fields keeps only full-phrase matches —
    // quotes are a promise that every word belongs together.
    const phrase = normTitle(q);
    const phraseOk = (r) => !exact || field === 'series' || field === 'author'
      || normTitle(r.title || '').includes(phrase) || normTitle(r.author || '').includes(phrase);
    const finalResults = results.filter(phraseOk);
    const hiddenOwned = hideOwned ? found.length - results.length : 0;
    res.json({
      results: finalResults,
      hidden: hideOwned ? hiddenOwned : 0,
      noise_hidden: noiseHidden,
    });
  } catch (err) {
    console.warn(`[search] "${q}" failed:`, err.message);
    next(Object.assign(new Error('Book search is unreachable right now — try again in a moment.'), { status: 502 }));
  }
});

// The universal-search page's second half: it asks the world's catalogs for
// books (the same searchMetadata /search uses), then asks THIS which of them
// already live on a household shelf — so a catalog result can open a real
// copy's modal (your own, or a member preview) instead of a dead end. Match
// keys are the compare/members-search chain — hardcover_id first, normalized
// title+author otherwise — and the privacy gate is the directory convention
// (profile_public members plus yourself). Owner payload matches
// /members/search chips exactly, so the same renderer works on both pages.
r.post('/search/hearth', (req, res, next) => {
  try {
    const uid = currentUserId();
    const items = (Array.isArray(req.body?.results) ? req.body.results : []).slice(0, 60);
    // One pass over the searchable household's books; the correlated
    // subqueries mirror /members/search's owner columns.
    const books = db.prepare(`
      SELECT b.id AS book_id, b.user_id, u.name, 1 AS has_avatar,
             b.hardcover_id, b.title, b.author,
             (SELECT e.rating FROM events e WHERE e.book_id = b.id AND e.rating IS NOT NULL
              ORDER BY e.id DESC LIMIT 1) AS rating,
             (SELECT e.format FROM events e WHERE e.book_id = b.id
              ORDER BY e.id DESC LIMIT 1) AS format,
             (SELECT e.status FROM events e WHERE e.book_id = b.id
              ORDER BY e.id DESC LIMIT 1) AS status,
             (SELECT MAX(COALESCE(e2.finished_at, CAST(e2.finished_year AS TEXT)))
               FROM events e2 WHERE e2.book_id = b.id AND e2.status = 'finished') AS finished
      FROM books b JOIN users u ON u.id = b.user_id
      WHERE u.profile_public = 1 OR u.id = ?`).all(uid);
    const byHc = new Map();
    const byTitle = new Map();
    for (const b of books) {
      if (b.hardcover_id != null) {
        if (!byHc.has(b.hardcover_id)) byHc.set(b.hardcover_id, []);
        byHc.get(b.hardcover_id).push(b);
      }
      const tk = `${normTitle(b.title)}|${normTitle(b.author)}`;
      if (!byTitle.has(tk)) byTitle.set(tk, []);
      byTitle.get(tk).push(b);
    }
    const owner = (b) => ({
      member_id: b.user_id, name: b.name, has_avatar: !!b.has_avatar,
      book_id: b.book_id, rating: b.rating, format: b.format, status: b.status,
      finished: b.finished, is_self: b.user_id === uid,
    });
    res.json({
      // Index-aligned with the request's results: null = nobody here has it.
      matches: items.map((it) => {
        // A book can match both ways at once (its copy carries the hc id AND
        // the same title) — dedupe by copy id so a chip is one row.
        const hcId = it?.provider === 'hardcover' && /^\d+$/.test(String(it.source_id ?? '')) ? +it.source_id : null;
        const rows = [...(hcId != null ? byHc.get(hcId) || [] : []),
                      ...(byTitle.get(`${normTitle(it.title)}|${normTitle(it.author)}`) || [])];
        const seen = new Set();
        const owners = rows
          .filter((b) => (seen.has(b.book_id) ? false : (seen.add(b.book_id), true)))
          .map(owner)
          .sort((a, b) => (b.is_self - a.is_self) || a.name.localeCompare(b.name));
        if (!owners.length) return null;
        return { owners, own_book_id: owners.find((o) => o.is_self)?.book_id || null };
      }),
    });
  } catch (err) { next(err); }
});

// Unified search — the household's shelves answer first, the catalogs back
// them up. Our DB is the only copy under our control and the one members
// correct by hand, so its works lead (complete, ordered, with owner chips);
// provider hits matching an owned work are absorbed as field-level backup
// (HC's cover/year fill a local row's holes), and everything else becomes
// the catalogs section at full provider rank. ABS's split is the model —
// local search over your own fields, providers for what you don't have —
// kept in one page because a household wants both answers at once.
// GET /search stays provider-only: Log a book's contract is "books you can
// add", not "books you already have".
r.get('/search/unified', async (req, res, next) => {
  try {
    const uid = currentUserId();
    const quoted = /^"(.+)"$/.exec((req.query.q || '').trim());
    const q = (quoted ? quoted[1] : (req.query.q || '')).trim();
    if (q.length < 2) return res.json({ shelves: [], catalogs: [], searched: 0 });
    const field = ['all', 'title', 'author', 'series'].includes(req.query.field) ? req.query.field : 'all';
    const exact = (req.query.exact === '1' || Boolean(quoted)) && field !== 'all';
    const collections = req.query.collections === '1';
    // Both halves at once; a provider outage degrades to shelves-only (the
    // household's answer never depends on a third party being up).
    const [shelves, external] = await Promise.all([
      Promise.resolve().then(() => searchShelves(uid, q, field)),
      searchMetadata(q, { includeCollections: collections, field, exact })
        .then((r) => r.results)
        .catch((err) => {
          console.warn(`[search/unified] catalogs for "${q}" failed:`, err.message);
          return [];
        }),
    ]);
    const merged = mergeUnified(shelves.results, external, field);
    const { promoted, catalogs } = hydrateCatalogMatches(uid, merged.catalogs, { q, field });
    const existingKeys = new Set(merged.shelves.map((s) => s.key));
    const finalShelves = [
      ...merged.shelves,
      ...promoted.filter((p) => !existingKeys.has(p.key)),
    ];
    if (promoted.length) {
      if (field === 'series') {
        finalShelves.sort((a, b) => (a.series_order ?? 1e9) - (b.series_order ?? 1e9) || a.title.localeCompare(b.title));
      } else {
        finalShelves.sort((a, b) => (b.owners.length - a.owners.length) || a.title.localeCompare(b.title));
      }
    }
    res.json({ shelves: finalShelves, catalogs, searched: shelves.searched });
  } catch (err) { next(err); }
});

// The body of POST /books, shared with club-pick joins ("I'm in" copies the
// winner onto a member's shelf): dedupe on provider id then normalized
// title+author, promote a Hardcover-anchored draft to hardcover_id, insert,
// and backfill any missing lengths from Hardcover. Returns { book, existed }.

// Series position 0 is real (prequels — "Book 0" of a saga) and so are the
// 0.1/0.5 interstitials; a bare `|| null` eats the zero.
const seriesOrderVal = (v) => (v === 0 ? 0 : (v && Number.isFinite(+v) ? +v : null));

export async function addCopyForUser(uid, b) {
  if (!b?.title?.trim()) throw bad('title required');
  const { authors, author } = normalizeAuthors(b.authors, b.author);

  // Dedupe: external provider id first, then normalized title+author.
  let existing = null;
  if (b.source_provider && b.source_id) {
    existing = db
      .prepare('SELECT * FROM books WHERE user_id=? AND source_provider=? AND source_id=?')
      .get(uid, b.source_provider, String(b.source_id));
  }
  if (!existing) {
    const candidates = db
      .prepare('SELECT * FROM books WHERE user_id=? AND lower(title)=lower(?)')
      .all(uid, b.title.trim());
    existing = candidates.find((c) => normTitle(c.author) === normTitle(author));
  }
  if (existing) return { book: parseBook(existing), existed: true };

  // A Hardcover-anchored draft (verified recs, quick-add HC results) carries
  // the id in source_id; promote it so compare and library matching can use
  // it directly.
  const hcAnchor = b.source_provider === 'hardcover' && /^\d+$/.test(String(b.source_id || ''))
    ? Number(b.source_id) : null;

  const { series, series_name, series_order } = normalizeSeries(b.series, b.series_name, b.series_order);
  const info = db
    .prepare(`INSERT INTO books
      (user_id, title, author, authors, narrator, series_name, series_order, series, page_count,
       genres, moods, tags, cover_url, published_year, audio_runtime_minutes,
       hardcover_id, source_provider, source_id)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run(
      uid, b.title.trim(), author, JSON.stringify(authors), b.narrator?.trim() || null,
      series_name, series_order, JSON.stringify(series), b.page_count || null,
      // Genres are provider-derived (search results, imports) — strict
      // canonical mapping. Manual genre edits go through the PATCH route,
      // which stays verbatim.
      JSON.stringify(mapGenres(b.genres)), JSON.stringify(normTags(b.moods)), JSON.stringify(normTags(b.tags)),
      b.cover_url || null,
      b.published_year || null, b.audio_runtime_minutes || null,
      hcAnchor, b.source_provider || 'manual',
      b.source_id ? String(b.source_id) : null
    );
  let book = db.prepare('SELECT * FROM books WHERE id=?').get(info.lastInsertRowid);
  invalidateWorkGraph(); // the graph predates this copy — the next resolve must see it

  // Fill any length fields the draft is missing from Hardcover (free API:
  // quality page counts + real audiobook runtimes; no word counts exist).
  // Drafts that arrived complete (e.g. from verified recs) skip the lookup.
  const enrich = (book.page_count && book.audio_runtime_minutes)
    ? null
    : await enrichWithHardcover(book);
  if (enrich && (enrich.page_count || enrich.audio_runtime_minutes)) {
    db.prepare(`UPDATE books SET
        page_count = COALESCE(page_count, ?),
        audio_runtime_minutes = COALESCE(audio_runtime_minutes, ?)
      WHERE id=?`)
      .run(enrich.page_count, enrich.audio_runtime_minutes, book.id);
    book = db.prepare('SELECT * FROM books WHERE id=?').get(book.id);
  }
  return { book: parseBook(book), existed: false };
}

r.post('/books', async (req, res, next) => {
  try {
    res.json(await addCopyForUser(currentUserId(), req.body || {}));
  } catch (err) {
    next(err);
  }
});

// Barcode scan: an ISBN → one book draft in the same shape /search returns.
// Google first (keyless, one call, includes a cover), Open Library as the
// fallback, then Hardcover for series/genres/moods — the same enrichments a
// quick-added search result carries.
const isbnNorm = (raw) => String(raw || '').replace(/[^0-9Xx]/g, '').toUpperCase();

// Pre-2007 US books carry a 12-digit UPC-A (leading 0) instead of an EAN-13:
// digits 1-9 are the ISBN-10's first nine. Expand to a 978-prefixed ISBN-13
// with a recomputed check digit so the lookup sees a normal ISBN.
const isbnFromBarcode = (raw) => {
  const s = isbnNorm(raw);
  if (!/^\d{12}$/.test(s) || s[0] !== '0') return s;
  const base = '978' + s.slice(1, 10);
  let sum = 0;
  for (let i = 0; i < 12; i++) sum += Number(base[i]) * (i % 2 ? 3 : 1);
  return base + ((10 - (sum % 10)) % 10);
};

r.get('/books/isbn/:isbn', async (req, res, next) => {
  try {
    const isbn = isbnFromBarcode(req.params.isbn);
    if (!/^(?:\d{9}[\dX]|\d{13})$/.test(isbn)) return res.status(400).json({ error: 'not an ISBN' });

    let result = null;
    let viaHc = false;
    // Open Library's edition endpoint leads: exact, keyless, and dependable —
    // the old books?bibkeys API now 404s empty-bodied, and Google 429s its
    // keyless quota on shared IPs. /isbn/X.json 302s to the canonical edition
    // record; the author's name hangs off the work record, one hop away.
    try {
      const ed = await fetchJson(`https://openlibrary.org/isbn/${isbn}.json`, { timeout: 8000, retries: 0 });
      let authors = [];
      try {
        const wkey = (ed.works || [])[0]?.key;
        const work = wkey ? await fetchJson(`https://openlibrary.org${wkey}.json`, { timeout: 6000, retries: 0 }) : null;
        const akeys = (work?.authors || []).map((a) => a?.author?.key).filter(Boolean).slice(0, 6);
        const fetched = await Promise.all(
          akeys.map((ak) => fetchJson(`https://openlibrary.org${ak}.json`, { timeout: 6000, retries: 0 }).then((a) => a?.name || null).catch(() => null))
        );
        authors = fetched.filter(Boolean);
      } catch { /* author is optional metadata */ }
      const cover = (ed.covers || []).find((c) => Number.isInteger(c) && c > 0);
      result = {
        provider: 'openlibrary',
        source_id: ed.key?.split('/').pop() || `ol-isbn-${isbn}`,
        title: ed.title,
        author: authors.join(', ') || null,
        authors,
        page_count: ed.number_of_pages || null,
        published_year: parseInt(ed.publish_date, 10) || null,
        genres: [],
        cover_url: cover ? `https://covers.openlibrary.org/b/id/${cover}-M.jpg` : null,
      };
    } catch { /* OL miss/down — Hardcover and Google still get shots */ }
    // Hardcover by-ISBN fallback: HC's search matches bare ISBNs and carries
    // the richest record of the three (series, genres, moods, pages, cover) —
    // when OL and Google are both squeezed, scans still resolve.
    if (!result && hardcoverEnabled()) {
      try {
        const hc = await hardcoverByIsbn(isbn);
        if (hc) {
          viaHc = true;
          const series = pickSeries(hc, hc.title);
          const authors = hcAuthors(hc);
          result = {
            provider: 'hardcover',
            source_id: String(hc.id),
            title: hc.title,
            author: authors.join(', ') || null,
            authors,
            page_count: hc.pages || null,
            published_year: hc.release_year || null,
            genres: genresFrom(hc),
            moods: moodsFrom(hc),
            cover_url: hc.cached_image || null,
            series_name: series?.name || null,
            series_order: series?.order ?? null,
          };
        }
      } catch { /* HC down too — Google is the last resort */ }
    }
    if (!result || config.googleBooksKey || config.googleBooksKey2) {
      try {
        const d = await fetchVolumes(`q=isbn:${isbn}&maxResults=5`, { timeout: 6000, retries: 0 });
        const it = (d.items || []).find((x) => x.volumeInfo?.title);
        if (it) {
          const v = it.volumeInfo;
          const gAuthors = (v.authors || []).map((a) => String(a || '').trim()).filter(Boolean);
          const g = {
            provider: 'google',
            source_id: it.id,
            title: v.title,
            author: gAuthors.join(', ') || null,
            authors: gAuthors,
            page_count: v.pageCount || null,
            published_year: parseInt(v.publishedDate, 10) || null,
            genres: v.categories || [],
            cover_url: v.imageLinks?.thumbnail?.replace('http://', 'https://') || null,
          };
          if (!result) result = g;
          else {
            // Google runs last and only fills gaps — genres here are the
            // coarse BISAC categories, weaker than HC's crowd tags.
            result.genres = result.genres.length ? result.genres : g.genres;
            result.cover_url = result.cover_url || g.cover_url;
            result.page_count = result.page_count || g.page_count;
            result.published_year = result.published_year || g.published_year;
            if (!result.author && g.author) {
              result.author = g.author;
              result.authors = g.authors;
            }
          }
        }
      } catch { /* Google quota/route down — OL base stands */ }
    }
    if (!result) return res.status(404).json({ error: 'No book found for that ISBN' });

    if (hardcoverEnabled() && !viaHc) {
      try {
        const hc = await hardcoverLookup(result.title, result.author, isbn);
        if (hc) {
          const series = pickSeries(hc, result.title);
          result.series_name = series?.name || null;
          result.series_order = series?.order ?? null;
          result.genres = genresFrom(hc).length ? genresFrom(hc) : result.genres;
          result.moods = moodsFrom(hc);
        }
      } catch { /* local metadata is fine without HC */ }
    }

    // Already on the shelf? Same match rules the /search hider uses.
    const uid = currentUserId();
    const bySource = db.prepare('SELECT id FROM books WHERE user_id=? AND source_provider=? AND source_id=?')
      .get(uid, result.provider, result.source_id);
    const byTitle = db.prepare('SELECT author FROM books WHERE user_id=? AND lower(title)=lower(?)')
      .all(uid, result.title)
      .some((c) => normTitle(c.author) === normTitle(result.author));
    result.owned = Boolean(bySource || byTitle);
    res.json({ result });
  } catch (err) {
    next(err);
  }
});

// "More info" for a Log-a-book search/scan result in the confirm panel: the
// same shared book-info payload the recommendation cards use (paced HC call,
// 24h cache). Only Hardcover-sourced results (numeric source id) can fetch a
// description; other providers fall back to title+author search links
// client-side.
r.get('/books/hardcover-info/:id', async (req, res, next) => {
  try {
    const id = /^\d+$/.test(req.params.id) ? Number(req.params.id) : null;
    const data = id ? await bookInfo(id) : null;
    res.json({ hardcover_id: id, ...(data || {}) });
  } catch (err) {
    next(err);
  }
});

r.get('/books', (req, res) => {  const uid = currentUserId();
  const { query = '', tier = '', format = '', tag = '' } = req.query;
  const rows = db
    .prepare(`SELECT b.*,
      (SELECT e.rating FROM events e WHERE e.book_id=b.id AND e.rating IS NOT NULL ORDER BY e.id DESC LIMIT 1) AS rating,
      (SELECT e.format FROM events e WHERE e.book_id=b.id ORDER BY e.id DESC LIMIT 1) AS last_format,
      (SELECT e.status FROM events e WHERE e.book_id=b.id ORDER BY e.id DESC LIMIT 1) AS last_status,
      (SELECT COUNT(*) FROM events e WHERE e.book_id=b.id) AS event_count,
      (SELECT MAX(COALESCE(e.finished_at, CAST(e.finished_year AS TEXT))) FROM events e WHERE e.book_id=b.id) AS last_finished,
      (SELECT COUNT(*) FROM tbr t WHERE t.book_id=b.id AND t.status='queued') AS in_tbr
      FROM books b WHERE b.user_id=?
      ORDER BY b.created_at DESC, b.id DESC`)
    .all(uid);
  const books = rows.map(parseBook);
  // Whole-library count for the library's "Needs re-pull" toggle label; the
  // filtering itself happens client-side, like the label filters.
  const needs_refresh_count = books.filter((b) => b.needs_refresh).length;
  let shown = books;
  if (query) {
    const q = String(query).toLowerCase();
    shown = shown.filter((b) =>
      `${b.title} ${b.author || ''} ${(b.series || []).map((s) => s.name).join(' ')} ${(b.tags || []).join(' ')}`.toLowerCase().includes(q));
  }
  if (tag) shown = shown.filter((b) => (b.tags || []).includes(String(tag)));
  if (tier === 'unrated') shown = shown.filter((b) => !b.rating && !b.in_tbr && !b.on_pause);
  else if (tier === 'tbr') shown = shown.filter((b) => b.in_tbr);
  else if (tier === 'paused') shown = shown.filter((b) => b.on_pause);
  else if (tier) shown = shown.filter((b) => b.rating === tier);
  if (format) shown = shown.filter((b) => b.last_format === format);
  res.json({ books: shown, needs_refresh_count });
});

r.get('/books/circle-ratings', (req, res) => {
  const uid = currentUserId();
  const exclude = req.query.exclude_user_id ? Number(req.query.exclude_user_id) : null;
  const ratings = circleRatingsForBook(uid, {
    hardcover_id: req.query.hardcover_id || null,
    title: req.query.title || '',
    author: req.query.author || '',
  }, { excludeUserId: Number.isInteger(exclude) ? exclude : null });
  res.json({ ratings, scope: readModalRatingsScope(uid) });
});

r.get('/books/:id', (req, res) => {
  const uid = currentUserId();
  const book = db.prepare('SELECT * FROM books WHERE id=? AND user_id=?').get(req.params.id, uid);
  if (!book) return res.status(404).json({ error: 'not found' });
  const events = db
    .prepare('SELECT * FROM events WHERE book_id=? AND user_id=? ORDER BY id DESC')
    .all(req.params.id, uid);
  const in_tbr = !!db.prepare("SELECT id FROM tbr WHERE user_id=? AND book_id=? AND status='queued'")
    .get(uid, book.id);
  const parsed = parseBook(book);
  const series_totals = {};
  if (parsed.series.length) {
    const overrides = getSeriesTotalOverridesMap(uid);
    const userBooks = db.prepare('SELECT id, hardcover_id, title, author, published_year, series_name, series_order, series FROM books WHERE user_id=?').all(uid);
    for (const s of parsed.series) {
      const key = s.name.toLowerCase();
      const shelfRows = [];
      for (const ub of userBooks) {
        const match = bookSeries(ub).find((x) => x.name.toLowerCase() === key);
        if (match) shelfRows.push({ ...ub, series_name: match.name, series_order: match.order });
      }
      const auto = computeSeriesLadderCount(readCachedRosters(s.name), shelfRows);
      const custom = overrides.get(key) ?? null;
      series_totals[s.name] = { auto, custom };
    }
  }
  const circle_ratings = circleRatingsForBook(uid, book);
  const circle_ratings_scope = readModalRatingsScope(uid);
  res.json({ book: { ...parsed, in_tbr, series_totals }, events, circle_ratings, circle_ratings_scope });
});

const BOOK_FIELDS = ['title', 'author', 'authors', 'narrator', 'series_name', 'series_order', 'series', 'page_count',
  'genres', 'moods', 'tags', 'cover_url', 'published_year', 'audio_runtime_minutes', 'on_pause',
  'hardcover_excluded', 'cover_locked'];

// PUT is member-facing and the books table is not STRICT, so validate here —
// POST already does, and an unvalidated PUT could null out NOT NULL title or
// store "abc" as a page count.
const TEXT_CAPS = { title: 500, author: 500, narrator: 300, series_name: 300, cover_url: 2000 };
// series_order is deliberately NOT here: positions 0 (prequel) and 0.5-style
// interstitials are legal — it gets its own decimal rule below.
const INT_RANGES = {
  page_count: [0, 100000],
  published_year: [-2000, 2100],
  audio_runtime_minutes: [0, 100000],
};

r.put('/books/:id', (req, res) => {
  const uid = currentUserId();
  const book = db.prepare('SELECT * FROM books WHERE id=? AND user_id=?').get(req.params.id, uid);
  if (!book) return res.status(404).json({ error: 'not found' });
  const b = req.body || {};
  if ('title' in b) {
    b.title = String(b.title ?? '').trim();
    if (!b.title) throw bad('title required');
  }
  for (const [f, cap] of Object.entries(TEXT_CAPS)) {
    if (f in b && b[f] != null && String(b[f]).length > cap) throw bad(`${f} too long (max ${cap})`);
  }
  for (const [f, [min, max]] of Object.entries(INT_RANGES)) {
    if (!(f in b) || b[f] === '' || b[f] === null) continue;
    const n = Number(b[f]);
    if (!Number.isInteger(n) || n < min || n > max) throw bad(`${f} must be an integer ${min}-${max}`);
    b[f] = n;
  }
  // Series position: 0 through 10000, up to two decimals ("Book 0", "Book 0.5").
  if ('series_order' in b && b.series_order !== '' && b.series_order !== null) {
    const n = Number(b.series_order);
    if (!Number.isFinite(n) || n < 0 || n > 10000 || Math.round(n * 100) !== n * 100) {
      throw bad('series_order must be a number 0-10000 (up to 2 decimals — prequels are "0", interstitials "0.5")');
    }
    b.series_order = n;
  }
  if ('authors' in b || 'author' in b) {
    const norm = normalizeAuthors(
      'authors' in b ? b.authors : undefined,
      'author' in b ? b.author : undefined
    );
    if (norm.author && norm.author.length > TEXT_CAPS.author) {
      throw bad(`author too long (max ${TEXT_CAPS.author})`);
    }
    b.author = norm.author;
    b.authors = norm.authors;
  }
  if ('series' in b) {
    if (b.series !== null && !Array.isArray(b.series)) throw bad('series must be an array');
    const norm = normalizeSeries(b.series || []);
    b.series = norm.series;
    b.series_name = norm.series_name;
    b.series_order = norm.series_order;
  } else if ('series_name' in b || 'series_order' in b) {
    const existing = bookSeries(book);
    const nextName = 'series_name' in b ? String(b.series_name ?? '').trim() : (existing[0]?.name || '');
    const nextOrder = 'series_order' in b
      ? (b.series_order === '' || b.series_order === null ? null : b.series_order)
      : (existing[0]?.order ?? null);
    const updatedList = nextName
      ? [{ name: nextName, order: nextOrder }, ...existing.slice(1)]
      : existing.slice(1);
    const norm = normalizeSeries(updatedList);
    b.series = norm.series;
    b.series_name = norm.series_name;
    b.series_order = norm.series_order;
  }
  if ('on_pause' in b) b.on_pause = b.on_pause ? 1 : 0; // boolean-ish in, 0/1 stored
  if ('hardcover_excluded' in b) b.hardcover_excluded = b.hardcover_excluded ? 1 : 0;
  if ('cover_locked' in b) b.cover_locked = b.cover_locked ? 1 : 0;
  const sets = [], vals = [];
  for (const f of BOOK_FIELDS) {
    if (f in b) {
      if (f === 'authors') sets.push('authors=?'), vals.push(JSON.stringify(b.authors || []));
      else if (f === 'series') sets.push('series=?'), vals.push(JSON.stringify(b.series || []));
      else if (f === 'genres' || f === 'moods' || f === 'tags') sets.push(`${f}=?`), vals.push(JSON.stringify(normTags(b[f] || [])));
      else sets.push(`${f}=?`), vals.push(b[f] === '' ? null : b[f]);
    }
  }
  if (sets.length) {
    vals.push(book.id);
    db.prepare(`UPDATE books SET ${sets.join(', ')} WHERE id=?`).run(...vals);
  }
  if (b.series_totals && typeof b.series_totals === 'object' && !Array.isArray(b.series_totals)) {
    for (const [sName, sTotal] of Object.entries(b.series_totals)) {
      if (String(sName || '').trim()) setSeriesTotalOverride(uid, sName, sTotal);
    }
  }
  res.json({ book: parseBook(db.prepare('SELECT * FROM books WHERE id=?').get(book.id)) });
});

r.delete('/books/:id', (req, res) => {
  const uid = currentUserId();
  // An ABS-sourced book would be resurrected by the next sync (ABS still
  // reports the item's progress) — write the tombstone before the row goes,
  // so deleting it here means deleting it for good. The flag tells the
  // client to say so.
  const book = db.prepare("SELECT title, source_provider, source_id FROM books WHERE id=? AND user_id=?")
    .get(req.params.id, uid);
  let abs_ignored = false;
  if (book?.source_provider === 'abs' && book.source_id) {
    db.prepare(`INSERT INTO abs_ignored (user_id, item_id, title) VALUES (?,?,?)
      ON CONFLICT(user_id, item_id) DO NOTHING`)
      .run(uid, String(book.source_id), book.title);
    abs_ignored = true;
  }
  const info = db.prepare('DELETE FROM books WHERE id=? AND user_id=?').run(req.params.id, uid);
  // A manual cover pick is a file, not a row — sweep it best-effort so
  // deleted books don't leave orphans in data/covers.
  try {
    const dir = path.join(config.root, 'data', 'covers');
    for (const f of readdirSync(dir)) {
      if (f.startsWith(`manual-${Number(req.params.id)}-`) || f.startsWith(`manual-${Number(req.params.id)}.`)) {
        unlinkSync(path.join(dir, f));
      }
    }
  } catch { /* best effort */ }
  res.json({ deleted: info.changes > 0, abs_ignored: abs_ignored && info.changes > 0 });
});

// Bulk read-date fixup: library imports stamp the import day onto books that
// were actually finished long before, and the real dates are gone. Two modes:
// no year → the selected books' entries lose their dates entirely ("date
// unknown"); with a year → finished_at is dropped and finished_year set, so
// the entries land in that year's stats without claiming a day. Both keep the
// entries themselves (ratings, formats, all-time counts) and only ever touch
// finished/DNF entries on the caller's own books — open 'reading' events have
// no finish date, and no entries are created.
r.post('/books/read-dates-set', (req, res) => {
  const uid = currentUserId();
  const b = req.body || {};
  const ids = [...new Set((Array.isArray(b.ids) ? b.ids : [])
    .map((n) => +n).filter((n) => Number.isInteger(n) && n > 0))].slice(0, 5000);
  if (!ids.length) return res.status(400).json({ error: 'ids required' });
  let year = null;
  if (b.year !== undefined && b.year !== null && b.year !== '') {
    year = +b.year;
    // Same rule cleanEvent enforces on single-entry edits, so a bulk-set year
    // can never be rejected by a later edit of the same entry.
    if (!Number.isInteger(year) || year <= 1900 || year > 2100) {
      return res.status(400).json({ error: 'year must be a 4-digit year (1901-2100)' });
    }
  }
  const owned = db.prepare(`SELECT id FROM books WHERE user_id=? AND id IN (${ids.map(() => '?').join(',')})`)
    .all(uid, ...ids).map((x) => x.id);
  if (!owned.length) return res.json({ books: 0, events: 0, year });
  const bookPh = owned.map(() => '?').join(',');
  let info;
  if (year === null) {
    // Only entries actually carrying a date change — keeps the returned count
    // honest for the toast (already-unknown entries are no-ops, not changes).
    info = db.prepare(`UPDATE events SET finished_at=NULL, finished_year=NULL
      WHERE user_id=? AND book_id IN (${bookPh})
        AND (finished_at IS NOT NULL OR finished_year IS NOT NULL)`)
      .run(uid, ...owned);
  } else {
    // Year mode must catch entries with NO date at all — e.g. books blanked by
    // an earlier "date unknown" pass — which a has-a-date filter would skip.
    info = db.prepare(`UPDATE events SET finished_at=NULL, finished_year=?
      WHERE user_id=? AND book_id IN (${bookPh}) AND status IN ('finished','dnf')`)
      .run(year, uid, ...owned);
  }
  res.json({ books: owned.length, events: info.changes, year });
});

// Bulk "mark as read" — the member-shelf ✅ Read button, batched. Books that
// already carry a finished entry are skipped (same guard the single-book flow
// applies), an open 'reading' entry closes in place (keeping its format and
// start date), and everything else gets a minimal finished entry dated today
// — dates stay fixable afterwards with the read-dates tools above. TBR rows
// drain and pauses clear, exactly like the single-book quick status.
r.post('/books/mark-read', (req, res) => {
  const uid = currentUserId();
  const ids = [...new Set((Array.isArray(req.body?.ids) ? req.body.ids : [])
    .map((n) => +n).filter((n) => Number.isInteger(n) && n > 0))].slice(0, 5000);
  if (!ids.length) return res.status(400).json({ error: 'ids required' });
  const owned = db.prepare(`SELECT * FROM books WHERE user_id=? AND id IN (${ids.map(() => '?').join(',')})`)
    .all(uid, ...ids);
  const today = localToday();
  const hasFinished = db.prepare("SELECT id FROM events WHERE book_id=? AND user_id=? AND status='finished' LIMIT 1");
  const openReading = db.prepare("SELECT id FROM events WHERE book_id=? AND user_id=? AND status='reading' ORDER BY id DESC");
  const closeReading = db.prepare("UPDATE events SET status='finished', percent=NULL, current_page=NULL, finished_at=COALESCE(finished_at, ?) WHERE id=?");
  const lastFormat = db.prepare('SELECT format FROM events WHERE book_id=? ORDER BY id DESC LIMIT 1');
  const insert = db.prepare('INSERT INTO events (user_id, book_id, format, status, finished_at) VALUES (?,?,?,?,?)');
  const drainTbr = db.prepare("UPDATE tbr SET status='done' WHERE user_id=? AND book_id=? AND status='queued'");
  let created = 0, closed = 0, skipped = 0;
  db.exec('BEGIN');
  try {
    for (const book of owned) {
      if (hasFinished.get(book.id, uid)) { skipped++; continue; }
      const open = openReading.all(book.id, uid);
      if (open.length) {
        for (const ev of open) closeReading.run(today, ev.id);
        closed++;
      } else {
        const last = lastFormat.get(book.id);
        const format = last?.format || (book.audio_runtime_minutes && !book.page_count ? 'listened' : 'read');
        insert.run(uid, book.id, format, 'finished', today);
        created++;
      }
      drainTbr.run(uid, book.id);
      db.prepare('UPDATE books SET on_pause=0 WHERE id=?').run(book.id);
    }
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
  res.json({ books: owned.length, created, closed, skipped });
});

// Re-pull a book's objective metadata from Hardcover (series, genres, year,
// lengths, cover). Series/genres/year are overwritten, lengths fill gaps, and
// the cover IS replaced — an explicit re-pull on one book means "this data is
// wrong, fix it" — UNLESS the member picked that cover themselves
// (cover_locked, the 🖼 picker): a deliberate choice outlives automation.
// Never touches title/author/tags/tiers. Books with no
// Hardcover profile (hardcover_excluded) skip the HC lookup entirely and fall
// straight through to Google Books, which fills only what's missing.
// HC-matched books whose HC entry lacks lengths also get the Google fallback —
// otherwise a matched book with no lengths anywhere could never clear the
// needs-re-pull flag. Every attempt stamps the book either way.
r.post('/books/:id/refresh', async (req, res, next) => {
  try {
    const uid = currentUserId();
    const book = db.prepare('SELECT * FROM books WHERE id=? AND user_id=?').get(req.params.id, uid);
    if (!book) return res.status(404).json({ error: 'book not found' });
    const result = await multiRefreshBook(book, { bypassCache: true });
    if (!book.hardcover_excluded) stampRefreshed(book.id);
    const hcOk = (result.sources || []).some((s) => s.source === 'hardcover' && s.status === 'ok');
    res.json({ ...result, fallback_changed: hcOk ? [] : result.changed });
  } catch (err) { next(err); }
});

// ---------- manual cover picks (🖼 Different cover) ----------

// Content sniffing, not extensions — a picked cover is stored server-side and
// served to every member, so the bytes are verified exactly the way
// Audiobookshelf's CoverManager verifies uploads: read the head, believe the
// magic. (The same rule gates pasted URLs and uploads alike.)
const sniffImageExt = (buf) => {
  if (!buf || buf.length < 12) return null;
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'jpg';
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'png';
  const head = buf.slice(0, 12).toString('latin1');
  if (head.startsWith('GIF8')) return 'gif';
  if (head.startsWith('RIFF') && head.slice(8) === 'WEBP') return 'webp';
  return null;
};

// The picker never hotlinks: the chosen image is downloaded once, stored as
// data/covers/manual-<bookId>-<epoch>.<ext> (the same local scheme ABS-sync
// covers already use) and served same-origin — Amazon image URLs expire, and
// the board's PNG export needs every cover reachable without a third party.
// The epoch is cache-busting: a RE-pick writes a fresh URL, because the
// browser happily serves same-URL images from its memory cache without
// revalidating — the re-pick's "cover updated" would be true on disk and a
// lie on screen (the report that found this: an upload "said it worked, but
// nothing actually changed"). Previous picks are swept so nothing lingers.
const storeManualCover = (bookId, buf) => {
  const ext = sniffImageExt(buf);
  if (!ext) throw bad('that is not a JPEG, PNG, WebP or GIF image');
  const dir = path.join(config.root, 'data', 'covers');
  mkdirSync(dir, { recursive: true });
  for (const f of readdirSync(dir)) {
    if (f.startsWith(`manual-${bookId}-`) || f.startsWith(`manual-${bookId}.`)) {
      try { unlinkSync(path.join(dir, f)); } catch { /* best effort */ }
    }
  }
  const file = `manual-${bookId}-${Date.now()}.${ext}`;
  writeFileSync(path.join(dir, file), buf);
  return `/covers/${file}`;
};

// Paste-a-URL reuses the shared url-guard (https-only + loopback/private/
// link-local blocking on every resolved address); this loop adds per-hop
// re-validation, so a public URL can't bounce the fetch inward.
const COVER_MAX_BYTES = 10 * 1048576;
async function downloadCover(urlStr) {
  let u = new URL(urlStr);
  for (let hop = 0; ; hop++) {
    await assertFetchableUrl(u.href, bad);
    const res = await fetch(u.href, {
      redirect: 'manual',
      signal: AbortSignal.timeout(10000),
      headers: { 'User-Agent': 'BookTracker/0.1 (personal)' },
    });
    if (res.status >= 300 && res.status < 400 && res.headers.get('location')) {
      if (hop >= 3) throw bad('too many redirects fetching that cover');
      u = new URL(res.headers.get('location'), u);
      continue;
    }
    if (!res.ok) throw bad(`cover download failed (HTTP ${res.status})`);
    if (Number(res.headers.get('content-length') || 0) > COVER_MAX_BYTES) throw bad('cover image too large (max 10 MB)');
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > COVER_MAX_BYTES) throw bad('cover image too large (max 10 MB)');
    return buf;
  }
}

// Candidates for the picker: every source we already talk to, asked in
// parallel with per-provider degrade — one failing (or capped) provider just
// shrinks the grid and reports into notes[], it never errors the panel.
// Synchronous like /search: a manual click, not automation.
r.get('/books/:id/cover-candidates', async (req, res, next) => {
  try {
    const uid = currentUserId();
    const book = db.prepare('SELECT * FROM books WHERE id=? AND user_id=?').get(req.params.id, uid);
    if (!book) return res.status(404).json({ error: 'book not found' });
    const provider = String(req.query.provider || 'all');
    const q = String(req.query.q || [book.title, book.author].filter(Boolean).join(' ')).slice(0, 200);
    const want = (p) => provider === 'all' || provider === p;
    const notes = [];
    const covers = [];
    const seen = new Set();
    const push = (url, source, label) => {
      if (!url || seen.has(url) || covers.length >= 24) return;
      seen.add(url);
      covers.push({ url, source, label: String(label || '').slice(0, 80) });
    };
    const jobs = [];
    if (want('hardcover') && hardcoverEnabled()) {
      jobs.push((async () => {
        // Linked books go straight to their work; unlinked ones spend a
        // paced lookup on the best guess — a fuzzy match costs nothing here,
        // the admin eyeballs every cover before choosing it.
        const knownId = book.hardcover_id ?? (book.source_provider === 'hardcover' ? Number(book.source_id) : null);
        const hcId = knownId || (await hardcoverLookup(book.title, book.author).catch(() => null))?.id || null;
        if (!hcId) { notes.push('Hardcover: no matching work'); return; }
        for (const ed of await hardcoverEditionCovers(hcId)) push(ed.url, 'hardcover', ed.format);
      })().catch((err) => { notes.push(`Hardcover: ${err.message}`); }));
    }
    if (want('audible')) {
      jobs.push(searchAudibleCovers(book.title, book.author)
        .then((eds) => { for (const ed of eds) push(ed.url, 'audible', ed.narrators ? `${ed.title} — read by ${ed.narrators}` : ed.title); })
        .catch((err) => { notes.push(`Audible: ${err.message}`); }));
    }
    if (want('google')) {
      jobs.push(searchGoogleBooks(`intitle:${book.title}${book.author ? ` inauthor:${book.author}` : ''}`)
        .then((hits) => { for (const h of hits) if (h.cover_url) push(h.cover_url.replace('zoom=1', 'zoom=2'), 'google', h.title); })
        .catch((err) => { notes.push(`Google Books: ${err.message}`); }));
    }
    if (want('openlibrary')) {
      jobs.push(searchOpenLibrary(`${book.title || ''}${book.author ? ' ' + book.author : ''}`.trim())
        .then((hits) => { for (const h of hits) if (h.cover_url) push(h.cover_url.replace('-M.jpg', '-L.jpg'), 'openlibrary', h.title); })
        .catch((err) => { notes.push(`Open Library: ${err.message}`); }));
    }
    await Promise.all(jobs);
    res.json({ locked: !!book.cover_locked, current: book.cover_url, covers, notes });
  } catch (err) { next(err); }
});

// Commit a pick: {url} (downloaded, SSRF-guarded, magic-sniffed) or {data}
// (the upload tab's already-resized base64 — sniffed all the same). Stored
// locally, and the book is flagged cover_locked so re-pulls keep it.
r.post('/books/:id/cover', async (req, res, next) => {
  try {
    const uid = currentUserId();
    const book = db.prepare('SELECT * FROM books WHERE id=? AND user_id=?').get(req.params.id, uid);
    if (!book) return res.status(404).json({ error: 'book not found' });
    let buf;
    if (req.body?.data) {
      buf = Buffer.from(String(req.body.data), 'base64');
      if (!buf.length) throw bad('empty image upload');
      if (buf.length > COVER_MAX_BYTES) throw bad('cover image too large (max 10 MB)');
    } else if (req.body?.url) {
      buf = await downloadCover(String(req.body.url));
    } else throw bad('provide a cover url or image data');
    const coverUrl = storeManualCover(book.id, buf);
    db.prepare('UPDATE books SET cover_url=?, cover_locked=1 WHERE id=?').run(coverUrl, book.id);
    res.json({ cover_url: coverUrl, cover_locked: true });
  } catch (err) { next(err); }
});

// ---------- series journey ----------

const withTimeout = (p, ms) => new Promise((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error('hardcover timeout')), ms);
  p.then(resolve, reject).finally(() => clearTimeout(timer));
});

// Roster lookup: global cache holding ALL same-named series (HC has many:
// "Witness" = Erikson's trilogy AND Rebecca Forster's legal thrillers).
// Non-empty rosters hold for 7 days; EMPTY ones only for a day. An empty
// candidate list is almost always Hardcover flakiness, not truth — phantom
// same-named rows crowding the real series out of the fetch window — and
// serving it as fresh blanked the card into a false "you're up to date" for
// the whole week (The Wheel of Time, Harry Potter, Malazan all hit this).
// A cold or expired cache fetches HC with a time budget and falls back to a
// stale entry (or null = unknown) so the dashboard never blocks on
// Hardcover. Failures are NEVER cached — they return null untouched. An
// empty refetch likewise never overwrites a good stale roster: genuine
// absence gets written only when there is nothing better to serve.
// Old cache entries hold a single roster array; they normalize to one
// candidate.
async function seriesRosterCached(name) {
  // Curly and straight apostrophes name the same series ("Hoid's") — the
  // journey title link already collapses them, the cache key must too.
  const key = name.toLowerCase().replace(/[’‘`´]/g, "'").replace(/\s+/g, ' ').trim();
  const normalize = (parsed) => {
    if (!Array.isArray(parsed) || !parsed.length) return [];
    return Array.isArray(parsed[0]?.roster) ? parsed
      : [{ id: null, name, roster: parsed.filter((r) => r && Number.isFinite(r.position)) }];
  };
  const loadCached = (expiredOk = false) => {
    const row = db.prepare('SELECT books, fetched_at FROM series_cache WHERE series_key=?').get(key);
    if (!row) return null;
    let parsed;
    try { parsed = normalize(JSON.parse(row.books)); } catch { return null; } // corrupt row = refetch
    const days = parsed.length ? 7 : 1;
    const cutoff = new Date(Date.now() - days * 86400000).toISOString().replace('T', ' ').slice(0, 19);
    return row.fetched_at > cutoff ? parsed : (expiredOk ? parsed : null);
  };
  const cached = loadCached();
  if (cached) return cached;
  const stale = loadCached(true); // expired entry, still useful if HC is down
  try {
    const rosters = await withTimeout(seriesRosters(name), 8000);
    // null = the HC lookup FAILED; [] = HC genuinely has no such series —
    // but a phantom-window miss returns [] too, so never let an empty
    // refetch clobber a roster we already have.
    if (rosters === null) return stale;
    if (!rosters.length) return stale && stale.length ? stale : [];
    db.prepare(`INSERT INTO series_cache (series_key, books) VALUES (?,?)
      ON CONFLICT(series_key) DO UPDATE SET books=excluded.books, fetched_at=datetime('now')`)
      .run(key, JSON.stringify(rosters));
    return rosters;
  } catch (err) {
    console.warn(`[series/journey] roster "${name}" failed: ${err.message}`);
    return stale;
  }
}

// "You're 4 of 6 in Red Rising Saga — next: Dark Age." The member's most
// recently FINISHED series first: recency = the latest finish DATE in the
// series (finished_at, or finished_year for year-only entries) — not the
// order books were added. The roster becomes a LADDER of slots — noise and
// unreleased entries out, duplicate-position translations collapsed by
// readers count, whole-number positions plus HC's half-step novellas kept,
// everything finer (split volumes, prologue ebooks, prequels) out by
// arithmetic alone, trimmed at the first gap — and both card numbers are
// slots: "7 of 9" means 7 of the ladder's rungs are finished (matched by the
// member's own book ids/positions, never by roster authorship — HC credits
// translators/illustrators/ghostwriters there, so those strings are only
// trusted for choosing WHICH same-named series is yours).
// Standalone one-book "series" and series with nothing finished are excluded.
// 5 by default, ?limit=all for up to 25 — the dashboard shows 5 and expands
// on demand. current = slots finished; next = first rung neither finished
// nor already owned.
r.get('/series/journey', async (req, res, next) => {
  try {
    const uid = currentUserId();
    const limit = req.query.limit === 'all' ? 25
      : Math.min(Math.max(Number.parseInt(req.query.limit, 10) || 5, 1), 25);
    const owned = db.prepare(`
      SELECT b.id, b.series_name, b.series_order, b.series, b.hardcover_id, b.author, b.title,
        EXISTS(SELECT 1 FROM events e WHERE e.book_id=b.id AND e.status='finished') AS finished
      FROM books b
      WHERE b.user_id=? AND ((b.series_name IS NOT NULL AND b.series_name != '')
        OR (b.series IS NOT NULL AND b.series != '[]' AND b.series != ''))`).all(uid);
    if (!owned.length) return res.json({ series: [], total_series: 0 });
    const totalOverrides = getSeriesTotalOverridesMap(uid);
    // Full-shelf lookup (not restricted to books tagged with this specific
    // series): if a member finished "The Eleventh Metal" under "The Cosmere",
    // Series Journey for "The Mistborn Saga" still recognizes that hardcover_id
    // / title as finished and never recommends it as "next".
    const allShelf = db.prepare(`
      SELECT b.hardcover_id, b.title,
        EXISTS(SELECT 1 FROM events e WHERE e.book_id=b.id AND e.status='finished') AS finished
      FROM books b WHERE b.user_id=?`).all(uid);
    const allFinishedIds = new Set(allShelf.filter((r) => r.finished && r.hardcover_id).map((r) => r.hardcover_id));
    const allFinishedTitles = new Set(allShelf.filter((r) => r.finished && r.title).map((r) => normTitle(r.title)));
    const allOwnedIds = new Set(allShelf.filter((r) => r.hardcover_id).map((r) => r.hardcover_id));
    const allOwnedTitles = new Set(allShelf.filter((r) => r.title).map((r) => normTitle(r.title)));

    // Latest finish date per series, computed in JS: finished_at text dates
    // and year-only entries sort on the same YYYY-MM-DD key. Series whose
    // finishes are all undated (Kobo/Audible rows with no device date, ABS
    // stale-marked entries) still count — they anchor to insertion order,
    // which always sorts below any real date.
    const finishRows = db.prepare(`
      SELECT b.series_name, b.series_order, b.series, e.finished_at, e.finished_year, e.rowid AS rid
      FROM books b JOIN events e ON e.book_id = b.id
      WHERE b.user_id=? AND ((b.series_name IS NOT NULL AND b.series_name != '')
        OR (b.series IS NOT NULL AND b.series != '[]' AND b.series != ''))
        AND e.status='finished'`).all(uid);
    const recency = new Map();
    const recencyRowFallback = new Map();
    for (const r of finishRows) {
      const d = r.finished_at || (r.finished_year ? `${r.finished_year}-01-01` : null);
      for (const s of bookSeries(r)) {
        if (!d) {
          if (!recencyRowFallback.has(s.name) || r.rid > recencyRowFallback.get(s.name)) {
            recencyRowFallback.set(s.name, r.rid);
          }
          continue;
        }
        if (!recency.has(s.name) || d > recency.get(s.name)) recency.set(s.name, d);
      }
    }
    // Zero-pad the rowid so it compares lexicographically below real dates.
    for (const [name, rid] of recencyRowFallback) {
      if (!recency.has(name)) recency.set(name, `0000-${String(rid).padStart(10, '0')}`);
    }

    const groups = new Map();
    for (const b of owned) {
      for (const s of bookSeries(b)) {
        if (!groups.has(s.name)) groups.set(s.name, []);
        groups.get(s.name).push({ ...b, series_name: s.name, series_order: s.order });
      }
    }
    // Journey-worthy = you've FINISHED at least two of its books (a
    // standalone tagged as a series — one To Kill a Mockingbird — is not a
    // journey; an unfinished shelf isn't "recently read").
    const eligible = [...groups.entries()]
      .filter(([name, rows]) => rows.filter((r) => r.finished).length >= 2 && recency.has(name))
      .sort((a, b) => String(recency.get(b[0])).localeCompare(String(recency.get(a[0]))));
    const top = eligible.slice(0, limit);

    const out = [];
    for (const [name, rows] of top) {
      // Same-named series are disambiguated by the member's own shelf: a
      // candidate roster joins the ladder only when one of the member's own
      // hardcover_ids sits ON it (Witness/Forster vs Erikson,
      // Generations/Marvel vs Salvatore — author or title similarity alone
      // once adopted the wrong franchise). Zero proofs means none of HC's
      // same-named series is this member's series; the shelf-completed
      // ladder below carries the card instead.
      const candidates = (await seriesRosterCached(name)) || [];
      const myIds = new Set(rows.map((r) => r.hardcover_id).filter(Boolean));
      // Union every proven candidate — HC files books of one real series
      // across duplicate rows ("Path to Ascendancy" vs "Malazan Empire:
      // Path to Ascendancy"), and best-one-won silently dropped those rungs.
      const rosterRaw = [];
      for (const c of candidates) {
        if (c.roster.some((r) => myIds.has(r.hardcover_id))) rosterRaw.push(...c.roster);
      }
      // Same noise rule the search toggle uses (plus Untitled placeholders),
      // and keep only released entries. NO per-entry author gate: HC credits
      // translators, narrators, illustrators and ghostwriters — sometimes as
      // the ONLY name on the entry ("Ken Liu" on Death's End, "Joel
      // Martinsen" on The Dark Forest, "Howard Lyon" on Tress) — so every
      // author-based eviction punched a silent hole in a real ladder, and a
      // holed ladder rendered as a false "you're up to date". Which series
      // this IS was already settled above, by scoring the member's own
      // ids/authors against each same-named candidate.
      const releasedOnly = (r) => !r.release_year || r.release_year <= new Date().getFullYear();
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
        // Translations share the position with the original ("Het Oog van de
        // Wereld" vs "The Eye of the World") — readers count decides, the
        // canonical edition wins. Entries from old cache rows carry no
        // users_count; first-seen stands for those.
        const prev = byPosition.get(r.position);
        if (!prev || (r.users_count || 0) > (prev.users_count || 0)) byPosition.set(r.position, r);
      }
      const all = [...byPosition.values()].sort((a, b) => a.position - b.position);
      // The shelf completes the ladder: a book the member owns sits at its
      // position even when HC's series row omits it — duplicate-row filings
      // put "Kellanved's Reach" on HC's "Malazan Empire: Path to Ascendancy"
      // while its siblings are on "Path to Ascendancy", and without this the
      // gap-trim below cut the ladder to a stub that read "2 of 2 · you're
      // up to date". Our own DB is the ground truth for what we own (the
      // 5.26 principle); the rung is synthesized from the shelf and marked
      // mine. HC entries already at that position win (theirs are the
      // canonical edition data); member editions of a listed position just
      // finish their slot via the id/order matching below.
      for (const b of rows) {
        const pos = Number(b.series_order);
        if (!Number.isFinite(pos) || pos < 0.5) continue;
        if (all.some((r) => r.position === pos)) continue;
        all.push({
          position: pos, hardcover_id: b.hardcover_id, title: b.title,
          author: b.author, release_year: b.published_year ?? null,
          users_count: 0, mine: true,
        });
      }
      all.sort((a, b) => a.position - b.position);
      // Rungs proven by the member's own shelf (synthesized above, or an HC
      // entry that IS one of their books) anchor the trim below.
      for (const r of all) {
        if (r.hardcover_id && myIds.has(r.hardcover_id)) r.mine = true;
      }
      // Whole numbers + half steps from 0.5 upward (e.g. #0.5 The Eleventh
      // Metal, #2.5 Edgedancer, #3.5 Secret History), plus any finer decimal
      // already owned on the member's shelf (e.g. #1.75 The Emperor's Soul).
      // Position 0 prequels and non-owned fine splits stay out.
      const slots = all.filter((r) => r.position >= 0.5
        && (Number.isInteger(r.position) || r.position % 1 === 0.5 || r.mine));
      let roster = slots.length ? slots : all.filter((r) => r.position > 0);
      // Trim after the first gap that the member's own shelf doesn't vouch
      // for: foreign publishers sneak their own numbering into the same HC
      // series list (a Swedish Towers of Midnight sits at position 28 in The
      // Wheel of Time), and a ladder with a hole at 15 reads "3 of 17" for a
      // 14-book series — but an OWNED rung proves the series really
      // continues past a hole (the hole is HC's miss), so the cut only ever
      // lands after the last owned rung. The head survives even when a
      // sub-arc legitimately starts above 1.
      if (roster.length > 1) {
        let lastMine = -1;
        roster.forEach((r, i) => { if (r.mine) lastMine = i; });
        let end = -1;
        for (let i = 1; i < roster.length; i++) {
          if (roster[i].position - roster[i - 1].position > 1 && i > lastMine) { end = i; break; }
        }
        if (end !== -1) roster = roster.slice(0, end);
      }

      const finishedRows = rows.filter((r) => r.finished);
      // "X of Y" counts SLOTS finished, not the highest position reached:
      // someone with five novels AND both novellas finished stood at "5 of
      // 9" while having read 7 of the 9 rungs. A slot is done when a
      // finished shelf book lands on it by hardcover id or series position —
      // the member's own data, no metadata trust involved.
      // A book's id and order can disagree (manual typo, alternate-edition
      // numbering, translator splits) — the id wins, unless the book's own
      // title shares at least two tokens with the order-pointed slot's
      // title, in which case the order wins (cheap, language-independent;
      // "The Eye of the World" vs "Het Oog van de Wereld" correctly does
      // NOT tie-break, so id/order still decide alone there).
      const slotById = new Map();
      for (const r of roster) slotById.set(r.hardcover_id, r.position);
      const orderTokens = (t) => new Set(normT(t).split(' ').filter((w) => w.length >= 2));
      const done = new Set();
      for (const b of finishedRows) {
        const idSlot = b.hardcover_id ? slotById.get(b.hardcover_id) : undefined;
        const order = b.series_order === null ? null : Number(b.series_order);
        const orderSlot = (order !== null && Number.isFinite(order)
          && roster.some((r) => r.position === order)) ? order : null;
        if (idSlot !== undefined && orderSlot !== null && idSlot !== orderSlot) {
          const orderTitle = roster.find((r) => r.position === orderSlot)?.title || '';
          const bt = orderTokens(b.title);
          const shared = orderTokens(orderTitle).size
            ? [...orderTokens(orderTitle)].filter((w) => bt.has(w)).length : 0;
          done.add(shared >= 2 ? orderSlot : idSlot);
        } else if (idSlot !== undefined) {
          done.add(idSlot);
        } else if (orderSlot !== null) {
          done.add(orderSlot);
        }
      }
      // Also credit any roster entry the member finished on their shelf even
      // if that copy's local `books.series` didn't list this particular series
      // (e.g. "The Eleventh Metal" logged under "The Cosmere" counts for
      // "The Mistborn Saga" too).
      for (const r of roster) {
        if ((r.hardcover_id && allFinishedIds.has(r.hardcover_id))
          || (r.title && allFinishedTitles.has(normTitle(r.title)))) {
          done.add(r.position);
        }
      }
      const current = done.size;
      // "Next" is the first rung that is neither finished nor already on the
      // member's shelf (owned-but-unfinished editions — DNFs, re-reads
      // queued, mid-read — shouldn't be recommended either). First-finished
      // order, not "position > current": a skipped 2.5 novella is the right
      // next read even after book 3.
      const next = roster.find((r) => !done.has(r.position)
        && !(r.hardcover_id && allOwnedIds.has(r.hardcover_id))
        && !(r.title && allOwnedTitles.has(normTitle(r.title)))) || null;
      // Per-user series total override wins if set; otherwise Hardcover's
      // ladder count (never shorter than what the member already finished).
      const customTotal = totalOverrides.get(name.toLowerCase()) ?? null;
      const total = customTotal != null
        ? customTotal
        : (roster.length ? Math.max(roster.length, current) : null);
      out.push({
        name,
        finished_count: finishedRows.length,
        total,
        current,
        // The only thing that stops an unfinished slot from being "next" is
        // the member owning it — worth its own state, or the card claims
        // "up to date" over an unread book on their shelf.
        owned_next: next === null && total !== null && current < total,
        next: next ? {
          title: next.title,
          // Prefer the member's own author spelling over HC's joined credits
          // ("Howard Lyon, Brandon Sanderson" on Tress) — display only.
          author: rows.map((b) => b.author).filter(Boolean)
            .find((a) => normTitle(next.author || '').includes(normTitle(a))) || next.author,
          hardcover_id: next.hardcover_id, position: next.position,
        } : null,
      });
    }
    res.json({ series: out, total_series: eligible.length });
  } catch (err) { next(err); }
});

// Quick status (book modal buttons): set a book's current state without the
// full entry form. 'read' → event status 'finished'; 'reading' opens an open
// reading event (no-op if one is already open). An open 'reading' event is
// closed in place (keeping its format/medium); with none, a minimal event is
// created — format mirrors the book's last entry, date defaults to today.
// The response names the touched event (touched_event) so the client can aim
// a "Rate it" prompt at the entry this call actually closed or created —
// events[0] alone can be an older finish when a stale open event lingers.
r.post('/books/:id/quick-status', (req, res, next) => {
  try {
    const uid = currentUserId();
    const book = db.prepare('SELECT * FROM books WHERE id=? AND user_id=?').get(req.params.id, uid);
    if (!book) return res.status(404).json({ error: 'book not found' });
    const want = req.body?.status;
    if (!['read', 'dnf', 'reading'].includes(want)) throw bad('status must be "read", "dnf", or "reading"');
    const last = db.prepare('SELECT format FROM events WHERE book_id=? AND user_id=? ORDER BY id DESC LIMIT 1')
      .get(book.id, uid);
    const format = last?.format || (book.audio_runtime_minutes && !book.page_count ? 'listened' : 'read');
    let touched = null;

    if (want === 'reading') {
      const open = db.prepare("SELECT id FROM events WHERE book_id=? AND user_id=? AND status='reading'")
        .get(book.id, uid);
      if (!open) {
        // Started today — server-local date, same rule as finishes below.
        touched = db.prepare("INSERT INTO events (user_id, book_id, format, status, started_at) VALUES (?,?,?,'reading',?)")
          .run(uid, book.id, format, localToday()).lastInsertRowid;
        // A deliberate ▶ Start (this button, the catalog modal, the hearth) —
        // the crier hears new opens only, not re-taps on an open event.
        announceStart(uid, book);
      } else {
        touched = open.id;
      }
    } else {
      // Same integer rule cleanEvent enforces — dnf_percent is rendered on other
      // members' pages, so free text (i.e. HTML) must never reach the column.
      let dnfPercent = 50;
      if (want === 'dnf' && req.body?.dnf_percent !== undefined && req.body?.dnf_percent !== null && req.body?.dnf_percent !== '') {
        if (!Number.isInteger(+req.body.dnf_percent) || +req.body.dnf_percent < 1 || +req.body.dnf_percent > 99) {
          throw bad('dnf_percent must be an integer 1-99');
        }
        dnfPercent = +req.body.dnf_percent;
      }
      const status = want === 'read' ? 'finished' : 'dnf';
      const dateOk = !req.body?.finished_at || /^\d{4}-\d{2}-\d{2}/.test(req.body.finished_at);
      if (!dateOk) throw bad('invalid finished_at');
      // "Today" is the server's LOCAL calendar date — UTC here would date
      // evening finishes tomorrow for the household's timezone.
      const finishedAt = req.body?.finished_at || localToday();

      const open = db.prepare("SELECT id FROM events WHERE book_id=? AND user_id=? AND status='reading' ORDER BY id DESC")
        .all(book.id, uid);
      for (const ev of open) {
        // Finishing is reading activity too — stamp the day for streaks,
        // same as the ABS/Kobo syncs stamp their closes.
        db.prepare("UPDATE events SET status=?, dnf_percent=?, percent=NULL, current_page=NULL, finished_at=COALESCE(finished_at, ?), progress_at=datetime('now') WHERE id=?")
          .run(status, status === 'dnf' ? dnfPercent : null, finishedAt, ev.id);
        noteReadingDay(uid);
      }
      if (open.length) {
        touched = open[0].id; // the newest open event is "the" one being closed
      } else {
        touched = db.prepare('INSERT INTO events (user_id, book_id, format, status, dnf_percent, finished_at) VALUES (?,?,?,?,?,?)')
          .run(uid, book.id, format, status, status === 'dnf' ? dnfPercent : null, finishedAt).lastInsertRowid;
      }
    }
    // Any quick status drains the queue (starting → started, finishing → done)
    // and clears a pause, same as a full entry would.
    const queued = db.prepare("SELECT id FROM tbr WHERE user_id=? AND book_id=? AND status='queued'")
      .get(uid, book.id);
    if (queued) db.prepare('UPDATE tbr SET status=? WHERE id=?').run(want === 'reading' ? 'started' : 'done', queued.id);
    db.prepare('UPDATE books SET on_pause=0 WHERE id=?').run(book.id);
    // The hero's ✅ Finish and the modal's Read button — live finishes the
    // circle hears about (DNFs stay private to the log), Discord included.
    if (want === 'read') { notifyCircleFinish(uid, book); announceFinish(uid, book); }
    const events = db.prepare('SELECT * FROM events WHERE book_id=? AND user_id=? ORDER BY id DESC').all(book.id, uid);
    res.json({ book: parseBook(db.prepare('SELECT * FROM books WHERE id=?').get(book.id)), events, touched_event: touched });
  } catch (err) { next(err); }
});

export default r;
