// Hearth dashboard widgets: Now-Reading hero (live progress/pages/pause/finish),
// Goals & momentum card, Series Journey hydrator, and Format Split.
import { progressRing } from '../../charts.js';
import { api } from '../api.js';
import { $, esc, fmtWords, fmtNum, toast, today } from '../ui.js';
import { view } from '../router.js';
import { openModal, closeModal, bookModal, openRating } from '../book-modal.js';
import { checkAndCelebrateMilestones } from '../milestones.js';
import { openReadingNowShareModal } from '../reading-now-card.js';

const leftLabel = (r) => r.est_hours_left
  ? `≈ ${r.est_hours_left} hrs left`
  : r.est_pages_left ? `${r.current_page != null ? '' : '≈ '}${r.est_pages_left} pages left` : '';

const usePageMode = (r, unit) => unit === 'pages' && r.format === 'read' && r.page_count > 1;

export function heroHTML(rows, progressUnit = 'percent') {
  return `<div class="hero-stack">
    <div style="display:flex;justify-content:flex-end;margin-bottom:-6px">
      <button type="button" class="btn ghost" id="hero-share-story" style="padding:3px 10px;font-size:12px"
        title="Export a 9:16 Instagram Story card of what you're currently reading">📤 Share Story</button>
    </div>
    ${rows.map((r) => {
    const pagesMode = usePageMode(r, progressUnit);
    const shownPage = pagesMode
      ? (r.current_page ?? (r.percent ? Math.round((r.percent / 100) * r.page_count) : 0))
      : null;
    const metaText = pagesMode
      ? (shownPage > 0
        ? `${r.current_page != null ? '' : '≈ '}${shownPage} / ${r.page_count} pages (${r.percent || 0}%)${leftLabel(r) ? ' · ' + leftLabel(r) : ''}`
        : `0 / ${r.page_count} pages · ${r.page_count} pages left`)
      : `${r.percent ? `${r.percent}% through` : 'Just started'}${leftLabel(r) ? ' · ' + leftLabel(r) : ''}${progressUnit === 'pages' && r.format === 'read' && !r.page_count ? ' · add page count in details to track by page' : ''}`;
    return `
    <div class="card reading-hero" data-ev="${r.event_id}" data-book="${r.book_id}">
      ${r.cover_url ? `<img class="hero-cover" src="${esc(r.cover_url)}" alt="" referrerpolicy="no-referrer">` : ''}
      <div class="hero-main">
        <div class="k">In progress · ${r.format === 'listened' ? '🎧 listening' : '📖 reading'}${r.on_pause ? ' · ⏸ paused' : ''}</div>
        <div class="t" style="font-size:17px;font-weight:650">${esc(r.title)}</div>
        <div class="muted small">${r.author ? `<a class="text-link" href="#search/author/${encodeURIComponent(r.author)}">${esc(r.author)}</a>` : ''}</div>
        <div class="hero-bar"><div style="width:${r.percent || 0}%"></div></div>
        <div class="muted small hero-meta">${metaText}</div>
        <div class="hero-actions">
          ${pagesMode ? `
          <span class="hero-page-wrap">
            <input type="number" class="hero-page-in" min="1" max="${r.page_count}" value="${shownPage || ''}" placeholder="Page" aria-label="Current page">
            <span class="muted small">/ ${r.page_count}</span>
            <button class="btn ghost" data-act="set-page">Save</button>
          </span>` : `
          <button class="btn ghost" data-act="minus">-10%</button>
          <button class="btn ghost" data-act="minus1">-1%</button>
          <button class="btn ghost" data-act="plus1">+1%</button>
          <button class="btn ghost" data-act="plus">+10%</button>`}
          <button class="btn ghost" data-act="finish">✅ Finish</button>
          <button class="btn ghost" data-act="dnf">🚫 DNF</button>
          <button class="btn ghost" data-act="pause">${r.on_pause ? '▶ Resume' : '⏸ Pause'}</button>
        </div>
        <div class="muted small hero-msg" style="min-height:16px"></div>
      </div>
    </div>`;
  }).join('')}</div>`;
}

