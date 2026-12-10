// Per-member BookOrbit link routes (session-authed under /api/bookorbit).
import { Router } from 'express';
import { currentUserId } from '../db.js';
import { config } from '../config.js';
import { createJob } from '../jobs.js';
import {
  validateBookOrbit,
  getBookOrbitLink,
  linkBookOrbit,
  unlinkBookOrbit,
} from '../bookorbit/sync.js';

const r = Router();

r.get('/link', (req, res) => {
  res.json({
    link: getBookOrbitLink(currentUserId()),
    default_url: config.bookorbit?.url || '',
  });
});

r.post('/validate', async (req, res, next) => {
  try {
    const b = req.body || {};
    res.json(await validateBookOrbit(b.server_url, b.api_key));
  } catch (err) { next(err); }
});

r.post('/link', async (req, res, next) => {
  try {
    const b = req.body || {};
    res.json(await linkBookOrbit(currentUserId(), {
      server_url: b.server_url,
      api_key: b.api_key,
    }));
  } catch (err) { next(err); }
});

r.delete('/link', (req, res) => {
  res.json({ unlinked: unlinkBookOrbit(currentUserId()) > 0 });
});

r.post('/sync', (req, res) => {
  res.json({ id: createJob(currentUserId(), 'bookorbit_sync', {}) });
});

export default r;
