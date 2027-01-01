import { api } from '../api.js';
import { $, esc, guard, toast } from '../ui.js';
import { view, registerRoute } from '../router.js';
import { bookModal, openModal, closeModal } from '../book-modal.js';
import { planTbrGrid } from '../tbr-export-layout.js';
import { mdEntry, listMarkdown, saveTextList } from '../text-export.js';
import { bindTouchDrag } from '../touch-drag.js';
import { openTbrPollModal } from '../tbr-poll-card.js';
import { openBatchStickersModal } from '../cover-sticker.js';
import { downloadOptimizedImage, formatBytes, getSavedExportFormat, setSavedExportFormat } from '../share-kit.js';

// Active mood chip survives re-renders (next-up toggles rerun the route).
let moodPick = '';
// Series collapsing is a per-device choice, like the search page's toggles.
let collapseSeries = localStorage.getItem('bt-tbr-collapse') === '1';

async function tbrView() {
  const useJpg = getSavedExportFormat() === 'jpg';
  view.innerHTML = `<h1>TBR queue</h1>
    <div class="toolbar"><button class="btn ghost" id="tbr-image" hidden
      title="Download the queue as a shareable image (WebP by default, or JPG when toggled) — series roll up to their next unread volume">⬇ Export as image</button>
      <label class="chk" id="tbr-jpg-wrap" hidden title="Export as JPG instead of WebP for apps or sites that don't support WebP">
        <input type="checkbox" id="tbr-export-jpg"${useJpg ? ' checked' : ''}> Export as JPG</label>
      <button class="btn ghost" id="tbr-text" hidden
        title="Download the queue as Markdown text — one line per series, like the image — to paste under it in a post">⬇ Export as text</button>
      <button class="btn ghost" id="tbr-poll" hidden
        title="Create a 9:16 Instagram Story poll card with 2–4 books from your TBR">🗳 Poll card</button>
      <button class="btn ghost" id="tbr-stickers" hidden
        title="Export TBR book covers as transparent PNG stickers or Instagram Cutout-ready images">✂️ Cover stickers</button>
      <button class="btn ghost" id="tbr-collapse" aria-pressed="${collapseSeries}"
        title="One row per series — show only the next volume you haven't read">📚 Collapse series</button>
      <span id="tbr-note" class="muted small"></span></div>
    <div id="tbr-list"><div class="loading">Loading…</div></div>`;
  $('#tbr-export-jpg')?.addEventListener('change', (e) => {
    setSavedExportFormat(e.currentTarget.checked ? 'jpg' : 'webp');
  });
  const { entries } = await api('/tbr');
  renderList(entries);
}

// Row actions refresh the list in place: the heading and scroll position stay
// put instead of collapsing through the loading state and bouncing to the top.
async function refreshList() {
  const y = window.scrollY;
  const { entries } = await api('/tbr');
  renderList(entries);
  window.scrollTo(0, y);
}

// The next unread volume of a series: unread before read (queued ≠ unread —
// re-queues and read-out-of-order are supported flows), then lowest series
// order (a null order never displaces a known one), then earliest queued.
// A series whose every volume is read still sorts to its first volume —
// re-read queues deserve a face too.
const unreadFirst = (a, b) => (!!a.finished - !!b.finished)
  || ((a.series_order ?? Infinity) - (b.series_order ?? Infinity))
  || ((a.added_at || '') < (b.added_at || '') ? -1 : (a.added_at || '') > (b.added_at || '') ? 1 : 0);

