import { Router } from 'express';
import { db, currentUserId, withTx } from '../db.js';
import { noteReadingDay, readingStreak, tzToday } from '../streak.js';
import { serializePauseIntervals, closePauseInterval, finalizePausesForClose } from '../pauses.js';
import { notifyCircleFinish } from '../notify.js';
import { announceFinish, announceStart } from '../discord.js';
import { logActivity } from '../activity.js';

const r = Router();
const TIERS = ['S', 'A', 'B', 'C', 'D'];
const FORMATS = ['read', 'listened'];
const STATUSES = ['finished', 'dnf', 'reading'];
const bad = (msg) => Object.assign(new Error(msg), { status: 400 });

// ---------- reading streaks ----------

// Consecutive-day streak for the signed-in member: any logged entry or
// progress touch counts as a day. current survives until a day truly ends
// (yesterday's anchor); best is the longest run ever.
r.get('/streaks', (req, res) => {
  res.json(readingStreak(currentUserId()));
});

// ---------- events ----------

function cleanEvent(e, { partial = false } = {}) {
  const out = {};
  const check = (cond, field) => { if (!cond) throw bad(`invalid ${field}`); };

  if (!partial || 'format' in e) { check(FORMATS.includes(e.format), 'format'); out.format = e.format; }
  if (!partial || 'status' in e) {
    const s = e.status || 'finished';
    check(STATUSES.includes(s), 'status'); out.status = s;
  }
  if ('rating' in e) { check(!e.rating || TIERS.includes(e.rating), 'rating'); out.rating = e.rating || null; }
  if ('narration_rating' in e) { check(!e.narration_rating || TIERS.includes(e.narration_rating), 'narration_rating'); out.narration_rating = e.narration_rating || null; }
  if ('dnf_percent' in e) {
    if (e.dnf_percent === null || e.dnf_percent === '') out.dnf_percent = null;
    else { check(Number.isInteger(+e.dnf_percent) && +e.dnf_percent >= 1 && +e.dnf_percent <= 99, 'dnf_percent'); out.dnf_percent = +e.dnf_percent; }
  }
  const dateOk = (d) => !d || (typeof d === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(d));
  if ('started_at' in e) { check(dateOk(e.started_at), 'started_at'); out.started_at = e.started_at || null; }
  if ('finished_at' in e) { check(dateOk(e.finished_at), 'finished_at'); out.finished_at = e.finished_at || null; }
  if ('finished_year' in e) {
    if (e.finished_year === null || e.finished_year === '') out.finished_year = null;
    else { check(Number.isInteger(+e.finished_year) && +e.finished_year > 1900 && +e.finished_year <= 2100, 'finished_year'); out.finished_year = +e.finished_year; }
  }
  if ('medium' in e) out.medium = e.medium ? String(e.medium).trim().slice(0, 60) : null;
  if ('notes' in e) out.notes = e.notes ? String(e.notes).slice(0, 50_000) : null;
  if ('pause_intervals' in e) {
    if (e.pause_intervals === null || e.pause_intervals === '') out.pause_intervals = null;
    else {
      check(Array.isArray(e.pause_intervals) && e.pause_intervals.length <= 50, 'pause_intervals');
      out.pause_intervals = serializePauseIntervals(e.pause_intervals);
    }
  }
  return out;
}

