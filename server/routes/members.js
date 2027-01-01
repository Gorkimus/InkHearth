import { Router } from 'express';
import { db, currentUserId } from '../db.js';
import { eventWords, eventPages, eventHours } from '../wordcount.js';
import { sharedBooks, indexBooksWithTiers, matchSummary, tasteMatch, globalMean, buildShelfIndex, matchOnShelf, avgRating } from './compare.js';
import { bookInfo } from '../metadata/book-info.js';
import { readingStreak } from '../streak.js';
import { notify } from '../notify.js';
import { bookSeries } from '../series.js';
import { titleKeys } from '../works.js';

const r = Router();

// Members (friend & family): everyone's profile is browsable by default
// (users.profile_public, default 1) — an opt-out toggle can flip it later.
// All endpoints require a session (the /api gate handles that).

const yearKey = (ev) =>
  ev.finished_at ? ev.finished_at.slice(0, 4) : ev.finished_year ? String(ev.finished_year) : null;

// Taste-match badge vs the signed-in viewer, for members who opted into
// comparisons (users.share_compare — the same gate as the Compare view; no
// other bypass). Needs 3+ commonly rated books before a percentage means
// anything. The pct is the calibrated score (adjusted cosine against each
// rater's global average, shrunk for sample size) — 50% means no signal.
function matchFor(memberId, viewerId, { shareCompare = null, viewerIndex = null, viewerMean = undefined } = {}) {
  if (memberId === viewerId) return null;
  const opted = shareCompare !== null
    ? shareCompare
    : db.prepare('SELECT share_compare FROM users WHERE id=?').get(memberId)?.share_compare;
  if (!opted) return null;
  const shared = sharedBooks(viewerId, memberId, viewerIndex);
  const vMean = viewerMean !== undefined ? viewerMean : globalMean(viewerId);
  const s = matchSummary(shared, tasteMatch(shared, vMean, globalMean(memberId)));
  return s.both_rated >= 3
    ? { pct: s.taste.pct, shared_rated: s.both_rated, shared_total: s.shared }
    : null;
}

// Directory: every account with a little life-sign data.
r.get('/members', (req, res) => {
  const uid = currentUserId();
  const members = db.prepare(`
    SELECT u.id, u.name, u.is_admin, u.profile_public, u.share_compare, 1 AS has_avatar,
      (SELECT COUNT(*) FROM books b WHERE b.user_id = u.id) AS books,
      (SELECT COUNT(*) FROM events e WHERE e.user_id = u.id AND e.status = 'finished') AS finished,
      (SELECT MAX(e2.created_at) FROM events e2 WHERE e2.user_id = u.id) AS last_active,
      (SELECT MAX(COALESCE(e3.finished_at, CAST(e3.finished_year AS TEXT)))
         FROM events e3 WHERE e3.user_id = u.id AND e3.status = 'finished') AS last_finished
    FROM users u
    WHERE u.profile_public = 1
    ORDER BY u.name COLLATE NOCASE`)
    .all();
  // Hoist the viewer's shelf index & global mean ONCE instead of recomputing
  // them for every member in the directory.
  const viewerIndex = indexBooksWithTiers(uid);
  const viewerMean = globalMean(uid);
  res.json({ members: members.map((m) => ({
    id: m.id,
    name: m.name,
    is_admin: !!m.is_admin,
    profile_public: !!m.profile_public,
    has_avatar: m.has_avatar,
    books: m.books,
    finished: m.finished,
    last_active: m.last_active,
    last_finished: m.last_finished,
    avg: avgRating(m.id),
    match: matchFor(m.id, uid, { shareCompare: !!m.share_compare, viewerIndex, viewerMean }),
  })) });
});

// ---- friends circle (viewer-private) ----
// A per-user set of members whose live reading shows up in the "together"
// surfaces. Stored in prefs JSON — no schema. The contents never leave the
// viewer's own API responses; being in someone's circle is invisible.

const readUserPrefs = (uid) => {
  try {
    return JSON.parse(db.prepare('SELECT prefs FROM users WHERE id=?').get(uid)?.prefs || '{}');
  } catch { return {}; }
};

const readCircle = (uid) => {
  const prefs = readUserPrefs(uid);
  return Array.isArray(prefs.circle) ? prefs.circle.map(Number).filter(Number.isInteger) : [];
};

export const readModalRatingsScope = (uid) =>
  readUserPrefs(uid).modal_ratings_scope === 'all' ? 'all' : 'circle';

r.get('/circle', (req, res) => {
  res.json({ ids: readCircle(currentUserId()) });
});

r.put('/circle', (req, res) => {
  const uid = currentUserId();
  const wanted = [...new Set((Array.isArray(req.body?.ids) ? req.body.ids : []).map(Number))]
    .filter((n) => Number.isInteger(n) && n > 0 && n !== uid)
    .slice(0, 12); // the together panel is a small strip, not the directory
  let ids = wanted;
  if (wanted.length) {
    const known = new Set(db.prepare(
      `SELECT id FROM users WHERE id IN (${wanted.map(() => '?').join(',')}) AND profile_public = 1`)
      .all(...wanted).map((x) => x.id));
    ids = wanted.filter((id) => known.has(id));
  }
  let prefs = {};
  try { prefs = JSON.parse(db.prepare('SELECT prefs FROM users WHERE id=?').get(uid)?.prefs || '{}'); } catch { /* fresh */ }
  prefs.circle = ids;
  db.prepare('UPDATE users SET prefs=? WHERE id=?').run(JSON.stringify(prefs), uid);
  res.json({ ids });
});

