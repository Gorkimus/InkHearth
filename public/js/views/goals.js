// Dedicated Goals tab (#goals and #goals/YYYY): year-scoped volume goals with
// optional half-year / quarterly checkpoints, library series checklist goals,
// custom goals, Goals Achieved archive, and the InkHearth community counter.
import { api } from '../api.js';
import { registerRoute } from '../router.js';
import { progressRing } from '../../charts.js';
import { $, esc, fmtNum, fmtWords, toast, guard } from '../ui.js';

const METRICS = [
  { key: 'books', label: 'Books', step: 1, fmt: fmtNum, placeholder: 'e.g. 24' },
  { key: 'words', label: 'Words', step: 100000, fmt: fmtWords, placeholder: 'e.g. 2000000' },
  { key: 'pages', label: 'Pages', step: 100, fmt: fmtNum, placeholder: 'e.g. 8000' },
  { key: 'hours', label: 'Hours', step: 10, fmt: fmtNum, placeholder: 'e.g. 200' },
];
const METRIC_BY_KEY = Object.fromEntries(METRICS.map((m) => [m.key, m]));
const BREAKDOWN_LABELS = { none: 'Annual', half: 'Half-yearly', quarter: 'Quarterly' };

let showAchieved = false;
let seriesQuery = '';

function parseHashYear() {
  const m = /^#goals\/(\d{4})$/.exec(location.hash);
  return m ? Number(m[1]) : null;
}

async function goalsView() {
  const el = $('#view');
  showAchieved = false;
  const reqYear = parseHashYear();
  el.innerHTML = '<div class="muted">Loading goals…</div>';
  const data = await api(reqYear ? `/goals?year=${reqYear}` : '/goals');
  renderGoals(el, data);
}

