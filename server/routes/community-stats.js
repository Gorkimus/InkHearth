import { Router } from 'express';
import { db, currentUserId } from '../db.js';
import { config } from '../config.js';
import { eventWords, eventPages, eventHours } from '../wordcount.js';
import { parseJsonArr } from '../jsonarr.js';
import { bookAuthors } from '../authors.js';
import { bookSeries } from '../series.js';
import { titleKeys } from '../works.js';
import { tzDateParts, tzMonthKey } from '../streak.js';
import { tasteMatch, buildShelfIndex, matchOnShelf } from './compare.js';

const r = Router();

const SCORE = { S: 5, A: 4, B: 3, C: 2, D: 1 };
const TIER_OF = [null, 'D', 'C', 'B', 'A', 'S'];
const MIN_BOOK_RATINGS = 3;
const LOTR_WORDS = 455125;
const AVG_NOVEL_WORDS = 90000;

const round1 = (n) => Math.round(n * 10) / 10;
const round2 = (n) => Math.round(n * 100) / 100;
const tierOfScore = (score) => (score == null ? null : (TIER_OF[Math.max(1, Math.min(5, Math.round(score)))] || 'D'));
const emptyTiers = () => ({ S: 0, A: 0, B: 0, C: 0, D: 0 });
const eventYear = (ev) => (ev.finished_at ? ev.finished_at.slice(0, 4) : (ev.finished_year ? String(ev.finished_year) : null));
const countable = (ev) => ev.status === 'finished' || ev.status === 'dnf';

// Match server/streak.js tz-day keying so streaks agree everywhere.
const dayKeyFmt = new Intl.DateTimeFormat('en-CA', { timeZone: config.tz });
const toDayKey = (ts) => {
  try {
    return dayKeyFmt.format(new Date(String(ts).replace(' ', 'T') + 'Z'));
  } catch {
    return null;
  }
};
const shiftDayKey = (key, days) => new Date(new Date(key + 'T12:00:00Z').getTime() + days * 86400000)
  .toISOString().slice(0, 10);

function computeStreakFromDays(daysSet, todayKey, yesterdayKey) {
  if (!daysSet || !daysSet.size) return { current: 0, best: 0 };
  let current = 0;
  const anchor = daysSet.has(todayKey) ? todayKey : (daysSet.has(yesterdayKey) ? yesterdayKey : null);
  if (anchor) {
    for (let k = anchor; daysSet.has(k); k = shiftDayKey(k, -1)) current += 1;
  }
  let best = 0;
  let run = 0;
  let prev = null;
  for (const d of [...daysSet].sort()) {
    run = prev && (new Date(d) - new Date(prev) === 86400000) ? run + 1 : 1;
    if (run > best) best = run;
    prev = d;
  }
  return { current, best };
}

function monthLabel(key) {
  const [y, m] = key.split('-').map(Number);
  const d = new Date(Date.UTC(y, m - 1, 15));
  return {
    label: d.toLocaleString('en', { month: 'short', timeZone: 'UTC' }),
    full: `${d.toLocaleString('en', { month: 'short', timeZone: 'UTC' })} ${y}`,
  };
}

function pickBestValue(values, viewerValue) {
  const counts = new Map();
  let first = null;
  for (const v of values) {
    if (!v) continue;
    if (first === null) first = v;
    counts.set(v, (counts.get(v) || 0) + 1);
  }
  if (!counts.size) return null;
  let best = first;
  let bestCount = -1;
  for (const [val, count] of counts) {
    if (count > bestCount || (count === bestCount && val === viewerValue)) {
      best = val;
      bestCount = count;
    }
  }
  return best;
}

function readCircleIds(userRow) {
  try {
    const prefs = JSON.parse(userRow?.prefs || '{}');
    return Array.isArray(prefs.circle)
      ? [...new Set(prefs.circle.map(Number).filter((n) => Number.isInteger(n) && n > 0))]
      : [];
  } catch {
    return [];
  }
}

