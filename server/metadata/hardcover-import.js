// Shared Hardcover matching used by the ABS + Kobo imports.
//
// Verified against the live API (Sept 2026):
// - No word_count field exists anywhere in the schema. Words stay estimates.
// - search() is a Typesense root field returning a jsonb `results` blob;
//   document ids arrive as STRINGS.
// - Bursts get throttled with 200s missing the GraphQL payload -> pace
//   requests and retry with backoff.
// - Folder-style titles ("... (Unabridged)", "Book 14 - ...", "Series #4")
//   poison search -> cleaned variants, author-suffixed disambiguation, and a
//   series-position path for "Series #N" titles.
// - Author agreement uses token overlap (pen names like "Shirtaloon" vs
//   "Travis Deverell Shirtaloon") plus the search index's author_names.

import { config } from '../config.js';
import { mapGenres } from '../genres-vocab.js';
import { withMetadataCache, getCached, setCached, ttlForBook, TTL_HIT_MS, TTL_MISS_MS } from './cache.js';
import { hcAuthors } from '../authors.js';
import { hcAllSeries } from '../series.js';

// One builder for all three Typesense indices we browse: "book" (classic
// discovery), "author" (catalog browse) and "series" (roster by name).
// Verified live Sept 17 2026: author documents carry {id, name, books_count},
// series documents {id, name, author_name, books_count, readers_count} —
// ids as strings, like everywhere else in the search blob. Interpolating
// `type`/`perPage` is safe: both are server-side constants, never user input.
const hcSearchQuery = (type, perPage = 15) => `query ($q: String!) {
  search(query: $q, query_type: "${type}", per_page: ${perPage}, page: 1) { results }
}`;

async function hcSearchHits(q, type = 'book', perPage = 15) {
  const data = await hc(hcSearchQuery(type, perPage), { q });
  const s = Array.isArray(data.search) ? data.search[0] : data.search;
  return s?.results?.hits || [];
}

const hitBookIds = (hits, limit) => hits
  .map((h) => Number(h?.document?.id))
  .filter((n) => Number.isInteger(n) && n > 0)
  .slice(0, limit);
const HC_BOOKS = `query ($ids: [Int!]) {
  books(where: {id: {_in: $ids}}) {
    id
    title
    slug
    release_year
    pages
    audio_seconds
    cached_image
    description
    contributions { contributor_role { id } author { name } }
    cached_tags
    book_series { position series { name } }
  }
}`;
// Exact-name series lookup (_ilike is blocked server-side — 403). Includes
// author so journey cards can queue the next installment fully filled.
// The limit must out-populate HC's junk same-named rows ("The Wheel of Time"
// carries 4 empty phantom rows next to the real 196-entry one, "Harry Potter"
// 5) — Hasura returns them in arbitrary order, so a tight window can drop the
// real series entirely and the caller then caches an "absent" roster.
const HC_SERIES = `query ($name: String!) {
  series(where: {name: {_eq: $name}}, limit: 25) {
    id
    name
    book_series(order_by: {position: asc}) {
      position
      book {
        id title release_year users_count compilation
        contributions { contributor_role { id } author { name } }
        default_cover_edition { language { code2 } }
        default_physical_edition { language { code2 } }
      }
    }
  }
}`;

// Extract a canonical 13-digit 978/979 ISBN from Hardcover book/edition data
// or Typesense search hit documents without altering GraphQL query selections.
function extractIsbn13FromValues(values) {
  const list = Array.isArray(values) ? values : [values];
  for (const raw of list) {
    if (Array.isArray(raw)) {
      const nested = extractIsbn13FromValues(raw);
      if (nested) return nested;
      continue;
    }
    const digits = String(raw || '').replace(/[^0-9]/g, '');
    if (digits.length === 13 && (digits.startsWith('978') || digits.startsWith('979'))) {
      return digits;
    }
  }
  return null;
}

export function isbn13FromHc(b, searchIsbns = null) {
  return extractIsbn13FromValues([
    b?.isbn_13,
    b?.isbn13,
    b?.isbn,
    b?.default_physical_edition?.isbn_13,
    b?.default_ebook_edition?.isbn_13,
    b?.default_cover_edition?.isbn_13,
    ...(Array.isArray(b?.editions) ? b.editions.flatMap((e) => [e?.isbn_13, e?.isbn13]) : []),
    searchIsbns,
  ]);
}

// Barcode fallback: search HC by the bare ISBN and require a hit. Their
// index genuinely matches ISBN strings — bogus codes return zero hits —
// unlike hardcoverLookup, whose empty-title fall-through picks popular
// books loosely and must never be called without a title.
export async function hardcoverByIsbn(isbn, { bypassCache = false, onlyIfCached = false } = {}) {
  const cleanIsbn = String(isbn || '').trim();
  if (!cleanIsbn) return null;
  return withMetadataCache(
    `hc:isbn:${norm(cleanIsbn)}`,
    'hardcover',
    async () => {
      if (hcDailyCapped()) throw dailyCapError();
      const hits = await hcSearchHits(cleanIsbn, 'book', 5);
      if (!hits.length) return null;
      const ids = hitBookIds(hits, 5);
      const detail = ids.length ? await hc(HC_BOOKS, { ids }) : null;
      const book = (detail?.books || [])[0] || null;
      if (!book) return null;
      const hitDoc = hits.find((h) => Number(h?.document?.id) === book.id)?.document;
      const isbn13 = isbn13FromHc(book, [hitDoc?.isbns, cleanIsbn]);
      return isbn13 ? { ...book, isbn13 } : book;
    },
    {
      bypassCache,
      onlyIfCached: Boolean(onlyIfCached || hcDailyCapped()),
      ttlFor: (b) => ttlForBook(b?.release_year, b !== null),
    }
  );
}

