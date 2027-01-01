import { readFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// Server start time doubles as the deploy/version marker the SPA checks
// against localStorage to announce "the app was updated" after a restart.
const startedAt = new Date().toISOString();

// Tiny .env loader — avoids a dotenv dependency.
const env = {};
const envPath = path.join(root, '.env');
if (existsSync(envPath)) {
  for (const line of readFileSync(envPath, 'utf8').split(/\r?\n/)) {
    if (line.trim().startsWith('#')) continue;
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m) env[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
}

export const config = {
  root,
  startedAt,
  port: Number(process.env.PORT || env.PORT || 3222),
  dbPath: process.env.BT_DB_PATH || env.BT_DB_PATH || path.join(root, 'data', 'booktracker.db'),
  defaultUserName: process.env.DEFAULT_USER_NAME || env.DEFAULT_USER_NAME || 'Reader',
  cookieSecure: (process.env.COOKIE_SECURE || env.COOKIE_SECURE || '') === '1',
  // Set TRUST_PROXY=1 when the app runs behind one reverse proxy, so req.ip
  // (login rate limit, login_audit) is the client's address, not the proxy's.
  trustProxy: (process.env.TRUST_PROXY || env.TRUST_PROXY || '') === '1',
  hardcoverToken: process.env.HARDCOVER_TOKEN || env.HARDCOVER_TOKEN || '',
  // Optional second Hardcover token — a friend's account donating capacity.
  // The primary burns first; a daily-capped token is parked until its reset
  // and this one takes over (same shape as the Google Books key pair).
  hardcoverToken2: process.env.HARDCOVER_TOKEN_2 || env.HARDCOVER_TOKEN_2 || '',
  // Optional free-tier key (console.cloud.google.com → Books API). Without it
  // Google's keyless quota is routinely 429 on shared IPs; with it Google is a
  // reliable fallback instead of a coin flip.
  googleBooksKey: process.env.GOOGLE_BOOKS_API_KEY || env.GOOGLE_BOOKS_API_KEY || '',
  // Second free-tier key — takes over when the first burns its daily quota.
  googleBooksKey2: process.env.GOOGLE_BOOKS_API_KEY_2 || env.GOOGLE_BOOKS_API_KEY_2 || '',
  // Shown in the tab title, favicon and header when set ("STAGING") so two
  // instances open side by side are never mistaken for each other.
  instanceLabel: process.env.INSTANCE_LABEL || env.INSTANCE_LABEL || '',
  koboSync: {
    // Device-link polling. Endpoint override for the protocol spike; hours
    // between automatic pulls (0 disables auto-sync — manual "Sync now" only).
    endpoint: process.env.KOBO_SYNC_ENDPOINT || env.KOBO_SYNC_ENDPOINT || 'https://storeapi.kobo.com',
    clientKey: process.env.KOBO_CLIENT_KEY || env.KOBO_CLIENT_KEY || '',
    hours: Number(process.env.KOBO_SYNC_HOURS || env.KOBO_SYNC_HOURS || 6),
  },
  backup: {
    // Silent nightly snapshots (see server/backup.js). hours between checks
    // against the newest auto-snapshot's age (0 disables); keep = legacy flat
    // fallback; daily/weekly/monthly configure tiered GFS retention for
    // auto-snapshots. Hand-made .db files are never auto-pruned.
    hours: Number(process.env.BACKUP_HOURS || env.BACKUP_HOURS || 24),
    keep: Number(process.env.BACKUP_KEEP || env.BACKUP_KEEP || 60),
    daily: Number(process.env.BACKUP_KEEP_DAILY || env.BACKUP_KEEP_DAILY || 14),
    weekly: Number(process.env.BACKUP_KEEP_WEEKLY || env.BACKUP_KEEP_WEEKLY || 8),
    monthly: Number(process.env.BACKUP_KEEP_MONTHLY || env.BACKUP_KEEP_MONTHLY || 6),
  },
  discord: {
    // The town crier (see server/discord.js). webhookUrl empty = fully off —
    // no announcements, no timer, nothing. batchSeconds is the gather window:
    // a member's finishes/starts pile up for that long after the first one,
    // then leave as a single post ("finished 37 books — A, B, C, and 34
    // more"). 0 posts immediately. appUrl, when set, is appended to batch
    // posts as "See them in the app → <url>".
    webhookUrl: process.env.DISCORD_WEBHOOK_URL || env.DISCORD_WEBHOOK_URL || '',
    batchSeconds: Number(process.env.DISCORD_BATCH_SECONDS || env.DISCORD_BATCH_SECONDS || 60),
    // After a member logs more than spreeThreshold distinct finishes within
    // spreeSeconds (default: >3 finishes within 15 min), subsequent finishes
    // switch to a sliding spreeSeconds quiet window — resetting on each new
    // finish until they stop logging for 15 minutes, then posting one summary.
    spreeThreshold: Number(process.env.DISCORD_SPREE_THRESHOLD || env.DISCORD_SPREE_THRESHOLD || 3),
    spreeSeconds: Number(process.env.DISCORD_SPREE_SECONDS || env.DISCORD_SPREE_SECONDS || 900),
    appUrl: (process.env.DISCORD_APP_URL || env.DISCORD_APP_URL || '').replace(/\/$/, ''),
    inviteUrl: (process.env.DISCORD_INVITE_URL || env.DISCORD_INVITE_URL || '').trim(),
  },
  // Subtle URL printed in the top strip of exported tier-list PNGs (members
  // can turn it off in Account settings). Set to "" to disable instance-wide.
  exportBrandUrl: (process.env.EXPORT_BRAND_URL ?? env.EXPORT_BRAND_URL ?? 'gorkimus.github.io/InkHearth').trim(),
  llm: {
    // OpenAI-compatible endpoint (e.g. Google AI Studio's /v1beta/openai/).
    baseUrl: (process.env.LLM_BASE_URL || env.LLM_BASE_URL || '').replace(/\/$/, ''),
    apiKey: process.env.LLM_API_KEY || env.LLM_API_KEY || '',
    model: process.env.LLM_MODEL || env.LLM_MODEL || '',
    // Optional admin-sanctioned origins for self-hosted/LAN LLMs (e.g. Ollama).
    linkAllowlist: (process.env.LLM_LINK_ALLOWLIST || env.LLM_LINK_ALLOWLIST || '')
      .split(',').map((s) => s.trim().replace(/\/$/, '')).filter(Boolean),
  },
  abs: {
    // process.env first — compose injects .env as environment variables and
    // the container has no /app/.env file to parse.
    url: (process.env.ABS_URL || env.ABS_URL || '').replace(/\/$/, ''),
    token: process.env.ABS_API_TOKEN || env.ABS_API_TOKEN || '',
    libraryId: process.env.ABS_LIBRARY_ID || env.ABS_LIBRARY_ID || '',
    // Per-member ABS links also poll on a clock (hours between syncs, checked
    // every 30 min like the Kobo poll). 0 keeps it manual-only via "Sync now".
    syncHours: Number(process.env.ABS_SYNC_HOURS || env.ABS_SYNC_HOURS || 1),
    // Origins members may link their own ABS sync to, beyond abs.url — e.g. a
    // member's own offsite server. Comma-separated origin forms
    // (https://abs.example.com). Empty with no abs.url = no restriction
    // (dev/CI); any configured origin turns the allowlist on.
    linkAllowlist: (process.env.ABS_LINK_ALLOWLIST || env.ABS_LINK_ALLOWLIST || '')
      .split(',').map((s) => s.trim().replace(/\/$/, '')).filter(Boolean),
  },
  bookbridge: {
    // Path to BookBridge's SQLite database (typically a read-only mount, e.g.
    // /bookbridge-data/database.db). Empty = feature disabled / hidden in UI.
    dbPath: (process.env.BOOKBRIDGE_DB_PATH || env.BOOKBRIDGE_DB_PATH || '').trim(),
    // Hours between automatic pulls; defaults to abs.syncHours so both run on
    // the same cadence. 0 keeps it manual-only via "Sync now".
    syncHours: Number(
      process.env.BOOKBRIDGE_SYNC_HOURS || env.BOOKBRIDGE_SYNC_HOURS
      || process.env.ABS_SYNC_HOURS || env.ABS_SYNC_HOURS || 1
    ),
  },
  bookorbit: {
    // Optional admin-sanctioned BookOrbit URL (e.g. a LAN instance). Automatically
    // allowed by the SSRF gate and pre-filled in Account → BookOrbit.
    url: (process.env.BOOKORBIT_URL || env.BOOKORBIT_URL || '').replace(/\/$/, ''),
    // Hours between automatic pulls; 0 keeps it manual-only via "Sync now".
    syncHours: Number(
      process.env.BOOKORBIT_SYNC_HOURS ?? env.BOOKORBIT_SYNC_HOURS ?? 1
    ),
    // Extra admin-sanctioned BookOrbit origins (comma-separated).
    linkAllowlist: (process.env.BOOKORBIT_LINK_ALLOWLIST || env.BOOKORBIT_LINK_ALLOWLIST || '')
      .split(',').map((s) => s.trim().replace(/\/$/, '')).filter(Boolean),
  },
  // Timezone reading streaks count days in — the server's local zone (IANA
  // name), not the container's UTC, so an 11pm touch counts for that evening
  // rather than the next UTC day. Event storage stays UTC (datetime('now'));
  // only the streak's day keying converts.
  tz: process.env.STREAK_TZ || env.STREAK_TZ || 'UTC',
  tzExplicit: Boolean(process.env.STREAK_TZ || env.STREAK_TZ),
  // Nightly janitor (see cleanup.js): expired sessions, day-old uploads
  // (Kobo device sqlite files carry live sync credentials), stale data/tmp.
  // 0 disables.
  cleanup: {
    hours: Number(process.env.CLEANUP_HOURS || env.CLEANUP_HOURS || 12),
  },
  // Background genre reconciler: hours between cycles that cross-check books
  // (not yet Google-verified) against Google Books and merge canonical
  // genres. 0 disables the poller entirely — refresh still reconciles.
  genreSync: {
    hours: Number(process.env.GENRE_SYNC_HOURS || env.GENRE_SYNC_HOURS || 24),
  },
  // Extra origins the board-export cover relay may fetch from, beyond its
  // three built-in public CDNs (see routes/cover-proxy.js). Comma-separated
  // host or host:port entries; the smoke suite's mock rides this.
  coverProxyExtraHosts: (process.env.COVER_PROXY_EXTRA_HOSTS || env.COVER_PROXY_EXTRA_HOSTS || '')
    .split(',').map((s) => s.trim()).filter(Boolean),
};
