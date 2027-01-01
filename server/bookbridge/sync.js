// Read-only BookBridge SQLite sync — pulls unaligned ebook progress from
// BookBridge's database.db without modifying devices or BookBridge itself.
//
// BookBridge stores all KOReader/CrossPoint (KOSync) device-to-device progress
// in `kosync_user_progress` + `kosync_documents`. Aligned audiobook+ebook
// combos carry a real Audiobookshelf UUID in `linked_abs_id` and already reach
// InkHearth via ABS sync, so by default only unaligned rows (`linked_abs_id`
// empty or synthetic `ebook-*` for BookBridge `ebook_only` books) are folded.
//
// Read-only WAL safety: mounting BookBridge's `/data` directory `:ro` in
// Docker prevents SQLite from creating `-shm` in-place. Each read copies
// `database.db` (plus `-wal`/`-shm` sidecars if present) into a short-lived
// temp dir under `data/tmp/`, opens it read-only, and deletes the snapshot
// in `finally`.
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { db } from '../db.js';
import { config } from '../config.js';
import { shouldAnnounceSyncStart } from '../discord.js';
import { foldKosyncPush } from '../koreader/sync.js';
import { findBookByTitle } from '../kobo/sync.js';

const bad = (msg) => Object.assign(new Error(msg), { status: 400 });

export const bookbridgeConfigured = () => Boolean(config.bookbridge.dbPath);

