// The town crier: echoes live reading activity to the household's Discord.
// A webhook URL (channel ⚙️ → Integrations → Webhooks) is the whole contract —
// POST a small JSON, a message appears. No bot, no library, no schema.
//
// What reaches Discord mirrors the circle-nudge rules exactly (see notify.js):
// live finishes from the app and finishes first observed by an ABS/BookOrbit
// sync — never import/backfill paths, which don't call these functions at all.
// Starts fire from UI actions (quick-status, manual log, edit-to-reading),
// live KOReader pushes, and fresh post-initial-sync starts from batch pollers
// (ABS, BookBridge, BookOrbit, Kobo) — gated on an existing last_synced_at and
// a fresh activity timestamp so first-link backfills and old stalled rows stay
// quiet. Manual pending-doc mappings and DNFs never announce.
//
// Burst-proofing (two-tier):
//   1. Normal pace (up to DISCORD_SPREE_THRESHOLD finishes, default 3, within
//      the rolling spree window): announcements gather per member for
//      DISCORD_BATCH_SECONDS (default 60s) anchored at the first event, then
//      post promptly as one message.
//   2. Spree mode (4th+ distinct finish within DISCORD_SPREE_SECONDS, default
//      15 min — whether in one burst or 1-per-minute): switches that member's
//      finish batch to a 15-minute SLIDING quiet window that resets on every
//      new finish until they stop logging finishes for 15 full minutes, then
//      flushes everything gathered as ONE summary post.
//
// Delivery is strictly best-effort: fire-and-forget from the request path (a
// finish must never slow down or fail because Discord is down), failures log
// and drop, and a restart mid-window silently loses whatever was gathering.
import { db } from './db.js';
import { config } from './config.js';
import { logActivity } from './activity.js';

// `${uid}:${kind}` → { timer, items: Map<bookId, {title, author}>, spree: boolean }
const batches = new Map();
// uid → Map<bookId, timestampMs> tracking distinct finishes in the rolling
// spree window so slow manual backfills (1 book/min) still trip spree mode.
const recentFinishes = new Map();

const post = async (content) => {
  const safeContent = String(content || '').slice(0, 2000);
  const res = await fetch(config.discord.webhookUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      username: 'Inkhearth',
      content: safeContent,
      allowed_mentions: { parse: [] },
    }),
    signal: AbortSignal.timeout(8000),
  });
  if (!res.ok) {
    const snippet = (await res.text().catch(() => '')).slice(0, 120);
    throw new Error(`HTTP ${res.status}${snippet ? `: ${snippet}` : ''}`);
  }
  return res;
};

const KIND_META = {
  finish: ['📚', 'finished'],
  start: ['▶️', 'started reading'],
};

const messageFor = (name, verb, emoji, items, appLink) => {
  const titles = [...items.values()];
  const head = `**${name}** ${verb}`;
  if (titles.length === 1) {
    const { title, author } = titles[0];
    return `${emoji} ${head} **${title}**${author ? ` by ${author}` : ''}`;
  }
  const shown = titles.slice(0, 3).map((t) => `*${t.title}*`).join(', ');
  const rest = titles.length - Math.min(3, titles.length);
  let tail = rest > 0 ? `, and ${rest} more` : '';
  tail += appLink ? ` — [check them out on InkHearth](${appLink})` : '!';
  return `${emoji} ${head} ${titles.length} books — ${shown}${tail}`;
};

const flush = (uid, kind) => {
  const key = `${uid}:${kind}`;
  const batch = batches.get(key);
  batches.delete(key);
  if (!batch || !batch.items.size) return;
  const name = db.prepare('SELECT name FROM users WHERE id=?').get(uid)?.name || 'A reader';
  const appLink = config.discord.appUrl ? `${config.discord.appUrl}/#members/${uid}` : null;
  const [emoji, verb] = KIND_META[kind];
  const msg = messageFor(name, verb, emoji, batch.items, appLink);
  const books = [...batch.items.values()];
  logActivity(uid, 'discord', kind === 'finish' ? 'announce_finish' : 'announce_start', msg, { books });
  post(msg).catch((err) => {
    console.error(`[${new Date().toISOString()}] discord flush failed:`, err.message);
    logActivity(uid, 'error', 'discord_error', `Discord ${kind} flush failed: ${err.message}`, { books });
  });
};

// Pure helper for sync-poller announcement gating (also pinned by the smoke
// suite): only announce starts/finishes when the link has already completed an
// initial sync AND the device/server activity timestamp is fresh (within
// windowMs of nowMs). Keeps first-link backfills and stale re-scans quiet.
export function shouldAnnounceSyncStart(lastSyncedAt, observedMs, windowMs, nowMs = Date.now()) {
  if (!lastSyncedAt) return false;
  if (!Number.isFinite(observedMs)) return false;
  return nowMs - observedMs <= windowMs;
}
export const shouldAnnounceSyncFinish = shouldAnnounceSyncStart;

// Pure helper for spree-window decisions (also pinned by the smoke suite).
export function recordFinishAndCheckSpree(recentMap, uid, bookId, nowMs, spreeMs, threshold) {
  let seen = recentMap.get(uid);
  if (!seen) { seen = new Map(); recentMap.set(uid, seen); }
  const cutoff = nowMs - spreeMs;
  for (const [id, ts] of seen) if (ts < cutoff) seen.delete(id);
  seen.set(bookId, nowMs);
  return seen.size > threshold;
}

const enqueue = (uid, kind, book) => {
  if (!config.discord.webhookUrl || !book?.id || !book?.title) return;
  const batchMs = Math.max(0, config.discord.batchSeconds) * 1000;
  const spreeMs = Math.max(batchMs, Math.max(0, config.discord.spreeSeconds) * 1000);
  const threshold = Math.max(1, config.discord.spreeThreshold);

  const isSpree = kind === 'finish'
    && recordFinishAndCheckSpree(recentFinishes, uid, book.id, Date.now(), spreeMs, threshold);

  const key = `${uid}:${kind}`;
  let batch = batches.get(key);
  if (!batch) {
    batch = { timer: null, items: new Map(), spree: isSpree };
    batches.set(key, batch);
    batch.timer = setTimeout(() => flush(uid, kind), isSpree ? spreeMs : batchMs);
    batch.timer.unref();
  } else if (isSpree) {
    // Spree mode: reset the 15-minute inactivity timer on every new finish.
    clearTimeout(batch.timer);
    batch.spree = true;
    batch.timer = setTimeout(() => flush(uid, kind), spreeMs);
    batch.timer.unref();
  }
  batch.items.set(book.id, { title: book.title, author: book.author || null });
};

export function announceFinish(uid, book) { enqueue(uid, 'finish', book); }
export function announceStart(uid, book) { enqueue(uid, 'start', book); }
