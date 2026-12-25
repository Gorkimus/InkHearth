// Personal reading goals API: year-scoped volume goals (with optional half-year
// or quarterly checkpoints), library series goals, custom checklist items,
// Goals Achieved archive, and the aggregate InkHearth community year counter.
import { Router } from 'express';
import { db, currentUserId, withTx } from '../db.js';
import { tzYear } from '../streak.js';
import { VOLUME_METRICS, BREAKDOWNS, getUserGoalsPayload } from '../goals.js';
import { ensureSeriesRosterCached } from '../series-roster.js';

const r = Router();

const validYear = (y) => {
  const n = Number(y);
  return Number.isInteger(n) && n >= 2000 && n <= 2100 ? n : null;
};

r.get('/goals', (req, res) => {
  const uid = currentUserId();
  const year = req.query.year ? validYear(req.query.year) : null;
  if (req.query.year && !year) return res.status(400).json({ error: 'invalid year' });
  res.json(getUserGoalsPayload(uid, year));
});

r.post('/goals', async (req, res) => {
  const uid = currentUserId();
  const b = req.body || {};
  const year = validYear(b.year ?? tzYear());
  if (!year) return res.status(400).json({ error: 'valid year (2000-2100) required' });

  const kind = b.kind;
  if (!['volume', 'series', 'custom'].includes(kind)) {
    return res.status(400).json({ error: 'kind must be volume, series, or custom' });
  }

  if (kind === 'volume') {
    const metric = b.metric;
    if (!VOLUME_METRICS.includes(metric)) {
      return res.status(400).json({ error: `metric must be one of: ${VOLUME_METRICS.join(', ')}` });
    }
    const breakdown = BREAKDOWNS.includes(b.breakdown) ? b.breakdown : 'none';
    const includeAll = (metric === 'pages' || metric === 'hours') && b.include_all_formats ? 1 : 0;
    const rawTarget = b.target === '' || b.target == null ? 0 : Number(b.target);
    if (!Number.isFinite(rawTarget)) return res.status(400).json({ error: 'target must be a number' });
    const target = Math.round(rawTarget);
    const existing = db.prepare("SELECT id FROM goals WHERE user_id=? AND year=? AND kind='volume' AND metric=?")
      .get(uid, year, metric);
    if (target <= 0) {
      if (existing) db.prepare('DELETE FROM goals WHERE id=?').run(existing.id);
      return res.json({ deleted: true, ...getUserGoalsPayload(uid, year) });
    }
    if (target > 1_000_000_000) return res.status(400).json({ error: 'target too large' });
    withTx(() => {
      if (existing) {
        db.prepare('UPDATE goals SET target=?, breakdown=?, include_all_formats=? WHERE id=?')
          .run(target, breakdown, includeAll, existing.id);
      } else {
        db.prepare("INSERT INTO goals (user_id, year, kind, metric, target, breakdown, include_all_formats) VALUES (?,?,'volume',?,?,?,?)")
          .run(uid, year, metric, target, breakdown, includeAll);
      }
      // Combining both formats on Pages supersedes a separate Hours goal (and vice versa).
      if (includeAll) {
        const other = metric === 'pages' ? 'hours' : 'pages';
        db.prepare("DELETE FROM goals WHERE user_id=? AND year=? AND kind='volume' AND metric=?")
          .run(uid, year, other);
      }
    });
    return res.json(getUserGoalsPayload(uid, year));
  }

  if (kind === 'series') {
    const seriesName = String(b.series_name || '').trim().slice(0, 200);
    if (!seriesName) return res.status(400).json({ error: 'series_name required' });
    const target = b.target != null && Number(b.target) > 0 ? Math.min(500, Math.round(Number(b.target))) : null;
    // Fetch Hardcover's series roster on demand (best-effort) so the book count
    // reflects the published series rather than just books currently on shelf.
    await ensureSeriesRosterCached(seriesName);
    const dup = db.prepare("SELECT id FROM goals WHERE user_id=? AND year=? AND kind='series' AND lower(series_name)=lower(?)")
      .get(uid, year, seriesName);
    if (!dup) {
      db.prepare("INSERT INTO goals (user_id, year, kind, series_name, target) VALUES (?,?,'series',?,?)")
        .run(uid, year, seriesName, target);
    } else if (target !== null) {
      db.prepare('UPDATE goals SET target=? WHERE id=?').run(target, dup.id);
    }
    return res.json(getUserGoalsPayload(uid, year));
  }

  // kind === 'custom'
  const label = String(b.label || '').trim().slice(0, 200);
  if (!label) return res.status(400).json({ error: 'label required' });
  db.prepare("INSERT INTO goals (user_id, year, kind, label) VALUES (?,?,'custom',?)")
    .run(uid, year, label);
  return res.json(getUserGoalsPayload(uid, year));
});

