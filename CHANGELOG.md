# 📖 InkHearth — Patch Notes

> New builds land here. Self-hosted — refresh the tab after an update and you're on the latest.

---

## ✨ Update 5.43 — December 20, 2026 · "Year's End"

- **2026 Year in Review & Wrapped Story Mode.** Year in Review now reveals your **Reader Archetype**, a cover-art **Crown Jewels** shelf of top-rated finishes, **Highlights & Records** (first/last finish, longest/shortest, fastest read, publication time-travel span, favorite finish day, busiest day), your year's **Reading Calendar & Longest Streak**, **Goals & Series Milestones**, and **Year-over-Year deltas**. Story Mode gains a segmented progress bar, edge-tap/swipe/keyboard navigation, cover galleries, and an interactive **Share Card Studio** exporting theme-matched Square (1:1), Story (9:16), and full-year **Reading order** covers-only PNG walls (oldest → newest) with your real book covers — plus a dismissible seasonal Wrapped banner on the Hearth in December and early January.
- **Goals v2 & 2027 planning.** Dedicated **Goals** tab (`#goals`) with year-scoped targets (including planning 2027 ahead), clickable Quarterly (`Q1`–`Q4`) and Half-yearly (`H1`–`H2`) checkpoints with yearly progress bars, opt-in *Include audiobooks* / *Include reading* toggles, Hardcover-backed series goals, inline editable series totals (`of [total]`) shared across Book Modal / Series Journey / Goals, custom checklists, **🏆 Goals Achieved** archive, and an anonymous InkHearth community year counter.
- **Multi-author, multi-series & smarter metadata management.** Co-authors receive full stats credit and individual clickable filters; books support multiple series memberships with cross-shelf Series Journey credit; single-book `↻ Re-pull data` polls Hardcover, Google Books, Open Library, Audible/Audnexus, and Apple Books in parallel with quota-resilient SQLite caching (stale-grace fallback, cache-only cooldown degradation, and Open Library caching), cross-provider agreement, and an inline conflict picker. Book modals add **🔍 Search & Re-match** (candidate confidence badges, Hardcover unlink, side-by-side field diff with cosmetic-diff filtering and cross-provider cherry-picking), **per-field locks** (`🔓`/`🔒`) protecting manual edits from re-pulls and bulk jobs, persistent **ISBN-13 & ASIN** (carried into Goodreads CSV exports and Audnexus lookups), and a smarter cover picker with Apple Books and live `W×H`/aspect-ratio badges. Library adds a **Missing metadata** filter, query-scoped **Bulk edit metadata** (`add`/`remove`/`replace` on tags, genres, moods, series, author), and self-service **Find duplicates** with merge previews. Unified search hydrates matching household works with consensus metadata.
- **BookOrbit sync & Discord refinements.** Link a BookOrbit read-only API key under *Account → BookOrbit* for hourly ebook/Kobo progress sync; sync pollers (ABS, BookBridge, BookOrbit, Kobo) now announce fresh reading starts in Discord; and finish bursts switch to a 15-minute sliding spree window after 3 finishes.
- **Circle ratings in book modals, saved palette presets & live page %.** Own, member, and catalog modals now display finished ratings & DNF chips from your circle or all public members (*Account → Ratings in book modals*), plus quick-log *▶ Start Reading* and *✅ Log read / listen* buttons. Save up to 4 named custom colour palettes in *Account → Style*; editing a book's `page_count` automatically recalculates live reading %; default AI recommendations model updated to `gemini-4-helium`.
- **Tier board, TBR, mobile drag & DNF badges.** Drag-and-drop now works while filtered on the Tier board, reorders your TBR queue, and supports mobile touch drag-and-drop. Tier board adds multi-select Author/Genre/Year filters, uniform 2:3 cover cropping, adaptive cover sizing, and a 4-column list in PNG exports. Books you set down wear an inline 🚫 DNF badge across Library, member shelves, and the newly all-column-sortable Year in Review table.
- **Admin Library Health & repair tooling.** `#admin` gains interactive health drill-downs (missing covers, missing length data, genres/moods/pub year, unmatched Hardcover, legacy series, per-member duplicate groups with 3+ copy support and series-order safety), dry-run job previews before firing the zero-Hardcover-quota **Free multi-source gap fill** or Hardcover backfill, instant local legacy-series sync, atomic duplicate merging with side-by-side merge previews, cache/janitor housekeeping controls, and all 5 sync providers (Kobo, ABS, BookBridge, BookOrbit, KOReader) in the Devices card.
- **Under the hood (Audit Round 3 + Frontend Modularization):** unified IPv4/IPv6 SSRF & redirect protection across LLM endpoints, sync links, and cover proxy; tightened private-profile enforcement across chatter, polls, avatars, and notifications; password changes revoke other active sessions; BookOrbit re-reads no longer re-close against prior finishes; DNF word counts, custom series-total goals, and atomic `SAVEPOINT` transactions fixed; service worker cache isolation tightened; migrations 70–71 add 10 hot-path indexes, sync retry throttling, and `locked_fields`/`isbn13`/`asin`; frontend monoliths split into focused modules with invisible keyboard/ARIA accessibility polish.

## 📖 Update 5.42 — November 30, 2026 · "By the page"

- **Track physical reads by page number.** Under *Account → Style → Reading progress*, switch between **% Percent** and **📖 Pages**. In Pages mode, type the page you're on and your dashboard hero displays `x / y pages (Z%)` with exact pages left and updates the progress bar automatically — no mental math required. Audiobooks and books without a page count still use percentages, and everyone else across the app still sees percentages.
- **Cleaner Reading together.** Paused books and reads untouched for more than 30 days now step out of the *Reading together* strip (your own dashboard hero keeps them so you can Resume, Finish, or DNF anytime), and each member's active reads sort by most recently updated first.
- **Smoother KOReader sync.** Books auto-created by KOReader now pull their cover, page count, genres, and metadata automatically right away without needing a manual re-pull; live KOReader pushes that start a new book now announce in Discord; and the *Account → KOReader* setup instructions now name KOReader's exact **Send document metadata** switch in *Tools → Progress sync*.

