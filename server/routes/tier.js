import { Router } from 'express';
import { db, currentUserId } from '../db.js';
import { bookInfo } from '../metadata/book-info.js';
import { parseJsonArr } from '../jsonarr.js';
import { bookAuthors } from '../authors.js';
import { bookSeries } from '../series.js';

const r = Router();
const TIERS = ['S', 'A', 'B', 'C', 'D'];
const TIERS_BY_SCORE = [null, 'D', 'C', 'B', 'A', 'S']; // index = avg on the 1–5 scale (D=1 … S=5)

// Read-only view of another member's tier board (linked from the Compare
// screen). Tier letters cross accounts only behind the same opt-in that
// gates the comparison itself — share_compare — and the same promise holds:
// only tier letters + book/series names travel, plus the one-word DNF flag
// the board's badge displays (the latest entry's status, same semantics as
// the rating), each book's length (pages, runtime, word count) and genres —
// catalog facts the board's info panel below already shares, which the
// export's words figure and the board's genre filter use — plus the 4-digit
// finish year (for the board's year filter; never exact dates, tags or notes).
r.get('/board/:userId', (req, res) => {
  const meId = currentUserId();
  const otherId = Number(req.params.userId);
  if (!Number.isInteger(otherId)) return res.status(400).json({ error: 'bad user id' });
  const other = db.prepare('SELECT id, name, share_compare FROM users WHERE id=?').get(otherId);
  if (!other) return res.status(404).json({ error: 'no such member' });
  if (otherId !== meId && !other.share_compare) {
    return res.status(403).json({ error: `${other.name} hasn't opted in to comparisons` });
  }
  const books = db.prepare(`
    SELECT b.id, b.title, b.author, b.authors, b.series_name, b.series_order, b.series, b.cover_url, b.tier_order,
      b.page_count, b.audio_runtime_minutes, b.word_count, b.genres,
      (SELECT e.rating FROM events e WHERE e.book_id = b.id AND e.rating IS NOT NULL
       ORDER BY e.id DESC LIMIT 1) AS rating,
      (SELECT e.status FROM events e WHERE e.book_id = b.id
       ORDER BY e.id DESC LIMIT 1) = 'dnf' AS dnf,
      (SELECT MAX(COALESCE(e.finished_at, CAST(e.finished_year AS TEXT)))
       FROM events e WHERE e.book_id = b.id) AS last_finished
    FROM books b
    WHERE b.user_id=? AND EXISTS (SELECT 1 FROM events e WHERE e.book_id = b.id)
    ORDER BY b.id DESC`)
    .all(otherId);
  // genres/authors/series travel as JSON cells; parse them here so the payload
  // arrives in the same shape GET /books serves your own board in. Exact finish
  // dates are truncated to the 4-digit year so month/day timestamps never cross over.
  res.json({
    user: { id: other.id, name: other.name },
    books: books.map(({ genres, authors, series, last_finished, ...b }) => ({
      ...b,
      authors: bookAuthors({ author: b.author, authors }),
      series: bookSeries({ series_name: b.series_name, series_order: b.series_order, series }),
      genres: parseJsonArr(genres),
      finished_year: /^\d{4}/.test(last_finished || '') ? last_finished.slice(0, 4) : null,
    })),
  });
});

// Info panel for one book on a viewed board — the same lazy Hardcover
// catalog payload the member profile serves, but gated by share_compare
// (the opt-in that already makes the board visible) so the two surfaces
// can't disagree about what's shared. Only catalog data crosses over; the
// one personal field is the tier letter the board already displays.
r.get('/board/:userId/books/:bookId/info', async (req, res, next) => {
  try {
    const meId = currentUserId();
    const otherId = Number(req.params.userId);
    const other = db.prepare('SELECT id, name, share_compare FROM users WHERE id=?').get(otherId);
    if (!other) return res.status(404).json({ error: 'no such member' });
    if (otherId !== meId && !other.share_compare) {
      return res.status(403).json({ error: `${other.name} hasn't opted in to comparisons` });
    }
    const book = db.prepare('SELECT * FROM books WHERE id=? AND user_id=?')
      .get(req.params.bookId, otherId);
    if (!book) return res.status(404).json({ error: 'book not found' });
    const info = book.hardcover_id ? await bookInfo(book.hardcover_id) : null;
    const rating = db.prepare(`SELECT rating FROM events WHERE book_id=? AND rating IS NOT NULL
      ORDER BY id DESC LIMIT 1`)
      .get(book.id)?.rating || null;
    res.json({
      rating,
      title: book.title,
      author: book.author,
      authors: bookAuthors(book),
      description: info?.description || null,
      slug: info?.slug || null,
      genres: info?.genres || [],
      moods: info?.moods || [],
      // Local values win: they're what the board's owner logged.
      page_count: book.page_count || info?.page_count || null,
      audio_runtime_minutes: book.audio_runtime_minutes || info?.audio_runtime_minutes || null,
      published_year: book.published_year || info?.published_year || null,
      series_name: book.series_name || info?.series_name || null,
      series_order: book.series_order ?? info?.series_order ?? null,
    });
  } catch (err) {
    next(err);
  }
});

