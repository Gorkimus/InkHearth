import { Router } from 'express';
import { db, currentUserId } from '../db.js';
import { eventWords, eventPages, eventHours } from '../wordcount.js';
import { parseJsonArr } from '../jsonarr.js';
import { bookAuthors } from '../authors.js';
import { bookSeries } from '../series.js';
import { readingStreak, tzDateParts, tzToday, tzMonthKey, tzYear } from '../streak.js';
import { getUserGoalsPayload } from '../goals.js';
import { computeActiveSpans } from '../pauses.js';

const r = Router();

// Household-timezone date keys (config.tz / STREAK_TZ) so month/day/year
// windows never shift early on UTC Docker containers.
const localMonthKey = (d) => tzMonthKey(d);
const localDayKey = (d) => tzToday(d);

// The dashboard aggregates read + listened into one "words read" number;
// format splits remain available as secondary views.
r.get('/stats', (req, res) => {
  const uid = currentUserId();
  const booksList = db.prepare('SELECT * FROM books WHERE user_id=?').all(uid);
  const books = new Map(booksList.map((b) => [b.id, b]));
  const events = db.prepare('SELECT * FROM events WHERE user_id=?').all(uid);

  const yearKey = (ev) =>
    ev.finished_at ? ev.finished_at.slice(0, 4) : ev.finished_year ? String(ev.finished_year) : null;
  const thisYear = String(tzYear());
  const countable = (ev) => ev.status === 'finished' || ev.status === 'dnf';

  function totals(filter) {
    let books_read = 0, words = 0, pages = 0, hours = 0, dnfs = 0, any_estimated = false, any_unknown = false;
    for (const ev of events) {
      if (!countable(ev) || !filter(ev)) continue;
      const b = books.get(ev.book_id);
      const w = eventWords(b, ev);
      books_read += 1;
      words += w.words;
      pages += eventPages(b, ev);
      hours += eventHours(b, ev);
      if (ev.status === 'dnf') dnfs += 1;
      if (w.source === 'estimated') any_estimated = true;
      if (w.source === 'unknown') any_unknown = true;
    }
    return { books_read, words, pages, hours: Math.round(hours * 10) / 10, dnfs, any_estimated, any_unknown };
  }

  // Words per month across all history (finished_at-dated events only —
  // memory-lane year-only entries have no month to land in). The dashboard's
  // trailing-12 chart and the all-time pace strip both derive from this.
  const monthAgg = new Map();
  // Activity calendar: finished/DNF finish days for the heatmap.
  const dayAgg = new Map();
  const yearsMap = new Map();

  const genreCount = new Map();
  const tagAgg = new Map();
  const moodAgg = new Map();
  const authorAgg = new Map();
  const narratorAgg = new Map();
  const tierCount = { S: 0, A: 0, B: 0, C: 0, D: 0 };
  const formats = { read: { books: 0, words: 0, pages: 0 }, listened: { books: 0, words: 0, hours: 0 } };
  const reading_now = [];

  for (const ev of events) {
    const b = books.get(ev.book_id);
    const yk = yearKey(ev);
    if (yk) {
      if (!yearsMap.has(yk)) yearsMap.set(yk, { year: yk, books: 0, words: 0 });
      const y = yearsMap.get(yk);
      if (countable(ev)) { y.books += 1; y.words += eventWords(b, ev).words; }
    }
    const mk = ev.finished_at ? ev.finished_at.slice(0, 7) : null;
    if (mk && countable(ev)) {
      if (!monthAgg.has(mk)) monthAgg.set(mk, { key: mk, words: 0, books: 0 });
      const m = monthAgg.get(mk);
      m.words += eventWords(b, ev).words;
      m.books += 1;
    }
    const dk = ev.finished_at ? ev.finished_at.slice(0, 10) : null;
    if (dk && countable(ev)) {
      if (!dayAgg.has(dk)) dayAgg.set(dk, { books: 0, words: 0 });
      const d = dayAgg.get(dk);
      d.books += 1;
      d.words += eventWords(b, ev).words;
    }
    if (countable(ev)) {
      const f = formats[ev.format] || (formats[ev.format] = { books: 0, words: 0 });
      f.books += 1;
      f.words += eventWords(b, ev).words;
      if (ev.format === 'read') f.pages += eventPages(b, ev);
      else f.hours += eventHours(b, ev);
      for (const g of parseJsonArr(b.genres)) {
        genreCount.set(g, (genreCount.get(g) || 0) + 1);
      }
      // Personal tags and imported moods: words-weighted like authors, so the
      // bar chart ranks by reading volume rather than bare counts.
      for (const t of parseJsonArr(b.tags)) {
        const e = tagAgg.get(t) || { tag: t, books: 0, words: 0 };
        e.books += 1;
        e.words += eventWords(b, ev).words;
        tagAgg.set(t, e);
      }
      for (const m of parseJsonArr(b.moods)) {
        const e = moodAgg.get(m) || { mood: m, books: 0, words: 0 };
        e.books += 1;
        e.words += eventWords(b, ev).words;
        moodAgg.set(m, e);
      }
      const authorList = bookAuthors(b);
      for (const author of (authorList.length ? authorList : ['Unknown'])) {
        if (!authorAgg.has(author)) authorAgg.set(author, { author, books: 0, words: 0 });
        const a = authorAgg.get(author);
        a.books += 1;
        a.words += eventWords(b, ev).words;
      }
      if (ev.rating) tierCount[ev.rating] += 1;
      if (ev.format === 'listened' && b.narrator) {
        const n = narratorAgg.get(b.narrator) || { name: b.narrator, books: 0, score: 0, rated: 0 };
        n.books += 1;
        if (ev.narration_rating) {
          n.score += { S: 5, A: 4, B: 3, C: 2, D: 1 }[ev.narration_rating];
          n.rated += 1;
        }
        narratorAgg.set(b.narrator, n);
      }
    }
    if (ev.status === 'reading') {
      // The now-reading hero: everything the one-tap card needs, including
      // "how much is left" in the format's own currency. When current_page
      // and page_count are both present, derive percent live so editing
      // page_count (or a metadata re-pull) never leaves a stale %.
      const exactPage = ev.format === 'read' && b.page_count && ev.current_page != null
        ? Math.min(ev.current_page, b.page_count) : null;
      const effectivePct = exactPage != null
        ? Math.max(1, Math.min(99, Math.round((exactPage / b.page_count) * 100)))
        : (ev.percent ?? null);
      const remaining = 1 - (effectivePct ?? 0) / 100;
      reading_now.push({
        event_id: ev.id, book_id: b.id, title: b.title, author: b.author,
        format: ev.format, started_at: ev.started_at, percent: effectivePct,
        current_page: exactPage,
        cover_url: b.cover_url || null, on_pause: !!b.on_pause,
        page_count: b.page_count || null, audio_runtime_minutes: b.audio_runtime_minutes || null,
        est_hours_left: ev.format === 'listened' && b.audio_runtime_minutes
          ? Math.round((b.audio_runtime_minutes / 60) * remaining * 10) / 10 : null,
        est_pages_left: ev.format === 'read' && b.page_count
          ? (exactPage != null ? Math.max(0, b.page_count - exactPage) : Math.max(0, Math.round(b.page_count * remaining))) : null,
      });
    }
  }

  // Trailing 12 months for the dashboard card (empty months included so the
  // year shape stays readable); plus the no-gap all-history series.
  const now = new Date();
  const months = [];
  for (let i = 11; i >= 0; i--) {
    const d = new Date(now.getFullYear(), now.getMonth() - i, 1);
    const key = localMonthKey(d);
    const agg = monthAgg.get(key);
    months.push({ key, label: d.toLocaleString('en', { month: 'short' }), words: agg?.words || 0, books: agg?.books || 0 });
  }
  const months_all = [];
  if (monthAgg.size) {
    const keys = [...monthAgg.keys()].sort();
    let [y, mo] = keys[0].split('-').map(Number);
    const [endY, endMo] = keys[keys.length - 1].split('-').map(Number);
    while (y < endY || (y === endY && mo <= endMo)) {
      const key = `${y}-${String(mo).padStart(2, '0')}`;
      const agg = monthAgg.get(key);
      const d = new Date(y, mo - 1, 1);
      months_all.push({
        key,
        // Label shows the year in January (and on the first bar) — the rest are month names.
        label: mo === 1 || months_all.length === 0 ? String(y) : d.toLocaleString('en', { month: 'short' }),
        full: d.toLocaleString('en', { month: 'short' }) + ' ' + y,
        words: agg?.words || 0, books: agg?.books || 0,
      });
      mo += 1;
      if (mo > 12) { mo = 1; y += 1; }
    }
  }

  // Yearly goals from the goals table (with legacy prefs.goals synced in on
  // PUT /account/prefs) plus momentum: this month vs trailing 3 completed months.
  const ty = totals((ev) => yearKey(ev) === thisYear);
  const goalsPayload = getUserGoalsPayload(uid, Number(thisYear), now, { booksList, booksMap: books, allEvents: events });
  const goals = {};
  for (const g of goalsPayload.goals) {
    if (g.kind === 'volume' && g.metric) {
      goals[g.metric] = { target: g.target, done: g.done, pct: g.pct };
    }
  }
  const monthWords = (key) => monthAgg.get(key)?.words || 0;
  const nowParts = tzDateParts(now);
  const nowKey = `${nowParts.year}-${String(nowParts.month).padStart(2, '0')}`;
  const prevKeys = [];
  for (let i = 1; i <= 3; i++) {
    let pm = nowParts.month - i, py = nowParts.year;
    while (pm <= 0) { pm += 12; py -= 1; }
    prevKeys.push(`${py}-${String(pm).padStart(2, '0')}`);
  }
  const trailingAvg = Math.round(prevKeys.reduce((sum, k) => sum + monthWords(k), 0) / 3);
  const momentum = { this_month: monthWords(nowKey), trailing_avg: trailingAvg };

  // Trailing-365 day series for the heatmap (no gaps, anchored in config.tz).
  const days = [];
  const noonUtc = Date.UTC(nowParts.year, nowParts.month - 1, nowParts.day, 12, 0, 0);
  for (let i = 364; i >= 0; i--) {
    const key = new Date(noonUtc - i * 86400000).toISOString().slice(0, 10);
    const agg = dayAgg.get(key);
    days.push({ date: key, books: agg?.books || 0, words: agg?.words || 0 });
  }

  // One streak, one meaning: the same progress-based readingStreak the
  // dashboard strip and the together rows show (progress touches, finishes,
  // fresh events all count). The old finished-only streak here used to
  // break any day without a finish and contradict the strip.
  const streaks = readingStreak(uid);

  res.json({
    all_time: totals(() => true),
    this_year: ty,
    months,
    months_all,
    days,
    streaks: { current: streaks.current, longest: streaks.best },
    goals,
    goals_v2: goalsPayload.goals,
    series_finished_count: goalsPayload.series_finished_count,
    has_next_year_goals: goalsPayload.has_next_year_goals,
    community_year: goalsPayload.community_year,
    momentum,
    years: [...yearsMap.values()].sort((a, b) => a.year.localeCompare(b.year)),
    genres: [...genreCount.entries()].map(([genre, books]) => ({ genre, books })).sort((a, b) => b.books - a.books),
    tags: [...tagAgg.values()].sort((a, b) => b.words - a.words).slice(0, 10),
    moods: [...moodAgg.values()].sort((a, b) => b.words - a.words).slice(0, 10),
    authors: [...authorAgg.values()].sort((a, b) => b.words - a.words).slice(0, 10),
    narrators: [...narratorAgg.values()].sort((a, b) => b.books - a.books)
      .map((n) => ({ name: n.name, books: n.books, avg_tier: n.rated ? [null, 'D', 'C', 'B', 'A', 'S'][Math.round(n.score / n.rated)] : null })),
    tiers: tierCount,
    formats,
    reading_now,
  });
});