export function bindHeroes(rows, progressUnit = 'percent', onReload = null) {
  view.querySelector('#hero-share-story')?.addEventListener('click', () => openReadingNowShareModal(rows));
  const cards = view.querySelectorAll('.reading-hero');
  rows.forEach((r, i) => {
    const card = cards[i];
    if (!card) return;
    card.addEventListener('click', (e) => {
      if (e.target.closest('button, a, input')) return;
      bookModal(+card.dataset.book);
    });
    const msg = card.querySelector('.hero-msg');
    const act = (btn, fn) => {
      if (btn.disabled) return;
      btn.disabled = true;
      fn().catch((err) => { msg.textContent = err.message; }).finally(() => { btn.disabled = false; });
    };
    if (usePageMode(r, progressUnit)) {
      const inp = card.querySelector('.hero-page-in');
      const saveBtn = card.querySelector('[data-act="set-page"]');
      const submitPage = () => act(saveBtn, async () => {
        msg.textContent = '';
        const page = Number(inp.value);
        if (!Number.isInteger(page) || page < 1) {
          msg.textContent = 'Enter a page number (1 or higher)';
          return;
        }
        if (page >= r.page_count) {
          msg.textContent = `You're at the last page (${r.page_count}) — tap ✅ Finish!`;
          return;
        }
        await api(`/events/${r.event_id}/progress`, { method: 'POST', body: { page } });
        refreshHero(r.event_id, 'set-page', progressUnit, onReload);
      });
      saveBtn.addEventListener('click', submitPage);
      inp.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); submitPage(); } });
    } else {
      card.querySelector('[data-act="minus"]').addEventListener('click', (e) => act(e.target, async () => {
        await api(`/events/${r.event_id}/progress`, { method: 'POST', body: { percent: Math.max(1, (r.percent || 0) - 10) } });
        refreshHero(r.event_id, 'minus', progressUnit, onReload);
      }));
      card.querySelector('[data-act="minus1"]').addEventListener('click', (e) => act(e.target, async () => {
        await api(`/events/${r.event_id}/progress`, { method: 'POST', body: { percent: Math.max(1, (r.percent || 0) - 1) } });
        refreshHero(r.event_id, 'minus1', progressUnit, onReload);
      }));
      card.querySelector('[data-act="plus1"]').addEventListener('click', (e) => act(e.target, async () => {
        await api(`/events/${r.event_id}/progress`, { method: 'POST', body: { percent: Math.min(99, (r.percent || 0) + 1) } });
        refreshHero(r.event_id, 'plus1', progressUnit, onReload);
      }));
      card.querySelector('[data-act="plus"]').addEventListener('click', (e) => act(e.target, async () => {
        await api(`/events/${r.event_id}/progress`, { method: 'POST', body: { percent: Math.min(90, (r.percent || 0) + 10) } });
        refreshHero(r.event_id, 'plus', progressUnit, onReload);
      }));
    }
    card.querySelector('[data-act="finish"]').addEventListener('click', (e) => act(e.target, async () => {
      const res = await api(`/books/${r.book_id}/quick-status`, { method: 'POST', body: { status: 'read' } });
      openModal(`
        <h2 style="margin:0 0 4px">🎉 “${esc(r.title)}” finished</h2>
        <p class="muted" style="margin:0">Logged ${today()} — got a minute to tier it?</p>
        <div style="margin-top:16px;display:flex;gap:8px;justify-content:flex-end">
          <button class="btn" id="fin-rate">⭐ Rate it</button>
          <button class="btn ghost" id="fin-later">Later</button>
        </div>`, 'prompt');
      $('#fin-rate').addEventListener('click', () => { closeModal(); openRating(r.book_id, res.touched_event ?? res.events?.[0]?.id); });
      $('#fin-later').addEventListener('click', closeModal);
      onReload?.();
    }));
    card.querySelector('[data-act="dnf"]').addEventListener('click', (e) => act(e.target, async () => {
      await api(`/books/${r.book_id}/quick-status`, { method: 'POST', body: { status: 'dnf', dnf_percent: r.percent || 50 } });
      toast('Marked as DNF');
      onReload?.();
    }));
    card.querySelector('[data-act="pause"]').addEventListener('click', (e) => act(e.target, async () => {
      await api(`/books/${r.book_id}`, { method: 'PUT', body: { on_pause: r.on_pause ? 0 : 1 } });
      refreshHero(r.event_id, 'pause', progressUnit, onReload);
    }));
  });
}

