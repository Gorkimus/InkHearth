// Audible / Audnexus metadata: the keyless catalog search at api.audible.com
// hands back ASINs, and audnex.us turns each ASIN into rich audiobook metadata
// (title, authors, narrators, runtimeLengthMin, image).
//   - searchAudibleCovers: used by the manual cover picker (bounded by a click)
//   - lookupAudibleAudio:  cached, anchor-verified fallback for missing
//                          audio_runtime_minutes and narrator
import { fetchJson } from './fetch.js';
import { norm } from './hardcover-import.js';
import { seriesOrderVal } from '../series.js';
import { candidateAgreesWithAnchor } from './agreement.js';
import { withMetadataCache, ttlForBook } from './cache.js';

const audibleBase = () => (process.env.AUDIBLE_API_BASE || 'https://api.audible.com').replace(/\/$/, '');
const audnexusBase = () => (process.env.AUDNEXUS_API_BASE || 'https://api.audnex.us').replace(/\/$/, '');

const ASIN_RE = /^[A-Z0-9]{10}$/;

function normalizeAudnexusItem(item, fallbackAsin = null) {
  if (!item) return null;
  const runtime = Number(item.runtimeLengthMin);
  const audio_runtime_minutes = Number.isFinite(runtime) && runtime > 0 ? Math.round(runtime) : null;
  const narrator = (item.narrators || []).map((n) => n.name).filter(Boolean).slice(0, 3).join(', ') || null;
  if (!audio_runtime_minutes && !narrator) return null;
  const yr = parseInt(String(item.releaseDate || '').slice(0, 4), 10);
  const series = [];
  for (const s of [item.seriesPrimary, item.seriesSecondary]) {
    if (s?.name?.trim()) {
      series.push({ name: s.name.trim(), order: seriesOrderVal(s.position) });
    }
  }
  const genres = (item.genres || []).map((g) => g?.name).filter(Boolean);
  const authors = (item.authors || []).map((a) => String(a?.name || '').trim()).filter(Boolean);
  return {
    audio_runtime_minutes,
    narrator,
    asin: item.asin || fallbackAsin || null,
    published_year: Number.isFinite(yr) ? yr : null,
    authors,
    series,
    genres,
    cover_url: item.image ? String(item.image).replace(/^http:\/\//, 'https://') : null,
  };
}

export async function searchAudibleCovers(query, author = '', { limit = 6 } = {}) {
  const q = String(query || '').trim();
  if (!q) return [];
  const a = String(author || '').trim();
  const params = new URLSearchParams({ num_results: '10', products_sort_by: 'Relevance' });
  if (a) {
    params.set('title', q);
    params.set('author', a);
  } else {
    // Single custom search string (e.g. "Way of Kings Sanderson" or plain title):
    // Audible's `keywords` parameter matches across title, author, and narrator.
    params.set('keywords', q);
  }
  const data = await fetchJson(`${audibleBase()}/1.0/catalog/products?${params}`, { timeout: 10000 });
  const asins = (data.products || []).map((p) => p.asin).filter(Boolean).slice(0, limit);
  const settled = await Promise.allSettled(asins.map((asin) =>
    fetchJson(`${audnexusBase()}/books/${encodeURIComponent(asin)}`, { timeout: 10000 })));
  return settled
    .filter((p) => p.status === 'fulfilled' && p.value?.image)
    .map((p) => ({
      url: String(p.value.image).replace(/^http:\/\//, 'https://'),
      title: p.value.title || '',
      narrators: (p.value.narrators || []).map((n) => n.name).filter(Boolean).slice(0, 2).join(', '),
      asin: p.value.asin || null,
    }));
}

// Look up canonical audiobook runtime + narrator for a book, verified against
// an anchor ({ title, author, isbn, asin }) and cached persistently in SQLite.
// If an ASIN is supplied (via `asin` or `anchor.asin`), queries Audnexus
// directly by ASIN first before falling back to title/author catalog search.
// Returns { audio_runtime_minutes, narrator, asin, published_year, authors, series, genres, cover_url } or null.
export async function lookupAudibleAudio(
  title,
  author,
  { anchor = null, asin = null, bypassCache = false, onlyIfCached = false } = {}
) {
  const cleanAsin = String(asin || anchor?.asin || '').trim().toUpperCase();
  if (cleanAsin && ASIN_RE.test(cleanAsin)) {
    const byAsin = await withMetadataCache(
      `audnexus:asin:${cleanAsin}`,
      'audnexus',
      async () => {
        try {
          const item = await fetchJson(`${audnexusBase()}/books/${encodeURIComponent(cleanAsin)}`, { timeout: 8000 });
          return normalizeAudnexusItem(item, cleanAsin);
        } catch (err) {
          // 404 means this ASIN isn't an Audible edition (e.g. Kindle ASIN);
          // cache the miss and let the title/author search take over.
          if (/^HTTP 404\b/.test(String(err?.message))) return null;
          throw err;
        }
      },
      {
        bypassCache,
        onlyIfCached,
        ttlFor: (val) => ttlForBook(val?.published_year, val !== null),
      }
    );
    if (byAsin) return byAsin;
  }

  if (!title) return null;
  const effAnchor = anchor || { title, author };
  const key = `audnexus:${norm(effAnchor.title)}|${norm(effAnchor.author || '')}`;

  return withMetadataCache(
    key,
    'audnexus',
    async () => {
      const params = new URLSearchParams({ title: effAnchor.title, num_results: '8', products_sort_by: 'Relevance' });
      if (effAnchor.author) params.set('author', effAnchor.author);
      const data = await fetchJson(`${audibleBase()}/1.0/catalog/products?${params}`, { timeout: 8000 });
      const asins = (data.products || []).map((p) => p.asin).filter(Boolean).slice(0, 5);
      if (!asins.length) return null;

      const settled = await Promise.allSettled(asins.map((candAsin) =>
        fetchJson(`${audnexusBase()}/books/${encodeURIComponent(candAsin)}`, { timeout: 8000 })));
      const fulfilled = settled.filter((p) => p.status === 'fulfilled').map((p) => p.value).filter(Boolean);
      // If every Audnexus call failed (outage / 429), throw so we do NOT cache a false miss.
      if (!fulfilled.length) throw new Error('Audnexus lookup failed for all candidate ASINs');

      // Prefer English unabridged editions; reject non-English and abridged
      // editions so foreign releases (e.g. Italian Verity) never win over English.
      const ordered = [...fulfilled].sort((a, b) => {
        const aEn = String(a.language || '').toLowerCase() === 'english' ? 0 : 1;
        const bEn = String(b.language || '').toLowerCase() === 'english' ? 0 : 1;
        return aEn - bEn;
      });

      for (const item of ordered) {
        if (String(item.formatType || '').toLowerCase() === 'abridged') continue;
        if (item.language && String(item.language).toLowerCase() !== 'english') continue;
        const candAuthor = (item.authors || []).map((a) => a.name).filter(Boolean).join(', ');
        const ok = candidateAgreesWithAnchor(effAnchor, {
          title: item.title || '',
          author: candAuthor,
          isbn: item.isbn || null,
        });
        if (!ok) continue;
        const parsed = normalizeAudnexusItem(item);
        if (!parsed) continue;
        return parsed;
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
