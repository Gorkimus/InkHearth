import { Router, raw } from 'express';
import { createWriteStream, existsSync, mkdirSync, renameSync, unlinkSync } from 'node:fs';
import path from 'node:path';
import { db, currentUserId } from '../db.js';
import { tzToday } from '../streak.js';
import { config } from '../config.js';
import { parseKoboDb } from '../kobo/parse.js';
import { extractKoboDeviceLink } from '../kobo/sync.js';
import {
  validateAbs, linkAbs, getAbsLink, unlinkAbs,
  listAbsPending, confirmAbsPendingAsNew, linkAbsPendingToBook, ignoreAbsPending,
} from '../abs/sync.js';
import { runLibraryImport } from '../imports/library-import.js';
import { parseAudibleExport, tableFromRows } from '../audible/parse.js';
import { xlsxToTable, isZipFile } from '../audible/xlsx.js';
import { parseGoodreads } from '../goodreads/parse.js';
import { csvRow } from '../csv.js';
import { parseLibby } from '../libby/parse.js';
import { parseStorygraph } from '../storygraph/parse.js';
import { createJob } from '../jobs.js';

const r = Router();

const localToday = () => tzToday();

// ---------- kobo import ----------

const uploadsDir = path.join(config.root, 'data', 'uploads');
const MAX_KOBO_BYTES = 300 * 1024 * 1024;

// Stream raw upload bytes straight to disk so a 300 MB KoboReader.sqlite never
// sits in RAM as a single Buffer. Writes to a temp file first and atomically
// renames on completion so partial/aborted uploads never corrupt the last file.
function streamRequestToFile(req, destPath, maxBytes) {
  return new Promise((resolve, reject) => {
    const contentLen = Number(req.headers['content-length']);
    if (Number.isFinite(contentLen) && contentLen > maxBytes) {
      return reject(Object.assign(new Error('upload too large'), { status: 413 }));
    }
    const tmpPath = `${destPath}.${process.pid}.${Date.now()}.tmp`;
    const out = createWriteStream(tmpPath);
    let total = 0;
    let settled = false;
    const fail = (err) => {
      if (settled) return;
      settled = true;
      out.destroy();
      try { unlinkSync(tmpPath); } catch { /* ignore */ }
      reject(err);
    };

    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        req.pause();
        fail(Object.assign(new Error('upload too large'), { status: 413 }));
        return;
      }
      if (!out.write(chunk)) {
        req.pause();
        out.once('drain', () => req.resume());
      }
    });
    req.on('end', () => {
      if (!settled) out.end();
    });
    req.on('error', fail);
    req.on('aborted', () => fail(Object.assign(new Error('upload aborted'), { status: 400 })));
    out.on('error', fail);
    out.on('finish', () => {
      if (settled) return;
      if (total === 0) {
        fail(Object.assign(new Error('empty upload'), { status: 400 }));
        return;
      }
      try {
        renameSync(tmpPath, destPath);
        settled = true;
        resolve(total);
      } catch (err) {
        fail(err);
      }
    });
  });
}

// Raw-bytes upload of KoboReader.sqlite (the client sends the file body as-is).
// Stored per user so "keep this device linked" can re-read the credentials
// from THIS upload without racing another member's upload.
r.post('/kobo/parse', async (req, res) => {
  try {
    mkdirSync(uploadsDir, { recursive: true });
    const dbPath = path.join(uploadsDir, `kobo-${currentUserId()}-last.sqlite`);
    await streamRequestToFile(req, dbPath, MAX_KOBO_BYTES);
    const parsed = parseKoboDb(dbPath);
    // The same file usually carries the device's cloud credentials — their
    // presence is what makes the "keep linked" offer possible.
    let device_link_available = false;
    try { extractKoboDeviceLink(dbPath); device_link_available = true; } catch { /* no creds */ }
    res.json({ ...parsed, device_link_available });
  } catch (err) {
    res.status(err.status || 400).json({ error: err.message });
  }
});

// ---------- kobo device link (pull reading state from Kobo's cloud) ----------

const koboUpload = () => path.join(uploadsDir, `kobo-${currentUserId()}-last.sqlite`);

r.get('/kobo/link', (req, res) => {
  const link = db.prepare('SELECT api_endpoint, kobo_user_id, last_synced_at, last_error FROM kobo_links WHERE user_id=?')
    .get(currentUserId());
  res.json({ link: link || null });
});