// Deterministic reader archetype for Year in Review / Wrapped Story Mode,
// derived strictly from the year's real numbers (no LLM dependency).
function computePersona({ totals, formats, genres, moods, tiers, series, rhythm }) {
  if (!totals.books_read) return null;
  const totalBooks = totals.books_read;
  const listenBooks = formats.listened?.books || 0;
  const readBooks = formats.read?.books || 0;
  const listenShare = listenBooks / totalBooks;
  const readShare = readBooks / totalBooks;
  const rated = tiers.S + tiers.A + tiers.B + tiers.C + tiers.D;
  const avgScore = rated ? (tiers.S * 5 + tiers.A * 4 + tiers.B * 3 + tiers.C * 2 + tiers.D) / rated : 0;
  const topGenreShare = genres[0] ? genres[0].books / totalBooks : 0;
  const seriesShare = (series.series_books || 0) / totalBooks;

  let pick;
  if (listenShare >= 0.7 && listenBooks >= 3) {
    pick = {
      emoji: '🎧',
      title: 'The Audiobook Devotee',
      tagline: 'You turned commutes, chores, and quiet nights into whole worlds in your ears.',
    };
  } else if (totals.avg_words_per_book >= 135_000 && totalBooks >= 3) {
    pick = {
      emoji: '🗺️',
      title: 'The Epic Worldbuilder',
      tagline: 'Short books need not apply — you went straight for the sprawling doorstoppers.',
    };
  } else if ((series.completed_in_year?.length || 0) >= 2 || (seriesShare >= 0.75 && totalBooks >= 4)) {
    pick = {
      emoji: '📚',
      title: 'The Series Completionist',
      tagline: 'Once you step into a saga, you stay until the very last epilogue.',
    };
  } else if ((rhythm.longest_streak || 0) >= 30) {
    pick = {
      emoji: '🔥',
      title: 'The Relentless Streaker',
      tagline: 'Day after day, chapter after chapter — reading wasn\'t a whim, it was a ritual.',
    };
  } else if (rated >= 6 && (tiers.S / rated) <= 0.12 && ((tiers.C + tiers.D) / rated >= 0.3 || avgScore <= 3.3)) {
    pick = {
      emoji: '🧐',
      title: 'The Discerning Critic',
      tagline: 'S-tier is sacred in your house — a book really has to earn the crown.',
    };
  } else if (rated >= 6 && ((tiers.S + tiers.A) / rated) >= 0.75) {
    pick = {
      emoji: '✨',
      title: 'The Taste Sniper',
      tagline: 'You know exactly what hits for you — almost every pick landed in S or A tier.',
    };
  } else if (genres.length >= 8 && topGenreShare <= 0.35 && totalBooks >= 6) {
    pick = {
      emoji: '🧭',
      title: 'The Genre Nomad',
      tagline: 'No single shelf could hold you — you wandered across every corner of the library.',
    };
  } else if ((totals.rereads || 0) >= 3 || (totalBooks >= 4 && (totals.rereads || 0) / totalBooks >= 0.25)) {
    pick = {
      emoji: '🕯️',
      title: 'The Comfort Re-reader',
      tagline: 'Old favorites still hit different — you knew when to return home.',
    };
  } else if (totalBooks >= 35 || totals.words >= 4_000_000) {
    pick = {
      emoji: '⚡',
      title: 'The Voracious Sprinter',
      tagline: 'You tore through your TBR at a pace that made the rest of the club blink.',
    };
  } else if (readShare >= 0.3 && listenShare >= 0.3 && totalBooks >= 4) {
    pick = {
      emoji: '🔄',
      title: 'The Format Fluid',
      tagline: 'Eyes on the page or headphones on — the story never had to pause.',
    };
  } else {
    pick = {
      emoji: '📖',
      title: 'The Fireside Reader',
      tagline: 'Unrushed, deliberate, and well-chosen — a year of stories savored at your own pace.',
    };
  }

  const traits = [];
  if (totals.avg_words_per_book >= 1000) {
    traits.push(`Avg ${Math.round(totals.avg_words_per_book / 1000)}K words/book`);
  }
  if (listenBooks && readBooks) {
    traits.push(`${Math.round(readShare * 100)}% read · ${Math.round(listenShare * 100)}% listened`);
  } else if (listenBooks) {
    traits.push(`100% audiobook year`);
  } else if (readBooks) {
    traits.push(`100% eyes-on-page year`);
  }
  if (rhythm.longest_streak >= 3) {
    traits.push(`${rhythm.longest_streak}-day best streak`);
  } else if (series.completed_in_year?.length) {
    const n = series.completed_in_year.length;
    traits.push(`${n} series completed`);
  } else if (moods[0]) {
    traits.push(`Top mood: ${moods[0].mood}`);
  } else if (genres[0]) {
    traits.push(`Top genre: ${genres[0].genre}`);
  }
  return { ...pick, traits: traits.slice(0, 3) };
}