r.put('/goals/:id', (req, res) => {
  const uid = currentUserId();
  const goal = db.prepare('SELECT * FROM goals WHERE id=? AND user_id=?').get(req.params.id, uid);
  if (!goal) return res.status(404).json({ error: 'goal not found' });
  const b = req.body || {};

  if (goal.kind === 'volume') {
    let target = goal.target;
    if ('target' in b) {
      const raw = b.target === '' || b.target === null ? 0 : Number(b.target);
      if (!Number.isFinite(raw)) return res.status(400).json({ error: 'target must be a number' });
      target = Math.round(raw);
    }
    const breakdown = 'breakdown' in b && BREAKDOWNS.includes(b.breakdown) ? b.breakdown : goal.breakdown;
    const includeAll = 'include_all_formats' in b
      ? ((goal.metric === 'pages' || goal.metric === 'hours') && b.include_all_formats ? 1 : 0)
      : (goal.include_all_formats ? 1 : 0);
    if (target <= 0) {
      db.prepare('DELETE FROM goals WHERE id=?').run(goal.id);
      return res.json(getUserGoalsPayload(uid, goal.year));
    }
    if (target > 1_000_000_000) return res.status(400).json({ error: 'target too large' });
    withTx(() => {
      db.prepare('UPDATE goals SET target=?, breakdown=?, include_all_formats=? WHERE id=?')
        .run(target, breakdown, includeAll, goal.id);
      if (includeAll) {
        const other = goal.metric === 'pages' ? 'hours' : 'pages';
        db.prepare("DELETE FROM goals WHERE user_id=? AND year=? AND kind='volume' AND metric=?")
          .run(uid, goal.year, other);
      }
    });
    return res.json(getUserGoalsPayload(uid, goal.year));
  }

  const sets = [];
  const vals = [];
  if ('completed' in b) {
    const done = b.completed ? 1 : 0;
    sets.push('completed=?', 'completed_at=?');
    vals.push(done, done ? new Date().toISOString().slice(0, 19).replace('T', ' ') : null);
  }
  if ('label' in b && goal.kind === 'custom') {
    const label = String(b.label || '').trim().slice(0, 200);
    if (!label) return res.status(400).json({ error: 'label required' });
    sets.push('label=?');
    vals.push(label);
  }
  if ('target' in b && goal.kind === 'series') {
    const raw = b.target;
    const t = raw === null || raw === '' || Number(raw) <= 0 ? null : Math.min(500, Math.round(Number(raw)));
    sets.push('target=?');
    vals.push(t);
  }
  if (sets.length) {
    vals.push(goal.id);
    db.prepare(`UPDATE goals SET ${sets.join(', ')} WHERE id=?`).run(...vals);
  }
  res.json(getUserGoalsPayload(uid, goal.year));
});

r.delete('/goals/:id', (req, res) => {
  const uid = currentUserId();
  const goal = db.prepare('SELECT id, year FROM goals WHERE id=? AND user_id=?').get(req.params.id, uid);
  if (!goal) return res.status(404).json({ error: 'goal not found' });
  db.prepare('DELETE FROM goals WHERE id=?').run(goal.id);
  res.json(getUserGoalsPayload(uid, goal.year));
});

export default r;
