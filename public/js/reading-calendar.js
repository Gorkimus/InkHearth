// 12-Month Reading Calendar: calm vacation-line timeline showing continuous
// start-to-finish reading spans (cover anchored at start date + coloured line
// extending through finish date) plus single-day cover pins for finish-only
// entries. Excludes bulk imports by default.
// Supports direct click-and-drag date editing (move bar or resize start/end
// edges with Undo) and a theme-matched high-res PNG poster renderer.
import { api } from './api.js';
import { esc, fmtWords, fmtNum, guard, toast, toastUndo } from './ui.js';
import { bookModal } from './book-modal.js';
import {
  getSavedBgStyle, paletteForStyle, drawBackdrop,
  canNativeShareFiles, shareCanvasPng, getSavedShowName, setSavedShowName,
} from './share-kit.js';
import { openMonthlyCarouselModal } from './monthly-carousel.js';
import { openBatchStickersModal } from './cover-sticker.js';

const FONT = '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
const MONTHS = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December',
];
const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

// 10 refined, calm jewel/earth tones that stay legible without visual clutter.
const CAL_PALETTE = [
  '#4f7cac', // slate blue
  '#3f8f7c', // sage teal
  '#c46b53', // terracotta
  '#8b6bb5', // muted plum
  '#b58938', // warm ochre
  '#4a9368', // pine
  '#b85d7c', // rosewood
  '#3e8ea8', // steel cyan
  '#6c72cb', // periwinkle
  '#a66a46', // copper
];

const safeCover = (u) => (typeof u === 'string' && /^(https?:\/\/|\/)/.test(u) ? u : null);
const coverProxySrc = (u) => {
  const s = safeCover(u);
  if (!s) return null;
  return s.startsWith('/') ? s : '/cover-proxy?url=' + encodeURIComponent(s);
};

function fmtShortDate(iso) {
  if (!iso || !/^\d{4}-\d{2}-\d{2}$/.test(iso)) return iso || '';
  const d = new Date(iso + 'T12:00:00Z');
  return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
}

function pad2(n) { return String(n).padStart(2, '0'); }

function diffDays(a, b) {
  return Math.round((new Date(b + 'T12:00:00Z') - new Date(a + 'T12:00:00Z')) / 86_400_000);
}

function shiftDate(iso, deltaDays) {
  const t = new Date(iso + 'T12:00:00Z').getTime() + deltaDays * 86_400_000;
  return new Date(t).toISOString().slice(0, 10);
}

// Standard InkHearth stat snippet shown on reading bars & month legends.
function itemStatText(it, { compact = false } = {}) {
  const approx = it.words_estimated ? '≈' : '';
  const wStr = it.words > 0 ? `${approx}${fmtWords(it.words)}` : null;
  const fStr = it.format === 'listened'
    ? (it.hours > 0 ? `${it.hours}h` : null)
    : (it.pages > 0 ? `${fmtNum(it.pages)}p` : null);
  if (compact) return wStr || fStr || '';
  return [fStr, wStr].filter(Boolean).join(' · ');
}

function monthTotals(monthItems) {
  let words = 0, pages = 0, hours = 0, anyEst = false;
  for (const it of monthItems) {
    words += it.words || 0;
    if (it.words_estimated) anyEst = true;
    pages += it.pages || 0;
    hours += it.hours || 0;
  }
  return {
    books: monthItems.length,
    words,
    anyEst,
    pages,
    hours: Math.round(hours * 10) / 10,
  };
}

// Greedy interval colouring so concurrent books avoid sharing the same colour.
function assignColors(items) {
  const colors = new Map();
  const active = []; // { end, colorIdx }
  for (let i = 0; i < items.length; i++) {
    const it = items[i];
    for (let j = active.length - 1; j >= 0; j--) {
      if (active[j].end < it.start_in_year) active.splice(j, 1);
    }
    const used = new Set(active.map((a) => a.colorIdx));
    const preferred = Math.abs((it.book_id * 7 + it.event_id * 3)) % CAL_PALETTE.length;
    let pick = preferred;
    for (let step = 0; step < CAL_PALETTE.length; step++) {
      const cand = (preferred + step) % CAL_PALETTE.length;
      if (!used.has(cand)) { pick = cand; break; }
    }
    colors.set(it.event_id, CAL_PALETTE[pick]);
    active.push({ end: it.end_in_year, colorIdx: pick });
  }
  return colors;
}

function itemActiveSpans(it) {
  if (Array.isArray(it.active_spans) && it.active_spans.length) return it.active_spans;
  return [{
    start: it.start_in_year,
    end: it.end_in_year,
    continues_from_prev: !!it.continues_from_prev,
    continues_to_next: !!it.continues_to_next,
    is_first: true,
    is_last: true,
  }];
}

// Build the 12-month week-row layout with non-overlapping horizontal lanes.
export function buildYearCalendarLayout(yearStr, items) {
  const year = Number(yearStr);
  const colors = assignColors(items);
  const months = [];

  for (let m = 0; m < 12; m++) {
    const firstDow = new Date(Date.UTC(year, m, 1)).getUTCDay();
    const daysInMonth = new Date(Date.UTC(year, m + 1, 0)).getUTCDate();
    const ym = `${year}-${pad2(m + 1)}`;
    const monthStartIso = `${ym}-01`;
    const monthEndIso = `${ym}-${pad2(daysInMonth)}`;

    const monthItems = items.filter((it) =>
      itemActiveSpans(it).some((sp) => sp.end >= monthStartIso && sp.start <= monthEndIso));

    const weeks = [];
    let day = 1;
    let firstWeek = true;
    while (day <= daysInMonth) {
      const startCol = firstWeek ? firstDow : 0;
      const daysThisWeek = Math.min(7 - startCol, daysInMonth - day + 1);
      const endCol = startCol + daysThisWeek - 1;
      const weekStartDay = day;
      const weekEndDay = day + daysThisWeek - 1;
      const weekStartIso = `${ym}-${pad2(weekStartDay)}`;
      const weekEndIso = `${ym}-${pad2(weekEndDay)}`;

      const cells = Array(7).fill(null);
      const cellDates = Array(7).fill(null);
      for (let c = startCol; c <= endCol; c++) {
        const dNum = weekStartDay + (c - startCol);
        cells[c] = dNum;
        cellDates[c] = `${ym}-${pad2(dNum)}`;
      }

      const rawSegs = [];
      for (const it of monthItems) {
        for (const sp of itemActiveSpans(it)) {
          if (sp.end < weekStartIso || sp.start > weekEndIso) continue;
          const segStartIso = sp.start < weekStartIso ? weekStartIso : sp.start;
          const segEndIso = sp.end > weekEndIso ? weekEndIso : sp.end;
          const sDay = Number(segStartIso.slice(8, 10));
          const eDay = Number(segEndIso.slice(8, 10));
          const sCol = startCol + (sDay - weekStartDay);
          const eCol = startCol + (eDay - weekStartDay);
          const isSpanStart = sp.start === segStartIso && !sp.continues_from_prev;
          const isSpanEnd = sp.end === segEndIso && !sp.continues_to_next;
          const isPauseEnd = isSpanEnd && (!sp.is_last || !!it.is_paused);
          rawSegs.push({
            item: it,
            color: colors.get(it.event_id) || CAL_PALETTE[0],
            startCol: sCol,
            endCol: eCol,
            spanCols: eCol - sCol + 1,
            isStart: isSpanStart,
            isEnd: isSpanEnd,
            isFirstStart: isSpanStart && !!sp.is_first,
            isFinalEnd: isSpanEnd && !!sp.is_last && !it.is_paused,
            isPauseEnd,
            isResumedStart: isSpanStart && !sp.is_first,
            isPin: it.span_source === 'finish_only',
            isReading: it.status === 'reading' && !it.is_paused,
            isPaused: !!it.is_paused,
            isDnf: it.status === 'dnf',
            lane: 0,
          });
        }
      }

      rawSegs.sort((a, b) =>
        (a.isPin ? 1 : 0) - (b.isPin ? 1 : 0)
        || a.startCol - b.startCol
        || b.spanCols - a.spanCols
        || a.item.event_id - b.item.event_id);

      const laneEnds = [];
      for (const seg of rawSegs) {
        let lane = laneEnds.findIndex((endC) => endC < seg.startCol);
        if (lane === -1) {
          lane = laneEnds.length;
          laneEnds.push(seg.endCol);
        } else {
          laneEnds[lane] = seg.endCol;
        }
        seg.lane = lane;
      }

      weeks.push({
        cells,
        cellDates,
        segments: rawSegs,
        laneCount: laneEnds.length,
      });

      day += daysThisWeek;
      firstWeek = false;
    }

    months.push({
      index: m,
      name: MONTHS[m],
      shortName: MONTHS[m].slice(0, 3),
      items: monthItems,
      bookCount: monthItems.length,
      totals: monthTotals(monthItems),
      weeks,
    });
  }

  return months;
}

