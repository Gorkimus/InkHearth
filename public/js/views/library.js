import { api } from '../api.js';
import { $, esc, tierBadge, debounce, TIERS, toast, guard } from '../ui.js';
import { view, registerRoute } from '../router.js';
import { bookModal } from '../book-modal.js';
import { openModal, closeModal, markViewDirty } from '../modal-shell.js';
import { openBatchStickersModal } from '../cover-sticker.js';

// Library filters live at module level so they survive view re-renders
// (rating a book re-runs the route; the selected filter should stick).
// `selected` is the multi-select for bulk actions — also a Set so ticked rows
// survive the re-renders that rating/filtering trigger. `sort` is the column
// sort ({ key, dir } | null = default newest-first).
const libState = { query: '', tier: '', format: '', author: '', missing: '', needs_refresh: false,
  picked: { tag: [], mood: [], genre: [] }, selected: new Set(), sort: null };

const MISSING_OPTIONS = [
  ['', 'All metadata'],
  ['any', 'Any missing field'],
  ['cover', 'Missing cover'],
  ['length', 'Missing length'],
  ['genres', 'Missing genres'],
  ['moods', 'Missing moods'],
  ['year', 'Missing pub year'],
  ['series', 'Unverified series'],
  ['unmatched_hc', 'Unmatched Hardcover'],
];

const hasSeries = (b) => (Array.isArray(b.series) && b.series.length > 0) || Boolean(b.series_name);
const isConfirmedStandalone = (b) => !hasSeries(b) && (
  Boolean(b.hardcover_id && b.metadata_refreshed_at)
  || (Array.isArray(b.locked_fields) && b.locked_fields.includes('series'))
);
const isUnverifiedSeries = (b) => !hasSeries(b) && !isConfirmedStandalone(b);
const isUnmatchedHc = (b) => !b.hardcover_id && !b.hardcover_excluded;

function coreMissingFields(b) {
  const miss = [];
  if (!b.cover_url) miss.push('cover');
  if (!b.page_count && !b.audio_runtime_minutes) miss.push('length');
  if (!Array.isArray(b.genres) || !b.genres.length) miss.push('genres');
  if (!Array.isArray(b.moods) || !b.moods.length) miss.push('moods');
  if (!b.published_year) miss.push('year');
  return miss;
}

function matchesMissingFilter(b, filter) {
  if (!filter) return true;
  if (filter === 'any') return coreMissingFields(b).length > 0 || isUnmatchedHc(b);
  if (filter === 'cover') return !b.cover_url;
  if (filter === 'length') return !b.page_count && !b.audio_runtime_minutes;
  if (filter === 'genres') return !Array.isArray(b.genres) || !b.genres.length;
  if (filter === 'moods') return !Array.isArray(b.moods) || !b.moods.length;
  if (filter === 'year') return !b.published_year;
  if (filter === 'series') return isUnverifiedSeries(b);
  if (filter === 'unmatched_hc') return isUnmatchedHc(b);
  return true;
}

function missingPillLabels(b, activeFilter) {
  const labels = [...coreMissingFields(b)];
  if (activeFilter === 'series' && isUnverifiedSeries(b)) labels.push('series unverified');
  if (isUnmatchedHc(b)) labels.push('no HC');
  return labels;
}

const TIER_RANK = { S: 5, A: 4, B: 3, C: 2, D: 1 };
const SORTS = {
  title: { get: (b) => (b.title || '').toLowerCase(), dir: 'asc' },
  author: { get: (b) => (b.author || '').toLowerCase(), dir: 'asc' },
  series: { get: (b) => `${(b.series_name || '').toLowerCase()} ${(b.series_order ?? 999999).toFixed(2).padStart(9, '0')}`, dir: 'asc' },
  tier: { get: (b) => TIER_RANK[b.rating] || 0, dir: 'desc' },
  year: { get: (b) => b.published_year || 0, dir: 'desc' },
  finished: { get: (b) => b.last_finished || '', dir: 'desc' },
};

// The three label types a book carries — personal tags, imported moods, and
// imported genres — filter identically: clicking a pill narrows the pile to
// books carrying that value, clicking another pill narrows further (ALL picked
// values must match), clicking a lit pill untoggles it. Each dropdown is the
// reset lever for its type ("All tags" clears that type's picks; picking a
// value collapses that type's picks to just it).
const LABELS = [
  { key: 'tag', all: 'All tags', list: (b) => b.tags || [] },
  { key: 'mood', all: 'All moods', list: (b) => b.moods || [] },
  { key: 'genre', all: 'All genres', list: (b) => b.genres || [] },
];

const BULK_LIST_FIELDS = [
  { key: 'tags', label: 'Tags', placeholder: 'favorites, cozy, reread' },
  { key: 'genres', label: 'Genres', placeholder: 'Fantasy, Sci-Fi' },
  { key: 'moods', label: 'Moods', placeholder: 'dark, adventurous' },
];

const BULK_SCALAR_FIELDS = [
  { key: 'series_name', label: 'Primary series', placeholder: 'e.g. The Cosmere' },
  { key: 'author', label: 'Author', placeholder: 'e.g. Brandon Sanderson' },
];

