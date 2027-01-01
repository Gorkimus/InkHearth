// Hearth stats (#hearth-stats): site-wide community statistics across all
// readers (or the viewer's starred circle), with timeframe filtering.
import { monthBars, hbars, chemistryRing } from '../../charts.js';
import { api } from '../api.js';
import { $, esc, fmtWords, fmtNum, tierBadge, toast, bindSeg, segVal } from '../ui.js';
import { view, registerRoute } from '../router.js';
import { bookModal } from '../book-modal.js';
import { openMemberBookModal } from './members.js';

let selectedYear = 'all';
let selectedScope = 'all';
let authorSort = 'words';
let narratorMode = 'listened';

const TIER_KEYS = ['S', 'A', 'B', 'C', 'D'];
const TIER_COLORS = {
  S: 'var(--t-s)',
  A: 'var(--t-a)',
  B: 'var(--t-b)',
  C: 'var(--t-c)',
  D: 'var(--t-d)',
};

const coverHTML = (url, cls = 'hs-cover') => (
  url
    ? `<img class="${cls}" src="${esc(url)}" alt="" loading="lazy">`
    : `<div class="${cls} blank" aria-hidden="true"></div>`
);

const avatarStackHTML = (readers = [], max = 6) => {
  if (!readers.length) return '';
  const shown = readers.slice(0, max);
  const extra = readers.length - shown.length;
  return `<div class="hs-avatars">
    ${shown.map((r) => `<a href="#members/${r.id}" title="${esc(r.name)}${r.rating ? ` · ${r.rating}` : ''}" class="hs-av-link"><img class="avatar avatar-s" src="/api/avatar/${r.id}" alt="${esc(r.name)}"></a>`).join('')}
    ${extra > 0 ? `<span class="hs-av-more">+${extra}</span>` : ''}
  </div>`;
};

const tierMosaicHTML = (counts, total) => {
  if (!total) return '';
  const segs = TIER_KEYS
    .filter((k) => (counts?.[k] || 0) > 0)
    .map((k) => {
      const n = counts[k];
      const pct = (n / total) * 100;
      return `<div class="hs-mosaic-seg" style="width:${pct.toFixed(1)}%;background:${TIER_COLORS[k]}" title="${k}: ${n}"></div>`;
    }).join('');
  return `<div class="hs-mosaic" role="img" aria-label="Tier breakdown: ${TIER_KEYS.map((k) => `${k} ${counts?.[k] || 0}`).join(', ')}">${segs}</div>`;
};

const tierChipsHTML = (counts) => TIER_KEYS
  .filter((k) => (counts?.[k] || 0) > 0)
  .map((k) => `<span class="hs-tier-chip" style="border-color:${TIER_COLORS[k]}">${counts[k]}× ${k}</span>`)
  .join('');

function renderScatterSVG(works) {
  const W = 600;
  const H = 320;
  const padL = 46;
  const padR = 20;
  const padT = 22;
  const padB = 38;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;
  const maxY = 2.0;

  const xOf = (score) => padL + ((Math.max(1, Math.min(5, score)) - 1) / 4) * plotW;
  const yOf = (std) => padT + (1 - Math.max(0, Math.min(maxY, std)) / maxY) * plotH;

  const midX = xOf(3.0);
  const midY = yOf(0.75);

  const ticksX = [1, 2, 3, 4, 5].map((v) => {
    const label = ['', 'D (1)', 'C (2)', 'B (3)', 'A (4)', 'S (5)'][v];
    const x = xOf(v);
    return `<line x1="${x.toFixed(1)}" y1="${padT}" x2="${x.toFixed(1)}" y2="${H - padB}" stroke="var(--line)" stroke-opacity="0.45"/>
      <text x="${x.toFixed(1)}" y="${H - 14}" text-anchor="middle" fill="var(--muted)" font-size="11">${label}</text>`;
  }).join('');

  const ticksY = [0, 0.5, 1.0, 1.5, 2.0].map((v) => {
    const y = yOf(v);
    return `<line x1="${padL}" y1="${y.toFixed(1)}" x2="${W - padR}" y2="${y.toFixed(1)}" stroke="var(--line)" stroke-opacity="0.45"/>
      <text x="${padL - 8}" y="${(y + 4).toFixed(1)}" text-anchor="end" fill="var(--muted)" font-size="11">${v.toFixed(1)}</text>`;
  }).join('');

  const dots = works.map((w, i) => {
    const cx = xOf(w.avg_score);
    const cy = yOf(w.stddev);
    const r = Math.max(6, Math.min(13, 5 + Math.sqrt(w.rating_count) * 2.2));
    const fill = w.stddev >= 1.1 ? 'var(--t-d)' : (TIER_COLORS[w.avg_tier] || 'var(--accent)');
    return `<circle class="hs-dot" data-scatter-i="${i}" cx="${cx.toFixed(1)}" cy="${cy.toFixed(1)}" r="${r.toFixed(1)}"
      fill="${fill}" fill-opacity="0.82" stroke="var(--bg)" stroke-width="1.5"
      tabindex="0" role="button" aria-label="${esc(w.title)}: avg ${w.avg_score}, spread ${w.stddev}, ${w.rating_count} ratings">
      <title>${esc(w.title)} — ${w.avg_tier} (${w.avg_score}) · σ ${w.stddev} · ${w.rating_count} ratings</title>
    </circle>`;
  }).join('');

  return `<svg class="hs-scatter-svg" viewBox="0 0 ${W} ${H}" role="img" aria-label="Consensus versus controversy scatter plot of books with 3 or more ratings">
    <rect x="${padL}" y="${padT}" width="${plotW}" height="${plotH}" fill="var(--panel-2)" rx="6"/>
    ${ticksX}
    ${ticksY}
    <line x1="${midX.toFixed(1)}" y1="${padT}" x2="${midX.toFixed(1)}" y2="${H - padB}" stroke="var(--muted)" stroke-dasharray="4 4" stroke-opacity="0.7"/>
    <line x1="${padL}" y1="${midY.toFixed(1)}" x2="${W - padR}" y2="${midY.toFixed(1)}" stroke="var(--muted)" stroke-dasharray="4 4" stroke-opacity="0.7"/>
    <text x="${W - padR - 8}" y="${padT + 16}" text-anchor="end" fill="var(--muted)" font-size="11" opacity="0.85">Battleground Books</text>
    <text x="${W - padR - 8}" y="${H - padB - 10}" text-anchor="end" fill="var(--muted)" font-size="11" opacity="0.85">Universal Masterpieces</text>
    <text x="${padL + 8}" y="${padT + 16}" text-anchor="start" fill="var(--muted)" font-size="11" opacity="0.85">Cult / Mixed</text>
    <text x="${padL + 8}" y="${H - padB - 10}" text-anchor="start" fill="var(--muted)" font-size="11" opacity="0.85">Shared Regrets</text>
    <text x="${padL + plotW / 2}" y="${H - 1}" text-anchor="middle" fill="var(--muted)" font-size="11">Average rating</text>
    <text x="14" y="${padT + plotH / 2}" text-anchor="middle" fill="var(--muted)" font-size="11" transform="rotate(-90 14 ${padT + plotH / 2})">Disagreement (σ)</text>
    ${dots}
  </svg>`;
}

