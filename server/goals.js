// Year-scoped personal goals computation: volume goals (books/words/pages/hours)
// with optional half-year or quarterly checkpoints, library series goals,
// custom checklist goals, Goals Achieved archive, and the aggregate InkHearth
// community year counter.
import { db } from './db.js';
import { tzDateParts, tzYear } from './streak.js';
import { eventWords, eventPages, eventHours, WORDS_PER_LISTENING_HOUR } from './wordcount.js';
import { seriesCacheKey, readCachedRostersBatch, computeSeriesLadderCount, getSeriesTotalOverridesMap } from './series-roster.js';
import { bookSeries } from './series.js';

export const VOLUME_METRICS = ['books', 'words', 'pages', 'hours'];
export const BREAKDOWNS = ['none', 'half', 'quarter'];

const countable = (ev) => ev.status === 'finished' || ev.status === 'dnf';
const eventYear = (ev) => (ev.finished_at ? Number(ev.finished_at.slice(0, 4)) : (ev.finished_year ? Number(ev.finished_year) : null));
const eventMonth = (ev) => (ev.finished_at && /^\d{4}-\d{2}/.test(ev.finished_at) ? Number(ev.finished_at.slice(5, 7)) : null);

/**
 * Split an annual target across N equal-ish checkpoints that sum exactly to target.
 * e.g. 24 / 4 → [6, 6, 6, 6]; 10 / 4 → [3, 3, 2, 2].
 */
export function splitTarget(target, breakdown) {
  const n = breakdown === 'quarter' ? 4 : breakdown === 'half' ? 2 : 0;
  if (!n || target <= 0) return [];
  const base = Math.floor(target / n);
  const rem = target % n;
  const out = [];
  for (let i = 0; i < n; i++) {
    out.push({
      index: i + 1,
      label: breakdown === 'quarter' ? `Q${i + 1}` : `H${i + 1}`,
      startMonth: breakdown === 'quarter' ? i * 3 + 1 : i * 6 + 1,
      endMonth: breakdown === 'quarter' ? i * 3 + 3 : i * 6 + 6,
      target: base + (i < rem ? 1 : 0),
    });
  }
  return out;
}

const pctOf = (done, target) => (target > 0 ? Math.max(0, Math.min(100, Math.round((done / target) * 100))) : 0);

function sumMetric(events, books, metric, includeAllFormats = false) {
  // Books goals count finished books only (DNFs earn proportional words/pages/hours).
  if (metric === 'books') return events.filter((ev) => ev.status === 'finished').length;
  if (metric === 'words') return events.reduce((s, ev) => s + eventWords(books.get(ev.book_id), ev).words, 0);
  if (metric === 'pages') {
    return events.reduce((s, ev) => {
      if (!includeAllFormats && ev.format !== 'read') return s;
      return s + eventPages(books.get(ev.book_id), ev);
    }, 0);
  }
  if (metric === 'hours') {
    const raw = events.reduce((s, ev) => {
      const b = books.get(ev.book_id);
      if (ev.format === 'listened') return s + eventHours(b, ev);
      if (!includeAllFormats) return s;
      const w = eventWords(b, ev).words;
      return s + (w / WORDS_PER_LISTENING_HOUR);
    }, 0);
    return Math.round(raw * 10) / 10;
  }
  return 0;
}

/**
 * Sync legacy `prefs.goals` ({ books, words, hours, pages }) into the current
 * year's `goals` rows so PUT /account/prefs stays 100% backward-compatible.
 */
export function syncLegacyPrefsGoals(uid, goalsObj, year = tzYear()) {
  if (!goalsObj || typeof goalsObj !== 'object') return;
  for (const metric of VOLUME_METRICS) {
    if (!(metric in goalsObj)) continue;
    const raw = Number(goalsObj[metric]);
    if (!Number.isFinite(raw)) continue;
    const target = Math.min(1_000_000_000, Math.round(raw));
    const existing = db.prepare("SELECT id FROM goals WHERE user_id=? AND year=? AND kind='volume' AND metric=?")
      .get(uid, year, metric);
    if (target > 0) {
      if (existing) db.prepare('UPDATE goals SET target=? WHERE id=?').run(target, existing.id);
      else db.prepare("INSERT INTO goals (user_id, year, kind, metric, target, breakdown) VALUES (?,?,'volume',?,?,'none')").run(uid, year, metric, target);
    } else if (existing) {
      db.prepare('DELETE FROM goals WHERE id=?').run(existing.id);
    }
  }
}

