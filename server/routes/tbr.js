import { Router } from 'express';
import { db, currentUserId } from '../db.js';
import { parseJsonArr } from '../jsonarr.js';
import { bumpsFor } from './members.js';

const r = Router();

r.get('/tbr', (req, res) => {
  const uid = currentUserId();
  const entries = db
    .prepare(`SELECT t.book_id, t.source, t.is_next_up, t.added_at,
        b.title, b.author, b.series_name, b.series_order, b.cover_url, b.audio_runtime_minutes, b.moods,
        EXISTS(SELECT 1 FROM events e WHERE e.book_id=b.id AND e.status='finished') AS finished
      FROM tbr t JOIN books b ON b.id = t.book_id
      WHERE t.user_id=? AND t.status='queued'
      ORDER BY t.is_next_up DESC, t.added_at DESC`)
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
  // TBR means "queued for later": close any open 'reading' events so the book
  // stops showing as in progress. Deleting loses nothing — an open event has
  // no stats weight, and a real restart logs a fresh one.
  db.prepare("DELETE FROM events WHERE user_id=? AND book_id=? AND status='reading'")
    .run(uid, book.id);
  const existing = db.prepare("SELECT * FROM tbr WHERE user_id=? AND book_id=? AND status='queued'")
    .get(uid, book.id);
  if (existing) return res.json({ entry: existing, existed: true });
  const info = db.prepare('INSERT INTO tbr (user_id, book_id, source) VALUES (?,?,?)')
    .run(uid, book.id, body.source || null);
  res.json({ entry: db.prepare('SELECT * FROM tbr WHERE id=?').get(info.lastInsertRowid) });
});

r.post('/tbr/next-up', (req, res) => {
  const uid = currentUserId();
  const row = db.prepare("SELECT id, is_next_up FROM tbr WHERE user_id=? AND book_id=? AND status='queued'")
    .get(uid, req.body?.book_id);
  if (!row) return res.status(404).json({ error: 'not in tbr' });
  const next = row.is_next_up ? 0 : 1;
  if (next) db.prepare('UPDATE tbr SET is_next_up=0 WHERE user_id=?').run(uid); // only one next up
  db.prepare('UPDATE tbr SET is_next_up=? WHERE id=?').run(next, row.id);
  res.json({ is_next_up: next });
});

r.delete('/tbr/book/:bookId', (req, res) => {
  const uid = currentUserId();
  const info = db.prepare('DELETE FROM tbr WHERE user_id=? AND book_id=?').run(uid, req.params.bookId);
  res.json({ deleted: info.changes > 0 });
});

export default r;
