import { monthBars, hbars, heatmap, progressRing } from '../../charts.js';
import { api } from '../api.js';
import { $, esc, fmtWords, fmtNum, tierBadge, guard, bindTableSort, toast } from '../ui.js';
import { view, registerRoute } from '../router.js';
import { bookModal, openModal } from '../book-modal.js';
import { trapFocus } from '../modal-shell.js';
import { renderWrappedCanvas, downloadWrappedCard, copyWrappedCard } from '../wrapped-card.js';
import { mountReadingCalendar, renderCalendarCanvas, downloadCalendarPng, copyCalendarPng } from '../reading-calendar.js';
import { getSavedBgStyle, getSavedShowName, setSavedShowName, bgPickerHTML, bindBgPicker, canNativeShareFiles, shareCanvasPng, captionBoxHTML, bindCaptionBox } from '../share-kit.js';

const TIER_RANK = { S: 5, A: 4, B: 3, C: 2, D: 1 };

// Year-in-review & Wrapped Story Mode: full year breakdown — totals, YoY
// deltas, reading rhythm & longest streak, Crown Jewels cover shelf,
// superlatives/records, goals & series milestones, monthly pace, heatmap,
// format split, genres/authors/tags/moods/narrators, DNFs, sortable table,
// full-screen Story Mode, and theme-matched cover-art PNG card studio.
const currentYear = () => String(new Date().getFullYear());
const safeYear = (raw) => (/^\d{4}$/.test(String(raw || '')) ? String(raw) : currentYear());
const safeCover = (u) => (typeof u === 'string' && /^(https?:\/\/|\/)/.test(u) ? u : null);

function coverImg(url, title, cls = 'rev-cover') {
  const safe = safeCover(url);
  if (safe) return `<img class="${cls}" src="${esc(safe)}" alt="" loading="lazy">`;
  const ch = String(title || '?').trim().slice(0, 1).toUpperCase() || '?';
  return `<div class="${cls} rev-cover-ph" aria-hidden="true">${esc(ch)}</div>`;
}

function fmtShortDate(iso) {
  if (!iso || !/^\d{4}-\d{2}-\d{2}$/.test(iso)) return iso || '';
  const d = new Date(iso + 'T12:00:00Z');
  return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
}

function yoyBadge(prev) {
  if (!prev) return '';
  const parts = [];
  if (prev.words_pct != null) {
    const up = prev.words_pct >= 0;
    parts.push(`${up ? '↑' : '↓'} ${Math.abs(prev.words_pct)}% words`);
  }
  if (prev.books_delta) {
    parts.push(`${prev.books_delta > 0 ? '+' : ''}${prev.books_delta} book${Math.abs(prev.books_delta) === 1 ? '' : 's'}`);
  }
  if (!parts.length) return '';
  return `<span class="rev-yoy">${esc(parts.join(' · '))} vs ${esc(prev.year)}</span>`;
}

function goalTitle(g) {
  if (g.kind === 'series') return g.series_name || 'Series';
  if (g.kind === 'custom') return g.label || 'Custom goal';
  const labels = { books: 'Books', words: 'Words', pages: 'Pages', hours: 'Hours' };
  return labels[g.metric] || g.metric || 'Goal';
}

function goalProgressText(g) {
  if (g.kind === 'custom') return g.completed ? 'Done' : 'In progress';
  if (g.kind === 'series') return `${g.done || 0} / ${g.target || '?'} books`;
  if (g.metric === 'words') return `${fmtWords(g.done || 0)} / ${fmtWords(g.target || 0)}`;
  return `${fmtNum(g.done || 0)} / ${fmtNum(g.target || 0)}`;
}

