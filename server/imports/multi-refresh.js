// Multi-source single-book metadata re-pull with agreement-first amalgamation,
// conflict detection (for user confirmation), and resilient per-source error
// reporting (one provider failing never aborts the pull — remaining sources
// still merge and the UI surfaces a warning toast naming what failed).
//
// Polls up to 5 sources in parallel:
//   1. Hardcover (primary anchor; skipped when book.hardcover_excluded = 1)
//   2. Google Books
//   3. Open Library
//   4. Audible / Audnexus (audiobook runtime, narrator, series, genres, cover)
//   5. Apple Books / iTunes (published year, genres, high-res cover)
import { db } from '../db.js';
import { searchGoogleBooks } from '../metadata/google-books.js';
import { searchOpenLibrary } from '../metadata/openlibrary.js';
import { lookupAudibleAudio } from '../metadata/audible-search.js';
import { lookupItunesBook } from '../metadata/itunes.js';
import { candidateAgreesWithAnchor } from '../metadata/agreement.js';
import { mapGenres } from '../genres-vocab.js';
import { bookAuthors, hcAuthors, mergeCoAuthors } from '../authors.js';
import { bookSeries, hcAllSeries, dedupeSeries } from '../series.js';
import { ensureSeriesRosterCached } from '../series-roster.js';
import {
  hardcoverBookById, hardcoverLookup, genresFrom, moodsFrom,
} from '../metadata/hardcover-import.js';
import { isFieldLocked } from '../locks.js';

const normIsbn13 = (v) => {
  const d = String(v ?? '').replace(/[^0-9]/g, '');
  return d.length === 13 ? d : null;
};

const normAsin = (v) => {
  const s = String(v ?? '').trim().toUpperCase();
  return /^[A-Z0-9]{10}$/.test(s) ? s : null;
};

const SOURCE_LABELS = {
  hardcover: 'Hardcover',
  google: 'Google Books',
  openlibrary: 'Open Library',
  audnexus: 'Audible / Audnexus',
  itunes: 'Apple Books',
};

const FIELD_META = {
  published_year: { label: 'Published year', kind: 'year' },
  page_count: { label: 'Page count', kind: 'pages' },
  audio_runtime_minutes: { label: 'Audio runtime (min)', kind: 'runtime' },
  narrator: { label: 'Narrator', kind: 'text' },
};

const normStr = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '');

function valuesAgree(kind, a, b) {
  if (a === b) return true;
  if (kind === 'year') return Math.abs(Number(a) - Number(b)) <= 1;
  if (kind === 'pages') {
    const na = Number(a), nb = Number(b);
    return Math.abs(na - nb) <= Math.max(15, Math.round(Math.max(na, nb) * 0.05));
  }
  if (kind === 'runtime') return Math.abs(Number(a) - Number(b)) <= 5;
  if (kind === 'text') return normStr(a) === normStr(b);
  return false;
}

/**
 * Group candidate `{ value, source }` readings into agreement clusters.
 * Returns `{ decision: 'auto', value, sources }` when all sources agree, only
 * one source answered, or a strict majority cluster (≥2 sources) beats smaller
 * outliers; returns `{ decision: 'conflict', options }` when 2+ clusters tie
 * or split with no clear majority.
 */
export function resolveFieldAgreement(kind, readings) {
  const valid = readings.filter((r) => r.value !== null && r.value !== undefined && r.value !== '');
  if (!valid.length) return { decision: 'none' };

  const clusters = [];
  for (const r of valid) {
    const found = clusters.find((c) => valuesAgree(kind, c.value, r.value));
    if (found) {
      if (!found.sources.includes(r.source)) found.sources.push(r.source);
    } else {
      clusters.push({ value: r.value, sources: [r.source] });
    }
  }

  if (clusters.length === 1) {
    return { decision: 'auto', value: clusters[0].value, sources: clusters[0].sources };
  }

  clusters.sort((a, b) => b.sources.length - a.sources.length);
  const top = clusters[0];
  const second = clusters[1];
  // Strict majority agreement: at least 2 sources agree AND strictly beat the runner-up.
  if (top.sources.length >= 2 && top.sources.length > second.sources.length) {
    return { decision: 'auto', value: top.value, sources: top.sources };
  }

  return {
    decision: 'conflict',
    options: clusters.map((c) => ({
      value: c.value,
      sources: c.sources.map((s) => SOURCE_LABELS[s] || s),
    })),
  };
}