function renderList(entries) {
  const imageBtn = $('#tbr-image');
  const jpgWrap = $('#tbr-jpg-wrap');
  const textBtn = $('#tbr-text');
  const pollBtn = $('#tbr-poll');
  const stickersBtn = $('#tbr-stickers');
  if (!entries.length) {
    if (imageBtn) imageBtn.hidden = true;
    if (jpgWrap) jpgWrap.hidden = true;
    if (textBtn) textBtn.hidden = true;
    if (pollBtn) pollBtn.hidden = true;
    if (stickersBtn) stickersBtn.hidden = true;
    $('#tbr-list').innerHTML = `<div class="empty">Nothing queued.<br>
      Mark books as TBR from their page in the <a href="#library">Library</a> —
      or from recommendation cards, once V3 lands.</div>`;
    return;
  }

  // Moods across the queue drive the "in the mood for" chips; picking one
  // narrows the table, and 🎲 opens a random book from whatever is showing.
  // Chips build from ALL entries so collapsing never starves a mood of its
  // color; the collapse itself runs first so the survivor pick is stable
  // regardless of the mood filter.
  const moodSet = new Set();
  for (const e of entries) for (const m of e.moods || []) moodSet.add(m);
  const moods = [...moodSet].sort((a, b) => a.localeCompare(b));
  if (moodPick && !moods.includes(moodPick)) moodPick = '';

  // One row per series when collapsing: the series keeps the queue position
  // of its first-seen entry (a pinned series still leads), the row itself is
  // the series' next unread volume, and what got hidden rides along for the
  // "+N queued" pill (with a ⭐ if the next-up star is inside).
  let collapsedCount = 0;
  let collapsed = entries;
  if (collapseSeries) {
    const rows = [];
    const bySeries = new Map();
    for (const e of entries) {
      const series = (e.series_name || '').trim();
      if (!series) { rows.push(e); continue; }
      const group = bySeries.get(series);
      if (group) group.push(e);
      else { const arr = [e]; bySeries.set(series, arr); rows.push(arr); }
    }
    collapsed = rows.map((row) => Array.isArray(row)
      ? (() => {
        const group = [...row].sort(unreadFirst);
        const [survivor, ...hidden] = group;
        if (hidden.length) collapsedCount++;
        return { ...survivor, hidden };
      })()
      : row);
  }
  const shown = moodPick ? collapsed.filter((e) => (e.moods || []).includes(moodPick)) : collapsed;

  const collapseBtn = $('#tbr-collapse');
  if (collapseBtn) {
    collapseBtn.classList.toggle('sel', collapseSeries);
    collapseBtn.setAttribute('aria-pressed', String(collapseSeries));
    // Assignment, not addEventListener: renderList re-runs on every refresh
    // and the button lives outside #tbr-list — listeners would stack.
    collapseBtn.onclick = () => {
      collapseSeries = !collapseSeries;
      localStorage.setItem('bt-tbr-collapse', collapseSeries ? '1' : '0');
      renderList(entries);
    };
  }
  const note = $('#tbr-note');
  if (note) note.textContent = collapseSeries && collapsedCount
    ? `${collapsedCount} series collapsed to their next unread volume · drag rows or click a number to reorder`
    : (shown.length > 1 ? 'Drag rows or click a number to set your reading order' : '');

  // Both export buttons ride the same shown list: a mood filter that matches
  // nothing exports nothing, either way.
  if (imageBtn) {
    imageBtn.hidden = false;
    imageBtn.disabled = !shown.length;
    // Assignment, not addEventListener: renderList runs on every refresh and
    // the button lives outside #tbr-list, so listeners would stack.
    imageBtn.onclick = () => exportTbrImage(shown, imageBtn);
  }
  if (jpgWrap) jpgWrap.hidden = false;
  if (pollBtn) {
    pollBtn.hidden = false;
    pollBtn.disabled = shown.length < 2;
    pollBtn.onclick = () => openTbrPollModal(shown);
  }
  if (stickersBtn) {
    const coverTiles = shown.filter((t) => t.cover_url);
    stickersBtn.hidden = false;
    stickersBtn.disabled = !coverTiles.length;
    stickersBtn.onclick = () => openBatchStickersModal(coverTiles, {
      title: 'TBR Cover Stickers',
      subtitle: `${coverTiles.length} cover${coverTiles.length === 1 ? '' : 's'} from your TBR${collapseSeries ? ' (series collapsed)' : ''}`,
      zipPrefix: `inkhearth-tbr-${new Date().getFullYear()}`,
    });
  }
  if (textBtn) {
    textBtn.hidden = false;
    textBtn.disabled = !shown.length;
    textBtn.onclick = () => exportTbrText(shown, textBtn); // same assignment rule
  }

  $('#tbr-list').innerHTML = `
    ${moods.length ? `
    <div class="card" style="margin-bottom:14px;display:flex;gap:10px;align-items:center;flex-wrap:wrap">
      <span class="muted small">In the mood for…</span>
      <span class="chips">
        ${moods.map((m) => `<button class="chip${m === moodPick ? ' sel' : ''}" data-mood="${esc(m)}">${esc(m)}</button>`).join('')}
      </span>
      <button class="btn ghost" id="tbr-surprise" style="padding:4px 12px;font-size:13px" ${shown.length ? '' : 'disabled'}>🎲 Surprise me</button>
    </div>` : ''}
    <table class="lib-table tbr-table"><thead><tr><th class="tbr-order-col">#</th><th></th><th>Book</th><th>Queued</th><th></th></tr></thead><tbody>
    ${shown.map((e, i) => `
      <tr class="tbr-row" data-id="${e.book_id}" draggable="${shown.length > 1 ? 'true' : 'false'}">
        <td class="tbr-order-cell" title="${shown.length > 1 ? 'Drag to reorder or click number to move' : ''}">
          ${shown.length > 1 ? '<span class="tbr-grip" aria-hidden="true">⋮⋮</span>' : ''}
          ${shown.length > 1
            ? `<button type="button" class="tbr-rank" data-id="${e.book_id}" data-rank="${i + 1}" title="Click to move to a specific position (1–${shown.length})" aria-label="Position ${i + 1} of ${shown.length}, click to move">${i + 1}</button>`
            : `<span class="tbr-rank">${i + 1}</span>`}
          ${shown.length > 1 ? `<span class="tbr-nudge">
            <button type="button" class="tbr-move" data-dir="-1" data-id="${e.book_id}" aria-label="Move up" title="Move up" ${i === 0 ? 'disabled' : ''}>↑</button>
            <button type="button" class="tbr-move" data-dir="1" data-id="${e.book_id}" aria-label="Move down" title="Move down" ${i === shown.length - 1 ? 'disabled' : ''}>↓</button>
          </span>` : ''}
        </td>
        <td>${e.cover_url ? `<img class="cover-s" src="${esc(e.cover_url)}" loading="lazy" draggable="false">` : '<div class="cover-s blank"></div>'}</td>
        <td><div class="t">${esc(e.title)}</div><div class="muted small">${e.author ? `<a class="text-link" href="#search/author/${encodeURIComponent(e.author)}">${esc(e.author)}</a>` : ''}${e.series_name ? ` · <a class="text-link" href="#search/series/${encodeURIComponent(e.series_name)}">${esc(e.series_name)}</a>${e.series_order != null ? ' #' + e.series_order : ''}` : ''}</div>
          ${(e.moods || []).length ? `<div>${e.moods.map((m) => `<span class="pill">${esc(m)}</span>`).join(' ')}</div>` : ''}
          ${e.hidden && e.hidden.length ? `<div><span class="pill" title="${esc(e.hidden.map((h) => h.title).join(', '))} — queued in this series, hidden by Collapse series">📚${e.hidden.some((h) => h.is_next_up) ? ' ⭐' : ''} +${e.hidden.length} queued</span></div>` : ''}</td>
        <td class="muted small">${esc((e.added_at || '').slice(0, 10))}</td>
        <td style="white-space:nowrap">
          ${e.bumps ? `<span class="pill" title="Bumped by ${esc((e.bumpers || []).join(', '))} — the household votes you read this next">👍 ${e.bumps}</span> ` : ''}
          ${e.series_name ? `<button class="btn ghost tbr-add-series" data-id="${e.book_id}" data-series="${esc(e.series_name)}" style="padding:4px 10px;font-size:12px" title="Find and add the rest of ${esc(e.series_name)} to your TBR">📚 + Series</button>` : ''}
          <button class="btn ghost next-up" data-id="${e.book_id}" style="padding:4px 10px;font-size:12px">${e.is_next_up ? '⭐ Next up' : '☆ Next up'}</button>
          <button class="btn ghost tbr-remove" data-id="${e.book_id}" style="padding:4px 10px;font-size:12px">Remove</button>
        </td>
      </tr>`).join('')}
    </tbody></table>
    ${!shown.length ? '<div class="empty">Nothing in the queue matches that mood.</div>' : ''}`;

  // Compute the full queued book_id order after moving one visible row (which
  // may be a collapsed series group) to a new visible order. Hidden mood-filter
  // rows stay in place; the moved block splices before its new visible neighbor
  // (or after the previous one when dropped last).
  const groupIds = (row) => [row.book_id, ...(row.hidden || []).map((h) => h.book_id)];
  const shownById = new Map(shown.map((r) => [r.book_id, r]));
  const commitReorder = async (newVisibleIds, movedId) => {
    let fullIds;
    if (!moodPick) {
      fullIds = newVisibleIds.flatMap((id) => groupIds(shownById.get(id)));
    } else {
      const movedGroup = groupIds(shownById.get(movedId));
      const movedSet = new Set(movedGroup);
      const rest = entries.map((e) => e.book_id).filter((id) => !movedSet.has(id));
      const pos = newVisibleIds.indexOf(movedId);
      const nextVis = newVisibleIds[pos + 1];
      const prevVis = newVisibleIds[pos - 1];
      let insertAt = rest.length;
      if (nextVis != null) {
        const anchor = rest.indexOf(nextVis);
        if (anchor !== -1) insertAt = anchor;
      } else if (prevVis != null) {
        const prevGroup = groupIds(shownById.get(prevVis));
        const lastIdx = Math.max(...prevGroup.map((id) => rest.indexOf(id)));
        if (lastIdx !== -1) insertAt = lastIdx + 1;
      }
      rest.splice(insertAt, 0, ...movedGroup);
      fullIds = rest;
    }
    const byId = new Map(entries.map((e) => [e.book_id, e]));
    const reordered = fullIds.map((id) => byId.get(id)).filter(Boolean);
    renderList(reordered);
    try {
      await api('/tbr/reorder', { method: 'POST', body: { ids: fullIds } });
    } catch (err) {
      toast('Reorder failed: ' + err.message, 5000);
      await refreshList();
    }
  };

  // Drag-and-drop row reordering (live slide on dragover, persist on dragend).
  const tbody = $('#tbr-list tbody');
  if (tbody && shown.length > 1) {
    let dragRow = null;
    let startIds = [];
    tbody.addEventListener('dragstart', (e) => {
      const tr = e.target.closest('tr[data-id]');
      if (!tr || e.target.closest('button, a, input')) { e.preventDefault(); return; }
      dragRow = tr;
      startIds = [...tbody.querySelectorAll('tr[data-id]')].map((r) => +r.dataset.id);
      e.dataTransfer.effectAllowed = 'move';
      e.dataTransfer.setData('text/plain', tr.dataset.id);
      requestAnimationFrame(() => tr.classList.add('dragging'));
    });
    tbody.addEventListener('dragover', (e) => {
      if (!dragRow) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = 'move';
      const target = e.target.closest('tr[data-id]');
      if (!target || target === dragRow) return;
      const rect = target.getBoundingClientRect();
      const before = e.clientY < rect.top + rect.height / 2;
      tbody.insertBefore(dragRow, before ? target : target.nextSibling);
    });
    tbody.addEventListener('drop', (e) => {
      if (dragRow) e.preventDefault();
    });
    tbody.addEventListener('dragend', () => {
      if (!dragRow) return;
      const movedId = +dragRow.dataset.id;
      dragRow.classList.remove('dragging');
      dragRow = null;
      const afterIds = [...tbody.querySelectorAll('tr[data-id]')].map((r) => +r.dataset.id);
      if (afterIds.some((id, idx) => id !== startIds[idx])) {
        commitReorder(afterIds, movedId);
      }
    });

    // Mobile touch drag: grabbing the ⋮⋮ grip starts immediately; holding
    // anywhere else on the row (~220ms) also picks it up, with edge auto-scroll.
    let touchStartIds = [];
    bindTouchDrag(tbody, {
      itemSelector: 'tr[data-id]',
      immediateSelector: '.tbr-grip',
      ignoreSelector: 'button, a, input',
      holdMs: 220,
      onStart: () => {
        touchStartIds = [...tbody.querySelectorAll('tr[data-id]')].map((r) => +r.dataset.id);
      },
      onMove: (el, x, y) => {
        const hit = document.elementFromPoint(x, y);
        const target = hit?.closest?.('tr[data-id]');
        if (!target || target === el || target.parentElement !== tbody) return;
        const rect = target.getBoundingClientRect();
        const before = y < rect.top + rect.height / 2;
        tbody.insertBefore(el, before ? target : target.nextSibling);
      },
      onEnd: (el, _x, _y, cancelled) => {
        if (cancelled || !el) { renderList(entries); return; }
        const movedId = +el.dataset.id;
        const afterIds = [...tbody.querySelectorAll('tr[data-id]')].map((r) => +r.dataset.id);
        if (afterIds.some((id, idx) => id !== touchStartIds[idx])) {
          commitReorder(afterIds, movedId);
        }
      },
    });
  }

  // Click-to-edit inline rank: clicking a position number swaps it in place
  // for a compact numeric input; Enter or blur moves the book (or collapsed
  // series group) to that 1-based slot, shifting intervening rows.
  $('#tbr-list').querySelectorAll('button.tbr-rank').forEach((btn) =>
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const id = +btn.dataset.id;
      const currentRank = +btn.dataset.rank;
      const input = document.createElement('input');
      input.type = 'text';
      input.inputMode = 'numeric';
      input.pattern = '[0-9]*';
      input.className = 'tbr-rank-input';
      input.value = String(currentRank);
      input.setAttribute('aria-label', `New position (1 to ${shown.length})`);
      btn.replaceWith(input);
      input.focus();
      input.select();

      let finished = false;
      const finish = (commit) => {
        if (finished) return;
        finished = true;
        if (!commit) {
          input.replaceWith(btn);
          return;
        }
        const raw = input.value.trim();
        if (!/^\d+$/.test(raw)) {
          input.replaceWith(btn);
          return;
        }
        const target = Math.max(1, Math.min(shown.length, parseInt(raw, 10)));
        if (target === currentRank) {
          input.replaceWith(btn);
          return;
        }
        const ids = shown.map((r) => r.book_id);
        const idx = ids.indexOf(id);
        if (idx === -1) {
          input.replaceWith(btn);
          return;
        }
        ids.splice(idx, 1);
        ids.splice(target - 1, 0, id);
        commitReorder(ids, id);
      };

      input.addEventListener('click', (ev) => ev.stopPropagation());
      input.addEventListener('keydown', (ev) => {
        if (ev.key === 'Enter') {
          ev.preventDefault();
          finish(true);
        } else if (ev.key === 'Escape') {
          ev.preventDefault();
          finish(false);
          btn.focus();
        }
      });
      input.addEventListener('blur', () => finish(true));
    }));

  // Touch & keyboard ↑/↓ reorder buttons.
  $('#tbr-list').querySelectorAll('.tbr-move').forEach((btn) =>
    btn.addEventListener('click', () => {
      const id = +btn.dataset.id;
      const dir = +btn.dataset.dir;
      const ids = shown.map((r) => r.book_id);
      const idx = ids.indexOf(id);
      const next = idx + dir;
      if (idx === -1 || next < 0 || next >= ids.length) return;
      ids.splice(idx, 1);
      ids.splice(next, 0, id);
      commitReorder(ids, id);
    }));

  $('#tbr-list').querySelectorAll('.chip').forEach((chip) =>
    chip.addEventListener('click', () => {
      moodPick = moodPick === chip.dataset.mood ? '' : chip.dataset.mood;
      tbrView();
    }));
  const surprise = $('#tbr-surprise');
  if (surprise) surprise.addEventListener('click', () => {
    const pick = shown[Math.floor(Math.random() * shown.length)];
    if (pick) bookModal(pick.book_id);
  });
  $('#tbr-list').querySelectorAll('tr[data-id]').forEach((tr) =>
    tr.addEventListener('click', (e) => {
      if (e.target.closest('button, a, input')) return; // author/series links & rank controls stay local
      bookModal(+tr.dataset.id);
    }));
  $('#tbr-list').querySelectorAll('.tbr-add-series').forEach((btn) =>
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      openAddSeriesModal(+btn.dataset.id, btn.dataset.series);
    }));
  $('#tbr-list').querySelectorAll('.next-up').forEach((btn) =>
    btn.addEventListener('click', guard(async () => {
      await api('/tbr/next-up', { method: 'POST', body: { book_id: +btn.dataset.id } });
      await refreshList();
    })));
  $('#tbr-list').querySelectorAll('.tbr-remove').forEach((btn) =>
    btn.addEventListener('click', guard(async () => {
      await api('/tbr/book/' + btn.dataset.id, { method: 'DELETE' });
      await refreshList();
    })));
}