function tooltipHTML(it) {
  const pauseNote = it.pause_count > 0 && !it.is_paused
    ? ` · paused ${it.pause_count === 1 ? 'once' : `${it.pause_count}×`}`
    : '';
  const openPause = Array.isArray(it.pause_intervals)
    ? it.pause_intervals.find((iv) => iv.resumed_at === null)
    : null;
  const dateText = it.span_source === 'finish_only'
    ? `Finished ${fmtShortDate(it.finished_at)} (single-day pin)`
    : it.is_paused
      ? `Started ${fmtShortDate(it.started_at)} · ⏸ paused${openPause ? ` since ${fmtShortDate(openPause.paused_at)}` : ''} (${it.days} active day${it.days === 1 ? '' : 's'})`
      : it.status === 'reading'
        ? `Started ${fmtShortDate(it.started_at)} · reading now (${it.days} day${it.days === 1 ? '' : 's'}${pauseNote})`
        : `${fmtShortDate(it.started_at)} → ${fmtShortDate(it.finished_at)} (${it.days} ${it.pause_count ? 'active ' : ''}day${it.days === 1 ? '' : 's'}${pauseNote})`;
  const statLine = itemStatText(it);
  const statusBits = [
    it.format === 'listened' ? '🎧 Listened' : '📖 Read',
    statLine || null,
    it.is_paused ? '⏸ On pause' : null,
    it.status === 'dnf' ? `🚫 DNF${it.dnf_percent ? ` @ ${it.dnf_percent}%` : ''}` : null,
    it.rating ? `Tier ${it.rating}` : null,
  ].filter(Boolean).join(' · ');
  const cov = safeCover(it.cover_url);
  return `
    <div class="rc-tip-inner">
      ${cov ? `<img class="rc-tip-cov" src="${esc(cov)}" alt="">` : '<div class="rc-tip-cov rc-tip-cov-ph"></div>'}
      <div class="rc-tip-body">
        <div class="rc-tip-title">${esc(it.title)}</div>
        ${it.author ? `<div class="muted small">${esc(it.author)}</div>` : ''}
        <div class="rc-tip-dates">${esc(dateText)}</div>
        <div class="muted small">${esc(statusBits)}</div>
        <div class="muted small" style="margin-top:3px;opacity:0.8">Drag to move · drag edges to adjust dates · click for details</div>
      </div>
    </div>`;
}

// Recompute clamped year fields & active_spans on an item after a local date edit.
function applyItemDates(it, yearStr, newStart, newEnd, newPauses) {
  const yearStart = `${yearStr}-01-01`;
  const yearEnd = `${yearStr}-12-31`;
  it.started_at = newStart;
  if (it.status !== 'reading') it.finished_at = newEnd;
  if (newPauses !== undefined) it.pause_intervals = newPauses;
  const effEnd = it.status === 'reading' ? it.end_in_year : newEnd;
  const rawSpans = [];
  const intervals = Array.isArray(it.pause_intervals) ? it.pause_intervals : [];
  if (!intervals.length) {
    rawSpans.push({ start: newStart, end: effEnd });
  } else {
    let cur = newStart;
    for (const iv of intervals) {
      if (!cur || cur > effEnd) break;
      const pStart = iv.paused_at < newStart ? newStart : iv.paused_at;
      if (pStart > effEnd) break;
      if (cur <= pStart) rawSpans.push({ start: cur, end: pStart });
      if (iv.resumed_at === null) { cur = null; break; }
      cur = iv.resumed_at > cur ? iv.resumed_at : cur;
    }
    if (cur && cur <= effEnd) rawSpans.push({ start: cur, end: effEnd });
    if (!rawSpans.length) rawSpans.push({ start: newStart, end: newStart });
  }
  const clamped = [];
  for (let idx = 0; idx < rawSpans.length; idx++) {
    const sp = rawSpans[idx];
    if (sp.end < yearStart || sp.start > yearEnd) continue;
    clamped.push({
      start: sp.start < yearStart ? yearStart : sp.start,
      end: sp.end > yearEnd ? yearEnd : sp.end,
      continues_from_prev: sp.start < yearStart,
      continues_to_next: sp.end > yearEnd,
      is_first: idx === 0,
      is_last: idx === rawSpans.length - 1,
    });
  }
  it.active_spans = clamped.length ? clamped : [{
    start: newStart < yearStart ? yearStart : newStart,
    end: effEnd > yearEnd ? yearEnd : effEnd,
    continues_from_prev: newStart < yearStart,
    continues_to_next: effEnd > yearEnd,
    is_first: true,
    is_last: true,
  }];
  it.start_in_year = it.active_spans[0].start;
  it.end_in_year = it.active_spans[it.active_spans.length - 1].end;
  it.continues_from_prev = rawSpans[0].start < yearStart;
  it.continues_to_next = rawSpans[rawSpans.length - 1].end > yearEnd;
  it.days = rawSpans.reduce((acc, sp) => acc + Math.max(1, diffDays(sp.start, sp.end) + 1), 0);
  it.days_in_year = it.active_spans.reduce((acc, sp) => acc + Math.max(1, diffDays(sp.start, sp.end) + 1), 0);
  it.span_source = (it.status !== 'reading' && newStart === newEnd && it.span_source === 'finish_only')
    ? 'finish_only'
    : 'exact';
}

// ---------- Interactive 12-Month Calendar DOM View ----------