## 📖 Update 5.41 — November 29, 2026 · "Second wind"

- **Finishing a re-read actually finishes.** Picking a finished book back up used to leave the dashboard card stuck near the end no matter how far you got — the app saw an old finish already logged and wouldn't touch anything. A finish now closes the open re-read properly, dated that day, with your original finish left exactly as it was. Works the same for audiobookshelf syncs and e-reader pushes.
- **Finish notifications open the real thing.** Clicking a friend's "finished …" nudge now opens their book — cover, tier badge, series and all — instead of a bare listing. Public-profile readers only, same as the Members page.
- **Audiobookshelf adopts, not duplicates.** If a book was already on your shelf (Goodreads, Kobo, a manual add, or a BookBridge e-book) when it shows up in your ABS library, the sync now attaches the item to your existing book instead of creating a twin.
- **Under the hood:** stricter security headers on every page; per-account restore now covers every sync link table without disturbing shared social rows; Kobo uploads stream instead of buffering; the dormant Storyteller Selection code is gone (git history keeps it if ever wanted); and the README gained step-by-step integration walkthroughs.

## 🌉 Update 5.40 — November 28, 2026 · "Toll-free"

- **InkHearth can read along with BookBridge.** Run [BookBridge](https://github.com/cporcellijr/bookbridge) on the same server? Mount its database read-only (`docker-compose.bookbridge.yml`), link your BookBridge user under Account → BookBridge, and your e-book progress tracks itself — your devices stay pointed at BookBridge, and BookBridge itself is never written to. Books BookBridge has already matched to your audiobooks keep arriving the Audiobookshelf way, so nothing counts twice; anything that can't be placed by filename waits under "Unrecognized books" for a one-time mapping.

## 📖 Update 5.39 — November 25, 2026 · "Page turner"

- **KOReader reads now sync themselves.** InkHearth can be your e-reader's progress-sync server: Account → KOReader hands you an address, a username and a one-time key to paste into KOReader's *Progress sync* plugin, and from then on the device pushes its position as you turn pages — part-read books show on your dashboard with live percentages, and finishes date themselves. Turn on the plugin's *Send metadata* switch and books are recognized automatically; anything it can't place waits under "Unrecognized books" on the same card for a one-time mapping. Reading on several devices? They pull the position back from here too.

## 🏠 Update 5.38 — November 24, 2026 · "Open house"

- **Invite links the whole room can share.** The invites page grows a *uses* dial: leave it at 1 and the link stays a personal one — one person, one claim, like always. Turn it up and it becomes a community link: one address you can post to your people and pass around, good for the first N to claim it. The invites page counts them down as they arrive ("used 3 of 10", then "full"), revoking still works while a link has claims left, and minting a fresh one is one click.
- **A fix you'll hopefully never notice.** Two members could quietly end up with the same name — the "that name is taken" check had never actually been wired to the database, and a duplicated name locked the second account out at its next sign-in. Names are now enforced unique (case-insensitive) by the database itself, on signup and on rename alike.

## ⚰️ Update 5.37 — November 24, 2026 · "Gone for good"

- **Deleting an audiobook stays deleted.** Until now, a book that came in through the Audiobookshelf sync would quietly come back the next time the sync ran — ABS still had it, so InkHearth helpfully re-added it, progress and all. Deleting one now leaves a note to leave it out, and the sync respects it. Changed your mind? *Account → Audiobookshelf* lists what's being kept out, and one tap lets it back in — the next sync brings the book right back.

## 🎭 Update 5.36 — November 24, 2026 · "By genre"

- **Filter your tier board by genre.** The board's ▽ Filter row grows an *All genres* dropdown beside the author one — pick a genre to narrow the board to its books, on your own board or on a member's. A book with several genres matches each of them; books with no genres sit the filter out. The exports follow the filter like always, so the header counts what's on the list.

## ⚖️ Update 5.35 — November 24, 2026 · "Weighing in"

- **A tier list export says how many words it stands for.** The header on the tier board's image, list and text exports now reads like "24 books · ≈8.42M words · Nov 24, 2026". The count is just the books on the list, so the "of 188 books" tail is gone, filter or no filter. Words are estimates, as everywhere else in the app: pages × 275, or audio runtime at 9,300 words an hour. A book with no length data adds nothing.

## 📝 Update 5.34 — November 23, 2026 · "In so many words"

- **A text copy of your exports.** The tier board and the TBR queue each have a new *Export as text* button beside the image one. It saves the same list as a Markdown file — same tiers, same order, same series roll-up — and the toast's *Copy* button puts it on your clipboard for pasting under the picture in a post.
- **Two small fixes.** An author filter on the tier board no longer carries over to another member's board and hides their books. With *Collapse series* on, the TBR image now keeps its series badge and book count, the same as with it off.

## 📤 Update 5.33 — November 23, 2026 · "Return to sender"

- **Take your library back out.** Memory lane now has an *Export to Goodreads* card — every finished book as a CSV in Goodreads' own shape, ready for My Books → Import and export. Ratings travel back the way they arrived (S→5 … D→1), re-reads fold into one row with the latest date and a Read Count. No ISBNs on file, so Goodreads matches on title and author — glance over its preview before you commit, and fix any wrong editions there.

## 📚 Update 5.32 — November 21, 2026 · "Next in line"

- **Collapse series in your TBR.** A new 📚 Collapse series toggle trims the queue to what is actually next: each series shows only its next unread volume, with a “+N queued” pill naming what got hidden (and a ⭐ if your next-up pick is inside). The exported image rolls up the same way. Per-device, off by default.

## 🏠 Update 5.31 — November 20, 2026 · "Front door"

- **Self-hosting is a one-liner now.** Clone, `docker compose up -d --build`, open the claim link from the logs — no .env, no networks, no permission ceremony (the container fixes its own volume ownership at boot, then drops back to unprivileged). The README grew a real Quickstart, the config sample lists every key, and the landing page shows the app itself in screenshots.

## 🔎 Update 5.30 — November 20, 2026 · "By author"

- **Filter your library by author.** A new All-authors dropdown sits beside the tier and format filters — pick a name to narrow the table to their books, pick “All authors” to widen it back. The list builds from whatever the current search returns, so it never filters itself away.

## 🔔 Update 5.29 — November 12, 2026 · "The town crier"

- **Finishes can ring out in Discord.** Wire a channel webhook (channel ⚙️ → Integrations → Webhooks) and every finish is announced — tapped in the app or first spotted by an Audiobookshelf sync. Off by default; nothing is set up, nothing posts.
- **A finishing spree is one shout, not thirty-seven.** Finishes gather for a minute per reader, then leave as a single post — "37 books finished — *A*, *B*, *C*, and 34 more — check them out on InkHearth", linking straight to their shelf. One lonely finish still gets its own moment.
- **Starting a book speaks up too.** ▶ Start Reading and logging a current read announce themselves the same way. DNFs stay private, imported back-catalogs never shout, and background sync progress stays quiet — only deliberate starts make noise.

---

## ⭐ Update 5.28 — October 19, 2026 · "The last page"

- **Finishing asks the natural next question.** Mark a book ✅ Read and a ⭐ Rate it offer follows — one tap opens the fresh entry's form with the tier picker front and centre. From the hearth's Finish button it arrives as a proper prompt that waits for you: Rate it, or Later. The same offer rides the toast on the panel's ✅ Read and the other read-logging paths (copying a friend's book, accepting a recommendation).
- **Start reading straight from search.** The catalog panel for a book nobody here owns ("Not on any shelf here yet") gains ▶ Start Reading beside Add to TBR — shelves it and opens a reading entry in one tap, ready for the hearth's In-progress card.
- **Titles lead somewhere.** Book names in the Reading-together card and at the top of every book panel are links now — tap one to run the title search and see at a glance who here has it and how they rated it.

