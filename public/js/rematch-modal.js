// Interactive Search & Re-Match + Side-by-Side Field Diff Drawer.
// Step 1: Search across Hardcover, Google Books, Open Library, Audible/Audnexus,
//         and Apple Books to pick the right book/edition (or unlink a bad match).
// Step 2: Review a side-by-side field diff with cosmetic-diff filtering,
//         lock awareness, genres Merge/Replace mode, and cross-provider
//         cherry-picking per field before applying only selected changes.
import { api } from './api.js';
import { $, esc, toast, guard } from './ui.js';
import { openModal, markViewDirty } from './modal-shell.js';

const PROVIDER_LABELS = {
  hardcover: 'Hardcover',
  google: 'Google Books',
  openlibrary: 'Open Library',
  audible: 'Audible',
  audnexus: 'Audible',
  itunes: 'Apple Books',
  apple: 'Apple Books',
};

const CONF_LABELS = {
  strong: 'Strong',
  possible: 'Possible',
  unlikely: 'Unlikely',
};

const MINOR_LABELS = {
  capitalization: 'Capitalization',
  punctuation: 'Punctuation',
  formatting: 'Formatting',
  reordered: 'Reordered',
};

const providerLabel = (p) => PROVIDER_LABELS[String(p || '').toLowerCase()] || String(p || 'Unknown');

function normalizeSeriesList(val) {
  if (!val) return [];
  if (Array.isArray(val)) {
    return val
      .map((s) => (typeof s === 'string'
        ? { name: s.trim(), order: null }
        : { name: String(s?.name || '').trim(), order: s?.order == null || s?.order === '' ? null : Number(s.order) }))
      .filter((s) => s.name);
  }
  if (typeof val === 'string' && val.trim()) return [{ name: val.trim(), order: null }];
  return [];
}

function formatSeriesText(val) {
  const list = normalizeSeriesList(val);
  if (!list.length) return '';
  return list.map((s) => (s.order != null ? `${s.name} #${s.order}` : s.name)).join(' · ');
}

function isEmptyVal(val) {
  if (val == null || val === '') return true;
  if (Array.isArray(val)) return val.length === 0;
  return false;
}

function formatPlainValue(field, val) {
  if (isEmptyVal(val)) return '(empty)';
  if (field === 'series') return formatSeriesText(val) || '(empty)';
  if (field === 'authors' || field === 'genres' || field === 'moods') {
    return Array.isArray(val) ? val.join(', ') : String(val);
  }
  if (field === 'audio_runtime_minutes') {
    const mins = Number(val);
    if (!Number.isFinite(mins)) return String(val);
    const hrs = Math.round((mins / 60) * 10) / 10;
    return `${mins} min (${hrs}h)`;
  }
  if (field === 'page_count') return `${val} pages`;
  if (field === 'hardcover_id') return `#${val}`;
  if (field === 'cover_url') return 'Cover image';
  return String(val);
}

function formatValueHTML(field, val) {
  if (isEmptyVal(val)) return '<span class="muted">(empty)</span>';
  if (field === 'cover_url') {
    return `<div class="diff-cover-cell"><img class="diff-cover-thumb" src="${esc(String(val))}" loading="lazy" alt=""></div>`;
  }
  if (field === 'genres' || field === 'moods') {
    const arr = Array.isArray(val) ? val : [String(val)];
    return `<div class="diff-pills">${arr.map((x) => `<span class="pill">${esc(x)}</span>`).join('')}</div>`;
  }
  return `<span>${esc(formatPlainValue(field, val))}</span>`;
}

function mergeListValues(currentArr, proposedArr) {
  const out = [];
  const seen = new Set();
  for (const item of [...(Array.isArray(currentArr) ? currentArr : []), ...(Array.isArray(proposedArr) ? proposedArr : [])]) {
    const s = String(item || '').trim();
    if (!s) continue;
    const k = s.toLowerCase();
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(s);
  }
  return out;
}

