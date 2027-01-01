// Apple Books / iTunes Search API metadata provider (keyless, fast, reliable).
// Queries ebooks for published year, canonical genres, and high-res covers,
// gated by candidateAgreesWithAnchor and cached persistently in SQLite.
import { fetchJson } from './fetch.js';
import { norm } from './hardcover-import.js';
import { candidateAgreesWithAnchor } from './agreement.js';
import { withMetadataCache, ttlForBook, TTL_HIT_MS, TTL_MISS_MS } from './cache.js';

const itunesBase = () => (process.env.ITUNES_API_BASE || 'https://itunes.apple.com').replace(/\/$/, '');

const upscaleArtwork = (url) => {
  if (!url) return null;
  return String(url)
    .replace(/^http:\/\//, 'https://')
    .replace(/\/\d+x\d+bb\./, '/600x600bb.');
};

/**
 * Search Apple Books / iTunes for cover artwork options.
 * Cached persistently in SQLite under provider `'itunes_covers'`.
 * Returns `[{ url, title, author }]` with upscaled `600x600bb` artwork URLs.
 */
export async function searchItunesCovers(query, { bypassCache = false, onlyIfCached = false } = {}) {
  const q = String(query || '').trim();
  if (!q) return [];
  const key = `itunes:covers:${q.toLowerCase().replace(/\s+/g, ' ')}`;

  const res = await withMetadataCache(
    key,
    'itunes_covers',
    async () => {
      const params = new URLSearchParams({
        term: q,
        media: 'ebook',
        country: 'US',
        limit: '10',
      });
      const data = await fetchJson(`${itunesBase()}/search?${params}`, { timeout: 8000 });
      const results = Array.isArray(data?.results) ? data.results : [];
      const seen = new Set();
      const out = [];
      for (const item of results) {
        const url = upscaleArtwork(item.artworkUrl100 || item.artworkUrl60);
        if (!url || seen.has(url)) continue;
        seen.add(url);
        out.push({
          url,
          title: String(item.trackName || '').trim(),
          author: String(item.artistName || '').trim(),
        });
      }
      return out;
    },
    {
      bypassCache,
      onlyIfCached,
      ttlFor: (items) => (Array.isArray(items) && items.length ? TTL_HIT_MS : TTL_MISS_MS),
    }
  );
  return res || [];
}

/**
 * Look up an agreeing Apple Books / iTunes record for a book.
 * Returns `{ title, author, authors, published_year, genres, cover_url }` or null.
 * Throws on network/HTTP failure so callers can report source failure without caching a miss.
 */
export async function lookupItunesBook(title, author, { anchor = null, bypassCache = false, onlyIfCached = false } = {}) {
  if (!title) return null;
  const effAnchor = anchor || { title, author };
  const key = `itunes:${norm(effAnchor.title)}|${norm(effAnchor.author || '')}`;

  return withMetadataCache(
    key,
    'itunes',
    async () => {
      const term = [effAnchor.title, effAnchor.author].filter(Boolean).join(' ');
      const params = new URLSearchParams({ term, media: 'ebook', entity: 'ebook', limit: '8', country: 'US' });
      const data = await fetchJson(`${itunesBase()}/search?${params}`, { timeout: 8000 });
      const results = data?.results || [];
      for (const item of results) {
        const candTitle = String(item.trackName || '').trim();
        const candAuthor = String(item.artistName || '').trim();
        if (!candTitle) continue;
        const ok = candidateAgreesWithAnchor(effAnchor, {
          title: candTitle,
          author: candAuthor,
        });
        if (!ok) continue;
        const yr = parseInt(String(item.releaseDate || '').slice(0, 4), 10);
        const genres = Array.isArray(item.genres)
          ? item.genres.map((g) => String(g || '').trim()).filter(Boolean)
          : (item.primaryGenreName ? [String(item.primaryGenreName).trim()] : []);
        return {
          title: candTitle,
          author: candAuthor || null,
          authors: candAuthor ? [candAuthor] : [],
          published_year: Number.isFinite(yr) ? yr : null,
          genres,
          cover_url: upscaleArtwork(item.artworkUrl100 || item.artworkUrl60),
        };
      }
      return null;
    },
    {
      bypassCache,
      onlyIfCached,
      ttlFor: (val) => ttlForBook(val?.published_year, val !== null),
    }
  );
}