async function fetchHardcover(book, bypassCache) {
  const knownId = book.hardcover_id
    ?? (book.source_provider === 'hardcover' ? Number(book.source_id) : null);
  let b = null;
  if (knownId) b = await hardcoverBookById(knownId, { bypassCache });
  if (!b) b = await hardcoverLookup(book.title, book.author, book.isbn13 || null, { bypassCache });
  if (!b) return null;
  const hcAuthorList = hcAuthors(b);
  return {
    raw: b,
    hardcover_id: b.id || null,
    title: b.title || book.title,
    authors: hcAuthorList,
    series: hcAllSeries(b, book.title, bookSeries(book)),
    genres: genresFrom(b),
    moods: moodsFrom(b),
    published_year: b.release_year || null,
    page_count: b.pages || null,
    audio_runtime_minutes: b.audio_seconds ? Math.round(b.audio_seconds / 60) : null,
    cover_url: b.cached_image?.url || null,
    isbn13: normIsbn13(b.isbn13 ?? b.isbn),
  };
}

async function fetchGoogle(book, anchor, bypassCache) {
  const q = `intitle:${anchor.title}${anchor.author ? ` inauthor:${anchor.author}` : ''}`;
  const hits = await searchGoogleBooks(q, { bypassCache });
  const hit = hits.find((h) => candidateAgreesWithAnchor(anchor, h));
  if (!hit) return null;
  return {
    authors: hit.authors || [],
    genres: mapGenres(hit.genres || []),
    published_year: hit.published_year || null,
    page_count: hit.page_count || null,
    cover_url: hit.cover_url || null,
    isbn13: normIsbn13(hit.isbn13 ?? hit.isbn),
  };
}

async function fetchOpenLibrary(book, anchor) {
  const q = [anchor.title, anchor.author].filter(Boolean).join(' ');
  const hits = await searchOpenLibrary(q);
  const hit = hits.find((h) => candidateAgreesWithAnchor(anchor, h));
  if (!hit) return null;
  return {
    authors: hit.authors || [],
    genres: mapGenres(hit.genres || []),
    published_year: hit.published_year || null,
    page_count: hit.page_count || null,
    cover_url: hit.cover_url || null,
    isbn13: normIsbn13(hit.isbn13 ?? hit.isbn),
  };
}

async function fetchAudnexus(book, anchor, bypassCache) {
  const hit = await lookupAudibleAudio(anchor.title, anchor.author, {
    anchor,
    asin: book.asin || undefined,
    bypassCache,
  });
  if (!hit) return null;
  return {
    audio_runtime_minutes: hit.audio_runtime_minutes || null,
    narrator: hit.narrator || null,
    published_year: hit.published_year || null,
    series: dedupeSeries(hit.series || []),
    genres: mapGenres(hit.genres || []),
    cover_url: hit.cover_url || null,
    asin: normAsin(hit.asin),
    isbn13: normIsbn13(hit.isbn13 ?? hit.isbn),
  };
}

async function fetchItunes(book, anchor, bypassCache) {
  const hit = await lookupItunesBook(anchor.title, anchor.author, { anchor, bypassCache });
  if (!hit) return null;
  return {
    authors: hit.authors || [],
    published_year: hit.published_year || null,
    genres: mapGenres(hit.genres || []),
    cover_url: hit.cover_url || null,
  };
}

/**
 * Multi-source single-book re-pull:
 *  - Polls Hardcover (unless excluded), Google Books, Open Library, Audnexus, and Apple Books.
 *  - Records per-source outcomes so failures never abort the pull.
 *  - Auto-applies unanimous/majority-agreed scalar fields + unioned genres/moods/co-authors/series.
 *  - Returns unresolved scalar disagreements in `conflicts` for UI confirmation.
 */