export async function mountReadingCalendar(container, year, { onUpdated } = {}) {
  container.innerHTML = '<div class="card"><div class="muted small">Loading reading calendar…</div></div>';
  let data;
  try {
    data = await api(`/stats/year/${encodeURIComponent(year)}/calendar`);
  } catch (err) {
    container.innerHTML = `<div class="card"><p class="muted">Could not load reading calendar: ${esc(err.message)}</p></div>`;
    return;
  }

  let viewMode = 'year'; // 'year' | 'range' | 'month'
  let fmtFilter = 'all'; // 'all' | 'read' | 'listened'
  let showPins = true;
  let showName = getSavedShowName(false);
  const initialMonths = buildYearCalendarLayout(year, data.items);
  const activeIndices = initialMonths.filter((m) => m.bookCount > 0).map((m) => m.index);
  let selectedMonth = activeIndices.length ? activeIndices[activeIndices.length - 1] : new Date().getMonth();
  let rangeEnd = selectedMonth;
  let rangeStart = Math.max(0, rangeEnd - 3);
  let showEmptyMonths = activeIndices.length === 0 || activeIndices.length >= 10;
  const canCopy = Boolean(navigator.clipboard?.write && typeof ClipboardItem !== 'undefined');
  const canShare = canNativeShareFiles();

  const filteredItems = () => data.items.filter((it) => {
    if (fmtFilter !== 'all' && it.format !== fmtFilter) return false;
    if (!showPins && it.span_source === 'finish_only') return false;
    return true;
  });

  // Floating tooltip + live drag-preview pill singletons.
  let tipEl = document.getElementById('rc-tooltip');
  if (!tipEl) {
    tipEl = document.createElement('div');
    tipEl.id = 'rc-tooltip';
    tipEl.className = 'rc-tooltip hidden';
    tipEl.setAttribute('role', 'tooltip');
    document.body.appendChild(tipEl);
  }
  let dragPill = document.getElementById('rc-drag-pill');
  if (!dragPill) {
    dragPill = document.createElement('div');
    dragPill.id = 'rc-drag-pill';
    dragPill.className = 'rc-drag-pill hidden';
    document.body.appendChild(dragPill);
  }

  let isDragging = false;
  const hideTip = () => {
    tipEl.classList.add('hidden');
    container.querySelectorAll('.rc-seg.is-hl').forEach((el) => el.classList.remove('is-hl'));
  };

  const resortItems = () => {
    data.items.sort((a, b) =>
      a.start_in_year.localeCompare(b.start_in_year)
      || b.days_in_year - a.days_in_year
      || a.event_id - b.event_id);
  };

  const render = () => {
    hideTip();
    const items = filteredItems();
    const s = data.summary || {};
    const months = buildYearCalendarLayout(year, items);
    const rangeIndices = [];
    for (let i = rangeStart; i <= rangeEnd; i++) rangeIndices.push(i);
    const visibleMonths = viewMode === 'month'
      ? [months[selectedMonth]]
      : viewMode === 'range'
        ? rangeIndices.map((idx) => months[idx])
        : (showEmptyMonths ? months : months.filter((m) => m.bookCount > 0));
    const scopedItems = viewMode === 'year'
      ? items
      : (() => {
        const seen = new Set();
        const out = [];
        for (const mo of visibleMonths) {
          for (const it of mo.items) {
            if (seen.has(it.event_id)) continue;
            seen.add(it.event_id);
            out.push(it);
          }
        }
        return out;
      })();
    const spansShown = scopedItems.filter((i) => i.span_source !== 'finish_only').length;
    const pinsShown = scopedItems.filter((i) => i.span_source === 'finish_only').length;
    const itemById = new Map(items.map((i) => [String(i.event_id), i]));
    const activeMo = months[selectedMonth];
    const rangeLabel = rangeStart === rangeEnd
      ? MONTHS[rangeStart]
      : `${MONTHS[rangeStart].slice(0, 3)}–${MONTHS[rangeEnd].slice(0, 3)}`;
    const rangeSlug = rangeStart === rangeEnd
      ? MONTHS[rangeStart].toLowerCase()
      : `${MONTHS[rangeStart].slice(0, 3).toLowerCase()}-${MONTHS[rangeEnd].slice(0, 3).toLowerCase()}`;

    container.innerHTML = `
      <div class="card rc-toolbar-card">
        <div class="rc-toolbar">
          <div class="seg-group" role="group" aria-label="Calendar scope">
            <button type="button" class="btn ghost seg-btn${viewMode === 'year' ? ' on' : ''}" data-scope="year">📅 Full Year</button>
            <button type="button" class="btn ghost seg-btn${viewMode === 'range' ? ' on' : ''}" data-scope="range">📆 Month Range</button>
            <button type="button" class="btn ghost seg-btn${viewMode === 'month' ? ' on' : ''}" data-scope="month">🗓 Single Month</button>
          </div>
          ${viewMode === 'range' ? `
          <div class="rc-month-pager">
            <select id="rc-range-start" aria-label="Start month">
              ${months.map((mo) => `<option value="${mo.index}"${mo.index === rangeStart ? ' selected' : ''}>${esc(mo.shortName)}${mo.bookCount ? ` (${mo.bookCount})` : ''}</option>`).join('')}
            </select>
            <span class="muted small">to</span>
            <select id="rc-range-end" aria-label="End month">
              ${months.map((mo) => `<option value="${mo.index}"${mo.index === rangeEnd ? ' selected' : ''}>${esc(mo.shortName)}${mo.bookCount ? ` (${mo.bookCount})` : ''}</option>`).join('')}
            </select>
          </div>` : ''}
          ${viewMode === 'month' ? `
          <div class="rc-month-pager">
            <button type="button" class="btn ghost" id="rc-prev-mo" aria-label="Previous month"${selectedMonth === 0 ? ' disabled' : ''}>‹</button>
            <select id="rc-mo-sel" aria-label="Select month">
              ${months.map((mo) => `<option value="${mo.index}"${mo.index === selectedMonth ? ' selected' : ''}>${esc(mo.name)}${mo.bookCount ? ` (${mo.bookCount})` : ''}</option>`).join('')}
            </select>
            <button type="button" class="btn ghost" id="rc-next-mo" aria-label="Next month"${selectedMonth === 11 ? ' disabled' : ''}>›</button>
          </div>` : ''}
          <div class="seg-group" role="group" aria-label="Format filter">
            <button type="button" class="btn ghost seg-btn${fmtFilter === 'all' ? ' on' : ''}" data-fmt="all">All</button>
            <button type="button" class="btn ghost seg-btn${fmtFilter === 'read' ? ' on' : ''}" data-fmt="read">📖 Read</button>
            <button type="button" class="btn ghost seg-btn${fmtFilter === 'listened' ? ' on' : ''}" data-fmt="listened">🎧 Listened</button>
          </div>
          <label class="wrapped-chk" title="Books logged as finished without a start date appear as single-day cover pins">
            <input type="checkbox" id="rc-show-pins"${showPins ? ' checked' : ''}> Single-day finishes
          </label>
          ${viewMode === 'year' ? `
          <label class="wrapped-chk" title="Show months with no reading activity">
            <input type="checkbox" id="rc-show-empty"${showEmptyMonths ? ' checked' : ''}> All 12 months
          </label>` : ''}
          ${data.member_name ? `
          <label class="wrapped-chk" title="Include your name on exported calendar images">
            <input type="checkbox" id="rc-show-name"${showName ? ' checked' : ''}> Show my name
          </label>` : ''}
          <div class="rc-export-actions">
            ${viewMode === 'month' ? `
              <button type="button" class="btn" id="rc-ig-carousel"${activeMo.bookCount ? '' : ' disabled'} title="Open 4-slide Instagram Monthly Wrap-Up Carousel studio">🎞 IG Carousel (4 slides)</button>
              ${canShare ? `<button type="button" class="btn ghost" id="rc-share-ig"${activeMo.bookCount ? '' : ' disabled'}>📤 Share Calendar</button>` : ''}
              <button type="button" class="btn ghost" id="rc-dl-ig"${activeMo.bookCount ? '' : ' disabled'}>⬇ Calendar PNG</button>
              ${canCopy ? `<button type="button" class="btn ghost" id="rc-copy-ig"${activeMo.bookCount ? '' : ' disabled'}>📋 Copy</button>` : ''}
              <button type="button" class="btn ghost" id="rc-stickers-mo"${activeMo.bookCount ? '' : ' disabled'} title="Export this month's book covers as transparent stickers or IG Cutout-ready PNGs">✂️ Cover stickers</button>
            ` : viewMode === 'range' ? `
              ${canShare ? `<button type="button" class="btn" id="rc-share-range"${scopedItems.length ? '' : ' disabled'}>📤 Share ${esc(rangeLabel)}</button>` : ''}
              <button type="button" class="btn${canShare ? ' ghost' : ''}" id="rc-dl-range"${scopedItems.length ? '' : ' disabled'}>⬇ Export ${esc(rangeLabel)} PNG</button>
              ${canCopy ? `<button type="button" class="btn ghost" id="rc-copy-range"${scopedItems.length ? '' : ' disabled'}>📋 Copy PNG</button>` : ''}
              <button type="button" class="btn ghost" id="rc-stickers-range"${scopedItems.length ? '' : ' disabled'} title="Export book covers from ${esc(rangeLabel)} ${esc(year)} as transparent stickers or IG Cutout-ready PNGs">✂️ Cover stickers</button>
            ` : `
              ${canShare ? `<button type="button" class="btn" id="rc-share-yr"${items.length ? '' : ' disabled'}>📤 Share Year</button>` : ''}
              <button type="button" class="btn${canShare ? ' ghost' : ''}" id="rc-dl-png"${items.length ? '' : ' disabled'}>⬇ Export Year PNG</button>
              ${canCopy ? `<button type="button" class="btn ghost" id="rc-copy-png"${items.length ? '' : ' disabled'}>📋 Copy PNG</button>` : ''}
              <button type="button" class="btn ghost" id="rc-stickers-yr"${items.length ? '' : ' disabled'} title="Export this year's book covers as transparent stickers or IG Cutout-ready PNGs">✂️ Cover stickers</button>
            `}
          </div>
        </div>
        <div class="rc-summary muted small">
          <span><strong>${scopedItems.length}</strong> book${scopedItems.length === 1 ? '' : 's'}</span>
          <span>· ${spansShown} span${spansShown === 1 ? '' : 's'}</span>
          ${pinsShown ? `<span>· ${pinsShown} pin${pinsShown === 1 ? '' : 's'}</span>` : ''}
          ${viewMode === 'range' ? `<span>· ${esc(rangeLabel)} ${esc(year)} (${rangeIndices.length} month${rangeIndices.length === 1 ? '' : 's'})</span>` : ''}
          ${s.excluded_imports ? `<span title="Initial bulk library imports are excluded from the reading calendar">· ${s.excluded_imports} bulk-imported excluded</span>` : ''}
          <span class="rc-drag-hint">· Drag a book bar to move dates, or drag its edges to adjust start/finish</span>
        </div>
        ${items.length && viewMode === 'year' ? `
        <div class="rc-month-nav" role="navigation" aria-label="Jump to month">
          ${months.map((mo) => `
            <button type="button" class="rc-mnav-btn${mo.bookCount ? ' has-books' : ' is-empty'}"
              data-jump="${mo.index}"${!mo.bookCount && !showEmptyMonths ? ' disabled' : ''}>
              ${esc(mo.shortName)}${mo.bookCount ? `<span class="rc-mnav-cnt">${mo.bookCount}</span>` : ''}
            </button>`).join('')}
        </div>` : ''}
      </div>

      ${(!items.length && viewMode === 'year') ? `
        <div class="card" style="margin-top:14px">
          <p class="muted" style="margin:4px 0">
            ${s.excluded_imports && !data.items.length
              ? `No live-tracked reads in ${esc(year)} (${s.excluded_imports} bulk-imported book${s.excluded_imports === 1 ? '' : 's'} excluded). Use <strong>▶ Start Reading</strong> or set start/finish dates on a book to populate your Reading Calendar.`
              : `No books match the current calendar filters for ${esc(year)}.`}
          </p>
        </div>` : `
      <div class="rc-months${viewMode === 'month' ? ' is-single-month' : ''}">
        ${visibleMonths.map((mo) => {
          const mt = mo.totals;
          const approx = mt.anyEst ? '≈' : '';
          const statParts = [
            `${mt.books} book${mt.books === 1 ? '' : 's'}`,
            mt.words > 0 ? `${approx}${fmtWords(mt.words)} words` : null,
            mt.pages > 0 ? `${fmtNum(mt.pages)} pp` : null,
            mt.hours > 0 ? `${mt.hours} hrs` : null,
          ].filter(Boolean);
          return `
          <section class="card rc-month" id="rc-month-${mo.index}" aria-label="${esc(mo.name)} ${esc(year)}">
            <div class="rc-month-head">
              <div>
                <h2>${esc(mo.name)} <span class="muted small" style="font-weight:500">${esc(year)}</span></h2>
                ${mt.books ? `<div class="muted small rc-month-stats">${esc(statParts.join(' · '))}</div>` : ''}
              </div>
              <div class="rc-month-head-right">
                ${mt.books && viewMode !== 'month' ? `
                  <button type="button" class="btn ghost rc-mo-ig-btn" data-carousel-month="${mo.index}" title="Open 4-slide Instagram Monthly Wrap-Up Carousel for ${esc(mo.name)} ${esc(year)}">🎞 Carousel</button>
                  <button type="button" class="btn ghost rc-mo-ig-btn" data-ig-month="${mo.index}" title="Export ${esc(mo.name)} ${esc(year)} as a 4:5 Instagram PNG">📷 IG PNG</button>` : ''}
                ${!mt.books ? '<span class="muted small">No books</span>' : ''}
              </div>
            </div>
            <div class="rc-dow-row" aria-hidden="true">
              ${WEEKDAYS.map((w) => `<div class="rc-dow">${w}</div>`).join('')}
            </div>
            <div class="rc-weeks">
              ${mo.weeks.map((wk) => {
                const byLane = Array.from({ length: wk.laneCount }, () => []);
                for (const seg of wk.segments) byLane[seg.lane].push(seg);
                return `
                <div class="rc-week">
                  <div class="rc-day-bg">
                    ${wk.cells.map((d, idx) => `
                      <div class="rc-day-cell${d == null ? ' empty' : ''}"${wk.cellDates[idx] ? ` data-date="${wk.cellDates[idx]}"` : ''}>
                        <span class="rc-day-num">${d ?? ''}</span>
                      </div>`).join('')}
                  </div>
                  <div class="rc-lanes-wrap">
                    ${byLane.length ? byLane.map((laneSegs) => `
                      <div class="rc-lane">
                        ${laneSegs.map((seg) => {
                          const it = seg.item;
                          const cov = safeCover(it.cover_url);
                          const cls = [
                            'rc-seg',
                            seg.isStart ? 'is-start' : 'is-cont-l',
                            seg.isEnd ? 'is-end' : 'is-cont-r',
                            seg.isPin ? 'is-pin' : '',
                            seg.isReading ? 'is-reading' : '',
                            seg.isPauseEnd ? 'is-pause-end' : '',
                            seg.isDnf ? 'is-dnf' : '',
                            seg.spanCols === 1 ? 'is-col-1' : '',
                          ].filter(Boolean).join(' ');
                          const style = `grid-column:${seg.startCol + 1} / span ${seg.isPin ? 1 : seg.spanCols};--rc-color:${seg.color}`;
                          const canResizeLeft = seg.isFirstStart || seg.isPin;
                          const canResizeRight = (seg.isFinalEnd || seg.isPin) && !seg.isReading;
                          const barStat = seg.spanCols >= 3
                            ? itemStatText(it, { compact: false })
                            : seg.spanCols >= 2
                              ? itemStatText(it, { compact: true })
                              : '';
                          return `
                          <div class="${cls}" style="${style}" role="button" tabindex="0"
                            data-ev-id="${it.event_id}" data-book-id="${it.book_id}"
                            aria-label="${esc(it.title)} (${esc(fmtShortDate(it.started_at))}${it.finished_at && it.finished_at !== it.started_at ? ' to ' + esc(fmtShortDate(it.finished_at)) : ''})">
                            ${canResizeLeft ? '<span class="rc-handle rc-handle-l" data-drag="start" title="Drag to change start date" aria-hidden="true"></span>' : ''}
                            ${cov
                              ? `<img class="rc-seg-cov" src="${esc(cov)}" alt="" loading="lazy" draggable="false">`
                              : `<span class="rc-seg-cov rc-seg-cov-ph" aria-hidden="true">${esc(String(it.title || '?').slice(0, 1).toUpperCase())}</span>`}
                            <span class="rc-seg-title">${esc(it.title)}</span>
                            ${barStat ? `<span class="rc-seg-stat">${esc(barStat)}</span>` : ''}
                            ${seg.isPauseEnd ? '<span class="rc-seg-endmark" title="Paused" aria-hidden="true">⏸</span>' : ''}
                            ${seg.isFinalEnd && seg.isDnf ? '<span class="rc-seg-endmark" aria-hidden="true">🚫</span>' : ''}
                            ${seg.isFinalEnd && !seg.isDnf && it.rating ? `<span class="rc-seg-tier">${esc(it.rating)}</span>` : ''}
                            ${canResizeRight ? '<span class="rc-handle rc-handle-r" data-drag="end" title="Drag to change finish date" aria-hidden="true"></span>' : ''}
                          </div>`;
                        }).join('')}
                      </div>`).join('') : '<div class="rc-lanes-empty"></div>'}
                  </div>
                </div>`;
              }).join('')}
            </div>
          </section>`;
        }).join('')}
      </div>`}
    `;

    // Scope, month pager, range selectors, filter & jump handlers
    container.querySelectorAll('.rc-toolbar [data-scope]').forEach((btn) => {
      btn.addEventListener('click', () => { viewMode = btn.dataset.scope; render(); });
    });
    container.querySelector('#rc-range-start')?.addEventListener('change', (e) => {
      rangeStart = Number(e.target.value);
      if (rangeStart > rangeEnd) rangeEnd = rangeStart;
      render();
    });
    container.querySelector('#rc-range-end')?.addEventListener('change', (e) => {
      rangeEnd = Number(e.target.value);
      if (rangeEnd < rangeStart) rangeStart = rangeEnd;
      render();
    });
    container.querySelector('#rc-prev-mo')?.addEventListener('click', () => {
      if (selectedMonth > 0) { selectedMonth -= 1; render(); }
    });
    container.querySelector('#rc-next-mo')?.addEventListener('click', () => {
      if (selectedMonth < 11) { selectedMonth += 1; render(); }
    });
    container.querySelector('#rc-mo-sel')?.addEventListener('change', (e) => {
      selectedMonth = Number(e.target.value); render();
    });
    container.querySelectorAll('.rc-toolbar [data-fmt]').forEach((btn) => {
      btn.addEventListener('click', () => { fmtFilter = btn.dataset.fmt; render(); });
    });
    container.querySelector('#rc-show-pins')?.addEventListener('change', (e) => {
      showPins = e.target.checked; render();
    });
    container.querySelector('#rc-show-empty')?.addEventListener('change', (e) => {
      showEmptyMonths = e.target.checked; render();
    });
    container.querySelector('#rc-show-name')?.addEventListener('change', (e) => {
      showName = e.target.checked;
      setSavedShowName(showName);
    });
    container.querySelectorAll('.rc-mnav-btn[data-jump]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const el = container.querySelector(`#rc-month-${btn.dataset.jump}`);
        el?.scrollIntoView({ behavior: 'smooth', block: 'start' });
      });
    });

    // Single-month IG PNG export buttons (both toolbar & per-month card shortcut)
    const exportPayload = () => ({ ...data, items: filteredItems() });
    const runMonthDownload = async (moIdx, btn) => {
      const prev = btn.textContent;
      btn.disabled = true;
      btn.textContent = 'Rendering…';
      try {
        const ok = await downloadMonthCalendarPng(exportPayload(), year, moIdx, { showName });
        if (ok) toast(`Saved ${MONTHS[moIdx]} ${year} Instagram PNG`);
      } finally {
        btn.disabled = false;
        btn.textContent = prev;
      }
    };
    container.querySelector('#rc-ig-carousel')?.addEventListener('click', () => {
      openMonthlyCarouselModal(exportPayload(), year, selectedMonth, { renderCalendarSlide: renderMonthCalendarCanvas });
    });
    container.querySelector('#rc-stickers-mo')?.addEventListener('click', () => {
      openBatchStickersModal(activeMo.items, {
        title: `${activeMo.name} ${year} Cover Stickers`,
        subtitle: `${activeMo.name} ${year} reading calendar`,
        zipPrefix: `inkhearth-${year}-${activeMo.name.toLowerCase()}`,
      });
    });
    container.querySelector('#rc-stickers-yr')?.addEventListener('click', () => {
      openBatchStickersModal(items, {
        title: `${year} Cover Stickers`,
        subtitle: `${year} reading calendar`,
        zipPrefix: `inkhearth-${year}`,
      });
    });
    container.querySelector('#rc-stickers-range')?.addEventListener('click', () => {
      openBatchStickersModal(scopedItems, {
        title: `${rangeLabel} ${year} Cover Stickers`,
        subtitle: `${rangeLabel} ${year} reading calendar`,
        zipPrefix: `inkhearth-${year}-${rangeSlug}`,
      });
    });
    container.querySelector('#rc-share-range')?.addEventListener('click', guard(async (e) => {
      const btn = e.currentTarget;
      const prev = btn.textContent;
      btn.disabled = true;
      btn.textContent = 'Preparing…';
      try {
        const canvas = await renderCalendarCanvas(exportPayload(), year, {
          showName,
          bgStyle: getSavedBgStyle('theme'),
          monthIndices: rangeIndices,
        });
        await shareCanvasPng(canvas, `inkhearth-${year}-${rangeSlug}-reading-calendar.png`, `${rangeLabel} ${year} Reading Calendar`);
      } finally {
        btn.disabled = false;
        btn.textContent = prev;
      }
    }));
    container.querySelector('#rc-dl-range')?.addEventListener('click', guard(async (e) => {
      const btn = e.currentTarget;
      const prev = btn.textContent;
      btn.disabled = true;
      btn.textContent = 'Rendering…';
      try {
        const ok = await downloadCalendarPng(exportPayload(), year, { showName, monthIndices: rangeIndices });
        if (ok) toast(`Saved ${rangeLabel} ${year} Reading Calendar PNG`);
      } finally {
        btn.disabled = false;
        btn.textContent = prev;
      }
    }));
    container.querySelector('#rc-copy-range')?.addEventListener('click', guard(async (e) => {
      const btn = e.currentTarget;
      const prev = btn.textContent;
      btn.disabled = true;
      btn.textContent = 'Copying…';
      try {
        const ok = await copyCalendarPng(exportPayload(), year, { showName, monthIndices: rangeIndices });
        toast(ok ? `Copied ${rangeLabel} ${year} Calendar to clipboard` : 'Copy not supported in this browser', !ok);
      } catch {
        toast('Could not copy image — try Export PNG', true);
      } finally {
        btn.disabled = false;
        btn.textContent = prev;
      }
    }));
    container.querySelectorAll('[data-carousel-month]').forEach((btn) => {
      btn.addEventListener('click', () => {
        openMonthlyCarouselModal(exportPayload(), year, Number(btn.dataset.carouselMonth), { renderCalendarSlide: renderMonthCalendarCanvas });
      });
    });
    container.querySelector('#rc-share-ig')?.addEventListener('click', guard(async (e) => {
      const btn = e.currentTarget;
      const prev = btn.textContent;
      btn.disabled = true;
      btn.textContent = 'Preparing…';
      try {
        const canvas = await renderMonthCalendarCanvas(exportPayload(), year, selectedMonth, { showName, bgStyle: getSavedBgStyle('theme') });
        const slug = MONTHS[selectedMonth].toLowerCase();
        await shareCanvasPng(canvas, `inkhearth-${year}-${slug}-calendar.png`, `${MONTHS[selectedMonth]} ${year} Reading Calendar`);
      } finally {
        btn.disabled = false;
        btn.textContent = prev;
      }
    }));
    container.querySelector('#rc-share-yr')?.addEventListener('click', guard(async (e) => {
      const btn = e.currentTarget;
      const prev = btn.textContent;
      btn.disabled = true;
      btn.textContent = 'Preparing…';
      try {
        const canvas = await renderCalendarCanvas(exportPayload(), year, { showName, bgStyle: getSavedBgStyle('theme') });
        await shareCanvasPng(canvas, `inkhearth-${year}-reading-calendar.png`, `${year} Reading Calendar`);
      } finally {
        btn.disabled = false;
        btn.textContent = prev;
      }
    }));
    container.querySelector('#rc-dl-ig')?.addEventListener('click', guard(async (e) => {
      await runMonthDownload(selectedMonth, e.currentTarget);
    }));
    container.querySelectorAll('.rc-mo-ig-btn[data-ig-month]').forEach((btn) => {
      btn.addEventListener('click', guard(async () => {
        await runMonthDownload(Number(btn.dataset.igMonth), btn);
      }));
    });
    container.querySelector('#rc-copy-ig')?.addEventListener('click', guard(async (e) => {
      const btn = e.currentTarget;
      const prev = btn.textContent;
      btn.disabled = true;
      btn.textContent = 'Copying…';
      try {
        const ok = await copyMonthCalendarPng(exportPayload(), year, selectedMonth, { showName });
        toast(ok ? `Copied ${MONTHS[selectedMonth]} ${year} IG PNG` : 'Copy not supported in this browser', !ok);
      } catch {
        toast('Could not copy image — try Export IG PNG', true);
      } finally {
        btn.disabled = false;
        btn.textContent = prev;
      }
    }));

    // Full-Year PNG Export & Copy
    container.querySelector('#rc-dl-png')?.addEventListener('click', guard(async () => {
      const btn = container.querySelector('#rc-dl-png');
      const prev = btn.textContent;
      btn.disabled = true;
      btn.textContent = 'Rendering…';
      try {
        const ok = await downloadCalendarPng(exportPayload(), year, { showName });
        if (ok) toast(`Saved ${year} Reading Calendar PNG`);
      } finally {
        btn.disabled = false;
        btn.textContent = prev;
      }
    }));
    container.querySelector('#rc-copy-png')?.addEventListener('click', guard(async () => {
      const btn = container.querySelector('#rc-copy-png');
      const prev = btn.textContent;
      btn.disabled = true;
      btn.textContent = 'Copying…';
      try {
        const ok = await copyCalendarPng(exportPayload(), year, { showName });
        toast(ok ? 'Copied Reading Calendar to clipboard' : 'Copy not supported in this browser', !ok);
      } catch {
        toast('Could not copy image — try Export PNG', true);
      } finally {
        btn.disabled = false;
        btn.textContent = prev;
      }
    }));

    // Helper: find calendar date cell under (clientX, clientY)
    const dateAtPoint = (x, y) => {
      const els = document.elementsFromPoint(x, y);
      for (const el of els) {
        if (el.classList?.contains('rc-day-cell') && el.dataset.date) return el.dataset.date;
      }
      return null;
    };

    const clearDropPreview = () => {
      container.querySelectorAll('.rc-day-cell.is-drop-range').forEach((el) => el.classList.remove('is-drop-range'));
      dragPill.classList.add('hidden');
    };

    const paintDropPreview = (startIso, endIso, title, x, y) => {
      container.querySelectorAll('.rc-day-cell[data-date]').forEach((el) => {
        const d = el.dataset.date;
        el.classList.toggle('is-drop-range', d >= startIso && d <= endIso);
      });
      const days = Math.max(1, diffDays(startIso, endIso) + 1);
      dragPill.textContent = `${title} · ${fmtShortDate(startIso)}${endIso !== startIso ? ' → ' + fmtShortDate(endIso) : ''} (${days}d)`;
      dragPill.classList.remove('hidden');
      const pw = dragPill.offsetWidth || 220;
      const left = Math.max(10, Math.min(window.innerWidth - pw - 10, x - pw / 2));
      const top = Math.max(10, y - 42);
      dragPill.style.left = `${Math.round(left)}px`;
      dragPill.style.top = `${Math.round(top)}px`;
    };

    // Tooltip positioning
    const positionTip = (anchorRect) => {
      const tw = tipEl.offsetWidth || 260;
      const th = tipEl.offsetHeight || 110;
      let left = anchorRect.left + anchorRect.width / 2 - tw / 2;
      left = Math.max(10, Math.min(window.innerWidth - tw - 10, left));
      let top = anchorRect.top - th - 10;
      if (top < 10) top = anchorRect.bottom + 10;
      tipEl.style.left = `${Math.round(left)}px`;
      tipEl.style.top = `${Math.round(top)}px`;
    };

    // Persist a date change with optimistic UI + Undo toast.
    const commitDateChange = async (it, newStart, newEnd, shiftDelta = 0) => {
      const prev = {
        started_at: it.started_at,
        finished_at: it.finished_at,
        span_source: it.span_source,
        pause_intervals: Array.isArray(it.pause_intervals) ? it.pause_intervals.map((iv) => ({ ...iv })) : [],
      };
      const shiftedPauses = shiftDelta && prev.pause_intervals.length
        ? prev.pause_intervals.map((iv) => ({
          paused_at: shiftDate(iv.paused_at, shiftDelta),
          resumed_at: iv.resumed_at ? shiftDate(iv.resumed_at, shiftDelta) : null,
        }))
        : prev.pause_intervals;
      const payload = it.status === 'reading'
        ? { started_at: newStart }
        : { started_at: newStart, finished_at: newEnd };
      if (shiftDelta && prev.pause_intervals.length) {
        payload.pause_intervals = shiftedPauses;
      }

      applyItemDates(it, year, newStart, newEnd, shiftedPauses);
      resortItems();
      render();

      try {
        await api('/events/' + it.event_id, { method: 'PUT', body: payload });
        const spanLbl = it.status === 'reading'
          ? `started ${fmtShortDate(newStart)}`
          : `${fmtShortDate(newStart)} → ${fmtShortDate(newEnd)}`;
        toastUndo(`Updated "${it.title}" (${spanLbl})`, async () => {
          const revertPayload = it.status === 'reading'
            ? { started_at: prev.started_at }
            : { started_at: prev.span_source === 'finish_only' ? null : prev.started_at, finished_at: prev.finished_at };
          if (shiftDelta && prev.pause_intervals.length) {
            revertPayload.pause_intervals = prev.pause_intervals;
          }
          await api('/events/' + it.event_id, { method: 'PUT', body: revertPayload });
          it.span_source = prev.span_source;
          applyItemDates(it, year, prev.started_at, prev.finished_at || it.end_in_year, prev.pause_intervals);
          resortItems();
          render();
          toast('Reverted dates');
        });
        onUpdated?.();
      } catch (err) {
        it.span_source = prev.span_source;
        applyItemDates(it, year, prev.started_at, prev.finished_at || it.end_in_year, prev.pause_intervals);
        resortItems();
        render();
        toast(err.message || 'Could not save dates', 6000);
      }
    };

    // Hover + keyboard + pointer drag-to-edit on every segment
    container.querySelectorAll('.rc-seg').forEach((segEl) => {
      const evId = segEl.dataset.evId;
      const it = itemById.get(evId);
      if (!it) return;

      const onEnter = () => {
        if (isDragging) return;
        container.querySelectorAll(`.rc-seg[data-ev-id="${evId}"]`).forEach((el) => el.classList.add('is-hl'));
        tipEl.innerHTML = tooltipHTML(it);
        tipEl.classList.remove('hidden');
        positionTip(segEl.getBoundingClientRect());
      };
      segEl.addEventListener('mouseenter', onEnter);
      segEl.addEventListener('focus', onEnter);
      segEl.addEventListener('mouseleave', () => { if (!isDragging) hideTip(); });
      segEl.addEventListener('blur', () => { if (!isDragging) hideTip(); });

      segEl.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          hideTip();
          bookModal(+segEl.dataset.bookId);
        }
      });

      // Pointer drag (mouse primary button): drag edges to resize, drag body to move.
      segEl.addEventListener('pointerdown', (e) => {
        if (e.button !== 0 || e.pointerType === 'touch') return;
        const handle = e.target.closest('.rc-handle');
        const mode = handle ? handle.dataset.drag : 'move'; // 'start' | 'end' | 'move'
        const startX = e.clientX;
        const startY = e.clientY;
        const anchorDate = dateAtPoint(e.clientX, e.clientY) || it.start_in_year;
        const origStart = it.started_at;
        const origEnd = it.status === 'reading' ? it.end_in_year : (it.finished_at || it.started_at);
        let moved = false;
        let previewStart = origStart;
        let previewEnd = origEnd;

        const onMove = (ev) => {
          if (!moved && Math.hypot(ev.clientX - startX, ev.clientY - startY) < 6) return;
          if (!moved) {
            moved = true;
            isDragging = true;
            hideTip();
            document.body.classList.add(mode === 'move' ? 'rc-dragging-move' : 'rc-dragging-resize');
            container.querySelectorAll(`.rc-seg[data-ev-id="${evId}"]`).forEach((el) => el.classList.add('is-dragging'));
          }
          const target = dateAtPoint(ev.clientX, ev.clientY);
          if (!target) return;
          if (mode === 'start') {
            previewStart = target <= origEnd ? target : origEnd;
            previewEnd = origEnd;
          } else if (mode === 'end') {
            previewStart = origStart;
            previewEnd = target >= origStart ? target : origStart;
          } else {
            const delta = diffDays(anchorDate, target);
            if (it.status === 'reading') {
              const cand = shiftDate(origStart, delta);
              previewStart = cand <= origEnd ? cand : origEnd;
              previewEnd = origEnd;
            } else {
              previewStart = shiftDate(origStart, delta);
              previewEnd = shiftDate(origEnd, delta);
            }
          }
          paintDropPreview(previewStart, previewEnd, it.title, ev.clientX, ev.clientY);
        };

        const cleanup = () => {
          window.removeEventListener('pointermove', onMove);
          window.removeEventListener('pointerup', onUp);
          window.removeEventListener('pointercancel', onCancel);
          document.body.classList.remove('rc-dragging-move', 'rc-dragging-resize');
          container.querySelectorAll('.rc-seg.is-dragging').forEach((el) => el.classList.remove('is-dragging'));
          clearDropPreview();
          isDragging = false;
        };

        const onUp = () => {
          cleanup();
          if (!moved) {
            hideTip();
            bookModal(+segEl.dataset.bookId);
            return;
          }
          if (previewStart !== origStart || previewEnd !== origEnd) {
            const shiftDelta = mode === 'move' ? diffDays(origStart, previewStart) : 0;
            commitDateChange(it, previewStart, previewEnd, shiftDelta);
          }
        };

        const onCancel = () => cleanup();

        window.addEventListener('pointermove', onMove);
        window.addEventListener('pointerup', onUp);
        window.addEventListener('pointercancel', onCancel);
      });

      // Touch tap opens the Book Modal directly.
      segEl.addEventListener('click', (e) => {
        if (e.pointerType === 'touch' || e.detail === 0) {
          hideTip();
          bookModal(+segEl.dataset.bookId);
        }
      });
    });
  };

  render();
}

