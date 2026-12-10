// Multi-series helpers: structured JSON array (`books.series`) paired with
// synced primary columns (`books.series_name`, `books.series_order`).
//
// `books.series` is an ordered array of `{ name: string, order: number | null }`
// where index 0 is the primary series (e.g. "The Stormlight Archive #1") and
// any additional entries are parent/umbrella/shared-universe series (e.g.
// "Cosmere #7"). `books.series_name` and `books.series_order` always mirror
// index 0 so legacy queries, TBR collapsing, and compact cards stay 100%
// backward-compatible.

const MAX_SERIES = 15;
const MAX_SERIES_LEN = 160;

export const normSeriesKey = (s) => String(s ?? '').toLowerCase().replace(/[^a-z0-9]+/g, '');

export function seriesOrderVal(v) {
  if (v === '' || v === null || v === undefined) return null;
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0 || n > 10000) return null;
  return Math.round(n * 100) / 100;
}

/**
 * Clean, cap, and case-insensitively deduplicate a list of `{ name, order }`
 * entries. If a duplicate name appears later with a numeric order while the
 * earlier entry had null, the earlier entry inherits that order.
 */
export function dedupeSeries(list) {
  const byKey = new Map();
  const out = [];
  for (const item of list || []) {
    if (!item || typeof item !== 'object') continue;
    const name = String(item.name ?? item.series_name ?? '').trim().slice(0, MAX_SERIES_LEN);
    if (!name) continue;
    const order = seriesOrderVal(item.order ?? item.series_order ?? item.position ?? item.sequence);
    const key = name.toLowerCase();
    const existing = byKey.get(key);
    if (existing) {
      if (existing.order === null && order !== null) existing.order = order;
      continue;
    }
    const entry = { name, order };
    byKey.set(key, entry);
    out.push(entry);
    if (out.length >= MAX_SERIES) break;
  }
  return out;
}

/**
 * Normalize either an explicit `series` array/JSON string or fallback
 * `(series_name, series_order)` fields into:
 *   `{ series: Array<{name, order}>, series_name: string|null, series_order: number|null }`
 */
export function normalizeSeries(seriesInput, nameFallback = null, orderFallback = null) {
  let list = [];
  if (Array.isArray(seriesInput)) {
    list = dedupeSeries(seriesInput);
  } else if (typeof seriesInput === 'string' && seriesInput.trim()) {
    try {
      const parsed = JSON.parse(seriesInput);
      if (Array.isArray(parsed)) list = dedupeSeries(parsed);
    } catch { /* ignore malformed JSON */ }
  }
  if (!list.length && nameFallback && String(nameFallback).trim()) {
    list = dedupeSeries([{ name: String(nameFallback).trim(), order: orderFallback }]);
  }
  return {
    series: list,
    series_name: list[0]?.name || null,
    series_order: list[0]?.order ?? null,
  };
}

/**
 * Read the structured series list from a DB book row, falling back to
 * `[series_name, series_order]` if `row.series` is absent/empty.
 */
export function bookSeries(row) {
  if (!row) return [];
  if (Array.isArray(row.series) && row.series.length) return dedupeSeries(row.series);
  if (typeof row.series === 'string' && row.series.trim()) {
    try {
      const parsed = JSON.parse(row.series);
      if (Array.isArray(parsed) && parsed.length) return dedupeSeries(parsed);
    } catch { /* fallback below */ }
  }
  if (row.series_name && String(row.series_name).trim()) {
    return dedupeSeries([{ name: row.series_name, order: row.series_order }]);
  }
  return [];
}

/**
 * Extract all valid series from an Audiobookshelf `media.metadata` object.
 * ABS stores `metadata.series: [{ id, name, sequence }]` (array) and sometimes
 * a legacy `metadata.seriesName` string ("Series #2").
 */
export function absAllSeries(md) {
  if (!md) return [];
  if (Array.isArray(md.series) && md.series.length) {
    return dedupeSeries(md.series.map((s) => ({
      name: s?.name,
      order: s?.sequence,
    })));
  }
  if (typeof md.seriesName === 'string' && md.seriesName.trim()) {
    return dedupeSeries(md.seriesName.split(',').map((chunk) => {
      const m = /^(.+?)\s*#\s*(\d+(?:\.\d+)?)\s*$/.exec(chunk.trim());
      return m ? { name: m[1].trim(), order: m[2] } : { name: chunk.trim(), order: null };
    }));
  }
  return [];
}

/**
 * Extract all valid series from a Hardcover book record (`book_series`),
 * filtering out self-named position-1 junk sub-arcs ("Iron Gold" #1 alongside
 * "Red Rising Saga" #4) and ordering the best primary series first while
 * keeping genuine secondary/umbrella series (e.g. "Cosmere #7").
 *
 * When `currentList` (existing shelf series) is provided, the user's primary
 * series stays first (stay-put guard) so re-pulls never displace a hand-filed
 * series onto a duplicate HC row.
 */
export function hcAllSeries(hcBook, absTitle = '', currentList = []) {
  let rows = (hcBook?.book_series || []).filter((r) => r?.series?.name?.trim());
  const cur = dedupeSeries(currentList);
  if (!rows.length) return cur;

  if (rows.length > 1) {
    const titleKey = normSeriesKey(hcBook.title || absTitle);
    const selfNamed = rows.filter((r) =>
      normSeriesKey(r.series.name) === titleKey && seriesOrderVal(r.position) === 1);
    if (selfNamed.length && rows.length > selfNamed.length) {
      rows = rows.filter((r) => !selfNamed.includes(r));
    }
  }

  const hcList = dedupeSeries(rows.map((r) => ({
    name: r.series.name,
    order: r.position,
  })));
  if (!hcList.length) return cur;

  // Order HC candidates: title-mentioned series first, then lowest position.
  const nt = normSeriesKey(absTitle || hcBook.title);
  const inTitle = hcList.find((s) => nt && nt.includes(normSeriesKey(s.name)));
  const orderedHc = [
    ...(inTitle ? [inTitle] : []),
    ...hcList
      .filter((s) => s !== inTitle)
      .sort((a, b) => (a.order ?? 1e9) - (b.order ?? 1e9)),
  ];

  // Stay-put guard when the book already has a filed primary series.
  if (cur.length) {
    const primary = cur[0];
    const primaryKey = normSeriesKey(primary.name);
    const matchInHc = orderedHc.find((s) => normSeriesKey(s.name) === primaryKey);
    if (matchInHc) {
      // HC agrees with our primary: keep it first with HC's canonical order,
      // then append any remaining local + HC secondary series (skipping near-dup
      // variants whose normalized name contains or is contained by primary).
      const merged = [
        { name: matchInHc.name, order: matchInHc.order ?? primary.order },
        ...cur.slice(1),
        ...orderedHc.filter((s) => s !== matchInHc),
      ];
      return dedupeSeries(merged);
    }
    if (primary.order != null) {
      // Completely-titled local primary that HC doesn't name identically:
      // keep local series intact and only append HC series that are clearly
      // distinct (not a substring-renamed duplicate like "Malazan Empire: Path
      // to Ascendancy" vs "Path to Ascendancy").
      const extras = orderedHc.filter((s) => {
        const k = normSeriesKey(s.name);
        return k && !k.includes(primaryKey) && !primaryKey.includes(k);
      });
      return dedupeSeries([...cur, ...extras]);
    }
  }

  return orderedHc;
}
