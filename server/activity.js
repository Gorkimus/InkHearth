// Shared activity logging, job summarization, and no-op sync detection.
// Used by the janitor (cleanup.js), job worker (jobs.js), Discord crier
// (discord.js), routes, and the Admin panel's Activity Log + Member Inspector.
import { db } from './db.js';

const SYNC_KINDS = new Set(['abs_sync', 'bookbridge_sync', 'bookorbit_sync', 'kobo_sync']);
const MUTATION_KEYS = [
  'books_added',
  'finished_dated',
  'finished_closed',
  'finished_undated',
  'reading_opened',
  'reading_updated',
  'pending',
  'imported',
  'state_updates',
  'events_created',
  'updated',
  'opened',
  'closed',
  'finished',
];

function parseResult(result) {
  if (!result) return null;
  if (typeof result === 'object') return result;
  try { return JSON.parse(String(result)); } catch { return null; }
}

export function isNoopSyncJob(kind, result) {
  if (!SYNC_KINDS.has(kind)) return false;
  const r = parseResult(result);
  if (!r || typeof r !== 'object') return false;
  return MUTATION_KEYS.every((k) => !Number(r[k]));
}

export function summarizeJobResult(kind, result, status, error = null) {
  if (status === 'error') {
    const msg = String(error || 'failed').trim();
    return msg.length > 120 ? `${msg.slice(0, 117)}…` : msg;
  }
  if (status === 'running') return 'running…';
  if (status === 'queued') return 'queued';
  const r = parseResult(result);
  if (!r || typeof r !== 'object') return 'done';
  if (SYNC_KINDS.has(kind)) {
    const bits = [];
    const added = Number(r.books_added || r.imported || 0);
    const fin = Number(r.finished_dated || 0) + Number(r.finished_closed || 0)
      + Number(r.finished_undated || 0) + Number(r.finished || 0) + Number(r.closed || 0);
    const reading = Number(r.reading_opened || 0) + Number(r.reading_updated || 0)
      + Number(r.opened || 0) + Number(r.state_updates || 0);
    const pending = Number(r.pending || 0);
    const updated = Number(r.updated || 0);
    const events = Number(r.events_created || 0);
    if (added) bits.push(`+${added} added`);
    if (fin) bits.push(`${fin} finished`);
    if (reading) bits.push(`${reading} reading`);
    if (events && !fin && !reading) bits.push(`${events} events`);
    if (updated && !reading) bits.push(`${updated} updated`);
    if (pending) bits.push(`${pending} pending`);
    if (r.cancelled) bits.push('cancelled');
    return bits.length ? bits.join(' · ') : 'no changes';
  }
  if (kind === 'recommendations') {
    if (r.verified != null) return `${r.verified} verified${r.proposed != null ? ` / ${r.proposed}` : ''}`;
  }
  if (kind === 'book_refresh' || kind === 'free_gap_fill') {
    const total = r.candidates ?? r.checked;
    const parts = [];
    if (r.matched != null) parts.push(`${r.matched} matched`);
    if (r.updated != null) parts.push(`${r.updated} updated`);
    if (total != null) parts.push(`${total} checked`);
    if (r.capped) parts.push('daily cap');
    else if (r.reserve_hit) parts.push('quota reserve');
    return parts.length ? parts.join(' · ') : 'done';
  }
  if (kind === 'hc_catchup') {
    const parts = [];
    if (r.covers_pooled) parts.push(`${r.covers_pooled} pooled`);
    if (r.hc_updated) parts.push(`${r.hc_updated} HC`);
    if (r.free_updated) parts.push(`${r.free_updated} free`);
    if (!parts.length) parts.push('caught up');
    if (r.capped) parts.push('daily cap');
    else if (r.reserve_hit) parts.push('quota reserve');
    return parts.join(' · ');
  }
  if (kind === 'refresh_series_rosters') {
    const parts = [];
    if (r.refreshed != null) parts.push(`${r.refreshed} refreshed`);
    if (r.candidates != null) parts.push(`${r.candidates} stale`);
    if (r.failed) parts.push(`${r.failed} failed`);
    if (r.capped) parts.push('daily cap');
    else if (r.reserve_hit) parts.push('quota reserve');
    return parts.length ? parts.join(' · ') : 'done';
  }
  if (r.imported != null || r.events_created != null || r.skipped != null) {
    const parts = [];
    if (r.imported) parts.push(`+${r.imported} imported`);
    if (r.events_created) parts.push(`${r.events_created} events`);
    if (r.skipped) parts.push(`${r.skipped} skipped`);
    return parts.length ? parts.join(' · ') : 'no changes';
  }
  if (r.detail) return String(r.detail).slice(0, 120);
  return 'done';
}

export function logActivity(userId, category, action, summary, detail = null) {
  try {
    const sum = String(summary || action || '').slice(0, 300);
    let detailStr = null;
    if (detail !== null && detail !== undefined) {
      detailStr = (typeof detail === 'string' ? detail : JSON.stringify(detail)).slice(0, 2000);
    }
    db.prepare(
      'INSERT INTO activity_log (user_id, category, action, summary, detail) VALUES (?,?,?,?,?)'
    ).run(userId ?? null, String(category || 'info'), String(action || ''), sum, detailStr);
  } catch { /* best-effort — never break callers or early boot */ }
}

export function pruneActivityLog(days = 60) {
  try {
    const d = Math.max(1, Math.floor(Number(days) || 60));
    return db.prepare("DELETE FROM activity_log WHERE created_at < datetime('now', ?)")
      .run(`-${d} days`).changes;
  } catch {
    return 0;
  }
}