/**
 * Compute library series summary for a user: every distinct series_name on their
 * shelf, how many books they have in it, how many are finished (ever), and
 * which years they finished books in that series.
 */
function buildSeriesSummary(booksList, events, uid) {
  const finishedBooks = new Set();
  const finishedByYear = new Map(); // book_id -> Set(year)
  for (const ev of events) {
    if (ev.status !== 'finished') continue;
    finishedBooks.add(ev.book_id);
    const y = eventYear(ev);
    if (y) {
      if (!finishedByYear.has(ev.book_id)) finishedByYear.set(ev.book_id, new Set());
      finishedByYear.get(ev.book_id).add(y);
    }
  }
  const map = new Map(); // lower(name) -> summary
  for (const b of booksList) {
    for (const s of bookSeries(b)) {
      const name = s.name;
      const key = name.toLowerCase();
      let entry = map.get(key);
      if (!entry) {
        entry = { series_name: name, total: 0, finished: 0, maxOrder: 0, years: new Set(), bookIds: [], rows: [] };
        map.set(key, entry);
      }
      entry.total += 1;
      entry.bookIds.push(b.id);
      entry.rows.push({ ...b, series_name: name, series_order: s.order });
      const ord = Number(s.order);
      if (Number.isFinite(ord) && ord > entry.maxOrder) entry.maxOrder = Math.floor(ord);
      if (finishedBooks.has(b.id)) entry.finished += 1;
      const ys = finishedByYear.get(b.id);
      if (ys) for (const y of ys) entry.years.add(y);
    }
  }
  // Enrich each series with per-user total_books override (if set) or its
  // cached Hardcover published ladder count — batch-fetched in one query.
  const totalOverrides = uid ? getSeriesTotalOverridesMap(uid) : new Map();
  const cachedByKey = readCachedRostersBatch([...map.values()].map((e) => e.series_name));
  for (const entry of map.values()) {
    const cached = cachedByKey.get(seriesCacheKey(entry.series_name)) || null;
    entry.hcTotal = computeSeriesLadderCount(cached, entry.rows);
    entry.customTotal = totalOverrides.get(entry.series_name.toLowerCase()) ?? null;
    entry.knownTotal = entry.customTotal ?? entry.hcTotal ?? Math.max(entry.total, entry.maxOrder || 0);
    entry.totalSource = entry.customTotal ? 'custom' : (entry.hcTotal ? 'hardcover' : 'shelf');
  }
  return map;
}

/**
 * Enrich a list of goal rows for a specific year with live progress, period
 * checkpoints, and smallest-common-denominator `active_period`.
 */
