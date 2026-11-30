#!/usr/bin/env node
// Builds a throwaway BookBridge-shaped SQLite fixture for the smoke suite's
// bookbridge section. Schema pinned from BookBridge's own alembic migrations
// (users + kosync_documents + kosync_user_progress; the filename column
// arrives via its add_kosync_hash_cache_fields migration, linked_abs_id is
// the ABS-alignment link the sync's default skip guards on).
//
//   node scripts/smoke-bookbridge-fixture.mjs .tmp-smoke/bb-fixture/database.db
//
// The suite's full flow runs only when the test server was booted with
// BOOKBRIDGE_DB_PATH=<this file> AND the suite sees SMOKE_BOOKBRIDGE_USER
// (smokebb); CI boots without them and exercises the configured:false
// shape-check instead. Local boot ritual (staging worktree, no .env, the
// gitignored .tmp-smoke/; both mock allowlists + every poller zeroed):
//
//   BOOKBRIDGE_DB_PATH=.tmp-smoke/bb-fixture/database.db \
//   ABS_LINK_ALLOWLIST=http://127.0.0.1:34877 COVER_PROXY_EXTRA_HOSTS=127.0.0.1:34878 \
//   KOBO_SYNC_HOURS=0 ABS_SYNC_HOURS=0 BOOKBRIDGE_SYNC_HOURS=0 BACKUP_HOURS=0 \
//   CLEANUP_HOURS=0 GENRE_SYNC_HOURS=0 PORT=3398 BT_DB_PATH=.tmp-smoke/booktracker.db \
//     node server/index.js
//   SMOKE_BASE=http://localhost:3398/api SMOKE_DB=.tmp-smoke/booktracker.db \
//   SMOKE_BOOKBRIDGE_USER=smokebb node scripts/smoke-test.js
//
// Rows (user 'smokebb'): four unaligned/ebook-only docs the default sync must
// fold — reading at 42%, a 100% finish (fresh timestamp so it lands dated), a
// filename-less doc that must park pending as 'bb-smoke-pending-hash', and a
// BookBridge ebook-only row (`linked_abs_id = 'ebook-...'`, `books.sync_mode =
// 'ebook_only'`, clean `books.abs_title` paired with a messy filename) at 67%
// — plus ONE real ABS-aligned doc (`linked_abs_id = 'itm-smoke-abs-1'`) the
// default link must SKIP: that skip is what keeps the first-sync pin at
// candidates:4, and the suite's later include_aligned relink folds it at 55%.
// journal_mode=wal on purpose, and the builder exits without closing the handle
// so rows can sit in the -wal sidecar — exercising the snapshot copy's sidecar
// handling the same way a live BookBridge DB would (every statement autocommits,
// so the wal is durable un-closed).
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const out = process.argv[2];
if (!out) {
  console.error('usage: node scripts/smoke-bookbridge-fixture.mjs <db-path>');
  process.exit(1);
}
mkdirSync(path.dirname(out), { recursive: true });

// BookBridge writes Python-style UTC datetimes ("YYYY-MM-DD HH:MM:SS[.ffffff]").
const pyNow = () => new Date().toISOString().slice(0, 19).replace('T', ' ');

const bb = new DatabaseSync(out);
bb.exec('PRAGMA journal_mode=wal');
bb.exec(`
CREATE TABLE users (id INTEGER PRIMARY KEY, username TEXT NOT NULL, active INTEGER DEFAULT 1);
CREATE TABLE kosync_documents (
  document_hash TEXT PRIMARY KEY, progress TEXT, percentage REAL, device TEXT,
  device_id TEXT, timestamp TEXT, linked_abs_id TEXT, first_seen TEXT,
  last_updated TEXT, filename TEXT
);
CREATE TABLE kosync_user_progress (
  document_hash TEXT NOT NULL, user_id INTEGER NOT NULL REFERENCES users(id),
  progress TEXT, percentage REAL, device TEXT, device_id TEXT,
  timestamp TEXT, last_updated TEXT,
  PRIMARY KEY (document_hash, user_id)
);
CREATE TABLE books (
  abs_id TEXT PRIMARY KEY,
  abs_title TEXT,
  kosync_doc_id TEXT,
  sync_mode TEXT
);
INSERT INTO users (id, username, active) VALUES (1, 'smokebb', 1);
`);

const docs = [
  // [hash, filename, linked_abs_id, percentage]
  ['bb-smoke-reading-000000000000001', 'Smoke BB Unaligned - A. Author.epub', null, 0.42],
  ['bb-smoke-finished-00000000000001', 'Smoke BB Finished - B. Writer.epub', null, 1.0],
  ['bb-smoke-pending-hash', null, null, 0.5],
  ['bb-smoke-ebook-only-000000000001', '[z-lib] Smoke BB Ebook Only (E. Author) (z-library.sk, 1lib.sk).epub', 'ebook-9976348bb7ce73ab', 0.67],
  ['bb-smoke-aligned-000000000000001', 'Smoke BB Aligned - D. Sync.epub', 'itm-smoke-abs-1', 0.55],
];
const bIns = bb.prepare('INSERT INTO books (abs_id, abs_title, kosync_doc_id, sync_mode) VALUES (?,?,?,?)');
bIns.run('ebook-9976348bb7ce73ab', 'Smoke BB Ebook Only', 'bb-smoke-ebook-only-000000000001', 'ebook_only');
bIns.run('itm-smoke-abs-1', 'Smoke BB Aligned', 'bb-smoke-aligned-000000000000001', 'audiobook');
const dIns = bb.prepare(
  'INSERT INTO kosync_documents (document_hash, filename, linked_abs_id, percentage, progress, device, timestamp, last_updated) VALUES (?,?,?,?,?,?,?,?)');
const pIns = bb.prepare(
  'INSERT INTO kosync_user_progress (document_hash, user_id, percentage, progress, device, device_id, timestamp, last_updated) VALUES (?,1,?,?,?,?,?,?)');
for (const [hash, filename, linked, pct] of docs) {
  const prog = '/body/DocFragment[12]/body[8]/text()[20]';
  const now = pyNow();
  dIns.run(hash, filename, linked, pct, prog, 'Smoke Kobo', now, now);
  pIns.run(hash, pct, prog, 'Smoke Kobo', 'smoke-device-1', now, now);
}
console.log(`bookbridge fixture: ${out} (${docs.length} docs, 1 ebook-only, 1 aligned, user smokebb)`);
// Deliberately no bb.close(): a clean close checkpoints the wal into the main
// db; exiting hot leaves the rows in database.db-wal so the sync's
// copy-db-plus-sidecars path is what actually makes them readable.
process.exit(0);
