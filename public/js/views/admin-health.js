// Admin → Library health, drill-down inspector, duplicate merger with merge
// preview, dry-run job previews, free multi-source gap fill, legacy series
// repair, and cache housekeeping.
import { api, pollJob } from '../api.js';
import { $, esc, toast, guard } from '../ui.js';
import { openModal, bookModal } from '../book-modal.js';

const HEALTH_METRICS = [
  ['missing_covers', 'Missing covers', 'Books with no cover art'],
  ['missing_lengths', 'No length data', 'Missing words, pages, AND audio runtime (count as 0 words)'],
  ['missing_genres', 'No genres', 'Books without genres'],
  ['missing_moods', 'No moods', 'Books without moods'],
  ['missing_pub_year', 'No pub year', 'Books without publication year'],
  ['unmatched_hc', 'Unmatched HC', 'Not linked to Hardcover (excluding opt-outs)'],
  ['legacy_series', 'Legacy series', 'Have series_name but empty structured series JSON'],
  ['duplicates', 'Duplicate pairs', 'Same member has 2+ rows with the same title or Hardcover ID'],
];

const FREE_FILL_KINDS = new Set(['missing_covers', 'missing_lengths', 'missing_genres', 'missing_pub_year']);

const MERGE_FIELD_LABELS = [
  ['cover_url', 'Cover'],
  ['authors', 'Authors'],
  ['narrator', 'Narrator'],
  ['series', 'Series'],
  ['published_year', 'Published year'],
  ['page_count', 'Pages'],
  ['audio_runtime_minutes', 'Audio runtime'],
  ['genres', 'Genres'],
  ['moods', 'Moods'],
  ['tags', 'Tags'],
  ['hardcover_id', 'Hardcover ID'],
  ['isbn13', 'ISBN-13'],
  ['asin', 'ASIN'],
  ['locked_fields', 'Locked fields'],
];

export function libraryHealthCardHTML(d, bytes) {
  const h = d.health || {};
  const c = h.caches || {};
  const hcCfg = d.hc_catchup || { enabled: false, reserve: 400, window_minutes: 90, retry_older_days: 30 };
  const hcQuota = d.integrations?.hardcover?.quota || null;
  const hcConfigured = Boolean(d.integrations?.hardcover?.configured);
  const metricVal = (key) => (key === 'duplicates' ? (h.duplicate_groups || 0) : (h[key] || 0));

  const quotaLineBits = [];
  if (hcQuota?.observed && hcQuota.remaining != null) {
    quotaLineBits.push(`Quota: ${hcQuota.remaining.toLocaleString()} / ${(hcQuota.limit || 5000).toLocaleString()} left`);
  }
  if (hcCfg.last_run_at) {
    const dt = new Date(hcCfg.last_run_at);
    const whenStr = Number.isNaN(dt.getTime()) ? hcCfg.last_run_at : dt.toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
    quotaLineBits.push(`Last run ${whenStr}${hcCfg.last_summary ? ` (${hcCfg.last_summary})` : ''}`);
  }

  return `
    <div class="card">
      <div class="k">Library health &amp; backups</div>
      <div class="health-chips" style="margin:8px 0 10px">
        ${HEALTH_METRICS.map(([key, label, tip]) => {
          const n = metricVal(key);
          const warn = (key === 'missing_lengths' || key === 'duplicates' || key === 'legacy_series') && n > 0;
          return `<button type="button" class="pill health-chip${warn ? ' is-warn' : ''}${n === 0 ? ' is-zero' : ''}" data-kind="${key}" data-label="${esc(label)}" title="${esc(tip)} — click to inspect">
            <strong>${n}</strong> ${esc(label)}
          </button>`;
        }).join('')}
      </div>
      <div class="muted small">
        Caches: ${c.metadata_cache || 0} metadata · ${c.hc_misses || 0} HC misses · ${c.series_cache || 0} series rosters${c.stale_series_cache ? ` (${c.stale_series_cache} &gt;7d old)` : ''}.
      </div>
      <div class="muted small" style="margin-top:4px">${d.backups.count} snapshot${d.backups.count === 1 ? '' : 's'} on disk (${bytes(d.backups.bytes)}),
      newest ${esc(d.backups.newest || '—')} — nightly snapshots are automatic; ♻ Restore rolls one account back to any of them.</div>
      ${hcConfigured ? `
      <div style="margin-top:10px;padding:8px 10px;border-radius:8px;background:var(--panel-2);border:1px solid var(--line);display:flex;flex-direction:column;gap:4px">
        <label style="display:flex;align-items:center;gap:8px;cursor:pointer;font-size:13px;font-weight:500">
          <input type="checkbox" id="admin-hc-catchup-toggle"${hcCfg.enabled ? ' checked' : ''}>
          <span>Auto pre-reset Hardcover catch-up</span>
        </label>
        <div class="muted small">
          Runs ~${hcCfg.window_minutes}m before midnight UTC reset using unused daily quota (keeps ${hcCfg.reserve} calls reserved) until caught up · excludes series rosters.
          ${quotaLineBits.length ? `<br>${esc(quotaLineBits.join(' · '))}` : ''}
        </div>
      </div>` : ''}
      <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin-top:10px">
        ${hcConfigured ? `<button class="btn ghost" id="admin-hc-catchup-now" style="padding:3px 10px;font-size:12px"
          title="Run the full catch-up sweep now: copy sibling covers, batch-refresh matched Hardcover books (50/call), look up unmatched books (keeping ${hcCfg.reserve} calls reserved), and free-fill remaining gaps.">⚡ Run catch-up now</button>` : ''}
        <button class="btn ghost" id="admin-refresh-missing" style="padding:3px 10px;font-size:12px"
          title="Preview &amp; re-pull missing covers, lengths, series, genres, moods &amp; pub years for every member's books from Hardcover (matched books are batched 50/call).">↻ Fill gaps (Hardcover)</button>
        <button class="btn ghost" id="admin-free-gap-fill" style="padding:3px 10px;font-size:12px"
          title="Preview &amp; fill missing covers, pages, runtimes, genres, pub years &amp; IDs from free sources (Apple Books, Open Library, Google Books, Audnexus) — prioritizes covers &amp; lengths, skips books checked in the last 30 days, zero Hardcover quota.">✨ Free multi-source fill (50)</button>
        ${(c.stale_series_cache || 0) > 0 && hcConfigured ? `<button class="btn ghost" id="admin-refresh-series" style="padding:3px 10px;font-size:12px"
          title="Manually refresh stale (&gt;7d old) Hardcover series rosters (stops cleanly at quota reserve).">📚 Refresh stale series (${c.stale_series_cache})</button>` : ''}
        ${(h.missing_covers || 0) > 0 ? `<button class="btn ghost" id="admin-pool-covers" style="padding:3px 10px;font-size:12px"
          title="Copy cover URLs from sibling copies already in the database (matched by Hardcover ID or title+author) — instant, zero API calls.">🖼 Copy covers from DB</button>` : ''}
        ${(h.legacy_series || 0) > 0 ? `<button class="btn ghost" id="admin-sync-legacy-series" style="padding:3px 10px;font-size:12px"
          title="Populate structured series JSON from legacy series_name/series_order locally (instant, zero API calls).">🔧 Sync ${h.legacy_series} legacy series</button>` : ''}
        <button class="btn ghost" id="admin-manage-backups" style="padding:3px 10px;font-size:12px"
          title="View all auto &amp; manual snapshots, take a snapshot now, or prune old manual snapshots.">💾 Manage backups</button>
        <button class="btn ghost" id="admin-run-cleanup" style="padding:3px 10px;font-size:12px"
          title="Run the janitor right now (prunes expired sessions, old jobs, stale caches, and temp files).">🧹 Run cleanup</button>
        ${(c.hc_misses || 0) > 0 ? `<button class="btn ghost" id="admin-clear-hc-misses" style="padding:3px 10px;font-size:12px"
          title="Clear negative Hardcover lookup misses so previously-unmatched books can retry right away.">Clear ${c.hc_misses} HC misses</button>` : ''}
      </div>
      <div id="admin-job-preview" style="margin-top:8px"></div>
      <div class="muted small" id="admin-refresh-missing-hint" style="margin-top:6px"></div>
    </div>`;
}