const TIER_RANK = { S: 0, A: 1, B: 2, C: 3, D: 4 };

// Member ratings for a single work (used by every book modal).
// Respects the viewer's Account pref `modal_ratings_scope`:
//   - 'circle' (default): only members in the viewer's starred circle AND profile_public = 1
//   - 'all': all members with profile_public = 1 (excluding viewer & excludeUserId)
// Only finished+rated entries (latest rated finish wins, so an unrated re-read
// never hides a tier) or DNFs (if never finished+rated) are returned.
export function circleRatingsForBook(uid, target, { excludeUserId = null } = {}) {
  if (!target) return [];
  const scope = readModalRatingsScope(uid);
  const circle = scope === 'circle'
    ? readCircle(uid).filter((id) => id !== uid && id !== excludeUserId)
    : [];
  if (scope === 'circle' && !circle.length) return [];
  const rawHc = target.hardcover_id;
  const hcId = rawHc != null && rawHc !== '' && Number.isFinite(Number(rawHc)) ? Number(rawHc) : null;
  const targetTitle = String(target.title || '').trim();
  if (hcId == null && !targetTitle) return [];
  const keys = targetTitle ? new Set(titleKeys(targetTitle, target.author || '')) : new Set();

  // Narrow candidate rows in SQL (using idx_books_hc / idx_books_title_ci)
  // rather than loading every book across the entire household on each modal click.
  const conds = [];
  const matchArgs = [];
  if (hcId != null) { conds.push('b.hardcover_id = ?'); matchArgs.push(hcId); }
  if (targetTitle) {
    const tLow = targetTitle.toLowerCase();
    conds.push('lower(b.title) = ?');
    matchArgs.push(tLow);
    const colonSeg = targetTitle.includes(':') ? targetTitle.split(':').pop().trim().toLowerCase() : '';
    if (colonSeg && colonSeg !== tLow) {
      conds.push('lower(b.title) = ?');
      matchArgs.push(colonSeg);
    }
    const baseWord = targetTitle.split(/[:(]/)[0].trim().toLowerCase();
    if (baseWord.length >= 3) {
      conds.push('lower(b.title) LIKE ?');
      matchArgs.push(`%${baseWord}%`);
    }
  }
  const matchSql = conds.length ? `AND (${conds.join(' OR ')})` : '';
  const rows = scope === 'circle'
    ? db.prepare(`
        SELECT b.id, b.user_id, b.hardcover_id, b.title, b.author, u.name
        FROM books b
        JOIN users u ON u.id = b.user_id
        WHERE b.user_id IN (${circle.map(() => '?').join(',')}) AND u.profile_public = 1
          ${matchSql}
      `).all(...circle, ...matchArgs)
    : db.prepare(`
        SELECT b.id, b.user_id, b.hardcover_id, b.title, b.author, u.name
        FROM books b
        JOIN users u ON u.id = b.user_id
        WHERE b.user_id != ? ${excludeUserId != null ? 'AND b.user_id != ?' : ''} AND u.profile_public = 1
          ${matchSql}
      `).all(...(excludeUserId != null ? [uid, excludeUserId] : [uid]), ...matchArgs);

  const byUser = new Map(); // user_id → { name, bookIds: number[] }
  const matchedBookIds = [];
  for (const row of rows) {
    const hcHit = hcId != null && row.hardcover_id != null && Number(row.hardcover_id) === hcId;
    const titleHit = !hcHit && keys.size > 0 && titleKeys(row.title, row.author).some((k) => keys.has(k));
    if (!hcHit && !titleHit) continue;
    matchedBookIds.push(row.id);
    let entry = byUser.get(row.user_id);
    if (!entry) { entry = { name: row.name, bookIds: [] }; byUser.set(row.user_id, entry); }
    entry.bookIds.push(row.id);
  }
  if (!matchedBookIds.length) return [];

  const events = db.prepare(`
    SELECT id, user_id, book_id, status, rating, dnf_percent
    FROM events
    WHERE book_id IN (${matchedBookIds.map(() => '?').join(',')})
      AND status IN ('finished', 'dnf')
    ORDER BY id DESC
  `).all(...matchedBookIds);

  const bestByUser = new Map(); // user_id → { ratedFinish?, dnf? }
  for (const ev of events) {
    let slot = bestByUser.get(ev.user_id);
    if (!slot) { slot = { ratedFinish: null, dnf: null }; bestByUser.set(ev.user_id, slot); }
    if (ev.status === 'finished' && ev.rating && !slot.ratedFinish) {
      slot.ratedFinish = ev;
    } else if (ev.status === 'dnf' && !slot.dnf) {
      slot.dnf = ev;
    }
  }

  const out = [];
  for (const [userId, info] of byUser) {
    const slot = bestByUser.get(userId);
    if (!slot) continue;
    if (slot.ratedFinish) {
      out.push({
        user_id: userId,
        name: info.name,
        book_id: slot.ratedFinish.book_id,
        status: 'finished',
        rating: slot.ratedFinish.rating,
        dnf_percent: null,
      });
    } else if (slot.dnf) {
      out.push({
        user_id: userId,
        name: info.name,
        book_id: slot.dnf.book_id,
        status: 'dnf',
        rating: slot.dnf.rating || null,
        dnf_percent: slot.dnf.dnf_percent ?? null,
      });
    }
  }

  return out.sort((a, b) => {
    const aRank = a.status === 'finished' ? (TIER_RANK[a.rating] ?? 5) : 6;
    const bRank = b.status === 'finished' ? (TIER_RANK[b.rating] ?? 5) : 6;
    return (aRank - bRank) || a.name.localeCompare(b.name);
  });
}

// Reading together: what the viewer's circle is mid-way through. Two gates
// stack — a member must be in the circle AND profile_public — and paused or
// >30-day untouched reads drop out (implicitly paused). Each row flags whether
// the book is already on the viewer's own shelf or queued in their TBR, so the
// UI can turn it into a one-tap follow-along.
// Registered before /members/:id, which would otherwise capture the path.
r.get('/members/reading-now', (req, res) => {
  const uid = currentUserId();
  const circle = readCircle(uid);
  if (!circle.length) return res.json({ readers: [] });
  const rows = db.prepare(`
    SELECT u.id AS member_id, u.name, 1 AS has_avatar,
           e.id AS event_id, e.percent, e.current_page, e.format,
           b.id AS book_id, b.title, b.author, b.cover_url, b.on_pause, b.hardcover_id, b.page_count
    FROM events e
    JOIN users u ON u.id = e.user_id
    JOIN books b ON b.id = e.book_id
    WHERE e.status = 'reading' AND u.profile_public = 1
      AND COALESCE(b.on_pause, 0) = 0
      AND COALESCE(e.progress_at, e.created_at) >= datetime('now', '-30 days')
      AND e.user_id IN (${circle.map(() => '?').join(',')})
    ORDER BY u.name COLLATE NOCASE, COALESCE(e.progress_at, e.created_at) DESC, e.percent DESC`).all(...circle);
  const shelf = buildShelfIndex(uid);
  // Per-member streak for the together strip — one lookup per distinct
  // member, not per row. Cheers ride along so rows can show a 👏 with its
  // count and whether the viewer already left one.
  const streaks = new Map();
  for (const id of new Set(rows.map((r) => r.member_id))) streaks.set(id, readingStreak(id).current);
  const cheers = cheersFor(rows.map((r) => r.event_id), uid);
  const readers = rows.map((row) => {
    const mine = matchOnShelf(shelf, row);
    const pct = row.format === 'read' && row.page_count && row.current_page != null
      ? Math.max(1, Math.min(99, Math.round((Math.min(row.current_page, row.page_count) / row.page_count) * 100)))
      : (row.percent ?? 0);
    return {
      member_id: row.member_id, name: row.name, has_avatar: !!row.has_avatar,
      event_id: row.event_id, book_id: row.book_id, hardcover_id: row.hardcover_id,
      title: row.title, author: row.author, cover_url: row.cover_url,
      format: row.format, percent: pct, on_pause: !!row.on_pause,
      is_self: row.member_id === uid,
      streak: streaks.get(row.member_id) || 0,
      in_my_library: !!mine, in_my_tbr: !!(mine && mine.in_tbr),
      ...(cheers.get(row.event_id) || { cheers: 0, cheered_by_me: false }),
    };
  });
  res.json({ readers });
});

// Existing 👏 reactions per event for the social rows — one grouped query,
// plus whether the viewer's own is among them.
function cheersFor(eventIds, uid) {
  const map = new Map();
  if (!eventIds.length) return map;
  const rows = db.prepare(`
    SELECT target_id, COUNT(*) AS n, MAX(user_id = ?) AS mine FROM reactions
    WHERE kind='event' AND target_id IN (${eventIds.map(() => '?').join(',')})
    GROUP BY target_id`).all(uid, ...eventIds);
  for (const row of rows) map.set(row.target_id, { cheers: row.n, cheered_by_me: !!row.mine });
  return map;
}

// Bump state for one member's queue: count, bumper names (tooltip fuel) and
// whether the viewer's own 👍 is among them. Shared with GET /tbr so the
// owner sees the encouragement on their own queue.
export function bumpsFor(ownerId, viewerId, bookIds) {
  const map = new Map();
  if (!bookIds?.length) return map;
  const rows = db.prepare(`
    SELECT tb.book_id, tb.user_id, u.name
    FROM tbr_bumps tb JOIN users u ON u.id = tb.user_id
    WHERE tb.owner_id=? AND tb.book_id IN (${bookIds.map(() => '?').join(',')})`)
    .all(ownerId, ...bookIds);
  for (const row of rows) {
    const b = map.get(row.book_id) || { bumps: 0, bumpers: [], bumped_by_me: false };
    b.bumps += 1;
    if (row.user_id === viewerId) b.bumped_by_me = true;
    else b.bumpers.push(row.name);
    map.set(row.book_id, b);
  }
  return map;
}

// Recent activity across the household — finished books and DNFs, newest first.
// `?circle=1` scopes to the viewer's circle; every row is enriched with the
// viewer's own relationship to the book (on shelf? queued?) so the feed can
// offer "TBR it too" instead of plain text.
r.get('/members/activity', (req, res) => {
  const uid = currentUserId();
  const circle = req.query.circle === '1' ? readCircle(uid) : null;
  if (circle && !circle.length) return res.json({ activity: [] });
  const circleSql = circle ? ` AND e.user_id IN (${circle.map(() => '?').join(',')})` : '';
  const rows = db.prepare(`
    SELECT e.id AS event_id, e.user_id, u.name AS user_name, b.id AS book_id, b.title, b.author,
           b.hardcover_id,
           e.rating, e.format, e.status, e.dnf_percent,
           COALESCE(e.finished_at, CAST(e.finished_year AS TEXT)) AS finished,
           e.created_at
    FROM events e
    JOIN users u ON u.id = e.user_id
    JOIN books b ON b.id = e.book_id
    WHERE e.status IN ('finished', 'dnf') AND u.profile_public = 1${circleSql}
    ORDER BY e.created_at DESC, e.id DESC
    LIMIT 25`).all(...(circle || []));
  const shelf = buildShelfIndex(uid);
  const cheers = cheersFor(rows.map((r) => r.event_id), uid);
  const activity = rows.map((a) => {
    const mine = matchOnShelf(shelf, a);
    return {
      ...a,
      ...(cheers.get(a.event_id) || { cheers: 0, cheered_by_me: false }),
      in_my_library: !!mine, in_my_tbr: !!(mine && mine.in_tbr),
    };
  });
  res.json({ activity });
});

// Search the household's shelves: one query across every searchable member's
// library, grouped per work so the answer reads "who has it and how they
// rated it". Field chips mirror Log a book's /search; privacy is the directory
// convention — profile_public members only, silently excluded, except you
// always search your own shelf. No share_compare gate: shelf + tiers are
// exactly what a public profile already shows.
const SHELF_FIELDS = ['all', 'title', 'author', 'series'];
const shelfNorm = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '');
const titleAuthorKey = (title, author) => `t:${shelfNorm(title)}|${shelfNorm(author)}`;

