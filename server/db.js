import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { config } from './config.js';
import { getRequestUserId } from './request-context.js';
import { mapGenres } from './genres-vocab.js';
import { splitAuthorString } from './authors.js';

mkdirSync(path.dirname(config.dbPath), { recursive: true });

export const db = new DatabaseSync(config.dbPath);
db.exec('PRAGMA journal_mode = WAL');
db.exec('PRAGMA foreign_keys = ON');

// --- Migrations ------------------------------------------------------------
// Ordered list tracked by PRAGMA user_version (an integer in the db header).
// Append new migrations at the bottom; never edit one that has shipped — the
// runner skips anything at or below the stored version. Each runs in a
// transaction, so a failed migration leaves the db at its previous version.
const migrations = [
  {
    version: 1,
    up: () => db.exec(`
CREATE TABLE IF NOT EXISTS users (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  name       TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Every user-owned table carries user_id so multi-user later is additive:
-- swap currentUserId() for the session user, add auth middleware, done.
CREATE TABLE IF NOT EXISTS books (
  id                    INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id               INTEGER NOT NULL REFERENCES users(id),
  title                 TEXT NOT NULL,
  author                TEXT,
  narrator              TEXT,
  series_name           TEXT,
  series_order          INTEGER,
  page_count            INTEGER,
  word_count            INTEGER,
  word_count_source     TEXT,
  genres                TEXT,
  cover_url             TEXT,
  published_year        INTEGER,
  audio_runtime_minutes INTEGER,
  source_provider       TEXT,
  source_id             TEXT,
  created_at            TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_books_user ON books(user_id);

-- A book is a thing; finishing it is an event. Re-reads / read-then-listened
-- are multiple events on one book, and each counts toward stats.
CREATE TABLE IF NOT EXISTS events (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id          INTEGER NOT NULL REFERENCES users(id),
  book_id          INTEGER NOT NULL REFERENCES books(id) ON DELETE CASCADE,
  format           TEXT NOT NULL CHECK (format IN ('read','listened')),
  medium           TEXT,
  status           TEXT NOT NULL DEFAULT 'finished' CHECK (status IN ('finished','dnf','reading')),
  dnf_percent      INTEGER,
  started_at       TEXT,
  finished_at      TEXT,
  finished_year    INTEGER,
  rating           TEXT CHECK (rating IN ('S','A','B','C','D')),
  narration_rating TEXT CHECK (narration_rating IN ('S','A','B','C','D')),
  notes            TEXT,
  created_at       TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_events_user_book ON events(user_id, book_id);

-- V3 feature, table ready now.
CREATE TABLE IF NOT EXISTS tbr (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id    INTEGER NOT NULL REFERENCES users(id),
  book_id    INTEGER NOT NULL REFERENCES books(id) ON DELETE CASCADE,
  source     TEXT,
  priority   INTEGER NOT NULL DEFAULT 0,
  is_next_up INTEGER NOT NULL DEFAULT 0,
  status     TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','started','done','dismissed')),
  added_at   TEXT NOT NULL DEFAULT (datetime('now'))
);
`),
  },
  {
    version: 2,
    up: () => addColumnIfMissing('books', 'hardcover_id', 'INTEGER'),
  },
  {
    version: 3,
    up: () => db.exec(`
-- Long-running ops (Kobo import with paced Hardcover matching) run in an
-- in-process worker: client POSTs a job, polls GET /api/jobs/:id.
CREATE TABLE IF NOT EXISTS jobs (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id        INTEGER NOT NULL REFERENCES users(id),
  kind           TEXT NOT NULL,
  payload        TEXT NOT NULL DEFAULT '{}',
  status         TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','running','done','error')),
  progress       INTEGER,
  progress_label TEXT,
  result         TEXT,
  error          TEXT,
  created_at     TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at     TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_jobs_user ON jobs(user_id);`),
  },
  {
    version: 4,
    up: () => db.exec(`
-- Manual series tier overrides (Phase 2 rollups): the override wins over the
-- computed average when present.
CREATE TABLE IF NOT EXISTS series_overrides (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id     INTEGER NOT NULL REFERENCES users(id),
  series_name TEXT NOT NULL,
  rating      TEXT CHECK (rating IN ('S','A','B','C','D')),
  created_at  TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (user_id, series_name)
);`),
  },
  {
    version: 5,
    up: () => {
      db.exec(`
-- Auth (Phase 3): passwords + sessions + single-use invite tokens.
ALTER TABLE users ADD COLUMN password_hash TEXT;
ALTER TABLE users ADD COLUMN is_admin INTEGER NOT NULL DEFAULT 0;
CREATE TABLE IF NOT EXISTS sessions (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);
CREATE TABLE IF NOT EXISTS invites (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  token_hash TEXT NOT NULL UNIQUE,
  created_by INTEGER NOT NULL REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  expires_at TEXT,
  used_by    INTEGER REFERENCES users(id),
  used_at    TEXT
);`);
      // The seed user owns this instance: admin, and the account that claims
      // the printed invite link on first boot after auth lands.
      db.prepare('UPDATE users SET is_admin=1 WHERE id=(SELECT MIN(id) FROM users)').run();
    },
  },
  {
    version: 6,
    up: () => db.exec(`
-- Password-reset invites: same single-use token machinery, but the link sets
-- a new password on an existing account instead of creating one.
ALTER TABLE invites ADD COLUMN resets_user INTEGER REFERENCES users(id);`),
  },
  {
    version: 7,
    up: () => db.exec(`
-- Compare view consent: opting in lets other members see your tier letters
-- (S-D) next to theirs for shared books/series. Off by default — signup
-- promises the account's data is yours alone, so comparison needs consent.
ALTER TABLE users ADD COLUMN share_compare INTEGER NOT NULL DEFAULT 0;`),
  },
  {
    version: 8,
    up: () => db.exec(`
-- Recommendations (Phase 4): one LLM generation = one batch of cards. A card
-- keeps its Hardcover anchor (null = unverified) plus the length fields
-- captured at verification, so accepting it needs no second HC lookup.
-- Acted-on rows are kept as "already suggested" context for future runs.
CREATE TABLE IF NOT EXISTS recommendations (
  id                   INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id              INTEGER NOT NULL REFERENCES users(id),
  batch_id             INTEGER NOT NULL,
  title                TEXT NOT NULL,
  author               TEXT,
  series_name          TEXT,
  hardcover_id         INTEGER,
  reasoning            TEXT,
  estimated_words      INTEGER,
  page_count           INTEGER,
  audio_runtime_minutes INTEGER,
  status               TEXT NOT NULL DEFAULT 'new' CHECK (status IN ('new','tbr','dismissed','avoided')),
  created_at           TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_recs_user ON recommendations(user_id, batch_id);

-- "Not for me" signals: fed into future digests so the LLM steers away.
CREATE TABLE IF NOT EXISTS avoid_signals (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id    INTEGER NOT NULL REFERENCES users(id),
  label      TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (user_id, label)
);`),
  },
  {
    version: 9,
    up: () => db.exec(`
-- Per-user LLM keys for recommendations: a member's own key wins over the
-- instance-wide LLM_* env fallback, so nobody depends on the admin's key.
ALTER TABLE users ADD COLUMN llm_api_key TEXT;
ALTER TABLE users ADD COLUMN llm_base_url TEXT;
ALTER TABLE users ADD COLUMN llm_model TEXT;`),
  },
  {
    version: 10,
    up: () => db.exec(`
-- Personal tags: free-form labels on books (JSON array), filterable in the
-- library. Per-user by construction — books rows are per-user.
ALTER TABLE books ADD COLUMN tags TEXT;`),
  },
  {
    version: 11,
    up: () => db.exec(`
-- Who an invite was minted for (free text, admin-entered). The recipient
-- still picks their own username; this just labels the link and feeds the
-- copy-paste invite email.
ALTER TABLE invites ADD COLUMN recipient TEXT;`),
  },
  {
    version: 12,
    up: () => db.exec(`
-- Members page: everyone's profile is browsable in this friend & family
-- instance; the flag exists so an opt-out (Account toggle) is trivial later.
ALTER TABLE users ADD COLUMN profile_public INTEGER NOT NULL DEFAULT 1;`),
  },
  {
    version: 13,
    up: () => db.exec(`
-- Per-user UI preferences as a JSON blob (namespaced: dashboard.*, compare.*).
-- Absent keys mean "show the default" — new sections appear for everyone.
ALTER TABLE users ADD COLUMN prefs TEXT;`),
  },
  {
    version: 14,
    up: () => db.exec(`
-- "On pause" shelf state: a book set aside mid-read (not DNF, not queued).
-- A per-book flag rather than an events.status — that CHECK constraint can't
-- be ALTERed, and a new status would ripple into word math + TBR sync.
ALTER TABLE books ADD COLUMN on_pause INTEGER NOT NULL DEFAULT 0;`),
  },
  {
    version: 15,
    up: () => db.exec(`
-- Device-link polling: opt-in storage of the Kobo device's own cloud
-- credentials (UserID/UserKey, extracted from the uploaded KoboReader.sqlite)
-- so the app can pull reading state from Kobo's cloud as the device. One row
-- per user — a linked device is personal.
CREATE TABLE kobo_links (
  user_id INTEGER PRIMARY KEY REFERENCES users(id),
  api_endpoint TEXT NOT NULL,
  user_key TEXT NOT NULL,
  kobo_user_id TEXT,
  last_sync_token TEXT,
  last_synced_at TEXT,
  last_error TEXT,
  created_at TEXT DEFAULT (datetime('now'))
);`),
  },
  {
    version: 16,
    up: () => db.exec(`
-- Now-reading progress: where you are in an open 'reading' event (1-99).
-- Lives on the event, not the book — re-reads have their own positions.
ALTER TABLE events ADD COLUMN percent INTEGER;`),
  },
  {
    version: 17,
    up: () => db.exec(`
-- Series journey: cached Hardcover series rosters (positions + book ids).
-- Series data is user-independent, so one global cache row per series name.
CREATE TABLE series_cache (
  series_key TEXT PRIMARY KEY,
  books TEXT NOT NULL,
  fetched_at TEXT DEFAULT (datetime('now'))
);`),
  },
  {
    version: 18,
    up: () => db.exec(`
-- Crowd-sourced mood labels ("dark", "adventurous", ...) rented from
-- Hardcover's cached_tags, same JSON-array convention as genres. Imported
-- metadata, never user tags — those live in books.tags.
ALTER TABLE books ADD COLUMN moods TEXT;`),
  },
  {
    version: 19,
    up: () => db.exec(`
-- Rec cards can now be marked "I've already read this" — a status the old
-- CHECK constraint rejected. SQLite can't ALTER a CHECK, so rebuild the
-- table (same columns) with the extended constraint.
CREATE TABLE recommendations_new (
  id                   INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id              INTEGER NOT NULL REFERENCES users(id),
  batch_id             INTEGER NOT NULL,
  title                TEXT NOT NULL,
  author               TEXT,
  series_name          TEXT,
  hardcover_id         INTEGER,
  reasoning            TEXT,
  estimated_words      INTEGER,
  page_count           INTEGER,
  audio_runtime_minutes INTEGER,
  status               TEXT NOT NULL DEFAULT 'new'
                       CHECK (status IN ('new','tbr','read','dismissed','avoided')),
  created_at           TEXT NOT NULL DEFAULT (datetime('now'))
);
INSERT INTO recommendations_new SELECT * FROM recommendations;
DROP TABLE recommendations;
ALTER TABLE recommendations_new RENAME TO recommendations;
CREATE INDEX IF NOT EXISTS idx_recs_user ON recommendations(user_id, batch_id);`),
  },
  {
    version: 20,
    up: () => db.exec(`
-- Manual ordering within a tier on the tier board: position of the book in
-- its current tier row. NULL = never hand-arranged (sorts after, by age).
ALTER TABLE books ADD COLUMN tier_order INTEGER;`),
  },
  {
    version: 21,
    up: () => db.exec(`
-- Admin panel: which device logged in (captured once at session creation)
-- and a durable login record — sessions vanish on logout, so they can't be
-- the history. login_audit self-trims to the newest 500 rows.
ALTER TABLE sessions ADD COLUMN user_agent TEXT;
CREATE TABLE login_audit (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  name TEXT,
  ip TEXT,
  ok INTEGER NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);`),
  },
  {
    version: 22,
    up: () => db.exec(`
-- Compare matching backfill: books created from rec accepts (and some
-- quick-add paths) carry the Hardcover id in source_id with source_provider
-- 'hardcover' but hardcover_id never set, so compare pairs them by the
-- fragile title+author fallback. Copy the id across; CAST is guarded to
-- numeric source_ids so junk can't land in the column.
UPDATE books SET hardcover_id = CAST(source_id AS INTEGER)
WHERE source_provider = 'hardcover' AND hardcover_id IS NULL
  AND source_id IS NOT NULL AND source_id GLOB '[0-9]*';`),
  },
  {
    version: 23,
    up: () => {
      // Work-level identity slot for compare matching: matching tries
      // work_id before hardcover_id before title+author. Hardcover's public
      // API exposes no work key today (verified against their schema Sept
      // 2026 — no `work` relation, no `work_id` on books, no `works` type),
      // so the column stays NULL unless a future source populates it.
      addColumnIfMissing('books', 'work_id', 'INTEGER');
    },
  },
  {
    version: 24,
    up: () => db.exec(`
-- Feature requests: members suggest functionality, the admin triages it in
-- the admin panel. status is the admin's ledger (open → done); done requests
-- stay visible until explicitly deleted.
CREATE TABLE IF NOT EXISTS feature_requests (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  body       TEXT NOT NULL,
  status     TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','done')),
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);`),
  },
  {
    version: 25,
    up: () => db.exec(`
-- Profile pictures: the browser square-crops and shrinks them to a 256px
-- JPEG before upload, so the blob stays tiny. Stored in the users table on
-- purpose — snapshots back them up and account deletion takes them with it.
ALTER TABLE users ADD COLUMN avatar BLOB;
ALTER TABLE users ADD COLUMN avatar_type TEXT;`),
  },
  {
    version: 26,
    up: () => db.exec(`
-- Audible and ABS collapse into one plain 'audiobook' medium — to a reader
-- they're the same thing, and imports now write it directly. Values are
-- rewritten in place; nothing else about the events changes.
UPDATE events SET medium = 'audiobook' WHERE lower(medium) IN ('audible', 'abs');`),
  },
  {
    version: 27,
    up: () => db.exec(`
-- "No Hardcover profile" flag: novellas and niche editions sometimes have no
-- Hardcover entry to match, and those books flag "needs re-pull" forever.
-- Excluded books skip every HC lookup (re-pull, bulk backfill, ABS re-match)
-- and drop out of the needs-refresh counts; a re-pull still fills their
-- missing cover/pages from Google Books as the fallback source.
ALTER TABLE books ADD COLUMN hardcover_excluded INTEGER NOT NULL DEFAULT 0;`),
  },
  {
    version: 28,
    up: () => db.exec(`
-- Per-member Audiobookshelf links: each member stores their own ABS server +
-- API token + library, and a sync folds ABS's mediaProgresses into their
-- events (open reading events with percent, finishes dated to lastUpdate).
-- The token is stored server-side only and never sent back to the client —
-- same trust model as kobo_links. One row per member.
CREATE TABLE abs_links (
  user_id INTEGER PRIMARY KEY REFERENCES users(id),
  server_url TEXT NOT NULL,
  api_token TEXT NOT NULL,
  library_id TEXT,
  abs_username TEXT,
  library_name TEXT,
  last_synced_at TEXT,
  last_error TEXT,
  created_at TEXT DEFAULT (datetime('now'))
);`),
  },
  {
    version: 29,
    // Uniform tag casing: crowd-sourced genres/moods (Hardcover, Open Library
    // subjects) and early hand-typed tags mixed "dark academia" with "Dark
    // Academia". First letter of each tag goes upper, stray padding trims,
    // in-list case duplicates collapse — writes are normalized going forward
    // (normTags), this sweeps what's already stored. A corrupt JSON cell is
    // skipped, not fatal — a wedged migration would stall every boot.
    up: () => {
      const cap = (t) => (t = String(t ?? '').trim()) ? t[0].toUpperCase() + t.slice(1) : t;
      const fix = (json) => JSON.stringify([...new Set(JSON.parse(json || '[]').map(cap).filter(Boolean))]);
      const rows = db.prepare('SELECT id, genres, moods, tags FROM books').all();
      const upd = db.prepare('UPDATE books SET genres=?, moods=?, tags=? WHERE id=?');
      for (const r of rows) {
        try {
          const g = fix(r.genres), m = fix(r.moods), t = fix(r.tags);
          if (g !== (r.genres ?? '[]') || m !== (r.moods ?? '[]') || t !== (r.tags ?? '[]')) {
            upd.run(g, m, t, r.id);
          }
        } catch { /* unparseable cell — leave it for a re-pull */ }
      }
    },
  },
  {
    version: 30,
    // Canonical genre vocabulary (server/genres-vocab.js): every stored genre
    // is re-mapped strictly — aliases resolve to the canonical name, unknowns
    // drop. Also stamps the books table for the background genre reconciler:
    // NULL means "never cross-checked against Google Books".
    up: () => {
      addColumnIfMissing('books', 'genres_synced_at', 'TEXT');
      const rows = db.prepare('SELECT id, genres FROM books').all();
      const upd = db.prepare('UPDATE books SET genres=?, genres_synced_at=NULL WHERE id=?');
      for (const r of rows) {
        try {
          const g = JSON.stringify(mapGenres(JSON.parse(r.genres || '[]')));
          if (g !== (r.genres ?? '[]')) upd.run(g, r.id);
        } catch { /* unparseable cell — leave it; a re-pull rebuilds genres */ }
      }
    },
  },
  {
    version: 31,
    // Metadata re-pull stamp: NULL means "never re-pulled". The needs-re-pull
    // flag only nags about missing metadata until a re-pull has actually been
    // attempted — books whose sources (HC + Google) simply have no lengths or
    // cover would otherwise flag forever (Road of the Patriarch, Sept 2026).
    up: () => addColumnIfMissing('books', 'metadata_refreshed_at', 'TEXT'),
  },
  {
    version: 32,
    // GET /books decorates every book with six correlated subqueries over
    // events (rating, format, status, count, last finish) — all filtering
    // events by book_id alone, which no index covered (the existing one leads
    // with user_id). Also serves /tbr and the event routes.
    up: () => db.exec('CREATE INDEX IF NOT EXISTS idx_events_book ON events(book_id)'),
  },
  {
    version: 33,
    // Schema-level identity backstop: one book row per (user, provider,
    // source_id). App-level dedupe stays (it powers the friendly existed:true
    // responses and title matching), but every import path awaits between its
    // check and its insert, so two concurrent runs could both miss and
    // double-insert — the Sept 18 "Chain-Gang All-Stars" 75-dupe class. NULL
    // source_ids (manual/demo books) are exempt: SQLite treats NULLs as
    // distinct in unique indexes.
    up: () => {
      // Insurance merge before the rule switches on: fold any existing
      // duplicate groups into their MIN(id) keeper. Events re-point BEFORE
      // the book delete — the FK cascade would otherwise destroy them. TBR
      // keeps at most one row per (user, book): the keeper's row wins, else
      // the oldest dupe's row re-points and the rest drop. Ephemeral tables
      // (recommendations etc.) may cascade-delete; they regenerate. No-op on
      // clean data (prod verified 0 groups, Sept 22 2026).
      const groups = db.prepare(`SELECT user_id, source_provider, source_id, MIN(id) AS keeper
        FROM books WHERE source_id IS NOT NULL
        GROUP BY user_id, source_provider, source_id HAVING COUNT(*) > 1`).all();
      for (const g of groups) {
        const stale = db.prepare('SELECT id FROM books WHERE user_id=? AND source_provider=? AND source_id=? AND id<>?')
          .all(g.user_id, g.source_provider, g.source_id, g.keeper).map((r) => r.id);
        const inStale = stale.map(() => '?').join(',');
        db.prepare(`UPDATE events SET book_id=? WHERE book_id IN (${inStale})`).run(g.keeper, ...stale);
        const tbrIds = db.prepare(`SELECT id FROM tbr WHERE user_id=? AND book_id IN (${inStale}) ORDER BY id`)
          .all(g.user_id, ...stale).map((r) => r.id);
        const keeperQueued = db.prepare('SELECT 1 FROM tbr WHERE user_id=? AND book_id=?')
          .get(g.user_id, g.keeper);
        if (tbrIds.length) {
          const drop = tbrIds.slice(keeperQueued ? 0 : 1);
          if (drop.length) {
            db.prepare(`DELETE FROM tbr WHERE id IN (${drop.map(() => '?').join(',')})`).run(...drop);
          }
          if (!keeperQueued) {
            db.prepare('UPDATE tbr SET book_id=? WHERE id=?').run(g.keeper, tbrIds[0]);
          }
        }
        db.prepare(`DELETE FROM books WHERE id IN (${inStale})`).run(...stale);
      }
      db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_books_identity ON books(user_id, source_provider, source_id)');
    },
  },
  {
    version: 34,
    // Storyteller Selection: one row per blind tasting flight. Passages are
    // LLM-written original prose in an author's style — never stored
    // publisher text. `authors` rides in key order (A, B, C…) and `ranking`
    // stays NULL until the member locks their blind preference order.
    up: () => {
      db.exec(`CREATE TABLE storyteller_rounds (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id INTEGER NOT NULL REFERENCES users(id),
        scene TEXT NOT NULL,
        source TEXT NOT NULL DEFAULT 'pastiche',
        authors TEXT NOT NULL,
        passages TEXT NOT NULL,
        ranking TEXT,
        model TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      )`);
      db.exec('CREATE INDEX idx_storytellers_user ON storyteller_rounds(user_id, created_at)');
    },
  },
  {
    version: 35,
    // Storyteller flights restyle a FIXED "set" passage per scene (picked
    // from passages.js at generation time); storing it per round lets the
    // ranking screen show the block every voice started from.
    up: () => addColumnIfMissing('storyteller_rounds', 'base', 'TEXT'),
  },
  {
    version: 36,
    // Authentic-flight corpus: real passages the ADMIN brings in — scanned
    // out of ebook files they own, or pasted as JSON. Instance-wide ON
    // PURPOSE (no user_id): one shared household corpus, curated by one
    // admin. Rows arrive as unclassified 'candidate's from a scan; 'kept'
    // rows are the corpus authentic flights draw from. This text lives only
    // in the instance DB — never in git, never in any export.
    up: () => {
      db.exec(`CREATE TABLE storyteller_snippets (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        scan_batch TEXT,
        author TEXT NOT NULL,
        title TEXT,
        source_year INTEGER,
        scene TEXT,
        note TEXT,
        status TEXT NOT NULL DEFAULT 'candidate' CHECK (status IN ('candidate','kept','discarded')),
        passage TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      )`);
      db.exec('CREATE INDEX idx_snippets_scene ON storyteller_snippets(scene, status, author)');
      db.exec('CREATE INDEX idx_snippets_batch ON storyteller_snippets(scan_batch)');
    },
  },
  {
    version: 37,
    // Reading streaks: a progress touch (±% buttons, progress API, and the
    // ABS sync when it moves a book's percent) stamps the day so streaks
    // count minor progress, not just new entries. created_at already covers
    // entries; both feed the day set in server/streak.js.
    up: () => addColumnIfMissing('events', 'progress_at', 'TEXT'),
  },
  {
    version: 38,
    // Cooperative job cancellation: DELETE on a RUNNING job sets this flag
    // instead of refusing; cancel-aware runners check it between rows and
    // stop cleanly (partial imports stand, the rest is skipped).
    up: () => addColumnIfMissing('jobs', 'cancel_requested', 'INTEGER DEFAULT 0'),
  },
  {
    version: 39,
    // Book chatter: one conversation per WORK (not per member's copy — rows
    // key on works.js's canonical work_key so Hardcover-linked and title-
    // matched copies share a thread), with progress-gated spoilers: a comment
    // carries the author's position (percent), and reads withhold anything
    // past the viewer's own. book_id is the copy used for card enrichment
    // (title/cover); SET NULL so deleting your copy never deletes the talk.
    // reactions is deliberately generic (kind + target): the same table will
    // carry cheers on activity-feed events next.
    up: () => {
      db.exec(`CREATE TABLE book_comments (
        id               INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id          INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        work_key         TEXT NOT NULL,
        book_id          INTEGER REFERENCES books(id) ON DELETE SET NULL,
        body             TEXT NOT NULL CHECK (length(body) <= 1000),
        progress_percent INTEGER,
        contains_spoiler INTEGER NOT NULL DEFAULT 0,
        created_at       TEXT NOT NULL DEFAULT (datetime('now'))
      )`);
      db.exec('CREATE INDEX idx_comments_work ON book_comments(work_key, id)');
      db.exec('CREATE INDEX idx_comments_user ON book_comments(user_id)');
      db.exec(`CREATE TABLE reactions (
        id         INTEGER PRIMARY KEY AUTOINCREMENT,
        kind       TEXT NOT NULL CHECK (kind IN ('comment','event')),
        target_id  INTEGER NOT NULL,
        user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        emoji      TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        UNIQUE (kind, target_id, user_id, emoji)
      )`);
      db.exec('CREATE INDEX idx_reactions_target ON reactions(kind, target_id)');
    },
  },
  {
    version: 40,
    // Hearth nudges: one inbox per member. kind says what happened (cheer on
    // a finish, comment on a work you've touched; poll/pick/readalong are
    // reserved for the club features coming next — widening a CHECK means a
    // table rebuild, so they're declared up front). actor_id is who caused
    // it (never the recipient); payload is JSON the client deep-links from
    // (book_id / work / comment_id / event_id / title). seen_at is set by
    // the bell; the cleanup tick drops seen rows after 30 days.
    up: () => {
      db.exec(`CREATE TABLE notifications (
        id         INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        kind       TEXT NOT NULL CHECK (kind IN ('cheer','comment','poll','pick','readalong','challenge')),
        actor_id   INTEGER REFERENCES users(id) ON DELETE CASCADE,
        payload    TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        seen_at    TEXT
      )`);
      db.exec('CREATE INDEX idx_notifications_user ON notifications(user_id, id)');
    },
  },
  {
    version: 41,
    // Circle finish nudges need a 'finish' kind — and SQLite can't widen a
    // CHECK in place, so the table rebuilds: new shape, copy every row,
    // drop, rename. Same columns, one more legal kind.
    up: () => {
      db.exec(`CREATE TABLE notifications_new (
        id         INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        kind       TEXT NOT NULL CHECK (kind IN ('cheer','comment','finish','poll','pick','readalong','challenge')),
        actor_id   INTEGER REFERENCES users(id) ON DELETE CASCADE,
        payload    TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        seen_at    TEXT
      )`);
      db.exec(`INSERT INTO notifications_new (id, user_id, kind, actor_id, payload, created_at, seen_at)
        SELECT id, user_id, kind, actor_id, payload, created_at, seen_at FROM notifications`);
      db.exec('DROP TABLE notifications');
      db.exec('ALTER TABLE notifications_new RENAME TO notifications');
      db.exec('CREATE INDEX idx_notifications_user ON notifications(user_id, id)');
    },
  },
  {
    version: 42,
    // Club polls & the Hearth pick. A poll is book-only on purpose: every
    // option is stamped server-side from a real member's copy (work_key via
    // works.js), so a winner can always be copied onto a shelf. One vote per
    // member (UNIQUE) — a revote updates the row. Closing (manual or by
    // deadline) promotes the top option to club_picks — the dashboard's pick
    // banner — and pick_participants tracks the "I'm in" joins (each
    // participant's own copy; SET NULL so deleting it never un-joins them).
    // target_finish is pre-laid for the readalong step (a pick becomes a
    // paced buddy read) so widening the table won't need a migration then.
    up: () => {
      db.exec(`CREATE TABLE polls (
        id         INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        question   TEXT NOT NULL DEFAULT 'What should the club read next?'
                   CHECK (length(question) <= 200),
        status     TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','closed')),
        closes_at  TEXT,
        closed_at  TEXT,
        closed_by  INTEGER REFERENCES users(id) ON DELETE SET NULL,
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      )`);
      db.exec('CREATE INDEX idx_polls_status ON polls(status, id)');
      db.exec(`CREATE TABLE poll_options (
        id           INTEGER PRIMARY KEY AUTOINCREMENT,
        poll_id      INTEGER NOT NULL REFERENCES polls(id) ON DELETE CASCADE,
        work_key     TEXT NOT NULL,
        book_id      INTEGER REFERENCES books(id) ON DELETE SET NULL,
        title        TEXT NOT NULL,
        author       TEXT,
        cover_url    TEXT,
        hardcover_id INTEGER,
        proposed_by  INTEGER REFERENCES users(id) ON DELETE SET NULL,
        position     INTEGER NOT NULL DEFAULT 0
      )`);
      db.exec('CREATE INDEX idx_poll_options_poll ON poll_options(poll_id, position)');
      db.exec(`CREATE TABLE poll_votes (
        id         INTEGER PRIMARY KEY AUTOINCREMENT,
        poll_id    INTEGER NOT NULL REFERENCES polls(id) ON DELETE CASCADE,
        option_id  INTEGER NOT NULL REFERENCES poll_options(id) ON DELETE CASCADE,
        user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        UNIQUE (poll_id, user_id)
      )`);
      db.exec(`CREATE TABLE club_picks (
        id            INTEGER PRIMARY KEY AUTOINCREMENT,
        poll_id       INTEGER NOT NULL UNIQUE REFERENCES polls(id) ON DELETE CASCADE,
        option_id     INTEGER REFERENCES poll_options(id) ON DELETE SET NULL,
        work_key      TEXT NOT NULL,
        book_id       INTEGER REFERENCES books(id) ON DELETE SET NULL,
        title         TEXT NOT NULL,
        author        TEXT,
        cover_url     TEXT,
        hardcover_id  INTEGER,
        created_by    INTEGER REFERENCES users(id) ON DELETE SET NULL,
        target_finish TEXT,
        created_at    TEXT NOT NULL DEFAULT (datetime('now'))
      )`);
      db.exec(`CREATE TABLE pick_participants (
        id        INTEGER PRIMARY KEY AUTOINCREMENT,
        pick_id   INTEGER NOT NULL REFERENCES club_picks(id) ON DELETE CASCADE,
        user_id   INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        book_id   INTEGER REFERENCES books(id) ON DELETE SET NULL,
        joined_at TEXT NOT NULL DEFAULT (datetime('now')),
        UNIQUE (pick_id, user_id)
      )`);
      db.exec('CREATE INDEX idx_pick_participants_pick ON pick_participants(pick_id)');
    },
  },
  {
    version: 43,
    // Readalongs (step 4): the pick's pace window. target_finish landed with
    // migration 42; the window also needs its START — the moment pacing
    // began — so the expected-percent line doesn't silently re-anchor when
    // the target moves. An active readalong is simply target_finish set.
    up: () => addColumnIfMissing('club_picks', 'readalong_started_at', 'TEXT'),
  },
  {
    version: 44,
    // Kobo id translation. The cloud keys reading-state sync events by the
    // entitlement id (BookEntitlement.Id / ReadingState.EntitlementId), while
    // the device — and our books.source_id for kobo rows — key on the
    // revision id (BookEntitlement.RevisionId, the device ContentID
    // namespace). Full sync triples carry both, so every triple upserts the
    // pair here; state-only deltas then resolve to books through the map.
    up: () => db.exec(`CREATE TABLE IF NOT EXISTS kobo_ent_map (
      user_id         INTEGER NOT NULL REFERENCES users(id),
      entitlement_id  TEXT NOT NULL,
      revision_id     TEXT NOT NULL,
      PRIMARY KEY (user_id, entitlement_id)
    )`),
  },
  {
    version: 45,
    // Stock avatars: everyone wears one of the five hearth/book icons from
    // public/avatars unless they upload their own photo. avatar_stock holds
    // an explicit pick; NULL means auto-assigned by user id (id mod the set),
    // which covers every existing member and every new account with no
    // signup-path changes. Custom bytes in users.avatar still win.
    up: () => db.exec(`ALTER TABLE users ADD COLUMN avatar_stock TEXT`),
  },
  {
    version: 46,
    // The kobo id map also remembers what each entitlement is CALLED: a
    // ChangedReadingState delta carries no title at all, so a finish arriving
    // only as a delta for a book the shelf never adopted was unresolvable —
    // dropped as unknown_state forever (a real lost finish, Oct 2026). With
    // the triple's title/author stored at map time, the state-only path can
    // adopt the book through the same conservative gate as triples.
    up: () => {
      db.exec(`ALTER TABLE kobo_ent_map ADD COLUMN title TEXT`);
      db.exec(`ALTER TABLE kobo_ent_map ADD COLUMN author TEXT`);
    },
  },
  {
    version: 47,
    // Locked-out device pairing ("approve this sign-in"): a signed-out device
    // that forgot its password asks a signed-in device of the same member (or
    // the admin) to vouch for it. The requester holds the token and shows the
    // code; on approval the row stores a one-time password-reset token (the
    // SAME invites-table reset the admin dropdown mints) which the requester
    // collects exactly once. No session ever crosses devices — the password
    // is set anew. Requests live 10 minutes; the nightly janitor sweeps them.
    up: () => db.exec(`CREATE TABLE IF NOT EXISTS pairings (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      token TEXT NOT NULL UNIQUE,
      code TEXT NOT NULL,
      user_id INTEGER REFERENCES users(id),
      ua TEXT,
      req_ip TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      decision TEXT CHECK (decision IN ('approved', 'denied')),
      decided_by INTEGER REFERENCES users(id),
      reset_token TEXT
    )`),
  },
  {
    version: 48,
    // Consecutive runs that ended with unresolved reading-state deltas
    // (unknown_state > 0) hold the sync token instead of advancing past
    // them — Kobo then re-sends the same window next run and a fix that
    // lands in between (or a book matched later) self-heals, instead of
    // the delta being lost forever (the Writers-and-Lovers failure, Oct
    // 2026: job 565 advanced past it). Three strikes and the token
    // advances anyway, so a permanently unresolvable event (a book the
    // member deleted server-side) can't loop the full pull forever.
    up: () => addColumnIfMissing('kobo_links', 'sync_holds', 'INTEGER NOT NULL DEFAULT 0'),
  },
  {
    version: 49,
    // Bell rows can be dismissed on purpose (the ✕ / Clear all) — distinct
    // from seen_at (read): dismissed rows leave the list and the badge at
    // once and are swept by the janitor a day later.
    up: () => addColumnIfMissing('notifications', 'dismissed_at', 'TEXT'),
  },
  {
    version: 50,
    // Negative cache for import-time Hardcover lookups: title+author pairs HC
    // already had no answer for skip re-asking (and re-burning the 5,000/day
    // Free-tier cap) for 14 days. A later match clears the row. Positive
    // reuse needs no table — the books table itself is the pool (any row
    // with a hardcover_id carries the objective layer).
    up: () => db.exec(`CREATE TABLE IF NOT EXISTS hc_misses (
      key TEXT PRIMARY KEY,
      checked_at TEXT NOT NULL DEFAULT (datetime('now'))
    )`),
  },
  {
    version: 51,
    // Admin broadcasts need a 'broadcast' kind — SQLite can't widen a CHECK
    // in place, so the table rebuilds exactly as migration 41 did for
    // 'finish': new shape (one more legal kind), copy every row including
    // m49's dismissed_at, drop, rename, re-index.
    up: () => {
      db.exec(`CREATE TABLE notifications_new (
        id         INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        kind       TEXT NOT NULL CHECK (kind IN ('cheer','comment','finish','poll','pick','readalong','challenge','broadcast')),
        actor_id   INTEGER REFERENCES users(id) ON DELETE CASCADE,
        payload    TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        seen_at    TEXT,
        dismissed_at TEXT
      )`);
      db.exec(`INSERT INTO notifications_new (id, user_id, kind, actor_id, payload, created_at, seen_at, dismissed_at)
        SELECT id, user_id, kind, actor_id, payload, created_at, seen_at, dismissed_at FROM notifications`);
      db.exec('DROP TABLE notifications');
      db.exec('ALTER TABLE notifications_new RENAME TO notifications');
      db.exec('CREATE INDEX idx_notifications_user ON notifications(user_id, id)');
    },
  },
  {
    version: 52,
    // Notes go public by default — imported StoryGraph reviews (and any
    // hand-written note) are household reading, not secrets. private=1
    // opts a single entry out; the default 0 makes every existing note
    // visible retroactively, which is the deliberate choice.
    up: () => addColumnIfMissing('events', 'private', 'INTEGER NOT NULL DEFAULT 0'),
  },
  {
    version: 53,
    // Streak durability. events.progress_at holds only the LATEST touch,
    // so reading the same book two days running overwrote yesterday's
    // stamp — the streak day-set, rebuilt from current row state, lost the
    // day and the streak reset (Oct 12: a daily two-book reader showed 🔥1).
    // reading_days records each household-calendar day the member touched
    // progress, INSERT OR IGNORE at every stamp site; streak.js unions it
    // with events.created_at (immutable — never lossy). The backfill
    // preserves every day still visible in progress_at; days overwritten
    // before this migration are unrecoverable and start fresh.
    up: () => {
      db.exec(`CREATE TABLE IF NOT EXISTS reading_days (
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        day TEXT NOT NULL,
        PRIMARY KEY (user_id, day)
      )`);
      const dayKey = new Intl.DateTimeFormat('en-CA', { timeZone: config.tz });
      const toDay = (ts) => dayKey.format(new Date(String(ts).replace(' ', 'T') + 'Z'));
      const ins = db.prepare('INSERT OR IGNORE INTO reading_days (user_id, day) VALUES (?, ?)');
      for (const r of db.prepare("SELECT DISTINCT user_id, progress_at AS ts FROM events WHERE progress_at IS NOT NULL").all()) {
        ins.run(r.user_id, toDay(r.ts));
      }
    },
  },
  {
    version: 54,
    // TBR bumps: a household member's 👍 on someone else's queued book —
    // "read this next" as a vote. Keyed (owner, book, bumper) rather than the
    // tbr row itself, so a bump survives the queue's done → re-queued cycle
    // (the encouragement stands; notify()'s 24h dedupe keeps re-queues from
    // re-ringing the bell). Rows on books that leave the queue stop
    // displaying on their own — no cleanup pass needed. The bell needs a
    // 'bump' kind, and SQLite can't widen a CHECK in place, so notifications
    // rebuilds exactly as m41/m51 did: new shape, copy every row, drop,
    // rename, re-index.
    up: () => {
      db.exec(`CREATE TABLE tbr_bumps (
        id         INTEGER PRIMARY KEY AUTOINCREMENT,
        owner_id   INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        book_id    INTEGER NOT NULL REFERENCES books(id) ON DELETE CASCADE,
        user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        UNIQUE (owner_id, book_id, user_id)
      )`);
      db.exec('CREATE INDEX idx_tbr_bumps_queue ON tbr_bumps(owner_id, book_id)');
      db.exec(`CREATE TABLE notifications_new (
        id         INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        kind       TEXT NOT NULL CHECK (kind IN ('cheer','comment','finish','poll','pick','readalong','challenge','broadcast','bump')),
        actor_id   INTEGER REFERENCES users(id) ON DELETE CASCADE,
        payload    TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        seen_at    TEXT,
        dismissed_at TEXT
      )`);
      db.exec(`INSERT INTO notifications_new (id, user_id, kind, actor_id, payload, created_at, seen_at, dismissed_at)
        SELECT id, user_id, kind, actor_id, payload, created_at, seen_at, dismissed_at FROM notifications`);
      db.exec('DROP TABLE notifications');
      db.exec('ALTER TABLE notifications_new RENAME TO notifications');
      db.exec('CREATE INDEX idx_notifications_user ON notifications(user_id, id)');
    },
  },
  {
    version: 55,
    // Chatter @-tags: a member picked from the composer's @ list. Mentions
    // live in their own table rather than a body column so they survive
    // name changes and never rely on parsing prose — the client sends the
    // picked user ids with the post; the body keeps its plain "@Name" text
    // as display sugar. acked_at is the "they've seen it" stamp, set the
    // moment a thread load actually shows the tagged member the comment
    // (a spoiler-gated tag waits its turn) — that's what unpins the row
    // from the top of their hearth chatter card. The bell needs a
    // 'mention' kind, and SQLite can't widen a CHECK in place, so
    // notifications rebuilds exactly as m41/m51/m54 did.
    up: () => {
      db.exec(`CREATE TABLE comment_mentions (
        id         INTEGER PRIMARY KEY AUTOINCREMENT,
        comment_id INTEGER NOT NULL REFERENCES book_comments(id) ON DELETE CASCADE,
        user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        acked_at   TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        UNIQUE (comment_id, user_id)
      )`);
      db.exec('CREATE INDEX idx_mentions_of ON comment_mentions(user_id, acked_at)');
      db.exec(`CREATE TABLE notifications_new (
        id         INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        kind       TEXT NOT NULL CHECK (kind IN ('cheer','comment','finish','poll','pick','readalong','challenge','broadcast','bump','mention')),
        actor_id   INTEGER REFERENCES users(id) ON DELETE CASCADE,
        payload    TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        seen_at    TEXT,
        dismissed_at TEXT
      )`);
      db.exec(`INSERT INTO notifications_new (id, user_id, kind, actor_id, payload, created_at, seen_at, dismissed_at)
        SELECT id, user_id, kind, actor_id, payload, created_at, seen_at, dismissed_at FROM notifications`);
      db.exec('DROP TABLE notifications');
      db.exec('ALTER TABLE notifications_new RENAME TO notifications');
      db.exec('CREATE INDEX idx_notifications_user ON notifications(user_id, id)');
    },
  },
  {
    version: 56,
    // Manual cover picks: the book panel's 🖼 Different cover lets a member
    // choose what a book's cover IS — from Hardcover's editions, Audible,
    // Google Books, Open Library, a pasted https URL, or an upload — and the
    // server stores the bytes locally (data/covers/manual-<bookId>.<ext>, the
    // same scheme ABS-sync covers already use) with cover_url pointing at it.
    // The flag marks that choice as deliberate: flag-scoped skip, the same
    // model as hardcover_excluded (m27) — a metadata re-pull must never
    // overwrite it, even the explicit single-book one whose whole job is
    // replacing data. Unlock + re-pull is the way back to Hardcover's pick.
    up: () => addColumnIfMissing('books', 'cover_locked', 'INTEGER NOT NULL DEFAULT 0'),
  },
  {
    version: 57,
    // ABS sync tombstones. Deleting a book that came from Audiobookshelf
    // used to be undone by the next sync: ABS still reports the item's
    // progress, and the sync re-adds (and re-logs) whatever it can't find
    // here. A row in abs_ignored is the deliberate "leave this one out" —
    // written when an ABS-sourced book is deleted, checked before the sync
    // adds anything. Removing the row (Account → Audiobookshelf) lets the
    // next sync bring the book back.
    up: () => db.exec(`
CREATE TABLE IF NOT EXISTS abs_ignored (
  user_id    INTEGER NOT NULL REFERENCES users(id),
  item_id    TEXT NOT NULL,
  title      TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (user_id, item_id)
);`),
  },
  {
    version: 58,
    // Real username uniqueness. users.name never had a UNIQUE constraint —
    // the "that name is taken" branches in the auth routes were dead code,
    // and login resolves names case-insensitively (lower(name)=lower(?)),
    // so a second same-name (or case-variant) account signed up fine but
    // could never log in again: the lookup finds the first row and the
    // password check runs against it. This index makes the DB enforce
    // exactly what login already assumes. A case-only self-rename stays
    // legal — the indexed lower() value is unchanged, so no self-collision.
    up: () => {
      const dups = db.prepare(`
        SELECT lower(name) AS lname, group_concat(name, ' / ') AS names
        FROM users GROUP BY lower(name) HAVING count(*) > 1`).all();
      if (dups.length) {
        // Loud on purpose: silently renaming someone's login is worse than
        // a boot that says exactly what to fix. Rename one of each pair,
        // reboot — the migration then applies.
        throw new Error('duplicate usernames block migration 58 — rename one of each pair first: '
          + dups.map((d) => `${d.names} (${d.lname})`).join('; '));
      }
      db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_users_name_ci ON users(lower(name))');
    },
  },
  {
    version: 59,
    // Multi-use invites. max_uses NULL = the original single-use invite
    // (used_by records its one claimant); max_uses = N ≥ 2 = a community
    // link — live while use_count < max_uses, each accept bumping the count.
    // used_by stays NULL on those: it means "the one user", which a shared
    // link doesn't have.
    up: () => {
      addColumnIfMissing('invites', 'max_uses', 'INTEGER');
      addColumnIfMissing('invites', 'use_count', 'INTEGER NOT NULL DEFAULT 0');
    },
  },
  {
    version: 60,
    // KOReader progress sync — the receiving half of the kosync protocol.
    // Members point KOReader's progress-sync plugin at this server and the
    // device pushes positions; there is no poller. Two tables: the per-member
    // credential (key_hash = md5 of a generated token — KOReader md5s the
    // password before sending, so only the hash is ever stored), and one row
    // per synced document: the position (serves the protocol's GET for the
    // member's other devices) plus the mapping to a shelf book (book_id NULL
    // = pending, awaiting manual mapping on the Account page — the document
    // digest is irreversible, so nothing can be matched without metadata).
    // Deleting a book returns its documents to pending, re-mappable.
    up: () => db.exec(`
CREATE TABLE IF NOT EXISTS kosync_links (
  user_id      INTEGER PRIMARY KEY REFERENCES users(id),
  key_hash     TEXT NOT NULL,
  created_at   TEXT NOT NULL DEFAULT (datetime('now')),
  last_push_at TEXT
);
CREATE TABLE IF NOT EXISTS kosync_docs (
  user_id        INTEGER NOT NULL REFERENCES users(id),
  document       TEXT NOT NULL,
  book_id        INTEGER REFERENCES books(id) ON DELETE SET NULL,
  title_hint     TEXT,
  author_hint    TEXT,
  last_percentage REAL,
  last_progress    TEXT,
  device         TEXT,
  updated_at     TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (user_id, document)
);`),
  },
  {
    version: 61,
    // Read-only BookBridge SQLite sync — lets members pull unaligned ebook
    // progress (KOReader, CrossPoint, etc.) stored in BookBridge's database
    // without modifying device sync settings or duplicating aligned combos.
    up: () => db.exec(`
CREATE TABLE IF NOT EXISTS bookbridge_links (
  user_id             INTEGER PRIMARY KEY REFERENCES users(id),
  bookbridge_user_id  INTEGER,
  bookbridge_username TEXT NOT NULL,
  include_aligned     INTEGER NOT NULL DEFAULT 0,
  last_synced_at      TEXT,
  last_error          TEXT,
  created_at          TEXT NOT NULL DEFAULT (datetime('now'))
);`),
  },
  {
    version: 62,
    // Exact current page for physical/ebook readers using Pages progress mode:
    // prevents rounding drift on long books while events.percent stays the
    // universal percentage for all social/progress surfaces.
    up: () => addColumnIfMissing('events', 'current_page', 'INTEGER'),
  },
  {
    version: 63,
    // Per-member BookOrbit reading-progress links (URL + read-only API key).
    up: () => db.exec(`
CREATE TABLE IF NOT EXISTS bookorbit_links (
  user_id            INTEGER PRIMARY KEY REFERENCES users(id),
  server_url         TEXT NOT NULL,
  api_key            TEXT NOT NULL,
  bookorbit_username TEXT,
  last_synced_at     TEXT,
  last_error         TEXT,
  created_at         TEXT NOT NULL DEFAULT (datetime('now'))
);`),
  },
  {
    version: 64,
    // Persistent provider metadata cache (Hardcover, Google Books, Audible/Audnexus).
    up: () => db.exec(`
CREATE TABLE IF NOT EXISTS metadata_cache (
  cache_key  TEXT PRIMARY KEY,
  provider   TEXT NOT NULL,
  payload    TEXT NOT NULL,
  fetched_at TEXT NOT NULL DEFAULT (datetime('now')),
  expires_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_metadata_cache_expires ON metadata_cache(expires_at);`),
  },
  {
    version: 65,
    // Structured multi-author list (JSON array of strings, matching genres/moods/tags).
    // `books.author` remains the synced comma-joined display string for cards/exports.
    up: () => {
      addColumnIfMissing('books', 'authors', 'TEXT');
      const rows = db.prepare('SELECT id, author FROM books WHERE authors IS NULL').all();
      const upd = db.prepare('UPDATE books SET authors=? WHERE id=?');
      for (const r of rows) {
        upd.run(JSON.stringify(splitAuthorString(r.author)), r.id);
      }
    },
  },
  {
    version: 66,
    // Year-scoped personal goals (volume with optional half/quarter checkpoints,
    // library series goals, and custom checklist goals). Migrates existing
    // users.prefs.goals into the current year so nothing is lost.
    up: () => {
      db.exec(`
CREATE TABLE IF NOT EXISTS goals (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id      INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  year         INTEGER NOT NULL,
  kind         TEXT NOT NULL CHECK (kind IN ('volume','series','custom')),
  metric       TEXT,
  target       INTEGER,
  breakdown    TEXT NOT NULL DEFAULT 'none' CHECK (breakdown IN ('none','half','quarter')),
  series_name  TEXT,
  label        TEXT,
  completed    INTEGER NOT NULL DEFAULT 0,
  completed_at TEXT,
  sort_order   INTEGER NOT NULL DEFAULT 0,
  created_at   TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_goals_user_year ON goals(user_id, year);`);
      const curYear = new Date().getFullYear();
      const users = db.prepare('SELECT id, prefs FROM users WHERE prefs IS NOT NULL').all();
      const ins = db.prepare(`INSERT INTO goals (user_id, year, kind, metric, target, breakdown)
        VALUES (?, ?, 'volume', ?, ?, 'none')`);
      for (const u of users) {
        let prefs = {};
        try { prefs = JSON.parse(u.prefs || '{}'); } catch { continue; }
        const g = prefs.goals;
        if (!g || typeof g !== 'object') continue;
        for (const metric of ['books', 'words', 'pages', 'hours']) {
          const t = Math.round(Number(g[metric]) || 0);
          if (t > 0) ins.run(u.id, curYear, metric, t);
        }
      }
    },
  },
  {
    version: 67,
    // Opt-in hybrid format flag for Pages (include audiobooks) and Hours (include reading).
    up: () => addColumnIfMissing('goals', 'include_all_formats', 'INTEGER NOT NULL DEFAULT 0'),
  },
  {
    version: 68,
    // Multi-series membership (JSON array of { name, order }). `books.series_name`
    // and `books.series_order` stay synced to index 0 (primary series).
    up: () => {
      addColumnIfMissing('books', 'series', 'TEXT');
      const rows = db.prepare('SELECT id, series_name, series_order FROM books WHERE series IS NULL').all();
      const upd = db.prepare('UPDATE books SET series=? WHERE id=?');
      for (const r of rows) {
        const name = r.series_name?.trim();
        const val = name ? JSON.stringify([{ name, order: r.series_order ?? null }]) : '[]';
        upd.run(val, r.id);
      }
    },
  },
  {
    version: 69,
    // Per-user series total-book overrides (editable inline in the book modal,
    // respected by Series Journey and Goals alongside Hardcover's series_cache).
    up: () => addColumnIfMissing('series_overrides', 'total_books', 'INTEGER'),
  },
  {
    version: 70,
    // Audit Round 3: hot-path indexes (tbr, events, books.hardcover_id,
    // notifications, jobs) + separate last_attempt_at on sync links so failed
    // first syncs throttle retries without stamping last_synced_at.
    up: () => {
      db.exec(`
CREATE INDEX IF NOT EXISTS idx_tbr_book_status ON tbr(book_id, status);
CREATE INDEX IF NOT EXISTS idx_tbr_user_status ON tbr(user_id, status);
CREATE INDEX IF NOT EXISTS idx_events_status_finished ON events(status, finished_at, finished_year);
CREATE INDEX IF NOT EXISTS idx_events_status_created ON events(status, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_events_user_status ON events(user_id, status);
CREATE INDEX IF NOT EXISTS idx_books_hc ON books(hardcover_id) WHERE hardcover_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_books_title_ci ON books(lower(title));
CREATE INDEX IF NOT EXISTS idx_notifications_live ON notifications(user_id, id DESC) WHERE dismissed_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_notifications_dedupe ON notifications(user_id, kind, created_at);
CREATE INDEX IF NOT EXISTS idx_jobs_status ON jobs(status, id);`);
      addColumnIfMissing('abs_links', 'last_attempt_at', 'TEXT');
      addColumnIfMissing('bookbridge_links', 'last_attempt_at', 'TEXT');
      addColumnIfMissing('bookorbit_links', 'last_attempt_at', 'TEXT');
      addColumnIfMissing('kobo_links', 'last_attempt_at', 'TEXT');
    },
  },
  {
    version: 71,
    // Per-field metadata locks (`locked_fields` JSON array synced with
    // `cover_locked`) plus canonical external identifiers (`isbn13`, `asin`)
    // for deterministic cross-provider matching and Audnexus ASIN shortcuts.
    up: () => {
      addColumnIfMissing('books', 'locked_fields', 'TEXT');
      addColumnIfMissing('books', 'isbn13', 'TEXT');
      addColumnIfMissing('books', 'asin', 'TEXT');
      db.exec(`UPDATE books SET locked_fields = '["cover"]' WHERE cover_locked = 1 AND locked_fields IS NULL`);
      db.exec(`
CREATE INDEX IF NOT EXISTS idx_books_isbn13 ON books(user_id, isbn13);
CREATE INDEX IF NOT EXISTS idx_books_asin ON books(user_id, asin);`);
    },
  },
  {
    version: 72,
    // Mark events created by bulk/file imports (`is_imported = 1`) so the
    // Reading Calendar excludes initial library imports while still showing
    // live-tracked reads and future re-reads of imported books.
    up: () => {
      addColumnIfMissing('events', 'is_imported', 'INTEGER NOT NULL DEFAULT 0');
      // Backfill existing bulk-imported events:
      // 1) Events with no start date created within 10 minutes of a book's
      //    file-import creation (goodreads, storygraph, libby, audible, kobo).
      db.exec(`
UPDATE events SET is_imported = 1
WHERE started_at IS NULL
  AND EXISTS (
    SELECT 1 FROM books b
    WHERE b.id = events.book_id
      AND b.source_provider IN ('goodreads', 'storygraph', 'libby', 'audible', 'kobo')
      AND abs(strftime('%s', events.created_at) - strftime('%s', b.created_at)) <= 600
  )`);
      // 2) Any batch of >= 3 events with no start date created by the same user
      //    within the same 10-minute bucket (catches bulk imports onto existing
      //    shelf books as well).
      db.exec(`
UPDATE events SET is_imported = 1
WHERE started_at IS NULL
  AND (user_id || '|' || substr(created_at, 1, 15)) IN (
    SELECT user_id || '|' || substr(created_at, 1, 15)
    FROM events
    WHERE started_at IS NULL
    GROUP BY user_id, substr(created_at, 1, 15)
    HAVING COUNT(*) >= 3
  )`);
    },
  },
  {
    version: 73,
    // Track pause/resume date intervals on reading events as a JSON array of
    // { paused_at, resumed_at } so the Reading Calendar renders distinct active
    // segments with gaps for paused periods instead of one continuous bar.
    up: () => addColumnIfMissing('events', 'pause_intervals', 'TEXT'),
  },
  {
    version: 74,
    // Low-confidence ABS sync confirmation queue (abs_pending) and explicit
    // many-to-one ABS item → shelf book mappings (abs_item_links). Unmatched
    // ABS items park in abs_pending instead of auto-creating duplicates or
    // firing Discord announcements until the member adds, links, or ignores them.
    up: () => db.exec(`
CREATE TABLE IF NOT EXISTS abs_pending (
  user_id        INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  item_id        TEXT NOT NULL,
  title          TEXT NOT NULL,
  author         TEXT,
  narrator       TEXT,
  series_name    TEXT,
  runtime        INTEGER,
  progress       REAL NOT NULL DEFAULT 0,
  is_finished    INTEGER NOT NULL DEFAULT 0,
  last_update_ms INTEGER,
  reason         TEXT,
  created_at     TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at     TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (user_id, item_id)
);
CREATE TABLE IF NOT EXISTS abs_item_links (
  user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  item_id    TEXT NOT NULL,
  book_id    INTEGER NOT NULL REFERENCES books(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (user_id, item_id)
);
CREATE TABLE notifications_new (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id      INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind         TEXT NOT NULL CHECK (kind IN ('cheer','comment','finish','poll','pick','readalong','challenge','broadcast','bump','mention','abs_pending')),
  actor_id     INTEGER REFERENCES users(id) ON DELETE CASCADE,
  payload      TEXT NOT NULL DEFAULT '{}',
  created_at   TEXT NOT NULL DEFAULT (datetime('now')),
  seen_at      TEXT,
  dismissed_at TEXT
);
INSERT INTO notifications_new (id, user_id, kind, actor_id, payload, created_at, seen_at, dismissed_at)
  SELECT id, user_id, kind, actor_id, payload, created_at, seen_at, dismissed_at FROM notifications;
DROP TABLE notifications;
ALTER TABLE notifications_new RENAME TO notifications;
CREATE INDEX idx_notifications_user ON notifications(user_id, id);
CREATE INDEX idx_notifications_live ON notifications(user_id, id DESC) WHERE dismissed_at IS NULL;
CREATE INDEX idx_notifications_dedupe ON notifications(user_id, kind, created_at);`),
  },
  {
    version: 75,
    // Append-only admin diagnostic activity log (auto-pruned at 60 days by
    // cleanup.js): captures Discord flushes, non-noop sync runs, job errors,
    // library/event mutations, pending resolutions, and auth events so an admin
    // can trace reported issues without SSHing into SQLite.
    up: () => db.exec(`
CREATE TABLE IF NOT EXISTS activity_log (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id    INTEGER REFERENCES users(id) ON DELETE SET NULL,
  category   TEXT NOT NULL,
  action     TEXT NOT NULL,
  summary    TEXT NOT NULL,
  detail     TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_activity_created ON activity_log(created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_activity_user ON activity_log(user_id, id DESC);
CREATE INDEX IF NOT EXISTS idx_activity_cat ON activity_log(category, id DESC);`),
  },
  {
    version: 76,
    // Instance-wide admin-configurable settings (e.g. Hardcover pre-reset
    // catch-up toggle, reserve, and last-run watermark). Key-value JSON so
    // future admin toggles need no further schema bumps.
    up: () => db.exec(`
CREATE TABLE IF NOT EXISTS app_settings (
  key        TEXT PRIMARY KEY,
  value      TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);`),
  },
  {
    version: 77,
    // Track when free_gap_fill last checked a book so repeated batches advance
    // through the queue (30-day cooldown) instead of stalling on the same rows.
    up: () => addColumnIfMissing('books', 'free_gap_filled_at', 'TEXT'),
  },
];