function enrichYearGoals(goalRows, year, booksMap, allEvents, seriesMap, now) {
  const { year: currentYear, month: currentMonth } = tzDateParts(now);
  const yearEvents = allEvents.filter((ev) => countable(ev) && eventYear(ev) === year);

  return goalRows.map((g) => {
    if (g.kind === 'volume') {
      const includeAll = !!g.include_all_formats && (g.metric === 'pages' || g.metric === 'hours');
      const done = sumMetric(yearEvents, booksMap, g.metric, includeAll);
      const pct = pctOf(done, g.target);
      const met = g.target > 0 && done >= g.target;
      const rawPeriods = splitTarget(g.target, g.breakdown);
      const periods = rawPeriods.map((p) => {
        const pEvents = yearEvents.filter((ev) => {
          const m = eventMonth(ev);
          return m !== null && m >= p.startMonth && m <= p.endMonth;
        });
        const pDone = sumMetric(pEvents, booksMap, g.metric, includeAll);
        let state = 'past';
        if (year > currentYear) state = 'future';
        else if (year === currentYear) {
          if (currentMonth >= p.startMonth && currentMonth <= p.endMonth) state = 'current';
          else if (currentMonth < p.startMonth) state = 'future';
        }
        return {
          ...p,
          done: pDone,
          pct: pctOf(pDone, p.target),
          met: p.target > 0 && pDone >= p.target,
          state,
        };
      });

      // Smallest common denominator for progress display on the Hearth:
      // when broken into quarters/halves for the current year, lead with the
      // active period so hitting Q1/Q2/Q3/Q4 gives a 100% ring 4x a year.
      const currentPeriod = periods.find((p) => p.state === 'current') || null;
      const active_period = currentPeriod
        ? { label: currentPeriod.label, done: currentPeriod.done, target: currentPeriod.target, pct: currentPeriod.pct, met: currentPeriod.met }
        : { label: String(year), done, target: g.target, pct, met };

      return {
        ...g,
        completed: !!g.completed,
        include_all_formats: includeAll,
        done,
        pct,
        met,
        is_completed: met,
        periods,
        active_period,
      };
    }

    if (g.kind === 'series') {
      const s = g.series_name ? seriesMap.get(g.series_name.trim().toLowerCase()) : null;
      const shelfTotal = s?.total || 0;
      const customTotal = s?.customTotal || null;
      const hcTotal = s?.hcTotal || null;
      const manualTarget = g.target && g.target > 0 ? g.target : null;
      const total = manualTarget || customTotal || hcTotal || Math.max(shelfTotal, s?.maxOrder || 0);
      const totalSource = manualTarget ? 'manual' : (customTotal ? 'custom' : (hcTotal ? 'hardcover' : 'shelf'));
      const finished = s?.finished || 0;
      const finishedInYear = s
        ? new Set(allEvents
            .filter((ev) => ev.status === 'finished' && eventYear(ev) === year && s.bookIds.includes(ev.book_id))
            .map((ev) => ev.book_id)).size
        : 0;
      // Only auto-complete when backed by a real total (manual/custom override,
      // Hardcover roster, or >=2 books on shelf — never a 1-book stub).
      const autoCompleted = total > 0 && finished >= total
        && (totalSource !== 'shelf' || shelfTotal >= 2);
      const isCompleted = !!g.completed || autoCompleted;
      return {
        ...g,
        completed: !!g.completed,
        series_total: total,
        series_shelf_total: shelfTotal,
        series_hc_total: hcTotal,
        series_total_source: totalSource,
        series_finished: finished,
        series_finished_in_year: finishedInYear,
        pct: isCompleted ? 100 : pctOf(finished, total),
        auto_completed: autoCompleted,
        is_completed: isCompleted,
      };
    }

    // kind === 'custom'
    return {
      ...g,
      completed: !!g.completed,
      is_completed: !!g.completed,
    };
  });
}

/**
 * Aggregate server-wide InkHearth reading counter for a given year.
 * Strictly anonymous totals (books, words, distinct active readers).
 */
export function communityYearStats(year) {
  const yStr = String(year);
  const rows = db.prepare(`
    SELECT e.user_id, e.format, e.status, e.dnf_percent,
           b.word_count, b.page_count, b.audio_runtime_minutes
    FROM events e
    JOIN books b ON b.id = e.book_id
    WHERE e.status = 'finished'
      AND (substr(e.finished_at, 1, 4) = ? OR (e.finished_at IS NULL AND e.finished_year = ?))
  `).all(yStr, Number(year));
  const readers = new Set();
  let words = 0;
  for (const r of rows) {
    readers.add(r.user_id);
    words += eventWords(r, r).words;
  }
  return {
    year: Number(year),
    books: rows.length,
    words,
    readers: readers.size,
  };
}

/**
 * Full goals payload for a user + selected year (powers #goals and Hearth card).
 */