// Pick the consensus display string (title / author / cover / series) across
// copies of one work so a single member's typo (e.g. "Blade itself" sorting
// alphabetically before "The Blade Itself") never hijacks the card. Majority
// count wins; ties prefer Hardcover-sourced copies, then non-manual copies,
// then the viewer's own copy, then longer/lexicographical for determinism.
function pickConsensus(rows, uid, getter) {
  const buckets = new Map();
  for (const row of rows) {
    const raw = getter(row);
    const val = typeof raw === 'string' ? raw.trim() : null;
    if (!val) continue;
    let b = buckets.get(val);
    if (!b) {
      b = { val, count: 0, hc: 0, nonManual: 0, isSelf: 0 };
      buckets.set(val, b);
    }
    b.count += 1;
    if (row.source_provider === 'hardcover') b.hc += 1;
    if (row.source_provider && row.source_provider !== 'manual') b.nonManual += 1;
    if (row.user_id === uid) b.isSelf = 1;
  }
  if (!buckets.size) return null;
  return [...buckets.values()].sort((a, b) =>
    (b.count - a.count)
    || (b.hc - a.hc)
    || (b.nonManual - a.nonManual)
    || (b.isSelf - a.isSelf)
    || (b.val.length - a.val.length)
    || a.val.localeCompare(b.val))[0].val;
}