// ---------- High-Resolution 12-Month Calendar PNG Poster Renderer ----------

function readPalette() {
  const cs = getComputedStyle(document.documentElement);
  const v = (name, fb) => (cs.getPropertyValue(name) || '').trim() || fb;
  return {
    bg: v('--bg', '#10131a'),
    panel: v('--panel', '#171b24'),
    panel2: v('--panel-2', '#202634'),
    line: v('--line', '#2a3142'),
    text: v('--text', '#e8ebf2'),
    muted: v('--muted', '#8b93a7'),
    accent: v('--accent', '#6ea8fe'),
  };
}

function loadImage(src) {
  if (!src) return Promise.resolve(null);
  return new Promise((resolve) => {
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => resolve(img);
    img.onerror = () => resolve(null);
    img.src = src;
  });
}

function roundRectCustom(ctx, x, y, w, h, rTL, rTR, rBR, rBL) {
  const maxR = Math.min(w / 2, h / 2);
  const tl = Math.min(rTL, maxR);
  const tr = Math.min(rTR, maxR);
  const br = Math.min(rBR, maxR);
  const bl = Math.min(rBL, maxR);
  ctx.beginPath();
  ctx.moveTo(x + tl, y);
  ctx.lineTo(x + w - tr, y);
  ctx.arcTo(x + w, y, x + w, y + tr, tr);
  ctx.lineTo(x + w, y + h - br);
  ctx.arcTo(x + w, y + h, x + w - br, y + h, br);
  ctx.lineTo(x + bl, y + h);
  ctx.arcTo(x, y + h, x, y + h - bl, bl);
  ctx.lineTo(x, y + tl);
  ctx.arcTo(x, y, x + tl, y, tl);
  ctx.closePath();
}