// ---------- Share Card Studio (used from both Breakdown & Story closing slide) ----------
function mountShareStudio(container, yr, year) {
  let format = 'square';
  let showName = getSavedShowName(false);
  let bgStyle = getSavedBgStyle('theme');
  const canCopy = Boolean(navigator.clipboard?.write && typeof ClipboardItem !== 'undefined');
  const canShare = canNativeShareFiles();

  container.innerHTML = `
    <div class="wrapped-studio">
      <div class="wrapped-studio-controls">
        <div class="seg-group" role="group" aria-label="Card format">
          <button type="button" class="btn ghost seg-btn on" data-fmt="square">Square 1:1</button>
          <button type="button" class="btn ghost seg-btn" data-fmt="story">Story 9:16</button>
          <button type="button" class="btn ghost seg-btn" data-fmt="reading-order">Reading order</button>
          <button type="button" class="btn ghost seg-btn" data-fmt="calendar">Calendar</button>
        </div>
        ${bgPickerHTML(bgStyle)}
        ${yr.member_name ? `
        <label class="wrapped-chk"><input type="checkbox" id="ws-name"${showName ? ' checked' : ''}> Show my name</label>` : ''}
      </div>
      <div class="wrapped-preview-wrap" id="ws-preview"><div class="muted small">Rendering preview…</div></div>
      <div class="wrapped-studio-actions">
        ${canShare ? '<button type="button" class="btn" id="ws-share">📤 Share</button>' : ''}
        <button type="button" class="btn${canShare ? ' ghost' : ''}" id="ws-download">⬇ Download PNG</button>
        ${canCopy ? '<button type="button" class="btn ghost" id="ws-copy">📋 Copy image</button>' : ''}
      </div>
      ${captionBoxHTML({ defaultStats: true, defaultTags: true })}
    </div>`;

  let renderSeq = 0;
  let calCache = null;
  const loadCal = async () => {
    if (!calCache) calCache = await api('/stats/year/' + encodeURIComponent(year) + '/calendar');
    return calCache;
  };
  const renderCurrent = async () => (format === 'calendar'
    ? renderCalendarCanvas(await loadCal(), year, { showName, bgStyle })
    : renderWrappedCanvas(yr, year, { format, showName, bgStyle }));

  const preview = container.querySelector('#ws-preview');
  const refresh = async () => {
    const seq = ++renderSeq;
    preview.innerHTML = '<div class="muted small">Rendering preview…</div>';
    try {
      const canvas = await renderCurrent();
      if (seq !== renderSeq || !preview.isConnected) return;
      canvas.className = `wrapped-preview-canvas ${format === 'story' ? 'is-story' : (format === 'reading-order' || format === 'calendar') ? 'is-wall' : 'is-square'}`;
      preview.innerHTML = '';
      preview.appendChild(canvas);
    } catch {
      if (seq === renderSeq && preview.isConnected) {
        preview.innerHTML = '<div class="muted small">Preview unavailable — click Download PNG.</div>';
      }
    }
  };

  container.querySelectorAll('.seg-btn[data-fmt]').forEach((btn) => {
    btn.addEventListener('click', () => {
      format = btn.dataset.fmt;
      container.querySelectorAll('.seg-btn[data-fmt]').forEach((b) => b.classList.toggle('on', b === btn));
      refresh();
    });
  });
  bindBgPicker(container, (s) => { bgStyle = s; refresh(); });
  container.querySelector('#ws-name')?.addEventListener('change', (e) => {
    showName = e.target.checked;
    setSavedShowName(showName);
    refresh();
  });
  container.querySelector('#ws-share')?.addEventListener('click', guard(async () => {
    const canvas = await renderCurrent();
    const fname = format === 'calendar' ? `inkhearth-${year}-reading-calendar.png` : `inkhearth-${year}-wrapped-${format}.png`;
    await shareCanvasPng(canvas, fname, `${year} InkHearth Wrapped`);
  }));
  container.querySelector('#ws-download')?.addEventListener('click', guard(async () => {
    const ok = format === 'calendar'
      ? await downloadCalendarPng(await loadCal(), year, { showName, bgStyle })
      : await downloadWrappedCard(yr, year, { format, showName, bgStyle });
    if (ok) toast(format === 'calendar' ? `Saved ${year} Reading Calendar PNG` : `Saved ${year} Wrapped (${format})`);
  }));
  container.querySelector('#ws-copy')?.addEventListener('click', guard(async () => {
    try {
      const ok = format === 'calendar'
        ? await copyCalendarPng(await loadCal(), year, { showName, bgStyle })
        : await copyWrappedCard(yr, year, { format, showName, bgStyle });
      toast(ok ? 'Copied image to clipboard' : 'Copy not supported in this browser', !ok);
    } catch {
      toast('Could not copy image — try Download PNG', true);
    }
  }));
  bindCaptionBox(container, ({ stats, tags }) => {
    const t = yr.totals || {};
    const books = t.books || 0;
    const lines = [`${year} Year in Books — ${books} book${books === 1 ? '' : 's'} finished.`];
    if (stats) {
      const sBits = [];
      if (t.words > 0) sBits.push(`~${fmtWords(t.words)} words`);
      if (t.pages > 0) sBits.push(`${fmtNum(t.pages)} pages`);
      if (t.hours > 0) sBits.push(`${Math.round(t.hours * 10) / 10} hrs audio`);
      if (sBits.length) lines.push(sBits.join(' · '));
      const topAuthor = yr.authors?.[0]?.author;
      if (topAuthor) lines.push(`Top author: ${topAuthor}`);
    }
    if (tags) {
      lines.push('', `#bookstagram #yearinbooks #readingwrapped #${year}reads #inkhearth`);
    }
    return lines.join('\n');
  });
  refresh();
}

function openShareModal(yr, year) {
  openModal(`
    <h2 style="margin:0 0 6px">${esc(year)} Wrapped Card</h2>
    <p class="muted small" style="margin:0 0 14px">Rendered in your current InkHearth theme with your top book covers.</p>
    <div id="rev-share-studio"></div>`);
  const slot = $('#rev-share-studio');
  if (slot) mountShareStudio(slot, yr, year);
}

