// Admin Library Health diagnostics, local repairs (legacy series sync,
// transactional duplicate merger), dry-run previews, and free multi-source
// gap-fill job (Apple Books, Open Library, Google Books, Audnexus — zero
// Hardcover quota).
import { db, withTx } from '../db.js';
import { invalidateWorkGraph, titleKeys } from '../works.js';
import { normalizeSeries, bookSeries, normSeriesKey } from '../series.js';
import { bookAuthors, mergeCoAuthors } from '../authors.js';
import { parseJsonArr } from '../jsonarr.js';
import { mapGenres } from '../genres-vocab.js';
import {
  isFieldLocked,
  parseLockedFields,
  serializeLockedFields,
  syncCoverLocked,
} from '../locks.js';
import { candidateAgreesWithAnchor } from '../metadata/agreement.js';
import { searchGoogleBooks } from '../metadata/google-books.js';
import { searchOpenLibrary } from '../metadata/openlibrary.js';
import { lookupAudibleAudio } from '../metadata/audible-search.js';
import { lookupItunesBook } from '../metadata/itunes.js';
import { seriesRosters, hardcoverEnabled } from '../metadata/hardcover.js';
import { hcDailyCapped, hcDailyCap, hcReserveReached, hcQuotaSummary } from '../metadata/hardcover-import.js';
import { selectBookRefreshTargets, runBookRefresh } from '../imports/book-refresh.js';
import { seriesCacheKey } from '../series-roster.js';
import { getHcCatchupConfig, updateHcCatchupConfig } from '../settings.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const count = (sql, ...args) => db.prepare(sql).get(...args).n;

const cleanIsbn13 = (v) => {
  const digits = String(v || '').replace(/[^0-9]/g, '');
  return digits.length === 13 ? digits : null;
};

const cleanAsin = (v) => {
  const s = String(v || '').trim().toUpperCase();
  return /^[A-Z0-9]{10}$/.test(s) ? s : null;
};

const GAP_WHERE = {
  missing_covers: "(b.cover_url IS NULL OR b.cover_url='')",
  missing_lengths: '(b.word_count IS NULL AND b.page_count IS NULL AND b.audio_runtime_minutes IS NULL)',
  missing_genres: "(b.genres IS NULL OR b.genres='' OR b.genres='[]')",
  missing_moods: "(b.moods IS NULL OR b.moods='' OR b.moods='[]')",
  missing_pub_year: 'b.published_year IS NULL',
  unmatched_hc: 'b.hardcover_id IS NULL AND COALESCE(b.hardcover_excluded,0)=0',
  legacy_series: "b.series_name IS NOT NULL AND b.series_name<>'' AND (b.series IS NULL OR b.series='' OR b.series='[]')",
};

const FREE_FILL_KINDS = ['missing_covers', 'missing_lengths', 'missing_genres', 'missing_pub_year'];
const FREE_FILL_COOLDOWN_DAYS = 30;
const FREE_FILL_COOLDOWN_SQL = `(b.free_gap_filled_at IS NULL OR b.free_gap_filled_at <= datetime('now', '-${FREE_FILL_COOLDOWN_DAYS} days'))`;
const FREE_FILL_PRIORITY_ORDER = `
  CASE
    WHEN ${GAP_WHERE.missing_covers} OR ${GAP_WHERE.missing_lengths} THEN 0
    WHEN ${GAP_WHERE.missing_pub_year} THEN 1
    ELSE 2
  END ASC,
  (SELECT COUNT(*) FROM events e WHERE e.book_id=b.id) DESC,
  b.id DESC`;

const MERGE_FILL_COLS = [
  'cover_url', 'page_count', 'word_count', 'audio_runtime_minutes',
  'published_year', 'hardcover_id', 'isbn13', 'asin', 'narrator',
];

function primarySeriesInfo(b) {
  const primary = bookSeries(b)[0];
  if (!primary?.name) return { nameKey: '', order: null };
  return { nameKey: normSeriesKey(primary.name), order: primary.order };
}

// Refuse to pair two books as duplicates when both have non-null series_order
// in the same normalized primary series_name and their order values differ,
// UNLESS they share the exact same non-null hardcover_id.
function conflictsOnSeriesOrder(a, b) {
  if (a.hardcover_id && b.hardcover_id && Number(a.hardcover_id) === Number(b.hardcover_id)) {
    return false;
  }
  const sa = primarySeriesInfo(a);
  const sb = primarySeriesInfo(b);
  if (!sa.nameKey || !sb.nameKey || sa.nameKey !== sb.nameKey) return false;
  if (sa.order === null || sb.order === null) return false;
  return sa.order !== sb.order;
}