// ---------- add rest of series confirmation modal ----------

const SERIES_STATUS_LABEL = {
  finished: 'Already read',
  reading: 'Reading',
  queued: 'On TBR',
  owned: 'On shelf',
};

async function openAddSeriesModal(bookId, seriesName) {
  openModal(`
    <h2 style="margin-top:0">Add rest of “${esc(seriesName)}”</h2>
    <div id="tbr-sr-body"><div class="loading">Checking series roster…</div></div>`);

  const body = $('#tbr-sr-body');
  if (!body) return;
  let data;
  try {
    data = await api(`/tbr/series-rest/${bookId}?series=${encodeURIComponent(seriesName)}`);
  } catch (err) {
    if (body.isConnected) {
      body.innerHTML = `<div class="muted small">Couldn’t load series roster: ${esc(err.message)}</div>`;
    }
    return;
  }
  if (!body.isConnected) return;

  const items = data.items || [];
  if (!items.length) {
    body.innerHTML = `
      <div class="muted small" style="margin-bottom:12px">
        No Hardcover series roster found for <strong>${esc(data.series_name || seriesName)}</strong>.
        You can browse it manually in <a class="text-link" href="#search/series/${encodeURIComponent(seriesName)}">Search</a>.
      </div>
      <div style="display:flex;justify-content:flex-end">
        <button type="button" class="btn ghost" id="tbr-sr-close">Close</button>
      </div>`;
    $('#tbr-sr-close')?.addEventListener('click', () => closeModal({ skipRerender: true }));
    return;
  }

  const selectable = items.filter((it) => it.selectable);
  const queuedCount = items.filter((it) => it.status === 'queued').length;
  const readCount = items.filter((it) => it.status === 'finished').length;
  const readingCount = items.filter((it) => it.status === 'reading').length;

  const summaryBits = [];
  if (selectable.length) summaryBits.push(`${selectable.length} available to add`);
  if (queuedCount) summaryBits.push(`${queuedCount} already on TBR`);
  if (readingCount) summaryBits.push(`${readingCount} reading`);
  if (readCount) summaryBits.push(`${readCount} already read`);

  if (!selectable.length) {
    body.innerHTML = `
      <div class="muted small" style="margin-bottom:12px">
        Every book in <strong>${esc(data.series_name)}</strong> is already on your TBR, in progress, or finished (${esc(summaryBits.join(' · '))}).
      </div>
      <div style="display:flex;justify-content:flex-end">
        <button type="button" class="btn ghost" id="tbr-sr-close">Close</button>
      </div>`;
    $('#tbr-sr-close')?.addEventListener('click', () => closeModal({ skipRerender: true }));
    return;
  }

  body.innerHTML = `
    <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:8px">
      <span class="muted small">${esc(summaryBits.join(' · '))}</span>
      ${selectable.length > 1 ? `
        <span style="display:flex;gap:6px">
          <button type="button" class="btn ghost" id="tbr-sr-all" style="padding:2px 8px;font-size:12px">Select all</button>
          <button type="button" class="btn ghost" id="tbr-sr-none" style="padding:2px 8px;font-size:12px">Select none</button>
        </span>` : ''}
    </div>
    <div style="max-height:360px;overflow-y:auto;border:1px solid var(--line);border-radius:8px;padding:6px 10px;display:flex;flex-direction:column;gap:6px;margin-bottom:12px">
      ${items.map((it, idx) => {
        const posLabel = it.position != null ? `#${it.position}` : '·';
        const yearStr = it.release_year ? ` (${it.release_year})` : '';
        const statusPill = SERIES_STATUS_LABEL[it.status]
          ? `<span class="pill" style="font-size:11px">${esc(SERIES_STATUS_LABEL[it.status])}</span>`
          : '';
        const upcomingPill = it.upcoming
          ? '<span class="pill" style="font-size:11px">Upcoming</span>'
          : '';
        if (it.selectable) {
          const checked = !it.upcoming;
          return `
            <label style="display:flex;align-items:center;gap:8px;cursor:pointer;padding:3px 0;font-size:13px">
              <input type="checkbox" class="tbr-sr-chk" data-idx="${idx}"${checked ? ' checked' : ''}>
              <span class="muted small" style="min-width:32px">${esc(posLabel)}</span>
              <span style="flex:1;min-width:0">
                <strong>${esc(it.title)}</strong><span class="muted small">${esc(yearStr)}</span>
                ${it.author ? `<div class="muted small">${esc(it.author)}</div>` : ''}
              </span>
              ${statusPill}${upcomingPill}
            </label>`;
        }
        return `
          <div style="display:flex;align-items:center;gap:8px;padding:3px 0;font-size:13px;opacity:0.55">
            <span style="width:16px;text-align:center">✓</span>
            <span class="muted small" style="min-width:32px">${esc(posLabel)}</span>
            <span style="flex:1;min-width:0">
              <span>${esc(it.title)}</span><span class="muted small">${esc(yearStr)}</span>
            </span>
            ${statusPill}${upcomingPill}
          </div>`;
      }).join('')}
    </div>
    <div style="display:flex;justify-content:flex-end;gap:8px;align-items:center">
      <button type="button" class="btn ghost" id="tbr-sr-cancel">Cancel</button>
      <button type="button" class="btn" id="tbr-sr-confirm">Add to TBR</button>
    </div>`;

  const confirmBtn = $('#tbr-sr-confirm');
  const getPicked = () => [...body.querySelectorAll('.tbr-sr-chk:checked')].map((cb) => items[+cb.dataset.idx]);
  const syncBtn = () => {
    const n = getPicked().length;
    if (!confirmBtn) return;
    confirmBtn.disabled = n === 0;
    confirmBtn.textContent = n === 1 ? 'Add 1 book to TBR' : `Add ${n} books to TBR`;
  };
  syncBtn();

  body.querySelectorAll('.tbr-sr-chk').forEach((cb) => cb.addEventListener('change', syncBtn));
  $('#tbr-sr-all')?.addEventListener('click', () => {
    body.querySelectorAll('.tbr-sr-chk').forEach((cb) => { cb.checked = true; });
    syncBtn();
  });
  $('#tbr-sr-none')?.addEventListener('click', () => {
    body.querySelectorAll('.tbr-sr-chk').forEach((cb) => { cb.checked = false; });
    syncBtn();
  });
  $('#tbr-sr-cancel')?.addEventListener('click', () => closeModal({ skipRerender: true }));

  confirmBtn?.addEventListener('click', guard(async () => {
    const picked = getPicked();
    if (!picked.length) return;
    confirmBtn.disabled = true;
    confirmBtn.textContent = 'Adding…';
    const r = await api('/tbr/series-rest', {
      method: 'POST',
      body: {
        book_id: bookId,
        series_name: data.series_name || seriesName,
        items: picked,
      },
    });
    closeModal({ skipRerender: true });
    toast(r.queued
      ? `Added ${r.queued} book${r.queued === 1 ? '' : 's'} from “${data.series_name || seriesName}” to your TBR`
      : 'Those books were already on your TBR');
    await refreshList();
  }));
}

// ---------- shareable image (client-side canvas) ----------

// Remote cover CDNs send no CORS headers, so canvas images ride the
// same-origin relay (routes/cover-proxy.js); local /covers/… pass through.
const coverSrc = (u) => (u.startsWith('/') ? u : '/cover-proxy?url=' + encodeURIComponent(u));

function loadImage(src) {
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => resolve(null); // falls back to a letter tile below
    img.src = src;
  });
}

function tileRect(ctx, x, y, w, h, r) {
  ctx.beginPath();
  if (ctx.roundRect) ctx.roundRect(x, y, w, h, r);
  else ctx.rect(x, y, w, h);
}

// One tile per series: the entry sitting earliest in the queue owns the
// slot's position (so a pinned series leads the image), and the tile's face
// is the series' next UNREAD volume — the same rule the list's Collapse
// series toggle uses (unread first, then lowest series_order, then earliest
// queued), so the image and the list tell the same story.
function rollupSeries(entries) {
  const bySeries = new Map();
  const tiles = [];
  for (const e of entries) {
    const series = (e.series_name || '').trim();
    if (!series) {
      tiles.push({ ...e, extra: 0 });
      continue;
    }
    const slot = bySeries.get(series);
    if (!slot) {
      const tile = { ...e, extra: 0 };
      bySeries.set(series, tile);
      tiles.push(tile);
      continue;
    }
    slot.extra++;
    if (unreadFirst(e, slot) < 0) {
      Object.assign(slot, { ...e, extra: slot.extra });
    }
  }
  return tiles;
}

// The tiles both exports draw: one per series, whatever the Collapse series
// toggle says. Toggle off, the full queue arrives and is rolled up here.
// Toggle on, renderList has already handed over one entry per series with the
// rest of its volumes parked in `hidden`, so those counts come back out —
// without this the same queue exported a bare tile and a shorter count just
// because the toggle was on.
function tbrTiles(shown) {
  return collapseSeries ? shown.map((e) => ({ ...e, extra: (e.hidden || []).length })) : rollupSeries(shown);
}

// The header's right-hand label: how many books (rolled-in volumes count),
// how many series rolled up, the date — shared by the image and its text.
function tbrCountLabel(tiles) {
  const books = tiles.reduce((n, t) => n + 1 + t.extra, 0);
  const rolled = tiles.reduce((n, t) => n + (t.extra ? 1 : 0), 0);
  return `${books} book${books === 1 ? '' : 's'}`
    + `${rolled ? ` · ${rolled} series rolled up` : ''}`
    + ` · ${new Date().toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' })}`;
}