// Pick the display series_name + series_order for a grouped work. When a query
// matched a specific series name (especially in `series` mode), surface that
// matched series and its order rather than an unrelated series from another
// copy. Otherwise pick the consensus primary series across copies.
function pickGroupSeries(rows, uid, ql, field) {
  const entries = [];
  for (const row of rows) {
    const list = bookSeries(row);
    list.forEach((s, idx) => entries.push({ row, name: s.name, order: s.order, primary: idx === 0 }));
  }
  if (!entries.length) return { series_name: null, series_order: null };

  let pool = entries;
  if (ql && (field === 'series' || field === 'all')) {
    const matched = entries.filter((e) => e.name.toLowerCase().includes(ql));
    if (matched.length) pool = matched;
  }

  const chosenName = pickConsensus(
    pool.map((e) => ({ ...e.row, _series: e.name })),
    uid,
    (r) => r._series,
  );
  if (!chosenName) return { series_name: null, series_order: null };
  const chosenKey = chosenName.toLowerCase();
  let bestOrder = null;
  for (const e of entries) {
    if (e.name.toLowerCase() !== chosenKey) continue;
    if (e.order != null && (bestOrder == null || e.order < bestOrder)) bestOrder = e.order;
  }
  return { series_name: chosenName, series_order: bestOrder };
}