export function getUserGoalsPayload(uid, requestedYear = null, now = new Date(), preloaded = null) {
  const currentYear = tzYear(now);
  const year = Number.isInteger(Number(requestedYear)) && Number(requestedYear) >= 2000 && Number(requestedYear) <= 2100
    ? Number(requestedYear)
    : currentYear;

  const booksList = preloaded?.booksList ?? db.prepare('SELECT * FROM books WHERE user_id=?').all(uid);
  const booksMap = preloaded?.booksMap ?? new Map(booksList.map((b) => [b.id, b]));
  const allEvents = preloaded?.allEvents ?? db.prepare('SELECT * FROM events WHERE user_id=?').all(uid);
  const allGoals = db.prepare('SELECT * FROM goals WHERE user_id=? ORDER BY year DESC, kind ASC, sort_order ASC, id ASC').all(uid);
  const seriesMap = buildSeriesSummary(booksList, allEvents, uid);

  // Available years: next year (plan ahead!), current year, plus any year with
  // goals or reading history.
  const yearSet = new Set([currentYear + 1, currentYear]);
  for (const g of allGoals) yearSet.add(g.year);
  for (const ev of allEvents) {
    const y = eventYear(ev);
    if (y && y >= 2000 && y <= 2100) yearSet.add(y);
  }
  const years = [...yearSet].sort((a, b) => b - a);

  const yearGoalsRaw = allGoals.filter((g) => g.year === year);
  const goals = enrichYearGoals(yearGoalsRaw, year, booksMap, allEvents, seriesMap, now);

  // Distinct series on the user's shelf that are 100% finished against their
  // real total (custom override → Hardcover ladder → >=2 books on shelf)
  // AND had at least one book finished in `year`.
  const seriesFinishedInYear = [...seriesMap.values()]
    .filter((s) => {
      const target = s.customTotal || s.hcTotal || (s.total >= 2 ? Math.max(s.total, s.maxOrder || 0) : 0);
      return target > 0 && s.finished >= target && s.years.has(year);
    })
    .map((s) => ({ series_name: s.series_name, total: s.knownTotal }))
    .sort((a, b) => a.series_name.localeCompare(b.series_name));

  // Library series picker options (all series on the user's shelf, with real
  // Hardcover total when cached).
  const librarySeries = [...seriesMap.values()]
    .map((s) => ({
      series_name: s.series_name,
      total: s.knownTotal,
      shelf_total: s.total,
      hc_total: s.hcTotal,
      total_source: s.totalSource,
      finished: s.finished,
    }))
    .sort((a, b) => a.series_name.localeCompare(b.series_name));

  // Cross-year "Goals Achieved" archive.
  const achieved = [];
  const goalsByYear = new Map();
  for (const g of allGoals) {
    if (!goalsByYear.has(g.year)) goalsByYear.set(g.year, []);
    goalsByYear.get(g.year).push(g);
  }
  for (const [y, rows] of [...goalsByYear.entries()].sort((a, b) => b[0] - a[0])) {
    const enriched = y === year ? goals : enrichYearGoals(rows, y, booksMap, allEvents, seriesMap, now);
    for (const g of enriched) {
      if (g.kind === 'volume') {
        if (g.met) {
          achieved.push({
            year: y,
            kind: 'volume',
            metric: g.metric,
            label: `${y} ${g.metric[0].toUpperCase() + g.metric.slice(1)} goal`,
            detail: `${g.done} / ${g.target}`,
          });
        }
        for (const p of g.periods || []) {
          if (p.met) {
            achieved.push({
              year: y,
              kind: 'checkpoint',
              metric: g.metric,
              period: p.label,
              label: `${y} ${p.label} ${g.metric[0].toUpperCase() + g.metric.slice(1)}`,
              detail: `${p.done} / ${p.target}`,
            });
          }
        }
      } else if (g.kind === 'series' && g.is_completed) {
        achieved.push({
          year: y,
          kind: 'series',
          label: `Finished ${g.series_name}`,
          detail: g.series_total ? `${g.series_finished}/${g.series_total} books` : 'Completed',
        });
      } else if (g.kind === 'custom' && g.is_completed) {
        achieved.push({
          year: y,
          kind: 'custom',
          label: g.label,
          detail: 'Completed',
        });
      }
    }
  }

  return {
    year,
    current_year: currentYear,
    years,
    goals,
    series_finished_count: seriesFinishedInYear.length,
    series_finished: seriesFinishedInYear,
    library_series: librarySeries,
    community_year: communityYearStats(year),
    achieved,
    has_next_year_goals: allGoals.some((g) => g.year === currentYear + 1),
  };
}