---

## 🪜 Update 5.27 — October 19, 2026 · "The full ladder"

- **Series journey tells the truth about your shelf.** A book Hardcover files on the wrong series page no longer vanishes from your ladder — your own shelf completes it, in order, so Path to Ascendancy reads 4 of 4 instead of a stub claiming "you're up to date". Same-name series you provably own merge into one ladder, and a re-pull no longer renames your books onto Hardcover's duplicate series rows.

---

## 🔎 Update 5.26 — October 19, 2026 · "Home ground"

- **Search starts at home.** The search page now answers from the household's own shelves first — complete, in series order, with everyone's chips — and the catalogs (Hardcover, Google Books, Open Library) fill in everything nobody here owns, ranked as always. When a shelf copy is missing a cover or year, the catalogs quietly back it up. A series you own reads 1, 2, 3, 4 even if the world's data disagrees.

---

## 🖼 Update 5.25 — October 18, 2026 · "By its cover"

- **Pick the cover you want.** Every book's panel grows a 🖼 Different cover button beside Re-pull data: search Hardcover's editions, Audible, Google Books and Open Library in one grid, paste an https image address, or upload your own. The pick is downloaded and stored on the server, so it can never break or silently change, and metadata re-pulls keep it — unlock + re-pull returns to Hardcover's choice.

---

## 🧹 Update 5.24 — October 17, 2026 · "Tidy desk"

- **The Admin page fits a glance.** Its cards pair up side by side, hearth-style, instead of one long scroll — who's in beside their sessions, recent logins beside jobs, member requests beside the announcement box, devices beside library health. Integration health (Hardcover, Audiobookshelf, the LLM key) rides the top row next to uptime, so anything amiss leads the page.
- **Older events fold away.** Logins, jobs, sessions — even the member roster — show the newest few; "▸ Show N older" brings the rest back. Failed sign-ins and errored jobs wear their count right in the heading, so nothing hides in the fold.
- **No more squished rows.** Times, devices and addresses keep to one line — "Windows · Edge" instead of the whole mouthful, a long IP trims itself — and the full value waits on hover.

---

## 🎨 Update 5.23 — October 17, 2026 · "Wear your colors"

- **Your own palette.** Account → Style grows a 🎨 Custom option: seven colour slots (background, panels, borders, text, muted text, accent), each a picker and a paste-a-code box, with a live preview as you go — Save makes it yours on every device. Colour values only, so a palette can never be anything but a palette; button text picks whichever shade stays readable on your accent. Warm and Classic stay one click away, and your saved palette waits if you switch back.

---

## 📣 Update 5.22 — October 16, 2026 · "Say their name"

- **Call someone over.** Type @ while chatting about a book and the household appears — pick a name and it lands in your comment as a highlighted tag. They get one pointed ring on the bell ("tagged you on…"), and the comment sits at the top of their Chatter by the Fire card until they've actually laid eyes on it.
- **The gate keeps its word.** Tag someone in a spoiler from ahead of their progress and the bell still rings — but the comment stays locked until they catch up, same as every spoiler here.

---

## 🔍 Update 5.21 — October 16, 2026 · "One box"

