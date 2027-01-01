// Instance-wide persisted admin settings (`app_settings` table, schema 76).
import { db } from './db.js';

export const HC_CATCHUP_DEFAULTS = {
  enabled: false,
  reserve: 400,
  window_minutes: 90,
  retry_older_days: 30,
  last_run_at: null,
  last_run_day: null,
  last_summary: null,
};

export function getJsonSetting(key, fallback = null) {
  try {
    const row = db.prepare('SELECT value FROM app_settings WHERE key=?').get(key);
    if (!row) return fallback;
    return JSON.parse(row.value);
  } catch {
    return fallback;
  }
}

export function setJsonSetting(key, value) {
  db.prepare(`
    INSERT INTO app_settings (key, value, updated_at)
    VALUES (?, ?, datetime('now'))
    ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=datetime('now')
  `).run(key, JSON.stringify(value));
}

export function getHcCatchupConfig() {
  const stored = getJsonSetting('hc_catchup', null);
  const cfg = { ...HC_CATCHUP_DEFAULTS, ...(stored && typeof stored === 'object' ? stored : {}) };
  cfg.enabled = Boolean(cfg.enabled);
  cfg.reserve = Math.max(0, Math.min(4500, Math.round(Number(cfg.reserve) || HC_CATCHUP_DEFAULTS.reserve)));
  cfg.window_minutes = Math.max(15, Math.min(360, Math.round(Number(cfg.window_minutes) || HC_CATCHUP_DEFAULTS.window_minutes)));
  cfg.retry_older_days = Math.max(1, Math.min(365, Math.round(Number(cfg.retry_older_days) || HC_CATCHUP_DEFAULTS.retry_older_days)));
  return cfg;
}

export function updateHcCatchupConfig(patch = {}) {
  const cur = getHcCatchupConfig();
  const next = { ...cur };
  if (patch.enabled !== undefined) next.enabled = Boolean(patch.enabled);
  if (patch.reserve !== undefined) {
    const n = Math.round(Number(patch.reserve));
    if (!Number.isFinite(n) || n < 0 || n > 4500) {
      throw Object.assign(new Error('reserve must be between 0 and 4500'), { status: 400 });
    }
    next.reserve = n;
  }
  if (patch.window_minutes !== undefined) {
    const n = Math.round(Number(patch.window_minutes));
    if (!Number.isFinite(n) || n < 15 || n > 360) {
      throw Object.assign(new Error('window_minutes must be between 15 and 360'), { status: 400 });
    }
    next.window_minutes = n;
  }
  if (patch.retry_older_days !== undefined) {
    const n = Math.round(Number(patch.retry_older_days));
    if (!Number.isFinite(n) || n < 1 || n > 365) {
      throw Object.assign(new Error('retry_older_days must be between 1 and 365'), { status: 400 });
    }
    next.retry_older_days = n;
  }
  if (patch.last_run_at !== undefined) next.last_run_at = patch.last_run_at;
  if (patch.last_run_day !== undefined) next.last_run_day = patch.last_run_day;
  if (patch.last_summary !== undefined) next.last_summary = patch.last_summary;
  setJsonSetting('hc_catchup', next);
  return next;
}
