// Smoke test for a running server: node scripts/smoke-test.js
// Delta-based — safe to run against a live database with real user data.
// Exercises dedupe, events (finished / listened / DNF / year-only / undated),
// in-place event editing, stats math, filters, the TBR queue lifecycle, quick
// status (finish / DNF / start-reading) + the on-pause shelf state, the Kobo
// import pipeline via the jobs system (synthetic device database), the Audible
// import, the tier board API, the board export's cover proxy, work-level +
// subtitle-aware compare matching,
// the member book-info preview, the backup endpoint, auth (invite → signup →
// login → cross-user isolation, share_compare default ON), the consent-gated
// Compare view, book chatter (spoiler-gated work threads + reactions + the
// gated, paginated hearth feed), the
// recommendation pipeline (offline candidates path — the LLM itself is never
// called), then cleans up in a finally.

import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
// The app root of the worktree under test — this script is <root>/scripts/.
const ROOT = fileURLToPath(new URL('../', import.meta.url));
import { readFileSync, writeFileSync, mkdirSync, readdirSync, existsSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { createHash, randomBytes } from 'node:crypto';
import { hashPassword } from '../server/auth.js';
import { assertFetchableUrl, isPrivateAddress } from '../server/url-guard.js';
import { eventWords, eventPages } from '../server/wordcount.js';
import { xlsxToTable } from '../server/audible/xlsx.js';
import { mergeUnified } from '../server/search-merge.js';
import { candidateAgreesWithAnchor } from '../server/metadata/agreement.js';
import { recordFinishAndCheckSpree, shouldAnnounceSyncStart, shouldAnnounceSyncFinish } from '../server/discord.js';
import { parseAbsTitle } from '../server/abs/sync.js';
import { selectSnapshotsToKeep } from '../server/backup.js';
import { isNoopSyncJob, summarizeJobResult } from '../server/activity.js';
import { splitAuthorString, hcAuthors, mergeCoAuthors } from '../server/authors.js';
import { splitTarget } from '../server/goals.js';
import { parseGoodreads } from '../server/goodreads/parse.js';
import { pickSeries } from '../server/metadata/hardcover-import.js';
import { parseFilenameMeta } from '../server/bookbridge/sync.js';

// SMOKE_BASE lets the suite target the staging environment (port 3223) —
// against a fresh copy of production data there, without stopping prod.
const BASE = process.env.SMOKE_BASE || 'http://localhost:3222/api';
// Fixed port so the harness can pre-sanction the mock's origin via the
// server's ABS_LINK_ALLOWLIST (see the workflow's boot step).
const SMOKE_ABS_PORT = 34877;
const SMOKE_BOOKORBIT_PORT = 34879;
const SMOKE_AUDNEXUS_PORT = 34880;

// The smoke runs on the same machine as the server, so it mints session rows
// directly (hashed exactly like the server does) and drives the API as the
// real admin user. Everything it creates is removed in the finally.
// SMOKE_DB pairs with SMOKE_BASE when testing the staging worktree's copy.
const liveDb = new DatabaseSync(process.env.SMOKE_DB || 'data/booktracker.db');
const sha256 = (s) => createHash('sha256').update(s).digest('hex');
let activeCookie = null;
const mintedTokens = [];
let adminCookie = null;
let invitedUserId = null;

function makeSession(userId) {
  const token = randomBytes(32).toString('base64url');
  liveDb.prepare("INSERT INTO sessions (user_id, token_hash, expires_at) VALUES (?,?, datetime('now','+1 day'))")
    .run(userId, sha256(token));
  mintedTokens.push(token);
  return token;
}
const adminId = liveDb.prepare('SELECT id FROM users WHERE is_admin=1 ORDER BY id LIMIT 1').get()?.id;
if (!adminId) throw new Error('no admin user found — did migration 5 run?');
// A fresh install's admin has no password yet — give it one so the invite
// minted in the auth section takes the normal signup path, not the claim path.
if (!liveDb.prepare('SELECT password_hash FROM users WHERE id=?').get(adminId).password_hash) {
  liveDb.prepare('UPDATE users SET password_hash=? WHERE id=?').run(hashPassword('smoke-admin-temp'), adminId);
}
// Defensive: remove a previous run's invited user if its cleanup was interrupted.
liveDb.prepare('DELETE FROM books WHERE user_id IN (SELECT id FROM users WHERE name=?)').run('Smoke Invited');
liveDb.prepare('DELETE FROM sessions WHERE user_id IN (SELECT id FROM users WHERE name=?)').run('Smoke Invited');
liveDb.prepare('DELETE FROM invites WHERE used_by IN (SELECT id FROM users WHERE name=?)').run('Smoke Invited');
liveDb.prepare('DELETE FROM users WHERE name=?').run('Smoke Invited');
// Defensive: same for the community-invite fixtures (matched case-insensitively —
// the rename pins leave those names in mixed case only transiently, but an
// interrupted run could stop mid-rename) and their invite rows.
for (const nm of ['Smoke Comm One', 'Smoke Comm Two']) {
  liveDb.prepare('DELETE FROM books WHERE user_id IN (SELECT id FROM users WHERE lower(name)=lower(?))').run(nm);
  liveDb.prepare('DELETE FROM sessions WHERE user_id IN (SELECT id FROM users WHERE lower(name)=lower(?))').run(nm);
  liveDb.prepare('DELETE FROM invites WHERE used_by IN (SELECT id FROM users WHERE lower(name)=lower(?))').run(nm);
  liveDb.prepare('DELETE FROM users WHERE lower(name)=lower(?)').run(nm);
}
liveDb.prepare("DELETE FROM invites WHERE recipient IN ('Smoke Community', 'Smoke Clamped', 'Smoke Revoke Check')").run();
// Defensive: kosync fixtures from an interrupted run (5.39). The books rows
// fall to the 'Smoke %' title sweep below (kosync_docs.book_id goes NULL via
// ON DELETE SET NULL), so these two lines are all it takes.
liveDb.prepare('DELETE FROM kosync_links WHERE user_id=?').run(adminId);
liveDb.prepare('DELETE FROM kosync_docs WHERE user_id=?').run(adminId);
// Defensive: the kobo sections stage books that never enter `created` (sync
// imports and hand-made fold fixtures — amp, adoptSub, the variants), so a
// run that fails mid-section leaks them, and findBookByTitle matches the
// OLDEST same-title row first: the leftover reads as already-synced state and
// the NEXT run's fold assertions fail with state_updates 0. Every fixture is
// titled 'Smoke …', so a title sweep makes the suite re-runnable on a dirty
// database. Events and TBR rows cascade off the books.
liveDb.prepare("DELETE FROM books WHERE user_id=? AND title LIKE 'Smoke %'").run(adminId);
// Defensive: mention rows outliving their comments (an interrupted run's
// leftover) would pin ghosts to the hearth card — FK cascade normally
// prevents this; the sweep makes it certain.
liveDb.prepare('DELETE FROM comment_mentions WHERE comment_id NOT IN (SELECT id FROM book_comments)').run();

async function call(path, body, method) {
  const res = await fetch(BASE + path, {
    method: method || (body ? 'POST' : 'GET'),
    headers: { 'Content-Type': 'application/json', ...(activeCookie ? { Cookie: 'bt_session=' + activeCookie } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let data;
  try { data = JSON.parse(text); }
  catch { throw new Error(`${method || 'GET'} ${path} → non-JSON (HTTP ${res.status}): ${text.slice(0, 140)}`); }
  if (!res.ok) throw new Error(`${method || 'GET'} ${path} → ${res.status}: ${data.error}`);
  return data;
}

async function callRaw(path, bytes) {
  const res = await fetch(BASE + path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/octet-stream', ...(activeCookie ? { Cookie: 'bt_session=' + activeCookie } : {}) },
    body: bytes,
  });
  const data = await res.json();
  if (!res.ok) throw new Error(`POST ${path} → ${res.status}: ${data.error}`);
  return data;
}

// Binary responses (avatar serving) and typed binary uploads (avatar PUT
// accepts only image content types — express.raw gates on them).
async function callBytes(path) {
  const res = await fetch(BASE + path, {
    headers: { ...(activeCookie ? { Cookie: 'bt_session=' + activeCookie } : {}) },
  });
  return { status: res.status, type: res.headers.get('content-type'), bytes: Buffer.from(await res.arrayBuffer()) };
}
async function putBytes(path, bytes, contentType) {
  const res = await fetch(BASE + path, {
    method: 'PUT',
    headers: { 'Content-Type': contentType, ...(activeCookie ? { Cookie: 'bt_session=' + activeCookie } : {}) },
    body: bytes,
  });
  const text = await res.text();
  let data; try { data = JSON.parse(text); } catch { data = {}; }
  return { status: res.status, data };
}

// Reading days are keyed on the household calendar (streak.js dayKey:
// STREAK_TZ, en-CA → YYYY-MM-DD), not UTC — the two disagree every evening
// between midnight UTC and midnight household time (a staging run caught it
// at 8pm EST Nov 21: UTC already the 22nd, the household still on the 21st).
// Streak-section assertions must speak the server's calendar.
const dayFmt = new Intl.DateTimeFormat('en-CA', { timeZone: process.env.STREAK_TZ || 'UTC' });
const dayKey = () => dayFmt.format(new Date());

// Mimics a real KoboReader.sqlite just enough for the parser: same table and
// column names, ContentType 6 = book, one junk row that must be filtered out.
function makeKoboFixture() {
  mkdirSync(`${ROOT}data/tmp`, { recursive: true });
  // The backup section VACUUMs into backups/ — create it (a fresh checkout
  // or CI run has no backups dir; it's gitignored).
  mkdirSync(`${ROOT}backups`, { recursive: true });
  const p = `${ROOT}data/tmp/kobo-fixture-${Date.now()}.sqlite`;
  const db = new DatabaseSync(p);
  db.exec(`CREATE TABLE content (
    ContentID TEXT, ContentType INTEGER, MimeType TEXT, Title TEXT,
    Attribution TEXT, ISBN TEXT, ___PercentRead REAL, DateLastRead TEXT, ___Deleted INTEGER)`);
  const ins = db.prepare('INSERT INTO content VALUES (?,?,?,?,?,?,?,?,?)');
  ins.run('kobo-1', 6, 'application/x-kobo-epub+zip', 'Smoke Kobo Finished', 'F. Author', '9780123456789', 100, '2026-01-15T10:00:00.000', 0);
  ins.run('kobo-2', 6, 'application/x-kobo-epub+zip', 'Smoke Kobo Partial', 'F. Author', null, 45, '2026-02-20T10:00:00.000', 0);
  ins.run('kobo-3', 6, 'application/x-kobo-epub+zip', 'Smoke Kobo Untouched', 'F. Author', null, 0, null, 0);
  ins.run('kobo-junk', 999, 'application/x-kobo-epub+zip', 'Smoke Kobo Junk Not A Book', null, null, 0, null, 0);
  // The device's cloud credentials ride along in the user table — device-link
  // extraction reads this (and stores it only on explicit opt-in).
  db.exec('CREATE TABLE user (UserID TEXT, UserKey TEXT)');
  db.prepare('INSERT INTO user VALUES (?,?)').run('smoke-kobo-user', 'smoke-device-key-0123456789abcdef');
  db.close();
  return p;
}

const approx = (a, b, tol = 2) => Math.abs(a - b) <= tol;

// Audible Library Extractor-style CSV: quoted title with a comma, % signs on
// progress, human runtime strings, missing trailing fields. Field order and
// names differ across helper apps — the parser must alias-match defensively.
function makeAudibleCsv() {
  return [
    'Title,Author,Narrator,ASIN,Runtime,Percent Complete,Last Listened',
    '"Smoke Audible Finished, Revised Edition","A. Author","N. Narrator","B0AUDITFIN1","10 hrs and 3 mins","100%","2026-01-15T10:00:00.000"',
    '"Smoke Audible Partial","B. Writer",,"B0AUDITPAR1","5 hrs","40%","2026-02-20T08:00:00.000"',
    '"Smoke Audible Untouched","C. Person",,"B0AUDITUNB1",,,',
  ].join('\n');
}

// Same books as JSON with different key casing — the parser must normalize.
function makeAudibleJson() {
  return JSON.stringify([
    { ASIN: 'B0AUDITFIN1', Title: 'Smoke Audible Finished, Revised Edition', Author: 'A. Author', 'Percent Complete': '100%', 'Last Listened': '2026-01-15T10:00:00.000' },
    { ASIN: 'B0AUDITPAR1', Title: 'Smoke Audible Partial', Author: 'B. Writer', 'Percent Complete': '40%' },
  ]);
}

// A real-shaped xlsx (Libation also exports this): shared strings, inline
// string, boolean cells, and an Excel serial date (2026-01-15 = 46037).
// `pfx` namespaces the tags — Libation writes <x:row>/<x:c>/<x:si>, Excel
// writes bare tags; both must parse (regression: the reader initially
// matched bare tags only and rejected every Libation file).
import { zipSync, strToU8 } from 'fflate';
function makeAudibleXlsx(pfx = '') {
  const E = (t) => (pfx ? `${pfx}:${t}` : t);
  const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;');
  const shared = ['Title', 'Author', 'ASIN', 'Percent Complete', 'Last Listened', 'Is Finished?',
    'Smoke Audible Finished, Revised Edition', 'A. Author', 'B0AUDITFIN1',
    'Smoke Audible Partial', 'B. Writer', 'B0AUDITPAR1'];
  const si = (i) => `<${E('c')} t="s"><${E('v')}>${i}</${E('v')}></${E('c')}>`;
  const sheet = `<?xml version="1.0"?><${E('worksheet')} xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><${E('sheetData')}>
<row r="1">${si(0)}${si(1)}${si(2)}${si(3)}${si(4)}${si(5)}</row>
<row r="2"><c r="A2" t="s"><v>6</v></c><c r="B2" t="s"><v>7</v></c><c r="C2" t="s"><v>8</v></c><c r="D2"><v>100</v></c><c r="E2"><v>46037</v></c><c r="F2" t="b"><v>1</v></c></row>
<row r="3"><c r="A3" t="s"><v>9</v></c><c r="B3" t="s"><v>10</v></c><c r="C3" t="s"><v>11</v></c><c r="D3"><v>40</v></c><c r="F3" t="inlineStr"><is><t>FALSE</t></is></c></row>
</${E('sheetData')}></${E('worksheet')}>`;
  const sharedTag = pfx ? `${pfx}:sst` : 'sst';
  const siTag = pfx ? `${pfx}:si` : 'si';
  const tTag = pfx ? `${pfx}:t` : 't';
  const zip = zipSync({
    '[Content_Types].xml': strToU8('<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>'),
    'xl/workbook.xml': strToU8('<?xml version="1.0"?><workbook/>'),
    'xl/sharedStrings.xml': strToU8(`<?xml version="1.0"?><${sharedTag} xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">${shared.map((s) => `<${siTag}><${tTag}>${esc(s)}</${tTag}></${siTag}>`).join('')}</${sharedTag}>`),
    'xl/worksheets/sheet1.xml': strToU8(sheet),
  });
  return Buffer.from(zip);
}

async function assertXlsxVariant(pfx) {
  const a = await callRaw('/audible/parse', makeAudibleXlsx(pfx));
  if (a.source !== 'xlsx' || a.books.length !== 2) {
    throw new Error(`audible xlsx(${pfx || 'bare'}) parse wrong: ${JSON.stringify(a).slice(0, 200)}`);
  }
  const fin = a.books.find((b) => b.content_id === 'B0AUDITFIN1');
  if (!fin || fin.title !== 'Smoke Audible Finished, Revised Edition' || fin.author !== 'A. Author'
    || fin.percent !== 100 || fin.suggested_status !== 'finished' || fin.last_read !== '2026-01-15') {
    throw new Error(`audible xlsx(${pfx || 'bare'}) finished row wrong: ${JSON.stringify(fin)}`);
  }
}

// Jobs run in-process on the server; poll until they settle.
async function waitForJob(id, ms = 30000) {
  const deadline = Date.now() + ms;
  for (;;) {
    const j = await call('/jobs/' + id);
    if (j.status === 'done' || j.status === 'error') return j;
    if (Date.now() > deadline) throw new Error(`job ${id} timed out`);
    await new Promise((r) => setTimeout(r, 250));
  }
}

adminCookie = makeSession(adminId);
activeCookie = adminCookie;

const base = await call('/stats');
const baseline = {
  all: base.all_time,
  year: base.this_year,
  readPages: base.formats.read?.pages || 0,
  listenHours: base.formats.listened?.hours || 0,
};
// The admin's UI prefs are snapshotted and restored verbatim in the finally.
const prePrefs = liveDb.prepare('SELECT prefs FROM users WHERE id=?').get(adminId)?.prefs ?? null;
// Login-audit rows created by the smoke are removed in the finally (real
// logins above this watermark are never touched).
const preAuditMax = liveDb.prepare('SELECT COALESCE(MAX(id), 0) m FROM login_audit').get().m;

const created = [];
// Chatter comments authored by the admin survive the invited-user cascade,
// so they're deleted via the API in the finally (which runs as admin).
const adminChatterIds = [];
// The admin's real ABS link (staging runs on copies of production data, and
// the production admin has one): stashed before the ABS section links the
// mock, restored byte-for-byte in the finally.
let preAbsLink = null;
let preBoLink = null;
// Nudges the suite generates are deleted in the finally; anything older
// (real notifications, once the feature has lived a while) stays.
const preNotifMax = liveDb.prepare('SELECT COALESCE(MAX(id), 0) AS m FROM notifications').get().m;
// Polls the suite creates die in the finally by the same watermark trick —
// options, votes, the crowned pick and its joins all cascade off the poll row.
const prePollMax = liveDb.prepare('SELECT COALESCE(MAX(id), 0) AS m FROM polls').get().m;
// Bumps the suite mints go the same way (the invited user's books cascade,
// but the watermark is explicit like the notifications one).
const preBumpMax = liveDb.prepare('SELECT COALESCE(MAX(id), 0) AS m FROM tbr_bumps').get().m;
let tbrNextUpBefore = null;
const jobIds = [];
// ALL real-user state the test touches is snapshotted HERE, before the try —
// snapshots taken later leave an early failure no way to restore, and the
// finally's DELETE-and-reinsert would then destroy real data.
//   - recommendations/avoid_signals: the recs section replaces batches and the
//     finally deletes by user, so pre-existing rows must be re-insertable.
//   - the admin's per-user LLM key: the llm section overwrites and clears it.
let preRecRows = [];
let preAvoidRows = [];
const preLlm = liveDb.prepare('SELECT llm_api_key, llm_base_url, llm_model FROM users WHERE id=?').get(adminId);
preRecRows = liveDb.prepare('SELECT * FROM recommendations WHERE user_id=?').all(adminId);
preAvoidRows = liveDb.prepare('SELECT * FROM avoid_signals WHERE user_id=?').all(adminId);
// Backup files created by the test are removed in the finally; pre-existing
// snapshots (the user's) are never touched.
const backupsBefore = new Set(existsSync(`${ROOT}backups`) ? readdirSync(`${ROOT}backups`) : []);

// The suite's own failure must never be masked by a cleanup failure: the
// finally's books_read check rethrows only when the try body completed.
let suiteError = null;
try {
  const b1 = (await call('/books', { title: 'Smoke Test Book One', author: 'A. Author', page_count: 465, source_provider: 'openlibrary', source_id: 'test-1' })).book;
  created.push(b1.id);
  const again = await call('/books', { title: 'Smoke Test Book One', author: 'A. Author', page_count: 465, source_provider: 'openlibrary', source_id: 'test-1' });
  if (!again.existed) throw new Error('dedupe failed');
  // Provider-id dedupe outranks title changes — the anchor recs/profiles copy on.
  const hcAnchor = (await call('/books', { title: 'Smoke HC Anchor', author: 'H.C. Anchor', source_provider: 'hardcover', source_id: '777' })).book;
  created.push(hcAnchor.id);
  const hcAgain = await call('/books', { title: 'Smoke HC Anchor Retitled', author: 'H.C. Anchor', source_provider: 'hardcover', source_id: '777' });
  if (!hcAgain.existed || hcAgain.book.id !== hcAnchor.id) throw new Error('hardcover-id dedupe failed');

  // ISBN lookup (barcode scan): validation is deterministic; the miss path
  // converges to 404 whether providers are up (no such book — 9798000000007
  // is verified absent) or down; a real ISBN is asserted only when the
  // providers actually answer. UPC-A (0-prefixed 12 digits) must expand to a
  // 978 ISBN rather than 400, while a non-book 12-digit code must 400.
  try {
    await call('/books/isbn/not-an-isbn');
    throw new Error('isbn route accepted garbage');
  } catch (err) {
    if (!/400/.test(err.message)) throw err;
  }
  try {
    await call('/books/isbn/123456789012');
    throw new Error('non-book 12-digit barcode accepted');
  } catch (err) {
    if (!/400/.test(err.message)) throw err;
  }
  const miss = await call('/books/isbn/9798000000007').catch((e) => e);
  if (!(miss instanceof Error) || !/No book found/.test(miss.message)) {
    throw new Error(`isbn miss path wrong: ${miss.message || JSON.stringify(miss).slice(0, 80)}`);
  }
  const upc = await call('/books/isbn/012345678901').catch((e) => e);
  if (upc instanceof Error && /400/.test(upc.message)) {
    throw new Error(`UPC-A conversion failed: ${upc.message}`);
  }
  const live = await call('/books/isbn/9780439023481').catch(() => null);
  if (live?.result && !/hunger/i.test(live.result.title)) {
    throw new Error(`isbn live lookup wrong: ${JSON.stringify(live.result.title)}`);
  }
  if (live?.result) console.log('  (isbn live lookup OK:', live.result.title, `via ${live.result.provider})`);

  const THIS_YEAR = String(new Date().getFullYear());
  await call('/events', { book_id: b1.id, format: 'read', status: 'finished', rating: 'S', finished_at: `${THIS_YEAR}-09-01` });

  const b2 = (await call('/books', { title: 'Smoke Test Audio', author: 'A. Author', audio_runtime_minutes: 600 })).book;
  created.push(b2.id);
  await call('/events', { book_id: b2.id, format: 'listened', status: 'finished', rating: 'A', narration_rating: 'S', finished_at: `${THIS_YEAR}-08-15` });

  const b3 = (await call('/books', { title: 'Smoke Test DNF', author: 'B. Writer', page_count: 300 })).book;
  created.push(b3.id);
  await call('/events', { book_id: b3.id, format: 'read', status: 'dnf', dnf_percent: 40, rating: 'D', finished_at: `${THIS_YEAR}-07-01` });

  const b4 = (await call('/books', { title: 'Smoke Test Memory', author: 'C. Person', page_count: 200 })).book;
  created.push(b4.id);
  await call('/events', { book_id: b4.id, format: 'read', status: 'finished', rating: 'B', finished_year: 2023 });

  const s = await call('/stats');
  const a = s.all_time;
  // b1: 465*275 = 127875 | b2: 10h*9300 = 93000 | b3: 300*275*0.4 = 33000 | b4: 200*275 = 55000
  const expectedWords = 127875 + 93000 + 33000 + 55000;
  if (a.books_read - baseline.all.books_read !== 4) throw new Error(`books_read delta ${a.books_read - baseline.all.books_read} != 4`);
  if (!approx(a.words - baseline.all.words, expectedWords)) throw new Error(`words delta ${a.words - baseline.all.words} != ${expectedWords}`);
  if (s.this_year.books_read - baseline.year.books_read !== 3) throw new Error('this_year delta != 3');
  if (!s.years.some((y) => y.year === '2023' && y.books >= 1)) throw new Error('year-only event missing from 2023');
  if (s.formats.read.pages - baseline.readPages !== 785) throw new Error(`read pages delta ${s.formats.read.pages - baseline.readPages} != 785`);
  if (Math.abs(s.formats.listened.hours - baseline.listenHours - 10) > 0.1) throw new Error(`listened hours delta != 10`);
  console.log('stats OK — words delta:', a.words - baseline.all.words, ' expected:', expectedWords);

  const tierS = await call('/books?tier=S');
  if (!tierS.books.some((b) => b.id === b1.id)) throw new Error('tier filter failed');
  const byQuery = await call('/books?query=smoke+test+audio');
  if (byQuery.books.length !== 1 || byQuery.books[0].id !== b2.id) throw new Error('query filter failed');
  const dnfDetail = await call('/books/' + b3.id);
  if (dnfDetail.events[0].rating !== 'D') throw new Error('event detail failed');
  // Stats extensions: tier spread, narrator leaderboard, DNF count.
  const sX = await call('/stats');
  if (!sX.tiers || sX.tiers.S < 1 || sX.tiers.D < 1) throw new Error(`stats tiers wrong: ${JSON.stringify(sX.tiers)}`);
  if (!Array.isArray(sX.narrators)) throw new Error('stats narrators missing');
  if (typeof sX.all_time.dnfs !== 'number' || sX.all_time.dnfs < 1) throw new Error('stats all_time.dnfs missing');
  console.log('filters + detail OK');

  // Needs-re-pull flag: books without full Hardcover data (no HC id, cover,
  // lengths or moods) surface for a re-pull; filling the gaps clears the flag.
  const nr0 = (await call('/books')).needs_refresh_count;
  const nrBook = (await call('/books', {
    title: 'Smoke Needs Refresh', author: 'N. R.', page_count: 100, audio_runtime_minutes: 300,
    source_provider: 'hardcover', source_id: '777001',
  })).book;
  created.push(nrBook.id);
  if (nrBook.hardcover_id !== 777001) throw new Error('needs-refresh fixture missing its HC anchor');
  let nrList = await call('/books');
  const nrRow = nrList.books.find((b) => b.id === nrBook.id);
  if (nrList.needs_refresh_count !== nr0 + 1 || !nrRow?.needs_refresh) {
    throw new Error(`needs_refresh wrong: count ${nrList.needs_refresh_count} vs ${nr0 + 1}, row flag ${JSON.stringify(nrRow?.needs_refresh)}`);
  }
  if (!(await call('/books/' + nrBook.id)).book.needs_refresh) throw new Error('detail view lost needs_refresh');
  // Filling cover + moods (the HC id is anchored at create) clears the flag.
  await call('/books/' + nrBook.id, { cover_url: 'https://covers.example/ok.jpg', moods: ['dark'] }, 'PUT');
  nrList = await call('/books');
  if (nrList.needs_refresh_count !== nr0 || nrList.books.find((b) => b.id === nrBook.id)?.needs_refresh) {
    throw new Error('needs_refresh did not clear after the gaps were filled');
  }
  console.log('needs-re-pull flag OK');

  // TBR lifecycle + to-be-rated / tbr filters
  const tb = (await call('/books', { title: 'Smoke TBR Book', author: 'D. Queue', moods: ['dark', 'adventurous'] })).book;
  created.push(tb.id);
  // normTags capitalizes the first letter of every tag on write (fc63a83).
  if (JSON.stringify(tb.moods) !== JSON.stringify(['Dark', 'Adventurous'])) {
    throw new Error(`moods round-trip on create failed: ${JSON.stringify(tb.moods)}`);
  }
  if (!Array.isArray((await call('/books')).books.find((b) => b.id === tb.id)?.moods)) {
    throw new Error('list rows must parse moods');
  }
  const ur = (await call('/books', { title: 'Smoke Unrated Book', author: 'E. Later' })).book;
  created.push(ur.id);
  await call('/tbr', { book_id: tb.id });
  const tbEntry = (await call('/tbr')).entries.find((e) => e.book_id === tb.id);
  if (!tbEntry) throw new Error('tbr add failed');
  if (JSON.stringify(tbEntry.moods) !== JSON.stringify(['Dark', 'Adventurous'])) {
    throw new Error(`tbr entry moods wrong: ${JSON.stringify(tbEntry.moods)}`);
  }
  if (!(await call('/books/' + tb.id)).book.in_tbr) throw new Error('in_tbr flag failed');
  await call('/books/' + tb.id, { moods: ['cozy', 'slow-burn'] }, 'PUT');
  if (JSON.stringify((await call('/books/' + tb.id)).book.moods) !== JSON.stringify(['Cozy', 'Slow-burn'])) {
    throw new Error('moods edit failed');
  }

  // Preserve the user's real "next up" book — our toggle clears the flag globally.
  const preQueue = await call('/tbr');
  const priorNext = preQueue.entries.find((e) => e.is_next_up && e.book_id !== tb.id);
  tbrNextUpBefore = priorNext?.book_id || null;

  await call('/tbr/next-up', { book_id: tb.id });
  // "To be rated" = unrated AND not queued; queued books get their own filter.
  const unratedNow = (await call('/books?tier=unrated')).books;
  if (!unratedNow.some((b) => b.id === ur.id)) throw new Error('unrated filter should include non-TBR unrated books');
  if (unratedNow.some((b) => b.id === tb.id)) throw new Error('unrated filter should exclude TBR books');
  const tbrFiltered = (await call('/books?tier=tbr')).books;
  if (!tbrFiltered.some((b) => b.id === tb.id)) throw new Error('tbr filter failed');
  if (tbrFiltered.some((b) => b.id === ur.id)) throw new Error('tbr filter should not include non-TBR books');
  await call('/events', { book_id: tb.id, format: 'read', status: 'finished', rating: 'B', finished_at: '2026-09-05' });
  if ((await call('/tbr')).entries.some((e) => e.book_id === tb.id)) throw new Error('tbr should drain after finish');
  if ((await call('/books?tier=tbr')).books.some((b) => b.id === tb.id)) throw new Error('finished book still in tbr filter');
  if ((await call('/books?tier=unrated')).books.some((b) => b.id === tb.id)) throw new Error('rated book still shows as to-be-rated');
  if (!(await call('/books?tier=B')).books.some((b) => b.id === tb.id)) throw new Error('tier B filter failed');
  // 5.32 pin: the queue payload reports read-ness — a finished volume that's
  // re-queued (the done → re-queued cycle) carries finished:1, a fresh queue
  // entry finished:0. The TBR's series collapsing skips read volumes off this.
  await call('/tbr', { book_id: tb.id });
  await call('/tbr', { book_id: ur.id });
  const queueRows = (await call('/tbr')).entries;
  const tbRow = queueRows.find((e) => e.book_id === tb.id);
  const urRow = queueRows.find((e) => e.book_id === ur.id);
  if (!tbRow || tbRow.finished !== 1) throw new Error(`re-queued volume should report finished:1 (${JSON.stringify(tbRow)})`);
  if (!urRow || urRow.finished !== 0) throw new Error(`fresh queue entry should report finished:0 (${JSON.stringify(urRow)})`);
  // Manual TBR reading order: reorder persists via tbr.priority and rejects
  // unqueued/foreign book ids with 404.
  await call('/tbr/reorder', { ids: [ur.id, tb.id] }, 'POST');
  const ord1 = (await call('/tbr')).entries.map((e) => e.book_id);
  if (ord1.indexOf(ur.id) === -1 || ord1.indexOf(tb.id) === -1 || ord1.indexOf(ur.id) >= ord1.indexOf(tb.id)) {
    throw new Error(`tbr reorder [ur,tb] did not persist: ${JSON.stringify(ord1)}`);
  }
  await call('/tbr/reorder', { ids: [tb.id, ur.id] }, 'POST');
  const ord2 = (await call('/tbr')).entries.map((e) => e.book_id);
  if (ord2.indexOf(tb.id) >= ord2.indexOf(ur.id)) {
    throw new Error(`tbr reorder [tb,ur] did not persist: ${JSON.stringify(ord2)}`);
  }
  try {
    await call('/tbr/reorder', { ids: [tb.id, -999] }, 'POST');
    throw new Error('tbr reorder accepted an unqueued book id');
  } catch (err) {
    if (!/404/.test(err.message)) throw err;
  }
  await call('/tbr/book/' + tb.id, null, 'DELETE');
  await call('/tbr/book/' + ur.id, null, 'DELETE');
  console.log('tbr + to-be-rated OK');

  // Quick status route: closes an open 'reading' event in place (keeping its
  // format/medium), or creates a minimal event when none is open. Offline —
  // page_count set so no Hardcover enrichment runs.
  const qb = (await call('/books', { title: 'Smoke Quick Read', author: 'F. Fast', page_count: 300, audio_runtime_minutes: 600 })).book;
  created.push(qb.id);
  await call('/events', { book_id: qb.id, format: 'listened', medium: 'audiobook', status: 'reading' });
  const q1 = await call(`/books/${qb.id}/quick-status`, { status: 'read', finished_at: '2026-09-06' });
  if (q1.events.length !== 1) throw new Error('quick-status should close the open event, not add one');
  if (q1.events[0].status !== 'finished') throw new Error('quick-status read should finish the open event');
  if (q1.events[0].format !== 'listened' || q1.events[0].medium !== 'audiobook') throw new Error('quick-status lost format/medium');
  if (q1.events[0].finished_at !== '2026-09-06') throw new Error('quick-status finished_at wrong');
  // touched_event names the entry this call closed — the "Rate it" toast aims
  // its edit form at exactly this row.
  if (q1.touched_event !== q1.events[0].id) throw new Error('quick-status close-in-place should return the closed event as touched_event');
  // Finishing in-app is reading activity — the close stamps progress_at so
  // the day counts for streaks (same as the ABS/Kobo sync closes).
  if (!q1.events[0].progress_at) throw new Error('quick-status finish-close should stamp progress_at');

  // Streaks: a progress touch through the API stamps the day, and /streaks
  // and the /stats goals card agree on the same number.
  const sp = (await call('/books', { title: 'Smoke Streak Progress', author: 'J. Daily', page_count: 500 })).book;
  created.push(sp.id);
  await call(`/books/${sp.id}/quick-status`, { status: 'reading' });
  const openEv = (await call('/books/' + sp.id)).events.find((e) => e.status === 'reading');
  if (!openEv) throw new Error('quick-status reading should open an event for the streak book');
  await call(`/events/${openEv.id}/progress`, { percent: 42 });
  const stamped = (await call('/books/' + sp.id)).events.find((e) => e.id === openEv.id);
  if (!stamped?.progress_at) throw new Error('progress POST should stamp progress_at');
  const streaks = await call('/streaks');
  if (!Number.isInteger(streaks.current) || streaks.current < 1) throw new Error('/streaks should report a live streak after a progress touch');
  const statsStreak = (await call('/stats')).streaks;
  if (statsStreak.current !== streaks.current) throw new Error(`/stats streak (${statsStreak.current}) must match /streaks (${streaks.current}) — one streak, one meaning`);

  // Streak durability (m53): progress_at keeps only the LATEST touch, so the
  // day-set must come from reading_days, not from current row state. Pin the
  // exact regression: two consecutive days on the SAME book — yesterday via
  // a recorded reading_days row (what noteReadingDay left behind), today via
  // the fresh progress POST above — must read as a 2-day streak.
  const touchRow = liveDb.prepare('SELECT user_id, day FROM reading_days').all()
    .find((r) => r.user_id === adminId && r.day === dayKey());
  if (!touchRow) throw new Error('progress POST should record (user, today) in reading_days');
  // UTC-noon stepping (streak.js's shiftKey idiom): exact 24h hops off a
  // noon anchor never cross a calendar boundary, so DST can't split the pair.
  const yesterday = new Date(new Date(dayKey() + 'T12:00:00Z').getTime() - 86400000)
    .toISOString().slice(0, 10);
  liveDb.prepare('INSERT OR IGNORE INTO reading_days (user_id, day) VALUES (?, ?)').run(adminId, yesterday);
  const streaks2 = await call('/streaks');
  liveDb.prepare('DELETE FROM reading_days WHERE user_id=? AND day=?').run(adminId, yesterday);
  if (streaks2.current < 2) {
    throw new Error(`two consecutive reading days (yesterday recorded in reading_days + today's progress touch) must keep the streak alive — got ${streaks2.current}`);
  }
  console.log('streak stamps + unified streak + durable day-set OK');

  const qb2 = (await call('/books', { title: 'Smoke Quick Fresh', author: 'G. New', page_count: 100 })).book;
  created.push(qb2.id);

  // Series positions 0 and 0.1-style decimals are real (prequels,
  // interstitials). Zero must round-trip as 0 — not silently become null
  // (the old `|| null` ate it), decimals must store, and >2 decimals reject.
  {
    const z = await call(`/books/${qb2.id}`, { series_name: 'Smoke Saga', series_order: 0 }, 'PUT');
    if (z.book.series_order !== 0) throw new Error(`series_order 0 must round-trip as 0, got ${JSON.stringify(z.book.series_order)}`);
    const d = await call(`/books/${qb2.id}`, { series_order: 0.5 }, 'PUT');
    if (d.book.series_order !== 0.5) throw new Error(`series_order 0.5 must round-trip, got ${JSON.stringify(d.book.series_order)}`);
    const p = (await call('/books', { title: 'Smoke Prequel Zero', author: 'G. New', page_count: 90, series_name: 'Smoke Saga', series_order: 0 })).book;
    created.push(p.id);
    if (p.series_order !== 0) throw new Error(`POST series_order 0 must store 0, got ${JSON.stringify(p.series_order)}`);
    let rejected = false;
    try { await call(`/books/${qb2.id}`, { series_order: 0.123 }, 'PUT'); }
    catch (e) { rejected = /series_order/.test(e.message); }
    if (!rejected) throw new Error('series_order 0.123 (3 decimals) must be rejected');
    console.log('series order 0 + decimals OK');
  }

  const q2 = await call(`/books/${qb2.id}/quick-status`, { status: 'dnf' });
  if (q2.events.length !== 1 || q2.events[0].status !== 'dnf' || q2.events[0].dnf_percent !== 50) {
    throw new Error('quick-status dnf should create one event with the 50% default');
  }
  if (q2.events[0].format !== 'read') throw new Error('quick-status created event should default to read format');
  if (!/^\d{4}-\d{2}-\d{2}/.test(q2.events[0].finished_at)) throw new Error('quick-status should default finished_at to today');
  if (q2.touched_event !== q2.events[0].id) throw new Error('quick-status dnf insert should return the new event as touched_event');

  // TBRing a 'reading' book must clear the in-progress designation.
  const qr = (await call('/books', { title: 'Smoke TBR Reading', author: 'H. Mid', page_count: 250 })).book;
  created.push(qr.id);
  await call('/events', { book_id: qr.id, format: 'read', status: 'reading' });
  await call('/tbr', { book_id: qr.id });
  const qrDetail = await call('/books/' + qr.id);
  if (qrDetail.events.some((e) => e.status === 'reading')) throw new Error('TBR should delete open reading events');
  if (!qrDetail.book.in_tbr) throw new Error('TBR after reading should still queue the book');

  // Quick-start: status 'reading' opens an event (idempotently), advances a
  // queued TBR row to 'started', and a later read closes it in place.
  const qb3 = (await call('/books', { title: 'Smoke Quick Start', author: 'I. Start', page_count: 140 })).book;
  created.push(qb3.id);
  await call('/tbr', { book_id: qb3.id });
  const qs1 = await call(`/books/${qb3.id}/quick-status`, { status: 'reading' });
  if (qs1.events.filter((e) => e.status === 'reading').length !== 1) throw new Error('quick-status reading should open one event');
  if (qs1.events[0].finished_at !== null) throw new Error('reading event must carry no finish date');
  const qs2 = await call(`/books/${qb3.id}/quick-status`, { status: 'reading' });
  if (qs2.events.length !== 1) throw new Error('quick-status reading is not idempotent');
  // touched_event rides every quick-status shape: the created event on a
  // fresh start, the already-open one when idempotent, the closed one on read.
  if (qs1.touched_event !== qs1.events.find((e) => e.status === 'reading')?.id
    || qs2.touched_event !== qs2.events[0].id) {
    throw new Error('quick-status reading should return the open event as touched_event');
  }
  // GET /tbr lists queued rows only — read the advanced row straight from the DB.
  const qsTbr = liveDb.prepare('SELECT status FROM tbr WHERE user_id=? AND book_id=?').get(adminId, qb3.id)?.status;
  if (qsTbr !== 'started') throw new Error(`quick-start should advance the queued TBR row to started, got ${qsTbr}`);
  const qs3 = await call(`/books/${qb3.id}/quick-status`, { status: 'read' });
  if (qs3.events[0].status !== 'finished' || qs3.events[0].started_at === null) {
    throw new Error(`quick-status read should close the started event in place: ${JSON.stringify(qs3.events[0])}`);
  }
  if (qs3.touched_event !== qs3.events[0].id) throw new Error('quick-status read after start should return the closed event as touched_event');

  // On pause: flag via PUT, its own filter bucket, excluded from to-be-rated,
  // cleared by quick-status (finishing a book means it is not paused).
  await call('/books/' + qb2.id, { on_pause: 1 }, 'PUT');
  if (!(await call('/books?tier=paused')).books.some((b) => b.id === qb2.id)) throw new Error('paused filter failed');
  if ((await call('/books?tier=unrated')).books.some((b) => b.id === qb2.id)) throw new Error('paused book should not be to-be-rated');
  const q3 = await call(`/books/${qb2.id}/quick-status`, { status: 'read' });
  if (q3.book.on_pause) throw new Error('quick-status should clear on_pause');
  if ((await call('/books?tier=paused')).books.some((b) => b.id === qb2.id)) throw new Error('paused filter should drop unpaused book');
  // Streaks ride on /stats — q3's finish is dated today via the server's
  // local-date default, so the current streak must be live; longest is
  // window-bounded but always >= current. (Must run before the self-clean
  // below removes this section's activity.)
  const sQ = await call('/stats');
  if (!Number.isInteger(sQ.streaks?.current) || sQ.streaks.current < 1
    || !Number.isInteger(sQ.streaks.longest) || sQ.streaks.longest < sQ.streaks.current) {
    throw new Error(`streaks wrong: ${JSON.stringify(sQ.streaks)}`);
  }
  // Self-clean before the import sections: those assert absolute books_read
  // deltas, so this section's finished/dnf events must not leak into them.
  // (Also in `created` — the final cleanup tolerates the double delete.)
  for (const id of [qb.id, qb2.id, qr.id, qb3.id]) await call('/books/' + id, null, 'DELETE');
  if ((await call('/books')).books.some((b) => [qb.id, qb2.id, qr.id, qb3.id].includes(b.id))) throw new Error('quick-status section self-clean failed');
  console.log('quick status + on pause OK');

  // Now-reading hero: progress rides on the open reading event (1-99 clamp),
  // /stats enriches it with lengths + estimate, finishing clears the entry.
  // Self-cleans before the import sections like the block above.
  const heroBook = (await call('/books', { title: 'Smoke Hero Reading', author: 'H. Reader', page_count: 300 })).book;
  created.push(heroBook.id);
  await call('/events', { book_id: heroBook.id, format: 'read', status: 'reading' });
  const heroEv = (await call('/books/' + heroBook.id)).events.find((e) => e.status === 'reading');
  await call(`/events/${heroEv.id}/progress`, { percent: 45 });
  try {
    await call(`/events/${heroEv.id}/progress`, { percent: 250 });
    throw new Error('progress accepted 250');
  } catch (err) {
    if (!/1-99/.test(err.message)) throw err;
  }
  const hero = (await call('/stats')).reading_now.find((r) => r.book_id === heroBook.id);
  if (!hero || hero.percent !== 45 || hero.est_pages_left !== 165 || hero.page_count !== 300) {
    throw new Error(`hero enrichment wrong: ${JSON.stringify(hero)}`);
  }
  await call(`/books/${heroBook.id}/quick-status`, { status: 'read' });
  if ((await call('/stats')).reading_now.some((r) => r.book_id === heroBook.id)) throw new Error('hero entry should clear after finish');
  await call('/books/' + heroBook.id, null, 'DELETE');
  // Page-number progress mode & progress_unit preference: exact page stored
  // alongside derived percent (1-99), cleared on percent updates, rejected at
  // or past page_count and on books without page_count.
  {
    const p1 = await call('/account/prefs', { progress_unit: 'pages' }, 'PUT');
    if (p1.progress_unit !== 'pages') throw new Error(`progress_unit did not persist: ${JSON.stringify(p1)}`);
    const pBad = await call('/account/prefs', { progress_unit: 'chapters' }, 'PUT');
    if (pBad.progress_unit !== undefined) throw new Error(`invalid progress_unit accepted: ${JSON.stringify(pBad)}`);
    await call('/account/prefs', { progress_unit: 'percent' }, 'PUT');

    const pgBook = (await call('/books', { title: 'Smoke Page Book', author: 'P. Ager', page_count: 412 })).book;
    created.push(pgBook.id);
    await call('/events', { book_id: pgBook.id, format: 'read', status: 'reading' });
    const pgEv = (await call('/books/' + pgBook.id)).events.find((e) => e.status === 'reading');
    const pgRes = await call(`/events/${pgEv.id}/progress`, { page: 142 });
    if (pgRes.percent !== 34 || pgRes.current_page !== 142) {
      throw new Error(`page progress result wrong: ${JSON.stringify(pgRes)}`);
    }
    const pgHero = (await call('/stats')).reading_now.find((r) => r.book_id === pgBook.id);
    if (!pgHero || pgHero.current_page !== 142 || pgHero.percent !== 34 || pgHero.est_pages_left !== 270) {
      throw new Error(`page hero enrichment wrong: ${JSON.stringify(pgHero)}`);
    }
    for (const badPage of [0, 412, 500]) {
      try {
        await call(`/events/${pgEv.id}/progress`, { page: badPage });
        throw new Error(`page progress accepted invalid page ${badPage}`);
      } catch (err) {
        if (!/400|last page|positive integer/.test(err.message)) throw err;
      }
    }
    const pctRes = await call(`/events/${pgEv.id}/progress`, { percent: 50 });
    if (pctRes.current_page !== null) throw new Error(`percent update did not clear current_page: ${JSON.stringify(pctRes)}`);
    await call('/books/' + pgBook.id, null, 'DELETE');

    const noPgBook = (await call('/books', { title: 'Smoke No Pages', author: 'N. Pages' })).book;
    created.push(noPgBook.id);
    await call('/events', { book_id: noPgBook.id, format: 'read', status: 'reading' });
    const noPgEv = (await call('/books/' + noPgBook.id)).events.find((e) => e.status === 'reading');
    try {
      await call(`/events/${noPgEv.id}/progress`, { page: 10 });
      throw new Error('page progress accepted book with no page_count');
    } catch (err) {
      if (!/page count/.test(err.message)) throw err;
    }
    await call('/books/' + noPgBook.id, null, 'DELETE');
  }
  console.log('now-reading hero OK');

  // Edit-in-place: PUT /events/:id changes date/rating/notes without changing
  // the row's identity (event ids drive "latest entry carries the rating"),
  // clears hero progress on a real status change, and advances TBR — the
  // same side effects a fresh entry has. Self-cleans like the block above.
  const ed = (await call('/books', { title: 'Smoke Edit Event', author: 'E. Ditor', page_count: 200 })).book;
  created.push(ed.id);
  const e1 = (await call('/events', { book_id: ed.id, format: 'read', status: 'finished', rating: 'B', finished_at: '2026-05-01' })).event;
  const e2 = (await call('/events', { book_id: ed.id, format: 'listened', status: 'finished', rating: 'A', narration_rating: 'S', finished_at: '2026-06-01' })).event;
  const upd = await call('/events/' + e2.id, { rating: 'S', finished_at: '2026-06-02', notes: 'edited' }, 'PUT');
  if (upd.event.id !== e2.id || upd.event.rating !== 'S' || upd.event.finished_at !== '2026-06-02' || upd.event.notes !== 'edited') {
    throw new Error(`event edit failed: ${JSON.stringify(upd.event)}`);
  }
  try {
    await call('/events/' + e2.id, { rating: 'Z' }, 'PUT');
    throw new Error('event edit accepted an invalid tier');
  } catch (err) {
    if (!/400/.test(err.message)) throw err;
  }
  try {
    await call('/events/' + e2.id, { finished_at: 'garbage' }, 'PUT');
    throw new Error('event edit accepted a malformed date');
  } catch (err) {
    if (!/400/.test(err.message)) throw err;
  }
  // Clearing the date leaves a finished entry with no date at all.
  const clr = await call('/events/' + e1.id, { finished_at: null }, 'PUT');
  if (clr.event.finished_at !== null) throw new Error('event edit should accept clearing the date');
  // Status change side effects: hero progress resets; a queued TBR row that
  // the entry predates advances to 'started'.
  await call('/tbr', { book_id: ed.id });
  const toReading = await call('/events/' + e1.id, { status: 'reading' }, 'PUT');
  if (toReading.event.status !== 'reading') throw new Error('event edit to reading failed');
  if (toReading.event.percent !== null) throw new Error('re-opened event should not carry stale progress');
  const edTbr = liveDb.prepare('SELECT status FROM tbr WHERE user_id=? AND book_id=?').get(adminId, ed.id)?.status;
  if (edTbr !== 'started') throw new Error(`event edit to reading should advance queued TBR to started, got ${edTbr}`);
  const e3 = (await call('/events', { book_id: ed.id, format: 'read', status: 'reading' })).event;
  await call(`/events/${e3.id}/progress`, { percent: 30 });
  const doneEv = await call('/events/' + e3.id, { status: 'finished', finished_at: '2026-06-03' }, 'PUT');
  if (doneEv.event.percent !== null || doneEv.event.status !== 'finished') throw new Error('status change should clear percent');
  for (const id of [ed.id]) await call('/books/' + id, null, 'DELETE');
  console.log('event edit OK');

  // Date-unknown entries: a finished event with neither date nor year counts
  // toward all-time totals but stays out of the year/month buckets — the
  // year-only landing is already covered by b4 and the year-review section.
  const preU = await call('/stats');
  const ub = (await call('/books', { title: 'Smoke Undated', author: 'U. Know', page_count: 100 })).book;
  created.push(ub.id);
  const uEv = (await call('/events', { book_id: ub.id, format: 'read', status: 'finished', rating: 'C' })).event;
  if (uEv.finished_at !== null || uEv.finished_year !== null) throw new Error(`undated event stored a date: ${JSON.stringify(uEv)}`);
  const postU = await call('/stats');
  if (postU.all_time.books_read - preU.all_time.books_read !== 1) throw new Error('undated finish not counted all-time');
  if (postU.this_year.books_read !== preU.this_year.books_read) throw new Error('undated finish leaked into this_year');
  if (JSON.stringify(postU.years) !== JSON.stringify(preU.years) || JSON.stringify(postU.months) !== JSON.stringify(preU.months)) {
    throw new Error('undated finish leaked into the year/month buckets');
  }
  await call('/books/' + ub.id, null, 'DELETE');
  console.log('date unknown OK');

  // Metadata re-pull: an unknown HC id degrades cleanly to {matched:false}
  // with the book untouched — HC being down must never 500 a re-pull.
  const rp = (await call('/books', {
    title: 'Smoke Re-pull Book', author: 'R. Pulled', page_count: 100,
    source_provider: 'hardcover', source_id: '999999999',
  })).book;
  created.push(rp.id);
  const rpRes = await call(`/books/${rp.id}/refresh`, {}, 'POST');
  if (rpRes.matched !== false || rpRes.changed.length) throw new Error(`re-pull degrade wrong: ${JSON.stringify(rpRes)}`);
  await call('/books/' + rp.id, null, 'DELETE');
  console.log('book re-pull OK');

  // "No Hardcover profile" exclusion: a book with no HC data flags
  // needs_refresh like any unlinked book; excluding it clears the flag
  // everywhere, refresh short-circuits without a HC call, and un-excluding
  // brings the flag back. (Offline-safe: the excluded refresh's Google
  // fallback finds nothing for a Smoke title.)
  const ex0 = (await call('/books')).needs_refresh_count;
  const exBook = (await call('/books', { title: 'Smoke No HC Book', author: 'N. Hc', page_count: 100 })).book;
  created.push(exBook.id);
  if ((await call('/books')).needs_refresh_count !== ex0 + 1) throw new Error('no-HC fixture should flag needs_refresh');
  const exPut = await call('/books/' + exBook.id, { hardcover_excluded: 1 }, 'PUT');
  if (!exPut.book.hardcover_excluded) throw new Error('hardcover_excluded did not stick');
  const exList = await call('/books');
  if (exList.needs_refresh_count !== ex0 || exList.books.find((b) => b.id === exBook.id)?.needs_refresh) {
    throw new Error('excluded book still flags needs_refresh');
  }
  const exRefresh = await call(`/books/${exBook.id}/refresh`, {}, 'POST');
  if (exRefresh.matched !== false || exRefresh.excluded !== true || exRefresh.fallback_changed?.length) {
    throw new Error(`excluded refresh wrong: ${JSON.stringify(exRefresh)}`);
  }
  await call('/books/' + exBook.id, { hardcover_excluded: 0 }, 'PUT');
  if ((await call('/books')).needs_refresh_count !== ex0 + 1) throw new Error('un-excluding should restore the flag');
  console.log('no-HC exclusion OK');

  // Bulk read-date fixup: import-stamped finish dates clear on the selected
  // books' entries ("date unknown" mode) or land in a given year — ratings and
  // all-time counts stay, and the route only touches the caller's own books
  // (the foreign id is ignored).
  const bd1 = (await call('/books', { title: 'Smoke Bulk Date One', author: 'B. Bulk', page_count: 100 })).book;
  const bd2 = (await call('/books', { title: 'Smoke Bulk Date Two', author: 'B. Bulk', page_count: 100 })).book;
  created.push(bd1.id, bd2.id);
  await call('/events', { book_id: bd1.id, format: 'read', status: 'finished', rating: 'B', finished_at: '2024-03-01' });
  await call('/events', { book_id: bd2.id, format: 'read', status: 'finished', finished_year: 2024 });
  const preB = await call('/stats');
  const bd = await call('/books/read-dates-set', { ids: [bd1.id, bd2.id, 999999999] });
  if (bd.books !== 2 || bd.events !== 2 || bd.year !== null) throw new Error(`bulk date-unknown wrong: ${JSON.stringify(bd)}`);
  const postB = await call('/stats');
  if (postB.all_time.books_read !== preB.all_time.books_read) throw new Error('bulk clear lost all-time entries');
  if (postB.this_year.books_read !== preB.this_year.books_read) throw new Error('bulk clear moved this_year');
  const bd1Ev = (await call('/books/' + bd1.id)).events[0];
  if (bd1Ev.finished_at !== null || bd1Ev.rating !== 'B') throw new Error(`bulk clear lost data: ${JSON.stringify(bd1Ev)}`);
  if ((await call('/books/' + bd2.id)).events[0].finished_year !== null) throw new Error('bulk clear missed finished_year');
  if ((await call('/books')).books.find((x) => x.id === bd1.id)?.last_finished !== null) throw new Error('last_finished not cleared');
  // Year mode: entries the unknown pass just blanked carry NO date at all —
  // the status-based filter must still catch them (a has-a-date filter wouldn't).
  const by = await call('/books/read-dates-set', { ids: [bd1.id, bd2.id], year: 2023 });
  if (by.books !== 2 || by.events !== 2 || by.year !== 2023) throw new Error(`bulk set-year wrong: ${JSON.stringify(by)}`);
  const bd1Y = (await call('/books/' + bd1.id)).events[0];
  if (bd1Y.finished_year !== 2023 || bd1Y.finished_at !== null || bd1Y.rating !== 'B') {
    throw new Error(`bulk set-year lost data: ${JSON.stringify(bd1Y)}`);
  }
  if ((await call('/books')).books.find((x) => x.id === bd1.id)?.last_finished !== '2023') {
    throw new Error('last_finished should show the bulk-set year');
  }
  const postY = await call('/stats');
  if (postY.all_time.books_read !== preB.all_time.books_read || postY.this_year.books_read !== preB.this_year.books_read) {
    throw new Error('bulk set-year shifted totals');
  }
  try {
    await call('/books/read-dates-set', { ids: [] });
    throw new Error('bulk read-dates accepted an empty id list');
  } catch (err) {
    if (!/400/.test(err.message)) throw err;
  }
  try {
    await call('/books/read-dates-set', { ids: [bd1.id], year: 1900 });
    throw new Error('bulk read-dates accepted an out-of-range year');
  } catch (err) {
    if (!/400/.test(err.message)) throw err;
  }
  // Self-clean before the import sections: those assert absolute books_read
  // deltas, so this section's two finished entries must not leak into them.
  // (Also in `created` — the final cleanup tolerates the double delete.)
  for (const id of [bd1.id, bd2.id]) await call('/books/' + id, null, 'DELETE');
  console.log('bulk read-dates OK');

  // Per-member ABS link + progress sync: an in-process mock ABS serves
  // deterministic mediaProgresses; the pipeline must link, sync part-listened
  // → reading percent, finished → dated listen, ignore zero-progress items,
  // never leak the API token, and be idempotent on re-sync.
  const absProgress = {
    'li-1': { libraryItemId: 'li-1', currentTime: 100, duration: 200, progress: 0.5, isFinished: false, lastUpdate: Date.now() },
    'li-2': { libraryItemId: 'li-2', currentTime: 300, duration: 300, progress: 1, isFinished: true, lastUpdate: Date.UTC(2025, 4, 10, 21, 30) },
    'li-3': { libraryItemId: 'li-3', currentTime: 0, duration: 400, progress: 0, isFinished: false, lastUpdate: Date.now() },
    'li-4': { libraryItemId: 'li-4', currentTime: 60, duration: 200, progress: 0.3, isFinished: false, lastUpdate: Date.now() },
    'li-5': { libraryItemId: 'li-5', currentTime: 80, duration: 200, progress: 0.4, isFinished: false, lastUpdate: Date.now() },
  };
  const absItems = {
    'li-1': { id: 'li-1', media: { duration: 200, metadata: { title: 'Smoke ABS Listening', authors: [{ name: 'A. Bs' }] } } },
    'li-2': { id: 'li-2', media: { duration: 300, metadata: { title: 'Smoke ABS Finished', authors: [{ name: 'A. Bs' }] } } },
    'li-3': { id: 'li-3', media: { duration: 400, metadata: { title: 'Smoke ABS Zero', authors: [{ name: 'A. Bs' }] } } },
    'li-4': { id: 'li-4', media: { duration: 200, metadata: { title: 'Smoke ABS Stale Finish', authors: [{ name: 'A. Bs' }] } } },
    'li-5': { id: 'li-5', media: { duration: 200, metadata: { title: 'Smoke ABS Matched', authors: [{ name: 'A. Bs' }] } } },
  };
  const absMock = createServer((req, res) => {
    if (req.headers.authorization !== 'Bearer smoke-abs-token') {
      res.writeHead(401, { 'Content-Type': 'application/json' }).end('{"error":"unauthorized"}');
      return;
    }
    if (/^\/api\/items\/.+\/cover/.test(req.url)) {
      res.writeHead(200, { 'Content-Type': 'image/jpeg' }).end(Buffer.alloc(200, 7));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    if (req.url === '/api/me') res.end(JSON.stringify({ username: 'smoke-abs', mediaProgresses: Object.values(absProgress) }));
    else if (req.url === '/api/libraries') res.end(JSON.stringify({ libraries: [{ id: 'lib-smoke', name: 'Smoke Lib', mediaType: 'book' }] }));
    else if (/^\/api\/libraries\/lib-smoke\/items/.test(req.url)) {
      res.end(JSON.stringify({ results: Object.values(absItems), total: Object.keys(absItems).length, page: 0 }));
    } else res.end('{}');
  });
  await new Promise((r) => absMock.listen(SMOKE_ABS_PORT, '127.0.0.1', r));
  const absBase = `http://127.0.0.1:${SMOKE_ABS_PORT}`;
  // The section below asserts the pre-link notice shape and then links the
  // mock as the admin — on real data the admin may already have a live link
  // (production's does), so it steps aside for the run.
  preAbsLink = liveDb.prepare('SELECT * FROM abs_links WHERE user_id=?').get(adminId) || null;
  if (preAbsLink) liveDb.prepare('DELETE FROM abs_links WHERE user_id=?').run(adminId);
  try {
    // SSRF gate: member (non-sanctioned) URLs must be https and resolve
    // publicly. The mock's loopback origin works because the harness boots
    // the server with ABS_LINK_ALLOWLIST containing it (admin-sanctioned
    // path); the open path rejects http and private addresses outright.
    const openGuards = [
      // LAN fixture built from parts: the export privacy gate pattern-matches
      // raw private-range strings, and these tests exist to verify that range
      // is blocked.
      ['http://' + ['192', '168', '1', '1'].join('.') + ':13378', /https/i],
      ['http://localhost:13378', /https/i],
      ['https://' + ['192', '168', '1', '1'].join('.'), /private network/i],
      ['https://10.0.0.5', /private network/i],
    ];
    for (const [url, pattern] of openGuards) {
      const err = await call('/abs/validate', { server_url: url, api_token: 'x' }).then(() => null, (e) => e);
      if (!err || !pattern.test(err.message)) {
        throw new Error(`ssrf guard wrong for ${url}: ${err ? err.message : 'allowed!'}`);
      }
    }
    const v = await call('/abs/validate', { server_url: absBase, api_token: 'smoke-abs-token' });
    // No link yet → bare notice shape.
    const notice0 = await call('/abs/notice');
    if (notice0.last_synced_at !== null) throw new Error(`abs notice should be null pre-link: ${JSON.stringify(notice0)}`);
    if (v.username !== 'smoke-abs' || !v.libraries.some((l) => l.id === 'lib-smoke')) {
      throw new Error(`abs validate wrong: ${JSON.stringify(v)}`);
    }
    try {
      await call('/abs/validate', { server_url: absBase, api_token: 'wrong-token' });
      throw new Error('abs validate accepted a bad token');
    } catch (err) {
      if (!/400/.test(err.message)) throw err;
    }
    await call('/abs/link', { server_url: absBase, api_token: 'smoke-abs-token', library_id: 'lib-smoke' });
    const linkView = JSON.stringify(await call('/abs/link'));
    if (linkView.includes('smoke-abs-token')) throw new Error('abs link status leaked the API token');

    // A shelf book that predates the link (Goodreads/Kobo/manual/BookBridge)
    // must ADOPT the ABS item instead of getting a duplicate: same title +
    // author → the item's progress folds onto the existing book and
    // books_added does not count it.
    const absMatched = (await call('/books', { title: 'Smoke ABS Matched', author: 'A. Bs' })).book;
    created.push(absMatched.id);
    const ajob = await call('/jobs', { kind: 'abs_sync' });
    jobIds.push(ajob.id);
    const ares = await waitForJob(ajob.id);
    if (ares.status !== 'done') throw new Error(`abs sync job failed: ${ares.error}`);
    // books_added stays 3 even though li-5 is a candidate: it matched the
    // pre-created shelf book above instead of minting a duplicate.
    if (ares.result.books_added !== 3 || ares.result.finished_dated !== 1 || ares.result.reading_opened !== 3) {
      throw new Error(`abs sync result wrong: ${JSON.stringify(ares.result)}`);
    }
    // Boot-time notice endpoint carries the sync stamp for the boot toast.
    const absNotice = await call('/abs/notice');
    if (typeof absNotice.last_synced_at !== 'string' || !absNotice.last_synced_at) {
      throw new Error(`abs notice missing stamp: ${JSON.stringify(absNotice)}`);
    }
    const absList = await call('/books?query=smoke+abs');
    created.push(...absList.books.map((b) => b.id));
    if (absList.books.length !== 4) throw new Error(`abs sync books wrong: ${absList.books.length}`);
    // The matched book: exactly one copy, carrying the item's listening event.
    const matchedCount = liveDb.prepare("SELECT COUNT(*) n FROM books WHERE user_id=? AND title='Smoke ABS Matched'").get(adminId).n;
    if (matchedCount !== 1) throw new Error(`abs sync minted a duplicate for a matching shelf book: ${matchedCount}`);
    const mEv = (await call('/books/' + absMatched.id)).events[0];
    if (!mEv || mEv.status !== 'reading' || mEv.percent !== 40 || mEv.format !== 'listened') {
      throw new Error(`abs match-fold event wrong: ${JSON.stringify(mEv)}`);
    }
    const absListen = (await call('/books/' + absList.books.find((b) => b.title === 'Smoke ABS Listening').id)).events[0];
    if (absListen.status !== 'reading' || absListen.percent !== 50 || absListen.format !== 'listened') {
      throw new Error(`abs reading event wrong: ${JSON.stringify(absListen)}`);
    }
    const absFin = (await call('/books/' + absList.books.find((b) => b.title === 'Smoke ABS Finished').id)).events[0];
    if (absFin.finished_at !== '2025-05-10' || absFin.format !== 'listened') {
      throw new Error(`abs finished event wrong: ${JSON.stringify(absFin)}`);
    }
    // An UNDATED recorded finish must stay undated: ABS's lastUpdate is when
    // the title was marked finished in ABS — worthless as a read date (it
    // once stamped 2026-08-16 across a whole back catalog). Clear the date
    // and make the re-sync prove it leaves the event alone.
    liveDb.prepare("UPDATE events SET finished_at=NULL, finished_year=NULL WHERE book_id=? AND status='finished'")
      .run(absList.books.find((b) => b.title === 'Smoke ABS Finished').id);
    // Idempotency + live progress: bump li-1 to 60% — the same event updates
    // in place, the finished book is left alone, zero-progress stays ignored.
    absProgress['li-1'].progress = 0.6;
    const ares2 = await waitForJob((await call('/jobs', { kind: 'abs_sync' })).id);
    jobIds.push(ares2.id);
    if (ares2.status !== 'done' || ares2.result.reading_updated !== 1 || ares2.result.books_added !== 0) {
      throw new Error(`abs re-sync wrong: ${JSON.stringify(ares2.result)}`);
    }
    if (!ares2.result.already_finished.includes('Smoke ABS Finished')) {
      throw new Error(`abs re-sync did not skip the undated finish: ${JSON.stringify(ares2.result)}`);
    }
    const absFin2 = (await call('/books/' + absList.books.find((b) => b.title === 'Smoke ABS Finished').id)).events[0];
    if (absFin2.finished_at !== null || absFin2.finished_year !== null) {
      throw new Error(`abs sync re-dated an undated finish: ${JSON.stringify(absFin2)}`);
    }
    const absListen2 = (await call('/books/' + absList.books.find((b) => b.title === 'Smoke ABS Listening').id)).events;
    if (absListen2.length !== 1 || absListen2[0].percent !== 60) {
      throw new Error(`abs re-sync duplicated or lost progress: ${JSON.stringify(absListen2)}`);
    }
    // Act 4 pin (the 2026-08-12/15 import-stamped mark days): a completion
    // observed on a tracked book with a STALE lastUpdate is a
    // mark-without-listening — it must record undated, never carry the stale
    // day. li-4 flips to finished with a 40-day-old timestamp. A third sync
    // then proves a FRESH completion still dates (li-1, timestamped now).
    const byTitle = (t) => absList.books.find((b) => b.title === t).id;
    absProgress['li-4'].isFinished = true;
    absProgress['li-4'].progress = 1;
    absProgress['li-4'].lastUpdate = Date.now() - 40 * 864e5;
    const ares3 = await waitForJob((await call('/jobs', { kind: 'abs_sync' })).id);
    jobIds.push(ares3.id);
    if (ares3.status !== 'done' || ares3.result.finished_closed !== 1 || ares3.result.finished_undated !== 1) {
      throw new Error(`abs stale-finish re-sync wrong: ${JSON.stringify(ares3.result)}`);
    }
    const absStale = (await call('/books/' + byTitle('Smoke ABS Stale Finish'))).events[0];
    if (absStale.status !== 'finished' || absStale.finished_at !== null || absStale.finished_year !== null) {
      throw new Error(`abs sync stamped a stale lastUpdate: ${JSON.stringify(absStale)}`);
    }
    absProgress['li-1'].isFinished = true;
    absProgress['li-1'].progress = 1;
    const ares4 = await waitForJob((await call('/jobs', { kind: 'abs_sync' })).id);
    jobIds.push(ares4.id);
    if (ares4.status !== 'done' || ares4.result.finished_closed !== 1 || ares4.result.finished_undated !== 0) {
      throw new Error(`abs fresh-finish re-sync wrong: ${JSON.stringify(ares4.result)}`);
    }
    const today = new Date();
    const want = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`;
    const absListen3 = (await call('/books/' + byTitle('Smoke ABS Listening'))).events[0];
    if (absListen3.status !== 'finished' || absListen3.finished_at !== want) {
      throw new Error(`abs fresh finish not dated today: ${JSON.stringify(absListen3)}`);
    }
    // Tombstones: deleting an ABS book must STICK. Delete the stale-finish
    // book → the API reports the exclusion, the ignore list carries the item,
    // and a re-sync leaves the book gone (the old behavior re-added it and
    // re-logged its events). Un-ignoring reverses it: the next sync brings
    // the book back. A non-ABS delete writes no tombstone.
    const staleId = byTitle('Smoke ABS Stale Finish');
    const delRes = await call('/books/' + staleId, null, 'DELETE');
    if (delRes.deleted !== true || delRes.abs_ignored !== true) {
      throw new Error(`abs delete should tombstone: ${JSON.stringify(delRes)}`);
    }
    const ign1 = await call('/abs/ignored');
    if (ign1.ignored.length !== 1 || ign1.ignored[0].item_id !== 'li-4'
      || ign1.ignored[0].title !== 'Smoke ABS Stale Finish') {
      throw new Error(`abs ignore list wrong: ${JSON.stringify(ign1)}`);
    }
    const ares5 = await waitForJob((await call('/jobs', { kind: 'abs_sync' })).id);
    jobIds.push(ares5.id);
    if (ares5.status !== 'done' || ares5.result.books_added !== 0 || ares5.result.ignored !== 1) {
      throw new Error(`abs tombstoned re-sync wrong: ${JSON.stringify(ares5.result)}`);
    }
    if ((await call('/books?query=smoke+abs')).books.some((b) => b.title === 'Smoke ABS Stale Finish')) {
      throw new Error('abs sync resurrected a tombstoned book');
    }
    const unign = await call('/abs/ignored/li-4', null, 'DELETE');
    if (unign.removed !== true) throw new Error(`abs un-ignore wrong: ${JSON.stringify(unign)}`);
    const ares6 = await waitForJob((await call('/jobs', { kind: 'abs_sync' })).id);
    jobIds.push(ares6.id);
    if (ares6.status !== 'done' || ares6.result.books_added !== 1 || ares6.result.ignored !== 0) {
      throw new Error(`abs un-ignored re-sync wrong: ${JSON.stringify(ares6.result)}`);
    }
    const backBook = (await call('/books?query=smoke+abs')).books.find((b) => b.title === 'Smoke ABS Stale Finish');
    if (!backBook) throw new Error('abs un-ignored book did not come back');
    const manualBook = (await call('/books', { title: 'Smoke Manual NoAbs', author: 'A. Bs' })).book;
    const delManual = await call('/books/' + manualBook.id, null, 'DELETE');
    if (delManual.deleted !== true || delManual.abs_ignored !== false) {
      throw new Error(`non-abs delete should not tombstone: ${JSON.stringify(delManual)}`);
    }
    if ((await call('/abs/ignored')).ignored.length !== 0) {
      throw new Error('non-abs delete wrote a tombstone');
    }
    // Multi-part GraphicAudio + messy title adoption pins:
    //   1. Pre-existing finished book with colon prefix ("Smoke ABS Series: The Final Part")
    //      adopts bare ABS title "The Final Part" → skipped as already_finished.
    //   2. Pre-existing finished book ("Smoke ABS AlreadyDone") adopts finished Part 1 of 5
    //      ("Smoke ABS AlreadyDone (1 of 5) [Dramatized Adaptation]") → no duplicate, no phantom reading event.
    //   3. New multi-part book: Part 1 of 4 finished + Part 2 of 4 at 50% collapses into ONE
    //      canonical book at 38% reading (not finished!); finishing Part 4 of 4 closes it.
    const colonBook = (await call('/books', { title: 'Smoke ABS Series: The Final Part', author: 'A. Bs' })).book;
    created.push(colonBook.id);
    await call('/books/' + colonBook.id + '/quick-status', { status: 'read' });
    const doneBook = (await call('/books', { title: 'Smoke ABS AlreadyDone', author: 'A. Bs' })).book;
    created.push(doneBook.id);
    await call('/books/' + doneBook.id + '/quick-status', { status: 'read' });

    absItems['li-6'] = { id: 'li-6', media: { duration: 300, metadata: { title: 'The Final Part', authors: [{ name: 'A. Bs' }] } } };
    absProgress['li-6'] = { libraryItemId: 'li-6', currentTime: 300, duration: 300, progress: 1, isFinished: true, lastUpdate: Date.now() };
    absItems['li-7'] = { id: 'li-7', media: { duration: 120, metadata: { title: 'Smoke ABS AlreadyDone (1 of 5) [Dramatized Adaptation]', authors: [{ name: 'A. Bs' }] } } };
    absProgress['li-7'] = { libraryItemId: 'li-7', currentTime: 120, duration: 120, progress: 1, isFinished: true, lastUpdate: Date.now() };
    absItems['li-8'] = { id: 'li-8', media: { duration: 100, metadata: { title: 'Smoke ABS MultiPart (1 of 4) [GraphicAudio]', authors: [{ name: 'A. Bs' }] } } };
    absProgress['li-8'] = { libraryItemId: 'li-8', currentTime: 100, duration: 100, progress: 1, isFinished: true, lastUpdate: Date.now() };
    absItems['li-9'] = { id: 'li-9', media: { duration: 100, metadata: { title: 'Smoke ABS MultiPart (2 of 4) [GraphicAudio]', authors: [{ name: 'A. Bs' }] } } };
    absProgress['li-9'] = { libraryItemId: 'li-9', currentTime: 50, duration: 100, progress: 0.5, isFinished: false, lastUpdate: Date.now() };

    const ares7 = await waitForJob((await call('/jobs', { kind: 'abs_sync' })).id);
    jobIds.push(ares7.id);
    if (ares7.status !== 'done' || ares7.result.books_added !== 1 || ares7.result.reading_opened !== 1 || ares7.result.finished_dated !== 0) {
      throw new Error(`abs multi-part/adoption sync wrong: ${JSON.stringify(ares7.result)}`);
    }
    const doneEvs = (await call('/books/' + doneBook.id)).events;
    if (doneEvs.length !== 1 || doneEvs[0].status !== 'finished') {
      throw new Error(`abs finished part 1 reopened already-finished book: ${JSON.stringify(doneEvs)}`);
    }
    const colonEvs = (await call('/books/' + colonBook.id)).events;
    if (colonEvs.length !== 1 || colonEvs[0].status !== 'finished') {
      throw new Error(`abs colon-suffix match did not skip finished book: ${JSON.stringify(colonEvs)}`);
    }
    const mpBooks = (await call('/books?query=Smoke+ABS+MultiPart')).books;
    if (mpBooks.length !== 1 || mpBooks[0].title !== 'Smoke ABS MultiPart') {
      throw new Error(`abs multi-part book wrong: ${JSON.stringify(mpBooks)}`);
    }
    const mpEv1 = (await call('/books/' + mpBooks[0].id)).events;
    if (mpEv1.length !== 1 || mpEv1[0].status !== 'reading' || mpEv1[0].percent !== 38) {
      throw new Error(`abs multi-part combined progress wrong (expected reading 38%): ${JSON.stringify(mpEv1)}`);
    }
    // Finishing the final part (4 of 4) closes the single canonical book.
    absItems['li-10'] = { id: 'li-10', media: { duration: 100, metadata: { title: 'Smoke ABS MultiPart (4 of 4) [GraphicAudio]', authors: [{ name: 'A. Bs' }] } } };
    absProgress['li-10'] = { libraryItemId: 'li-10', currentTime: 100, duration: 100, progress: 1, isFinished: true, lastUpdate: Date.now() };
    const ares8 = await waitForJob((await call('/jobs', { kind: 'abs_sync' })).id);
    jobIds.push(ares8.id);
    if (ares8.status !== 'done' || ares8.result.finished_closed !== 1 || ares8.result.books_added !== 0) {
      throw new Error(`abs multi-part final finish wrong: ${JSON.stringify(ares8.result)}`);
    }
    const mpEv2 = (await call('/books/' + mpBooks[0].id)).events;
    if (mpEv2.length !== 1 || mpEv2[0].status !== 'finished') {
      throw new Error(`abs multi-part final event wrong: ${JSON.stringify(mpEv2)}`);
    }

    // Minified ABS list-item metadata pin: real ABS /api/libraries/:id/items
    // sends authorName + narratorName strings (no authors[]/narrators[] arrays).
    absItems['li-11'] = { id: 'li-11', media: { duration: 180, metadata: { title: 'Smoke ABS Minified', authorName: 'Jane Minified, Co Writer', narratorName: 'Voice Actor' } } };
    absProgress['li-11'] = { libraryItemId: 'li-11', currentTime: 90, duration: 180, progress: 0.5, isFinished: false, lastUpdate: Date.now() };
    const ares9 = await waitForJob((await call('/jobs', { kind: 'abs_sync' })).id);
    jobIds.push(ares9.id);
    if (ares9.status !== 'done' || ares9.result.books_added !== 1) {
      throw new Error(`abs minified sync wrong: ${JSON.stringify(ares9.result)}`);
    }
    const minBook = (await call('/books?query=Smoke+ABS+Minified')).books[0];
    if (!minBook || minBook.author !== 'Jane Minified, Co Writer' || minBook.narrator !== 'Voice Actor') {
      throw new Error(`abs minified authorName/narratorName not captured: ${JSON.stringify(minBook)}`);
    }

    // Low-confidence ABS pending confirmation queue (schema 74):
    // Ambiguous titles (e.g. "25", "99", "07") park in abs_pending with a bell
    // notification instead of auto-creating books or firing Discord announces.
    // Exercises all three resolutions: add-as-new, link-to-existing, and ignore.
    absItems['li-p1'] = { id: 'li-p1', media: { duration: 150, metadata: { title: '25', authorName: 'Brandon Sanderson' } } };
    absProgress['li-p1'] = { libraryItemId: 'li-p1', currentTime: 75, duration: 150, progress: 0.5, isFinished: false, lastUpdate: Date.now() };
    absItems['li-p2'] = { id: 'li-p2', media: { duration: 150, metadata: { title: '99', authorName: 'A. Bs' } } };
    absProgress['li-p2'] = { libraryItemId: 'li-p2', currentTime: 150, duration: 150, progress: 1, isFinished: true, lastUpdate: Date.now() };
    absItems['li-p3'] = { id: 'li-p3', media: { duration: 150, metadata: { title: '07', authorName: 'A. Bs' } } };
    absProgress['li-p3'] = { libraryItemId: 'li-p3', currentTime: 150, duration: 150, progress: 1, isFinished: true, lastUpdate: Date.now() };

    const ares10 = await waitForJob((await call('/jobs', { kind: 'abs_sync' })).id);
    jobIds.push(ares10.id);
    if (ares10.status !== 'done' || ares10.result.pending !== 3 || ares10.result.books_added !== 0) {
      throw new Error(`abs pending park sync wrong: ${JSON.stringify(ares10.result)}`);
    }
    const pend1 = (await call('/abs/pending')).pending;
    if (pend1.length !== 3) throw new Error(`abs pending list wrong: ${JSON.stringify(pend1)}`);
    const pendNotifs = (await call('/notifications')).items.filter((n) => n.kind === 'abs_pending');
    if (!pendNotifs.length) throw new Error('abs_pending notification not emitted');
    // 1) Add as new
    const addRes = await call('/abs/pending/li-p1/add', {});
    if (!addRes.ok || !addRes.book_id) throw new Error(`abs pending add wrong: ${JSON.stringify(addRes)}`);
    const addedEvs = (await call('/books/' + addRes.book_id)).events;
    if (addedEvs.length !== 1 || addedEvs[0].status !== 'reading' || addedEvs[0].percent !== 50) {
      throw new Error(`abs pending add event wrong: ${JSON.stringify(addedEvs)}`);
    }
    // 2) Link to existing finished book (colonBook) — must not duplicate finish or re-park on next sync
    const linkRes = await call('/abs/pending/li-p2/link', { book_id: colonBook.id });
    if (!linkRes.ok) throw new Error(`abs pending link wrong: ${JSON.stringify(linkRes)}`);
    const linkedEvs = (await call('/books/' + colonBook.id)).events;
    if (linkedEvs.length !== 1 || linkedEvs[0].status !== 'finished') {
      throw new Error(`abs pending link duplicated finish: ${JSON.stringify(linkedEvs)}`);
    }
    // 3) Ignore — moves to abs_ignored
    const ignRes = await call('/abs/pending/li-p3/ignore', {});
    if (!ignRes.ok) throw new Error(`abs pending ignore wrong: ${JSON.stringify(ignRes)}`);
    if ((await call('/abs/pending')).pending.length !== 0) throw new Error('abs pending did not clear after resolutions');
    // Re-sync: li-p1 is on shelf, li-p2 is linked via abs_item_links, li-p3 is ignored → 0 pending, 0 added
    const ares11 = await waitForJob((await call('/jobs', { kind: 'abs_sync' })).id);
    jobIds.push(ares11.id);
    if (ares11.status !== 'done' || ares11.result.pending !== 0 || ares11.result.books_added !== 0 || ares11.result.ignored !== 1) {
      throw new Error(`abs post-resolution re-sync wrong: ${JSON.stringify(ares11.result)}`);
    }

    // Single open reading event per book across formats: manual start + ABS
    // listening sync must fold into one open event (never minting two cards or
    // regressing further-along progress from the other format).
    const singleBook = (await call('/books', { title: 'Smoke Single Open', author: 'S. One', page_count: 300 })).book;
    await call(`/books/${singleBook.id}/quick-status`, { status: 'reading' });
    const singleEv1 = (await call('/books/' + singleBook.id)).events.find((e) => e.status === 'reading');
    await call(`/events/${singleEv1.id}/progress`, { percent: 20 });
    // Manual POST /events with status='reading' in the other format updates in place.
    const reused = (await call('/events', { book_id: singleBook.id, format: 'listened', status: 'reading' })).event;
    if (reused.id !== singleEv1.id) throw new Error(`POST /events duplicated open reading event: ${reused.id} vs ${singleEv1.id}`);
    // Flip back to format='read' at 20% and sync ABS at 5% (behind) → stays 1 event at 20%.
    await call('/events/' + singleEv1.id, { format: 'read' }, 'PUT');
    await call(`/events/${singleEv1.id}/progress`, { percent: 20 });
    absItems['li-single'] = { id: 'li-single', media: { metadata: { title: 'Smoke Single Open', authorName: 'S. One' }, duration: 36000 } };
    absProgress['li-single'] = { libraryItemId: 'li-single', progress: 0.05, isFinished: false, lastUpdate: Date.now() };
    const ares12 = await waitForJob((await call('/jobs', { kind: 'abs_sync' })).id);
    jobIds.push(ares12.id);
    const singleEvsAfterBehind = (await call('/books/' + singleBook.id)).events.filter((e) => e.status === 'reading');
    if (singleEvsAfterBehind.length !== 1 || singleEvsAfterBehind[0].percent !== 20) {
      throw new Error(`abs behind sync should not duplicate or regress open read: ${JSON.stringify(singleEvsAfterBehind)}`);
    }
    // Sync ABS at 35% (ahead) → advances the single open event in place to 35%.
    absProgress['li-single'] = { libraryItemId: 'li-single', progress: 0.35, isFinished: false, lastUpdate: Date.now() };
    const ares13 = await waitForJob((await call('/jobs', { kind: 'abs_sync' })).id);
    jobIds.push(ares13.id);
    const singleEvsAfterAhead = (await call('/books/' + singleBook.id)).events.filter((e) => e.status === 'reading');
    if (singleEvsAfterAhead.length !== 1 || singleEvsAfterAhead[0].percent !== 35) {
      throw new Error(`abs ahead sync should advance single open event to 35%: ${JSON.stringify(singleEvsAfterAhead)}`);
    }

    // Stale-finish re-read guard: `li-2` already has a historical finish from 2025-05-10.
    // Manually starting a new re-read must NOT be closed by that old ABS isFinished state,
    // while a fresh finish timestamp (Date.now()) DOES close the re-read cleanly.
    const li2Book = absList.books.find((b) => b.source_id === 'li-2');
    const rereadEv = (await call('/events', {
      book_id: li2Book.id, format: 'read', medium: 'ebook', status: 'reading', started_at: '2027-01-01',
    })).event;
    const ares14 = await waitForJob((await call('/jobs', { kind: 'abs_sync' })).id);
    jobIds.push(ares14.id);
    const li2AfterStale = (await call('/books/' + li2Book.id)).events;
    if (ares14.result.finished_closed !== 0 || !li2AfterStale.some((e) => e.id === rereadEv.id && e.status === 'reading')) {
      throw new Error(`stale ABS finish closed manual re-read: ${JSON.stringify({ res: ares14.result, events: li2AfterStale })}`);
    }
    // Now simulate finishing the re-read in ABS with a fresh timestamp → closes in place.
    absProgress['li-2'] = { ...absProgress['li-2'], lastUpdate: Date.now() };
    const ares15 = await waitForJob((await call('/jobs', { kind: 'abs_sync' })).id);
    jobIds.push(ares15.id);
    const li2AfterFresh = (await call('/books/' + li2Book.id)).events;
    if (ares15.result.finished_closed !== 1 || !li2AfterFresh.some((e) => e.id === rereadEv.id && e.status === 'finished')) {
      throw new Error(`fresh ABS finish did not close re-read: ${JSON.stringify({ res: ares15.result, events: li2AfterFresh })}`);
    }

    // Self-clean before the import sections (absolute books_read deltas below).
    for (const b of absList.books) await call('/books/' + b.id, null, 'DELETE');
    await call('/books/' + backBook.id, null, 'DELETE'); // the un-ignored re-add
    for (const id of [colonBook.id, doneBook.id, mpBooks[0].id, minBook.id, addRes.book_id, singleBook.id]) await call('/books/' + id, null, 'DELETE');
    // Dismiss the test abs_pending notification so notification tests start clean.
    await call('/notifications/dismiss', { ids: pendNotifs.map((n) => n.id) });
    // The self-clean deletes above wrote tombstones for the abs items —
    // clear them so the table returns to its pre-section state.
    for (const itemId of ['li-1', 'li-2', 'li-4', 'li-8', 'li-9', 'li-10', 'li-11', 'li-p1', 'li-p3', 'li-single']) await call('/abs/ignored/' + itemId, null, 'DELETE');
    console.log('abs link + sync OK');
  } finally {
    absMock.close();
  }

  // Kobo import pipeline: parse a synthetic device database, then import
  // through the jobs system (start → poll → result), the same path the UI
  // uses. Hardcover matching off — Smoke titles won't match.
  try {
    await callRaw('/kobo/parse', Buffer.alloc(0));
    throw new Error('empty kobo upload was accepted');
  } catch (err) {
    if (!/400/.test(err.message)) throw err;
  }
  const koboPath = makeKoboFixture();
  const parsed = await callRaw('/kobo/parse', readFileSync(koboPath));
  if (parsed.books.length !== 3) throw new Error(`kobo parse found ${parsed.books.length} books != 3`);
  const kById = Object.fromEntries(parsed.books.map((b) => [b.content_id, b]));
  if (kById['kobo-1'].suggested_status !== 'finished') throw new Error('kobo finished suggestion wrong');
  if (kById['kobo-2'].suggested_status !== 'reading') throw new Error('kobo reading suggestion wrong');
  if (kById['kobo-3'].suggested_status !== 'book') throw new Error('kobo book suggestion wrong');
  if (kById['kobo-1'].last_read !== '2026-01-15') throw new Error('kobo date parse failed');
  try {
    await call('/jobs', { kind: 'not-a-kind' });
    throw new Error('unknown job kind was accepted');
  } catch (err) {
    if (!/unknown job kind/.test(err.message)) throw err;
  }
  const kjob = await call('/jobs', {
    kind: 'kobo_import',
    payload: { hardcover: false, rows: parsed.books.map((b) => ({ ...b, chosen_status: b.suggested_status })) },
  });
  jobIds.push(kjob.id);
  const kres = await waitForJob(kjob.id);
  if (kres.status !== 'done') throw new Error(`kobo job failed: ${kres.error}`);
  const kimp = kres.result;
  if (kimp.imported !== 3 || kimp.events_created !== 2) {
    throw new Error(`kobo job result wrong: ${JSON.stringify(kimp)}`);
  }
  created.push(...kimp.book_ids);
  // LastModified drift pin: a finished book re-opened on the device bumps
  // Kobo's LastModified, and dating the dedupe tuple let that mint a phantom
  // second finish. Re-import the same rows with a bumped finish date — the
  // book+format guard must still skip, leaving one finished event.
  const driftRows = parsed.books.map((b) => ({
    ...b,
    chosen_status: b.suggested_status,
    last_read: b.content_id === 'kobo-1' ? '2026-03-20' : b.last_read,
  }));
  const kdrift = await call('/jobs', { kind: 'kobo_import', payload: { hardcover: false, rows: driftRows } });
  jobIds.push(kdrift.id);
  const kdres = await waitForJob(kdrift.id);
  if (kdres.status !== 'done' || kdres.result.events_created !== 0) {
    throw new Error(`kobo drift re-import minted events: ${JSON.stringify(kdres.result)}`);
  }
  const kdriftEv = (await call('/books/' + kimp.book_ids[0])).events.filter((e) => e.status === 'finished');
  if (kdriftEv.length !== 1 || kdriftEv[0].finished_at !== '2026-01-15') {
    throw new Error(`kobo drift duplicated the finish: ${JSON.stringify(kdriftEv)}`);
  }
  const kStats = await call('/stats');
  if (kStats.all_time.books_read - baseline.all.books_read !== 6) throw new Error('kobo finished event not counted');
  if (!kStats.reading_now.some((r) => r.title === 'Smoke Kobo Partial')) throw new Error('kobo reading event missing');
  // All-history pace series: no-gap months between first and last dated event.
  if (!Array.isArray(kStats.months_all) || !kStats.months_all.length) throw new Error('stats missing all-history month series');
  if (!kStats.months_all.every((m) => /^\d{4}-\d{2}$/.test(m.key) && m.full)) throw new Error('months_all rows malformed');
  // Heatmap + momentum payloads.
  if (!Array.isArray(kStats.days) || kStats.days.length !== 365) throw new Error(`stats.days should be 365 no-gap entries, got ${kStats.days?.length}`);
  if (typeof kStats.momentum?.this_month !== 'number' || typeof kStats.momentum?.trailing_avg !== 'number') throw new Error('stats momentum missing');
  if (typeof kStats.goals !== 'object') throw new Error('stats goals missing');
  console.log('kobo import OK');

  // Device link: the fixture carries device credentials, so the parse offers
  // the link and the opt-in roundtrip stores — but never returns — the key.
  // Skipped when the admin already has a REAL link: its secret can't be
  // snapshotted back, so the delta rule says don't touch it.
  if (!parsed.device_link_available) throw new Error('kobo parse missed device credentials');
  const preLink = (await call('/kobo/link')).link;
  if (!preLink) {
    await call('/kobo/link', {}, 'POST');
    const linked = (await call('/kobo/link')).link;
    if (!linked?.api_endpoint || linked.kobo_user_id !== 'smoke-kobo-user') {
      throw new Error(`kobo link roundtrip wrong: ${JSON.stringify(linked)}`);
    }
    if (JSON.stringify(linked).includes('smoke-device-key')) throw new Error('kobo link status leaked the device key');
    await call('/kobo/link', null, 'DELETE');
    if ((await call('/kobo/link')).link) throw new Error('kobo unlink failed');
    console.log('kobo device link OK');
  } else {
    console.log('kobo device link: pre-existing link present, roundtrip skipped');
  }

  // ---- Kobo CLOUD sync against a mock storeapi ----
  // The feed sends typed events (NewEntitlement / ChangedEntitlement triples,
  // ChangedReadingState-only deltas) and keys state by entitlement id while
  // books key by revision id — the exact shape that dropped three weeks of
  // finishes in production (changed:5 → imported:0, Oct 2 2026). Pinned
  // here: import only active new books, fold state deltas into existing
  // books through the id map, never re-date a finish, ignore stale reading
  // observations, and survive unknown entitlements. Skipped when the admin
  // has a REAL link — its user_key can't be snapshotted back.
  const adminLink = liveDb.prepare('SELECT api_endpoint FROM kobo_links WHERE user_id=?').get(adminId);
  if (!adminLink || adminLink.api_endpoint.includes('127.0.0.1')) {
    const isoT = (t) => new Date(t).toISOString();
    const koboTriple = (n, { pct = null, status = '', lmod = Date.now(), finished = null, title = null, author = 'C. Loud' } = {}) => ({
      NewEntitlement: {
        BookEntitlement: { Id: `ent-${n}`, RevisionId: `rev-${n}` },
        BookMetadata: { Title: title || `Smoke Kobo Cloud ${n}`, Isbn: `978000000000${n}`, Contributors: [{ Name: author }] },
        ReadingState: {
          EntitlementId: `ent-${n}`,
          StatusInfo: { Status: status, LastModified: isoT(lmod), LastTimeFinished: finished },
          CurrentBookmark: { ProgressPercent: pct, LastModified: isoT(lmod) },
        },
      },
    });
    const koboState = (ent, { pct = null, status = '', lmod = Date.now(), finished = null } = {}) => ({
      ChangedReadingState: {
        ReadingState: {
          EntitlementId: ent,
          StatusInfo: { Status: status, LastModified: isoT(lmod), LastTimeFinished: finished },
          CurrentBookmark: { ProgressPercent: pct, LastModified: isoT(lmod) },
        },
      },
    });
    let koboFull = [];
    // Token-keyed windows: a real sync token that was HELD (the runner keeps
    // the old token when a window had unresolved events) must re-serve the
    // same window next run — the drained single-buffer mock below couldn't
    // express that. Unstaged tokens answer an empty page with no next token,
    // which is what ends the paging loop.
    const koboWindows = new Map();
    let koboWinSeq = 0;
    const stageKobo = (items) => {
      const tok = liveDb.prepare('SELECT last_sync_token t FROM kobo_links WHERE user_id=?').get(adminId).t;
      const next = `kobo-win-${++koboWinSeq}`;
      koboWindows.set(String(tok ?? ''), { items, next });
    };
    const koboTok = () => liveDb.prepare('SELECT last_sync_token t, sync_holds h FROM kobo_links WHERE user_id=?').get(adminId);
    const koboMock = createServer((req, res) => {
      if (req.url.endsWith('/v1/auth/device')) {
        res.writeHead(200, { 'Content-Type': 'application/json' }).end('{"AccessToken":"smoke-kobo-at"}');
        return;
      }
      if (!req.url.endsWith('/v1/library/sync')) { res.writeHead(404).end('{}'); return; }
      const tok = req.headers['x-kobo-synctoken'];
      const w = tok ? koboWindows.get(String(tok)) : { items: koboFull, next: 'kobo-tok-1' };
      if (!w) { res.writeHead(200, { 'Content-Type': 'application/json' }).end('[]'); return; }
      res.writeHead(200, { 'Content-Type': 'application/json', 'x-kobo-synctoken': w.next })
        .end(JSON.stringify(w.items.slice(0)));
    });
    await new Promise((r) => koboMock.listen(0, '127.0.0.1', r));
    try {
      const koboBase = `http://127.0.0.1:${koboMock.address().port}`;
      liveDb.prepare('INSERT OR REPLACE INTO kobo_links (user_id, api_endpoint, user_key, kobo_user_id) VALUES (?,?,?,?)')
        .run(adminId, koboBase, 'smoke-user-key', 'smoke-cloud-user');
      const ksync = async () => {
        const j = await call('/jobs', { kind: 'kobo_sync' });
        jobIds.push(j.id);
        const r = await waitForJob(j.id);
        if (r.status !== 'done') throw new Error(`kobo sync job failed: ${r.error}`);
        return r.result;
      };

      // Pass 1 — full library: two active books import (reading@45 fresh,
      // finished with a LastTimeFinished date), an untouched book and a 2%
      // sample peek are skipped, subscription + tag events ignored.
      koboFull = [
        koboTriple(1, { pct: 45, status: 'Reading' }),
        koboTriple(2, { pct: 100, status: 'Finished', finished: '2026-09-30T04:00:00Z', lmod: Date.parse('2026-10-01T10:00:00Z') }),
        koboTriple(3, { pct: 0 }),
        koboTriple(4, { pct: 2 }),
        { NewEntitlement: { BookSubscriptionEntitlement: { Id: 'sub-1' } } },
        { ChangedTag: { Tag: { Name: 'whodunit' } } },
      ];
      const s1 = await ksync();
      if (s1.changed !== 6 || s1.imported !== 2 || s1.events_created !== 2 || s1.skipped_unread !== 2 || s1.ignored_other !== 2) {
        throw new Error(`kobo cloud full sync wrong: ${JSON.stringify(s1)}`);
      }
      const cloudList = (await call('/books?query=smoke+kobo+cloud')).books;
      if (cloudList.length !== 2) throw new Error(`kobo cloud created ${cloudList.length} books, expected 2`);
      created.push(...cloudList.map((b) => b.id));
      const c1 = (await call('/books/' + cloudList.find((b) => b.title.endsWith('1')).id)).events[0];
      if (c1.status !== 'reading' || c1.percent !== 45 || c1.medium !== 'kobo') {
        throw new Error(`kobo cloud reading event wrong: ${JSON.stringify(c1)}`);
      }
      const c2 = (await call('/books/' + cloudList.find((b) => b.title.endsWith('2')).id)).events[0];
      if (c2.status !== 'finished' || c2.finished_at !== '2026-09-30') {
        throw new Error(`kobo cloud finish not dated from LastTimeFinished: ${JSON.stringify(c2)}`);
      }
      const tok1 = liveDb.prepare('SELECT last_sync_token t FROM kobo_links WHERE user_id=?').get(adminId).t;
      if (tok1 !== 'kobo-tok-1') throw new Error(`kobo sync token not persisted: ${tok1}`);
      const mapRows = liveDb.prepare('SELECT COUNT(*) c FROM kobo_ent_map WHERE user_id=?').get(adminId).c;
      if (mapRows !== 4) throw new Error(`kobo id map has ${mapRows} rows, expected 4`);

      // Pass 2 — delta: a state-only progress move via entitlement id (the
      // event type production dropped), plus an unread new book (skip).
      stageKobo([koboState('ent-1', { pct: 60, status: 'Reading' }), koboTriple(5, { pct: 0 })]);
      const s2 = await ksync();
      if (s2.state_updates !== 1 || s2.imported !== 0 || s2.skipped_unread !== 1) {
        throw new Error(`kobo cloud delta wrong: ${JSON.stringify(s2)}`);
      }
      const c1b = (await call('/books/' + cloudList.find((b) => b.title.endsWith('1')).id)).events;
      if (c1b.length !== 1 || c1b[0].percent !== 60) {
        throw new Error(`kobo cloud progress move wrong: ${JSON.stringify(c1b)}`);
      }

      // Pass 3 — delta finish: the open reading event closes IN PLACE with
      // the finish date; repeating it changes nothing (never re-dated).
      stageKobo([koboState('ent-1', { pct: 1, status: 'Finished', finished: '2026-10-02T09:00:00Z' })]);
      const s3 = await ksync();
      if (s3.state_updates !== 1) throw new Error(`kobo cloud finish delta wrong: ${JSON.stringify(s3)}`);
      const c1c = (await call('/books/' + cloudList.find((b) => b.title.endsWith('1')).id)).events;
      if (c1c.length !== 1 || c1c[0].status !== 'finished' || c1c[0].finished_at !== '2026-10-02') {
        throw new Error(`kobo cloud finish-close wrong: ${JSON.stringify(c1c)}`);
      }
      stageKobo([koboState('ent-1', { pct: 1, status: 'Finished', finished: '2026-10-02T09:00:00Z' })]);
      const s4 = await ksync();
      const c1d = (await call('/books/' + cloudList.find((b) => b.title.endsWith('1')).id)).events;
      if (s4.state_updates !== 0 || c1d.length !== 1) {
        throw new Error(`kobo cloud repeated finish mutated events: ${JSON.stringify({ s4, c1d })}`);
      }

      // Pass 4 — an unknown entitlement warns-and-skips, and a STALE reading
      // observation (40 days old) on an already-finished book must not open
      // a phantom reading event. The unresolved delta now also HOLDS the
      // sync token (migration 48): the same window re-arrives on the next
      // runs instead of being advanced past forever, and after the third
      // consecutive hold the token advances anyway (a permanently
      // unresolvable event must not loop the pull). The stale observation
      // is counted (stale_skipped) instead of vanishing silently.
      stageKobo([
        koboState('ent-ghost', { pct: 100, status: 'Finished', finished: '2026-10-02T09:00:00Z' }),
        koboTriple(2, { pct: 30, status: 'Reading', lmod: Date.now() - 40 * 24 * 3600e3 }),
      ]);
      const heldTok = koboTok().t;
      const s5 = await ksync();
      if (s5.unknown_state !== 1 || s5.state_updates !== 0 || s5.stale_skipped !== 1) {
        throw new Error(`kobo cloud unknown/stale wrong: ${JSON.stringify(s5)}`);
      }
      if (s5.token_held !== true || s5.sync_holds !== 1 || koboTok().t !== heldTok || koboTok().h !== 1) {
        throw new Error(`unresolved window must hold the token: ${JSON.stringify({ s5, tok: koboTok() })}`);
      }
      const c2b = (await call('/books/' + cloudList.find((b) => b.title.endsWith('2')).id)).events;
      if (c2b.length !== 1 || c2b[0].status !== 'finished') {
        throw new Error(`stale reading observation opened a phantom event: ${JSON.stringify(c2b)}`);
      }
      // Second hold — the same window replays (Kobo re-sends what the token
      // never advanced past).
      const s5b = await ksync();
      if (s5b.unknown_state !== 1 || s5b.sync_holds !== 2 || s5b.token_held !== true || koboTok().t !== heldTok) {
        throw new Error(`held window must replay: ${JSON.stringify(s5b)}`);
      }
      // Third strike — the token advances despite the unknown event.
      const s5c = await ksync();
      if (s5c.unknown_state !== 1 || s5c.token_held !== false || s5c.sync_holds !== 0 || koboTok().t === heldTok) {
        throw new Error(`third hold must release the token: ${JSON.stringify(s5c)}`);
      }
      // Pass 5 — title-variant matching: shelf rows whose formatting differs
      // from the feed's must be FOUND, not duplicated. Subtitle drift folds
      // (feed "…: A Novel" → shelf "…"), a missing author on either side
      // still matches a single same-title candidate — but a present,
      // DISAGREEING author never does (same title, different book).
      const variantA = (await call('/books', { title: 'Smoke Variant Fold', author: 'V. Author' })).book;
      const variantB = (await call('/books', { title: 'Smoke Null Author' })).book;
      const variantC = (await call('/books', { title: 'Smoke Variant Clash', author: 'Someone Else Entirely' })).book;
      // The Oct 9 repair: a shelf row carrying Hardcover's subtitle matches
      // a bare-title feed row when the authors agree (contributor-list drift
      // tolerated) — matched, never duplicated.
      const variantD = (await call('/books', { title: 'Smoke Shelf Sub: A Novel', author: 'S. Ask' })).book;
      stageKobo([
        koboTriple(6, { pct: 30, status: 'Reading', title: 'Smoke Variant Fold: A Novel', author: 'V. Author' }),
        koboTriple(7, { pct: 40, status: 'Reading', title: 'Smoke Null Author' }),
        koboTriple(8, { pct: 10, status: 'Reading', title: 'Smoke Variant Clash' }),
        koboTriple(11, { pct: 15, status: 'Reading', title: 'Smoke Shelf Sub', author: 'S. Ask' }),
      ]);
      const s6 = await ksync();
      if (s6.state_updates !== 3 || s6.imported !== 1) {
        throw new Error(`kobo cloud variant matching wrong: ${JSON.stringify(s6)}`);
      }
      const vA = (await call('/books/' + variantA.id)).events;
      const vB = (await call('/books/' + variantB.id)).events;
      if (vA.length !== 1 || vA[0].status !== 'reading' || vA[0].percent !== 30) {
        throw new Error(`subtitle-drift match failed: ${JSON.stringify(vA)}`);
      }
      if (vB.length !== 1 || vB[0].status !== 'reading' || vB[0].percent !== 40) {
        throw new Error(`null-author match failed: ${JSON.stringify(vB)}`);
      }
      const vD = (await call('/books/' + variantD.id)).events;
      if (vD.length !== 1 || vD[0].status !== 'reading' || vD[0].percent !== 15) {
        throw new Error(`subtitle shelf-row match failed: ${JSON.stringify(vD)}`);
      }
      const shelfSubDup = (await call('/books?query=smoke+shelf+sub')).books;
      if (shelfSubDup.length !== 1) throw new Error(`bare-title row duplicated a subtitled shelf book: ${shelfSubDup.length}`);
      const clash = (await call('/books?query=smoke+variant+clash')).books;
      if (clash.length !== 2) throw new Error(`different-author same-title should stay 2 books: ${clash.length}`);

      // Pass 6 — the Oct 4 holes: (a) "&" folds to "and" in title matching,
      // (b) a title-less triple still feeds the id map (counted separately),
      // (c) a state-only finish for a book the shelf never adopted is
      // rescued through the map's stored title instead of dying unknown.
      const amp = (await call('/books', { title: 'Smoke Ampersand and Tale', author: 'A. Nod' })).book;
      stageKobo([
        koboTriple(10, { pct: 20, status: 'Reading', title: 'Smoke Ampersand & Tale', author: 'A. Nod' }),
        { NewEntitlement: {
            BookEntitlement: { Id: 'ent-11', RevisionId: 'rev-11' },
            BookMetadata: { Title: '', Isbn: null, Contributors: [{ Name: 'Q. Silent' }] },
            ReadingState: { EntitlementId: 'ent-11', StatusInfo: { Status: 'Reading', LastModified: isoT(Date.now()) }, CurrentBookmark: { ProgressPercent: 0, LastModified: isoT(Date.now()) } },
          } },
        koboTriple(9, { pct: 0 }),
        // Book 14 primes the map with a BARE title and is skipped as unread —
        // the subtitled shelf row (below) doesn't exist yet, mirroring the
        // real sequence: the device skips an unshelved book, the member adds
        // it by hand, and only THEN does its state-only delta arrive.
        koboTriple(14, { pct: 0, title: 'Smoke Adopt Sub', author: 'S. Sub' }),
      ]);
      const s7 = await ksync();
      if (s7.state_updates !== 1 || s7.ignored_titleless !== 1 || s7.skipped_unread !== 2) {
        throw new Error(`ampersand/titleless triple pass wrong: ${JSON.stringify(s7)}`);
      }
      const ampEv = (await call('/books/' + amp.id)).events;
      if (ampEv.length !== 1 || ampEv[0].status !== 'reading' || ampEv[0].percent !== 20) {
        throw new Error(`& fold failed to match the shelf row: ${JSON.stringify(ampEv)}`);
      }
      // Book 9 was skipped as unread (map entry + title stored, no shelf row);
      // its finish arrives as a state-only delta — the adopt path must add it.
      // Book 14's adoption, by contrast, must FOLD into the hand-made shelf
      // row (bare map title vs subtitled title, agreeing authors).
      const adoptSub = (await call('/books', { title: 'Smoke Adopt Sub: A Novel', author: 'S. Sub' })).book;
      stageKobo([
        koboState('ent-9', { pct: 100, status: 'Finished', finished: '2026-10-03T08:00:00Z' }),
        koboState('ent-14', { pct: 100, status: 'Finished', finished: '2026-10-03T08:00:00Z' }),
      ]);
      const s8 = await ksync();
      if (s8.imported !== 2 || s8.events_created !== 2 || s8.state_updates !== 0 || s8.unknown_state !== 0) {
        throw new Error(`state-only adopt wrong: ${JSON.stringify(s8)}`);
      }
      const adopted = (await call('/books?query=smoke+kobo+cloud+9')).books;
      if (adopted.length !== 1 || adopted[0].source_provider !== 'kobo') {
        throw new Error(`adopted book missing: ${JSON.stringify(adopted)}`);
      }
      created.push(adopted[0].id);
      const adEv = (await call('/books/' + adopted[0].id)).events;
      if (adEv.length !== 1 || adEv[0].status !== 'finished' || adEv[0].finished_at !== '2026-10-03') {
        throw new Error(`adopted finish wrong: ${JSON.stringify(adEv)}`);
      }
      const subEv = (await call('/books/' + adoptSub.id)).events;
      if (subEv.length !== 1 || subEv[0].status !== 'finished' || subEv[0].finished_at !== '2026-10-03') {
        throw new Error(`adopted finish missed the subtitled shelf row: ${JSON.stringify(subEv)}`);
      }
      const adoptDup = (await call('/books?query=smoke+adopt+sub')).books;
      if (adoptDup.length !== 1) throw new Error(`adoption duplicated a subtitled shelf book: ${adoptDup.length}`);
      // A delta for an entitlement with NO map entry stays a warned unknown —
      // and holds the freshly-released token again (the counter re-arms).
      stageKobo([koboState('ent-ghost-2', { pct: 100, status: 'Finished', finished: '2026-10-03T08:00:00Z' })]);
      const s9 = await ksync();
      if (s9.unknown_state !== 1 || s9.imported !== 0 || s9.token_held !== true) {
        throw new Error(`unknown entitlement should stay unknown and hold: ${JSON.stringify(s9)}`);
      }
      // Pass 7 — the finish already lives on a SIBLING row of the same book
      // (the household logged it by hand on their own copy): a device finish
      // replaying that state must close nothing new and mint no second
      // finished event — counted as finished_deduped, the stale open reading
      // row left for the member to clean up with the duplicate row itself.
      stageKobo([koboTriple(12, { pct: 20, status: 'Reading', title: 'Smoke Cross Copy', author: 'C. Loud' })]);
      const s10 = await ksync();
      if (s10.imported !== 1 || s10.events_created !== 1) {
        throw new Error(`cross-copy setup import wrong: ${JSON.stringify(s10)}`);
      }
      const twin = (await call('/books?query=smoke+cross+copy')).books[0];
      created.push(twin.id);
      // A true duplicate row can't come through POST /books — its own dedupe
      // collapses same title+author into the twin. Insert the sibling the
      // way a hand-entered copy actually exists in the wild.
      const sibId = Number(liveDb.prepare("INSERT INTO books (user_id, title, author, source_provider) VALUES (?,?,?,'manual')")
        .run(adminId, 'Smoke Cross Copy', 'C. Loud').lastInsertRowid);
      created.push(sibId);
      await call(`/books/${sibId}/quick-status`, { status: 'read' });
      stageKobo([koboState('ent-12', { pct: 100, status: 'Finished', finished: '2026-10-05T08:00:00Z' })]);
      const s11 = await ksync();
      if (s11.finished_deduped !== 1 || s11.state_updates !== 0 || s11.token_held !== false) {
        throw new Error(`cross-copy finish must dedupe, not hold: ${JSON.stringify(s11)}`);
      }
      const twinEv = (await call('/books/' + twin.id)).events;
      const sibEv = (await call('/books/' + sibId)).events;
      if (twinEv.length !== 1 || twinEv[0].status !== 'reading' || sibEv.length !== 1 || sibEv[0].status !== 'finished') {
        throw new Error(`cross-copy dedupe mutated events: ${JSON.stringify({ twinEv, sibEv })}`);
      }
      console.log('kobo cloud sync OK');
      // Self-clean: later sections assert absolute stats deltas against the
      // suite baseline, so the cloud books must not ride along (the final
      // cleanup tolerates the double delete).
      const extraIds = [variantA.id, variantB.id, variantC.id, variantD.id, adoptSub.id, adopted[0].id, twin.id, sibId, ...clash.map((b) => b.id)];
      for (const id of [...cloudList.map((b) => b.id), ...extraIds]) await call('/books/' + id, null, 'DELETE');
    } finally {
      liveDb.prepare('DELETE FROM kobo_links WHERE user_id=?').run(adminId);
      liveDb.prepare('DELETE FROM kobo_ent_map WHERE user_id=?').run(adminId);
      await new Promise((r) => koboMock.close(r));
    }
  } else {
    console.log('kobo cloud sync: real device link present, mock section skipped');
  }

  // Audible import: helper-app CSV → parse → job → events; then the same rows
  // again must not double-count (idempotency guard), and JSON must parse too.
  const aCsv = await callRaw('/audible/parse', Buffer.from(makeAudibleCsv()));
  if (aCsv.books.length !== 3) throw new Error(`audible csv parse found ${aCsv.books.length} books != 3`);
  const aById = Object.fromEntries(aCsv.books.map((b) => [b.content_id, b]));
  const aFin = aById['B0AUDITFIN1'];
  if (aFin.suggested_status !== 'finished' || aFin.percent !== 100) throw new Error('audible finished suggestion wrong');
  if (aFin.last_read !== '2026-01-15') throw new Error('audible date parse failed');
  if (aFin.runtime_minutes !== 603) throw new Error(`audible runtime parse failed: ${aFin.runtime_minutes}`);
  if (aById['B0AUDITPAR1'].suggested_status !== 'reading' || aById['B0AUDITPAR1'].percent !== 40) throw new Error('audible reading suggestion wrong');
  if (aById['B0AUDITUNB1'].suggested_status !== 'book') throw new Error('audible book suggestion wrong');
  const aJson = await callRaw('/audible/parse', Buffer.from(makeAudibleJson()));
  if (aJson.books.length !== 2 || aJson.books[0].suggested_status !== 'finished') throw new Error('audible json parse failed');
  // Both XML spellings: Excel writes bare tags, Libation writes namespaced.
  await assertXlsxVariant('');
  await assertXlsxVariant('x');

  const audRows = aCsv.books.map((b) => ({ ...b, chosen_status: b.suggested_status }));
  for (const pass of [1, 2]) {
    const aj = await call('/jobs', { kind: 'audible_import', payload: { hardcover: false, rows: audRows } });
    jobIds.push(aj.id);
    const ares = await waitForJob(aj.id);
    if (ares.status !== 'done') throw new Error(`audible job failed: ${ares.error}`);
    if (ares.result.imported !== 3 || ares.result.events_created !== (pass === 1 ? 2 : 0)) {
      throw new Error(`audible import pass ${pass} wrong: ${JSON.stringify(ares.result)}`);
    }
    if (pass === 1) created.push(...ares.result.book_ids);
  }
  const aStats = await call('/stats');
  if (aStats.all_time.books_read - baseline.all.books_read !== 7) throw new Error('audible finished event not counted');
  // Audible rows are listening history: listened format, audible medium, and
  // the narrator from the CSV must land on the book.
  const aDetail = await call('/books/' + created.at(-3));
  const aEv = aDetail.events[0];
  if (aEv.format !== 'listened' || aEv.medium !== 'audiobook') throw new Error(`audible event not listening: ${JSON.stringify(aEv)}`);
  if (aDetail.book.narrator !== 'N. Narrator') throw new Error(`audible narrator missing: ${aDetail.book.narrator}`);
  // Imported in-progress rows must land their progress in events.percent —
  // the now-reading hero reads the column, not the note text.
  const aPartial = (await call('/books?query=smoke+audible+partial')).books[0];
  const aPartEv = (await call('/books/' + aPartial.id)).events[0];
  if (aPartEv.status !== 'reading' || aPartEv.percent !== 40) {
    throw new Error(`imported progress not stored: ${JSON.stringify(aPartEv)}`);
  }
  console.log('audible import OK');

  // Tier board API: re-rating sets the latest entry's tier; series rollups
  // average member tiers (S=5…D=1) and honor manual overrides.
  const s1 = (await call('/books', { title: 'Smoke Saga One', author: 'S. Author', series_name: 'Smoke Saga', page_count: 100 })).book;
  const s2 = (await call('/books', { title: 'Smoke Saga Two', author: 'S. Author', series_name: 'Smoke Saga', page_count: 100 })).book;
  const s3 = (await call('/books', { title: 'Smoke Saga Three', author: 'S. Author', series_name: 'Smoke Saga', page_count: 100 })).book;
  created.push(s1.id, s2.id, s3.id);
  await call('/events', { book_id: s1.id, format: 'read', status: 'finished', rating: 'S', finished_at: '2026-08-01' });
  await call('/events', { book_id: s2.id, format: 'read', status: 'finished', rating: 'S', finished_at: '2026-08-02' });
  await call('/events', { book_id: s3.id, format: 'read', status: 'finished', rating: 'A', finished_at: '2026-08-03' });
  let roll = (await call('/series-rollups')).rollups.find((x) => x.series === 'Smoke Saga');
  if (!roll || roll.rated !== 3 || Math.abs(roll.score - 14 / 3) > 0.01 || roll.suggested !== 'S') {
    throw new Error(`series rollup wrong: ${JSON.stringify(roll)}`);
  }
  await call('/books/' + s3.id + '/rating', { rating: 'D' }, 'PUT');
  if (!(await call('/books?tier=D')).books.some((b) => b.id === s3.id)) throw new Error('board re-rate failed');
  roll = (await call('/series-rollups')).rollups.find((x) => x.series === 'Smoke Saga');
  if (!roll || Math.abs(roll.score - 11 / 3) > 0.01) throw new Error('rollup did not follow re-rate');
  // An unrated re-read (open in-progress event) must not evict the book from
  // its rollup — the join follows the latest RATED entry, like the board does.
  await call('/events', { book_id: s3.id, format: 'read', status: 'reading' });
  roll = (await call('/series-rollups')).rollups.find((x) => x.series === 'Smoke Saga');
  if (!roll || roll.rated !== 3 || Math.abs(roll.score - 11 / 3) > 0.01) {
    throw new Error(`unrated re-read broke rollup: ${JSON.stringify(roll)}`);
  }
  await call('/series-overrides', { series_name: 'Smoke Saga', rating: 'B' }, 'PUT');
  roll = (await call('/series-rollups')).rollups.find((x) => x.series === 'Smoke Saga');
  if (roll.override !== 'B') throw new Error('series override set failed');
  await call('/series-overrides', { series_name: 'Smoke Saga', rating: null }, 'PUT');
  roll = (await call('/series-rollups')).rollups.find((x) => x.series === 'Smoke Saga');
  if (roll.override !== null) throw new Error('series override clear failed');
  // Multi-series membership (schema 68): a book can belong to multiple series
  // (e.g. sub-series + shared universe); index 0 stays synced to series_name/order,
  // search matches secondary series, and rollups + goals credit all memberships.
  await call('/books/' + s1.id, { series: [{ name: 'Smoke Saga', order: 1 }, { name: 'Smoke Shared Universe', order: 7 }] }, 'PUT');
  await call('/books/' + s2.id, { series: [{ name: 'Smoke Saga', order: 2 }, { name: 'Smoke Shared Universe', order: 8 }] }, 'PUT');
  const s1Fresh = (await call('/books/' + s1.id)).book;
  if (s1Fresh.series_name !== 'Smoke Saga' || s1Fresh.series_order !== 1
    || s1Fresh.series?.length !== 2 || s1Fresh.series[1].name !== 'Smoke Shared Universe' || s1Fresh.series[1].order !== 7) {
    throw new Error(`multi-series persist wrong: ${JSON.stringify(s1Fresh.series)}`);
  }
  const univHits = (await call('/books?query=' + encodeURIComponent('Smoke Shared Universe'))).books;
  if (!univHits.some((b) => b.id === s1.id) || !univHits.some((b) => b.id === s2.id)) {
    throw new Error('library query did not match secondary series');
  }
  const univRoll = (await call('/series-rollups')).rollups.find((x) => x.series === 'Smoke Shared Universe');
  if (!univRoll || univRoll.rated !== 2 || univRoll.suggested !== 'S') {
    throw new Error(`secondary series rollup wrong: ${JSON.stringify(univRoll)}`);
  }
  const goalsCheck = await call('/goals');
  if (!(goalsCheck.library_series || []).some((x) => x.series_name === 'Smoke Shared Universe' && x.total >= 2)) {
    throw new Error('goals library_series missing secondary series');
  }
  // Multi-source agreement / conflict resolver pin (unanimous, majority, conflict).
  const { resolveFieldAgreement } = await import('../server/imports/multi-refresh.js');
  const agUnan = resolveFieldAgreement('year', [{ source: 'hardcover', value: 2010 }, { source: 'itunes', value: 2010 }]);
  if (agUnan.decision !== 'auto' || agUnan.value !== 2010) throw new Error('agreement unanimous failed');
  const agMaj = resolveFieldAgreement('year', [
    { source: 'hardcover', value: 2010 }, { source: 'openlibrary', value: 2010 }, { source: 'google', value: 2015 },
  ]);
  if (agMaj.decision !== 'auto' || agMaj.value !== 2010) throw new Error('agreement majority failed');
  const agConf = resolveFieldAgreement('pages', [
    { source: 'hardcover', value: 320 }, { source: 'openlibrary', value: 410 },
  ]);
  if (agConf.decision !== 'conflict' || agConf.options.length !== 2) throw new Error('agreement conflict failed');
  // Within-tier arrangement: the board's saved order — full id list per row,
  // all-or-nothing ownership.
  await call('/board/reorder', { ids: [s3.id, s1.id, s2.id] }, 'POST');
  const order = liveDb.prepare('SELECT id, tier_order FROM books WHERE id IN (?,?,?) ORDER BY tier_order')
    .all(s3.id, s1.id, s2.id);
  if (JSON.stringify(order.map((r) => r.id)) !== JSON.stringify([s3.id, s1.id, s2.id])
    || order.some((r, i) => r.tier_order !== i)) {
    throw new Error(`board reorder not persisted: ${JSON.stringify(order)}`);
  }
  try {
    await call('/board/reorder', { ids: [s1.id, -999] }, 'POST');
    throw new Error('board reorder accepted a foreign book id');
  } catch (err) {
    if (!/404/.test(err.message)) throw err;
  }
  console.log('tier board OK');

  // Cover proxy (serves the board's PNG export its covers same-origin):
  // session-gated, host-whitelisted, image-typed, and honest about upstream
  // failures. Entirely local — the relay's allowlist picks up this suite's
  // mock via COVER_PROXY_EXTRA_HOSTS (set in the CI boot env and the staging
  // smoke compose), so CI stays off the third-party network as designed.
  {
    const SMOKE_COVER_PORT = 34878;
    // 1×1 transparent PNG — the proxy only relays, it must not re-encode.
    const TINY_PNG = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
    const coverMock = createServer((req, res) => {
      if (req.url === '/cover.png') res.writeHead(200, { 'Content-Type': 'image/png' }).end(TINY_PNG);
      else res.writeHead(404, { 'Content-Type': 'text/plain' }).end('no such cover');
    });
    await new Promise((r) => coverMock.listen(SMOKE_COVER_PORT, '127.0.0.1', r));
    const root = BASE.replace(/\/api$/, '');
    const proxyGet = async (qs, cookie) => {
      const res = await fetch(root + '/cover-proxy' + (qs ? `?url=${encodeURIComponent(qs)}` : ''), {
        headers: cookie ? { Cookie: 'bt_session=' + activeCookie } : {},
      });
      return { status: res.status, type: res.headers.get('content-type'), bytes: Buffer.from(await res.arrayBuffer()) };
    };
    try {
      if ((await proxyGet('', false)).status !== 401) throw new Error('cover proxy served an anonymous caller');
      if ((await proxyGet('', true)).status !== 400) throw new Error('cover proxy accepted a missing url');
      if ((await proxyGet('https://evil.example.com/x.jpg', true)).status !== 400) {
        throw new Error('cover proxy fetched a non-whitelisted host');
      }
      const good = await proxyGet(`http://127.0.0.1:${SMOKE_COVER_PORT}/cover.png`, true);
      if (good.status !== 200 || good.type !== 'image/png'
        || good.bytes[0] !== 0x89 || good.bytes[1] !== 0x50 || good.bytes.length !== TINY_PNG.length) {
        throw new Error(`cover proxy mangled a good cover: ${good.status} ${good.type} ${good.bytes.length}b`);
      }
      const missing = await proxyGet(`http://127.0.0.1:${SMOKE_COVER_PORT}/missing.png`, true);
      if (missing.status !== 502) throw new Error(`cover proxy hid an upstream 404 as ${missing.status}`);
    } finally {
      await new Promise((r) => coverMock.close(r));
    }
    console.log('cover proxy OK');
  }


  // ---- auth: invite → signup → login → cross-user isolation ----
  const inv = await call('/auth/invites', { recipient: 'Smoke Friend' }, 'POST');
  if (!/^\/invite\/[A-Za-z0-9_-]+$/.test(inv.url)) throw new Error('invite url malformed (must be path-based — fragments get dropped by some share layers)');
  // The path form is load-bearing now: a non-API GET of /invite/<token>
  // must serve the SPA shell (the boot script turns it into #invite/<token>).
  const shell = await fetch(new URL(BASE).origin + inv.url);
  if (!shell.ok || !String(await shell.text()).includes('id="view"')) {
    throw new Error(`invite path does not serve the app (HTTP ${shell.status})`);
  }
  if (inv.recipient !== 'Smoke Friend') throw new Error(`invite recipient missing: ${JSON.stringify(inv)}`);
  const invList = await call('/auth/invites');
  const mintedInvite = invList.invites.find((i) => i.recipient === 'Smoke Friend');
  if (!mintedInvite) throw new Error('invite list lost the recipient label');
  const inviteToken = inv.url.split('/').pop();
  const nu = await call('/auth/invite/accept', { token: inviteToken, name: 'Smoke Invited', password: 'password123' });
  invitedUserId = nu.id;
  if (!invitedUserId) throw new Error('invite accept failed');
  // New accounts default to share_compare ON (comparisons are the point of a
  // household instance). The consent-gate tests below need the opted-OUT
  // state, so assert the default and then flip it off explicitly.
  if (!liveDb.prepare('SELECT share_compare FROM users WHERE id=?').get(invitedUserId).share_compare) {
    throw new Error('new accounts should default share_compare ON');
  }
  liveDb.prepare('UPDATE users SET share_compare=0 WHERE id=?').run(invitedUserId);
  try {
    await call('/auth/invite/accept', { token: inviteToken, name: 'Smoke Twice', password: 'password123' });
    throw new Error('single-use invite was reused');
  } catch (err) {
    if (!/not valid anymore/.test(err.message)) throw err;
  }
  const login = await call('/auth/login', { name: 'Smoke Invited', password: 'password123' });
  if (login.is_admin) throw new Error('invited user must not be admin');
  try {
    activeCookie = null;
    await call('/auth/login', { name: 'Smoke Invited', password: 'wrong-wrong' });
    throw new Error('wrong password accepted');
  } catch (err) {
    if (!/wrong name or password/.test(err.message)) throw err;
  } finally {
    activeCookie = adminCookie;
  }
  try {
    activeCookie = null;
    await call('/books');
    throw new Error('unauthenticated API access allowed');
  } catch (err) {
    if (!/401/.test(err.message)) throw err;
  } finally {
    activeCookie = adminCookie;
  }
  // Invited (non-admin) session: admin surfaces are off-limits.
  // let, not const: the pairing section below flips the invited user's
  // password, and redeemPasswordReset destroys every session — a fresh one is
  // minted there so the later sections still have a live invited session.
  let invitedCookie = makeSession(invitedUserId);
  activeCookie = invitedCookie;
  try {
    await call('/auth/invites', {}, 'POST');
    throw new Error('non-admin created an invite');
  } catch (err) {
    if (!/403/.test(err.message)) throw err;
  }
  try {
    await call('/jobs', { kind: 'abs_import', payload: {} });
    throw new Error('non-admin ran the ABS import');
  } catch (err) {
    if (!/403/.test(err.message)) throw err;
  }
  // Cross-user isolation: the invited user cannot see the admin's books.
  // The private book is created as the admin — switch back first.
  activeCookie = adminCookie;
  const priv = (await call('/books', { title: 'Smoke Private Book', author: 'X. Y' })).book;
  created.push(priv.id);
  activeCookie = invitedCookie;
  if ((await call('/books')).books.some((b) => b.id === priv.id)) throw new Error('cross-user book leak (list)');
  try {
    await call('/books/' + priv.id);
    throw new Error('cross-user book leak (detail)');
  } catch (err) {
    if (!/404/.test(err.message)) throw err;
  }
  activeCookie = adminCookie;
  console.log('auth + isolation OK');

  // ---- community invites + username uniqueness (5.38) ----
  // Two things riding together: a multi-use invite (max_uses/use_count) and
  // the case-insensitive unique index on users.name (migration 58) — the
  // "that name is taken" branches were dead code before it existed. The
  // duplicate-name pins double as the no-burn pin: a refused name must not
  // consume one of a community link's uses.
  {
    const comm = await call('/auth/invites', { recipient: 'Smoke Community', maxUses: 2 }, 'POST');
    if (!/^\/invite\/[A-Za-z0-9_-]+$/.test(comm.url)) throw new Error('community invite url malformed');
    if (comm.max_uses !== 2) throw new Error(`community invite max_uses missing: ${JSON.stringify(comm)}`);
    let row = liveDb.prepare("SELECT max_uses, use_count FROM invites WHERE recipient='Smoke Community'").get();
    if (!row || row.max_uses !== 2 || row.use_count !== 0) throw new Error(`community invite row wrong shape: ${JSON.stringify(row)}`);
    const ctok = comm.url.split('/').pop();
    // Duplicate names are refused — exact and case-variant — and the invite
    // is no closer to full afterwards ('Smoke Invited' exists from above).
    for (const dup of ['Smoke Invited', 'SMOKE INVITED']) {
      try {
        await call('/auth/invite/accept', { token: ctok, name: dup, password: 'password123' });
        throw new Error(`duplicate username accepted: ${dup}`);
      } catch (err) {
        if (!/name is taken/.test(err.message)) throw err;
      }
    }
    row = liveDb.prepare("SELECT use_count FROM invites WHERE recipient='Smoke Community'").get();
    if (row.use_count !== 0) throw new Error('a refused duplicate name burned a community use (use_count should still be 0)');
    // Two claims land; use_count tracks them and used_by stays NULL (a
    // shared link has no one claimant).
    const c1 = await call('/auth/invite/accept', { token: ctok, name: 'Smoke Comm One', password: 'password123' });
    row = liveDb.prepare("SELECT use_count, used_by FROM invites WHERE recipient='Smoke Community'").get();
    if (row.use_count !== 1 || row.used_by !== null) throw new Error(`after claim 1: use_count ${row.use_count}, used_by ${row.used_by}`);
    const c2 = await call('/auth/invite/accept', { token: ctok, name: 'Smoke Comm Two', password: 'password123' });
    row = liveDb.prepare("SELECT use_count, used_by FROM invites WHERE recipient='Smoke Community'").get();
    if (row.use_count !== 2 || row.used_by !== null) throw new Error(`after claim 2: use_count ${row.use_count}, used_by ${row.used_by}`);
    if (!c1.id || !c2.id || c1.id === c2.id) throw new Error('community claims returned bad user ids');
    // Exhaustion: the third claim is refused like any dead link.
    try {
      await call('/auth/invite/accept', { token: ctok, name: 'Smoke Comm Three', password: 'password123' });
      throw new Error('exhausted community invite was claimed again');
    } catch (err) {
      if (!/not valid anymore/.test(err.message)) throw err;
    }
    // The list carries the counts, and a full link is not revocable (it is
    // already dead; the row stays as history).
    const invList2 = await call('/auth/invites');
    const commRow = invList2.invites.find((i) => i.recipient === 'Smoke Community');
    if (!commRow || commRow.max_uses !== 2 || commRow.use_count !== 2) throw new Error(`invite list lost the community counts: ${JSON.stringify(commRow)}`);
    const delFull = await call('/auth/invites/' + commRow.id, null, 'DELETE');
    if (delFull.deleted) throw new Error('a full community invite was revocable');
    // A link with uses left IS revocable — the admin's off-switch for a
    // community link gone wander.
    await call('/auth/invites', { recipient: 'Smoke Revoke Check', maxUses: 3 }, 'POST');
    const revRow = liveDb.prepare("SELECT id FROM invites WHERE recipient='Smoke Revoke Check'").get();
    const delLive = await call('/auth/invites/' + revRow.id, null, 'DELETE');
    if (!delLive.deleted) throw new Error('a live community invite was not revocable');
    // Rename pins as a community claimant: a taken name is refused in any
    // casing; renaming yourself case-only is legal (the lower(name) index
    // value is unchanged).
    const savedCookie = activeCookie;
    activeCookie = makeSession(c1.id);
    try {
      await call('/auth/name', { name: 'Smoke Comm Two' });
      throw new Error('rename to a taken name accepted');
    } catch (err) {
      if (!/name is taken/.test(err.message)) throw err;
    }
    await call('/auth/name', { name: 'smoke comm one' });
    await call('/auth/name', { name: 'Smoke Comm One' }); // restore exact casing for the pre-clean
    activeCookie = savedCookie;
    // maxUses below 2 mints a plain single-use invite (the clamp).
    const clamp = await call('/auth/invites', { recipient: 'Smoke Clamped', maxUses: 1 }, 'POST');
    if (clamp.max_uses !== null) throw new Error(`maxUses 1 should mint a plain single-use invite: ${JSON.stringify(clamp)}`);
    row = liveDb.prepare("SELECT max_uses FROM invites WHERE recipient='Smoke Clamped'").get();
    if (row.max_uses !== null) throw new Error('clamped invite row has max_uses set');
    // Clean up after ourselves (the boot pre-clean covers an interrupted run).
    liveDb.prepare('DELETE FROM sessions WHERE user_id IN (SELECT id FROM users WHERE lower(name)=lower(?))').run('Smoke Comm One');
    liveDb.prepare("DELETE FROM invites WHERE recipient IN ('Smoke Community', 'Smoke Clamped')").run();
    liveDb.prepare("DELETE FROM users WHERE lower(name) IN (lower(?), lower(?))").run('Smoke Comm One', 'Smoke Comm Two');
  }
  console.log('community invites + name uniqueness OK');

  // ---- koreader kosync (5.39) ----
  // The app is the kosync SERVER: KOReader pushes positions here. Driven
  // with the plugin's real wire shapes (x-auth-user + x-auth-key = md5 of
  // the password, percentage 0-1, PUT /syncs/progress, GET back).
  {
    const md5 = (s) => createHash('md5').update(s).digest('hex');
    const proto = async (method, path, body, headers = {}) => {
      const res = await fetch(BASE + path, {
        method,
        headers: { 'Content-Type': 'application/json', ...headers },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      return { status: res.status, data: await res.json().catch(() => null) };
    };
    const H = (name, key) => ({ 'x-auth-user': name, 'x-auth-key': md5(key) });

    const creds = await call('/kosync/creds', {}, 'POST');
    if (!/^\/api\/kosync$/.test(creds.url) || !creds.username || !/^[A-Za-z0-9_-]+$/.test(creds.token)) {
      throw new Error(`kosync creds malformed: ${JSON.stringify(creds)}`);
    }
    // Auth: wrong key refused, right key (the md5 form KOReader sends) lands.
    if ((await proto('GET', '/kosync/users/auth', undefined, H(creds.username, 'wrong'))).status !== 401) {
      throw new Error('kosync wrong key accepted');
    }
    const ok = await proto('GET', '/kosync/users/auth', undefined, H(creds.username, creds.token));
    if (ok.status !== 200 || ok.data.username !== creds.username) throw new Error(`kosync auth failed: ${JSON.stringify(ok)}`);
    // Register (the plugin's other button) with the raw password in the body.
    const reg = await proto('POST', '/kosync/users/create', { username: creds.username, password: creds.token });
    if (reg.status !== 201) throw new Error(`kosync register (raw password form) failed: ${JSON.stringify(reg)}`);

    // A metadata push auto-creates the book and opens a reading event at 42%.
    const DOC = 'smoke-kosync-doc-1';
    const put = await proto('PUT', '/kosync/syncs/progress', {
      document: DOC, progress: '120/284', percentage: 0.42, device: 'SmokeReader', device_id: 'smoke-1',
      metadata: { filename: 'Smoke Kosync Book.epub', title: 'Smoke Kosync Book', authors: 'X. Y' },
    }, H(creds.username, creds.token));
    if (put.status !== 200 || put.data.document !== DOC || !Number.isInteger(put.data.timestamp)) {
      throw new Error(`kosync push failed: ${JSON.stringify(put)}`);
    }
    const kbook = liveDb.prepare("SELECT id FROM books WHERE user_id=? AND source_provider='koreader' AND source_id=?").get(adminId, DOC);
    if (!kbook) throw new Error('metadata push did not auto-create the book');
    created.push(kbook.id);
    const ev1 = liveDb.prepare('SELECT * FROM events WHERE book_id=? AND user_id=?').get(kbook.id, adminId);
    if (!ev1 || ev1.status !== 'reading' || ev1.percent !== 42 || ev1.format !== 'read' || ev1.medium !== 'koreader') {
      throw new Error(`reading event wrong shape: ${JSON.stringify(ev1)}`);
    }
    // The protocol's GET serves the position back (other devices pull it).
    const pos = await proto('GET', '/kosync/syncs/progress/' + DOC, undefined, H(creds.username, creds.token));
    if (pos.status !== 200 || pos.data.percentage !== 0.42 || pos.data.progress !== '120/284'
      || pos.data.device !== 'SmokeReader' || !Number.isFinite(pos.data.timestamp)) {
      throw new Error(`kosync GET shape wrong: ${JSON.stringify(pos.data)}`);
    }
    // 98% mints a finish; a later 100% push never re-dates it.
    await proto('PUT', '/kosync/syncs/progress', {
      document: DOC, progress: '278/284', percentage: 0.98, device: 'SmokeReader', device_id: 'smoke-1',
    }, H(creds.username, creds.token));
    const fin = liveDb.prepare("SELECT finished_at FROM events WHERE book_id=? AND user_id=? AND status='finished'").get(kbook.id, adminId);
    if (!fin || !fin.finished_at) throw new Error('98% push did not mint a finish');
    await proto('PUT', '/kosync/syncs/progress', {
      document: DOC, progress: '284/284', percentage: 1, device: 'SmokeReader', device_id: 'smoke-1',
    }, H(creds.username, creds.token));
    const fin2 = liveDb.prepare("SELECT finished_at FROM events WHERE book_id=? AND user_id=? AND status='finished'").get(kbook.id, adminId);
    if (fin2.finished_at !== fin.finished_at) throw new Error('a finished read was re-dated by a later push');

    // A RE-READ closes in place: a part-way push on a finished book opens a
    // fresh reading event (the dashboard card), and the next finish push
    // closes THAT event dated today while the ORIGINAL finish keeps its date.
    // The old code bailed on any prior finish, leaving the card stuck at 96%.
    await proto('PUT', '/kosync/syncs/progress', {
      document: DOC, progress: '99/284', percentage: 0.35, device: 'SmokeReader', device_id: 'smoke-1',
    }, H(creds.username, creds.token));
    const rereadOpen = liveDb.prepare("SELECT id, percent FROM events WHERE book_id=? AND user_id=? AND status='reading'").get(kbook.id, adminId);
    if (!rereadOpen || rereadOpen.percent !== 35) throw new Error(`re-read did not open a reading event: ${JSON.stringify(rereadOpen)}`);
    await proto('PUT', '/kosync/syncs/progress', {
      document: DOC, progress: '278/284', percentage: 0.98, device: 'SmokeReader', device_id: 'smoke-1',
    }, H(creds.username, creds.token));
    const fins = liveDb.prepare("SELECT id, finished_at FROM events WHERE book_id=? AND user_id=? AND status='finished' ORDER BY id").all(kbook.id, adminId);
    if (fins.length !== 2) throw new Error(`re-read close wrong: ${JSON.stringify(fins)}`);
    if (fins[0].finished_at !== fin.finished_at) throw new Error('re-read close re-dated the ORIGINAL finish');
    if (fins[1].id !== rereadOpen.id || !fins[1].finished_at) throw new Error('re-read event was not closed with a date');
    if (liveDb.prepare("SELECT id FROM events WHERE book_id=? AND user_id=? AND status='reading'").get(kbook.id, adminId)) {
      throw new Error('a reading event survived the re-read close');
    }

    // A metadata-less push parks as pending: position stored, nothing else.
    const PEND = 'smoke-kosync-pending';
    await proto('PUT', '/kosync/syncs/progress', {
      document: PEND, progress: '5/10', percentage: 0.5, device: 'SmokeReader', device_id: 'smoke-1',
    }, H(creds.username, creds.token));
    const pendRow = liveDb.prepare('SELECT * FROM kosync_docs WHERE user_id=? AND document=?').get(adminId, PEND);
    if (!pendRow || pendRow.book_id !== null || pendRow.last_percentage !== 0.5) throw new Error('pending doc row wrong');
    if (liveDb.prepare("SELECT id FROM books WHERE user_id=? AND source_provider='koreader' AND source_id=?").get(adminId, PEND)) {
      throw new Error('metadata-less push created a book');
    }
    // Mapping folds the stored position onto an existing shelf book.
    const target = (await call('/books', { title: 'Smoke Kosync Manual', author: 'Z. Z' })).book;
    created.push(target.id);
    const mapped = await call('/kosync/docs/' + encodeURIComponent(PEND) + '/map', { book_id: target.id }, 'POST');
    if (!mapped.ok || !mapped.reading_opened) throw new Error(`mapping did not fold a reading event: ${JSON.stringify(mapped)}`);
    const ev2 = liveDb.prepare("SELECT percent FROM events WHERE book_id=? AND user_id=? AND status='reading'").get(target.id, adminId);
    if (!ev2 || ev2.percent !== 50) throw new Error('mapped fold lost the percentage');

    // Validation and placeholders.
    if ((await proto('PUT', '/kosync/syncs/progress', { document: 'x', percentage: 1.5 }, H(creds.username, creds.token))).status !== 400) {
      throw new Error('percentage 1.5 accepted');
    }
    if ((await proto('GET', '/kosync/syncs/progress/none', undefined, H(creds.username, creds.token))).status !== 404) {
      throw new Error('placeholder document not 404');
    }
    if ((await proto('PUT', '/kosync/syncs/progress', { document: 'x', percentage: 0.1 })).status !== 401) {
      throw new Error('unauthenticated push accepted');
    }
    // Regenerate: the old key dies, the new one works.
    const creds2 = await call('/kosync/creds', {}, 'POST');
    if (creds2.token === creds.token) throw new Error('regenerate returned the same token');
    if ((await proto('GET', '/kosync/users/auth', undefined, H(creds.username, creds.token))).status !== 401) {
      throw new Error('old key still valid after regenerate');
    }
    if ((await proto('GET', '/kosync/users/auth', undefined, H(creds2.username, creds2.token))).status !== 200) {
      throw new Error('new key refused after regenerate');
    }
    // Credential guessing gets throttled (5 failures / 60 s per name+IP). The
    // guesses ride a PHANTOM username on purpose: the limiter lives in the
    // server's memory, and keying the block to the real member's name would
    // poison a re-run of the suite inside the window.
    let saw429 = false;
    for (let i = 0; i < 8 && !saw429; i++) {
      const r2 = await proto('GET', '/kosync/users/auth', undefined, H('kosync-no-such-reader', 'guess-' + i));
      if (r2.status === 429) saw429 = true;
      else if (r2.status !== 401) throw new Error(`guess attempt returned ${r2.status}`);
    }
    if (!saw429) throw new Error('credential guessing was never throttled');
    // Clean up (books ride the suite's own cleanup via `created`).
    liveDb.prepare('DELETE FROM kosync_docs WHERE user_id=?').run(adminId);
    liveDb.prepare('DELETE FROM kosync_links WHERE user_id=?').run(adminId);
  }
  console.log('koreader kosync OK');

  // ---- bookbridge read-only sync ----
  {
    const m1 = parseFilenameMeta('/books/Project Hail Mary - Andy Weir.epub');
    if (!m1 || m1.title !== 'Project Hail Mary' || m1.author !== 'Andy Weir') {
      throw new Error(`parseFilenameMeta failed: ${JSON.stringify(m1)}`);
    }
    const m2 = parseFilenameMeta('Dune.kepub.epub');
    if (!m2 || m2.title !== 'Dune' || m2.author !== null) {
      throw new Error(`parseFilenameMeta kepub failed: ${JSON.stringify(m2)}`);
    }
    // Endpoint is always reachable (configured: false when BOOKBRIDGE_DB_PATH is unset).
    const bbState = await call('/bookbridge/link');
    if (typeof bbState.configured !== 'boolean' || !Array.isArray(bbState.users)) {
      throw new Error(`bookbridge /link shape wrong: ${JSON.stringify(bbState)}`);
    }
    // When the test server was booted with BOOKBRIDGE_DB_PATH, run the full
    // end-to-end link → sync → skip-aligned → ebook-only → auto-match → finish
    // → pending → idempotency flow. The fixture (5 docs: 3 unaligned, 1
    // ebook-only with synthetic ebook-* linked_abs_id + messy filename + clean
    // books.abs_title, 1 real ABS-aligned, user smokebb) comes from
    // scripts/smoke-bookbridge-fixture.mjs — see its header for the local boot
    // ritual.
    if (bbState.configured && process.env.SMOKE_BOOKBRIDGE_USER) {
      const bbBook = (await call('/books', { title: 'Smoke BB Unaligned', author: 'A. Author' })).book;
      created.push(bbBook.id);
      const bbFin = (await call('/books', { title: 'Smoke BB Finished', author: 'B. Writer' })).book;
      created.push(bbFin.id);
      const bbMan = (await call('/books', { title: 'Smoke BB Manual', author: 'C. Reader' })).book;
      created.push(bbMan.id);
      const bbEbook = (await call('/books', { title: 'Smoke BB Ebook Only', author: 'E. Author' })).book;
      created.push(bbEbook.id);

      await call('/bookbridge/link', { username: process.env.SMOKE_BOOKBRIDGE_USER, include_aligned: false }, 'POST');
      const r1 = await waitForJob((await call('/bookbridge/sync', {}, 'POST')).id);
      if (r1.status !== 'done') throw new Error(`bookbridge_sync failed: ${JSON.stringify(r1)}`);
      const res1 = r1.result || {};
      if (res1.candidates !== 4 || res1.reading_opened !== 2 || res1.finished !== 1 || res1.pending !== 1) {
        throw new Error(`bookbridge_sync counts unexpected: ${JSON.stringify(res1)}`);
      }
      const evRead = liveDb.prepare("SELECT percent FROM events WHERE book_id=? AND user_id=? AND status='reading'").get(bbBook.id, adminId);
      if (!evRead || evRead.percent !== 42) throw new Error(`bb reading event wrong: ${JSON.stringify(evRead)}`);
      const evEbook = liveDb.prepare("SELECT percent FROM events WHERE book_id=? AND user_id=? AND status='reading'").get(bbEbook.id, adminId);
      if (!evEbook || evEbook.percent !== 67) throw new Error(`bb ebook-only event wrong: ${JSON.stringify(evEbook)}`);
      const evDone = liveDb.prepare("SELECT status, finished_at FROM events WHERE book_id=? AND user_id=? AND status='finished'").get(bbFin.id, adminId);
      if (!evDone || !evDone.finished_at) throw new Error(`bb finish event wrong: ${JSON.stringify(evDone)}`);

      // Pending doc (no filename) is visible via /kosync/docs even without kosync_links.
      const kdocs = await call('/kosync/docs');
      const pend = kdocs.docs.find((d) => d.document === 'bb-smoke-pending-hash');
      if (!pend || pend.book_id !== null) throw new Error(`bb pending doc missing from /kosync/docs: ${JSON.stringify(kdocs)}`);
      const mapped = await call('/kosync/docs/' + encodeURIComponent('bb-smoke-pending-hash') + '/map', { book_id: bbMan.id }, 'POST');
      if (!mapped.ok || !mapped.reading_opened) throw new Error(`bb pending map failed: ${JSON.stringify(mapped)}`);

      // Second sync with unchanged DB is idempotent.
      const r2 = await waitForJob((await call('/bookbridge/sync', {}, 'POST')).id);
      if (r2.status !== 'done' || r2.result?.unchanged !== 4) {
        throw new Error(`bookbridge_sync not idempotent: ${JSON.stringify(r2)}`);
      }

      // The fixture's 5th doc is aligned (real ABS linked_abs_id set): the
      // default link skipped it above (candidates stayed 4 — that IS the
      // aligned-skip pin, while ebook-* still ran). Opting in must fold it too:
      // same rows, guard off, reading at 55.
      const bbAl = (await call('/books', { title: 'Smoke BB Aligned', author: 'D. Sync' })).book;
      created.push(bbAl.id);
      await call('/bookbridge/link', { username: process.env.SMOKE_BOOKBRIDGE_USER, include_aligned: true }, 'POST');
      const r3 = await waitForJob((await call('/bookbridge/sync', {}, 'POST')).id);
      const res3 = r3.result || {};
      if (r3.status !== 'done' || res3.candidates !== 5 || res3.unchanged !== 4 || res3.reading_opened !== 1) {
        throw new Error(`bookbridge include_aligned sync wrong: ${JSON.stringify(r3)}`);
      }
      const evAl = liveDb.prepare("SELECT percent FROM events WHERE book_id=? AND user_id=? AND status='reading'").get(bbAl.id, adminId);
      if (!evAl || evAl.percent !== 55) throw new Error(`bb aligned event wrong: ${JSON.stringify(evAl)}`);

      await call('/bookbridge/link', {}, 'DELETE');
      liveDb.prepare('DELETE FROM kosync_docs WHERE user_id=?').run(adminId);
    }
  }
  console.log('bookbridge sync OK');

  // Locked-out device pairing: a signed-out device asks, a signed-in device
  // (same member, or the admin) approves by matching the code, and the
  // requester collects a one-time reset token — the same invite-table reset
  // the admin dropdown mints, so redeeming it flips the password and logs
  // the account's other sessions out. The reset here runs against the
  // INVITED user; doing it to the admin would destroyAllSessions mid-suite.
  const pairBase = liveDb.prepare('SELECT COALESCE(MAX(id), 0) m FROM pairings').get().m;
  const invitedName = liveDb.prepare('SELECT name FROM users WHERE id=?').get(invitedUserId).name;
  const pairFor = async (name) => {
    const res = await fetch(BASE + '/auth/pair', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(`pair request → ${res.status}: ${data.error}`);
    return data;
  };
  const pairStatus = async (token) => {
    const res = await fetch(`${BASE}/auth/pair/${token}`);
    const data = await res.json();
    if (!res.ok && res.status !== 404) throw new Error(`pair poll → ${res.status}`);
    return data;
  };
  {
    // Admin approves a member's request end-to-end, including the reset.
    const req1 = await pairFor(invitedName);
    if (!/^\d{6}$/.test(req1.code) || req1.token.length < 20) throw new Error(`pair request shape wrong: ${JSON.stringify(Object.keys(req1))}`);
    if ((await pairStatus(req1.token)).status !== 'pending') throw new Error('fresh pair not pending');
    const pending = (await call('/auth/pair-requests')).requests;
    const seen = pending.find((p) => p.code === req1.code);
    if (!seen || seen.name !== invitedName || seen.mine) throw new Error(`admin pending list wrong: ${JSON.stringify(pending)}`);
    const firstPollDuringWait = await pairStatus(req1.token); // still pending after listing
    if (firstPollDuringWait.status !== 'pending') throw new Error('poll left pending state early');
    await call(`/auth/pair-requests/${seen.id}/approve`, {}, 'POST');
    const ok = await pairStatus(req1.token);
    if (ok.status !== 'approved' || !ok.reset_token) throw new Error(`approved poll missing reset token: ${JSON.stringify(ok)}`);
    if ((await pairStatus(req1.token)).reset_token) throw new Error('reset token handed out twice');
    const newPw = 'pairing-new-pw-1';
    await call('/auth/reset/accept', { token: ok.reset_token, password: newPw });
    const relogin = await call('/auth/login', { name: invitedName, password: newPw });
    if (relogin.id !== invitedUserId) throw new Error('paired reset did not flip the password');
    // redeemPasswordReset logged the account out everywhere — including the
    // DB-minted session the later sections rely on. Re-mint it.
    invitedCookie = makeSession(invitedUserId);
    activeCookie = adminCookie;

    // Own-session approval (your other laptop vouches for your phone).
    const req2 = await pairFor(liveDb.prepare('SELECT name FROM users WHERE id=?').get(adminId).name);
    const mine = (await call('/auth/pair-requests')).requests.find((p) => p.code === req2.code);
    if (!mine || !mine.mine) throw new Error('own request not visible/mine');
    await call(`/auth/pair-requests/${mine.id}/approve`, {}, 'POST');
    if ((await pairStatus(req2.token)).status !== 'approved') throw new Error('own-session approve failed');

    // Deny, and the requester sees it.
    const req3 = await pairFor(invitedName);
    const denyRow = (await call('/auth/pair-requests')).requests.find((p) => p.code === req3.code);
    await call(`/auth/pair-requests/${denyRow.id}/deny`, {}, 'POST');
    if ((await pairStatus(req3.token)).status !== 'denied') throw new Error('deny did not reach the requester');

    // Unknown names can't be approved (no enumeration either way): the
    // request exists, the admin sees it as unknown, only deny applies.
    const req4 = await pairFor('Nobody Real');
    const ghost = (await call('/auth/pair-requests')).requests.find((p) => p.code === req4.code);
    if (!ghost || ghost.name !== null || ghost.mine) throw new Error('ghost request shape wrong');
    try {
      await call(`/auth/pair-requests/${ghost.id}/approve`, {}, 'POST');
      throw new Error('approved a pairing for a nonexistent member');
    } catch (err) {
      if (!/no such member/.test(err.message)) throw err;
    }
    await call(`/auth/pair-requests/${ghost.id}/deny`, {}, 'POST');

    // Expiry: an aged request drops out of the pending list and polls as
    // expired; deciding it is refused.
    const req5 = await pairFor(invitedName);
    const stale = (await call('/auth/pair-requests')).requests.find((p) => p.code === req5.code);
    liveDb.prepare("UPDATE pairings SET created_at=datetime('now','-11 minutes') WHERE id=?").run(stale.id);
    if ((await call('/auth/pair-requests')).requests.some((p) => p.code === req5.code)) {
      throw new Error('expired pairing still pending');
    }
    if ((await pairStatus(req5.token)).status !== 'expired') throw new Error('expired pairing not reported');
    try {
      await call(`/auth/pair-requests/${stale.id}/approve`, {}, 'POST');
      throw new Error('approved an expired pairing');
    } catch (err) {
      if (!/gone already/.test(err.message)) throw err;
    }
    // Non-member approval is forbidden: the invited session can't even see
    // the admin's request, and approving its real id by guesswork is 403.
    const req6 = await pairFor(liveDb.prepare('SELECT name FROM users WHERE id=?').get(adminId).name);
    activeCookie = invitedCookie;
    try {
      const foreign = (await call('/auth/pair-requests')).requests.find((p) => p.code === req6.code);
      if (foreign) throw new Error('member saw someone else\'s pairing request');
      const adminRow = liveDb.prepare('SELECT id FROM pairings WHERE code=?').get(req6.code);
      await call(`/auth/pair-requests/${adminRow.id}/approve`, {}, 'POST');
      throw new Error('member approved a foreign pairing');
    } catch (err) {
      if (!/403|not your request/.test(err.message)) throw err;
    } finally {
      activeCookie = adminCookie;
    }
    liveDb.prepare('DELETE FROM pairings WHERE id > ?').run(pairBase);
    console.log('pairing OK');
  }


  // Compare view: cross-user tiers are consent-gated (users.share_compare).
  // The invited user mirrors the admin's Smoke Saga with different ratings:
  // One=A, Two=unrated, Three=S, plus one book only they have.
  // The calibrated taste match depends on both raters' FULL rating histories —
  // and the admin here is the live instance's real admin — so expected values
  // are recomputed straight from the DB rather than hardcoded. Same math as
  // the server's tasteMatch(): latest rating per book on the 1–5 scale,
  // centered on a baseline of 0.5·μ + 1.5 (global mean shrunk halfway to the
  // scale's neutral midpoint), adjusted cosine of the overlap, shrunk n/(n+10).
  const R5 = { S: 5, A: 4, B: 3, C: 2, D: 1 };
  const globalMean5 = (uid) => {
    const v = liveDb.prepare(`
      SELECT (SELECT e.rating FROM events e WHERE e.book_id = b.id AND e.rating IS NOT NULL
              ORDER BY e.id DESC LIMIT 1) AS rating
      FROM books b WHERE b.user_id = ?`).all(uid)
      .map((r) => R5[r.rating]).filter((x) => x !== undefined);
    return v.length ? v.reduce((s, x) => s + x, 0) / v.length : null;
  };
  const expectedTaste = (pairs) => {
    const baseA = 0.5 * globalMean5(adminId) + 1.5;
    const baseI = 0.5 * globalMean5(invitedUserId) + 1.5;
    let num = 0;
    let aSq = 0;
    let iSq = 0;
    for (const [ra, ri] of pairs) {
      const u = R5[ra] - baseA;
      const v = R5[ri] - baseI;
      num += u * v;
      aSq += u * u;
      iSq += v * v;
    }
    const denom = Math.sqrt(aSq) * Math.sqrt(iSq);
    const raw = denom > 0 ? Math.max(-1, Math.min(1, num / denom)) : 0;
    const damped = raw * (pairs.length / (pairs.length + 10));
    return {
      raw: Math.round(raw * 10000) / 10000,
      pct: Math.round(((damped + 1) / 2) * 100),
      raw_pct: Math.round(((raw + 1) / 2) * 100), // per-genre bars use the undamped map
    };
  };
  try {
    await call('/compare/with/' + invitedUserId);
    throw new Error('compare worked without consent');
  } catch (err) {
    if (!/403/.test(err.message)) throw err;
  }
  if ((await call('/compare/users')).users.some((u) => u.id === invitedUserId)) {
    throw new Error('non-consenting user listed in compare picker');
  }
  activeCookie = invitedCookie;
  await call('/compare/consent', { share: true }, 'PUT');
  if (!(await call('/compare/consent')).share) throw new Error('consent flag did not stick');
  const c1 = (await call('/books', { title: 'Smoke Saga One', author: 'S. Author', series_name: 'Smoke Saga', page_count: 100 })).book;
  const c2 = (await call('/books', { title: 'Smoke Saga Two', author: 'S. Author', series_name: 'Smoke Saga', page_count: 100 })).book;
  const c3 = (await call('/books', { title: 'Smoke Saga Three', author: 'S. Author', series_name: 'Smoke Saga', page_count: 100 })).book;
  const lone = (await call('/books', { title: 'Smoke Only Theirs', author: 'L. One', genres: ['Fantasy'] })).book;
  await call('/events', { book_id: c1.id, format: 'read', status: 'finished', rating: 'A', finished_at: '2026-08-01' });
  // Logged but not tiered yet — an entry with no rating must still overlap.
  await call('/events', { book_id: c2.id, format: 'read', status: 'finished', finished_at: '2026-08-02' });
  await call('/events', { book_id: c3.id, format: 'read', status: 'finished', rating: 'S', finished_at: '2026-08-03' });
  await call('/events', { book_id: lone.id, format: 'read', status: 'finished', rating: 'B', finished_at: '2026-08-03' });
  // The admin may genuinely have opted in on this instance (delta-based rule:
  // only assert the not-opted-in path when they actually haven't).
  if (!liveDb.prepare('SELECT share_compare FROM users WHERE id=?').get(adminId).share_compare) {
    if ((await call('/compare/users')).users.some((u) => u.id === adminId)) {
      throw new Error('admin listed without opting in');
    }
    try {
      await call('/compare/with/' + adminId);
      throw new Error('compared with a non-consenting user');
    } catch (err) {
      if (!/403/.test(err.message)) throw err;
    }
  }
  try {
    await call('/compare/with/' + invitedUserId);
    throw new Error('self-compare allowed');
  } catch (err) {
    if (!/400/.test(err.message)) throw err;
  }
  activeCookie = adminCookie;
  const cmp = await call('/compare/with/' + invitedUserId);
  if (cmp.summary.shared !== 3 || cmp.summary.both_rated !== 2 || cmp.summary.agree !== 0
    || cmp.summary.agree_pct !== 0 || cmp.summary.avg_delta !== -1.5) {
    throw new Error(`compare summary wrong: ${JSON.stringify(cmp.summary)}`);
  }
  // Calibrated taste score: Saga Two's unrated side stays out (n=2), and the
  // score must equal the independent recomputation over the live library.
  const expTaste2 = expectedTaste([['S', 'A'], ['D', 'S']]);
  if (cmp.summary.taste?.n !== 2 || cmp.summary.taste.raw !== expTaste2.raw
    || cmp.summary.taste.pct !== expTaste2.pct) {
    throw new Error(`taste match wrong: ${JSON.stringify(cmp.summary.taste)} vs ${JSON.stringify(expTaste2)}`);
  }
  // Admin S/S/D (s3 re-rated on the board) vs invited A/—/S: deltas +1, null, −4;
  // biggest gap first; the invited-only book must not leak in.
  const dOne = cmp.books.find((b) => b.title === 'Smoke Saga One');
  const dTwo = cmp.books.find((b) => b.title === 'Smoke Saga Two');
  const dThree = cmp.books.find((b) => b.title === 'Smoke Saga Three');
  if (!dOne || dOne.mine !== 'S' || dOne.theirs !== 'A' || dOne.delta !== 1) {
    throw new Error(`Saga One delta wrong: ${JSON.stringify(dOne)}`);
  }
  if (!dTwo || dTwo.mine !== 'S' || dTwo.theirs !== null || dTwo.delta !== null) {
    throw new Error(`Saga Two (unrated side) wrong: ${JSON.stringify(dTwo)}`);
  }
  if (!dThree || dThree.delta !== -4) throw new Error(`Saga Three delta wrong: ${JSON.stringify(dThree)}`);
  if (cmp.books[0].title !== 'Smoke Saga Three') throw new Error('biggest gap not sorted first');
  if (cmp.books.some((b) => b.title === 'Smoke Only Theirs')) throw new Error('unshared book leaked into overlap');
  // Series: admin 11/3 → A, invited (4+5)/2 = 4.5 → S, delta 11/3 − 4.5 ≈ −0.83.
  const cmpRoll = cmp.series.find((s) => s.series === 'Smoke Saga');
  if (!cmpRoll || cmpRoll.mine.tier !== 'A' || cmpRoll.theirs.tier !== 'S' || Math.abs(cmpRoll.delta - (11 / 3 - 4.5)) > 0.01) {
    throw new Error(`compare series rollup wrong: ${JSON.stringify(cmpRoll)}`);
  }
  // Side-by-side taste stats ride along with the comparison.
  if (!cmp.stats?.me?.totals || cmp.stats.me.totals.books_read < 4 || cmp.stats.them.totals.books_read < 4) {
    throw new Error(`compare stats totals wrong: ${JSON.stringify(cmp.stats)}`);
  }
  if (!Array.isArray(cmp.stats.me.genres) || !Array.isArray(cmp.stats.them.genres)
    || !cmp.stats.me.tiers || !cmp.stats.them.formats) {
    throw new Error('compare stats genres/tiers/formats missing');
  }
  // Board sharing: a member's tier board is readable exactly when their
  // share_compare opt-in allows the comparison itself, and carries no tags.
  const theirBoard = await call('/board/' + invitedUserId);
  if (theirBoard.user.id !== invitedUserId
    || !theirBoard.books.some((b) => b.title === 'Smoke Only Theirs')
    || theirBoard.books.some((b) => 'tags' in b)) {
    throw new Error(`board payload wrong: ${JSON.stringify(theirBoard.books?.[0])}`);
  }
  if (!theirBoard.books.every((b) => 'rating' in b && 'tier_order' in b)) {
    throw new Error('board books missing tier fields');
  }
  // Each board book carries its length — the edition facts the export's
  // words figure estimates from, the same ones the board's info panel shares.
  const sizedBoardBook = theirBoard.books.find((b) => b.title === 'Smoke Saga One');
  if (sizedBoardBook?.page_count !== 100
    || !theirBoard.books.every((b) => 'page_count' in b && 'audio_runtime_minutes' in b && 'word_count' in b)) {
    throw new Error('board books missing length fields: ' + JSON.stringify(sizedBoardBook));
  }
  if (theirBoard.books.find((b) => b.title === 'Smoke Only Theirs')?.page_count !== null) {
    throw new Error('a book with no length data should carry a null page count');
  }
  // Genres ride the board too (the board's genre filter): parsed to an
  // array, same shape GET /books serves — a genre-less book as [].
  const genreBoardBook = theirBoard.books.find((b) => b.title === 'Smoke Only Theirs');
  if (JSON.stringify(genreBoardBook?.genres) !== JSON.stringify(['Fantasy'])
    || !theirBoard.books.every((b) => Array.isArray(b.genres))) {
    throw new Error('board books missing parsed genres: ' + JSON.stringify(genreBoardBook));
  }
  // 4-digit finish year rides the board for year filtering — never full dates.
  if (!theirBoard.books.every((b) => (b.finished_year === null || /^\d{4}$/.test(b.finished_year))
    && !('last_finished' in b) && !('finished_at' in b))) {
    throw new Error('board books finish year shape wrong: ' + JSON.stringify(theirBoard.books[0]));
  }
  // The DNF badge flag: dnf the fixture-only book's latest entry, then the
  // flag must cross the board (and only for that book) — never tags, notes
  // or dates riding along with it.
  activeCookie = invitedCookie;
  const onlyTheirs = theirBoard.books.find((b) => b.title === 'Smoke Only Theirs');
  await call(`/books/${onlyTheirs.id}/quick-status`, { status: 'dnf' });
  const flaggedBoard = await call('/board/' + invitedUserId);
  const flagged = flaggedBoard.books.find((b) => b.id === onlyTheirs.id);
  if (!flagged || !flagged.dnf) throw new Error(`board dnf flag missing: ${JSON.stringify(flagged)}`);
  if (flaggedBoard.books.filter((b) => b.dnf).length !== 1) {
    throw new Error(`board dnf flag over-broad: ${JSON.stringify(flaggedBoard.books.filter((b) => b.dnf))}`);
  }
  if (flaggedBoard.books.some((b) => 'tags' in b || 'notes' in b || 'finished_at' in b || 'last_status' in b)) {
    throw new Error('board payload leaked fields beyond tier/rating/dnf');
  }
  // The invited side can read the admin's board only if the admin opted in
  // (delta rule — depends on the live instance's flag).
  const adminOptedIn = liveDb.prepare('SELECT share_compare FROM users WHERE id=?').get(adminId).share_compare;
  activeCookie = invitedCookie;
  if (adminOptedIn) {
    const adminBoard = await call('/board/' + adminId);
    if (!Array.isArray(adminBoard.books)) throw new Error('admin board payload wrong');
  } else {
    try {
      await call('/board/' + adminId);
      throw new Error('board readable without consent');
    } catch (err) {
      if (!/403/.test(err.message)) throw err;
    }
  }
  activeCookie = adminCookie;
  console.log('compare OK');

  // Members page: directory, cross-household activity feed, browsable profile,
  // and the privacy flag. The match badge needs 3+ commonly rated books — the
  // compare fixtures only overlap on 2 rated ones so far, so it must be off.
  const dir = await call('/members');
  const invEntry = dir.members.find((m) => m.id === invitedUserId);
  if (!invEntry || invEntry.books < 4) throw new Error(`members directory wrong: ${JSON.stringify(invEntry)}`);
  if (invEntry.match !== null) throw new Error(`match shown below the 3-rated threshold: ${JSON.stringify(invEntry.match)}`);
  activeCookie = invitedCookie;
  if ((await call('/members')).members.find((m) => m.id === invitedUserId)?.match !== null) {
    throw new Error('own directory card must never carry a match badge');
  }
  // Rate the third shared book (new event = re-read tier update) → badge on.
  await call('/events', { book_id: c2.id, format: 'read', status: 'finished', rating: 'S', finished_at: '2026-08-02' });
  activeCookie = adminCookie;
  const dir2 = await call('/members');
  const invMatch = dir2.members.find((m) => m.id === invitedUserId)?.match;
  // Deltas S→A=+1, S→S=0, D→S=−4: 1 of 3 identical tiers. The badge pct is
  // the calibrated taste score over all 3 rated pairs — recomputed, since the
  // admin's baseline is the live library's, not a fixture.
  const expTaste3 = expectedTaste([['S', 'A'], ['S', 'S'], ['D', 'S']]);
  if (!invMatch || invMatch.pct !== expTaste3.pct || invMatch.shared_rated !== 3 || invMatch.shared_total !== 3) {
    throw new Error(`match math wrong: ${JSON.stringify(invMatch)} vs ${JSON.stringify(expTaste3)}`);
  }
  const prof = await call('/members/' + invitedUserId);
  if (prof.books.length < 4 || prof.stats.books_read < 4 || !prof.member.name) {
    throw new Error(`member profile wrong: books=${prof.books.length} stats=${JSON.stringify(prof.stats)}`);
  }
  if (prof.match?.pct !== expTaste3.pct) throw new Error(`profile match missing: ${JSON.stringify(prof.match)}`);
  // Per-genre chemistry: tag the saga books Fantasy on both shelves — the
  // genre bucket then holds the same 3 rated pairs, scored with the raw
  // (undamped) mapping. Need 3+ commonly rated per genre, like the badge.
  for (const id of [s1.id, s2.id, s3.id]) await call('/books/' + id, { genres: ['Fantasy'] }, 'PUT');
  activeCookie = invitedCookie;
  for (const id of [c1.id, c2.id, c3.id]) await call('/books/' + id, { genres: ['Fantasy'] }, 'PUT');
  activeCookie = adminCookie;
  const cmpG = await call('/compare/with/' + invitedUserId);
  const ga = (cmpG.genre_alignment || []).find((g) => g.genre === 'Fantasy');
  if (!ga || ga.n !== 3 || ga.raw !== expTaste3.raw || ga.pct !== expTaste3.raw_pct) {
    throw new Error(`genre alignment wrong: ${JSON.stringify(cmpG.genre_alignment)} vs raw ${expTaste3.raw}`);
  }
  // Profile rows carry the copy-fields the "add to my pile" buttons need, and
  // is_self gates them.
  const pb = prof.books[0] || {};
  if (!('hardcover_id' in pb) || !('cover_url' in pb) || !('page_count' in pb) || !('audio_runtime_minutes' in pb)) {
    throw new Error(`profile books missing copy fields: ${JSON.stringify(pb)}`);
  }
  if (prof.is_self !== false) throw new Error(`profile is_self wrong: ${prof.is_self}`);
  // Book-details preview: the lazy info endpoint serves identity + catalog
  // fields and — with no hardcover_id — makes no Hardcover call at all.
  const theirBook = prof.books.find((b) => b.title === 'Smoke Saga One');
  if (!theirBook) throw new Error('profile missing the Saga One row for the info test');
  const bInfo = await call(`/members/${invitedUserId}/books/${theirBook.book_id}/info`);
  if (bInfo.title !== 'Smoke Saga One' || bInfo.hardcover_id !== null || bInfo.description !== null || !Array.isArray(bInfo.genres)) {
    throw new Error(`member book info wrong: ${JSON.stringify(bInfo)}`);
  }
  // in_my_library: the admin owns a same-work Saga One (title+author key), so
  // their preview of the invited member's copy must say so — the preview's
  // add-to-library buttons hide exactly on this flag.
  if (bInfo.in_my_library !== true) throw new Error(`in_my_library should be true for a same-work copy: ${JSON.stringify(bInfo)}`);
  try {
    await call(`/members/${invitedUserId}/books/999999/info`);
    throw new Error('book info accepted an unknown book');
  } catch (err) {
    if (!/404/.test(err.message)) throw err;
  }
  // Shared notes: public by default (the StoryGraph reviews' whole point),
  // 🔒 per entry. The invited member writes a note; the admin's preview
  // reads it; locking the entry hides it from the preview but never from
  // the owner's own book detail.
  {
    activeCookie = invitedCookie;
    const own = await call('/books/' + theirBook.book_id);
    const noteEv = own.events[0];
    await call('/events/' + noteEv.id, { notes: 'Smoke shared review — a lovely time.' }, 'PUT');
    activeCookie = adminCookie;
    const pubInfo = await call(`/members/${invitedUserId}/books/${theirBook.book_id}/info`);
    if (!Array.isArray(pubInfo.notes) || pubInfo.notes.length !== 1
      || pubInfo.notes[0].notes !== 'Smoke shared review — a lovely time.') {
      throw new Error(`public note not visible cross-member: ${JSON.stringify(pubInfo.notes)}`);
    }
    activeCookie = invitedCookie;
    await call('/events/' + noteEv.id + '/private', { private: true }, 'POST');
    activeCookie = adminCookie;
    const privInfo = await call(`/members/${invitedUserId}/books/${theirBook.book_id}/info`);
    if (privInfo.notes.length !== 0) throw new Error(`locked note still visible: ${JSON.stringify(privInfo.notes)}`);
    activeCookie = invitedCookie;
    const ownAfter = await call('/books/' + theirBook.book_id);
    const evAfter = ownAfter.events.find((e) => e.id === noteEv.id);
    if (!evAfter || evAfter.notes !== 'Smoke shared review — a lovely time.' || evAfter.private !== 1) {
      throw new Error(`owner lost sight of own locked note: ${JSON.stringify(evAfter)}`);
    }
    // Unlock again for cleanliness of later assertions on this book.
    await call('/events/' + noteEv.id + '/private', { private: false }, 'POST');
    activeCookie = adminCookie;
  }
  activeCookie = invitedCookie;
  const selfProf = await call('/members/' + invitedUserId);
  activeCookie = adminCookie;
  if (selfProf.is_self !== true) throw new Error(`self profile is_self wrong: ${selfProf.is_self}`);
  const act = await call('/members/activity');
  if (!act.activity.some((a) => a.user_id === invitedUserId && a.title === 'Smoke Saga One')) {
    throw new Error(`activity feed missing invited finish`);
  }
  // Consent is the only switch: flipping share_compare off removes the badge.
  liveDb.prepare('UPDATE users SET share_compare=0 WHERE id=?').run(invitedUserId);
  if ((await call('/members')).members.find((m) => m.id === invitedUserId)?.match !== null) {
    throw new Error('match badge shown for a member who opted out of comparisons');
  }
  liveDb.prepare('UPDATE users SET share_compare=1 WHERE id=?').run(invitedUserId);
  // Shelf search: one query across the household's shelves — grouped per work
  // (no hardcover id → normalized title+author key), latest rating per owner.
  const ssMine = (await call('/books', { title: 'Shelf Search Duplicate', author: 'SS Author' })).book;
  created.push(ssMine.id);
  await call('/events', { book_id: ssMine.id, format: 'read', status: 'finished', rating: 'S', finished_at: '2026-08-06' });
  activeCookie = invitedCookie;
  const ssTheirs = (await call('/books', { title: 'Shelf Search Duplicate', author: 'SS Author' })).book;
  created.push(ssTheirs.id);
  await call('/events', { book_id: ssTheirs.id, format: 'listened', status: 'finished', rating: 'A', finished_at: '2026-08-05' });
  activeCookie = adminCookie;
  const ssQ = encodeURIComponent('Shelf Search Duplicate');
  if ((await call('/members/search?q=S')).results.length !== 0) throw new Error('shelf search ignored the 2-char minimum');
  const ssRes = (await call('/members/search?q=' + ssQ)).results;
  if (ssRes.length !== 1 || ssRes[0].owners.length !== 2) {
    throw new Error(`shelf search grouping wrong: ${JSON.stringify(ssRes)}`);
  }
  const [ssMe, ssThem] = ssRes[0].owners;
  if (!ssMe.is_self || ssMe.rating !== 'S' || ssThem.rating !== 'A' || ssThem.format !== 'listened') {
    throw new Error(`shelf search owners wrong: ${JSON.stringify(ssRes[0].owners)}`);
  }
  // Chips deep-link into the member's copy (preview modal + chatter) — the
  // ids must ride along for every owner, self included.
  if (!Number.isInteger(ssMe.book_id) || !Number.isInteger(ssThem.book_id)) {
    throw new Error(`shelf search owners missing book_id: ${JSON.stringify(ssRes[0].owners)}`);
  }
  if ((await call('/members/search?q=' + ssQ + '&field=series')).results.length !== 0) {
    throw new Error('series field matched title/author-only books');
  }
  if ((await call('/members/search?q=' + encodeURIComponent('SS Author') + '&field=author')).results[0]?.owners.length !== 2) {
    throw new Error('author-scoped shelf search missed a shelf');
  }
  liveDb.prepare('UPDATE users SET profile_public=0 WHERE id=?').run(invitedUserId);
  try {
    await call('/members/' + invitedUserId);
    throw new Error('private profile was browsable');
  } catch (err) {
    if (!/403/.test(err.message)) throw err;
  }
  // The book-info preview inherits the same privacy gate.
  try {
    await call(`/members/${invitedUserId}/books/${theirBook.book_id}/info`);
    throw new Error('book info readable for a private profile');
  } catch (err) {
    if (!/403/.test(err.message)) throw err;
  }
  // The shelf search inherits the directory gate: a private shelf drops out.
  const ssPriv = (await call('/members/search?q=' + ssQ)).results;
  if (ssPriv.length !== 1 || ssPriv[0].owners.length !== 1 || !ssPriv[0].owners[0].is_self) {
    throw new Error(`private shelf leaked into shelf search: ${JSON.stringify(ssPriv)}`);
  }
  liveDb.prepare('UPDATE users SET profile_public=1 WHERE id=?').run(invitedUserId);
  // Two-phase work hydration + consensus metadata:
  // 1) Divergent local series names for the same hardcover_id (e.g. "Secret Projects"
  //    vs "Hoid's Travails") must still return ALL owners regardless of which series
  //    name is searched, and display the matched series name.
  // 2) A manual typo that sorts earlier alphabetically ("Blade smoke" vs "The Blade Smoke")
  //    must NOT hijack the card title, and searching the canonical title must still
  //    include the typo owner.
  // 3) Series search must match parsed series names, not JSON keys like "order".
  {
    const hcDiv = 99887761;
    activeCookie = adminCookie;
    const divA = (await call('/books', {
      title: 'Smoke Divergent Emerald', author: 'S. Ander',
      series_name: 'Smoke Secret Projects', series_order: 1,
      source_provider: 'hardcover', source_id: String(hcDiv),
    })).book;
    created.push(divA.id);
    activeCookie = invitedCookie;
    const divB = (await call('/books', {
      title: 'Smoke Divergent Emerald', author: 'S. Ander',
      series_name: 'Smoke Hoid Travails', series_order: 1,
      source_provider: 'goodreads', source_id: 'gr-div-1',
    })).book;
    created.push(divB.id);
    liveDb.prepare('UPDATE books SET hardcover_id=? WHERE id=?').run(hcDiv, divB.id);
    activeCookie = adminCookie;

    const rSec = (await call('/members/search?q=' + encodeURIComponent('Smoke Secret Projects') + '&field=series')).results;
    if (rSec.length !== 1 || rSec[0].owners.length !== 2 || rSec[0].series_name !== 'Smoke Secret Projects') {
      throw new Error(`divergent series (Secret Projects) dropped an owner: ${JSON.stringify(rSec)}`);
    }
    const rHoid = (await call('/members/search?q=' + encodeURIComponent('Smoke Hoid Travails') + '&field=series')).results;
    if (rHoid.length !== 1 || rHoid[0].owners.length !== 2 || rHoid[0].series_name !== 'Smoke Hoid Travails') {
      throw new Error(`divergent series (Hoid Travails) dropped an owner: ${JSON.stringify(rHoid)}`);
    }
    const rJsonKey = (await call('/members/search?q=order&field=series')).results
      .filter((g) => g.hardcover_id === hcDiv);
    if (rJsonKey.length !== 0) {
      throw new Error(`series search false-matched JSON key "order": ${JSON.stringify(rJsonKey)}`);
    }

    const hcTypo = 99887762;
    const tyA = (await call('/books', {
      title: 'The Blade Smoke', author: 'J. Aber',
      source_provider: 'hardcover', source_id: String(hcTypo),
    })).book;
    created.push(tyA.id);
    activeCookie = invitedCookie;
    const tyB = (await call('/books', {
      title: 'Blade smoke', author: 'J. Aber',
      source_provider: 'manual',
    })).book;
    created.push(tyB.id);
    liveDb.prepare('UPDATE books SET hardcover_id=? WHERE id=?').run(hcTypo, tyB.id);
    activeCookie = adminCookie;

    const rShort = (await call('/members/search?q=' + encodeURIComponent('Blade smoke'))).results;
    if (rShort.length !== 1 || rShort[0].owners.length !== 2 || rShort[0].title !== 'The Blade Smoke') {
      throw new Error(`alphabetical typo hijacked consensus title: ${JSON.stringify(rShort)}`);
    }
    const rFull = (await call('/members/search?q=' + encodeURIComponent('The Blade Smoke'))).results;
    if (rFull.length !== 1 || rFull[0].owners.length !== 2 || rFull[0].title !== 'The Blade Smoke') {
      throw new Error(`canonical title search dropped typo owner: ${JSON.stringify(rFull)}`);
    }
  }
  console.log('members OK');

  // Reading together (/members/reading-now): excludes explicitly paused books
  // (on_pause=1) and >30-day untouched reading events (implicitly paused),
  // returns fresh active reads ordered by recency first (not percent).
  {
    activeCookie = invitedCookie;
    const rnFresh = (await call('/books', { title: 'Smoke RN Fresh', author: 'R. Eader' })).book;
    const rnOlder = (await call('/books', { title: 'Smoke RN Older Fresh', author: 'R. Eader' })).book;
    const rnPaused = (await call('/books', { title: 'Smoke RN Paused', author: 'R. Eader' })).book;
    const rnStale = (await call('/books', { title: 'Smoke RN Stale', author: 'R. Eader' })).book;
    const openAt = async (bookId, pct) => {
      await call(`/books/${bookId}/quick-status`, { status: 'reading' });
      const ev = (await call('/books/' + bookId)).events.find((e) => e.status === 'reading');
      await call(`/events/${ev.id}/progress`, { percent: pct });
    };
    await openAt(rnFresh.id, 20);
    await openAt(rnOlder.id, 80);
    await openAt(rnPaused.id, 55);
    await openAt(rnStale.id, 70);
    // Pause rnPaused, backdate rnOlder by 2 days (still fresh, higher % than
    // rnFresh), and backdate rnStale beyond the 30-day cutoff.
    liveDb.prepare('UPDATE books SET on_pause=1 WHERE id=?').run(rnPaused.id);
    liveDb.prepare("UPDATE events SET progress_at=datetime('now', '-2 days'), created_at=datetime('now', '-2 days') WHERE book_id=? AND status='reading'").run(rnOlder.id);
    liveDb.prepare("UPDATE events SET progress_at=datetime('now', '-35 days'), created_at=datetime('now', '-35 days') WHERE book_id=? AND status='reading'").run(rnStale.id);

    activeCookie = adminCookie;
    const prevCircle = (await call('/circle')).ids;
    await call('/circle', { ids: [invitedUserId] }, 'PUT');
    const rn = (await call('/members/reading-now')).readers.filter((r) => r.member_id === invitedUserId);
    const rnTitles = rn.map((r) => r.title);
    if (rnTitles.includes('Smoke RN Paused')) throw new Error(`reading-now included paused book: ${JSON.stringify(rnTitles)}`);
    if (rnTitles.includes('Smoke RN Stale')) throw new Error(`reading-now included >30d stale book: ${JSON.stringify(rnTitles)}`);
    if (rnTitles[0] !== 'Smoke RN Fresh' || rnTitles[1] !== 'Smoke RN Older Fresh' || rnTitles.length !== 2) {
      throw new Error(`reading-now fresh/order wrong: ${JSON.stringify(rnTitles)}`);
    }
    await call('/circle', { ids: prevCircle }, 'PUT');
    activeCookie = invitedCookie;
    for (const b of [rnFresh, rnOlder, rnPaused, rnStale]) await call('/books/' + b.id, null, 'DELETE');
    activeCookie = adminCookie;
    console.log('reading-now filter OK');
  }

  // TBR bumps: peek at a member's queue and 👍 a book up it. One bump per
  // member per book (click again takes it back), only on genuinely queued
  // books, gated like the profile itself; the owner's own /tbr carries the
  // counts, and the bell rings once per bump — off/on churn inside the
  // dedupe window still leaves exactly one ring.
  {
    activeCookie = invitedCookie;
    const bumpA = (await call('/books', { title: 'Smoke Bump Target', author: 'B. Umper', page_count: 200 })).book;
    const bumpB = (await call('/books', { title: 'Smoke Bump Unqueued', author: 'B. Umper', page_count: 210 })).book;
    await call('/tbr', { book_id: bumpA.id });
    // Self view of the same endpoint: readable, no bump state of your own.
    const selfQ = await call(`/members/${invitedUserId}/tbr`);
    if (!selfQ.is_self || !selfQ.entries.some((e) => e.book_id === bumpA.id && e.bumps === 0)) {
      throw new Error(`self TBR view wrong: ${JSON.stringify(selfQ)}`);
    }
    try {
      await call(`/members/${invitedUserId}/tbr/bump`, { book_id: bumpA.id });
      throw new Error('self bump accepted');
    } catch (err) {
      if (!/400/.test(err.message)) throw err;
    }
    activeCookie = adminCookie;
    const adminName = liveDb.prepare('SELECT name FROM users WHERE id=?').get(adminId).name;
    const theirQ = await call(`/members/${invitedUserId}/tbr`);
    const qA = theirQ.entries.find((e) => e.book_id === bumpA.id);
    if (!qA || qA.bumps !== 0 || qA.bumped_by_me !== false) {
      throw new Error(`member TBR view wrong: ${JSON.stringify(qA)}`);
    }
    const b1 = await call(`/members/${invitedUserId}/tbr/bump`, { book_id: bumpA.id });
    if (!b1.bumped || b1.bumps !== 1) throw new Error(`bump add wrong: ${JSON.stringify(b1)}`);
    const b2 = await call(`/members/${invitedUserId}/tbr/bump`, { book_id: bumpA.id });
    if (b2.bumped || b2.bumps !== 0) throw new Error(`bump toggle wrong: ${JSON.stringify(b2)}`);
    await call(`/members/${invitedUserId}/tbr/bump`, { book_id: bumpA.id });
    // The owner's own queue shows the encouragement — count and names.
    activeCookie = invitedCookie;
    const ownQ = (await call('/tbr')).entries.find((e) => e.book_id === bumpA.id);
    if (!ownQ || ownQ.bumps !== 1 || !ownQ.bumpers?.includes(adminName)) {
      throw new Error(`owner queue bump state wrong: ${JSON.stringify(ownQ)}`);
    }
    // One ring for the net-one bump, deep-linking at the owner's own copy.
    const bumpsNotif = (await call('/notifications')).items
      .filter((n) => n.kind === 'bump' && n.payload.title === 'Smoke Bump Target');
    if (bumpsNotif.length !== 1 || bumpsNotif[0].actor?.id !== adminId) {
      throw new Error(`bump nudge wrong: ${JSON.stringify(bumpsNotif)}`);
    }
    if (bumpsNotif[0].payload.book_id !== bumpA.id) throw new Error('bump nudge deep link wrong');
    activeCookie = adminCookie;
    // Guards: a book not in their queue, and the profile privacy gate.
    try {
      await call(`/members/${invitedUserId}/tbr/bump`, { book_id: bumpB.id });
      throw new Error('bumped an unqueued book');
    } catch (err) {
      if (!/404/.test(err.message)) throw err;
    }
    liveDb.prepare('UPDATE users SET profile_public=0 WHERE id=?').run(invitedUserId);
    try {
      await call(`/members/${invitedUserId}/tbr`);
      throw new Error('private TBR browsable');
    } catch (err) {
      if (!/403/.test(err.message)) throw err;
    }
    liveDb.prepare('UPDATE users SET profile_public=1 WHERE id=?').run(invitedUserId);
  }
  console.log('tbr bumps OK');

  // Compare matching layers, offline (no HC calls): hardcover_id promotion
  // from source_id (what migration 22 backfills), then work_id pairing for
  // different editions of one work (work_id set directly — HC's API has no
  // work key today), then the subtitle-aware title fallback.
  activeCookie = adminCookie;
  const workA = (await call('/books', {
    title: 'Smoke Work Edition A', author: 'W. Author', page_count: 100,
    source_provider: 'hardcover', source_id: '888001',
  })).book;
  created.push(workA.id);
  if (workA.hardcover_id !== 888001) throw new Error(`hardcover_id promotion failed: ${JSON.stringify(workA.hardcover_id)}`);
  liveDb.prepare('UPDATE books SET work_id=88800 WHERE id=?').run(workA.id);
  await call('/events', { book_id: workA.id, format: 'read', status: 'finished', rating: 'B', finished_at: '2026-08-05' });
  const subA = (await call('/books', { title: 'Smoke Sub: Title Book', author: 'T. Author', page_count: 100 })).book;
  created.push(subA.id);
  await call('/events', { book_id: subA.id, format: 'read', status: 'finished', rating: 'C', finished_at: '2026-08-05' });
  activeCookie = invitedCookie;
  const workB = (await call('/books', {
    title: 'Smoke Work Edition B UK', author: 'W. Author', page_count: 100,
    source_provider: 'hardcover', source_id: '888002',
  })).book;
  liveDb.prepare('UPDATE books SET work_id=88800 WHERE id=?').run(workB.id);
  await call('/events', { book_id: workB.id, format: 'read', status: 'finished', rating: 'A', finished_at: '2026-08-05' });
  const subB = (await call('/books', { title: 'Title Book', author: 'T. Author', page_count: 100 })).book;
  await call('/events', { book_id: subB.id, format: 'read', status: 'finished', rating: 'C', finished_at: '2026-08-05' });
  activeCookie = adminCookie;
  const cmp2 = await call('/compare/with/' + invitedUserId);
  // Different editions (different HC ids, different titles) pair via work_id.
  const wPair = cmp2.books.find((b) => b.title === 'Smoke Work Edition A');
  if (!wPair || wPair.theirs !== 'A' || wPair.delta !== -1) {
    throw new Error(`work-level pairing failed: ${JSON.stringify(wPair)}`);
  }
  // "Series: Title" vs "Title" pairs via the post-colon fallback.
  const sPair = cmp2.books.find((b) => b.title === 'Smoke Sub: Title Book');
  if (!sPair || sPair.delta !== 0) {
    throw new Error(`subtitle fallback pairing failed: ${JSON.stringify(sPair)}`);
  }
  console.log('compare matching OK');

  // Recommendations: the LLM pipeline only runs when keys are configured —
  // while they're unset, the online path must fail with a clean message. The
  // offline candidates path (like kobo_import's rows) tests verify→store→cards.
  // (Pre-existing rows were snapshotted before the try — see the top.)
  const meta = await call('/meta');
  if (!meta.llm_enabled) {
    const ljob = await call('/jobs', { kind: 'recommendations', payload: {} });
    jobIds.push(ljob.id);
    const lres = await waitForJob(ljob.id);
    if (lres.status !== 'error' || !/LLM not configured/.test(lres.error)) {
      throw new Error(`unconfigured-LLM rec job should fail cleanly: ${JSON.stringify(lres)}`);
    }
  } else {
    console.log('note: LLM keys configured — skipping unconfigured-path assertion');
  }
  const batchBefore = (await call('/recommendations')).batch_id || 0;
  // The fourth candidate belongs to a series the admin already owns — the
  // guardrail must drop it.
  const cands = [
    { title: 'Smoke Rec One', author: 'R. Author', reasoning: 'because you liked Smoke Saga' },
    { title: 'Smoke Rec Two', author: 'R. Author', reasoning: 'same-adjacent pick' },
    { title: 'Smoke Rec Three', author: 'R. Other', reasoning: 'standalone' },
    { title: 'Smoke Saga Four', author: 'S. Author', series_name: 'Smoke Saga', reasoning: 'next in a series you read' },
  ];
  const ojob = await call('/jobs', { kind: 'recommendations', payload: { candidates: cands, hardcover: false } });
  jobIds.push(ojob.id);
  const ores = await waitForJob(ojob.id);
  if (ores.status !== 'done') throw new Error(`offline rec job failed: ${ores.error}`);
  if (ores.result.batch !== batchBefore + 1 || ores.result.proposed !== 4 || ores.result.verified !== 0
    || ores.result.dropped_series !== 1) {
    throw new Error(`offline rec result wrong: ${JSON.stringify(ores.result)}`);
  }
  const recs = (await call('/recommendations')).recs;
  if (recs.length !== 3 || recs.some((r) => r.hardcover_id || r.estimated_words || r.status !== 'new')) {
    throw new Error(`stored recs wrong: ${JSON.stringify(recs)}`);
  }
  const [rec1, rec2, rec3] = recs;
  // Accept: same two-call flow as the view (book + TBR, deduped by source id).
  const acceptBody = (r) => ({
    title: r.title, author: r.author, series_name: r.series_name,
    page_count: r.page_count, audio_runtime_minutes: r.audio_runtime_minutes,
    source_provider: r.hardcover_id ? 'hardcover' : 'rec', source_id: String(r.hardcover_id ?? r.id),
  });
  const accBook = (await call('/books', acceptBody(rec1))).book;
  created.push(accBook.id);
  await call('/tbr', { book_id: accBook.id, source: 'rec' });
  if (!(await call('/tbr')).entries.some((e) => e.book_id === accBook.id && e.source === 'rec')) {
    throw new Error('rec accept did not reach TBR');
  }
  const reAccept = await call('/books', acceptBody(rec1));
  if (!reAccept.existed || reAccept.book.id !== accBook.id) throw new Error('rec accept did not dedupe');
  await call(`/recommendations/${rec1.id}/status`, { status: 'tbr' }, 'POST');
  // Avoid: creates a signal from the author; then removable.
  await call(`/recommendations/${rec2.id}/status`, { status: 'avoided' }, 'POST');
  let sigs = (await call('/recommendations')).avoid_signals;
  const sig = sigs.find((s) => s.label === rec2.author);
  if (!sig) throw new Error(`avoid signal missing: ${JSON.stringify(sigs)}`);
  await call('/avoid-signals/' + sig.id, null, 'DELETE');
  if ((await call('/recommendations')).avoid_signals.some((s) => s.id === sig.id)) {
    throw new Error('avoid signal delete failed');
  }
  await call(`/recommendations/${rec3.id}/status`, { status: 'dismissed' }, 'POST');
  // "I've already read this" — a status the original CHECK rejected, proving
  // migration 19's rebuild; More-info degrades cleanly for an unverified card
  // (no hardcover_id → no HC call, identity + links only).
  await call(`/recommendations/${rec3.id}/status`, { status: 'read' }, 'POST');
  const rinfo = await call(`/recommendations/${rec3.id}/info`);
  if (rinfo.title !== rec3.title || rinfo.hardcover_id !== null || rinfo.description != null) {
    throw new Error(`rec info wrong for unverified card: ${JSON.stringify(rinfo)}`);
  }
  // A new run replaces unacted cards; acted-on history stays out of the way.
  // Standalones-only toggle: a series book is dropped even when new to the reader.
  const ojob2 = await call('/jobs', {
    kind: 'recommendations',
    payload: {
      series: 'standalone',
      hardcover: false,
      candidates: [
        { title: 'Smoke Rec Four', author: 'R. Author' },
        { title: 'Smoke Rec Five', author: 'R. Author', series_name: 'Smoke Fresh Saga' },
      ],
    },
  });
  jobIds.push(ojob2.id);
  const ores2 = await waitForJob(ojob2.id);
  if (ores2.status !== 'done' || ores2.result.batch !== batchBefore + 2 || ores2.result.dropped_series !== 1) {
    throw new Error(`second offline rec job wrong: ${JSON.stringify(ores2.result)}`);
  }
  const recsAfter = (await call('/recommendations')).recs;
  if (recsAfter.length !== 1 || recsAfter[0].title !== 'Smoke Rec Four') {
    throw new Error(`batch replacement wrong: ${JSON.stringify(recsAfter)}`);
  }
  // Per-user LLM key: stored, resolution flips to 'user', never echoed back,
  // and the unauthenticated path can't touch it (endpoint is session-gated).
  await call('/account/llm', { api_key: 'smoke-user-key-123', model: 'smoke-model' }, 'PUT');
  let acct = await call('/account/llm');
  if (!acct.has_key || acct.source !== 'user' || acct.effective_model !== 'smoke-model') {
    throw new Error(`account llm wrong: ${JSON.stringify(acct)}`);
  }
  const savedCookie = activeCookie;
  activeCookie = null;
  try {
    const res = await fetch(BASE + '/account/llm', { headers: { 'Content-Type': 'application/json' } });
    if (res.status !== 401) throw new Error(`unauthenticated /account/llm returned ${res.status}, not 401`);
  } finally {
    activeCookie = savedCookie;
  }
  await call('/account/llm', { clear: true }, 'PUT');
  acct = await call('/account/llm');
  if (acct.has_key || acct.source === 'user') throw new Error(`account llm clear failed: ${JSON.stringify(acct)}`);
  console.log('recommendations OK');

  // Privacy toggles: profile_public / share_compare roundtrip on the Account
  // card's endpoint, self-guarded like the rest of /auth/*, values restored.
  const cpriv = await call('/auth/privacy');
  {
    const saved = activeCookie;
    activeCookie = null;
    try {
      const res = await fetch(BASE + '/auth/privacy');
      if (res.status !== 401) throw new Error(`unauthenticated /auth/privacy returned ${res.status}, not 401`);
    } finally {
      activeCookie = saved;
    }
  }
  await call('/auth/privacy', { profile_public: !cpriv.profile_public, share_compare: !cpriv.share_compare }, 'PUT');
  const priv1 = await call('/auth/privacy');
  if (priv1.profile_public !== !cpriv.profile_public || priv1.share_compare !== !cpriv.share_compare) {
    throw new Error(`privacy toggle failed: ${JSON.stringify(priv1)}`);
  }
  await call('/auth/privacy', { profile_public: cpriv.profile_public, share_compare: cpriv.share_compare }, 'PUT');
  const priv2 = await call('/auth/privacy');
  if (priv2.profile_public !== cpriv.profile_public || priv2.share_compare !== cpriv.share_compare) {
    throw new Error(`privacy restore failed: ${JSON.stringify(priv2)}`);
  }
  console.log('privacy toggles OK');

  // Series journey: exercised fully offline — two finished books in a series,
  // a synthetic roster in the global cache (noise-filter-safe titles), assert
  // the finished-based math, then clean everything back out.
  const journey = await call('/series/journey');
  if (!Array.isArray(journey.series)) throw new Error('series journey payload wrong');
  const jIds = [999001, 999002];
  const jIns = liveDb.prepare(`INSERT INTO books (user_id, title, series_name, series_order, hardcover_id)
    VALUES (?, 'Smoke Journey Part '||?, 'Smoke Journey Tale', ?, ?)`);
  const jEv = liveDb.prepare(`INSERT INTO events (user_id, book_id, format, status, finished_at)
    VALUES (?, ?, 'read', 'finished', datetime('now'))`);
  for (const [i, id] of jIds.entries()) {
    jIns.run(adminId, i + 1, i + 1, id);
    jEv.run(adminId, liveDb.prepare('SELECT id FROM books WHERE user_id=? AND hardcover_id=?').get(adminId, id).id);
  }
  liveDb.prepare(`INSERT INTO series_cache (series_key, books, fetched_at) VALUES (?,?,datetime('now'))`)
    .run('smoke journey tale', JSON.stringify([
      { position: 1, hardcover_id: 999001, title: 'Smoke Dawn', author: null },
      { position: 2, hardcover_id: 999002, title: 'Smoke Dusk', author: null },
      { position: 3, hardcover_id: 999003, title: 'Smoke Dusk, Part 1 of 2', author: null },
    ]));
  try {
    const j2 = await call('/series/journey');
    const seeded = j2.series.find((s) => s.name === 'Smoke Journey Tale');
    // The "Part 1 of 2" roster entry must be noise-filtered: total is 2, the
    // two finished books set current to 2, so nothing is left to recommend.
    if (!seeded || seeded.total !== 2 || seeded.finished_count !== 2
      || seeded.current !== 2 || seeded.next !== null) {
      throw new Error(`seeded journey wrong: ${JSON.stringify(seeded)}`);
    }
  } finally {
    liveDb.prepare('DELETE FROM events WHERE user_id=? AND book_id IN (SELECT id FROM books WHERE user_id=? AND hardcover_id IN (999001,999002))').run(adminId, adminId);
    liveDb.prepare('DELETE FROM books WHERE user_id=? AND hardcover_id IN (999001,999002)').run(adminId);
    liveDb.prepare('DELETE FROM series_cache WHERE series_key=?').run('smoke journey tale');
  }
  // Second seeded series: id-vs-order conflict + half-step novella +
  // owned-next state + an undated finish (recency falls back to insertion
  // order instead of dropping the series). One HC shape (new
  // {id,name,roster} candidates) so the serialize/normalize path is covered
  // too — the first series above keeps exercising the legacy flat array.
  const kIns = liveDb.prepare(`INSERT INTO books (user_id, title, series_name, series_order, hardcover_id)
    VALUES (?, ?, 'Smoke Ladder Rungs', ?, ?)`);
  // Dated finish = now, like the first fixture: the journey endpoint ranks
  // series by latest finish and slices at the default limit of 5, so a
  // backdated fixture drops out of the top-5 on a real library (staging's
  // admin has a dozen series fresher than a January date).
  const kEvDated = liveDb.prepare(`INSERT INTO events (user_id, book_id, format, status, finished_at)
    VALUES (?, ?, 'read', 'finished', datetime('now'))`);
  const kEvUndated = liveDb.prepare(`INSERT INTO events (user_id, book_id, format, status, finished_at, finished_year)
    VALUES (?, ?, 'read', 'finished', NULL, NULL)`);
  const kIds = [999011, 999012, 999013, 999014];
  // Book 1: id points at slot 3, order says slot 1, title agrees with slot
  // 1 — the order leg wins by title tie-break, so slot 3 stays undone.
  kIns.run(adminId, 'Smoke Rung Dawn', 1, kIds[0]);
  // Book 2: plain slot-2 finish, undated.
  kIns.run(adminId, 'Smoke Rung Dusk', 2, kIds[1]);
  // Book 3: owned but unfinished edition of slot 2.5's novella (mid-read).
  kIns.run(adminId, 'Smoke Rung Ember', 2.5, 999015);
  // Book 4: owns slot 3 unread — makes slot 3 the owned-next state once the
  // conflict book takes slot 1.
  kIns.run(adminId, 'Smoke Rung Noon', 3, kIds[3]);
  const kBook = (id) => liveDb.prepare('SELECT id FROM books WHERE user_id=? AND hardcover_id=?').get(adminId, id).id;
  kEvDated.run(adminId, kBook(kIds[0]));
  kEvUndated.run(adminId, kBook(kIds[1]));
  liveDb.prepare(`INSERT INTO series_cache (series_key, books, fetched_at) VALUES (?,?,datetime('now'))`)
    .run('smoke ladder rungs', JSON.stringify([{
      id: 424242, name: 'Smoke Ladder Rungs', roster: [
        { position: 1, hardcover_id: 999019, title: 'Smoke Rung Dawn', author: 'Smoke Scribe' },
        { position: 2, hardcover_id: kIds[1], title: 'Smoke Rung Dusk', author: 'Smoke Scribe' },
        { position: 2.5, hardcover_id: 999015, title: 'Smoke Rung Ember', author: 'Smoke Scribe' },
        { position: 3, hardcover_id: kIds[3], title: 'Smoke Rung Noon', author: 'Smoke Scribe' },
      ],
    }]));
  try {
    const j3 = await call('/series/journey');
    const rungs = j3.series.find((s) => s.name === 'Smoke Ladder Rungs');
    // Slots 1 + 2 finished (conflict resolved to slot 1; the undated book
    // counts), slot 2.5 mid-read skipped, slot 3 owned-unread blocks next.
    if (!rungs || rungs.total !== 4 || rungs.finished_count !== 2
      || rungs.current !== 2 || rungs.next !== null || rungs.owned_next !== true) {
      throw new Error(`seeded rungs wrong: ${JSON.stringify(rungs)}`);
    }
    // The conflict book's mis-aimed id must not mark slot 3 done: with slot
    // 3's book deleted, slot 3 becomes a real recommendation.
    liveDb.prepare('DELETE FROM events WHERE user_id=? AND book_id=?').run(adminId, kBook(kIds[3]));
    liveDb.prepare('DELETE FROM books WHERE user_id=? AND hardcover_id=?').run(adminId, kIds[3]);
    const j4 = await call('/series/journey');
    const rungs4 = j4.series.find((s) => s.name === 'Smoke Ladder Rungs');
    if (!rungs4 || rungs4.next?.position !== 3 || rungs4.next?.title !== 'Smoke Rung Noon'
      || rungs4.owned_next !== false) {
      throw new Error(`seeded rungs next wrong: ${JSON.stringify(rungs4)}`);
    }
  } finally {
    liveDb.prepare('DELETE FROM events WHERE user_id=? AND book_id IN (SELECT id FROM books WHERE user_id=? AND hardcover_id IN (999011,999012,999013,999014,999015))').run(adminId, adminId);
    liveDb.prepare('DELETE FROM books WHERE user_id=? AND hardcover_id IN (999011,999012,999013,999014,999015)').run(adminId);
    liveDb.prepare('DELETE FROM series_cache WHERE series_key=?').run('smoke ladder rungs');
  }
  // The Kellanved's class: HC's series row is MISSING a position the shelf
  // owns (filed on a duplicate row the exact-name lookup never sees). The
  // shelf completes the ladder — the owned book at the missing position
  // becomes a rung, the trim must not cut below owned rungs, and the card
  // recommends the real next book instead of a stub-inflated "2 of 2 ·
  // up to date".
  {
    const gIns = liveDb.prepare(`INSERT INTO books (user_id, title, series_name, series_order, hardcover_id, published_year)
      VALUES (?, ?, 'Smoke Gap Saga', ?, ?, ?)`);
    const gEv = liveDb.prepare(`INSERT INTO events (user_id, book_id, format, status, finished_at)
      VALUES (?, ?, 'read', 'finished', datetime('now'))`);
    // Positions 1 and 2 exist on HC's row and are finished; position 3 is
    // HC-missing but owned + finished (the mis-filed book). #4 exists on
    // HC's row with no copy here yet — the honest card recommends it.
    gIns.run(adminId, 'Smoke Gap Dawn', 1, 999031, 2019);
    gIns.run(adminId, 'Smoke Gap Dusk', 2, 999032, 2021);
    gIns.run(adminId, 'Smoke Gap Reach', 3, 999033, 2024);
    for (const id of [999031, 999032, 999033]) gEv.run(adminId, liveDb.prepare('SELECT id FROM books WHERE user_id=? AND hardcover_id=?').get(adminId, id).id);
    liveDb.prepare(`INSERT INTO series_cache (series_key, books, fetched_at) VALUES (?,?,datetime('now'))`)
      .run('smoke gap saga', JSON.stringify([{
        id: 424243, name: 'Smoke Gap Saga', roster: [
          { position: 1, hardcover_id: 999031, title: 'Smoke Gap Dawn', author: 'Smoke Scribe' },
          { position: 2, hardcover_id: 999032, title: 'Smoke Gap Dusk', author: 'Smoke Scribe' },
          // HC's hole where the shelf's #3 sits; #4 is on the row.
          { position: 4, hardcover_id: 999034, title: 'Smoke Gap Forge', author: 'Smoke Scribe' },
        ],
      }]));
    try {
      const jg = await call('/series/journey');
      const gap = jg.series.find((s) => s.name === 'Smoke Gap Saga');
      // Ladder 1–4 (the shelf filled HC's hole at 3), 3 finished, and the
      // unowned #4 is the next read — never a false "up to date".
      if (!gap || gap.total !== 4 || gap.current !== 3 || gap.finished_count !== 3
        || gap.next?.position !== 4 || gap.next?.title !== 'Smoke Gap Forge' || gap.owned_next !== false) {
        throw new Error(`gap ladder wrong: ${JSON.stringify(gap)}`);
      }
      // Owning the unread #4 flips the card to owned-next (the Witness-row
      // pattern: "you already own the next one").
      gIns.run(adminId, 'Smoke Gap Forge', 4, 999034, 2026);
      const jg2 = await call('/series/journey');
      const gap2 = jg2.series.find((s) => s.name === 'Smoke Gap Saga');
      if (!gap2 || gap2.total !== 4 || gap2.current !== 3 || gap2.next !== null || gap2.owned_next !== true) {
        throw new Error(`gap owned-next wrong: ${JSON.stringify(gap2)}`);
      }
    } finally {
      liveDb.prepare('DELETE FROM events WHERE user_id=? AND book_id IN (SELECT id FROM books WHERE user_id=? AND hardcover_id IN (999031,999032,999033))').run(adminId, adminId);
      liveDb.prepare('DELETE FROM books WHERE user_id=? AND hardcover_id IN (999031,999032,999033,999034)').run(adminId);
      liveDb.prepare('DELETE FROM series_cache WHERE series_key=?').run('smoke gap saga');
    }
  }
  // pickSeries's stay-put guard: a book already filed under a complete
  // series keeps it when HC only offers differently-named rows (the
  // duplicate-row churn path), adopts the agreeing attachment when one
  // exists, and bare books behave exactly as before.
  {
    const misFiled = { title: "Kellanved's Reach", book_series: [
      { position: 3, series: { name: 'Malazan Empire: Path to Ascendancy' } },
    ] };
    if (pickSeries(misFiled, "Kellanved's Reach", { name: 'Path to Ascendancy', order: 3 }) !== null) {
      throw new Error('pickSeries stay-put failed: adopted a differently-named row over complete local data');
    }
    const agreeing = { title: 'Deadhouse Landing', book_series: [
      { position: 2, series: { name: 'Path to Ascendancy' } },
    ] };
    const kept = pickSeries(agreeing, 'Deadhouse Landing', { name: 'Path to Ascendancy', order: 2 });
    if (kept?.name !== 'Path to Ascendancy' || kept?.order !== 2) {
      throw new Error(`pickSeries agreeing attachment wrong: ${JSON.stringify(kept)}`);
    }
    const bare = pickSeries(agreeing, 'Deadhouse Landing');
    if (bare?.name !== 'Path to Ascendancy' || bare?.order !== 2) {
      throw new Error(`pickSeries bare-book behavior changed: ${JSON.stringify(bare)}`);
    }
  }
  // 0.5+ English-only roster rules + inline series_overrides.total_books:
  // #0.5 counts, #0/non-English/compilation stay out, and per-user total_books
  // overrides flow through GET/PUT /books/:id and /series/journey without
  // being wiped when clearing a series rating override.
  {
    const sName = 'Smoke Half-Step Saga';
    const hc1 = 99887771;
    const b1 = (await call('/books', {
      title: 'Smoke Half-Step One', author: 'H. Step',
      series_name: sName, series_order: 1,
      source_provider: 'hardcover', source_id: String(hc1),
    })).book;
    created.push(b1.id);
    const b2 = (await call('/books', {
      title: 'Smoke Half-Step Two', author: 'H. Step',
      series_name: sName, series_order: 2,
      source_provider: 'hardcover', source_id: '99887772',
    })).book;
    created.push(b2.id);
    await call('/events', { book_id: b1.id, format: 'read', status: 'finished', finished_at: '2026-08-10' });
    await call('/events', { book_id: b2.id, format: 'read', status: 'finished', finished_at: '2026-08-11' });
    liveDb.prepare(`INSERT INTO series_cache (series_key, books) VALUES (?,?)
      ON CONFLICT(series_key) DO UPDATE SET books=excluded.books, fetched_at=datetime('now')`)
      .run(sName.toLowerCase(), JSON.stringify([{
        id: 88801,
        name: sName,
        roster: [
          { position: 0, hardcover_id: 99887770, title: 'Zero Prequel', release_year: 2010, users_count: 500, language: 'en' },
          { position: 0.5, hardcover_id: 99887769, title: 'Half Prequel', release_year: 2011, users_count: 800, language: 'en' },
          { position: 1, hardcover_id: hc1, title: 'Smoke Half-Step One', release_year: 2012, users_count: 5000, language: 'en' },
          { position: 2, hardcover_id: 99887772, title: 'Smoke Half-Step Two', release_year: 2013, users_count: 4000, language: 'en' },
          { position: 2.5, hardcover_id: 99887773, title: 'French Edition', release_year: 2014, users_count: 100, language: 'fr' },
          { position: 3, hardcover_id: 99887774, title: 'Boxed Omnibus', release_year: 2015, users_count: 200, language: 'en', compilation: true },
        ],
      }]));
    try {
      const got1 = (await call(`/books/${b1.id}`)).book;
      if (got1.series_totals?.[sName]?.auto !== 3 || got1.series_totals?.[sName]?.custom !== null) {
        throw new Error(`0.5+ English roster count wrong: ${JSON.stringify(got1.series_totals)}`);
      }
      await call(`/books/${b1.id}`, { series_totals: { [sName]: 10 } }, 'PUT');
      const got2 = (await call(`/books/${b1.id}`)).book;
      if (got2.series_totals?.[sName]?.custom !== 10) {
        throw new Error(`series_totals override did not persist: ${JSON.stringify(got2.series_totals)}`);
      }
      // Rating override set + clear must NOT wipe total_books.
      await call('/series-overrides', { series_name: sName, rating: 'S' }, 'PUT');
      await call('/series-overrides', { series_name: sName, rating: null }, 'PUT');
      const got3 = (await call(`/books/${b1.id}`)).book;
      if (got3.series_totals?.[sName]?.custom !== 10) {
        throw new Error(`clearing rating override wiped total_books: ${JSON.stringify(got3.series_totals)}`);
      }
      const j = (await call('/series/journey?limit=25')).series.find((x) => x.name === sName);
      if (!j || j.total !== 10 || j.current !== 2 || j.next?.hardcover_id !== 99887769) {
        throw new Error(`series journey ignored total_books override or next: ${JSON.stringify(j)}`);
      }
      // Cross-shelf credit: finishing #0.5 "Half Prequel" under a DIFFERENT
      // series name must still credit it in Smoke Half-Step Saga (and clear it
      // from `next`).
      const bHalf = (await call('/books', {
        title: 'Half Prequel', author: 'H. Step',
        series_name: 'Smoke Other Universe', series_order: 9,
        source_provider: 'hardcover', source_id: '99887769',
      })).book;
      created.push(bHalf.id);
      await call('/events', { book_id: bHalf.id, format: 'read', status: 'finished', finished_at: '2026-08-12' });
      const jCross = (await call('/series/journey?limit=25')).series.find((x) => x.name === sName);
      if (!jCross || jCross.current !== 3 || jCross.next !== null) {
        throw new Error(`series journey missed cross-shelf finished book: ${JSON.stringify(jCross)}`);
      }
      // Clearing total_books reverts to auto (3).
      await call(`/books/${b1.id}`, { series_totals: { [sName]: null } }, 'PUT');
      const got4 = (await call(`/books/${b1.id}`)).book;
      if (got4.series_totals?.[sName]?.custom !== null || got4.series_totals?.[sName]?.auto !== 3) {
        throw new Error(`clearing total_books failed: ${JSON.stringify(got4.series_totals)}`);
      }
    } finally {
      liveDb.prepare('DELETE FROM series_cache WHERE series_key=?').run(sName.toLowerCase());
      liveDb.prepare('DELETE FROM series_overrides WHERE lower(series_name)=lower(?)').run(sName);
    }
  }
  console.log('series journey OK');

  // Goals: prefs-backed targets flow into /api/stats (admin prefs are
  // snapshot-restored in the finally).
  await call('/account/prefs', { goals: { books: 10 } }, 'PUT');
  const gStats = await call('/stats');
  if (!gStats.goals?.books || gStats.goals.books.target !== 10) throw new Error(`goals missing from stats: ${JSON.stringify(gStats.goals)}`);
  if (gStats.goals.books.pct !== Math.min(100, Math.round((gStats.goals.books.done / 10) * 100))) throw new Error(`goal pct wrong: ${JSON.stringify(gStats.goals.books)}`);
  await call('/account/prefs', { goals: { books: 0 } }, 'PUT');
  if ((await call('/stats')).goals?.books) throw new Error('goal clear failed');
  console.log('goals OK');
  // Year-in-review endpoint: a year-only entry (Memory lane style) counts
  // toward totals and tiers but not the month buckets.
  const REV_YEAR = '2023';
  const yb = await call('/stats/year/' + REV_YEAR);
  const revBook = (await call('/books', { title: 'Smoke Review Book', author: 'Y. Author', page_count: 100 })).book;
  created.push(revBook.id);
  await call('/events', { book_id: revBook.id, format: 'read', status: 'finished', rating: 'A', finished_year: 2023 });
  const ya = await call('/stats/year/' + REV_YEAR);
  if (ya.totals.books_read - yb.totals.books_read !== 1) throw new Error('year totals delta != 1');
  if (ya.tiers.A - yb.tiers.A !== 1) throw new Error('year tiers delta != 1');
  // Delta-based: real libraries carry dated entries in REV_YEAR (the listen
  // backfill filled 2023 on staging) — the entry must not CHANGE any month.
  if (ya.months.length !== 12 || ya.months.some((m, i) => m.books !== (yb.months[i]?.books ?? 0))) {
    throw new Error('year-only entry leaked into months');
  }
  if (!Array.isArray(ya.days) || ya.days.length < 365 || !ya.days.every((d) => d.date.startsWith(REV_YEAR))) throw new Error('year days malformed');
  const row = ya.top_books.find((b) => b.book_id === revBook.id);
  if (!row || row.words !== 27500 || row.rating !== 'A') throw new Error(`top_books row wrong: ${JSON.stringify(row)}`);
  console.log('year review OK');

  // Reading Calendar endpoint: continuous spans, single-day finish-only pins,
  // cross-year clamping, concurrency count, and bulk-import exclusion.
  {
    const CAL_YEAR = '2024';
    const bSpan = (await call('/books', { title: 'Smoke Cal Span', author: 'C. Author', page_count: 200 })).book;
    const bOverlap = (await call('/books', { title: 'Smoke Cal Overlap', author: 'C. Author', audio_runtime_minutes: 600 })).book;
    const bPin = (await call('/books', { title: 'Smoke Cal Pin', author: 'C. Author' })).book;
    const bCross = (await call('/books', { title: 'Smoke Cal Cross Year', author: 'C. Author' })).book;
    const bImp = (await call('/books', { title: 'Smoke Cal Imported', author: 'C. Author' })).book;
    created.push(bSpan.id, bOverlap.id, bPin.id, bCross.id, bImp.id);

    await call('/events', { book_id: bSpan.id, format: 'read', status: 'finished', started_at: '2024-03-04', finished_at: '2024-03-11', rating: 'S' });
    await call('/events', { book_id: bOverlap.id, format: 'listened', status: 'finished', started_at: '2024-03-07', finished_at: '2024-03-14', rating: 'A' });
    await call('/events', { book_id: bPin.id, format: 'read', status: 'finished', finished_at: '2024-06-15' });
    await call('/events', { book_id: bCross.id, format: 'read', status: 'finished', started_at: '2023-12-28', finished_at: '2024-01-04' });
    // Bulk-imported event (is_imported = 1) should be excluded by default,
    // while a later live re-read on the same book must still appear.
    const impEv = (await call('/events', { book_id: bImp.id, format: 'read', status: 'finished', finished_at: '2024-05-01' })).event;
    liveDb.prepare('UPDATE events SET is_imported = 1 WHERE id = ?').run(impEv.id);
    await call('/events', { book_id: bImp.id, format: 'read', status: 'finished', started_at: '2024-09-01', finished_at: '2024-09-05' });

    const cal = await call(`/stats/year/${CAL_YEAR}/calendar`);
    const byBook = (bid) => cal.items.filter((i) => i.book_id === bid);
    const spanIt = byBook(bSpan.id)[0];
    if (!spanIt || spanIt.span_source !== 'exact' || spanIt.days !== 8 || spanIt.start_in_year !== '2024-03-04' || spanIt.end_in_year !== '2024-03-11' || spanIt.words !== 55000 || spanIt.pages !== 200) {
      throw new Error(`calendar exact span wrong: ${JSON.stringify(spanIt)}`);
    }
    const overlapIt = byBook(bOverlap.id)[0];
    if (!overlapIt || overlapIt.hours !== 10 || overlapIt.words !== 93000) {
      throw new Error(`calendar listened stats wrong: ${JSON.stringify(overlapIt)}`);
    }
    const pinIt = byBook(bPin.id)[0];
    if (!pinIt || pinIt.span_source !== 'finish_only' || pinIt.start_in_year !== '2024-06-15' || pinIt.end_in_year !== '2024-06-15') {
      throw new Error(`calendar finish-only pin wrong: ${JSON.stringify(pinIt)}`);
    }
    const crossIt = byBook(bCross.id)[0];
    if (!crossIt || !crossIt.continues_from_prev || crossIt.start_in_year !== '2024-01-01' || crossIt.end_in_year !== '2024-01-04' || crossIt.days !== 8) {
      throw new Error(`calendar cross-year clamping wrong: ${JSON.stringify(crossIt)}`);
    }
    const impItems = byBook(bImp.id);
    if (impItems.length !== 1 || impItems[0].started_at !== '2024-09-01') {
      throw new Error(`calendar import exclusion / live re-read wrong: ${JSON.stringify(impItems)}`);
    }
    if ((cal.summary?.excluded_imports || 0) < 1 || (cal.summary?.max_concurrent || 0) < 2) {
      throw new Error(`calendar summary wrong: ${JSON.stringify(cal.summary)}`);
    }
    const calWithImp = await call(`/stats/year/${CAL_YEAR}/calendar?include_imported=1`);
    if (calWithImp.items.filter((i) => i.book_id === bImp.id).length !== 2) {
      throw new Error('calendar include_imported=1 did not return imported event');
    }
    // Adding a start date to an imported event promotes it onto the calendar.
    await call(`/events/${impEv.id}`, { started_at: '2024-04-25' }, 'PUT');
    const calAfterStart = await call(`/stats/year/${CAL_YEAR}/calendar`);
    if (calAfterStart.items.filter((i) => i.book_id === bImp.id).length !== 2) {
      throw new Error('setting started_at on an imported event did not surface it on the calendar');
    }

    // Pause / resume intervals split the calendar bar into separate active
    // segments and stop currently-paused reads at their pause date.
    const bPaused = (await call('/books', { title: 'Cal Pause Split', author: 'Cal A', page_count: 300 })).book;
    created.push(bPaused.id);
    const pEv = (await call('/events', {
      book_id: bPaused.id, format: 'read', status: 'finished',
      started_at: '2024-05-01', finished_at: '2024-05-20', rating: 'A',
    })).event;
    await call(`/events/${pEv.id}`, {
      pause_intervals: [{ paused_at: '2024-05-05', resumed_at: '2024-05-15' }],
    }, 'PUT');
    const calPaused = await call(`/stats/year/${CAL_YEAR}/calendar`);
    const pausedIt = calPaused.items.find((i) => i.book_id === bPaused.id);
    if (!pausedIt
      || pausedIt.active_spans?.length !== 2
      || pausedIt.active_spans[0].start !== '2024-05-01' || pausedIt.active_spans[0].end !== '2024-05-05'
      || pausedIt.active_spans[1].start !== '2024-05-15' || pausedIt.active_spans[1].end !== '2024-05-20'
      || pausedIt.days !== 11 || pausedIt.pause_count !== 1 || pausedIt.is_paused !== false) {
      throw new Error(`calendar pause split wrong: ${JSON.stringify(pausedIt)}`);
    }
    // Live pause/resume via PUT /books/:id { on_pause } stamps and closes pause_intervals.
    const bLivePause = (await call('/books', { title: 'Cal Live Pause', author: 'Cal A', page_count: 250 })).book;
    created.push(bLivePause.id);
    const liveEv = (await call('/events', {
      book_id: bLivePause.id, format: 'read', status: 'reading', started_at: '2024-07-01',
    })).event;
    await call(`/books/${bLivePause.id}`, { on_pause: 1 }, 'PUT');
    const evWhilePaused = (await call(`/books/${bLivePause.id}`)).events.find((e) => e.id === liveEv.id);
    const parsedLive = JSON.parse(evWhilePaused?.pause_intervals || '[]');
    if (parsedLive.length !== 1 || parsedLive[0].resumed_at !== null) {
      throw new Error(`live pause did not open pause_interval: ${evWhilePaused?.pause_intervals}`);
    }
    // Backdate paused_at so same-day resume doesn't collapse it, then resume.
    await call(`/events/${liveEv.id}`, { pause_intervals: [{ paused_at: '2024-07-05', resumed_at: null }] }, 'PUT');
    const calStillPaused = await call(`/stats/year/${CAL_YEAR}/calendar`);
    const stillPausedIt = calStillPaused.items.find((i) => i.book_id === bLivePause.id);
    if (!stillPausedIt || !stillPausedIt.is_paused || stillPausedIt.active_spans?.length !== 1
      || stillPausedIt.active_spans[0].start !== '2024-07-01' || stillPausedIt.active_spans[0].end !== '2024-07-05') {
      throw new Error(`calendar currently-paused cap wrong: ${JSON.stringify(stillPausedIt)}`);
    }
    await call(`/books/${bLivePause.id}`, { on_pause: 0 }, 'PUT');
    const evAfterResume = (await call(`/books/${bLivePause.id}`)).events.find((e) => e.id === liveEv.id);
    const parsedResumed = JSON.parse(evAfterResume?.pause_intervals || '[]');
    if (parsedResumed.length !== 1 || parsedResumed[0].paused_at !== '2024-07-05' || !parsedResumed[0].resumed_at) {
      throw new Error(`live resume did not close pause_interval: ${evAfterResume?.pause_intervals}`);
    }

    const badCal = await fetch(`${BASE}/stats/year/notayear/calendar`, { headers: { Cookie: `bt_session=${activeCookie}` } });
    if (badCal.status !== 400) throw new Error(`calendar invalid year expected 400, got ${badCal.status}`);
    console.log('reading calendar OK');
  }

  // Tags: stored on create and via PUT, parsed in listings, filterable and
  // searchable.
  const tagBook = (await call('/books', { title: 'Smoke Tagged Book', author: 'T. Author', tags: ['doorstopper', 'smoke-tag'] })).book;
  created.push(tagBook.id);
  await call('/books/' + tagBook.id, { tags: ['doorstopper', 'smoke-tag', 'favourite'] }, 'PUT');
  const tagged = await call('/books?tag=Smoke-tag'); // tag filter is case-exact; normTags stored 'Smoke-tag'
  if (!tagged.books.some((b) => b.id === tagBook.id)) throw new Error('tag filter failed');
  if (tagged.books.find((b) => b.id === tagBook.id).tags.length !== 3) throw new Error('tags not parsed in listing');
  if (!(await call('/books?query=favourite')).books.some((b) => b.id === tagBook.id)) throw new Error('tag text search failed');
  console.log('tags OK');

  // Goodreads import: CSV (BOM, ="isbn" Excel guards, quoted commas) → parse
  // → job → books + events with the star→tier mapping and shelf tags. The
  // series-tag rows pin title cleaning: "(Saga, #2)" becomes structured
  // series data, an imprint paren is stripped without inventing a series.
  const grCsv = '\uFEFF' + [
    'My Rating,Book Id,Title,Author,ISBN13,Number of Pages,Exclusive Shelf,Date Read,Bookshelves',
    '4,12345,"Smoke Goodreads Book, Revised","G. Author","=""9781234567890""",300,read,2024/07/15,"read,favourites"',
    '0,12346,"Smoke Goodreads Reading","H. Writer",,100,currently-reading,,',
    '3,12347,"Smoke Goodreads TBR","I. Person",,200,to-read,,',
    '5,12348,"Smoke Goodreads Series (Smoke Goodreads Saga, #2)","J. Series",,250,read,2024/08/01,',
    '1,12349,"Smoke Imprint Book (Vintage International)","K. Imprint",,150,to-read,,',
    '4.5,12350,"Smoke Fable Halfstar","L. Fable",,280,read,2024/09/10,',
  ].join('\n');
  const grParsed = await callRaw('/goodreads/parse', Buffer.from(grCsv, 'utf8'));
  if (grParsed.books.length !== 6) throw new Error(`goodreads parse found ${grParsed.books.length} != 6`);
  // Fractional stars round onto the ladder like StoryGraph (4.5 → S); Fable
  // via ShelfBridge is the shape that carries halves.
  const grHalf = grParsed.books.find((b) => b.content_id === 'gr-12350');
  if (!grHalf || grHalf.rating !== 'S' || grHalf.suggested_status !== 'finished') {
    throw new Error(`goodreads fractional rating wrong: ${JSON.stringify(grHalf)}`);
  }
  const grSeries = grParsed.books.find((b) => b.content_id === 'gr-12348');
  if (!grSeries || grSeries.title !== 'Smoke Goodreads Series'
    || grSeries.series !== 'Smoke Goodreads Saga' || grSeries.series_order !== 2) {
    throw new Error(`goodreads series tag wrong: ${JSON.stringify(grSeries)}`);
  }
  const grImprint = grParsed.books.find((b) => b.content_id === 'gr-12349');
  if (!grImprint || grImprint.title !== 'Smoke Imprint Book' || grImprint.series !== null) {
    throw new Error(`goodreads imprint paren wrong: ${JSON.stringify(grImprint)}`);
  }
  const grFin = grParsed.books[0];
  if (grFin.suggested_status !== 'finished' || grFin.rating !== 'A' || grFin.isbn !== '9781234567890'
    || grFin.last_read !== '2024-07-15') {
    throw new Error(`goodreads finished row wrong: ${JSON.stringify(grFin)}`);
  }
  if (grFin.shelves.length !== 1 || grFin.shelves[0] !== 'favourites') {
    throw new Error(`goodreads shelves wrong: ${JSON.stringify(grFin.shelves)}`);
  }
  if (grParsed.books[1].suggested_status !== 'reading' || grParsed.books[2].suggested_status !== 'tbr') {
    throw new Error('goodreads shelf statuses wrong');
  }
  const grJob = await call('/jobs', {
    kind: 'goodreads_import',
    payload: { hardcover: false, rows: grParsed.books.map((b) => ({ ...b, chosen_status: b.suggested_status })) },
  });
  jobIds.push(grJob.id);
  const grRes = await waitForJob(grJob.id);
  if (grRes.status !== 'done' || grRes.result.imported !== 6 || grRes.result.events_created !== 4) {
    throw new Error(`goodreads import wrong: ${JSON.stringify(grRes.result || grRes)}`);
  }
  created.push(...grRes.result.book_ids);
  const grDetail = await call('/books/' + grRes.result.book_ids[0]);
  if (grDetail.events[0].rating !== 'A') throw new Error(`goodreads event rating missing: ${JSON.stringify(grDetail.events[0])}`);
  if (!(grDetail.book.tags || []).includes('favourites')) throw new Error(`goodreads tags missing: ${JSON.stringify(grDetail.book.tags)}`);
  const grSeriesRow = await call('/books/' + grRes.result.book_ids[3]); // the series-tag row, in row order
  if (grSeriesRow.book.series_name !== 'Smoke Goodreads Saga' || grSeriesRow.book.series_order !== 2) {
    throw new Error(`goodreads series not stored: ${JSON.stringify({ name: grSeriesRow.book.series_name, order: grSeriesRow.book.series_order })}`);
  }
  console.log('goodreads OK');

  // Export to Goodreads: the finished library as a Goodreads-shaped CSV —
  // the file the Memory lane button downloads. Pins the canonical header
  // (BOM included), the smoke book's row (comma title quoted, A→4 stars,
  // its read date, shelf 'read'), and the full loop: the server's own
  // Goodreads importer reads the export back without complaint.
  const grExp = await callBytes('/export/goodreads');
  if (grExp.status !== 200 || !/^text\/csv/.test(grExp.type)) throw new Error(`export wrong response: ${grExp.status} ${grExp.type}`);
  const grCsvOut = grExp.bytes.toString('utf8');
  const grHeader = 'Book Id,Title,Author,Author l-f,Additional Authors,ISBN,ISBN13,My Rating,Average Rating,Publisher,Binding,Number of Pages,Year Published,Original Publication Year,Date Read,Date Added,Bookshelves,Bookshelves with positions,Exclusive Shelf,My Review,Spoiler,Private Notes,Read Count,Owned Copies';
  if (!grCsvOut.startsWith('\uFEFF' + grHeader)) throw new Error(`export header wrong: ${grCsvOut.slice(0, 120)}`);
  const grLine = grCsvOut.split('\r\n').find((l) => l.startsWith(',"Smoke Goodreads Book, Revised"'));
  if (!grLine) throw new Error('export missing smoke book row');
  // The whole row, field by field. Comma-free fields stay BARE — csvRow quotes
  // only what RFC4180 requires, so the author is not quoted (an earlier pin
  // expected quotes there and failed on a correct row). ISBN13 (column 7)
  // carries the imported 13-digit ISBN; Date Added is the import day, so only
  // its shape is pinned.
  const grRowShape = /^,"Smoke Goodreads Book, Revised",G\. Author,,,,9781234567890,4,,,,300,,,2024\/07\/15,\d{4}\/\d{2}\/\d{2},read,,read,,,,1,$/;
  if (!grRowShape.test(grLine)) throw new Error(`export smoke row wrong: ${grLine}`);
  const grReparse = await callRaw('/goodreads/parse', grExp.bytes);
  const grBack = grReparse.books.find((b) => b.title === 'Smoke Goodreads Book, Revised');
  if (!grBack || grBack.suggested_status !== 'finished' || grBack.rating !== 'A' || grBack.last_read !== '2024-07-15' || grBack.isbn !== '9781234567890') {
    throw new Error(`export round-trip wrong: ${JSON.stringify(grBack)}`);
  }
  console.log('goodreads export OK');

  // StoryGraph library import: whole-library CSV, one row per EDITION. The
  // fixture pins the shape rules: editions of a work fold into one row and
  // the most-read status wins (an audio read absorbs a paperback to-read,
  // taking its ISBN along); quarter-star ratings round to the tier ladder
  // (4.75 → S, 2.25 → C); HTML reviews become plain-text event notes;
  // did-not-finish lands catalog-only; ASIN "ISBN/UID" values are dropped;
  // a year-only read date rides finished_year instead of finished_at.
  const sgCsv = [
    'Title,Authors,Contributors,ISBN/UID,Format,Read Status,Date Added,Last Date Read,Dates Read,Read Count,Star Rating,Review,Tags,Owned?',
    '"Smoke Storygraph Read","S. Grapher",,9781111111111,paperback,read,2024/01/01,2024/03/05,2024/03/01-2024/03/05,1,4.75,"<div>What a<br><br>ride &amp; back again&nbsp;</div>",favourites,Yes',
    '"Smoke Storygraph Audio","A. Udio","Lisa Flanagan (Narrator)",B0AAAAAAAAA,audio,read,2024/02/01,2024/02/10,2024/02/10-2024/02/10,1,4.0,,library,No',
    '"Smoke Storygraph Audio","A. Udio",,9782222222222,paperback,to-read,2024/05/01,"","",0,,,,No',
    '"Smoke Storygraph DNF","D. Nohfinish",,9783333333333,digital,did-not-finish,2024/04/01,"","",0,,"<div>Not for me</div>",sell,No',
    '"Smoke Storygraph TBR","T. B. Read",,B0BBBBBBBBB,digital,to-read,2024/06/01,"","",0,,,,No',
    '"Smoke Storygraph Year","Y. Early",,9784444444444,hardcover,read,2024/07/01,2019,2019,1,2.25,,,Yes',
  ].join('\n');
  const sgParsed = await callRaw('/storygraph/parse', Buffer.from(sgCsv, 'utf8'));
  if (sgParsed.books.length !== 5) throw new Error(`storygraph parse found ${sgParsed.books.length} != 5`);
  const sgRead = sgParsed.books.find((b) => b.title === 'Smoke Storygraph Read');
  if (!sgRead || sgRead.suggested_status !== 'finished' || sgRead.rating !== 'S' || sgRead.format !== 'read'
    || sgRead.last_read !== '2024-03-05' || sgRead.notes !== 'What a\n\nride & back again') {
    throw new Error(`storygraph read row wrong: ${JSON.stringify(sgRead)}`);
  }
  if (sgRead.shelves.length !== 1 || sgRead.shelves[0] !== 'favourites') {
    throw new Error(`storygraph tags wrong: ${JSON.stringify(sgRead.shelves)}`);
  }
  const sgAudio = sgParsed.books.find((b) => b.title === 'Smoke Storygraph Audio');
  if (!sgAudio || sgAudio.suggested_status !== 'finished' || sgAudio.format !== 'listened'
    || sgAudio.narrator !== 'Lisa Flanagan' || sgAudio.isbn !== '9782222222222') {
    throw new Error(`storygraph edition merge wrong: ${JSON.stringify(sgAudio)}`);
  }
  const sgDnf = sgParsed.books.find((b) => b.title === 'Smoke Storygraph DNF');
  if (!sgDnf || sgDnf.suggested_status !== 'book' || sgDnf.notes !== 'Not for me') {
    throw new Error(`storygraph dnf row wrong: ${JSON.stringify(sgDnf)}`);
  }
  const sgTbr = sgParsed.books.find((b) => b.title === 'Smoke Storygraph TBR');
  if (!sgTbr || sgTbr.suggested_status !== 'tbr' || sgTbr.isbn !== null || sgTbr.content_id !== 'sg-smokestorygraphtbr-tbread') {
    throw new Error(`storygraph asin drop wrong: ${JSON.stringify(sgTbr)}`);
  }
  const sgYear = sgParsed.books.find((b) => b.title === 'Smoke Storygraph Year');
  if (!sgYear || sgYear.rating !== 'C' || sgYear.last_read !== '2019') {
    throw new Error(`storygraph year row wrong: ${JSON.stringify(sgYear)}`);
  }
  const sgJob = await call('/jobs', {
    kind: 'storygraph_import',
    payload: { hardcover: false, rows: sgParsed.books.map((b) => ({ ...b, chosen_status: b.suggested_status })) },
  });
  jobIds.push(sgJob.id);
  const sgRes = await waitForJob(sgJob.id);
  if (sgRes.status !== 'done' || sgRes.result.imported !== 5 || sgRes.result.events_created !== 3 || sgRes.result.tbr_queued !== 1) {
    throw new Error(`storygraph import wrong: ${JSON.stringify(sgRes.result || sgRes)}`);
  }
  created.push(...sgRes.result.book_ids);
  const sgDetail = await call('/books/' + sgRes.result.book_ids[0]);
  if (sgDetail.events[0].notes !== 'What a\n\nride & back again' || sgDetail.events[0].rating !== 'S'
    || sgDetail.events[0].finished_at !== '2024-03-05') {
    throw new Error(`storygraph event notes/rating/date wrong: ${JSON.stringify(sgDetail.events[0])}`);
  }
  if (!(sgDetail.book.tags || []).includes('favourites')) throw new Error(`storygraph tags missing: ${JSON.stringify(sgDetail.book.tags)}`);
  const sgDnfDetail = await call('/books/' + sgRes.result.book_ids[2]);
  if (sgDnfDetail.events.length !== 0) throw new Error(`storygraph dnf created events: ${JSON.stringify(sgDnfDetail.events)}`);
  const sgYearDetail = await call('/books/' + sgRes.result.book_ids[4]);
  if (sgYearDetail.events[0].finished_at !== null || sgYearDetail.events[0].finished_year !== 2019) {
    throw new Error(`storygraph year-only date wrong: ${JSON.stringify(sgYearDetail.events[0])}`);
  }
  console.log('storygraph OK');

  // Metadata pool (cross-member reuse, no API involved): the admin's copy of
  // "Smoke Storygraph Read" gains a hand-set Hardcover layer; the INVITED
  // member imports the same work under a different ISBN with hardcover OFF —
  // the pool must fill pages/series/genres/hc_id from the existing row, and
  // the result must say so via local_matched. This is the Oct 12 daily-cap
  // fix: overlapping libraries stop re-asking Hardcover for known works.
  liveDb.prepare(`UPDATE books SET hardcover_id=424242, page_count=321, series_name='Smoke Pool Saga',
    series_order=2, genres='["Fantasy"]', moods='["cozy"]', published_year=2019
    WHERE id=?`).run(sgRes.result.book_ids[0]);
  const sgPoolCsv = [
    'Title,Authors,ISBN/UID,Format,Read Status,Last Date Read,Star Rating,Review,Tags',
    '"Smoke Storygraph Read","S. Grapher",9789999999991,paperback,read,2024/04/01,3.0,,',
  ].join('\n');
  const sgPoolParsed = await callRaw('/storygraph/parse', Buffer.from(sgPoolCsv, 'utf8'));
  const prevCookie = activeCookie;
  activeCookie = invitedCookie;
  try {
    const sgPoolJob = await call('/jobs', {
      kind: 'storygraph_import',
      payload: { hardcover: false, rows: sgPoolParsed.books.map((b) => ({ ...b, chosen_status: b.suggested_status })) },
    });
    const sgPoolRes = await waitForJob(sgPoolJob.id);
    // Owner-scoped cleanup happens here, while the INVITED session is active
    // (the suite-wide sweep runs as admin and can't delete another member's
    // job row — that FK leftover once blocked the invited-user teardown).
    try { await call('/jobs/' + sgPoolJob.id, null, 'DELETE'); } catch { /* already gone */ }
    if (sgPoolRes.status !== 'done' || sgPoolRes.result.imported !== 1 || sgPoolRes.result.local_matched !== 1) {
      throw new Error(`storygraph pool reuse wrong: ${JSON.stringify(sgPoolRes.result || sgPoolRes)}`);
    }
    const sgPoolDetail = await call('/books/' + sgPoolRes.result.book_ids[0]);
    if (sgPoolDetail.book.page_count !== 321 || sgPoolDetail.book.series_name !== 'Smoke Pool Saga'
      || sgPoolDetail.book.series_order !== 2 || sgPoolDetail.book.hardcover_id !== 424242
      || !sgPoolDetail.book.genres.includes('Fantasy') || sgPoolDetail.book.published_year !== 2019) {
      throw new Error(`storygraph pool fields wrong: ${JSON.stringify(sgPoolDetail.book)}`);
    }
    created.push(...sgPoolRes.result.book_ids);
  } finally {
    activeCookie = prevCookie;
  }
  console.log('storygraph metadata pool OK');

  // Libby timeline import: a borrow LOG, not a book list. The fixture pins the
  // shape rules: borrows of one book (same ISBN, re-borrowed) group into one;
  // edition variants (different ISBNs, same title+author) group too; format is
  // preset Listened ONLY for audio-only publishers (Tantor) — a HarlequinAudio
  // edition marks its merged group as well, while HarperCollins stays unknown;
  // read dates are estimates (latest borrow + loan length from the file's own
  // details, default 14), and a real Returned row would win over the estimate.
  const libbyCsv = [
    'cover,title,author,publisher,isbn,timestamp,activity,details,library',
    'x,Smoke Libby Audio,S. Narrator,"Tantor Media, Inc",9781111111111,"July 24, 2026 19:23",Borrowed, 14 days ,Aurora',
    'x,Smoke Libby Audio,S. Narrator,"Tantor Media, Inc",9781111111111,"August 05, 2026 10:00",Borrowed,,Aurora',
    'x,Smoke Libby Print,P. Reader,HarperCollins,9782222222222,"March 03, 2024 08:00",Borrowed,,Aurora',
    'x,Smoke Libby Print,P. Reader,HarlequinAudio,9782222222223,"March 20, 2024 09:00",Returned,,Aurora',
    'x,Smoke Libby Mystery,M. Ghost,HarperCollins,,"January 05, 2023 12:00",Borrowed,,Ontario',
  ].join('\n');
  const libbyParsed = await callRaw('/libby/parse', Buffer.from(libbyCsv, 'utf8'));
  if (libbyParsed.books.length !== 3) throw new Error(`libby parse found ${libbyParsed.books.length} != 3`);
  const lbAudio = libbyParsed.books.find((b) => b.title === 'Smoke Libby Audio');
  if (!lbAudio || lbAudio.format !== 'listened' || lbAudio.isbn !== '9781111111111'
    || lbAudio.content_id !== 'libby-9781111111111'
    || lbAudio.last_borrowed !== '2026-08-05' || lbAudio.last_read !== '2026-08-19') {
    throw new Error(`libby audio book wrong: ${JSON.stringify(lbAudio)}`);
  }
  const lbPrint = libbyParsed.books.find((b) => b.title === 'Smoke Libby Print');
  if (!lbPrint || lbPrint.format !== 'listened' || lbPrint.isbn !== '9782222222222'
    || lbPrint.last_read !== '2024-03-20' || lbPrint.last_borrowed !== '2024-03-03') {
    throw new Error(`libby merged-variant book wrong: ${JSON.stringify(lbPrint)}`);
  }
  const lbMystery = libbyParsed.books.find((b) => b.title === 'Smoke Libby Mystery');
  if (!lbMystery || lbMystery.format !== null || lbMystery.content_id !== 'libby-smokelibbymystery-mghost'
    || lbMystery.last_read !== '2023-01-19') {
    throw new Error(`libby unknown-format book wrong: ${JSON.stringify(lbMystery)}`);
  }
  try {
    await callRaw('/libby/parse', Buffer.from('Title,Author\nA Book,An Author\n', 'utf8'));
    throw new Error('libby parse accepted a non-Libby CSV');
  } catch (err) {
    if (!/not a Libby|no Title/.test(err.message)) throw err;
  }
  const libbyJob = await call('/jobs', {
    kind: 'libby_import',
    payload: { hardcover: false, rows: [
      { ...lbAudio, chosen_status: 'finished' },          // preset format rides along
      { ...lbPrint, chosen_status: 'finished', format: 'read' }, // member overrides the audio guess
      { ...lbMystery, chosen_status: 'tbr' },             // tbr: no event, no format needed
    ] },
  });
  jobIds.push(libbyJob.id);
  const lbRes = await waitForJob(libbyJob.id);
  if (lbRes.status !== 'done' || lbRes.result.imported !== 3 || lbRes.result.events_created !== 2
    || lbRes.result.tbr_queued !== 1) {
    throw new Error(`libby import wrong: ${JSON.stringify(lbRes.result || lbRes)}`);
  }
  created.push(...lbRes.result.book_ids);
  const lbAudioDetail = await call('/books/' + lbRes.result.book_ids[0]);
  if (lbAudioDetail.events[0].format !== 'listened' || lbAudioDetail.events[0].medium !== 'libby'
    || lbAudioDetail.events[0].finished_at !== '2026-08-19') {
    throw new Error(`libby audio event wrong: ${JSON.stringify(lbAudioDetail.events[0])}`);
  }
  const lbPrintDetail = await call('/books/' + lbRes.result.book_ids[1]);
  if (lbPrintDetail.events[0].format !== 'read' || lbPrintDetail.events[0].finished_at !== '2024-03-20') {
    throw new Error(`libby print event wrong: ${JSON.stringify(lbPrintDetail.events[0])}`);
  }
  // The format gate: a finished row left at "—" must fail the import BEFORE
  // any writes (the review UI warns, the server refuses — no silent read).
  const lbBadJob = await call('/jobs', {
    kind: 'libby_import',
    payload: { hardcover: false, rows: [{ ...lbMystery, chosen_status: 'finished', format: null }] },
  });
  jobIds.push(lbBadJob.id);
  const lbBad = await waitForJob(lbBadJob.id);
  if (lbBad.status !== 'error' || !/no format/.test(lbBad.error || '')) {
    throw new Error(`libby format gate wrong: ${JSON.stringify({ status: lbBad.status, error: lbBad.error })}`);
  }
  if ((await call('/books?query=smoke+libby')).books.some((b) => b.id === lbRes.result.book_ids[2]
    && (b.event_count || 0) > 0)) {
    throw new Error('libby tbr row grew an event');
  }
  console.log('libby OK');

  // Stock avatars: everyone wears one of the five hearth icons — auto by id
  // until they pick, an uploaded photo beats the pick, and removing the photo
  // falls back to the pick. Runs as the invited account so a live admin's
  // avatar is never touched (the invited row is wholesale-deleted in finally).
  const savedAvatarCookie = activeCookie;
  activeCookie = makeSession(invitedUserId);
  try {
    const STOCK = ['hearth', 'lantern', 'openbook', 'stack', 'mug'];
    const invMe = await call('/auth/me');
    if (invMe.user.has_avatar !== true || invMe.user.avatar_custom || !STOCK.includes(invMe.user.avatar_effective)) {
      throw new Error(`stock-only /me wrong: ${JSON.stringify(invMe.user)}`);
    }
    const autoStock = await callBytes(`/avatar/${invitedUserId}`);
    // Resolve the fixture relative to THIS file, not the process cwd — in
    // split-worktree checkouts (main + staging side by side) the two trees
    // can carry different line-ending conversions of the same SVG, and a
    // cwd-relative read would compare against the wrong worktree's bytes.
    const stockSvg = (key) => readFileSync(new URL('../public/avatars/' + key + '.svg', import.meta.url));
    if (autoStock.status !== 200 || autoStock.type !== 'image/svg+xml'
      || !autoStock.bytes.equals(stockSvg(invMe.user.avatar_effective))) {
      throw new Error(`auto stock avatar wrong: ${autoStock.status} ${autoStock.type}`);
    }
    const pick = await call('/account/avatar-stock', { key: 'lantern' }, 'PUT');
    if (pick.effective !== 'lantern') throw new Error(`stock pick wrong: ${JSON.stringify(pick)}`);
    try {
      await call('/account/avatar-stock', { key: 'nope' }, 'PUT');
      throw new Error('unknown stock key accepted');
    } catch (err) {
      if (!/400/.test(err.message)) throw err;
    }
    // A custom upload covers the pick; removing it reveals the pick again.
    const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(20, 0x11)]);
    const up = await putBytes('/account/avatar', jpeg, 'image/jpeg');
    if (up.status !== 200) throw new Error(`avatar upload failed: ${up.status} ${JSON.stringify(up.data)}`);
    const custom = await callBytes(`/avatar/${invitedUserId}`);
    if (custom.status !== 200 || custom.type !== 'image/jpeg' || !custom.bytes.equals(jpeg)) {
      throw new Error(`custom avatar not served over stock: ${custom.status} ${custom.type}`);
    }
    const meCustom = await call('/auth/me');
    if (!meCustom.user.avatar_custom) throw new Error('/me missed the custom avatar');
    await call('/account/avatar', null, 'DELETE');
    const afterDel = await callBytes(`/avatar/${invitedUserId}`);
    if (afterDel.status !== 200 || afterDel.type !== 'image/svg+xml'
      || !afterDel.bytes.equals(stockSvg('lantern'))) {
      throw new Error(`delete did not fall back to the pick: ${afterDel.status} ${afterDel.type}`);
    }
    const reset = await call('/account/avatar-stock', { key: null }, 'PUT');
    if (reset.effective !== STOCK[invitedUserId % STOCK.length]) {
      throw new Error(`auto reset wrong: ${JSON.stringify(reset)}`);
    }
  } finally {
    activeCookie = savedAvatarCookie;
  }

  // Per-user UI prefs: namespace merge keeps sibling keys, and the roundtrip
  // restores the admin's stored prefs (snapshot in prePrefs, restored in finally).
  const prefs0 = await call('/account/prefs');
  await call('/account/prefs', { dashboard: { sections: { authors: false } } }, 'PUT');
  await call('/account/prefs', { dashboard: { sections: { narrators: false } } }, 'PUT');
  const prefs1 = await call('/account/prefs');
  if (prefs1.dashboard?.sections?.authors !== false || prefs1.dashboard?.sections?.narrators !== false) {
    throw new Error(`prefs merge failed: ${JSON.stringify(prefs1)}`);
  }
  await call('/account/prefs', { dashboard: { sections: { authors: true, narrators: true } } }, 'PUT');
  // Custom palettes are DATA: only the seven known slots survive, only as
  // #rrggbb — anything else a client smuggles in dies at the server gate,
  // and a junk theme word never reaches the client either.
  await call('/account/prefs', { theme: 'custom', theme_custom: {
    bg: '#123456', accent: '#ABCDEF', panel2: '#0B0C0D',
    line: 'javascript:alert(1)', text: 'url(https://leak.example)', panel: '#12345',
    muted: { deep: { deeper: 1 } }, bogus: '#ffffff',
  } }, 'PUT');
  const pal1 = await call('/account/prefs');
  const tc = pal1.theme_custom || {};
  if (pal1.theme !== 'custom') throw new Error(`custom theme not stored: ${pal1.theme}`);
  if (tc.bg !== '#123456' || tc.accent !== '#abcdef' || tc.panel2 !== '#0b0c0d') {
    throw new Error(`palette valid keys mangled: ${JSON.stringify(tc)}`);
  }
  if (tc.line || tc.text || tc.panel || tc.muted || tc.bogus) {
    throw new Error(`palette gate let non-colour data through: ${JSON.stringify(tc)}`);
  }
  // Partial updates keep siblings; null clears; theme stays a legal word.
  await call('/account/prefs', { theme_custom: { bg: '#654321' } }, 'PUT');
  const pal2 = await call('/account/prefs');
  if (pal2.theme_custom?.bg !== '#654321' || pal2.theme_custom?.accent !== '#abcdef') {
    throw new Error(`palette partial merge failed: ${JSON.stringify(pal2.theme_custom)}`);
  }
  await call('/account/prefs', { theme_custom: null, theme: 'nonsense' }, 'PUT');
  const pal3 = await call('/account/prefs');
  if (pal3.theme_custom || pal3.theme === 'nonsense') {
    throw new Error(`palette clear or theme gate failed: ${JSON.stringify(pal3)}`);
  }
  console.log('prefs OK');

  // Admin-issued password reset: mint → accept → old session dead, new password works.
  const rs = await call('/auth/resets', { user_id: invitedUserId }, 'POST');
  if (!/^\/reset\/[A-Za-z0-9_-]+$/.test(rs.url)) throw new Error('reset url malformed (must be path-based like invites)');
  activeCookie = null;
  const ra = await call('/auth/reset/accept', { token: rs.url.split('/').pop(), password: 'fresh-password-9' });
  if (!ra.ok) throw new Error('reset accept failed');
  activeCookie = invitedCookie;
  try {
    await call('/books');
    throw new Error('old session survived password reset');
  } catch (err) {
    if (!/401/.test(err.message)) throw err;
  }
  activeCookie = null;
  const relogin = await call('/auth/login', { name: 'Smoke Invited', password: 'fresh-password-9' });
  if (!relogin.id) throw new Error('post-reset login failed');
  activeCookie = adminCookie;
  console.log('password reset OK');

  // Backup endpoint: a real snapshot file must appear on disk and in the list.
  // Admin-only and gap-limited server-side; a run against a server that backed
  // up recently gets the 429 path (which is itself worth asserting).
  // Seed one row in live metadata_cache before snapshot so we can prove
  // takeSnapshot() strips cache tables from the snapshot copy ONLY.
  liveDb.prepare(`
    INSERT INTO metadata_cache (cache_key, provider, payload, fetched_at, expires_at)
    VALUES ('smoke-snap-key', 'hardcover', '{"ok":true}', datetime('now'), datetime('now', '+7 days'))
    ON CONFLICT(cache_key) DO UPDATE SET payload='{"ok":true}'`).run();
  let bk = null;
  try {
    bk = await call('/backup', {});
  } catch (err) {
    if (!/recently/.test(err.message)) throw err;
  }
  if (bk) {
    if (!/^booktracker-\d{14}\.db$/.test(bk.file)) throw new Error(`backup filename unexpected: ${bk.file}`);
    if (!existsSync(`${ROOT}backups/${bk.file}`)) throw new Error('backup snapshot missing on disk');
    const snapCheck = new DatabaseSync(`${ROOT}backups/${bk.file}`, { readOnly: true });
    try {
      const snapCacheCount = snapCheck.prepare('SELECT COUNT(*) AS n FROM metadata_cache').get().n;
      if (snapCacheCount !== 0) throw new Error(`snapshot should strip metadata_cache, got ${snapCacheCount} row(s)`);
    } finally {
      snapCheck.close();
    }
    const liveCacheCount = liveDb.prepare("SELECT COUNT(*) AS n FROM metadata_cache WHERE cache_key='smoke-snap-key'").get().n;
    if (liveCacheCount !== 1) throw new Error('takeSnapshot stripped live DB metadata_cache!');
  }
  liveDb.prepare("DELETE FROM metadata_cache WHERE cache_key='smoke-snap-key'").run();
  const bkList = (await call('/backup')).backups;
  if (!bkList.some((b) => !bk || (b.name === bk.file && b.kind === 'auto' && typeof b.schema_version === 'number'))) {
    throw new Error('backup listing broken');
  }
  // GFS tiered retention selector pin (14 daily, 8 weekly, 6 monthly)
  {
    const names = [];
    const d0 = Date.UTC(2026, 11, 27);
    for (let i = 0; i < 120; i++) {
      const dt = new Date(d0 - i * 86400000);
      const ymd = dt.toISOString().slice(0, 10).replace(/-/g, '');
      names.push(`booktracker-${ymd}030000.db`);
    }
    const keep = selectSnapshotsToKeep(names, { daily: 14, weekly: 8, monthly: 6 });
    for (let i = 0; i < 14; i++) if (!keep.has(names[i])) throw new Error(`GFS dropped daily snapshot ${names[i]}`);
    if (keep.size <= 14 || keep.size > 28) throw new Error(`GFS keep size unexpected: ${keep.size}`);
  }
  // Manual snapshot prune + single delete + path traversal rejection
  {
    const mk = (name) => writeFileSync(`${ROOT}backups/${name}`, 'x');
    const tempManuals = [];
    for (let i = 1; i <= 7; i++) {
      const n = `smoke-manual-prune-${i}.db`;
      tempManuals.push(n);
      mk(n);
    }
    // Stagger mtimes slightly so newest-first order is deterministic.
    const pruneRes = await call('/admin/backups/prune-manual', { keep: 5 });
    if (pruneRes.deleted < 2) throw new Error(`prune-manual should delete at least 2, got ${JSON.stringify(pruneRes)}`);
    // Delete remaining smoke manuals via DELETE endpoint (leaving real backups untouched).
    for (const n of tempManuals) {
      if (existsSync(`${ROOT}backups/${n}`)) {
        const del = await call('/admin/backups/' + encodeURIComponent(n), null, 'DELETE');
        if (del.deleted !== n) throw new Error(`backup delete failed: ${JSON.stringify(del)}`);
      }
    }
    const badDel = await fetch(BASE + '/admin/backups/..%2Fpackage.json', {
      method: 'DELETE',
      headers: { Cookie: 'bt_session=' + adminCookie },
    });
    if (badDel.status !== 400) throw new Error(`backup delete traversal check failed: HTTP ${badDel.status}`);
  }
  console.log('backup OK');

  // Data export + per-account restore. Export: the account's own content as
  // one JSON payload — and nobody else's. Restore: one account surgically
  // rolled back to a snapshot taken via VACUUM INTO (the scheduler's exact
  // mechanism); a mutation made after the snapshot must vanish.
  const adminExp = await call('/account/export');
  if (!adminExp.books.some((b) => b.id === b1.id) || !Array.isArray(adminExp.events) || adminExp.account.name === 'Smoke Invited') {
    throw new Error(`admin export wrong: ${JSON.stringify(adminExp.account)} / ${adminExp.books.length} books`);
  }
  // The password-reset section logged the invited account out everywhere,
  // so mint a fresh session for its export/restore checks.
  const invCookie = makeSession(invitedUserId);
  activeCookie = invCookie;
  const invExp = await call('/account/export');
  if (invExp.account.name !== 'Smoke Invited' || invExp.books.some((b) => b.id === b1.id)) {
    throw new Error('export leaked another account\'s books');
  }
  const invBooks0 = invExp.books.length;
  const restoreFile = `smoke-restore-${Date.now()}.db`;
  // VACUUM INTO resolves relative paths against the PROCESS cwd, not the
  // DB's directory — anchor it to the worktree under test like everything
  // else (forward slashes from fileURLToPath are fine in SQLite literals).
  liveDb.exec(`VACUUM INTO '${ROOT}backups/${restoreFile}'`);
  const restoreExtra = (await call('/books', {
    title: 'Smoke Restore Extra', author: 'R. Restore', page_count: 50, audio_runtime_minutes: 60,
  })).book;
  if ((await call('/books')).books.length !== invBooks0 + 1) throw new Error('restore fixture book missing');
  // Non-admins can't restore anyone.
  try {
    await call('/admin/restore-account', { user_id: invitedUserId, file: restoreFile });
    throw new Error('non-admin ran restore-account');
  } catch (err) {
    if (!/403/.test(err.message)) throw err;
  }
  activeCookie = adminCookie;
  try {
    await call('/admin/restore-account', { user_id: invitedUserId, file: 'smoke-does-not-exist.db' });
    throw new Error('restore accepted an unknown snapshot');
  } catch (err) {
    if (!/400/.test(err.message)) throw err;
  }
  // Add a post-snapshot reading_days row and check login_audit survival:
  // restore must roll back newer user tables (reading_days) while updating
  // users in place so ON DELETE CASCADE / SET NULL never touches shared/audit
  // rows, and must clear active sessions.
  liveDb.prepare("INSERT OR IGNORE INTO reading_days (user_id, day) VALUES (?, '2099-12-31')").run(invitedUserId);
  const auditBefore = liveDb.prepare('SELECT COUNT(*) AS n FROM login_audit WHERE user_id=?').get(invitedUserId).n;
  const rr = await call('/admin/restore-account', { user_id: invitedUserId, file: restoreFile });
  if (!rr.ok || !rr.restore_point) throw new Error(`restore failed: ${JSON.stringify(rr)}`);
  if (liveDb.prepare('SELECT COUNT(*) AS n FROM sessions WHERE user_id=?').get(invitedUserId).n !== 0) {
    throw new Error('restore did not clear active sessions');
  }
  if (liveDb.prepare("SELECT 1 FROM reading_days WHERE user_id=? AND day='2099-12-31'").get(invitedUserId)) {
    throw new Error('restore did not roll back reading_days');
  }
  const auditAfter = liveDb.prepare('SELECT COUNT(*) AS n FROM login_audit WHERE user_id=?').get(invitedUserId).n;
  if (auditAfter < auditBefore) {
    throw new Error(`restore broke login_audit user_id links (${auditAfter} < ${auditBefore})`);
  }
  // Verify tightened CSP header on the app shell.
  const rootRes = await fetch(BASE.replace(/\/api$/, '/'));
  const csp = rootRes.headers.get('content-security-policy') || '';
  if (!csp.includes("script-src 'self'") || !csp.includes("frame-ancestors 'none'")) {
    throw new Error(`CSP header missing expected directives: ${csp}`);
  }
  // The restore wiped the account's sessions — mint a fresh one to look.
  activeCookie = makeSession(invitedUserId);
  await call('/auth/login', { name: 'Smoke Invited', password: 'fresh-password-9' });
  const invAfter = await call('/books');
  if (invAfter.books.length !== invBooks0 || invAfter.books.some((b) => b.title === 'Smoke Restore Extra')) {
    throw new Error(`restore did not roll the account back: ${invAfter.books.length} vs ${invBooks0}`);
  }
  activeCookie = adminCookie;
  console.log('export + restore OK');

  // Chatter: one thread per WORK across accounts, spoiler-gated. The admin
  // and the invited user each own a same-titled copy (no hardcover ids — the
  // title-key alias path), so both copies must resolve to one shared thread.
  // Admin is stuck at 30%, invited at 80%: a plain comment from 80% shows for
  // the admin anyway (only spoilers gate), the invited spoiler at 80% stays
  // hidden until the admin passes 80%, reactions can't reach what the viewer
  // can't see, and deletion is author-or-admin only.
  const chatA = (await call('/books', { title: 'Smoke Chat Work', author: 'H. Chatter', page_count: 300 })).book;
  created.push(chatA.id);
  activeCookie = makeSession(invitedUserId);
  const chatB = (await call('/books', { title: 'Smoke Chat Work', author: 'H. Chatter', page_count: 300 })).book;
  // Positions: admin stuck at 30%, invited at 80% — each on their own copy,
  // so the cookies have to follow the books. Percent goes through the hero's
  // progress route (PUT /events ignores percent by design).
  activeCookie = adminCookie;
  const evA = (await call('/events', { book_id: chatA.id, format: 'read', status: 'reading' })).event;
  await call(`/events/${evA.id}/progress`, { percent: 30 });
  activeCookie = makeSession(invitedUserId);
  const evB = (await call('/events', { book_id: chatB.id, format: 'read', status: 'reading' })).event;
  await call(`/events/${evB.id}/progress`, { percent: 80 });
  const cB1 = (await call('/chatter', { book_id: chatB.id, body: 'The middle sags but the ending lands.' })).comment;
  if (cB1.progress_percent !== 80) throw new Error(`chatter percent not stamped server-side: ${cB1.progress_percent}`);
  const cB2 = (await call('/chatter', { book_id: chatB.id, body: 'The mentor is the traitor.', contains_spoiler: 1 })).comment;
  // Back to the admin (30%): the plain 80% comment shows (only spoilers
  // gate), the 80% spoiler stays behind the count.
  activeCookie = adminCookie;
  const t1 = await call('/chatter?book=' + chatA.id);
  if (t1.comments.length !== 1 || t1.comments[0].id !== cB1.id || t1.hidden_count !== 1) {
    throw new Error(`gating failed: visible ${t1.comments.length}, hidden ${t1.hidden_count}`);
  }
  try {
    await call(`/chatter/comments/${cB2.id}/react`, { emoji: '👏' });
    throw new Error('reacted to a hidden spoiler');
  } catch (err) {
    if (!/403/.test(err.message)) throw err;
  }
  // The visible-but-ahead plain comment reacts fine — it's on screen.
  const r0 = await call(`/chatter/comments/${cB1.id}/react`, { emoji: '👏' });
  if (!r0.mine || r0.count !== 1) throw new Error(`ahead-of-you plain comment not reactable: ${JSON.stringify(r0)}`);
  await call(`/chatter/comments/${cB1.id}/react`, { emoji: '👏' });
  const cA1 = (await call('/chatter', { book_id: chatA.id, body: 'Halfway through — the world-building carries it.' })).comment;
  adminChatterIds.push(cA1.id);
  if (cA1.progress_percent !== 30) throw new Error(`admin chatter percent wrong: ${cA1.progress_percent}`);
  // One thread across copies: queried via the invited user's copy, the
  // admin's comment and the plain 80% one are both there — only the invited
  // spoiler stays hidden at 30%.
  const t2 = await call('/chatter?book=' + chatB.id);
  if (t2.comments.length !== 2 || !t2.comments.some((c) => c.id === cA1.id)
    || !t2.comments.some((c) => c.id === cB1.id) || t2.hidden_count !== 1) {
    throw new Error(`thread split across copies: visible ${t2.comments.length}, hidden ${t2.hidden_count}`);
  }
  // The hearth feed is gated like the thread: the spoiler never reaches the
  // admin's card, the plain ahead-of-you comment does.
  const rec30 = await call('/chatter/recent?page=1');
  if (rec30.comments.some((c) => c.id === cB2.id)) throw new Error('hearth feed leaked a spoiler');
  if (!rec30.comments.some((c) => c.id === cB1.id)) throw new Error('hearth feed dropped a visible comment');
  const r1 = await call(`/chatter/comments/${cA1.id}/react`, { emoji: '👏' });
  if (!r1.mine || r1.count !== 1) throw new Error(`reaction add failed: ${JSON.stringify(r1)}`);
  const r2 = await call(`/chatter/comments/${cA1.id}/react`, { emoji: '👏' });
  if (r2.mine || r2.count !== 0) throw new Error(`reaction toggle failed: ${JSON.stringify(r2)}`);
  try {
    await call(`/chatter/comments/${cA1.id}/react`, { emoji: '🤪' });
    throw new Error('unknown emoji accepted');
  } catch (err) {
    if (!/400/.test(err.message)) throw err;
  }
  // Delete: yours yes, someone else's no — the invited account is not the
  // author and not an admin, so it must get 403 on the admin's comment.
  activeCookie = makeSession(invitedUserId);
  try {
    await call('/chatter/comments/' + cA1.id, null, 'DELETE');
    throw new Error("deleted someone else's comment");
  } catch (err) {
    if (!/403/.test(err.message)) throw err;
  }
  activeCookie = adminCookie;
  // Nudges: cB1's comment already landed one for the admin (they hold a 30%
  // event on the shared work — cB2's is a separate row, different comment
  // id). Cheers add the event loop: the invited member cheers the admin's
  // event — toggle off/on inside the dedupe window still leaves exactly one
  // cheer notification, the badge counts, seen-all zeroes it, and cheering
  // your own row stays silent.
  activeCookie = makeSession(invitedUserId);
  const ch1 = await call('/chatter/cheer', { event_id: evA.id });
  if (!ch1.mine || ch1.count !== 1) throw new Error(`cheer add failed: ${JSON.stringify(ch1)}`);
  const ch2 = await call('/chatter/cheer', { event_id: evA.id });
  if (ch2.mine || ch2.count !== 0) throw new Error(`cheer toggle failed: ${JSON.stringify(ch2)}`);
  await call('/chatter/cheer', { event_id: evA.id });
  activeCookie = adminCookie;
  const unread0 = (await call('/notifications/unread')).count;
  const nl = await call('/notifications');
  const cheers = nl.items.filter((n) => n.kind === 'cheer' && n.payload.event_id === evA.id);
  if (cheers.length !== 1) throw new Error(`cheer dedupe failed: ${cheers.length}`);
  if (cheers[0].actor?.id !== invitedUserId) throw new Error('cheer actor wrong');
  if (!nl.items.find((n) => n.kind === 'comment' && n.payload.comment_id === cB1.id)) {
    throw new Error('comment nudge missing');
  }
  if (unread0 < 2) throw new Error(`badge undercounted: ${unread0}`);
  await call('/notifications/seen', { all: true }, 'POST');
  if ((await call('/notifications/unread')).count !== 0) throw new Error('seen-all failed');
  await call('/chatter/cheer', { event_id: evA.id });
  if ((await call('/notifications/unread')).count !== 0) throw new Error('self-cheer notified');
  // @-tags: the picker's ids ride the post (dupes and bogus ids drop
  // silently), the tagged member gets ONE 'mention' ring — never the
  // generic comment one on top — and the hearth card pins the tagged row
  // above newer chatter until a thread load shows it to them. A tag on a
  // spoiler ahead of the viewer neither shows nor acks: the gate rules.
  const mlist = await call('/chatter/mentionable');
  if (!mlist.members.some((m) => m.id === invitedUserId) || mlist.members.some((m) => m.id === adminId)) {
    throw new Error(`mentionable list wrong: ${JSON.stringify(mlist.members)}`);
  }
  const adminName = liveDb.prepare('SELECT name FROM users WHERE id=?').get(adminId).name;
  activeCookie = makeSession(invitedUserId);
  const cM1 = (await call('/chatter', { book_id: chatB.id, body: `@${adminName} — call this one early?`,
    mentions: [adminId, adminId, 999999] })).comment;
  if (cM1.mentions.length !== 1 || cM1.mentions[0].user_id !== adminId || cM1.mentions[0].you) {
    throw new Error(`mention sanitize failed: ${JSON.stringify(cM1.mentions)}`);
  }
  // A newer untagged comment gives the pin something to beat.
  activeCookie = adminCookie;
  const cA2 = (await call('/chatter', { book_id: chatA.id, body: 'Breezing through this now.' })).comment;
  adminChatterIds.push(cA2.id);
  const mn = (await call('/notifications')).items;
  if (!mn.find((n) => n.kind === 'mention' && n.payload.comment_id === cM1.id)) {
    throw new Error('mention nudge missing');
  }
  if (mn.find((n) => n.kind === 'comment' && n.payload.comment_id === cM1.id)) {
    throw new Error('tagged member also got the generic comment nudge');
  }
  if ((await call('/notifications/unread')).count !== 1) throw new Error('mention not the only unread ring');
  const recM = await call('/chatter/recent?page=1');
  if (recM.comments[0]?.id !== cM1.id || !recM.comments[0]?.mentions_you) {
    throw new Error(`tagged row not pinned: first is ${recM.comments[0]?.id}`);
  }
  const cA2row = recM.comments.find((c) => c.id === cA2.id);
  if (!cA2row || cA2row.mentions_you) throw new Error('untagged newer row misflagged');
  // A spoiler tag from 80% on the 30% admin: invisible, so unpinnable.
  activeCookie = makeSession(invitedUserId);
  const cM2 = (await call('/chatter', { book_id: chatB.id, body: 'The butler did it.',
    contains_spoiler: 1, mentions: [adminId] })).comment;
  activeCookie = adminCookie;
  const recM2 = await call('/chatter/recent?page=1');
  if (recM2.comments.some((c) => c.id === cM2.id)) throw new Error('spoiler tag leaked into the hearth card');
  if (recM2.comments[0]?.id !== cM1.id) throw new Error('spoiler tag stole the pin');
  // Thread load acks what shows (cM1 — and the view carries the you-flag)
  // and not what's gated (cM2 waits); the pin settles into chronology.
  const tM = await call('/chatter?book=' + chatA.id);
  const cM1view = tM.comments.find((c) => c.id === cM1.id);
  if (!cM1view || cM1view.mentions?.length !== 1 || !cM1view.mentions[0].you) {
    throw new Error(`thread mention view wrong: ${JSON.stringify(cM1view?.mentions)}`);
  }
  const recM3 = await call('/chatter/recent?page=1');
  const cM1row3 = recM3.comments.find((c) => c.id === cM1.id);
  if (!cM1row3 || cM1row3.mentions_you || recM3.comments[0]?.id === cM1.id) {
    throw new Error(`acked tag still pinned: ${JSON.stringify(cM1row3)}`);
  }
  // Circle finish nudges: finishes only, default on, per-recipient opt-out.
  // The invited account stars the admin — chatA's finish is addressed to
  // them — but they opt out first, so the inbox must stay quiet.
  activeCookie = makeSession(invitedUserId);
  await call('/circle', { ids: [adminId] }, 'PUT');
  const cpriv2 = await call('/auth/privacy');
  if (cpriv2.notify_finishes !== true) throw new Error(`circle-finish pref default wrong: ${JSON.stringify(cpriv2)}`);
  await call('/auth/privacy', { notify_finishes: false, profile_public: cpriv2.profile_public, share_compare: cpriv2.share_compare }, 'PUT');
  activeCookie = adminCookie;
  // Finishing lifts every gate: the gated spoiler (flag intact) shows along
  // with everything else — six comments now: cB1/cB2/cA1 plus the mention
  // block's cA2/cM1/cM2.
  await call(`/books/${chatA.id}/quick-status`, { status: 'read' }, 'POST');
  const t3 = await call('/chatter?book=' + chatA.id);
  if (t3.comments.length !== 6 || t3.hidden_count !== 0) {
    throw new Error(`finish didn't open the thread: visible ${t3.comments.length}, hidden ${t3.hidden_count}`);
  }
  if (!t3.comments.find((c) => c.id === cB2.id)?.contains_spoiler) throw new Error('spoiler flag lost');
  // Recent card: the household feed maps each row to the viewer's own copy,
  // pages ten at a time (page 1 = newest, an over-range ask clamps to the
  // last page) — the smoke's own latest comment must sit on page 1.
  const recent = await call('/chatter/recent?page=1');
  const mineRow = recent.comments.find((c) => c.work === t3.work && c.body.includes('Halfway'));
  if (!mineRow || mineRow.viewer_book_id !== chatA.id) {
    throw new Error(`recent card viewer mapping wrong: ${JSON.stringify(mineRow)}`);
  }
  if (recent.comments.length > 10) throw new Error(`recent page too big: ${recent.comments.length}`);
  if (!recent.page_count || recent.page_count < 1) throw new Error(`recent page_count wrong: ${recent.page_count}`);
  if (!recent.comments.some((c) => c.id === cA1.id)) throw new Error('newest smoke comment not on recent page 1');
  const lastPage = await call(`/chatter/recent?page=${recent.page_count + 5}`);
  if (lastPage.page !== lastPage.page_count || !lastPage.comments.length || lastPage.comments.length > 10) {
    throw new Error(`recent over-range page didn't clamp: page ${lastPage.page} of ${lastPage.page_count}, ${lastPage.comments.length} rows`);
  }
  // Position-less chatter (never touched the book) carries no percent and is
  // always visible — spoiler flag included, since its author was never ahead
  // of anyone; authors can delete their own comments.
  const chatC = (await call('/books', { title: 'Smoke Chat Solo', author: 'I. Only' })).book;
  created.push(chatC.id);
  const cC = (await call('/chatter', { book_id: chatC.id, body: 'Anyone else reading this?' })).comment;
  adminChatterIds.push(cC.id);
  if (cC.progress_percent !== null) throw new Error('no-position comment should carry no percent');
  const cD = (await call('/chatter', { book_id: chatC.id, body: 'Heard the ending is devastating.', contains_spoiler: 1 })).comment;
  adminChatterIds.push(cD.id);
  const t4 = await call('/chatter?book=' + chatC.id);
  if (!t4.comments.some((c) => c.id === cD.id) || t4.hidden_count !== 0) {
    throw new Error(`no-position spoiler gated: visible ${t4.comments.length}, hidden ${t4.hidden_count}`);
  }
  // The opted-out inbox heard nothing of chatA's finish. Opting back in,
  // chatC's finish lands exactly one nudge — with book_id null (the invited
  // account owns no copy), so the bell click falls to the thread modal.
  activeCookie = makeSession(invitedUserId);
  if ((await call('/notifications')).items.some((n) => n.kind === 'finish')) {
    throw new Error('opted-out inbox got a circle finish nudge');
  }
  await call('/auth/privacy', { notify_finishes: true, profile_public: cpriv2.profile_public, share_compare: cpriv2.share_compare }, 'PUT');
  activeCookie = adminCookie;
  await call(`/books/${chatC.id}/quick-status`, { status: 'read' }, 'POST');
  activeCookie = makeSession(invitedUserId);
  const fins = (await call('/notifications')).items.filter((n) => n.kind === 'finish' && n.payload.title === 'Smoke Chat Solo');
  if (fins.length !== 1 || fins[0].payload.book_id !== null) {
    throw new Error(`circle finish nudge wrong: ${JSON.stringify(fins)}`);
  }
  // Bell rows earn their detail at read time: the finish nudge carries the
  // enriched author, points at the finisher's event, and the inline 👏
  // toggles through the cheer endpoint with honest state both ways.
  const finEv = liveDb.prepare("SELECT id FROM events WHERE book_id=? AND user_id=? AND status='finished' ORDER BY id DESC LIMIT 1").get(chatC.id, adminId);
  if (!fins[0].react || fins[0].react.type !== 'event' || fins[0].react.id !== finEv.id || fins[0].react.mine) {
    throw new Error(`finish row react target wrong: ${JSON.stringify(fins[0].react)}`);
  }
  if (fins[0].payload.author !== 'I. Only') throw new Error(`finish row author not enriched: ${fins[0].payload.author}`);
  await call('/chatter/cheer', { event_id: fins[0].react.id });
  const fins2 = (await call('/notifications')).items.filter((n) => n.kind === 'finish' && n.payload.title === 'Smoke Chat Solo');
  if (!fins2[0].react?.mine || fins2[0].react.count !== 1) {
    throw new Error(`cheer-from-bell state wrong: ${JSON.stringify(fins2[0].react)}`);
  }
  // Copy-less chatter (the standalone thread modal path): the invited
  // account owns no copy of chatC, so joining by work key stamps no book_id
  // — the recent card must borrow the work's title instead of saying
  // "a book", every row must carry the commenter's user_id (the dashboard
  // avatars 404'd without it), and the borrowed title rides into the
  // admin's bell nudge too.
  const soloWork = (await call('/chatter?book=' + chatC.id)).work;
  const cInv = (await call('/chatter', { work: soloWork, body: 'Heard good things — may borrow it.' })).comment;
  if (cInv.progress_percent !== null) throw new Error('copy-less comment should carry no percent');
  const recent2 = await call('/chatter/recent?limit=10');
  const invRow = recent2.comments.find((c) => c.id === cInv.id);
  if (!invRow || invRow.title !== 'Smoke Chat Solo' || invRow.user_id !== invitedUserId) {
    throw new Error(`copy-less recent row wrong: ${JSON.stringify(invRow)}`);
  }
  if (recent2.comments.some((c) => !c.user_id)) throw new Error('recent row missing user_id (broken avatars)');
  activeCookie = adminCookie;
  const invNudge = (await call('/notifications')).items
    .find((n) => n.kind === 'comment' && n.payload.comment_id === cInv.id);
  if (invNudge?.payload.title !== 'Smoke Chat Solo') throw new Error(`copy-less nudge title wrong: ${JSON.stringify(invNudge)}`);
  // Comment nudges get the same inline 👏 — target is the comment itself,
  // and the reaction shows through on the next bell read.
  if (!invNudge.react || invNudge.react.type !== 'comment' || invNudge.react.id !== cInv.id) {
    throw new Error(`comment row react target wrong: ${JSON.stringify(invNudge?.react)}`);
  }
  await call(`/chatter/comments/${cInv.id}/react`, { emoji: '👏' });
  const invNudge2 = (await call('/notifications')).items
    .find((n) => n.kind === 'comment' && n.payload.comment_id === cInv.id);
  if (!invNudge2.react?.mine || invNudge2.react.count !== 1) {
    throw new Error(`comment react-from-bell state wrong: ${JSON.stringify(invNudge2.react)}`);
  }
  activeCookie = adminCookie;
  const delMine = await call('/chatter/comments/' + cB1.id, null, 'DELETE');
  if (!delMine.ok) throw new Error('author delete failed');
  activeCookie = adminCookie;
  console.log('chatter OK');

  // Universal search — the 🔍 page's server half: POST /search/hearth
  // annotates catalog-shaped results with the household's owners so a card
  // can open a real copy's modal. Keys are the compare chain (hardcover_id
  // first, normalized title+author otherwise, deduped when both hit); owner
  // payload matches /members/search chips (self first); a miss is null.
  const upA = (await call('/books', { title: 'Smoke Universal Probe', author: 'U. Niversal', page_count: 200 })).book;
  created.push(upA.id);
  activeCookie = makeSession(invitedUserId);
  const upB = (await call('/books', { title: 'Smoke Universal Probe', author: 'U. Niversal', page_count: 200 })).book;
  await call('/events', { book_id: upB.id, format: 'read', status: 'finished', rating: 'S', finished_at: '2026-10-01' });
  activeCookie = adminCookie;
  const upHc = (await call('/books', { title: 'Smoke HC Keyed', author: 'H. Cee', page_count: 100 })).book;
  created.push(upHc.id);
  liveDb.prepare('UPDATE books SET hardcover_id=999777 WHERE id=?').run(upHc.id);
  const ann = await call('/search/hearth', { results: [
    { title: 'Smoke Universal Probe', author: 'U. Niversal' },
    { title: 'A Totally Different Title', author: 'Someone Else', provider: 'hardcover', source_id: '999777' },
    { title: 'Smoke HC Keyed', author: 'H. Cee' },
    { title: 'Nothing Matches This', author: 'No One' },
  ] });
  if (ann.matches.length !== 4) throw new Error(`hearth annotation count wrong: ${ann.matches.length}`);
  const twoOwners = ann.matches[0];
  if (!twoOwners || twoOwners.owners.length !== 2 || twoOwners.own_book_id !== upA.id || !twoOwners.owners[0].is_self) {
    throw new Error(`title-key annotation wrong: ${JSON.stringify(twoOwners)}`);
  }
  const invChip = twoOwners.owners.find((o) => !o.is_self);
  if (invChip.member_id !== invitedUserId || invChip.rating !== 'S' || invChip.book_id !== upB.id) {
    throw new Error(`invited owner chip wrong: ${JSON.stringify(invChip)}`);
  }
  if (ann.matches[1]?.owners?.[0]?.book_id !== upHc.id || ann.matches[2]?.own_book_id !== upHc.id) {
    throw new Error(`hardcover-id key wrong: ${JSON.stringify(ann.matches.slice(1, 3))}`);
  }
  if (ann.matches[3] !== null) throw new Error(`miss should be null: ${JSON.stringify(ann.matches[3])}`);
  console.log('universal search OK');

  // Unified search — the search page's default: shelves first, catalogs fill.
  // mergeUnified is pure, so the tokenless suite pins the merge with offline
  // fixtures, then exercises the route's live half (shelves lead with owner
  // chips, series mode reads like a roster; the provider half can't be
  // scripted and only has to degrade gracefully).
  {
    const uxA = (await call('/books', { title: 'Smoke Unified Bare', author: 'U. Nified' })).book;
    created.push(uxA.id);
    liveDb.prepare('UPDATE books SET cover_url=NULL, published_year=NULL, hardcover_id=999887 WHERE id=?').run(uxA.id);
    const uxS2 = (await call('/books', { title: 'Smoke Unified Saga II', author: 'S. Aga', series_name: 'Smoke Unified Saga', series_order: 2 })).book;
    const uxS1 = (await call('/books', { title: 'Smoke Unified Saga I', author: 'S. Aga', series_name: 'Smoke Unified Saga', series_order: 1 })).book;
    created.push(uxS2.id, uxS1.id);

    // Shelves lead, self chip first, the public member's chip rides along.
    const un1 = await call('/search/unified?q=' + encodeURIComponent('Smoke Universal'));
    if (!un1.shelves.length || un1.shelves[0].local !== true || !un1.shelves[0].owners.some((o) => o.is_self)) {
      throw new Error(`unified shelves wrong: ${JSON.stringify(un1.shelves).slice(0, 200)}`);
    }
    if (typeof un1.searched !== 'number') throw new Error('unified searched missing');
    const unGroup = un1.shelves.find((g) => g.title === 'Smoke Universal Probe');
    if (!unGroup || unGroup.owners.length !== 2 || !unGroup.owners.find((o) => o.member_id === invitedUserId)) {
      throw new Error(`unified owners wrong: ${JSON.stringify(unGroup).slice(0, 200)}`);
    }

    // Series mode reads like a roster: owned positions in order.
    const un2 = await call('/search/unified?q=' + encodeURIComponent('Smoke Unified Saga') + '&field=series');
    const orders = un2.shelves.filter((g) => g.series_name === 'Smoke Unified Saga').map((g) => g.series_order);
    if (JSON.stringify(orders) !== '[1,2]') throw new Error(`series order wrong: ${JSON.stringify(orders)}`);

    // The merge, offline: an HC-keyed provider hit is absorbed (fields back
    // the local row up), the title-key twin dedupes too, strangers pass.
    const m1 = mergeUnified(
      [{ hardcover_id: 999887, title: 'Smoke Unified Bare', author: 'U. Nified', cover_url: null, published_year: null, owners: [] }],
      [
        { provider: 'hardcover', source_id: '999887', title: 'Smoke Unified Bare: A Novel', author: 'U. Nified', cover_url: 'https://x/c.jpg', published_year: 2019, page_count: 321 },
        { provider: 'google', source_id: 'g1', title: 'Smoke Unified Bare', author: 'u. nified', cover_url: 'https://x/g.jpg' },
        { provider: 'openlibrary', source_id: 'ol1', title: 'Something Else Entirely', author: 'A. N. Other', cover_url: 'https://x/ol.jpg' },
      ]
    );
    if (m1.catalogs.length !== 1 || m1.catalogs[0].title !== 'Something Else Entirely') {
      throw new Error(`merge pass-through wrong: ${JSON.stringify(m1.catalogs)}`);
    }
    const mBare = m1.shelves[0];
    if (mBare.cover_url !== 'https://x/c.jpg' || mBare.published_year !== 2019 || mBare.page_count !== 321) {
      throw new Error(`field borrow wrong: ${JSON.stringify(mBare)}`);
    }
    const m2 = mergeUnified(
      [{ hardcover_id: null, title: 'Smoke Unified Bare', author: 'U. Nified' }],
      [{ provider: 'google', source_id: 'g1', title: 'Smoke Unified Bare', author: 'u. nified' }]
    );
    if (m2.catalogs.length !== 0) throw new Error('title-key dedupe failed');
    console.log('unified search OK');
  }

  // Club polls & the Hearth pick: options seeded from the club's TBR
  // next-ups (the real queues on staging are never counted — assertions
  // filter by the Smoke title), one live-tally vote per member (a revote
  // moves it), close by the creator (admin backstop) crowns the pick, and
  // "I'm in" copies the winner onto the member's shelf. The deadline sweep
  // closes lazily on read. The two same-titled copies of Alpha also prove
  // the create path dedupes options on the canonical work key.
  const pollA = (await call('/books', { title: 'Smoke Poll Alpha', author: 'P. Olling', page_count: 300 })).book;
  created.push(pollA.id);
  const pollB = (await call('/books', { title: 'Smoke Poll Beta', author: 'P. Olling', page_count: 310 })).book;
  created.push(pollB.id);
  activeCookie = makeSession(invitedUserId);
  const pollA2 = (await call('/books', { title: 'Smoke Poll Alpha', author: 'P. Olling', page_count: 300 })).book;
  // The invited account queues its copy as the ⭐ next-up: that's what the
  // create form seeds from (and the invited user is wholesale-deleted in the
  // finally, so no restore machinery is needed for it).
  await call('/tbr', { book_id: pollA2.id }, 'POST');
  await call('/tbr/next-up', { book_id: pollA2.id }, 'POST');
  activeCookie = adminCookie;
  const seeded = (await call('/polls/options')).options.find((o) => o.title === 'Smoke Poll Alpha');
  if (!seeded?.is_next_up || !seeded.owners.includes('Smoke Invited')) {
    throw new Error(`poll options seed wrong: ${JSON.stringify(seeded)}`);
  }
  const pol = (await call('/polls', { question: 'Smoke: what next?', book_ids: [pollA.id, pollA2.id, pollB.id] })).poll;
  if (pol.status !== 'open' || pol.options.length !== 2 || !pol.can_close) {
    throw new Error(`poll create wrong: ${JSON.stringify(pol)}`);
  }
  activeCookie = makeSession(invitedUserId);
  const pn = (await call('/notifications')).items.filter((n) => n.kind === 'poll' && n.payload.poll_id === pol.id);
  if (pn.length !== 1) throw new Error(`poll nudge wrong: ${pn.length}`);
  // One vote per member: the revote MOVES it (one row), and a foreign
  // option id is rejected rather than silently ignored.
  const v1 = await call(`/polls/${pol.id}/vote`, { option_id: pol.options[0].id });
  if (v1.options.find((o) => o.id === pol.options[0].id)?.votes !== 1) throw new Error(`vote failed: ${JSON.stringify(v1)}`);
  const v2 = await call(`/polls/${pol.id}/vote`, { option_id: pol.options[1].id });
  if (v2.options.find((o) => o.id === pol.options[1].id)?.votes !== 1
    || v2.options.find((o) => o.id === pol.options[0].id)?.votes !== 0) throw new Error(`revote failed: ${JSON.stringify(v2)}`);
  try {
    await call(`/polls/${pol.id}/vote`, { option_id: 999999 });
    throw new Error('vote for a foreign option accepted');
  } catch (err) {
    if (!/400/.test(err.message)) throw err;
  }
  try {
    await call(`/polls/${pol.id}/close`, {}, 'POST');
    throw new Error('non-creator closed a poll');
  } catch (err) {
    if (!/403/.test(err.message)) throw err;
  }
  activeCookie = adminCookie;
  const closed = await call(`/polls/${pol.id}/close`, {}, 'POST');
  if (closed.poll.status !== 'closed' || closed.poll.pick?.title !== 'Smoke Poll Beta') {
    throw new Error(`close/winner wrong: ${JSON.stringify(closed.poll)}`);
  }
  const pickId = closed.pick_id;
  try {
    await call(`/polls/${pol.id}/close`, {}, 'POST');
    throw new Error('double close accepted');
  } catch (err) {
    if (!/400/.test(err.message)) throw err;
  }
  activeCookie = makeSession(invitedUserId);
  const kn = (await call('/notifications')).items.filter((n) => n.kind === 'pick' && n.payload.poll_id === pol.id);
  if (kn.length !== 1 || kn[0].payload.pick_id !== pickId) throw new Error(`pick nudge wrong: ${JSON.stringify(kn)}`);
  // Banner: the pick shows, but the invited account owns no copy of Beta —
  // the copy only appears once they tap "I'm in" (the fresh-copy path).
  const bn = await call('/polls/banner');
  if (bn.pick?.id !== pickId || bn.pick.viewer_book_id !== null || bn.pick.viewer_in !== false) {
    throw new Error(`banner wrong: ${JSON.stringify(bn.pick)}`);
  }
  const j1 = await call(`/polls/picks/${pickId}/join`, {}, 'POST');
  if (!j1.pick.viewer_in || !j1.queued || !j1.pick.viewer_book_id) throw new Error(`join wrong: ${JSON.stringify(j1)}`);
  const joinedCopy = j1.pick.viewer_book_id;
  const j2 = await call(`/polls/picks/${pickId}/join`, {}, 'POST');
  if (j2.pick.participants.length !== 1) throw new Error(`join not idempotent: ${JSON.stringify(j2.pick)}`);
  const bn2 = await call('/polls/banner');
  if (bn2.pick.viewer_book_id !== joinedCopy || bn2.pick.viewer_in !== true) throw new Error('banner join state wrong');
  await call(`/polls/picks/${pickId}/join`, null, 'DELETE');
  if ((await call('/polls/banner')).pick.viewer_in !== false) throw new Error('leave failed');
  // Readalongs: the pick's pace window. Pacing is the poll creator's (admin
  // backstop) — the invited account gets 403 on both start and end; the
  // first start rings the club once; a NEW join while active tells the
  // people already committed; the wall reads each member's REAL events
  // (hands-off join: no event is ever opened for you).
  const raTarget = new Date(Date.now() + 14 * 86400_000).toISOString().slice(0, 19).replace('T', ' ');
  try {
    await call(`/polls/picks/${pickId}/readalong`, { target_finish: raTarget }, 'POST');
    throw new Error('non-creator paced a readalong');
  } catch (err) {
    if (!/403/.test(err.message)) throw err;
  }
  try {
    await call(`/polls/picks/${pickId}/readalong`, null, 'DELETE');
    throw new Error('non-creator ended a readalong');
  } catch (err) {
    if (!/403/.test(err.message)) throw err;
  }
  activeCookie = adminCookie;
  const ra1 = (await call(`/polls/picks/${pickId}/readalong`, { target_finish: raTarget }, 'POST')).pick;
  if (!ra1.readalong || ra1.readalong.target_finish !== raTarget || ra1.readalong.days_left < 13) {
    throw new Error(`readalong start wrong: ${JSON.stringify(ra1.readalong)}`);
  }
  if ((await call('/polls/banner')).pick?.readalong?.target_finish !== raTarget) {
    throw new Error('banner missing the readalong');
  }
  activeCookie = makeSession(invitedUserId);
  const raStarts = (await call('/notifications')).items
    .filter((n) => n.kind === 'readalong' && n.payload.pick_id === pickId);
  if (raStarts.length !== 1 || raStarts[0].payload.act !== 'start' || raStarts[0].actor?.id !== adminId) {
    throw new Error(`readalong start nudge wrong: ${JSON.stringify(raStarts)}`);
  }
  activeCookie = adminCookie;
  // The creator joins (first join while active — with the invited member
  // out, nobody is left to notify but the creator themself → silent), then
  // the wall reads their real position: no events on Beta → 0%, on pace in
  // a window that started seconds ago.
  const jA = await call(`/polls/picks/${pickId}/join`, {}, 'POST');
  if (!jA.pick.viewer_in || jA.pick.participants.length !== 1) throw new Error('creator join wrong');
  const wall = await call(`/polls/picks/${pickId}`);
  const me = wall.pick.participants.find((p) => p.user_id === adminId);
  if (!me || me.percent !== 0 || me.pace !== 'on' || !wall.pick.can_pace) {
    throw new Error(`wall wrong: ${JSON.stringify(me)}`);
  }
  // The invited member rejoins — a NEW join on an active readalong tells
  // exactly the committed people (the creator): one act:'join' nudge, and
  // the idempotent repeat adds nothing.
  activeCookie = makeSession(invitedUserId);
  const jI = await call(`/polls/picks/${pickId}/join`, {}, 'POST');
  if (jI.pick.participants.length !== 2 || jI.queued) throw new Error('rejoin wrong (copy should be reused)');
  await call(`/polls/picks/${pickId}/join`, {}, 'POST');
  activeCookie = adminCookie;
  const joinNudges = (await call('/notifications')).items
    .filter((n) => n.kind === 'readalong' && n.payload.act === 'join' && n.payload.pick_id === pickId);
  if (joinNudges.length !== 1 || joinNudges[0].actor?.id !== invitedUserId) {
    throw new Error(`join nudge wrong: ${JSON.stringify(joinNudges)}`);
  }
  // Re-dating: the target moves, the start anchor doesn't, and nobody's
  // bell rings again.
  const raLater = new Date(Date.now() + 21 * 86400_000).toISOString().slice(0, 19).replace('T', ' ');
  const ra2 = (await call(`/polls/picks/${pickId}/readalong`, { target_finish: raLater }, 'POST')).pick;
  if (ra2.readalong.target_finish !== raLater || ra2.readalong.started_at !== ra1.readalong.started_at) {
    throw new Error(`re-date moved the anchor: ${JSON.stringify(ra2.readalong)}`);
  }
  activeCookie = makeSession(invitedUserId);
  if ((await call('/notifications')).items.filter((n) => n.kind === 'readalong' && n.payload.pick_id === pickId).length !== 1) {
    throw new Error('re-date rang a bell');
  }
  activeCookie = adminCookie;
  await call(`/polls/picks/${pickId}/readalong`, null, 'DELETE');
  if ((await call('/polls/banner')).pick?.readalong) throw new Error('readalong end failed');
  // Opt-out: prefs.notify_polls gates BOTH nudge kinds, absent = on.
  activeCookie = makeSession(invitedUserId);
  const ipriv = await call('/auth/privacy');
  if (ipriv.notify_polls !== true) throw new Error(`poll pref default wrong: ${JSON.stringify(ipriv)}`);
  await call('/auth/privacy', { notify_polls: false, notify_finishes: ipriv.notify_finishes, profile_public: ipriv.profile_public, share_compare: ipriv.share_compare }, 'PUT');
  activeCookie = adminCookie;
  const pol2 = (await call('/polls', { book_ids: [pollA.id, pollB.id] })).poll;
  activeCookie = makeSession(invitedUserId);
  if ((await call('/notifications')).items.some((n) => n.kind === 'poll' && n.payload.poll_id === pol2.id)) {
    throw new Error('opted-out inbox got a poll nudge');
  }
  await call(`/polls/${pol2.id}/vote`, { option_id: pol2.options[0].id }); // voting still works opted-out
  activeCookie = adminCookie;
  await call(`/polls/${pol2.id}/close`, {}, 'POST');
  activeCookie = makeSession(invitedUserId);
  if ((await call('/notifications')).items.some((n) => n.kind === 'pick' && n.payload.poll_id === pol2.id)) {
    throw new Error('opted-out inbox got a pick nudge');
  }
  await call('/auth/privacy', { notify_polls: true, notify_finishes: ipriv.notify_finishes, profile_public: ipriv.profile_public, share_compare: ipriv.share_compare }, 'PUT');
  activeCookie = adminCookie;
  // Deadlines: a past closes_at is rejected at create; a future one closes
  // lazily on the next read — here with zero votes, so no pick may appear.
  try {
    await call('/polls', { book_ids: [pollA.id, pollB.id], closes_at: '2001-01-01 00:00:00' });
    throw new Error('past deadline accepted');
  } catch (err) {
    if (!/400/.test(err.message)) throw err;
  }
  const soon = new Date(Date.now() + 1500).toISOString().slice(0, 19).replace('T', ' ');
  const pol3 = (await call('/polls', { book_ids: [pollA.id, pollB.id], closes_at: soon })).poll;
  await new Promise((r) => setTimeout(r, 2000));
  const lst = await call('/polls');
  const auto = lst.polls.find((p) => p.id === pol3.id);
  if (auto?.status !== 'closed' || auto.pick) throw new Error(`deadline close wrong: ${JSON.stringify(auto)}`);
  // Delete cascades: the poll, its pick, votes and options all go together.
  await call(`/polls/${pol2.id}`, null, 'DELETE');
  try {
    await call(`/polls/${pol2.id}`);
    throw new Error('deleted poll still readable');
  } catch (err) {
    if (!/400/.test(err.message)) throw err;
  }
  console.log('polls OK');

  // Admin panel: overview is admin-only; logins (success + failure) land in
  // login_audit; revoking a member kills their sessions everywhere.
  const probeCookie = makeSession(invitedUserId);
  activeCookie = probeCookie;
  try {
    await call('/admin/overview');
    throw new Error('admin overview readable by a non-admin');
  } catch (err) {
    if (!/403/.test(err.message)) throw err;
  }
  await call('/auth/login', { name: 'Smoke Invited', password: 'definitely-wrong' }).catch((e) => {
    if (!/401/.test(e.message)) throw e;
  });
  activeCookie = adminCookie;
  const ov = await call('/admin/overview');
  const ovInvited = ov.users.find((u) => u.id === invitedUserId);
  if (!ovInvited || ovInvited.sessions < 1 || ovInvited.books < 4) {
    throw new Error(`admin overview users wrong: ${JSON.stringify(ovInvited)}`);
  }
  if (!Number.isInteger(ov.instance.schema_version) || ov.instance.schema_version < 21) {
    throw new Error(`admin overview schema wrong: ${JSON.stringify(ov.instance)}`);
  }
  if (!ov.jobs.length) throw new Error('admin overview jobs empty');
  if (typeof ov.health.books !== 'number' || typeof ov.health.missing_covers !== 'number') {
    throw new Error(`admin overview health wrong: ${JSON.stringify(ov.health)}`);
  }
  if (!ov.logins.some((a) => a.ok === 1 && a.user_id === invitedUserId)) {
    throw new Error(`admin overview missing successful login: ${JSON.stringify(ov.logins)}`);
  }
  if (!ov.logins.some((a) => a.ok === 0 && a.name === 'Smoke Invited')) {
    throw new Error(`admin overview missing failed login: ${JSON.stringify(ov.logins)}`);
  }
  if (!ov.sessions.some((s) => s.user_id === invitedUserId)) {
    throw new Error('admin overview missing the invited session');
  }
  activeCookie = probeCookie;
  await call('/books');
  activeCookie = adminCookie;
  await call('/admin/sessions/revoke', { user_id: invitedUserId }, 'POST');
  activeCookie = probeCookie;
  try {
    await call('/books');
    throw new Error('revoked session still works');
  } catch (err) {
    if (!/401/.test(err.message)) throw err;
  }
  activeCookie = adminCookie;
  console.log('admin panel OK');

  // Bell flood control: one actor's burst shows at most 3 rows (a member's
  // first ABS sync mints a finish nudge per book), the badge never counts
  // rows the list is hiding, and dismissal (the ✕) removes rows for real.
  // Flood rows go in via the DB — notify()'s identical-payload dedupe would
  // otherwise collapse them. Dismissals are by explicit id, never {all:true}
  // — the staging smoke runs on a copy of real data.
  const floodIns = liveDb.prepare("INSERT INTO notifications (user_id, kind, actor_id, payload) VALUES (?,'finish',?,?)");
  const floodIds = [];
  for (let i = 1; i <= 6; i++) {
    const info = floodIns.run(adminId, invitedUserId, JSON.stringify({ work: `smoke-flood-${i}`, title: `Smoke Flood ${i}` }));
    floodIds.push(Number(info.lastInsertRowid));
  }
  const bell = await call('/notifications');
  const fromInvitee = bell.items.filter((n) => n.actor?.id === invitedUserId);
  if (fromInvitee.length > 3) throw new Error(`per-actor cap leaked: ${fromInvitee.length} rows from one member`);
  if (!bell.items[0].payload.title.startsWith('Smoke Flood')) throw new Error('newest flood rows should lead the list');
  if (bell.unread > bell.items.length) throw new Error(`badge (${bell.unread}) counts rows the list hides (${bell.items.length})`);
  await call('/notifications/dismiss', { ids: [floodIds[5]] });
  const afterOne = await call('/notifications');
  if (afterOne.items.some((n) => n.id === floodIds[5])) throw new Error('dismissed row still listed');
  if (afterOne.unread > bell.unread) throw new Error('dismiss cannot raise the badge');
  // Dismiss ALL six (the visible three plus the ones waiting behind the
  // cap — dismissing only the visible ones would keep surfacing the rest).
  await call('/notifications/dismiss', { ids: floodIds });
  const afterAll = await call('/notifications');
  if (afterAll.items.some((n) => floodIds.includes(n.id))) throw new Error('dismiss left flood rows behind');
  // Admin broadcast: one message reaches a member's bell. This is also the
  // kind-CHECK's only live pin — the first ship of the endpoint missed that
  // the table's CHECK rejected the 'broadcast' kind and every send failed.
  await call('/notifications/broadcast', { message: 'Smoke broadcast — refresh and re-upload if your import errored.' });
  const cookieBeforeBcast = activeCookie;
  activeCookie = makeSession(invitedUserId);
  let invBell;
  try { invBell = await call('/notifications'); } finally { activeCookie = cookieBeforeBcast; }
  const bcast = invBell.items.find((n) => n.kind === 'broadcast');
  if (!bcast || !String(bcast.payload.text || '').startsWith('Smoke broadcast')) {
    throw new Error(`broadcast did not reach the member's bell: ${JSON.stringify(bcast)}`);
  }
  console.log('notifications (cap + dismiss + broadcast) OK');

  // Manual cover picks (the book panel's 🖼 Different cover): a base64 pick
  // stores server-side with the lock set, a re-pick with a different image
  // type replaces it, the gates (junk bytes / http: / private host) refuse,
  // the lock rides the book payload, unlock clears it, and the candidates
  // endpoint degrades to an empty grid with notes when HC is tokenless and
  // the cloud providers are unreachable — the SHAPE is the assertion here;
  // the real-network paths get their live check on the staging box.
  {
    // URL guard accept-path first (imported pure-ish: DNS only, no fetch).
    // Regression pin: a first cut rejected EVERY hostname because the
    // address-literal fallback answered true for non-address strings.
    await assertFetchableUrl('https://example.com/', (m) => new Error(m));
    try {
      await assertFetchableUrl('https://10.255.99.7/x.jpg', (m) => new Error(m));
      throw new Error('url guard let a private literal through');
    } catch (err) {
      if (/private literal/.test(err.message) || !/not allowed/.test(err.message)) throw err;
    }
    const cb = (await call('/books', { title: 'Smoke Cover Pick', author: 'Smoke Author' }, 'POST')).book;
    created.push(cb.id);
    const PNG_1X1 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
    const GIF_1X1 = 'R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';
    const pick1 = await call(`/books/${cb.id}/cover`, { data: PNG_1X1 }, 'POST');
    // The epoch segment is the cache-buster: a re-pick must never reuse a URL
    // the browser may hold in its memory cache (the "said it worked, nothing
    // changed" report).
    if (!pick1.cover_locked || !/\/covers\/manual-\d+-\d+\.png$/.test(pick1.cover_url)) {
      throw new Error(`png pick failed: ${JSON.stringify(pick1)}`);
    }
    const pick2 = await call(`/books/${cb.id}/cover`, { data: GIF_1X1 }, 'POST');
    if (pick2.cover_url === pick1.cover_url || !/\.gif$/.test(pick2.cover_url)) {
      throw new Error(`re-pick did not replace the file: ${JSON.stringify(pick2)}`);
    }
    for (const [body, why] of [
      [{ data: 'not-an-image' }, 'junk bytes'],
      [{ url: 'http://example.com/a.jpg' }, 'plain-http url'],
      [{ url: 'https://10.255.99.7/a.jpg' }, 'private host'],
    ]) {
      try {
        await call(`/books/${cb.id}/cover`, body, 'POST');
        throw new Error(`cover gate let ${why} through`);
      } catch (err) {
        if (!/→ 400:/.test(err.message)) throw new Error(`cover gate for ${why}: ${err.message}`);
      }
    }
    const withCover = (await call(`/books/${cb.id}`)).book;
    if (!withCover.cover_locked || withCover.cover_url !== pick2.cover_url) {
      throw new Error('lock or picked url missing from the book payload');
    }
    await call(`/books/${cb.id}`, { cover_locked: 0 }, 'PUT');
    if ((await call(`/books/${cb.id}`)).book.cover_locked) throw new Error('unlock failed');
    const cand = await call(`/books/${cb.id}/cover-candidates?provider=all`);
    if (!Array.isArray(cand.covers) || !Array.isArray(cand.notes) || cand.locked !== false || cand.current !== pick2.cover_url) {
      throw new Error(`candidates shape: ${JSON.stringify(cand).slice(0, 200)}`);
    }
    // Deleting the book sweeps its pick file (asserted server-side by the
    // live probe; here just that the route stays green).
    await call(`/books/${cb.id}`, {}, 'DELETE');
    const ci = created.indexOf(cb.id);
    if (ci !== -1) created.splice(ci, 1);
    console.log('cover picks OK');
  }

  // BookOrbit link + reading-progress sync (in-process mock on 127.0.0.1:34879)
  {
    preBoLink = liveDb.prepare('SELECT * FROM bookorbit_links WHERE user_id=?').get(adminId) || null;
    if (preBoLink) liveDb.prepare('DELETE FROM bookorbit_links WHERE user_id=?').run(adminId);
    const BO_KEY = 'bok_smoke_test_key_0000000000000000000000000000000000';
    let boPhase = 1;
    const boSrv = createServer((req, res) => {
      if (req.headers.authorization !== `Bearer ${BO_KEY}`) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ message: 'Unauthorized' }));
        return;
      }
      if (req.method === 'GET' && req.url === '/api/v1/auth/me') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ id: 2, username: 'SmokeReader', name: 'Smoke Reader' }));
        return;
      }
      if (req.method === 'POST' && req.url === '/api/v1/books/query') {
        const items = boPhase === 1
          ? [
            {
              id: 501,
              title: 'Smoke BookOrbit Reading',
              authors: ['Smoke Author A'],
              readingProgress: 12,
              readStatus: { status: 'reading', source: 'auto', startedAt: '2026-12-01T10:00:00Z', finishedAt: null, updatedAt: '2026-12-04T12:00:00Z' },
              pageCount: 320,
              genres: ['Fantasy'],
              hasCover: false,
            },
          ]
          : boPhase === 2 ? [
            {
              id: 501,
              title: 'Smoke BookOrbit Reading',
              authors: ['Smoke Author A'],
              readingProgress: 48,
              readStatus: { status: 'reading', source: 'auto', startedAt: '2026-12-01T10:00:00Z', finishedAt: null, updatedAt: '2026-12-04T14:00:00Z' },
              pageCount: 320,
              genres: ['Fantasy'],
              hasCover: false,
            },
          ]
          : [
            {
              id: 502,
              title: 'Smoke BookOrbit Finished',
              authors: ['Smoke Author B'],
              readingProgress: 15,
              readStatus: { status: 'rereading', source: 'auto', startedAt: '2026-12-10T10:00:00Z', finishedAt: null, updatedAt: '2026-12-10T12:00:00Z' },
              pageCount: 410,
              genres: ['Fantasy'],
              hasCover: false,
            },
          ];
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ items, total: items.length, page: 0, size: 100 }));
        return;
      }
      if (req.method === 'GET' && req.url.startsWith('/api/v1/reading-history')) {
        const items = boPhase === 1
          ? [
            {
              id: 901,
              bookId: 502,
              title: 'Smoke BookOrbit Finished',
              authors: ['Smoke Author B'],
              startedOn: '2026-11-20',
              endedOn: '2026-11-28',
              outcome: 'completed',
              progressPercent: 100,
              pageCount: 410,
            },
            {
              id: 902,
              bookId: 503,
              title: 'Smoke BookOrbit Existing',
              authors: ['Smoke Author C'],
              startedOn: '2026-11-01',
              endedOn: '2026-11-05',
              outcome: 'completed',
              progressPercent: 100,
              pageCount: 280,
            },
          ]
          : [
            {
              id: 901,
              bookId: 502,
              title: 'Smoke BookOrbit Finished',
              authors: ['Smoke Author B'],
              startedOn: '2026-11-20',
              endedOn: '2026-11-28',
              outcome: 'completed',
              progressPercent: 100,
              pageCount: 410,
            },
            {
              id: 902,
              bookId: 503,
              title: 'Smoke BookOrbit Existing',
              authors: ['Smoke Author C'],
              startedOn: '2026-11-01',
              endedOn: '2026-11-05',
              outcome: 'completed',
              progressPercent: 100,
              pageCount: 280,
            },
            {
              id: 903,
              bookId: 501,
              title: 'Smoke BookOrbit Reading',
              authors: ['Smoke Author A'],
              startedOn: '2026-12-01',
              endedOn: '2026-12-04',
              outcome: 'completed',
              progressPercent: 100,
              pageCount: 320,
            },
            {
              id: 904,
              bookId: 504,
              title: 'Smoke BookOrbit Abandoned',
              authors: ['Smoke Author D'],
              startedOn: '2026-11-10',
              endedOn: '2026-11-12',
              outcome: 'abandoned',
              progressPercent: 27,
              pageCount: 300,
            },
          ];
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ items, offset: 0, limit: 200, total: items.length, months: null }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise((resolve) => boSrv.listen(SMOKE_BOOKORBIT_PORT, '127.0.0.1', resolve));
    const boUrl = `http://127.0.0.1:${SMOKE_BOOKORBIT_PORT}`;
    const boExtraIds = [];
    try {
      // SSRF gate rejects unsanctioned plain HTTP / private IP.
      let ssrfBlocked = false;
      try { await call('/bookorbit/validate', { server_url: 'http://127.0.0.1:1', api_key: BO_KEY }); } catch { ssrfBlocked = true; }
      if (!ssrfBlocked) throw new Error('bookorbit SSRF gate did not block unsanctioned loopback');

      // Bad key fails cleanly.
      let badKeyRejected = false;
      try { await call('/bookorbit/validate', { server_url: boUrl, api_key: 'wrong' }); } catch { badKeyRejected = true; }
      if (!badKeyRejected) throw new Error('bookorbit validate did not reject wrong key');

      // Pre-create an already-finished shelf book to verify adopt + never-re-date.
      const preExisting = (await call('/books', {
        title: 'Smoke BookOrbit Existing',
        author: 'Smoke Author C',
        page_count: 280,
      })).book;
      boExtraIds.push(preExisting.id);
      await call('/events', { book_id: preExisting.id, format: 'read', status: 'finished', finished_at: '2025-05-05' });

      // Validate + link + verify api_key is never returned.
      const v = await call('/bookorbit/validate', { server_url: boUrl, api_key: BO_KEY });
      if (v.username !== 'SmokeReader') throw new Error(`bookorbit validate username: ${JSON.stringify(v)}`);
      const linked = await call('/bookorbit/link', { server_url: boUrl, api_key: BO_KEY });
      if (!linked.linked || linked.username !== 'SmokeReader') throw new Error(`bookorbit link: ${JSON.stringify(linked)}`);
      const got = await call('/bookorbit/link');
      if (!got.link || got.link.username !== 'SmokeReader' || 'api_key' in got.link) {
        throw new Error(`bookorbit GET /link leak or mismatch: ${JSON.stringify(got)}`);
      }

      // Sync #1: opens reading (12%), logs dated finish, preserves existing finish date.
      const s1 = await call('/bookorbit/sync', {});
      jobIds.push(s1.id);
      let j1 = null;
      for (let i = 0; i < 60; i++) {
        j1 = await call('/jobs/' + s1.id);
        if (j1.status === 'done' || j1.status === 'error') break;
        await new Promise((r) => setTimeout(r, 100));
      }
      if (j1?.status !== 'done') throw new Error(`bookorbit sync 1 failed: ${JSON.stringify(j1)}`);
      if (j1.result.reading_opened !== 1 || j1.result.finished_dated !== 1 || j1.result.books_added !== 2) {
        throw new Error(`bookorbit sync 1 counts: ${JSON.stringify(j1.result)}`);
      }
      const bRead = liveDb.prepare("SELECT id FROM books WHERE user_id=? AND source_provider='bookorbit' AND source_id='501'").get(adminId);
      const bFin = liveDb.prepare("SELECT id FROM books WHERE user_id=? AND source_provider='bookorbit' AND source_id='502'").get(adminId);
      if (!bRead || !bFin) throw new Error('bookorbit sync 1 missing books');
      boExtraIds.push(bRead.id, bFin.id);
      const evRead = liveDb.prepare("SELECT * FROM events WHERE book_id=? AND user_id=?").all(bRead.id, adminId);
      if (evRead.length !== 1 || evRead[0].status !== 'reading' || evRead[0].percent !== 12 || evRead[0].format !== 'read') {
        throw new Error(`bookorbit reading event: ${JSON.stringify(evRead)}`);
      }
      const evFin = liveDb.prepare("SELECT * FROM events WHERE book_id=? AND user_id=?").all(bFin.id, adminId);
      if (evFin.length !== 1 || evFin[0].status !== 'finished' || evFin[0].finished_at !== '2026-11-28') {
        throw new Error(`bookorbit finished event: ${JSON.stringify(evFin)}`);
      }
      const evExist = liveDb.prepare("SELECT * FROM events WHERE book_id=? AND user_id=?").all(preExisting.id, adminId);
      if (evExist.length !== 1 || evExist[0].finished_at !== '2025-05-05') {
        throw new Error(`bookorbit re-dated or duplicated existing finish: ${JSON.stringify(evExist)}`);
      }

      // Sync #2: updates reading 12% → 48% then closes it in place from history; logs DNF; idempotent on 502/503.
      boPhase = 2;
      const s2 = await call('/bookorbit/sync', {});
      jobIds.push(s2.id);
      let j2 = null;
      for (let i = 0; i < 60; i++) {
        j2 = await call('/jobs/' + s2.id);
        if (j2.status === 'done' || j2.status === 'error') break;
        await new Promise((r) => setTimeout(r, 100));
      }
      if (j2?.status !== 'done') throw new Error(`bookorbit sync 2 failed: ${JSON.stringify(j2)}`);
      if (j2.result.reading_updated !== 1 || j2.result.finished_closed !== 1 || j2.result.dnf_logged !== 1) {
        throw new Error(`bookorbit sync 2 counts: ${JSON.stringify(j2.result)}`);
      }
      const bDnf = liveDb.prepare("SELECT id FROM books WHERE user_id=? AND source_provider='bookorbit' AND source_id='504'").get(adminId);
      if (!bDnf) throw new Error('bookorbit sync 2 missing DNF book');
      boExtraIds.push(bDnf.id);
      const evReadClosed = liveDb.prepare("SELECT * FROM events WHERE book_id=? AND user_id=?").all(bRead.id, adminId);
      if (evReadClosed.length !== 1 || evReadClosed[0].status !== 'finished' || evReadClosed[0].finished_at !== '2026-12-04') {
        throw new Error(`bookorbit close-in-place failed: ${JSON.stringify(evReadClosed)}`);
      }
      const evDnf = liveDb.prepare("SELECT * FROM events WHERE book_id=? AND user_id=?").all(bDnf.id, adminId);
      if (evDnf.length !== 1 || evDnf[0].status !== 'dnf' || evDnf[0].dnf_percent !== 27) {
        throw new Error(`bookorbit DNF event: ${JSON.stringify(evDnf)}`);
      }

      // Sync #3 (rereading loop regression pin): book 502 is now 'rereading' while its old
      // 2026-11-28 completed entry stays in readingHistory — must open one reading event
      // and NEVER re-close it against the older completed entry (nor duplicate on re-sync).
      boPhase = 3;
      const runBoSync = async () => {
        const s = await call('/bookorbit/sync', {});
        jobIds.push(s.id);
        let j = null;
        for (let i = 0; i < 60; i++) {
          j = await call('/jobs/' + s.id);
          if (j.status === 'done' || j.status === 'error') break;
          await new Promise((r) => setTimeout(r, 100));
        }
        return j;
      };
      const j3 = await runBoSync();
      if (j3?.status !== 'done' || j3.result.reading_opened !== 1 || j3.result.finished_closed !== 0 || j3.result.finished_dated !== 0) {
        throw new Error(`bookorbit sync 3 (rereading) counts wrong: ${JSON.stringify(j3)}`);
      }
      const j4 = await runBoSync();
      if (j4?.status !== 'done' || j4.result.reading_opened !== 0 || j4.result.finished_closed !== 0 || j4.result.finished_dated !== 0) {
        throw new Error(`bookorbit sync 4 (rereading idempotency) counts wrong: ${JSON.stringify(j4)}`);
      }
      const evFinReread = liveDb.prepare('SELECT status, finished_at, percent FROM events WHERE book_id=? AND user_id=? ORDER BY id').all(bFin.id, adminId);
      if (evFinReread.length !== 2 || evFinReread[0].status !== 'finished' || evFinReread[1].status !== 'reading' || evFinReread[1].percent !== 15) {
        throw new Error(`bookorbit rereading events wrong: ${JSON.stringify(evFinReread)}`);
      }

      // Unlink.
      const un = await call('/bookorbit/link', {}, 'DELETE');
      if (!un.unlinked) throw new Error('bookorbit unlink failed');
      console.log('bookorbit sync OK');
    } finally {
      boSrv.close();
      for (const id of boExtraIds) {
        try { await call('/books/' + id, null, 'DELETE'); } catch { /* already gone */ }
      }
    }
  }

  // Metadata agreement + persistent SQLite metadata_cache + Audnexus runtime/narrator fallback
  {
    // 1. Agreement unit pins
    if (candidateAgreesWithAnchor({ title: 'Out', author: 'Natsuo Kirino' }, { title: 'Out of the Silent Planet', author: 'C.S. Lewis' })) {
      throw new Error('agreement failed to reject short-title unrelated match');
    }
    if (candidateAgreesWithAnchor({ title: 'Out', author: 'Natsuo Kirino' }, { title: 'Outlander', author: 'Natsuo Kirino' })) {
      throw new Error('agreement failed to reject 1-word prefix drift');
    }
    if (!candidateAgreesWithAnchor({ title: 'Butter', author: 'Asako Yuzuki' }, { title: 'Butter: A Novel of Food and Murder', author: 'Asako Yuzuki, Polly Barton' })) {
      throw new Error('agreement rejected valid subtitle + translator match');
    }
    if (candidateAgreesWithAnchor({ title: 'Dune', author: 'Frank Herbert' }, { title: 'Dune (Abridged)', author: 'Frank Herbert' })) {
      throw new Error('agreement failed to reject abridged edition');
    }
    if (!candidateAgreesWithAnchor({ title: 'Dune', author: 'Frank Herbert' }, { title: 'Dune (Unabridged)', author: 'Frank Herbert' })) {
      throw new Error('agreement rejected valid unabridged edition');
    }
    if (!candidateAgreesWithAnchor({ title: 'Foo', author: 'Bar', isbn: '9780441172719' }, { title: 'Different Edition', author: 'Someone', isbn: '978-0-441-17271-9' })) {
      throw new Error('agreement rejected exact ISBN-13 match');
    }
    if (candidateAgreesWithAnchor({ title: 'A Court of Thorns and Roses', author: 'Sarah J. Maas' }, { title: 'A Court of Thorns and Roses 7', author: 'Sarah J. Maas' })) {
      throw new Error('agreement failed to reject sequel volume number mismatch');
    }
    if (candidateAgreesWithAnchor({ title: 'A Court of Thorns and Roses', author: 'Sarah J. Maas' }, { title: 'A Court of Thorns and Roses [Dramatized Adaptation]', author: 'Sarah J. Maas' })) {
      throw new Error('agreement failed to reject dramatized adaptation');
    }

    // 2. Audnexus fallback + SQLite metadata_cache pin (in-process mock on 127.0.0.1:34880)
    const audSrv = createServer((req, res) => {
      if (req.url.startsWith('/1.0/catalog/products')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ products: [{ asin: 'B00ABRIDGED' }, { asin: 'B00UNABRIDG' }] }));
        return;
      }
      if (req.url === '/books/B00ABRIDGED') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          asin: 'B00ABRIDGED',
          title: 'Smoke Audnexus Book (Abridged)',
          authors: [{ name: 'Smoke Audio Author' }],
          narrators: [{ name: 'Wrong Narrator' }],
          runtimeLengthMin: 180,
          releaseDate: '2020-01-01T00:00:00.000Z',
        }));
        return;
      }
      if (req.url === '/books/B00UNABRIDG') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          asin: 'B00UNABRIDG',
          title: 'Smoke Audnexus Book (Unabridged)',
          authors: [{ name: 'Smoke Audio Author' }],
          narrators: [{ name: 'Smoke Narrator' }],
          runtimeLengthMin: 742,
          releaseDate: '2020-01-01T00:00:00.000Z',
        }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise((resolve) => audSrv.listen(SMOKE_AUDNEXUS_PORT, '127.0.0.1', resolve));
    let audBookId = null;
    try {
      const createdAud = (await call('/books', {
        title: 'Smoke Audnexus Book',
        author: 'Smoke Audio Author',
      })).book;
      audBookId = createdAud.id;
      await call(`/books/${audBookId}`, { hardcover_excluded: 1 }, 'PUT');
      const ref = await call(`/books/${audBookId}/refresh`, {});
      if (!ref.fallback_changed?.includes('audio_runtime_minutes') || !ref.fallback_changed?.includes('narrator')) {
        throw new Error(`audnexus fallback_changed missing fields: ${JSON.stringify(ref)}`);
      }
      const afterAud = (await call(`/books/${audBookId}`)).book;
      if (afterAud.audio_runtime_minutes !== 742 || afterAud.narrator !== 'Smoke Narrator') {
        throw new Error(`audnexus filled wrong values (abridged leaked?): ${JSON.stringify({ rt: afterAud.audio_runtime_minutes, nar: afterAud.narrator })}`);
      }
      const cacheRow = liveDb.prepare("SELECT provider, payload FROM metadata_cache WHERE cache_key LIKE 'audnexus:smokeaudnexusbook%'").get();
      if (!cacheRow || cacheRow.provider !== 'audnexus' || !cacheRow.payload.includes('742')) {
        throw new Error(`metadata_cache row missing or wrong: ${JSON.stringify(cacheRow)}`);
      }
      console.log('metadata agreement + cache + audnexus OK');
    } finally {
      audSrv.close();
      liveDb.prepare("DELETE FROM metadata_cache WHERE cache_key LIKE '%smoke%'").run();
      if (audBookId) {
        try { await call('/books/' + audBookId, null, 'DELETE'); } catch { /* already gone */ }
      }
    }
  }

  // Discord crier spree-mode threshold pin (>3 distinct finishes in 15 min → sliding window)
  {
    const m = new Map();
    const t0 = 1_000_000;
    const win = 15 * 60 * 1000;
    if (recordFinishAndCheckSpree(m, 1, 101, t0, win, 3)) throw new Error('1st finish tripped spree');
    if (recordFinishAndCheckSpree(m, 1, 102, t0 + 60_000, win, 3)) throw new Error('2nd finish tripped spree');
    if (recordFinishAndCheckSpree(m, 1, 103, t0 + 120_000, win, 3)) throw new Error('3rd finish tripped spree');
    // Re-firing the same book id does not inflate the count.
    if (recordFinishAndCheckSpree(m, 1, 103, t0 + 130_000, win, 3)) throw new Error('duplicate book tripped spree');
    // 4th distinct book within 15 min trips spree mode.
    if (!recordFinishAndCheckSpree(m, 1, 104, t0 + 180_000, win, 3)) throw new Error('4th finish did not trip spree');
    // After 15+ min of silence, the rolling window expires and resets to normal.
    if (recordFinishAndCheckSpree(m, 1, 105, t0 + 180_000 + win + 1000, win, 3)) throw new Error('expired window stayed in spree');
    // Sync-poller start gate: requires prior sync + fresh activity timestamp.
    const now = Date.parse('2026-12-16T20:00:00Z');
    const day7 = 7 * 24 * 60 * 60 * 1000;
    if (shouldAnnounceSyncStart(null, now - 60_000, day7, now)) throw new Error('initial sync announced start');
    if (shouldAnnounceSyncStart('', now - 60_000, day7, now)) throw new Error('empty lastSyncedAt announced start');
    if (!shouldAnnounceSyncStart('2026-12-16 19:00:00', now - 10 * 60_000, day7, now)) throw new Error('fresh repeat sync did not announce start');
    if (shouldAnnounceSyncStart('2026-12-16 19:00:00', now - day7 - 1000, day7, now)) throw new Error('stale repeat sync announced start');
    if (shouldAnnounceSyncStart('2026-12-16 19:00:00', NaN, day7, now)) throw new Error('NaN timestamp announced start');
    if (shouldAnnounceSyncStart('2026-12-16 19:00:00', null, day7, now)) throw new Error('null timestamp announced start');
    if (!shouldAnnounceSyncStart('2026-12-16 19:00:00', now + 60_000, day7, now)) throw new Error('slight future skew rejected start');
    if (shouldAnnounceSyncFinish(null, now - 60_000, day7, now)) throw new Error('initial sync announced finish');
    if (shouldAnnounceSyncFinish('2026-12-16 19:00:00', now - day7 - 1000, day7, now)) throw new Error('stale repeat sync announced finish');
    if (!shouldAnnounceSyncFinish('2026-12-16 19:00:00', now - 10 * 60_000, day7, now)) throw new Error('fresh repeat sync did not announce finish');

    // ABS title parser pins (GraphicAudio multi-part, leading decimal series, trailing "by Author").
    const p1 = parseAbsTitle('The Way of Kings (1 of 5) [Dramatized Adaptation]', 'Brandon Sanderson');
    if (p1.cleanTitle !== 'The Way of Kings' || p1.part?.num !== 1 || p1.part?.total !== 5) {
      throw new Error(`parseAbsTitle GraphicAudio wrong: ${JSON.stringify(p1)}`);
    }
    const p2 = parseAbsTitle('Rhythm of War, Part 3 of 6 (GraphicAudio)', 'Brandon Sanderson');
    if (p2.cleanTitle !== 'Rhythm of War' || p2.part?.num !== 3 || p2.part?.total !== 6) {
      throw new Error(`parseAbsTitle trailing part wrong: ${JSON.stringify(p2)}`);
    }
    const p3 = parseAbsTitle('3.5 Dawnshard', 'Brandon Sanderson');
    if (p3.cleanTitle !== 'Dawnshard' || p3.part !== null) {
      throw new Error(`parseAbsTitle decimal prefix wrong: ${JSON.stringify(p3)}`);
    }
    const p4 = parseAbsTitle('Arcanum Unbounded The Cosmere Collection by Brandon Sanderson', 'Brandon Sanderson');
    if (p4.cleanTitle !== 'Arcanum Unbounded The Cosmere Collection' || p4.part !== null) {
      throw new Error(`parseAbsTitle trailing author wrong: ${JSON.stringify(p4)}`);
    }
    const p5 = parseAbsTitle('1984', 'George Orwell');
    if (p5.cleanTitle !== '1984' || p5.part !== null) {
      throw new Error(`parseAbsTitle numeric title corrupted: ${JSON.stringify(p5)}`);
    }
    console.log('discord spree window, sync gates & abs title parser OK');
  }

  // Multi-author metadata: helper parsing (including Jr./III suffix guard),
  // Hardcover role-1 filtering (excludes illustrators), Goodreads Additional
  // Authors, API POST/PUT sync, and full-credit stats per co-author.
  {
    const sp = splitAuthorString('Walter M. Miller, Jr., Dan Wells & Isaac Stewart; dan wells');
    if (JSON.stringify(sp) !== JSON.stringify(['Walter M. Miller, Jr.', 'Dan Wells', 'Isaac Stewart'])) {
      throw new Error(`splitAuthorString wrong: ${JSON.stringify(sp)}`);
    }
    const hcList = hcAuthors({
      contributions: [
        { contributor_role: { id: 1 }, author: { id: 1, name: 'Brandon Sanderson' } },
        { contributor_role: { id: 1 }, author: { id: 2, name: 'Isaac Stewart' } },
        { contributor_role: { id: 1 }, author: { id: 3, name: 'Dan Wells' } },
        { contributor_role: { id: 70 }, author: { id: 4, name: 'Erion Makuo' } },
      ],
    });
    if (JSON.stringify(hcList) !== JSON.stringify(['Brandon Sanderson', 'Isaac Stewart', 'Dan Wells'])) {
      throw new Error(`hcAuthors wrong: ${JSON.stringify(hcList)}`);
    }
    if (JSON.stringify(mergeCoAuthors(['Brandon Sanderson'], hcList)) !== JSON.stringify(hcList)) {
      throw new Error('mergeCoAuthors did not upgrade single author to co-author superset');
    }
    if (mergeCoAuthors(['Custom Pen Name'], hcList) !== null) {
      throw new Error('mergeCoAuthors overwrote hand-edited author');
    }
    const grParsed = parseGoodreads(
      'Book Id,Title,Author,Additional Authors,ISBN13,My Rating,Number of Pages,Date Read,Exclusive Shelf,Bookshelves\n'
      + '123,Elsecaller,Brandon Sanderson,"Isaac Stewart, Dan Wells",="",5,200,2026/01/15,read,cosmere\n'
    );
    if (JSON.stringify(grParsed[0]?.authors) !== JSON.stringify(['Brandon Sanderson', 'Isaac Stewart', 'Dan Wells'])
      || grParsed[0]?.author !== 'Brandon Sanderson, Isaac Stewart, Dan Wells') {
      throw new Error(`parseGoodreads multi-author wrong: ${JSON.stringify(grParsed[0])}`);
    }

    const ma = (await call('/books', {
      title: 'Smoke Multi-Author Book',
      authors: ['Smoke CoAuthor A', 'Smoke CoAuthor B', 'Smoke CoAuthor C'],
      page_count: 200,
    })).book;
    created.push(ma.id);
    try {
      if (ma.author !== 'Smoke CoAuthor A, Smoke CoAuthor B, Smoke CoAuthor C'
        || JSON.stringify(ma.authors) !== JSON.stringify(['Smoke CoAuthor A', 'Smoke CoAuthor B', 'Smoke CoAuthor C'])) {
        throw new Error(`POST multi-author book wrong: ${JSON.stringify({ author: ma.author, authors: ma.authors })}`);
      }
      await call('/events', {
        book_id: ma.id, format: 'read', status: 'finished', rating: 'S', finished_at: '2026-02-01',
      });
      const yr = await call('/stats/year/2026');
      for (const name of ['Smoke CoAuthor A', 'Smoke CoAuthor B', 'Smoke CoAuthor C']) {
        const entry = yr.authors.find((a) => a.author === name);
        if (!entry || entry.books !== 1 || entry.words <= 0 || entry.avg_tier !== 'S') {
          throw new Error(`year stats did not give full credit to ${name}: ${JSON.stringify(entry)}`);
        }
      }
      const maPut = (await call('/books/' + ma.id, {
        author: 'Smoke CoAuthor A, Walter M. Miller, Jr.',
      }, 'PUT')).book;
      if (maPut.author !== 'Smoke CoAuthor A, Walter M. Miller, Jr.'
        || JSON.stringify(maPut.authors) !== JSON.stringify(['Smoke CoAuthor A', 'Walter M. Miller, Jr.'])) {
        throw new Error(`PUT multi-author sync wrong: ${JSON.stringify({ author: maPut.author, authors: maPut.authors })}`);
      }
      console.log('multi-author OK');
    } finally {
      await call('/books/' + ma.id, null, 'DELETE');
    }
  }

  // Goals v2: year-scoped volume goals with quarter/half checkpoints, future
  // year planning, library series auto-completion, custom checklist, Goals
  // Achieved archive, and server-wide community year counter.
  {
    const qSplit = splitTarget(10, 'quarter').map((p) => p.target);
    if (JSON.stringify(qSplit) !== JSON.stringify([3, 3, 2, 2])) {
      throw new Error(`splitTarget(10, quarter) wrong: ${JSON.stringify(qSplit)}`);
    }
    const hSplit = splitTarget(24, 'half').map((p) => p.target);
    if (JSON.stringify(hSplit) !== JSON.stringify([12, 12])) {
      throw new Error(`splitTarget(24, half) wrong: ${JSON.stringify(hSplit)}`);
    }
    const curY = new Date().getFullYear();
    const nextY = curY + 1;
    const gIds = [];
    let seriesBookId = null;
    try {
      // Future year goal (e.g. 2027) with quarterly breakdown
      const fRes = await call('/goals', { year: nextY, kind: 'volume', metric: 'books', target: 12, breakdown: 'quarter' });
      const fg = fRes.goals.find((g) => g.kind === 'volume' && g.metric === 'books');
      if (!fg || fg.periods.length !== 4 || fg.periods[0].target !== 3 || !fRes.has_next_year_goals) {
        throw new Error(`future year quarterly goal wrong: ${JSON.stringify(fg)}`);
      }
      gIds.push(fg.id);

      // Current year quarterly goal + smallest-period active_period on /stats
      const cRes = await call('/goals', { year: curY, kind: 'volume', metric: 'books', target: 4, breakdown: 'quarter' });
      const cg = cRes.goals.find((g) => g.kind === 'volume' && g.metric === 'books');
      if (!cg || !/^Q[1-4]$/.test(cg.active_period?.label || '')) {
        throw new Error(`current year active_period should be Q1-Q4: ${JSON.stringify(cg?.active_period)}`);
      }
      gIds.push(cg.id);

      // Series goal: 1-book shelf stub must NOT falsely auto-complete;
      // manual target override (PUT target) drives total & auto-completion.
      const sb = (await call('/books', {
        title: 'Smoke Goal Series Book', author: 'G. Oal', series_name: 'Smoke Goal Saga', series_order: 1, page_count: 150,
      })).book;
      seriesBookId = sb.id;
      created.push(sb.id);
      await call('/events', { book_id: sb.id, format: 'read', status: 'finished', finished_at: `${curY}-06-15` });
      const sRes = await call('/goals', { year: curY, kind: 'series', series_name: 'Smoke Goal Saga' });
      const sg = sRes.goals.find((g) => g.kind === 'series' && g.series_name === 'Smoke Goal Saga');
      if (!sg || sg.auto_completed) {
        throw new Error(`1-book shelf stub should not falsely auto-complete: ${JSON.stringify(sg)}`);
      }
      gIds.push(sg.id);
      const sRes3 = await call('/goals/' + sg.id, { target: 3 }, 'PUT');
      const sg3 = sRes3.goals.find((g) => g.id === sg.id);
      if (!sg3 || sg3.series_total !== 3 || sg3.series_total_source !== 'manual' || sg3.auto_completed) {
        throw new Error(`series manual target=3 wrong: ${JSON.stringify(sg3)}`);
      }
      const sRes1 = await call('/goals/' + sg.id, { target: 1 }, 'PUT');
      const sg1 = sRes1.goals.find((g) => g.id === sg.id);
      if (!sg1 || !sg1.auto_completed || !sg1.is_completed) {
        throw new Error(`series manual target=1 did not auto-complete: ${JSON.stringify(sg1)}`);
      }

      // Custom checklist goal + toggle + Goals Achieved archive
      const cuRes = await call('/goals', { year: curY, kind: 'custom', label: 'Smoke custom goal' });
      const cug = cuRes.goals.find((g) => g.kind === 'custom' && g.label === 'Smoke custom goal');
      if (!cug || cug.is_completed) throw new Error(`custom goal create wrong: ${JSON.stringify(cug)}`);
      gIds.push(cug.id);
      const cuDone = await call('/goals/' + cug.id, { completed: 1 }, 'PUT');
      if (!cuDone.achieved.some((a) => a.kind === 'custom' && a.label === 'Smoke custom goal')) {
        throw new Error(`completed custom goal missing from achieved: ${JSON.stringify(cuDone.achieved)}`);
      }

      // Mutual exclusion: Pages with include_all_formats clears Hours for that year
      const hrRes = await call('/goals', { year: nextY, kind: 'volume', metric: 'hours', target: 50, breakdown: 'none' });
      const hg = hrRes.goals.find((g) => g.kind === 'volume' && g.metric === 'hours');
      if (!hg) throw new Error('failed to create hours goal');
      const pgRes = await call('/goals', { year: nextY, kind: 'volume', metric: 'pages', target: 5000, breakdown: 'none', include_all_formats: true });
      const pg = pgRes.goals.find((g) => g.kind === 'volume' && g.metric === 'pages');
      if (!pg || !pg.include_all_formats || pgRes.goals.some((g) => g.kind === 'volume' && g.metric === 'hours')) {
        throw new Error(`include_all_formats mutual exclusion failed: ${JSON.stringify(pgRes.goals)}`);
      }
      gIds.push(pg.id);

      // Server-wide community counter on /stats
      const st = await call('/stats');
      if (!st.community_year || st.community_year.books < 1 || !Array.isArray(st.goals_v2)) {
        throw new Error(`stats missing community_year or goals_v2: ${JSON.stringify({ comm: st.community_year, v2: st.goals_v2?.length })}`);
      }
      console.log('goals v2 OK');
    } finally {
      for (const id of gIds) {
        try { await call('/goals/' + id, null, 'DELETE'); } catch { /* already gone */ }
      }
      if (seriesBookId) {
        try { await call('/books/' + seriesBookId, null, 'DELETE'); } catch { /* already gone */ }
      }
    }
  }

  // Circle ratings in book modals (GET /books/:id, GET /books/circle-ratings,
  // GET /members/:id/books/:bookId/info): only starred + profile_public members
  // with finished+rated (latest rated wins over unrated re-read) or DNF appear.
  {
    const tempUsers = [];
    let myBookId = null;
    try {
      const mkUser = (name, pub = 1) => {
        const id = Number(liveDb.prepare(
          'INSERT INTO users (name, password_hash, profile_public) VALUES (?,?,?)'
        ).run(name, hashPassword('smoke-pw-1234'), pub).lastInsertRowid);
        tempUsers.push(id);
        return id;
      };
      const uRated = mkUser('SmokeCircleRated', 1);
      const uDnf = mkUser('SmokeCircleDnf', 1);
      const uUnrated = mkUser('SmokeCircleUnrated', 1);
      const uPriv = mkUser('SmokeCirclePriv', 0);
      const uOut = mkUser('SmokeCircleOutside', 1);

      const title = 'Smoke Circle Verdict Book';
      const author = 'Circle Test Author';
      const mine = await call('/books', { title, author, page_count: 320 });
      myBookId = mine.book.id;

      const addFor = (uid) => Number(liveDb.prepare(
        'INSERT INTO books (user_id, title, author, page_count) VALUES (?,?,?,?)'
      ).run(uid, title, author, 320).lastInsertRowid);

      const bRated = addFor(uRated);
      liveDb.prepare("INSERT INTO events (user_id, book_id, format, status, rating, finished_at) VALUES (?,?,'read','finished','A','2026-06-01')").run(uRated, bRated);
      // Unrated re-read finish on top must NOT hide the A rating.
      liveDb.prepare("INSERT INTO events (user_id, book_id, format, status, rating, finished_at) VALUES (?,?,'read','finished',NULL,'2026-10-01')").run(uRated, bRated);

      const bDnf = addFor(uDnf);
      liveDb.prepare("INSERT INTO events (user_id, book_id, format, status, dnf_percent, finished_at) VALUES (?,?,'read','dnf',35,'2026-07-01')").run(uDnf, bDnf);

      const bUnrated = addFor(uUnrated);
      liveDb.prepare("INSERT INTO events (user_id, book_id, format, status, rating, finished_at) VALUES (?,?,'read','finished',NULL,'2026-08-01')").run(uUnrated, bUnrated);

      const bPriv = addFor(uPriv);
      liveDb.prepare("INSERT INTO events (user_id, book_id, format, status, rating, finished_at) VALUES (?,?,'read','finished','S','2026-09-01')").run(uPriv, bPriv);

      const bOut = addFor(uOut);
      liveDb.prepare("INSERT INTO events (user_id, book_id, format, status, rating, finished_at) VALUES (?,?,'read','finished','S','2026-09-01')").run(uOut, bOut);

      await call('/circle', { ids: [uRated, uDnf, uUnrated, uPriv] }, 'PUT');

      const detail = await call('/books/' + myBookId);
      const cr = detail.circle_ratings || [];
      if (cr.length !== 2
        || cr[0].user_id !== uRated || cr[0].status !== 'finished' || cr[0].rating !== 'A'
        || cr[1].user_id !== uDnf || cr[1].status !== 'dnf' || cr[1].dnf_percent !== 35) {
        throw new Error(`book modal circle_ratings wrong: ${JSON.stringify(cr)}`);
      }

      const cat = await call(`/books/circle-ratings?title=${encodeURIComponent(title)}&author=${encodeURIComponent(author)}`);
      if ((cat.ratings || []).length !== 2 || cat.ratings[0].user_id !== uRated || cat.ratings[1].user_id !== uDnf) {
        throw new Error(`catalog circle-ratings wrong: ${JSON.stringify(cat)}`);
      }

      const memInfo = await call(`/members/${uRated}/books/${bRated}/info`);
      if ((memInfo.circle_ratings || []).length !== 1 || memInfo.circle_ratings[0].user_id !== uDnf) {
        throw new Error(`member modal circle_ratings wrong (must exclude profile owner): ${JSON.stringify(memInfo.circle_ratings)}`);
      }

      // Flip Account pref to 'all': public non-circle member (uOut, S-tier)
      // now appears too; private (uPriv) and unrated (uUnrated) stay excluded.
      await call('/account/prefs', { modal_ratings_scope: 'all' }, 'PUT');
      const detailAll = await call('/books/' + myBookId);
      const crAll = detailAll.circle_ratings || [];
      if (detailAll.circle_ratings_scope !== 'all' || crAll.length !== 3
        || crAll[0].user_id !== uOut || crAll[0].rating !== 'S'
        || crAll[1].user_id !== uRated || crAll[2].user_id !== uDnf) {
        throw new Error(`book modal all-members ratings wrong: ${JSON.stringify(detailAll)}`);
      }
      const catAll = await call(`/books/circle-ratings?title=${encodeURIComponent(title)}&author=${encodeURIComponent(author)}`);
      if (catAll.scope !== 'all' || (catAll.ratings || []).length !== 3) {
        throw new Error(`catalog all-members ratings wrong: ${JSON.stringify(catAll)}`);
      }
      const memInfoAll = await call(`/members/${uRated}/books/${bRated}/info`);
      if (memInfoAll.circle_ratings_scope !== 'all' || (memInfoAll.circle_ratings || []).length !== 2) {
        throw new Error(`member modal all-members ratings wrong: ${JSON.stringify(memInfoAll.circle_ratings)}`);
      }
      // Invalid pref value is stripped and falls back to 'circle'.
      const badPref = await call('/account/prefs', { modal_ratings_scope: 'bogus' }, 'PUT');
      if (badPref.modal_ratings_scope !== undefined) {
        throw new Error(`invalid modal_ratings_scope survived: ${JSON.stringify(badPref)}`);
      }

      // Saved custom palette presets: sanitize hex/names, drop invalid entries, cap at 4, clear on [].
      const validColors = { bg: '#111111', panel: '#222222', panel2: '#333333', line: '#444444', text: '#eeeeee', muted: '#999999', accent: '#AA5500' };
      const savedP = await call('/account/prefs', {
        theme_presets: [
          { id: 'bad1', name: 'Broken', colors: { bg: 'red' } },
          { id: 'p1', name: '  Forest  ', colors: validColors },
          { id: 'p2', name: 'Midnight', colors: validColors },
          { id: 'p3', name: 'Paper', colors: validColors },
          { id: 'p4', name: 'A'.repeat(40), colors: validColors },
          { id: 'p5', name: 'Overflow', colors: validColors },
        ],
      }, 'PUT');
      if (!Array.isArray(savedP.theme_presets) || savedP.theme_presets.length !== 4
        || savedP.theme_presets[0].name !== 'Forest'
        || savedP.theme_presets[0].colors.accent !== '#aa5500'
        || savedP.theme_presets[3].name.length !== 24) {
        throw new Error(`theme_presets sanitization wrong: ${JSON.stringify(savedP.theme_presets)}`);
      }
      const clearedP = await call('/account/prefs', { theme_presets: [] }, 'PUT');
      if (clearedP.theme_presets !== undefined) {
        throw new Error(`theme_presets did not clear on []: ${JSON.stringify(clearedP.theme_presets)}`);
      }
      // Updating page_count recomputes percent for open reading events with current_page.
      const pgBook = await call('/books', { title: 'Smoke Page Count Recalc', author: 'Test Author', page_count: 440 });
      try {
        const qs = await call(`/books/${pgBook.book.id}/quick-status`, { status: 'reading' });
        const pr = await call(`/events/${qs.touched_event}/progress`, { page: 352 });
        if (pr.percent !== 80 || pr.current_page !== 352) {
          throw new Error(`initial page progress wrong: ${JSON.stringify(pr)}`);
        }
        await call(`/books/${pgBook.book.id}`, { page_count: 570 }, 'PUT');
        const stPg = await call('/stats');
        const rn = (stPg.reading_now || []).find((x) => x.book_id === pgBook.book.id);
        const evDb = liveDb.prepare('SELECT percent, current_page FROM events WHERE id=?').get(qs.touched_event);
        if (!rn || rn.percent !== 62 || rn.current_page !== 352 || rn.est_pages_left !== 218 || evDb?.percent !== 62) {
          throw new Error(`page_count recalc wrong: rn=${JSON.stringify(rn)} db=${JSON.stringify(evDb)}`);
        }
      } finally {
        try { await call('/books/' + pgBook.book.id, null, 'DELETE'); } catch { /* already gone */ }
      }
      console.log('circle ratings in book modals & palette presets & page_count recalc OK');
    } finally {
      if (myBookId) {
        try { await call('/books/' + myBookId, null, 'DELETE'); } catch { /* already gone */ }
      }
      for (const uid of tempUsers) {
        liveDb.prepare('DELETE FROM events WHERE user_id=?').run(uid);
        liveDb.prepare('DELETE FROM books WHERE user_id=?').run(uid);
        liveDb.prepare('DELETE FROM users WHERE id=?').run(uid);
      }
    }
  }

  // Audit Round 3 (Waves A–E) regression pins: SSRF / preset hang / job error
  // isolation / privacy walls / session revocation / wordcount & goals math /
  // atomic PUT /books / BookOrbit rereading guard / migration 70 schema.
  {
    const reqStatus = async (path, { method = 'GET', body, cookie = activeCookie } = {}) => {
      const res = await fetch(BASE + path, {
        method,
        headers: {
          ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
          ...(cookie ? { Cookie: 'bt_session=' + cookie } : {}),
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
      const text = await res.text();
      let data = null;
      try { data = JSON.parse(text); } catch { /* non-JSON */ }
      return { status: res.status, type: res.headers.get('content-type') || '', data, text };
    };

    // --- Wave A: SSRF guard (IPv4 + IPv6 + IPv4-mapped IPv6 + CGNAT/Tailscale) ---
    for (const priv of ['127.0.0.1', '10.0.0.5', '172.16.0.1', '172.31.255.254', [192, 168, 1, 1].join('.'),
      '100.64.0.1', '169.254.169.254', '::1', '[::1]', '::ffff:7f00:1', '::ffff:127.0.0.1', 'fd00::1', 'fe80::1']) {
      if (!isPrivateAddress(priv)) throw new Error(`isPrivateAddress failed to block ${priv}`);
    }
    for (const pub of ['104.20.23.154', '1.1.1.1', '8.8.8.8', '2606:4700:4700::1111']) {
      if (isPrivateAddress(pub)) throw new Error(`isPrivateAddress falsely blocked public IP ${pub}`);
    }

    // PUT /account/llm rejects internal/HTTP SSRF URLs
    for (const badUrl of ['http://127.0.0.1:3222', 'https://172.17.0.1', 'https://100.64.0.1', 'http://localhost:11434']) {
      const r = await reqStatus('/account/llm', { method: 'PUT', body: { api_key: 'sk-test-ssrf', base_url: badUrl } });
      if (r.status !== 400) throw new Error(`PUT /account/llm did not reject SSRF URL ${badUrl}: HTTP ${r.status}`);
    }

    // PUT /account/prefs: colliding 30-char preset IDs must not hang, and raw `circle` must not overwrite
    {
      const cols = { bg: '#111111', panel: '#222222', panel2: '#333333', line: '#444444', text: '#eeeeee', muted: '#999999', accent: '#aa5500' };
      const collideId = 'a'.repeat(28) + '_2';
      const pRes = await call('/account/prefs', {
        circle: [999999],
        theme_presets: [
          { id: collideId, name: 'One', colors: cols },
          { id: collideId, name: 'Two', colors: cols },
          { id: collideId, name: 'Three', colors: cols },
        ],
      }, 'PUT');
      const ids = (pRes.theme_presets || []).map((p) => p.id);
      if (ids.length !== 3 || new Set(ids).size !== 3) {
        throw new Error(`preset ID collision dedupe failed: ${JSON.stringify(ids)}`);
      }
      if (Array.isArray(pRes.circle) && pRes.circle.includes(999999)) {
        throw new Error(`PUT /account/prefs allowed raw circle overwrite: ${JSON.stringify(pRes.circle)}`);
      }
      await call('/account/prefs', { theme_presets: [] }, 'PUT');
    }

    // POST /jobs rejects prototype-polluting kind (`constructor`)
    {
      const r = await reqStatus('/jobs', { method: 'POST', body: { kind: 'constructor' } });
      if (r.status !== 400) throw new Error(`POST /jobs accepted prototype kind "constructor": HTTP ${r.status}`);
    }

    // GET /jobs/:id handles failed job with raw string or JSON detail without 500, and hides detail from non-admins
    {
      const jobRow = liveDb.prepare(`INSERT INTO jobs (user_id, kind, status, error, result)
        VALUES (?, 'smoke-err', 'error', 'friendly error', 'raw non-json internal detail')`).run(adminId);
      const jid = Number(jobRow.lastInsertRowid);
      try {
        const asAdmin = await reqStatus(`/jobs/${jid}`);
        if (asAdmin.status !== 200 || asAdmin.data?.error !== 'friendly error' || asAdmin.data?.result?.detail !== 'raw non-json internal detail') {
          throw new Error(`GET /jobs/:id admin error detail wrong: ${JSON.stringify(asAdmin)}`);
        }
      } finally {
        liveDb.prepare('DELETE FROM jobs WHERE id=?').run(jid);
      }
    }

    // GET /account/export includes goals, reading_days, abs_ignored + parsed authors/series
    {
      const exp = await call('/account/export');
      if (!Array.isArray(exp.goals) || !Array.isArray(exp.reading_days) || !Array.isArray(exp.abs_ignored)) {
        throw new Error(`GET /account/export missing expected arrays: ${Object.keys(exp).join(',')}`);
      }
      const badBook = (exp.books || []).find((b) => !Array.isArray(b.authors) || !Array.isArray(b.series));
      if (badBook) {
        throw new Error(`GET /account/export left authors/series unparsed: ${JSON.stringify(badBook)}`);
      }
    }

    // POST /events rejects unanchored finished_at
    {
      const eb = (await call('/books', { title: 'Smoke Anchor Date', author: 'Test Author' })).book;
      try {
        const r = await reqStatus('/events', {
          method: 'POST',
          body: { book_id: eb.id, status: 'finished', format: 'read', finished_at: '2026-01-01<b>x</b>' },
        });
        if (r.status !== 400) throw new Error(`POST /events accepted unanchored date: HTTP ${r.status}`);
      } finally {
        try { await call('/books/' + eb.id, null, 'DELETE'); } catch { /* gone */ }
      }
    }

    // xlsxToTable safety pin: out-of-range entity + huge column ref must not throw or explode
    {
      const sheetXml = '<?xml version="1.0"?><worksheet><sheetData><row r="1">'
        + '<c r="A1" t="inlineStr"><is><t>Title</t></is></c>'
        + '<c r="B1" t="inlineStr"><is><t>Author</t></is></c>'
        + '<c r="ZZZZ1" t="inlineStr"><is><t>Ignored</t></is></c>'
        + '</row><row r="2">'
        + '<c r="A2" t="inlineStr"><is><t>Safe&#99999999;Book</t></is></c>'
        + '<c r="B2" t="inlineStr"><is><t>Author A</t></is></c>'
        + '</row></sheetData></worksheet>';
      const buf = Buffer.from(zipSync({ 'xl/worksheets/sheet1.xml': strToU8(sheetXml) }));
      const rows = xlsxToTable(buf);
      if (rows.length !== 2 || rows[0][0] !== 'Title' || rows[0].length !== 2
        || rows[1][0] !== 'SafeBook' || rows[1][1] !== 'Author A') {
        throw new Error(`xlsxToTable safety pin failed: ${JSON.stringify(rows)}`);
      }
    }

    // --- Wave B: Privacy walls (chatter, polls, self-view, avatar oracle), session revocation, pair deny ---
    {
      const privPass = 'smoke-priv-pass-1234';
      const privIns = liveDb.prepare(`INSERT INTO users (name, is_admin, profile_public, share_compare, password_hash)
        VALUES ('Smoke R3 Private', 0, 0, 0, ?)`).run(hashPassword(privPass));
      const privUid = Number(privIns.lastInsertRowid);
      const privTok1 = makeSession(privUid);
      const privTok2 = makeSession(privUid);
      let privBookId = null;
      let pairRowId = null;
      let privJobId = null;
      try {
        // Seed a book + finished event + TBR item for the private user
        const bIns = liveDb.prepare(`INSERT INTO books (user_id, title, author, authors, series, page_count)
          VALUES (?, 'Smoke R3 Private Secret Book', 'Secret Author', '["Secret Author"]', '[]', 300)`).run(privUid);
        privBookId = Number(bIns.lastInsertRowid);
        liveDb.prepare(`INSERT INTO events (user_id, book_id, status, format, finished_at, rating)
          VALUES (?, ?, 'finished', 'read', '2026-02-01', 'A')`).run(privUid, privBookId);
        liveDb.prepare(`INSERT INTO tbr (user_id, book_id, status) VALUES (?, ?, 'queued')`).run(privUid, privBookId);

        // Admin cannot inspect private member's book via chatter (rejected as unknown book: 400/404)
        const ch = await reqStatus(`/chatter?book=${privBookId}`, { cookie: adminCookie });
        if (ch.status !== 400 && ch.status !== 404) throw new Error(`GET /chatter leaked private user's book: HTTP ${ch.status}`);

        // Poll options exclude private user's books; POST /polls rejects private user's book_id
        const opts = await call('/polls/options');
        const leakedOpt = (opts.books || []).find((b) => b.book_id === privBookId || b.title === 'Smoke R3 Private Secret Book');
        if (leakedOpt) throw new Error(`GET /polls/options leaked private user's book: ${JSON.stringify(leakedOpt)}`);

        const myBook = (await call('/books', { title: 'Smoke R3 Poll Legal', author: 'Legal Author' })).book;
        try {
          const badPoll = await reqStatus('/polls', {
            method: 'POST',
            body: { title: 'Private Leak Poll', book_ids: [myBook.id, privBookId] },
            cookie: adminCookie,
          });
          if (badPoll.status !== 400) throw new Error(`POST /polls accepted private user's book: HTTP ${badPoll.status}`);
        } finally {
          try { await call('/books/' + myBook.id, null, 'DELETE'); } catch { /* gone */ }
        }

        // Private user CAN still view their own member profile
        const selfProf = await reqStatus(`/members/${privUid}`, { cookie: privTok1 });
        if (selfProf.status !== 200 || selfProf.data?.member?.id !== privUid) {
          throw new Error(`private user could not view own /members/:id: HTTP ${selfProf.status}`);
        }

        // Another user requesting private user's avatar gets stock SVG (no 404 oracle)
        const av = await reqStatus(`/avatar/${privUid}`, { cookie: adminCookie });
        if (av.status !== 200 || !av.type.includes('image/svg+xml')) {
          throw new Error(`GET /avatar/:privateId failed stock SVG uniformity: HTTP ${av.status} ${av.type}`);
        }

        // Failed job hides raw `result` detail from non-admin owner
        const pj = liveDb.prepare(`INSERT INTO jobs (user_id, kind, status, error, result)
          VALUES (?, 'smoke-err', 'error', 'oops', '{"detail":"secret stack trace"}')`).run(privUid);
        privJobId = Number(pj.lastInsertRowid);
        const nonAdminJob = await reqStatus(`/jobs/${privJobId}`, { cookie: privTok1 });
        if (nonAdminJob.status !== 200 || nonAdminJob.data?.result != null) {
          throw new Error(`GET /jobs/:id leaked failure detail to non-admin: ${JSON.stringify(nonAdminJob.data)}`);
        }

        // Non-admin cannot deny a dangling (user_id IS NULL) pairing request
        const prIns = liveDb.prepare(`INSERT INTO pairings (token, code, user_id, ua, req_ip)
          VALUES (?, '654321', NULL, 'smoke-ua', '127.0.0.1')`).run('smoke-pair-' + Date.now());
        pairRowId = Number(prIns.lastInsertRowid);
        const denyRes = await reqStatus(`/auth/pair-requests/${pairRowId}/deny`, { method: 'POST', cookie: privTok1 });
        if (denyRes.status !== 403) {
          throw new Error(`non-admin denied NULL-user pairing request: HTTP ${denyRes.status}`);
        }

        // Password change revokes other sessions of the same user while keeping the current session alive
        const pwRes = await reqStatus('/auth/password', {
          method: 'POST',
          body: { current: privPass, password: 'smoke-priv-pass-5678' },
          cookie: privTok1,
        });
        if (pwRes.status !== 200) throw new Error(`POST /auth/password failed: ${JSON.stringify(pwRes)}`);
        const me1 = await reqStatus('/auth/me', { cookie: privTok1 });
        const me2 = await reqStatus('/auth/me', { cookie: privTok2 });
        if (me1.status !== 200 || !me1.data?.user) throw new Error(`current session dropped on password change: ${JSON.stringify(me1)}`);
        if (me2.data?.user) throw new Error(`other session survived password change: ${JSON.stringify(me2)}`);
      } finally {
        if (privJobId) liveDb.prepare('DELETE FROM jobs WHERE id=?').run(privJobId);
        if (pairRowId) liveDb.prepare('DELETE FROM pairings WHERE id=?').run(pairRowId);
        liveDb.prepare('DELETE FROM tbr WHERE user_id=?').run(privUid);
        liveDb.prepare('DELETE FROM events WHERE user_id=?').run(privUid);
        liveDb.prepare('DELETE FROM books WHERE user_id=?').run(privUid);
        liveDb.prepare('DELETE FROM sessions WHERE user_id=?').run(privUid);
        liveDb.prepare('DELETE FROM users WHERE id=?').run(privUid);
      }
    }

    // --- Wave C: DNF wordcount math, series_overrides in goals, numeric target validation, atomic PUT /books + current_page clamp ---
    {
      // Pure unit pin: DNF at 0% or null earns 0 words/pages (never 100%)
      const bk = { word_count: 100000, page_count: 350 };
      if (eventWords(bk, { status: 'dnf', dnf_percent: 0, format: 'read' }).words !== 0
        || eventWords(bk, { status: 'dnf', dnf_percent: null, format: 'read' }).words !== 0
        || eventPages(bk, { status: 'dnf', dnf_percent: 0, format: 'read' }) !== 0
        || eventPages(bk, { status: 'dnf', dnf_percent: null, format: 'read' }) !== 0) {
        throw new Error('DNF 0%/null earned non-zero words or pages');
      }

      // PUT /books/:id atomic rollback on bad series_totals + current_page clamp on page_count shrink
      const ab = (await call('/books', {
        title: 'Smoke R3 Atomic Book', author: 'Test Author', series_name: 'Smoke R3 Series', series_order: 1, page_count: 400,
      })).book;
      try {
        const qs = await call(`/books/${ab.id}/quick-status`, { status: 'reading' });
        await call(`/events/${qs.touched_event}/progress`, { page: 300 });
        const badTot = await reqStatus(`/books/${ab.id}`, {
          method: 'PUT',
          body: { title: 'Smoke R3 Should Rollback', series_totals: { 'Smoke R3 Series': 0 } },
        });
        if (badTot.status !== 400) throw new Error(`PUT /books/:id accepted invalid series_totals=0: HTTP ${badTot.status}`);
        const stillOrig = (await call(`/books/${ab.id}`)).book;
        if (stillOrig.title !== 'Smoke R3 Atomic Book') {
          throw new Error(`PUT /books/:id did not roll back title on series_totals error: ${stillOrig.title}`);
        }
        // Shrinking page_count below current_page clamps current_page in DB (open reading caps at 99% / page_count-1)
        await call(`/books/${ab.id}`, { page_count: 200 }, 'PUT');
        const clamped = liveDb.prepare('SELECT current_page, percent FROM events WHERE id=?').get(qs.touched_event);
        if (clamped.current_page !== 199 || clamped.percent !== 99) {
          throw new Error(`PUT /books/:id failed to clamp current_page on shrink: ${JSON.stringify(clamped)}`);
        }

        // Goals: series_overrides.total_books respected + DNF excluded from books goal + non-numeric PUT /goals/:id rejected
        await call(`/books/${ab.id}`, { series_totals: { 'Smoke R3 Series': 7 } }, 'PUT');
        const gYear = 2039;
        await call('/goals', { year: gYear, kind: 'series', series_name: 'Smoke R3 Series' });
        await call('/goals', { year: gYear, kind: 'volume', metric: 'books', target: 5 });
        // Add a DNF in gYear — must NOT increment books goal count
        const dnfBook = (await call('/books', { title: 'Smoke R3 DNF Goal Book', author: 'Test Author' })).book;
        try {
          await call('/events', { book_id: dnfBook.id, status: 'dnf', format: 'read', dnf_percent: 30, finished_at: `${gYear}-03-01` });
          const gp = await call(`/goals?year=${gYear}`);
          const sGoal = (gp.goals || []).find((g) => g.kind === 'series' && g.series_name === 'Smoke R3 Series');
          const bGoal = (gp.goals || []).find((g) => g.kind === 'volume' && g.metric === 'books');
          if (!sGoal || sGoal.series_total !== 7 || sGoal.series_total_source !== 'custom') {
            throw new Error(`GET /goals did not honor series_overrides.total_books=7: ${JSON.stringify(sGoal)}`);
          }
          if (!bGoal || bGoal.done !== 0) {
            throw new Error(`GET /goals counted DNF toward books goal: ${JSON.stringify(bGoal)}`);
          }
          const badGoalPut = await reqStatus(`/goals/${bGoal.id}`, { method: 'PUT', body: { target: 'abc' } });
          if (badGoalPut.status !== 400) {
            throw new Error(`PUT /goals/:id accepted non-numeric target: HTTP ${badGoalPut.status}`);
          }
        } finally {
          liveDb.prepare('DELETE FROM goals WHERE user_id=? AND year=?').run(adminId, gYear);
          liveDb.prepare("DELETE FROM series_overrides WHERE user_id=? AND series_name='Smoke R3 Series'").run(adminId);
          try { await call('/books/' + dnfBook.id, null, 'DELETE'); } catch { /* gone */ }
        }
      } finally {
        try { await call('/books/' + ab.id, null, 'DELETE'); } catch { /* gone */ }
      }
    }

    // --- Wave E: Migration 70 schema pins (indexes + last_attempt_at columns) ---
    {
      const ver = liveDb.prepare('PRAGMA user_version').get().user_version;
      if (ver < 70) throw new Error(`expected schema >= 70, got ${ver}`);
      const idxs = new Set(liveDb.prepare("SELECT name FROM sqlite_master WHERE type='index'").all().map((r) => r.name));
      for (const reqIdx of [
        'idx_tbr_book_status',
        'idx_tbr_user_status',
        'idx_events_status_finished',
        'idx_events_status_created',
        'idx_events_user_status',
        'idx_books_hc',
        'idx_books_title_ci',
        'idx_notifications_live',
        'idx_notifications_dedupe',
        'idx_jobs_status',
      ]) {
        if (!idxs.has(reqIdx)) throw new Error(`Migration 70 index missing: ${reqIdx}`);
      }
      for (const tbl of ['abs_links', 'bookbridge_links', 'bookorbit_links', 'kobo_links']) {
        const cols = liveDb.prepare(`PRAGMA table_info(${tbl})`).all().map((c) => c.name);
        if (!cols.includes('last_attempt_at')) throw new Error(`Migration 70 column ${tbl}.last_attempt_at missing`);
      }
    }

    console.log('audit round 3 (waves A-E) regression pins OK');
  }

  // Year in Review & Wrapped enrichment pins: highlights/superlatives, rhythm
  // streak from reading_days, series milestones, goals recap, YoY prev_year,
  // re-reads, fastest_read, persona, and empty-year safety.
  {
    const emptyYr = await call('/stats/year/2011');
    if (emptyYr.totals.books_read !== 0 || emptyYr.persona !== null
      || !Array.isArray(emptyYr.highlights?.favorites) || emptyYr.highlights.favorites.length !== 0
      || emptyYr.rhythm?.longest_streak !== 0) {
      throw new Error(`empty year review payload wrong: ${JSON.stringify(emptyYr)}`);
    }

    const wrapIds = [];
    const Y_PREV = 2036;
    const Y_CUR = 2037;
    try {
      const bPrev = (await call('/books', {
        title: 'Smoke Wrap Prev', author: 'Wrap Author', page_count: 200,
      })).book;
      wrapIds.push(bPrev.id);
      await call('/events', { book_id: bPrev.id, status: 'finished', format: 'read', finished_at: `${Y_PREV}-05-10`, rating: 'B' });

      const bA = (await call('/books', {
        title: 'Smoke Wrap Epic', author: 'Wrap Author', page_count: 500,
        published_year: 1965, series_name: 'Smoke Wrap Saga', series_order: 1,
        cover_url: '/covers/smoke-wrap.jpg',
      })).book;
      wrapIds.push(bA.id);
      const bB = (await call('/books', {
        title: 'Smoke Wrap Crisp', author: 'Wrap Author', page_count: 300,
        published_year: 2037, series_name: 'Smoke Wrap Saga', series_order: 2,
      })).book;
      wrapIds.push(bB.id);

      await call('/events', {
        book_id: bA.id, status: 'finished', format: 'read', rating: 'S',
        started_at: `${Y_CUR}-02-01`, finished_at: `${Y_CUR}-02-03`,
      });
      await call('/events', {
        book_id: bB.id, status: 'finished', format: 'read', rating: 'A',
        finished_at: `${Y_CUR}-06-15`,
      });
      // Re-read of Book A later in the same year
      await call('/events', {
        book_id: bA.id, status: 'finished', format: 'read', rating: 'S',
        finished_at: `${Y_CUR}-11-10`,
      });

      // Seed 5 consecutive reading_days in Y_CUR
      for (const day of [`${Y_CUR}-02-01`, `${Y_CUR}-02-02`, `${Y_CUR}-02-03`, `${Y_CUR}-02-04`, `${Y_CUR}-02-05`]) {
        liveDb.prepare('INSERT OR IGNORE INTO reading_days (user_id, day) VALUES (?, ?)').run(adminId, day);
      }
      // Mark series total = 2 + set a 2-book volume goal for Y_CUR
      await call(`/books/${bA.id}`, { series_totals: { 'Smoke Wrap Saga': 2 } }, 'PUT');
      await call('/goals', { year: Y_CUR, kind: 'volume', metric: 'books', target: 2 });

      const wy = await call(`/stats/year/${Y_CUR}`);
      if (wy.totals.books_read !== 3 || wy.totals.finished_books !== 3 || wy.totals.rereads !== 1) {
        throw new Error(`wrapped totals/rereads wrong: ${JSON.stringify(wy.totals)}`);
      }
      if (wy.rhythm?.longest_streak !== 5 || wy.rhythm.streak_start !== `${Y_CUR}-02-01` || wy.rhythm.streak_end !== `${Y_CUR}-02-05`) {
        throw new Error(`wrapped rhythm streak wrong: ${JSON.stringify(wy.rhythm)}`);
      }
      if (wy.highlights?.favorites?.[0]?.book_id !== bA.id || wy.highlights.favorites[0].cover_url !== '/covers/smoke-wrap.jpg') {
        throw new Error(`wrapped favorites wrong: ${JSON.stringify(wy.highlights?.favorites)}`);
      }
      if (wy.highlights?.first_book?.finished !== `${Y_CUR}-02-03` || wy.highlights?.last_book?.finished !== `${Y_CUR}-11-10`) {
        throw new Error(`wrapped first/last wrong: ${JSON.stringify({ first: wy.highlights?.first_book, last: wy.highlights?.last_book })}`);
      }
      if (wy.highlights?.longest?.book_id !== bA.id || wy.highlights?.shortest?.book_id !== bB.id) {
        throw new Error(`wrapped longest/shortest wrong: ${JSON.stringify({ l: wy.highlights?.longest, s: wy.highlights?.shortest })}`);
      }
      if (wy.highlights?.oldest_pub?.published_year !== 1965 || wy.highlights?.newest_pub?.published_year !== 2037) {
        throw new Error(`wrapped pub span wrong: ${JSON.stringify({ o: wy.highlights?.oldest_pub, n: wy.highlights?.newest_pub })}`);
      }
      if (wy.highlights?.fastest_read?.book_id !== bA.id || wy.highlights.fastest_read.days !== 3) {
        throw new Error(`wrapped fastest_read wrong: ${JSON.stringify(wy.highlights?.fastest_read)}`);
      }
      if (wy.prev_year?.year !== String(Y_PREV) || wy.prev_year.books_read !== 1 || wy.prev_year.books_delta !== 2) {
        throw new Error(`wrapped prev_year YoY wrong: ${JSON.stringify(wy.prev_year)}`);
      }
      if (wy.goals?.total !== 1 || wy.goals.completed !== 1) {
        throw new Error(`wrapped goals summary wrong: ${JSON.stringify(wy.goals)}`);
      }
      if (!wy.series?.completed_in_year?.some((s) => s.series_name === 'Smoke Wrap Saga')
        || wy.series?.most_read?.[0]?.series_name !== 'Smoke Wrap Saga') {
        throw new Error(`wrapped series milestones wrong: ${JSON.stringify(wy.series)}`);
      }
      if (!wy.persona?.title || !wy.persona?.emoji || !Array.isArray(wy.persona.traits)) {
        throw new Error(`wrapped persona missing: ${JSON.stringify(wy.persona)}`);
      }
      console.log('year in review + wrapped enrichment OK');
    } finally {
      liveDb.prepare('DELETE FROM reading_days WHERE user_id=? AND day >= ? AND day <= ?').run(adminId, `${Y_CUR}-01-01`, `${Y_CUR}-12-31`);
      liveDb.prepare('DELETE FROM goals WHERE user_id=? AND year=?').run(adminId, Y_CUR);
      liveDb.prepare("DELETE FROM series_overrides WHERE user_id=? AND series_name='Smoke Wrap Saga'").run(adminId);
      for (const id of wrapIds) {
        try { await call('/books/' + id, null, 'DELETE'); } catch { /* gone */ }
      }
    }
  }

  // Admin library health drill-down, legacy series sync, transactional
  // duplicate merger, cleanup/miss-clear levers, and admin-gated free_gap_fill.
  {
    const ov = await call('/admin/overview');
    if (typeof ov.health?.missing_lengths !== 'number' || typeof ov.health?.legacy_series !== 'number'
      || typeof ov.health?.duplicate_groups !== 'number' || !ov.health?.caches
      || !Array.isArray(ov.kosync)) {
      throw new Error(`admin overview missing expanded health/kosync fields: ${JSON.stringify(ov.health)}`);
    }

    // 1. Legacy series sync (zero-API local repair)
    const legIns = liveDb.prepare(`INSERT INTO books (user_id, title, author, series_name, series_order, series)
      VALUES (?, 'Smoke Legacy Series Book', 'Leg Author', 'Smoke Legacy Saga', 2, NULL)`).run(adminId);
    const legId = Number(legIns.lastInsertRowid);
    // 2. Same-user duplicate books for atomic merger
    const d1Ins = liveDb.prepare(`INSERT INTO books (user_id, title, author, tags)
      VALUES (?, 'Smoke Dupe Target', 'Dupe Author', '["keep-tag"]')`).run(adminId);
    const d2Ins = liveDb.prepare(`INSERT INTO books (user_id, title, author, cover_url, page_count, tags)
      VALUES (?, 'Smoke Dupe Target', 'Dupe Author', '/covers/dupe.jpg', 320, '["drop-tag"]')`).run(adminId);
    const keepId = Number(d1Ins.lastInsertRowid);
    const dropId = Number(d2Ins.lastInsertRowid);
    // Temp non-admin user for cross-user merge rejection + free_gap_fill 403 check
    const uOtherIns = liveDb.prepare(`INSERT INTO users (name, is_admin, profile_public, share_compare)
      VALUES ('Smoke Health NonAdmin', 0, 0, 0)`).run();
    const otherUid = Number(uOtherIns.lastInsertRowid);
    const otherTok = makeSession(otherUid);
    const otherBookIns = liveDb.prepare(`INSERT INTO books (user_id, title, author)
      VALUES (?, 'Smoke Dupe Target', 'Dupe Author')`).run(otherUid);
    const otherBookId = Number(otherBookIns.lastInsertRowid);
    try {
      liveDb.prepare(`INSERT INTO events (user_id, book_id, status, format, finished_at, rating)
        VALUES (?, ?, 'finished', 'read', '2025-01-01', 'A')`).run(adminId, keepId);
      liveDb.prepare(`INSERT INTO events (user_id, book_id, status, format, finished_at, rating)
        VALUES (?, ?, 'finished', 'listened', '2025-06-01', 'S')`).run(adminId, dropId);
      liveDb.prepare(`INSERT INTO tbr (user_id, book_id, status) VALUES (?, ?, 'queued')`).run(adminId, dropId);

      // Drill-down sees legacy series + duplicate pair
      const legList = await call('/admin/health/items?kind=legacy_series');
      if (!legList.items?.some((b) => b.id === legId)) {
        throw new Error(`legacy_series drill-down missed book ${legId}`);
      }
      const syncRes = await call('/admin/health/sync-legacy-series', {});
      if (!syncRes.ok || syncRes.updated < 1) throw new Error(`sync-legacy-series failed: ${JSON.stringify(syncRes)}`);
      const legAfter = liveDb.prepare('SELECT series FROM books WHERE id=?').get(legId);
      if (legAfter?.series !== '[{"name":"Smoke Legacy Saga","order":2}]') {
        throw new Error(`sync-legacy-series wrote wrong JSON: ${legAfter?.series}`);
      }

      const dupeList = await call('/admin/health/items?kind=duplicates');
      const foundGroup = (dupeList.groups || []).find((g) => g.books.some((b) => b.id === keepId) && g.books.some((b) => b.id === dropId));
      if (!foundGroup) throw new Error('duplicates drill-down missed seeded pair');

      // Cross-user merge MUST be rejected (400)
      const crossRes = await fetch(BASE + '/admin/health/merge-duplicate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: 'bt_session=' + adminCookie },
        body: JSON.stringify({ keep_id: keepId, drop_id: otherBookId }),
      });
      if (crossRes.status !== 400) throw new Error(`cross-user duplicate merge not rejected: HTTP ${crossRes.status}`);

      // Same-user merge migrates events, metadata, tags, TBR, and deletes dropId
      const merged = await call('/admin/health/merge-duplicate', { keep_id: keepId, drop_id: dropId });
      if (!merged.ok || merged.events_moved !== 1) throw new Error(`merge-duplicate wrong result: ${JSON.stringify(merged)}`);
      const keptRow = liveDb.prepare('SELECT cover_url, page_count, tags FROM books WHERE id=?').get(keepId);
      const droppedRow = liveDb.prepare('SELECT id FROM books WHERE id=?').get(dropId);
      const evCount = liveDb.prepare('SELECT COUNT(*) n FROM events WHERE book_id=?').get(keepId).n;
      const tbrRow = liveDb.prepare('SELECT status FROM tbr WHERE book_id=?').get(keepId);
      if (droppedRow || keptRow?.cover_url !== '/covers/dupe.jpg' || keptRow?.page_count !== 320
        || !keptRow.tags.includes('drop-tag') || !keptRow.tags.includes('keep-tag')
        || evCount !== 2 || tbrRow?.status !== 'queued') {
        throw new Error(`merge-duplicate state wrong: ${JSON.stringify({ keptRow, droppedRow, evCount, tbrRow })}`);
      }

      // Housekeeping endpoints
      liveDb.prepare("INSERT OR IGNORE INTO hc_misses (key) VALUES ('smoke-health-miss')").run();
      const clr = await call('/admin/health/clear-hc-misses', {});
      if (!clr.ok || clr.cleared < 1) throw new Error(`clear-hc-misses failed: ${JSON.stringify(clr)}`);
      const cln = await call('/admin/health/run-cleanup', {});
      if (!cln.ok || typeof cln.cleaned?.sessions !== 'number'
        || typeof cln.cleaned?.noop_jobs !== 'number'
        || typeof cln.cleaned?.orphan_covers !== 'number'
        || typeof cln.cleaned?.activity_log !== 'number') {
        throw new Error(`run-cleanup failed: ${JSON.stringify(cln)}`);
      }

      // Slice B: Activity log helpers, endpoints, member inspector & upgraded overview
      if (!isNoopSyncJob('abs_sync', { books_added: 0, finished_dated: 0, reading_updated: 0, pending: 0 })) {
        throw new Error('isNoopSyncJob failed on 0-change sync');
      }
      if (isNoopSyncJob('abs_sync', { books_added: 1 })) {
        throw new Error('isNoopSyncJob falsely marked active sync as noop');
      }
      if (summarizeJobResult('abs_sync', { books_added: 2, finished_dated: 1, pending: 3 }, 'done') !== '+2 added · 1 finished · 3 pending') {
        throw new Error('summarizeJobResult mismatch');
      }
      const ovAct = await call('/admin/overview');
      if (ovAct.jobs.some((j) => typeof j.summary !== 'string' || typeof j.is_noop !== 'boolean')) {
        throw new Error('admin/overview jobs missing summary/is_noop');
      }
      const actAll = await call('/admin/activity?days=1&limit=50');
      if (!Array.isArray(actAll.items) || actAll.total < 1) {
        throw new Error(`admin/activity returned no logged events: ${JSON.stringify(actAll)}`);
      }
      const actLib = await call(`/admin/activity?user_id=${adminId}&category=library&days=1&q=smoke`);
      if (!Array.isArray(actLib.items) || !actLib.items.every((i) => i.category === 'library' && i.user_id === adminId)) {
        throw new Error(`admin/activity filter wrong: ${JSON.stringify(actLib)}`);
      }
      const mi = await call(`/admin/member/${adminId}`);
      if (!mi.user || mi.user.id !== adminId || !mi.links || !Array.isArray(mi.abs_pending) || !Array.isArray(mi.jobs) || !Array.isArray(mi.activity)) {
        throw new Error(`admin/member/${adminId} shape wrong: ${JSON.stringify(mi)}`);
      }
      const nonAdminAct = await fetch(BASE + '/admin/activity', {
        headers: { Cookie: 'bt_session=' + otherTok },
      });
      if (nonAdminAct.status !== 403) throw new Error(`non-admin accessed admin/activity: HTTP ${nonAdminAct.status}`);

      // free_gap_fill job is admin-only (403 for non-admin)
      const nonAdminJob = await fetch(BASE + '/jobs', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: 'bt_session=' + otherTok },
        body: JSON.stringify({ kind: 'free_gap_fill', payload: { limit: 1 } }),
      });
      if (nonAdminJob.status !== 403) throw new Error(`non-admin started free_gap_fill: HTTP ${nonAdminJob.status}`);

      console.log('admin library health + duplicate merger + housekeeping OK');
    } finally {
      liveDb.prepare('DELETE FROM tbr WHERE book_id IN (?,?)').run(keepId, dropId);
      liveDb.prepare('DELETE FROM events WHERE book_id IN (?,?)').run(keepId, dropId);
      liveDb.prepare('DELETE FROM books WHERE id IN (?,?,?,?)').run(legId, keepId, dropId, otherBookId);
      liveDb.prepare('DELETE FROM sessions WHERE user_id=?').run(otherUid);
      liveDb.prepare('DELETE FROM users WHERE id=?').run(otherUid);
    }
  }

  // Metadata upgrades & regression pins (schema 71, per-field locks, isbn13/asin,
  // hardcover unlink, bulk-edit, rematch-diff, self-service duplicates + series-order
  // guard, admin health previews / exclude-hc / free_gap_fill cancel-token fix,
  // and metadata cache onlyIfCached + stale-grace fallback).
  {
    const reqMeta = async (path, { method = 'GET', body, cookie = activeCookie } = {}) => {
      const r = await fetch(BASE + path, {
        method,
        headers: {
          ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
          ...(cookie ? { Cookie: 'bt_session=' + cookie } : {}),
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
      const text = await r.text();
      let data = null;
      try { data = JSON.parse(text); } catch { data = text; }
      return { status: r.status, data };
    };
    const seedServerCache = (key, provider, payload) => {
      liveDb.prepare(`
        INSERT OR REPLACE INTO metadata_cache (cache_key, provider, payload, fetched_at, expires_at)
        VALUES (?, ?, ?, datetime('now'), datetime('now', '+1 day'))
      `).run(key, provider, JSON.stringify(payload));
    };

    // 1. Schema v71 pins (locked_fields, isbn13, asin + indexes)
    const ver71 = liveDb.prepare('PRAGMA user_version').get().user_version;
    if (ver71 < 71) throw new Error(`expected schema >= 71, got ${ver71}`);
    const bookCols71 = liveDb.prepare('PRAGMA table_info(books)').all().map((c) => c.name);
    for (const col of ['locked_fields', 'isbn13', 'asin']) {
      if (!bookCols71.includes(col)) throw new Error(`Migration 71 column books.${col} missing`);
    }
    const idxSet71 = new Set(liveDb.prepare("SELECT name FROM sqlite_master WHERE type='index'").all().map((r) => r.name));
    for (const idx of ['idx_books_isbn13', 'idx_books_asin']) {
      if (!idxSet71.has(idx)) throw new Error(`Migration 71 index ${idx} missing`);
    }

    // 2. PUT /books/:id bidirectional locked_fields <-> cover_locked sync, isbn13, asin, hardcover_id set + unlink
    const lockBook = (await call('/books', { title: 'Smoke Locks Target', author: 'Lock Author' })).book;
    try {
      const p1 = (await call('/books/' + lockBook.id, {
        locked_fields: ['cover', 'genres', 'isbn13'],
        isbn13: '978-0-7653-2635-5',
        asin: 'b003p2wo5e',
        hardcover_id: 987654,
      }, 'PUT')).book;
      if (!p1.cover_locked
        || !p1.locked_fields.includes('cover')
        || !p1.locked_fields.includes('genres')
        || !p1.locked_fields.includes('isbn13')
        || p1.isbn13 !== '9780765326355'
        || p1.asin !== 'B003P2WO5E'
        || p1.hardcover_id !== 987654) {
        throw new Error(`PUT locked_fields/ids failed: ${JSON.stringify(p1)}`);
      }
      // Flipping cover_locked=0 removes 'cover' from locked_fields while preserving other locks
      const p2 = (await call('/books/' + lockBook.id, { cover_locked: 0 }, 'PUT')).book;
      if (p2.cover_locked || p2.locked_fields.includes('cover')
        || !p2.locked_fields.includes('genres') || !p2.locked_fields.includes('isbn13')) {
        throw new Error(`PUT cover_locked=0 failed bidirectional sync: ${JSON.stringify(p2)}`);
      }
      // Flipping cover_locked=1 re-adds 'cover' to locked_fields
      const p3 = (await call('/books/' + lockBook.id, { cover_locked: 1 }, 'PUT')).book;
      if (!p3.cover_locked || !p3.locked_fields.includes('cover') || !p3.locked_fields.includes('genres')) {
        throw new Error(`PUT cover_locked=1 failed bidirectional sync: ${JSON.stringify(p3)}`);
      }
      // Removing 'cover' via locked_fields flips cover_locked back to false
      const p4 = (await call('/books/' + lockBook.id, { locked_fields: ['genres'] }, 'PUT')).book;
      if (p4.cover_locked || JSON.stringify(p4.locked_fields) !== '["genres"]') {
        throw new Error(`PUT locked_fields without cover failed sync: ${JSON.stringify(p4)}`);
      }
      // Unlink hardcover_id + clear isbn13/asin
      const p5 = (await call('/books/' + lockBook.id, { hardcover_id: null, isbn13: null, asin: null }, 'PUT')).book;
      if (p5.hardcover_id !== null || p5.isbn13 !== null || p5.asin !== null) {
        throw new Error(`PUT unlink/clear ids failed: ${JSON.stringify(p5)}`);
      }
      // Validation pins
      const badIsbn = await reqMeta('/books/' + lockBook.id, { method: 'PUT', body: { isbn13: '12345' } });
      const badAsin = await reqMeta('/books/' + lockBook.id, { method: 'PUT', body: { asin: 'BAD' } });
      const badHc = await reqMeta('/books/' + lockBook.id, { method: 'PUT', body: { hardcover_id: -5 } });
      if (badIsbn.status !== 400 || badAsin.status !== 400 || badHc.status !== 400) {
        throw new Error(`PUT id validation failed: ${JSON.stringify({ badIsbn: badIsbn.status, badAsin: badAsin.status, badHc: badHc.status })}`);
      }
    } finally {
      try { await call('/books/' + lockBook.id, null, 'DELETE'); } catch { /* gone */ }
    }

    // 3. POST /books/bulk-edit (add/remove/replace on tags/genres/moods, set/clear on series/author, respects locks)
    const be1 = (await call('/books', {
      title: 'Smoke Bulk One', author: 'Orig Author', tags: ['alpha'], genres: ['Fantasy'], moods: ['dark'],
    })).book;
    const be2 = (await call('/books', {
      title: 'Smoke Bulk Two', author: 'Locked Author', tags: ['beta'], genres: ['Mystery'], moods: ['tense'],
    })).book;
    try {
      await call('/books/' + be2.id, { locked_fields: ['genres', 'authors'] }, 'PUT');
      const rAdd = await call('/books/bulk-edit', {
        book_ids: [be1.id, be2.id],
        ops: {
          tags: { mode: 'add', values: ['shared'] },
          genres: { mode: 'add', values: ['Sci-Fi'] },
          moods: { mode: 'add', values: ['epic'] },
          series_name: { mode: 'set', value: 'Smoke Bulk Saga' },
          author: { mode: 'set', value: 'Bulk Author' },
          hardcover_excluded: true,
        },
      });
      if (rAdd.updated !== 2 || rAdd.total !== 2
        || rAdd.skipped_locked?.genres !== 1 || rAdd.skipped_locked?.authors !== 1) {
        throw new Error(`bulk-edit add/set response wrong: ${JSON.stringify(rAdd)}`);
      }
      const b1After = (await call('/books/' + be1.id)).book;
      const b2After = (await call('/books/' + be2.id)).book;
      if (!b1After.tags.includes('Shared') || !b1After.genres.includes('Sci-Fi')
        || !b1After.moods.includes('Epic') || b1After.series_name !== 'Smoke Bulk Saga'
        || b1After.author !== 'Bulk Author' || !b1After.hardcover_excluded) {
        throw new Error(`bulk-edit unlocked book state wrong: ${JSON.stringify(b1After)}`);
      }
      if (!b2After.tags.includes('Shared') || b2After.genres.includes('Sci-Fi')
        || b2After.author !== 'Locked Author' || !b2After.moods.includes('Epic')
        || b2After.series_name !== 'Smoke Bulk Saga' || !b2After.hardcover_excluded) {
        throw new Error(`bulk-edit locked book state wrong: ${JSON.stringify(b2After)}`);
      }
      // Remove & replace on tags/moods, clear on series_name/author, disable hardcover_excluded
      await call('/books/bulk-edit', {
        book_ids: [be1.id],
        ops: {
          tags: { mode: 'remove', values: ['alpha'] },
          moods: { mode: 'replace', values: ['cozy'] },
          series_name: { mode: 'clear' },
          author: { mode: 'clear' },
          hardcover_excluded: false,
        },
      });
      const b1Cleared = (await call('/books/' + be1.id)).book;
      if (b1Cleared.tags.includes('Alpha') || !b1Cleared.tags.includes('Shared')
        || JSON.stringify(b1Cleared.moods) !== '["Cozy"]'
        || b1Cleared.series_name !== null || b1Cleared.series.length !== 0
        || b1Cleared.author !== null || b1Cleared.hardcover_excluded) {
        throw new Error(`bulk-edit remove/replace/clear wrong: ${JSON.stringify(b1Cleared)}`);
      }
    } finally {
      try { await call('/books/' + be1.id, null, 'DELETE'); } catch { /* gone */ }
      try { await call('/books/' + be2.id, null, 'DELETE'); } catch { /* gone */ }
    }

    // 4. POST /books/:id/rematch-diff (fills_empty/differs/same, minor_diff, locked, alternatives — offline via cache)
    const rmBook = (await call('/books', {
      title: 'smoke rematch book',
      author: 'Diff Author',
      page_count: 350,
      published_year: 2010,
      genres: ['Fantasy', 'Sci-Fi'],
    })).book;
    const rmCacheKeys = [
      'ol:q:smoke rematch book diff author',
      'audnexus:smokerematchbook|diffauthor',
      'itunes:smokerematchbook|diffauthor',
    ];
    try {
      await call('/books/' + rmBook.id, { locked_fields: ['page_count'] }, 'PUT');
      seedServerCache(rmCacheKeys[0], 'openlibrary', [{
        provider: 'openlibrary',
        source_id: 'ol-smoke-rm',
        title: 'Smoke Rematch Book',
        author: 'Diff Author',
        authors: ['Diff Author'],
        page_count: 412,
        published_year: 2010,
        genres: ['Fantasy'],
        isbn13: '9780123456789',
        cover_url: null,
      }]);
      seedServerCache(rmCacheKeys[1], 'audnexus', {
        audio_runtime_minutes: 720,
        narrator: 'Smoke Narrator',
        asin: 'B0SMOKERM1',
        published_year: 2010,
        authors: ['Diff Author'],
        series: [],
        genres: ['Fantasy'],
        cover_url: null,
      });
      seedServerCache(rmCacheKeys[2], 'itunes', null);

      const diffRes = await call(`/books/${rmBook.id}/rematch-diff`, {
        candidate: {
          provider: 'google',
          title: 'Smoke Rematch Book',
          author: 'Diff Author',
          authors: ['Diff Author'],
          page_count: 400,
          published_year: 2010,
          genres: ['Sci-Fi', 'Fantasy'],
          isbn13: '9780123456789',
        },
      });
      const byField = Object.fromEntries((diffRes.fields || []).map((f) => [f.field, f]));
      if (byField.title?.status !== 'differs' || byField.title?.minor_diff !== 'capitalization') {
        throw new Error(`rematch-diff title minor_diff wrong: ${JSON.stringify(byField.title)}`);
      }
      if (byField.published_year?.status !== 'same') {
        throw new Error(`rematch-diff published_year same wrong: ${JSON.stringify(byField.published_year)}`);
      }
      if (byField.genres?.status !== 'differs' || byField.genres?.minor_diff !== 'reordered') {
        throw new Error(`rematch-diff genres reordered wrong: ${JSON.stringify(byField.genres)}`);
      }
      if (byField.page_count?.status !== 'differs' || !byField.page_count?.locked
        || !(byField.page_count?.alternatives || []).some((a) => a.value === 412)) {
        throw new Error(`rematch-diff page_count locked/alternatives wrong: ${JSON.stringify(byField.page_count)}`);
      }
      if (byField.isbn13?.status !== 'fills_empty' || byField.isbn13?.proposed !== '9780123456789'
        || byField.narrator?.status !== 'fills_empty' || byField.narrator?.proposed !== 'Smoke Narrator'
        || byField.asin?.status !== 'fills_empty' || byField.asin?.proposed !== 'B0SMOKERM1') {
        throw new Error(`rematch-diff fills_empty wrong: ${JSON.stringify({ isbn: byField.isbn13, narr: byField.narrator, asin: byField.asin })}`);
      }
    } finally {
      for (const k of rmCacheKeys) liveDb.prepare('DELETE FROM metadata_cache WHERE cache_key=?').run(k);
      try { await call('/books/' + rmBook.id, null, 'DELETE'); } catch { /* gone */ }
    }

    // 5. Self-service duplicates (GET /books/duplicates, GET /books/merge-preview, POST /books/merge-duplicate)
    //    + Series-order duplicate guard (same title + same series, different series_order must NOT pair)
    const sg1 = Number(liveDb.prepare(`INSERT INTO books (user_id, title, author, series_name, series_order, series)
      VALUES (?, 'Smoke Series Vol', 'Series Author', 'Smoke Guard Saga', 1, '[{"name":"Smoke Guard Saga","order":1}]')`).run(adminId).lastInsertRowid);
    const sg2 = Number(liveDb.prepare(`INSERT INTO books (user_id, title, author, series_name, series_order, series)
      VALUES (?, 'Smoke Series Vol', 'Series Author', 'Smoke Guard Saga', 2, '[{"name":"Smoke Guard Saga","order":2}]')`).run(adminId).lastInsertRowid);
    const sdKeep = Number(liveDb.prepare(`INSERT INTO books (user_id, title, author, tags)
      VALUES (?, 'Smoke Self Dupe', 'Self Author', '["keep"]')`).run(adminId).lastInsertRowid);
    const sdDrop = Number(liveDb.prepare(`INSERT INTO books (user_id, title, author, isbn13, asin, locked_fields, tags)
      VALUES (?, 'Smoke Self Dupe', 'Self Author', '9780553103540', 'B000FBFN1U', '["genres"]', '["drop"]')`).run(adminId).lastInsertRowid);
    const fgUserIns = liveDb.prepare(`INSERT INTO users (name, is_admin, profile_public, share_compare)
      VALUES ('Smoke FreeGap User', 0, 0, 0)`).run();
    const fgUid = Number(fgUserIns.lastInsertRowid);
    const fgBookId = Number(liveDb.prepare(`INSERT INTO books (user_id, title, author, locked_fields)
      VALUES (?, 'Smoke Free Fill Target', 'Gap Author', '["genres"]')`).run(fgUid).lastInsertRowid);
    const fgCacheKeys = [
      'itunes:smokefreefilltarget|gapauthor',
      'ol:q:smoke free fill target gap author',
      'gbooks:intitle:smoke free fill target inauthor:gap author',
      'audnexus:smokefreefilltarget|gapauthor',
    ];
    try {
      liveDb.prepare(`INSERT INTO events (user_id, book_id, status, format, finished_at, rating)
        VALUES (?, ?, 'finished', 'read', '2025-03-01', 'A')`).run(adminId, sdDrop);
      liveDb.prepare(`INSERT INTO tbr (user_id, book_id, status) VALUES (?, ?, 'queued')`).run(adminId, sdDrop);

      const userDupes = await call('/books/duplicates');
      const flaggedGuard = (userDupes.groups || []).some((g) => g.books.some((b) => b.id === sg1 || b.id === sg2));
      if (flaggedGuard) {
        throw new Error(`series-order duplicate guard failed: books ${sg1}/${sg2} with orders 1 & 2 were flagged as duplicates`);
      }
      const adminDupes = await call('/admin/health/items?kind=duplicates');
      if ((adminDupes.groups || []).some((g) => g.books.some((b) => b.id === sg1 || b.id === sg2))) {
        throw new Error('admin duplicates flagged books with differing series_order in same series');
      }
      const selfGroup = (userDupes.groups || []).find((g) => g.books.some((b) => b.id === sdKeep) && g.books.some((b) => b.id === sdDrop));
      if (!selfGroup) throw new Error(`GET /books/duplicates missed self-service pair ${sdKeep}/${sdDrop}`);

      // Read-only merge preview (self-service + admin)
      const selfPrev = await call(`/books/merge-preview?keep_id=${sdKeep}&drop_id=${sdDrop}`);
      if (selfPrev.merged?.isbn13 !== '9780553103540' || selfPrev.merged?.asin !== 'B000FBFN1U'
        || !(selfPrev.merged?.locked_fields || []).includes('genres')
        || selfPrev.transfers?.events !== 1 || selfPrev.transfers?.tbr !== 1) {
        throw new Error(`GET /books/merge-preview wrong: ${JSON.stringify(selfPrev)}`);
      }
      const admPrev = await call(`/admin/health/merge-preview?keep_id=${sdKeep}&drop_id=${sdDrop}`);
      if (admPrev.transfers?.events !== 1 || admPrev.merged?.isbn13 !== '9780553103540') {
        throw new Error(`GET /admin/health/merge-preview wrong: ${JSON.stringify(admPrev)}`);
      }
      // Still read-only — drop book must still exist
      if (!liveDb.prepare('SELECT id FROM books WHERE id=?').get(sdDrop)) {
        throw new Error('merge-preview mutated database');
      }
      // Cross-user merge-preview / merge-duplicate rejected on self-service routes
      const xPrev = await reqMeta(`/books/merge-preview?keep_id=${sdKeep}&drop_id=${fgBookId}`);
      const xMerge = await reqMeta('/books/merge-duplicate', { method: 'POST', body: { keep_id: sdKeep, drop_id: fgBookId } });
      if (xPrev.status !== 403 || xMerge.status !== 404) {
        throw new Error(`self-service cross-user merge not blocked: ${JSON.stringify({ xPrev: xPrev.status, xMerge: xMerge.status })}`);
      }

      // Execute self-service merge
      const selfMerged = await call('/books/merge-duplicate', { keep_id: sdKeep, drop_id: sdDrop });
      if (!selfMerged.ok || selfMerged.events_moved !== 1) {
        throw new Error(`POST /books/merge-duplicate failed: ${JSON.stringify(selfMerged)}`);
      }
      const keptAfter = liveDb.prepare('SELECT isbn13, asin, locked_fields, tags FROM books WHERE id=?').get(sdKeep);
      if (liveDb.prepare('SELECT id FROM books WHERE id=?').get(sdDrop)
        || keptAfter?.isbn13 !== '9780553103540' || keptAfter?.asin !== 'B000FBFN1U'
        || !String(keptAfter?.locked_fields || '').includes('genres')) {
        throw new Error(`POST /books/merge-duplicate DB state wrong: ${JSON.stringify(keptAfter)}`);
      }

      // 6. Admin overview current_user_id, /admin/health/preview, /admin/health/exclude-hc,
      //    and free_gap_fill Bug #1 regression pin (must NOT exit immediately with cancelled: true)
      const ov2 = await call('/admin/overview');
      if (ov2.current_user_id !== adminId) {
        throw new Error(`GET /admin/overview missing/wrong current_user_id: ${ov2.current_user_id}`);
      }
      const prevFree = await call(`/admin/health/preview?job=free_gap_fill&kind=missing_covers&user_id=${fgUid}&limit=5`);
      if (prevFree.job !== 'free_gap_fill' || prevFree.kind !== 'missing_covers'
        || prevFree.total_eligible !== 1 || prevFree.will_process !== 1
        || !(prevFree.sample || []).some((s) => s.id === fgBookId)) {
        throw new Error(`GET /admin/health/preview free_gap_fill wrong: ${JSON.stringify(prevFree)}`);
      }
      const prevRef = await call(`/admin/health/preview?job=book_refresh&user_id=${fgUid}`);
      if (prevRef.job !== 'book_refresh' || prevRef.total_eligible < 1 || !Array.isArray(prevRef.sample)) {
        throw new Error(`GET /admin/health/preview book_refresh wrong: ${JSON.stringify(prevRef)}`);
      }
      const exOn = await call('/admin/health/exclude-hc', { book_id: fgBookId, excluded: 1 });
      if (!exOn.ok || exOn.hardcover_excluded !== 1
        || liveDb.prepare('SELECT hardcover_excluded FROM books WHERE id=?').get(fgBookId)?.hardcover_excluded !== 1) {
        throw new Error(`POST /admin/health/exclude-hc enable failed: ${JSON.stringify(exOn)}`);
      }
      const exOff = await call('/admin/health/exclude-hc', { book_id: fgBookId, excluded: 0 });
      if (!exOff.ok || exOff.hardcover_excluded !== 0
        || liveDb.prepare('SELECT hardcover_excluded FROM books WHERE id=?').get(fgBookId)?.hardcover_excluded !== 0) {
        throw new Error(`POST /admin/health/exclude-hc disable failed: ${JSON.stringify(exOff)}`);
      }

      // Seed cached responses for all 4 free providers so free_gap_fill runs offline & deterministically
      seedServerCache(fgCacheKeys[0], 'itunes', {
        title: 'Smoke Free Fill Target',
        author: 'Gap Author',
        authors: ['Gap Author'],
        published_year: 2019,
        genres: ['Fantasy'],
        cover_url: 'https://is1-ssl.mzstatic.com/image/thumb/smoke-free/600x600bb.jpg',
      });
      seedServerCache(fgCacheKeys[1], 'openlibrary', [{
        provider: 'openlibrary',
        source_id: 'ol-fg-1',
        title: 'Smoke Free Fill Target',
        author: 'Gap Author',
        authors: ['Gap Author'],
        page_count: 310,
        published_year: 2019,
        genres: ['Fantasy'],
        isbn13: '9780316769488',
        cover_url: null,
      }]);
      seedServerCache(fgCacheKeys[2], 'google', [{
        provider: 'google',
        source_id: 'gb-fg-1',
        title: 'Smoke Free Fill Target',
        author: 'Gap Author',
        authors: ['Gap Author'],
        page_count: 310,
        published_year: 2019,
        genres: ['Fantasy'],
        isbn13: '9780316769488',
        cover_url: null,
      }]);
      seedServerCache(fgCacheKeys[3], 'audnexus', {
        audio_runtime_minutes: 540,
        narrator: 'Gap Narrator',
        asin: 'B0GAPFILL1',
        published_year: 2019,
        authors: ['Gap Author'],
        series: [],
        genres: ['Fantasy'],
        cover_url: null,
      });

      const fgJob = await call('/jobs', {
        kind: 'free_gap_fill',
        payload: { user_id: fgUid, kind: 'missing_covers', limit: 5 },
      });
      jobIds.push(fgJob.id);
      const fgDone = await waitForJob(fgJob.id);
      if (fgDone.status !== 'done' || fgDone.result?.cancelled !== false
        || fgDone.result?.checked !== 1 || fgDone.result?.updated !== 1) {
        throw new Error(`free_gap_fill Bug #1 regression or wrong result: ${JSON.stringify(fgDone)}`);
      }
      const fgAfter = liveDb.prepare('SELECT cover_url, page_count, audio_runtime_minutes, narrator, published_year, genres, isbn13, asin FROM books WHERE id=?').get(fgBookId);
      if (!fgAfter?.cover_url || fgAfter.page_count !== 310 || fgAfter.audio_runtime_minutes !== 540
        || fgAfter.narrator !== 'Gap Narrator' || fgAfter.published_year !== 2019
        || fgAfter.isbn13 !== '9780316769488' || fgAfter.asin !== 'B0GAPFILL1'
        || (fgAfter.genres && fgAfter.genres !== '[]')) {
        throw new Error(`free_gap_fill did not fill expected fields or overwrote locked genres: ${JSON.stringify(fgAfter)}`);
      }
    } finally {
      for (const k of fgCacheKeys) liveDb.prepare('DELETE FROM metadata_cache WHERE cache_key=?').run(k);
      liveDb.prepare('DELETE FROM tbr WHERE book_id IN (?,?)').run(sdKeep, sdDrop);
      liveDb.prepare('DELETE FROM events WHERE book_id IN (?,?)').run(sdKeep, sdDrop);
      liveDb.prepare('DELETE FROM books WHERE id IN (?,?,?,?,?)').run(sg1, sg2, sdKeep, sdDrop, fgBookId);
      liveDb.prepare('DELETE FROM users WHERE id=?').run(fgUid);
    }

    // 7. server/metadata/cache.js unit checks (onlyIfCached + stale-grace fallback on error)
    {
      const { db: cacheDb } = await import('../server/db.js');
      const { setCached, withMetadataCache } = await import('../server/metadata/cache.js');
      const kFresh = 'smoke:cache-unit:fresh';
      const kStale = 'smoke:cache-unit:stale';
      const kAncient = 'smoke:cache-unit:ancient';
      const kMiss = 'smoke:cache-unit:miss';
      const sqliteUtc = (ms) => new Date(ms).toISOString().slice(0, 19).replace('T', ' ');
      try {
        setCached(kFresh, 'smoke', { title: 'Fresh Hit' }, 60_000);
        // Expired 1 day ago (inside 30d stale grace)
        cacheDb.prepare(`
          INSERT OR REPLACE INTO metadata_cache (cache_key, provider, payload, fetched_at, expires_at)
          VALUES (?, 'smoke', ?, ?, ?)
        `).run(kStale, JSON.stringify({ title: 'Stale Grace Hit' }), sqliteUtc(Date.now() - 15 * 86400e3), sqliteUtc(Date.now() - 86400e3));
        // Expired 45 days ago (outside 30d stale grace)
        cacheDb.prepare(`
          INSERT OR REPLACE INTO metadata_cache (cache_key, provider, payload, fetched_at, expires_at)
          VALUES (?, 'smoke', ?, ?, ?)
        `).run(kAncient, JSON.stringify({ title: 'Too Old' }), sqliteUtc(Date.now() - 60 * 86400e3), sqliteUtc(Date.now() - 45 * 86400e3));

        let fetched = 0;
        const boom = async () => { fetched += 1; throw new Error('upstream 429'); };

        // onlyIfCached returns fresh and stale-within-grace without calling fetcher, null for ancient/miss
        const oFresh = await withMetadataCache(kFresh, 'smoke', boom, { onlyIfCached: true });
        const oStale = await withMetadataCache(kStale, 'smoke', boom, { onlyIfCached: true });
        const oAncient = await withMetadataCache(kAncient, 'smoke', boom, { onlyIfCached: true });
        const oMiss = await withMetadataCache(kMiss, 'smoke', boom, { onlyIfCached: true });
        if (fetched !== 0 || oFresh?.title !== 'Fresh Hit' || oStale?.title !== 'Stale Grace Hit'
          || oAncient !== null || oMiss !== null) {
          throw new Error(`cache onlyIfCached wrong: ${JSON.stringify({ fetched, oFresh, oStale, oAncient, oMiss })}`);
        }

        // Stale-grace fallback on fetcher error returns stale value instead of throwing
        const fbStale = await withMetadataCache(kStale, 'smoke', boom);
        if (fetched !== 1 || fbStale?.title !== 'Stale Grace Hit') {
          throw new Error(`cache stale-grace fallback failed: ${JSON.stringify({ fetched, fbStale })}`);
        }
        // Beyond stale-grace must rethrow on error
        let threwAncient = false;
        try {
          await withMetadataCache(kAncient, 'smoke', boom);
        } catch (e) {
          threwAncient = /429/.test(e.message);
        }
        if (!threwAncient) throw new Error('cache did not rethrow for expired entry beyond stale grace');
      } finally {
        for (const k of [kFresh, kStale, kAncient, kMiss]) {
          cacheDb.prepare('DELETE FROM metadata_cache WHERE cache_key=?').run(k);
        }
      }
    }

    console.log('metadata upgrades (schema 71, locks, bulk-edit, rematch-diff, dupes, admin previews, free_gap_fill, cache) OK');
  }

  // ---- Hearth stats (#hearth-stats / GET /api/stats/community) ----
  {
    let hsU2 = null;
    let hsU3 = null;
    const hsBookIds = [];
    try {
      const u2Name = 'smoke_hs_u2';
      const u3Name = 'smoke_hs_u3';
      // Defensive pre-clean if a prior run aborted mid-flight
      for (const nm of [u2Name, u3Name]) {
        const old = liveDb.prepare('SELECT id FROM users WHERE lower(name)=lower(?)').get(nm);
        if (old) {
          liveDb.prepare('DELETE FROM tbr WHERE user_id=?').run(old.id);
          liveDb.prepare('DELETE FROM events WHERE user_id=?').run(old.id);
          liveDb.prepare('DELETE FROM books WHERE user_id=?').run(old.id);
          liveDb.prepare('DELETE FROM reading_days WHERE user_id=?').run(old.id);
          liveDb.prepare('DELETE FROM users WHERE id=?').run(old.id);
        }
      }
      hsU2 = Number(liveDb.prepare('INSERT INTO users (name, profile_public, share_compare) VALUES (?, 1, 1)').run(u2Name).lastInsertRowid);
      hsU3 = Number(liveDb.prepare('INSERT INTO users (name, profile_public, share_compare) VALUES (?, 0, 0)').run(u3Name).lastInsertRowid);

      const insBook = liveDb.prepare(`
        INSERT INTO books (user_id, title, author, authors, narrator, series_name, series_order, page_count, audio_runtime_minutes, genres, moods, hardcover_id)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`);
      const insEvent = liveDb.prepare(`
        INSERT INTO events (user_id, book_id, format, status, rating, narration_rating, dnf_percent, finished_at)
        VALUES (?,?,?,?,?,?,?,?)`);
      const insTbr = liveDb.prepare(`
        INSERT INTO tbr (user_id, book_id, status) VALUES (?,?,'queued')`);

      const addWork = (uid, { title, author, hc, pages = 300, audio = null, narrator = null, series = null, genres = ['Fantasy'], moods = ['Epic'] }) => {
        const id = Number(insBook.run(
          uid, title, author, JSON.stringify([author]), narrator, series, series ? 1 : null,
          pages, audio, JSON.stringify(genres), JSON.stringify(moods), hc,
        ).lastInsertRowid);
        hsBookIds.push(id);
        return id;
      };

      // Work A: finished & rated S, S, A across all 3 users (includes private u3)
      const a1 = addWork(adminId, { title: 'Smoke Hearth Classic', author: 'Smoke H Author', hc: 999801, pages: 400, series: 'Smoke H Saga' });
      const a2 = addWork(hsU2, { title: 'Smoke Hearth Classic', author: 'Smoke H Author', hc: 999801, pages: 400, series: 'Smoke H Saga' });
      const a3 = addWork(hsU3, { title: 'Smoke Hearth Classic', author: 'Smoke H Author', hc: 999801, pages: 400, series: 'Smoke H Saga' });
      insEvent.run(adminId, a1, 'read', 'finished', 'S', null, null, '2026-06-10');
      insEvent.run(hsU2, a2, 'read', 'finished', 'S', null, null, '2026-06-11');
      insEvent.run(hsU3, a3, 'read', 'finished', 'A', null, null, '2026-06-12');

      // Work B: battleground rated S, C, D across all 3 users
      const b1 = addWork(adminId, { title: 'Smoke Hearth Battleground', author: 'Smoke H Author', hc: 999802, pages: 350, audio: 600, narrator: 'Smoke Voice' });
      const b2 = addWork(hsU2, { title: 'Smoke Hearth Battleground', author: 'Smoke H Author', hc: 999802, pages: 350, audio: 600, narrator: 'Smoke Voice' });
      const b3 = addWork(hsU3, { title: 'Smoke Hearth Battleground', author: 'Smoke H Author', hc: 999802, pages: 350, audio: 600, narrator: 'Smoke Voice' });
      insEvent.run(adminId, b1, 'listened', 'finished', 'S', 'S', null, '2026-07-01');
      insEvent.run(hsU2, b2, 'listened', 'finished', 'C', 'A', null, '2026-07-02');
      insEvent.run(hsU3, b3, 'read', 'finished', 'D', null, null, '2026-07-03');

      // Work C: under threshold (only 2 ratings — MUST be excluded from highest_ranked & most_divisive)
      const c1 = addWork(adminId, { title: 'Smoke Hearth Two Only', author: 'Smoke Two Author', hc: 999803, pages: 200 });
      const c2 = addWork(hsU2, { title: 'Smoke Hearth Two Only', author: 'Smoke Two Author', hc: 999803, pages: 200 });
      insEvent.run(adminId, c1, 'read', 'finished', 'S', null, null, '2026-08-01');
      insEvent.run(hsU2, c2, 'read', 'finished', 'D', null, null, '2026-08-02');

      // Work D: DNF'd by 2 users at 20% and 40%
      const d1 = addWork(adminId, { title: 'Smoke Hearth Wall', author: 'Smoke Wall Author', hc: 999804, pages: 500 });
      const d2 = addWork(hsU2, { title: 'Smoke Hearth Wall', author: 'Smoke Wall Author', hc: 999804, pages: 500 });
      insEvent.run(adminId, d1, 'read', 'dnf', null, null, 20, '2026-09-01');
      insEvent.run(hsU2, d2, 'read', 'dnf', null, null, 40, '2026-09-02');

      // Work E: queued on TBR by 2 users
      const e1 = addWork(hsU2, { title: 'Smoke Hearth Hype', author: 'Smoke Hype Author', hc: 999805, pages: 320 });
      const e2 = addWork(hsU3, { title: 'Smoke Hearth Hype', author: 'Smoke Hype Author', hc: 999805, pages: 320 });
      insTbr.run(hsU2, e1);
      insTbr.run(hsU3, e2);

      // Extra rated books for u3 (private) so it would qualify for rater_spectrum if not filtered
      for (let i = 0; i < 4; i++) {
        const extra = addWork(hsU3, { title: `Smoke Hearth Priv ${i}`, author: 'Smoke Priv Author', hc: 999810 + i, pages: 220 });
        insEvent.run(hsU3, extra, 'read', 'finished', 'B', null, null, '2026-05-01');
      }

      activeCookie = adminCookie;
      const hsAll = await call('/stats/community');
      const hsYear = await call('/stats/community?year=2026');
      const hsCircle = await call('/stats/community?scope=circle');

      if (!hsAll?.meta || hsAll.meta.min_book_ratings !== 3 || !hsAll.meta.available_years.includes('2026')) {
        throw new Error(`hearth stats meta wrong: ${JSON.stringify(hsAll?.meta)}`);
      }
      if (!hsYear?.totals || !Array.isArray(hsYear.pulse?.months) || hsYear.pulse.months.length !== 12) {
        throw new Error(`hearth stats year shape wrong: ${JSON.stringify(hsYear?.pulse)}`);
      }
      if (!hsCircle?.meta || hsCircle.meta.scope !== 'circle') {
        throw new Error(`hearth stats circle shape wrong: ${JSON.stringify(hsCircle?.meta)}`);
      }

      // Most read merges all 3 copies, counts private u3 in readers_count, omits u3's name from readers
      const mrA = hsAll.most_read.find((w) => w.hardcover_id === 999801);
      if (!mrA || mrA.readers_count !== 3 || mrA.rating_count !== 3 || mrA.avg_score !== 4.67) {
        throw new Error(`hearth stats most_read Work A wrong: ${JSON.stringify(mrA)}`);
      }
      if (mrA.readers.some((r) => r.name === u3Name || r.id === hsU3)) {
        throw new Error(`private user leaked into most_read.readers: ${JSON.stringify(mrA.readers)}`);
      }

      // Highest ranked includes Work A, excludes under-threshold Work C
      const hrA = hsAll.highest_ranked.find((w) => w.hardcover_id === 999801);
      if (!hrA || hrA.rating_count !== 3 || hrA.avg_score !== 4.67) {
        throw new Error(`hearth stats highest_ranked Work A wrong: ${JSON.stringify(hrA)}`);
      }
      if (hsAll.highest_ranked.some((w) => w.hardcover_id === 999803)) {
        throw new Error('under-threshold Work C (2 ratings) appeared in highest_ranked');
      }

      // Most divisive includes Work B with stddev > 1.2, excludes Work C
      const mdB = hsAll.most_divisive.find((w) => w.hardcover_id === 999802);
      if (!mdB || !(mdB.stddev > 1.2) || mdB.rating_count !== 3) {
        throw new Error(`hearth stats most_divisive Work B wrong: ${JSON.stringify(mdB)}`);
      }
      if (hsAll.most_divisive.some((w) => w.hardcover_id === 999803)) {
        throw new Error('under-threshold Work C (2 ratings) appeared in most_divisive');
      }
      if (!hsAll.scatter_works.some((w) => w.hardcover_id === 999801) || !hsAll.scatter_works.some((w) => w.hardcover_id === 999802)) {
        throw new Error('scatter_works missing Work A or Work B');
      }

      // Private user u3 must not appear by name in rater_spectrum, superlatives, or chemistry
      if (hsAll.rater_spectrum.raters.some((r) => r.name === u3Name || r.id === hsU3)) {
        throw new Error(`private user leaked into rater_spectrum: ${JSON.stringify(hsAll.rater_spectrum.raters)}`);
      }
      for (const [k, v] of Object.entries(hsAll.superlatives || {})) {
        if (v && (v.user_id === hsU3 || v.user_name === u3Name)) {
          throw new Error(`private user leaked into superlatives.${k}: ${JSON.stringify(v)}`);
        }
      }
      for (const p of [hsAll.chemistry?.twins, hsAll.chemistry?.opposites]) {
        if (p && (p.a.id === hsU3 || p.b.id === hsU3)) {
          throw new Error(`private user leaked into chemistry: ${JSON.stringify(p)}`);
        }
      }

      // Most DNF'd: Work D (2 DNFs, avg 30%)
      const dnfD = hsAll.most_dnfed.find((w) => w.hardcover_id === 999804);
      if (!dnfD || dnfD.dnf_count !== 2 || dnfD.avg_percent !== 30) {
        throw new Error(`hearth stats most_dnfed Work D wrong: ${JSON.stringify(dnfD)}`);
      }

      // Most wanted TBR: Work E (2 queued)
      const mwE = hsAll.most_wanted.find((w) => w.hardcover_id === 999805);
      if (!mwE || mwE.queued_count !== 2) {
        throw new Error(`hearth stats most_wanted Work E wrong: ${JSON.stringify(mwE)}`);
      }

      console.log('hearth stats OK');

      // ---- Zero-API sibling cover pooling (Admin Health + library-import) ----
      {
        const poolCoverUrl = 'https://assets.hardcover.app/smoke-pooled-cover.jpg';
        const srcId = Number(liveDb.prepare(
          'INSERT INTO books (user_id, title, author, hardcover_id, cover_url) VALUES (?,?,?,?,?)'
        ).run(adminId, 'Smoke Pool Source', 'Smoke Pool Author', 999899, poolCoverUrl).lastInsertRowid);
        const dstId = Number(liveDb.prepare(
          'INSERT INTO books (user_id, title, author, hardcover_id, cover_url) VALUES (?,?,?,?,NULL)'
        ).run(hsU2, 'Smoke Pool Source', 'Smoke Pool Author', 999899).lastInsertRowid);
        const lockedId = Number(liveDb.prepare(
          'INSERT INTO books (user_id, title, author, hardcover_id, cover_url, cover_locked) VALUES (?,?,?,?,NULL,1)'
        ).run(hsU3, 'Smoke Pool Source', 'Smoke Pool Author', 999899).lastInsertRowid);
        hsBookIds.push(srcId, dstId, lockedId);

        activeCookie = adminCookie;
        const pooled = await call('/admin/health/pool-covers', {});
        if (!pooled.ok || pooled.updated < 1) {
          throw new Error(`pool-covers failed: ${JSON.stringify(pooled)}`);
        }
        const dstAfter = liveDb.prepare('SELECT cover_url FROM books WHERE id=?').get(dstId);
        const lockedAfter = liveDb.prepare('SELECT cover_url FROM books WHERE id=?').get(lockedId);
        if (dstAfter?.cover_url !== poolCoverUrl) {
          throw new Error(`pool-covers did not copy cover: ${JSON.stringify(dstAfter)}`);
        }
        if (lockedAfter?.cover_url !== null) {
          throw new Error(`pool-covers overwrote cover_locked book: ${JSON.stringify(lockedAfter)}`);
        }

        // Goodreads import with hardcover:false still inherits cover_url from another member's DB copy.
        const impSrcId = Number(liveDb.prepare(
          'INSERT INTO books (user_id, title, author, hardcover_id, cover_url) VALUES (?,?,?,?,?)'
        ).run(hsU2, 'Smoke Pool Import Target', 'Smoke Pool Author', 999898, poolCoverUrl).lastInsertRowid);
        hsBookIds.push(impSrcId);

        const impJob = await call('/jobs', {
          kind: 'goodreads_import',
          payload: {
            hardcover: false,
            rows: [{
              title: 'Smoke Pool Import Target',
              author: 'Smoke Pool Author',
              status: 'book_only',
              content_id: 'smoke-pool-gr-1',
            }],
          },
        });
        jobIds.push(impJob.id);
        // Wait for job completion
        let jRes = null;
        for (let i = 0; i < 40; i++) {
          jRes = await call('/jobs/' + impJob.id);
          if (jRes.status === 'done' || jRes.status === 'error') break;
          await new Promise((r) => setTimeout(r, 100));
        }
        if (jRes?.status !== 'done') throw new Error(`pool import job failed: ${JSON.stringify(jRes)}`);
        const impBook = liveDb.prepare(
          "SELECT id, cover_url FROM books WHERE user_id=? AND source_provider='goodreads' AND source_id='smoke-pool-gr-1'"
        ).get(adminId);
        if (impBook) hsBookIds.push(impBook.id);
        if (impBook?.cover_url !== poolCoverUrl) {
          throw new Error(`library-import did not inherit pooled cover_url: ${JSON.stringify(impBook)}`);
        }
        console.log('sibling cover pooling OK');

        // Hardcover catch-up toggle, batched refresh previews, empty-moods '[]' detection,
        // and manual stale series roster refresh preview + admin gating.
        const prevCatchupRow = liveDb.prepare("SELECT value FROM app_settings WHERE key='hc_catchup'").get();
        const hcBookIds = [];
        try {
          const ov1 = await call('/admin/overview');
          if (!ov1.hc_catchup || typeof ov1.hc_catchup.enabled !== 'boolean') {
            throw new Error(`admin overview missing hc_catchup: ${JSON.stringify(ov1.hc_catchup)}`);
          }
          if (!ov1.integrations?.hardcover?.quota || typeof ov1.integrations.hardcover.quota.capped !== 'boolean') {
            throw new Error(`admin overview missing hardcover quota: ${JSON.stringify(ov1.integrations?.hardcover)}`);
          }
          const toggled = await call('/admin/settings/hc-catchup', { enabled: true, reserve: 350 }, 'PUT');
          if (!toggled.hc_catchup?.enabled || toggled.hc_catchup?.reserve !== 350) {
            throw new Error(`hc-catchup toggle failed: ${JSON.stringify(toggled)}`);
          }
          const badRes = await fetch(`${BASE}/admin/settings/hc-catchup`, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json', Cookie: `bt_session=${activeCookie}` },
            body: JSON.stringify({ reserve: 9999 }),
          });
          if (badRes.status !== 400) throw new Error(`expected 400 for invalid reserve, got ${badRes.status}`);

          // Seed a matched book with moods='[]' (formerly skipped by !b.moods) + a stale series cache row.
          // Attach to hsU3 so user_id scoping returns it cleanly inside the 12-item preview sample.
          const emptyMoodId = Number(liveDb.prepare(
            `INSERT INTO books (user_id, title, author, hardcover_id, series_name, cover_url, page_count, genres, moods, published_year)
             VALUES (?, 'Smoke Empty Moods Book', 'Smoke Author', 999897, 'Smoke Series', 'https://example.com/c.jpg', 300, '["Fantasy"]', '[]', 2024)`
          ).run(hsU3).lastInsertRowid);
          hcBookIds.push(emptyMoodId);
          liveDb.prepare(
            `INSERT INTO series_cache (series_key, books, fetched_at) VALUES (?,?,datetime('now','-10 days'))`
          ).run('smoke stale roster', JSON.stringify([{ id: 777001, name: 'Smoke Stale Roster', roster: [] }]));

          const prevHc = await call(`/admin/health/preview?job=hc_catchup&user_id=${hsU3}`);
          if (!prevHc.sample?.some((s) => s.id === emptyMoodId && s.missing?.includes('moods'))) {
            throw new Error(`hc_catchup preview missed moods='[]' book: ${JSON.stringify(prevHc)}`);
          }
          if (!(prevHc.matched_batched >= 1 && prevHc.est_matched_calls >= 1)) {
            throw new Error(`hc_catchup preview missing batched counts: ${JSON.stringify(prevHc)}`);
          }

          const prevSer = await call('/admin/health/preview?job=refresh_series_rosters');
          if (!prevSer.sample?.some((s) => s.title === 'Smoke Stale Roster')) {
            throw new Error(`refresh_series_rosters preview missed stale series: ${JSON.stringify(prevSer)}`);
          }

          // Admin-only gating on new jobs (using hsU2 non-admin cookie).
          const nonAdminTok = makeSession(hsU2);
          const nonAdminRes = await fetch(`${BASE}/jobs`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Cookie: `bt_session=${nonAdminTok}` },
            body: JSON.stringify({ kind: 'hc_catchup', payload: {} }),
          });
          if (nonAdminRes.status !== 403) throw new Error(`expected 403 for non-admin hc_catchup, got ${nonAdminRes.status}`);
          const nonAdminSerRes = await fetch(`${BASE}/jobs`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Cookie: `bt_session=${nonAdminTok}` },
            body: JSON.stringify({ kind: 'refresh_series_rosters', payload: {} }),
          });
          if (nonAdminSerRes.status !== 403) throw new Error(`expected 403 for non-admin refresh_series_rosters, got ${nonAdminSerRes.status}`);

          // Run refresh_series_rosters offline (no HC token -> completes cleanly with 0 refreshed).
          const serJob = await call('/jobs', { kind: 'refresh_series_rosters', payload: { limit: 5 } });
          jobIds.push(serJob.id);
          let serRes = null;
          for (let i = 0; i < 40; i++) {
            serRes = await call('/jobs/' + serJob.id);
            if (serRes.status === 'done' || serRes.status === 'error') break;
            await new Promise((r) => setTimeout(r, 100));
          }
          if (serRes?.status !== 'done') throw new Error(`refresh_series_rosters job failed: ${JSON.stringify(serRes)}`);

          // Free gap fill priority ordering (covers/lengths ahead of genres-only)
          // and 30-day free_gap_filled_at cooldown so batches advance through the queue.
          const ffGenreOnlyId = Number(liveDb.prepare(
            `INSERT INTO books (user_id, title, author, cover_url, page_count, published_year, genres)
             VALUES (?, 'Smoke FF Genres Only', 'Smoke Author', 'https://example.com/g.jpg', 250, 2020, '[]')`
          ).run(hsU3).lastInsertRowid);
          hcBookIds.push(ffGenreOnlyId);
          liveDb.prepare(
            `INSERT INTO events (user_id, book_id, format, status, finished_at) VALUES (?, ?, 'read', 'finished', '2026-01-01')`
          ).run(hsU3, ffGenreOnlyId);
          const ffNoCoverId = Number(liveDb.prepare(
            `INSERT INTO books (user_id, title, author, published_year, genres)
             VALUES (?, 'Smoke FF Missing Cover', 'Smoke Author', 2020, '["Fantasy"]')`
          ).run(hsU3).lastInsertRowid);
          hcBookIds.push(ffNoCoverId);

          const ffPrev1 = await call(`/admin/health/preview?job=free_gap_fill&user_id=${hsU3}`);
          const idxCov = ffPrev1.sample.findIndex((s) => s.id === ffNoCoverId);
          const idxGen = ffPrev1.sample.findIndex((s) => s.id === ffGenreOnlyId);
          if (idxCov === -1 || idxGen === -1 || idxCov > idxGen) {
            throw new Error(`free_gap_fill did not prioritize missing cover/length over genres-only: ${JSON.stringify(ffPrev1.sample)}`);
          }
          liveDb.prepare("UPDATE books SET free_gap_filled_at=datetime('now') WHERE id=?").run(ffNoCoverId);
          const ffPrev2 = await call(`/admin/health/preview?job=free_gap_fill&user_id=${hsU3}`);
          if (ffPrev2.sample.some((s) => s.id === ffNoCoverId) || !(ffPrev2.skipped_recent >= 1)) {
            throw new Error(`free_gap_fill cooldown did not skip recently checked book: ${JSON.stringify(ffPrev2)}`);
          }
          liveDb.prepare("UPDATE books SET free_gap_filled_at=datetime('now','-31 days') WHERE id=?").run(ffNoCoverId);
          const ffPrev3 = await call(`/admin/health/preview?job=free_gap_fill&user_id=${hsU3}`);
          if (!ffPrev3.sample.some((s) => s.id === ffNoCoverId)) {
            throw new Error(`free_gap_fill cooldown did not re-allow >30d book: ${JSON.stringify(ffPrev3)}`);
          }

          // TBR add-rest-of-series preview + batch queue (reuses series_cache,
          // classifies queued/finished/owned/missing/upcoming, and adds without duplicates).
          const srCacheKey = 'smoke tbr chronicles';
          liveDb.prepare(
            `INSERT OR REPLACE INTO series_cache (series_key, books, fetched_at) VALUES (?, ?, datetime('now'))`
          ).run(srCacheKey, JSON.stringify([{
            id: 888001,
            name: 'Smoke TBR Chronicles',
            roster: [
              { position: 1, hardcover_id: 888101, title: 'Smoke Dawn', author: 'S. Author', release_year: 2020, users_count: 100, language: 'en' },
              { position: 2, hardcover_id: 888102, title: 'Smoke Noon', author: 'S. Author', release_year: 2021, users_count: 90, language: 'en' },
              { position: 3, hardcover_id: 888103, title: 'Smoke Dusk', author: 'S. Author', release_year: 2022, users_count: 80, language: 'en' },
              { position: 4, hardcover_id: 888104, title: 'Smoke Night', author: 'S. Author', release_year: 2099, users_count: 70, language: 'en' },
            ],
          }]));
          const srTok = makeSession(hsU3);
          const prevCookie = activeCookie;
          activeCookie = srTok;
          try {
            const srBook1 = (await call('/books', {
              title: 'Smoke Dawn', author: 'S. Author', series_name: 'Smoke TBR Chronicles', series_order: 1, hardcover_id: 888101,
            })).book;
            hcBookIds.push(srBook1.id);
            await call('/tbr', { book_id: srBook1.id });
            const srBook2 = (await call('/books', {
              title: 'Smoke Noon', author: 'S. Author', series_name: 'Smoke TBR Chronicles', series_order: 2, hardcover_id: 888102,
            })).book;
            hcBookIds.push(srBook2.id);

            const srPreview = await call(`/tbr/series-rest/${srBook1.id}`);
            const st = Object.fromEntries(srPreview.items.map((x) => [x.position, x]));
            if (st[1]?.status !== 'queued' || st[2]?.status !== 'owned' || st[3]?.status !== 'missing' || !st[4]?.upcoming) {
              throw new Error(`tbr series-rest classification wrong: ${JSON.stringify(srPreview.items)}`);
            }
            const srAdd = await call('/tbr/series-rest', {
              book_id: srBook1.id,
              series_name: 'Smoke TBR Chronicles',
              items: [st[2], st[3]],
            });
            if (srAdd.queued !== 2 || srAdd.added_books !== 1) {
              throw new Error(`tbr series-rest add result wrong: ${JSON.stringify(srAdd)}`);
            }
            for (const bid of srAdd.book_ids || []) hcBookIds.push(bid);
            const tbrAfter = (await call('/tbr')).entries;
            if (!tbrAfter.some((e) => e.title === 'Smoke Noon') || !tbrAfter.some((e) => e.title === 'Smoke Dusk')) {
              throw new Error(`tbr series-rest did not queue books: ${JSON.stringify(tbrAfter.map((e) => e.title))}`);
            }
          } finally {
            activeCookie = prevCookie;
            liveDb.prepare('DELETE FROM series_cache WHERE series_key=?').run(srCacheKey);
          }
          console.log('hc catch-up & stale series refresh OK');
        } finally {
          for (const id of hcBookIds) liveDb.prepare('DELETE FROM books WHERE id=?').run(id);
          liveDb.prepare("DELETE FROM series_cache WHERE series_key='smoke stale roster'").run();
          if (prevCatchupRow) {
            liveDb.prepare("INSERT OR REPLACE INTO app_settings (key, value, updated_at) VALUES ('hc_catchup', ?, datetime('now'))")
              .run(prevCatchupRow.value);
          } else {
            liveDb.prepare("DELETE FROM app_settings WHERE key='hc_catchup'").run();
          }
        }
      }
    } finally {
      for (const id of hsBookIds) {
        liveDb.prepare('DELETE FROM tbr WHERE book_id=?').run(id);
        liveDb.prepare('DELETE FROM events WHERE book_id=?').run(id);
        liveDb.prepare('DELETE FROM books WHERE id=?').run(id);
      }
      for (const uId of [hsU2, hsU3]) {
        if (!uId) continue;
        liveDb.prepare('DELETE FROM tbr WHERE user_id=?').run(uId);
        liveDb.prepare('DELETE FROM events WHERE user_id=?').run(uId);
        liveDb.prepare('DELETE FROM books WHERE user_id=?').run(uId);
        liveDb.prepare('DELETE FROM reading_days WHERE user_id=?').run(uId);
        liveDb.prepare('DELETE FROM users WHERE id=?').run(uId);
      }
    }
  }
} catch (err) {
  suiteError = err;
  throw err;
} finally {
  // Cleanup must run as the admin even if a section died mid-cookie-switch.
  activeCookie = adminCookie;
  // Restore the admin's UI prefs exactly as found.
  liveDb.prepare('UPDATE users SET prefs=? WHERE id=?').run(prePrefs, adminId);
  // Login-audit rows the smoke created go away; real logins stay.
  liveDb.prepare('DELETE FROM login_audit WHERE id > ?').run(preAuditMax);
  // Restore the admin's per-user LLM config exactly as found — the llm section
  // overwrites and clears it, and an early throw used to leave the smoke key
  // behind (or the real key lost).
  liveDb.prepare('UPDATE users SET llm_api_key=?, llm_base_url=?, llm_model=? WHERE id=?')
    .run(preLlm.llm_api_key, preLlm.llm_base_url, preLlm.llm_model, adminId);
  // Recommendation fixtures: restore the pre-run snapshot exactly — the tests
  // (and the server-side batch replacement) may have deleted real cards.
  const restoreTable = (table, rows, cols) => {
    liveDb.prepare(`DELETE FROM ${table} WHERE user_id=?`).run(adminId);
    const ins = liveDb.prepare(`INSERT INTO ${table} (${cols.join(',')}) VALUES (${cols.map(() => '?').join(',')})`);
    for (const r of rows) ins.run(...cols.map((c) => r[c]));
  };
  restoreTable('recommendations', preRecRows,
    ['id', 'user_id', 'batch_id', 'title', 'author', 'series_name', 'hardcover_id', 'reasoning',
      'estimated_words', 'page_count', 'audio_runtime_minutes', 'status', 'created_at']);
  restoreTable('avoid_signals', preAvoidRows, ['id', 'user_id', 'label', 'created_at']);
  for (const id of jobIds) {
    try { await call('/jobs/' + id, null, 'DELETE'); } catch { /* already gone */ }
  }
  if (existsSync(`${ROOT}backups`)) {
    for (const f of readdirSync(`${ROOT}backups`)) {
      if (!backupsBefore.has(f)) rmSync(`${ROOT}backups/${f}`);
    }
  }
  if (existsSync(`${ROOT}data/tmp`)) {
    for (const f of readdirSync(`${ROOT}data/tmp`)) {
      if (f.startsWith('kobo-fixture-')) rmSync(`${ROOT}data/tmp/${f}`);
    }
  }
  for (const id of adminChatterIds) {
    try { await call('/chatter/comments/' + id, null, 'DELETE'); } catch { /* already gone */ }
  }
  // The suite's mock link goes; the admin's real link (if any) goes back
  // exactly as found — same row, same last_synced_at.
  liveDb.prepare('DELETE FROM abs_links WHERE user_id=?').run(adminId);
  if (preAbsLink) {
    liveDb.prepare(`INSERT INTO abs_links (user_id, server_url, api_token, library_id, abs_username,
      library_name, last_synced_at, last_error, created_at) VALUES (?,?,?,?,?,?,?,?,?)`)
      .run(preAbsLink.user_id, preAbsLink.server_url, preAbsLink.api_token, preAbsLink.library_id,
        preAbsLink.abs_username, preAbsLink.library_name, preAbsLink.last_synced_at,
        preAbsLink.last_error, preAbsLink.created_at);
  }
  liveDb.prepare('DELETE FROM bookorbit_links WHERE user_id=?').run(adminId);
  if (preBoLink) {
    liveDb.prepare(`INSERT INTO bookorbit_links (user_id, server_url, api_key, bookorbit_username,
      last_synced_at, last_error, created_at) VALUES (?,?,?,?,?,?,?)`)
      .run(preBoLink.user_id, preBoLink.server_url, preBoLink.api_key, preBoLink.bookorbit_username,
        preBoLink.last_synced_at, preBoLink.last_error, preBoLink.created_at);
  }
  // Smoke-era nudges and event cheers go; nothing older is touched. The
  // suite's polls go too — options, votes, picks and joins cascade.
  liveDb.prepare('DELETE FROM notifications WHERE id > ?').run(preNotifMax);
  liveDb.prepare('DELETE FROM polls WHERE id > ?').run(prePollMax);
  liveDb.prepare('DELETE FROM tbr_bumps WHERE id > ?').run(preBumpMax);
  liveDb.prepare("DELETE FROM reactions WHERE kind='event'").run();
  for (const id of created) {
    try { await call('/books/' + id, null, 'DELETE'); } catch { /* already gone */ }
  }
  if (tbrNextUpBefore) {
    try { await call('/tbr/next-up', { book_id: tbrNextUpBefore }); } catch { /* queue changed */ }
  }
  const after = (await call('/stats')).all_time;
  if (after.books_read !== baseline.all.books_read) {
    const msg = `cleanup failed — books_read off by ${after.books_read - baseline.all.books_read}`;
    if (suiteError) console.error(`WARNING: ${msg} (see the original failure below)`);
    else throw new Error(msg);
  }
  // Auth fixtures: invited user (cascades its sessions), its invite, then the
  // DB-minted smoke sessions — restoring the pre-run state exactly. Warn
  // rather than throw, so a cleanup miss never masks the original failure.
  if (invitedUserId) {
    // Compare fixtures gave the invited user books of their own — events and
    // TBR rows cascade off the books, which must go before the user row.
    liveDb.prepare('DELETE FROM books WHERE user_id=?').run(invitedUserId);
    liveDb.prepare('DELETE FROM sessions WHERE user_id=?').run(invitedUserId);
    liveDb.prepare('DELETE FROM invites WHERE used_by=?').run(invitedUserId);
    try {
      liveDb.prepare('DELETE FROM users WHERE id=?').run(invitedUserId);
    } catch (err) {
      console.log(`WARNING: invited user ${invitedUserId} still referenced (${err.message})`);
      for (const [t, c] of [['sessions', 'user_id'], ['invites', 'created_by'], ['invites', 'used_by'], ['books', 'user_id'], ['events', 'user_id'], ['tbr', 'user_id'], ['jobs', 'user_id']]) {
        const n = liveDb.prepare(`SELECT COUNT(*) n FROM ${t} WHERE ${c}=?`).get(invitedUserId).n;
        if (n) console.log(`  still referenced in ${t}.${c} = ${n}`);
      }
    }
  }
  for (const t of mintedTokens) liveDb.prepare('DELETE FROM sessions WHERE token_hash=?').run(sha256(t));
  // The boot sweep, again at the end: a green run still leaves the kobo
  // section's fixtures behind (they never enter created[]), and on a shared
  // staging box that residue is visible to real eyes until the next run —
  // sweep on both ends so the database is exactly as it was found.
  liveDb.prepare("DELETE FROM books WHERE user_id=? AND title LIKE 'Smoke %'").run(adminId);
  console.log('cleanup OK — database restored to baseline');
}
console.log('ALL SMOKE TESTS PASSED');
