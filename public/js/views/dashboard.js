import { monthBars, hbars, heatmap } from '../../charts.js';
import { api } from '../api.js';
import { $, esc, fmtWords, fmtNum, toast, applyTheme, togetherRows, bindTogetherTbr, guard } from '../ui.js';
import { view, registerRoute } from '../router.js';
import { renderRecentCard, bindCheers } from '../chatter.js';
import { renderPickBanner } from '../polls.js';
import { heroHTML, bindHeroes, goalRingBlockHTML, goalsHTML, hydrateJourney, formatSplit } from './dashboard-widgets.js';
import { checkAndCelebrateMilestones, openMilestonesModal } from '../milestones.js';

// The Hearth (dashboard): headline cards are always on; every other section can be toggled
// per user (prefs.dashboard.sections, persisted on the account).

// Pace strip year selector — module-level so the picked year survives the
// dashboard's frequent full re-renders (same idea as the library's filters).
let paceYear = null;
// Selected quarter/half chip per goal metric on the Hearth (e.g. books -> 'Q2').
const goalSelectedPeriod = new Map();

const DASH_SECTIONS = [
  ['together', 'Reading together'],
  ['chatter', 'Chatter by the Fire'],
  ['pick', 'Hearth pick & polls'],
  ['goals', 'Goals & momentum'],
  ['journey', 'Series journey'],
  ['months', 'Pace — words per month'],
  ['pace', 'Pace — all-time trend'],
  ['formats', 'Format split'],
  ['genres', 'Genres'],
  ['authors', 'Authors'],
  ['tags', 'Tags'],
  ['moods', 'Moods'],
  ['tiers', 'Tier spread'],
  ['narrators', 'Narrators'],
  ['years', 'Years overview'],
];