async function refreshHero(srcEv, srcAct, progressUnit = 'percent', onReload = null) {
  const s = await api('/stats');
  const old = view.querySelector('.hero-stack');
  if (!old) return;
  if (s.reading_now.length) {
    old.outerHTML = heroHTML(s.reading_now, progressUnit);
    bindHeroes(s.reading_now, progressUnit, onReload);
  } else {
    old.remove();
  }
  const btn = view.querySelector(`.reading-hero[data-ev="${srcEv}"] [data-act="${srcAct}"]`);
  btn?.focus();
  checkAndCelebrateMilestones(s);
}

const GOAL_DEFS = {
  books: ['Books', fmtNum, 1],
  words: ['Words', fmtWords, 100000],
  pages: ['Pages', fmtNum, 100],
  hours: ['Hours', fmtNum, 10],
};

export function goalRingBlockHTML(g, year, selectedPeriodMap) {
  const [label, fmt] = GOAL_DEFS[g.metric] || [g.metric, fmtNum];
  const hasPeriods = g.periods && g.periods.length > 0;
  const pickedLabel = hasPeriods ? selectedPeriodMap?.get(g.metric) : null;
  const picked = pickedLabel ? g.periods.find((p) => p.label === pickedLabel) : null;
  const ap = picked || g.active_period || { label: String(year), done: g.done, target: g.target, pct: g.pct, met: g.met };
  const isSubPeriod = hasPeriods && ap.label !== String(year);
  const fullLabel = g.include_all_formats
    ? (g.metric === 'pages' ? `${label} + audio` : g.metric === 'hours' ? `${label} + reading` : label)
    : label;
  const title = isSubPeriod ? `${ap.label} ${fullLabel}` : fullLabel;
  const chips = hasPeriods
    ? `<div class="goal-chips">${g.periods.map((p) => {
      const isSelected = p.label === ap.label;
      return `<button type="button" class="goal-chip goal-chip-btn${isSelected ? ' is-selected' : ''}${p.state === 'current' ? ' is-current' : ''}${p.met ? ' is-met' : ''}" data-metric="${g.metric}" data-period="${p.label}" title="${p.label}: ${fmt(p.done)} of ${fmt(p.target)} (${p.pct}%)">${p.met ? '✓ ' : ''}${p.label}</button>`;
    }).join('')}</div>`
    : '';
  const yrBar = isSubPeriod
    ? `<div class="goal-yr-wrap" title="${year} total: ${fmt(g.done)} of ${fmt(g.target)} (${g.pct}%)">
        <div class="goal-yr-bar"><div style="width:${g.pct}%"></div></div>
        <span class="muted goal-yr-lbl">${fmt(g.done)}/${fmt(g.target)} yr (${g.pct}%)</span>
      </div>`
    : '';
  return `<div class="goal-wrap">
    <div class="goal">
      ${progressRing(ap.pct)}
      <div class="small">
        <strong>${title}</strong>${ap.met ? ' <span class="muted">✓</span>' : ''}<br>
        <span class="muted">${fmt(ap.done)} of ${fmt(ap.target)}</span>
        ${chips}
      </div>
    </div>
    ${yrBar}
  </div>`;
}