export function findDuplicateGroups({ userId = null, limit = 100 } = {}) {
  const userClause = userId ? 'WHERE b.user_id=?' : '';
  const args = userId ? [userId] : [];
  const rows = db.prepare(`
    SELECT b.id, b.user_id, u.name AS user_name, b.title, b.author, b.cover_url,
           b.hardcover_id, b.hardcover_excluded, b.cover_locked, b.locked_fields,
           b.isbn13, b.asin, b.narrator, b.page_count, b.word_count,
           b.audio_runtime_minutes, b.series, b.series_name, b.series_order,
           b.published_year, b.source_provider, b.created_at,
           (SELECT COUNT(*) FROM events e WHERE e.book_id=b.id) AS events_count,
           (SELECT status FROM tbr t WHERE t.book_id=b.id LIMIT 1) AS tbr_status
    FROM books b JOIN users u ON u.id = b.user_id
    ${userClause}
    ORDER BY b.user_id, b.id`).all(...args).map((r) => ({
      ...r,
      hardcover_excluded: r.hardcover_excluded ? 1 : 0,
      locked_fields: parseLockedFields(r.locked_fields, r.cover_locked),
    }));

  // Union books per user that share either a non-null hardcover_id OR an
  // identical trimmed case-insensitive title (subject to series-order guard).
  const byUser = new Map();
  for (const r of rows) {
    if (!byUser.has(r.user_id)) byUser.set(r.user_id, []);
    byUser.get(r.user_id).push(r);
  }

  const groups = [];
  for (const [, list] of byUser) {
    const parent = new Map(list.map((b) => [b.id, b.id]));
    const members = new Map(list.map((b) => [b.id, [b]]));
    const find = (x) => {
      while (parent.get(x) !== x) {
        parent.set(x, parent.get(parent.get(x)));
        x = parent.get(x);
      }
      return x;
    };
    const unite = (a, b) => {
      const ra = find(a), rb = find(b);
      if (ra === rb) return;
      parent.set(rb, ra);
      members.get(ra).push(...members.get(rb));
      members.delete(rb);
    };

    // Pass 1: exact same non-null hardcover_id always pairs (overrides series-order guard).
    const byHc = new Map();
    for (const b of list) {
      if (b.hardcover_id) {
        if (byHc.has(b.hardcover_id)) unite(byHc.get(b.hardcover_id), b.id);
        else byHc.set(b.hardcover_id, b.id);
      }
    }

    // Pass 2: same trimmed case-insensitive title, refusing to merge clusters
    // containing two books with conflicting series_order in the same series.
    const byTitle = new Map();
    for (const b of list) {
      const tk = String(b.title || '').trim().toLowerCase();
      if (!tk) continue;
      const bucket = byTitle.get(tk);
      if (bucket) {
        for (const prev of bucket) {
          const ra = find(prev.id), rb = find(b.id);
          if (ra === rb) continue;
          const mA = members.get(ra) || [];
          const mB = members.get(rb) || [];
          const blocked = mA.some((x) => mB.some((y) => conflictsOnSeriesOrder(x, y)));
          if (!blocked) unite(ra, rb);
        }
        bucket.push(b);
      } else {
        byTitle.set(tk, [b]);
      }
    }

    const clusters = new Map();
    for (const b of list) {
      const root = find(b.id);
      if (!clusters.has(root)) clusters.set(root, []);
      clusters.get(root).push(b);
    }
    for (const books of clusters.values()) {
      if (books.length < 2) continue;
      const sameHc = books.some((a, i) => a.hardcover_id && books.some((b, j) => j > i && b.hardcover_id === a.hardcover_id));
      groups.push({
        user_id: books[0].user_id,
        user_name: books[0].user_name,
        reason: sameHc ? 'same Hardcover ID' : 'same title',
        books,
      });
    }
  }
  return { total: groups.length, groups: groups.slice(0, limit) };
}

// Reusable user-scoped duplicate finder for self-service library duplicate UI.
export function findUserDuplicates(userId) {
  const uid = Number(userId);
  if (!Number.isInteger(uid) || uid <= 0) return [];
  return findDuplicateGroups({ userId: uid, limit: 200 }).groups;
}

export function getLibraryHealthSummary() {
  const dupes = findDuplicateGroups({ limit: 500 });
  return {
    books: count('SELECT COUNT(*) n FROM books'),
    events: count('SELECT COUNT(*) n FROM events'),
    missing_covers: count(`SELECT COUNT(*) n FROM books b WHERE ${GAP_WHERE.missing_covers}`),
    missing_lengths: count(`SELECT COUNT(*) n FROM books b WHERE ${GAP_WHERE.missing_lengths}`),
    missing_genres: count(`SELECT COUNT(*) n FROM books b WHERE ${GAP_WHERE.missing_genres}`),
    missing_series: count('SELECT COUNT(*) n FROM books WHERE series_name IS NULL'),
    missing_moods: count(`SELECT COUNT(*) n FROM books b WHERE ${GAP_WHERE.missing_moods}`),
    missing_pub_year: count(`SELECT COUNT(*) n FROM books b WHERE ${GAP_WHERE.missing_pub_year}`),
    unmatched_hc: count(`SELECT COUNT(*) n FROM books b WHERE ${GAP_WHERE.unmatched_hc}`),
    legacy_series: count(`SELECT COUNT(*) n FROM books b WHERE ${GAP_WHERE.legacy_series}`),
    duplicate_groups: dupes.total,
    caches: {
      metadata_cache: count('SELECT COUNT(*) n FROM metadata_cache'),
      hc_misses: count('SELECT COUNT(*) n FROM hc_misses'),
      series_cache: count('SELECT COUNT(*) n FROM series_cache'),
      stale_series_cache: count("SELECT COUNT(*) n FROM series_cache WHERE fetched_at <= datetime('now','-7 days')"),
    },
  };
}