function renderGoals(el, data) {
  const { year, current_year: curYear, years, goals, achieved, community_year: comm } = data;
  const volGoals = goals.filter((g) => g.kind === 'volume');
  const volByMetric = Object.fromEntries(volGoals.map((g) => [g.metric, g]));
  const checklistGoals = goals.filter((g) => g.kind === 'series' || g.kind === 'custom');
  const addedSeries = new Set(goals.filter((g) => g.kind === 'series').map((g) => (g.series_name || '').toLowerCase()));
  const isFuture = year > curYear;

  const commLine = comm && comm.books > 0
    ? `<div class="muted small">🏠 InkHearth in ${comm.year}: <strong>${fmtNum(comm.books)}</strong> book${comm.books === 1 ? '' : 's'} · ${fmtWords(comm.words)} words across ${comm.readers} reader${comm.readers === 1 ? '' : 's'}</div>`
    : `<div class="muted small">🏠 InkHearth in ${year}: no finishes logged yet${isFuture ? ' — get ready for a fresh start!' : ''}</div>`;

  el.innerHTML = `
    <div style="display:flex;justify-content:space-between;align-items:baseline;flex-wrap:wrap;gap:10px;margin-bottom:12px">
      <div>
        <h1 style="margin:0">Goals</h1>
        ${commLine}
      </div>
      <div style="display:flex;gap:6px;flex-wrap:wrap;align-items:center">
        ${years.map((y) => `
          <button class="btn ${!showAchieved && y === year ? '' : 'ghost'} g-year-btn" data-year="${y}" style="padding:4px 12px;font-size:13px">
            ${y}${y > curYear ? ' ✨' : ''}
          </button>`).join('')}
        <button class="btn ${showAchieved ? '' : 'ghost'}" id="g-achieved-tab" style="padding:4px 12px;font-size:13px">
          🏆 Achieved${achieved.length ? ` (${achieved.length})` : ''}
        </button>
      </div>
    </div>

    ${showAchieved ? achievedHTML(achieved) : `
      <div class="card" style="margin-bottom:14px">
        <div style="display:flex;justify-content:space-between;align-items:baseline;gap:10px;flex-wrap:wrap">
          <div class="k">${year} volume goals${isFuture ? ' · planning ahead' : ''}</div>
          <button class="btn ghost" id="g-vol-toggle" style="padding:2px 10px;font-size:12px">${volGoals.length ? 'Edit targets' : 'Set targets'}</button>
        </div>
        ${volGoals.length ? `
          <div class="goals-vol-list">
            ${volGoals.map((g) => volumeGoalCard(g, year, curYear)).join('')}
          </div>`
          : `<div class="muted small" style="margin:8px 0">No ${year} volume goals set yet — pick books, words, pages, or listening hours below, and optionally break them into halves or quarters.</div>`}
        <div id="g-vol-editor" class="${volGoals.length ? 'hidden' : ''}" style="margin-top:12px;padding-top:12px;border-top:1px solid var(--line)">
          <div class="goals-editor-grid">
            ${METRICS.map((m) => {
              const cur = volByMetric[m.key];
              const bd = cur?.breakdown || 'none';
              const incAll = !!cur?.include_all_formats;
              const checkLbl = m.key === 'pages' ? 'Include audiobooks' : m.key === 'hours' ? 'Include reading' : null;
              return `
                <div class="goals-editor-row" data-row-metric="${m.key}">
                  <label class="small" for="gv-${m.key}"><strong>${m.label}</strong></label>
                  <input id="gv-${m.key}" type="number" min="0" step="${m.step}" value="${cur?.target || ''}" placeholder="${m.placeholder}">
                  <select id="gb-${m.key}" aria-label="${m.label} breakdown">
                    <option value="none"${bd === 'none' ? ' selected' : ''}>Annual only</option>
                    <option value="half"${bd === 'half' ? ' selected' : ''}>Half-yearly (H1–H2)</option>
                    <option value="quarter"${bd === 'quarter' ? ' selected' : ''}>Quarterly (Q1–Q4)</option>
                  </select>
                  ${checkLbl ? `<label class="small muted goals-inc-lbl" title="Combine reading and audiobooks into this single goal (~34 pages/hr); disables the other metric"><input type="checkbox" id="gi-${m.key}" ${incAll ? 'checked' : ''}> ${checkLbl}</label>` : '<span></span>'}
                </div>`;
            }).join('')}
          </div>
          <div style="margin-top:10px;display:flex;align-items:center;gap:10px;flex-wrap:wrap">
            <button class="btn" id="g-vol-save">Save ${year} targets</button>
            <span class="muted small">Leave blank or 0 to clear. Checking "Include audiobooks" or "Include reading" combines both formats (~34 pp/hr) and disables the other metric.</span>
          </div>
        </div>
      </div>

      <div class="card">
        <div style="display:flex;justify-content:space-between;align-items:baseline;gap:10px;flex-wrap:wrap">
          <div class="k">${year} series &amp; checklist goals</div>
          ${data.series_finished_count > 0
            ? `<span class="pill">📚 ${data.series_finished_count} series finished in ${year}</span>`
            : ''}
        </div>
        ${checklistGoals.length ? `
          <div class="goals-checklist" style="margin-top:10px">
            ${checklistGoals.map((g) => checklistRowHTML(g, year)).join('')}
          </div>`
          : `<div class="muted small" style="margin:8px 0">Add a series from your library to finish in ${year}, or jot down custom reading resolutions.</div>`}

        <div class="grid-2" style="margin-top:14px;padding-top:12px;border-top:1px solid var(--line);gap:14px">
          <div>
            <div class="small" style="margin-bottom:2px"><strong>Add a series goal from your library</strong></div>
            <div class="muted small" style="margin-bottom:6px">Clicking a series verifies its book count with Hardcover.</div>
            <input id="g-series-search" type="search" value="${esc(seriesQuery)}" placeholder="Search your library's series…" style="width:100%;margin-bottom:8px">
            <div id="g-series-picker" class="goals-series-picker"></div>
          </div>
          <div>
            <div class="small" style="margin-bottom:6px"><strong>Add a custom checklist goal</strong></div>
            <div style="display:flex;gap:8px">
              <input id="g-custom-input" type="text" placeholder="e.g. Read 2 non-fiction books" style="flex:1">
              <button class="btn ghost" id="g-custom-add">Add</button>
            </div>
          </div>
        </div>
      </div>
    `}
  `;

  // Year switcher & Achieved tab
  el.querySelectorAll('.g-year-btn').forEach((btn) => btn.addEventListener('click', () => {
    showAchieved = false;
    const y = Number(btn.dataset.year);
    const nextHash = y === curYear ? '#goals' : `#goals/${y}`;
    if (location.hash !== nextHash) location.hash = nextHash;
    else goalsView();
  }));
  $('#g-achieved-tab', el)?.addEventListener('click', () => {
    showAchieved = !showAchieved;
    renderGoals(el, data);
  });

  if (showAchieved) return;

  // Volume editor toggle + mutual exclusion (Pages + audio <-> Hours + reading) + save
  $('#g-vol-toggle', el)?.addEventListener('click', () => {
    $('#g-vol-editor', el)?.classList.toggle('hidden');
  });
  const syncFormatExclusion = () => {
    const pInc = $('#gi-pages', el)?.checked;
    const hInc = $('#gi-hours', el)?.checked;
    const toggleRow = (metric, disabled) => {
      const row = el.querySelector(`[data-row-metric="${metric}"]`);
      if (!row) return;
      row.classList.toggle('is-disabled', disabled);
      for (const ctrl of row.querySelectorAll('input, select')) ctrl.disabled = disabled;
    };
    toggleRow('hours', !!pInc);
    toggleRow('pages', !!hInc);
  };
  $('#gi-pages', el)?.addEventListener('change', () => {
    if ($('#gi-pages', el).checked && $('#gi-hours', el)) $('#gi-hours', el).checked = false;
    syncFormatExclusion();
  });
  $('#gi-hours', el)?.addEventListener('change', () => {
    if ($('#gi-hours', el).checked && $('#gi-pages', el)) $('#gi-pages', el).checked = false;
    syncFormatExclusion();
  });
  syncFormatExclusion();

  $('#g-vol-save', el)?.addEventListener('click', guard(async () => {
    let latest = data;
    for (const m of METRICS) {
      const inp = $(`#gv-${m.key}`, el);
      const disabled = !!inp?.disabled;
      const target = disabled ? 0 : Math.round(Number(inp.value) || 0);
      const breakdown = $(`#gb-${m.key}`, el).value;
      const include_all_formats = disabled ? false : !!$(`#gi-${m.key}`, el)?.checked;
      const prev = volByMetric[m.key];
      if (!prev && target <= 0) continue;
      if (prev && prev.target === target && prev.breakdown === breakdown && !!prev.include_all_formats === include_all_formats) continue;
      latest = await api('/goals', {
        method: 'POST',
        body: { year, kind: 'volume', metric: m.key, target, breakdown, include_all_formats },
      });
    }
    toast(`${year} goals saved`);
    renderGoals(el, latest);
  }));

  // Checklist toggles, series target edits, & deletes
  el.querySelectorAll('.g-check').forEach((cb) => cb.addEventListener('change', guard(async () => {
    const updated = await api(`/goals/${cb.dataset.id}`, {
      method: 'PUT',
      body: { completed: cb.checked ? 1 : 0 },
    });
    renderGoals(el, updated);
  })));
  el.querySelectorAll('.g-series-target').forEach((inp) => {
    const saveTarget = guard(async () => {
      const val = inp.value.trim();
      const target = val === '' ? null : Math.round(Number(val) || 0);
      const updated = await api(`/goals/${inp.dataset.id}`, {
        method: 'PUT',
        body: { target },
      });
      toast(target ? `Series target set to ${target} books` : 'Series target reset to automatic');
      renderGoals(el, updated);
    });
    inp.addEventListener('change', saveTarget);
  });
  el.querySelectorAll('.g-del').forEach((btn) => btn.addEventListener('click', guard(async () => {
    const updated = await api(`/goals/${btn.dataset.id}`, { method: 'DELETE' });
    toast('Goal removed');
    renderGoals(el, updated);
  })));

  // Library series picker
  const paintSeriesPicker = () => {
    const box = $('#g-series-picker', el);
    if (!box) return;
    const q = seriesQuery.trim().toLowerCase();
    const avail = (data.library_series || [])
      .filter((s) => !addedSeries.has(s.series_name.toLowerCase()))
      .filter((s) => !q || s.series_name.toLowerCase().includes(q))
      .slice(0, 12);
    if (!avail.length) {
      box.innerHTML = `<div class="muted small">${(data.library_series || []).length
        ? 'No matching series left to add.'
        : 'No series on your shelf yet — add books with series info first.'}</div>`;
      return;
    }
    box.innerHTML = avail.map((s) => `
      <button type="button" class="btn ghost g-add-series" data-series="${esc(s.series_name)}" style="padding:3px 10px;font-size:12px">
        ＋ ${esc(s.series_name)} <span class="muted">(${s.finished}/${s.total})</span>
      </button>`).join('');
    box.querySelectorAll('.g-add-series').forEach((btn) => btn.addEventListener('click', guard(async () => {
      const updated = await api('/goals', {
        method: 'POST',
        body: { year, kind: 'series', series_name: btn.dataset.series },
      });
      toast(`Added "${btn.dataset.series}" to ${year} goals`);
      renderGoals(el, updated);
    })));
  };
  paintSeriesPicker();
  $('#g-series-search', el)?.addEventListener('input', (e) => {
    seriesQuery = e.target.value;
    paintSeriesPicker();
  });

  // Custom goal add
  const addCustom = guard(async () => {
    const input = $('#g-custom-input', el);
    const label = input.value.trim();
    if (!label) return;
    const updated = await api('/goals', {
      method: 'POST',
      body: { year, kind: 'custom', label },
    });
    toast('Goal added');
    renderGoals(el, updated);
  });
  $('#g-custom-add', el)?.addEventListener('click', addCustom);
  $('#g-custom-input', el)?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); addCustom(); }
  });
}