// Copy database.db (+ optional -wal/-shm sidecars) to a local writable temp
// dir so SQLite can replay WAL cleanly even when the source mount is :ro.
function withBookBridgeDb(fn, dbPath = config.bookbridge.dbPath) {
  if (!dbPath) throw bad('BookBridge sync is not configured (set BOOKBRIDGE_DB_PATH).');
  if (!existsSync(dbPath)) {
    throw bad(`BookBridge database not found at ${dbPath} — check the read-only volume mount.`);
  }
  const tmpRoot = path.join(config.root, 'data', 'tmp');
  mkdirSync(tmpRoot, { recursive: true });
  const snapDir = mkdtempSync(path.join(tmpRoot, 'bb-'));
  const snapDb = path.join(snapDir, 'database.db');
  let bb = null;
  try {
    copyFileSync(dbPath, snapDb);
    for (const suffix of ['-wal', '-shm']) {
      if (existsSync(dbPath + suffix)) copyFileSync(dbPath + suffix, snapDb + suffix);
    }
    bb = new DatabaseSync(snapDb, { readOnly: true });
    return fn(bb);
  } finally {
    try { bb?.close(); } catch { /* ignore */ }
    try { rmSync(snapDir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

const tableSet = (bb) => new Set(
  bb.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((r) => r.name)
);

const columnSet = (bb, table) => new Set(
  bb.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name)
);

// List active BookBridge users so members can pick their account from a
// dropdown on the Account page. Single-user legacy DBs without a `users`
// table return one synthetic entry.
export function listBookBridgeUsers(dbPath = config.bookbridge.dbPath) {
  if (!dbPath) return { configured: false, users: [] };
  if (!existsSync(dbPath)) return { configured: true, users: [], error: `Database not found at ${dbPath}` };
  try {
    const users = withBookBridgeDb((bb) => {
      const tables = tableSet(bb);
      if (!tables.has('users')) return [{ id: null, username: 'default' }];
      const cols = columnSet(bb, 'users');
      const where = cols.has('active') ? 'WHERE COALESCE(active, 1) = 1' : '';
      return bb.prepare(`SELECT id, username FROM users ${where} ORDER BY username COLLATE NOCASE`).all();
    }, dbPath);
    return { configured: true, users };
  } catch (err) {
    return { configured: true, users: [], error: err.message };
  }
}

export function getBookBridgeLink(uid) {
  const row = db.prepare('SELECT * FROM bookbridge_links WHERE user_id=?').get(uid);
  if (!row) return null;
  return {
    bookbridge_user_id: row.bookbridge_user_id,
    bookbridge_username: row.bookbridge_username,
    include_aligned: !!row.include_aligned,
    last_synced_at: row.last_synced_at,
    last_error: row.last_error,
  };
}

export function linkBookBridge(uid, { username, include_aligned = false } = {}, dbPath = config.bookbridge.dbPath) {
  const name = String(username || '').trim();
  if (!name) throw bad('Pick a BookBridge user to link.');
  const resolved = withBookBridgeDb((bb) => {
    const tables = tableSet(bb);
    if (!tables.has('users')) {
      return { id: null, username: name };
    }
    const u = bb.prepare('SELECT id, username FROM users WHERE lower(username)=lower(?)').get(name);
    if (!u) throw bad(`BookBridge user "${name}" not found.`);
    return u;
  }, dbPath);

  db.prepare(`
    INSERT INTO bookbridge_links (user_id, bookbridge_user_id, bookbridge_username, include_aligned, last_error)
    VALUES (?,?,?,?,NULL)
    ON CONFLICT(user_id) DO UPDATE SET
      bookbridge_user_id=excluded.bookbridge_user_id,
      bookbridge_username=excluded.bookbridge_username,
      include_aligned=excluded.include_aligned,
      last_error=NULL`)
    .run(uid, resolved.id ?? null, resolved.username, include_aligned ? 1 : 0);

  return { linked: true, username: resolved.username, include_aligned: !!include_aligned };
}

export function unlinkBookBridge(uid) {
  return db.prepare('DELETE FROM bookbridge_links WHERE user_id=?').run(uid).changes;
}

// Parse a cached BookBridge filename into title/author candidates. Handles
// both "Title - Author.epub" and "Author - Title.epub" by returning primary
// + swapped candidates for shelf matching.
export function parseFilenameMeta(filename) {
  if (!filename) return null;
  const base = path.basename(String(filename).trim());
  const stem = base
    .replace(/\.kepub\.epub$/i, '')
    .replace(/\.(epub|pdf|mobi|azw3|cbz|cbr|fb2|txt)$/i, '')
    .trim();
  if (!stem) return null;
  const parts = stem.split(/\s+-\s+/).map((s) => s.trim()).filter(Boolean);
  if (parts.length === 2) {
    return {
      filename: base,
      title: parts[0],
      author: parts[1],
      altTitle: parts[1],
      altAuthor: parts[0],
    };
  }
  return { filename: base, title: stem, author: null, altTitle: null, altAuthor: null };
}

function parseTimestamp(raw) {
  if (raw == null || raw === '') return null;
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return new Date(raw > 1e12 ? raw : raw * 1000);
  }
  const s = String(raw).trim();
  if (!s) return null;
  // BookBridge writes Python UTC datetimes ("YYYY-MM-DD HH:MM:SS.ffffff").
  const iso = s.includes('T') ? s : s.replace(' ', 'T');
  const withTz = /[zZ]|[+-]\d{2}:?\d{2}$/.test(iso) ? iso : `${iso}Z`;
  const t = Date.parse(withTz);
  return Number.isFinite(t) ? new Date(t) : null;
}

const sqliteUtc = (d) => d.toISOString().slice(0, 19).replace('T', ' ');

// Read candidate KOSync rows from the BookBridge DB snapshot.
function readBookBridgeRows(link, dbPath = config.bookbridge.dbPath) {
  return withBookBridgeDb((bb) => {
    const tables = tableSet(bb);
    const hasProgress = tables.has('kosync_user_progress');
    const hasDocs = tables.has('kosync_documents');
    if (!hasProgress && !hasDocs) {
      throw bad('This SQLite file does not look like a BookBridge database (missing kosync tables).');
    }

    // Re-resolve user_id by username in case BookBridge's DB was recreated.
    let bbUserId = link.bookbridge_user_id;
    if (tables.has('users') && link.bookbridge_username) {
      const u = bb.prepare('SELECT id FROM users WHERE lower(username)=lower(?)').get(link.bookbridge_username);
      if (u) bbUserId = u.id;
    }

    const incAligned = link.include_aligned ? 1 : 0;
    const hasBooks = tables.has('books');
    const bCols = hasBooks ? columnSet(bb, 'books') : new Set();

    if (hasProgress && bbUserId != null) {
      const dCols = hasDocs ? columnSet(bb, 'kosync_documents') : new Set();
      const selFilename = dCols.has('filename') ? 'd.filename' : 'NULL AS filename';
      const selLinked = dCols.has('linked_abs_id') ? 'd.linked_abs_id' : 'NULL AS linked_abs_id';
      const bookJoinConds = [];
      if (hasDocs && dCols.has('linked_abs_id') && bCols.has('abs_id')) {
        bookJoinConds.push('b.abs_id = d.linked_abs_id');
      }
      if (bCols.has('kosync_doc_id')) {
        bookJoinConds.push('b.kosync_doc_id = p.document_hash');
      }
      const joinBooks = hasBooks && bookJoinConds.length
        ? `LEFT JOIN books b ON (${bookJoinConds.join(' OR ')})`
        : '';
      const selBookTitle = joinBooks && bCols.has('abs_title')
        ? 'b.abs_title AS book_title'
        : 'NULL AS book_title';
      const ebookModeCond = joinBooks && bCols.has('sync_mode')
        ? " OR b.sync_mode = 'ebook_only'"
        : '';
      const alignedFilter = dCols.has('linked_abs_id')
        ? `AND (? = 1 OR d.linked_abs_id IS NULL OR d.linked_abs_id = '' OR d.linked_abs_id LIKE 'ebook-%'${ebookModeCond})`
        : 'AND (? = 1 OR 1 = 1)';
      return bb.prepare(`
        SELECT
          p.document_hash AS document,
          p.percentage,
          p.progress,
          p.device,
          COALESCE(p.last_updated, p.timestamp) AS updated_at,
          ${selFilename},
          ${selLinked},
          ${selBookTitle}
        FROM kosync_user_progress p
        ${hasDocs ? 'LEFT JOIN kosync_documents d ON d.document_hash = p.document_hash' : ''}
        ${joinBooks}
        WHERE p.user_id = ?
          AND COALESCE(p.percentage, 0) > 0
          ${alignedFilter}
        ORDER BY COALESCE(p.last_updated, p.timestamp) ASC
      `).all(bbUserId, incAligned);
    }

    // Legacy single-user fallback (kosync_documents only).
    const dCols = columnSet(bb, 'kosync_documents');
    const selFilename = dCols.has('filename') ? 'd.filename' : 'NULL AS filename';
    const selLinked = dCols.has('linked_abs_id') ? 'd.linked_abs_id' : 'NULL AS linked_abs_id';
    const whereUser = dCols.has('user_id') && bbUserId != null ? 'AND (d.user_id = ? OR d.user_id IS NULL)' : '';
    const bookJoinConds = [];
    if (dCols.has('linked_abs_id') && bCols.has('abs_id')) {
      bookJoinConds.push('b.abs_id = d.linked_abs_id');
    }
    if (bCols.has('kosync_doc_id')) {
      bookJoinConds.push('b.kosync_doc_id = d.document_hash');
    }
    const joinBooks = hasBooks && bookJoinConds.length
      ? `LEFT JOIN books b ON (${bookJoinConds.join(' OR ')})`
      : '';
    const selBookTitle = joinBooks && bCols.has('abs_title')
      ? 'b.abs_title AS book_title'
      : 'NULL AS book_title';
    const ebookModeCond = joinBooks && bCols.has('sync_mode')
      ? " OR b.sync_mode = 'ebook_only'"
      : '';
    const alignedFilter = dCols.has('linked_abs_id')
      ? `AND (? = 1 OR d.linked_abs_id IS NULL OR d.linked_abs_id = '' OR d.linked_abs_id LIKE 'ebook-%'${ebookModeCond})`
      : 'AND (? = 1 OR 1 = 1)';
    const args = [];
    if (whereUser) args.push(bbUserId);
    args.push(incAligned);
    return bb.prepare(`
      SELECT
        d.document_hash AS document,
        d.percentage,
        d.progress,
        d.device,
        COALESCE(d.last_updated, d.timestamp) AS updated_at,
        ${selFilename},
        ${selLinked},
        ${selBookTitle}
      FROM kosync_documents d
      ${joinBooks}
      WHERE COALESCE(d.percentage, 0) > 0
        ${whereUser}
        ${alignedFilter}
      ORDER BY COALESCE(d.last_updated, d.timestamp) ASC
    `).all(...args);
  }, dbPath);
}

export async function runBookBridgeSync(payload, report, uid, signal = {}) {
  try {
    return await syncMemberBookBridge(payload, report, uid, signal);
  } catch (err) {
    db.prepare("UPDATE bookbridge_links SET last_error=?, last_attempt_at=datetime('now') WHERE user_id=?")
      .run(String(err.message || err).slice(0, 300), uid);
    throw err;
  }
}

async function syncMemberBookBridge(payload, report, uid, signal = {}) {
  const link = db.prepare('SELECT * FROM bookbridge_links WHERE user_id=?').get(uid);
  if (!link) throw bad('Link a BookBridge account first (Account → BookBridge).');

  report?.(10, 'Reading BookBridge database…');
  const rows = readBookBridgeRows(link);

  const result = {
    candidates: rows.length,
    unchanged: 0,
    reading_opened: 0,
    reading_updated: 0,
    finished: 0,
    pending: 0,
  };

  let done = 0;
  for (const row of rows) {
    if (signal.cancelled?.()) { result.cancelled = true; break; }
    const document = String(row.document || '').trim().slice(0, 128);
    const pct = Number(row.percentage);
    if (!document || !Number.isFinite(pct) || pct <= 0 || pct > 1) {
      done++;
      continue;
    }

    const observedAt = parseTimestamp(row.updated_at);
    const observedUtc = observedAt ? sqliteUtc(observedAt) : '1970-01-01 00:00:00';
    const existing = db.prepare('SELECT last_percentage, updated_at, book_id FROM kosync_docs WHERE user_id=? AND document=?')
      .get(uid, document);

    // Idempotency: skip if InkHearth already has this exact percentage and
    // timestamp (or newer) for this document.
    if (existing
      && Math.abs((existing.last_percentage ?? -1) - pct) < 1e-6
      && existing.updated_at && existing.updated_at >= observedUtc) {
      result.unchanged++;
      done++;
      continue;
    }

    // Build metadata hints: prefer BookBridge's clean `books.abs_title` when
    // present (ebook-only rows often carry messy filenames like "Title (Author)
    // (z-library...).epub"), falling back to parseFilenameMeta(row.filename).
    // If "A - B.epub" fails to match as Title=A/Author=B, also check the
    // swapped order (Author - Title) before folding.
    const bookTitle = row.book_title ? String(row.book_title).trim() : '';
    const parsed = parseFilenameMeta(row.filename);
    let metadata = {};
    if (bookTitle) {
      let title = bookTitle;
      let authors = null;
      if (!existing?.book_id && !findBookByTitle(uid, { title: bookTitle, author: null }) && parsed) {
        if (parsed.author && findBookByTitle(uid, { title: bookTitle, author: parsed.author })) {
          authors = parsed.author;
        } else if (findBookByTitle(uid, { title: parsed.title, author: parsed.author })) {
          title = parsed.title;
          authors = parsed.author;
        } else if (parsed.altTitle && findBookByTitle(uid, { title: parsed.altTitle, author: parsed.altAuthor })) {
          title = parsed.altTitle;
          authors = parsed.altAuthor;
        }
      }
      metadata = { filename: parsed?.filename || null, title, authors };
    } else if (parsed) {
      let title = parsed.title;
      let authors = parsed.author;
      if (!existing?.book_id && parsed.altTitle) {
        const directHit = findBookByTitle(uid, { title: parsed.title, author: parsed.author });
        if (!directHit) {
          const swappedHit = findBookByTitle(uid, { title: parsed.altTitle, author: parsed.altAuthor });
          if (swappedHit) {
            title = parsed.altTitle;
            authors = parsed.altAuthor;
          }
        }
      }
      metadata = { filename: parsed.filename, title, authors };
    }

    const FRESH_WINDOW_MS = 14 * 24 * 60 * 60 * 1000;
    const out = await foldKosyncPush(uid, {
      document,
      percentage: pct,
      progress: row.progress == null ? null : String(row.progress).slice(0, 256),
      device: row.device == null ? 'BookBridge' : String(row.device).slice(0, 80),
      metadata,
    }, observedAt, {
      autoCreate: false,
      announceStarts: shouldAnnounceSyncStart(link.last_synced_at, observedAt ? observedAt.getTime() : NaN, FRESH_WINDOW_MS),
    });

    if (out.pending) result.pending++;
    if (out.finished) result.finished++;
    if (out.reading_opened) result.reading_opened++;
    if (out.reading_updated) result.reading_updated++;

    done++;
    report?.(Math.min(95, 10 + Math.round((done / Math.max(1, rows.length)) * 85)),
      `${done}/${rows.length}: ${bookTitle || parsed?.title || document.slice(0, 12)}`);
  }

  db.prepare("UPDATE bookbridge_links SET last_synced_at=datetime('now'), last_attempt_at=datetime('now'), last_error=NULL WHERE user_id=?")
    .run(uid);
  return result;
}
