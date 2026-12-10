# 📚 InkHearth

A self-hosted home for your reading life. Log everything you read **and** listen to,
rate it with S–D tier lists, watch years of reading turn into statistics that actually
mean something — and share the journey with the people you live with (or just swap
book recommendations with). Your server, your data, no subscription.

**The idea in one sentence:** audiobooks are reading — InkHearth counts them
equally, in one "words read" number, and then makes that history useful: statistics,
tier lists, a to-read queue, taste-matched recommendations, and a private social
layer for your own circle of readers.

See [PLAN.md](PLAN.md) for the product plan and decision log, and [CHANGELOG.md](CHANGELOG.md) for release notes.

## Screenshots

*Captured from a seeded demo household:*

| The Hearth (Dashboard) | Tier Board |
|---|---|
| ![The Hearth dashboard](docs/screenshots/hearth.png) | ![S-D Tier Board](docs/screenshots/tier-board.png) |

| Library | Unified Search |
|---|---|
| ![Library table and filters](docs/screenshots/library.png) | ![Unified shelf and catalog search](docs/screenshots/search.png) |

## What it does

**Track — logging a book takes ~15 seconds**

- Search a title (Google Books, Open Library and Hardcover, merged and ranked) —
  cover, series, page count, genres and moods fill themselves in. Or 📷 scan the
  barcode on a paper book.