function volumeGoalCard(g, year, curYear) {
  const m = METRIC_BY_KEY[g.metric] || { label: g.metric, fmt: fmtNum };
  const hasPeriods = g.periods && g.periods.length > 0;
  return `
    <div class="goals-vol-item">
      <div style="display:flex;align-items:center;gap:14px;flex-wrap:wrap">
        ${progressRing(g.pct)}
        <div style="flex:1;min-width:160px">
          <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
            <strong>${m.label}${g.include_all_formats ? (g.metric === 'pages' ? ' + audio' : g.metric === 'hours' ? ' + reading' : '') : ''}</strong>
            <span class="pill">${BREAKDOWN_LABELS[g.breakdown] || 'Annual'}</span>
            ${g.met ? '<span class="pill goal-hit">✓ Hit!</span>' : ''}
          </div>
          <div class="muted small" style="margin-top:2px">
            ${m.fmt(g.done)} of ${m.fmt(g.target)} in ${year}
            ${hasPeriods && year === curYear ? ` · current ${g.active_period.label}: <strong>${m.fmt(g.active_period.done)} / ${m.fmt(g.active_period.target)}</strong>` : ''}
          </div>
        </div>
      </div>
      ${hasPeriods ? `
        <div class="goals-periods-grid">
          ${g.periods.map((p) => `
            <div class="goal-period-card${p.state === 'current' ? ' is-current' : ''}${p.met ? ' is-met' : ''}">
              <div style="display:flex;justify-content:space-between;align-items:baseline;font-size:12px">
                <strong>${p.label}</strong>
                <span>${p.met ? '✓ Hit' : `${p.pct}%`}</span>
              </div>
              <div class="hero-bar" style="margin:6px 0 4px;height:6px"><div style="width:${p.pct}%"></div></div>
              <div class="muted small">${m.fmt(p.done)} / ${m.fmt(p.target)}</div>
            </div>`).join('')}
        </div>` : ''}
    </div>`;
}