function renderRaterSpectrum(rs) {
  if (!rs || !rs.raters?.length) {
    return `<div class="muted small">Need at least ${rs?.min_rated || 5} rated books from a public member to plot the rater spectrum.</div>`;
  }
  const pctOf = (score) => Math.max(2, Math.min(98, ((score - 1) / 4) * 100));

  // Assign vertical lanes (0..2) so nearby avatars don't collide.
  const laneLastPct = [-99, -99, -99];
  const placed = rs.raters.map((r) => {
    const x = pctOf(r.score);
    let lane = 0;
    for (let i = 0; i < laneLastPct.length; i++) {
      if (x - laneLastPct[i] >= 6.5) { lane = i; break; }
      lane = i;
    }
    laneLastPct[lane] = x;
    return { ...r, x, lane };
  });
  const usedLanes = Math.max(...placed.map((p) => p.lane)) + 1;
  const trackH = 38 + usedLanes * 38;

  const avgX = rs.hearth_avg != null ? pctOf(rs.hearth_avg) : null;
  const ticks = [1, 2, 3, 4, 5].map((v) => {
    const x = ((v - 1) / 4) * 100;
    const lbl = ['', 'D', 'C', 'B', 'A', 'S'][v];
    return `<div class="hs-spec-tick" style="left:${x}%"><span>${lbl}</span><small>${v}.0</small></div>`;
  }).join('');

  return `
    <div class="hs-spec-callouts">
      ${rs.hardest ? `<a class="hs-spec-badge" href="#members/${rs.hardest.id}">
        <span class="hs-spec-icon">🧐</span>
        <img class="avatar avatar-s" src="/api/avatar/${rs.hardest.id}" alt="">
        <span><div class="muted small">Toughest critic</div><strong>${esc(rs.hardest.name)}</strong> · ${rs.hardest.tier} (${rs.hardest.score})</span>
      </a>` : '<div></div>'}
      ${rs.easiest ? `<a class="hs-spec-badge is-right" href="#members/${rs.easiest.id}">
        <span><div class="muted small">Most generous rater</div><strong>${esc(rs.easiest.name)}</strong> · ${rs.easiest.tier} (${rs.easiest.score})</span>
        <img class="avatar avatar-s" src="/api/avatar/${rs.easiest.id}" alt="">
        <span class="hs-spec-icon">🌟</span>
      </a>` : ''}
    </div>
    <div class="hs-spec-track" style="height:${trackH}px">
      <div class="hs-spec-line"></div>
      ${ticks}
      ${avgX != null ? `<div class="hs-spec-avg" style="left:${avgX}%" title="Hearth average: ${rs.hearth_tier} (${rs.hearth_avg})"><span>Avg ${rs.hearth_avg}</span></div>` : ''}
      ${placed.map((p) => `
        <a class="hs-spec-pin" href="#members/${p.id}" style="left:${p.x.toFixed(2)}%;top:${8 + p.lane * 36}px"
          title="${esc(p.name)}: ${p.tier} (${p.score}) across ${p.rated} rated books">
          <img class="avatar avatar-m" src="/api/avatar/${p.id}" alt="${esc(p.name)}">
        </a>`).join('')}
    </div>
    <div class="muted small" style="margin-top:6px">Minimum ${rs.min_rated} rated books per reader${rs.hearth_avg != null ? ` · Hearth average (all members): <strong>${rs.hearth_tier} (${rs.hearth_avg})</strong>` : ''}</div>`;
}