export function listLibraryHealthItems(kind, { userId = null, limit = 100 } = {}) {
  const cap = Math.max(1, Math.min(200, Number(limit) || 100));
  const uid = userId && Number.isInteger(Number(userId)) ? Number(userId) : null;
  if (kind === 'duplicates') {
    return { kind, ...findDuplicateGroups({ userId: uid, limit: cap }) };
  }
  const where = GAP_WHERE[kind];
  if (!where) return null;
  const uidSql = uid ? ' AND b.user_id=?' : '';
  const args = uid ? [uid] : [];
  const total = count(`SELECT COUNT(*) n FROM books b WHERE ${where}${uidSql}`, ...args);
  const items = db.prepare(`
    SELECT b.id, b.user_id, u.name AS user_name, b.title, b.author, b.cover_url,
           b.hardcover_id, b.hardcover_excluded, b.cover_locked, b.locked_fields,
           b.isbn13, b.asin, b.narrator, b.page_count, b.word_count,
           b.audio_runtime_minutes, b.published_year, b.series_name,
           b.series_order, b.source_provider,
           (SELECT COUNT(*) FROM events e WHERE e.book_id=b.id) AS events_count
    FROM books b JOIN users u ON u.id = b.user_id
    WHERE ${where}${uidSql}
    ORDER BY events_count DESC, b.id DESC
    LIMIT ?`).all(...args, cap).map((r) => ({
      ...r,
      hardcover_excluded: r.hardcover_excluded ? 1 : 0,
      locked_fields: parseLockedFields(r.locked_fields, r.cover_locked),
    }));
  return { kind, total, items };
}

// Local zero-API repair: populate books.series JSON for any row that still
// only has legacy series_name / series_order.
export function syncLegacySeries() {
  const rows = db.prepare(`
    SELECT id, series_name, series_order FROM books b
    WHERE ${GAP_WHERE.legacy_series}`).all();
  if (!rows.length) return { updated: 0 };
  const upd = db.prepare('UPDATE books SET series=?, series_name=?, series_order=? WHERE id=?');
  withTx(() => {
    for (const r of rows) {
      const norm = normalizeSeries(null, r.series_name, r.series_order);
      upd.run(JSON.stringify(norm.series), norm.series_name, norm.series_order, r.id);
    }
  });
  invalidateWorkGraph();
  return { updated: rows.length };
}

function summarizeBookForMerge(row) {
  return {
    id: row.id,
    user_id: row.user_id,
    title: row.title,
    author: row.author || null,
    authors: bookAuthors(row),
    narrator: row.narrator || null,
    series: bookSeries(row),
    published_year: row.published_year ?? null,
    page_count: row.page_count ?? null,
    word_count: row.word_count ?? null,
    audio_runtime_minutes: row.audio_runtime_minutes ?? null,
    genres: parseJsonArr(row.genres),
    moods: parseJsonArr(row.moods),
    tags: parseJsonArr(row.tags),
    cover_url: row.cover_url || null,
    hardcover_id: row.hardcover_id ?? null,
    isbn13: row.isbn13 || null,
    asin: row.asin || null,
    locked_fields: parseLockedFields(row.locked_fields, row.cover_locked),
    source_provider: row.source_provider || null,
  };
}

function computeMergePlan(keep, drop) {
  const patch = {};
  for (const col of MERGE_FILL_COLS) {
    if ((keep[col] === null || keep[col] === undefined || keep[col] === '') && drop[col] !== null && drop[col] !== undefined && drop[col] !== '') {
      patch[col] = drop[col];
    }
  }
  // Union multi-value arrays (genres, moods, tags, authors, series).
  for (const col of ['genres', 'moods', 'tags']) {
    const kArr = parseJsonArr(keep[col]);
    const dArr = parseJsonArr(drop[col]);
    const merged = [...new Set([...kArr, ...dArr])];
    if (merged.length > kArr.length) patch[col] = JSON.stringify(merged);
  }
  const mergedAuthors = mergeCoAuthors(bookAuthors(keep), bookAuthors(drop));
  if (mergedAuthors) {
    patch.author = mergedAuthors.join(', ');
    patch.authors = JSON.stringify(mergedAuthors);
  }
  const kSer = bookSeries(keep);
  const dSer = bookSeries(drop);
  if (dSer.length) {
    const norm = normalizeSeries([...kSer, ...dSer]);
    if (JSON.stringify(norm.series) !== JSON.stringify(kSer)) {
      patch.series = JSON.stringify(norm.series);
      patch.series_name = norm.series_name;
      patch.series_order = norm.series_order;
    }
  }
  // Union per-field locks and keep cover_locked synchronized.
  const keepLocks = parseLockedFields(keep.locked_fields, keep.cover_locked);
  const dropLocks = parseLockedFields(drop.locked_fields, drop.cover_locked);
  const mergedLocks = [...new Set([...keepLocks, ...dropLocks])];
  const keepLockSet = new Set(keepLocks);
  const locksChanged = mergedLocks.length !== keepLockSet.size
    || mergedLocks.some((f) => !keepLockSet.has(f));
  const serializedLocks = serializeLockedFields(mergedLocks);
  const syncedCover = syncCoverLocked(mergedLocks);
  if (locksChanged) {
    patch.locked_fields = serializedLocks;
  }
  if (syncedCover !== (keep.cover_locked ? 1 : 0)) {
    patch.cover_locked = syncedCover;
  }
  return { patch, mergedLocks };
}