function checklistRowHTML(g, year) {
  const isSeries = g.kind === 'series';
  const title = isSeries
    ? `<a class="text-link" href="#search/series/${encodeURIComponent(g.series_name)}">${esc(g.series_name)}</a>`
    : esc(g.label);
  const srcHint = g.series_total_source === 'hardcover'
    ? 'Hardcover'
    : g.series_total_source === 'manual'
      ? 'custom'
      : 'on shelf';
  const meta = isSeries
    ? `<span class="muted small">${g.series_finished} of ${g.series_total || '?'} books (${srcHint})${g.series_finished_in_year ? ` · ${g.series_finished_in_year} in ${year}` : ''}${g.auto_completed ? ' · auto-completed' : ''}</span>`
    : '';
  const targetEdit = isSeries
    ? `<label class="muted small" style="display:inline-flex;align-items:center;gap:4px;white-space:nowrap" title="Override total books in this series (leave blank for automatic Hardcover/shelf count)">Books: <input type="number" min="0" max="500" class="g-series-target" data-id="${g.id}" value="${g.target || ''}" placeholder="${g.series_hc_total || g.series_shelf_total || ''}" style="width:54px;padding:2px 6px;font-size:12px"></label>`
    : '';
  return `
    <div class="goal-check-row${g.is_completed ? ' is-done' : ''}">
      <label style="display:flex;align-items:center;gap:8px;flex:1;min-width:0;cursor:pointer;flex-wrap:wrap">
        <input type="checkbox" class="g-check" data-id="${g.id}" ${g.is_completed ? 'checked' : ''} ${g.auto_completed && !g.completed ? 'title="Auto-checked because all books in this series are finished"' : ''}>
        <span class="goal-check-title">${isSeries ? '📚 ' : ''}${title}</span>
        ${meta}
      </label>
      ${targetEdit}
      <button type="button" class="btn ghost g-del" data-id="${g.id}" title="Remove goal" style="padding:1px 7px;font-size:12px">×</button>
    </div>`;
}

function achievedHTML(achieved) {
  if (!achieved.length) {
    return `<div class="card"><div class="k">Goals Achieved</div><div class="muted small" style="margin-top:8px">No completed goals yet — hit your first quarter checkpoint, annual target, or series goal and it'll land here.</div></div>`;
  }
  const byYear = new Map();
  for (const a of achieved) {
    if (!byYear.has(a.year)) byYear.set(a.year, []);
    byYear.get(a.year).push(a);
  }
  const icon = { volume: '🎯', checkpoint: '⚡', series: '📚', custom: '✅' };
  return [...byYear.entries()].map(([y, items]) => `
    <div class="card" style="margin-bottom:12px">
      <div class="k">🏆 ${y} · ${items.length} achieved</div>
      <div class="goals-achieved-grid" style="margin-top:10px">
        ${items.map((a) => `
          <div class="goal-trophy">
            <span class="goal-trophy-icon">${icon[a.kind] || '✓'}</span>
            <div>
              <div class="small"><strong>${esc(a.label)}</strong></div>
              <div class="muted small">${esc(a.detail)}</div>
            </div>
          </div>`).join('')}
      </div>
    </div>`).join('');
}

registerRoute('#goals', goalsView);
registerRoute('#goals/', goalsView);