// ---------- Full Breakdown & Calendar Page (#review/YYYY[/calendar]) ----------
async function reviewView() {
  const segs = location.hash.split('/');
  const chosen = safeYear(segs[1]);
  if (segs[2] === 'story') return storyView(chosen);
  const mode = segs[2] === 'calendar' ? 'calendar' : 'breakdown';
  const [{ years }, yr] = await Promise.all([api('/stats'), api('/stats/year/' + encodeURIComponent(chosen))]);

  const options = [...new Set([...years.map((y) => y.year), currentYear()])]
    .sort((a, b) => b.localeCompare(a));
  const t = yr.totals;

  const headHTML = `
    <div class="rev-head">
      <h1>${esc(chosen)} in review</h1>
      <div class="toolbar" style="margin:0">
        <select id="rev-year" aria-label="Choose year">${options.map((y) =>
          `<option value="${y}" ${y === chosen ? 'selected' : ''}>${y}</option>`).join('')}</select>
        <div class="seg-group" role="group" aria-label="Review view">
          <button type="button" class="btn ghost seg-btn${mode === 'breakdown' ? ' on' : ''}" id="rev-tab-breakdown">📊 Breakdown</button>
          <button type="button" class="btn ghost seg-btn${mode === 'calendar' ? ' on' : ''}" id="rev-tab-calendar">📅 Calendar</button>
        </div>
        ${t.books_read > 0 ? `
          <button class="btn" id="story-go">▶ Play Wrapped Story</button>
          <button class="btn ghost" id="share-go">🖼 Share Card</button>` : ''}
      </div>
    </div>`;

  if (mode === 'calendar') {
    view.innerHTML = `${headHTML}<div id="rev-calendar-slot"></div>`;
    $('#rev-year')?.addEventListener('change', (e) => { location.hash = '#review/' + e.target.value + '/calendar'; });
    $('#rev-tab-breakdown')?.addEventListener('click', () => { location.hash = '#review/' + chosen; });
    $('#rev-tab-calendar')?.addEventListener('click', () => { location.hash = '#review/' + chosen + '/calendar'; });
    $('#story-go')?.addEventListener('click', guard(() => storyView(chosen, yr)));
    $('#share-go')?.addEventListener('click', () => openShareModal(yr, chosen));
    await mountReadingCalendar($('#rev-calendar-slot'), chosen);
    return;
  }

  const approx = t.any_estimated ? '≈' : '';
  const tiers = ['S', 'A', 'B', 'C', 'D'].map((k) => ({ k, n: yr.tiers[k] }));
  const h = yr.highlights || {};
  const bestMonth = h.best_month || [...yr.months].sort((a, b) => b.words - a.words)[0];
  const r = yr.rhythm || {};
  const ser = yr.series || {};
  const g = yr.goals || {};
  const persona = yr.persona;

  const superlatives = [];
  if (h.first_book) superlatives.push({ k: 'First finish', v: h.first_book.title, sub: fmtShortDate(h.first_book.finished), id: h.first_book.book_id, cover: h.first_book.cover_url });
  if (h.last_book && (!h.first_book || h.last_book.book_id !== h.first_book.book_id || h.last_book.finished !== h.first_book.finished)) {
    superlatives.push({ k: 'Latest finish', v: h.last_book.title, sub: fmtShortDate(h.last_book.finished), id: h.last_book.book_id, cover: h.last_book.cover_url });
  }
  if (h.longest) superlatives.push({ k: 'Longest book', v: h.longest.title, sub: `${fmtWords(h.longest.words)} words`, id: h.longest.book_id, cover: h.longest.cover_url });
  if (h.shortest) superlatives.push({ k: 'Shortest book', v: h.shortest.title, sub: `${fmtWords(h.shortest.words)} words`, id: h.shortest.book_id, cover: h.shortest.cover_url });
  if (h.fastest_read) superlatives.push({ k: 'Fastest read', v: h.fastest_read.title, sub: `${h.fastest_read.days} day${h.fastest_read.days === 1 ? '' : 's'} · ${fmtWords(h.fastest_read.words)} words`, id: h.fastest_read.book_id, cover: h.fastest_read.cover_url });
  if (h.oldest_pub && h.newest_pub && h.oldest_pub.published_year !== h.newest_pub.published_year) {
    superlatives.push({
      k: 'Time travel span',
      v: `${h.oldest_pub.published_year} → ${h.newest_pub.published_year}`,
      sub: `${h.newest_pub.published_year - h.oldest_pub.published_year} years apart (${h.oldest_pub.title})`,
      id: h.oldest_pub.book_id, cover: h.oldest_pub.cover_url,
    });
  } else if (h.oldest_pub) {
    superlatives.push({ k: 'Oldest published', v: h.oldest_pub.title, sub: `Published ${h.oldest_pub.published_year}`, id: h.oldest_pub.book_id, cover: h.oldest_pub.cover_url });
  }
  if (h.favorite_weekday) {
    superlatives.push({ k: 'Favorite finish day', v: h.favorite_weekday.label, sub: `${h.favorite_weekday.books} finish${h.favorite_weekday.books === 1 ? '' : 'es'}`, id: null, cover: null });
  }
  if (h.busiest_day && h.busiest_day.books >= 2) {
    superlatives.push({ k: 'Biggest day', v: fmtShortDate(h.busiest_day.date), sub: `${h.busiest_day.books} books · ${fmtWords(h.busiest_day.words)} words`, id: null, cover: null });
  }

  const hasGoalsOrSeries = (g.total > 0) || (ser.completed_in_year?.length > 0) || (ser.most_read?.length > 0);
  const favs = h.favorites || [];

  view.innerHTML = `
    ${headHTML}
    ${t.books_read === 0 ? `
      <div class="card"><p class="muted" style="margin:4px 0">Nothing was finished in ${esc(chosen)}.
      Memory-lane entries with just a year still count — log some via <a href="#memory">Memory lane</a>.</p></div>` : `

    ${persona ? `
    <div class="card rev-hero">
      <div class="rev-hero-left">
        <div class="rev-hero-kicker">${esc(chosen)} Reader Archetype ${yoyBadge(yr.prev_year)}</div>
        <div class="rev-hero-title"><span class="rev-hero-emoji" aria-hidden="true">${esc(persona.emoji)}</span> ${esc(persona.title)}</div>
        <p class="rev-hero-tag">${esc(persona.tagline)}</p>
        ${persona.traits?.length ? `<div class="rev-traits">${persona.traits.map((tr) => `<span class="pill">${esc(tr)}</span>`).join('')}</div>` : ''}
      </div>
      <div class="rev-hero-actions">
        <button class="btn" id="hero-story-go">▶ Launch Wrapped</button>
        <span class="muted small" style="text-align:center">${t.any_estimated ? '≈ estimated words' : 'exact word counts'}${t.any_unknown ? ' · some missing length' : ''}</span>
      </div>
    </div>` : ''}

    <div class="headline-cards">
      <div class="card big"><div class="k">Books finished</div><div class="v">${t.books_read}</div>
        <div class="sub">${t.dnfs} DNF${t.dnfs === 1 ? '' : 's'}${t.rereads ? ` · ${t.rereads} re-read${t.rereads === 1 ? '' : 's'}` : ''}</div></div>
      <div class="card big"><div class="k">Words read</div><div class="v">${approx}${fmtWords(t.words)}</div>
        <div class="sub">${t.words_per_day ? `${fmtWords(t.words_per_day)}/day` : ''}${bestMonth && bestMonth.words ? ` · peak ${bestMonth.label}` : ''}</div></div>
      <div class="card"><div class="k">Pages &amp; Audio</div><div class="v">${fmtNum(t.pages)} <span class="muted small">pp</span></div>
        <div class="sub">${fmtNum(Math.round(t.hours))} hrs listened · avg ${fmtWords(t.avg_words_per_book || 0)}/book</div></div>
      <div class="card"><div class="k">Rhythm &amp; Tiers</div><div class="v" style="letter-spacing:2px">
        ${tiers.map((x) => `<span class="badge tier-${x.k}" title="${x.k}: ${x.n}">${x.n}</span>`).join(' ')}</div>
        <div class="sub">${r.reading_days_count || 0} active day${r.reading_days_count === 1 ? '' : 's'}${r.longest_streak >= 2 ? ` · ${r.longest_streak}-day best streak` : ''}</div></div>
    </div>

    ${favs.length ? `
    <div class="card" style="margin-top:14px">
      <div class="k">Crown jewels <span class="muted small">(top-rated finishes of ${esc(chosen)})</span></div>
      <div class="rev-fav-strip">
        ${favs.map((b) => `
          <button type="button" class="rev-fav-card" data-book-id="${b.book_id}" title="${esc(b.title)} — ${esc(b.author || '')}">
            <div class="rev-fav-art">
              ${coverImg(b.cover_url, b.title, 'rev-fav-cover')}
              ${b.rating ? `<span class="badge tier-${b.rating} rev-fav-tier">${b.rating}</span>` : ''}
            </div>
            <div class="rev-fav-title">${esc(b.title)}</div>
            <div class="muted small rev-fav-author">${esc(b.author || '')}</div>
          </button>`).join('')}
      </div>
    </div>` : ''}

    ${superlatives.length ? `
    <div class="card" style="margin-top:14px">
      <div class="k">Highlights &amp; records</div>
      <div class="rev-records">
        ${superlatives.map((s) => `
          <div class="rev-rec ${s.id ? 'clickable' : ''}" ${s.id ? `data-book-id="${s.id}" tabindex="0" role="button"` : ''}>
            ${s.cover !== null ? coverImg(s.cover, s.v, 'rev-rec-cover') : ''}
            <div class="rev-rec-body">
              <div class="rev-rec-k">${esc(s.k)}</div>
              <div class="rev-rec-v">${esc(s.v)}</div>
              <div class="muted small">${esc(s.sub)}</div>
            </div>
          </div>`).join('')}
      </div>
    </div>` : ''}

    ${hasGoalsOrSeries ? `
    <div class="grid-2">
      <div class="card">
        <div class="k">Goals in ${esc(chosen)} ${g.total ? `<span class="muted small">(${g.completed}/${g.total} achieved)</span>` : ''}</div>
        ${g.total ? `
          <div class="rev-goals-list">
            ${g.items.map((item) => `
              <div class="rev-goal-row">
                ${progressRing(item.pct, { size: 46, stroke: 5 })}
                <div>
                  <div class="rev-goal-name">${esc(goalTitle(item))} ${item.completed ? '<span title="Completed">🏆</span>' : ''}</div>
                  <div class="muted small">${esc(goalProgressText(item))}</div>
                </div>
              </div>`).join('')}
          </div>` : `<div class="muted small">No goals were set for ${esc(chosen)}. <a href="#goals">Set goals</a></div>`}
      </div>
      <div class="card">
        <div class="k">Series milestones</div>
        ${ser.completed_in_year?.length ? `
          <div class="rev-series-done">
            ${ser.completed_in_year.map((s) => `<span class="pill rev-series-trophy">🏆 ${esc(s.series_name)}${s.total ? ` (${s.total})` : ''}</span>`).join('')}
          </div>` : ''}
        ${(ser.series_books || ser.standalone_books) ? `
          <div class="muted small" style="margin:6px 0 10px">${ser.series_books} in series · ${ser.standalone_books} standalone${ser.standalone_books === 1 ? '' : 's'}</div>` : ''}
        ${ser.most_read?.length
          ? hbars(ser.most_read.map((s) => ({ label: s.series_name, value: s.books })), { valueFmt: (n) => `${n} bk${n === 1 ? '' : 's'}` })
          : '<div class="muted small">All standalone reads this year.</div>'}
      </div>
    </div>` : ''}

    <div class="grid-2">
      <div class="card"><div class="k">Pace — words per month</div>${monthBars(yr.months)}</div>
      <div class="card"><div class="k">Format split <span class="muted small">(books)</span></div>${formatSplit(yr.formats)}</div>
    </div>
    ${yr.days?.length ? `
    <div class="card" style="margin-top:14px">
      <div class="k">Reading calendar <span class="muted small">(${r.finish_days_count || 0} finish day${r.finish_days_count === 1 ? '' : 's'}${r.reading_days_count > (r.finish_days_count || 0) ? ` · ${r.reading_days_count} total active days` : ''}${r.longest_streak >= 2 ? ` · best streak ${r.longest_streak}d (${fmtShortDate(r.streak_start)}–${fmtShortDate(r.streak_end)})` : ''})</span></div>
      ${heatmap(yr.days)}
    </div>` : ''}
    <div class="grid-2">
      <div class="card"><div class="k">Genres</div>${hbars(yr.genres.slice(0, 8).map((g2) => ({ label: g2.genre, value: g2.books })), { valueFmt: fmtNum })}</div>
      <div class="card"><div class="k">Authors <span class="muted small">(words; best first)</span></div>${hbars(yr.authors.slice(0, 8).map((a) => ({ label: a.avg_tier ? `${a.author} · ${a.avg_tier}` : a.author, value: a.words })), { valueFmt: fmtWords })}</div>
    </div>
    ${(yr.tags || []).length || (yr.moods || []).length ? `
    <div class="grid-2">
      <div class="card"><div class="k">Tags <span class="muted small">(words)</span></div>${(yr.tags || []).length
        ? hbars(yr.tags.slice(0, 8).map((x) => ({ label: x.tag, value: x.words })), { valueFmt: fmtWords })
        : '<div class="muted small">No tagged books this year.</div>'}</div>
      <div class="card"><div class="k">Moods <span class="muted small">(words)</span></div>${(yr.moods || []).length
        ? hbars(yr.moods.slice(0, 8).map((x) => ({ label: x.mood, value: x.words })), { valueFmt: fmtWords })
        : '<div class="muted small">No mood data this year.</div>'}</div>
    </div>` : ''}
    <div class="card" style="margin-top:14px">
      <div class="k">The books</div>
      <table class="lib-table" id="rev-books-table">
        <thead><tr>
          <th><span data-sort-label="title">Book</span> <span class="sort-alt" data-sort-alt="author" title="Sort by author">Author</span></th>
          <th>Tier</th>
          <th>Format</th>
          <th>Words</th>
          <th>Finished</th>
        </tr></thead>
        <tbody>${yr.top_books.map((b) => `
          <tr class="rev-row" data-id="${b.book_id}">
            <td data-v="${esc(b.title)}"><div class="rev-book-cell">${coverImg(b.cover_url, b.title, 'rev-mini-cover')}<div><div class="t">${esc(b.title)}${b.status === 'dnf' ? `<span class="badge-dnf" title="Did not finish${b.dnf_percent ? ` @ ${b.dnf_percent}%` : ''}">🚫 DNF</span>` : ''}</div><div class="muted small">${esc(b.author || '')}</div></div></div></td>
            <td data-v="${TIER_RANK[b.rating] || 0}">${b.rating ? tierBadge(b.rating) : '<span class="muted small">—</span>'}</td>
            <td class="muted small" data-v="${esc(b.format || '')}">${b.format === 'listened' ? '🎧' : '📖'}</td>
            <td class="muted small" data-v="${String(Math.round(b.words || 0)).padStart(9, '0')}">${fmtWords(b.words)}</td>
            <td class="muted small" data-v="${esc(b.finished || '')}">${esc(b.finished)}</td>
          </tr>`).join('')}</tbody>
      </table>
    </div>
    ${yr.narrators.length ? `
    <div class="card" style="margin-top:14px"><div class="k">Narrators <span class="muted small">(books · narration tier)</span></div>
      ${yr.narrators.map((n) => `<span class="pill" style="margin:0 6px 6px 0">${esc(n.name)} · ${n.books} · ${n.avg_tier || 'unrated'}</span>`).join('')}
    </div>` : ''}
    ${yr.dnfs.length ? `
    <div class="card" style="margin-top:14px"><div class="k">DNFs</div>
      ${yr.dnfs.map((d) => `<div class="rowline rev-dnf-row" data-book-id="${d.book_id}" style="cursor:pointer">${esc(d.title)} <span class="muted small">${esc(d.author || '')} — abandoned at ${d.dnf_percent || '?'}%</span></div>`).join('')}
    </div>` : ''}
  `}`;

  $('#rev-year')?.addEventListener('change', (e) => { location.hash = '#review/' + e.target.value; });
  $('#rev-tab-breakdown')?.addEventListener('click', () => { location.hash = '#review/' + chosen; });
  $('#rev-tab-calendar')?.addEventListener('click', () => { location.hash = '#review/' + chosen + '/calendar'; });
  $('#story-go')?.addEventListener('click', guard(() => storyView(chosen, yr)));
  $('#hero-story-go')?.addEventListener('click', guard(() => storyView(chosen, yr)));
  $('#share-go')?.addEventListener('click', () => openShareModal(yr, chosen));

  view.querySelectorAll('[data-book-id]').forEach((el) => {
    const open = () => bookModal(+el.dataset.bookId);
    el.addEventListener('click', open);
    if (el.getAttribute('role') === 'button') {
      el.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); open(); }
      });
    }
  });

  const booksTable = $('#rev-books-table');
  if (booksTable) {
    bindTableSort(booksTable, [
      { th: 0, ind: '[data-sort-label="title"]' },
      { th: 0, trigger: '[data-sort-alt="author"]', get: (cell) => cell.querySelector('.muted')?.textContent || '' },
      { th: 1, dir: 'desc' },
      { th: 2 },
      { th: 3, dir: 'desc', initial: true },
      { th: 4, dir: 'desc' },
    ]);
    booksTable.querySelector('tbody')?.addEventListener('click', (e) => {
      const tr = e.target.closest('tr.rev-row');
      if (tr) bookModal(+tr.dataset.id);
    });
  }
}