async function exportTbrImage(shown, toastBtn) {
  toastBtn.disabled = true;
  toastBtn.textContent = 'Rendering…';
  try {
    const tiles = tbrTiles(shown);
    const geo = planTbrGrid(tiles.length);
    if (geo.H > 10000) throw new Error('too many books for one image');

    // Safari caps canvas AREA (~16.7M px²) — DPI steps down for huge queues
    // (retina sharpness for typical sizes, gracefully lower for whoppers).
    const scale = Math.max(1, Math.min(2, Math.sqrt(16e6 / (geo.W * geo.H))));
    const canvas = document.createElement('canvas');
    canvas.width = geo.W * scale;
    canvas.height = geo.H * scale;
    const ctx = canvas.getContext('2d');
    ctx.scale(scale, scale);

    ctx.fillStyle = '#10131a';
    ctx.fillRect(0, 0, geo.W, geo.H);
    ctx.fillStyle = '#8b93a7';
    ctx.font = '600 15px sans-serif';
    ctx.textBaseline = 'top';
    ctx.fillText('InkHearth — TBR', geo.pad, geo.titleTop);
    ctx.font = '13px sans-serif';
    ctx.textAlign = 'right';
    ctx.fillText(tbrCountLabel(tiles), geo.W - geo.pad, geo.titleTop + 3);
    ctx.textAlign = 'left';

    // Covers key on book_id — /tbr entries have no other stable id, and one
    // shared key would leave every tile painting whichever image loaded last.
    const wanted = tiles.filter((t) => t.cover_url);
    const coverJobs = new Map();
    let done = 0;
    await Promise.all(wanted.map((t) => loadImage(coverSrc(t.cover_url)).then((img) => {
      coverJobs.set(t.book_id, img);
      toastBtn.textContent = `Rendering… ${++done}/${wanted.length}`;
    })));

    tiles.forEach((t, i) => {
      const { x, y } = geo.cells[i];
      tileRect(ctx, x, y, geo.coverW, geo.coverH, 4);
      ctx.fillStyle = '#1f2532';
      ctx.fill();
      const img = coverJobs.get(t.book_id);
      if (img) {
        // Aspect-fit inside the tile — covers from different CDNs drift off
        // the exact 2:3 box, and stretch looks worse than a hairline bar.
        const s = Math.min(geo.coverW / img.width, geo.coverH / img.height);
        ctx.drawImage(img, x + (geo.coverW - img.width * s) / 2, y + (geo.coverH - img.height * s) / 2,
          img.width * s, img.height * s);
      } else {
        ctx.fillStyle = '#8b93a7';
        ctx.font = `bold ${Math.round(geo.coverW * 0.3)}px sans-serif`;
        ctx.textAlign = 'center';
        ctx.fillText((t.title || '?')[0], x + geo.coverW / 2, y + geo.coverH * 0.38);
        ctx.textAlign = 'left';
      }
      if (t.extra) {
        // Rolled-up series wear a ×N badge (N = queued volumes, shown one
        // included) so the collapsed books stay legible in the share.
        const label = `×${t.extra + 1}`;
        ctx.font = 'bold 11px sans-serif';
        const w = Math.ceil(ctx.measureText(label).width) + 12;
        tileRect(ctx, x + geo.coverW - w - 4, y + 4, w, 17, 8.5);
        ctx.fillStyle = '#5b9bd5';
        ctx.fill();
        ctx.fillStyle = '#fff';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(label, x + geo.coverW - w / 2 - 4, y + 13);
        ctx.textAlign = 'left';
        ctx.textBaseline = 'top';
      }
    });

    const { bytes, ext } = await downloadOptimizedImage(canvas, `tbr-${new Date().getFullYear()}`);
    toast(`TBR image downloaded (${formatBytes(bytes)} ${ext.toUpperCase()})`);
  } catch (err) {
    toast('Image export failed: ' + err.message, 6000);
  } finally {
    toastBtn.disabled = false;
    toastBtn.textContent = '⬇ Export as image';
  }
}

// The queue as TEXT — the image's own tiles (tbrTiles: one line per series,
// its next unread volume, a note for the volumes rolled in), as Markdown.
// No covers to load, so it is instant.
function exportTbrText(shown, toastBtn) {
  toastBtn.disabled = true;
  try {
    const tiles = tbrTiles(shown);
    if (!tiles.length) throw new Error('nothing in the queue to list');
    const text = listMarkdown({
      heading: 'InkHearth — TBR',
      note: tbrCountLabel(tiles),
      sections: [{
        items: tiles.map((t) => mdEntry({
          title: t.title, author: t.author, series: t.series_name, seriesOrder: t.series_order,
          notes: t.extra ? [`+${t.extra} queued`] : [],
        })),
      }],
    });
    saveTextList({
      filename: `tbr-${new Date().getFullYear()}.md`,
      text,
      what: 'TBR list',
    });
  } catch (err) {
    toast('Text export failed: ' + err.message, 6000);
  } finally {
    toastBtn.disabled = false;
  }
}

registerRoute('#tbr', tbrView);