export function goalsHTML(s, year, selectedPeriodMap) {
  const list = s.goals_v2 || [];
  const volGoals = list.filter((g) => g.kind === 'volume');
  const volByMetric = Object.fromEntries(volGoals.map((g) => [g.metric, g]));
  const checklist = list.filter((g) => g.kind === 'series' || g.kind === 'custom');
  const mo = s.momentum || {};
  let momentumLine = '';
  if (mo.trailing_avg > 0) {
    const diff = Math.round(((mo.this_month - mo.trailing_avg) / mo.trailing_avg) * 100);
    const arrow = diff > 5 ? '↑' : diff < -5 ? '↓' : '→';
    momentumLine = `<div class="muted small" style="margin-top:8px">${arrow}
      This month: ${fmtWords(mo.this_month)} words · ${diff >= 0 ? '+' : ''}${diff}% vs your 3-month pace</div>`;
  }
  const streak = s.streaks || {};
  const streakLine = `<div class="muted small" style="margin-top:8px;display:flex;align-items:center;gap:8px;flex-wrap:wrap">
    ${streak.current > 0
      ? `<span>🔥 <strong>${streak.current}-day streak</strong>${streak.longest > streak.current ? ` · best ${streak.longest}` : streak.longest ? ` · your best` : ''}</span>`
      : '<span>🔥 Log progress today to start a streak</span>'}
    <button type="button" class="btn ghost" id="open-milestones" style="padding:2px 9px;font-size:11.5px">🏆 Milestones</button>
  </div>`;
  const comm = s.community_year;
  const commLine = comm && comm.books > 0
    ? `<div class="muted small" style="margin-top:6px">🏠 InkHearth ${comm.year}: <strong>${fmtNum(comm.books)}</strong> book${comm.books === 1 ? '' : 's'} · ${fmtWords(comm.words)} words across ${comm.readers} reader${comm.readers === 1 ? '' : 's'}</div>`
    : '';

  const nextYear = Number(year) + 1;
  const hasAny = volGoals.length > 0 || checklist.length > 0;
  const ringHTML = (g) => goalRingBlockHTML(g, year, selectedPeriodMap);

  const checklistHTML = checklist.length ? `
    <div class="goals-checklist">
      ${checklist.slice(0, 6).map((g) => {
        const isSeries = g.kind === 'series';
        const txt = isSeries
          ? `${esc(g.series_name)}${g.series_total ? ` <span class="muted">(${g.series_finished}/${g.series_total})</span>` : ''}`
          : esc(g.label);
        return `<label class="goal-check-row${g.is_completed ? ' is-done' : ''}" style="cursor:pointer;padding:4px 8px">
          <input type="checkbox" class="dash-goal-check" data-id="${g.id}" ${g.is_completed ? 'checked' : ''}>
          <span class="small goal-check-title">${isSeries ? '📚 ' : ''}${txt}</span>
        </label>`;
      }).join('')}
      ${checklist.length > 6 ? `<a class="muted small" href="#goals">+${checklist.length - 6} more in Goals →</a>` : ''}
    </div>` : '';

  return `<div class="card">
    <div style="display:flex;justify-content:space-between;align-items:baseline;gap:10px;flex-wrap:wrap">
      <div class="k">${year} goals</div>
      <div style="display:flex;gap:8px;align-items:center">
        <a class="muted small" href="#goals/${nextYear}">${s.has_next_year_goals ? `${nextYear} goals →` : `Plan ${nextYear} →`}</a>
        <a class="muted small" href="#goals">All goals →</a>
        <button class="btn ghost" id="goal-edit-toggle" style="padding:2px 10px;font-size:12px">${hasAny ? 'Edit' : '🎯 Set a goal'}</button>
      </div>
    </div>
    ${hasAny ? `
      <div class="goal-card-body${volGoals.length && checklist.length ? '' : ' single-col'}">
        ${volGoals.length ? `<div class="goal-row" style="margin-top:0">${volGoals.map(ringHTML).join('')}</div>` : ''}
        ${checklistHTML}
      </div>`
      : `<div class="muted small" style="margin:8px 0 2px">Pick a ${year} target — books, words, pages or listening hours — or add a series checklist in <a class="text-link" href="#goals">Goals</a>.</div>`}
    ${streakLine}
    ${momentumLine}
    ${commLine}
    <div class="${hasAny ? 'hidden' : ''}" id="goal-edit" style="margin-top:10px;padding-top:10px;border-top:1px solid var(--line)">
      <div class="goals-editor-grid">
        ${Object.entries(GOAL_DEFS).map(([k, [label, , step]]) => {
          const cur = volByMetric[k];
          const bd = cur?.breakdown || 'none';
          const incAll = !!cur?.include_all_formats;
          const checkLbl = k === 'pages' ? 'Include audiobooks' : k === 'hours' ? 'Include reading' : null;
          return `<div class="goals-editor-row" data-dash-metric="${k}">
            <label class="small" for="g-${k}"><strong>${label}</strong></label>
            <input id="g-${k}" type="number" min="0" step="${step}" value="${cur?.target || ''}">
            <select id="gb-${k}" aria-label="${label} breakdown">
              <option value="none"${bd === 'none' ? ' selected' : ''}>Annual only</option>
              <option value="half"${bd === 'half' ? ' selected' : ''}>Half-yearly (H1–H2)</option>
              <option value="quarter"${bd === 'quarter' ? ' selected' : ''}>Quarterly (Q1–Q4)</option>
            </select>
            ${checkLbl ? `<label class="small muted goals-inc-lbl" title="Combine reading and audiobooks (~34 pp/hr); disables the other metric"><input type="checkbox" id="gi-dash-${k}" ${incAll ? 'checked' : ''}> ${checkLbl}</label>` : '<span></span>'}
          </div>`;
        }).join('')}
      </div>
      <div style="margin-top:8px;display:flex;align-items:center;gap:10px;flex-wrap:wrap">
        <button class="btn ghost" id="goal-save">Save goals</button>
        <span class="muted small">empty or 0 clears a goal · <a class="text-link" href="#goals">series &amp; ${nextYear} goals →</a></span>
      </div>
    </div>
  </div>`;
}