// Read-only merge preview (used by both admin panel and self-service library).
export function previewMergeDuplicate(keepId, dropId, { requireUserId = null } = {}) {
  const kid = Number(keepId);
  const did = Number(dropId);
  if (!Number.isInteger(kid) || !Number.isInteger(did) || kid === did) {
    throw Object.assign(new Error('distinct keep_id and drop_id required'), { status: 400 });
  }
  const keep = db.prepare('SELECT * FROM books WHERE id=?').get(kid);
  const drop = db.prepare('SELECT * FROM books WHERE id=?').get(did);
  if (!keep || !drop) throw Object.assign(new Error('book not found'), { status: 404 });
  if (requireUserId !== null && requireUserId !== undefined) {
    const reqUid = Number(requireUserId);
    if (keep.user_id !== reqUid || drop.user_id !== reqUid) {
      throw Object.assign(new Error('books must belong to your account'), { status: 403 });
    }
  }
  if (keep.user_id !== drop.user_id) {
    throw Object.assign(new Error('books must belong to the same member'), { status: 400 });
  }

  const { patch, mergedLocks } = computeMergePlan(keep, drop);
  const effective = { ...keep, ...patch };

  const events = count('SELECT COUNT(*) n FROM events WHERE book_id=?', did);
  const keepTbr = db.prepare('SELECT id FROM tbr WHERE book_id=? LIMIT 1').get(kid);
  const dropTbr = db.prepare('SELECT id FROM tbr WHERE book_id=? LIMIT 1').get(did);
  const tbr = (!keepTbr && dropTbr) ? 1 : 0;
  const comments = count('SELECT COUNT(*) n FROM book_comments WHERE book_id=?', did);
  const other =
    count('SELECT COUNT(*) n FROM poll_options WHERE book_id=?', did) +
    count('SELECT COUNT(*) n FROM club_picks WHERE book_id=?', did) +
    count('SELECT COUNT(*) n FROM pick_participants WHERE book_id=?', did) +
    count('SELECT COUNT(*) n FROM kosync_docs WHERE book_id=?', did) +
    count('SELECT COUNT(*) n FROM tbr_bumps WHERE book_id=? AND user_id NOT IN (SELECT user_id FROM tbr_bumps WHERE book_id=?)', did, kid);

  return {
    keep: summarizeBookForMerge(keep),
    drop: summarizeBookForMerge(drop),
    merged: {
      title: effective.title,
      author: effective.author || null,
      authors: bookAuthors(effective),
      narrator: effective.narrator || null,
      series: bookSeries(effective),
      published_year: effective.published_year ?? null,
      page_count: effective.page_count ?? null,
      audio_runtime_minutes: effective.audio_runtime_minutes ?? null,
      genres: parseJsonArr(effective.genres),
      moods: parseJsonArr(effective.moods),
      tags: parseJsonArr(effective.tags),
      cover_url: effective.cover_url || null,
      hardcover_id: effective.hardcover_id ?? null,
      isbn13: effective.isbn13 || null,
      asin: effective.asin || null,
      locked_fields: mergedLocks,
    },
    fields_filled: Object.keys(patch),
    transfers: { events, tbr, comments, other },
  };
}

// Atomic same-user duplicate merger: backfills missing metadata onto keepId,
// unions locked_fields, migrates all events, TBR, social book pointers, and
// kosync_docs, then deletes dropId so no rating, finish, or comment link is
// ever lost.
export function mergeDuplicateBooks(keepId, dropId) {
  const kid = Number(keepId);
  const did = Number(dropId);
  if (!Number.isInteger(kid) || !Number.isInteger(did) || kid === did) {
    throw Object.assign(new Error('distinct keep_id and drop_id required'), { status: 400 });
  }
  return withTx(() => {
    const keep = db.prepare('SELECT * FROM books WHERE id=?').get(kid);
    const drop = db.prepare('SELECT * FROM books WHERE id=?').get(did);
    if (!keep || !drop) throw Object.assign(new Error('book not found'), { status: 404 });
    if (keep.user_id !== drop.user_id) {
      throw Object.assign(new Error('books must belong to the same member'), { status: 400 });
    }

    const { patch } = computeMergePlan(keep, drop);
    if (Object.keys(patch).length) {
      const cols = Object.keys(patch).map((c) => `${c}=?`).join(', ');
      db.prepare(`UPDATE books SET ${cols} WHERE id=?`).run(...Object.values(patch), kid);
    }

    const eventsMoved = db.prepare('UPDATE events SET book_id=? WHERE book_id=?').run(kid, did).changes;

    // TBR: keep existing TBR row on `keep`; otherwise adopt `drop`'s row.
    const keepTbr = db.prepare('SELECT id FROM tbr WHERE book_id=? LIMIT 1').get(kid);
    if (!keepTbr) {
      db.prepare('UPDATE tbr SET book_id=? WHERE book_id=?').run(kid, did);
    } else {
      db.prepare('DELETE FROM tbr WHERE book_id=?').run(did);
    }

    // Re-point social references and kosync mappings before deleting `drop`.
    for (const tbl of ['book_comments', 'poll_options', 'club_picks', 'pick_participants', 'kosync_docs']) {
      db.prepare(`UPDATE ${tbl} SET book_id=? WHERE book_id=?`).run(kid, did);
    }
    // tbr_bumps has UNIQUE(book_id, user_id): copy non-conflicting bumps first.
    const dropBumps = db.prepare('SELECT owner_id, user_id, created_at FROM tbr_bumps WHERE book_id=?').all(did);
    const insBump = db.prepare('INSERT OR IGNORE INTO tbr_bumps (book_id, owner_id, user_id, created_at) VALUES (?,?,?,?)');
    for (const b of dropBumps) insBump.run(kid, b.owner_id, b.user_id, b.created_at);
    db.prepare('DELETE FROM tbr_bumps WHERE book_id=?').run(did);

    db.prepare('DELETE FROM books WHERE id=?').run(did);
    invalidateWorkGraph();
    return { ok: true, keep_id: kid, dropped_id: did, events_moved: eventsMoved, fields_filled: Object.keys(patch) };
  });
}