function fitText(ctx, str, maxW) {
  const s = String(str || '');
  if (maxW <= 8) return '';
  if (ctx.measureText(s).width <= maxW) return s;
  let lo = 0, hi = s.length;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (ctx.measureText(s.slice(0, mid) + '…').width <= maxW) lo = mid;
    else hi = mid - 1;
  }
  return lo > 0 ? s.slice(0, lo) + '…' : '';
}

export async function renderCalendarCanvas(calData, year, {
  showName = false,
  bgStyle = getSavedBgStyle('theme'),
  monthIndices = null,
} = {}) {
  const pal = paletteForStyle(bgStyle);
  const items = Array.isArray(calData?.items) ? calData.items : [];
  const allMonths = buildYearCalendarLayout(year, items);
  const indices = Array.isArray(monthIndices) && monthIndices.length
    ? [...new Set(monthIndices.map(Number).filter((n) => Number.isInteger(n) && n >= 0 && n < 12))].sort((a, b) => a - b)
    : allMonths.map((m) => m.index);
  const months = indices.map((idx) => allMonths[idx]);
  const isFullYear = months.length === 12;

  const scopedItems = isFullYear
    ? items
    : (() => {
      const seen = new Set();
      const out = [];
      for (const mo of months) {
        for (const it of mo.items) {
          if (seen.has(it.event_id)) continue;
          seen.add(it.event_id);
          out.push(it);
        }
      }
      return out;
    })();

  const coverMap = new Map();
  const uniqueUrls = [...new Set(scopedItems.map((it) => it.cover_url).filter(Boolean))];
  const loaded = await Promise.all(uniqueUrls.map((u) => loadImage(coverProxySrc(u))));
  uniqueUrls.forEach((u, idx) => coverMap.set(u, loaded[idx]));

  const COLS = months.length === 1 ? 1 : (months.length === 2 || months.length === 4 ? 2 : 3);
  const ROWS = Math.ceil(months.length / COLS);
  const W = COLS === 1 ? 920 : (COLS === 2 ? 1680 : 2400);
  const PAD = 64;
  const GAP_X = 28;
  const GAP_Y = 28;
  const HEADER_H = 152;
  const FOOTER_H = 74;

  const cardW = Math.floor((W - PAD * 2 - GAP_X * (COLS - 1)) / COLS);
  const cardPad = 20;
  const monthTitleH = 44;
  const dowH = 26;
  const dayNumH = 22;
  const laneH = 34;
  const laneGap = 6;
  const weekPadBottom = 10;
  const minWeekH = dayNumH + laneH + weekPadBottom;

  const weekHeight = (wk) => {
    if (!wk.laneCount) return minWeekH;
    return dayNumH + wk.laneCount * laneH + Math.max(0, wk.laneCount - 1) * laneGap + weekPadBottom;
  };
  const monthCardHeight = (mo) => {
    const weeksH = mo.weeks.reduce((sum, wk) => sum + weekHeight(wk), 0);
    return cardPad * 2 + monthTitleH + dowH + weeksH;
  };

  const rowHeights = [];
  for (let r = 0; r < ROWS; r++) {
    let maxH = 0;
    for (let c = 0; c < COLS; c++) {
      const mo = months[r * COLS + c];
      if (mo) maxH = Math.max(maxH, monthCardHeight(mo));
    }
    rowHeights.push(maxH);
  }
  const totalGridH = rowHeights.reduce((a, b) => a + b, 0) + GAP_Y * Math.max(0, ROWS - 1);
  const H = PAD + HEADER_H + totalGridH + FOOTER_H + PAD;

  const canvas = document.createElement('canvas');
  canvas.width = W;
  canvas.height = H;
  const ctx = canvas.getContext('2d');

  ctx.fillStyle = pal.bg;
  ctx.fillRect(0, 0, W, H);
  const glow = ctx.createRadialGradient(W * 0.16, 120, 40, W * 0.16, 120, 900);
  glow.addColorStop(0, pal.accent + '20');
  glow.addColorStop(1, 'transparent');
  ctx.fillStyle = glow;
  ctx.fillRect(0, 0, W, H);

  ctx.textAlign = 'left';
  ctx.fillStyle = pal.accent;
  ctx.font = `700 22px ${FONT}`;
  const kicker = showName && calData?.member_name
    ? `${calData.member_name.toUpperCase()} · READING CALENDAR`
    : 'INKHEARTH · READING CALENDAR';
  ctx.fillText(kicker, PAD, PAD + 30);

  const rangeHeading = isFullYear
    ? `${year} Reading Calendar`
    : months.length === 1
      ? `${months[0].name} ${year} Reading Calendar`
      : `${months[0].shortName}–${months[months.length - 1].shortName} ${year} Reading Calendar`;
  ctx.fillStyle = pal.text;
  ctx.font = `800 ${COLS === 1 ? 44 : 58}px ${FONT}`;
  ctx.fillText(rangeHeading, PAD, PAD + 94);

  const spans = scopedItems.filter((i) => i.span_source !== 'finish_only').length;
  const pins = scopedItems.length - spans;
  const summaryBits = [
    `${scopedItems.length} book${scopedItems.length === 1 ? '' : 's'}`,
    `${spans} span${spans === 1 ? '' : 's'}`,
    pins ? `${pins} single-day finish${pins === 1 ? '' : 'es'}` : null,
    isFullYear && calData?.summary?.active_days ? `${calData.summary.active_days} days covered` : null,
  ].filter(Boolean).join('  ·  ');
  ctx.fillStyle = pal.muted;
  ctx.font = `500 24px ${FONT}`;
  ctx.fillText(summaryBits, PAD, PAD + 130);

  let rowY = PAD + HEADER_H;
  for (let r = 0; r < ROWS; r++) {
    const ch = rowHeights[r];
    for (let c = 0; c < COLS; c++) {
      const mo = months[r * COLS + c];
      if (!mo) continue;
      const cx = PAD + c * (cardW + GAP_X);
      const cy = rowY;

      roundRectCustom(ctx, cx, cy, cardW, ch, 18, 18, 18, 18);
      ctx.fillStyle = pal.panel;
      ctx.fill();
      ctx.strokeStyle = pal.line;
      ctx.lineWidth = 1.5;
      ctx.stroke();

      const innerX = cx + cardPad;
      const innerW = cardW - cardPad * 2;
      ctx.textAlign = 'left';
      ctx.fillStyle = pal.text;
      ctx.font = `700 26px ${FONT}`;
      ctx.fillText(mo.name, innerX, cy + cardPad + 26);

      if (mo.bookCount > 0) {
        ctx.textAlign = 'right';
        ctx.fillStyle = pal.muted;
        ctx.font = `600 17px ${FONT}`;
        ctx.fillText(`${mo.bookCount} book${mo.bookCount === 1 ? '' : 's'}`, innerX + innerW, cy + cardPad + 24);
      }

      const colW = innerW / 7;
      const dowY = cy + cardPad + monthTitleH;
      ctx.textAlign = 'center';
      ctx.fillStyle = pal.muted;
      ctx.font = `600 14px ${FONT}`;
      for (let d = 0; d < 7; d++) {
        ctx.fillText(WEEKDAYS[d], innerX + d * colW + colW / 2, dowY + 15);
      }

      let wy = dowY + dowH;
      for (const wk of mo.weeks) {
        const wh = weekHeight(wk);
        // Subtle week & day-column gridlines for clear date alignment
        ctx.strokeStyle = pal.line;
        ctx.globalAlpha = 0.4;
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(innerX, wy);
        ctx.lineTo(innerX + innerW, wy);
        for (let d = 1; d < 7; d++) {
          ctx.moveTo(innerX + d * colW, wy);
          ctx.lineTo(innerX + d * colW, wy + wh);
        }
        ctx.stroke();
        ctx.globalAlpha = 1;

        ctx.textAlign = 'left';
        ctx.fillStyle = pal.muted;
        ctx.font = `600 13px ${FONT}`;
        for (let d = 0; d < 7; d++) {
          if (wk.cells[d] != null) {
            ctx.fillText(String(wk.cells[d]), innerX + d * colW + 5, wy + 16);
          }
        }

        for (const seg of wk.segments) {
          const it = seg.item;
          const sx = innerX + seg.startCol * colW + (seg.isStart || seg.isPin ? 3 : 0);
          const sw = seg.spanCols * colW - (seg.isStart || seg.isPin ? 3 : 0) - (seg.isEnd || seg.isPin ? 3 : 0);
          const sy = wy + dayNumH + seg.lane * (laneH + laneGap);
          const sh = laneH;
          const rL = (seg.isStart || seg.isPin) ? 7 : 0;
          const rR = (seg.isEnd || seg.isPin) ? 7 : 0;

          ctx.save();
          roundRectCustom(ctx, sx, sy, Math.max(10, sw), sh, rL, rR, rR, rL);
          // Calm tinted track + crisp coloured bottom vacation line
          ctx.fillStyle = seg.color + (seg.isPin ? '28' : '38');
          ctx.fill();
          ctx.clip();

          // Crisp bottom accent rail (the "coloured line" extending through dates)
          ctx.fillStyle = seg.color;
          ctx.fillRect(sx, sy + sh - 4, Math.max(10, sw), 4);
          if (seg.isStart || seg.isPin) {
            ctx.fillRect(sx, sy, 3, sh);
          }

          // Always start each row segment with the book's cover thumbnail.
          const cw = 20;
          const chCov = sh - 6;
          const cxCov = sx + 5;
          const cyCov = sy + 2;
          const img = it.cover_url ? coverMap.get(it.cover_url) : null;
          roundRectCustom(ctx, cxCov, cyCov, cw, chCov, 3, 3, 3, 3);
          ctx.save();
          ctx.clip();
          if (img && img.naturalWidth > 0 && img.naturalHeight > 0) {
            const sc = Math.max(cw / img.naturalWidth, chCov / img.naturalHeight);
            const dw = img.naturalWidth * sc;
            const dh = img.naturalHeight * sc;
            ctx.drawImage(img, cxCov + (cw - dw) / 2, cyCov + (chCov - dh) / 2, dw, dh);
          } else {
            ctx.fillStyle = seg.color;
            ctx.fillRect(cxCov, cyCov, cw, chCov);
          }
          ctx.restore();
          const textX = cxCov + cw + 6;

          let rightEdge = sx + sw - 6;
          if (seg.isFinalEnd && !seg.isDnf && it.rating) {
            const bw = 18, bh = 18;
            const bx = rightEdge - bw + 1;
            const by = sy + (sh - 4 - bh) / 2;
            roundRectCustom(ctx, bx, by, bw, bh, 4, 4, 4, 4);
            ctx.fillStyle = seg.color + '55';
            ctx.fill();
            ctx.textAlign = 'center';
            ctx.fillStyle = pal.text;
            ctx.font = `800 11px ${FONT}`;
            ctx.fillText(it.rating, bx + bw / 2, by + 13);
            rightEdge = bx - 5;
          } else if (seg.isPauseEnd) {
            ctx.textAlign = 'right';
            ctx.fillStyle = pal.muted;
            ctx.font = `700 11px ${FONT}`;
            ctx.fillText('⏸', rightEdge, sy + sh / 2 + 3);
            rightEdge -= 16;
          }

          const availW = rightEdge - textX;
          if (availW >= 14) {
            ctx.textAlign = 'left';
            ctx.fillStyle = pal.text;
            ctx.font = `600 13px ${FONT}`;
            ctx.fillText(fitText(ctx, it.title, availW), textX, sy + sh / 2 + 3);
          }
          ctx.restore();
        }

        wy += wh;
      }
    }
    rowY += ch + GAP_Y;
  }

  ctx.textAlign = 'center';
  ctx.fillStyle = pal.muted;
  ctx.font = `600 22px ${FONT}`;
  ctx.fillText('tracked with InkHearth', W / 2, H - PAD - 16);

  return canvas;
}