// Year-in-review: one year's full story. Year-only entries (Memory lane)
// count toward everything except the monthly buckets, which need real dates.
r.get('/stats/year/:year', (req, res) => {
  const uid = currentUserId();
  const year = String(req.params.year);
  if (!/^\d{4}$/.test(year)) return res.status(400).json({ error: 'year must be YYYY' });
  const yearNum = Number(year);
  const member = db.prepare('SELECT name FROM users WHERE id=?').get(uid);
  const booksList = db.prepare('SELECT * FROM books WHERE user_id=?').all(uid);
  const books = new Map(booksList.map((b) => [b.id, b]));
  const events = db.prepare('SELECT * FROM events WHERE user_id=?').all(uid);

  const yearKey = (ev) =>
    ev.finished_at ? ev.finished_at.slice(0, 4) : ev.finished_year ? String(ev.finished_year) : null;
  const inYear = (ev) => yearKey(ev) === year;
  const countable = (ev) => ev.status === 'finished' || ev.status === 'dnf';
  const SCORE = { S: 5, A: 4, B: 3, C: 2, D: 1 };
  const TIER = [null, 'D', 'C', 'B', 'A', 'S'];
  const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

  // Track earliest finished event per book_id across all history to spot re-reads.
  const firstFinishByBook = new Map();
  const sortKeyOf = (ev) => ev.finished_at || (ev.finished_year ? `${ev.finished_year}-00-00` : '0000-00-00');
  for (const ev of events) {
    if (ev.status !== 'finished') continue;
    const prev = firstFinishByBook.get(ev.book_id);
    if (!prev || sortKeyOf(ev) < sortKeyOf(prev) || (sortKeyOf(ev) === sortKeyOf(prev) && ev.id < prev.id)) {
      firstFinishByBook.set(ev.book_id, ev);
    }
  }

  const months = [];
  for (let m = 1; m <= 12; m++) {
    const key = `${year}-${String(m).padStart(2, '0')}`;
    months.push({ key, label: new Date(yearNum, m - 1, 1).toLocaleString('en', { month: 'short' }), words: 0, books: 0 });
  }
  const byMonth = new Map(months.map((m) => [m.key, m]));
  const byDay = new Map();

  const totals = {
    books_read: 0, finished_books: 0, rereads: 0,
    words: 0, pages: 0, hours: 0, dnfs: 0,
    avg_words_per_book: 0, avg_pages_per_book: 0, words_per_day: 0,
    any_estimated: false, any_unknown: false,
  };
  const tiers = { S: 0, A: 0, B: 0, C: 0, D: 0 };
  const formats = { read: { books: 0, words: 0, pages: 0 }, listened: { books: 0, words: 0, hours: 0 } };
  const genreCount = new Map();
  const tagAgg = new Map();
  const moodAgg = new Map();
  const authorAgg = new Map();
  const narratorAgg = new Map();
  const seriesAgg = new Map();
  const weekdayCounts = [0, 0, 0, 0, 0, 0, 0];
  let seriesBooks = 0;
  let standaloneBooks = 0;
  const dnfs = [];
  const top_books = [];

  // Superlative trackers (finished books only so DNFs don't claim "shortest" or "fastest").
  let firstBook = null;
  let lastBook = null;
  let longest = null;
  let shortest = null;
  let oldestPub = null;
  let newestPub = null;
  let fastestRead = null;

  // Previous-year rollup for YoY deltas.
  const prevYearStr = String(yearNum - 1);
  const prevTotals = { books_read: 0, words: 0, pages: 0, hours: 0 };

  for (const ev of events) {
    const b = books.get(ev.book_id);
    if (!b) continue;

    if (yearKey(ev) === prevYearStr && countable(ev)) {
      const pw = eventWords(b, ev);
      prevTotals.books_read += 1;
      prevTotals.words += pw.words;
      prevTotals.pages += eventPages(b, ev);
      prevTotals.hours += eventHours(b, ev);
    }

    if (!inYear(ev)) continue;
    if (ev.status === 'dnf') {
      dnfs.push({
        book_id: b.id, title: b.title, author: b.author,
        cover_url: b.cover_url || null, dnf_percent: ev.dnf_percent || null,
      });
    }
    if (!countable(ev)) continue;

    const w = eventWords(b, ev);
    const pages = eventPages(b, ev);
    const hours = eventHours(b, ev);
    totals.books_read += 1;
    if (ev.status === 'finished') {
      totals.finished_books += 1;
      const firstEv = firstFinishByBook.get(ev.book_id);
      if (firstEv && firstEv.id !== ev.id) totals.rereads += 1;
    }
    totals.words += w.words;
    totals.pages += pages;
    totals.hours += hours;
    if (w.source === 'estimated') totals.any_estimated = true;
    if (w.source === 'unknown') totals.any_unknown = true;
    if (ev.status === 'dnf') totals.dnfs += 1;
    if (ev.rating) tiers[ev.rating] += 1;

    const f = formats[ev.format] || (formats[ev.format] = { books: 0, words: 0 });
    f.books += 1;
    f.words += w.words;
    if (ev.format === 'read') f.pages += pages;
    else f.hours += hours;

    const mk = ev.finished_at ? ev.finished_at.slice(0, 7) : null;
    if (mk && byMonth.has(mk)) {
      const m = byMonth.get(mk);
      m.words += w.words;
      m.books += 1;
    }
    const dk = ev.finished_at ? ev.finished_at.slice(0, 10) : null;
    if (dk) {
      if (!byDay.has(dk)) byDay.set(dk, { books: 0, words: 0 });
      const d = byDay.get(dk);
      d.books += 1;
      d.words += w.words;
      const wd = new Date(dk + 'T12:00:00Z').getUTCDay();
      if (Number.isInteger(wd) && wd >= 0 && wd < 7) weekdayCounts[wd] += 1;
    }

    for (const g of parseJsonArr(b.genres)) {
      genreCount.set(g, (genreCount.get(g) || 0) + 1);
    }
    // Personal tags and imported moods: words-weighted like authors.
    for (const t of parseJsonArr(b.tags)) {
      const e = tagAgg.get(t) || { tag: t, books: 0, words: 0 };
      e.books += 1;
      e.words += w.words;
      tagAgg.set(t, e);
    }
    for (const m of parseJsonArr(b.moods)) {
      const e = moodAgg.get(m) || { mood: m, books: 0, words: 0 };
      e.books += 1;
      e.words += w.words;
      moodAgg.set(m, e);
    }
    const authorList = bookAuthors(b);
    for (const author of (authorList.length ? authorList : ['Unknown'])) {
      if (!authorAgg.has(author)) authorAgg.set(author, { author, books: 0, words: 0, score: 0, rated: 0 });
      const a = authorAgg.get(author);
      a.books += 1;
      a.words += w.words;
      if (ev.rating) { a.score += SCORE[ev.rating]; a.rated += 1; }
    }

    const sList = bookSeries(b);
    if (sList.length) {
      seriesBooks += 1;
      for (const s of sList) {
        const key = s.name.toLowerCase();
        const agg = seriesAgg.get(key) || { series_name: s.name, books: 0, words: 0 };
        agg.books += 1;
        agg.words += w.words;
        seriesAgg.set(key, agg);
      }
    } else {
      standaloneBooks += 1;
    }

    if (ev.format === 'listened' && b.narrator) {
      if (!narratorAgg.has(b.narrator)) narratorAgg.set(b.narrator, { name: b.narrator, books: 0, score: 0, rated: 0 });
      const n = narratorAgg.get(b.narrator);
      n.books += 1;
      if (ev.narration_rating) { n.score += SCORE[ev.narration_rating]; n.rated += 1; }
    }

    const row = {
      event_id: ev.id,
      book_id: b.id, title: b.title, author: b.author,
      cover_url: b.cover_url || null,
      series_name: b.series_name || null,
      series_order: b.series_order ?? null,
      published_year: b.published_year || null,
      page_count: b.page_count || null,
      audio_runtime_minutes: b.audio_runtime_minutes || null,
      started_at: ev.started_at ? ev.started_at.slice(0, 10) : null,
      rating: ev.rating,
      format: ev.format, status: ev.status,
      dnf_percent: ev.status === 'dnf' ? (ev.dnf_percent || null) : null,
      words: w.words,
      finished: ev.finished_at ? ev.finished_at.slice(0, 10) : String(ev.finished_year || ''),
    };
    top_books.push(row);

    if (ev.status === 'finished') {
      const brief = {
        book_id: b.id, title: b.title, author: b.author,
        cover_url: b.cover_url || null, rating: ev.rating || null,
        words: w.words, format: ev.format, finished: row.finished,
      };
      if (dk) {
        if (!firstBook || dk < firstBook.finished) firstBook = brief;
        if (!lastBook || dk > lastBook.finished) lastBook = brief;
      }
      if (w.words > 0) {
        if (!longest || w.words > longest.words) longest = brief;
        if (!shortest || w.words < shortest.words) shortest = brief;
      }
      if (b.published_year && b.published_year >= 1400 && b.published_year <= yearNum + 1) {
        const pubBrief = { ...brief, published_year: b.published_year };
        if (!oldestPub || b.published_year < oldestPub.published_year) oldestPub = pubBrief;
        if (!newestPub || b.published_year > newestPub.published_year) newestPub = pubBrief;
      }
      if (dk && row.started_at && w.words >= 15_000) {
        const diffDays = Math.round((new Date(dk + 'T12:00:00Z') - new Date(row.started_at + 'T12:00:00Z')) / 86_400_000);
        if (diffDays >= 0 && diffDays <= 365) {
          const cand = { ...brief, days: Math.max(1, diffDays + 1), started_at: row.started_at };
          if (!fastestRead || cand.days < fastestRead.days || (cand.days === fastestRead.days && cand.words > fastestRead.words)) {
            fastestRead = cand;
          }
        }
      }
    }
  }

  top_books.sort((x, y) => y.words - x.words);

  // Derived averages & daily pace.
  const isLeap = (yearNum % 4 === 0 && yearNum % 100 !== 0) || (yearNum % 400 === 0);
  const totalDaysInYear = isLeap ? 366 : 365;
  const nowParts = tzDateParts();
  let elapsedDays = totalDaysInYear;
  if (yearNum === nowParts.year) {
    const startOfYear = Date.UTC(yearNum, 0, 1);
    const todayUtc = Date.UTC(nowParts.year, nowParts.month - 1, nowParts.day);
    elapsedDays = Math.max(1, Math.floor((todayUtc - startOfYear) / 86_400_000) + 1);
  }
  if (totals.books_read > 0) {
    totals.avg_words_per_book = Math.round(totals.words / totals.books_read);
    totals.avg_pages_per_book = Math.round(totals.pages / totals.books_read);
    totals.words_per_day = Math.round(totals.words / elapsedDays);
  }

  // Every day of the reviewed year, no gaps — the heatmap's input. The loop
  // is UTC-anchored, so UTC formatting (not localDayKey) is correct here.
  const days = [];
  let busiestDay = null;
  for (let d = new Date(Date.UTC(yearNum, 0, 1)); d.getUTCFullYear() === yearNum; d.setUTCDate(d.getUTCDate() + 1)) {
    const key = d.toISOString().slice(0, 10);
    const agg = byDay.get(key);
    const entry = { date: key, books: agg?.books || 0, words: agg?.words || 0 };
    days.push(entry);
    if (entry.books > 0 && (!busiestDay || entry.books > busiestDay.books || (entry.books === busiestDay.books && entry.words > busiestDay.words))) {
      busiestDay = entry;
    }
  }

  // Year-scoped rhythm: union durable reading_days + finish dates in `year`.
  const yrReadingDays = new Set(byDay.keys());
  for (const rDay of db.prepare('SELECT day FROM reading_days WHERE user_id=? AND day >= ? AND day <= ?')
    .all(uid, `${year}-01-01`, `${year}-12-31`)) {
    yrReadingDays.add(rDay.day);
  }
  const sortedActive = [...yrReadingDays].sort();
  let longestStreak = 0, streakStart = null, streakEnd = null;
  let run = 0, runStart = null, prevDay = null;
  for (const d of sortedActive) {
    const contiguous = prevDay && (new Date(d + 'T12:00:00Z') - new Date(prevDay + 'T12:00:00Z')) === 86_400_000;
    if (contiguous) {
      run += 1;
    } else {
      run = 1;
      runStart = d;
    }
    if (run > longestStreak) {
      longestStreak = run;
      streakStart = runStart;
      streakEnd = d;
    }
    prevDay = d;
  }
  const rhythm = {
    reading_days_count: yrReadingDays.size,
    finish_days_count: byDay.size,
    longest_streak: longestStreak,
    streak_start: streakStart,
    streak_end: streakEnd,
  };

  // Crown jewels / favorites: finished books ranked by tier (S -> A -> B), then words.
  const favorites = top_books
    .filter((b) => b.status === 'finished' && (b.rating === 'S' || b.rating === 'A'))
    .sort((a, b) => (SCORE[b.rating] || 0) - (SCORE[a.rating] || 0) || b.words - a.words)
    .slice(0, 6);

  const bestMonth = [...months].sort((a, b) => b.words - a.words)[0];
  let favWeekday = null;
  for (let i = 0; i < 7; i++) {
    if (weekdayCounts[i] > 0 && (!favWeekday || weekdayCounts[i] > favWeekday.books)) {
      favWeekday = { day: i, label: WEEKDAYS[i], books: weekdayCounts[i] };
    }
  }

  // Reuse getUserGoalsPayload with preloaded books/events (zero extra full-table scans)
  // for both year goals summary AND series completed in `year`.
  const goalsPayload = getUserGoalsPayload(uid, yearNum, new Date(), {
    booksList, booksMap: books, allEvents: events,
  });
  const yearGoals = (goalsPayload.goals || []).map((g) => ({
    id: g.id,
    kind: g.kind,
    metric: g.metric || null,
    series_name: g.series_name || null,
    label: g.label || null,
    target: g.kind === 'series' ? g.series_total : g.target,
    done: g.kind === 'series' ? g.series_finished : g.done,
    pct: g.pct ?? (g.is_completed ? 100 : 0),
    completed: !!g.is_completed,
  }));

  const series = {
    completed_in_year: goalsPayload.series_finished || [],
    most_read: [...seriesAgg.values()].sort((a, b) => b.books - a.books || b.words - a.words).slice(0, 5),
    series_books: seriesBooks,
    standalone_books: standaloneBooks,
  };

  const goalsSummary = {
    total: yearGoals.length,
    completed: yearGoals.filter((g) => g.completed).length,
    items: yearGoals,
  };

  const prev_year = prevTotals.books_read > 0 ? {
    year: prevYearStr,
    books_read: prevTotals.books_read,
    words: prevTotals.words,
    pages: prevTotals.pages,
    hours: Math.round(prevTotals.hours * 10) / 10,
    books_delta: totals.books_read - prevTotals.books_read,
    words_pct: prevTotals.words > 0 ? Math.round(((totals.words - prevTotals.words) / prevTotals.words) * 100) : null,
  } : null;

  const genresArr = [...genreCount.entries()].map(([genre, books]) => ({ genre, books })).sort((a, b) => b.books - a.books);
  const tagsArr = [...tagAgg.values()].sort((a, b) => b.words - a.words).slice(0, 10);
  const moodsArr = [...moodAgg.values()].sort((a, b) => b.words - a.words).slice(0, 10);
  const authorsArr = [...authorAgg.values()].sort((a, b) => b.words - a.words)
    .map((a) => ({ author: a.author, books: a.books, words: a.words, avg_tier: a.rated ? TIER[Math.round(a.score / a.rated)] : null }));
  const narratorsArr = [...narratorAgg.values()].sort((a, b) => b.books - a.books)
    .map((n) => ({ name: n.name, books: n.books, avg_tier: n.rated ? TIER[Math.round(n.score / n.rated)] : null }));

  const persona = computePersona({
    totals, formats, genres: genresArr, moods: moodsArr, tiers, series, rhythm,
  });

  res.json({
    year,
    member_name: member?.name || null,
    totals: { ...totals, hours: Math.round(totals.hours * 10) / 10 },
    months,
    days,
    tiers,
    formats,
    genres: genresArr,
    tags: tagsArr,
    moods: moodsArr,
    authors: authorsArr,
    narrators: narratorsArr,
    dnfs,
    top_books,
    highlights: {
      favorites,
      first_book: firstBook,
      last_book: lastBook,
      longest,
      shortest: shortest && longest && shortest.book_id === longest.book_id ? null : shortest,
      oldest_pub: oldestPub,
      newest_pub: newestPub && oldestPub && newestPub.book_id === oldestPub.book_id ? null : newestPub,
      fastest_read: fastestRead,
      best_month: bestMonth && bestMonth.words > 0 ? bestMonth : null,
      busiest_day: busiestDay,
      weekday_counts: weekdayCounts,
      favorite_weekday: favWeekday,
    },
    rhythm,
    series,
    goals: goalsSummary,
    prev_year,
    persona,
  });
});

