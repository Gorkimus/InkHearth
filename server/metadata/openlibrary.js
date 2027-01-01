// Open Library: keyless fallback/sharing provider for autofill. Google Books
// anonymous quota is routinely exhausted on shared IPs, so this keeps search alive.
import { fetchJson } from './fetch.js';
import { withMetadataCache, TTL_HIT_MS, TTL_MISS_MS } from './cache.js';

const FIELDS = 'title,author_name,first_publish_year,number_of_pages_median,cover_i,subject,isbn';

function extractIsbn13(isbns) {
  if (!Array.isArray(isbns)) return null;
  for (const raw of isbns) {
    const digits = String(raw || '').replace(/[^0-9]/g, '');
    if (digits.length === 13 && (digits.startsWith('978') || digits.startsWith('979'))) {
      return digits;
    }
  }
  return null;
}

// opts.author targets OL's author field instead of full-text q.
export async function searchOpenLibrary(q, opts = {}) {
  const cleanQ = String(q || '').trim();
  if (!cleanQ) return [];
  const mode = opts.author ? 'author' : 'q';
  const cacheKey = `ol:${mode}:${cleanQ.toLowerCase().replace(/\s+/g, ' ')}`;

  const res = await withMetadataCache(
    cacheKey,
    'openlibrary',
    async () => {
      const url = `https://openlibrary.org/search.json?${mode}=${encodeURIComponent(cleanQ)}&limit=20&fields=${FIELDS}`;
      // OL is slow but reliable (often 3-6s) — the workhorse on this network, so
      // it gets the long leash. Google answers or fails fast either way.
      const data = await fetchJson(url, { headers: { 'User-Agent': 'BookTracker/0.1 (personal)' }, timeout: 10000 });

      return (data.docs || [])
        .map((d) => {
          const authors = (d.author_name || []).map((a) => String(a || '').trim()).filter(Boolean);
          const isbn13 = extractIsbn13(d.isbn);
          return {
            provider: 'openlibrary',
            source_id: d.cover_i ? `ol-cover-${d.cover_i}` : null,
            title: d.title || '',
            author: authors.join(', ') || null,
            authors,
            isbn: isbn13,
            isbn13,
            page_count: d.number_of_pages_median || null,
            published_year: d.first_publish_year || null,
            // Open Library subjects are noisy user tags; keep the short plausible-genre ones.
            genres: [...new Set(
              (d.subject || [])
                .filter((s) => s.length < 28 && !s.includes('('))
            )].slice(0, 4),
            cover_url: d.cover_i ? `https://covers.openlibrary.org/b/id/${d.cover_i}-M.jpg` : null,
          };
        })
        .filter((b) => b.title);
    },
    {
      bypassCache: !!opts.bypassCache,
      onlyIfCached: !!opts.onlyIfCached,
      ttlFor: (items) => (Array.isArray(items) && items.length ? TTL_HIT_MS : TTL_MISS_MS),
    }
  );
  return res || [];
}
