// Google Books: used as the fallback pair with Open Library behind Hardcover.
// Anonymous quota is routinely 429 on shared IPs — set GOOGLE_BOOKS_API_KEY
// (free tier) in .env to restore it as a dependable fallback. A second key
// (GOOGLE_BOOKS_API_KEY_2) takes over when the first burns its daily quota.
import { fetchJson } from './fetch.js';
import { config } from '../config.js';
import { mapGenres } from '../genres-vocab.js';
import { withMetadataCache, TTL_HIT_MS, TTL_MISS_MS } from './cache.js';

// A key that just earned its 429 (daily quota, resets midnight Pacific) goes
// into per-key escalating cooldown (5m → 15m → 30m, reset on success) and to
// the back of the line — no point hammering a known-dead key on every call.
const COOLDOWN_STEPS_MS = [5 * 60 * 1000, 15 * 60 * 1000, 30 * 60 * 1000];
let bannedKey = '';
const googleCooldownUntil = new Map(); // key -> epoch ms
const googleCooldownStrikes = new Map(); // key -> consecutive 429 count

function configuredKeys() {
  const keys = [config.googleBooksKey, config.googleBooksKey2].filter(Boolean);
  return keys.length ? keys : [''];
}

function isKeyCooled(key, now = Date.now()) {
  const until = googleCooldownUntil.get(key) || 0;
  if (!until) return false;
  if (now >= until) {
    googleCooldownUntil.delete(key);
    return false;
  }
  return true;
}

function tripKeyCooldown(key) {
  const strikes = (googleCooldownStrikes.get(key) || 0) + 1;
  googleCooldownStrikes.set(key, strikes);
  const stepMs = COOLDOWN_STEPS_MS[Math.min(strikes - 1, COOLDOWN_STEPS_MS.length - 1)];
  googleCooldownUntil.set(key, Date.now() + stepMs);
}

function clearKeyCooldown(key) {
  googleCooldownStrikes.delete(key);
  googleCooldownUntil.delete(key);
}

// True when every configured Google Books key (or the anonymous slot) is
// currently cooling down from 429 / quota exhaustion.
export function isGoogleCapped() {
  const now = Date.now();
  return configuredKeys().every((k) => isKeyCooled(k, now));
}

export function getGoogleCooldownUntil() {
  if (!isGoogleCapped()) return null;
  let min = Infinity;
  for (const k of configuredKeys()) {
    const until = googleCooldownUntil.get(k);
    if (until) min = Math.min(min, until);
  }
  return Number.isFinite(min) ? min : null;
}

// Every Google Books call goes through here: primary key first, fallback key
// on a 429, keyless only when no key is configured.
export async function fetchVolumes(query, opts = {}) {
  const now = Date.now();
  const keys = configuredKeys()
    .filter((k) => !isKeyCooled(k, now))
    .sort((a, b) => (a === bannedKey) - (b === bannedKey));
  if (!keys.length) {
    throw Object.assign(new Error('HTTP 429 (Google Books cooldown active)'), { status: 429, googleCapped: true });
  }
  let lastErr;
  for (const key of keys) {
    try {
      const base = `https://www.googleapis.com/books/v1/volumes?${query}`;
      const data = await fetchJson(key ? `${base}&key=${encodeURIComponent(key)}` : base, opts);
      clearKeyCooldown(key);
      return data;
    } catch (err) {
      lastErr = err;
      if (!/^HTTP 429/.test(String(err?.message))) throw err;
      bannedKey = key;
      tripKeyCooldown(key);
    }
  }
  throw lastErr;
}

// opts.author targets the author index (inauthor:) instead of full-text, so
// browsing "sanderson" isn't diluted by title hits.
export async function searchGoogleBooks(q, opts = {}) {
  const term = opts.author ? `inauthor:${q}` : q;
  const cacheKey = `gbooks:${term.toLowerCase().replace(/\s+/g, ' ').trim()}`;
  const res = await withMetadataCache(
    cacheKey,
    'google',
    async () => {
      const data = await fetchVolumes(`q=${encodeURIComponent(term)}&maxResults=20&printType=books`, { timeout: 4000 });

      return (data.items || [])
        .map((it) => {
          const v = it.volumeInfo || {};
          // Breadcrumbs like "Fiction / Science Fiction / Space Opera" split into
          // leaves; generic roots (Fiction, General, Juvenile) drop here and the
          // canonical vocabulary decides which leaves survive at all.
          const genres = mapGenres(
            [...new Set(
              (v.categories || [])
                .flatMap((c) => c.split('/'))
                .map((s) => s.trim())
                .filter((c) => c && !/^(fiction|general|juvenile)/i.test(c))
            )],
            4
          );
          const thumb = v.imageLinks?.thumbnail?.replace('http://', 'https://') || null;
          const rawIsbn13 = (v.industryIdentifiers || []).find((x) => x.type === 'ISBN_13')?.identifier || null;
          const isbn13 = rawIsbn13 ? String(rawIsbn13).replace(/[^0-9]/g, '') || null : null;
          const authors = (v.authors || []).map((a) => String(a || '').trim()).filter(Boolean);
          return {
            provider: 'google',
            source_id: it.id,
            title: v.title || '',
            author: authors.join(', ') || null,
            authors,
            isbn: isbn13,
            isbn13,
            page_count: v.pageCount || null,
            published_year: parseInt((v.publishedDate || '').slice(0, 4)) || null,
            genres,
            cover_url: thumb,
          };
        })
        .filter((b) => b.title);
    },
    {
      bypassCache: !!opts.bypassCache,
      onlyIfCached: Boolean(opts.onlyIfCached || isGoogleCapped()),
      ttlFor: (items) => (Array.isArray(items) && items.length ? TTL_HIT_MS : TTL_MISS_MS),
    }
  );
  return res || [];
}
