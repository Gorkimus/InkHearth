// The janitor: clutter that accumulates forever without this — expired
// login sessions (only an explicit logout ever removed them), uploaded Kobo
// device databases (they contain live sync credentials, so they must not
// outlive their import by much), data/tmp leftovers, notifications (read
// ones die at 30 days, dismissed ones a day after their ✕), finished
// jobs past their month, no-op hourly sync jobs past 3 days, orphaned covers,
// and old activity_log entries. Poll deadlines close here too, as the backstop
// behind the polls' lazy close-on-read. Runs on the CLEANUP_HOURS clock
// (see index.js); files get a 24h grace so an in-flight import never loses
// its upload mid-parse.
import { readdirSync, rmSync, statSync } from 'node:fs';
import path from 'node:path';
import { db } from './db.js';
import { config } from './config.js';
import { closeDuePolls } from './routes/polls.js';
import { pruneMetadataCache } from './metadata/cache.js';
import { isNoopSyncJob, pruneActivityLog } from './activity.js';

const FILE_GRACE_MS = 24 * 60 * 60 * 1000;
const NOTIF_RETENTION_DAYS = 30;

export function runCleanup() {
  const out = {
    sessions: 0, files: 0, notifications: 0, jobs: 0, polls: 0,
    pairings: 0, metadata_cache: 0, hc_misses: 0, series_cache: 0, invites: 0,
    noop_jobs: 0, orphan_covers: 0, activity_log: 0,
  };

  // Same clock comparison the session lookup uses, so a session this deletes
  // is exactly one the app would no longer accept anyway.
  out.sessions = db
    .prepare("DELETE FROM sessions WHERE expires_at <= datetime('now')")
    .run().changes;

  // Pairing requests: decided rows carry a spent reset token; undecided ones
  // expired silently hours ago (requests live 10 minutes). A day keeps
  // recent history visible while sweeping everything that could ever matter.
  out.pairings = db
    .prepare("DELETE FROM pairings WHERE created_at <= datetime('now', '-1 day')")
    .run().changes;

  // SEEN notifications age out at 30 days; unread ones wait however long it
  // takes. DISMISSED ones (the bell's ✕ / Clear all) are gone a day later —
  // deliberate dismissal needs no long memory.
  out.notifications = db
    .prepare(`DELETE FROM notifications
      WHERE (seen_at IS NOT NULL AND seen_at < datetime('now', ?))
         OR (dismissed_at IS NOT NULL AND dismissed_at < datetime('now', '-1 day'))`)
    .run(`-${NOTIF_RETENTION_DAYS} days`).changes;

  // Finished jobs older than a month — running/queued rows are never
  // touched. Without this the jobs table grows forever (nothing else prunes
  // it; members only delete their own).
  out.jobs = db
    .prepare("DELETE FROM jobs WHERE status IN ('done','error') AND updated_at < datetime('now', '-30 days')")
    .run().changes;

  // Prune 0-change hourly sync jobs older than 3 days so the jobs table
  // stays compact and readable.
  const oldSyncs = db.prepare(`
    SELECT id, kind, result FROM jobs
    WHERE status='done'
      AND kind IN ('abs_sync','bookbridge_sync','bookorbit_sync','kobo_sync')
      AND updated_at < datetime('now', '-3 days')`).all();
  const noopIds = oldSyncs.filter((r) => isNoopSyncJob(r.kind, r.result)).map((r) => r.id);
  if (noopIds.length) {
    const delJob = db.prepare('DELETE FROM jobs WHERE id=?');
    for (const id of noopIds) out.noop_jobs += delJob.run(id).changes;
  }

  // Expired Hardcover negative cache entries (>14d), stale series rosters (>30d),
  // and expired unused invite/reset links (>7d past expiry).
  out.hc_misses = db
    .prepare("DELETE FROM hc_misses WHERE checked_at <= datetime('now', '-14 days')")
    .run().changes;
  out.series_cache = db
    .prepare("DELETE FROM series_cache WHERE fetched_at <= datetime('now', '-30 days')")
    .run().changes;
  out.invites = db
    .prepare("DELETE FROM invites WHERE used_by IS NULL AND use_count = 0 AND expires_at IS NOT NULL AND expires_at <= datetime('now', '-7 days')")
    .run().changes;

  // Poll deadlines: usually already closed by the lazy sweep on the poll
  // reads; this catches the ones nobody happened to look at.
  try { out.polls = closeDuePolls(); } catch { /* next sweep retries */ }

  // Expired provider metadata cache entries (and row-cap trim).
  try { out.metadata_cache = pruneMetadataCache(); } catch { /* next sweep retries */ }

  // Prune old activity_log entries past 60 days.
  out.activity_log = pruneActivityLog(60);

  for (const dir of ['uploads', 'tmp']) {
    const full = path.join(config.root, 'data', dir);
    let names = [];
    try { names = readdirSync(full); } catch { continue; } // no dir — nothing to do
    for (const name of names) {
      const file = path.join(full, name);
      try {
        if (Date.now() - statSync(file).mtimeMs > FILE_GRACE_MS) {
          // rmSync recursive handles both stale files and orphaned BookBridge
          // snapshot directories (data/tmp/bb-*) where unlinkSync threw EISDIR.
          rmSync(file, { recursive: true, force: true });
          out.files++;
        }
      } catch { /* raced or unreadable — the next sweep retries */ }
    }
  }

  // Sweep orphaned cover files unreferenced by any books.cover_url (>24h grace).
  try {
    const coversDir = path.join(config.root, 'data', 'covers');
    const coverFiles = readdirSync(coversDir);
    const used = new Set(
      db.prepare("SELECT cover_url FROM books WHERE cover_url LIKE '/covers/%'").all()
        .map((r) => path.basename(String(r.cover_url || '').split('?')[0]))
    );
    for (const name of coverFiles) {
      if (used.has(name)) continue;
      const file = path.join(coversDir, name);
      try {
        if (Date.now() - statSync(file).mtimeMs > FILE_GRACE_MS) {
          rmSync(file, { force: true });
          out.orphan_covers++;
        }
      } catch { /* next sweep retries */ }
    }
  } catch { /* no covers dir — nothing to do */ }

  try { db.exec('PRAGMA optimize'); } catch { /* best-effort */ }
  return out;
}
