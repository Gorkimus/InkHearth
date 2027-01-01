import { existsSync, mkdirSync, readdirSync, statSync, unlinkSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';
import { config } from './config.js';
import { db } from './db.js';

// Consistent SQLite snapshots of the live database. VACUUM INTO reads a
// stable view, so it is safe while the server serves and writes normally.
// Cache tables (metadata_cache, hc_misses) are stripped from snapshot copies
// only — never from the live DB — so backups stay lean (~2–3 MB instead of
// 18+ MB). Only auto-generated snapshots (booktracker-<stamp>.db) are pruned
// by pruneSnapshots(); hand-made ones are only pruned explicitly.

const backupDir = path.join(config.root, 'backups');
export const AUTO_SNAPSHOT = /^booktracker-\d{14}(?:-\d+)?\.db$/;

// In-memory cache for PRAGMA user_version so listing 100+ snapshots is fast.
const schemaCache = new Map(); // `${name}:${mtimeMs}:${size}` -> number | null

function readSchemaVersion(fullPath, name, st) {
  const key = `${name}:${st.mtimeMs}:${st.size}`;
  if (schemaCache.has(key)) return schemaCache.get(key);
  let ver = null;
  let snap;
  try {
    snap = new DatabaseSync(fullPath, { readOnly: true });
    ver = snap.prepare('PRAGMA user_version').get()?.user_version ?? null;
  } catch {
    ver = null;
  } finally {
    try { snap?.close(); } catch { /* ignore */ }
  }
  schemaCache.set(key, ver);
  if (schemaCache.size > 500) {
    const first = schemaCache.keys().next().value;
    if (first !== undefined) schemaCache.delete(first);
  }
  return ver;
}

export function listBackups() {
  if (!existsSync(backupDir)) return [];
  return readdirSync(backupDir)
    .filter((f) => f.endsWith('.db'))
    .map((name) => {
      const fullPath = path.join(backupDir, name);
      const st = statSync(fullPath);
      return {
        name,
        bytes: st.size,
        kind: AUTO_SNAPSHOT.test(name) ? 'auto' : 'manual',
        mtime: st.mtime.toISOString(),
        mtimeMs: st.mtimeMs,
        schema_version: readSchemaVersion(fullPath, name, st),
      };
    })
    .sort((a, b) => (b.mtimeMs - a.mtimeMs) || b.name.localeCompare(a.name))
    .map(({ mtimeMs, ...rest }) => rest);
}

// ISO week key (`YYYY-Www`) from a UTC calendar date.
function isoWeekKey(y, m, d) {
  const dt = new Date(Date.UTC(y, m - 1, d));
  const dayNum = dt.getUTCDay() || 7;
  dt.setUTCDate(dt.getUTCDate() + 4 - dayNum);
  const yearStart = new Date(Date.UTC(dt.getUTCFullYear(), 0, 1));
  const weekNo = Math.ceil((((dt - yearStart) / 86400000) + 1) / 7);
  return `${dt.getUTCFullYear()}-W${String(weekNo).padStart(2, '0')}`;
}

// Pure tiered GFS retention selector for auto-snapshot filenames.
// Keeps the newest `daily` files unconditionally, then the newest file per
// ISO week until `weekly` distinct weeks are kept, then the newest file per
// calendar month until `monthly` distinct months are kept.
export function selectSnapshotsToKeep(autoNames, { daily = 14, weekly = 8, monthly = 6 } = {}) {
  const sorted = [...autoNames].sort((a, b) => b.localeCompare(a));
  const keep = new Set();
  const keptWeeks = new Set();
  const keptMonths = new Set();
  const dailyMax = Math.max(0, Number(daily) || 0);
  const weeklyMax = Math.max(0, Number(weekly) || 0);
  const monthlyMax = Math.max(0, Number(monthly) || 0);

  for (let i = 0; i < sorted.length; i++) {
    const name = sorted[i];
    if (i < dailyMax) {
      keep.add(name);
      continue;
    }
    const m = /^booktracker-(\d{4})(\d{2})(\d{2})/.exec(name);
    if (!m) continue;
    const y = Number(m[1]);
    const mo = Number(m[2]);
    const d = Number(m[3]);
    const weekKey = isoWeekKey(y, mo, d);
    const monthKey = `${m[1]}-${m[2]}`;
    if (keptWeeks.size < weeklyMax && !keptWeeks.has(weekKey)) {
      keptWeeks.add(weekKey);
      keep.add(name);
    } else if (keptMonths.size < monthlyMax && !keptMonths.has(monthKey)) {
      keptMonths.add(monthKey);
      keep.add(name);
    }
  }
  return keep;
}

export function takeSnapshot({ stripCache = true } = {}) {
  mkdirSync(backupDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/\D/g, '').slice(0, 14);
  // Second-granularity stamps collide when two snapshots land in the same
  // second (the smoke's backup test + restore-point do exactly that) and
  // VACUUM INTO refuses to overwrite — so walk a suffix until free.
  let file = `booktracker-${stamp}.db`;
  let target = path.join(backupDir, file);
  for (let n = 1; existsSync(target); n++) {
    file = `booktracker-${stamp}-${n}.db`;
    target = path.join(backupDir, file);
  }
  db.exec(`VACUUM INTO '${target.replace(/'/g, "''")}'`);
  if (stripCache) {
    let snap;
    try {
      snap = new DatabaseSync(target);
      try { snap.exec('DELETE FROM metadata_cache'); } catch { /* older/minimal schema */ }
      try { snap.exec('DELETE FROM hc_misses'); } catch { /* older/minimal schema */ }
      snap.exec('VACUUM');
    } catch { /* best-effort shrink — snapshot itself is already valid */ }
    finally {
      try { snap?.close(); } catch { /* ignore */ }
    }
  }
  return { file, bytes: statSync(target).size };
}

export function pruneSnapshots(policy) {
  const auto = readdirSync(backupDir)
    .filter((n) => AUTO_SNAPSHOT.test(n))
    .sort((a, b) => b.localeCompare(a));
  if (typeof policy === 'number') {
    for (const name of auto.slice(policy)) {
      try { unlinkSync(path.join(backupDir, name)); } catch { /* ignore */ }
    }
    return;
  }
  const keepSet = selectSnapshotsToKeep(auto, policy || {});
  for (const name of auto) {
    if (!keepSet.has(name)) {
      try { unlinkSync(path.join(backupDir, name)); } catch { /* ignore */ }
    }
  }
}

export function deleteBackup(name) {
  const clean = String(name || '');
  if (!clean || path.basename(clean) !== clean || !clean.endsWith('.db')) {
    throw Object.assign(new Error('invalid backup filename'), { status: 400 });
  }
  const all = listBackups();
  const target = all.find((b) => b.name === clean);
  if (!target) throw Object.assign(new Error('backup not found'), { status: 404 });
  if (all.length <= 1) {
    throw Object.assign(new Error('cannot delete the last remaining backup'), { status: 400 });
  }
  const fullPath = path.join(backupDir, clean);
  unlinkSync(fullPath);
  return { deleted: clean, freed_bytes: target.bytes };
}

export function pruneManualSnapshots(keep = 5) {
  const keepCount = Math.max(1, Math.floor(Number(keep) || 5));
  const manuals = listBackups().filter((b) => b.kind === 'manual');
  let deleted = 0;
  let freed_bytes = 0;
  for (const b of manuals.slice(keepCount)) {
    try {
      unlinkSync(path.join(backupDir, b.name));
      deleted++;
      freed_bytes += b.bytes;
    } catch { /* ignore */ }
  }
  return { deleted, freed_bytes, kept: Math.min(keepCount, manuals.length) };
}