export function hardcoverEnabled() {
  return Boolean(config.hardcoverToken);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let lastHc = 0;

// Health signal for the admin panel: the integration pill should show whether
// HC calls actually WORK, not just whether a token is configured. (A single
// bad GraphQL field once failed every call for hours with zero visibility.)
export const hcHealth = { lastOkAt: null, lastErrorAt: null, lastError: null };
// The daily cap, answered by the API itself: Free tier is 5,000 requests/day
// per TOKEN ("x-ratelimit-policy: \"daily\";q=5000;w=86400"), resetting at
// midnight UTC (the reset header lands on an exact 86400s multiple). Once a
// response says daily-remaining=0, every further call on that token is a
// guaranteed 429 — the old retry path spent four attempts per lookup into
// that wall (Oct 12's onboardings: 371 failed lookups ≈ 1,500 wasted
// requests) while imports crawled.
//
// Token pool: the primary, plus HARDCOVER_TOKEN_2 when a second account
// donates capacity. The primary burns first; a capped token is parked until
// its own reset and the next uncapped one takes over immediately (a fresh
// token is not a throttle — no backoff between tokens). When EVERY token is
// parked the public breaker answers: hc() throws instantly, with the
// earliest reset time in the message, until a window passes. The per-MINUTE
// window (60/min) keeps the normal short-backoff path.
const hcTokens = () => [config.hardcoverToken, config.hardcoverToken2].filter(Boolean);
let tokenIdx = 0;
const tokenCaps = new Map(); // token index → parked-until (ms epoch)
const tokenQuota = new Map(); // token index → { remaining, limit, resetAt, updatedAt }

function parseDailyLimit(res) {
  const direct = Number(res.headers.get('x-ratelimit-daily-limit'));
  if (Number.isFinite(direct) && direct > 0) return direct;
  const policy = res.headers.get('x-ratelimit-policy') || '';
  const m = /"daily"[^,]*;q=(\d+)/i.exec(policy);
  if (m) return Number(m[1]);
  return 5000;
}

function recordQuotaHeaders(res, idx) {
  const remRaw = res.headers.get('x-ratelimit-daily-remaining');
  if (remRaw === null || remRaw === '') return;
  const remaining = Number(remRaw);
  if (!Number.isFinite(remaining) || remaining < 0) return;
  const resetRaw = Number(res.headers.get('x-ratelimit-daily-reset'));
  const resetAt = Number.isFinite(resetRaw) && resetRaw > 1e9 ? resetRaw * 1000 : null;
  tokenQuota.set(idx, {
    remaining,
    limit: parseDailyLimit(res),
    resetAt,
    updatedAt: Date.now(),
  });
}

export function hcQuotaSummary() {
  const count = hcTokens().length;
  const now = Date.now();
  let remaining = 0;
  let limit = 0;
  let resetAt = null;
  let observedAt = null;
  let observedTokens = 0;

  for (let i = 0; i < count; i++) {
    const q = tokenQuota.get(i);
    if (!q) continue;
    // If the recorded reset window has already passed, treat the observation as stale.
    if (q.resetAt && now >= q.resetAt) {
      tokenQuota.delete(i);
      continue;
    }
    observedTokens += 1;
    remaining += q.remaining;
    limit += q.limit;
    if (q.resetAt && (resetAt === null || q.resetAt < resetAt)) resetAt = q.resetAt;
    if (observedAt === null || q.updatedAt > observedAt) observedAt = q.updatedAt;
  }

  return {
    tokens: count,
    observed: observedTokens > 0,
    remaining: observedTokens > 0 ? remaining : null,
    limit: observedTokens > 0 ? limit : (count * 5000 || null),
    resetAt: resetAt ?? (hcDailyCapped() ? hcDailyCap.resetAt : null),
    observedAt,
    capped: hcDailyCapped(),
  };
}

// Returns total observed remaining calls across non-expired tokens, 0 if capped,
// or null if no Hardcover response has been observed yet in this window.
export function hcRemainingQuota() {
  if (hcDailyCapped()) return 0;
  const q = hcQuotaSummary();
  return q.observed ? q.remaining : null;
}

// True when Hardcover is daily-capped OR observed remaining quota is at/below reserve.
export function hcReserveReached(reserve = 0) {
  if (hcDailyCapped()) return true;
  const rem = hcRemainingQuota();
  return rem !== null && rem <= Math.max(0, Number(reserve) || 0);
}

function pickToken() {
  const list = hcTokens();
  const now = Date.now();
  for (let k = 0; k < list.length; k++) {
    const i = (tokenIdx + k) % list.length;
    const until = tokenCaps.get(i);
    if (!until || now >= until) { tokenIdx = i; tokenCaps.delete(i); return i; }
  }
  return -1;
}

export const hcDailyCap = { resetAt: null };
function syncGlobalCap() {
  if (pickToken() !== -1) { hcDailyCap.resetAt = null; return; }
  let min = Infinity;
  for (const until of tokenCaps.values()) min = Math.min(min, until);
  hcDailyCap.resetAt = Number.isFinite(min) ? min : Date.now() + 3600_000;
}
export const hcDailyCapped = () => pickToken() === -1;

function dailyCapError() {
  const when = Number.isFinite(hcDailyCap.resetAt)
    ? ` — resets ${new Date(hcDailyCap.resetAt).toLocaleString('en-CA', { timeZone: 'UTC', hour12: false, hour: '2-digit', minute: '2-digit' })} UTC` : '';
  return Object.assign(new Error(`hardcover daily limit reached${when}`), { dailyCap: true });
}

// Park the token a daily-shaped 429 came back for; true when parked.
function tripDailyCap(res, idx) {
  if (res.headers.get('x-ratelimit-daily-remaining') !== '0') return false;
  const retryAfter = Number(res.headers.get('retry-after'));
  const reset = Number(res.headers.get('x-ratelimit-daily-reset'));
  tokenCaps.set(idx, Number.isFinite(retryAfter) && retryAfter > 0
    ? Date.now() + retryAfter * 1000
    : Number.isFinite(reset) && reset > Date.now() / 1000 ? reset * 1000
      : Date.now() + 3600_000);
  syncGlobalCap();
  return true;
}

export const hcHealthSummary = () => ({
  ok: Boolean(hcHealth.lastOkAt && (!hcHealth.lastErrorAt || hcHealth.lastOkAt >= hcHealth.lastErrorAt)),
  lastOkAt: hcHealth.lastOkAt,
  lastErrorAt: hcHealth.lastErrorAt,
  lastError: hcHealth.lastError,
  daily_cap_until: hcDailyCapped() ? hcDailyCap.resetAt : null,
  quota: hcQuotaSummary(),
});

// Promise-chain mutex serializing Hardcover slot acquisition so overlapping
// callers (concurrent searches, sync pollers, background auto-enrich) never
// wake up together and burst parallel Hardcover GraphQL requests.
let hcGate = Promise.resolve();
async function waitHcSlot() {
  const prev = hcGate;
  let release;
  hcGate = new Promise((r) => { release = r; });
  await prev;
  try {
    const wait = 400 - (Date.now() - lastHc);
    if (wait > 0) await sleep(wait);
    lastHc = Date.now();
  } finally {
    release();
  }
}

async function hc(query, variables, tries = 4) {
  if (hcDailyCapped()) throw dailyCapError();
  try {
    for (let attempt = 1; ; attempt++) {
      const tokens = hcTokens();
      const idx = pickToken();
      if (idx === -1) throw dailyCapError(); // every token parked mid-loop
      await waitHcSlot();
      const res = await fetch('https://api.hardcover.app/v1/graphql', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokens[idx]}` },
        body: JSON.stringify({ query, variables }),
        // A stalled HC request must never pin a search, a save, or the shared
        // job queue — deadline, then the normal retry/backoff decides.
        signal: AbortSignal.timeout(10000),
      });
      recordQuotaHeaders(res, idx);
      if (res.status === 429) {
        // The daily wall on THIS token: park it and rotate immediately — a
        // fresh token is not a throttle. All parked → the breaker throws.
        if (tripDailyCap(res, idx)) {
          hcHealth.lastErrorAt = Date.now();
          hcHealth.lastError = `hardcover daily limit reached (token ${idx + 1} of ${tokens.length})`;
          if (hcDailyCapped() || attempt >= tries) throw dailyCapError();
          continue; // no sleep — the next token is fresh
        }
        if (attempt >= tries) throw new Error(`hardcover HTTP ${res.status} after ${attempt} tries`);
        await sleep(1500 * attempt);
        continue;
      }
      if (res.status >= 500) {
        if (attempt >= tries) throw new Error(`hardcover HTTP ${res.status} after ${attempt} tries`);
        await sleep(1500 * attempt);
        continue;
      }
      let body;
      try { body = JSON.parse(await res.text()); }
      catch { throw new Error(`hardcover non-JSON response (HTTP ${res.status})`); }
      if (body.errors?.length) throw new Error(body.errors[0].message);
      if (!body.data) {
        // Throttle-shaped 200: treat like 429 and back off.
        if (attempt >= tries) throw new Error(`hardcover empty data (HTTP ${res.status}) after ${attempt} tries`);
        await sleep(1500 * attempt);
        continue;
      }
      hcHealth.lastOkAt = Date.now();
      return body.data;
    }
  } catch (err) {
    hcHealth.lastErrorAt = Date.now();
    hcHealth.lastError = err.message;
    throw err;
  }
}

// &' folds to 'and' BEFORE punctuation is stripped, so "Writers & Lovers"
// and "Writers and Lovers" normalize identically (a real sync miss, Oct
// 2026 — the bare strip made them writerslovers vs writersandlovers).
// Symmetric on both sides of every comparison, so it only makes more
// things equal, never fewer.
// Unicode-aware normalization so non-Latin titles don't collapse to "" and
// collide in metadata_cache or match every book via "".
export const norm = (s) => (s || '').normalize('NFKC').toLowerCase().replace(/&/g, ' and ').replace(/[^\p{L}\p{N}]+/gu, '');

// Author agreement that tolerates contributor-list drift: the Kobo feed
// joins the first two contributors ("Natsuo Kirino, Stephen Snyder" — the
// translator rides along) where the shelf row carries the author alone, and
// that strict-equality miss is how the Oct 4 replay duplicated rows instead
// of healing them. Split on list separators FIRST (norm erases the
// boundaries), then a token subset either way counts as the same person —
// while two disjoint author sets ("Cole Martyn" vs "Thea Atkinson", the
// same-title pair that must stay two books) still refuse.
const authorTokens = (s) => String(s || '').split(/\s*,\s*|\s*;\s*|\s+and\s+/i).map(norm).filter(Boolean);
export function authorListAgrees(a, b) {
  const ta = authorTokens(a);
  const tb = authorTokens(b);
  if (!ta.length && !tb.length) return true;
  if (!ta.length || !tb.length) return false;
  return ta.every((t) => tb.includes(t)) || tb.every((t) => ta.includes(t));
}
export const numFrom = (v) => {
  const n = parseFloat(v);
  return Number.isFinite(n) ? n : null;
};

// Folder-derived titles carry the sequence: "Book 14 - …", "14 - …", "#4".
export function sequenceFromTitle(title) {
  const m = /\bbook\s+(\d+(?:\.\d+)?)/i.exec(title)
    || /^(\d+(?:\.\d+)?)\s*[-–.)]\s*/.exec(title)
    || /#(\d+(?:\.\d+)?)/.exec(title);
  return m ? numFrom(m[1]) : null;
}

// Tokenize the RAW string — norm() strips separators, which would glue
// multi-word names into one unmatchable token.
const tokens = (s) => (s || '').toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length >= 3);

const STUDIO_AUTHOR = /\bllc|inc\.|studios|graphic audio|productions|podcast\b/i;

// Strip folder noise ("(Unabridged)", "[Dramatized Adaptation]", "2 of 2")
// before comparing titles — a raw "(Unabridged)" suffix breaks containment
// checks against Hardcover's longer canonical titles.
function cleanTitle(title) {
  return title
    .replace(/\[[^\]]*\]/g, ' ')
    .replace(/\((?:unabridged|abridged|dramatized adaptation[^)]*)\)/gi, ' ')
    .replace(/\b\d+\s+of\s+\d+\b/gi, ' ')
    .replace(/\(\s*\)/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

function queryVariants(title, author) {
  const cleaned = cleanTitle(title);
  const out = [cleaned];
  // Series-prefixed form: "The Wheel of Time Book 1 - The Eye of the World"
  // → also try the part after the separator.
  const seg = cleaned.split(/\s+[-–—]\s+|\s*:\s+/).pop().trim();
  if (seg && norm(seg) !== norm(cleaned)) out.push(seg);
  if (author && !STUDIO_AUTHOR.test(author)) out.push(`${cleaned} ${author}`.trim());
  return [...new Set(out)];
}

function authorAgrees(absAuthor, book, searchAuthors = []) {
  if (!absAuthor || STUDIO_AUTHOR.test(absAuthor)) return true;
  const at = tokens(absAuthor);
  if (!at.length) return true;
  const names = [
    ...(book.contributions || []).map((c) => c.author?.name),
    ...searchAuthors,
  ];
  return names.some((name) => {
    const ht = tokens(name);
    return ht.some((w) => at.includes(w)) || at.some((w) => ht.includes(w));
  });
}

// Shared mapping: HC book row → the same shape Google Books / Open Library
// results use, so downstream consumers (confirm panel, batch add, library)
// treat every provider identically. `coverUrl` lets search-hit images (more
// reliably populated) win over the row's cached_image.
const coverFrom = (img) => (typeof img === 'string' && img) || (img && typeof img === 'object' && img.url) || null;

// A work's edition covers — print/kindle/hardcover wear different art, which
// is exactly what the book panel's "different cover" picker offers. Probed
// live Oct 2026: the relationship is `editions` and the cover field is the
// SAME cached_image shape books carry ({url} or a string), so coverFrom
// decides. Coverless/pending editions drop out; 12 is picker variety, not volume.
export async function hardcoverEditionCovers(hardcoverId) {
  const data = await hc(`query ($ids: [Int!]) {
    books(where: {id: {_in: $ids}}) {
      id
      editions { id edition_format title cached_image }
    }
  }`, { ids: [Number(hardcoverId)] });
  const b = (data.books || [])[0];
  if (!b) return [];
  return (b.editions || [])
    .map((ed) => ({ format: ed.edition_format || '', title: ed.title || '', url: coverFrom(ed.cached_image) }))
    .filter((ed) => ed.url)
    .slice(0, 12);
}

export function mapHcBook(b, { authorFallback = null, coverUrl = null, authorIds = null, isbn13 = null } = {}) {
  if (!b?.title) return null;
  const allSeries = hcAllSeries(b, b.title);
  const series = allSeries[0] || pickSeries(b, b.title);
  // Role 1 is HC's "Author" — collect every credited author (excluding
  // illustrators/narrators) so co-authored books keep their full byline.
  const authors = hcAuthors(b, { authorIds, authorFallback });
  const resolvedIsbn13 = isbn13 ?? isbn13FromHc(b);
  return {
    provider: 'hardcover',
    source_id: String(b.id),
    title: b.title,
    author: authors.length ? authors.join(', ') : null,
    authors,
    isbn13: resolvedIsbn13,
    page_count: b.pages || null,
    audio_runtime_minutes: b.audio_seconds ? Math.round(b.audio_seconds / 60) : null,
    published_year: b.release_year || null,
    genres: genresFrom(b),
    moods: moodsFrom(b),
    // Search carries all series memberships too, so quick-added books don't
    // lose secondary/parent series (e.g. Mistborn + Arcanum + Cosmere).
    series: allSeries,
    series_name: series?.name || null,
    series_order: series?.order ?? null,
    cover_url: coverFrom(coverUrl ?? b.cached_image),
  };
}

// Discovery search for the quick-add chain: one paced search + one detail
// fetch. Two calls per query (~1s with pacing) — never on the import hot path.
export async function hardcoverSearch(q, { limit = 10 } = {}) {
  const hits = await hcSearchHits(q, 'book', 15);
  const ids = hitBookIds(hits, limit);
  if (!ids.length) return [];
  const detail = await hc(HC_BOOKS, { ids });
  const byId = new Map((detail.books || []).map((b) => [b.id, b]));
  const out = [];
  for (const h of hits) {
    const book = byId.get(Number(h?.document?.id));
    const mapped = mapHcBook(book, {
      authorFallback: h.document?.author_names || null,
      coverUrl: h.document?.image,
      isbn13: isbn13FromHc(book, h.document?.isbns),
    });
    if (mapped) out.push(mapped);
    if (out.length >= limit) break;
  }
  return out;
}

// Interactive re-match drawer search: returns normalized Hardcover candidate
// objects with `hardcover_id` and full metadata, cached persistently and
// serving cache-only when Hardcover's daily cap is tripped.
export async function searchHardcoverCandidates(
  query,
  author = '',
  limit = 8,
  { bypassCache = false, onlyIfCached = false } = {}
) {
  const qClean = String(query || '').trim();
  if (!qClean) return [];
  const aClean = String(author || '').trim();
  const cap = Math.max(1, Math.min(20, Number(limit) || 8));
  const cacheKey = `hc:candidates:${norm(qClean)}|${norm(aClean)}|${cap}`;

  const res = await withMetadataCache(
    cacheKey,
    'hardcover',
    async () => {
      if (hcDailyCapped()) throw dailyCapError();
      const searchTerm = [qClean, aClean].filter(Boolean).join(' ');
      const perPage = Math.max(cap * 2, 15);
      let hits = await hcSearchHits(searchTerm, 'book', perPage);
      if (!hits.length && aClean) {
        hits = await hcSearchHits(qClean, 'book', perPage);
      }
      const ids = hitBookIds(hits, cap);
      if (!ids.length) return [];
      const detail = await hc(HC_BOOKS, { ids });
      const byId = new Map((detail.books || []).map((b) => [b.id, b]));
      const out = [];
      const seen = new Set();
      for (const h of hits) {
        const id = Number(h?.document?.id);
        if (!Number.isInteger(id) || seen.has(id)) continue;
        const b = byId.get(id);
        if (!b?.title) continue;
        seen.add(id);
        const authors = hcAuthors(b, { authorFallback: h.document?.author_names || null });
        out.push({
          hardcover_id: b.id,
          title: b.title,
          author: authors.length ? authors.join(', ') : null,
          authors,
          series: hcAllSeries(b, b.title),
          published_year: b.release_year || null,
          page_count: b.pages || null,
          audio_runtime_minutes: b.audio_seconds ? Math.round(b.audio_seconds / 60) : null,
          genres: genresFrom(b),
          moods: moodsFrom(b),
          cover_url: coverFrom(h.document?.image ?? b.cached_image),
          isbn13: isbn13FromHc(b, h.document?.isbns),
        });
        if (out.length >= cap) break;
      }
      return out;
    },
    {
      bypassCache,
      onlyIfCached: Boolean(onlyIfCached || hcDailyCapped()),
      ttlFor: (items) => (Array.isArray(items) && items.length ? TTL_HIT_MS : TTL_MISS_MS),
    }
  );
  return res || [];
}

// Detail fetch by HC id — the fast path for the metadata re-pull.
export async function hardcoverBookById(id, { bypassCache = false, onlyIfCached = false } = {}) {
  const numId = Number(id);
  return withMetadataCache(
    `hc:id:${numId}`,
    'hardcover',
    async () => {
      const data = await hc(HC_BOOKS, { ids: [numId] });
      const b = (data.books || [])[0] || null;
      if (!b) return null;
      const isbn13 = isbn13FromHc(b);
      return isbn13 ? { ...b, isbn13 } : b;
    },
    {
      bypassCache,
      onlyIfCached: Boolean(onlyIfCached || hcDailyCapped()),
      ttlFor: (b) => ttlForBook(b?.release_year, b !== null),
    }
  );
}

// Batched detail fetch by HC ids: 1 GraphQL call per chunk (default 50 IDs),
// reading and populating the same `hc:id:<id>` SQLite metadata cache. Stops
// cleanly if Hardcover's daily cap or caller's quota reserve is reached.
export async function hardcoverBooksByIds(ids, {
  bypassCache = false,
  batchSize = 50,
  reserve = 0,
  token = null,
} = {}) {
  const uniq = [...new Set(
    (ids || []).map((v) => Number(v)).filter((n) => Number.isInteger(n) && n > 0)
  )];
  const books = new Map();
  const uncached = [];
  for (const id of uniq) {
    if (!bypassCache) {
      const cached = getCached(`hc:id:${id}`);
      if (cached.hit) {
        if (cached.value) books.set(id, cached.value);
        continue;
      }
    }
    uncached.push(id);
  }
  let apiCalls = 0;
  let capped = false;
  let reserveHit = false;
  const size = Math.max(1, Math.min(100, Math.round(Number(batchSize) || 50)));

  for (let i = 0; i < uncached.length; i += size) {
    if (token?.cancelled?.()) break;
    if (hcDailyCapped()) { capped = true; break; }
    if (reserve > 0 && hcReserveReached(reserve)) { reserveHit = true; break; }
    const chunk = uncached.slice(i, i + size);
    try {
      const data = await hc(HC_BOOKS, { ids: chunk });
      apiCalls += 1;
      const returned = new Map();
      for (const raw of data.books || []) {
        const isbn13 = isbn13FromHc(raw);
        const enriched = isbn13 ? { ...raw, isbn13 } : raw;
        returned.set(raw.id, enriched);
        books.set(raw.id, enriched);
        setCached(`hc:id:${raw.id}`, 'hardcover', enriched, ttlForBook(raw.release_year, true));
      }
      for (const id of chunk) {
        if (!returned.has(id)) setCached(`hc:id:${id}`, 'hardcover', null, TTL_MISS_MS);
      }
    } catch (err) {
      if (err.dailyCap || hcDailyCapped()) { capped = true; break; }
      console.warn(`[hardcover] batch fetch (${chunk.length} ids) failed: ${err.message}`);
    }
  }

  return { books, apiCalls, capped, reserveHit };
}

// Full roster of a series, one entry per position, ordered. HC lists
// translations and split editions alongside the original at the same
// position — dedupe per position, preferring the lowest book id (the
// original/primary edition in practice).
// Series rows → one deduped entry per position, ordered. HC files
// translations and alternate editions at (or near) the same position as the
// original — keep the most-read edition (readers decide what's canonical;
// lowest id is the tiebreak). Split dramatized audiobooks get fractional
// positions of their own, so they stay distinct entries for the noise filter.
const NON_LATIN_SCRIPT = /[\u0400-\u04FF\u0600-\u06FF\u0590-\u05FF\u3040-\u30FF\u4E00-\u9FFF\uAC00-\uD7AF\u0370-\u03FF]/;

function rosterFromSeriesList(seriesList) {
  const out = [];
  for (const series of seriesList) {
    if (!series) continue;
    const byPos = new Map();
    for (const bs of series.book_series || []) {
      const pos = numFrom(bs.position);
      const book = bs.book;
      if (pos === null || !book?.id || !book.title) continue;
      if (book.compilation) continue;
      const lang = (book.default_cover_edition?.language?.code2
        || book.default_physical_edition?.language?.code2 || '').toLowerCase() || null;
      // English-only rosters for now: drop explicitly non-English editions
      // and non-Latin-script stubs whose edition language is untagged.
      if (lang && lang !== 'en') continue;
      if (!lang && NON_LATIN_SCRIPT.test(book.title)) continue;
      const prev = byPos.get(pos);
      if (!prev
        || (book.users_count || 0) > (prev.users_count || 0)
        || (book.users_count === prev.users_count && book.id < prev.id)) {
        // ALL credited authors ride along, joined: the canonical edition of a
        // co-authored book often lists the ghostwriter FIRST ("Brandon
        // Sanderson, Robert Jordan" for the WoT finale), and a first-author-
        // only field made the journey's author gate drop the position whole.
        const names = hcAuthors(book);
        byPos.set(pos, {
          position: pos,
          hardcover_id: book.id,
          title: book.title,
          author: names.length ? names.join(', ') : null,
          authors: names,
          release_year: book.release_year || null,
          users_count: book.users_count || 0,
          language: lang,
        });
      }
    }
    out.push({
      id: series.id,
      name: series.name,
      roster: [...byPos.values()].sort((a, b) => a.position - b.position),
    });
  }
  return out;
}

export async function hardcoverSeriesRoster(name) {
  const all = await hardcoverSeriesRosters(name);
  return all[0]?.roster || [];
}

// ALL series whose name matches exactly — HC has many same-named series
// ("Witness" = Erikson's trilogy AND Rebecca Forster's legal thrillers), and
// the caller must disambiguate (the journey scores by the member's own
// books/authors; taking the first match put a Marvel comic in a Salvatore row).
export async function hardcoverSeriesRosters(name) {
  const data = await hc(HC_SERIES, { name });
  const list = (Array.isArray(data.series) ? data.series : [data.series]).filter(Boolean);
  return rosterFromSeriesList(list).filter((s) => s.roster.length);
}

// Author browse for the "Author" chip: the author index (name/alias match,
// verified live Sept 17 2026) as the primitive — hits carry enough for a
// future autocomplete.
export async function hardcoverAuthorHits(q) {
  const hits = await hcSearchHits(q, 'author', 15);
  // The author index matches tokens stored across each author document (book
  // titles included), so a surname query surfaces unrelated authors whose
  // BOOK shares a word — live-verified Sept 17 2026: "salvatore" ranks a
  // one-name author, Nicolas de Crécy and Natasha Knight ahead of
  // R. A. Salvatore. Keep only names the query actually names; token and
  // prefix overlap both count, so pen names and mid-typing prefixes still hit.
  const qt = tokens(q);
  const nameOk = (a) => {
    const nt = tokens(a.name);
    return nt.some((w) => qt.includes(w)) || qt.some((w) => a.name.toLowerCase().includes(w));
  };
  return hits
    .map((h) => ({ id: Number(h?.document?.id), name: h?.document?.name || null }))
    .filter((a) => Number.isInteger(a.id) && a.id > 0 && a.name)
    .filter((a) => !qt.length || nameOk(a));
}

// Every book credited to the matched authors, most-read first — `rating` is
// nullable and Postgres orders nulls first on desc, so users_count is the
// popularity sort (verified live Sept 17 2026).
const HC_AUTHOR_BOOKS = `query ($ids: [Int!], $limit: Int!) {
  books(where: {contributions: {author: {id: {_in: $ids}}}}, limit: $limit, order_by: {users_count: desc}) {
    id
    title
    release_year
    pages
    audio_seconds
    cached_image
    contributions { contributor_role { id } author { id name } }
    cached_tags
    book_series { position series { name } }
  }
}`;

export async function hardcoverAuthorBooks(q, { authors = 3, limit = 30 } = {}) {
  const authorIds = (await hardcoverAuthorHits(q)).slice(0, authors).map((a) => a.id);
  if (!authorIds.length) return [];
  const data = await hc(HC_AUTHOR_BOOKS, { ids: authorIds, limit });
  return (data.books || [])
    .map((b) => mapHcBook(b, { authorIds }))
    .filter(Boolean)
    .slice(0, limit);
}

// Whole-series browse for the "Series" chip: series index → rosters of the
// top matches, entries mapped like discovery results, in series order.
// Translation/split-edition side series come along; the shared noise filter
// downstream drops their ", Part N" entries.
const HC_SERIES_BY_IDS = `query ($ids: [Int!]) {
  series(where: {id: {_in: $ids}}) {
    id
    name
    book_series(order_by: {position: asc}) {
      position
      book { id title users_count contributions { contributor_role { id } author { name } } }
    }
  }
}`;

export async function hardcoverSeriesBooks(q, { maxSeries = 3, perSeries = 20, nameMatch = false } = {}) {
  const hits = await hcSearchHits(q, 'series', 15);
  // nameMatch gates to series whose NAME itself matches the query — the
  // All-mode rescue uses it to tell "user typed a series name" apart from
  // books that merely mention the words (samples, companions, "Untitled #6").
  const nq = nameMatch ? norm(q) : null;
  const nameOk = (h) => {
    if (!nq) return true;
    const n = norm(h?.document?.name);
    return Boolean(n) && (n === nq || n.includes(nq) || nq.includes(n));
  };
  const kept = hits.filter(nameOk).slice(0, maxSeries);
  const ids = hitBookIds(kept, maxSeries);
  if (!ids.length) return [];
  // Canonical series lead: side editions ("(Split Volume Edition)") can fuzzy-
  // match ahead of the real one, so order groups by readers, not hit rank.
  const readers = new Map(kept.map((h) => [Number(h?.document?.id), h?.document?.readers_count || 0]));
  const data = await hc(HC_SERIES_BY_IDS, { ids });
  const groups = rosterFromSeriesList(
    (Array.isArray(data.series) ? data.series : [data.series]).filter(Boolean)
  ).sort((a, b) => (readers.get(b.id) || 0) - (readers.get(a.id) || 0));
  // One detail call covers every roster book: covers, pages, genres, moods.
  // Split/placeholder entries are dropped BEFORE the id budget — otherwise a
  // split-heavy roster (The Wheel of Time: 22 "Part N of M" entries) eats the
  // budget and the real later books come back without details.
  const detailWorthy = (r) => !/\bparts? \d|\b\d+ of \d+/i.test(r.title || '')
    && !/^untitled/i.test(r.title || '');
  const bookIds = [...new Set(groups.flatMap((g) => g.roster
    .filter(detailWorthy).map((r) => r.hardcover_id)))]
    .slice(0, maxSeries * perSeries);
  if (!bookIds.length) return [];
  const detail = await hc(HC_BOOKS, { ids: bookIds });
  const byId = new Map((detail.books || []).map((b) => [b.id, b]));
  const out = [];
  const thisYear = new Date().getFullYear();
  const normT = (t) => String(t || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  for (const g of groups) {
    const mappedAll = g.roster
      .map((r) => ({ r, m: mapHcBook(byId.get(r.hardcover_id)) }))
      .filter((x) => x.m);
    // Dominant-author gate: mixed-data series (The Wheel of Time) carry
    // translated editions credited to their translators/narrators — entries
    // by anyone outside the roster's top two authors are noise. Only applies
    // when the roster actually has 3+ distinct authors to compare.
    const authorCount = new Map();
    for (const { r, m } of mappedAll) {
      // Roster attribution is the differentiator: translated editions often
      // credit their narrator/translator on the series entry while the book
      // detail still says the original author.
      const a = r.author || m.author;
      if (a) authorCount.set(a, (authorCount.get(a) || 0) + 1);
    }
    const topAuthors = new Set([...authorCount.entries()]
      .sort((x, y) => y[1] - x[1]).slice(0, 2).map(([a]) => a));
    const mixedSeries = authorCount.size >= 3;
    // Edition-variant dedupe: a title CONTAINING a sibling's full title is
    // an alternate edition or prologue-of ("The Way of Kings Prime", "What
    // the Storm Means: Prologue to The Gathering Storm"), not a series slot.
    const variants = new Set();
    for (const { m: a } of mappedAll) {
      for (const { m: b } of mappedAll) {
        if (a === b) continue;
        const na = normT(a.title);
        const nb = normT(b.title);
        if (na.length > nb.length + 3 && nb.length >= 10 && na.includes(nb)) variants.add(a);
      }
    }
    let n = 0;
    for (const { r, m } of mappedAll) {
      if (n >= perSeries) break;
      // Unreleased entries don't belong in a browsable series yet — a future
      // release_year (or an Untitled placeholder) would sit in the grid with
      // no cover and no way to log it.
      if ((m.published_year || 0) > thisYear || /^untitled/i.test(m.title || '')) continue;
      const rosterAuthor = r.author || m.author;
      if (mixedSeries && rosterAuthor && !topAuthors.has(rosterAuthor)) continue;
      if (variants.has(m)) continue;
      m.series_name = g.name;
      m.series_order = r.position;
      out.push(m);
      n++;
    }
  }
  return out;
}

export async function hardcoverLookup(absTitle, absAuthor, isbn, { bypassCache = false, onlyIfCached = false } = {}) {
  const cacheKey = `hc:lookup:${norm(cleanTitle(absTitle))}|${norm(absAuthor || '')}|${norm(isbn || '')}`;
  return withMetadataCache(
    cacheKey,
    'hardcover',
    async () => {
      // Bail before the variant fan-out: once the daily cap is tripped, every
      // per-variant call would throw the same breaker error anyway.
      if (hcDailyCapped()) throw dailyCapError();
      return await hardcoverLookupUncached(absTitle, absAuthor, isbn);
    },
    {
      bypassCache,
      onlyIfCached: Boolean(onlyIfCached || hcDailyCapped()),
      ttlFor: (b) => ttlForBook(b?.release_year, b !== null),
    }
  );
}

async function hardcoverLookupUncached(absTitle, absAuthor, isbn) {
  // "Sun Eater #4"-style titles carry no book name — resolve via the series:
  // search the series name, then match on book_series position.
  const seriesNum = /^(.+?)\s*#(\d+(?:\.\d+)?)\s*$/.exec(absTitle);
  if (seriesNum) {
    const [, seriesName, pos] = seriesNum;
    try {
      const hits = await hcSearchHits(seriesName.trim(), 'book', 25);
      const ids = hitBookIds(hits, 25);
      if (ids.length) {
        const detail = await hc(HC_BOOKS, { ids });
        const ns = norm(seriesName);
        for (const b of detail.books || []) {
          const inSeries = ns && (b.book_series || []).some((bs) => {
            const bn = norm(bs.series?.name);
            return bn && (bn.includes(ns) || ns.includes(bn)) && numFrom(bs.position) === numFrom(pos);
          });
          if (inSeries && authorAgrees(absAuthor, b, [])) {
            const hitDoc = hits.find((h) => Number(h?.document?.id) === b.id)?.document;
            const isbn13 = isbn13FromHc(b, [hitDoc?.isbns, isbn]);
            return isbn13 ? { ...b, isbn13 } : b;
          }
        }
      }
    } catch (err) {
      if (err.dailyCap) throw err;
      console.warn(`  ! HC series lookup "${seriesName} #${pos}": ${err.message}`);
    }
  }

  const variants = queryVariants(absTitle, absAuthor);
  if (isbn) variants.unshift(String(isbn).trim());
  const candidates = [];
  const searchAuthors = new Map();
  const searchIsbns = new Map();
  let succeeded = 0;
  let lastErr = null;
  for (const q of variants) {
    try {
      const hits = await hcSearchHits(q, 'book', 15);
      succeeded++;
      const ids = hitBookIds(hits, 5);
      if (!ids.length) continue;
      for (const h of hits) {
        const idNum = Number(h?.document?.id);
        if (Number.isInteger(idNum)) {
          searchAuthors.set(idNum, h.document.author_names || []);
          if (h.document.isbns) searchIsbns.set(idNum, h.document.isbns);
        }
      }
      const detail = await hc(HC_BOOKS, { ids });
      const byId = new Map((detail.books || []).map((b) => [b.id, b]));
      for (const id of ids) { const b = byId.get(id); if (b) candidates.push(b); }
    } catch (err) {
      if (err.dailyCap) throw err;
      lastErr = err;
      console.warn(`  ! HC search "${q}": ${err.message}`);
    }
  }
  // If every variant failed with an error (outage / 5xx / timeout), throw so
  // withMetadataCache never poisons metadata_cache or hc_misses with a false miss.
  if (succeeded === 0 && lastErr) throw lastErr;

  const seen = new Set();
  const uniq = candidates.filter((b) => !seen.has(b.id) && seen.add(b.id));
  const t = norm(cleanTitle(absTitle));
  const titleOk = (b) => {
    const bt = norm(b.title);
    if (!t || !bt) return false;
    return bt === t || bt.includes(t) || t.includes(bt);
  };
  const withIsbn13 = (b) => {
    const isbn13 = isbn13FromHc(b, [searchIsbns.get(b.id), isbn]);
    return isbn13 ? { ...b, isbn13 } : b;
  };
  // Pass 1: title match + author agreement. Pass 2: studio authors
  // ("Graphic Audio LLC.") get no author vote but still need a title match.
  for (const b of uniq) if (titleOk(b) && authorAgrees(absAuthor, b, searchAuthors.get(b.id))) return withIsbn13(b);
  if (absAuthor && STUDIO_AUTHOR.test(absAuthor)) {
    for (const b of uniq) if (titleOk(b)) return withIsbn13(b);
  }
  return null;
}

export function pickSeries(b, absTitle, current = null) {
  let rows = b.book_series || [];
  if (!rows.length) return null;
  if (rows.length > 1) {
    // Trap: a series named exactly after the book itself at position 1 is
    // usually a user-created sub-arc ("Iron Gold" the book → "Iron Gold" #1),
    // while the real parent saga lists the book deeper (Red Rising Saga #4).
    // When such a self-named series exists alongside another candidate, drop it.
    const selfNamed = rows.filter((r) =>
      norm(r.series?.name) === norm(b.title) && numFrom(r.position) === 1);
    if (selfNamed.length && rows.length > selfNamed.length) {
      rows = rows.filter((r) => !selfNamed.includes(r));
    }
  }
  // A book the household already filed under a series stays there. When an
  // HC attachment agrees with the current name, it wins (its position is the
  // stable, canonical one); when HC only offers DIFFERENTLY-named rows for a
  // completely-titled book, keep the local values — a re-pull must not move
  // a book into a duplicate series row because that's where HC filed it
  // ("Kellanved's Reach" on "Malazan Empire: Path to Ascendancy" while its
  // siblings are on "Path to Ascendancy"). Bare/partial books adopt HC as
  // always. Returning null reads as "no adoption" to every caller.
  if (current?.name) {
    const keep = rows.find((r) => norm(r.series?.name) === norm(current.name));
    if (keep) return { name: keep.series.name, order: numFrom(keep.position) };
    if (current.order != null) return null;
  }
  const nt = norm(absTitle);
  const inTitle = rows.find((r) => r.series?.name && nt.includes(norm(r.series.name)));
  const best = inTitle || [...rows].sort((x, y) => (x.position ?? 1e9) - (y.position ?? 1e9))[0];
  return { name: best.series.name, order: numFrom(best.position) };
}

// Uniform tag casing for everything written anywhere (search, refresh,
// imports, hand-typed): crowd tags arrive as "dark academia" as often as
// "Dark Academia". Trim + capitalize the first letter of the tag — nothing
// else, so "sci-fi" and "YA" keep their shape; case-duplicates collapse.
export function normTag(t) {
  t = String(t ?? '').trim();
  return t ? t[0].toUpperCase() + t.slice(1) : t;
}
export const normTags = (list) =>
  [...new Set((Array.isArray(list) ? list : []).map(normTag).filter(Boolean))];

export function genresFrom(b) {
  const g = b.cached_tags?.Genre;
  if (!Array.isArray(g)) return [];
  // Strict canonical mapping: aliases collapse ("Sci-Fi" → Science Fiction),
  // unknown crowd tags drop. HC rank order decides which 3 survive.
  return mapGenres(g.sort((x, y) => (y.count || 0) - (x.count || 0)).map((x) => x.tag), 3);
}

// Same crowd-sourced shape as genres, one category over: cached_tags.Mood.
// Crowd labels attract junk — bare timestamps ("1735854730701") and
// metadata like "Series: X" — so keep only letter-bearing, colon-free
// strings before ranking (moods are plain words; this still allows accents).
const isCleanMood = (t) => typeof t === 'string' && /[a-zA-Z]/.test(t) && !/\d/.test(t) && !t.includes(':');
export function moodsFrom(b) {
  const m = b.cached_tags?.Mood;
  if (!Array.isArray(m)) return [];
  return [...new Set(m.filter((x) => isCleanMood(x?.tag))
    .sort((x, y) => (y.count || 0) - (x.count || 0)).slice(0, 3).map((x) => normTag(x.tag)))];
}