// Dry-run preview for bulk health jobs (zero mutations, zero external API calls).
export function previewHealthJob({ job, kind = null, userId = null, limit = null } = {}) {
  const uid = userId && Number.isInteger(Number(userId)) ? Number(userId) : null;
  const uidSql = uid ? ' AND b.user_id=?' : '';
  const uidArgs = uid ? [uid] : [];

  if (job === 'free_gap_fill') {
    const effLimit = Math.max(1, Math.min(150, Number(limit) || 50));
    const effKind = typeof kind === 'string' && FREE_FILL_KINDS.includes(kind) ? kind : null;
    const gapSql = effKind ? GAP_WHERE[effKind]
      : `(${GAP_WHERE.missing_covers} OR ${GAP_WHERE.missing_lengths} OR ${GAP_WHERE.missing_pub_year} OR ${GAP_WHERE.missing_genres})`;
    const total_eligible = count(
      `SELECT COUNT(*) n FROM books b WHERE ${gapSql}${uidSql} AND ${FREE_FILL_COOLDOWN_SQL}`,
      ...uidArgs
    );
    const skipped_recent = count(
      `SELECT COUNT(*) n FROM books b WHERE ${gapSql}${uidSql} AND NOT ${FREE_FILL_COOLDOWN_SQL}`,
      ...uidArgs
    );
    const will_process = Math.min(total_eligible, effLimit);
    const sampleCap = Math.min(12, Math.max(1, effLimit));
    const rows = db.prepare(`
      SELECT b.id, b.user_id, u.name AS user_name, b.title, b.author,
             b.cover_url, b.cover_locked, b.locked_fields, b.page_count,
             b.audio_runtime_minutes, b.narrator, b.published_year, b.genres,
             b.isbn13, b.asin
      FROM books b JOIN users u ON u.id = b.user_id
      WHERE ${gapSql}${uidSql} AND ${FREE_FILL_COOLDOWN_SQL}
      ORDER BY ${FREE_FILL_PRIORITY_ORDER}
      LIMIT ?`).all(...uidArgs, sampleCap);
    const sample = rows.map((b) => {
      const missing = [];
      if (!b.cover_url && !isFieldLocked(b, 'cover')) missing.push('cover');
      if (!b.page_count && !isFieldLocked(b, 'page_count')) missing.push('pages');
      if (!b.audio_runtime_minutes && !isFieldLocked(b, 'audio_runtime_minutes')) missing.push('runtime');
      if (!b.published_year && !isFieldLocked(b, 'published_year')) missing.push('pub year');
      if (parseJsonArr(b.genres).length === 0 && !isFieldLocked(b, 'genres')) missing.push('genres');
      if (!missing.length) {
        if (!b.narrator && !isFieldLocked(b, 'narrator')) missing.push('narrator');
        if (!b.isbn13 && !isFieldLocked(b, 'isbn13')) missing.push('ISBN-13');
        if (!b.asin && !isFieldLocked(b, 'asin')) missing.push('ASIN');
      }
      return {
        id: b.id,
        user_id: b.user_id,
        user_name: b.user_name,
        title: b.title,
        author: b.author || null,
        missing,
      };
    });
    return {
      job,
      kind: effKind,
      total_eligible,
      skipped_recent,
      cooldown_days: FREE_FILL_COOLDOWN_DAYS,
      will_process,
      sample,
    };
  }

  if (job === 'book_refresh' || job === 'hc_catchup') {
    const cfg = getHcCatchupConfig();
    const retryDays = job === 'hc_catchup' ? cfg.retry_older_days : null;
    const { matched, unmatched } = selectBookRefreshTargets({
      only_missing: true,
      all_users: !uid,
      user_id: uid,
      retry_older_days: retryDays,
    });
    const combined = [...matched, ...unmatched];
    const total_eligible = combined.length;
    const effLimit = limit && Number(limit) > 0 ? Math.max(1, Number(limit)) : null;
    const will_process = effLimit ? Math.min(total_eligible, effLimit) : total_eligible;
    const sampleCap = effLimit ? Math.min(12, effLimit) : 12;
    const userNames = new Map(db.prepare('SELECT id, name FROM users').all().map((u) => [u.id, u.name]));
    const sample = combined.slice(0, sampleCap).map((b) => {
      const missing = [];
      if (!b.hardcover_id) missing.push('Hardcover ID');
      if (!b.cover_url && !isFieldLocked(b, 'cover')) missing.push('cover');
      if (!b.word_count && !b.page_count && !b.audio_runtime_minutes) missing.push('length');
      if (parseJsonArr(b.genres).length === 0 && !isFieldLocked(b, 'genres')) missing.push('genres');
      if (parseJsonArr(b.moods).length === 0 && !isFieldLocked(b, 'moods')) missing.push('moods');
      if (!b.published_year && !isFieldLocked(b, 'published_year')) missing.push('pub year');
      if (!b.series_name && !isFieldLocked(b, 'series')) missing.push('series');
      return {
        id: b.id,
        user_id: b.user_id,
        user_name: userNames.get(b.user_id) || 'Unknown',
        title: b.title,
        author: b.author || null,
        missing,
      };
    });
    const estMatchedCalls = Math.ceil(matched.length / 50);
    return {
      job,
      kind: null,
      total_eligible,
      will_process,
      matched_batched: matched.length,
      unmatched_lookups: unmatched.length,
      est_matched_calls: estMatchedCalls,
      reserve: cfg.reserve,
      sample,
    };
  }

  if (job === 'refresh_series_rosters') {
    const stale = listStaleSeriesRosters();
    const effLimit = limit && Number(limit) > 0 ? Math.max(1, Math.min(300, Number(limit))) : 300;
    const will_process = Math.min(stale.length, effLimit);
    return {
      job,
      kind: null,
      total_eligible: stale.length,
      will_process,
      sample: stale.slice(0, 12).map((s) => ({
        title: s.name,
        author: null,
        user_name: `cached ${String(s.fetched_at || '').slice(0, 10)}`,
        missing: ['stale >7d'],
      })),
    };
  }

  throw Object.assign(new Error('job must be "free_gap_fill", "book_refresh", "hc_catchup", or "refresh_series_rosters"'), { status: 400 });
}