// Setting a book's tier = re-rating its most recent entry (the app's displayed
// tier is always the latest event's rating). Only books with entries appear on
// the board.
r.put('/books/:id/rating', (req, res) => {
  const uid = currentUserId();
  const rating = req.body?.rating || null;
  if (rating && !TIERS.includes(rating)) return res.status(400).json({ error: 'invalid rating' });
  const book = db.prepare('SELECT id FROM books WHERE id=? AND user_id=?').get(req.params.id, uid);
  if (!book) return res.status(404).json({ error: 'book not found' });
  const ev = db.prepare('SELECT id FROM events WHERE book_id=? AND user_id=? ORDER BY id DESC LIMIT 1')
    .get(book.id, uid);
  if (!ev) return res.status(400).json({ error: 'book has no entries to rate' });
  db.prepare('UPDATE events SET rating=? WHERE id=?').run(rating, ev.id);
  res.json({ event_id: ev.id, rating });
});

// Manual arrangement on the board: the client sends the full ordered id list
// of one tier row after a drop (within-tier reorder, or the target tier after
// a cross-tier move) and each book gets its display position. All-or-nothing
// — every id must be the caller's own book.
r.post('/board/reorder', (req, res) => {
  const uid = currentUserId();
  const ids = req.body?.ids;
  if (!Array.isArray(ids) || !ids.length || ids.length > 500 || !ids.every(Number.isInteger)) {
    return res.status(400).json({ error: 'ids must be an array of book ids' });
  }
  const known = db.prepare(`SELECT COUNT(*) n FROM books WHERE user_id=? AND id IN (${ids.map(() => '?').join(',')})`)
    .get(uid, ...ids).n;
  if (known !== ids.length) return res.status(404).json({ error: 'list contains books you do not own' });
  const upd = db.prepare('UPDATE books SET tier_order=? WHERE id=? AND user_id=?');
  db.exec('BEGIN');
  try {
    ids.forEach((id, i) => upd.run(i, id, uid));
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
  res.json({ ok: true, ordered: ids.length });
});

// Series rollups: average of member books' current tiers (S=5 … D=1), where a
// book's current tier is its latest entry's rating. Needs 2+ rated members.
// A manual override (series_overrides) wins over the computed suggestion.
r.get('/series-rollups', (req, res) => {
  const uid = currentUserId();
  const SCORE = { S: 5, A: 4, B: 3, C: 2, D: 1 };
  const ratedBooks = db.prepare(`
    SELECT b.series_name, b.series_order, b.series, e.rating
    FROM books b
    JOIN events e ON e.book_id = b.id
      AND e.id = (SELECT id FROM events WHERE book_id = b.id AND rating IS NOT NULL
                  ORDER BY id DESC LIMIT 1)
    WHERE b.user_id=? AND ((b.series_name IS NOT NULL AND b.series_name != '')
      OR (b.series IS NOT NULL AND b.series != '[]' AND b.series != ''))`)
    .all(uid);
  const bySeries = new Map();
  for (const b of ratedBooks) {
    const score = SCORE[b.rating];
    if (!score) continue;
    for (const s of bookSeries(b)) {
      const agg = bySeries.get(s.name) || { series: s.name, rated: 0, total: 0 };
      agg.rated += 1;
      agg.total += score;
      bySeries.set(s.name, agg);
    }
  }
  const overrides = new Map(
    db.prepare('SELECT series_name, rating FROM series_overrides WHERE user_id=? AND rating IS NOT NULL')
      .all(uid).map((o) => [o.series_name.toLowerCase(), o.rating]));
  const rollups = [...bySeries.values()]
    .filter((agg) => agg.rated >= 2)
    .map((agg) => {
      const avg = agg.total / agg.rated;
      return {
        series: agg.series,
        rated: agg.rated,
        score: Math.round(avg * 100) / 100,
        suggested: TIERS_BY_SCORE[Math.round(avg)] || 'D',
        override: overrides.get(agg.series.toLowerCase()) || null,
      };
    })
    .sort((a, b) => (b.score - a.score) || a.series.localeCompare(b.series));
  res.json({ rollups });
});

r.put('/series-overrides', (req, res) => {
  const uid = currentUserId();
  const series = typeof req.body?.series_name === 'string' ? req.body.series_name.trim() : '';
  const rating = req.body?.rating || null;
  if (!series) return res.status(400).json({ error: 'series_name required' });
  if (rating && !TIERS.includes(rating)) return res.status(400).json({ error: 'invalid rating' });
  const existing = db.prepare(
    'SELECT id, total_books FROM series_overrides WHERE user_id=? AND lower(series_name)=lower(?)'
  ).get(uid, series);
  if (!rating) {
    if (existing) {
      if (existing.total_books != null) {
        db.prepare('UPDATE series_overrides SET rating=NULL WHERE id=?').run(existing.id);
      } else {
        db.prepare('DELETE FROM series_overrides WHERE id=?').run(existing.id);
      }
    }
    return res.json({ override: null });
  }
  if (existing) {
    db.prepare('UPDATE series_overrides SET rating=? WHERE id=?').run(rating, existing.id);
  } else {
    db.prepare('INSERT INTO series_overrides (user_id, series_name, rating) VALUES (?,?,?)')
      .run(uid, series, rating);
  }
  res.json({ override: rating });
});

export default r;