async function dashboard() {
  // Local stats render immediately; series lookups (HC-paced, seconds when
  // caches are cold) hydrate their card afterwards so they never delay the page.
  const [s, prefs] = await Promise.all([api('/stats'), api('/account/prefs')]);
  // The dashboard is the first surface to fetch prefs on a fresh device —
  // picking up a style saved elsewhere here keeps both devices in agreement.
  if (prefs.theme) applyTheme(prefs.theme, prefs.theme_custom);
  const sections = { readingNow: true, months: true, formats: true, genres: true, authors: true,
    tiers: true, narrators: true, years: true, ...(prefs.dashboard?.sections || {}) };
  const progressUnit = prefs.progress_unit === 'pages' ? 'pages' : 'percent';
  const show = (key) => sections[key] !== false;

  if (s.all_time.books_read === 0 && !(s.reading_now || []).length && !(s.goals_v2 || []).length) {
    view.innerHTML = `
      <h1>Let's get your library started</h1>
      <div style="display:flex;flex-direction:column;gap:12px;max-width:760px">
        <div class="card" style="display:flex;gap:14px;align-items:flex-start">
          <div style="font-size:26px;line-height:1.2">📥</div>
          <div style="flex:1"><div style="font-weight:700;margin-bottom:4px">Import your history</div>
            <div class="muted small">Goodreads CSV, a Kobo e-reader, or an Audible export — matched
            against Hardcover, you confirm each book before it saves.</div>
            <a class="btn ghost" href="#memory" style="margin-top:8px;padding:4px 14px;font-size:13px">Open Memory lane</a></div>
        </div>
        <div class="card" style="display:flex;gap:14px;align-items:flex-start">
          <div style="font-size:26px;line-height:1.2">➕</div>
          <div style="flex:1"><div style="font-weight:700;margin-bottom:4px">Or log a book right now</div>
            <div class="muted small">Search a title, drop it in a tier, done — imports can come later.</div>
            <a class="btn ghost" href="#add" style="margin-top:8px;padding:4px 14px;font-size:13px">Log a book</a></div>
        </div>
        <div class="card" style="display:flex;gap:14px;align-items:flex-start">
          <div style="font-size:26px;line-height:1.2">⭐</div>
          <div style="flex:1"><div style="font-weight:700;margin-bottom:4px">Rate what you've read</div>
            <div class="muted small">Drag books into S–D tiers — series get their own average tier.</div>
            <a class="btn ghost" href="#board" style="margin-top:8px;padding:4px 14px;font-size:13px">Open the Tier board</a></div>
        </div>
      </div>
      <p class="muted small" style="margin-top:14px">Want the full walkthrough? It's on the
      <a href="#welcome">welcome page</a>.</p>`;
    return;
  }
  const now = new Date();
  const y = now.getFullYear();
  const nowMonth = now.getMonth() + 1;
  const nowDay = now.getDate();
  const wrappedYear = nowMonth === 12 ? y : (nowMonth === 1 && nowDay <= 15 ? y - 1 : null);
  const wrappedYearRow = wrappedYear ? (s.years || []).find((yy) => String(yy.year) === String(wrappedYear)) : null;
  const wrappedBooks = wrappedYear === y ? (s.this_year?.books_read || 0) : (wrappedYearRow?.books || 0);
  const wrappedWords = wrappedYear === y ? (s.this_year?.words || 0) : (wrappedYearRow?.words || 0);
  let wrappedDismissed = false;
  try { wrappedDismissed = wrappedYear ? localStorage.getItem(`bt_wrapped_dismissed_${wrappedYear}`) === '1' : true; } catch {}
  const showWrappedBanner = Boolean(wrappedYear && wrappedBooks > 0 && !wrappedDismissed);
  const t = s.this_year, a = s.all_time;
  const approx = a.any_estimated ? '≈' : '';
  const sel = (id, options, current) =>
    `<select id="${id}">${options.map(([v, label]) =>
      `<option value="${v}" ${String(current) === v ? 'selected' : ''}>${label}</option>`).join('')}</select>`;

  const sectionHTML = {
    together: `<div class="card" id="together-card"><div class="k">Reading together</div><div class="muted small">Loading…</div></div>`,
    chatter: `<div class="card" id="chatter-card"><div class="k">Chatter by the Fire</div><div class="muted small">Loading…</div></div>`,
    goals: goalsHTML(s, y, goalSelectedPeriod),
    months: `<div class="card"><div class="k">Words read per month</div>${monthBars(s.months)}</div>`,
    pace: `<div class="card"><div class="k">Words per year</div>
      ${s.years.length ? monthBars(s.years.map((yy) => ({ label: yy.year, full: yy.year, words: yy.words, books: yy.books }))) : '<div class="muted small">No dated books yet.</div>'}
      ${s.months_all?.length ? `<div style="margin:18px 0 0;display:flex;justify-content:space-between;align-items:center;gap:8px">
      <div class="k" style="margin:0">Every month of <span id="pace-year"></span></div>
      <span style="display:inline-flex;gap:4px">
        <button type="button" class="btn ghost" id="pace-prev" aria-label="Previous year" style="padding:0 10px">‹</button>
        <button type="button" class="btn ghost" id="pace-next" aria-label="Next year" style="padding:0 10px">›</button>
      </span></div>
      <div id="pace-strip"></div>` : ''}
      ${s.days?.length ? `<div class="k" style="margin:18px 0 0">Every day this year</div>${heatmap(s.days)}` : ''}</div>`,
    formats: `<div class="card"><div class="k">Format split <span class="muted small">(words)</span></div>${formatSplit(s.formats)}</div>`,
    genres: `<div class="card"><div class="k">Genres <span class="muted small">(books finished)</span></div>${hbars(s.genres.slice(0, 8).map((g) => ({ label: g.genre, value: g.books })), { valueFmt: fmtNum })}</div>`,
    authors: `<div class="card"><div class="k">Author leaderboard</div>${hbars(s.authors.map((a2) => ({ label: a2.author, value: a2.words })), { valueFmt: fmtWords })}</div>`,
    tags: `<div class="card"><div class="k">Tags <span class="muted small">(words)</span></div>${(s.tags || []).length
      ? hbars(s.tags.map((x) => ({ label: x.tag, value: x.words })), { valueFmt: fmtWords })
      : '<div class="muted small">Tag books from their detail panels and this fills in.</div>'}</div>`,
    moods: `<div class="card"><div class="k">Moods <span class="muted small">(words)</span></div>${(s.moods || []).length
      ? hbars(s.moods.map((x) => ({ label: x.mood, value: x.words })), { valueFmt: fmtWords })
      : '<div class="muted small">Moods import from Hardcover — re-pull books missing them.</div>'}</div>`,
    tiers: `<div class="card"><div class="k">Tier spread <span class="muted small">(all time)</span></div>
      <div style="display:flex;gap:14px;flex-wrap:wrap;margin-top:6px">
        ${['S', 'A', 'B', 'C', 'D'].map((t2) => `<span class="badge tier-${t2}" style="font-size:15px;padding:6px 12px" title="${t2}: ${s.tiers?.[t2] || 0}">${t2} · ${s.tiers?.[t2] || 0}</span>`).join('')}
      </div></div>`,
    narrators: `<div class="card"><div class="k">Narrators <span class="muted small">(books · narration tier)</span></div>
      ${s.narrators?.length ? hbars(s.narrators.slice(0, 8).map((n) => ({ label: `${n.name} · ${n.avg_tier || '—'}`, value: n.books })), { valueFmt: fmtNum }) : '<div class="muted small">No narrated audiobooks yet.</div>'}</div>`,
    years: `<div class="card"><div class="k">Years</div>
      ${s.years.length ? `<table class="lib-table static">
        <thead><tr><th>Year</th><th>Books</th><th>Words</th></tr></thead>
        <tbody>${[...s.years].reverse().slice(0, 8).map((yy) => `
          <tr><td><a href="#review/${yy.year}">${yy.year}</a></td>
            <td>${yy.books}</td><td>${fmtWords(yy.words)}</td></tr>`).join('')}</tbody>
      </table>` : '<div class="muted small">No years yet.</div>'}</div>`,
  };

  view.innerHTML = `
    <div class="toolbar" style="justify-content:space-between;margin-bottom:0">
      <div id="streak-strip" class="muted small"></div>
      <div style="display:flex;gap:12px;align-items:center">
        <a class="muted small" href="#review/${y}">${y} in review →</a>
        <a class="muted small" href="#review/${y}/story">▶ story</a>
        <button class="btn ghost" id="dash-gear" style="padding:4px 12px;font-size:13px">⚙ Customize</button>
      </div>
    </div>
    ${showWrappedBanner ? `
    <div class="card wrapped-banner" id="wrapped-banner">
      <div class="wrapped-banner-copy">
        <div class="wrapped-banner-title">✨ Your ${wrappedYear} Wrapped is ready</div>
        <div class="muted small">${wrappedBooks} book${wrappedBooks === 1 ? '' : 's'} · ${approx}${fmtWords(wrappedWords)} words — relive your year, meet your reader archetype, and export a shareable card.</div>
      </div>
      <div class="wrapped-banner-actions">
        <a class="btn" href="#review/${wrappedYear}/story">▶ Play Story</a>
        <a class="btn ghost" href="#review/${wrappedYear}">Breakdown</a>
        <button type="button" class="btn ghost" id="wrapped-dismiss" aria-label="Dismiss Wrapped banner" style="padding:4px 10px">✕</button>
      </div>
    </div>` : ''}
    ${s.reading_now.length ? heroHTML(s.reading_now, progressUnit) : ''}
    ${show('pick') ? '<div id="pick-banner" class="hidden"></div>' : ''}
    <div class="card hidden" id="dash-customize">
      <div class="k">Show sections</div>
      ${DASH_SECTIONS.map(([key, label]) => `
        <label style="display:block;margin:4px 0">
          <input type="checkbox" data-sec="${key}" ${show(key) ? 'checked' : ''}> ${esc(label)}
        </label>`).join('')}
    </div>
    <div class="headline-cards">
      <div class="card big"><div class="k">Books read · ${y}</div><div class="v">${t.books_read}</div><div class="sub">all time: ${a.books_read}</div></div>
      <div class="card big"><div class="k">Words read · ${y}</div><div class="v">${approx}${fmtWords(t.words)}</div><div class="sub">all time: ${approx}${fmtWords(a.words)}${a.any_estimated ? ` <span title="Words are estimated: pages × 275 for reads, audio minutes × 9,300 words/hour at 1× listening speed.">(est.)</span>` : ''}${a.any_unknown ? ` · <span title="Edit the book to add pages or runtime">some books lack length data</span>` : ''}</div></div>
      <div class="card"><div class="k">Pages read · ${y}</div><div class="v">${fmtNum(t.pages)}</div><div class="sub">all time: ${fmtNum(a.pages)}</div></div>
      <div class="card"><div class="k">Hours listened · ${y}</div><div class="v">${fmtNum(t.hours)}</div><div class="sub">all time: ${fmtNum(a.hours)}</div></div>
    </div>
    ${show('goals') ? sectionHTML.goals : ''}
    ${(show('together') || show('chatter')) ? `<div class="grid-2">${show('together') ? sectionHTML.together : ''}${show('chatter') ? sectionHTML.chatter : ''}</div>` : ''}
    ${show('journey') ? `<div class="card" id="journey-card"><div class="k">Series journey</div><div class="muted small">Loading…</div></div>` : ''}
    ${(show('months') || show('formats')) ? `<div class="grid-2">${show('months') ? sectionHTML.months : ''}${show('formats') ? sectionHTML.formats : ''}</div>` : ''}
    ${show('pace') ? sectionHTML.pace : ''}
    ${(show('genres') || show('authors')) ? `<div class="grid-2">${show('genres') ? sectionHTML.genres : ''}${show('authors') ? sectionHTML.authors : ''}</div>` : ''}
    ${(show('tags') || show('moods')) ? `<div class="grid-2">${show('tags') ? sectionHTML.tags : ''}${show('moods') ? sectionHTML.moods : ''}</div>` : ''}
    ${(show('tiers') || show('narrators')) ? `<div class="grid-2">${show('tiers') ? sectionHTML.tiers : ''}${show('narrators') ? sectionHTML.narrators : ''}</div>` : ''}
    ${show('years') ? sectionHTML.years : ''}`;

  $('#dash-gear').addEventListener('click', () => $('#dash-customize').classList.toggle('hidden'));
  $('#wrapped-dismiss')?.addEventListener('click', () => {
    try { localStorage.setItem(`bt_wrapped_dismissed_${wrappedYear}`, '1'); } catch {}
    $('#wrapped-banner')?.remove();
  });
  bindHeroes(s.reading_now, progressUnit, dashboard);
  $('#goal-edit-toggle')?.addEventListener('click', () => $('#goal-edit').classList.toggle('hidden'));
  const syncDashFormatExclusion = () => {
    const pInc = $('#gi-dash-pages')?.checked;
    const hInc = $('#gi-dash-hours')?.checked;
    const toggleRow = (metric, disabled) => {
      const row = view.querySelector(`[data-dash-metric="${metric}"]`);
      if (!row) return;
      row.classList.toggle('is-disabled', disabled);
      for (const ctrl of row.querySelectorAll('input, select')) ctrl.disabled = disabled;
    };
    toggleRow('hours', !!pInc);
    toggleRow('pages', !!hInc);
  };
  $('#gi-dash-pages')?.addEventListener('change', () => {
    if ($('#gi-dash-pages').checked && $('#gi-dash-hours')) $('#gi-dash-hours').checked = false;
    syncDashFormatExclusion();
  });
  $('#gi-dash-hours')?.addEventListener('change', () => {
    if ($('#gi-dash-hours').checked && $('#gi-dash-pages')) $('#gi-dash-pages').checked = false;
    syncDashFormatExclusion();
  });
  syncDashFormatExclusion();

  $('#goal-save')?.addEventListener('click', guard(async () => {
    const curYear = Number(y);
    for (const metric of ['books', 'words', 'pages', 'hours']) {
      const inp = $(`#g-${metric}`);
      const disabled = !!inp?.disabled;
      const target = disabled ? 0 : Math.round(Number(inp?.value) || 0);
      const breakdown = $(`#gb-${metric}`)?.value || 'none';
      const include_all_formats = disabled ? false : !!$(`#gi-dash-${metric}`)?.checked;
      const prev = (s.goals_v2 || []).find((g) => g.kind === 'volume' && g.metric === metric);
      if (!prev && target <= 0) continue;
      if (prev && prev.target === target && prev.breakdown === breakdown && !!prev.include_all_formats === include_all_formats) continue;
      await api('/goals', { method: 'POST', body: { year: curYear, kind: 'volume', metric, target, breakdown, include_all_formats } });
    }
    toast('Goals saved');
    dashboard();
  }));
  view.querySelectorAll('.dash-goal-check').forEach((cb) => cb.addEventListener('change', guard(async () => {
    await api(`/goals/${cb.dataset.id}`, { method: 'PUT', body: { completed: cb.checked ? 1 : 0 } });
    dashboard();
  })));
  const bindGoalChips = (root) => {
    root.querySelectorAll('.goal-chip-btn').forEach((btn) => btn.addEventListener('click', () => {
      const metric = btn.dataset.metric;
      const g = (s.goals_v2 || []).find((x) => x.kind === 'volume' && x.metric === metric);
      if (!g) return;
      goalSelectedPeriod.set(metric, btn.dataset.period);
      const card = btn.closest('.goal-wrap');
      if (!card) return;
      const tmp = document.createElement('div');
      tmp.innerHTML = goalRingBlockHTML(g, y, goalSelectedPeriod);
      const fresh = tmp.firstElementChild;
      card.replaceWith(fresh);
      bindGoalChips(fresh);
    }));
  };
  bindGoalChips(view);
  hydrateJourney();
  hydrateStreak();
  // Pace month strip: the selected year, all 12 bars, no scrollbar. Months
  // missing from months_all (before the first entry, or ahead of now) render
  // as zero bars; ‹ › walk the years between the first entry and today.
  if (s.months_all?.length) {
    const years = [...new Set(s.months_all.map((m) => m.key.slice(0, 4)))].sort();
    const nowYear = String(new Date().getFullYear());
    if (!paceYear || paceYear < years[0] || paceYear > nowYear) paceYear = years[years.length - 1];
    const monthName = (i) => new Date(Number(paceYear), i, 1).toLocaleString('en', { month: 'short' });
    const renderStrip = () => {
      const months = Array.from({ length: 12 }, (_, i) => {
        const key = `${paceYear}-${String(i + 1).padStart(2, '0')}`;
        return s.months_all.find((m) => m.key === key)
          || { key, label: monthName(i), full: `${monthName(i)} ${paceYear}`, words: 0, books: 0 };
      });
      $('#pace-year').textContent = paceYear;
      $('#pace-strip').innerHTML = monthBars(months);
      $('#pace-prev').disabled = paceYear <= years[0];
      $('#pace-next').disabled = paceYear >= nowYear;
    };
    renderStrip();
    $('#pace-prev').addEventListener('click', () => { paceYear = String(Number(paceYear) - 1); renderStrip(); });
    $('#pace-next').addEventListener('click', () => { paceYear = String(Number(paceYear) + 1); renderStrip(); });
  }
  hydrateTogether();
  hydrateChatter();
  hydratePickBanner();
  $('#open-milestones')?.addEventListener('click', () => openMilestonesModal(s, prefs));
  const streakStrip = $('#streak-strip');
  if (streakStrip) {
    streakStrip.style.cursor = 'pointer';
    streakStrip.title = 'View your reading milestones & streak badges';
    streakStrip.addEventListener('click', () => openMilestonesModal(s, prefs));
  }
  checkAndCelebrateMilestones(s, prefs);
  $('#dash-customize').querySelectorAll('input[data-sec]').forEach((cb) =>
    cb.addEventListener('change', async () => {
      const patch = { sections: {} };
      for (const def of $('#dash-customize').querySelectorAll('input[data-sec]')) {
        patch.sections[def.dataset.sec] = def.checked;
      }
      await api('/account/prefs', { method: 'PUT', body: { dashboard: patch } });
      dashboard();
    }));
}