- **One box for every book.** A 🔍 on the nav opens Search — type a title, an author, or a series and it consults the same catalogs as Log a book (same collections &amp; samples filter), then says who here already has it. Clicking a result opens the book's panel: your own copy, a member's shelf with their notes and the chatter, or the catalog details with a "log it yourself" link when nobody here has it yet.
- **In the hearth.** Tick it to search only the household's shelves — who has what and how they rated it, as full cards instead of the Members page's compact rows.
- **Every author and series is a doorway.** Author names, series names, and shelf owners in the book panels are now links — an author or series fills this same search; a member's name opens their shelf. Author and series links across the Library, profiles, Compare, TBR, and the dashboard now land here too. "Log it yourself" still takes you to Log a book.
- **Take it home in one click.** The catalog panel and a member's book panel now carry "Add to library" and "Add to TBR" whenever the book isn't on your shelf already — and the search card picks up your chip the moment you do.

---

## 🔥 Update 5.20 — October 16, 2026 · "Speak freely"

- **Spoilers gate, everything else shows.** A comment is held back only if it's marked a spoiler *and* written from ahead of where you are — a spoiler posted at 75% appears once you reach 75%. Plain comments show no matter how far ahead their author was; before, a finished reader's ordinary note was invisible to anyone still mid-book.
- **The fire keeps the whole conversation.** Chatter by the Fire shows the latest ten comments and pages back through the rest — ‹ page 1 of … › walks the older talk. Nothing was ever deleted; the card simply stopped at the newest six. Spoilers stay out of the feed until your progress earns them, with a quiet 🔒 count of what's waiting.

---

## 👍 Update 5.19 — October 16, 2026 · "The gentle nudge"

- **Bump a book up someone's TBR.** Every profile gains a "Their TBR 👍" link beside "Compare with mine" — the queue that member means to get to, each book wearing a 👍. Bumping counts on their queue and rings their bell once; one bump per book, click again to take it back.

---

## 📚 Update 5.18 — October 13, 2026 · "Book zero"

- **Series positions 0 and 0.5.** Prequels and interstitials can be shelved where they belong — "The Daughters' War" as Blacktongue #0. Positions accept 0–10000 with up to two decimals in every form, in sorting, and in the series journey.
- **Half-star imports.** Goodreads-style CSVs with fractional ratings (Fable via ShelfBridge works as-is) round onto the tiers the StoryGraph way: 4.5 → S, 3.5 → A, 2.75 → B.

---

## 🛋️ Update 5.17 — October 12, 2026 · "The common room"

The hearth grows a common room — reviews read together, conversations one click from search, and shelves that fit every screen.

- **Reviews read together.** Notes are now shared with the household by default — every review that arrived with a StoryGraph import included. Each one carries a small 🌐/🔒 toggle on its entry, for the note you'd rather keep to yourself.
- **From search, straight to the person.** Searching the shelves showed who has a book — now their name opens that person's copy: their tier, their dates, their notes, and the book's chatter thread, so "is the sequel worth it?" is one click from the search box. Spoiler gates follow your own progress, as always.
- **Shelves that fit a phone.** Your library and every member's profile now stack as cards on small screens — full titles, tidy meta lines, no more sideways scrolling.
- **Hardcover, spent wisely.** Imports fill from books already on anyone's shelf before asking Hardcover again; the free tier's 5,000-requests-a-day limit now announces itself honestly (with the reset time) instead of failing quietly; a second token can lend its quota when yours runs dry; and the admin can backfill everyone's missing page counts in one sweep or ring every bell with an announcement.
- **Streak fix.** The streak reset when you read the same book on consecutive days — each day's progress overwrote the last. Reading days are now recorded as they happen, and history was re-counted from the nightly backups back to September 7. Streak numbers may be higher than before; that is the corrected count.
- **Member profile links.** Names in "Who rates how" on the Members page now open that member's profile.

---

## 📚 Update 5.16 — October 12, 2026 · "Wherever you kept them"

The library learns one more doorway.

- **StoryGraph moves in.** Export your library from StoryGraph and bring the CSV straight to Memory Lane. Editions of the same book fold into one row, stars settle onto the tiers rounded to the nearest step, your tags travel with you — and your written reviews land right on the books they belong to, as notes on the read itself.

---

## 🔨 Update 5.15 — October 10, 2026 · "An open door"

Invites that actually open, a bell that keeps its cool, and a streak that tells the truth.