let txSeq = 0;
// Nestable SQLite transaction helper via SAVEPOINT so multi-statement writes
// stay atomic even when called inside an outer transaction.
export function withTx(fn) {
  const sp = `sp_${++txSeq}`;
  db.exec(`SAVEPOINT ${sp}`);
  try {
    const out = fn();
    db.exec(`RELEASE SAVEPOINT ${sp}`);
    return out;
  } catch (err) {
    try { db.exec(`ROLLBACK TO SAVEPOINT ${sp}`); } catch {}
    try { db.exec(`RELEASE SAVEPOINT ${sp}`); } catch {}
    throw err;
  }
}

function addColumnIfMissing(table, column, decl) {
  const names = db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name);
  if (!names.includes(column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${decl}`);
}

for (const m of migrations) {
  if (m.version <= db.prepare('PRAGMA user_version').get().user_version) continue;
  db.exec('BEGIN');
  try {
    m.up();
    db.exec(`PRAGMA user_version = ${m.version}`);
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

const seeded = db.prepare('SELECT id FROM users ORDER BY id LIMIT 1').get();
// Seed user gets share_compare like every other new account (signups set it
// explicitly; the column default stays 0 for migration-era rows).
if (!seeded) db.prepare('INSERT INTO users (name, share_compare) VALUES (?, 1)').run(config.defaultUserName);

// Fresh databases: migration 5's promote-first-user ran before any user
// existed, so guarantee an admin here — the first-boot claim-link flow in
// index.js depends on one existing.
if (!db.prepare('SELECT id FROM users WHERE is_admin=1 LIMIT 1').get()) {
  db.prepare('UPDATE users SET is_admin=1 WHERE id=(SELECT MIN(id) FROM users)').run();
}

// Multi-user now: the auth middleware runs each request as its session user
// (see request-context.js). CLI scripts and job runners run outside a request
// and either pass user ids explicitly or fall back to the seed user.
export function currentUserId() {
  return getRequestUserId()
    ?? db.prepare('SELECT id FROM users ORDER BY id LIMIT 1').get()?.id;
}