function bookMetaBadges(b) {
  const bits = [];
  if (b.events_count) bits.push(`${b.events_count} event${b.events_count === 1 ? '' : 's'}`);
  if (b.tbr_status) bits.push(`TBR: ${b.tbr_status}`);
  if (b.series_name) bits.push(`${b.series_name}${b.series_order != null ? ` #${b.series_order}` : ''}`);
  if (b.page_count) bits.push(`${b.page_count} pp`);
  if (b.audio_runtime_minutes) bits.push(`${Math.round(b.audio_runtime_minutes / 60 * 10) / 10}h audio`);
  if (b.hardcover_id) bits.push(`HC #${b.hardcover_id}`);
  if (b.hardcover_excluded) bits.push('HC skipped');
  if (b.isbn13) bits.push(`ISBN ${b.isbn13}`);
  if (b.asin) bits.push(`ASIN ${b.asin}`);
  if (b.locked_fields?.length) bits.push(`🔒 ${b.locked_fields.length} locked`);
  if (b.source_provider) bits.push(b.source_provider);
  return bits.join(' · ') || 'bare row';
}

function fmtMergeVal(field, val) {
  if (val === null || val === undefined || val === '') return '—';
  if (field === 'cover_url') return val ? 'Cover image' : '—';
  if (field === 'audio_runtime_minutes') return `${Math.round(Number(val) / 60 * 10) / 10}h (${val}m)`;
  if (field === 'hardcover_id') return `#${val}`;
  if (field === 'series') {
    if (!Array.isArray(val) || !val.length) return '—';
    return val.map((s) => `${s.name}${s.order != null ? ` #${s.order}` : ''}`).join(', ');
  }
  if (Array.isArray(val)) return val.length ? val.join(', ') : '—';
  return String(val);
}

function valsEqual(a, b) {
  return JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
}

function renderJobPreview(container, preview, { title, onStart, onCancel, allowZeroStart = false }) {
  if (!container || !container.isConnected) return;
  const sample = preview.sample || [];
  const remaining = Math.max(0, (preview.total_eligible || 0) - sample.length);
  const batchNote = preview.matched_batched != null
    ? `<div class="muted small" style="margin-top:4px">${preview.matched_batched} matched (${preview.est_matched_calls || 0} batched HC call${preview.est_matched_calls === 1 ? '' : 's'}) · ${preview.unmatched_lookups || 0} unmatched HC lookup${preview.unmatched_lookups === 1 ? '' : 's'}${preview.reserve ? ` · keeps ${preview.reserve} quota reserved` : ''}</div>`
    : (preview.job === 'free_gap_fill'
      ? `<div class="muted small" style="margin-top:4px">Prioritizes missing covers &amp; lengths first${preview.skipped_recent ? ` · ${preview.skipped_recent} recently checked skipped (${preview.cooldown_days || 30}d cooldown)` : ''}</div>`
      : '');
  container.innerHTML = `
    <div style="padding:10px 12px;border-radius:8px;background:var(--panel-2);border:1px solid var(--line)">
      <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap">
        <strong style="font-size:13px">${esc(title)}</strong>
        <span class="muted small"><strong>${preview.total_eligible}</strong> eligible · will process up to <strong>${preview.will_process}</strong></span>
      </div>
      ${batchNote}
      ${sample.length ? `
        <div style="margin:8px 0;max-height:180px;overflow-y:auto;display:flex;flex-direction:column;gap:4px">
          ${sample.map((s) => `
            <div class="small" style="display:flex;justify-content:space-between;gap:8px;flex-wrap:wrap">
              <span><strong>${esc(s.title)}</strong>${s.author ? ` <span class="muted">by ${esc(s.author)}</span>` : ''} <span class="muted">(${esc(s.user_name)})</span></span>
              ${s.missing?.length ? `<span class="muted">missing: ${esc(s.missing.join(', '))}</span>` : ''}
            </div>`).join('')}
          ${remaining > 0 ? `<div class="muted small">…and ${remaining} more eligible</div>` : ''}
        </div>`
        : '<div class="muted small" style="margin:8px 0">No eligible items right now — everything looks up to date.</div>'}
      <div style="display:flex;gap:8px;align-items:center">
        <button type="button" class="btn preview-start" style="padding:3px 12px;font-size:12px"${preview.will_process === 0 && !allowZeroStart ? ' disabled' : ''}>Start job</button>
        <button type="button" class="btn ghost preview-cancel" style="padding:3px 10px;font-size:12px">Cancel</button>
      </div>
    </div>`;

  container.querySelector('.preview-cancel')?.addEventListener('click', () => {
    container.innerHTML = '';
    onCancel?.();
  });
  container.querySelector('.preview-start')?.addEventListener('click', () => {
    container.innerHTML = '';
    onStart?.();
  });
}

function pickDefaultKeepId(books) {
  const sorted = [...books].sort((a, b) =>
    (b.events_count || 0) - (a.events_count || 0)
    || (b.hardcover_id ? 1 : 0) - (a.hardcover_id ? 1 : 0)
    || (b.cover_url ? 1 : 0) - (a.cover_url ? 1 : 0)
    || a.id - b.id);
  return sorted[0]?.id;
}

function renderTitleHTML(b, currentUserId) {
  const isOwn = currentUserId != null && Number(b.user_id) === Number(currentUserId);
  if (isOwn) {
    return `<button type="button" class="hm-open-book" data-id="${b.id}" title="Open book details" style="background:none;border:0;padding:0;color:var(--accent);font:inherit;font-weight:600;text-align:left;cursor:pointer;text-decoration:underline;text-underline-offset:2px">${esc(b.title)}</button>`;
  }
  return `<span class="t">${esc(b.title)}</span>`;
}

function renderMergePreviewHTML(preview, keepId, dropId) {
  const diffs = MERGE_FIELD_LABELS.filter(([field]) => !valsEqual(preview.keep[field], preview.merged[field]));
  const tr = preview.transfers || {};
  const transferBits = [];
  if (tr.events) transferBits.push(`${tr.events} event${tr.events === 1 ? '' : 's'} moved`);
  if (tr.tbr) transferBits.push('TBR entry adopted');
  if (tr.comments) transferBits.push(`${tr.comments} comment${tr.comments === 1 ? '' : 's'} moved`);
  if (tr.other) transferBits.push(`${tr.other} other link${tr.other === 1 ? '' : 's'} moved`);

  return `
    <div style="padding:10px 12px;border-radius:8px;background:var(--panel);border:1px solid var(--accent)">
      <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:6px">
        <strong style="font-size:13px">Merge preview: #${dropId} → keep #${keepId}</strong>
        <span class="muted small">${transferBits.length ? esc(transferBits.join(' · ')) : 'No events or links to transfer'}</span>
      </div>
      ${diffs.length ? `
        <table class="lib-table static" style="margin-bottom:8px">
          <thead><tr><th>Field</th><th>Keep #${keepId} (now)</th><th>After merge</th></tr></thead>
          <tbody>${diffs.map(([field, label]) => `
            <tr>
              <td class="small"><strong>${esc(label)}</strong></td>
              <td class="muted small">${esc(fmtMergeVal(field, preview.keep[field]))}</td>
              <td class="small">${esc(fmtMergeVal(field, preview.merged[field]))}</td>
            </tr>`).join('')}</tbody>
        </table>`
        : '<div class="muted small" style="margin-bottom:8px">No new metadata fields to fill — keep copy already has all values.</div>'}
      <div style="display:flex;gap:8px;align-items:center">
        <button type="button" class="btn dupe-confirm-merge" data-keep="${keepId}" data-drop="${dropId}" style="padding:3px 12px;font-size:12px">Confirm merge</button>
        <button type="button" class="btn ghost dupe-cancel-preview" style="padding:3px 10px;font-size:12px">Cancel</button>
      </div>
    </div>`;
}

function openHealthModal(kind, label, users, reload, currentUserId) {
  let selectedUid = '';
  const userOpts = `<option value="">All members</option>` + (users || []).map((u) =>
    `<option value="${u.id}">${esc(u.name)}</option>`).join('');

  openModal(`
    <h2 style="margin-top:0">Library health — ${esc(label)}</h2>
    <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin-bottom:10px">
      <select id="hm-user" aria-label="Filter by member">${userOpts}</select>
      ${FREE_FILL_KINDS.has(kind) ? `<button type="button" class="btn ghost" id="hm-free-fill" style="padding:3px 10px;font-size:12px">✨ Free-fill this category (50)</button>` : ''}
      <span class="muted small" id="hm-count">Loading…</span>
    </div>
    <div id="hm-preview" style="margin-bottom:10px"></div>
    <div id="hm-body"><div class="loading">Loading…</div></div>`);

  const bindOwnBookLinks = (root) => {
    root.querySelectorAll('.hm-open-book').forEach((btn) =>
      btn.addEventListener('click', () => bookModal(+btn.dataset.id)));
  };

  const load = async () => {
    const body = $('#hm-body');
    const countEl = $('#hm-count');
    if (!body) return;
    body.innerHTML = '<div class="loading">Loading…</div>';
    try {
      const qs = new URLSearchParams({ kind, limit: '100' });
      if (selectedUid) qs.set('user_id', selectedUid);
      const data = await api('/admin/health/items?' + qs.toString());
      if (!body.isConnected) return;

      if (kind === 'duplicates') {
        const groups = data.groups || [];
        countEl.textContent = `${data.total} duplicate group${data.total === 1 ? '' : 's'}`;
        if (!groups.length) {
          body.innerHTML = '<div class="muted small">No per-member duplicate books found.</div>';
          return;
        }
        const selectedKeep = new Map(groups.map((g, gi) => [gi, pickDefaultKeepId(g.books)]));

        const renderGroupCopies = (g, gi) => {
          const keepId = selectedKeep.get(gi);
          return g.books.map((bk) => {
            const isKeep = bk.id === keepId;
            return `
              <div class="dupe-copy" style="${isKeep ? 'border-color:var(--accent)' : ''}">
                <div style="display:flex;gap:8px;align-items:flex-start">
                  ${bk.cover_url ? `<img class="rev-mini-cover" src="${esc(bk.cover_url)}" alt="" loading="lazy">` : '<div class="rev-mini-cover rev-cover-ph">?</div>'}
                  <div style="min-width:0;flex:1">
                    <div style="font-size:13px">${renderTitleHTML(bk, currentUserId)} <span class="muted small">#${bk.id}</span></div>
                    <div class="muted small">${esc(bk.author || 'Unknown')}</div>
                    <div class="muted small" style="margin-top:2px">${esc(bookMetaBadges(bk))}</div>
                  </div>
                </div>
                <div style="display:flex;gap:6px;flex-wrap:wrap;margin-top:8px">
                  <button type="button" class="btn ghost dupe-pick-keep${isKeep ? ' sel' : ''}" data-gi="${gi}" data-id="${bk.id}" aria-pressed="${isKeep}" style="padding:2px 10px;font-size:12px">${isKeep ? '✓ Keeping' : 'Keep this'}</button>
                  ${!isKeep ? `<button type="button" class="btn ghost dupe-preview-btn" data-gi="${gi}" data-drop="${bk.id}" style="padding:2px 10px;font-size:12px">Preview merge</button>` : ''}
                </div>
              </div>`;
          }).join('');
        };

        const bindGroupEvents = (groupEl, g, gi) => {
          bindOwnBookLinks(groupEl);
          groupEl.querySelectorAll('.dupe-pick-keep').forEach((btn) => btn.addEventListener('click', () => {
            selectedKeep.set(gi, +btn.dataset.id);
            const grid = groupEl.querySelector('.dupe-copies-grid');
            const previewEl = groupEl.querySelector('.dupe-preview');
            if (grid) grid.innerHTML = renderGroupCopies(g, gi);
            if (previewEl) previewEl.innerHTML = '';
            bindGroupEvents(groupEl, g, gi);
          }));
          groupEl.querySelectorAll('.dupe-preview-btn').forEach((btn) => btn.addEventListener('click', guard(async () => {
            const keepId = selectedKeep.get(gi);
            const dropId = +btn.dataset.drop;
            const previewEl = groupEl.querySelector('.dupe-preview');
            if (!previewEl) return;
            previewEl.innerHTML = '<div class="muted small">Loading merge preview…</div>';
            const preview = await api(`/admin/health/merge-preview?keep_id=${keepId}&drop_id=${dropId}`);
            if (!previewEl.isConnected) return;
            previewEl.innerHTML = renderMergePreviewHTML(preview, keepId, dropId);
            previewEl.querySelector('.dupe-cancel-preview')?.addEventListener('click', () => {
              previewEl.innerHTML = '';
            });
            previewEl.querySelector('.dupe-confirm-merge')?.addEventListener('click', guard(async (e) => {
              const confirmBtn = e.currentTarget;
              confirmBtn.disabled = true;
              confirmBtn.textContent = 'Merging…';
              const r = await api('/admin/health/merge-duplicate', {
                method: 'POST',
                body: { keep_id: keepId, drop_id: dropId },
              });
              toast(`Merged #${dropId} → #${keepId} (${r.events_moved} event${r.events_moved === 1 ? '' : 's'} moved)`);
              await load();
              reload();
            }));
          })));
        };

        body.innerHTML = `<div class="dupe-list">${groups.map((g, gi) => `
          <div class="dupe-group" data-gi="${gi}">
            <div class="muted small" style="margin-bottom:6px"><strong>${esc(g.user_name)}</strong> · ${esc(g.reason)} (${g.books.length} copies)</div>
            <div class="dupe-copies-grid" style="display:grid;grid-template-columns:repeat(auto-fit,minmax(230px,1fr));gap:10px">
              ${renderGroupCopies(g, gi)}
            </div>
            <div class="dupe-preview" style="margin-top:8px"></div>
          </div>`).join('')}</div>`;

        body.querySelectorAll('.dupe-group').forEach((groupEl) => {
          const gi = +groupEl.dataset.gi;
          bindGroupEvents(groupEl, groups[gi], gi);
        });
        return;
      }

      const items = data.items || [];
      countEl.textContent = `Showing ${items.length} of ${data.total}`;
      if (!items.length) {
        body.innerHTML = '<div class="muted small">None found — clean!</div>';
        return;
      }
      body.innerHTML = `<table class="lib-table static">
        <thead><tr><th>Book</th><th>Member</th><th>Info</th><th>Actions</th></tr></thead>
        <tbody>${items.map((b) => {
          const showSkipHc = kind === 'unmatched_hc' || !b.hardcover_id;
          const lockedTip = b.locked_fields?.length ? `Locked: ${b.locked_fields.join(', ')}` : '';
          return `
            <tr>
              <td><div>${renderTitleHTML(b, currentUserId)}</div><div class="muted small">${esc(b.author || '')}</div></td>
              <td class="muted small">${esc(b.user_name)}</td>
              <td class="muted small" title="${esc(lockedTip)}">${esc(bookMetaBadges(b))}</td>
              <td style="white-space:nowrap">
                <button type="button" class="btn ghost hm-refresh-book" data-id="${b.id}" style="padding:2px 8px;font-size:12px" title="Re-pull metadata from all 5 providers">↻ Refresh</button>
                ${showSkipHc ? `<button type="button" class="btn ghost hm-exclude-hc${b.hardcover_excluded ? ' sel' : ''}" data-id="${b.id}" data-excluded="${b.hardcover_excluded ? '1' : '0'}" style="padding:2px 8px;font-size:12px" title="${b.hardcover_excluded ? 'Re-enable Hardcover matching for this book' : 'Skip Hardcover matching for this book'}">${b.hardcover_excluded ? 'Include HC' : 'Skip HC'}</button>` : ''}
              </td>
            </tr>`;
        }).join('')}</tbody>
      </table>`;

      bindOwnBookLinks(body);

      body.querySelectorAll('.hm-refresh-book').forEach((btn) => btn.addEventListener('click', async () => {
        const bookId = +btn.dataset.id;
        btn.disabled = true;
        btn.textContent = '…';
        try {
          const r = await api('/admin/health/refresh-book', { method: 'POST', body: { book_id: bookId } });
          const changed = r.changed || [];
          const failed = (r.failed_sources || []).map((s) => s.label || s.source);
          const skipped = r.skipped_locked || [];
          let msg = changed.length
            ? `Refreshed #${bookId}: updated ${changed.join(', ')}`
            : (r.matched ? `Refreshed #${bookId}: already up to date` : `Refreshed #${bookId}: no matching sources`);
          if (skipped.length) msg += ` (locked: ${skipped.join(', ')})`;
          if (failed.length) msg += ` · failed: ${failed.join(', ')}`;
          toast(msg, 5000);
          await load();
          reload();
        } catch (err) {
          toast('Refresh failed: ' + err.message, 5000);
          if (btn.isConnected) { btn.disabled = false; btn.textContent = '↻ Refresh'; }
        }
      }));

      body.querySelectorAll('.hm-exclude-hc').forEach((btn) => btn.addEventListener('click', guard(async () => {
        const bookId = +btn.dataset.id;
        const nextExcluded = btn.dataset.excluded === '1' ? 0 : 1;
        btn.disabled = true;
        await api('/admin/health/exclude-hc', {
          method: 'POST',
          body: { book_id: bookId, excluded: nextExcluded },
        });
        toast(nextExcluded ? `Skipped Hardcover matching for #${bookId}` : `Re-enabled Hardcover matching for #${bookId}`);
        await load();
        reload();
      })));
    } catch (err) {
      if (body.isConnected) body.innerHTML = `<div class="muted small">Failed to load: ${esc(err.message)}</div>`;
    }
  };

  $('#hm-user')?.addEventListener('change', (e) => {
    selectedUid = e.target.value;
    const prevEl = $('#hm-preview');
    if (prevEl) prevEl.innerHTML = '';
    load();
  });

  $('#hm-free-fill')?.addEventListener('click', guard(async (e) => {
    const btn = e.currentTarget;
    const prevEl = $('#hm-preview');
    const qs = new URLSearchParams({ job: 'free_gap_fill', kind, limit: '50' });
    if (selectedUid) qs.set('user_id', selectedUid);
    if (prevEl) prevEl.innerHTML = '<div class="muted small">Checking eligible books…</div>';
    const preview = await api('/admin/health/preview?' + qs.toString());
    if (!prevEl || !prevEl.isConnected) return;
    renderJobPreview(prevEl, preview, {
      title: `Preview: Free-fill ${label}`,
      onStart: async () => {
        btn.disabled = true;
        btn.textContent = 'Running…';
        try {
          const payload = { kind, limit: 50 };
          if (selectedUid) payload.user_id = +selectedUid;
          const { id } = await api('/jobs', { method: 'POST', body: { kind: 'free_gap_fill', payload } });
          const r = await pollJob(id, {
            isStale: () => !btn.isConnected,
            onProgress: (j) => { btn.textContent = `Running… ${j.progress_label || j.progress + '%'}`; },
          });
          if (!r) return;
          toast(`Free gap fill: updated ${r.updated} of ${r.checked} books`);
          await load();
          reload();
        } catch (err) {
          toast('Free gap fill failed: ' + err.message, 5000);
        } finally {
          if (btn.isConnected) { btn.disabled = false; btn.textContent = '✨ Free-fill this category (50)'; }
        }
      },
    });
  }));

  load();
}

function openBackupsModal(d, bytes, reload) {
  const curSchema = d.instance?.schema_version;
  openModal(`
    <h2 style="margin-top:0">Backups &amp; snapshots</h2>
    <div id="bk-summary" class="muted small" style="margin-bottom:10px">Loading…</div>
    <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin-bottom:10px">
      <button type="button" class="btn" id="bk-take-now" style="padding:3px 12px;font-size:12px">📸 Take snapshot now</button>
      <button type="button" class="btn ghost" id="bk-prune-manual" style="padding:3px 10px;font-size:12px">🧹 Prune old manual (keep 5)</button>
    </div>
    <div id="bk-list"><div class="loading">Loading…</div></div>`);

  const load = async () => {
    const sumEl = $('#bk-summary');
    const listEl = $('#bk-list');
    if (!listEl) return;
    try {
      const { backups } = await api('/backup');
      if (!listEl.isConnected) return;
      const autos = backups.filter((b) => b.kind === 'auto');
      const manuals = backups.filter((b) => b.kind !== 'auto');
      const totalBytes = backups.reduce((s, b) => s + (b.bytes || 0), 0);
      const autoBytes = autos.reduce((s, b) => s + (b.bytes || 0), 0);
      const manualBytes = manuals.reduce((s, b) => s + (b.bytes || 0), 0);
      if (sumEl) {
        sumEl.textContent = `${backups.length} snapshots (${bytes(totalBytes)}) · ${autos.length} auto (${bytes(autoBytes)}, policy: 14 daily · 8 weekly · 6 monthly) · ${manuals.length} manual (${bytes(manualBytes)}). Cache tables are stripped from snapshots.`;
      }
      const pruneBtn = $('#bk-prune-manual');
      if (pruneBtn) pruneBtn.disabled = manuals.length <= 5;
      listEl.innerHTML = backups.length ? `
        <div style="max-height:420px;overflow-y:auto">
          <table class="lib-table static">
            <thead><tr><th>Snapshot</th><th>Type</th><th>Schema</th><th>Size</th><th>Date</th><th></th></tr></thead>
            <tbody>${backups.map((b) => {
              const old = curSchema != null && b.schema_version != null && b.schema_version !== curSchema;
              const dateStr = b.mtime ? b.mtime.slice(0, 16).replace('T', ' ') : '—';
              return `<tr>
                <td class="ellip small" title="${esc(b.name)}">${esc(b.name)}</td>
                <td><span class="pill" style="font-size:11px">${esc(b.kind || (b.name.startsWith('booktracker-') && /^booktracker-\d{14}/.test(b.name) ? 'auto' : 'manual'))}</span></td>
                <td class="small${old ? ' muted' : ''}">${b.schema_version != null ? `v${b.schema_version}${old ? ' (old)' : ''}` : '—'}</td>
                <td class="small">${bytes(b.bytes)}</td>
                <td class="muted small">${esc(dateStr)}</td>
                <td><button type="button" class="btn ghost danger bk-del" data-name="${esc(b.name)}" style="padding:1px 7px;font-size:11px" title="Delete snapshot">✕</button></td>
              </tr>`;
            }).join('')}</tbody>
          </table>
        </div>`
        : '<div class="muted small">No snapshots found.</div>';

      listEl.querySelectorAll('.bk-del').forEach((btn) =>
        btn.addEventListener('click', guard(async () => {
          const name = btn.dataset.name;
          if (!confirm(`Delete snapshot "${name}"? This cannot be undone.`)) return;
          btn.disabled = true;
          await api('/admin/backups/' + encodeURIComponent(name), { method: 'DELETE' });
          toast(`Deleted ${name}`);
          await load();
          reload();
        })));
    } catch (err) {
      if (listEl.isConnected) listEl.innerHTML = `<div class="muted small">${esc(err.message)}</div>`;
    }
  };

  $('#bk-take-now')?.addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    btn.disabled = true;
    btn.textContent = 'Taking snapshot…';
    try {
      const r = await api('/backup', { method: 'POST' });
      toast(`Snapshot saved: ${r.file} (${bytes(r.bytes)})`);
      await load();
      reload();
    } catch (err) {
      toast(err.message, 5000);
    } finally {
      if (btn.isConnected) { btn.disabled = false; btn.textContent = '📸 Take snapshot now'; }
    }
  });

  $('#bk-prune-manual')?.addEventListener('click', guard(async (e) => {
    if (!confirm('Delete all manual snapshots older than the newest 5?')) return;
    const btn = e.currentTarget;
    btn.disabled = true;
    const r = await api('/admin/backups/prune-manual', { method: 'POST', body: { keep: 5 } });
    toast(r.deleted ? `Pruned ${r.deleted} manual snapshot${r.deleted === 1 ? '' : 's'} (freed ${bytes(r.freed_bytes)})` : 'Nothing to prune');
    await load();
    reload();
  }));

  load();
}