- **The bell keeps its cool.** A member who links their audiobook server used to ring the bell once per book — finish a hundred back-catalog titles and the notification wall was theirs. Now one person's burst shows at most its three newest rings (everything else still happened; it just doesn't crowd out everyone else), and the little counter agrees with what the list can actually show.
- **Notifications you can clear.** Every ring now carries a ✕ — dismiss the ones you're done with — and a 🗑 Clear all button sweeps the lot. Cleared rows stay gone.
- **The streak stops breaking on days you read.** Three quiet faults fixed: reading days were being counted on the wrong timezone's clock, so an evening session could land on tomorrow; finishing a book in-app didn't count as reading that day (the syncs' finishes did — the app's own button now counts too); and the goals card was showing a different, finishes-only streak than the one beside it. One streak, one meaning: any progress — a finish, a new start, a page-tap — keeps it alive.
- **Admin housekeeping.** The admin panel's job feed gains a "Clear finished" button and a monthly tidy-up of month-old finished jobs, and stale sync errors can be wiped from the integrations table by hand.
- **Invite links work again — and travel better.** Opening an invite while signed out used to bounce you straight to the sign-in page, swallowing the account-creation form (a background check that quietly fails when nobody's signed in was steering the page away — every browser, most visible on Safari). That hijack is fixed at the root: the sign-in redirect now leaves the signup, reset and locked-out pages alone. Invite and password-reset links also travel as plain addresses instead of #-suffixed ones, which survive browsers and chat apps that drop the "#…" part of an address; links minted before this change keep working.

---

## 🔥 Update 5.14 — October 10, 2026 · "The fine print"

The tier board's reading list learns to travel alone.

- **The book list stands on its own.** The tier board grows a "⬇ Export list only" button beside the export button: the same reading list the combined picture carries — every tier as its own colored badge, titles and authors in clean columns — but as its own, much lighter image. Post the covers picture and the list as two separate pictures, each sized just right for the chat.

---

## 🔥 Update 5.13 — October 10, 2026 · "To be read"

The to-be-read queue learns to sit for its portrait.

- **Your TBR, framed.** The queue grows its own "⬇ Export as image" button: every waiting cover in a tidy grid, five to a row — the tier board's picture, with the rankings traded for pure anticipation. Series keep their place too: however many volumes of one series are queued, they share a single tile — the first book's cover, plus a small ×N badge counting the rest — so a long-awaited saga costs one square instead of six. An active "in the mood for" filter carries into the picture, just like the board's.

---

## 🔥 Update 5.12 — October 9, 2026 · "The whole story"

The tier board's picture learns to carry words, the e-reader sync gets its third repair, a forgotten password stops being a support ticket — and the shelf tells the truth about the books that didn't get finished.

- **Export the board with its book list.** A new "Include book list" toggle beside the export button: checked, the picture gains a reading list under the covers — every tier as its own colored badge, each book's title and the author underneath, laid out in clean columns. Sized and styled for posting, and the whole shelf fits no matter how tall it grows.
- **DNF marks, right on the shelf.** The lowest tier now simply reads "Disliked" — and a book you actually didn't finish wears a small DNF badge on its cover tile, on the board and in the exported picture and list alike, so the story stays straight when you share it. (Finish the book later and the badge quietly goes away.)
- **Locked out? Your other devices can let you in.** Forgot the password while signed out everywhere? The login screen can show a six-digit code, and any device still signed in as you gets an "approve this sign-in" card — match the code, tap approve, and the locked device lands on the reset screen to pick a new password. Requests expire in ten minutes, members only ever see their own, and a wrong name never reveals whether the account exists.
- **Kobo sync, round three.** The replay that recovered lost finishes had been quietly leaving duplicate copies on the shelf when the device spelled an author its own way ("Author, Translator" where the shelf says "Author") or knew a book by a shorter title. Matching now reads authors and titles the way the device writes them, a finish can no longer be logged twice across duplicate copies, and — the big one — the sync stops discarding progress it couldn't yet place: it holds its place and re-asks on the next poll until the book resolves, instead of moving on and losing it forever. (The one member's shelf that carried the duplicates was tidied by hand first, with a backup taken.)

---

## 🔥 Update 5.11 — October 8, 2026 · "Worth framing"

The tier board gets a picture worth sharing, filters for the big shelves, and a bridge to your library's own reading history.