// Hydrate full book + latest-event rows for a specific list of book IDs,
// chunking IN-lists to stay well under SQLite's 999-parameter ceiling.
function hydrateBookRows(bookIds) {
  if (!bookIds.length) return [];
  const out = [];
  const CHUNK = 500;
  for (let i = 0; i < bookIds.length; i += CHUNK) {
    const slice = bookIds.slice(i, i + CHUNK);
    const rows = db.prepare(`
      SELECT b.id AS book_id, b.user_id, u.name, 1 AS has_avatar,
             b.hardcover_id, b.title, b.author, b.series_name, b.series_order, b.series,
             b.published_year, b.cover_url, b.source_provider,
             (SELECT e.rating FROM events e WHERE e.book_id = b.id AND e.rating IS NOT NULL
              ORDER BY e.id DESC LIMIT 1) AS rating,
             (SELECT e.format FROM events e WHERE e.book_id = b.id
              ORDER BY e.id DESC LIMIT 1) AS format,
             (SELECT e.status FROM events e WHERE e.book_id = b.id
              ORDER BY e.id DESC LIMIT 1) AS status,
             (SELECT MAX(COALESCE(e2.finished_at, CAST(e2.finished_year AS TEXT)))
                FROM events e2 WHERE e2.book_id = b.id AND e2.status = 'finished') AS finished
      FROM books b
      JOIN users u ON u.id = b.user_id
      WHERE b.id IN (${slice.map(() => '?').join(',')})`).all(...slice);
    out.push(...rows);
  }
  return out;
}

// Group hydrated book rows into work cards with consensus metadata and
// deduplicated owner chips. Copies with a `hardcover_id` group under `hc:<id>`;
// copies without one bridge into an existing `hc:<id>` group if their
// normalized title+author matches, otherwise group under `t:<title>|<author>`.
function buildWorkGroups(rows, uid, { ql = '', field = 'all' } = {}) {
  const owner = (row) => ({
    member_id: row.user_id, name: row.name, has_avatar: !!row.has_avatar,
    // The member's own copy id — owner chips deep-link into the preview
    // modal (notes + chatter) for exactly this person + book.
    book_id: row.book_id,
    rating: row.rating, format: row.format, status: row.status, finished: row.finished,
    is_self: row.user_id === uid,
  });

  // Map normalized title+author -> hc key when any copy carries a hardcover_id,
  // so a member whose copy lacks hardcover_id still merges into the same card.
  const tkToHc = new Map();
  for (const row of rows) {
    if (row.hardcover_id != null) {
      const tk = titleAuthorKey(row.title, row.author);
      if (tk !== 't:|' && !tkToHc.has(tk)) tkToHc.set(tk, `hc:${row.hardcover_id}`);
    }
  }

  const buckets = new Map();
  for (const row of rows) {
    const tk = titleAuthorKey(row.title, row.author);
    const key = row.hardcover_id != null
      ? `hc:${row.hardcover_id}`
      : (tkToHc.get(tk) || tk);
    if (!buckets.has(key)) buckets.set(key, []);
    buckets.get(key).push(row);
  }

  const results = [];
  for (const [key, gRows] of buckets) {
    const hardcover_id = gRows.find((r) => r.hardcover_id != null)?.hardcover_id ?? null;
    const title = pickConsensus(gRows, uid, (r) => r.title) || gRows[0].title;
    const author = pickConsensus(gRows, uid, (r) => r.author);
    const cover_url = pickConsensus(gRows, uid, (r) => r.cover_url);
    const { series_name, series_order } = pickGroupSeries(gRows, uid, ql, field);
    let published_year = null;
    for (const r of gRows) {
      if (r.published_year != null && (published_year == null || r.published_year < published_year)) {
        published_year = r.published_year;
      }
    }
    const ownersByMember = new Map();
    for (const row of gRows) {
      const have = ownersByMember.get(row.user_id);
      if (have) {
        if (!have.rating && row.rating) ownersByMember.set(row.user_id, owner(row));
        continue;
      }
      ownersByMember.set(row.user_id, owner(row));
    }
    const owners = [...ownersByMember.values()]
      .sort((a, b) => (b.is_self - a.is_self) || a.name.localeCompare(b.name));
    results.push({
      key, hardcover_id, title, author,
      series_name, series_order, published_year, cover_url, owners,
    });
  }
  return results.sort((a, b) => (b.owners.length - a.owners.length) || a.title.localeCompare(b.title));
}