const actHero = (btn, fn) => fn().catch((err) => toast(err.message));

function journeyHTML(series) {
  return series.length ? series.map((sr) => `
      <div class="journey-row">
        <div style="flex:1;min-width:0">
          <div class="t" style="font-size:14px;font-weight:600"><a href="#search/series/${encodeURIComponent(sr.name)}">${esc(sr.name)}</a></div>
          <div class="muted small">${sr.total ? `${sr.current ?? '?'} of ${sr.total} · ` : ''}${
            sr.next ? `next: <strong>${esc(sr.next.title)}</strong>${sr.next.author ? ` · ${esc(sr.next.author)}` : ''}`
              : sr.owned_next ? 'you already own the next one 📖'
              : sr.total ? 'you’re up to date ✓' : `${sr.finished_count} finished · roster unavailable`}</div>
        </div>
        ${sr.next ? `<button class="btn ghost j-tbr" data-title="${esc(sr.next.title)}" data-author="${esc(sr.next.author || '')}"
          data-hc="${sr.next.hardcover_id}" data-series="${esc(sr.name)}" style="padding:2px 10px;font-size:12px">📌 TBR</button>` : ''}
      </div>`).join('')
    : '<div class="muted small">Books with a series show up here — keep going, or check the For-you page for new ones.</div>';
}

export async function hydrateJourney() {
  const slot = $('#journey-card');
  if (!slot) return;
  const load = async (limit) => {
    let data = { series: [], total_series: 0 };
    try { data = await api('/series/journey' + (limit ? `?limit=${limit}` : '')); } catch { /* keep empty state */ }
    if (!slot.isConnected) return;
    const series = data.series || [];
    const hidden = Math.max((data.total_series || 0) - series.length, 0);
    const expanded = limit === 'all';
    const more = hidden > 0 || (expanded && series.length > 5)
      ? `<div class="muted small" style="margin-top:8px"><a id="journey-more" style="cursor:pointer">${hidden > 0
        ? `See all (${data.total_series} series)`
        : 'Show recent 5'}</a>${expanded ? ` <span class="muted small">· newest first</span>` : ''}</div>`
      : '';
    slot.innerHTML = `<div class="k">Series journey</div>${journeyHTML(series)}${more}`;
    slot.querySelectorAll('.j-tbr').forEach((btn) =>
      btn.addEventListener('click', () => actHero(btn, async () => {
        const { book } = await api('/books', { method: 'POST', body: {
          title: btn.dataset.title,
          author: btn.dataset.author || null,
          series_name: btn.dataset.series,
          source_provider: 'hardcover',
          source_id: btn.dataset.hc,
        } });
        await api('/tbr', { method: 'POST', body: { book_id: book.id } });
        btn.textContent = '✓ Queued';
        btn.disabled = true;
        toast(`“${btn.dataset.title}” added to your TBR`);
      })));
    $('#journey-more')?.addEventListener('click', () => load(expanded ? undefined : 'all'));
  };
  await load();
}

export function formatSplit(f) {
  const total = (f.read?.books || 0) + (f.listened?.books || 0);
  if (!total) return '<div class="muted small">No finished books yet.</div>';
  const r = f.read || { books: 0, words: 0, pages: 0 };
  const l = f.listened || { books: 0, words: 0, hours: 0 };
  const pct = (n) => Math.round((n / total) * 100);
  return `<div class="split">
    <div class="split-bar"><div class="split-read" style="width:${pct(r.books)}%"></div><div class="split-listen" style="width:${pct(l.books)}%"></div></div>
    <div class="split-legend">
      <div><span class="dot read"></span>Read · ${r.books} books · ${fmtWords(r.words)} words · ${fmtNum(r.pages)} pages</div>
      <div><span class="dot listen"></span>Listened · ${l.books} books · ${fmtWords(l.words)} words · ${fmtNum(Math.round(l.hours))} hrs</div>
    </div></div>`;
}