const preferCover = (prev, next) => {
  const n = typeof next === 'string' ? next.trim() : '';
  if (!n) return prev || null;
  if (!prev) return n;
  if (!prev.startsWith('http') && n.startsWith('http')) return n;
  return prev;
};

function buildSiblingCoverIndex() {
  const byHc = new Map();
  const byTitle = new Map();
  const rows = db.prepare(
    "SELECT title, author, hardcover_id, cover_url FROM books WHERE cover_url IS NOT NULL AND trim(cover_url) != ''"
  ).all();
  for (const r of rows) {
    if (r.hardcover_id != null) {
      byHc.set(Number(r.hardcover_id), preferCover(byHc.get(Number(r.hardcover_id)), r.cover_url));
    }
    for (const tk of titleKeys(r.title, r.author)) {
      byTitle.set(tk, preferCover(byTitle.get(tk), r.cover_url));
    }
  }
  return { byHc, byTitle };
}

function lookupSiblingCover(index, book) {
  if (book.hardcover_id != null) {
    const hit = index.byHc.get(Number(book.hardcover_id));
    if (hit) return hit;
  }
  for (const tk of titleKeys(book.title, book.author)) {
    const hit = index.byTitle.get(tk);
    if (hit) return hit;
  }
  return null;
}

// Instant, zero-API cover backfill: copies cover_url from any sibling copy
// already in the DB (matched by hardcover_id or normalized title+author),
// respecting per-field cover locks.
export function poolCoversFromSiblings(userId = null) {
  const index = buildSiblingCoverIndex();
  const uidSql = userId ? ' AND user_id=?' : '';
  const missing = db.prepare(
    `SELECT id, title, author, hardcover_id, cover_locked, locked_fields FROM books
     WHERE (cover_url IS NULL OR trim(cover_url) = '')${uidSql}`
  ).all(...(userId ? [userId] : []));
  if (!missing.length) return { checked: 0, updated: 0 };

  let updated = 0;
  const upd = db.prepare('UPDATE books SET cover_url=? WHERE id=?');
  withTx(() => {
    for (const b of missing) {
      if (isFieldLocked(b, 'cover')) continue;
      const cov = lookupSiblingCover(index, b);
      if (!cov) continue;
      upd.run(cov, b.id);
      updated += 1;
    }
  });
  return { checked: missing.length, updated };
}

