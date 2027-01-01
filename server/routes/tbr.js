import { Router } from 'express';
import { db, currentUserId, withTx } from '../db.js';
import { parseJsonArr } from '../jsonarr.js';
import { bumpsFor } from './members.js';
import { ensureSeriesRosterCached, isEligibleRosterEntry } from '../series-roster.js';
import {
  hardcoverBooksByIds, hardcoverEnabled, genresFrom, moodsFrom, isbn13FromHc,
} from '../metadata/hardcover-import.js';
import { bookSeries, normalizeSeries, hcAllSeries } from '../series.js';
import { normalizeAuthors, hcAuthors } from '../authors.js';
import { mapGenres } from '../genres-vocab.js';
import { invalidateWorkGraph } from '../works.js';
import { tzYear } from '../streak.js';

const r = Router();
const normTitle = (t) => String(t || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

r.get('/tbr', (req, res) => {
  const uid = currentUserId();
  const entries = db
    .prepare(`SELECT t.book_id, t.source, t.priority, t.is_next_up, t.added_at,
        b.title, b.author, b.series_name, b.series_order, b.cover_url, b.audio_runtime_minutes, b.moods,
        EXISTS(SELECT 1 FROM events e WHERE e.book_id=b.id AND e.status='finished') AS finished
      FROM tbr t JOIN books b ON b.id = t.book_id
      WHERE t.user_id=? AND t.status='queued'
      ORDER BY (t.priority = 0) ASC, t.priority ASC, t.is_next_up DESC, t.added_at DESC`)
    .all(uid);
  // Who's cheering each queued book on (tbr_bumps): the count rides every
  // entry so the owner's queue can show the household's 👍. `finished` rides
  // because queued ≠ unread — re-queues and read-out-of-order are supported
  // flows, and the client's series-collapsing needs to skip read volumes
  // (same EXISTS shape as /series/journey).
  const bumps = bumpsFor(uid, uid, entries.map((e) => e.book_id));
  res.json({ entries: entries.map((e) => ({
    ...e,
    moods: parseJsonArr(e.moods),
    ...(bumps.get(e.book_id) || { bumps: 0, bumpers: [] }),
  })) });
});

r.post('/tbr', (req, res) => {
  const uid = currentUserId();
  const body = req.body || {};
  const book = db.prepare('SELECT id FROM books WHERE id=? AND user_id=?').get(body.book_id, uid);
  if (!book) return res.status(404).json({ error: 'book not found' });
  const result = withTx(() => {
    // TBR means "queued for later": close any open 'reading' events so the book
    // stops showing as in progress.
    db.prepare("DELETE FROM events WHERE user_id=? AND book_id=? AND status='reading'")
      .run(uid, book.id);
    const existing = db.prepare("SELECT * FROM tbr WHERE user_id=? AND book_id=? AND status='queued'")
      .get(uid, book.id);
    if (existing) return { entry: existing, existed: true };
    const info = db.prepare('INSERT INTO tbr (user_id, book_id, source) VALUES (?,?,?)')
      .run(uid, book.id, body.source || null);
    return { entry: db.prepare('SELECT * FROM tbr WHERE id=?').get(info.lastInsertRowid) };
  });
  res.json(result);
});

r.post('/tbr/next-up', (req, res) => {
  const uid = currentUserId();
  const row = db.prepare("SELECT id, is_next_up FROM tbr WHERE user_id=? AND book_id=? AND status='queued'")
    .get(uid, req.body?.book_id);
  if (!row) return res.status(404).json({ error: 'not in tbr' });
  const next = row.is_next_up ? 0 : 1;
  withTx(() => {
    if (next) {
      db.prepare('UPDATE tbr SET is_next_up=0 WHERE user_id=?').run(uid); // only one next up
      // If the queue has a manual reading order, promote the new next-up to #1.
      const ordered = db.prepare("SELECT 1 FROM tbr WHERE user_id=? AND status='queued' AND priority > 0 LIMIT 1").get(uid);
      if (ordered) {
        db.prepare("UPDATE tbr SET priority = priority + 1 WHERE user_id=? AND status='queued' AND priority > 0 AND id != ?").run(uid, row.id);
        db.prepare('UPDATE tbr SET priority = 1 WHERE id=?').run(row.id);
      }
    }
    db.prepare('UPDATE tbr SET is_next_up=? WHERE id=?').run(next, row.id);
  });
  res.json({ is_next_up: next });
});

// Manual reading order for the TBR queue: accepts an ordered array of queued
// book_ids and stamps priority = 1..N (0 remains "not manually ordered", so
// newly queued books trail hand-ordered ones until dragged).
r.post('/tbr/reorder', (req, res) => {
  const uid = currentUserId();
  const ids = req.body?.ids;
  if (!Array.isArray(ids) || !ids.length || ids.length > 1000
    || !ids.every(Number.isInteger) || new Set(ids).size !== ids.length) {
    return res.status(400).json({ error: 'ids must be an array of unique book ids' });
  }
  const known = db.prepare(`SELECT COUNT(*) n FROM tbr WHERE user_id=? AND status='queued' AND book_id IN (${ids.map(() => '?').join(',')})`)
    .get(uid, ...ids).n;
  if (known !== ids.length) return res.status(404).json({ error: 'list contains books not in your TBR queue' });
  const upd = db.prepare("UPDATE tbr SET priority=? WHERE user_id=? AND book_id=? AND status='queued'");
  db.exec('BEGIN');
  try {
    ids.forEach((id, i) => upd.run(i + 1, uid, id));
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
  res.json({ ok: true, ordered: ids.length });
});

r.delete('/tbr/book/:bookId', (req, res) => {
  const uid = currentUserId();
  const info = db.prepare('DELETE FROM tbr WHERE user_id=? AND book_id=?').run(uid, req.params.bookId);
  res.json({ deleted: info.changes > 0 });
});

// Pick the matching Hardcover series roster for a book's series and return
// every main/half-step installment annotated with the user's shelf & TBR state
// so the UI can show a confirmation modal before adding the rest of the series.
r.get('/tbr/series-rest/:bookId', async (req, res, next) => {
  try {
    const uid = currentUserId();
    const bookId = Number(req.params.bookId);
    if (!Number.isInteger(bookId) || bookId <= 0) {
      return res.status(400).json({ error: 'invalid book id' });
    }
    const anchor = db.prepare('SELECT * FROM books WHERE id=? AND user_id=?').get(bookId, uid);
    if (!anchor) return res.status(404).json({ error: 'book not found' });

    const seriesList = bookSeries(anchor);
    const requestedName = typeof req.query.series === 'string' && req.query.series.trim()
      ? req.query.series.trim()
      : (seriesList[0]?.name || anchor.series_name || '').trim();
    if (!requestedName) {
      return res.status(400).json({ error: 'this book is not assigned to a series' });
    }

    const candidates = await ensureSeriesRosterCached(requestedName);
    if (!Array.isArray(candidates) || !candidates.length) {
      return res.json({ series_name: requestedName, items: [], source: 'empty' });
    }

    // Full-shelf & TBR lookup so we never propose duplicates or already-read books.
    const allShelf = db.prepare(`
      SELECT b.id, b.title, b.author, b.hardcover_id, b.series_name, b.series,
        EXISTS(SELECT 1 FROM events e WHERE e.book_id=b.id AND e.status='finished') AS finished,
        EXISTS(SELECT 1 FROM events e WHERE e.book_id=b.id AND e.status='reading') AS reading,
        EXISTS(SELECT 1 FROM tbr t WHERE t.book_id=b.id AND t.user_id=b.user_id AND t.status='queued') AS queued
      FROM books b WHERE b.user_id=?`).all(uid);

    const byHcId = new Map();
    const byTitle = new Map();
    const seriesHcIds = new Set();
    const reqKey = requestedName.toLowerCase();
    for (const row of allShelf) {
      if (row.hardcover_id) byHcId.set(Number(row.hardcover_id), row);
      const nt = normTitle(row.title);
      if (nt && !byTitle.has(nt)) byTitle.set(nt, row);
      if (row.hardcover_id && bookSeries(row).some((s) => s.name.toLowerCase() === reqKey)) {
        seriesHcIds.add(Number(row.hardcover_id));
      }
    }
    if (anchor.hardcover_id) seriesHcIds.add(Number(anchor.hardcover_id));

    // Disambiguate same-named series: prefer rosters containing any of the
    // member's hardcover_ids in this series, else match anchor title, else
    // fall back to a sole unambiguous candidate.
    let rosterRaw = [];
    for (const c of candidates) {
      if (c.roster?.some((x) => x.hardcover_id && seriesHcIds.has(Number(x.hardcover_id)))) {
        rosterRaw.push(...c.roster);
      }
    }
    if (!rosterRaw.length) {
      const anchorNorm = normTitle(anchor.title);
      for (const c of candidates) {
        if (c.roster?.some((x) => normTitle(x.title) === anchorNorm)) {
          rosterRaw.push(...c.roster);
        }
      }
    }
    if (!rosterRaw.length && candidates.length === 1 && candidates[0].roster?.length) {
      rosterRaw.push(...candidates[0].roster);
    }
    if (!rosterRaw.length) {
      return res.json({ series_name: requestedName, items: [], source: 'ambiguous' });
    }

    const cleaned = rosterRaw.filter((x) => isEligibleRosterEntry(x));
    const variants = new Set();
    for (const a of cleaned) {
      for (const b of cleaned) {
        if (a === b) continue;
        const na = normTitle(a.title);
        const nb = normTitle(b.title);
        if (na.length > nb.length + 3 && nb.length >= 10 && na.includes(nb)) variants.add(a);
      }
    }
    const byPos = new Map();
    for (const item of cleaned) {
      if (variants.has(item)) continue;
      const prev = byPos.get(item.position);
      if (!prev || (item.users_count || 0) > (prev.users_count || 0)) byPos.set(item.position, item);
    }
    const sorted = [...byPos.values()].sort((a, b) => a.position - b.position);
    const slots = sorted.filter((x) => x.position >= 0.5
      && (Number.isInteger(x.position) || x.position % 1 === 0.5));
    const roster = slots.length ? slots : sorted.filter((x) => x.position > 0);

    const curYear = tzYear();
    const items = roster.map((entry) => {
      const shelfMatch = (entry.hardcover_id ? byHcId.get(Number(entry.hardcover_id)) : null)
        || byTitle.get(normTitle(entry.title))
        || null;
      let status = 'missing';
      if (shelfMatch) {
        if (shelfMatch.finished) status = 'finished';
        else if (shelfMatch.reading) status = 'reading';
        else if (shelfMatch.queued) status = 'queued';
        else status = 'owned';
      }
      const upcoming = Boolean(entry.release_year && Number(entry.release_year) > curYear);
      return {
        hardcover_id: entry.hardcover_id ? Number(entry.hardcover_id) : null,
        title: entry.title,
        author: entry.author || anchor.author || null,
        position: entry.position,
        release_year: entry.release_year ?? null,
        upcoming,
        status,
        existing_book_id: shelfMatch ? shelfMatch.id : null,
        selectable: status === 'missing' || status === 'owned',
      };
    });

    res.json({
      series_name: requestedName,
      anchor_book_id: anchor.id,
      items,
    });
  } catch (err) {
    next(err);
  }
});

// Add selected installments from a series roster to the user's shelf (if not
// already owned) and queue them on their TBR. Uses a single batched Hardcover
// lookup (50 IDs = 1 API call) for metadata/covers on new books.
r.post('/tbr/series-rest', async (req, res, next) => {
  try {
    const uid = currentUserId();
    const body = req.body || {};
    const anchorBookId = Number(body.book_id);
    const seriesName = typeof body.series_name === 'string' ? body.series_name.trim() : '';
    const rawItems = Array.isArray(body.items) ? body.items : [];
    if (!seriesName || !rawItems.length || rawItems.length > 50) {
      return res.status(400).json({ error: 'series_name and 1–50 items are required' });
    }

    const items = rawItems
      .filter((it) => it && typeof it.title === 'string' && it.title.trim())
      .map((it) => ({
        hardcover_id: Number.isInteger(Number(it.hardcover_id)) && Number(it.hardcover_id) > 0
          ? Number(it.hardcover_id)
          : null,
        title: it.title.trim().slice(0, 300),
        author: typeof it.author === 'string' && it.author.trim() ? it.author.trim().slice(0, 200) : null,
        position: Number.isFinite(Number(it.position)) ? Number(it.position) : null,
        release_year: Number.isInteger(Number(it.release_year)) ? Number(it.release_year) : null,
        existing_book_id: Number.isInteger(Number(it.existing_book_id)) && Number(it.existing_book_id) > 0
          ? Number(it.existing_book_id)
          : null,
      }));
    if (!items.length) return res.status(400).json({ error: 'no valid items provided' });

    // Batch-fetch Hardcover details for all new books with a hardcover_id in 1 call.
    const hcIdsToFetch = items
      .filter((it) => !it.existing_book_id && it.hardcover_id)
      .map((it) => it.hardcover_id);
    let hcMap = new Map();
    if (hcIdsToFetch.length && hardcoverEnabled()) {
      try {
        const batch = await hardcoverBooksByIds(hcIdsToFetch, { batchSize: 50 });
        hcMap = batch.books || new Map();
      } catch (err) {
        console.warn(`[tbr/series-rest] batched HC fetch failed: ${err.message}`);
      }
    }

    const result = withTx(() => {
      const createdBookIds = [];
      const queuedBookIds = [];
      let skipped = 0;

      // Check whether the anchor book has a manual TBR priority so newly queued
      // books slot in right after it in series order.
      const anchorTbr = Number.isInteger(anchorBookId) && anchorBookId > 0
        ? db.prepare("SELECT priority FROM tbr WHERE user_id=? AND book_id=? AND status='queued'").get(uid, anchorBookId)
        : null;
      const anchorPrio = anchorTbr && anchorTbr.priority > 0 ? anchorTbr.priority : 0;

      const insBook = db.prepare(`INSERT INTO books
        (user_id, title, author, authors, series_name, series_order, series, page_count,
         genres, moods, tags, cover_url, published_year, audio_runtime_minutes,
         hardcover_id, isbn13, source_provider, source_id)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);

      for (const it of items) {
        let bookId = null;
        if (it.existing_book_id) {
          const own = db.prepare('SELECT id FROM books WHERE id=? AND user_id=?').get(it.existing_book_id, uid);
          if (own) bookId = own.id;
        }
        if (!bookId && it.hardcover_id) {
          const byHc = db.prepare('SELECT id FROM books WHERE user_id=? AND hardcover_id=?').get(uid, it.hardcover_id);
          if (byHc) bookId = byHc.id;
        }
        if (!bookId) {
          const byTitle = db.prepare('SELECT id, title FROM books WHERE user_id=? AND lower(title)=lower(?)')
            .get(uid, it.title);
          if (byTitle) bookId = byTitle.id;
        }

        if (!bookId) {
          const hc = it.hardcover_id ? hcMap.get(it.hardcover_id) : null;
          const hcAuths = hc ? hcAuthors(hc) : [];
          const { authors, author } = normalizeAuthors(hcAuths.length ? hcAuths : null, it.author);
          const baseSeries = [{ name: seriesName, order: it.position }];
          const allSer = hc ? hcAllSeries(hc, it.title, baseSeries) : baseSeries;
          const { series, series_name, series_order } = normalizeSeries(allSer, seriesName, it.position);
          const genres = hc ? mapGenres(genresFrom(hc)) : [];
          const moods = hc ? moodsFrom(hc) : [];
          const coverUrl = hc?.cached_image?.url || null;
          const pageCount = hc?.pages || null;
          const audioMins = hc?.audio_seconds ? Math.round(hc.audio_seconds / 60) : null;
          const pubYear = hc?.release_year || it.release_year || null;
          const isbn13 = hc ? isbn13FromHc(hc) : null;
          const info = insBook.run(
            uid,
            it.title,
            author,
            JSON.stringify(authors),
            series_name,
            series_order,
            JSON.stringify(series),
            pageCount,
            JSON.stringify(genres),
            JSON.stringify(moods),
            '[]',
            coverUrl,
            pubYear,
            audioMins,
            it.hardcover_id,
            isbn13,
            it.hardcover_id ? 'hardcover' : 'manual',
            it.hardcover_id ? String(it.hardcover_id) : null
          );
          bookId = Number(info.lastInsertRowid);
          createdBookIds.push(bookId);
        }

        const alreadyQueued = db.prepare("SELECT id FROM tbr WHERE user_id=? AND book_id=? AND status='queued'")
          .get(uid, bookId);
        if (alreadyQueued) {
          skipped += 1;
          continue;
        }
        db.prepare("DELETE FROM events WHERE user_id=? AND book_id=? AND status='reading'")
          .run(uid, bookId);
        db.prepare('INSERT INTO tbr (user_id, book_id, source, priority) VALUES (?,?,?,0)')
          .run(uid, bookId, 'series');
        queuedBookIds.push(bookId);
      }

      if (anchorPrio > 0 && queuedBookIds.length) {
        db.prepare("UPDATE tbr SET priority = priority + ? WHERE user_id=? AND status='queued' AND priority > ?")
          .run(queuedBookIds.length, uid, anchorPrio);
        const updPrio = db.prepare("UPDATE tbr SET priority=? WHERE user_id=? AND book_id=? AND status='queued'");
        queuedBookIds.forEach((bid, idx) => updPrio.run(anchorPrio + idx + 1, uid, bid));
      }

      return {
        ok: true,
        added_books: createdBookIds.length,
        queued: queuedBookIds.length,
        skipped,
        book_ids: queuedBookIds,
      };
    });

    if (result.added_books > 0) invalidateWorkGraph();
    res.json(result);
  } catch (err) {
    next(err);
  }
});

export default r;