function renderAuthorsList(authors, sortKey) {
  if (!authors?.length) return '<div class="muted small">No author data in this timeframe yet.</div>';
  const sorted = [...authors].sort((a, b) => {
    if (sortKey === 'books') return (b.books - a.books) || (b.words - a.words) || a.author.localeCompare(b.author);
    if (sortKey === 'readers') return (b.readers_count - a.readers_count) || (b.words - a.words) || a.author.localeCompare(b.author);
    return (b.words - a.words) || (b.books - a.books) || a.author.localeCompare(b.author);
  });
  const maxVal = Math.max(...sorted.map((a) => (sortKey === 'books' ? a.books : sortKey === 'readers' ? a.readers_count : a.words)), 1);
  return sorted.slice(0, 10).map((a) => {
    const val = sortKey === 'books' ? a.books : sortKey === 'readers' ? a.readers_count : a.words;
    const label = sortKey === 'books'
      ? `${a.books} finish${a.books === 1 ? '' : 'es'}`
      : sortKey === 'readers'
        ? `${a.readers_count} reader${a.readers_count === 1 ? '' : 's'}`
        : fmtWords(a.words);
    const pct = Math.max(4, Math.round((val / maxVal) * 100));
    const coverFan = (a.covers || []).length
      ? `<div class="hs-mini-fan">${a.covers.map((c, idx) => `<img src="${esc(c)}" alt="" style="z-index:${3 - idx}" loading="lazy">`).join('')}</div>`
      : '';
    return `<div class="hs-author-row">
      ${coverFan}
      <div class="hs-author-main">
        <div class="hs-author-top">
          <a class="text-link hs-author-name" href="#search/author/${encodeURIComponent(a.author)}">${esc(a.author)}</a>
          ${a.avg_tier ? tierBadge(a.avg_tier) : ''}
        </div>
        <div class="hs-bar-track"><div class="hs-bar-fill" style="width:${pct}%"></div></div>
        <div class="muted small">${label} · ${a.books} finish${a.books === 1 ? '' : 'es'} · ${a.readers_count} reader${a.readers_count === 1 ? '' : 's'}</div>
      </div>
    </div>`;
  }).join('');
}

function renderNarratorsList(narrators, mode) {
  const list = mode === 'rated' ? (narrators?.highest_rated || []) : (narrators?.most_listened || []);
  if (!list.length) {
    return `<div class="muted small">${mode === 'rated'
      ? 'Need at least 2 narration ratings for a narrator to appear here.'
      : 'No narrated audiobooks logged in this timeframe yet.'}</div>`;
  }
  return `<div class="hs-narrator-grid">${list.map((n, i) => `
    <div class="hs-narrator-card">
      <div class="hs-narrator-rank">#${i + 1}</div>
      <div class="hs-narrator-body">
        <div class="hs-narrator-name">${esc(n.name)}</div>
        <div class="muted small">${fmtNum(n.hours)} hrs · ${n.books} listen${n.books === 1 ? '' : 's'} · ${n.listeners_count} listener${n.listeners_count === 1 ? '' : 's'}</div>
      </div>
      <div class="hs-narrator-tier">
        ${n.avg_tier ? `${tierBadge(n.avg_tier)}<div class="muted small">${n.avg_score} (${n.rated})</div>` : '<span class="muted small">unrated</span>'}
      </div>
    </div>`).join('')}</div>`;
}

function renderGenreCloud(genres) {
  if (!genres?.length) return '<div class="muted small">No genre metadata in this timeframe yet.</div>';
  const max = Math.max(...genres.map((g) => g.books), 1);
  return `<div class="hs-genre-cloud">${genres.map((g) => {
    const ratio = g.books / max;
    const size = (0.82 + ratio * 0.42).toFixed(2);
    const alpha = (0.14 + ratio * 0.34).toFixed(2);
    const flex = Math.max(1, Math.round(ratio * 4));
    return `<a class="hs-genre-tile" href="#library" style="flex-grow:${flex};font-size:${size}rem;background:rgba(var(--accent-rgb), ${alpha})" title="${esc(g.genre)}: ${g.books} book${g.books === 1 ? '' : 's'} · ${fmtWords(g.words)} words">
      <span>${esc(g.genre)}</span>
      <small>${g.books}</small>
    </a>`;
  }).join('')}</div>`;
}

