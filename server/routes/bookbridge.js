// BookBridge read-only sync routes (session-authed under /api/bookbridge).
import { Router } from 'express';
import { currentUserId } from '../db.js';
import { createJob } from '../jobs.js';
import {
  bookbridgeConfigured,
  listBookBridgeUsers,
  getBookBridgeLink,
  linkBookBridge,
  unlinkBookBridge,
} from '../bookbridge/sync.js';

const r = Router();

r.get('/link', (req, res) => {
  const configured = bookbridgeConfigured();
  const link = getBookBridgeLink(currentUserId());
  const { users, error } = configured ? listBookBridgeUsers() : { users: [], error: null };
  res.json({ configured, link, users, error: error || null });
});

r.post('/link', (req, res, next) => {
  try {
    const b = req.body || {};
    res.json(linkBookBridge(currentUserId(), {
      username: b.username,
      include_aligned: Boolean(b.include_aligned),
    }));
  } catch (err) { next(err); }
});

r.delete('/link', (req, res) => {
  res.json({ unlinked: unlinkBookBridge(currentUserId()) > 0 });
});

r.post('/sync', (req, res) => {
  res.json({ id: createJob(currentUserId(), 'bookbridge_sync', {}) });
});

export default r;