function openBulkEditModal(bookIds, onDone) {
  const n = bookIds.length;
  const overCap = n > 500;
  openModal(`
    <h2 style="margin-top:0">Bulk edit metadata (${n} book${n === 1 ? '' : 's'})</h2>
    <p class="muted small" style="margin:0 0 12px">Only checked sections are modified. Locked fields on individual books are skipped automatically.</p>
    ${overCap ? `<p class="small" style="color:var(--t-d);margin:0 0 10px">You have ${n} books selected — bulk edit supports up to 500 books at a time. Narrow your filter and try again.</p>` : ''}
    <div class="bulk-edit-grid">
      ${BULK_LIST_FIELDS.map((f) => `
        <div class="bulk-edit-section wide">
          <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap">
            <label style="display:inline-flex;align-items:center;gap:6px;cursor:pointer;font-weight:600;min-width:96px">
              <input type="checkbox" id="be-en-${f.key}"> ${esc(f.label)}
            </label>
            <select id="be-mode-${f.key}" aria-label="${esc(f.label)} action">
              <option value="add">Add</option>
              <option value="remove">Remove</option>
              <option value="replace">Replace all</option>
            </select>
            <input id="be-val-${f.key}" style="flex:1;min-width:150px" placeholder="${esc(f.placeholder)}" aria-label="${esc(f.label)} values">
          </div>
          <div class="muted small">Comma-separated. "Replace all" with an empty box clears all ${esc(f.label.toLowerCase())}.</div>
        </div>`).join('')}
      ${BULK_SCALAR_FIELDS.map((f) => `
        <div class="bulk-edit-section">
          <div style="display:flex;gap:8px;align-items:center;justify-content:space-between;flex-wrap:wrap">
            <label style="display:inline-flex;align-items:center;gap:6px;cursor:pointer;font-weight:600">
              <input type="checkbox" id="be-en-${f.key}"> ${esc(f.label)}
            </label>
            <select id="be-mode-${f.key}" aria-label="${esc(f.label)} action">
              <option value="set">Set to</option>
              <option value="clear">Clear</option>
            </select>
          </div>
          <input id="be-val-${f.key}" placeholder="${esc(f.placeholder)}" aria-label="${esc(f.label)} value">
        </div>`).join('')}
      <div class="bulk-edit-section wide">
        <div style="display:flex;gap:10px;align-items:center;flex-wrap:wrap">
          <label for="be-hc-excl" style="font-weight:600;min-width:170px">Skip Hardcover auto-match</label>
          <select id="be-hc-excl" style="flex:1;min-width:160px">
            <option value="">Leave unchanged</option>
            <option value="true">Enable — skip Hardcover auto-match</option>
            <option value="false">Disable — allow Hardcover auto-match</option>
          </select>
        </div>
      </div>
    </div>
    <div class="modal-foot">
      <button type="button" class="btn ghost" id="be-cancel">Cancel</button>
      <button type="button" class="btn" id="be-apply"${overCap ? ' disabled' : ''}>Apply to ${n} book${n === 1 ? '' : 's'}</button>
    </div>`);

  for (const f of BULK_LIST_FIELDS) {
    const en = $(`#be-en-${f.key}`);
    const mode = $(`#be-mode-${f.key}`);
    const val = $(`#be-val-${f.key}`);
    val.addEventListener('input', () => { if (val.value.trim()) en.checked = true; });
    mode.addEventListener('change', () => { if (mode.value === 'replace') en.checked = true; });
  }
  for (const f of BULK_SCALAR_FIELDS) {
    const en = $(`#be-en-${f.key}`);
    const mode = $(`#be-mode-${f.key}`);
    const val = $(`#be-val-${f.key}`);
    const syncMode = () => {
      const clearing = mode.value === 'clear';
      val.disabled = clearing;
      if (clearing) en.checked = true;
    };
    mode.addEventListener('change', syncMode);
    val.addEventListener('input', () => { if (val.value.trim()) en.checked = true; });
  }

  $('#be-cancel').addEventListener('click', () => closeModal());
  $('#be-apply').addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    const ops = {};
    for (const f of BULK_LIST_FIELDS) {
      if (!$(`#be-en-${f.key}`).checked) continue;
      const mode = $(`#be-mode-${f.key}`).value;
      const values = $(`#be-val-${f.key}`).value.split(',').map((s) => s.trim()).filter(Boolean);
      if ((mode === 'add' || mode === 'remove') && !values.length) {
        toast(`Enter at least one value for ${f.label}.`);
        return;
      }
      ops[f.key] = { mode, values };
    }
    for (const f of BULK_SCALAR_FIELDS) {
      if (!$(`#be-en-${f.key}`).checked) continue;
      const mode = $(`#be-mode-${f.key}`).value;
      if (mode === 'clear') {
        ops[f.key] = { mode: 'clear' };
      } else {
        const value = $(`#be-val-${f.key}`).value.trim();
        if (!value) {
          toast(`Enter a value for ${f.label}, or choose Clear.`);
          return;
        }
        ops[f.key] = { mode: 'set', value };
      }
    }
    const hcVal = $('#be-hc-excl').value;
    if (hcVal === 'true') ops.hardcover_excluded = true;
    else if (hcVal === 'false') ops.hardcover_excluded = false;

    if (!Object.keys(ops).length) {
      toast('Choose at least one field to update.');
      return;
    }

    btn.disabled = true;
    btn.textContent = 'Applying…';
    try {
      const r = await api('/books/bulk-edit', { method: 'POST', body: { book_ids: bookIds, ops } });
      let skippedNote = '';
      if (r.skipped_locked && typeof r.skipped_locked === 'object') {
        const bits = Array.isArray(r.skipped_locked)
          ? r.skipped_locked.map((s) => String(s))
          : Object.entries(r.skipped_locked).filter(([, c]) => Number(c) > 0).map(([k, c]) => `${k} (${c})`);
        if (bits.length) skippedNote = ` · skipped locked: ${bits.join(', ')}`;
      }
      closeModal({ skipRerender: true });
      toast(`Updated ${r.updated} book${r.updated === 1 ? '' : 's'}${skippedNote}`, 6000);
      await onDone();
    } catch (err) {
      if (btn.isConnected) {
        btn.disabled = false;
        btn.textContent = `Apply to ${n} book${n === 1 ? '' : 's'}`;
      }
      toast(err.message || 'Bulk edit failed', 6000);
    }
  });
}

