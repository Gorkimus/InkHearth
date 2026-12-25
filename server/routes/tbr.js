import { Router } from 'express';
import { db, currentUserId, withTx } from '../db.js';
import { parseJsonArr } from '../jsonarr.js';
import { bumpsFor } from './members.js';

const r = Router();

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

export default r;