// The shelf half of unified search (exported for GET /search/unified): the
// same query + work-grouping the members page serves, plus the work keys the
// merge needs (hardcover_id) and the display fields it can back up
// (series_order, published_year — MIN non-null across a work's copies).
//
// Two-phase hydration: Phase 1 finds which *works* match `q` on any searchable
// shelf; Phase 2 hydrates *every* searchable household copy of those works so
// divergent local metadata (e.g. "Secret Projects" vs "Hoid's Travails", or
// "Blade itself" vs "The Blade Itself") never drops other owners from the card.
export function searchShelves(uid, q, field = 'all') {
  q = String(q || '').trim();
  if (q.length < 2 || !SHELF_FIELDS.includes(field)) return { results: [], searched: 0 };
  const ql = q.toLowerCase();

  // Lightweight scan of searchable shelves (no event subqueries yet).
  const allRows = db.prepare(`
    SELECT b.id, b.hardcover_id, b.title, b.author, b.series_name, b.series_order, b.series
    FROM books b
    JOIN users u ON u.id = b.user_id
    WHERE u.profile_public = 1 OR u.id = ?`).all(uid);

  const matchedHc = new Set();
  const matchedTk = new Set();
  for (const row of allRows) {
    const titleHit = (row.title || '').toLowerCase().includes(ql);
    const authorHit = (row.author || '').toLowerCase().includes(ql);
    const seriesHit = bookSeries(row).some((s) => s.name.toLowerCase().includes(ql));
    const hit = field === 'all' ? (titleHit || authorHit || seriesHit)
      : field === 'title' ? titleHit
      : field === 'author' ? authorHit
      : seriesHit;
    if (!hit) continue;
    if (row.hardcover_id != null) matchedHc.add(row.hardcover_id);
    const tk = titleAuthorKey(row.title, row.author);
    if (tk !== 't:|') matchedTk.add(tk);
  }

  const searched = db.prepare(
    'SELECT COUNT(*) AS n FROM users WHERE profile_public = 1 OR id = ?').get(uid).n;
  if (!matchedHc.size && !matchedTk.size) return { results: [], searched };

  // Expand to every searchable copy belonging to any matched work.
  const matchedBookIds = [];
  for (const row of allRows) {
    if ((row.hardcover_id != null && matchedHc.has(row.hardcover_id))
      || matchedTk.has(titleAuthorKey(row.title, row.author))) {
      matchedBookIds.push(row.id);
    }
  }

  const hydrated = hydrateBookRows(matchedBookIds);
  const results = buildWorkGroups(hydrated, uid, { ql, field });
  return { results, searched };
}

// Second-pass hydration for GET /search/unified: when an external catalog hit
// matched a query that *no* local copy carried in its own text fields (e.g.
// searching "Cosmere" before anyone refreshed their local series tags), check
// whether any searchable household shelf already owns that work and promote
// it out of `catalogs` into `shelves` with all its owner chips.
export function hydrateCatalogMatches(uid, catalogs, { q = '', field = 'all' } = {}) {
  if (!catalogs?.length) return { promoted: [], catalogs: [] };
  const catalogHc = new Set();
  const catalogTk = new Set();
  const extKeyFor = (ext) => {
    const hcId = ext?.provider === 'hardcover' && /^\d+$/.test(String(ext.source_id || ''))
      ? Number(ext.source_id) : null;
    const tk = titleAuthorKey(ext?.title, ext?.author);
    return { hcId, tk };
  };
  for (const ext of catalogs) {
    const { hcId, tk } = extKeyFor(ext);
    if (hcId != null) catalogHc.add(hcId);
    if (tk !== 't:|') catalogTk.add(tk);
  }
  if (!catalogHc.size && !catalogTk.size) return { promoted: [], catalogs };

  const allRows = db.prepare(`
    SELECT b.id, b.hardcover_id, b.title, b.author
    FROM books b
    JOIN users u ON u.id = b.user_id
    WHERE u.profile_public = 1 OR u.id = ?`).all(uid);

  const hitHc = new Set();
  const hitTk = new Set();
  const matchedBookIds = [];
  for (const row of allRows) {
    const tk = titleAuthorKey(row.title, row.author);
    if ((row.hardcover_id != null && catalogHc.has(row.hardcover_id)) || catalogTk.has(tk)) {
      if (row.hardcover_id != null) hitHc.add(row.hardcover_id);
      if (tk !== 't:|') hitTk.add(tk);
    }
  }
  if (!hitHc.size && !hitTk.size) return { promoted: [], catalogs };

  // Expand to every copy of each matched work (including copies whose title
  // differs from the catalog hit as long as they share hardcover_id).
  for (const row of allRows) {
    if ((row.hardcover_id != null && hitHc.has(row.hardcover_id))
      || hitTk.has(titleAuthorKey(row.title, row.author))) {
      matchedBookIds.push(row.id);
    }
  }

  const groups = buildWorkGroups(hydrateBookRows(matchedBookIds), uid, {
    ql: String(q || '').trim().toLowerCase(),
    field,
  });
  const byKey = new Map();
  const promoted = [];
  for (const g of groups) {
    const item = { ...g, local: true };
    promoted.push(item);
    if (g.hardcover_id != null) byKey.set(`hc:${g.hardcover_id}`, item);
    const tk = titleAuthorKey(g.title, g.author);
    if (tk !== 't:|') byKey.set(tk, item);
  }

  const remaining = [];
  for (const ext of catalogs) {
    const { hcId, tk } = extKeyFor(ext);
    const hit = (hcId != null ? byKey.get(`hc:${hcId}`) : null) || byKey.get(tk);
    if (hit) {
      if (!hit.cover_url && ext.cover_url) hit.cover_url = ext.cover_url;
      if (hit.published_year == null && ext.published_year != null) hit.published_year = ext.published_year;
      if (!hit.page_count && ext.page_count) hit.page_count = ext.page_count;
      if (field === 'series' && hit.series_order == null && ext.series_order != null) {
        hit.series_order = ext.series_order;
      }
      continue;
    }
    remaining.push(ext);
  }
  return { promoted, catalogs: remaining };
}

r.get('/members/search', (req, res) => {
  res.json(searchShelves(currentUserId(), req.query.q, req.query.field));
});

