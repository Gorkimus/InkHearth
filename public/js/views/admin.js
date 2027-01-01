import { api } from '../api.js';
import { $, esc, toast } from '../ui.js';
import { openModal, closeModal } from '../book-modal.js';
import { view, registerRoute } from '../router.js';
import { libraryHealthCardHTML, bindLibraryHealth } from './admin-health.js';
import { activityLogCardHTML, bindActivityLog, openMemberInspector } from './admin-activity.js';

// Admin panel (#admin): instance vitals, who's logged in and from where,
// job history, kobo sync state, library health. Server-side the payload is
// requireAdmin; here we also gate the view so non-admins get a quiet card.
// Layout is hearth-style panes — cards paired side by side, event feeds
// folded past the newest few — so the whole panel fits roughly one screen
// instead of a long vertical scroll.

// Timestamps arrive in three shapes: SQLite's naive UTC strings
// ("2026-09-13 18:45:30", no zone marker), ISO strings (instance.started_at)
// and epoch millis (Hardcover health). The naive ones must be tagged UTC
// explicitly — new Date() would parse them as browser-local — then everything
// renders in the viewer's own timezone, DST-aware.
const parseStamp = (v) => typeof v === 'number' ? new Date(v)
  : new Date(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}/.test(v) ? `${v.slice(0, 19).replace(' ', 'T')}Z` : v);