// Opt in: store the device credentials from the most recent upload. The key
// never round-trips to the client.
r.post('/kobo/link', (req, res) => {
  const uid = currentUserId();
  const file = koboUpload();
  if (!existsSync(file)) return res.status(400).json({ error: 'upload a KoboReader.sqlite first' });
  let creds;
  try {
    creds = extractKoboDeviceLink(file);
  } catch (err) {
    return res.status(400).json({ error: err.message });
  }
  db.prepare(`
    INSERT INTO kobo_links (user_id, api_endpoint, user_key, kobo_user_id)
    VALUES (?,?,?,?)
    ON CONFLICT(user_id) DO UPDATE SET api_endpoint=excluded.api_endpoint,
      user_key=excluded.user_key, kobo_user_id=excluded.kobo_user_id,
      last_error=NULL`)
    .run(uid, creds.api_endpoint, creds.user_key, creds.kobo_user_id);
  // Remove the uploaded Kobo DB containing live device credentials right away.
  try { unlinkSync(file); } catch { /* cleanup job is backstop */ }
  res.json({ linked: true, api_endpoint: creds.api_endpoint, kobo_user_id: creds.kobo_user_id });
});

r.delete('/kobo/link', (req, res) => {
  const info = db.prepare('DELETE FROM kobo_links WHERE user_id=?').run(currentUserId());
  res.json({ unlinked: info.changes > 0 });
});

// Manual sync — runs as a pollable job (Hardcover matching paces ~400ms/book).
r.post('/kobo/sync', (req, res) => {
  const id = createJob(currentUserId(), 'kobo_sync', {});
  res.json({ id });
});

// ---------- per-member Audiobookshelf link (listening-progress sync) ----------

// Each member links their own ABS server + API token + library (Account →
// Audiobookshelf). A sync folds ABS's mediaProgresses into their events:
// part-way listens become/refresh an open reading event with the percent,
// finishes become a finished listen dated to ABS's lastUpdate. The token is
// stored server-side only and never round-trips to the client.
r.get('/abs/link', (req, res) => {
  res.json({ link: getAbsLink(currentUserId()) });
});

// Boot-time sync notice: just the last-sync timestamp for the signed-in
// member, so the client can toast "synced while you were away" once per
// unseen sync. Deliberately bare — the full link payload isn't needed here.
r.get('/abs/notice', (req, res) => {
  const link = getAbsLink(currentUserId());
  res.json({ last_synced_at: link?.last_synced_at || null });
});

r.post('/abs/validate', async (req, res, next) => {
  try {
    const b = req.body || {};
    res.json(await validateAbs(String(b.server_url || '').trim(), String(b.api_token || '').trim()));
  } catch (err) { next(err); }
});

r.post('/abs/link', async (req, res, next) => {
  try {
    res.json(await linkAbs(currentUserId(), req.body || {}));
  } catch (err) { next(err); }
});

r.delete('/abs/link', (req, res) => {
  res.json({ unlinked: unlinkAbs(currentUserId()) > 0 });
});

// The member's ABS tombstones: books deleted here that the sync would
// otherwise resurrect (abs_ignored). Listed on the Account page so a
// deletion made in error can be undone — removing a row lets the next
// sync bring the book back.
r.get('/abs/ignored', (req, res) => {
  res.json({ ignored: db.prepare(
    'SELECT item_id, title, created_at FROM abs_ignored WHERE user_id=? ORDER BY created_at DESC, item_id')
    .all(currentUserId()) });
});

r.delete('/abs/ignored/:itemId', (req, res) => {
  const info = db.prepare('DELETE FROM abs_ignored WHERE user_id=? AND item_id=?')
    .run(currentUserId(), String(req.params.itemId));
  res.json({ removed: info.changes > 0 });
});

// Low-confidence / unmatched ABS items parked for member confirmation
// (Account → Audiobookshelf): add as new, link to an existing shelf book, or ignore.
r.get('/abs/pending', (req, res) => {
  res.json({ pending: listAbsPending(currentUserId()) });
});

r.post('/abs/pending/:itemId/add', async (req, res, next) => {
  try {
    res.json(await confirmAbsPendingAsNew(currentUserId(), String(req.params.itemId)));
  } catch (err) { next(err); }
});

r.post('/abs/pending/:itemId/link', (req, res, next) => {
  try {
    const bookId = Number(req.body?.book_id);
    if (!Number.isInteger(bookId) || bookId <= 0) {
      return res.status(400).json({ error: 'book_id is required' });
    }
    res.json(linkAbsPendingToBook(currentUserId(), String(req.params.itemId), bookId));
  } catch (err) { next(err); }
});

r.post('/abs/pending/:itemId/ignore', (req, res, next) => {
  try {
    res.json(ignoreAbsPending(currentUserId(), String(req.params.itemId)));
  } catch (err) { next(err); }
});

// Manual sync — pollable job, same as the Kobo sync.
r.post('/abs/sync', (req, res) => {
  res.json({ id: createJob(currentUserId(), 'abs_sync', {}) });
});

r.post('/kobo/import', async (req, res, next) => {
  try {
    // Kept for small imports + the smoke test; the UI uses the pollable job
    // (POST /api/jobs, kind kobo_import) so big libraries get progress.
    const result = await runLibraryImport({
      provider: 'kobo',
      hardcover: Boolean(req.body?.hardcover),
      rows: req.body?.rows || [],
    });
    res.json(result);
  } catch (err) { next(err); }
});