async function hearthStatsView() {
  const qs = new URLSearchParams({ year: selectedYear, scope: selectedScope });
  const data = await api('/stats/community?' + qs.toString());
  const { meta, totals, formats, pulse, most_read, highest_ranked, most_divisive,
    scatter_works, rater_spectrum, top_authors, top_series, genres, moods,
    narrators, most_dnfed, most_wanted, superlatives, chemistry } = data;

  // Registry maps click targets to work objects without stuffing JSON into HTML attrs.
  const workRegistry = [];
  const regWork = (item) => {
    const idx = workRegistry.length;
    workRegistry.push(item);
    return `data-hs-book="${idx}"`;
  };

  const podiumItems = [];
  if (most_read.length >= 2) podiumItems.push({ rank: 2, item: most_read[1], cls: 'is-second' });
  if (most_read.length >= 1) podiumItems.push({ rank: 1, item: most_read[0], cls: 'is-first' });
  if (most_read.length >= 3) podiumItems.push({ rank: 3, item: most_read[2], cls: 'is-third' });
  const runnersUp = most_read.slice(3);

  const trophyCards = [];
  const lb = superlatives?.longest_book;
  if (lb) {
    trophyCards.push(`
      <button type="button" class="hs-trophy hs-trophy-btn" ${regWork(lb)}>
        <div class="hs-trophy-icon">👑</div>
        <div class="hs-trophy-body">
          <div class="hs-trophy-label">Longest Book Conquered</div>
          <div class="hs-trophy-val">${esc(lb.title)}</div>
          <div class="muted small">${fmtWords(lb.words)} words${lb.pages ? ` · ${fmtNum(lb.pages)} pp` : ''} · ${esc(lb.user_name)}</div>
        </div>
      </button>`);
  }
  if (superlatives?.longest_streak) {
    const s = superlatives.longest_streak;
    trophyCards.push(`
      <a class="hs-trophy" href="#members/${s.user_id}">
        <div class="hs-trophy-icon">🔥</div>
        <div class="hs-trophy-body">
          <div class="hs-trophy-label">Iron Streak (all-time)</div>
          <div class="hs-trophy-val">${s.days} day${s.days === 1 ? '' : 's'}</div>
          <div class="muted small"><img class="avatar avatar-xs" src="/api/avatar/${s.user_id}" alt=""> ${esc(s.user_name)}</div>
        </div>
      </a>`);
  }
  if (superlatives?.current_streak) {
    const s = superlatives.current_streak;
    trophyCards.push(`
      <a class="hs-trophy" href="#members/${s.user_id}">
        <div class="hs-trophy-icon">⚡</div>
        <div class="hs-trophy-body">
          <div class="hs-trophy-label">Active Streak</div>
          <div class="hs-trophy-val">${s.days} day${s.days === 1 ? '' : 's'}</div>
          <div class="muted small"><img class="avatar avatar-xs" src="/api/avatar/${s.user_id}" alt=""> ${esc(s.user_name)}</div>
        </div>
      </a>`);
  }
  if (superlatives?.top_reader) {
    const r = superlatives.top_reader;
    trophyCards.push(`
      <a class="hs-trophy" href="#members/${r.user_id}">
        <div class="hs-trophy-icon">📖</div>
        <div class="hs-trophy-body">
          <div class="hs-trophy-label">Print &amp; E-book Champion</div>
          <div class="hs-trophy-val">${fmtWords(r.words)} words</div>
          <div class="muted small"><img class="avatar avatar-xs" src="/api/avatar/${r.user_id}" alt=""> ${esc(r.user_name)} · ${r.books} book${r.books === 1 ? '' : 's'}</div>
        </div>
      </a>`);
  }
  if (superlatives?.top_listener) {
    const l = superlatives.top_listener;
    trophyCards.push(`
      <a class="hs-trophy" href="#members/${l.user_id}">
        <div class="hs-trophy-icon">🎧</div>
        <div class="hs-trophy-body">
          <div class="hs-trophy-label">Audiobook Champion</div>
          <div class="hs-trophy-val">${fmtNum(l.hours)} hrs</div>
          <div class="muted small"><img class="avatar avatar-xs" src="/api/avatar/${l.user_id}" alt=""> ${esc(l.user_name)} · ${l.books} listen${l.books === 1 ? '' : 's'}</div>
        </div>
      </a>`);
  }
  if (superlatives?.biggest_rereader) {
    const rr = superlatives.biggest_rereader;
    trophyCards.push(`
      <a class="hs-trophy" href="#members/${rr.user_id}">
        <div class="hs-trophy-icon">🔁</div>
        <div class="hs-trophy-body">
          <div class="hs-trophy-label">Biggest Re-Reader</div>
          <div class="hs-trophy-val">${rr.rereads} re-read${rr.rereads === 1 ? '' : 's'}</div>
          <div class="muted small"><img class="avatar avatar-xs" src="/api/avatar/${rr.user_id}" alt=""> ${esc(rr.user_name)}</div>
        </div>
      </a>`);
  }
  if (superlatives?.busiest_member_month) {
    const bm = superlatives.busiest_member_month;
    trophyCards.push(`
      <a class="hs-trophy" href="#members/${bm.user_id}">
        <div class="hs-trophy-icon">🚀</div>
        <div class="hs-trophy-body">
          <div class="hs-trophy-label">Busiest Single Month</div>
          <div class="hs-trophy-val">${fmtWords(bm.words)} words</div>
          <div class="muted small"><img class="avatar avatar-xs" src="/api/avatar/${bm.user_id}" alt=""> ${esc(bm.user_name)} · ${esc(bm.month_label)}</div>
        </div>
      </a>`);
  }

  const pairCard = (pair, icon, title, subtitle) => `
    <div class="card hs-chem-card">
      <div class="k">${icon} ${title}</div>
      <div class="hs-chem-body">
        ${chemistryRing(pair.pct, { size: 72, stroke: 7 })}
        <div class="hs-chem-meta">
          <div class="hs-dual-avatars">
            <a href="#members/${pair.a.id}" title="${esc(pair.a.name)}"><img class="avatar avatar-m" src="/api/avatar/${pair.a.id}" alt="${esc(pair.a.name)}"></a>
            <a href="#members/${pair.b.id}" title="${esc(pair.b.name)}"><img class="avatar avatar-m" src="/api/avatar/${pair.b.id}" alt="${esc(pair.b.name)}"></a>
          </div>
          <div class="hs-chem-names">
            <a href="#members/${pair.a.id}">${esc(pair.a.name)}</a> &amp; <a href="#members/${pair.b.id}">${esc(pair.b.name)}</a>
          </div>
          <div class="muted small">${subtitle} · ${pair.shared_rated} shared rated</div>
        </div>
      </div>
    </div>`;

  const yearOptions = [`<option value="all"${selectedYear === 'all' ? ' selected' : ''}>All time</option>`]
    .concat(meta.available_years.map((y) => `<option value="${y}"${selectedYear === y ? ' selected' : ''}>${y}</option>`))
    .join('');

  const periodLabel = selectedYear === 'all' ? 'All time' : selectedYear;
  const scopeLabel = selectedScope === 'circle' ? 'your circle' : `${meta.member_count} reader${meta.member_count === 1 ? '' : 's'}`;

  view.innerHTML = `<div id="hs-root">
    <div class="hs-header">
      <div>
        <h1>Hearth stats</h1>
        <p class="muted" style="margin:0">Collective reading history across ${scopeLabel} · ${periodLabel}.</p>
      </div>
      <div class="hs-controls">
        <select id="hs-year" aria-label="Timeframe">${yearOptions}</select>
        <div class="seg" id="hs-scope" role="group" aria-label="Scope">
          <button type="button" data-val="all" class="${selectedScope === 'all' ? 'sel' : ''}" aria-pressed="${selectedScope === 'all'}">Everyone</button>
          <button type="button" data-val="circle" class="${selectedScope === 'circle' ? 'sel' : ''}" aria-pressed="${selectedScope === 'circle'}">My circle</button>
        </div>
      </div>
    </div>

    ${meta.circle_empty ? `<div class="card" style="margin-bottom:14px">
      <div class="muted small">Your circle is currently empty — star friends on the <a href="#members">Members</a> page to compare just your crew. Showing your own stats for now.</div>
    </div>` : ''}

    <div class="headline-cards">
      <div class="card big">
        <div class="k">Books finished</div>
        <div class="v">${fmtNum(totals.books_finished)}</div>
        <div class="sub">${totals.dnfs ? `${fmtNum(totals.dnfs)} DNF · ` : ''}${totals.active_readers} active reader${totals.active_readers === 1 ? '' : 's'}</div>
      </div>
      <div class="card big">
        <div class="k">Words read</div>
        <div class="v">≈${fmtWords(totals.words)}</div>
        <div class="sub">${totals.scale_note ? esc(totals.scale_note) : 'estimated across read + listen'}</div>
      </div>
      <div class="card">
        <div class="k">Pages read</div>
        <div class="v">${fmtNum(totals.pages)}</div>
        <div class="sub">print-equivalent</div>
      </div>
      <div class="card">
        <div class="k">Hours listened</div>
        <div class="v">${fmtNum(totals.hours)}</div>
        <div class="sub">at 1× speed</div>
      </div>
      <div class="card">
        <div class="k">Unique works</div>
        <div class="v">${fmtNum(totals.unique_works)}</div>
        <div class="sub">merged across shelves</div>
      </div>
    </div>

    <div class="grid-2" style="margin-top:14px">
      <div class="card">
        <div class="k">Format tug-of-war <span class="muted small">(by words)</span></div>
        ${(formats.read.words + formats.listened.words) > 0 ? `
          <div class="hs-tug-labels">
            <span>📖 Read <strong>${formats.read.pct}%</strong> <span class="muted small">(${formats.read.books} books)</span></span>
            <span><span class="muted small">(${formats.listened.books} listens)</span> <strong>${formats.listened.pct}%</strong> Listened 🎧</span>
          </div>
          <div class="hs-tug-bar" role="img" aria-label="Read ${formats.read.pct} percent, listened ${formats.listened.pct} percent">
            <div class="hs-tug-read" style="width:${formats.read.pct}%"></div>
            <div class="hs-tug-listen" style="width:${formats.listened.pct}%"></div>
          </div>
          <div class="hs-tug-sub muted small">
            <span>≈${fmtWords(formats.read.words)} words · ${fmtNum(formats.read.pages)} pages</span>
            <span>≈${fmtWords(formats.listened.words)} words · ${fmtNum(formats.listened.hours)} hrs</span>
          </div>` : '<div class="muted small">No completed reads or listens yet.</div>'}
      </div>
      <div class="card">
        <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:6px">
          <div class="k" style="margin:0">Hearth pulse <span class="muted small">(${selectedYear === 'all' ? 'trailing 12 months' : selectedYear})</span></div>
          ${pulse.busiest_month ? `<span class="pill" title="${fmtNum(pulse.busiest_month.books)} books">🏆 Peak: ${esc(pulse.busiest_month.full)} · ${fmtWords(pulse.busiest_month.words)}</span>` : ''}
        </div>
        ${monthBars(pulse.months)}
      </div>
    </div>

    <div class="card" style="margin-top:14px">
      <div class="k">Most read books <span class="muted small">— The Hearth Canon (distinct readers who finished)</span></div>
      ${podiumItems.length ? `
        <div class="hs-podium">
          ${podiumItems.map(({ rank, item, cls }) => `
            <div class="hs-podium-card ${cls}">
              <div class="hs-podium-rank">#${rank}</div>
              <button type="button" class="hs-cover-btn" ${regWork(item)} title="Open ${esc(item.title)}">
                ${coverHTML(item.cover_url, 'hs-podium-cover')}
              </button>
              <div class="hs-podium-title"><button type="button" class="text-link hs-title-btn" ${regWork(item)}>${esc(item.title)}</button></div>
              <div class="muted small hs-truncate">${esc(item.author || '')}</div>
              <div class="hs-podium-meta">
                <strong>${item.readers_count}</strong> reader${item.readers_count === 1 ? '' : 's'}
                ${item.avg_tier ? `· ${tierBadge(item.avg_tier)} <span class="muted small">${item.avg_score}</span>` : ''}
              </div>
              ${avatarStackHTML(item.readers, 6)}
            </div>`).join('')}
        </div>
        ${runnersUp.length ? `
          <div class="hs-shelf-strip">
            ${runnersUp.map((item, idx) => `
              <button type="button" class="hs-strip-item" ${regWork(item)} title="${esc(item.title)} — ${item.readers_count} readers">
                <div class="hs-strip-rank">#${idx + 4}</div>
                ${coverHTML(item.cover_url, 'hs-strip-cover')}
                <div class="hs-strip-title">${esc(item.title)}</div>
                <div class="muted small">${item.readers_count} read${item.avg_tier ? ` · ${item.avg_tier}` : ''}</div>
              </button>`).join('')}
          </div>` : ''}` : '<div class="muted small">No finished books logged in this timeframe yet.</div>'}
    </div>

    <div class="card" style="margin-top:14px">
      <div class="k">Highest ranked books <span class="muted small">— minimum ${meta.min_book_ratings} ratings</span></div>
      ${highest_ranked.length ? `
        <div class="hs-ranked-list">
          ${highest_ranked.map((item, idx) => `
            <div class="hs-ranked-row">
              <div class="hs-rank-num">#${idx + 1}</div>
              <button type="button" class="hs-cover-btn" ${regWork(item)} aria-label="Open ${esc(item.title)}">
                ${coverHTML(item.cover_url, 'hs-row-cover')}
              </button>
              <div class="hs-ranked-main">
                <div class="hs-ranked-title">
                  <button type="button" class="text-link hs-title-btn" ${regWork(item)}>${esc(item.title)}</button>
                </div>
                <div class="muted small">${esc(item.author || '')}${item.series_name ? ` · ${esc(item.series_name)}` : ''}</div>
                ${tierMosaicHTML(item.tier_counts, item.rating_count)}
              </div>
              <div class="hs-ranked-score">
                <div>${tierBadge(item.avg_tier)} <strong>${item.avg_score}</strong></div>
                <div class="muted small">${item.rating_count} rating${item.rating_count === 1 ? '' : 's'}</div>
              </div>
            </div>`).join('')}
        </div>` : `<div class="muted small">No books have at least ${meta.min_book_ratings} ratings in this timeframe yet.</div>`}
    </div>

    <div class="grid-2" style="margin-top:14px">
      <div class="card">
        <div class="k">Consensus vs. controversy <span class="muted small">— ${scatter_works.length} books with ${meta.min_book_ratings}+ ratings</span></div>
        ${scatter_works.length ? `
          ${renderScatterSVG(scatter_works)}
          <div id="hs-scatter-detail" class="hs-scatter-detail muted small">Tap or hover a dot to inspect its rating spread.</div>`
          : `<div class="muted small">Need books with at least ${meta.min_book_ratings} ratings to plot consensus vs. controversy.</div>`}
      </div>
      <div class="card">
        <div class="k">Most divisive books <span class="muted small">— widest rating spread (σ)</span></div>
        ${most_divisive.length ? `
          <div class="hs-divisive-list">
            ${most_divisive.map((item) => `
              <div class="hs-divisive-row">
                <button type="button" class="hs-cover-btn" ${regWork(item)}>
                  ${coverHTML(item.cover_url, 'hs-row-cover')}
                </button>
                <div class="hs-divisive-main">
                  <button type="button" class="text-link hs-title-btn" ${regWork(item)}>${esc(item.title)}</button>
                  <div class="muted small">${esc(item.author || '')} · avg ${item.avg_tier} (${item.avg_score}) · σ <strong>${item.stddev}</strong></div>
                  <div class="hs-tier-chips">${tierChipsHTML(item.tier_counts)}</div>
                </div>
              </div>`).join('')}
          </div>` : `<div class="muted small">No polarizing books with ${meta.min_book_ratings}+ ratings yet.</div>`}
      </div>
    </div>

    <div class="card" style="margin-top:14px">
      <div class="k">The rater spectrum <span class="muted small">— toughest critic to most generous rater (D=1 … S=5)</span></div>
      ${renderRaterSpectrum(rater_spectrum)}
    </div>

    ${(trophyCards.length || chemistry.twins || chemistry.opposites) ? `
    <div style="margin-top:14px">
      ${trophyCards.length ? `
        <div class="card">
          <div class="k">Superlatives &amp; records</div>
          <div class="hs-trophy-grid">${trophyCards.join('')}</div>
        </div>` : ''}
      ${(chemistry.twins || chemistry.opposites) ? `
        <div class="grid-2" style="margin-top:14px">
          ${chemistry.twins ? pairCard(chemistry.twins, '💞', 'Book twins', 'Closest taste') : ''}
          ${chemistry.opposites ? pairCard(chemistry.opposites, '⚡', 'Polar opposites', 'Biggest contrast') : ''}
        </div>` : ''}
    </div>` : ''}

    <div class="grid-2" style="margin-top:14px">
      <div class="card">
        <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:8px">
          <div class="k" style="margin:0">Top authors</div>
          <div class="seg" id="hs-author-sort" role="group" aria-label="Sort authors">
            <button type="button" data-val="words" class="${authorSort === 'words' ? 'sel' : ''}" aria-pressed="${authorSort === 'words'}">Words</button>
            <button type="button" data-val="books" class="${authorSort === 'books' ? 'sel' : ''}" aria-pressed="${authorSort === 'books'}">Books</button>
            <button type="button" data-val="readers" class="${authorSort === 'readers' ? 'sel' : ''}" aria-pressed="${authorSort === 'readers'}">Readers</button>
          </div>
        </div>
        <div id="hs-authors-list">${renderAuthorsList(top_authors, authorSort)}</div>
      </div>
      <div class="card">
        <div class="k">Top series <span class="muted small">— sagas across the hearth</span></div>
        ${top_series.length ? `
          <div class="hs-series-list">
            ${top_series.map((s) => `
              <div class="hs-series-row">
                <div class="hs-series-main">
                  <div class="hs-series-top">
                    <a class="text-link hs-series-name" href="#search/series/${encodeURIComponent(s.series)}">${esc(s.series)}</a>
                    ${s.avg_tier ? tierBadge(s.avg_tier) : ''}
                  </div>
                  <div class="muted small">${s.readers_count} reader${s.readers_count === 1 ? '' : 's'} · ${s.books} finish${s.books === 1 ? '' : 'es'}</div>
                </div>
                ${(s.covers || []).length ? `<div class="hs-series-covers">${s.covers.map((c) => `<img src="${esc(c)}" alt="" loading="lazy">`).join('')}</div>` : ''}
              </div>`).join('')}
          </div>` : '<div class="muted small">No series finished in this timeframe yet.</div>'}
      </div>
    </div>

    <div class="grid-2" style="margin-top:14px">
      <div class="card">
        <div class="k">Top genres <span class="muted small">— books finished</span></div>
        ${renderGenreCloud(genres)}
      </div>
      <div class="card">
        <div class="k">Collective moods <span class="muted small">— words</span></div>
        ${moods.length
          ? hbars(moods.map((m) => ({ label: m.mood, value: m.words })), { valueFmt: fmtWords })
          : '<div class="muted small">No mood tags yet.</div>'}
      </div>
    </div>

    <div class="card" style="margin-top:14px">
      <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:8px">
        <div class="k" style="margin:0">Top audiobook narrators</div>
        <div class="seg" id="hs-narrator-mode" role="group" aria-label="Narrator ranking">
          <button type="button" data-val="listened" class="${narratorMode === 'listened' ? 'sel' : ''}" aria-pressed="${narratorMode === 'listened'}">Most listened</button>
          <button type="button" data-val="rated" class="${narratorMode === 'rated' ? 'sel' : ''}" aria-pressed="${narratorMode === 'rated'}">Highest rated</button>
        </div>
      </div>
      <div id="hs-narrators-list">${renderNarratorsList(narrators, narratorMode)}</div>
    </div>

    <div class="grid-2" style="margin-top:14px">
      <div class="card">
        <div class="k">Most wanted on TBR <span class="muted small">— anonymous queue hype</span></div>
        ${most_wanted.length ? `
          <div class="hs-wanted-grid">
            ${most_wanted.map((item) => `
              <div class="hs-wanted-card">
                <button type="button" class="hs-cover-btn" ${regWork(item)}>
                  ${coverHTML(item.cover_url, 'hs-wanted-cover')}
                </button>
                <div class="hs-wanted-title"><button type="button" class="text-link hs-title-btn" ${regWork(item)}>${esc(item.title)}</button></div>
                <div class="muted small hs-truncate">${esc(item.author || '')}</div>
                <div class="hs-wanted-foot">
                  <span class="pill">📌 ${item.queued_count} queued</span>
                  ${item.in_my_tbr
                    ? '<span class="muted small">in your TBR</span>'
                    : item.in_my_library
                      ? '<span class="muted small">on your shelf</span>'
                      : `<button type="button" class="btn ghost hs-tbr-btn" data-title="${esc(item.title)}" data-author="${esc(item.author || '')}" data-hc="${item.hardcover_id || ''}" style="padding:2px 9px;font-size:12px">📌 TBR it too</button>`}
                </div>
              </div>`).join('')}
          </div>` : '<div class="muted small">No books are queued by 2+ readers right now.</div>'}
      </div>
      <div class="card">
        <div class="k">Most DNF’d — “The Wall” <span class="muted small">— anonymous counts</span></div>
        ${most_dnfed.length ? `
          <div class="hs-dnf-list">
            ${most_dnfed.map((item) => {
              const stop = item.avg_percent != null ? Math.max(4, Math.min(100, item.avg_percent)) : null;
              return `<div class="hs-dnf-row">
                <button type="button" class="hs-cover-btn" ${regWork(item)}>
                  ${coverHTML(item.cover_url, 'hs-row-cover')}
                </button>
                <div class="hs-dnf-main">
                  <button type="button" class="text-link hs-title-btn" ${regWork(item)}>${esc(item.title)}</button>
                  <div class="muted small">${item.dnf_count} reader${item.dnf_count === 1 ? '' : 's'} bailed${item.avg_percent != null ? ` · avg ${item.avg_percent}%` : ''}</div>
                  <div class="hs-dnf-track" aria-hidden="true">
                    ${stop != null
                      ? `<div class="hs-dnf-fill" style="width:${stop}%"></div><span class="hs-dnf-mark" style="left:${stop}%">🚫</span>`
                      : '<div class="hs-dnf-unknown muted small">stop % unrecorded</div>'}
                  </div>
                </div>
              </div>`;
            }).join('')}
          </div>` : '<div class="muted small">No books abandoned by 2+ readers in this timeframe.</div>'}
      </div>
    </div>
  </div>`;

  // Bind controls
  bindSeg(view);
  $('#hs-year')?.addEventListener('change', (e) => {
    selectedYear = e.target.value;
    hearthStatsView().catch((err) => toast(err.message));
  });
  $('#hs-scope')?.addEventListener('change', () => {
    selectedScope = segVal('#hs-scope') || 'all';
    hearthStatsView().catch((err) => toast(err.message));
  });
  $('#hs-author-sort')?.addEventListener('change', () => {
    authorSort = segVal('#hs-author-sort') || 'words';
    const box = $('#hs-authors-list');
    if (box) box.innerHTML = renderAuthorsList(top_authors, authorSort);
  });
  $('#hs-narrator-mode')?.addEventListener('change', () => {
    narratorMode = segVal('#hs-narrator-mode') || 'listened';
    const box = $('#hs-narrators-list');
    if (box) box.innerHTML = renderNarratorsList(narrators, narratorMode);
  });

  // Open book modal helper
  const openWorkItem = (item) => {
    if (!item) return;
    if (item.viewer_book_id) {
      bookModal(item.viewer_book_id);
      return;
    }
    if (item.sample_copy) {
      const sc = item.sample_copy;
      openMemberBookModal(
        { id: sc.member_id, name: sc.member_name },
        {
          book_id: sc.book_id,
          title: item.title,
          author: item.author || null,
          cover_url: item.cover_url || null,
          rating: sc.rating || null,
          format: sc.format || null,
          last_finished: sc.finished || null,
        },
      );
      return;
    }
    location.hash = `#search/title/${encodeURIComponent(item.title)}`;
  };

  const root = $('#hs-root');
  root?.addEventListener('click', (e) => {
    const bookEl = e.target.closest('[data-hs-book]');
    if (bookEl && root.contains(bookEl)) {
      const item = workRegistry[+bookEl.dataset.hsBook];
      if (item) {
        e.preventDefault();
        openWorkItem(item);
      }
    }
  });

  // Scatter dot inspection
  const scatterDetail = $('#hs-scatter-detail');
  const showScatter = (idx) => {
    const w = scatter_works[idx];
    if (!w || !scatterDetail) return;
    const regIdx = workRegistry.length;
    workRegistry.push(w);
    scatterDetail.innerHTML = `
      <div class="hs-scatter-card">
        <button type="button" class="hs-cover-btn" data-hs-book="${regIdx}">
          ${coverHTML(w.cover_url, 'hs-row-cover')}
        </button>
        <div class="hs-scatter-card-body">
          <div><button type="button" class="text-link hs-title-btn" data-hs-book="${regIdx}"><strong>${esc(w.title)}</strong></button> <span class="muted small">${esc(w.author || '')}</span></div>
          <div class="muted small" style="margin:2px 0 4px">avg ${tierBadge(w.avg_tier)} ${w.avg_score} · σ ${w.stddev} · ${w.rating_count} ratings</div>
          <div class="hs-tier-chips">${tierChipsHTML(w.tier_counts)}</div>
        </div>
      </div>`;
  };
  view.querySelectorAll('.hs-dot').forEach((dot) => {
    const idx = +dot.dataset.scatterI;
    dot.addEventListener('mouseenter', () => showScatter(idx));
    dot.addEventListener('focus', () => showScatter(idx));
    dot.addEventListener('click', () => {
      showScatter(idx);
      openWorkItem(scatter_works[idx]);
    });
    dot.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        showScatter(idx);
        openWorkItem(scatter_works[idx]);
      }
    });
  });

  // One-tap "TBR it too" on Most Wanted
  view.querySelectorAll('.hs-tbr-btn').forEach((btn) => {
    btn.addEventListener('click', async () => {
      if (btn.disabled) return;
      btn.disabled = true;
      btn.textContent = 'Adding…';
      try {
        const draft = { title: btn.dataset.title, author: btn.dataset.author || null };
        if (btn.dataset.hc) {
          draft.source_provider = 'hardcover';
          draft.source_id = btn.dataset.hc;
        }
        const { book } = await api('/books', { method: 'POST', body: draft });
        await api('/tbr', { method: 'POST', body: { book_id: book.id, source: 'friend' } });
        const span = document.createElement('span');
        span.className = 'muted small';
        span.textContent = '📌 in your TBR';
        btn.replaceWith(span);
        toast(`"${btn.dataset.title}" added to your TBR`);
      } catch (err) {
        btn.disabled = false;
        btn.textContent = '📌 TBR it too';
        toast(err.message);
      }
    });
  });
}

registerRoute('#hearth-stats/', hearthStatsView);
registerRoute('#hearth-stats', hearthStatsView);