- **The board exports properly now.** The shareable picture used to give up: most covers came out as blank letter tiles and big tiers were chopped off with a "+28 more". Rebuilt — every book paints, tiers wrap onto as many lines as they need, covers keep their shape, and the header carries the count and date. (The app's server now fetches the covers for the export itself; some book sites refuse to let a browser reuse their images, and they were silently winning.)
- **Filter the board.** A ▽ Filter toggle adds Author and Year read dropdowns — narrow the whole shelf down to one author, or just this year's reads. The picture follows the filter. Dragging pauses while a filter is on, so an arrangement can't be scrambled by accident.
- **Import from Libby.** Library-card readers, meet the shelf: export your timeline from Libby (Shelf → Timeline → Actions → Export Timeline) and upload the CSV on Memory lane. Libby only records borrows — no ratings, no true finish dates — so you pick each book's status and format in the review list (audiobook-only publishers like Tantor and Recorded Books arrive pre-set to Listened), and read dates are estimates: borrow date + loan period, marked ~ so you can fix the wild ones.
- **The bell reads better.** Finish nudges name their book (and author) instead of a bare name-and-kind line, and every actionable row carries an inline 👏.
- **Kobo sync, round two.** Another quiet finish-loss found and fixed: a progress change that travels without a title now still finds its book, and lost finishes were recovered by a replay.
- **Smaller fixes:** phones can't pan the page sideways anymore, the tier board has a covers-only wall view, and the usual session/image-serving hardening continues.

---

## 🔥 Update 5.10 — October 3, 2026 · "Round the fire"

The household grows a club, the Kobo sync gets an honest repair, and everyone gets a face.

- **Club picks and readalongs.** Any member can raise a poll — "what should we read next?" — seeded from everyone's TBR next-ups; votes tally live, the poll's creator crowns a winner, and "I'm in" copies it onto your shelf. Crown a pick and it can become a **readalong**: set a finish-by date and the pace wall appears — everyone's progress side by side, each row chipped finished / ahead / on pace / behind against today's expected page. The book's chatter thread lives right inside the wall.
- **Chatter, per book.** Every work now has one thread across all copies of it — yours, theirs, however the editions differ. Comments carry your progress when you post; anything said past your own page stays hidden behind a "keep reading" note, and spoiler-flagged comments wait until you finish. You can cheer a finish (👏 and five of its friends), and the bell links straight into the thread.
- **Storyteller Selection.** A blind tasting flight for voices: the app rewrites one passage in the style of authors picked from your own shelves, you rank the anonymized excerpts, and the reveal tells you whose voice you were loving — next to how you actually rate their books. (Admins can also scan epubs to build flights out of real passages.)
- **Kobo cloud sync, repaired.** The sync feed turned out to speak several event shapes, and finishes arriving in one of them were being dropped on the floor — silently, for weeks. The mapper now understands every shape the feed sends, dates finishes from Kobo's own "last finished" stamp, matches titles carefully enough that re-running a sync can't mint duplicate books, and only auto-adds books you've clearly started. The dropped finishes were recovered by hand.
- **Member-linked audiobook servers face a higher bar.** Custom server links must now be https on a public hostname, with redirects re-checked — the admin's allowlist stays the way in for home-network addresses.
- **Smaller fixes, worth their ink.** The dashboard's chatter card stopped showing broken avatars and rows that just said "a book"; the Members "who rates how" list carries the same ☆/⭐ circle-star toggle as the cards below it; streaks count their days in your timezone instead of UTC.
- **Everyone gets a portrait.** No photo? Wear one of the five hearth icons — the fireplace, the lantern, the open book, the book pile, the tea. New members are assigned one automatically; Account → Hearth portraits to choose yours (or hand it back to the house), and an uploaded photo always wins while it's there.

---

## 🧹 Update 5.9 — September 22, 2026 · "Tidy house"

Round two of the audit fixes — nothing you'll see while clicking around, but the app stops hoarding and stops trusting strangers' URLs.

- **A nightly janitor.** Expired login sessions, uploaded Kobo e-reader databases (which carry live sync credentials!) and stale temp files used to accumulate forever. They're swept twice a day now, with a 24-hour grace so nothing in active use gets touched.
- **Members can only link Audiobookshelf servers the admin sanctioned.** The "link your server" box used to fetch any URL a member typed — a window into the home network, with error details read back. It now accepts the admin's own ABS plus whatever the admin adds to `ABS_LINK_ALLOWLIST` (e.g. your own offsite shelf); anything else gets a clear "ask the admin" message. Already-linked servers sync unchanged.
- **The container no longer runs as root.** It shares a Docker network with the rest of the media stack; a compromise used to land with root privileges. One-time side effect handled on deploy: data directories chowned to the container's unprivileged user.
- **Small hardening:** the last unescaped field in the book panel is escaped, and CI now fails on any high-or-worse dependency advisory instead of nobody noticing.

---

## 🧱 Update 5.8 — September 22, 2026 · "Load-bearing"

No new buttons — the ones you already have get faster, safer, and impossible to silently break.

- **Deleting a reading entry now has an Undo.** Tap the ✕ and the entry vanishes — but for six seconds the toast offers to bring it back. The row itself is never destroyed-and-recreated, so entry order and "latest entry carries the rating" can't drift. (Closing the tab mid-countdown still sends the delete — you meant it.)
- **The dashboard hero doesn't blink anymore.** −10% / +10% / Pause redraw just the hero card: no flash, no lost scroll position, and the button keeps focus so you can tap-tap-tap through a chapter. Finish and DNF keep the full-page refresh — every number on the dashboard changes when a book ends, and that's the honest render.
- **The book panel stays put while you work in it.** Quick actions (Reading / Read / DNF / TBR / Pause / re-pull) refresh the panel in place instead of close → redraw page → reopen; the page behind catches up with one refresh when you close it.
- **The database itself now refuses duplicate books.** One card per (member, source, source-id) — enforced by a schema rule, with a one-time safety merge for any strays (there were none to merge). The friendly dedupe you see is unchanged; this is the backstop for two imports racing each other.
- **A stalled Audiobookshelf can't freeze the job queue.** Every ABS import call now has a 15-second timer and one retry — a stuck fetch becomes a warning on that one book (re-run picks it up) instead of an eternally "running" job blocking every sync behind it. Bonus fix: sync-added books actually get their Hardcover enrichment now; a missing `await` had quietly disabled it.
- **The app only listens where it's meant to.** Production publishes on loopback only — the tunnel reaches the container over the shared Docker network, so the LAN no longer gets a plain-HTTP copy of the app. Staging answers on loopback plus your `LAN_IP` (set it in `.env`) so direct `http://<LAN-IP>:3223` validation keeps working.

---

## ⏪ Update 5.7 — September 20, 2026 · "A step back"

- The dashboard's now-reading hero has a **−10%** button beside **+10%** — fat-fingered a chunk of your audiobook? Walk it back. It floors at 1% (the progress bar's lowest step); Finish, DNF and Pause are untouched.

---

## ⚖️ Update 5.6 — September 19, 2026 · "Honest numbers"

- The dashboard's **(est.)** marker explains itself — hover or long-press it for the math (pages × 275 for reads; audio minutes × 9,300 words/hour **at 1× listening speed**, so cranking playback doesn't inflate your total). The README's word-math section says the same.
- **Audiobookshelf sync never re-dates a recorded finish, period.** ABS's "last updated" is when a title was *marked finished in ABS* — meaningless as a read date for a back catalog (it briefly stamped 2026-08-16 across whole shelves). Existing finishes keep their date, their year, or their deliberate blank; only genuinely new finishes get dated.
- **Admin → Integrations** now shows per-member **Audiobookshelf link health** (last sync, errors) beside the Kobo table.
- Every push to `main` or `staging` runs the **full API smoke suite in CI** against a throwaway server — the release gate no longer depends on someone remembering to run it.

---

## 🔎 Update 5.5 — September 17, 2026 · "Who's read it?"

The Members page has a **Search the shelves** box now: type a title, author or series and see who under this roof has it — and how each of them rated it. Editions of the same work group into one row with a chip per member (avatar, tier, 📖/🎧, "reading now"), and a chip opens their profile. Nobody have it? A one-tap **log it yourself** link jumps into Log a book with your query already typed. Field chips (**All · Title · Author · Series**) narrow the hunt — same style as Log a book's search. Private shelves stay private: the search only sees members whose profile is public, plus your own.

---