// ---------- audible import (file-based, no credentials) ----------

// Audible has no first-party export; users bring CSV/JSON produced by helper
// apps (Libation, OpenAudible, Audible Library Extractor, audible-cli, or
// Amazon's "Request My Data" archive). We parse defensively and never see
// their Amazon login.
r.post('/audible/parse', raw({ type: 'application/octet-stream', limit: '20mb' }), (req, res) => {
  try {
    if (!req.body?.length) return res.status(400).json({ error: 'empty upload' });
    // Libation also exports xlsx (a zip container) — read it as a table and
    // share the CSV's alias-matching tail.
    const parsed = isZipFile(req.body)
      ? tableFromRows(xlsxToTable(req.body), 'xlsx')
      : parseAudibleExport(req.body.toString('utf8'));
    res.json(parsed);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

r.post('/goodreads/parse', raw({ type: 'application/octet-stream', limit: '20mb' }), (req, res) => {
  try {
    if (!req.body?.length) return res.status(400).json({ error: 'empty upload' });
    res.json({ books: parseGoodreads(req.body.toString('utf8')) });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// Data out to mirror the data in: everything the signed-in reader has
// finished, as a CSV in Goodreads' own export shape, ready for Goodreads →
// My Books → "Import and export". The header is their export header
// verbatim, so their importer recognises the file untranslated — and our own
// importer (goodreads/parse.js above) re-reads exactly this shape. No ISBNs
// are stored (they exist only at import time, for the Hardcover match), so
// rows carry title + author and Goodreads matches on those alone; its import
// preview shows every match, and a human fixes edition misses there. One row
// per book: re-reads fold into the latest finish date with Read Count
// carrying the total, and the most recent event's tier becomes the rating —
// the same ladder the importer walked in (S→5, A→4, B→3, C→2, D→1).
// Year-only finishes keep no Date Read: a bare year can't pick a day, and
// inventing one would claim a date nobody logged.
const GR_STARS = { S: 5, A: 4, B: 3, C: 2, D: 1 };
r.get('/export/goodreads', (req, res) => {
  const uid = currentUserId();
  const rows = db.prepare(`
    SELECT b.title, b.author, b.page_count, b.published_year, b.isbn13,
           substr(b.created_at, 1, 10) AS added,
           COUNT(*) AS read_count,
           MAX(e.finished_at) AS last_finished,
           (SELECT e2.rating FROM events e2
              WHERE e2.user_id = e.user_id AND e2.book_id = e.book_id
                AND e2.status = 'finished'
              ORDER BY e2.id DESC LIMIT 1) AS last_rating
    FROM events e JOIN books b ON b.id = e.book_id
    WHERE e.user_id = ? AND e.status = 'finished'
    GROUP BY e.book_id
    ORDER BY (MAX(e.finished_at) IS NULL), MAX(e.finished_at), b.title
  `).all(uid);
  const grDate = (iso) => (iso ? String(iso).slice(0, 10).replaceAll('-', '/') : '');
  const header = ['Book Id', 'Title', 'Author', 'Author l-f', 'Additional Authors',
    'ISBN', 'ISBN13', 'My Rating', 'Average Rating', 'Publisher', 'Binding',
    'Number of Pages', 'Year Published', 'Original Publication Year', 'Date Read',
    'Date Added', 'Bookshelves', 'Bookshelves with positions', 'Exclusive Shelf',
    'My Review', 'Spoiler', 'Private Notes', 'Read Count', 'Owned Copies'];
  const line = (row) => csvRow([
    '', row.title, row.author || '', '', '',
    '', row.isbn13 || '', row.last_rating ? GR_STARS[row.last_rating] : 0, '', '', '',
    row.page_count || '', '', row.published_year || '', grDate(row.last_finished),
    grDate(row.added), 'read', '', 'read',
    '', '', '', row.read_count, '',
  ]);
  const csv = '\uFEFF' + [csvRow(header), ...rows.map(line)].join('\r\n') + '\r\n';
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="inkhearth-goodreads-${localToday()}.csv"`);
  res.send(csv);
});

r.post('/libby/parse', raw({ type: 'application/octet-stream', limit: '20mb' }), (req, res) => {
  try {
    if (!req.body?.length) return res.status(400).json({ error: 'empty upload' });
    res.json({ books: parseLibby(req.body.toString('utf8')) });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

r.post('/storygraph/parse', raw({ type: 'application/octet-stream', limit: '20mb' }), (req, res) => {
  try {
    if (!req.body?.length) return res.status(400).json({ error: 'empty upload' });
    res.json({ books: parseStorygraph(req.body.toString('utf8')) });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

r.post('/audible/import', async (req, res, next) => {
  try {
    const result = await runLibraryImport({
      provider: 'audible',
      hardcover: Boolean(req.body?.hardcover),
      rows: req.body?.rows || [],
    });
    res.json(result);
  } catch (err) { next(err); }
});

export default r;
