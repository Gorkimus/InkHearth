// Audible / Audnexus metadata: the keyless catalog search at api.audible.com
// hands back ASINs, and audnex.us turns each ASIN into rich audiobook metadata
// (title, authors, narrators, runtimeLengthMin, image).
//   - searchAudibleCovers: used by the manual cover picker (bounded by a click)
//   - lookupAudibleAudio:  cached, anchor-verified fallback for missing
//                          audio_runtime_minutes and narrator
import { fetchJson } from './fetch.js';
import { norm } from './hardcover-import.js';
import { candidateAgreesWithAnchor } from './agreement.js';
import { withMetadataCache, ttlForBook } from './cache.js';

const audibleBase = () => (process.env.AUDIBLE_API_BASE || 'https://api.audible.com').replace(/\/$/, '');
const audnexusBase = () => (process.env.AUDNEXUS_API_BASE || 'https://api.audnex.us').replace(/\/$/, '');

export async function searchAudibleCovers(title, author, { limit = 6 } = {}) {
  if (!title) return [];
  const params = new URLSearchParams({ title, num_results: '10', products_sort_by: 'Relevance' });
  if (author) params.set('author', author);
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
    }));
}

// Look up canonical audiobook runtime + narrator for a book, verified against
// an anchor ({ title, author, isbn }) and cached persistently in SQLite.
// Returns { audio_runtime_minutes, narrator, asin, published_year } or null.
export async function lookupAudibleAudio(title, author, { anchor = null, bypassCache = false } = {}) {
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

      const settled = await Promise.allSettled(asins.map((asin) =>
        fetchJson(`${audnexusBase()}/books/${encodeURIComponent(asin)}`, { timeout: 8000 })));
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
        const runtime = Number(item.runtimeLengthMin);
        const audio_runtime_minutes = Number.isFinite(runtime) && runtime > 0 ? Math.round(runtime) : null;
        const narrator = (item.narrators || []).map((n) => n.name).filter(Boolean).slice(0, 3).join(', ') || null;
        if (!audio_runtime_minutes && !narrator) continue;
        const yr = parseInt(String(item.releaseDate || '').slice(0, 4), 10);
        const series = [];
        for (const s of [item.seriesPrimary, item.seriesSecondary]) {
          if (s?.name?.trim()) {
            const ord = Number(s.position);
            series.push({ name: s.name.trim(), order: Number.isFinite(ord) ? ord : null });
          }
        }
        const genres = (item.genres || []).map((g) => g?.name).filter(Boolean);
        return {
          audio_runtime_minutes,
          narrator,
          asin: item.asin || null,
          published_year: Number.isFinite(yr) ? yr : null,
          series,
          genres,
          cover_url: item.image ? String(item.image).replace(/^http:\/\//, 'https://') : null,
        };
      }
      return null;
    },
    {
      bypassCache,
      ttlFor: (val) => ttlForBook(val?.published_year, val !== null),
    }
  );
}
