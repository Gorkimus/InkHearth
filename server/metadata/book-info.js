import { hardcoverBookById as hcBookByIdRaw, hardcoverEnabled, genresFrom, moodsFrom } from './hardcover-import.js';

// Shared "book details" payload for lazy info panels (recommendation cards,
// member profiles): Hardcover description + catalog details, cached 24h
// in-process (bounded LRU, transient errors never cached).
const infoCache = new Map(); // hardcover_id → { at, data }
const INFO_TTL = 24 * 60 * 60 * 1000;
const INFO_CACHE_MAX = 500;

export async function bookInfo(hardcoverId) {
  const id = Number(hardcoverId);
  if (!Number.isInteger(id)) return null;
  const cached = infoCache.get(id);
  if (cached && Date.now() - cached.at < INFO_TTL) return cached.data;
  if (!hardcoverEnabled()) return null;
  let b;
  try {
    b = await hcBookByIdRaw(id);
  } catch (err) {
    console.warn(`[hardcover] book ${id} fetch failed: ${err.message}`);
    return null; // transient error — do not cache
  }
  let data = null;
  if (b) {
    const series = b.book_series?.filter((bs) => bs?.series?.name) || [];
    data = {
      description: b.description || null,
      // The site routes /books/{slug} — numeric ids 404 there.
      slug: b.slug || null,
      genres: genresFrom(b),
      moods: moodsFrom(b),
      page_count: b.pages || null,
      audio_runtime_minutes: b.audio_seconds ? Math.round(b.audio_seconds / 60) : null,
      published_year: b.release_year || null,
      series_name: series[0]?.series.name || null,
      series_order: series[0]?.position ?? null,
    };
  }
  if (infoCache.size >= INFO_CACHE_MAX) infoCache.delete(infoCache.keys().next().value);
  infoCache.set(id, { at: Date.now(), data });
  return data;
}