// Group all books across the instance into canonical works via Union-Find
// over work_id, hardcover_id, and titleKeys() so copies with/without HC IDs merge.
function clusterWorks(books, viewerId, usersById, latestEventByBook) {
  const n = books.length;
  const parent = new Int32Array(n);
  for (let i = 0; i < n; i++) parent[i] = i;
  const find = (x) => {
    while (parent[x] !== x) {
      parent[x] = parent[parent[x]];
      x = parent[x];
    }
    return x;
  };
  const union = (a, b) => {
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) parent[ra] = rb;
  };

  const firstByKey = new Map();
  const bind = (key, idx) => {
    if (!key) return;
    const prev = firstByKey.get(key);
    if (prev === undefined) firstByKey.set(key, idx);
    else union(prev, idx);
  };

  for (let i = 0; i < n; i++) {
    const b = books[i];
    if (b.work_id) bind('w:' + b.work_id, i);
    if (b.hardcover_id != null && b.hardcover_id !== '') bind('hc:' + b.hardcover_id, i);
    for (const tk of titleKeys(b.title, b.author)) bind(tk, i);
  }

  const groups = new Map();
  for (let i = 0; i < n; i++) {
    const root = find(i);
    if (!groups.has(root)) groups.set(root, []);
    groups.get(root).push(books[i]);
  }

  const workByBookId = new Map();
  const worksByKey = new Map();

  for (const copies of groups.values()) {
    const viewerCopy = copies.find((b) => b.user_id === viewerId) || null;
    const hardcover_id = copies.find((b) => b.hardcover_id != null && b.hardcover_id !== '')?.hardcover_id ?? null;
    const title = pickBestValue(copies.map((b) => (b.title || '').trim()), viewerCopy?.title?.trim()) || copies[0].title;
    const author = pickBestValue(copies.map((b) => (b.author || '').trim()), viewerCopy?.author?.trim());
    const cover_url = pickBestValue(copies.map((b) => (b.cover_url || '').trim()), viewerCopy?.cover_url?.trim());
    const series_name = pickBestValue(
      copies.map((b) => {
        const s = bookSeries(b);
        return s[0]?.name || (b.series_name || '').trim() || null;
      }),
      viewerCopy ? (bookSeries(viewerCopy)[0]?.name || viewerCopy.series_name || null) : null,
    );
    const work_key = hardcover_id != null
      ? `hc:${hardcover_id}`
      : (titleKeys(title, author)[0] || `w:${copies[0].id}`);

    // Pick a public sample copy (preferring one with a finished/rated event)
    // so viewers who don't own the book can open the member preview modal.
    let sample_copy = null;
    for (const c of copies) {
      const u = usersById.get(c.user_id);
      if (!u || !u.profile_public) continue;
      const ev = latestEventByBook.get(c.id) || null;
      const candidate = {
        member_id: u.id,
        member_name: u.name,
        book_id: c.id,
        rating: ev?.rating || null,
        format: ev?.format || null,
        finished: ev?.finished_at || (ev?.finished_year ? String(ev.finished_year) : null),
        _score: ev ? (ev.status === 'finished' ? 2 : 1) + (ev.rating ? 2 : 0) : 0,
      };
      if (!sample_copy || candidate._score > sample_copy._score) {
        sample_copy = candidate;
      }
    }
    if (sample_copy) delete sample_copy._score;

    const meta = {
      work_key,
      title,
      author: author || null,
      cover_url: cover_url || null,
      hardcover_id: hardcover_id != null ? Number(hardcover_id) : null,
      series_name: series_name || null,
      viewer_book_id: viewerCopy?.id || null,
      sample_copy,
    };
    worksByKey.set(work_key, meta);
    for (const c of copies) workByBookId.set(c.id, meta);
  }

  return { workByBookId, worksByKey };
}