// Reading Calendar for a single year: continuous start-to-finish spans plus
// single-day pins for live-tracked finish-only entries. Bulk/file imports
// (`events.is_imported = 1`) are excluded by default so initial library
// imports don't clutter the timeline; future re-reads of imported books are
// live events (`is_imported = 0`) and appear normally.
r.get('/stats/year/:year/calendar', (req, res) => {
  const uid = currentUserId();
  const year = String(req.params.year);
  if (!/^\d{4}$/.test(year)) return res.status(400).json({ error: 'year must be YYYY' });

  const includeImported = req.query.include_imported === '1';
  const yearStart = `${year}-01-01`;
  const yearEnd = `${year}-12-31`;
  const todayStr = tzToday();
  const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;
  const isoDayOf = (v) => {
    if (typeof v !== 'string') return null;
    const s = v.slice(0, 10);
    return ISO_DAY.test(s) ? s : null;
  };
  const createdDayOf = (ts) => {
    if (typeof ts !== 'string' || !ts.trim()) return null;
    const parsed = new Date(ts.includes('T') ? ts : ts.replace(' ', 'T') + 'Z');
    return Number.isNaN(parsed.getTime()) ? isoDayOf(ts) : tzToday(parsed);
  };
  const diffDays = (a, b) =>
    Math.round((new Date(b + 'T12:00:00Z') - new Date(a + 'T12:00:00Z')) / 86_400_000);

  const member = db.prepare('SELECT name FROM users WHERE id=?').get(uid);
  const booksList = db.prepare('SELECT id, title, author, cover_url, series_name, series_order, genres, moods, page_count, word_count, word_count_source, audio_runtime_minutes, on_pause FROM books WHERE user_id=?').all(uid);
  const books = new Map(booksList.map((b) => [b.id, b]));
  const events = db.prepare('SELECT * FROM events WHERE user_id=?').all(uid);

  const items = [];
  let excludedImports = 0;
  let undatedCount = 0;

  for (const ev of events) {
    const b = books.get(ev.book_id);
    if (!b) continue;

    const started = isoDayOf(ev.started_at);
    const finished = isoDayOf(ev.finished_at);
    const createdDay = createdDayOf(ev.created_at);

    let rawStart = null;
    let rawEnd = null;
    let spanSource = null;

    if (ev.status === 'reading') {
      rawStart = started || createdDay;
      if (!rawStart) continue;
      rawEnd = todayStr >= rawStart ? todayStr : rawStart;
      spanSource = started ? 'exact' : 'inferred_created';
    } else if (ev.status === 'finished' || ev.status === 'dnf') {
      if (!finished) {
        if (String(ev.finished_year || '') === year && !ev.is_imported) undatedCount++;
        continue;
      }
      if (started && started <= finished) {
        rawStart = started;
        rawEnd = finished;
        spanSource = 'exact';
      } else if (!started && !ev.is_imported && createdDay && createdDay < finished) {
        rawStart = createdDay;
        rawEnd = finished;
        spanSource = 'inferred_created';
      } else {
        rawStart = finished;
        rawEnd = finished;
        spanSource = 'finish_only';
      }
    } else {
      continue;
    }

    // Compute active reading segments (splitting around pause/resume gaps and
    // stopping currently-paused reads at their pause date instead of today).
    const pauseInfo = computeActiveSpans(rawStart, rawEnd, ev.pause_intervals, {
      isPaused: ev.status === 'reading' && !!b.on_pause,
      progressDay: createdDayOf(ev.progress_at),
    });
    const fullSpans = pauseInfo.spans;
    const activeSpans = [];
    for (let idx = 0; idx < fullSpans.length; idx++) {
      const sp = fullSpans[idx];
      if (sp.end < yearStart || sp.start > yearEnd) continue;
      const cStart = sp.start < yearStart ? yearStart : sp.start;
      const cEnd = sp.end > yearEnd ? yearEnd : sp.end;
      activeSpans.push({
        start: cStart,
        end: cEnd,
        continues_from_prev: sp.start < yearStart,
        continues_to_next: sp.end > yearEnd,
        is_first: idx === 0,
        is_last: idx === fullSpans.length - 1,
      });
    }

    // Must have at least one active reading segment overlapping the requested year.
    if (!activeSpans.length) continue;

    // Exclude bulk-imported events unless the user explicitly supplied a start
    // date (imports never carry started_at, so a populated started_at means
    // the member deliberately placed this read on their calendar).
    if (ev.is_imported && !includeImported && spanSource !== 'exact') {
      excludedImports++;
      continue;
    }

    const firstFull = fullSpans[0];
    const lastFull = fullSpans[fullSpans.length - 1];
    const clampedStart = activeSpans[0].start;
    const clampedEnd = activeSpans[activeSpans.length - 1].end;
    const activeDaysTotal = fullSpans.reduce((acc, sp) => acc + Math.max(1, diffDays(sp.start, sp.end) + 1), 0);
    const activeDaysInYear = activeSpans.reduce((acc, sp) => acc + Math.max(1, diffDays(sp.start, sp.end) + 1), 0);
    const w = eventWords(b, ev);
    const pages = eventPages(b, ev);
    const hours = Math.round(eventHours(b, ev) * 10) / 10;
    items.push({
      event_id: ev.id,
      book_id: b.id,
      title: b.title,
      author: b.author || null,
      cover_url: b.cover_url || null,
      series_name: b.series_name || null,
      series_order: b.series_order ?? null,
      genres: parseJsonArr(b.genres),
      moods: parseJsonArr(b.moods),
      format: ev.format,
      status: ev.status,
      dnf_percent: ev.status === 'dnf' ? (ev.dnf_percent || null) : null,
      rating: ev.rating || null,
      narration_rating: ev.narration_rating || null,
      notes: !ev.private && ev.notes ? String(ev.notes) : null,
      words: w.words || 0,
      words_estimated: !!w.estimated,
      pages: pages || 0,
      hours: hours || 0,
      started_at: rawStart,
      finished_at: ev.status === 'reading' ? null : rawEnd,
      start_in_year: clampedStart,
      end_in_year: clampedEnd,
      active_spans: activeSpans,
      pause_intervals: pauseInfo.intervals,
      is_paused: pauseInfo.isPaused,
      pause_count: pauseInfo.pauseCount,
      continues_from_prev: firstFull.start < yearStart,
      continues_to_next: lastFull.end > yearEnd,
      days: activeDaysTotal,
      days_in_year: activeDaysInYear,
      span_source: spanSource,
      is_imported: !!ev.is_imported,
    });
  }

  // Chronological, longest spans first on ties — optimal for week-row lane packing.
  items.sort((a, b) =>
    a.start_in_year.localeCompare(b.start_in_year)
    || b.days_in_year - a.days_in_year
    || a.event_id - b.event_id);

  // Day-level concurrency & active-day coverage across the year (excludes paused gaps).
  const dayCounts = new Map();
  let spans = 0, pins = 0, reading = 0;
  for (const it of items) {
    if (it.span_source === 'finish_only') pins++;
    else spans++;
    if (it.status === 'reading') reading++;
    for (const sp of it.active_spans) {
      const startMs = new Date(sp.start + 'T12:00:00Z').getTime();
      const endMs = new Date(sp.end + 'T12:00:00Z').getTime();
      for (let t = startMs; t <= endMs; t += 86_400_000) {
        const k = new Date(t).toISOString().slice(0, 10);
        dayCounts.set(k, (dayCounts.get(k) || 0) + 1);
      }
    }
  }
  let maxConcurrent = 0;
  for (const c of dayCounts.values()) if (c > maxConcurrent) maxConcurrent = c;

  res.json({
    year,
    member_name: member?.name || null,
    items,
    summary: {
      total: items.length,
      spans,
      pins,
      reading,
      excluded_imports: excludedImports,
      undated_count: undatedCount,
      active_days: dayCounts.size,
      max_concurrent: maxConcurrent,
    },
  });
});

export default r;