function dupeMetaBadges(b) {
  const bits = [];
  if (b.events_count) bits.push(`${b.events_count} event${b.events_count === 1 ? '' : 's'}`);
  if (b.tbr_status) bits.push(`TBR: ${b.tbr_status}`);
  if (b.page_count) bits.push(`${b.page_count} pp`);
  if (b.audio_runtime_minutes) bits.push(`${Math.round((b.audio_runtime_minutes / 60) * 10) / 10}h audio`);
  if (b.published_year) bits.push(String(b.published_year));
  if (b.series_name) bits.push(`${b.series_name}${b.series_order != null ? ` #${b.series_order}` : ''}`);
  if (b.hardcover_id) bits.push(`HC #${b.hardcover_id}`);
  if (b.source_provider) bits.push(b.source_provider);
  return bits.join(' · ') || 'bare row';
}

function formatMergeDiffs(keep, merged) {
  if (!keep || !merged) return [];
  const changes = [];
  const scalarLabels = [
    ['narrator', 'Narrator'],
    ['published_year', 'Published year'],
    ['page_count', 'Pages'],
    ['audio_runtime_minutes', 'Audio runtime (min)'],
    ['cover_url', 'Cover art'],
    ['hardcover_id', 'Hardcover ID'],
    ['isbn13', 'ISBN-13'],
    ['asin', 'ASIN'],
  ];
  for (const [k, label] of scalarLabels) {
    if (merged[k] != null && merged[k] !== '' && merged[k] !== keep[k]) {
      changes.push(k === 'cover_url' ? `${label} filled from duplicate` : `${label}: ${merged[k]}`);
    }
  }
  const asArr = (v) => {
    if (Array.isArray(v)) return v;
    if (typeof v === 'string' && v.trim().startsWith('[')) {
      try { const p = JSON.parse(v); return Array.isArray(p) ? p : []; } catch { return []; }
    }
    return [];
  };
  const fmtListItem = (x) => (x && typeof x === 'object' ? `${x.name || ''}${x.order != null ? ` #${x.order}` : ''}` : String(x));
  const arrayLabels = [
    ['authors', 'Authors'],
    ['series', 'Series'],
    ['genres', 'Genres'],
    ['moods', 'Moods'],
    ['tags', 'Tags'],
    ['locked_fields', 'Locked fields'],
  ];
  for (const [k, label] of arrayLabels) {
    const kItems = new Set(asArr(keep[k]).map((x) => fmtListItem(x).toLowerCase()));
    const added = asArr(merged[k]).filter((x) => !kItems.has(fmtListItem(x).toLowerCase())).map(fmtListItem);
    if (added.length) changes.push(`${label}: +${added.join(', ')}`);
  }
  return changes;
}

function openDuplicatesModal() {
  openModal(`
    <h2 style="margin-top:0">Find duplicate books</h2>
    <p class="muted small" style="margin:0 0 12px">Pick which copy to keep in each group, preview what will be combined, then confirm the merge. Reading events, ratings, tags, and missing metadata move onto the kept copy.</p>
    <div id="lib-dupes-body"><div class="loading">Scanning your library…</div></div>
    <div class="modal-foot">
      <button type="button" class="btn ghost" id="lib-dupes-close">Close</button>
    </div>`);

  $('#lib-dupes-close').addEventListener('click', () => closeModal());

  const load = async () => {
    const body = $('#lib-dupes-body');
    if (!body) return;
    body.innerHTML = '<div class="loading">Scanning your library…</div>';
    try {
      const data = await api('/books/duplicates');
      if (!body.isConnected) return;
      const groups = Array.isArray(data.groups) ? data.groups : [];
      if (!groups.length) {
        body.innerHTML = '<div class="muted small">No duplicate books found on your shelf — everything looks tidy!</div>';
        return;
      }

      const keepByGroup = new Map();
      groups.forEach((g, gi) => {
        const best = [...(g.books || [])].sort((a, b) =>
          ((b.events_count || 0) - (a.events_count || 0))
          || ((b.hardcover_id ? 1 : 0) - (a.hardcover_id ? 1 : 0))
          || (a.id - b.id))[0];
        if (best) keepByGroup.set(gi, best.id);
      });

      const renderGroup = (g, gi) => {
        const keepId = keepByGroup.get(gi);
        return `
          <div class="dupe-group" data-gi="${gi}">
            <div class="muted small" style="margin-bottom:8px"><strong>${esc(g.reason || 'Possible duplicate')}</strong> · ${g.books.length} copies</div>
            <div class="dupe-pair">
              ${g.books.map((bk) => {
                const isKeep = bk.id === keepId;
                return `
                  <div class="dupe-copy" data-book-id="${bk.id}">
                    <label style="display:flex;align-items:center;gap:6px;cursor:pointer;font-size:12px;margin-bottom:6px;font-weight:600">
                      <input type="radio" class="dupe-keep-radio" name="lib-dupe-keep-${gi}" data-gi="${gi}" value="${bk.id}"${isKeep ? ' checked' : ''}>
                      Keep #${bk.id}
                    </label>
                    <div style="display:flex;gap:8px;align-items:flex-start">
                      ${bk.cover_url ? `<img class="rev-mini-cover" src="${esc(bk.cover_url)}" alt="" loading="lazy">` : '<div class="rev-mini-cover rev-cover-ph">?</div>'}
                      <div style="min-width:0;flex:1">
                        <div class="t" style="font-size:13px">${esc(bk.title)}</div>
                        <div class="muted small">${esc(bk.author || 'Unknown')}</div>
                        <div class="muted small" style="margin-top:2px">${esc(dupeMetaBadges(bk))}</div>
                      </div>
                    </div>
                    <div style="margin-top:8px">
                      ${isKeep
                        ? '<span class="pill sel">Selected to keep</span>'
                        : `<button type="button" class="btn ghost dupe-preview-btn" data-gi="${gi}" data-drop="${bk.id}" style="padding:3px 10px;font-size:12px">Preview merge into #${keepId}</button>`}
                    </div>
                  </div>`;
              }).join('')}
            </div>
            <div class="dupe-preview-box hidden" data-gi="${gi}" style="margin-top:10px"></div>
          </div>`;
      };

      const paint = () => {
        body.innerHTML = `<div class="dupe-list">${groups.map((g, gi) => renderGroup(g, gi)).join('')}</div>`;
      };
      paint();

      body.onchange = (e) => {
        const radio = e.target.closest('.dupe-keep-radio');
        if (!radio) return;
        const gi = +radio.dataset.gi;
        keepByGroup.set(gi, +radio.value);
        const groupEl = body.querySelector(`.dupe-group[data-gi="${gi}"]`);
        if (groupEl) groupEl.outerHTML = renderGroup(groups[gi], gi);
      };

      body.onclick = async (e) => {
        const cancelBtn = e.target.closest('.dupe-preview-cancel');
        if (cancelBtn) {
          const box = cancelBtn.closest('.dupe-preview-box');
          if (box) { box.innerHTML = ''; box.classList.add('hidden'); }
          return;
        }

        const confirmBtn = e.target.closest('.dupe-confirm-merge');
        if (confirmBtn) {
          const keepId = +confirmBtn.dataset.keep;
          const dropId = +confirmBtn.dataset.drop;
          confirmBtn.disabled = true;
          confirmBtn.textContent = 'Merging…';
          try {
            const r = await api('/books/merge-duplicate', { method: 'POST', body: { keep_id: keepId, drop_id: dropId } });
            libState.selected.delete(dropId);
            markViewDirty();
            const moved = r.events_moved ? ` (${r.events_moved} event${r.events_moved === 1 ? '' : 's'} moved)` : '';
            toast(`Merged #${dropId} into #${keepId}${moved}`, 5000);
            await load();
          } catch (err) {
            if (confirmBtn.isConnected) {
              confirmBtn.disabled = false;
              confirmBtn.textContent = 'Confirm merge';
            }
            toast(err.message || 'Merge failed', 6000);
          }
          return;
        }

        const prevBtn = e.target.closest('.dupe-preview-btn');
        if (!prevBtn) return;
        const gi = +prevBtn.dataset.gi;
        const keepId = keepByGroup.get(gi);
        const dropId = +prevBtn.dataset.drop;
        const box = body.querySelector(`.dupe-preview-box[data-gi="${gi}"]`);
        if (!box) return;
        box.classList.remove('hidden');
        box.innerHTML = '<div class="muted small">Loading merge preview…</div>';
        try {
          const preview = await api(`/books/merge-preview?keep_id=${encodeURIComponent(keepId)}&drop_id=${encodeURIComponent(dropId)}`);
          if (!box.isConnected) return;
          const diffs = formatMergeDiffs(preview.keep, preview.merged);
          const tr = preview.transfers || {};
          const transferBits = [];
          if (tr.events) transferBits.push(`${tr.events} reading event${tr.events === 1 ? '' : 's'}`);
          if (tr.tbr) transferBits.push(`${tr.tbr} TBR row${tr.tbr === 1 ? '' : 's'}`);
          if (tr.comments) transferBits.push(`${tr.comments} comment${tr.comments === 1 ? '' : 's'}`);
          if (tr.other) transferBits.push(`${tr.other} other link${tr.other === 1 ? '' : 's'}`);

          box.innerHTML = `
            <div class="card" style="padding:10px 12px;border-color:var(--accent)">
              <div style="font-weight:600;font-size:13px;margin-bottom:6px">Merge preview: #${dropId} → Keep #${keepId}</div>
              <div class="small" style="margin-bottom:4px">
                <strong>Metadata combined:</strong>
                ${diffs.length ? diffs.map((d) => `<span class="pill" style="margin:2px 4px 2px 0;display:inline-block">${esc(d)}</span>`).join('') : '<span class="muted">Keep copy already has all metadata fields.</span>'}
              </div>
              <div class="small" style="margin-bottom:8px">
                <strong>Records transferred:</strong>
                ${transferBits.length ? esc(transferBits.join(' · ')) : '<span class="muted">None</span>'}
              </div>
              <div class="muted small" style="margin-bottom:8px">Copy #${dropId} will be deleted after its history and metadata move to #${keepId}.</div>
              <div style="display:flex;gap:8px;flex-wrap:wrap">
                <button type="button" class="btn dupe-confirm-merge" data-keep="${keepId}" data-drop="${dropId}" style="padding:5px 14px;font-size:13px">Confirm merge</button>
                <button type="button" class="btn ghost dupe-preview-cancel" style="padding:5px 12px;font-size:13px">Cancel</button>
              </div>
            </div>`;
        } catch (err) {
          if (box.isConnected) box.innerHTML = `<div class="muted small">Could not load preview: ${esc(err.message)}</div>`;
        }
      };
    } catch (err) {
      if (body.isConnected) body.innerHTML = `<div class="muted small">Failed to scan for duplicates: ${esc(err.message)}</div>`;
    }
  };

  load();
}

async function library() {
  view.innerHTML = `
    <h1>Library</h1>
    <details class="muted small help-tips" style="margin:0 0 10px">
      <summary style="cursor:pointer">Tips — pills, re-pulling, logging and editing</summary>
      <ul style="margin:10px 0 4px 18px;padding:0;display:grid;gap:7px">
        <li><b>Click a book</b> — opens its detail panel: log reads or listens, rate it, edit
        details, or ↻ re-pull its Hardcover data.</li>
        <li><b>Click a column header</b> — Book, Series, Year Published, Tier or Finished — to sort the pile;
        click again to flip the direction.</li>
        <li><b>Pills on each book</b> (genre · mood · tag) — click one to narrow the pile to books
        carrying it; click another pill to narrow further; click a lit pill to untoggle it.</li>
        <li><b>The dropdowns reset each type</b> — "All genres — resets 2 picked" clears that
        type's picks; picking a value from it collapses to just that one.</li>
        <li><b>↻ Needs re-pull</b> — flags books missing Hardcover data (cover, lengths, series,
        moods); it filters the pile, and bulk re-pull then fetches everything in one pass. Books
        Hardcover doesn't list at all (some novellas) can be marked "No HC profile" in their detail
        panel — they stop flagging, and re-pulls fall back to Google Books.</li>
        <li><b>Tick rows</b> (or the header ☑ for everything shown) to select several books, then
        <b>Set read date unknown</b> — or type a year and <b>Set year</b> to land them in that
        year's stats without claiming a day. For books an import stamped with the import day, or
        ones you only roughly remember.</li>
        <li><b>Search box</b> — matches title, author, series and tags.</li>
      </ul>
    </details>
    <div class="toolbar">
      <input id="lib-q" placeholder="Search title, author, series, tag…">
      <select id="lib-tier"><option value="">All tiers</option><option value="unrated">To be rated</option><option value="tbr">📌 TBR</option><option value="paused">⏸ On pause</option>${TIERS.map((t) => `<option>${t}</option>`).join('')}</select>
      <select id="lib-format"><option value="">Read + listened</option><option value="read">Read</option><option value="listened">Listened</option></select>
      <select id="lib-author" title="One author at a time — options come from every book in the current search, so picking one never empties the list"><option value="">All authors</option></select>
      ${LABELS.map((l) => `<select id="lib-${l.key}"><option value="">${l.all}</option></select>`).join('')}
      <select id="lib-missing" aria-label="Missing metadata" title="Filter to books missing specific metadata fields">${MISSING_OPTIONS.map(([v, label]) => `<option value="${v}">${esc(label)}</option>`).join('')}</select>
      <button type="button" class="btn ghost hidden" id="lib-needs" title="Books missing Hardcover data — cover, lengths, series or moods"></button>
      <button type="button" class="btn ghost" id="lib-dupes" title="Check your shelf for duplicate copies and merge them">Find duplicates</button>
      <button type="button" class="btn ghost" id="lib-stickers" title="Export covers from the current view as transparent stickers or IG Cutout-ready PNGs">✂️ Cover stickers</button>
      <span id="lib-count" class="muted small"></span>
    </div>
    <div id="lib-bulk" class="card hidden" style="margin:0 0 10px;padding:8px 12px;display:flex;gap:10px;align-items:center;flex-wrap:wrap">
      <span class="muted small" id="lib-bulk-count" style="flex:1;min-width:120px"></span>
      <button type="button" class="btn ghost" id="lib-bulk-select-all" title="Select every book matching the current filters">Select all matching (0)</button>
      <button type="button" class="btn ghost" id="lib-bulk-stickers" title="Export selected book covers as transparent stickers or IG Cutout-ready PNGs">✂️ Cover stickers</button>
      <button type="button" class="btn" id="lib-bulk-meta" title="Edit tags, genres, moods, series, author, or Hardcover opt-out across selected books">✎ Bulk edit metadata</button>
      <button type="button" class="btn" id="lib-bulk-read" title="Creates a finished 'read' entry dated today for selected books that don't have one — books already marked read are skipped, and dates stay fixable with the tools beside this">✅ Mark as read</button>
      <input id="lib-bulk-year" type="number" min="1901" max="2100" placeholder="Year…" style="width:86px"
        title="Optional: land the selected books in this year instead of clearing dates entirely">
      <button type="button" class="btn" id="lib-bulk-year-btn" title="Entries keep their ratings and all-time counts; a full date is replaced by just this year">🗓 Set year</button>
      <button type="button" class="btn" id="lib-bulk-unknown" title="Clears the finished dates on the selected books' entries — entries and ratings stay, they just count all-time instead of in a year">🗓 Set read date unknown</button>
      <button type="button" class="btn ghost" id="lib-bulk-clear">Clear selection</button>
    </div>
    <div id="lib-list"><div class="loading">Loading…</div></div>`;
  $('#lib-q').value = libState.query;
  $('#lib-tier').value = libState.tier;
  $('#lib-format').value = libState.format;
  $('#lib-missing').value = libState.missing;

  // Label sets fill from refresh()'s payload below — one fetch serves both
  // the table and the dropdowns; the filters themselves are applied
  // client-side so a dropdown never filters its own options away. Editing
  // books in the modal re-renders this view.
  const sets = Object.fromEntries(LABELS.map((l) => [l.key, new Set()]));

  // Author filter: single pick, exact match. Like the label dropdowns it
  // draws its options from the whole fetch (not the filtered pile) so
  // choosing an author never filters its own list away — and a stored pick
  // that no longer matches anything (book deleted, different search) resets
  // instead of silently hiding the table.
  const authors = new Set();
  const syncAuthors = () => {
    $('#lib-author').innerHTML = '<option value="">All authors</option>'
      + [...authors].sort((a, b) => a.localeCompare(b))
        .map((a) => `<option${a === libState.author ? ' selected' : ''}>${esc(a)}</option>`).join('');
  };

  // A dropdown announces its type's pile: "All moods — resets 2 picked" when
  // two mood pills are lit (clicking it clears them); exactly one pick shows
  // as the selected option.
  const options = (l) => {
    const n = libState.picked[l.key].length;
    return `<option value="">${n ? `${l.all} — resets ${n} picked` : l.all}</option>`
      + [...sets[l.key]].sort((a, b) => a.localeCompare(b))
        .map((v) => `<option${n === 1 && libState.picked[l.key][0] === v ? ' selected' : ''}>${esc(v)}</option>`).join('');
  };
  const syncDropdowns = () => { for (const l of LABELS) $(`#lib-${l.key}`).innerHTML = options(l); };

  // The "Needs re-pull" toggle: label carries the whole-library count from the
  // API; hidden entirely once every book has its Hardcover data.
  let needsCount = 0;
  let currentShown = [];
  const knownBooks = new Map();
  const updateNeedsBtn = () => {
    const btn = $('#lib-needs');
    btn.textContent = `↻ Needs re-pull (${needsCount})`;
    btn.classList.toggle('hidden', needsCount === 0 && !libState.needs_refresh);
    btn.classList.toggle('sel', libState.needs_refresh);
  };
  $('#lib-needs').addEventListener('click', () => {
    libState.needs_refresh = !libState.needs_refresh;
    updateNeedsBtn();
    refresh();
  });

  // Bulk-selection bar: count text, visibility, and the header ☑'s
  // checked/indeterminate state. The bar itself lives outside #lib-list so a
  // re-render (filter change, rating) never wipes it mid-selection.
  const syncSelectionUI = () => {
    const n = libState.selected.size;
    const shownIds = currentShown.map((b) => b.id);
    const picked = shownIds.filter((id) => libState.selected.has(id)).length;
    $('#lib-bulk').classList.toggle('hidden', n === 0);
    if (n) {
      $('#lib-bulk-count').innerHTML = `<b>${n}</b> selected${picked < n ? ` (${picked} shown)` : ''}`;
    }
    const selAllBtn = $('#lib-bulk-select-all');
    if (selAllBtn) {
      selAllBtn.textContent = `Select all matching (${shownIds.length})`;
      selAllBtn.disabled = shownIds.length === 0 || picked === shownIds.length;
    }
    const all = $('#lib-sel-all');
    if (all) {
      all.checked = shownIds.length > 0 && picked === shownIds.length;
      all.indeterminate = picked > 0 && !all.checked;
    }
  };

  let refreshSeq = 0;
  async function refresh() {
    const seq = ++refreshSeq;
    lastSelBox = null; // the table is rebuilt — a shift-click anchor would point at a stranger
    const params = new URLSearchParams({ query: libState.query, tier: libState.tier, format: libState.format });
    const { books, needs_refresh_count } = await api('/books?' + params);
    if (seq !== refreshSeq || !$('#lib-list')) return;
    for (const b of books) knownBooks.set(b.id, b);
    needsCount = needs_refresh_count;
    updateNeedsBtn();
    // Column sort indicator, rendered with the (re-created) headers.
    const sortInd = (key) => libState.sort?.key === key
      ? `<span class="sort-ind">${libState.sort.dir === 'asc' ? '▲' : '▼'}</span>` : '';
    const bookAuthors = (b) => (Array.isArray(b.authors) && b.authors.length ? b.authors : (b.author ? [b.author] : []));
    // Every lit pill is a requirement: the book must carry all of them.
    const shown = books.filter((b) => LABELS.every((l) => libState.picked[l.key].every((v) => l.list(b).includes(v)))
      && (!libState.author || bookAuthors(b).includes(libState.author))
      && matchesMissingFilter(b, libState.missing)
      && (!libState.needs_refresh || b.needs_refresh));
    if (libState.sort) {
      const { key, dir } = libState.sort;
      const get = SORTS[key].get;
      shown.sort((a, b) => {
        const va = get(a), vb = get(b);
        const cmp = va < vb ? -1 : va > vb ? 1 : 0;
        return dir === 'desc' ? -cmp : cmp;
      });
    }
    currentShown = shown;
    for (const b of books) for (const l of LABELS) for (const v of l.list(b)) sets[l.key].add(v);
    authors.clear();
    for (const b of books) for (const a of bookAuthors(b)) authors.add(a);
    if (libState.author && !authors.has(libState.author)) libState.author = '';
    syncDropdowns();
    syncAuthors();
    $('#lib-count').textContent = `${shown.length} book${shown.length === 1 ? '' : 's'}`;
    // Books missing Hardcover details get a plain-language banner with a
    // one-click "Update all" — the filtered view's bulk button, surfaced
    // without requiring anyone to find the toolbar toggle first. The count
    // reflects what's actually on screen (search/pill filters included).
    const shownNeeding = shown.filter((b) => b.needs_refresh).length;
    $('#lib-list').innerHTML = (libState.needs_refresh && shown.length
      ? `<div style="margin:0 0 10px;display:flex;gap:10px;align-items:center">
          <button class="btn" id="lib-repull-all">↻ Re-pull all (${shown.length})</button>
          <span class="muted small">fetches cover, lengths, series &amp; moods from Hardcover</span>
        </div>`
      : (!libState.needs_refresh && shownNeeding > 0
      ? `<div class="card" style="margin:0 0 10px;display:flex;gap:10px;align-items:center;flex-wrap:wrap">
          <span class="muted small" style="flex:1;min-width:260px"><b>${shownNeeding}</b> of your books are missing
          details — covers, page counts, series, genres &amp; moods. A re-pull fetches them from Hardcover
          (about a second per book); your titles, authors, ratings and logs are never changed.</span>
          <button class="btn ghost" id="lib-show-needs">Show just these</button>
          <button class="btn" id="lib-repull-all">↻ Update all (${shownNeeding})</button>
        </div>`
      : ''))
      + (shown.length
      ? `<table class="lib-table"><thead><tr><th style="width:30px" title="Select all shown"><input type="checkbox" id="lib-sel-all"></th><th></th><th class="sortable" data-sort="title">Book ${sortInd('title')}<span class="sort-alt" data-sort="author" title="Sort by author">Author ${sortInd('author')}</span></th><th class="sortable lib-series-col" data-sort="series">Series ${sortInd('series')}</th><th class="sortable lib-year-col" data-sort="year">Year Published ${sortInd('year')}</th><th class="sortable" data-sort="tier">Tier ${sortInd('tier')}</th><th class="lib-entry-col">Last entry</th><th class="sortable" data-sort="finished">Finished ${sortInd('finished')}</th><th></th></tr></thead>
        <tbody>${shown.map((b) => `
          <tr data-id="${b.id}">
            <td><input type="checkbox" class="lib-sel" data-id="${b.id}"${libState.selected.has(b.id) ? ' checked' : ''} title="Select for bulk actions"></td>
            <td>${b.cover_url ? `<img class="cover-s" src="${esc(b.cover_url)}" loading="lazy">` : '<div class="cover-s blank"></div>'}</td>
            <td><div class="t">${esc(b.title)}${b.last_status === 'dnf' ? '<span class="badge-dnf" title="Did not finish">🚫 DNF</span>' : ''}${b.in_tbr ? ' 📌' : ''}${b.on_pause ? ' ⏸' : ''}</div><div class="muted small">${bookAuthors(b).map((a) => `<a class="text-link" href="#search/author/${encodeURIComponent(a)}">${esc(a)}</a>`).join(', ')}</div>
              ${seriesLinks(b) ? `<div class="muted small lib-series-inline">${seriesLinks(b)}</div>` : ''}
              ${pillRow(b)}</td>
            <td class="muted lib-series-col">${seriesLinks(b)}</td>
            <td class="muted small lib-year-col">${b.published_year || '—'}</td>
            <td>${b.rating ? tierBadge(b.rating) : '<span class="muted">—</span>'}</td>
            <td class="lib-entry-col">${b.last_format === 'listened' ? '🎧' : '📖'} <span class="muted small">${esc(b.last_status || '')}</span></td>
            <td class="muted small lib-finished">${esc(b.last_finished || '')}</td>
            <td>${b.event_count > 1 ? `<span class="pill">${b.event_count}×</span>` : ''}</td>
          </tr>`).join('')}</tbody></table>`
      : '<div class="empty">No books match.</div>');
    // Sortable headers are keyboard-reachable and announce their state.
    $('#lib-list').querySelectorAll('[data-sort]').forEach((el) => {
      el.tabIndex = 0;
      if (libState.sort?.key === el.dataset.sort) {
        el.closest('th')?.setAttribute('aria-sort', libState.sort.dir === 'asc' ? 'ascending' : 'descending');
      }
    });
    $('#lib-list').querySelectorAll('tr[data-id]').forEach((tr) =>
      tr.addEventListener('click', (e) => {
        if (e.target.closest('button, .pill.link, input, a')) return; // links go to Log a book
        bookModal(+tr.dataset.id);
      }));
    syncSelectionUI();
  }

  const toggleSort = (key) => {
    libState.sort = libState.sort?.key === key
      ? { key, dir: libState.sort.dir === 'asc' ? 'desc' : 'asc' }
      : { key, dir: SORTS[key].dir };
    refresh();
  };
  // Enter/Space activates a focused header (a <th> is not natively activatable).
  $('#lib-list').addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    const sortEl = e.target.closest('[data-sort]');
    if (!sortEl) return;
    e.preventDefault();
    toggleSort(sortEl.dataset.sort);
  });

  // Tags/moods/genres as pills — all three behave the same: clicking toggles
  // that value in the narrowing filter (highlighted while it's part of it).
  // Books missing Hardcover data also carry a ↻ badge that re-pulls inline.
  const bookSeries = (b) => (Array.isArray(b.series) && b.series.length
    ? b.series
    : (b.series_name ? [{ name: b.series_name, order: b.series_order ?? null }] : []));
  const seriesLinks = (b) => bookSeries(b).map((s) =>
    `<a class="text-link" href="#search/series/${encodeURIComponent(s.name)}">${esc(s.name)}</a>${s.order != null ? ` #${s.order}` : ''}`
  ).join(' · ');
  const pillRow = (b) => {
    const pills = LABELS.flatMap((l) => l.list(b).map((v) => ({ key: l.key, v })));
    const miss = libState.missing ? missingPillLabels(b, libState.missing) : [];
    if (!pills.length && !b.needs_refresh && !miss.length) return '';
    return `<div class="pill-row">${pills.map((p) => `<span class="pill link${libState.picked[p.key].includes(p.v) ? ' sel' : ''}" data-kind="${p.key}" title="Toggle ${p.key} filter">${esc(p.v)}</span>`).join(' ')}
      ${miss.length ? `<span class="pill missing-pill" title="Missing metadata fields">Missing: ${esc(miss.join(', '))}</span>` : ''}
      ${b.needs_refresh ? '<span class="pill link refresh-pill" title="Missing Hardcover data — tap to fetch it">↻ Hardcover</span>' : ''}</div>`;
  };
  $('#lib-list').addEventListener('click', async (e) => {
    // Column header sort: Book / Author / Series / Tier / Finished — click
    // again to flip. Data-side sorting in refresh(), so it survives filter
    // re-renders. Closest [data-sort] (not the th) so the Author toggle
    // inside the Book header resolves to itself, not its parent column.
    const sortEl = e.target.closest('[data-sort]');
    if (sortEl) {
      toggleSort(sortEl.dataset.sort);
      return;
    }
    // "Show just these" (banner) narrows the list to books needing a re-pull.
    // Bound by delegation — the banner is re-created on every refresh().
    if (e.target.closest('#lib-show-needs')) {
      libState.needs_refresh = true;
      updateNeedsBtn();
      refresh();
      return;
    }
    const badge = e.target.closest('.refresh-pill');
    if (badge) {
      const tr = badge.closest('tr[data-id]');
      badge.textContent = '↻ …';
      badge.style.pointerEvents = 'none';
      try {
        const r = await api(`/books/${tr.dataset.id}/refresh`, { method: 'POST' });
        toast(r.matched
          ? (r.changed.length ? `Updated: ${r.changed.join(', ')}` : 'Already up to date with Hardcover')
          : 'No Hardcover match found for this book', 5000);
      } catch (err) {
        toast(err.message);
      }
      refresh();
      return;
    }
    const pill = e.target.closest('.pill.link');
    if (!pill) return;
    const arr = libState.picked[pill.dataset.kind];
    const v = pill.textContent;
    const i = arr.indexOf(v);
    i >= 0 ? arr.splice(i, 1) : arr.push(v);
    syncDropdowns();
    refresh();
  });

  // Bulk re-pull of the filtered view: sequential per-book calls — the
  // server's paced HC client keeps the quota polite.
  $('#lib-list').addEventListener('click', guard(async (e) => {
    const btn = e.target.closest('#lib-repull-all');
    if (!btn) return;
    btn.disabled = true;
    let updated = 0, missed = 0;
    const targets = currentShown.filter((b) => b.needs_refresh);
    try {
      for (let i = 0; i < targets.length; i++) {
        btn.textContent = `↻ Re-pulling ${i + 1}/${targets.length}…`;
        try {
          const r = await api(`/books/${targets[i].id}/refresh`, { method: 'POST' });
          if (r.matched) updated++; else missed++;
        } catch { missed++; }
      }
      toast(`Re-pull done: ${updated} updated${missed ? `, ${missed} with no Hardcover match` : ''}`, 6000);
      await refresh();
    } finally {
      btn.disabled = false; // stale after re-render; harmless on the detached node
    }
  }));

  // Shift-click range select: from the last-ticked box to this one, checked.
  // The change event carries no shift key, so ranges live here on click. No
  // preventDefault: the browser's own toggle of the clicked box lands on
  // "checked" and the change handler re-adds the same id harmlessly.
  let lastSelBox = null;
  $('#lib-list').addEventListener('click', (e) => {
    const box = e.target.closest('.lib-sel');
    if (!box) return;
    const boxes = [...$('#lib-list').querySelectorAll('.lib-sel')];
    const idx = boxes.indexOf(box);
    if (e.shiftKey && lastSelBox !== null) {
      for (let i = Math.min(lastSelBox, idx); i <= Math.max(lastSelBox, idx); i++) {
        boxes[i].checked = true;
        libState.selected.add(+boxes[i].dataset.id);
      }
    } else {
      box.checked ? libState.selected.add(+box.dataset.id) : libState.selected.delete(+box.dataset.id);
    }
    lastSelBox = idx;
    syncSelectionUI();
  });

  // Selection checkboxes — delegated change handling, since refresh() rebuilds
  // the whole table (and the header ☑ with it) on every filter change.
  $('#lib-list').addEventListener('change', (e) => {
    if (e.target.id === 'lib-sel-all') {
      for (const b of currentShown) {
        e.target.checked ? libState.selected.add(b.id) : libState.selected.delete(b.id);
      }
      $('#lib-list').querySelectorAll('.lib-sel')
        .forEach((box) => { box.checked = libState.selected.has(+box.dataset.id); });
      syncSelectionUI();
      return;
    }
    const box = e.target.closest('.lib-sel');
    if (!box) return;
    box.checked ? libState.selected.add(+box.dataset.id) : libState.selected.delete(+box.dataset.id);
    syncSelectionUI();
  });

  // Bulk read-date fixup: "unknown" clears the dates, a typed year lands the
  // entries in that year (full dates are replaced by the year alone). One
  // request per action; the confirm is the only guard — a cleared full date
  // can't be restored in-app, so say exactly what will happen first.
  const applyBulkDates = async (btn, year) => {
    const ids = [...libState.selected];
    if (!ids.length) return;
    const what = year ? `the year ${year}` : '"date unknown"';
    if (!confirm(`Set ${what} on ${ids.length} selected book${ids.length === 1 ? '' : 's'}?\n\nTheir entries, ratings and all-time counts stay${year ? ' — a full date on an entry is replaced by the year alone' : ' — they just stop claiming a "finished on …" date'}. For books you read long before the import stamped them.`)) return;
    btn.disabled = true;
    try {
      const r = await api('/books/read-dates-set', { method: 'POST', body: { ids, year } });
      toast(`Done — ${r.events} ${r.events === 1 ? 'entry is' : 'entries are'} now ${year ? `finished in ${year}` : '"date unknown"'} across ${r.books} ${r.books === 1 ? 'book' : 'books'}`, 6000);
      libState.selected.clear();
      refresh();
    } catch (err) {
      toast(err.message);
    }
    btn.disabled = false;
  };
  $('#lib-bulk-unknown').addEventListener('click', (e) => applyBulkDates(e.currentTarget, null));
  // Bulk mark-as-read: the member-shelf ✅ Read, batched — finished entries
  // dated today for selected books without one; already-read books skip.
  $('#lib-bulk-read').addEventListener('click', async (e) => {
    const ids = [...libState.selected];
    if (!ids.length) return;
    if (!confirm(`Mark ${ids.length} selected book${ids.length === 1 ? '' : 's'} as read?\n\nEach gets a finished entry dated today unless it already has one (those are skipped) — fix dates afterwards with "Set year" / "Set read date unknown".`)) return;
    const btn = e.currentTarget;
    btn.disabled = true;
    try {
      const r = await api('/books/mark-read', { method: 'POST', body: { ids } });
      const marked = r.created + r.closed;
      toast(`Marked ${marked} of ${r.books} book${r.books === 1 ? '' : 's'} as read${r.skipped ? ` — ${r.skipped} already read, skipped` : ''}`, 6000);
      libState.selected.clear();
      refresh();
    } catch (err) {
      toast(err.message);
    }
    btn.disabled = false;
  });
  $('#lib-bulk-year-btn').addEventListener('click', (e) => {
    const v = +$('#lib-bulk-year').value;
    if (!Number.isInteger(v) || v <= 1900 || v > 2100) {
      toast('Type a 4-digit year first (e.g. 2021) — or use "Set read date unknown".');
      return;
    }
    applyBulkDates(e.currentTarget, v);
  });
  $('#lib-bulk-select-all').addEventListener('click', () => {
    for (const b of currentShown) libState.selected.add(b.id);
    $('#lib-list').querySelectorAll('.lib-sel')
      .forEach((box) => { box.checked = libState.selected.has(+box.dataset.id); });
    syncSelectionUI();
  });
  $('#lib-bulk-meta').addEventListener('click', () => {
    const ids = [...libState.selected];
    if (!ids.length) return;
    openBulkEditModal(ids, async () => {
      libState.selected.clear();
      await refresh();
    });
  });
  $('#lib-bulk-clear').addEventListener('click', () => {
    libState.selected.clear();
    $('#lib-list').querySelectorAll('.lib-sel').forEach((box) => { box.checked = false; });
    syncSelectionUI();
  });

  $('#lib-dupes').addEventListener('click', () => openDuplicatesModal());
  $('#lib-stickers').addEventListener('click', () => {
    openBatchStickersModal(currentShown, {
      title: 'Library Cover Stickers',
      subtitle: `${currentShown.length} book${currentShown.length === 1 ? '' : 's'} in current view`,
      zipPrefix: 'inkhearth-library',
    });
  });
  $('#lib-bulk-stickers').addEventListener('click', () => {
    const picked = [...libState.selected].map((id) => knownBooks.get(id)).filter(Boolean);
    openBatchStickersModal(picked, {
      title: 'Selected Cover Stickers',
      subtitle: `${picked.length} selected book${picked.length === 1 ? '' : 's'}`,
      zipPrefix: 'inkhearth-selected',
    });
  });
  $('#lib-q').addEventListener('input', debounce((e) => { libState.query = e.target.value; refresh(); }));
  $('#lib-tier').addEventListener('change', (e) => { libState.tier = e.target.value; refresh(); });
  $('#lib-format').addEventListener('change', (e) => { libState.format = e.target.value; refresh(); });
  $('#lib-author').addEventListener('change', (e) => { libState.author = e.target.value; refresh(); });
  $('#lib-missing').addEventListener('change', (e) => { libState.missing = e.target.value; refresh(); });
  for (const l of LABELS) {
    const sel = $(`#lib-${l.key}`);
    // With 2+ pills lit, the dropdown's *displayed* option is the reset row
    // itself — and a <select> fires no change event when the already-shown
    // option is re-picked, which made "All genres" a dead zone exactly when
    // a reset was needed. Detaching the selection on press means any choice
    // (including "All") registers; blur restores the label if the dropdown
    // was closed without choosing.
    sel.addEventListener('mousedown', () => {
      if (libState.picked[l.key].length) sel.selectedIndex = -1;
    });
    sel.addEventListener('blur', () => syncDropdowns());
    sel.addEventListener('change', (e) => {
      libState.picked[l.key] = e.target.value ? [e.target.value] : [];
      refresh();
    });
  }
  await refresh();
}

registerRoute('#library', library);