r.get('/stats/community', (req, res) => {
  const uid = currentUserId();
  const rawYear = String(req.query.year || 'all').trim();
  const year = /^\d{4}$/.test(rawYear) ? rawYear : 'all';
  const scope = req.query.scope === 'circle' ? 'circle' : 'all';

  // Five single-shot queries — no N+1 loops anywhere.
  const users = db.prepare('SELECT id, name, profile_public, share_compare, prefs FROM users').all();
  const books = db.prepare(
    'SELECT id, user_id, title, author, authors, narrator, series_name, series_order, series, page_count, word_count, audio_runtime_minutes, genres, moods, cover_url, hardcover_id, work_id FROM books'
  ).all();
  const events = db.prepare(
    'SELECT id, user_id, book_id, format, status, rating, narration_rating, dnf_percent, started_at, finished_at, finished_year, created_at, progress_at FROM events'
  ).all();
  const tbrRows = db.prepare("SELECT user_id, book_id FROM tbr WHERE status='queued'").all();
  const readingDayRows = db.prepare('SELECT user_id, day FROM reading_days').all();

  const usersById = new Map(users.map((u) => [u.id, u]));
  const booksById = new Map(books.map((b) => [b.id, b]));

  const viewer = usersById.get(uid);
  const circleIds = readCircleIds(viewer).filter((id) => id !== uid && usersById.has(id));
  const scopedUserIds = scope === 'circle'
    ? new Set([uid, ...circleIds])
    : new Set(users.map((u) => u.id));
  const publicMemberCount = [...scopedUserIds].filter((id) => usersById.get(id)?.profile_public === 1).length;

  // Latest event per book for sample_copy metadata (prefers latest rated finish).
  const latestEventByBook = new Map();
  for (const ev of events) {
    const prev = latestEventByBook.get(ev.book_id);
    if (!prev || ev.id > prev.id) {
      latestEventByBook.set(ev.book_id, ev);
    }
  }

  const { workByBookId, worksByKey } = clusterWorks(books, uid, usersById, latestEventByBook);

  // Available years across all countable events in scope (independent of year filter).
  const availableYearsSet = new Set();
  for (const ev of events) {
    if (!scopedUserIds.has(ev.user_id) || !countable(ev)) continue;
    const yk = eventYear(ev);
    if (yk && /^\d{4}$/.test(yk)) availableYearsSet.add(yk);
  }
  const available_years = [...availableYearsSet].sort((a, b) => b.localeCompare(a));

  const minRaterBooks = year === 'all' ? 5 : 3;

  // All-time global rating mean per user (latest rated event per work) for tasteMatch calibration.
  const allTimeWorkRatings = new Map(); // user_id -> Map<work_key, { evId, score }>
  for (const ev of events) {
    if (!scopedUserIds.has(ev.user_id) || !ev.rating) continue;
    const work = workByBookId.get(ev.book_id);
    if (!work) continue;
    if (!allTimeWorkRatings.has(ev.user_id)) allTimeWorkRatings.set(ev.user_id, new Map());
    const uMap = allTimeWorkRatings.get(ev.user_id);
    const prev = uMap.get(work.work_key);
    if (!prev || ev.id > prev.evId) {
      uMap.set(work.work_key, { evId: ev.id, score: SCORE[ev.rating] });
    }
  }
  const globalMeanByUser = new Map();
  for (const [uId, uMap] of allTimeWorkRatings) {
    if (!uMap.size) continue;
    let sum = 0;
    for (const v of uMap.values()) sum += v.score;
    globalMeanByUser.set(uId, sum / uMap.size);
  }

  // Filter countable events by scope + year.
  const filteredEvents = events.filter((ev) => {
    if (!scopedUserIds.has(ev.user_id) || !countable(ev)) return false;
    if (year !== 'all' && eventYear(ev) !== year) return false;
    return true;
  });

  // Aggregators
  const totals = {
    books_finished: 0,
    dnfs: 0,
    words: 0,
    pages: 0,
    hours: 0,
    unique_works: 0,
    active_readers: 0,
    scale_note: null,
  };
  const formats = {
    read: { books: 0, words: 0, pages: 0, pct: 0 },
    listened: { books: 0, words: 0, hours: 0, pct: 0 },
  };
  const activeReadersSet = new Set();
  const uniqueWorksSet = new Set();
  const monthAgg = new Map();
  const userMonthAgg = new Map(); // `${uid}|${mk}` -> { user_id, month_key, words, books }

  // Work-level stats
  const workStats = new Map();
  const ensureWork = (work) => {
    let w = workStats.get(work.work_key);
    if (!w) {
      w = {
        meta: work,
        finishers: new Set(),
        finishEvents: 0,
        dnfers: new Set(),
        dnfPercents: new Map(), // user_id -> latest percent (number | null)
        userRatings: new Map(), // user_id -> { evId, rating, score }
      };
      workStats.set(work.work_key, w);
    }
    return w;
  };

  // Author, series, genre, mood, narrator aggregators
  const authorAgg = new Map();
  const seriesAgg = new Map();
  const genreAgg = new Map();
  const moodAgg = new Map();
  const narratorAgg = new Map();

  // Per-user superlative aggregators
  const userStats = new Map();
  const ensureUserStat = (uId) => {
    let s = userStats.get(uId);
    if (!s) {
      s = {
        readWords: 0,
        readPages: 0,
        readBooks: 0,
        listenHours: 0,
        listenWords: 0,
        listenBooks: 0,
        finishEvents: 0,
        finishedWorks: new Set(),
      };
      userStats.set(uId, s);
    }
    return s;
  };
  let longestBook = null;

  for (const ev of filteredEvents) {
    const b = booksById.get(ev.book_id);
    if (!b) continue;
    const work = workByBookId.get(ev.book_id);
    if (!work) continue;
    const ws = ensureWork(work);
    const wInfo = eventWords(b, ev);
    const p = eventPages(b, ev);
    const h = eventHours(b, ev);
    const us = ensureUserStat(ev.user_id);

    totals.words += wInfo.words;
    totals.pages += p;
    totals.hours += h;
    activeReadersSet.add(ev.user_id);
    uniqueWorksSet.add(work.work_key);

    if (ev.status === 'finished') {
      totals.books_finished += 1;
      ws.finishers.add(ev.user_id);
      ws.finishEvents += 1;
      us.finishEvents += 1;
      us.finishedWorks.add(work.work_key);
      if (wInfo.words > 0) {
        const u = usersById.get(ev.user_id);
        if (u?.profile_public === 1 && (!longestBook || wInfo.words > longestBook.words)) {
          longestBook = {
            title: work.title,
            author: work.author,
            cover_url: work.cover_url,
            words: wInfo.words,
            pages: p,
            hours: round1(h),
            format: ev.format,
            user_id: u.id,
            user_name: u.name,
            viewer_book_id: work.viewer_book_id,
            sample_copy: work.sample_copy,
          };
        }
      }
    } else if (ev.status === 'dnf') {
      totals.dnfs += 1;
      ws.dnfers.add(ev.user_id);
      if (ev.dnf_percent != null && Number.isFinite(Number(ev.dnf_percent))) {
        ws.dnfPercents.set(ev.user_id, Math.max(0, Math.min(100, Number(ev.dnf_percent))));
      }
    }

    if (ev.rating) {
      const prev = ws.userRatings.get(ev.user_id);
      if (!prev || ev.id > prev.evId) {
        ws.userRatings.set(ev.user_id, { evId: ev.id, rating: ev.rating, score: SCORE[ev.rating] });
      }
    }

    if (ev.format === 'listened') {
      formats.listened.books += 1;
      formats.listened.words += wInfo.words;
      formats.listened.hours += h;
      us.listenBooks += 1;
      us.listenWords += wInfo.words;
      us.listenHours += h;
    } else {
      formats.read.books += 1;
      formats.read.words += wInfo.words;
      formats.read.pages += p;
      us.readBooks += 1;
      us.readWords += wInfo.words;
      us.readPages += p;
    }

    const mk = ev.finished_at && /^\d{4}-\d{2}/.test(ev.finished_at) ? ev.finished_at.slice(0, 7) : null;
    if (mk) {
      const m = monthAgg.get(mk) || { key: mk, words: 0, books: 0 };
      m.words += wInfo.words;
      m.books += 1;
      monthAgg.set(mk, m);

      const umKey = `${ev.user_id}|${mk}`;
      const um = userMonthAgg.get(umKey) || { user_id: ev.user_id, month_key: mk, words: 0, books: 0 };
      um.words += wInfo.words;
      um.books += 1;
      userMonthAgg.set(umKey, um);
    }

    // Authors
    const authors = bookAuthors(b);
    for (const rawAuthor of (authors.length ? authors : [])) {
      const name = rawAuthor.trim();
      if (!name) continue;
      const aKey = name.toLowerCase();
      let a = authorAgg.get(aKey);
      if (!a) {
        a = {
          names: new Map(),
          words: 0,
          books: 0,
          readers: new Set(),
          publicReaders: new Set(),
          covers: new Set(),
          ratingSum: 0,
          ratingCount: 0,
        };
        authorAgg.set(aKey, a);
      }
      a.names.set(name, (a.names.get(name) || 0) + 1);
      a.words += wInfo.words;
      a.books += 1;
      if (ev.status === 'finished') {
        a.readers.add(ev.user_id);
        if (usersById.get(ev.user_id)?.profile_public === 1) a.publicReaders.add(ev.user_id);
      }
      if (work.cover_url && a.covers.size < 3) a.covers.add(work.cover_url);
      if (ev.rating) {
        a.ratingSum += SCORE[ev.rating];
        a.ratingCount += 1;
      }
    }

    // Series
    for (const s of bookSeries(b)) {
      const sKey = s.name.toLowerCase();
      let sa = seriesAgg.get(sKey);
      if (!sa) {
        sa = {
          names: new Map(),
          books: 0,
          readers: new Set(),
          covers: new Set(),
          ratingSum: 0,
          ratingCount: 0,
        };
        seriesAgg.set(sKey, sa);
      }
      sa.names.set(s.name, (sa.names.get(s.name) || 0) + 1);
      if (ev.status === 'finished') {
        sa.books += 1;
        sa.readers.add(ev.user_id);
      }
      if (work.cover_url && sa.covers.size < 4) sa.covers.add(work.cover_url);
      if (ev.rating) {
        sa.ratingSum += SCORE[ev.rating];
        sa.ratingCount += 1;
      }
    }

    // Genres
    for (const g of parseJsonArr(b.genres)) {
      const ge = genreAgg.get(g) || { genre: g, books: 0, words: 0 };
      ge.books += 1;
      ge.words += wInfo.words;
      genreAgg.set(g, ge);
    }

    // Moods
    for (const m of parseJsonArr(b.moods)) {
      const me = moodAgg.get(m) || { mood: m, books: 0, words: 0 };
      me.books += 1;
      me.words += wInfo.words;
      moodAgg.set(m, me);
    }

    // Narrators
    if (ev.format === 'listened' && b.narrator && String(b.narrator).trim()) {
      const nName = String(b.narrator).trim();
      const nKey = nName.toLowerCase();
      let na = narratorAgg.get(nKey);
      if (!na) {
        na = { name: nName, books: 0, hours: 0, listeners: new Set(), ratingSum: 0, rated: 0 };
        narratorAgg.set(nKey, na);
      }
      na.books += 1;
      na.hours += h;
      na.listeners.add(ev.user_id);
      if (ev.narration_rating) {
        na.ratingSum += SCORE[ev.narration_rating];
        na.rated += 1;
      }
    }
  }

  totals.words = Math.round(totals.words);
  totals.pages = Math.round(totals.pages);
  totals.hours = round1(totals.hours);
  totals.unique_works = uniqueWorksSet.size;
  totals.active_readers = activeReadersSet.size;
  if (totals.words >= LOTR_WORDS) {
    totals.scale_note = `≈ ${(totals.words / LOTR_WORDS).toFixed(1)}× The Lord of the Rings`;
  } else if (totals.words >= AVG_NOVEL_WORDS) {
    totals.scale_note = `≈ ${(totals.words / AVG_NOVEL_WORDS).toFixed(1)}× average novels`;
  }

  formats.read.words = Math.round(formats.read.words);
  formats.read.pages = Math.round(formats.read.pages);
  formats.listened.words = Math.round(formats.listened.words);
  formats.listened.hours = round1(formats.listened.hours);
  const totalFormatWords = formats.read.words + formats.listened.words;
  if (totalFormatWords > 0) {
    formats.read.pct = Math.round((formats.read.words / totalFormatWords) * 100);
    formats.listened.pct = 100 - formats.read.pct;
  }

  // Monthly pulse
  const nowParts = tzDateParts(new Date());
  const pulseKeys = [];
  if (year !== 'all') {
    for (let m = 1; m <= 12; m++) pulseKeys.push(`${year}-${String(m).padStart(2, '0')}`);
  } else {
    const endKey = tzMonthKey(new Date());
    const [endY, endM] = endKey.split('-').map(Number);
    for (let i = 11; i >= 0; i--) {
      let y = endY;
      let m = endM - i;
      while (m <= 0) { m += 12; y -= 1; }
      pulseKeys.push(`${y}-${String(m).padStart(2, '0')}`);
    }
  }
  const pulseMonths = pulseKeys.map((key) => {
    const agg = monthAgg.get(key);
    const { label, full } = monthLabel(key);
    return { key, label, full, words: Math.round(agg?.words || 0), books: agg?.books || 0 };
  });
  let busiest_month = null;
  for (const m of monthAgg.values()) {
    if (m.words <= 0) continue;
    if (!busiest_month || m.words > busiest_month.words) {
      busiest_month = { key: m.key, full: monthLabel(m.key).full, words: Math.round(m.words), books: m.books };
    }
  }

  // Summarize works + collect per-user ratings in timeframe for rater spectrum & chemistry.
  const workSummaries = [];
  const tfRatingsByUser = new Map(); // user_id -> Map<work_key, score>
  let allRatingSum = 0;
  let allRatingCount = 0;

  for (const ws of workStats.values()) {
    const tier_counts = emptyTiers();
    const scores = [];
    const publicReaders = [];

    for (const [uId, rInfo] of ws.userRatings) {
      tier_counts[rInfo.rating] += 1;
      scores.push(rInfo.score);
      allRatingSum += rInfo.score;
      allRatingCount += 1;
      if (!tfRatingsByUser.has(uId)) tfRatingsByUser.set(uId, new Map());
      tfRatingsByUser.get(uId).set(ws.meta.work_key, rInfo.score);
    }

    for (const uId of ws.finishers) {
      const u = usersById.get(uId);
      if (!u || !u.profile_public) continue;
      publicReaders.push({
        id: u.id,
        name: u.name,
        rating: ws.userRatings.get(uId)?.rating || null,
      });
    }
    publicReaders.sort((a, b) => ((SCORE[b.rating] || 0) - (SCORE[a.rating] || 0)) || a.name.localeCompare(b.name));

    const rating_count = scores.length;
    const rawAvg = rating_count ? scores.reduce((s, v) => s + v, 0) / rating_count : 0;
    const avg_score = rating_count ? round2(rawAvg) : null;
    const variance = rating_count
      ? scores.reduce((s, v) => s + (v - rawAvg) ** 2, 0) / rating_count
      : 0;
    const stddev = rating_count ? round2(Math.sqrt(variance)) : 0;

    // DNF users who did NOT finish this work in the timeframe.
    const dnfOnlyUsers = [...ws.dnfers].filter((uId) => !ws.finishers.has(uId));
    const dnfPcts = dnfOnlyUsers
      .map((uId) => ws.dnfPercents.get(uId))
      .filter((v) => v != null && Number.isFinite(v));
    const avg_percent = dnfPcts.length
      ? Math.round(dnfPcts.reduce((a, b) => a + b, 0) / dnfPcts.length)
      : null;

    workSummaries.push({
      ...ws.meta,
      readers_count: ws.finishers.size,
      finish_events: ws.finishEvents,
      avg_score,
      avg_tier: tierOfScore(avg_score),
      stddev,
      rating_count,
      tier_counts,
      readers: publicReaders,
      dnf_count: dnfOnlyUsers.length,
      avg_percent,
    });
  }

  const stripForRank = (w) => ({
    work_key: w.work_key,
    title: w.title,
    author: w.author,
    cover_url: w.cover_url,
    hardcover_id: w.hardcover_id,
    series_name: w.series_name,
    readers_count: w.readers_count,
    finish_events: w.finish_events,
    avg_score: w.avg_score,
    avg_tier: w.avg_tier,
    rating_count: w.rating_count,
    tier_counts: w.tier_counts,
    readers: w.readers,
    viewer_book_id: w.viewer_book_id,
    sample_copy: w.sample_copy,
  });

  const most_read = workSummaries
    .filter((w) => w.readers_count >= 1)
    .sort((a, b) => (b.readers_count - a.readers_count) || (b.finish_events - a.finish_events) || (b.rating_count - a.rating_count) || a.title.localeCompare(b.title))
    .slice(0, 10)
    .map(stripForRank);

  const qualifiedWorks = workSummaries.filter((w) => w.rating_count >= MIN_BOOK_RATINGS);

  const highest_ranked = [...qualifiedWorks]
    .sort((a, b) => (b.avg_score - a.avg_score) || (b.rating_count - a.rating_count) || a.title.localeCompare(b.title))
    .slice(0, 10)
    .map(stripForRank);

  const most_divisive = qualifiedWorks
    .filter((w) => w.stddev > 0)
    .sort((a, b) => (b.stddev - a.stddev) || (b.rating_count - a.rating_count) || a.title.localeCompare(b.title))
    .slice(0, 8)
    .map((w) => ({ ...stripForRank(w), stddev: w.stddev }));

  const scatter_works = [...qualifiedWorks]
    .sort((a, b) => (b.rating_count - a.rating_count) || (b.stddev - a.stddev) || a.title.localeCompare(b.title))
    .slice(0, 60)
    .map((w) => ({
      work_key: w.work_key,
      title: w.title,
      author: w.author,
      cover_url: w.cover_url,
      hardcover_id: w.hardcover_id,
      avg_score: w.avg_score,
      avg_tier: w.avg_tier,
      stddev: w.stddev,
      rating_count: w.rating_count,
      tier_counts: w.tier_counts,
      viewer_book_id: w.viewer_book_id,
      sample_copy: w.sample_copy,
    }));

  // Rater spectrum
  const hearthAvgScore = allRatingCount ? round2(allRatingSum / allRatingCount) : null;
  const raters = [];
  for (const [uId, rMap] of tfRatingsByUser) {
    const u = usersById.get(uId);
    if (!u || !u.profile_public) continue;
    if (rMap.size < minRaterBooks) continue;
    let sum = 0;
    for (const s of rMap.values()) sum += s;
    const score = round2(sum / rMap.size);
    raters.push({ id: u.id, name: u.name, score, tier: tierOfScore(score), rated: rMap.size });
  }
  raters.sort((a, b) => (a.score - b.score) || a.name.localeCompare(b.name));
  const rater_spectrum = {
    hearth_avg: hearthAvgScore,
    hearth_tier: tierOfScore(hearthAvgScore),
    min_rated: minRaterBooks,
    raters,
    hardest: raters[0] || null,
    easiest: raters.length >= 2 ? raters[raters.length - 1] : null,
  };

  // Top authors
  const pickTopName = (map) => {
    let best = '';
    let bestC = -1;
    for (const [name, c] of map) {
      if (c > bestC) { best = name; bestC = c; }
    }
    return best;
  };
  const top_authors = [...authorAgg.values()]
    .map((a) => {
      const avg_score = a.ratingCount ? round2(a.ratingSum / a.ratingCount) : null;
      return {
        author: pickTopName(a.names),
        words: Math.round(a.words),
        books: a.books,
        readers_count: a.readers.size,
        avg_score,
        avg_tier: tierOfScore(avg_score),
        covers: [...a.covers],
        readers: [...a.publicReaders].slice(0, 6).map((id) => ({ id, name: usersById.get(id).name })),
      };
    })
    .sort((a, b) => (b.words - a.words) || (b.books - a.books) || a.author.localeCompare(b.author))
    .slice(0, 15);

  // Top series
  const top_series = [...seriesAgg.values()]
    .filter((s) => s.books > 0)
    .map((s) => {
      const avg_score = s.ratingCount ? round2(s.ratingSum / s.ratingCount) : null;
      return {
        series: pickTopName(s.names),
        books: s.books,
        readers_count: s.readers.size,
        avg_score,
        avg_tier: tierOfScore(avg_score),
        covers: [...s.covers],
      };
    })
    .sort((a, b) => (b.readers_count - a.readers_count) || (b.books - a.books) || a.series.localeCompare(b.series))
    .slice(0, 10);

  // Genres & moods
  const genres = [...genreAgg.values()]
    .map((g) => ({ genre: g.genre, books: g.books, words: Math.round(g.words) }))
    .sort((a, b) => (b.books - a.books) || (b.words - a.words) || a.genre.localeCompare(b.genre))
    .slice(0, 12);
  const moods = [...moodAgg.values()]
    .map((m) => ({ mood: m.mood, books: m.books, words: Math.round(m.words) }))
    .sort((a, b) => (b.words - a.words) || (b.books - a.books) || a.mood.localeCompare(b.mood))
    .slice(0, 10);

  // Narrators
  const narratorList = [...narratorAgg.values()].map((n) => {
    const avg_score = n.rated ? round2(n.ratingSum / n.rated) : null;
    return {
      name: n.name,
      books: n.books,
      hours: round1(n.hours),
      listeners_count: n.listeners.size,
      avg_score,
      avg_tier: tierOfScore(avg_score),
      rated: n.rated,
    };
  });
  const narrators = {
    most_listened: [...narratorList]
      .sort((a, b) => (b.hours - a.hours) || (b.books - a.books) || a.name.localeCompare(b.name))
      .slice(0, 8),
    highest_rated: narratorList
      .filter((n) => n.rated >= 2)
      .sort((a, b) => (b.avg_score - a.avg_score) || (b.rated - a.rated) || (b.hours - a.hours) || a.name.localeCompare(b.name))
      .slice(0, 8),
  };

  // Most DNF'd (anonymous counts)
  const most_dnfed = workSummaries
    .filter((w) => w.dnf_count >= 2)
    .sort((a, b) => (b.dnf_count - a.dnf_count) || a.title.localeCompare(b.title))
    .slice(0, 8)
    .map((w) => ({
      work_key: w.work_key,
      title: w.title,
      author: w.author,
      cover_url: w.cover_url,
      hardcover_id: w.hardcover_id,
      dnf_count: w.dnf_count,
      avg_percent: w.avg_percent,
      viewer_book_id: w.viewer_book_id,
      sample_copy: w.sample_copy,
    }));

  // Most wanted on TBR (live current queued TBR regardless of year; anonymous counts)
  const tbrByWork = new Map();
  for (const row of tbrRows) {
    if (!scopedUserIds.has(row.user_id)) continue;
    const work = workByBookId.get(row.book_id);
    if (!work) continue;
    if (!tbrByWork.has(work.work_key)) tbrByWork.set(work.work_key, new Set());
    tbrByWork.get(work.work_key).add(row.user_id);
  }
  const viewerShelf = buildShelfIndex(uid);
  const most_wanted = [...tbrByWork.entries()]
    .filter(([, usersSet]) => usersSet.size >= 2)
    .map(([workKey, usersSet]) => {
      const meta = worksByKey.get(workKey);
      const mine = matchOnShelf(viewerShelf, meta);
      return {
        work_key: meta.work_key,
        title: meta.title,
        author: meta.author,
        cover_url: meta.cover_url,
        hardcover_id: meta.hardcover_id,
        queued_count: usersSet.size,
        in_my_library: !!mine,
        in_my_tbr: !!(mine && mine.in_tbr),
        viewer_book_id: meta.viewer_book_id,
        sample_copy: meta.sample_copy,
      };
    })
    .sort((a, b) => (b.queued_count - a.queued_count) || a.title.localeCompare(b.title))
    .slice(0, 8);

  // Streaks (in-memory over events + reading_days)
  const daysByUser = new Map();
  const addUserDay = (uId, day) => {
    if (!day) return;
    if (!daysByUser.has(uId)) daysByUser.set(uId, new Set());
    daysByUser.get(uId).add(day);
  };
  for (const ev of events) {
    if (!scopedUserIds.has(ev.user_id)) continue;
    if (ev.created_at) addUserDay(ev.user_id, toDayKey(ev.created_at));
    if (ev.progress_at) addUserDay(ev.user_id, toDayKey(ev.progress_at));
  }
  for (const rd of readingDayRows) {
    if (!scopedUserIds.has(rd.user_id)) continue;
    addUserDay(rd.user_id, rd.day);
  }
  const todayKey = dayKeyFmt.format(new Date());
  const yesterdayKey = shiftDayKey(todayKey, -1);

  let longest_streak = null;
  let current_streak = null;
  let top_reader = null;
  let top_listener = null;
  let biggest_rereader = null;
  let busiest_member_month = null;

  for (const uId of scopedUserIds) {
    const u = usersById.get(uId);
    if (!u || !u.profile_public) continue;
    const st = computeStreakFromDays(daysByUser.get(uId), todayKey, yesterdayKey);
    if (st.best > 0 && (!longest_streak || st.best > longest_streak.days)) {
      longest_streak = { user_id: u.id, user_name: u.name, days: st.best };
    }
    if (st.current > 0 && (!current_streak || st.current > current_streak.days)) {
      current_streak = { user_id: u.id, user_name: u.name, days: st.current };
    }
    const us = userStats.get(uId);
    if (us) {
      if (us.readWords > 0 && (!top_reader || us.readWords > top_reader.words)) {
        top_reader = {
          user_id: u.id, user_name: u.name,
          words: Math.round(us.readWords), pages: Math.round(us.readPages), books: us.readBooks,
        };
      }
      if (us.listenHours > 0 && (!top_listener || us.listenHours > top_listener.hours)) {
        top_listener = {
          user_id: u.id, user_name: u.name,
          hours: round1(us.listenHours), words: Math.round(us.listenWords), books: us.listenBooks,
        };
      }
      const rereads = us.finishEvents - us.finishedWorks.size;
      if (rereads > 0 && (!biggest_rereader || rereads > biggest_rereader.rereads)) {
        biggest_rereader = { user_id: u.id, user_name: u.name, rereads };
      }
    }
  }

  for (const um of userMonthAgg.values()) {
    const u = usersById.get(um.user_id);
    if (!u || !u.profile_public || um.words <= 0) continue;
    if (!busiest_member_month || um.words > busiest_member_month.words) {
      busiest_member_month = {
        user_id: u.id,
        user_name: u.name,
        month_key: um.month_key,
        month_label: monthLabel(um.month_key).full,
        words: Math.round(um.words),
        books: um.books,
      };
    }
  }

  // Pairwise chemistry among public members in scope.
  const publicUsers = [...scopedUserIds]
    .map((id) => usersById.get(id))
    .filter((u) => u && u.profile_public === 1);
  const allPairs = [];
  for (let i = 0; i < publicUsers.length; i++) {
    const a = publicUsers[i];
    const mapA = tfRatingsByUser.get(a.id);
    const meanA = globalMeanByUser.get(a.id) ?? null;
    if (!mapA || mapA.size < 3 || meanA === null) continue;
    for (let j = i + 1; j < publicUsers.length; j++) {
      const b = publicUsers[j];
      const mapB = tfRatingsByUser.get(b.id);
      const meanB = globalMeanByUser.get(b.id) ?? null;
      if (!mapB || mapB.size < 3 || meanB === null) continue;
      const sharedPairs = [];
      for (const [wk, scoreA] of mapA) {
        const scoreB = mapB.get(wk);
        if (scoreB === undefined) continue;
        sharedPairs.push({
          mine: TIER_OF[scoreA],
          theirs: TIER_OF[scoreB],
          delta: scoreA - scoreB,
        });
      }
      if (sharedPairs.length < 3) continue;
      const tm = tasteMatch(sharedPairs, meanA, meanB);
      allPairs.push({
        a: { id: a.id, name: a.name },
        b: { id: b.id, name: b.name },
        pct: tm.pct,
        shared_rated: tm.n,
      });
    }
  }
  const highConfPairs = allPairs.filter((p) => p.shared_rated >= 5);
  const pairPool = highConfPairs.length ? highConfPairs : allPairs;
  pairPool.sort((x, y) => (y.pct - x.pct) || (y.shared_rated - x.shared_rated));
  const twins = pairPool[0] || null;
  const opposites = pairPool.length >= 2 ? pairPool[pairPool.length - 1] : null;

  res.json({
    meta: {
      year,
      scope,
      available_years,
      min_book_ratings: MIN_BOOK_RATINGS,
      min_rater_books: minRaterBooks,
      member_count: scopedUserIds.size,
      public_member_count: publicMemberCount,
      circle_empty: scope === 'circle' && circleIds.length === 0,
      current_year: String(nowParts.year),
    },
    totals,
    formats,
    pulse: { months: pulseMonths, busiest_month },
    most_read,
    highest_ranked,
    most_divisive,
    scatter_works,
    rater_spectrum,
    top_authors,
    top_series,
    genres,
    moods,
    narrators,
    most_dnfed,
    most_wanted,
    superlatives: {
      longest_book: longestBook,
      longest_streak,
      current_streak,
      top_reader,
      top_listener,
      biggest_rereader,
      busiest_member_month,
    },
    chemistry: { twins, opposites },
  });
});

export default r;