function valuesEqual(field, a, b) {
  if (isEmptyVal(a) && isEmptyVal(b)) return true;
  if (field === 'series') {
    return JSON.stringify(normalizeSeriesList(a)) === JSON.stringify(normalizeSeriesList(b));
  }
  if (Array.isArray(a) || Array.isArray(b)) {
    const aa = Array.isArray(a) ? a.map((x) => String(x).trim().toLowerCase()) : [];
    const bb = Array.isArray(b) ? b.map((x) => String(x).trim().toLowerCase()) : [];
    return JSON.stringify(aa) === JSON.stringify(bb);
  }
  return String(a ?? '').trim() === String(b ?? '').trim();
}

function failedSourcesBanner(failedSources) {
  if (!Array.isArray(failedSources) || !failedSources.length) return '';
  const names = failedSources.map((f) => (typeof f === 'string' ? f : (f.label || providerLabel(f.provider || f.source))));
  return `<div class="rematch-warn muted small">Some sources couldn't be reached: ${esc(names.join(', '))}</div>`;
}

export function openRematchModal(initialBook, { onApplied, onBack } = {}) {
  let book = { ...initialBook };
  let lastQuery = [book.title, book.author].filter(Boolean).join(' ').trim();
  let lastCandidates = null;
  let lastFailedSources = [];
  let unlinkedDuringSession = false;

  const returnToBook = () => {
    if (unlinkedDuringSession) {
      markViewDirty();
      onApplied ? onApplied() : onBack?.();
    } else {
      onBack?.();
    }
  };

  function renderStep1({ autoSearch = true } = {}) {
    openModal(`
      <div class="rematch-head">
        <div>
          <h2 style="margin:0">Search &amp; Re-match</h2>
          <div class="muted small" style="margin-top:2px">
            <strong>${esc(book.title)}</strong>${book.author ? ` · ${esc(book.author)}` : ''}${book.published_year ? ` · ${book.published_year}` : ''}
            ${book.hardcover_id ? ` · <span class="pill sel">Hardcover #${esc(book.hardcover_id)}</span>` : ' · <span class="pill">Not linked to Hardcover</span>'}
          </div>
        </div>
        ${book.hardcover_id ? `<button type="button" class="btn ghost" id="rm-unlink" style="padding:4px 10px;font-size:12px">Unlink Hardcover match</button>` : ''}
      </div>
      <div class="rematch-search-bar">
        <input id="rm-q" value="${esc(lastQuery)}" placeholder="Search by title, author, ISBN-13, or ASIN" aria-label="Search query">
        <button type="button" class="btn" id="rm-search">Search</button>
      </div>
      <div id="rm-failed"></div>
      <div id="rm-results" class="rematch-list"><div class="loading">Searching providers…</div></div>
      <div class="rematch-foot">
        <button type="button" class="btn ghost" id="rm-back">← Back to book</button>
      </div>`, 'rematch-card');

    $('#rm-back').addEventListener('click', returnToBook);

    $('#rm-unlink')?.addEventListener('click', guard(async (e) => {
      const btn = e.currentTarget;
      if (!confirm(`Unlink Hardcover #${book.hardcover_id} from "${book.title}"? You can pick a new match right away.`)) return;
      btn.disabled = true;
      await api('/books/' + book.id, { method: 'PUT', body: { hardcover_id: null } });
      book = { ...book, hardcover_id: null };
      unlinkedDuringSession = true;
      markViewDirty();
      toast('Hardcover match unlinked');
      if (Array.isArray(lastCandidates)) {
        lastCandidates = lastCandidates.map((c) => ({ ...c, linked: false }));
      }
      renderStep1({ autoSearch: false });
    }));

    const paintCandidates = (candidates, failedSources) => {
      const failEl = $('#rm-failed');
      const listEl = $('#rm-results');
      if (!listEl) return;
      if (failEl) failEl.innerHTML = failedSourcesBanner(failedSources);
      if (!candidates?.length) {
        listEl.innerHTML = '<div class="muted small" style="padding:18px 0;text-align:center">No matching candidates found. Try shortening the title or searching by ISBN-13 / ASIN.</div>';
        return;
      }
      listEl.innerHTML = candidates.map((c, idx) => {
        const conf = ['strong', 'possible', 'unlikely'].includes(c.confidence) ? c.confidence : 'possible';
        const authorsText = (Array.isArray(c.authors) && c.authors.length ? c.authors.join(', ') : (c.author || ''));
        const seriesText = formatSeriesText(c.series);
        const metaBits = [
          c.published_year ? String(c.published_year) : '',
          c.page_count ? `${c.page_count} pp` : '',
          c.audio_runtime_minutes ? `${Math.round((c.audio_runtime_minutes / 60) * 10) / 10}h audio` : '',
          c.narrator ? `Narr. ${c.narrator}` : '',
          c.isbn13 ? `ISBN ${c.isbn13}` : '',
          c.asin ? `ASIN ${c.asin}` : '',
        ].filter(Boolean);
        return `
          <button type="button" class="rematch-cand" data-idx="${idx}">
            ${c.cover_url
              ? `<img class="rematch-cand-cover" src="${esc(c.cover_url)}" loading="lazy" alt="">`
              : '<div class="rematch-cand-cover blank" aria-hidden="true"></div>'}
            <div class="rematch-cand-body">
              <div class="rematch-cand-top">
                <span class="rematch-cand-title">${esc(c.title || '(Untitled)')}</span>
                <div class="rematch-cand-badges">
                  ${c.linked ? '<span class="pill sel">Linked</span>' : ''}
                  <span class="pill">${esc(providerLabel(c.provider))}</span>
                  <span class="conf-badge conf-${esc(conf)}">${esc(CONF_LABELS[conf])}</span>
                </div>
              </div>
              ${authorsText ? `<div class="muted small">${esc(authorsText)}</div>` : ''}
              ${seriesText ? `<div class="rematch-cand-series small">${esc(seriesText)}</div>` : ''}
              ${metaBits.length ? `<div class="muted small rematch-cand-meta">${esc(metaBits.join(' · '))}</div>` : ''}
            </div>
          </button>`;
      }).join('');

      listEl.querySelectorAll('.rematch-cand').forEach((btn) => {
        btn.addEventListener('click', guard(async () => {
          const cand = candidates[Number(btn.dataset.idx)];
          if (!cand) return;
          listEl.querySelectorAll('.rematch-cand').forEach((b) => { b.disabled = true; });
          btn.classList.add('loading-pick');
          try {
            const payload = cand.hardcover_id ? { candidate: cand, hardcover_id: cand.hardcover_id } : { candidate: cand };
            const diff = await api(`/books/${book.id}/rematch-diff`, { method: 'POST', body: payload });
            renderStep2(cand, diff);
          } catch (err) {
            listEl.querySelectorAll('.rematch-cand').forEach((b) => { b.disabled = false; });
            btn.classList.remove('loading-pick');
            toast(err.message || 'Could not build diff', 6000);
          }
        }));
      });
    };

    const runSearch = guard(async () => {
      const q = $('#rm-q').value.trim();
      if (!q) return toast('Enter a title, author, ISBN-13, or ASIN to search');
      lastQuery = q;
      const btn = $('#rm-search');
      const listEl = $('#rm-results');
      btn.disabled = true;
      if (listEl) listEl.innerHTML = '<div class="loading">Searching providers…</div>';
      try {
        const res = await api(`/books/${book.id}/rematch-candidates?q=${encodeURIComponent(q)}`);
        lastCandidates = Array.isArray(res.candidates) ? res.candidates : [];
        lastFailedSources = Array.isArray(res.failed_sources) ? res.failed_sources : [];
        paintCandidates(lastCandidates, lastFailedSources);
      } catch (err) {
        if (listEl) listEl.innerHTML = `<div class="muted small" style="padding:18px 0;text-align:center">Search failed: ${esc(err.message)}</div>`;
      } finally {
        if (btn.isConnected) btn.disabled = false;
      }
    });

    $('#rm-search').addEventListener('click', runSearch);
    $('#rm-q').addEventListener('keydown', (e) => { if (e.key === 'Enter') runSearch(); });

    if (autoSearch) {
      runSearch();
    } else if (lastCandidates) {
      paintCandidates(lastCandidates, lastFailedSources);
    } else {
      $('#rm-results').innerHTML = '<div class="muted small" style="padding:18px 0;text-align:center">Search to see matching candidates across providers.</div>';
    }
  }

  function renderStep2(candidate, diff) {
    const rawFields = Array.isArray(diff?.fields) ? diff.fields : [];
    const failedSources = Array.isArray(diff?.failed_sources) ? diff.failed_sources : [];

    // Per-row interactive state
    const rows = rawFields.map((f) => {
      const alts = Array.isArray(f.alternatives) ? f.alternatives : [];
      // Default selection: pre-check unlocked fills_empty, plus hardcover_id when linking/changing
      // to the explicitly chosen Hardcover candidate. Locked fields are always unchecked by default.
      const defaultSelected = !f.locked && (
        f.status === 'fills_empty'
        || (f.field === 'hardcover_id' && f.status === 'differs' && !isEmptyVal(f.proposed))
      );
      return {
        ...f,
        alternatives: alts,
        altIndex: -1, // -1 = primary proposed, 0..n-1 = alternatives[i]
        selected: defaultSelected,
        genresMode: 'merge', // 'merge' | 'replace' (used when field === 'genres' and both sides non-empty)
      };
    });

    let filterMode = 'diffs'; // 'diffs' | 'all'
    let hideCosmetic = false;

    const effectiveProposed = (row) => {
      const base = row.altIndex >= 0 && row.alternatives[row.altIndex]
        ? row.alternatives[row.altIndex].value
        : row.proposed;
      if (row.field === 'genres' && !isEmptyVal(row.current) && !isEmptyVal(base) && row.genresMode === 'merge') {
        return mergeListValues(row.current, base);
      }
      return base;
    };

    const effectiveRawProposed = (row) => (
      row.altIndex >= 0 && row.alternatives[row.altIndex]
        ? row.alternatives[row.altIndex].value
        : row.proposed
    );

    const rowIsActionable = (row) => {
      const val = effectiveProposed(row);
      if (row.status === 'not_provided' && row.altIndex < 0) return false;
      if (isEmptyVal(val) && isEmptyVal(row.current)) return false;
      if (row.status === 'same' && row.altIndex < 0) return false;
      return !valuesEqual(row.field, row.current, val);
    };

    const rowIsVisible = (row) => {
      if (filterMode === 'diffs') {
        const isDiff = row.status === 'fills_empty' || row.status === 'differs' || row.altIndex >= 0;
        if (!isDiff) return false;
      }
      if (hideCosmetic && row.minor_diff && row.altIndex < 0) return false;
      return true;
    };

    const candAuthors = Array.isArray(candidate.authors) && candidate.authors.length
      ? candidate.authors.join(', ')
      : (candidate.author || '');

    openModal(`
      <div class="rematch-head">
        <div>
          <h2 style="margin:0">Review field changes</h2>
          <div class="muted small" style="margin-top:2px">
            Matched against <span class="pill">${esc(providerLabel(candidate.provider))}</span>
            <strong>${esc(candidate.title || book.title)}</strong>${candAuthors ? ` · ${esc(candAuthors)}` : ''}
          </div>
        </div>
        <button type="button" class="btn ghost" id="diff-back-top" style="padding:4px 10px;font-size:12px">← Back to candidates</button>
      </div>
      ${failedSourcesBanner(failedSources)}
      <div class="diff-toolbar">
        <div class="seg" id="diff-filter-seg" role="group" aria-label="Filter fields">
          <button type="button" data-val="diffs" class="sel" aria-pressed="true">Differences only</button>
          <button type="button" data-val="all" aria-pressed="false">All fields</button>
        </div>
        <label class="diff-chk-inline small muted">
          <input type="checkbox" id="diff-hide-cosmetic">
          <span id="diff-cosmetic-lbl">Hide cosmetic diffs</span>
        </label>
        <div class="diff-quick-actions">
          <button type="button" class="btn ghost" id="diff-pick-empty" style="padding:4px 10px;font-size:12px">Fill empty only</button>
          <button type="button" class="btn ghost" id="diff-pick-unlocked" style="padding:4px 10px;font-size:12px">Select all unlocked</button>
          <button type="button" class="btn ghost" id="diff-pick-clear" style="padding:4px 10px;font-size:12px">Clear picks</button>
        </div>
      </div>
      <div class="diff-col-head small muted">
        <span>Field</span>
        <span>Current</span>
        <span>Proposed</span>
      </div>
      <div id="diff-rows" class="diff-list"></div>
      <div class="rematch-foot">
        <div style="display:flex;gap:8px;flex-wrap:wrap">
          <button type="button" class="btn ghost" id="diff-back">← Back to candidates</button>
          <button type="button" class="btn ghost" id="diff-cancel">Cancel</button>
        </div>
        <div class="diff-foot-right">
          <span id="diff-count" class="muted small"></span>
          <button type="button" class="btn" id="diff-apply">Apply changes</button>
        </div>
      </div>`, 'rematch-card');

    const paintRows = () => {
      const container = $('#diff-rows');
      if (!container) return;

      const cosmeticCount = rows.filter((r) => r.minor_diff && (r.status === 'differs' || r.status === 'fills_empty')).length;
      const cosLbl = $('#diff-cosmetic-lbl');
      if (cosLbl) cosLbl.textContent = cosmeticCount ? `Hide cosmetic diffs (${cosmeticCount})` : 'Hide cosmetic diffs';

      const visible = rows.map((row, idx) => ({ row, idx })).filter(({ row }) => rowIsVisible(row));

      if (!visible.length) {
        container.innerHTML = `<div class="muted small" style="padding:22px 0;text-align:center">
          ${filterMode === 'diffs' ? 'No differing fields under the current filter.' : 'No fields returned for this candidate.'}
        </div>`;
      } else {
        container.innerHTML = visible.map(({ row, idx }) => {
          const actionable = rowIsActionable(row);
          const propVal = effectiveProposed(row);
          const rawPropVal = effectiveRawProposed(row);
          const showGenresMode = row.field === 'genres' && !isEmptyVal(row.current) && !isEmptyVal(rawPropVal);
          const statusCls = row.status === 'fills_empty'
            ? 'diff-fills'
            : row.status === 'differs'
              ? 'diff-changed'
              : 'diff-same';
          const statusBadge = row.status === 'fills_empty'
            ? '<span class="diff-status diff-fills-badge">Fills empty</span>'
            : row.status === 'differs'
              ? '<span class="diff-status diff-changed-badge">Differs</span>'
              : row.status === 'same'
                ? '<span class="diff-status diff-same-badge">Same</span>'
                : '<span class="diff-status diff-none-badge">Not provided</span>';
          const minorTag = row.minor_diff
            ? `<span class="diff-minor-tag">${esc(MINOR_LABELS[row.minor_diff] || row.minor_diff)}</span>`
            : '';
          const lockTag = row.locked
            ? '<span class="diff-lock-tag" title="This field is locked — unchecked by default; check to override">🔒 Locked</span>'
            : '';

          const altSelectHTML = row.alternatives.length ? `
            <div class="diff-alt-wrap">
              <label class="muted small" for="diff-alt-${idx}">Source:</label>
              <select class="diff-alt-select" id="diff-alt-${idx}" data-idx="${idx}">
                <option value="-1"${row.altIndex === -1 ? ' selected' : ''}>${esc(providerLabel(candidate.provider))}: ${esc(formatPlainValue(row.field, row.proposed).slice(0, 60))}</option>
                ${row.alternatives.map((alt, ai) => `<option value="${ai}"${row.altIndex === ai ? ' selected' : ''}>${esc(providerLabel(alt.provider))}: ${esc(formatPlainValue(row.field, alt.value).slice(0, 60))}</option>`).join('')}
              </select>
            </div>` : '';

          const genresModeHTML = showGenresMode ? `
            <div class="diff-genres-mode">
              <span class="muted small">Genres:</span>
              <button type="button" class="diff-mode-btn${row.genresMode === 'merge' ? ' sel' : ''}" data-idx="${idx}" data-mode="merge" aria-pressed="${row.genresMode === 'merge'}">Merge</button>
              <button type="button" class="diff-mode-btn${row.genresMode === 'replace' ? ' sel' : ''}" data-idx="${idx}" data-mode="replace" aria-pressed="${row.genresMode === 'replace'}">Replace</button>
            </div>` : '';

          return `
            <div class="diff-row ${statusCls}${row.selected ? ' is-selected' : ''}${row.locked ? ' is-locked' : ''}" data-idx="${idx}">
              <div class="diff-field-col">
                <label class="diff-pick-lbl">
                  <input type="checkbox" class="diff-chk" data-idx="${idx}" ${row.selected ? 'checked' : ''} ${actionable ? '' : 'disabled'}>
                  <span class="diff-field-name">${esc(row.label || row.field)}</span>
                </label>
                <div class="diff-badges">
                  ${statusBadge}
                  ${minorTag}
                  ${lockTag}
                  ${row.locked && row.selected ? '<span class="diff-override-note">Override</span>' : ''}
                </div>
                <div class="diff-action-hint muted small">${row.selected ? 'Use proposed' : 'Keep current'}</div>
              </div>
              <div class="diff-val-col diff-cur-col">
                <div class="diff-mobile-lbl muted small">Current</div>
                ${formatValueHTML(row.field, row.current)}
              </div>
              <div class="diff-val-col diff-prop-col">
                <div class="diff-mobile-lbl muted small">Proposed</div>
                ${formatValueHTML(row.field, propVal)}
                ${genresModeHTML}
                ${altSelectHTML}
              </div>
            </div>`;
        }).join('');

        container.querySelectorAll('.diff-chk').forEach((chk) => {
          chk.addEventListener('change', () => {
            const idx = Number(chk.dataset.idx);
            rows[idx].selected = chk.checked;
            paintRows();
          });
        });

        container.querySelectorAll('.diff-mode-btn').forEach((btn) => {
          btn.addEventListener('click', () => {
            const idx = Number(btn.dataset.idx);
            rows[idx].genresMode = btn.dataset.mode;
            if (!rows[idx].locked && rowIsActionable(rows[idx])) rows[idx].selected = true;
            paintRows();
          });
        });

        container.querySelectorAll('.diff-alt-select').forEach((sel) => {
          sel.addEventListener('change', () => {
            const idx = Number(sel.dataset.idx);
            rows[idx].altIndex = Number(sel.value);
            if (!rows[idx].locked && rowIsActionable(rows[idx])) {
              rows[idx].selected = true;
            } else if (!rowIsActionable(rows[idx])) {
              rows[idx].selected = false;
            }
            paintRows();
          });
        });
      }

      const selectedCount = rows.filter((r) => r.selected && rowIsActionable(r)).length;
      const countEl = $('#diff-count');
      const applyBtn = $('#diff-apply');
      if (countEl) {
        countEl.textContent = selectedCount
          ? `${selectedCount} change${selectedCount === 1 ? '' : 's'} staged`
          : 'No changes selected';
      }
      if (applyBtn) {
        applyBtn.disabled = selectedCount === 0;
        applyBtn.textContent = selectedCount
          ? `Apply ${selectedCount} change${selectedCount === 1 ? '' : 's'}`
          : 'Apply changes';
      }
    };

    $('#diff-filter-seg').addEventListener('click', (e) => {
      const btn = e.target.closest('button[data-val]');
      if (!btn) return;
      filterMode = btn.dataset.val;
      $('#diff-filter-seg').querySelectorAll('button').forEach((b) => {
        const on = b === btn;
        b.classList.toggle('sel', on);
        b.setAttribute('aria-pressed', String(on));
      });
      paintRows();
    });

    $('#diff-hide-cosmetic').addEventListener('change', (e) => {
      hideCosmetic = e.target.checked;
      paintRows();
    });

    $('#diff-pick-empty').addEventListener('click', () => {
      for (const r of rows) {
        r.selected = !r.locked && r.status === 'fills_empty' && rowIsActionable(r);
      }
      paintRows();
    });

    $('#diff-pick-unlocked').addEventListener('click', () => {
      for (const r of rows) {
        const hiddenByCosmetic = hideCosmetic && r.minor_diff && r.altIndex < 0;
        r.selected = !r.locked && !hiddenByCosmetic && rowIsActionable(r);
      }
      paintRows();
    });

    $('#diff-pick-clear').addEventListener('click', () => {
      for (const r of rows) r.selected = false;
      paintRows();
    });

    const goBackToStep1 = () => renderStep1({ autoSearch: false });
    $('#diff-back').addEventListener('click', goBackToStep1);
    $('#diff-back-top').addEventListener('click', goBackToStep1);
    $('#diff-cancel').addEventListener('click', returnToBook);

    $('#diff-apply').addEventListener('click', guard(async () => {
      const picked = rows.filter((r) => r.selected && rowIsActionable(r));
      if (!picked.length) return;
      const btn = $('#diff-apply');
      btn.disabled = true;
      btn.textContent = 'Applying…';

      const putBody = {};
      let selectedCoverUrl = null;
      let coverWasLocked = false;

      for (const r of picked) {
        const val = effectiveProposed(r);
        if (r.field === 'cover_url') {
          selectedCoverUrl = val ? String(val).trim() : null;
          coverWasLocked = !!r.locked;
        } else if (r.field === 'series') {
          putBody.series = normalizeSeriesList(val);
        } else if (r.field === 'authors') {
          if (Array.isArray(val)) putBody.authors = val;
          else putBody.author = String(val ?? '').trim();
        } else if (r.field === 'genres' || r.field === 'moods') {
          putBody[r.field] = Array.isArray(val) ? val : String(val ?? '').split(',').map((s) => s.trim()).filter(Boolean);
        } else if (r.field === 'published_year' || r.field === 'page_count' || r.field === 'audio_runtime_minutes' || r.field === 'hardcover_id') {
          putBody[r.field] = val == null || val === '' ? null : Number(val);
        } else {
          putBody[r.field] = val;
        }
      }

      let metaSaved = false;
      try {
        if (Object.keys(putBody).length) {
          await api('/books/' + book.id, { method: 'PUT', body: putBody });
          metaSaved = true;
        }
        if (selectedCoverUrl) {
          if (/^https:\/\//i.test(selectedCoverUrl)) {
            await api(`/books/${book.id}/cover`, { method: 'POST', body: { url: selectedCoverUrl } });
          } else {
            const coverBody = { cover_url: selectedCoverUrl };
            if (coverWasLocked) coverBody.cover_locked = 0;
            await api('/books/' + book.id, { method: 'PUT', body: coverBody });
          }
        }
        toast(`Applied ${picked.length} change${picked.length === 1 ? '' : 's'}`);
        markViewDirty();
        onApplied ? onApplied() : onBack?.();
      } catch (err) {
        if (metaSaved) {
          markViewDirty();
          toast(`Metadata saved, but cover failed: ${err.message}`, 7000);
          onApplied ? onApplied() : onBack?.();
          return;
        }
        btn.disabled = false;
        btn.textContent = `Apply ${picked.length} change${picked.length === 1 ? '' : 's'}`;
        toast(err.message || 'Failed to apply changes', 6000);
      }
    }));

    paintRows();
  }

  renderStep1({ autoSearch: true });
}