function formatSplit(f) {
  const r = f.read || { books: 0, words: 0, pages: 0 };
  const l = f.listened || { books: 0, words: 0, hours: 0 };
  const total = r.books + l.books;
  if (!total) return '<div class="muted small">No finished books.</div>';
  const pct = (n) => Math.round((n / total) * 100);
  return `<div class="split">
    <div class="split-bar"><div class="split-read" style="width:${pct(r.books)}%"></div><div class="split-listen" style="width:${pct(l.books)}%"></div></div>
    <div class="split-legend">
      <div><span class="dot read"></span>Read · ${r.books} (${pct(r.books)}%) · ${fmtNum(r.pages)} pages</div>
      <div><span class="dot listen"></span>Listened · ${l.books} (${pct(l.books)}%) · ${fmtNum(Math.round(l.hours))} hrs</div>
    </div></div>`;
}

// ---------- story mode (Wrapped-style, full-screen) ----------
function buildSlides(yr, year) {
  const t = yr.totals || {};
  if (!t.books_read) {
    return [{
      mood: 'intro',
      html: `
        <div class="story-kicker">${esc(year)} · InkHearth</div>
        <h1 class="story-h">A quiet chapter</h1>
        <p class="story-p">No finished books are logged for ${esc(year)} yet. Add past reads in Memory lane anytime.</p>
        <div style="display:flex;gap:10px;justify-content:center;flex-wrap:wrap;margin-top:20px">
          <button class="btn" id="story-breakdown">View breakdown</button>
          <a class="btn ghost" href="#memory">Open Memory lane</a>
        </div>`,
    }];
  }

  const approx = t.any_estimated ? '≈' : '';
  const h = yr.highlights || {};
  const r = yr.rhythm || {};
  const ser = yr.series || {};
  const g = yr.goals || {};
  const bestMonth = h.best_month || [...yr.months].sort((a, b) => b.words - a.words)[0];
  const top5 = [...yr.top_books].sort((a, b) => b.words - a.words).slice(0, 5);
  const topNarr = [...yr.narrators].sort((a, b) => b.books - a.books)[0];
  const favs = h.favorites || [];

  const slides = [];

  // 1. Opening reveal
  slides.push({
    mood: 'intro',
    html: `
      <div class="story-kicker">${esc(year)} Wrapped · InkHearth</div>
      <h1 class="story-h story-big-num">${t.books_read} book${t.books_read === 1 ? '' : 's'}</h1>
      <p class="story-p">${approx}<strong>${fmtWords(t.words)}</strong> words${t.dnfs ? ` — plus ${t.dnfs} DNF${t.dnfs === 1 ? '' : 's'} left behind` : ' — not a single DNF'}.</p>
      ${yr.prev_year ? `<div style="margin-top:14px">${yoyBadge(yr.prev_year)}</div>` : ''}
      ${t.rereads ? `<p class="muted small" style="margin-top:12px">Including ${t.rereads} comfort re-read${t.rereads === 1 ? '' : 's'}.</p>` : ''}`,
  });

  // 2. Monthly pace
  if (bestMonth?.words > 0) {
    slides.push({
      mood: 'pace',
      html: `
        <div class="story-kicker">The pace</div>
        <h1 class="story-h">${esc(bestMonth.label)} was your peak</h1>
        <p class="story-p">${fmtWords(bestMonth.words)} words across ${bestMonth.books} book${bestMonth.books === 1 ? '' : 's'}${h.favorite_weekday ? ` · favorite finish day: <strong>${esc(h.favorite_weekday.label)}</strong>` : ''}.</p>
        <div class="story-chart">${monthBars(yr.months)}</div>`,
    });
  }

  // 3. Rhythm & streak
  if (r.reading_days_count > 0) {
    slides.push({
      mood: 'rhythm',
      html: `
        <div class="story-kicker">The rhythm</div>
        <h1 class="story-h">${r.reading_days_count} active day${r.reading_days_count === 1 ? '' : 's'}</h1>
        <p class="story-p">${r.longest_streak >= 2
          ? `Longest streak: <strong>${r.longest_streak} days</strong> (${esc(fmtShortDate(r.streak_start))} – ${esc(fmtShortDate(r.streak_end))}).`
          : `${r.finish_days_count || 0} day${r.finish_days_count === 1 ? '' : 's'} with a finish.`}</p>
        <div class="story-chart">${heatmap(yr.days)}</div>`,
    });
  }

  // 4. How you read (format split)
  const readB = yr.formats?.read?.books || 0;
  const listenB = yr.formats?.listened?.books || 0;
  if (readB + listenB > 0) {
    const headline = readB && listenB
      ? (listenB > readB ? 'Mostly headphones, plenty of pages' : readB > listenB ? 'Eyes on the page, ears on the road' : 'A perfect 50 / 50 split')
      : (listenB ? 'All audiobooks, all year' : 'Pure page-turning');
    slides.push({
      mood: 'format',
      html: `
        <div class="story-kicker">How you read</div>
        <h1 class="story-h">${headline}</h1>
        <div class="story-chart">${formatSplit(yr.formats)}</div>
        <p class="muted small" style="margin-top:14px">Average book length: ${fmtWords(t.avg_words_per_book || 0)} words (${fmtNum(t.avg_pages_per_book || 0)} pages)</p>`,
    });
  }

  // 5. Crown Jewels (cover gallery of S/A favorites)
  if (favs.length) {
    slides.push({
      mood: 'crown',
      html: `
        <div class="story-kicker">Crown jewels</div>
        <h1 class="story-h">The ones that stayed with you</h1>
        <div class="story-covers">
          ${favs.slice(0, 6).map((b) => `
            <div class="story-cover-card">
              <div class="story-cover-wrap">
                ${coverImg(b.cover_url, b.title, 'story-cover-img')}
                ${b.rating ? `<span class="badge tier-${b.rating} rev-fav-tier">${b.rating}</span>` : ''}
              </div>
              <div class="story-cover-title">${esc(b.title)}</div>
            </div>`).join('')}
        </div>`,
    });
  }

  // 6. The heavyweights (with cover thumbnails)
  if (top5.length) {
    slides.push({
      mood: 'heavy',
      html: `
        <div class="story-kicker">The heavyweights</div>
        <h1 class="story-h">Your biggest reads</h1>
        <div class="story-list">
          ${top5.map((b, idx) => `
            <div class="story-row">
              <span class="story-rank">#${idx + 1}</span>
              ${coverImg(b.cover_url, b.title, 'rev-mini-cover')}
              <span style="min-width:0;flex:1"><strong>${esc(b.title)}</strong> <span class="muted small">${esc(b.author || '')}</span><br>
              <span class="muted small">${fmtWords(b.words)} words${b.rating ? ` · ${b.rating}-tier` : ''}</span></span>
            </div>`).join('')}
        </div>`,
    });
  }

  // 7. Verdicts, genres & moods
  slides.push({
    mood: 'verdict',
    html: `
      <div class="story-kicker">The verdicts</div>
      <h1 class="story-h">How you ranked them</h1>
      <div class="story-tiers">${['S', 'A', 'B', 'C', 'D'].map((k) =>
        `<span class="badge tier-${k}" title="${k}: ${yr.tiers[k]}">${k} · ${yr.tiers[k]}</span>`).join(' ')}</div>
      <p class="story-p" style="margin-top:16px">${yr.genres[0] ? `Top genre: <strong>${esc(yr.genres[0].genre)}</strong> (${yr.genres[0].books} book${yr.genres[0].books === 1 ? '' : 's'}).` : ''}</p>
      ${yr.moods?.length ? `<div class="story-pills">${yr.moods.slice(0, 5).map((m) => `<span class="pill">${esc(m.mood)}</span>`).join('')}</div>` : ''}`,
  });

  // 8. Favorite authors & voice of the year
  if (yr.authors?.length || topNarr) {
    const topAuths = yr.authors.slice(0, 3);
    slides.push({
      mood: 'voices',
      html: `
        <div class="story-kicker">Authors &amp; voices</div>
        <h1 class="story-h">${esc(topAuths[0]?.author || topNarr?.name || '')}</h1>
        <p class="story-p">${topAuths[0] ? `Led your shelf with <strong>${fmtWords(topAuths[0].words)}</strong> words across ${topAuths[0].books} book${topAuths[0].books === 1 ? '' : 's'}${topAuths[0].avg_tier ? ` (avg ${topAuths[0].avg_tier}-tier)` : ''}.` : ''}</p>
        ${topAuths.length > 1 ? `<div class="story-pills" style="margin-top:10px">${topAuths.slice(1).map((a) => `<span class="pill">${esc(a.author)} · ${fmtWords(a.words)}</span>`).join('')}</div>` : ''}
        ${topNarr ? `<p class="story-p" style="margin-top:18px">🎧 Voice of the year: <strong>${esc(topNarr.name)}</strong> (${topNarr.books} book${topNarr.books === 1 ? '' : 's'}${topNarr.avg_tier ? ` · ${topNarr.avg_tier}-tier narration` : ''}).</p>` : ''}`,
    });
  }

  // 9. Series & goals milestones (only if present)
  if (g.total > 0 || ser.completed_in_year?.length > 0 || ser.most_read?.length > 0) {
    slides.push({
      mood: 'goals',
      html: `
        <div class="story-kicker">Milestones</div>
        <h1 class="story-h">${g.total ? `${g.completed} of ${g.total} goals achieved` : `${ser.completed_in_year?.length ? `${ser.completed_in_year.length} series completed` : `Most-read: ${ser.most_read[0].series_name}`}`}</h1>
        ${ser.completed_in_year?.length ? `<div class="story-pills" style="margin:12px 0">${ser.completed_in_year.map((s) => `<span class="pill rev-series-trophy">🏆 ${esc(s.series_name)}</span>`).join('')}</div>` : ''}
        ${g.total ? `<div class="story-goals">${g.items.slice(0, 4).map((item) => `
          <div class="story-goal-chip">${progressRing(item.pct, { size: 52, stroke: 5 })}<span><strong>${esc(goalTitle(item))}</strong><br><span class="muted small">${esc(goalProgressText(item))}</span></span></div>`).join('')}</div>` : ''}
        ${!g.total && ser.most_read?.length ? `<p class="story-p">Top series: <strong>${esc(ser.most_read[0].series_name)}</strong> (${ser.most_read[0].books} book${ser.most_read[0].books === 1 ? '' : 's'}).</p>` : ''}`,
    });
  }

  // 10. Records & superlatives (only if at least 2 records exist)
  const recs = [];
  if (h.first_book) recs.push(['First finish', `${h.first_book.title} (${fmtShortDate(h.first_book.finished)})`]);
  if (h.last_book && (!h.first_book || h.last_book.book_id !== h.first_book.book_id)) recs.push(['Latest finish', `${h.last_book.title} (${fmtShortDate(h.last_book.finished)})`]);
  if (h.fastest_read) recs.push(['Fastest read', `${h.fastest_read.title} — ${h.fastest_read.days} day${h.fastest_read.days === 1 ? '' : 's'}`]);
  if (h.longest && h.shortest) recs.push(['Range', `${fmtWords(h.shortest.words)} (${h.shortest.title}) → ${fmtWords(h.longest.words)} (${h.longest.title})`]);
  if (h.oldest_pub && h.newest_pub && h.oldest_pub.published_year !== h.newest_pub.published_year) {
    recs.push(['Time travel', `${h.oldest_pub.published_year} (${h.oldest_pub.title}) → ${h.newest_pub.published_year}`]);
  }
  if (recs.length >= 2) {
    slides.push({
      mood: 'records',
      html: `
        <div class="story-kicker">Bookends &amp; records</div>
        <h1 class="story-h">Your ${esc(year)} milestones</h1>
        <div class="story-list">
          ${recs.slice(0, 5).map(([k, v]) => `
            <div class="story-row">
              <span class="story-rec-label">${esc(k)}</span>
              <span style="min-width:0;flex:1">${esc(v)}</span>
            </div>`).join('')}
        </div>`,
    });
  }

  // 11. Reader Archetype reveal
  if (yr.persona) {
    slides.push({
      mood: 'persona',
      html: `
        <div class="story-kicker">Your ${esc(year)} archetype</div>
        <div class="story-archetype-emoji" aria-hidden="true">${esc(yr.persona.emoji)}</div>
        <h1 class="story-h">${esc(yr.persona.title)}</h1>
        <p class="story-p">${esc(yr.persona.tagline)}</p>
        ${yr.persona.traits?.length ? `<div class="story-pills" style="margin-top:16px">${yr.persona.traits.map((tr) => `<span class="pill">${esc(tr)}</span>`).join('')}</div>` : ''}`,
    });
  }

  // 12. Closing wrap + live Share Card Studio
  slides.push({
    mood: 'wrap',
    isWrap: true,
    html: `
      <div class="story-kicker">That's a wrap</div>
      <h1 class="story-h">${esc(year)}, you showed up.</h1>
      <p class="story-p">${approx}${fmtWords(t.words)} words · ${fmtNum(t.pages)} pages · ${fmtNum(Math.round(t.hours))} hrs listened.</p>
      <div id="story-share-studio" style="margin-top:14px"></div>
      <div style="margin-top:12px"><button class="btn ghost" id="story-breakdown">Full breakdown</button></div>`,
  });

  return slides;
}