// Reading streak: consecutive days with any logged progress (entries or the
// ±% buttons). Hydrated like the journey card so it never delays the page.
async function hydrateStreak() {
  const slot = $('#streak-strip');
  if (!slot) return;
  let st = null;
  try { st = await api('/streaks'); } catch { /* stays empty */ }
  if (!slot.isConnected) return; // view changed while we were waiting
  slot.innerHTML = !st || (!st.current && !st.best)
    ? '<span class="muted small">🔥 Log progress today to start a streak.</span>'
    : `<b>🔥 ${st.current}-day streak</b><span class="muted small"> · best ${st.best}</span>`;
}

// Reading together: circle members' in-progress books, hydrated after paint
// (like the journey card) so the dashboard's own stats never wait on it.
async function hydrateTogether() {
  const slot = $('#together-card');
  if (!slot) return;
  let readers = [];
  try { readers = (await api('/members/reading-now')).readers || []; } catch { /* stays empty */ }
  if (!slot.isConnected) return; // view changed while we were waiting
  slot.innerHTML = `<div class="k">Reading together</div>${togetherRows(readers,
    '<div class="muted small">Star friends with ☆ on the <a href="#members">Members</a> page — the books they\'re mid-way through show up here.</div>')}`;
  bindTogetherTbr(slot);
  bindCheers(slot);
}

// Household chatter: the newest comments across everyone's threads, hydrated
// after paint like the together card (renderRecentCard owns its own
// view-changed and error states).
async function hydrateChatter() {
  const slot = $('#chatter-card');
  if (!slot) return;
  await renderRecentCard(slot);
}

// Hearth pick & polls banner: the club's current read plus any live poll,
// hydrated after paint (renderPickBanner owns its own view-changed state and
// hides the slot entirely when there's neither).
async function hydratePickBanner() {
  const slot = $('#pick-banner');
  if (!slot) return;
  await renderPickBanner(slot);
}

registerRoute('#dashboard', dashboard);