r.post('/events', (req, res, next) => {
  try {
    const uid = currentUserId();
    const e = req.body || {};
    const book = db.prepare('SELECT * FROM books WHERE id=? AND user_id=?').get(e.book_id, uid);
    if (!book) throw bad('book not found');
    const c = cleanEvent(e);
    if (c.status === 'dnf' && !c.dnf_percent) c.dnf_percent = 50; // sane default
    let reusedOpen = false;
    const eventId = withTx(() => {
      // A book has at most one open 'reading' event at a time across formats:
      // logging another 'reading' entry updates the existing open one in place
      // instead of creating a duplicate hero card and firing a second start.
      if (c.status === 'reading') {
        const open = db.prepare("SELECT id FROM events WHERE book_id=? AND user_id=? AND status='reading' ORDER BY id DESC LIMIT 1")
          .get(book.id, uid);
        if (open) {
          reusedOpen = true;
          db.prepare(`UPDATE events
            SET format=?, medium=?, started_at=COALESCE(?, started_at),
                rating=COALESCE(?, rating), narration_rating=COALESCE(?, narration_rating),
                notes=COALESCE(?, notes)
            WHERE id=?`)
            .run(c.format, c.medium || null, c.started_at || null,
              c.rating || null, c.narration_rating || null, c.notes || null, open.id);
          return open.id;
        }
      }
      const info = db
        .prepare(`INSERT INTO events
          (user_id, book_id, format, medium, status, dnf_percent, started_at, finished_at,
           finished_year, rating, narration_rating, notes)
          VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`)
        .run(uid, book.id, c.format, c.medium || null, c.status, c.dnf_percent || null,
          c.started_at || null, c.finished_at || null, c.finished_year || null,
          c.rating || null, c.narration_rating || null, c.notes || null);
      // TBR drains into the log: starting or finishing a queued book advances it.
      const queued = db.prepare("SELECT id FROM tbr WHERE user_id=? AND book_id=? AND status='queued'")
        .get(uid, book.id);
      if (queued) {
        db.prepare('UPDATE tbr SET status=? WHERE id=?')
          .run(c.status === 'reading' ? 'started' : 'done', queued.id);
      }
      return Number(info.lastInsertRowid);
    });
    // Live finishes nudge the finisher's circle (import backfills never do)
    // and echo to Discord; a 'reading' entry is a live start for the crier.
    if (c.status === 'finished') { notifyCircleFinish(uid, book); announceFinish(uid, book); }
    else if (c.status === 'reading' && !reusedOpen) announceStart(uid, book);
    logActivity(uid, 'library', 'event_add', `Logged ${c.status} (${c.format}) for "${book.title}"`, { book_id: book.id, event_id: eventId, status: c.status, format: c.format });
    res.json({ event: db.prepare('SELECT * FROM events WHERE id=?').get(eventId) });
  } catch (err) { next(err); }
});

// Note privacy: public by default (the household reads reviews together —
// imported StoryGraph reviews above all), private per note on request.
// Body {private: true/false} sets explicitly; empty body toggles.
r.post('/events/:id/private', (req, res, next) => {
  try {
    const uid = currentUserId();
    const ev = db.prepare('SELECT id, private FROM events WHERE id=? AND user_id=?').get(req.params.id, uid);
    if (!ev) return res.status(404).json({ error: 'not found' });
    const want = req.body && 'private' in req.body ? (req.body.private ? 1 : 0) : (ev.private ? 0 : 1);
    db.prepare('UPDATE events SET private=? WHERE id=?').run(want, ev.id);
    res.json({ private: !!want });
  } catch (err) { next(err); }
});

r.put('/events/:id', (req, res, next) => {
  try {
    const uid = currentUserId();
    const ev = db.prepare('SELECT * FROM events WHERE id=? AND user_id=?').get(req.params.id, uid);
    if (!ev) return res.status(404).json({ error: 'not found' });
    const c = cleanEvent(req.body || {}, { partial: true });
    // Explicitly setting a start date promotes an imported entry onto the
    // member's live Reading Calendar.
    if (c.started_at) c.is_imported = 0;
    const statusChanged = 'status' in c && c.status !== ev.status;
    if (statusChanged && c.status === 'reading') {
      const otherOpen = db.prepare("SELECT id FROM events WHERE book_id=? AND user_id=? AND status='reading' AND id<>? LIMIT 1")
        .get(ev.book_id, uid, ev.id);
      if (otherOpen) throw bad('book already has an in-progress entry');
    }
    withTx(() => {
      // A real status change behaves like a fresh entry: hero progress belonged
      // to the old state, and a queued book advances.
      if (statusChanged) {
        c.percent = null;
        c.current_page = null;
        if (ev.status === 'reading' && (c.status === 'finished' || c.status === 'dnf')) {
          const endDate = ('finished_at' in c ? c.finished_at : ev.finished_at) || tzToday();
          if (!('pause_intervals' in c)) {
            c.pause_intervals = finalizePausesForClose(ev.pause_intervals, endDate);
          }
          db.prepare('UPDATE books SET on_pause=0 WHERE id=?').run(ev.book_id);
        }
        const queued = db.prepare("SELECT id FROM tbr WHERE user_id=? AND book_id=? AND status='queued'")
          .get(uid, ev.book_id);
        if (queued) {
          db.prepare('UPDATE tbr SET status=? WHERE id=?')
            .run(c.status === 'reading' ? 'started' : 'done', queued.id);
        }
      }
      const sets = Object.keys(c).map((k) => `${k}=?`);
      const vals = [...Object.values(c), ev.id];
      if (sets.length) db.prepare(`UPDATE events SET ${sets.join(', ')} WHERE id=?`).run(...vals);
      // Only stamp a reading day when actively closing a read or starting one
      // (never on a historical finished -> dnf status edit).
      if (statusChanged && ((ev.status === 'reading' && c.status === 'finished') || c.status === 'reading')) {
        db.prepare("UPDATE events SET progress_at=datetime('now') WHERE id=?").run(ev.id);
        noteReadingDay(uid);
      }
    });
    // An in-place edit that flips an open entry to finished is a live finish
    // too — the circle hears about it like any other. A flip back to
    // 'reading' (a DNF given another chance) counts as a start for Discord.
    if (statusChanged) {
      const flipped = db.prepare('SELECT * FROM books WHERE id=?').get(ev.book_id);
      if (c.status === 'finished') { notifyCircleFinish(uid, flipped); announceFinish(uid, flipped); }
      else if (c.status === 'reading') announceStart(uid, flipped);
    }
    res.json({ event: db.prepare('SELECT * FROM events WHERE id=?').get(ev.id) });
  } catch (err) { next(err); }
});