async function storyView(rawYear, preloadedYr = null) {
  const year = safeYear(rawYear);
  const yr = preloadedYr || await api('/stats/year/' + encodeURIComponent(year));
  const slides = buildSlides(yr, year);
  const prevFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const openedDirectly = location.hash.endsWith('/story');

  // Remove any stale overlay before mounting a fresh one.
  document.getElementById('story-overlay')?.remove();

  const overlay = document.createElement('div');
  overlay.id = 'story-overlay';
  overlay.setAttribute('role', 'dialog');
  overlay.setAttribute('aria-modal', 'true');
  overlay.setAttribute('aria-label', `${year} Wrapped Story`);
  overlay.dataset.mood = slides[0].mood || 'intro';
  overlay.innerHTML = `
    <div class="story-progress" role="tablist" aria-label="Story progress">
      ${slides.map((_, idx) => `<button type="button" class="story-seg ${idx === 0 ? 'active' : ''}" data-i="${idx}" aria-label="Slide ${idx + 1} of ${slides.length}"></button>`).join('')}
    </div>
    <div class="story-counter muted small">1 / ${slides.length}</div>
    <div class="story-stage"><div class="story-slide">${slides[0].html}</div></div>
    <button type="button" class="story-nav prev" aria-label="Previous slide">‹</button>
    <button type="button" class="story-nav next" aria-label="Next slide">›</button>
    <button type="button" class="story-close" aria-label="Close">✕</button>
    <div class="story-hint muted small">tap edges, swipe, or use ← →</div>`;
  document.body.classList.add('story-open');
  document.body.appendChild(overlay);

  let i = 0;
  const stage = overlay.querySelector('.story-stage');
  const segs = [...overlay.querySelectorAll('.story-seg')];
  const counter = overlay.querySelector('.story-counter');
  const prevBtn = overlay.querySelector('.story-nav.prev');
  const nextBtn = overlay.querySelector('.story-nav.next');

  const close = ({ navigateBack = true } = {}) => {
    window.removeEventListener('hashchange', onHashChange);
    document.body.classList.remove('story-open');
    overlay.remove();
    if (navigateBack && openedDirectly) {
      location.hash = '#review/' + year;
    } else if (prevFocus?.isConnected) {
      prevFocus.focus();
    }
  };
  const onHashChange = () => close({ navigateBack: false });
  window.addEventListener('hashchange', onHashChange);

  const show = (n) => {
    i = Math.max(0, Math.min(slides.length - 1, n));
    const s = slides[i];
    overlay.dataset.mood = s.mood || 'intro';
    stage.innerHTML = `<div class="story-slide">${s.html}</div>`;
    stage.scrollTop = 0;
    counter.textContent = `${i + 1} / ${slides.length}`;
    segs.forEach((seg, idx) => {
      seg.classList.toggle('done', idx < i);
      seg.classList.toggle('active', idx === i);
    });
    prevBtn.disabled = i === 0;
    nextBtn.setAttribute('aria-label', i === slides.length - 1 ? 'Finish story' : 'Next slide');
    stage.querySelector('#story-breakdown')?.addEventListener('click', () => {
      close({ navigateBack: false });
      location.hash = '#review/' + year;
    });
    if (s.isWrap) {
      const slot = stage.querySelector('#story-share-studio');
      if (slot) mountShareStudio(slot, yr, year);
    }
  };

  const move = (d) => {
    if (d > 0 && i === slides.length - 1) return close();
    if (d < 0 && i === 0) return;
    show(i + d);
  };

  show(0);
  overlay.querySelector('.story-close').addEventListener('click', () => close());
  prevBtn.addEventListener('click', () => move(-1));
  nextBtn.addEventListener('click', () => move(1));
  segs.forEach((seg) => seg.addEventListener('click', () => show(+seg.dataset.i)));

  // Tap left/right edges to advance/go back when not clicking interactive controls.
  overlay.addEventListener('click', (e) => {
    if (e.target.closest('button, a, input, label, canvas, .story-progress')) return;
    const x = e.clientX / window.innerWidth;
    if (x < 0.24) move(-1);
    else if (x > 0.76) move(1);
  });

  overlay.addEventListener('keydown', (e) => {
    if (e.key === 'Tab') { trapFocus(overlay, e); return; }
    if (e.key === 'Escape') close();
    else if (e.key === 'ArrowRight') move(1);
    else if (e.key === 'ArrowLeft') move(-1);
    else if (e.key === ' ' && !e.target.closest('button, input, a')) {
      e.preventDefault();
      move(1);
    }
  });
  overlay.tabIndex = -1;
  overlay.focus();

  let touchX = null;
  let touchY = null;
  overlay.addEventListener('touchstart', (e) => {
    touchX = e.touches[0].clientX;
    touchY = e.touches[0].clientY;
  }, { passive: true });
  overlay.addEventListener('touchend', (e) => {
    if (touchX === null) return;
    const dx = e.changedTouches[0].clientX - touchX;
    const dy = e.changedTouches[0].clientY - touchY;
    if (Math.abs(dx) > 44 && Math.abs(dx) > Math.abs(dy) * 1.2) move(dx < 0 ? 1 : -1);
    touchX = null;
    touchY = null;
  }, { passive: true });
}

registerRoute('#review/', reviewView);
registerRoute('#review', reviewView);