// Free multi-source batch gap fill: uses local DB sibling covers first, then
// Apple Books, Open Library, Google Books, and Audnexus ONLY — zero Hardcover
// quota — strictly fill-if-empty, respecting per-field locks and candidateAgreesWithAnchor.
export async function runFreeGapFill(payload = {}, report = () => {}, _uid = null, token = null) {
  const limit = Math.max(1, Math.min(150, Number(payload.limit) || 50));
  const userId = payload.user_id && Number.isInteger(Number(payload.user_id)) ? Number(payload.user_id) : null;
  const kind = typeof payload.kind === 'string' && FREE_FILL_KINDS.includes(payload.kind)
    ? payload.kind
    : null;

  const siblingCovers = buildSiblingCoverIndex();

  const gapSql = kind ? GAP_WHERE[kind]
    : `(${GAP_WHERE.missing_covers} OR ${GAP_WHERE.missing_lengths} OR ${GAP_WHERE.missing_pub_year} OR ${GAP_WHERE.missing_genres})`;
  const uidSql = userId ? ' AND b.user_id=?' : '';
  const args = userId ? [userId, limit] : [limit];

  const rows = db.prepare(`
    SELECT b.* FROM books b
    WHERE ${gapSql}${uidSql} AND ${FREE_FILL_COOLDOWN_SQL}
    ORDER BY ${FREE_FILL_PRIORITY_ORDER}
    LIMIT ?`).all(...args);

  let checked = 0;
  let updated = 0;
  const filled = {
    cover_url: 0,
    page_count: 0,
    audio_runtime_minutes: 0,
    narrator: 0,
    published_year: 0,
    genres: 0,
    isbn13: 0,
    asin: 0,
  };

  for (const book of rows) {
    if (token?.cancelled?.()) break;
    checked += 1;
    report(Math.round((checked / Math.max(1, rows.length)) * 100), `${checked} / ${rows.length}`);

    const siblingCover = (!book.cover_url && !isFieldLocked(book, 'cover'))
      ? lookupSiblingCover(siblingCovers, book)
      : null;
    const needCover = !book.cover_url && !siblingCover && !isFieldLocked(book, 'cover');
    const needPages = !book.page_count && !isFieldLocked(book, 'page_count');
    const needRuntime = !book.audio_runtime_minutes && !isFieldLocked(book, 'audio_runtime_minutes');
    const needNarrator = !book.narrator && !isFieldLocked(book, 'narrator');
    const needYear = !book.published_year && !isFieldLocked(book, 'published_year');
    const curGenres = parseJsonArr(book.genres);
    const needGenres = curGenres.length === 0 && !isFieldLocked(book, 'genres');
    const needIsbn13 = !book.isbn13 && !isFieldLocked(book, 'isbn13');
    const needAsin = !book.asin && !isFieldLocked(book, 'asin');
    const needAudio = needRuntime || needNarrator || needAsin;

    const set = {};
    if (siblingCover) {
      set.cover_url = siblingCover;
      filled.cover_url += 1;
    }

    if (needCover || needPages || needAudio || needYear || needGenres || needIsbn13) {
      const anchor = { title: book.title, author: book.author || null, isbn: book.isbn13 || null };
      const q = [anchor.title, anchor.author].filter(Boolean).join(' ');
      const gq = `intitle:${anchor.title}${anchor.author ? ` inauthor:${anchor.author}` : ''}`;

      const [itRes, olRes, gbRes, audRes] = await Promise.allSettled([
        (needCover || needYear || needGenres) ? lookupItunesBook(anchor.title, anchor.author, { anchor }) : Promise.resolve(null),
        (needCover || needPages || needYear || needGenres || needIsbn13) ? searchOpenLibrary(q).then((hits) => hits.find((h) => candidateAgreesWithAnchor(anchor, h)) || null) : Promise.resolve(null),
        (needCover || needPages || needYear || needGenres || needIsbn13) ? searchGoogleBooks(gq).then((hits) => hits.find((h) => candidateAgreesWithAnchor(anchor, h)) || null) : Promise.resolve(null),
        (needAudio || needCover || needYear) ? lookupAudibleAudio(anchor.title, anchor.author, { anchor, asin: book.asin || null }) : Promise.resolve(null),
      ]);

      const it = itRes.status === 'fulfilled' ? itRes.value : null;
      const ol = olRes.status === 'fulfilled' ? olRes.value : null;
      const gb = gbRes.status === 'fulfilled' ? gbRes.value : null;
      const aud = audRes.status === 'fulfilled' ? audRes.value : null;

      if (needCover) {
        const cov = it?.cover_url || gb?.cover_url || ol?.cover_url || aud?.cover_url || null;
        if (cov) { set.cover_url = cov; filled.cover_url += 1; }
      }
      if (needPages) {
        const pg = gb?.page_count || ol?.page_count || null;
        if (pg) { set.page_count = pg; filled.page_count += 1; }
      }
      if (needRuntime && aud?.audio_runtime_minutes) {
        set.audio_runtime_minutes = aud.audio_runtime_minutes;
        filled.audio_runtime_minutes += 1;
      }
      if (needNarrator && aud?.narrator) {
        set.narrator = aud.narrator;
        filled.narrator += 1;
      }
      if (needYear) {
        const yr = ol?.published_year || gb?.published_year || it?.published_year || aud?.published_year || null;
        if (yr) { set.published_year = yr; filled.published_year += 1; }
      }
      if (needGenres) {
        const g = [...new Set([
          ...mapGenres(gb?.genres || []),
          ...mapGenres(ol?.genres || []),
          ...mapGenres(it?.genres || []),
          ...mapGenres(aud?.genres || []),
        ])].slice(0, 6);
        if (g.length) { set.genres = JSON.stringify(g); filled.genres += 1; }
      }
      if (needIsbn13) {
        const isbn = cleanIsbn13(gb?.isbn13 || gb?.isbn || ol?.isbn13 || ol?.isbn);
        if (isbn) { set.isbn13 = isbn; filled.isbn13 += 1; }
      }
      if (needAsin) {
        const asin = cleanAsin(aud?.asin);
        if (asin) { set.asin = asin; filled.asin += 1; }
      }
      if (checked < rows.length) await sleep(250);
    }

    if (Object.keys(set).length) {
      const cols = Object.keys(set).map((c) => `${c}=?`).join(', ');
      db.prepare(`UPDATE books SET ${cols}, free_gap_filled_at=datetime('now') WHERE id=?`).run(...Object.values(set), book.id);
      updated += 1;
    } else {
      db.prepare("UPDATE books SET free_gap_filled_at=datetime('now') WHERE id=?").run(book.id);
    }
  }

  return { candidates: rows.length, checked, updated, filled, cancelled: !!token?.cancelled?.() };
}

// Resolve original-case series names for stale series_cache rows (HC_SERIES
// queries exact name via `_eq`, so lowercased series_key would miss).
function listStaleSeriesRosters() {
  const rows = db.prepare(
    "SELECT series_key, books, fetched_at FROM series_cache WHERE fetched_at <= datetime('now','-7 days') ORDER BY fetched_at ASC"
  ).all();
  if (!rows.length) return [];

  // Fallback map from shelf books in case a cached row had an empty array.
  const shelfNames = new Map();
  const bookRows = db.prepare("SELECT series_name, series FROM books WHERE series_name IS NOT NULL OR series IS NOT NULL").all();
  for (const br of bookRows) {
    for (const s of bookSeries(br)) {
      const k = seriesCacheKey(s.name);
      if (k && !shelfNames.has(k)) shelfNames.set(k, s.name);
    }
  }

  const out = [];
  for (const r of rows) {
    let name = null;
    try {
      const parsed = JSON.parse(r.books);
      if (Array.isArray(parsed) && parsed[0]?.name) name = String(parsed[0].name).trim();
    } catch { /* fallback below */ }
    if (!name) name = shelfNames.get(r.series_key) || null;
    if (!name) continue;
    out.push({ series_key: r.series_key, name, fetched_at: r.fetched_at });
  }
  return out;
}