export async function downloadCalendarPng(calData, year, opts = {}) {
  const canvas = await renderCalendarCanvas(calData, year, opts);
  const idxs = Array.isArray(opts.monthIndices) && opts.monthIndices.length && opts.monthIndices.length < 12
    ? [...new Set(opts.monthIndices.map(Number))].sort((a, b) => a - b)
    : null;
  const rangePart = idxs
    ? (idxs.length === 1
      ? `-${MONTHS[idxs[0]].toLowerCase()}`
      : `-${MONTHS[idxs[0]].slice(0, 3).toLowerCase()}-${MONTHS[idxs[idxs.length - 1]].slice(0, 3).toLowerCase()}`)
    : '';
  return new Promise((resolve) => {
    canvas.toBlob((blob) => {
      if (!blob) return resolve(false);
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `inkhearth-${year}${rangePart}-reading-calendar.png`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 5000);
      resolve(true);
    }, 'image/png');
  });
}

export async function copyCalendarPng(calData, year, opts = {}) {
  if (!navigator.clipboard?.write || typeof ClipboardItem === 'undefined') return false;
  const canvas = await renderCalendarCanvas(calData, year, opts);
  const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/png'));
  if (!blob) return false;
  await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
  return true;
}

// ---------- Instagram 4:5 (1080x1350) Single-Month PNG Renderer ----------