## 🛡️ Update 5.4 — September 17, 2026 · "Built to last"

No flashy feature this time — an external audit of the whole app came back, and everything real it found got fixed. The app you see looks the same; it's just a lot harder to knock over.

### The library can't be taken down by one weird book anymore

Imports interrupted mid-write could leave a book's genres/moods/tags in a mangled state — and any single book like that could blank your **entire library, dashboard stats, Compare and TBR pages** with an error. Mangled cells are now skipped on read (you lose one book's tags, not the app), and a re-pull quietly rebuilds them with real metadata. Editing book details is also properly checked server-side now: an empty title or a page count of "banana" gets a clear error instead of a 500.

### Silent failures now speak up

Ever clicked a quick-status button or ✅ Save and… nothing happened, no message, nothing in the log? Those un-logged failures now show a toast saying what went wrong. Long imports (Kobo/Audible/ABS/re-pull/recommendations) also stop polling the moment you leave the page — and a job stuck for 10 minutes gives up telling you about it instead of spinning forever.

### Security hardening

- Every response now carries the standard protective headers (clickjacking, MIME-sniffing and referrer-leak protections; the barcode scanner keeps its camera).
- Behind the tunnel, the login rate-limit and login history now see **real client IPs** instead of the tunnel's.
- The offline cache wipes even when a logout *fails* — account data no longer lingers on a shared device because the logout button hit a dead network.
- Dependency audit: clean.

### Under the hood

- Series rollups, "who rates how", narrator and author averages all read on the **same 1–5 scale** now (S=5 … D=1). Series averages shift up by 1 point to match — tier letters are unchanged.
- The library shelf now loads with **one** request instead of two, over a new database index built for exactly that query.
- **Accessibility pass**: the book panel is a real dialog now (keyboard focus stays inside it, Escape closes, focus returns where you left), sortable column headers work with Tab + Enter and announce their sort direction to screen readers, and toggle buttons expose their on/off state.

---

## 🧪 Update 5.3 — September 17, 2026 · "Reading Chemistry"

**Taste match is now Reading Chemistry** — same calibrated score underneath, a new name, and it finally looks the part: the Compare headline and profile cards show a score-tinted ring gauge (red through yellow to green), and every algorithm detail is off the screen — the math stays behind the curtain where it belongs.

The name now reaches into genres too: the Compare genre table gained a **Chemistry column** — a red-to-green health bar per genre, computed by the same formula over the books you've *both* rated in that genre. Three commonly-rated books earn a bar; the bars use the undamped correlation so genuine divergence actually reads as red/orange rather than being shrunk toward the middle. Counts stay alongside.

Plus: click an **author or series name** in your library, on a member's shelf, or in the compare tables and **Log a book opens pre-aimed** — right chip (Author/Series), name in the box, results already filling in.

Fixes:

- **"Needs re-pull" that never cleared** (Road of the Patriarch): the book is Hardcover-matched with a cover, but HC's entry has no length data — and re-pulls only consulted Google Books (which *has* the page count) when HC matching failed outright. Now HC-matched books still missing lengths fall through to Google, and a migration stamps books as "checked" on every re-pull attempt so the badge stops nagging once the sources have genuinely been consulted. The bulk re-pull job no longer re-targets the same books forever.
- **0 pages / 0 hours for listens without runtimes**: text editions logged as listens (one member's whole shelf) zeroed both columns. Pages are now print-equivalent and format-agnostic (~4,800 for that shelf), and listened hours estimate from book length at narration pace (~142h) when no runtime is stored. Read books never contribute hours, and audiobooks added from search now keep their Hardcover runtime.

---

## 🎯 Update 5.2 — September 17, 2026 · "Taste, calibrated"

The match badge on member cards (and the Compare page's headline score) was the bluntest instrument in the box: the share of shared books where you both picked the *identical tier letter*. Rate everything one notch more generously than your friend and you'd score 0% while actually agreeing about every book's relative worth.

The score is now a **calibrated taste match**:

- Each rating — yours and theirs — is centered on a **half-weighted baseline**: the rater's overall average across their entire library (the same "avg rating B (3.4)" number profiles show) blended halfway with the neutral midpoint of the 1–5 scale (`0.5·μ + 1.5`). A uniformly generous rater is only half-corrected — their "A" still reads as slightly above neutral rather than below their norm — while relative-quality disagreements still count.
- The correlation runs over the books you've both rated, then gets **shrunk for sample size**: tiny overlaps stay near **50%, the no-signal midpoint**, instead of screaming 0% or 100% off three books. The final number maps onto 0–100%.
- On Compare, the headline card shows the raw correlation and the overlap alongside the percentage; the old identical-tier count moved into the Rating-deltas header ("X of Y identical tiers"). Badge threshold (≥3 commonly rated) and consent gating are unchanged.

---

## 🔍 Update 5.1 — September 17, 2026 · "Aim the search"

### Log a book: Title / Author / Series chips

Search used to mean one thing: guess-a-title. Now the Log a book page has chips — **All · Title · Author · Series**:

- **Author** browses an author's whole catalog, most-read first ("sanderson" → Mistborn, Way of Kings, Tress…), instead of whatever the fuzzy book index coughed up.
- **Series** pulls in **every book of a series in reading order**, each with series + Book N already filled in — type "stormlight archive", hit Select, tick covers, and the whole saga is in your library in one go.
- **All** got smarter too: type a series name as a plain search and the series' books quietly lead the results (the book index only has companions and "Untitled #6" placeholders for that query — the real books were always hiding behind them).

Series rosters also pick the edition people actually read (translations and dramatized split-parts lose their seat to the canonical book), box-set "bundles" join the hidden collections pile, and Author search only trusts authors your query actually names — Hardcover's author index ranks a romance novelist ahead of R. A. Salvatore for "salvatore" (their index matches book titles too), which no longer leaks through.

Member shelves get visible sort controls too: the sortable headers now show a dotted underline, the active column carries a ▼/▲ from the start instead of only after your first click — and an **Author** toggle sits beside Book, sorting by the author under the title (works on your own library's Book header as well).

The library's bulk bar gained **✅ Mark as read**: select any pile of books and give them all a finished "read" entry dated today in one go. Books already marked read are skipped, open "reading" entries close in place, TBR rows drain — and dates stay fixable afterwards with "Set year" / "Set read date unknown".

Tag cleanup, too: genres, moods and hand-made tags now uniformly start with a capital letter — everywhere they came from (Hardcover's crowd tags, Open Library subjects, imports, hand-typing). Existing tags were swept in one pass; new ones are normalized as they're written.

### 🏷 Genres got a canonical vocabulary — with Google Books as a second opinion

Hardcover's crowd genres were the only source of truth, and they're inconsistent — "Sci-Fi" vs "Science Fiction", and plenty of books tagged sparsely or oddly. Now:

- A **canonical genre vocabulary** (35 genres, seeded from this very library) decides what a genre can be called. "Sci Fi", "Sci-Fi" and "Science Fiction & Fantasy" all resolve to **Science Fiction**; genres nothing in the vocabulary knows are dropped from provider data entirely — your own hand-typed genres and tags are never touched.
- **Google Books is now a second opinion**: on every refresh, its categories are mapped through the same vocabulary and merged in whenever they know something Hardcover didn't (HC's ranking always leads).
- **Silently in the background**: a reconciler cross-checks the whole library against Google Books automatically — once shortly after this update rolls out, then on a daily clock for new adds. No refreshes required, and logging a book stays just as fast as it was.

![Log a book with the Series chip active showing the Stormlight Archive in reading order](docs/images/2026-09-17/add-series-search.png)

---

## 🚀 Update 5 — September 16, 2026 · "Fix the Record"

*A week of shipping: your listening history finally tells the truth, bulk tools for everything you never wanted to click 40 times, and the app got a whole lot more social.*

---

### 🎧 Bulk read dates — fix your history in two clicks

Imports used to stamp every book with the day you imported it. Rude. Now the Library has **row checkboxes** (the header ☑ grabs everything on screen), and a bulk bar with two moves:

- **🗓 Set read date unknown** — erases the fake import-day stamp. Entries, ratings and all-time counts stay; the book just stops claiming it was finished on September 6th.
- **🗓 Set year** — type a year, hit the button, and everything selected lands in that year's stats. For the entire shelf you know you read "around 2021".

Works on finished *and* DNF entries, and it can't create duplicates — it only rewrites dates.


---

### 🙈 For books Hardcover has never heard of

Novellas and niche editions sometimes just… aren't on Hardcover. Those books used to wave the "needs re-pull" flag forever. Now a book's panel has a **No HC profile** switch (one tap right on the missing-data card, or in Edit details):

- the endless nag disappears,
- re-pulls stop wasting calls and **fall back to Google Books** for cover, pages and year instead.

*Sun Eater 1.5, this one's for you.*


---

### 👥 Reading, together

The app is a household now:

- **Avatars** — upload a profile picture; it shows everywhere you do.
- **Members page** — browse everyone's shelf, ratings-at-a-glance ("who rates generously?"), your 🎯 match % with each reader, and full profiles.
- **Reading together** — star your people and their in-progress books appear with live progress bars. See something good? **TBR it too** is one tap.
- **Compare** — consent-gated taste duels: match %, per-book rating deltas, series agreement — and you can browse each other's tier boards.


---

### ✏️ Logging got faster

- **Quick status buttons** on every book: 📌 TBR · ▶ Reading · ✅ Read · 🚫 DNF · ⏸ On pause. No forms required.
- **Edit any entry in place** (✎) — fix a date or a tier without re-entering it.
- **"Date unknown"** on the entry form swaps the date picker for an optional *year finished* — so "read it sometime in 2023" is a first-class answer.
- Accidental double-finish? Logging a re-read now asks first.

---

### 📚 Getting books in

- **Goodreads & Audible wishlist CSVs** flow straight into your TBR queue.
- Search now leans **Hardcover-first** — better covers, series and mood tags.
- **📷 Barcode scan** — point your camera at the back of a paper book, done.
- Audiobook sources unified: Audible and Audiobookshelf are one **audiobook** medium now, with room for custom sources like *graphic audio*.

---

### 🛡️ Safety nets

- **Silent nightly backups** (60 kept) + admin can roll any account back to a snapshot.
- **Download my data** — your whole library as one JSON file, whenever you want it.
- **Offline mode** — the app loads and browses without a connection.
- 🔒 A full security audit happened; everything found got fixed.

---

### 💡 Your ideas, wired in

There's a **Feature requests** page in the app — type an idea, send it, and it lands in the admin panel for triage. Genuinely: several of the features in these notes started there.


---

> 💡 **Tip — power up your own recommendations:** recommendations run fine on the shared key, but you can add **your own free Google AI Studio key** under **Account → Recommendations** (no card needed; the in-app guide walks you through it). Your For-you runs then use your quota, not the admin's.

### 🛠️ Also in this patch

- Friendlier error messages when an import job hiccups
- Library banner offers a one-tap re-pull when books are missing covers/data
- Evening finishes are dated *today*, not tomorrow (timezone fix)
- The library finally behaves on phones — pills flow, columns fold
- Admin panel: login history (with device/IP), live sessions, job status, library health
- Reading streaks 🔥 on the dashboard, moods crowd-tagged onto your books

---

*Questions, bug reports, ideas → the Feature requests page in the app.*
