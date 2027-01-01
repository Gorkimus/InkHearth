// In-process job worker for multi-minute ops. One job at a time, FIFO; the
// runner registry keeps job kinds decoupled from the HTTP layer. Jobs live in
// the jobs table so the client starts + polls over plain REST.
import { db } from './db.js';
import { runLibraryImport } from './imports/library-import.js';
import { runAbsImport } from './imports/abs-import.js';
import { runRecommendations } from './recommendations/generate.js';
import { runKoboSync } from './kobo/sync.js';
import { runBookRefresh } from './imports/book-refresh.js';
import { runAbsSync } from './abs/sync.js';
import { runBookBridgeSync } from './bookbridge/sync.js';
import { runBookOrbitSync } from './bookorbit/sync.js';
import { runFreeGapFill, runHcCatchup, runRefreshStaleSeriesRosters } from './admin/library-health.js';
import { isNoopSyncJob, summarizeJobResult, logActivity } from './activity.js';

export const runners = {
  kobo_import: (payload, report, uid, token) => runLibraryImport({ uid, provider: 'kobo', ...payload }, report, token),
  audible_import: (payload, report, uid, token) => runLibraryImport({ uid, provider: 'audible', ...payload }, report, token),
  goodreads_import: (payload, report, uid, token) => runLibraryImport({ uid, provider: 'goodreads', ...payload }, report, token),
  libby_import: (payload, report, uid, token) => runLibraryImport({ uid, provider: 'libby', ...payload }, report, token),
  storygraph_import: (payload, report, uid, token) => runLibraryImport({ uid, provider: 'storygraph', ...payload }, report, token),
  abs_import: (payload, report, uid) => runAbsImport({ ...payload, uid }, report),
  recommendations: (payload, report, uid) => runRecommendations(payload, report, uid),
  kobo_sync: (payload, report, uid) => runKoboSync(payload, report, uid),
  book_refresh: (payload, report, uid, token) => runBookRefresh(payload, report, uid, token),
  abs_sync: (payload, report, uid, token) => runAbsSync(payload, report, uid, token),
  bookbridge_sync: (payload, report, uid, token) => runBookBridgeSync(payload, report, uid, token),
  bookorbit_sync: (payload, report, uid, token) => runBookOrbitSync(payload, report, uid, token),
  free_gap_fill: (payload, report, uid, token) => runFreeGapFill(payload, report, uid, token),
  hc_catchup: (payload, report, uid, token) => runHcCatchup(payload, report, uid, token),
  refresh_series_rosters: (payload, report, uid, token) => runRefreshStaleSeriesRosters(payload, report, uid, token),
};

let pumping = false;

// Client payloads may carry only these op-specific fields — everything else
// (the owner uid above all) is stripped before a runner sees it, so a crafted
// payload can never redirect writes into another account. The owner always
// comes from the authenticated job row.
const PAYLOAD_FIELDS = {
  kobo_import: ['hardcover', 'rows'],
  audible_import: ['hardcover', 'rows'],
  goodreads_import: ['hardcover', 'rows'],
  libby_import: ['hardcover', 'rows'],
  storygraph_import: ['hardcover', 'rows'],
  abs_import: ['rematch'],
  recommendations: ['candidates', 'hardcover', 'count', 'adventure', 'length', 'series'],
  kobo_sync: [],
  bookorbit_sync: [],
  book_refresh: ['only_missing', 'all_users', 'retry_older_days', 'reserve', 'bypass_cache'],
  free_gap_fill: ['user_id', 'limit', 'kind'],
  hc_catchup: ['auto', 'reserve', 'retry_older_days', 'free_limit'],
  refresh_series_rosters: ['limit', 'reserve'],
};
const sanitizePayload = (kind, payload) => {
  const out = {};
  for (const key of PAYLOAD_FIELDS[kind] || []) {
    if (payload && payload[key] !== undefined) out[key] = payload[key];
  }
  return out;
};

export function createJob(uid, kind, payload) {
  const info = db.prepare('INSERT INTO jobs (user_id, kind, payload) VALUES (?,?,?)')
    .run(uid, kind, JSON.stringify(payload || {}));
  pump();
  return Number(info.lastInsertRowid);
}

function pump() {
  if (pumping) return;
  pumping = true;
  process.nextTick(runNext);
}

async function runNext() {
  const job = db.prepare("SELECT * FROM jobs WHERE status='queued' ORDER BY id LIMIT 1").get();
  if (!job) {
    pumping = false;
    return;
  }
  db.prepare("UPDATE jobs SET status='running', updated_at=datetime('now') WHERE id=?").run(job.id);
  const report = (progress, progress_label) =>
    db.prepare("UPDATE jobs SET progress=?, progress_label=?, updated_at=datetime('now') WHERE id=?")
      .run(progress ?? null, progress_label ?? null, job.id);
  try {
    const runner = Object.hasOwn(runners, job.kind) ? runners[job.kind] : null;
    if (!runner) throw new Error(`no runner for job kind "${job.kind}"`);
    // Jobs run outside any request, so the runner gets the owner explicitly —
    // never a fallback that could touch the wrong library.
    let rawPayload = {};
    try { rawPayload = JSON.parse(job.payload || '{}'); } catch { rawPayload = {}; }
    const payload = sanitizePayload(job.kind, rawPayload);
    // Cooperative cancellation: cancel-aware runners poll token.cancelled()
    // between rows and stop cleanly; runners that ignore the token run to
    // completion as before.
    const cancelQ = db.prepare('SELECT cancel_requested FROM jobs WHERE id=?');
    const token = { cancelled: () => !!cancelQ.get(job.id)?.cancel_requested };
    const result = await runner(payload, report, job.user_id, token);
    db.prepare("UPDATE jobs SET status='done', result=?, updated_at=datetime('now') WHERE id=?")
      .run(JSON.stringify(result ?? {}), job.id);
    if (!isNoopSyncJob(job.kind, result)) {
      const cat = job.kind.endsWith('_sync') ? 'sync' : 'job';
      logActivity(
        job.user_id,
        cat,
        job.kind,
        `${job.kind}: ${summarizeJobResult(job.kind, result, 'done')}`,
        result ?? null
      );
    }
  } catch (err) {
    // err.detail (when present) is the raw technical cause for the admin's
    // job list; `error` is the member-facing sentence shown on retries.
    // Stored as valid JSON so GET /jobs/:id never crashes on JSON.parse.
    const detailJson = err.detail ? JSON.stringify({ detail: String(err.detail).slice(0, 1000) }) : null;
    db.prepare("UPDATE jobs SET status='error', error=?, result=?, updated_at=datetime('now') WHERE id=?")
      .run(String(err.message || err), detailJson, job.id);
    logActivity(
      job.user_id,
      'error',
      `${job.kind}_error`,
      `${job.kind} failed: ${err.message || err}`,
      err.detail ? { detail: String(err.detail).slice(0, 1000) } : null
    );
  }
  runNext();
}

// The worker is in-process, so anything still queued/running at boot belongs
// to a server that no longer exists — fail it rather than leave it spinning.
export function failOrphanedJobs() {
  db.prepare("UPDATE jobs SET status='error', error='interrupted by server restart', updated_at=datetime('now') WHERE status IN ('queued','running')").run();
}
