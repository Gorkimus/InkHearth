// Admin → Filterable Activity Log card + clickable Member Inspector modal.
import { api } from '../api.js';
import { $, esc } from '../ui.js';
import { openModal } from '../book-modal.js';

const CAT_COLORS = {
  sync: 'var(--read)',
  discord: 'var(--accent)',
  library: 'var(--t-b, var(--muted))',
  auth: 'var(--t-s, var(--accent))',
  job: 'var(--muted)',
  error: 'var(--t-d)',
};

const catPill = (cat) => {
  const tone = CAT_COLORS[cat] || 'var(--muted)';
  return `<span class="pill" style="color:${tone};border-color:${tone};font-size:11px">${esc(cat)}</span>`;
};

function formatDetail(raw) {
  if (!raw) return '';
  try {
    return JSON.stringify(JSON.parse(raw), null, 2);
  } catch {
    return String(raw);
  }
}

export function activityLogCardHTML(users) {
  const userOpts = '<option value="">All members</option>'
    + (users || []).map((u) => `<option value="${u.id}">${esc(u.name)}</option>`).join('');
  return `
    <div class="card" id="admin-activity-card" style="margin-top:14px">
      <div class="k" style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap">
        <span>Activity log <span class="muted small" id="act-count"></span></span>
        <span style="display:flex;gap:6px;flex-wrap:wrap;align-items:center">
          <select id="act-user" aria-label="Filter by member">${userOpts}</select>
          <select id="act-cat" aria-label="Filter by category">
            <option value="">All categories</option>
            <option value="sync">Sync</option>
            <option value="discord">Discord</option>
            <option value="library">Library</option>
            <option value="auth">Auth</option>
            <option value="job">Jobs</option>
            <option value="error">Errors</option>
          </select>
          <select id="act-days" aria-label="Timeframe">
            <option value="1">24h</option>
            <option value="7" selected>7 days</option>
            <option value="30">30 days</option>
            <option value="0">All time</option>
          </select>
          <input id="act-q" type="search" placeholder="Search…" style="width:140px;padding:3px 8px;font-size:12px" aria-label="Search activity log">
          <button type="button" class="btn ghost" id="act-refresh" style="padding:2px 8px;font-size:12px" title="Refresh activity log">↻</button>
        </span>
      </div>
      <div id="act-body" style="margin-top:8px"><div class="loading">Loading…</div></div>
    </div>`;
}

function renderActivityRows(items, { when, whenFull }) {
  if (!items.length) {
    return '<div class="muted small">No activity entries match these filters yet.</div>';
  }
  return `
    <div style="max-height:420px;overflow-y:auto">
      <table class="lib-table static">
        <thead><tr><th>When</th><th>Member</th><th>Cat.</th><th>Summary</th></tr></thead>
        <tbody>${items.map((a) => `
          <tr class="${a.detail ? 'act-expandable' : ''}" data-id="${a.id}" style="${a.detail ? 'cursor:pointer' : ''}">
            <td class="muted small" style="white-space:nowrap" title="${whenFull(a.created_at)}">${when(a.created_at)}</td>
            <td class="small" style="white-space:nowrap">${esc(a.user_name || (a.user_id ? `#${a.user_id}` : '—'))}</td>
            <td style="white-space:nowrap">${catPill(a.category)}</td>
            <td class="small" style="white-space:normal">${esc(a.summary)}${a.detail ? ' <span class="muted" style="font-size:11px">▸</span>' : ''}</td>
          </tr>
          ${a.detail ? `<tr class="act-detail hidden" data-for="${a.id}"><td colspan="4" style="padding:6px 10px;background:var(--panel-2)"><pre style="margin:0;white-space:pre-wrap;word-break:break-word;font-size:11px;max-height:220px;overflow:auto">${esc(formatDetail(a.detail))}</pre></td></tr>` : ''}`).join('')}
        </tbody>
      </table>
    </div>`;
}

function bindExpandableRows(root) {
  root.querySelectorAll('.act-expandable').forEach((tr) =>
    tr.addEventListener('click', () => {
      const det = root.querySelector(`.act-detail[data-for="${tr.dataset.id}"]`);
      if (det) det.classList.toggle('hidden');
    }));
}

export function bindActivityLog(d, { when, whenFull }) {
  const body = $('#act-body');
  const countEl = $('#act-count');
  if (!body) return;

  let timer = null;
  const load = async () => {
    if (!body.isConnected) return;
    const qs = new URLSearchParams({ limit: '100' });
    const uid = $('#act-user')?.value;
    const cat = $('#act-cat')?.value;
    const days = $('#act-days')?.value;
    const q = $('#act-q')?.value.trim();
    if (uid) qs.set('user_id', uid);
    if (cat) qs.set('category', cat);
    if (days !== undefined && days !== '') qs.set('days', days);
    if (q) qs.set('q', q);
    try {
      const r = await api('/admin/activity?' + qs.toString());
      if (!body.isConnected) return;
      if (countEl) {
        countEl.textContent = r.total > r.items.length
          ? `(${r.items.length} of ${r.total})`
          : `(${r.total})`;
      }
      body.innerHTML = renderActivityRows(r.items || [], { when, whenFull });
      bindExpandableRows(body);
    } catch (err) {
      if (body.isConnected) body.innerHTML = `<div class="muted small">${esc(err.message)}</div>`;
    }
  };

  $('#act-user')?.addEventListener('change', load);
  $('#act-cat')?.addEventListener('change', load);
  $('#act-days')?.addEventListener('change', load);
  $('#act-refresh')?.addEventListener('click', load);
  $('#act-q')?.addEventListener('input', () => {
    clearTimeout(timer);
    timer = setTimeout(load, 250);
  });

  load();
}