export async function renderMonthCalendarCanvas(calData, year, monthIndex, { showName = false, bgStyle = getSavedBgStyle('theme') } = {}) {
  const pal = paletteForStyle(bgStyle);
  const items = Array.isArray(calData?.items) ? calData.items : [];
  const months = buildYearCalendarLayout(year, items);
  const mo = months[monthIndex] || months[0];
  const mt = mo.totals;

  // Assign a consistent colour map matching the calendar segments.
  const colorByEv = new Map();
  for (const wk of mo.weeks) {
    for (const seg of wk.segments) colorByEv.set(seg.item.event_id, seg.color);
  }

  const coverMap = new Map();
  const uniqueUrls = [...new Set(mo.items.map((it) => it.cover_url).filter(Boolean))];
  const loaded = await Promise.all(uniqueUrls.map((u) => loadImage(coverProxySrc(u))));
  uniqueUrls.forEach((u, idx) => coverMap.set(u, loaded[idx]));

  const W = 1080;
  const PAD = 52;
  const INNER_W = W - PAD * 2;
  const HEADER_H = 196;
  const FOOTER_H = 54;
  const DOW_H = 34;
  const DAY_NUM_H = 28;
  const LANE_H = 44;
  const LANE_GAP = 8;
  const WEEK_PAD_B = 14;
  const MIN_WEEK_H = 106;

  const weekHeight = (wk) => {
    if (!wk.laneCount) return MIN_WEEK_H;
    return Math.max(MIN_WEEK_H, DAY_NUM_H + wk.laneCount * LANE_H + Math.max(0, wk.laneCount - 1) * LANE_GAP + WEEK_PAD_B);
  };
  const calInnerH = DOW_H + mo.weeks.reduce((sum, wk) => sum + weekHeight(wk), 0) + 18;

  // Compact bottom legend listing up to 8 books (2 columns) with exact stats.
  const legendItems = mo.items.slice(0, 8);
  const legendRows = Math.ceil(legendItems.length / 2);
  const legendH = legendItems.length ? (38 + legendRows * 38 + 20) : 0;

  const naturalH = PAD + HEADER_H + calInnerH + (legendH ? 24 + legendH : 0) + FOOTER_H + PAD;
  const H = Math.max(1350, naturalH);

  const canvas = document.createElement('canvas');
  canvas.width = W;
  canvas.height = H;
  const ctx = canvas.getContext('2d');

  // Background + subtle ambient top-left glow (supports all 4 share-kit styles)
  const blurImg = bgStyle === 'blur' ? ([...coverMap.values()].find(Boolean) || null) : null;
  drawBackdrop(ctx, W, H, pal, { style: bgStyle, blurImg });

  // Header kicker & Month title
  ctx.textAlign = 'left';
  ctx.fillStyle = pal.accent;
  ctx.font = `700 20px ${FONT}`;
  const kicker = showName && calData?.member_name
    ? `${calData.member_name.toUpperCase()} · READING CALENDAR`
    : 'INKHEARTH · READING CALENDAR';
  ctx.fillText(kicker, PAD, PAD + 24);

  ctx.fillStyle = pal.text;
  ctx.font = `800 58px ${FONT}`;
  ctx.fillText(`${mo.name} ${year}`, PAD, PAD + 86);

  // 3-stat pill strip (Books · Words · Pages/Hours)
  const approx = mt.anyEst ? '≈' : '';
  const pills = [
    { k: 'BOOKS', v: String(mt.books) },
    { k: 'WORDS READ', v: mt.words > 0 ? `${approx}${fmtWords(mt.words)}` : '—' },
  ];
  const formatParts = [];
  if (mt.pages > 0) formatParts.push(`${fmtNum(mt.pages)} pp`);
  if (mt.hours > 0) formatParts.push(`${mt.hours} hrs`);
  pills.push({ k: 'PAGES & AUDIO', v: formatParts.join(' · ') || '—' });

  const pillGap = 16;
  const pillW = (INNER_W - pillGap * (pills.length - 1)) / pills.length;
  const pillY = PAD + 108;
  const pillH = 72;
  pills.forEach((p, idx) => {
    const px = PAD + idx * (pillW + pillGap);
    roundRectCustom(ctx, px, pillY, pillW, pillH, 14, 14, 14, 14);
    ctx.fillStyle = pal.panel;
    ctx.fill();
    ctx.strokeStyle = pal.line;
    ctx.lineWidth = 1.5;
    ctx.stroke();

    ctx.textAlign = 'left';
    ctx.fillStyle = pal.muted;
    ctx.font = `700 13px ${FONT}`;
    ctx.fillText(p.k, px + 18, pillY + 25);

    ctx.fillStyle = pal.text;
    ctx.font = `800 25px ${FONT}`;
    ctx.fillText(fitText(ctx, p.v, pillW - 34), px + 18, pillY + 56);
  });

  // Main Calendar Card
  const calY = PAD + HEADER_H;
  roundRectCustom(ctx, PAD, calY, INNER_W, calInnerH, 20, 20, 20, 20);
  ctx.fillStyle = pal.panel;
  ctx.fill();
  ctx.strokeStyle = pal.line;
  ctx.lineWidth = 1.5;
  ctx.stroke();

  const innerX = PAD + 14;
  const gridW = INNER_W - 28;
  const colW = gridW / 7;

  // Weekday header
  ctx.textAlign = 'left';
  ctx.fillStyle = pal.muted;
  ctx.font = `700 14px ${FONT}`;
  for (let d = 0; d < 7; d++) {
    ctx.fillText(WEEKDAYS[d].toUpperCase(), innerX + d * colW + 8, calY + 28);
  }

  // Weeks
  let wy = calY + DOW_H + 6;
  for (const wk of mo.weeks) {
    const wh = weekHeight(wk);
    ctx.strokeStyle = pal.line;
    ctx.globalAlpha = 0.45;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(innerX, wy);
    ctx.lineTo(innerX + gridW, wy);
    for (let d = 1; d < 7; d++) {
      ctx.moveTo(innerX + d * colW, wy);
      ctx.lineTo(innerX + d * colW, wy + wh);
    }
    ctx.stroke();
    ctx.globalAlpha = 1;

    // Day numbers
    ctx.textAlign = 'left';
    ctx.fillStyle = pal.muted;
    ctx.font = `700 15px ${FONT}`;
    for (let d = 0; d < 7; d++) {
      if (wk.cells[d] != null) {
        ctx.fillText(String(wk.cells[d]), innerX + d * colW + 8, wy + 21);
      }
    }

    // Vacation-line book ribbons with inline stat text
    for (const seg of wk.segments) {
      const it = seg.item;
      const sx = innerX + seg.startCol * colW + (seg.isStart || seg.isPin ? 4 : 0);
      const sw = seg.spanCols * colW - (seg.isStart || seg.isPin ? 4 : 0) - (seg.isEnd || seg.isPin ? 4 : 0);
      const sy = wy + DAY_NUM_H + seg.lane * (LANE_H + LANE_GAP);
      const sh = LANE_H;
      const rL = (seg.isStart || seg.isPin) ? 9 : 0;
      const rR = (seg.isEnd || seg.isPin) ? 9 : 0;

      ctx.save();
      roundRectCustom(ctx, sx, sy, Math.max(14, sw), sh, rL, rR, rR, rL);
      ctx.fillStyle = seg.color + (seg.isPin ? '2B' : '38');
      ctx.fill();
      ctx.clip();

      // Bold bottom coloured vacation line + start accent rail
      ctx.fillStyle = seg.color;
      ctx.fillRect(sx, sy + sh - 4, Math.max(14, sw), 4);
      if (seg.isStart || seg.isPin) ctx.fillRect(sx, sy, 4, sh);

      // Always start each row segment with the book's cover thumbnail.
      const cw = seg.spanCols === 1 ? 20 : 24;
      const chCov = sh - 8;
      const cxCov = sx + (seg.spanCols === 1 ? 5 : 7);
      const cyCov = sy + 2;
      const img = it.cover_url ? coverMap.get(it.cover_url) : null;
      roundRectCustom(ctx, cxCov, cyCov, cw, chCov, 4, 4, 4, 4);
      ctx.save();
      ctx.clip();
      if (img && img.naturalWidth > 0 && img.naturalHeight > 0) {
        const sc = Math.max(cw / img.naturalWidth, chCov / img.naturalHeight);
        const dw = img.naturalWidth * sc;
        const dh = img.naturalHeight * sc;
        ctx.drawImage(img, cxCov + (cw - dw) / 2, cyCov + (chCov - dh) / 2, dw, dh);
      } else {
        ctx.fillStyle = seg.color;
        ctx.fillRect(cxCov, cyCov, cw, chCov);
      }
      ctx.restore();
      const textX = cxCov + cw + (seg.spanCols === 1 ? 6 : 8);

      // Reserve right side for tier badge (always shown on final end cap, even 1-day segments)
      let rightEdge = sx + sw - (seg.spanCols === 1 ? 6 : 10);
      if (seg.isFinalEnd && !seg.isDnf && it.rating) {
        const bw = 22, bh = 22;
        const bx = rightEdge - bw + 2;
        const by = sy + (sh - 4 - bh) / 2;
        roundRectCustom(ctx, bx, by, bw, bh, 5, 5, 5, 5);
        ctx.fillStyle = seg.color + '55';
        ctx.fill();
        ctx.textAlign = 'center';
        ctx.fillStyle = pal.text;
        ctx.font = `800 13px ${FONT}`;
        ctx.fillText(it.rating, bx + bw / 2, by + 15.5);
        rightEdge = bx - 6;
      } else if (seg.isPauseEnd) {
        ctx.textAlign = 'right';
        ctx.fillStyle = pal.muted;
        ctx.font = `700 13px ${FONT}`;
        ctx.fillText('⏸', rightEdge, sy + sh / 2 + 3.5);
        rightEdge -= 20;
      }

      const availW = rightEdge - textX;
      if (availW >= 16) {
        const statTxt = seg.spanCols >= 2 ? itemStatText(it, { compact: seg.spanCols === 2 }) : '';
        ctx.textAlign = 'left';
        if (statTxt && availW >= 120) {
          // Two-line crisp title + stat line right on the reading bar
          ctx.fillStyle = pal.text;
          ctx.font = `700 14.5px ${FONT}`;
          ctx.fillText(fitText(ctx, it.title, availW), textX, sy + 17);
          ctx.fillStyle = pal.muted;
          ctx.font = `600 12px ${FONT}`;
          ctx.fillText(fitText(ctx, statTxt, availW), textX, sy + 33);
        } else {
          ctx.fillStyle = pal.text;
          ctx.font = `700 14.5px ${FONT}`;
          ctx.fillText(fitText(ctx, it.title, availW), textX, sy + sh / 2 + 3.5);
        }
      }
      ctx.restore();
    }

    wy += wh;
  }

  // Bottom Book Key / Legend (2-column list of books + stats)
  if (legendItems.length) {
    const legY = calY + calInnerH + 22;
    roundRectCustom(ctx, PAD, legY, INNER_W, legendH, 16, 16, 16, 16);
    ctx.fillStyle = pal.panel;
    ctx.fill();
    ctx.strokeStyle = pal.line;
    ctx.lineWidth = 1.5;
    ctx.stroke();

    ctx.textAlign = 'left';
    ctx.fillStyle = pal.muted;
    ctx.font = `700 13px ${FONT}`;
    ctx.fillText(`BOOKS IN ${mo.name.toUpperCase()}`, PAD + 20, legY + 26);

    const colSpanW = (INNER_W - 56) / 2;
    legendItems.forEach((it, idx) => {
      const col = idx % 2;
      const row = Math.floor(idx / 2);
      const lx = PAD + 20 + col * (colSpanW + 16);
      const ly = legY + 54 + row * 38;
      const colHex = colorByEv.get(it.event_id) || pal.accent;

      // Colour dot
      ctx.beginPath();
      ctx.arc(lx + 6, ly - 5, 5.5, 0, Math.PI * 2);
      ctx.fillStyle = colHex;
      ctx.fill();

      const statStr = itemStatText(it);
      ctx.font = `600 13px ${FONT}`;
      const statW = statStr ? Math.min(140, ctx.measureText(statStr).width + 10) : 0;

      ctx.textAlign = 'left';
      ctx.fillStyle = pal.text;
      ctx.font = `600 15px ${FONT}`;
      ctx.fillText(fitText(ctx, it.title, colSpanW - 24 - statW), lx + 20, ly);

      if (statStr) {
        ctx.textAlign = 'right';
        ctx.fillStyle = pal.muted;
        ctx.font = `600 13px ${FONT}`;
        ctx.fillText(statStr, lx + colSpanW, ly);
      }
    });
  }

  // Brand footer
  ctx.textAlign = 'center';
  ctx.fillStyle = pal.muted;
  ctx.font = `600 20px ${FONT}`;
  ctx.fillText('tracked with InkHearth', W / 2, H - PAD + 4);

  return canvas;
}

export async function downloadMonthCalendarPng(calData, year, monthIndex, opts = {}) {
  const canvas = await renderMonthCalendarCanvas(calData, year, monthIndex, opts);
  const slug = (MONTHS[monthIndex] || 'month').toLowerCase();
  return new Promise((resolve) => {
    canvas.toBlob((blob) => {
      if (!blob) return resolve(false);
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `inkhearth-${year}-${slug}-calendar.png`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 5000);
      resolve(true);
    }, 'image/png');
  });
}

export async function copyMonthCalendarPng(calData, year, monthIndex, opts = {}) {
  if (!navigator.clipboard?.write || typeof ClipboardItem === 'undefined') return false;
  const canvas = await renderMonthCalendarCanvas(calData, year, monthIndex, opts);
  const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/png'));
  if (!blob) return false;
  await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
  return true;
}