// Manual admin job: refresh stale (>7d old) Hardcover series rosters.
// Stops cleanly on daily cap, quota reserve, or cooperative cancellation.
export async function runRefreshStaleSeriesRosters(payload = {}, report = () => {}, _uid = null, token = null) {
  const limit = Math.max(1, Math.min(300, Number(payload.limit) || 300));
  const reserve = payload.reserve != null ? Math.max(0, Number(payload.reserve) || 0) : 200;
  const stale = listStaleSeriesRosters().slice(0, limit);
  const result = {
    candidates: stale.length,
    refreshed: 0,
    failed: 0,
    capped: false,
    reserve_hit: false,
    cancelled: false,
  };
  if (!stale.length || !hardcoverEnabled()) return result;

  const upsert = db.prepare(`INSERT INTO series_cache (series_key, books) VALUES (?,?)
    ON CONFLICT(series_key) DO UPDATE SET books=excluded.books, fetched_at=datetime('now')`);

  for (let i = 0; i < stale.length; i++) {
    if (token?.cancelled?.()) { result.cancelled = true; break; }
    if (hcDailyCapped()) { result.capped = true; result.cap_resets_at = hcDailyCap.resetAt; break; }
    if (reserve > 0 && hcReserveReached(reserve)) { result.reserve_hit = true; break; }
    const item = stale[i];
    report(Math.round(((i + 1) / stale.length) * 100), `${i + 1}/${stale.length}: ${item.name}`);
    const rosters = await seriesRosters(item.name);
    if (rosters === null) {
      result.failed += 1;
      if (hcDailyCapped()) { result.capped = true; result.cap_resets_at = hcDailyCap.resetAt; break; }
      continue;
    }
    upsert.run(item.series_key, JSON.stringify(rosters));
    result.refreshed += 1;
  }
  return result;
}

// Quota-aware Hardcover metadata catch-up routine (runs automatically in the
// pre-reset window when enabled in #admin, or on demand via "Run catch-up now"):
//   1. Zero-API sibling cover pooling across members
//   2. Batched Hardcover refresh for matched books (50/call) + unmatched lookups
//      (respecting quota reserve & 30d stale cooldown)
//   3. Free multi-source fallback for remaining gaps Hardcover couldn't supply
export async function runHcCatchup(payload = {}, report = () => {}, uid = null, token = null) {
  const cfg = getHcCatchupConfig();
  const reserve = payload.reserve != null ? Math.max(0, Number(payload.reserve) || 0) : cfg.reserve;
  const retryDays = payload.retry_older_days != null
    ? Math.max(1, Number(payload.retry_older_days) || cfg.retry_older_days)
    : cfg.retry_older_days;
  const freeLimit = Math.max(0, Math.min(100, payload.free_limit != null ? Number(payload.free_limit) : 50));

  report(2, 'Step 1/3: Copying sibling covers from DB…');
  const pooled = poolCoversFromSiblings();

  let hcRes = {
    candidates: 0, matched_candidates: 0, unmatched_candidates: 0,
    matched: 0, updated: 0, api_calls: 0, capped: false, reserve_hit: false, cancelled: false,
  };
  if (!token?.cancelled?.() && hardcoverEnabled()) {
    hcRes = await runBookRefresh(
      {
        only_missing: true,
        all_users: true,
        retry_older_days: retryDays,
        reserve,
      },
      (pct, label) => report(5 + Math.round((pct || 0) * 0.7), `Step 2/3: ${label}`),
      uid,
      token
    );
  }

  let freeRes = { candidates: 0, checked: 0, updated: 0, filled: {}, cancelled: false };
  if (!token?.cancelled?.() && freeLimit > 0) {
    freeRes = await runFreeGapFill(
      { limit: freeLimit },
      (pct, label) => report(75 + Math.round((pct || 0) * 0.25), `Step 3/3: Free fill ${label}`),
      uid,
      token
    );
  }

  const totalUpdated = (pooled.updated || 0) + (hcRes.updated || 0) + (freeRes.updated || 0);
  const parts = [];
  if (pooled.updated) parts.push(`${pooled.updated} pooled covers`);
  if (hcRes.updated) parts.push(`${hcRes.updated} HC updated`);
  if (freeRes.updated) parts.push(`${freeRes.updated} free-filled`);
  if (hcRes.capped) parts.push('stopped at daily cap');
  else if (hcRes.reserve_hit) parts.push(`stopped at ${reserve} quota reserve`);
  else if (!totalUpdated) parts.push('caught up (0 changes)');

  const nowIso = new Date().toISOString();
  updateHcCatchupConfig({
    last_run_at: nowIso,
    last_run_day: nowIso.slice(0, 10),
    last_summary: parts.join(' · '),
  });

  return {
    auto: Boolean(payload.auto),
    covers_pooled: pooled.updated || 0,
    candidates: hcRes.candidates || 0,
    matched: hcRes.matched || 0,
    updated: totalUpdated,
    hc_updated: hcRes.updated || 0,
    hc_api_calls: hcRes.api_calls || 0,
    free_updated: freeRes.updated || 0,
    capped: Boolean(hcRes.capped),
    cap_resets_at: hcRes.cap_resets_at || null,
    reserve_hit: Boolean(hcRes.reserve_hit),
    reserve,
    cancelled: Boolean(hcRes.cancelled || freeRes.cancelled || token?.cancelled?.()),
    quota: hcQuotaSummary(),
  };
}
