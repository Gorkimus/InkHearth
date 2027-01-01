// Per-member BookOrbit link + reading-progress sync (written from scratch
// against BookOrbit's public HTTP API).
//
// Each member links their own BookOrbit account with a server URL and a
// read-only personal API key (Settings → You → API keys, `bok_…`). A sync
// pulls two things for that member:
//   1. Currently-reading books (POST /api/v1/books/query filtered to reading /
//      rereading) → opens or updates an in-progress `reading` event (`read` /
//      `ebook`) with the live percentage.
//   2. Reading history (GET /api/v1/reading-history) → completed reads close
//      any open reading event in place or log a dated `finished` event (never
//      re-dating or duplicating an existing finish); abandoned reads log a DNF
//      when no finish or DNF is recorded yet.
import { mkdirSync, writeFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import { isIP } from 'node:net';
import { lookup as dnsLookup } from 'node:dns/promises';
import { createHash } from 'node:crypto';
import { db } from '../db.js';
import { config } from '../config.js';
import { isPrivateAddress, readStreamCapped } from '../url-guard.js';
import { invalidateWorkGraph } from '../works.js';
import { notifyCircleFinish } from '../notify.js';
import { announceFinish, announceStart, shouldAnnounceSyncStart } from '../discord.js';
import { noteReadingDay } from '../streak.js';
import { hardcoverEnabled } from '../metadata/index.js';
import { hardcoverLookup, genresFrom, moodsFrom } from '../metadata/hardcover-import.js';
import { hcAuthors, normalizeAuthors } from '../authors.js';
import { hcAllSeries, normalizeSeries } from '../series.js';
import { findBookByTitle } from '../kobo/sync.js';

const bad = (msg) => Object.assign(new Error(msg), { status: 400 });

const MAX_COVER_BYTES = 10 * 1024 * 1024;
const isImageMagic = (buf) => buf && buf.length >= 12 && (
  (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff)
  || (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47)
  || (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x38)
  || (buf.slice(0, 4).toString('ascii') === 'RIFF' && buf.slice(8, 12).toString('ascii') === 'WEBP')
);
const safeCoverToken = (id) => {
  const s = String(id || '');
  return /^[a-zA-Z0-9_-]{1,100}$/.test(s) ? s : createHash('sha256').update(s).digest('hex').slice(0, 24);
};

const originOf = (u) => { try { return new URL(u).origin; } catch { return null; } };
const sanctionedOrigins = () =>
  [config.bookorbit?.url, ...(config.bookorbit?.linkAllowlist || [])].map(originOf).filter(Boolean);
const isSanctioned = (serverUrl) => sanctionedOrigins().includes(originOf(serverUrl));

const stripBrackets = (h) => String(h || '').replace(/^\[|\]$/g, '').split('%')[0];
const ipsOf = (host) => {
  const clean = stripBrackets(host);
  return isIP(clean)
    ? [clean]
    : dnsLookup(clean, { all: true, verbatim: true }).then((rs) => rs.map((r) => r.address)).catch(() => null);
};

export async function assertBookOrbitServerSafe(serverUrl) {
  if (isSanctioned(serverUrl)) return;
  let u;
  try { u = new URL(serverUrl); } catch { throw bad('Server URL must start with http:// or https://'); }
  if (u.protocol !== 'https:') {
    throw bad('Member BookOrbit servers must use https:// — put yours behind a tunnel or reverse proxy, or ask the admin to sanction it (BOOKORBIT_LINK_ALLOWLIST).');
  }
  const host = stripBrackets(u.hostname);
  if (!host || /^localhost$|\.local$|\.internal$/i.test(host)) {
    throw bad('That address points inside a private network — members can link servers reachable over the public internet (or ask the admin to sanction it).');
  }
  const ips = await ipsOf(host);
  if (!ips || !ips.length) throw bad("Couldn't resolve that BookOrbit server address.");
  for (const ip of ips) {
    if (isPrivateAddress(ip)) {
      throw bad('That address points inside a private network — members can link servers reachable over the public internet (or ask the admin to sanction it).');
    }
  }
}

const boFetch = async (serverUrl, apiKey, apiPath, { method = 'GET', body, timeout = 12000 } = {}) => {
  const base = serverUrl.replace(/\/$/, '');
  const sanctioned = isSanctioned(base);
  let target = base + apiPath;
  let res;
  for (let hop = 0; ; hop++) {
    if (!sanctioned) await assertBookOrbitServerSafe(target);
    const headers = { Authorization: `Bearer ${apiKey}` };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    try {
      res = await fetch(target, {
        method,
        headers,
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(timeout),
        ...(sanctioned ? {} : { redirect: 'manual' }),
      });
    } catch (err) {
      throw bad(sanctioned
        ? `Couldn't reach BookOrbit at ${serverUrl} — check the server URL (${err.message})`
        : "Couldn't reach that BookOrbit server — check the URL is right and reachable from this app's server.");
    }
    if (!sanctioned && res.status >= 300 && res.status < 400 && hop < 3) {
      const loc = res.headers.get('location');
      if (!loc) break;
      target = new URL(loc, target).href;
      continue;
    }
    break;
  }
  if (res.status === 401 || res.status === 403) {
    throw bad('BookOrbit rejected that API key — create a Read-only key under Settings → You → API keys and paste it again.');
  }
  if (!res.ok) throw bad(`BookOrbit answered HTTP ${res.status} for ${apiPath}`);
  return res;
};

export async function validateBookOrbit(serverUrl, apiKey) {
  const url = String(serverUrl || '').trim().replace(/\/$/, '');
  const key = String(apiKey || '').trim();
  if (!url || !/^https?:\/\//.test(url)) throw bad('Server URL must start with http:// or https://');
  await assertBookOrbitServerSafe(url);
  if (!key) throw bad('An API key is required — in BookOrbit: Settings → You → API keys.');
  const me = await (await boFetch(url, key, '/api/v1/auth/me')).json();
  const username = String(me?.username || me?.name || me?.id || '').trim();
  if (!username) throw bad('BookOrbit returned an unexpected profile response.');
  return { ok: true, username };
}

export function getBookOrbitLink(uid) {
  const row = db.prepare('SELECT * FROM bookorbit_links WHERE user_id=?').get(uid);
  if (!row) return null;
  return {
    server_url: row.server_url,
    username: row.bookorbit_username,
    last_synced_at: row.last_synced_at,
    last_error: row.last_error,
  };
}

export async function linkBookOrbit(uid, { server_url, api_key }) {
  const url = String(server_url || '').trim().replace(/\/$/, '');
  const key = String(api_key || '').trim();
  const { username } = await validateBookOrbit(url, key);
  db.prepare(`
    INSERT INTO bookorbit_links (user_id, server_url, api_key, bookorbit_username, last_error)
    VALUES (?,?,?,?,NULL)
    ON CONFLICT(user_id) DO UPDATE SET
      server_url=excluded.server_url,
      api_key=excluded.api_key,
      bookorbit_username=excluded.bookorbit_username,
      last_error=NULL`)
    .run(uid, url, key, username);
  return { linked: true, username };
}

export function unlinkBookOrbit(uid) {
  return db.prepare('DELETE FROM bookorbit_links WHERE user_id=?').run(uid).changes;
}

const isoDay = (raw) => {
  if (!raw) return null;
  const s = String(raw).trim();
  const m = /^(\d{4}-\d{2}-\d{2})/.exec(s);
  return m ? m[1] : null;
};

const authorStr = (authors) => {
  if (Array.isArray(authors)) return authors.map((a) => String(a || '').trim()).filter(Boolean).join(', ') || null;
  return authors ? String(authors).trim() : null;
};

const insertBook = db.prepare(`INSERT INTO books
  (user_id, title, author, authors, series_name, series_order, series, genres, moods,
   cover_url, published_year, page_count, hardcover_id, source_provider, source_id)
  VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,'bookorbit',?)
  ON CONFLICT(user_id, source_provider, source_id) DO NOTHING`);

const ensureBook = async (uid, link, boBookId, meta, report) => {
  const sourceId = boBookId != null ? String(boBookId) : null;
  const effectiveSourceId = sourceId
    || `title:${createHash('sha256').update(`${meta.title}|${meta.author || ''}`).digest('hex').slice(0, 16)}`;
  const existing = db.prepare("SELECT id FROM books WHERE user_id=? AND source_provider='bookorbit' AND source_id=?")
    .get(uid, effectiveSourceId);
  if (existing) return { bookId: existing.id, added: false };

  const byTitle = findBookByTitle(uid, { title: meta.title, author: meta.author });
  if (byTitle) {
    if (meta.pageCount) {
      db.prepare('UPDATE books SET page_count = COALESCE(page_count, ?) WHERE id=?')
        .run(meta.pageCount, byTitle.id);
    }
    return { bookId: byTitle.id, added: false };
  }

  let hc = null;
  if (hardcoverEnabled()) {
    try { hc = await hardcoverLookup(meta.title, meta.author); } catch { /* BookOrbit metadata is fine */ }
  }

  let coverUrl = hc?.cached_image?.url || null;
  if (!coverUrl && boBookId != null && meta.hasCover) {
    try {
      const coversDir = path.resolve(config.root, 'data', 'covers');
      mkdirSync(coversDir, { recursive: true });
      const origin = originOf(link.server_url) || link.server_url;
      const safeId = safeCoverToken(boBookId);
      const coverKey = `bo-${createHash('sha256').update(origin).digest('hex').slice(0, 10)}-${safeId}`;
      const coverFile = path.resolve(coversDir, `${coverKey}.jpg`);
      if (coverFile.startsWith(coversDir + path.sep)) {
        if (!existsSync(coverFile)) {
          const res = await boFetch(link.server_url, link.api_key, `/api/v1/books/${encodeURIComponent(boBookId)}/cover`);
          const buf = await readStreamCapped(res, MAX_COVER_BYTES, () => new Error('cover too large'));
          if (buf.length > 100 && isImageMagic(buf)) writeFileSync(coverFile, buf);
        }
        if (existsSync(coverFile)) coverUrl = `/covers/${coverKey}.jpg`;
      }
    } catch { /* cover is optional */ }
  }

  const hcSeriesList = hc ? hcAllSeries(hc, meta.title) : [];
  const metaSeriesOrder = meta.seriesIndex != null && Number.isFinite(Number(meta.seriesIndex)) ? Number(meta.seriesIndex) : null;
  const { series: allSeries, series_name: primarySeriesName, series_order: primarySeriesOrder } = normalizeSeries(
    hcSeriesList.length ? hcSeriesList : null,
    meta.seriesName || null,
    metaSeriesOrder
  );
  const hcAuthorList = hc ? hcAuthors(hc) : [];
  const { author: bookAuthor, authors: bookAuthorList } = normalizeAuthors(
    hcAuthorList.length ? hcAuthorList : meta.authors,
    meta.author
  );
  const info = insertBook.run(
    uid,
    hc?.title || meta.title,
    bookAuthor,
    JSON.stringify(bookAuthorList),
    primarySeriesName,
    primarySeriesOrder,
    JSON.stringify(allSeries),
    JSON.stringify(hc ? genresFrom(hc) : (meta.genres || [])),
    JSON.stringify(hc ? moodsFrom(hc) : []),
    coverUrl,
    hc?.release_year || meta.publishedYear || null,
    hc?.pages || meta.pageCount || null,
    hc?.id || null,
    effectiveSourceId
  );
  report?.(null, `Added "${meta.title}" from BookOrbit`);
  if (info.changes > 0) invalidateWorkGraph();
  if (info.changes === 0) {
    const winner = db.prepare("SELECT id FROM books WHERE user_id=? AND source_provider='bookorbit' AND source_id=?")
      .get(uid, effectiveSourceId);
    if (winner) return { bookId: winner.id, added: false };
  }
  return { bookId: Number(info.lastInsertRowid), added: info.changes > 0 };
};

const fetchReadingBooks = async (link, report) => {
  const out = [];
  for (let page = 0; page < 50; page++) {
    const res = await boFetch(link.server_url, link.api_key, '/api/v1/books/query', {
      method: 'POST',
      body: {
        filter: {
          type: 'group',
          join: 'AND',
          rules: [
            { type: 'rule', field: 'readStatus', operator: 'includesAny', value: ['reading', 'rereading'] },
          ],
        },
        pagination: { page, size: 100 },
      },
    });
    const body = await res.json();
    const items = Array.isArray(body?.items) ? body.items : [];
    out.push(...items);
    report?.(25, `Checking BookOrbit in-progress books… (${out.length})`);
    const total = Number(body?.total ?? out.length);
    if (!items.length || out.length >= total) break;
  }
  return out;
};

const fetchReadingHistory = async (link, report) => {
  const out = [];
  const limit = 200;
  for (let offset = 0; offset < 10000; offset += limit) {
    const res = await boFetch(link.server_url, link.api_key, `/api/v1/reading-history?limit=${limit}&offset=${offset}`);
    const body = await res.json();
    const items = Array.isArray(body?.items) ? body.items : [];
    out.push(...items);
    report?.(50, `Checking BookOrbit reading history… (${out.length})`);
    const total = Number(body?.total ?? out.length);
    if (!items.length || out.length >= total) break;
  }
  return out;
};

export async function runBookOrbitSync(payload, report, uid, signal = {}) {
  try {
    return await syncMemberBookOrbit(payload, report, uid, signal);
  } catch (err) {
    db.prepare("UPDATE bookorbit_links SET last_error=?, last_attempt_at=datetime('now') WHERE user_id=?")
      .run(String(err.message || err).slice(0, 300), uid);
    throw err;
  }
}

async function syncMemberBookOrbit(payload, report, uid, signal = {}) {
  const link = db.prepare('SELECT * FROM bookorbit_links WHERE user_id=?').get(uid);
  if (!link) throw bad('Link a BookOrbit account first (Account → BookOrbit).');

  report(5, 'Contacting BookOrbit…');
  const readingBooks = await fetchReadingBooks(link, report);
  const historyItems = await fetchReadingHistory(link, report);

  const result = {
    in_progress_seen: 0,
    history_seen: 0,
    books_added: 0,
    reading_opened: 0,
    reading_updated: 0,
    finished_dated: 0,
    finished_closed: 0,
    finished_undated: 0,
    dnf_logged: 0,
    already_finished: [],
  };

  // 1. Fold currently-reading books (live progress % from Kobo / BookOrbit).
  const FRESH_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
  // Track books explicitly marked 'rereading' so an older completed history
  // entry (even undated) never closes an active re-read in an hourly loop.
  const rereadingBookIds = new Set();
  for (const b of readingBooks) {
    if (signal.cancelled?.()) { result.cancelled = true; break; }
    const title = String(b?.title || '').trim();
    const rawPct = Number(b?.readingProgress ?? 0);
    if (!title || !Number.isFinite(rawPct) || rawPct <= 0) continue;
    result.in_progress_seen++;

    const meta = {
      title,
      author: authorStr(b.authors),
      authors: Array.isArray(b.authors) ? b.authors : null,
      seriesName: b.seriesName || null,
      seriesIndex: b.seriesIndex ?? null,
      publishedYear: b.publishedYear || null,
      pageCount: b.pageCount || null,
      genres: Array.isArray(b.genres) ? b.genres : [],
      hasCover: Boolean(b.hasCover),
    };
    const { bookId, added } = await ensureBook(uid, link, b.id, meta, report);
    if (added) result.books_added++;
    const readStatusName = typeof b.readStatus === 'string' ? b.readStatus : b.readStatus?.status;
    if (String(readStatusName || '').toLowerCase() === 'rereading') rereadingBookIds.add(bookId);

    const pct = Math.max(1, Math.min(99, Math.round(rawPct)));
    const startedDate = isoDay(b.readStatus?.startedAt) || isoDay(b.updatedAt);
    const open = db.prepare("SELECT id, format, percent FROM events WHERE book_id=? AND user_id=? AND status='reading' ORDER BY id DESC LIMIT 1")
      .get(bookId, uid);
    if (open) {
      const shouldUpdate = open.format === 'read'
        ? open.percent !== pct
        : pct > (open.percent ?? 0);
      if (shouldUpdate) {
        db.prepare("UPDATE events SET percent=?, current_page=NULL, progress_at=datetime('now') WHERE id=?")
          .run(pct, open.id);
        noteReadingDay(uid);
        result.reading_updated++;
      }
    } else {
      db.prepare("INSERT INTO events (user_id, book_id, format, medium, status, percent, started_at) VALUES (?,?,'read','ebook','reading',?,?)")
        .run(uid, bookId, pct, startedDate);
      noteReadingDay(uid);
      result.reading_opened++;
      const queued = db.prepare("SELECT id FROM tbr WHERE user_id=? AND book_id=? AND status='queued'").get(uid, bookId);
      if (queued) db.prepare("UPDATE tbr SET status='started' WHERE id=?").run(queued.id);
      const rawTs = b.updatedAt || b.readStatus?.startedAt || null;
      const ts = rawTs ? Date.parse(rawTs) : NaN;
      if (shouldAnnounceSyncStart(link.last_synced_at, ts, FRESH_WINDOW_MS)) {
        const startedBook = db.prepare('SELECT * FROM books WHERE id=?').get(bookId);
        announceStart(uid, startedBook);
      }
    }
  }

  // 2. Fold completed and abandoned reads from BookOrbit reading history.
  for (const h of historyItems) {
    if (signal.cancelled?.()) { result.cancelled = true; break; }
    const title = String(h?.title || '').trim();
    if (!title) continue;
    if (h.outcome !== 'completed' && h.outcome !== 'abandoned') continue;
    result.history_seen++;

    const meta = {
      title,
      author: authorStr(h.authors),
      authors: Array.isArray(h.authors) ? h.authors : null,
      seriesName: h.seriesName || null,
      seriesIndex: h.seriesIndex ?? null,
      pageCount: h.pageCount || null,
      hasCover: Boolean(h.coverVersion),
    };
    const { bookId, added } = await ensureBook(uid, link, h.bookId, meta, report);
    if (added) result.books_added++;

    const date = isoDay(h.endedOn);
    const isRereading = rereadingBookIds.has(bookId);
    if (h.outcome === 'completed') {
      // Never close an open reading event using a historical completion that
      // predates the open read, already exists on the same date, or belongs
      // to an older read while the book is actively marked 'rereading'.
      const openRead = db.prepare("SELECT id, started_at FROM events WHERE book_id=? AND user_id=? AND status='reading' ORDER BY id DESC LIMIT 1")
        .get(bookId, uid);
      const alreadyDatedSame = date
        ? db.prepare("SELECT 1 FROM events WHERE book_id=? AND user_id=? AND status='finished' AND finished_at=? LIMIT 1")
            .get(bookId, uid, date)
        : null;
      const staleForOpen = openRead && (
        Boolean(alreadyDatedSame)
        || (date && openRead.started_at && date < openRead.started_at)
        || (isRereading && (!date || !openRead.started_at || date <= openRead.started_at))
      );
      if (openRead && !staleForOpen) {
        db.prepare("UPDATE events SET status='finished', percent=NULL, current_page=NULL, progress_at=datetime('now'), finished_at=COALESCE(finished_at, ?) WHERE id=?")
          .run(date, openRead.id);
        noteReadingDay(uid);
        result.finished_closed++;
        if (date === null) result.finished_undated++;
      } else {
        const prior = db.prepare("SELECT id FROM events WHERE book_id=? AND user_id=? AND status='finished' LIMIT 1")
          .get(bookId, uid);
        if (prior) {
          if (result.already_finished.length < 25) result.already_finished.push(title);
          continue;
        }
        db.prepare("INSERT INTO events (user_id, book_id, format, medium, status, finished_at) VALUES (?,?,'read','ebook','finished',?)")
          .run(uid, bookId, date);
        if (date === null) result.finished_undated++;
        else result.finished_dated++;
      }
      if (!isRereading) {
        const queued = db.prepare("SELECT id FROM tbr WHERE user_id=? AND book_id=? AND status='queued'").get(uid, bookId);
        if (queued) db.prepare("UPDATE tbr SET status='done' WHERE id=?").run(queued.id);
      }
      const finishedBook = db.prepare('SELECT * FROM books WHERE id=?').get(bookId);
      notifyCircleFinish(uid, finishedBook);
      announceFinish(uid, finishedBook);
    } else if (h.outcome === 'abandoned') {
      if (isRereading) continue;
      const dnfPct = h.progressPercent != null && Number.isFinite(Number(h.progressPercent))
        ? Math.max(0, Math.min(99, Math.round(Number(h.progressPercent))))
        : null;
      // Close any open ebook reading event first (supports abandoned re-reads),
      // then fall back to the prior guard so we don't log duplicate DNFs.
      const closed = db.prepare("UPDATE events SET status='dnf', percent=NULL, current_page=NULL, dnf_percent=COALESCE(dnf_percent, ?), progress_at=datetime('now'), finished_at=COALESCE(finished_at, ?) WHERE book_id=? AND user_id=? AND status='reading'")
        .run(dnfPct, date, bookId, uid);
      if (!closed.changes) {
        const prior = db.prepare("SELECT id FROM events WHERE book_id=? AND user_id=? AND status IN ('finished','dnf') LIMIT 1")
          .get(bookId, uid);
        if (prior) continue;
        db.prepare("INSERT INTO events (user_id, book_id, format, medium, status, dnf_percent, finished_at) VALUES (?,?,'read','ebook','dnf',?,?)")
          .run(uid, bookId, dnfPct, date);
      }
      result.dnf_logged++;
    }
  }

  db.prepare("UPDATE bookorbit_links SET last_synced_at=datetime('now'), last_attempt_at=datetime('now'), last_error=NULL WHERE user_id=?").run(uid);
  report(100, 'BookOrbit sync complete');
  return result;
}
