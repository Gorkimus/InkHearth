import { Router } from 'express';
import { statSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';
import { config } from '../config.js';
import { db } from '../db.js';
import { destroyAllSessions } from '../auth.js';
import { hardcoverEnabled } from '../metadata/hardcover.js';
import { hcHealthSummary } from '../metadata/hardcover-import.js';
import { listBackups, takeSnapshot, deleteBackup, pruneManualSnapshots } from '../backup.js';
import { isNoopSyncJob, summarizeJobResult } from '../activity.js';
import { invalidateWorkGraph } from '../works.js';
import { runCleanup } from '../cleanup.js';
import {
  getLibraryHealthSummary,
  listLibraryHealthItems,
  syncLegacySeries,
  poolCoversFromSiblings,
  mergeDuplicateBooks,
  previewMergeDuplicate,
  previewHealthJob,
} from '../admin/library-health.js';
import { multiRefreshBook } from '../imports/multi-refresh.js';
import { stampRefreshed } from '../imports/book-refresh.js';
import { getHcCatchupConfig, updateHcCatchupConfig } from '../settings.js';

const router = Router();
const backupDir = path.join(config.root, 'backups');

const requireAdmin = (req, res, next) => {
  if (!req.user?.is_admin) return res.status(403).json({ error: 'admin only' });
  next();
};
const bad = (message) => Object.assign(new Error(message), { status: 400 });

// GET /api/backup — list existing snapshots (admin: snapshot names leak data).
router.get('/backup', requireAdmin, (req, res) => {
  res.json({ backups: listBackups() });
});

// POST /api/backup — consistent snapshot via VACUUM INTO; safe to run while
// the server is live (reads a stable view, never blocks writes for long).
// Admin-only and gap-limited: VACUUM is synchronous, and unbounded calls
// would let any member pin the event loop and fill the disk. (The scheduled
// nightly snapshot in index.js bypasses the gap — it's the same code path.)
let lastBackupAt = 0;
const BACKUP_MIN_GAP = 60 * 60 * 1000;
router.post('/backup', requireAdmin, (req, res) => {
  if (Date.now() - lastBackupAt < BACKUP_MIN_GAP) {
    return res.status(429).json({ error: 'a backup was made recently — try again later' });
  }
  const { file, bytes } = takeSnapshot();
  lastBackupAt = Date.now();
  res.json({ file, bytes });
});

// DELETE /api/admin/backups/:name — remove one snapshot (never the sole one).
router.delete('/admin/backups/:name', requireAdmin, (req, res, next) => {
  try {
    res.json(deleteBackup(req.params.name));
  } catch (err) { next(err); }
});

// POST /api/admin/backups/prune-manual { keep?: number } — keep newest N manual snapshots.
router.post('/admin/backups/prune-manual', requireAdmin, (req, res, next) => {
  try {
    const keep = req.body?.keep != null ? Number(req.body.keep) : 5;
    res.json(pruneManualSnapshots(keep));
  } catch (err) { next(err); }
});

// POST /api/admin/restore-account { user_id, file } — surgically replace ONE
// account's data with its state in a snapshot. Everything user-scoped is
// swapped in a single transaction; the account's current password and admin
// flag survive (so nobody is locked out or demoted by a restore), their
// sessions are cleared, and a fresh restore-point snapshot is taken first so
// even a regretted restore can be undone.
// Insert order respects foreign keys (books before events/tbr/kosync_docs);
// the DELETE pass runs in reverse so children never dangle mid-transaction.
// Shared/social tables (book_comments, polls, reactions, notifications, etc.)
// are intentionally untouched: updating the users row in place avoids firing
// ON DELETE CASCADE across household-visible records.
const RESTORE_TABLES = [
  'books',
  'goals',
  'events',
  'tbr',
  'recommendations',
  'avoid_signals',
  'series_overrides',
  'reading_days',
  'kobo_links',
  'kobo_ent_map',
  'abs_links',
  'abs_ignored',
  'abs_pending',
  'abs_item_links',
  'kosync_links',
  'kosync_docs',
  'bookbridge_links',
  'bookorbit_links',
];
const RESTORE_DELETE_ORDER = [...RESTORE_TABLES].reverse();

router.post('/admin/restore-account', requireAdmin, (req, res, next) => {
  try {
    const userId = Number(req.body?.user_id);
    const file = String(req.body?.file || '');
    if (!Number.isInteger(userId)) throw bad('user_id required');
    if (!listBackups().some((b) => b.name === file)) throw bad('unknown snapshot');
    const liveUser = db.prepare('SELECT id, name, password_hash, is_admin FROM users WHERE id=?').get(userId);
    if (!liveUser) return res.status(404).json({ error: 'no such user' });

    const snapPath = path.join(backupDir, path.basename(file));
    let snap;
    try {
      snap = new DatabaseSync(snapPath, { readOnly: true });
    } catch {
      return res.status(400).json({ error: 'snapshot file unreadable' });
    }
    try {
      const snapVersion = snap.prepare('PRAGMA user_version').get().user_version;
      const liveVersion = db.prepare('PRAGMA user_version').get().user_version;
      if (snapVersion !== liveVersion) {
        return res.status(400).json({ error: `snapshot schema (v${snapVersion}) differs from the current schema (v${liveVersion}) — pick a newer snapshot` });
      }
      const snapUser = snap.prepare('SELECT id, name FROM users WHERE id=?').get(userId);
      if (!snapUser) return res.status(404).json({ error: `that snapshot has no "${liveUser.name}" account` });

      const restorePoint = takeSnapshot();

      const cols = (t) => snap.prepare(`PRAGMA table_info(${t})`).all().map((c) => c.name);
      db.exec('BEGIN');
      db.exec('PRAGMA defer_foreign_keys = ON');
      try {
        // SQLite's defer_foreign_keys does NOT suppress ON DELETE CASCADE / SET
        // NULL actions when books are deleted. Preserve household social rows
        // (TBR bumps + book_id links on comments/polls/picks) for any book IDs
        // that survive in the restored snapshot.
        const savedBumps = db.prepare('SELECT book_id, owner_id, user_id, created_at FROM tbr_bumps WHERE owner_id=?').all(userId);
        const socialTables = ['book_comments', 'poll_options', 'club_picks', 'pick_participants'];
        const savedLinks = {};
        for (const st of socialTables) {
          savedLinks[st] = db.prepare(`SELECT id, book_id FROM ${st} WHERE book_id IN (SELECT id FROM books WHERE user_id=?)`).all(userId);
        }

        // Clear active sessions (do not re-insert stale snapshot sessions).
        db.prepare('DELETE FROM sessions WHERE user_id=?').run(userId);
        for (const t of RESTORE_DELETE_ORDER) db.prepare(`DELETE FROM ${t} WHERE user_id=?`).run(userId);
        // Update the user row in place (keeping id, password_hash and is_admin
        // live) rather than DELETE+INSERT, so ON DELETE CASCADE never wipes
        // shared/social rows (comments, polls, reactions, notifications).
        const userCols = cols('users').filter((c) => c !== 'id' && c !== 'password_hash' && c !== 'is_admin');
        const snapUserRow = snap.prepare('SELECT * FROM users WHERE id=?').get(userId);
        if (userCols.length) {
          db.prepare(`UPDATE users SET ${userCols.map((c) => `${c}=?`).join(', ')} WHERE id=?`)
            .run(...userCols.map((c) => snapUserRow[c]), userId);
        }
        const counts = {};
        const restoredBookIds = new Set();
        for (const t of RESTORE_TABLES) {
          const tcols = cols(t);
          const ins = db.prepare(`INSERT INTO ${t} (${tcols.join(',')}) VALUES (${tcols.map(() => '?').join(',')})`);
          const rows = snap.prepare(`SELECT * FROM ${t} WHERE user_id=?`).all(userId);
          for (const r of rows) {
            ins.run(...tcols.map((c) => r[c]));
            if (t === 'books') restoredBookIds.add(r.id);
          }
          counts[t] = rows.length;
        }
        // Re-attach preserved household social pointers for surviving book IDs.
        const restoreBump = db.prepare('INSERT OR IGNORE INTO tbr_bumps (book_id, owner_id, user_id, created_at) VALUES (?,?,?,?)');
        for (const b of savedBumps) {
          if (restoredBookIds.has(b.book_id)) restoreBump.run(b.book_id, b.owner_id, b.user_id, b.created_at);
        }
        for (const st of socialTables) {
          const relink = db.prepare(`UPDATE ${st} SET book_id=? WHERE id=? AND book_id IS NULL`);
          for (const row of savedLinks[st]) {
            if (restoredBookIds.has(row.book_id)) relink.run(row.book_id, row.id);
          }
        }
        db.exec('COMMIT');
        invalidateWorkGraph();
        res.json({ ok: true, restored: counts, restore_point: restorePoint.file });
      } catch (err) {
        db.exec('ROLLBACK');
        throw err;
      }
    } finally {
      snap.close();
    }
  } catch (err) { next(err); }
});

// GET /api/admin/overview — everything the admin panel shows, in one payload:
// instance vitals, per-user access data, login history, job history, kobo
// sync state, library health, integration flags. Read-only except for the
// dedicated revoke endpoint below.
router.get('/admin/overview', requireAdmin, (req, res) => {
  const count = (sql, ...args) => db.prepare(sql).get(...args).n;
  let dbBytes = null;
  try { dbBytes = statSync(config.dbPath).size; } catch { /* non-fatal */ }

  const users = db.prepare(`
    SELECT u.id, u.name, u.is_admin, u.created_at AS joined,
      (SELECT COUNT(*) FROM books b WHERE b.user_id = u.id) AS books,
      (SELECT COUNT(*) FROM events e WHERE e.user_id = u.id AND e.status = 'finished') AS finished,
      (SELECT COUNT(*) FROM sessions s WHERE s.user_id = u.id AND s.expires_at > datetime('now')) AS sessions,
      (SELECT MAX(s2.created_at) FROM sessions s2 WHERE s2.user_id = u.id) AS last_login,
      (SELECT MAX(e2.created_at) FROM events e2 WHERE e2.user_id = u.id) AS last_activity
    FROM users u ORDER BY u.name COLLATE NOCASE`)
    .all()
    .map((u) => ({ ...u, is_admin: !!u.is_admin }));

  const sessions = db.prepare(`
    SELECT s.user_id, u.name, s.created_at, s.expires_at, s.user_agent
    FROM sessions s JOIN users u ON u.id = s.user_id
    WHERE s.expires_at > datetime('now') ORDER BY s.created_at DESC`)
    .all();

  const logins = db.prepare(`
    SELECT a.id, a.user_id, a.name, a.ip, a.ok, a.created_at,
      u.name AS resolved_name
    FROM login_audit a LEFT JOIN users u ON u.id = a.user_id
    ORDER BY a.id DESC LIMIT 20`)
    .all();

  const parseJobResult = (raw) => {
    if (!raw) return null;
    try { return JSON.parse(raw); } catch { return null; }
  };
  const enrichJob = (j) => {
    const parsed = parseJobResult(j.result);
    return {
      ...j,
      summary: summarizeJobResult(j.kind, parsed, j.status, j.error),
      is_noop: j.status === 'done' && isNoopSyncJob(j.kind, parsed),
    };
  };

  const jobs = db.prepare(`
    SELECT j.id, j.user_id, j.kind, j.status, j.error, j.result, j.created_at, j.updated_at,
      u.name AS user_name
    FROM jobs j LEFT JOIN users u ON u.id = j.user_id
    ORDER BY j.id DESC LIMIT 60`)
    .all()
    .map(enrichJob);

  const kobo = db.prepare(`
    SELECT k.user_id, u.name, k.last_synced_at, k.last_error, k.created_at
    FROM kobo_links k JOIN users u ON u.id = k.user_id`)
    .all();

  // Per-member ABS links — same health view as Kobo, plus pending/ignored counts
  // so an admin immediately spots low-confidence items waiting for review.
  const abs = db.prepare(`
    SELECT a.user_id, u.name, a.last_synced_at, a.last_error, a.created_at,
      (SELECT COUNT(*) FROM abs_pending p WHERE p.user_id = a.user_id) AS pending,
      (SELECT COUNT(*) FROM abs_ignored i WHERE i.user_id = a.user_id) AS ignored
    FROM abs_links a JOIN users u ON u.id = a.user_id`)
    .all();

  const bookbridge = db.prepare(`
    SELECT b.user_id, u.name, b.bookbridge_username, b.last_synced_at, b.last_error, b.created_at
    FROM bookbridge_links b JOIN users u ON u.id = b.user_id`)
    .all();

  const bookorbit = db.prepare(`
    SELECT b.user_id, u.name, b.bookorbit_username, b.last_synced_at, b.last_error, b.created_at
    FROM bookorbit_links b JOIN users u ON u.id = b.user_id`)
    .all();

  const kosync = db.prepare(`
    SELECT k.user_id, u.name, k.last_push_at, k.created_at,
      (SELECT COUNT(*) FROM kosync_docs d WHERE d.user_id = k.user_id) AS docs,
      (SELECT COUNT(*) FROM kosync_docs d WHERE d.user_id = k.user_id AND d.book_id IS NULL) AS pending
    FROM kosync_links k JOIN users u ON u.id = k.user_id`)
    .all();

  const health = getLibraryHealthSummary();

  const integrations = {
    hardcover: { configured: hardcoverEnabled(), ...hcHealthSummary() },
    abs: Boolean(config.abs?.url && config.abs?.token),
    bookbridge: Boolean(config.bookbridge?.dbPath),
    bookorbit: Boolean(config.bookorbit?.url || bookorbit.length),
    llm: Boolean(config.llm?.apiKey || db.prepare("SELECT COUNT(*) n FROM users WHERE llm_api_key IS NOT NULL").get().n > 0),
  };

  const backups = listBackups();

  res.json({
    current_user_id: req.user.id,
    instance: {
      started_at: config.startedAt,
      schema_version: db.prepare('PRAGMA user_version').get().user_version,
      db_bytes: dbBytes,
      users: users.length,
    },
    users,
    sessions,
    logins,
    jobs,
    kobo,
    abs,
    bookbridge,
    bookorbit,
    kosync,
    health,
    integrations,
    hc_catchup: getHcCatchupConfig(),
    backups: { count: backups.length, newest: backups[0]?.name || null, bytes: backups.reduce((s, b) => s + b.bytes, 0) },
  });
});

// POST /api/admin/sessions/revoke { user_id } — log a member out everywhere
// (password reset does the same implicitly; this is the explicit lever).
router.post('/admin/sessions/revoke', requireAdmin, (req, res) => {
  const user = db.prepare('SELECT id, name FROM users WHERE id=?').get(req.body?.user_id);
  if (!user) return res.status(404).json({ error: 'no such user' });
  destroyAllSessions(user.id);
  res.json({ ok: true, revoked: user.name });
});

// POST /api/admin/jobs/clear — drop every finished job (done/error) from
// the panel's feed. Running/queued rows stay; members' own history rows are
// theirs (the jobs route's DELETE), but the admin panel's Recent jobs is a
// diagnostic feed, not a member surface.
router.post('/admin/jobs/clear', requireAdmin, (req, res) => {
  const info = db.prepare("DELETE FROM jobs WHERE status IN ('done','error')").run();
  res.json({ ok: true, cleared: info.changes });
});

// POST /api/admin/links/clear-error { kind: 'kobo'|'abs'|'bookbridge'|'bookorbit', user_id } —
// wipe a stale sync error from the integrations table by hand. Errors
// self-clear on the next successful sync; this just tidies a row the admin
// has already investigated.
router.post('/admin/links/clear-error', requireAdmin, (req, res) => {
  const kind = req.body?.kind === 'kobo' ? 'kobo_links'
    : req.body?.kind === 'abs' ? 'abs_links'
      : req.body?.kind === 'bookbridge' ? 'bookbridge_links'
        : req.body?.kind === 'bookorbit' ? 'bookorbit_links' : null;
  if (!kind) return res.status(400).json({ error: 'kind must be "kobo", "abs", "bookbridge", or "bookorbit"' });
  const info = db.prepare(`UPDATE ${kind} SET last_error=NULL WHERE user_id=?`)
    .run(req.body?.user_id);
  if (!info.changes) return res.status(404).json({ error: 'no such link' });
  res.json({ ok: true });
});

// ---- Library health drill-down, previews & repair levers ----

router.get('/admin/health/items', requireAdmin, (req, res) => {
  const kind = String(req.query.kind || '');
  const out = listLibraryHealthItems(kind, {
    userId: req.query.user_id ? Number(req.query.user_id) : null,
    limit: req.query.limit ? Number(req.query.limit) : 100,
  });
  if (!out) return res.status(400).json({ error: 'unknown health kind' });
  res.json(out);
});

router.get('/admin/health/preview', requireAdmin, (req, res, next) => {
  try {
    const out = previewHealthJob({
      job: String(req.query.job || ''),
      kind: req.query.kind ? String(req.query.kind) : null,
      userId: req.query.user_id ? Number(req.query.user_id) : null,
      limit: req.query.limit ? Number(req.query.limit) : null,
    });
    res.json(out);
  } catch (err) { next(err); }
});

router.get('/admin/health/merge-preview', requireAdmin, (req, res, next) => {
  try {
    const out = previewMergeDuplicate(req.query.keep_id, req.query.drop_id);
    res.json(out);
  } catch (err) { next(err); }
});

router.post('/admin/health/exclude-hc', requireAdmin, (req, res, next) => {
  try {
    const id = Number(req.body?.book_id);
    if (!Number.isInteger(id) || id <= 0) throw bad('book_id required');
    const book = db.prepare('SELECT id FROM books WHERE id=?').get(id);
    if (!book) return res.status(404).json({ error: 'book not found' });
    const excluded = req.body?.excluded ? 1 : 0;
    db.prepare('UPDATE books SET hardcover_excluded=? WHERE id=?').run(excluded, id);
    res.json({ ok: true, book_id: id, hardcover_excluded: excluded });
  } catch (err) { next(err); }
});

router.post('/admin/health/refresh-book', requireAdmin, async (req, res, next) => {
  try {
    const id = Number(req.body?.book_id);
    if (!Number.isInteger(id) || id <= 0) throw bad('book_id required');
    const book = db.prepare('SELECT * FROM books WHERE id=?').get(id);
    if (!book) return res.status(404).json({ error: 'book not found' });
    const result = await multiRefreshBook(book, { bypassCache: true });
    if (!book.hardcover_excluded && (result.matched || !(result.failed_sources || []).length)) {
      stampRefreshed(book.id);
    }
    if ((result.changed || []).includes('hardcover_id')) invalidateWorkGraph();
    res.json({ ok: true, book_id: book.id, ...result });
  } catch (err) { next(err); }
});

router.post('/admin/health/sync-legacy-series', requireAdmin, (req, res) => {
  res.json({ ok: true, ...syncLegacySeries() });
});

router.post('/admin/health/pool-covers', requireAdmin, (req, res) => {
  const userId = req.body?.user_id && Number.isInteger(Number(req.body.user_id))
    ? Number(req.body.user_id)
    : null;
  res.json({ ok: true, ...poolCoversFromSiblings(userId) });
});

router.post('/admin/health/merge-duplicate', requireAdmin, (req, res, next) => {
  try {
    const out = mergeDuplicateBooks(req.body?.keep_id, req.body?.drop_id);
    res.json(out);
  } catch (err) { next(err); }
});

router.post('/admin/health/clear-hc-misses', requireAdmin, (req, res) => {
  const info = db.prepare('DELETE FROM hc_misses').run();
  res.json({ ok: true, cleared: info.changes });
});

router.post('/admin/health/run-cleanup', requireAdmin, (req, res) => {
  res.json({ ok: true, cleaned: runCleanup() });
});

router.put('/admin/settings/hc-catchup', requireAdmin, (req, res, next) => {
  try {
    const nextCfg = updateHcCatchupConfig({
      enabled: req.body?.enabled,
      reserve: req.body?.reserve,
      window_minutes: req.body?.window_minutes,
      retry_older_days: req.body?.retry_older_days,
    });
    res.json({ ok: true, hc_catchup: nextCfg });
  } catch (err) { next(err); }
});

// ---- Activity log & Member Inspector ----

const ACTIVITY_CATEGORIES = new Set(['sync', 'discord', 'library', 'auth', 'job', 'error']);

router.get('/admin/activity', requireAdmin, (req, res) => {
  const where = [];
  const params = [];

  if (req.query.user_id) {
    const uid = Number(req.query.user_id);
    if (Number.isInteger(uid) && uid > 0) {
      where.push('a.user_id = ?');
      params.push(uid);
    }
  }
  const cat = String(req.query.category || '').trim().toLowerCase();
  if (cat && ACTIVITY_CATEGORIES.has(cat)) {
    where.push('a.category = ?');
    params.push(cat);
  }
  const daysRaw = req.query.days !== undefined ? Number(req.query.days) : 7;
  if (Number.isFinite(daysRaw) && daysRaw > 0) {
    where.push("a.created_at >= datetime('now', ?)");
    params.push(`-${Math.min(365, Math.floor(daysRaw))} days`);
  }
  const q = String(req.query.q || '').trim().toLowerCase();
  if (q) {
    where.push('(lower(a.summary) LIKE ? OR lower(COALESCE(a.detail, \'\')) LIKE ? OR lower(a.action) LIKE ?)');
    const like = `%${q}%`;
    params.push(like, like, like);
  }
  const limit = Math.max(1, Math.min(300, Math.floor(Number(req.query.limit) || 100)));
  const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';

  const total = db.prepare(`SELECT COUNT(*) AS n FROM activity_log a ${whereSql}`).get(...params).n;
  const items = db.prepare(`
    SELECT a.id, a.user_id, u.name AS user_name, a.category, a.action, a.summary, a.detail, a.created_at
    FROM activity_log a
    LEFT JOIN users u ON u.id = a.user_id
    ${whereSql}
    ORDER BY a.id DESC
    LIMIT ?`).all(...params, limit);

  res.json({ items, total });
});

router.get('/admin/member/:userId', requireAdmin, (req, res) => {
  const uid = Number(req.params.userId);
  if (!Number.isInteger(uid) || uid <= 0) return res.status(400).json({ error: 'invalid user_id' });
  const user = db.prepare(`
    SELECT u.id, u.name, u.is_admin, u.profile_public, u.share_compare, u.created_at AS joined,
      (SELECT COUNT(*) FROM books b WHERE b.user_id = u.id) AS books,
      (SELECT COUNT(*) FROM events e WHERE e.user_id = u.id AND e.status = 'finished') AS finished,
      (SELECT COUNT(*) FROM events e WHERE e.user_id = u.id AND e.status = 'reading') AS reading,
      (SELECT COUNT(*) FROM tbr t WHERE t.user_id = u.id AND t.status = 'queued') AS tbr_queued,
      (SELECT COUNT(*) FROM sessions s WHERE s.user_id = u.id AND s.expires_at > datetime('now')) AS sessions,
      (SELECT MAX(s2.created_at) FROM sessions s2 WHERE s2.user_id = u.id) AS last_login
    FROM users u WHERE u.id = ?`).get(uid);
  if (!user) return res.status(404).json({ error: 'no such user' });

  const safeLink = (sql) => db.prepare(sql).get(uid) || null;
  const links = {
    abs: safeLink('SELECT server_url, abs_username, library_name, last_synced_at, last_error, created_at FROM abs_links WHERE user_id=?'),
    kobo: safeLink('SELECT last_synced_at, last_error, created_at FROM kobo_links WHERE user_id=?'),
    bookbridge: safeLink('SELECT bookbridge_username, include_aligned, last_synced_at, last_error, created_at FROM bookbridge_links WHERE user_id=?'),
    bookorbit: safeLink('SELECT server_url, bookorbit_username, last_synced_at, last_error, created_at FROM bookorbit_links WHERE user_id=?'),
    kosync: safeLink(`SELECT last_push_at, created_at,
      (SELECT COUNT(*) FROM kosync_docs d WHERE d.user_id = kosync_links.user_id) AS docs,
      (SELECT COUNT(*) FROM kosync_docs d WHERE d.user_id = kosync_links.user_id AND d.book_id IS NULL) AS pending
      FROM kosync_links WHERE user_id=?`),
  };

  const abs_pending = db.prepare(
    'SELECT item_id, title, author, progress, is_finished, reason, updated_at FROM abs_pending WHERE user_id=? ORDER BY updated_at DESC LIMIT 50'
  ).all(uid);
  const abs_ignored = db.prepare(
    'SELECT item_id, title, created_at FROM abs_ignored WHERE user_id=? ORDER BY created_at DESC LIMIT 50'
  ).all(uid);

  const jobs = db.prepare(
    'SELECT id, kind, status, error, result, created_at, updated_at FROM jobs WHERE user_id=? ORDER BY id DESC LIMIT 20'
  ).all(uid).map((j) => {
    let parsed = null;
    try { parsed = j.result ? JSON.parse(j.result) : null; } catch { parsed = null; }
    return {
      ...j,
      summary: summarizeJobResult(j.kind, parsed, j.status, j.error),
      is_noop: j.status === 'done' && isNoopSyncJob(j.kind, parsed),
    };
  });

  const activity = db.prepare(
    'SELECT id, category, action, summary, detail, created_at FROM activity_log WHERE user_id=? ORDER BY id DESC LIMIT 50'
  ).all(uid);

  res.json({
    user: { ...user, is_admin: !!user.is_admin, profile_public: !!user.profile_public, share_compare: !!user.share_compare },
    links,
    abs_pending,
    abs_ignored,
    jobs,
    activity,
  });
});

export default router;