// A member's TBR, as seen by the household: the queue they're working
// through, each entry carrying the bumps it has gathered. Same privacy gate
// as the profile itself (profile_public; the owner always sees their own —
// though their real home for it is #tbr).
r.get('/members/:id/tbr', (req, res) => {
  const uid = currentUserId();
  const member = db.prepare('SELECT id, name, profile_public, 1 AS has_avatar FROM users WHERE id=?')
    .get(req.params.id);
  if (!member) return res.status(404).json({ error: 'no such member' });
  if (!member.profile_public && member.id !== uid) {
    return res.status(403).json({ error: `${member.name} keeps their profile private` });
  }
  const entries = db.prepare(`
    SELECT t.book_id, t.is_next_up, t.added_at,
           b.title, b.author, b.series_name, b.series_order, b.cover_url
    FROM tbr t JOIN books b ON b.id = t.book_id
    WHERE t.user_id=? AND t.status='queued'
    ORDER BY (t.priority = 0) ASC, t.priority ASC, t.is_next_up DESC, t.added_at DESC`).all(member.id);
  const bumps = bumpsFor(member.id, uid, entries.map((e) => e.book_id));
  res.json({
    member: { id: member.id, name: member.name, has_avatar: !!member.has_avatar },
    is_self: member.id === uid,
    entries: entries.map((e) => ({
      ...e,
      is_next_up: !!e.is_next_up,
      ...(bumps.get(e.book_id) || { bumps: 0, bumpers: [], bumped_by_me: false }),
    })),
  });
});

// Bump a queued book: one 👍 per member per book, click again to take it
// back. Rings the owner's bell once per bump (notify's 24h dedupe absorbs
// off/on/off churn), and only ever on a book that is genuinely queued.
r.post('/members/:id/tbr/bump', (req, res) => {
  const uid = currentUserId();
  const member = db.prepare('SELECT id, name, profile_public FROM users WHERE id=?')
    .get(req.params.id);
  if (!member) return res.status(404).json({ error: 'no such member' });
  if (member.id === uid) return res.status(400).json({ error: 'that queue is your own — no bumping yourself' });
  if (!member.profile_public) {
    return res.status(403).json({ error: `${member.name} keeps their profile private` });
  }
  const bookId = Number(req.body?.book_id);
  if (!Number.isInteger(bookId)) return res.status(400).json({ error: 'book_id required' });
  const entry = db.prepare(`
    SELECT b.id AS book_id, b.title, b.author
    FROM tbr t JOIN books b ON b.id = t.book_id
    WHERE t.user_id=? AND t.book_id=? AND t.status='queued'`)
    .get(member.id, bookId);
  if (!entry) return res.status(404).json({ error: 'not in their tbr' });
  const mine = db.prepare('SELECT id FROM tbr_bumps WHERE owner_id=? AND book_id=? AND user_id=?')
    .get(member.id, bookId, uid);
  if (mine) {
    db.prepare('DELETE FROM tbr_bumps WHERE id=?').run(mine.id);
  } else {
    db.prepare('INSERT INTO tbr_bumps (owner_id, book_id, user_id) VALUES (?,?,?)')
      .run(member.id, bookId, uid);
    notify(member.id, 'bump', { book_id: bookId, title: entry.title, author: entry.author || null }, uid);
  }
  const { bumps } = db.prepare('SELECT COUNT(*) AS bumps FROM tbr_bumps WHERE owner_id=? AND book_id=?')
    .get(member.id, bookId);
  res.json({ bumped: !mine, bumps });
});