- Reads and listens are equals: every entry carries a format, a medium
  (physical / ebook / audiobook / library — or your own, like "graphic
  audio"), a tier rating (S–D), an optional separate narration rating, and
  optional dates, notes and tags. DNFs count too, proportionally.
- Import stamped everything with the import day? Tick rows in the Library
  (or the header ☑ for everything shown) and **set read date unknown** — or
  type a year and **set year** to land them roughly — in one go. Entries and
  ratings stay; they just stop claiming a precise finish date.
- Books Hardcover doesn't list at all (novellas, niche editions) can be marked
  **No HC profile** in their detail panel — they stop flagging "needs
  re-pull", and a re-pull then fills any missing cover/pages from Google
  Books instead.
- **Custom covers** — every book panel has a 🖼 **Different cover** picker
  (Hardcover editions, Audible, Google Books, Open Library, an `https://` image
  URL, or a local upload). Picked covers are saved locally and locked so future
  metadata re-pulls never overwrite them.
- **Audiobookshelf, linked to you** — link your own ABS account (Account →
  Audiobookshelf) and your listening progress tracks itself: part-listened
  books appear on your dashboard with live percentages and finishes date
  themselves on sync (hourly, or 🔄 Sync now). Sharing one ABS server with the
  household? Everyone can enter the same details — progress stays per person.
  Deleting an ABS-synced book keeps it deleted (undoable under Account →
  Audiobookshelf).
- **KOReader, pushed from the e-reader** — InkHearth speaks KOReader's
  progress-sync protocol: Account → KOReader gives you an address, username
  and one-time key for the reader's *Progress sync* plugin, and the device
  pushes its position as you read (with the plugin's *Send document metadata*
  switch on in *Tools → Progress sync*, books match themselves; older builds
  without it and any unmatched books wait under *Unrecognized books* for a
  one-time mapping).
- **BookBridge, read from the same server** — run
  [BookBridge](https://github.com/cporcellijr/bookbridge) beside InkHearth?
  Mount its database read-only (`docker-compose.bookbridge.yml`), each member
  links their BookBridge user under Account → BookBridge, and e-book progress
  arrives on its own — devices stay pointed at BookBridge, which is never
  written to. Books BookBridge already matched to audiobooks keep arriving
  the Audiobookshelf way, so nothing counts twice.
- A now-reading hero sits on the dashboard: progress bar, estimated hours/pages
  left, one-tap **+10% / Finish / DNF / Pause**.
- A TBR queue with a ⭐ next-up, "in the mood for…" chips, a 🎲 surprise-me, a
  **Collapse series** toggle (showing only the next unread volume per series),
  and image or Markdown text exports.

**Remember — your history becomes answers**

- Dashboard: books, words, pages and hours; monthly pace; a GitHub-style
  activity heatmap; reading streaks; yearly goals with progress rings; momentum
  vs your 3-month pace; breakdowns by format, genre, author, narrator, tier,
  tag and mood. Every section is toggleable per user.
- Library & Tier board filtering: narrow your Library by tier, format, author,
  tag, mood, or genre, and filter any Tier board by author or genre. Tier board
  exports come in PNG image or Markdown text format (with word-count totals and
  one-click copy).
- Year in review: a full stats page per year plus a slide-deck **story mode**
  you can export as an image.
- Series journey: "4 of 6 · next: *Dark Age*" — the next installment is one tap
  from your TBR.
- Your **average rating** across all rated books (weighted D=1 … S=5, shown as
  "B (3.4)") — and, on the Members page, everyone's, so the household can see
  who rates generously and who's a harsh grader.

**Discover — recommendations that know your tiers**

- The **For you** page builds a taste digest from your tiers, series, DNFs and
  narrators, asks an LLM for candidates, then **verifies every pick against
  Hardcover** so no ghost titles slip in. Dials for adventure level, length,
  series vs standalones and count; "Not for me" steers future runs.
- Works with the host's shared key, or your own free
  [Google AI Studio](https://aistudio.google.com/apikey) key (Account →
  Recommendations — free, no card, quota is yours alone; the in-app guide walks
  you through it).

**Together — social, but only with your people**

- Every account gets an invite link, its own private library, and an avatar —
  upload a photo or wear one of the house's hearth portraits. Invites are
  personal one-liners, or community links with a handful of uses you can post
  to your people and share around until the spots fill up.
- **Members**: browse everyone's shelf, recent activity, and per-member profiles
  with series rollups.
- **Reading together**: star your people (a private friends circle) and their
  in-progress books appear with live progress bars — see the household moving
  through the same series, and queue anything that looks good with one tap.
- **Compare**: consent-gated taste comparisons — a **Reading Chemistry** score
  with per-genre chemistry bars (shared ratings calibrated to how generously
  each of you rates overall; small overlaps stay near the middle), per-book
  rating deltas, series agreement, and this year's race (books / words / hours /
  streak) — plus read-only views of each other's tier boards and a PNG export.
- The activity feed knows your shelf: "finished *X*" rows flag when the book is
  already in your TBR and offer a one-tap **TBR it too**.
- **Club life**: raise a poll from everyone's TBR next-ups, crown the winner,
  and turn it into a **readalong** — a pace wall with everyone's progress
  chipped ahead / on pace / behind, the book's chatter thread built in. Every
  book has one chatter thread per work, percent-gated so nobody spoils a page
  you haven't reached.
- **Discord announcements** (optional): point `DISCORD_WEBHOOK_URL` at a
  channel and finishes + deliberate starts are announced automatically, batched
  per reader so a logging spree posts once instead of flooding the channel.

**Yours — private by default, boring to operate**

- One container, one SQLite file. No telemetry, no accounts on anyone else's
  platform — catalog metadata is looked up from public sources when you save,
  and that's all that leaves the box.
- Two privacy switches, honestly scoped: *public profile* (appear on the
  Members page) and *share my tiers* (allow comparisons). Nothing else — dates,
  notes, formats, TBR — ever crosses accounts.
- **Wear your colors**: choose Warm, Classic, or build your own 7-color Custom
  palette under Account → Style.
- Silent nightly backups, per-account point-in-time restore (admin), a
  one-click **download my data** JSON export, and a **Goodreads CSV export** in
  Memory lane so your reading history is never trapped.
- Installable PWA: add to home screen, browse offline.

## Bring your history

| Source | How |
|---|---|
| **Goodreads** | Export your library CSV (My Books → Import/Export) and upload it. Star ratings map onto S–D tiers, shelves become tags, books are verified against Hardcover, re-uploads can't double-count. You can also export back out to Goodreads CSV anytime from Memory lane. |
| **StoryGraph** | Upload your StoryGraph CSV export (Manage Account → Export StoryGraph Library) — star ratings, dates, tags, moods, and reviews carry over. |
| **Libby** | Upload your Libby reading timeline export (JSON/CSV) to import past library loans and listens. |
| **Kobo** | Upload the device's `KoboReader.sqlite` (reading progress suggests finished/reading), then optionally keep the device linked so new progress syncs itself. |
| **Audible** | Audible has no export button, so use any helper app (Libation, OpenAudible, the Audible Library Extractor extension, Amazon's data archive) and upload the file (CSV, JSON, or XLSX). The app never sees your Amazon login. |
| **Audiobookshelf** | Link your personal ABS account under Account → Audiobookshelf for automatic hourly progress sync, or run an admin pull for full library runtimes, narrators, and covers. |
| **Paper books** | Barcode scan or a 15-second search; or backfill past reads in Memory lane with just title + year + tier. |

## Quickstart

You need Docker (with the compose plugin), or Node 24+ for bare-metal. No
configuration is required for a first boot — every setting has a default.

```bash
git clone <this repo> && cd inkhearth
docker compose up -d --build
docker logs booktracker      # grab the one-time admin claim link
```

Open the claim link (it looks like `http://localhost:3222/#invite/…`) and set
the admin account’s name and password. That’s the whole first boot. To invite
your household: admin → name menu (top right) → **Invites** → create link (shown
once, works for exactly one signup, revocable). Forgot-password links come
from the same page; there is no email flow by design.

Reading `docker logs` from another machine? Swap `localhost` in the claim
link for that host’s address (the log line says so too).

**On your LAN instead of localhost**: the published port binds to loopback by
default (plain HTTP shouldn’t face the network — put https in front for real
ingress). For quick LAN access set `LISTEN=0.0.0.0` in `.env`, then
`docker compose up -d` again.

Bare-metal works too — same first boot, same claim link in the console:

```bash
npm install        # Node 24+ required (built-in node:sqlite)
npm start          # → http://localhost:3222
```

## Integration walkthroughs

All integrations are optional — skip anything you don't use.

### Audiobookshelf (live listening progress)
1. **If ABS is on public HTTPS:** each member simply goes to **Account → Audiobookshelf**, enters the ABS URL + their ABS API token, picks their library, and clicks **Link**.
2. **If ABS is on plain HTTP / same Docker host:** add the network overlay and allowlist the origin in `.env`:
   ```env
   ABS_NETWORK_NAME=audiobookshelf_abs-network
   ABS_LINK_ALLOWLIST=http://audiobookshelf:80
   ```
   Then start with:
   ```bash
   docker compose -f docker-compose.yml -f docker-compose.abs.yml up -d --build
   ```
   Members can then link their own ABS accounts under **Account → Audiobookshelf**. Progress syncs every hour (or on demand via **Sync now**).

### KOReader (e-reader progress sync)
1. In InkHearth, open **Account → KOReader** and click **Connect**.
2. Copy the **Sync server URL**, **Username**, and **one-time Key** shown on screen.
3. On your e-reader in KOReader, open the **Progress sync** plugin, paste those three values into *Custom sync server*, and turn on **Send metadata** so InkHearth can automatically match books to your shelf.
4. Any book without metadata appears under **Unrecognized books** on the same Account card for a one-time mapping.

### BookBridge (read-only e-book sync)
If you already run [BookBridge](https://github.com/cporcellijr/bookbridge) on the same Docker host, InkHearth can read its SQLite database read-only — your devices stay pointed at BookBridge, and BookBridge is never modified.
1. Point `.env` at your BookBridge data folder (the folder containing `database.db`):
   ```env
   BOOKBRIDGE_DATA_DIR=/path/to/bookbridge/data
   ```
2. Start InkHearth with the BookBridge overlay (combine with `docker-compose.abs.yml` if you use both):
   ```bash
   docker compose -f docker-compose.yml -f docker-compose.abs.yml -f docker-compose.bookbridge.yml up -d --build
   ```
3. Each member opens **Account → BookBridge**, enters their BookBridge username, and links. Books BookBridge has already aligned with Audiobookshelf stay on the ABS sync so nothing double-counts.

### Discord announcements
1. In Discord, open your channel's **Settings → Integrations → Webhooks**, create a webhook, and copy its URL.
2. Add it to `.env` (with an optional public link back to your instance) and restart:
   ```env
   DISCORD_WEBHOOK_URL=<paste the webhook URL you copied>
   DISCORD_APP_URL=https://books.example.com
   ```

## How it’s built

One Express server, one SQLite database (WAL mode) in `./data`, migrations
run on boot, background jobs in-process, and a no-build vanilla-JS SPA under
`public/`. Two npm dependencies, stdlib-first everywhere else.

## Configuration

Optional — `cp .env.example .env` if you want to configure anything; every key has a default:

| Key | Purpose |
|---|---|
| `PORT` | HTTP port (default 3222) |
| `BT_DB_PATH` | Where the SQLite database lives (default `data/booktracker.db` — inside the `./data` volume in Docker). Point elsewhere for scratch copies. |
| `LISTEN` | Interface the published Docker port binds to (default `127.0.0.1`; `0.0.0.0` exposes plain HTTP to your LAN — prefer https). |
| `COOKIE_SECURE` | `1` when serving over https (tunnel/deployment) so the session cookie carries the Secure flag. Leave empty on plain-http localhost. |
| `TRUST_PROXY` | `1` when the app runs behind a reverse proxy (nginx/caddy/tunnel), so the login rate limit keys on the real client IP instead of the proxy's. Leave empty on direct access. |
| `HARDCOVER_TOKEN` | [hardcover.app](https://hardcover.app) API token (free). Fills missing page counts and real audiobook runtimes, series, genres and moods. |
| `HARDCOVER_TOKEN_2` | Optional second [hardcover.app](https://hardcover.app) token (e.g. a friend's account lending capacity). The first token's quota burns down; when it hits its 5,000/day free-tier cap this one takes over automatically until it resets. |
| `LLM_BASE_URL` / `LLM_API_KEY` / `LLM_MODEL` | Server-wide key for **For you** recommendations (OpenAI-compatible; free Google AI Studio works — guide in PLAN.md). Members can add personal keys in Account, which take priority. |
| `ABS_URL` / `ABS_API_TOKEN` / `ABS_LIBRARY_ID` | Audiobookshelf — powers the admin library pull (runtimes, narrators, covers). |
| `ABS_LINK_ALLOWLIST` | Admin-sanctioned Audiobookshelf origins (comma-separated, e.g. `http://192.0.2.9:13378` — a documentation address) that skip the member-server rules — the http/LAN escape hatch. Members can otherwise link any **https://** ABS server that resolves publicly; their server must be reachable from *this app's* server. |
| `ABS_SYNC_HOURS` | Hours between automatic per-member ABS syncs (default 1; `0` = manual "Sync now" only). |
| `BOOKBRIDGE_DB_PATH` | Path to BookBridge's `database.db`, typically a read-only mount via `docker-compose.bookbridge.yml`. Unset (the default) hides the BookBridge card entirely. |
| `BOOKBRIDGE_SYNC_HOURS` | Hours between automatic BookBridge pulls (defaults to `ABS_SYNC_HOURS`; `0` = manual "Sync now" only). |
| `ABS_NETWORK_NAME` | Pre-existing Docker network to join (via `docker-compose.abs.yml`) when an Audiobookshelf stack or https tunnel should reach the container by name over plain http. |
| `DISCORD_WEBHOOK_URL` | The town crier: a channel webhook URL (channel ⚙️ → Integrations → Webhooks). Finishes and deliberate starts are announced; empty = off. |
| `DISCORD_BATCH_SECONDS` | How long a member’s announcements gather before one post (default 60 — a finishing spree is one shout, not thirty-seven). |
| `DISCORD_APP_URL` | Public URL of your instance, linked from gathered posts ("check them out on InkHearth") to the reader’s shelf. |
| `COVER_PROXY_EXTRA_HOSTS` | Extra cover-image hosts the board-export relay may fetch from, beyond its built-in public CDNs (Hardcover, Open Library, Google Books). Comma-separated `host` or `host:port` — same idea as `ABS_LINK_ALLOWLIST`. |
| `INSTANCE_LABEL` | Shown in the tab title and header ("STAGING") when running two instances side by side. |
| `KOBO_SYNC_HOURS` | Hours between automatic Kobo device polls (default 6; `0` disables). |
| `BACKUP_HOURS` / `BACKUP_KEEP` | Silent nightly snapshot cadence and how many auto-snapshots to keep (defaults 24 / 60). |
| `CLEANUP_HOURS` | Nightly janitor — expired sessions, day-old uploads (Kobo device databases carry live sync credentials), stale `data/tmp` (default 12; `0` disables). |
| `GENRE_SYNC_HOURS` | Hours between background genre-vocabulary reconciliations (default on; `0` disables). |
| `STREAK_TZ` | Timezone streak days key on (IANA name, e.g. `America/Toronto`). Unset = UTC, which breaks evening readers’ streaks. |
| `GOOGLE_BOOKS_API_KEY` (+`_2`) | Free-tier Google Books keys — restore Google as a dependable search fallback (keyless quota 429s on shared IPs); the second key takes over when the first burns its quota. |

## Word math, honestly

No public book API exposes real word counts (verified against Hardcover's
schema), so words are estimates: pages × 275, audio runtime × ~9,300 words/hour,
flagged `≈` in the UI. Audio counts at 1× playback speed — listening faster
doesn't inflate your total. DNFs count proportionally — abandoned at 40% counts
40%. Books with no length data still count as read, with a nudge to add pages or
runtime for word credit.

## Deploying for real

- All state lives in `./data` (SQLite + covers) — back that directory up, or
  rely on the built-in snapshots in `./backups`.
- The app process always runs unprivileged (UID 1000). The container starts
  as root for one heartbeat so the entrypoint can fix bind-mount ownership
  (Docker creates missing `./data` / `./backups` as root; it also heals volumes
  written by older root-running containers) and then drops to `node` before
  the server starts.
- **Behind an https tunnel**, set `COOKIE_SECURE=1` before starting. Any
  reverse proxy works; for Cloudflare tunnels point an ingress hostname at the
  container's port — e.g. `http://booktracker:3222` when cloudflared shares
  the app’s Docker network — add `docker-compose.abs.yml` to your compose
  command to join one. The default port binding is loopback only for exactly
  that
  reason: the tunnel never needs the host port, and nothing else on the LAN
  should get a plain-HTTP copy of the app.
- **Updates**: `git pull && docker compose up -d --build` (include any overlays
  you use, e.g. `-f docker-compose.yml -f docker-compose.abs.yml -f docker-compose.bookbridge.yml`).
  The PWA picks the new version up on the next refresh (network-first service
  worker; an "app was updated" toast confirms).
- Want a second, isolated instance for testing updates before they go live?
  `docker-compose.staging.yml` runs the same image against a separate
  `./data-staging` volume on port 3223 — published on loopback plus your
  `LAN_IP` from `.env`, so tunnel-free validation at `http://<LAN-IP>:3223`
  keeps working while every other interface stays closed.

## Development

```bash
node scripts/smoke-test.js   # delta-based API test, safe against live data
```

PRs and forks welcome — the codebase is deliberately small and readable: one
Express server (`server/index.js`), a migration runner (`server/db.js`), an
in-process jobs system, and a no-build vanilla-JS SPA under `public/`.

Licensed under the [GPL-3.0-or-later](LICENSE).