r.delete('/events/:id', (req, res) => {
  const uid = currentUserId();
  const ev = db.prepare('SELECT e.id, e.book_id, e.status, b.title FROM events e LEFT JOIN books b ON b.id = e.book_id WHERE e.id=? AND e.user_id=?')
    .get(req.params.id, uid);
  const info = db.prepare('DELETE FROM events WHERE id=? AND user_id=?').run(req.params.id, uid);
  if (info.changes > 0) {
    logActivity(uid, 'library', 'event_delete', `Deleted ${ev?.status || ''} event on "${ev?.title || `#${ev?.book_id}`}"`, { event_id: Number(req.params.id), book_id: ev?.book_id ?? null });
  }
  res.json({ deleted: info.changes > 0 });
});

// Progress update from the now-reading hero: set where you are in an open
// 'reading' event, either by percent (1-99) or by exact page number (1 to
// page_count - 1, deriving percent automatically). Finishing/DNFing goes
// through quick-status, which closes the event in place.
r.post('/events/:id/progress', (req, res, next) => {
  try {
    const uid = currentUserId();
    const hasPage = req.body && req.body.page != null && req.body.page !== '';
    const ev = db.prepare(`
      SELECT e.id, e.book_id, e.pause_intervals, b.page_count, b.on_pause
      FROM events e JOIN books b ON b.id = e.book_id
      WHERE e.id=? AND e.user_id=? AND e.status='reading'`)
      .get(req.params.id, uid);
    if (!ev) return res.status(404).json({ error: 'no open reading event for this user' });
    const nextPauses = closePauseInterval(ev.pause_intervals, tzToday());
    if (hasPage) {
      if (!ev.page_count || ev.page_count < 2) throw bad('book has no page count');
      const page = Number(req.body.page);
      if (!Number.isInteger(page) || page < 1) throw bad('page must be a positive integer');
      if (page >= ev.page_count) {
        throw bad(`You're at the last page (${ev.page_count}) — tap ✅ Finish!`);
      }
      const pct = Math.max(1, Math.min(99, Math.round((page / ev.page_count) * 100)));
      db.prepare("UPDATE events SET percent=?, current_page=?, pause_intervals=?, progress_at=datetime('now') WHERE id=?")
        .run(pct, page, nextPauses, ev.id);
      if (ev.on_pause) db.prepare('UPDATE books SET on_pause=0 WHERE id=?').run(ev.book_id);
      noteReadingDay(uid);
      return res.json({ ok: true, percent: pct, current_page: page });
    }
    const pct = Number(req.body?.percent);
    if (!Number.isInteger(pct) || pct < 1 || pct > 99) throw bad('percent must be an integer 1-99');
    // progress_at stamps the day for streaks — minor progress counts too.
    // Clear current_page so switching to Pages mode never shows a stale page.
    db.prepare("UPDATE events SET percent=?, current_page=NULL, pause_intervals=?, progress_at=datetime('now') WHERE id=?")
      .run(pct, nextPauses, ev.id);
    if (ev.on_pause) db.prepare('UPDATE books SET on_pause=0 WHERE id=?').run(ev.book_id);
    noteReadingDay(uid);
    res.json({ ok: true, percent: pct, current_page: null });
  } catch (err) { next(err); }
});

export default r;