const stampFull = new Intl.DateTimeFormat('en-CA', {
  year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
});
// Panes run half-width, so table stamps compress: time only for today,
// "Oct 16 17:05" otherwise. The full "2026-10-16 17:05" rides in tooltips.
const stampC = new Intl.DateTimeFormat('en-CA', {
  month: 'short', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
});
const whenFull = (v) => {
  if (!v) return '—';
  const d = parseStamp(v);
  return Number.isNaN(d.getTime()) ? esc(String(v).slice(0, 16).replace('T', ' ')) : esc(stampFull.format(d).replace(',', ''));
};
const when = (v) => {
  if (!v) return '—';
  const d = parseStamp(v);
  if (Number.isNaN(d.getTime())) return esc(String(v).slice(0, 16).replace('T', ' '));
  const s = stampC.format(d).replace(',', '');
  return d.toDateString() === new Date().toDateString() ? s.slice(s.lastIndexOf(' ') + 1) : s;
};
const bytes = (n) => (n == null ? '—' : n > 1048576 ? `${(n / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);

// IPv6 addresses run 40+ chars and would wrap a half-width pane into three
// lines — they truncate here, full address in the cell's tooltip.
const ipShort = (raw) => {
  if (!raw) return '—';
  const ip = raw.replace(/^::ffff:/, ''); // IPv4-mapped IPv6 → bare IPv4
  return ip.length > 16 ? `${ip.slice(0, 14)}…` : ip;
};

// "Mozilla/5.0 (Windows NT 10.0; Win64; x64) … Edg/…" → "Windows · Edge".
// Full UA stays in the cell's tooltip.
function device(ua) {
  if (!ua) return 'unknown device';
  const plat = (ua.match(/\(([^)]+)\)/) || [])[1] || ua.slice(0, 30);
  const android = plat.match(/Android [\d.]+(?:; ([^;)]+))?/);
  const os = android
    ? (android[1] ? `${android[0].split(';')[0].trim()} · ${android[1].trim()}` : android[0])
    : /Windows/.test(plat) ? 'Windows'
    : /iPad/.test(plat) ? 'iPad'
    : /iPhone/.test(plat) ? 'iPhone'
    : /Macintosh/.test(plat) ? 'Mac'
    : /CrOS/.test(plat) ? 'ChromeOS'
    : /Linux/.test(plat) ? 'Linux'
    : plat.split(';')[0].slice(0, 24) || 'unknown device';
  const browser = /Edg\//.test(ua) ? 'Edge' : /OPR\//.test(ua) ? 'Opera' : /Chrome\//.test(ua) ? 'Chrome'
    : /Firefox\//.test(ua) ? 'Firefox' : /Safari\//.test(ua) ? 'Safari' : '';
  return `${os}${browser ? ` · ${browser}` : ''}`;
}

const statusPill = (s) => {
  const tone = { done: 'var(--read)', error: 'var(--t-d)', running: 'var(--accent)', queued: 'var(--muted)' }[s] || 'var(--muted)';
  return `<span class="pill" style="color:${tone};border-color:${tone}">${esc(s)}</span>`;
};

async function adminView() {
  const meta = await api('/meta');
  if (!meta.user?.is_admin) {
    view.innerHTML = `<h1>Admin</h1><div class="card"><p class="muted" style="margin:0">Admin only.</p></div>`;
    return;
  }

  let d;
  try {
    d = await api('/admin/overview');
  } catch (err) {
    view.innerHTML = `<h1>Admin</h1><div class="card"><p class="muted" style="margin:0">${esc(err.message)}</p></div>`;
    return;
  }

  const upMs = Date.now() - new Date(d.instance.started_at).getTime();
  const uptime = upMs > 86400000 ? `${Math.floor(upMs / 86400000)}d ${Math.floor((upMs % 86400000) / 3600000)}h`
    : `${Math.floor(upMs / 3600000)}h ${Math.floor((upMs % 3600000) / 60000)}m`;
  const pill = (label, on) => on
    ? `<span class="pill" style="color:var(--read);border-color:var(--read)">✓ ${label}</span>`
    : `<span class="pill">○ ${label} not set</span>`;

  // Hardcover's pill is a HEALTH signal, not a config flag — a bad GraphQL
  // field once failed every HC call for hours with nothing to show for it.
  const hardcoverPill = (hc) => {
    if (!hc?.configured) return '<span class="pill">○ Hardcover not set</span>';
    const q = hc.quota;
    const quotaTxt = q?.observed && q.remaining != null
      ? ` · ${q.remaining.toLocaleString()}/${(q.limit || 5000).toLocaleString()}`
      : '';
    const resetTxt = q?.resetAt ? ` · resets ${when(q.resetAt)}` : '';
    const tip = `${hc.lastOkAt ? `last OK ${when(hc.lastOkAt)}` : 'no successful call yet'}`
      + (q?.observed && q.remaining != null ? ` · quota ${q.remaining.toLocaleString()}/${(q.limit || 5000).toLocaleString()}${resetTxt}` : '')
      + (hc.lastErrorAt ? ` · last error: ${esc(hc.lastError || '')} (${when(hc.lastErrorAt)})` : '');
    if (q?.capped) {
      return `<span class="pill" style="color:var(--t-d);border-color:var(--t-d)" title="${tip}">⚠ Hardcover daily cap</span>`;
    }
    return hc.ok
      ? `<span class="pill" style="color:var(--read);border-color:var(--read)" title="${tip}">✓ Hardcover${quotaTxt}</span>`
      : `<span class="pill" style="color:var(--t-s);border-color:var(--t-s)" title="${tip}">⚠ Hardcover failing</span>`;
  };

  // Event feeds fold past the newest few — the admin scans the top, older
  // rows wait behind a toggle, and counts surface in the card headers so a
  // folded failure never hides. Running/queued jobs never fold.
  const failedLogins = d.logins.filter((a) => !a.ok).length;
  const erroredJobs = d.jobs.filter((j) => j.status === 'error').length;
  const noopJobCount = d.jobs.filter((j) => j.is_noop).length;
  const visibleJobs = d.jobs.filter((j) => !j.is_noop);
  const olderJobs = visibleJobs.filter((j, i) => i >= 5 && j.status !== 'running' && j.status !== 'queued').length;
  // The roster folds too — a 16-strong member list (seed accounts and all)
  // shouldn't push the event feeds below the fold. Admins never fold.
  const olderUsers = d.users.filter((u, i) => i >= 6 && !u.is_admin).length;
  const countPill = (n, label) => (n ? `<span class="pill" style="color:var(--t-d);border-color:var(--t-d)">${n} ${label}</span>` : '');
  const foldBtn = (n) => `<button class="btn ghost fold-btn" data-n="${n}" style="padding:2px 10px;font-size:12px;margin-top:8px">▸ Show ${n} older</button>`;

  view.innerHTML = `
    <div class="admin-page">
    <h1>Admin</h1>
    <div class="toolbar">
      <button class="btn ghost" id="admin-refresh">↻ Refresh</button>
      ${hardcoverPill(d.integrations.hardcover)}
      ${pill('Audiobookshelf', d.integrations.abs)}
      ${pill('BookBridge', d.integrations.bookbridge)}
      ${pill('BookOrbit', d.integrations.bookorbit)}
      ${pill('LLM key', d.integrations.llm)}
      <span class="muted small" style="margin-left:auto">started ${when(d.instance.started_at)} · up ${uptime} · all times local</span>
    </div>

    <div class="headline-cards">
      <div class="card"><div class="k">Schema</div><div class="v">v${d.instance.schema_version}</div></div>
      <div class="card"><div class="k">Database</div><div class="v">${bytes(d.instance.db_bytes)}</div></div>
      <div class="card"><div class="k">Books</div><div class="v">${d.health.books}</div></div>
      <div class="card"><div class="k">Users</div><div class="v">${d.instance.users}</div></div>
    </div>

    <div class="grid-2">
      <div class="card">
        <div class="k">Users &amp; access</div>
        <table class="lib-table static" id="admin-users-table">
          <thead><tr>
            <th><button type="button" class="sort-th" data-tbl="users" data-col="name" data-def="asc" style="background:none;border:0;padding:0;color:inherit;font:inherit;cursor:pointer">User <span class="sort-ind">▲</span></button></th>
            <th><button type="button" class="sort-th" data-tbl="users" data-col="last_login" data-def="desc" style="background:none;border:0;padding:0;color:inherit;font:inherit;cursor:pointer">Last login <span class="sort-ind"></span></button></th>
            <th><button type="button" class="sort-th" data-tbl="users" data-col="last_activity" data-def="desc" style="background:none;border:0;padding:0;color:inherit;font:inherit;cursor:pointer">Last activity <span class="sort-ind"></span></button></th>
            <th><button type="button" class="sort-th" data-tbl="users" data-col="sessions" data-def="desc" style="background:none;border:0;padding:0;color:inherit;font:inherit;cursor:pointer">Sess. <span class="sort-ind"></span></button></th>
            <th></th>
          </tr></thead>
          <tbody></tbody>
        </table>
        ${olderUsers ? foldBtn(olderUsers) : ''}
      </div>
      <div class="card">
        <div class="k">Active sessions</div>
        <table class="lib-table static" id="admin-sessions-table">
          <thead><tr>
            <th><button type="button" class="sort-th" data-tbl="sessions" data-col="name" data-def="asc" style="background:none;border:0;padding:0;color:inherit;font:inherit;cursor:pointer">User <span class="sort-ind"></span></button></th>
            <th><button type="button" class="sort-th" data-tbl="sessions" data-col="device" data-def="asc" style="background:none;border:0;padding:0;color:inherit;font:inherit;cursor:pointer">Device <span class="sort-ind"></span></button></th>
            <th><button type="button" class="sort-th" data-tbl="sessions" data-col="created_at" data-def="desc" style="background:none;border:0;padding:0;color:inherit;font:inherit;cursor:pointer">Started <span class="sort-ind">▼</span></button></th>
            <th><button type="button" class="sort-th" data-tbl="sessions" data-col="expires_at" data-def="desc" style="background:none;border:0;padding:0;color:inherit;font:inherit;cursor:pointer">Expires <span class="sort-ind"></span></button></th>
          </tr></thead>
          <tbody></tbody>
        </table>
        ${d.sessions.length > 6 ? foldBtn(d.sessions.length - 6) : ''}
      </div>
    </div>

    <div class="grid-2">
      <div class="card">
        <div class="k">Recent logins ${countPill(failedLogins, 'failed')}</div>
        ${d.logins.length ? `<table class="lib-table static">
          <thead><tr><th>When</th><th>Who</th><th>Result</th><th>IP</th></tr></thead>
          <tbody>${d.logins.map((a, i) => `
            <tr class="${i >= 5 ? 'older' : ''}">
              <td class="muted small" title="${whenFull(a.created_at)}">${when(a.created_at)}</td>
              <td class="ellip">${esc(a.resolved_name || a.name || '?')}${a.ok ? '' : ' <span class="muted small">(attempted)</span>'}</td>
              <td>${a.ok
                ? '<span class="muted small">✓ signed in</span>'
                : '<span class="pill" style="color:var(--t-d);border-color:var(--t-d)">FAILED</span>'}</td>
              <td class="muted small ellip" title="${esc(a.ip || '')}">${esc(ipShort(a.ip))}</td>
            </tr>`).join('')}</tbody>
        </table>
        ${d.logins.length > 5 ? foldBtn(d.logins.length - 5) : ''}`
        : '<div class="muted small">No logins recorded yet.</div>'}
      </div>
      <div class="card">
        <div class="k" style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap">
          <span>Recent jobs ${countPill(erroredJobs, 'errored')}</span>
          <span style="display:flex;gap:8px;align-items:center">
            <label class="muted small" style="display:inline-flex;align-items:center;gap:4px;cursor:pointer" title="Hide hourly sync polls that made 0 changes">
              <input type="checkbox" id="admin-jobs-hide-noop" checked> Hide no-op syncs${noopJobCount ? ` (${noopJobCount})` : ''}
            </label>
            ${d.jobs.some((j) => j.status === 'done' || j.status === 'error')
              ? '<button class="btn ghost" id="admin-jobs-clear" style="padding:2px 10px;font-size:12px" title="Drop every finished job from the feed (running ones stay)">Clear finished</button>'
              : ''}
          </span>
        </div>
        ${d.jobs.length ? `<table class="lib-table static" id="admin-jobs-table">
          <thead><tr><th>When</th><th>Kind</th><th>User</th><th>Status</th><th>Summary</th></tr></thead>
          <tbody>${d.jobs.map((j) => `
            <tr class="${j.is_noop ? 'noop-job hidden' : ''}" data-noop="${j.is_noop ? '1' : '0'}" data-active="${j.status === 'running' || j.status === 'queued' ? '1' : '0'}">
              <td class="muted small" title="${whenFull(j.created_at)}">${when(j.created_at)}</td>
              <td>${esc(j.kind)}</td>
              <td class="muted small">${esc(j.user_name || '—')}</td>
              <td>${statusPill(j.status)}</td>
              <td class="small" style="white-space:normal" title="${esc(j.result || j.error || j.status)}">${esc(j.summary || j.status)}</td>
            </tr>`).join('')}</tbody>
        </table>
        ${olderJobs ? foldBtn(olderJobs) : ''}`
        : '<div class="muted small">No jobs yet.</div>'}
      </div>
    </div>

    <div class="grid-2">
      <div class="card" id="fr-admin">
        <div class="k">Feature requests</div>
        <div id="fr-admin-list" style="margin-top:6px"><div class="loading">Loading…</div></div>
      </div>
      <div class="card">
        <div class="k">Announcement</div>
        <div class="muted small" style="margin:6px 0">Rings every member's bell with one message — e.g. “Hardcover's daily limit resets at 8pm; re-run your import after that and missing page counts will fill in.”</div>
        <div style="display:flex;gap:8px;align-items:flex-start">
          <textarea id="admin-broadcast" rows="2" style="flex:1" maxlength="500" placeholder="Message to the household…"></textarea>
          <button class="btn ghost" id="admin-broadcast-send" style="padding:3px 10px;font-size:12px">🔔 Send</button>
        </div>
      </div>
    </div>

    <div class="grid-2">
      <div class="card">
        <div class="k">Devices &amp; sync links</div>
        ${(d.kobo?.length || d.abs?.length || d.bookbridge?.length || d.bookorbit?.length || d.kosync?.length) ? `
        ${[
          ['Kobo', 'kobo', d.kobo || []],
          ['Audiobookshelf', 'abs', d.abs || []],
          ['BookBridge', 'bookbridge', d.bookbridge || []],
          ['BookOrbit', 'bookorbit', d.bookorbit || []],
        ].filter(([, , rows]) => rows.length).map(([label, kind, rows], ti) => `
        <table class="lib-table static"${ti > 0 ? ' style="margin-top:10px"' : ''}>
          <thead><tr><th>${label}</th><th>Last sync</th><th>Status</th></tr></thead>
          <tbody>${rows.map((r) => `
            <tr>
              <td>${esc(r.name)}</td>
              <td class="muted small" title="${whenFull(r.last_synced_at)}">${when(r.last_synced_at)}</td>
              <td class="muted small">${r.last_error
                ? `<span style="color:var(--t-d)">${esc(r.last_error.slice(0, 50))}</span> <button class="btn ghost link-err-x" data-kind="${kind}" data-uid="${r.user_id}" style="padding:1px 7px;font-size:11px" title="Clear this error (it also self-clears on the next good sync)">✕</button>`
                : '✓ ok'}${kind === 'abs' && r.pending ? ` · <span style="color:var(--t-s)">${r.pending} pending</span>` : ''}${kind === 'abs' && r.ignored ? ` · ${r.ignored} ignored` : ''}</td>
            </tr>`).join('')}</tbody>
        </table>`).join('')}
        ${(d.kosync || []).length ? `
        <table class="lib-table static" style="margin-top:10px">
          <thead><tr><th>KOReader</th><th>Last push</th><th>Docs</th></tr></thead>
          <tbody>${d.kosync.map((k) => `
            <tr>
              <td>${esc(k.name)}</td>
              <td class="muted small" title="${whenFull(k.last_push_at)}">${when(k.last_push_at)}</td>
              <td class="muted small">${k.docs} linked${k.pending ? ` · ${k.pending} pending` : ''}</td>
            </tr>`).join('')}</tbody>
        </table>` : ''}`
        : '<div class="muted small">No linked Kobo, Audiobookshelf, BookBridge, BookOrbit, or KOReader devices.</div>'}
      </div>
      ${libraryHealthCardHTML(d, bytes)}
    </div>
    ${activityLogCardHTML(d.users)}
    </div>`;

  // Folded event rows: newest few visible, the rest behind the toggle.
  view.querySelectorAll('.fold-btn').forEach((btn) => btn.addEventListener('click', () => {
    const table = btn.closest('.card').querySelector('table');
    const open = table.classList.toggle('open');
    btn.textContent = open ? '▾ Show fewer' : `▸ Show ${btn.dataset.n} older`;
  }));

  $('#admin-refresh').addEventListener('click', adminView);
  bindLibraryHealth(d, adminView);
  bindActivityLog(d, { when, whenFull });

  // Sortable Users & access + Active sessions tables (null timestamps always sink).
  const tsVal = (v) => {
    if (!v) return null;
    const t = parseStamp(v).getTime();
    return Number.isNaN(t) ? null : t;
  };
  const cmp = (a, b, dir) => {
    if (a == null && b == null) return 0;
    if (a == null) return 1;
    if (b == null) return -1;
    const r = typeof a === 'number' && typeof b === 'number'
      ? a - b
      : String(a).localeCompare(String(b), undefined, { sensitivity: 'base' });
    return dir === 'desc' ? -r : r;
  };

  const userSort = { col: 'name', dir: 'asc' };
  const renderUsersTable = () => {
    const tbody = $('#admin-users-table tbody');
    if (!tbody) return;
    const rows = [...d.users].sort((a, b) => {
      const av = userSort.col === 'name' ? a.name
        : userSort.col === 'sessions' ? (a.sessions || 0)
        : tsVal(a[userSort.col]);
      const bv = userSort.col === 'name' ? b.name
        : userSort.col === 'sessions' ? (b.sessions || 0)
        : tsVal(b[userSort.col]);
      return cmp(av, bv, userSort.dir) || String(a.name).localeCompare(String(b.name), undefined, { sensitivity: 'base' });
    });
    tbody.innerHTML = rows.map((u, i) => `
      <tr class="${i >= 6 && !u.is_admin ? 'older' : ''}">
        <td class="ellip" title="joined ${whenFull(u.joined)} · ${u.books} books · ${u.finished} finished"><button type="button" class="member-inspect" data-id="${u.id}" style="background:none;border:0;padding:0;color:var(--accent);font:inherit;cursor:pointer;text-align:left;text-decoration:underline;text-underline-offset:2px"><span class="t">${esc(u.name)}</span></button>${u.is_admin ? ' <span class="pill">admin</span>' : ''}</td>
        <td class="muted small" title="${whenFull(u.last_login)}">${when(u.last_login)}</td>
        <td class="muted small" title="${whenFull(u.last_activity)}">${when(u.last_activity)}</td>
        <td class="muted small">${u.sessions}</td>
        <td style="white-space:nowrap">
          <button class="btn ghost restore" data-id="${u.id}" data-name="${esc(u.name)}"
            style="padding:3px 8px;font-size:12px" title="Roll this account back to a snapshot">♻</button>
          <button class="btn ghost danger revoke" data-id="${u.id}" data-name="${esc(u.name)}"
            style="padding:3px 8px;font-size:12px" title="Log out of every device">⏏</button></td>
      </tr>`).join('');
  };

  const sessSort = { col: 'created_at', dir: 'desc' };
  const renderSessionsTable = () => {
    const tbody = $('#admin-sessions-table tbody');
    if (!tbody) return;
    if (!d.sessions.length) {
      tbody.innerHTML = '<tr><td colspan="4" class="muted small">none</td></tr>';
      return;
    }
    const rows = [...d.sessions].sort((a, b) => {
      const av = sessSort.col === 'name' ? a.name
        : sessSort.col === 'device' ? device(a.user_agent)
        : tsVal(a[sessSort.col]);
      const bv = sessSort.col === 'name' ? b.name
        : sessSort.col === 'device' ? device(b.user_agent)
        : tsVal(b[sessSort.col]);
      return cmp(av, bv, sessSort.dir) || String(a.name).localeCompare(String(b.name), undefined, { sensitivity: 'base' });
    });
    tbody.innerHTML = rows.map((s, i) => `
      <tr class="${i >= 6 ? 'older' : ''}">
        <td>${esc(s.name)}</td>
        <td class="muted small ellip" title="${esc(s.user_agent || '')}">${esc(device(s.user_agent))}</td>
        <td class="muted small" title="${whenFull(s.created_at)}">${when(s.created_at)}</td>
        <td class="muted small" title="${whenFull(s.expires_at)}">${when(s.expires_at)}</td>
      </tr>`).join('');
  };

  renderUsersTable();
  renderSessionsTable();

  view.querySelectorAll('.sort-th').forEach((btn) =>
    btn.addEventListener('click', () => {
      const tbl = btn.dataset.tbl;
      const col = btn.dataset.col;
      const state = tbl === 'users' ? userSort : sessSort;
      if (state.col === col) state.dir = state.dir === 'asc' ? 'desc' : 'asc';
      else { state.col = col; state.dir = btn.dataset.def || 'asc'; }
      view.querySelectorAll(`.sort-th[data-tbl="${tbl}"] .sort-ind`).forEach((el) => { el.textContent = ''; });
      const ind = btn.querySelector('.sort-ind');
      if (ind) ind.textContent = state.dir === 'asc' ? '▲' : '▼';
      if (tbl === 'users') renderUsersTable();
      else renderSessionsTable();
    }));

  // Event delegation on Users & access tbody so sorting keeps all row actions live.
  $('#admin-users-table tbody')?.addEventListener('click', async (e) => {
    const inspectBtn = e.target.closest('.member-inspect');
    if (inspectBtn) {
      openMemberInspector(+inspectBtn.dataset.id, { when, whenFull });
      return;
    }
    const revokeBtn = e.target.closest('.revoke');
    if (revokeBtn) {
      if (!confirm(`Log "${revokeBtn.dataset.name}" out of all devices?`)) return;
      try {
        await api('/admin/sessions/revoke', { method: 'POST', body: { user_id: +revokeBtn.dataset.id } });
        toast(`"${revokeBtn.dataset.name}" logged out everywhere`);
        adminView();
      } catch (err) {
        toast(err.message, 5000);
      }
      return;
    }
    const restoreBtn = e.target.closest('.restore');
    if (restoreBtn) {
      const id = +restoreBtn.dataset.id;
      const name = restoreBtn.dataset.name;
      let backups;
      try {
        backups = (await api('/backup')).backups;
      } catch (err) {
        return toast(err.message, 5000);
      }
      openModal(`
        <h2 style="margin-top:0">Restore ${esc(name)}'s data</h2>
        <p class="muted small">Replaces this account's books, entries, queue, tags and settings with their state
        in the chosen snapshot. A fresh restore-point snapshot is taken first, the account's password stays
        as it is now, and they are logged out everywhere.</p>
        <select id="restore-snap" style="width:100%">${backups.map((b) =>
          `<option value="${esc(b.name)}">${esc(b.name)} · ${bytes(b.bytes)}</option>`).join('')}</select>
        <div style="margin-top:14px;display:flex;gap:8px">
          <button class="btn danger" id="restore-go">Restore account</button>
          <button class="btn ghost" id="restore-cancel">Cancel</button>
        </div>`);
      $('#restore-cancel').addEventListener('click', closeModal);
      $('#restore-go').addEventListener('click', async () => {
        const go = $('#restore-go');
        const file = $('#restore-snap').value;
        go.disabled = true;
        go.textContent = 'Restoring…';
        try {
          const r = await api('/admin/restore-account', { method: 'POST', body: { user_id: id, file } });
          toast(`Restored "${name}" from ${file} — restore point saved as ${r.restore_point}`, 6000);
          closeModal();
          adminView();
        } catch (err) {
          go.disabled = false;
          go.textContent = 'Restore account';
          toast(err.message, 6000);
        }
      });
    }
  });

  // Recent jobs: hide 0-change hourly sync polls by default and fold past 5 visible rows.
  const applyJobVisibility = () => {
    const table = $('#admin-jobs-table');
    if (!table) return;
    const hideNoop = !!$('#admin-jobs-hide-noop')?.checked;
    let shown = 0;
    table.querySelectorAll('tbody tr').forEach((tr) => {
      const isNoop = tr.dataset.noop === '1';
      const isActive = tr.dataset.active === '1';
      if (hideNoop && isNoop && !isActive) {
        tr.classList.add('hidden');
        tr.classList.remove('older');
      } else {
        tr.classList.remove('hidden');
        tr.classList.toggle('older', !isActive && shown >= 5);
        shown++;
      }
    });
  };
  applyJobVisibility();
  $('#admin-jobs-hide-noop')?.addEventListener('change', applyJobVisibility);

  $('#admin-broadcast-send')?.addEventListener('click', async () => {
    const ta = $('#admin-broadcast');
    const message = ta.value.trim();
    if (!message) return toast('Write the message first');
    try {
      await api('/notifications/broadcast', { method: 'POST', body: { message } });
      ta.value = '';
      toast("Sent — it's in every member's bell");
    } catch (err) { toast('Broadcast failed: ' + err.message); }
  });

  // Feed upkeep: drop finished jobs from the panel, or wipe a link error
  // the admin has already looked into. Both just re-render the panel.
  $('#admin-jobs-clear')?.addEventListener('click', async () => {
    try {
      const r = await api('/admin/jobs/clear', { method: 'POST' });
      toast(`Cleared ${r.cleared} finished job${r.cleared === 1 ? '' : 's'}`);
      adminView();
    } catch (err) { toast(err.message); }
  });
  document.querySelectorAll('.link-err-x').forEach((btn) =>
    btn.addEventListener('click', async () => {
      try {
        await api('/admin/links/clear-error', { method: 'POST', body: { kind: btn.dataset.kind, user_id: +btn.dataset.uid } });
        adminView();
      } catch (err) { toast(err.message); }
    }));

  // Feature requests: newest first, open ones above done ones. Mark done or
  // delete; both refresh the whole panel (cheap and keeps the count honest).
  api('/feedback/all').then(({ requests }) => {
    const el = $('#fr-admin-list');
    if (!el) return;
    el.innerHTML = requests.length ? `<table class="lib-table">
      <thead><tr><th>Who</th><th>Request</th><th>Sent</th><th></th></tr></thead>
      <tbody>${requests.map((r) => `
        <tr>
          <td>${esc(r.user_name)}</td>
          <td style="white-space:normal">${esc(r.body)}</td>
          <td class="muted small">${esc((r.created_at || '').slice(0, 10))}</td>
          <td style="white-space:nowrap">
            ${r.status === 'done' ? '<span class="pill">✓ done</span>' : '<span class="pill">open</span>'}
            <button class="btn ghost fr-toggle" data-id="${r.id}" data-status="${r.status}" style="padding:3px 10px;font-size:12px">${r.status === 'done' ? 'Reopen' : '✓ Done'}</button>
            <button class="btn ghost danger fr-del" data-id="${r.id}" style="padding:3px 10px;font-size:12px">✕</button>
          </td>
        </tr>`).join('')}</tbody></table>`
      : '<div class="muted small">No feature requests yet.</div>';
    el.querySelectorAll('.fr-toggle').forEach((btn) => btn.addEventListener('click', async () => {
      await api('/feedback/' + btn.dataset.id + '/status', {
        method: 'PUT', body: { status: btn.dataset.status === 'done' ? 'open' : 'done' },
      });
      adminView();
    }));
    el.querySelectorAll('.fr-del').forEach((btn) => btn.addEventListener('click', async () => {
      await api('/feedback/' + btn.dataset.id, { method: 'DELETE' });
      adminView();
    }));
  }).catch(() => { /* stays in loading state — non-fatal for the rest of the panel */ });

}

registerRoute('#admin', adminView);