export async function multiRefreshBook(book, { bypassCache = true } = {}) {
  const sources = [];
  const data = {};

  // Step 1: Hardcover first (when not excluded) so secondary sources can anchor
  // on Hardcover's canonical title + author if available.
  if (book.hardcover_excluded) {
    sources.push({ source: 'hardcover', label: SOURCE_LABELS.hardcover, status: 'skipped' });
  } else {
    try {
      const hc = await fetchHardcover(book, bypassCache);
      if (hc) {
        data.hardcover = hc;
        sources.push({ source: 'hardcover', label: SOURCE_LABELS.hardcover, status: 'ok' });
      } else {
        sources.push({ source: 'hardcover', label: SOURCE_LABELS.hardcover, status: 'miss' });
      }
    } catch (err) {
      console.warn(`[multi-refresh] hardcover failed for "${book.title}": ${err.message}`);
      sources.push({ source: 'hardcover', label: SOURCE_LABELS.hardcover, status: 'error', error: err.message });
    }
  }

  const anchor = {
    title: data.hardcover?.title || book.title,
    author: data.hardcover?.authors?.join(', ') || book.author || null,
    isbn: data.hardcover?.isbn13 || book.isbn13 || null,
  };

  // Step 2: Poll all secondary sources in parallel — any failure is isolated.
  const secondaryTasks = [
    ['google', () => fetchGoogle(book, anchor, bypassCache)],
    ['openlibrary', () => fetchOpenLibrary(book, anchor)],
    ['audnexus', () => fetchAudnexus(book, anchor, bypassCache)],
    ['itunes', () => fetchItunes(book, anchor, bypassCache)],
  ];
  const settled = await Promise.allSettled(secondaryTasks.map(([, fn]) => fn()));
  settled.forEach((res, idx) => {
    const key = secondaryTasks[idx][0];
    const label = SOURCE_LABELS[key];
    if (res.status === 'fulfilled') {
      if (res.value) {
        data[key] = res.value;
        sources.push({ source: key, label, status: 'ok' });
      } else {
        sources.push({ source: key, label, status: 'miss' });
      }
    } else {
      const msg = res.reason?.message || 'request failed';
      console.warn(`[multi-refresh] ${key} failed for "${book.title}": ${msg}`);
      sources.push({ source: key, label, status: 'error', error: msg });
    }
  });

  const failed_sources = sources.filter((s) => s.status === 'error');
  const matchedSources = sources.filter((s) => s.status === 'ok');
  if (!matchedSources.length) {
    return {
      matched: false,
      changed: [],
      conflicts: [],
      skipped_locked: [],
      sources,
      failed_sources,
      cover_locked: isFieldLocked(book, 'cover'),
      excluded: !!book.hardcover_excluded,
    };
  }

  const set = {};
  const changed = [];
  const conflicts = [];
  const skippedLocked = new Set();

  // Hardcover ID link
  if (!book.hardcover_id && data.hardcover?.hardcover_id) {
    set.hardcover_id = data.hardcover.hardcover_id;
    changed.push('hardcover_id');
  }

  // Genres: canonical union across all agreeing sources (HC leads).
  const genreOrder = ['hardcover', 'google', 'audnexus', 'itunes', 'openlibrary'];
  const mergedGenres = [...new Set(genreOrder.flatMap((k) => data[k]?.genres || []))].slice(0, 6);
  if (mergedGenres.length && JSON.stringify(mergedGenres) !== (book.genres || '[]')) {
    if (isFieldLocked(book, 'genres')) {
      skippedLocked.add('genres');
    } else {
      set.genres = JSON.stringify(mergedGenres);
      changed.push('genres');
    }
  }
  if (!isFieldLocked(book, 'genres') && sources.find((s) => s.source === 'google')?.status !== 'error') {
    set.genres_synced_at = new Date().toISOString().slice(0, 19).replace('T', ' ');
  }

  // Moods (Hardcover only)
  const moods = data.hardcover?.moods || [];
  if (moods.length && JSON.stringify(moods) !== (book.moods || '[]')) {
    if (isFieldLocked(book, 'moods')) {
      skippedLocked.add('moods');
    } else {
      set.moods = JSON.stringify(moods);
      changed.push('moods');
    }
  }

  // Co-authors: safe superset upgrade (Hardcover primary, else agreeing secondary).
  const candidateAuthors = data.hardcover?.authors?.length
    ? data.hardcover.authors
    : (data.google?.authors?.length
      ? data.google.authors
      : (data.itunes?.authors?.length ? data.itunes.authors : data.openlibrary?.authors || []));
  const upgradedAuthors = mergeCoAuthors(bookAuthors(book), candidateAuthors);
  if (upgradedAuthors) {
    if (isFieldLocked(book, 'authors')) {
      skippedLocked.add('authors');
    } else {
      set.author = upgradedAuthors.join(', ');
      set.authors = JSON.stringify(upgradedAuthors);
      changed.push('authors');
    }
  }

  // Multi-series: Hardcover primary (stay-put guarded), falling back to Audnexus
  // when Hardcover has no series (great for indie/LitRPG audiobooks).
  const curSeries = bookSeries(book);
  const nextSeries = data.hardcover?.series?.length
    ? data.hardcover.series
    : (!curSeries.length && data.audnexus?.series?.length ? data.audnexus.series : curSeries);
  if (nextSeries.length && JSON.stringify(nextSeries) !== JSON.stringify(curSeries)) {
    if (isFieldLocked(book, 'series')) {
      skippedLocked.add('series');
    } else {
      set.series = JSON.stringify(nextSeries);
      set.series_name = nextSeries[0].name;
      set.series_order = nextSeries[0].order ?? null;
      changed.push('series');
    }
  }

  // Cover: single-book re-pull replaces cover unless cover is locked, preferring
  // Hardcover → Apple Books → Audnexus → Google Books → Open Library.
  const coverPriority = ['hardcover', 'itunes', 'audnexus', 'google', 'openlibrary'];
  const bestCover = coverPriority.map((k) => data[k]?.cover_url).find(Boolean) || null;
  if (bestCover && bestCover !== book.cover_url) {
    if (isFieldLocked(book, 'cover')) {
      skippedLocked.add('cover');
    } else {
      set.cover_url = bestCover;
      changed.push('cover_url');
    }
  }

  // Scalar fields with agreement-first resolution & conflict reporting.
  // Order of sources determines tie-breaking display order only.
  // published_year is only auto-overwritten when Hardcover participates;
  // single non-HC sources (Apple Books / Audnexus) report edition release
  // years, so surface a conflict instead of silently clobbering original year.
  const scalarPriority = ['hardcover', 'google', 'openlibrary', 'audnexus', 'itunes'];
  const fillIfEmptyOnly = new Set(['page_count', 'audio_runtime_minutes', 'narrator']);
  for (const [field, meta] of Object.entries(FIELD_META)) {
    const readings = scalarPriority
      .filter((k) => data[k] && data[k][field] !== null && data[k][field] !== undefined && data[k][field] !== '')
      .map((k) => ({ source: k, value: data[k][field] }));
    if (!readings.length) continue;

    const currentVal = book[field] ?? null;
    const isEmpty = currentVal === null || currentVal === '';
    if (isFieldLocked(book, field)) {
      if (isEmpty || readings.some((r) => !valuesAgree(meta.kind, currentVal, r.value))) {
        skippedLocked.add(field);
      }
      continue;
    }
    const res = resolveFieldAgreement(meta.kind, readings);

    if (res.decision === 'auto') {
      const nonHcSingleYear = field === 'published_year' && !isEmpty
        && !res.sources.includes('hardcover') && res.sources.length === 1;
      if (isEmpty || (!fillIfEmptyOnly.has(field) && !nonHcSingleYear)) {
        if (currentVal !== res.value) {
          set[field] = res.value;
          changed.push(field);
        }
      } else if (!valuesAgree(meta.kind, currentVal, res.value)) {
        // Existing value differs meaningfully from the agreeing sources — let
        // the user decide instead of silently overwriting a hand-edited length
        // or original publication year.
        conflicts.push({
          field,
          label: meta.label,
          current: currentVal,
          options: [{ value: res.value, sources: res.sources.map((s) => SOURCE_LABELS[s] || s) }],
        });
      }
    } else if (res.decision === 'conflict') {
      // Only surface a conflict when at least one option differs from current.
      const distinct = res.options.filter((o) => isEmpty || !valuesAgree(meta.kind, currentVal, o.value));
      if (distinct.length) {
        conflicts.push({
          field,
          label: meta.label,
          current: currentVal,
          options: res.options,
        });
      }
    }
  }

  // Persistent identifiers: fill-if-empty when unlocked.
  const isbnPriority = ['hardcover', 'google', 'openlibrary', 'audnexus'];
  const bestIsbn13 = isbnPriority.map((k) => data[k]?.isbn13).find(Boolean) || null;
  if (!book.isbn13 && bestIsbn13) {
    if (isFieldLocked(book, 'isbn13')) {
      skippedLocked.add('isbn13');
    } else {
      set.isbn13 = bestIsbn13;
      changed.push('isbn13');
    }
  }
  const bestAsin = data.audnexus?.asin || null;
  if (!book.asin && bestAsin) {
    if (isFieldLocked(book, 'asin')) {
      skippedLocked.add('asin');
    } else {
      set.asin = bestAsin;
      changed.push('asin');
    }
  }

  if (Object.keys(set).length) {
    const assignments = Object.keys(set).map((c) => `${c}=?`).join(', ');
    db.prepare(`UPDATE books SET ${assignments} WHERE id=?`).run(...Object.values(set), book.id);
  }

  // Warm Hardcover series rosters for every series on the book.
  const afterBook = { ...book, ...set };
  for (const s of bookSeries(afterBook)) {
    await ensureSeriesRosterCached(s.name);
  }

  return {
    matched: true,
    changed,
    conflicts,
    skipped_locked: [...skippedLocked],
    sources,
    failed_sources,
    cover_locked: isFieldLocked(book, 'cover'),
    excluded: !!book.hardcover_excluded,
  };
}