// One member's browsable profile: books with tiers, series rollups, lite stats.
r.get('/members/:id', (req, res) => {
  const uid = currentUserId();
  const member = db.prepare('SELECT id, name, is_admin, profile_public, share_compare, created_at, 1 AS has_avatar FROM users WHERE id=?')
    .get(req.params.id);
  if (!member) return res.status(404).json({ error: 'no such member' });
  if (!member.profile_public && member.id !== uid) {
    return res.status(403).json({ error: `${member.name} keeps their profile private` });
  }
  const match = matchFor(member.id, uid, { shareCompare: !!member.share_compare });

  // Per-book viewer relation: hide the copy-buttons for books already on the
  // viewer's shelf (read ones get a checkmark, owned-unread ones keep only
  // ✅ Read — logging your own copy never duplicates the book).
  const shelf = buildShelfIndex(uid);

  // Single load of member's books + events (no duplicate books scan or 4×
  // correlated subqueries per book).
  const fullBooks = db.prepare('SELECT * FROM books WHERE user_id=? ORDER BY created_at DESC, id DESC').all(member.id);
  const events = db.prepare('SELECT * FROM events WHERE user_id=? ORDER BY id DESC').all(member.id);
  const bById = new Map(fullBooks.map((b) => [b.id, b]));
  const latestByBook = new Map(); // book_id -> { rating, format, status, last_finished }
  const stats = { books_read: 0, words: 0, pages: 0, hours: 0 };
  const TIER = [null, 'D', 'C', 'B', 'A', 'S'];
  const scoreBy = { S: 5, A: 4, B: 3, C: 2, D: 1 };
  const seriesAgg = new Map();
  for (const ev of events) {
    let slot = latestByBook.get(ev.book_id);
    if (!slot) {
      slot = { rating: null, format: ev.format, status: ev.status, last_finished: null };
      latestByBook.set(ev.book_id, slot);
    }
    if (!slot.rating && ev.rating) slot.rating = ev.rating;
    const fin = ev.finished_at || (ev.finished_year != null ? String(ev.finished_year) : null);
    if (fin && (!slot.last_finished || fin > slot.last_finished)) slot.last_finished = fin;

    if (ev.status !== 'finished' && ev.status !== 'dnf') continue;
    const b = bById.get(ev.book_id);
    if (!b) continue;
    stats.books_read += 1;
    stats.words += eventWords(b, ev).words;
    stats.pages += eventPages(b, ev);
    stats.hours += eventHours(b, ev);
    if (ev.rating) {
      for (const sr of bookSeries(b)) {
        const s = seriesAgg.get(sr.name) || { series: sr.name, books: 0, score: 0 };
        s.books += 1;
        s.score += scoreBy[ev.rating];
        seriesAgg.set(sr.name, s);
      }
    }
  }
  const series = [...seriesAgg.values()]
    .filter((s) => s.books >= 2)
    .sort((a, b) => b.score / b.books - a.score / a.books)
    .map((s) => ({ series: s.series, books: s.books, avg_tier: TIER[Math.round(s.score / s.books)] }));

  res.json({
    member: { id: member.id, name: member.name, is_admin: !!member.is_admin, joined: member.created_at, has_avatar: !!member.has_avatar, avg: avgRating(member.id) },
    is_self: member.id === uid,
    match,
    stats: { ...stats, words: Math.round(stats.words), hours: Math.round(stats.hours * 10) / 10 },
    series,
    books: fullBooks.map((b) => {
      const evInfo = latestByBook.get(b.id);
      const mine = matchOnShelf(shelf, b);
      return {
        book_id: b.id, title: b.title, author: b.author,
        series_name: b.series_name, series_order: b.series_order, series: bookSeries(b),
        hardcover_id: b.hardcover_id, cover_url: b.cover_url,
        page_count: b.page_count, audio_runtime_minutes: b.audio_runtime_minutes,
        rating: evInfo?.rating || null, format: evInfo?.format || null,
        status: evInfo?.status || null, last_finished: evInfo?.last_finished || null,
        in_my_library: !!mine, in_my_tbr: !!(mine && mine.in_tbr), read_by_me: !!(mine && mine.read_by_me),
      };
    }),
  });
});

// Catalog details for one book on a member's shelf — the same lazy payload
// the recommendation cards' "More info" uses. Gated by the member's
// profile_public exactly like the profile itself; the Hardcover fetch is
// paced and cached in book-info, so a whole-shelf browse costs nothing
// until a book is actually clicked.
r.get('/members/:id/books/:bookId/info', async (req, res, next) => {
  try {
    const uid = currentUserId();
    const member = db.prepare('SELECT id, name, profile_public FROM users WHERE id=?')
      .get(req.params.id);
    if (!member) return res.status(404).json({ error: 'no such member' });
    if (!member.profile_public && member.id !== uid) {
      return res.status(403).json({ error: `${member.name} keeps their profile private` });
    }
    const book = db.prepare('SELECT * FROM books WHERE id=? AND user_id=?')
      .get(req.params.bookId, member.id);
    if (!book) return res.status(404).json({ error: 'book not found' });
    const info = book.hardcover_id ? await bookInfo(book.hardcover_id) : null;
    // The viewer's own copy of the same work, if any (hardcover anchor first,
    // then the normalized title+author key) — the preview modal's
    // add-to-library actions only appear for books they don't already have.
    const mine = db.prepare('SELECT id, title, author, hardcover_id FROM books WHERE user_id=?').all(uid)
      .find((x) => (book.hardcover_id != null && x.hardcover_id === book.hardcover_id)
        || (shelfNorm(x.title) === shelfNorm(book.title) && shelfNorm(x.author) === shelfNorm(book.author)));
    // Shared notes: public by default (events.private=0), 🔒 opts an entry
    // out. Rides the same profile_public gate as everything else here.
    const notes = db.prepare(`SELECT notes, rating, format, finished_at, finished_year
      FROM events WHERE book_id=? AND user_id=? AND private=0 AND notes IS NOT NULL
      ORDER BY id DESC`).all(book.id, member.id);
    res.json({
      hardcover_id: book.hardcover_id || null,
      title: book.title,
      author: book.author,
      description: info?.description || null,
      slug: info?.slug || null,
      genres: info?.genres || [],
      moods: info?.moods || [],
      // Local values win: they're what the shelf row already shows.
      page_count: book.page_count || info?.page_count || null,
      audio_runtime_minutes: book.audio_runtime_minutes || info?.audio_runtime_minutes || null,
      published_year: book.published_year || info?.published_year || null,
      series_name: book.series_name || info?.series_name || null,
      series_order: book.series_order ?? info?.series_order ?? null,
      series: bookSeries(book),
      in_my_library: !!mine,
      notes,
      circle_ratings: circleRatingsForBook(uid, book, { excludeUserId: member.id }),
      circle_ratings_scope: readModalRatingsScope(uid),
    });
  } catch (err) {
    next(err);
  }
});

export default r;