const fmtBytes = (n) => (n == null ? '—' : n > 1048576 ? `${(n / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);

export function bindLibraryHealth(d, reload, bytes = fmtBytes) {
  const hint = $('#admin-refresh-missing-hint');
  const previewBox = $('#admin-job-preview');
  const currentUserId = d.current_user_id ?? null;

  document.querySelectorAll('.health-chip').forEach((btn) =>
    btn.addEventListener('click', () => openHealthModal(btn.dataset.kind, btn.dataset.label, d.users, reload, currentUserId)));

  const startBookRefresh = async (btn) => {
    btn.disabled = true;
    btn.textContent = 'Running…';
    if (hint) hint.textContent = '';
    try {
      const { id } = await api('/jobs', { method: 'POST', body: { kind: 'book_refresh', payload: { only_missing: true, all_users: true } } });
      const r = await pollJob(id, {
        isStale: () => !btn.isConnected,
        onProgress: (j) => { btn.textContent = `Running… ${j.progress_label || j.progress + '%'}`; },
      });
      if (!r) return;
      if (r.capped) {
        const at = r.cap_resets_at ? new Date(r.cap_resets_at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }) : '';
        if (hint) hint.textContent = `Stopped — Hardcover's daily limit (resets ${at}). Re-run it after that.`;
      } else if (hint) {
        hint.textContent = `${r.candidates} candidate${r.candidates === 1 ? '' : 's'} across ${r.users} member${r.users === 1 ? '' : 's'}: ${r.matched} matched, ${r.updated} updated.`;
      }
      toast(`Metadata sweep: ${r.matched} of ${r.candidates} matched`);
      if (btn.isConnected) reload();
    } catch (err) {
      if (hint) hint.textContent = '';
      toast('Sweep failed: ' + err.message);
    } finally {
      if (btn.isConnected) { btn.disabled = false; btn.textContent = '↻ Fill gaps (Hardcover)'; }
    }
  };

  const startFreeGapFill = async (btn) => {
    btn.disabled = true;
    btn.textContent = 'Running…';
    if (hint) hint.textContent = '';
    try {
      const { id } = await api('/jobs', { method: 'POST', body: { kind: 'free_gap_fill', payload: { limit: 50 } } });
      const r = await pollJob(id, {
        isStale: () => !btn.isConnected,
        onProgress: (j) => { btn.textContent = `Running… ${j.progress_label || j.progress + '%'}`; },
      });
      if (!r) return;
      const f = r.filled || {};
      const idBits = [f.isbn13 ? `${f.isbn13} ISBNs` : '', f.asin ? `${f.asin} ASINs` : ''].filter(Boolean).join(', ');
      const detail = `${r.updated} of ${r.checked} books updated (${f.cover_url || 0} covers, ${f.page_count || 0} pages, ${f.audio_runtime_minutes || 0} runtimes, ${f.genres || 0} genres, ${f.published_year || 0} pub years${idBits ? `, ${idBits}` : ''}).`;
      if (hint) hint.textContent = detail;
      toast(`Free multi-source fill: ${r.updated} updated`);
      if (btn.isConnected) reload();
    } catch (err) {
      toast('Free gap fill failed: ' + err.message, 5000);
    } finally {
      if (btn.isConnected) { btn.disabled = false; btn.textContent = '✨ Free multi-source fill (50)'; }
    }
  };

  $('#admin-hc-catchup-toggle')?.addEventListener('change', guard(async (e) => {
    const cb = e.currentTarget;
    cb.disabled = true;
    try {
      const r = await api('/admin/settings/hc-catchup', {
        method: 'PUT',
        body: { enabled: cb.checked },
      });
      toast(r.hc_catchup?.enabled
        ? 'Auto pre-reset Hardcover catch-up enabled'
        : 'Auto pre-reset Hardcover catch-up paused');
    } catch (err) {
      cb.checked = !cb.checked;
      toast(err.message, 5000);
    } finally {
      if (cb.isConnected) cb.disabled = false;
    }
  }));

  const startHcCatchup = async (btn) => {
    btn.disabled = true;
    btn.textContent = 'Running…';
    if (hint) hint.textContent = '';
    try {
      const { id } = await api('/jobs', { method: 'POST', body: { kind: 'hc_catchup', payload: {} } });
      const r = await pollJob(id, {
        isStale: () => !btn.isConnected,
        onProgress: (j) => { btn.textContent = `Running… ${j.progress_label || j.progress + '%'}`; },
      });
      if (!r) return;
      const bits = [];
      if (r.covers_pooled) bits.push(`${r.covers_pooled} pooled covers`);
      if (r.hc_updated) bits.push(`${r.hc_updated} HC updated`);
      if (r.free_updated) bits.push(`${r.free_updated} free-filled`);
      if (r.capped) bits.push('stopped at daily cap');
      else if (r.reserve_hit) bits.push(`stopped at ${r.reserve} quota reserve`);
      const summary = bits.length ? bits.join(' · ') : 'Already caught up (0 changes)';
      if (hint) hint.textContent = `Catch-up: ${summary}.`;
      toast(`Catch-up complete: ${summary}`);
      if (btn.isConnected) reload();
    } catch (err) {
      if (hint) hint.textContent = '';
      toast('Catch-up failed: ' + err.message, 5000);
    } finally {
      if (btn.isConnected) { btn.disabled = false; btn.textContent = '⚡ Run catch-up now'; }
    }
  };

  const startRefreshSeries = async (btn) => {
    const origLabel = btn.textContent;
    btn.disabled = true;
    btn.textContent = 'Refreshing…';
    if (hint) hint.textContent = '';
    try {
      const { id } = await api('/jobs', { method: 'POST', body: { kind: 'refresh_series_rosters', payload: {} } });
      const r = await pollJob(id, {
        isStale: () => !btn.isConnected,
        onProgress: (j) => { btn.textContent = `Refreshing… ${j.progress_label || j.progress + '%'}`; },
      });
      if (!r) return;
      const note = r.capped ? ' · stopped at daily cap'
        : r.reserve_hit ? ' · stopped at quota reserve' : '';
      const msg = `${r.refreshed} of ${r.candidates} stale series rosters refreshed${r.failed ? ` (${r.failed} failed)` : ''}${note}.`;
      if (hint) hint.textContent = msg;
      toast(`Series refresh: ${r.refreshed} updated`);
      if (btn.isConnected) reload();
    } catch (err) {
      if (hint) hint.textContent = '';
      toast('Series refresh failed: ' + err.message, 5000);
    } finally {
      if (btn.isConnected) { btn.disabled = false; btn.textContent = origLabel; }
    }
  };

  $('#admin-hc-catchup-now')?.addEventListener('click', guard(async (e) => {
    const btn = e.currentTarget;
    if (previewBox) previewBox.innerHTML = '<div class="muted small">Checking eligible books…</div>';
    const preview = await api('/admin/health/preview?job=hc_catchup');
    if (!previewBox || !previewBox.isConnected) return;
    renderJobPreview(previewBox, preview, {
      title: 'Preview: Hardcover catch-up sweep (sibling covers + batched HC + free fallback)',
      allowZeroStart: true,
      onStart: () => startHcCatchup(btn),
    });
  }));

  $('#admin-refresh-series')?.addEventListener('click', guard(async (e) => {
    const btn = e.currentTarget;
    if (previewBox) previewBox.innerHTML = '<div class="muted small">Checking stale series rosters…</div>';
    const preview = await api('/admin/health/preview?job=refresh_series_rosters');
    if (!previewBox || !previewBox.isConnected) return;
    renderJobPreview(previewBox, preview, {
      title: 'Preview: Refresh stale series rosters (>7d old)',
      onStart: () => startRefreshSeries(btn),
    });
  }));

  $('#admin-refresh-missing')?.addEventListener('click', guard(async (e) => {
    const btn = e.currentTarget;
    if (previewBox) previewBox.innerHTML = '<div class="muted small">Checking eligible books…</div>';
    const preview = await api('/admin/health/preview?job=book_refresh');
    if (!previewBox || !previewBox.isConnected) return;
    renderJobPreview(previewBox, preview, {
      title: 'Preview: Fill gaps (Hardcover)',
      onStart: () => startBookRefresh(btn),
    });
  }));

  $('#admin-free-gap-fill')?.addEventListener('click', guard(async (e) => {
    const btn = e.currentTarget;
    if (previewBox) previewBox.innerHTML = '<div class="muted small">Checking eligible books…</div>';
    const preview = await api('/admin/health/preview?job=free_gap_fill&limit=50');
    if (!previewBox || !previewBox.isConnected) return;
    renderJobPreview(previewBox, preview, {
      title: 'Preview: Free multi-source fill (50)',
      onStart: () => startFreeGapFill(btn),
    });
  }));

  $('#admin-pool-covers')?.addEventListener('click', guard(async () => {
    const r = await api('/admin/health/pool-covers', { method: 'POST' });
    toast(r.updated
      ? `Copied ${r.updated} cover${r.updated === 1 ? '' : 's'} from existing DB books (0 API calls)`
      : 'No matching sibling covers found in the database');
    reload();
  }));

  $('#admin-sync-legacy-series')?.addEventListener('click', guard(async () => {
    const r = await api('/admin/health/sync-legacy-series', { method: 'POST' });
    toast(`Synced ${r.updated} legacy series row${r.updated === 1 ? '' : 's'}`);
    reload();
  }));

  $('#admin-manage-backups')?.addEventListener('click', () => openBackupsModal(d, bytes, reload));

  $('#admin-run-cleanup')?.addEventListener('click', guard(async () => {
    const r = await api('/admin/health/run-cleanup', { method: 'POST' });
    const c = r.cleaned || {};
    const total = Object.values(c).reduce((s, n) => s + (Number(n) || 0), 0);
    toast(total ? `Cleanup removed ${total} stale item${total === 1 ? '' : 's'}` : 'Cleanup finished — everything was already tidy');
    reload();
  }));

  $('#admin-clear-hc-misses')?.addEventListener('click', guard(async () => {
    const r = await api('/admin/health/clear-hc-misses', { method: 'POST' });
    toast(`Cleared ${r.cleared} cached Hardcover miss${r.cleared === 1 ? '' : 'es'}`);
    reload();
  }));
}