export function openMemberInspector(userId, { when, whenFull }) {
  openModal(`
    <h2 style="margin-top:0">Member inspector</h2>
    <div id="mi-body"><div class="loading">Loading…</div></div>`);

  api('/admin/member/' + encodeURIComponent(userId)).then((data) => {
    const body = $('#mi-body');
    if (!body || !body.isConnected) return;
    const u = data.user;
    const linkRows = [
      ['Audiobookshelf', data.links.abs, (l) => `${esc(l.abs_username || '—')} · ${esc(l.library_name || '—')} · last ${when(l.last_synced_at)}${l.last_error ? ` · <span style="color:var(--t-d)">${esc(l.last_error)}</span>` : ''}`],
      ['Kobo', data.links.kobo, (l) => `last ${when(l.last_synced_at)}${l.last_error ? ` · <span style="color:var(--t-d)">${esc(l.last_error)}</span>` : ''}`],
      ['BookBridge', data.links.bookbridge, (l) => `${esc(l.bookbridge_username)} · last ${when(l.last_synced_at)}${l.last_error ? ` · <span style="color:var(--t-d)">${esc(l.last_error)}</span>` : ''}`],
      ['BookOrbit', data.links.bookorbit, (l) => `${esc(l.bookorbit_username || '—')} · last ${when(l.last_synced_at)}${l.last_error ? ` · <span style="color:var(--t-d)">${esc(l.last_error)}</span>` : ''}`],
      ['KOReader', data.links.kosync, (l) => `last push ${when(l.last_push_at)} · ${l.docs} docs${l.pending ? ` · ${l.pending} pending` : ''}`],
    ].filter(([, row]) => row);

    body.innerHTML = `
      <div style="margin-bottom:10px">
        <strong style="font-size:16px">${esc(u.name)}</strong>
        ${u.is_admin ? ' <span class="pill">admin</span>' : ''}
        <span class="muted small"> · #${u.id} · joined ${whenFull(u.joined)}</span>
        <div class="muted small" style="margin-top:4px">
          ${u.books} books · ${u.finished} finished · ${u.reading} reading · ${u.tbr_queued} queued · ${u.sessions} active session${u.sessions === 1 ? '' : 's'} · last login ${when(u.last_login)}
        </div>
      </div>

      <div style="margin-bottom:12px">
        <div class="k" style="margin-bottom:4px">Sync links</div>
        ${linkRows.length
          ? `<div style="display:grid;gap:4px">${linkRows.map(([label, row, fmt]) => `<div class="small"><strong>${esc(label)}:</strong> ${fmt(row)}</div>`).join('')}</div>`
          : '<div class="muted small">No linked sync providers.</div>'}
      </div>

      ${data.abs_pending.length ? `
      <div style="margin-bottom:12px">
        <div class="k" style="margin-bottom:4px">ABS pending confirmation (${data.abs_pending.length})</div>
        <div style="display:grid;gap:3px">${data.abs_pending.map((p) =>
          `<div class="small"><strong>${esc(p.title)}</strong>${p.author ? ` · ${esc(p.author)}` : ''} · ${p.is_finished ? 'Finished' : `${Math.round((p.progress || 0) * 100)}%`} <span class="muted">(${esc(p.reason || 'unmatched')})</span></div>`).join('')}</div>
      </div>` : ''}

      ${data.abs_ignored.length ? `
      <details style="margin-bottom:12px" class="muted small">
        <summary style="cursor:pointer">ABS ignored (${data.abs_ignored.length})</summary>
        <div style="display:grid;gap:3px;margin-top:4px">${data.abs_ignored.map((ig) =>
          `<div>${esc(ig.title || ig.item_id)} <span class="muted">· ${when(ig.created_at)}</span></div>`).join('')}</div>
      </details>` : ''}

      <div style="margin-bottom:12px">
        <div class="k" style="margin-bottom:4px">Recent jobs (${data.jobs.length})</div>
        ${data.jobs.length ? `
          <div style="max-height:160px;overflow-y:auto">
            <table class="lib-table static">
              <thead><tr><th>When</th><th>Kind</th><th>Status</th><th>Summary</th></tr></thead>
              <tbody>${data.jobs.map((j) => `
                <tr class="${j.is_noop ? 'muted' : ''}">
                  <td class="small" style="white-space:nowrap" title="${whenFull(j.created_at)}">${when(j.created_at)}</td>
                  <td class="small">${esc(j.kind)}</td>
                  <td class="small">${esc(j.status)}</td>
                  <td class="small" style="white-space:normal">${esc(j.summary || '')}</td>
                </tr>`).join('')}</tbody>
            </table>
          </div>`
          : '<div class="muted small">No jobs recorded.</div>'}
      </div>

      <div>
        <div class="k" style="margin-bottom:4px">Recent activity (${data.activity.length})</div>
        <div id="mi-activity">${renderActivityRows(data.activity, { when, whenFull })}</div>
      </div>`;
    const actEl = $('#mi-activity');
    if (actEl) bindExpandableRows(actEl);
  }).catch((err) => {
    const body = $('#mi-body');
    if (body && body.isConnected) body.innerHTML = `<div class="muted small">${esc(err.message)}</div>`;
  });
}
