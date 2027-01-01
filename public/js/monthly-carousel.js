// 4-Slide Monthly Wrap-Up Instagram Carousel Studio (1080x1350, 4:5 Feed).
// Slide 1: Cover Grid with S-D tier badges + headline stats
// Slide 2: Single-Month Vacation-Line Reading Calendar
// Slide 3: Book of the Month Spotlight (user-selectable override)
// Slide 4: Monthly Stats, Format Split & Tier Breakdown
import { esc, fmtWords, fmtNum, guard, toast } from './ui.js';
import { openModal } from './modal-shell.js';
import {
  FONT, IG_FEED, TIER_COLORS,
  getSavedBgStyle, getSavedShowName, setSavedShowName,
  coverProxySrc, loadImage, paletteForStyle,
  roundRect, fitText, wrapLines, drawBackdrop, drawCoverTile, drawBrandFooter,
  bgPickerHTML, bindBgPicker, canNativeShareFiles, canCopyImage,
  shareCanvasPng, downloadCanvasPng, copyCanvasPng,
  captionBoxHTML, bindCaptionBox,
} from './share-kit.js';

const MONTHS = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December',
];
const TIER_SCORE = { S: 5, A: 4, B: 3, C: 2, D: 1 };
const TIER_LABEL = { S: 'S Tier · Loved it', A: 'A Tier · Excellent', B: 'B Tier · Liked it', C: 'C Tier · Fine', D: 'D Tier · Disliked' };

function monthTotals(items) {
  let words = 0, pages = 0, hours = 0, anyEst = false;
  for (const it of items) {
    words += it.words || 0;
    if (it.words_estimated) anyEst = true;
    pages += it.pages || 0;
    hours += it.hours || 0;
  }
  return { books: items.length, words, anyEst, pages, hours: Math.round(hours * 10) / 10 };
}

function drawSlideDots(ctx, W, y, activeIdx, pal) {
  const gap = 14;
  const totalW = 4 * 10 + 3 * gap;
  let x = (W - totalW) / 2;
  for (let i = 0; i < 4; i++) {
    ctx.beginPath();
    ctx.arc(x + 5, y, i === activeIdx ? 6 : 4, 0, Math.PI * 2);
    ctx.fillStyle = i === activeIdx ? pal.accent : pal.line;
    ctx.fill();
    x += 10 + gap;
  }
}

// ---------- Slide 1: Month Cover Grid ----------
async function renderMonthGridSlide(calData, year, monthIndex, monthItems, { showName = true, bgStyle = 'theme' } = {}) {
  const W = IG_FEED.w;
  const H = IG_FEED.h;
  const pad = IG_FEED.pad;
  const pal = paletteForStyle(bgStyle);
  const moName = MONTHS[monthIndex] || 'Month';
  const mt = monthTotals(monthItems);

  const shown = monthItems.slice(0, 12);
  const images = await Promise.all(shown.map((it) => loadImage(coverProxySrc(it.cover_url))));
  const blurImg = images.find(Boolean) || null;

  const canvas = document.createElement('canvas');
  canvas.width = W;
  canvas.height = H;
  const ctx = canvas.getContext('2d');

  drawBackdrop(ctx, W, H, pal, { style: bgStyle, blurImg });

  // Header
  ctx.textAlign = 'left';
  ctx.fillStyle = pal.accent;
  ctx.font = `700 20px ${FONT}`;
  const kicker = showName && calData?.member_name
    ? `${calData.member_name.toUpperCase()} · MONTHLY WRAP-UP`
    : 'INKHEARTH · MONTHLY WRAP-UP';
  ctx.fillText(kicker, pad, pad + 26);

  ctx.fillStyle = pal.text;
  ctx.font = `800 58px ${FONT}`;
  ctx.fillText(`${moName} ${year}`, pad, pad + 90);

  // 3-stat pill strip
  const innerW = W - pad * 2;
  const approx = mt.anyEst ? '≈' : '';
  const fmtParts = [];
  if (mt.pages > 0) fmtParts.push(`${fmtNum(mt.pages)} pp`);
  if (mt.hours > 0) fmtParts.push(`${mt.hours} hrs`);
  const pills = [
    { k: 'BOOKS', v: String(mt.books) },
    { k: 'WORDS READ', v: mt.words > 0 ? `${approx}${fmtWords(mt.words)}` : '—' },
    { k: 'PAGES & AUDIO', v: fmtParts.join(' · ') || '—' },
  ];
  const pGap = 16;
  const pW = (innerW - pGap * 2) / 3;
  const pY = pad + 112;
  const pH = 74;
  pills.forEach((p, idx) => {
    const px = pad + idx * (pW + pGap);
    roundRect(ctx, px, pY, pW, pH, 14);
    ctx.fillStyle = pal.panel;
    ctx.fill();
    ctx.strokeStyle = pal.line;
    ctx.lineWidth = 1.5;
    ctx.stroke();
    ctx.textAlign = 'left';
    ctx.fillStyle = pal.muted;
    ctx.font = `700 13px ${FONT}`;
    ctx.fillText(p.k, px + 18, pY + 26);
    ctx.fillStyle = pal.text;
    ctx.font = `800 25px ${FONT}`;
    ctx.fillText(fitText(ctx, p.v, pW - 34), px + 18, pY + 58);
  });

  // Adaptive cover grid with S-D tier badges
  const gridTop = pY + pH + 34;
  const gridBottom = H - 106;
  const gridH = gridBottom - gridTop;
  const n = shown.length;
  const cols = n <= 1 ? 1 : n <= 2 ? 2 : n <= 6 ? 3 : 4;
  const rows = Math.max(1, Math.ceil(n / cols));
  const gap = cols === 4 ? 18 : 24;
  const maxCW = Math.floor((innerW - (cols - 1) * gap) / cols);
  const maxCH = Math.floor((gridH - (rows - 1) * gap) / rows);
  const cw = Math.min(maxCW, Math.floor(maxCH / 1.5), 340);
  const ch = Math.round(cw * 1.5);
  const usedH = rows * ch + (rows - 1) * gap;
  const startY = gridTop + Math.max(0, Math.round((gridH - usedH) / 2));

  shown.forEach((it, idx) => {
    const row = Math.floor(idx / cols);
    const col = idx % cols;
    const itemsInRow = row === rows - 1 ? (n - row * cols) : cols;
    const rowW = itemsInRow * cw + (itemsInRow - 1) * gap;
    const rowX = Math.round((W - rowW) / 2);
    const x = rowX + col * (cw + gap);
    const y = startY + row * (ch + gap);

    drawCoverTile(ctx, images[idx], it, x, y, cw, ch, pal, { radius: 14, shadow: true });

    if (it.rating) {
      const bSize = Math.max(30, Math.round(cw * 0.19));
      const bx = x + cw - bSize - 10;
      const by = y + 10;
      roundRect(ctx, bx, by, bSize, bSize, 9);
      ctx.fillStyle = TIER_COLORS[it.rating] || pal.accent;
      ctx.fill();
      ctx.textAlign = 'center';
      ctx.fillStyle = '#ffffff';
      ctx.font = `900 ${Math.round(bSize * 0.56)}px ${FONT}`;
      ctx.fillText(it.rating, bx + bSize / 2, by + bSize * 0.7);
    }
  });

  drawSlideDots(ctx, W, H - 72, 0, pal);
  drawBrandFooter(ctx, W, H - 36, pal);
  return canvas;
}

// ---------- Slide 3: Book of the Month Spotlight ----------
async function renderBookOfMonthSlide(calData, year, monthIndex, book, { showName = true, bgStyle = 'theme' } = {}) {
  const W = IG_FEED.w;
  const H = IG_FEED.h;
  const pad = 74;
  const contentW = W - pad * 2;
  const pal = paletteForStyle(bgStyle);
  const moName = MONTHS[monthIndex] || 'Month';

  const img = await loadImage(coverProxySrc(book?.cover_url));
  const canvas = document.createElement('canvas');
  canvas.width = W;
  canvas.height = H;
  const ctx = canvas.getContext('2d');

  drawBackdrop(ctx, W, H, pal, { style: bgStyle, blurImg: img });

  // Header
  ctx.textAlign = 'center';
  ctx.fillStyle = pal.accent;
  ctx.font = `700 21px ${FONT}`;
  const kicker = showName && calData?.member_name
    ? `${calData.member_name.toUpperCase()} · BOOK OF THE MONTH`
    : 'BOOK OF THE MONTH';
  ctx.fillText(kicker, W / 2, 74);

  ctx.fillStyle = pal.muted;
  ctx.font = `600 22px ${FONT}`;
  ctx.fillText(`${moName} ${year}`, W / 2, 108);

  if (!book) {
    drawSlideDots(ctx, W, H - 72, 2, pal);
    drawBrandFooter(ctx, W, H - 36, pal);
    return canvas;
  }

  const hasNote = Boolean(book.notes && book.notes.trim());
  const cw = hasNote ? 290 : 340;
  const ch = Math.round(cw * 1.5);
  let yCur = 136;
  drawCoverTile(ctx, img, book, Math.round((W - cw) / 2), yCur, cw, ch, pal, { radius: 20, shadow: true });
  yCur += ch + 44;

  // Title + Author
  ctx.textAlign = 'center';
  ctx.fillStyle = pal.text;
  ctx.font = `800 40px ${FONT}`;
  for (const ln of wrapLines(ctx, book.title || 'Untitled', contentW, 2)) {
    ctx.fillText(ln, W / 2, yCur);
    yCur += 48;
  }
  if (book.author) {
    ctx.fillStyle = pal.muted;
    ctx.font = `500 25px ${FONT}`;
    ctx.fillText(fitText(ctx, book.author, contentW), W / 2, yCur + 2);
    yCur += 36;
  }
  if (book.series_name) {
    const ser = book.series_order != null ? `${book.series_name} #${book.series_order}` : book.series_name;
    ctx.fillStyle = pal.accent;
    ctx.font = `600 20px ${FONT}`;
    ctx.fillText(fitText(ctx, ser, contentW), W / 2, yCur + 2);
    yCur += 32;
  }

  // Tier pill
  if (book.rating) {
    yCur += 10;
    const lbl = TIER_LABEL[book.rating] || `Tier ${book.rating}`;
    ctx.font = `700 22px ${FONT}`;
    const bw = Math.round(ctx.measureText(lbl).width + 44);
    roundRect(ctx, (W - bw) / 2, yCur, bw, 46, 23);
    ctx.fillStyle = TIER_COLORS[book.rating] || pal.accent;
    ctx.fill();
    ctx.fillStyle = '#ffffff';
    ctx.fillText(lbl, W / 2, yCur + 30);
    yCur += 64;
  }

  // Stats
  const statBits = [
    book.format === 'listened' ? '🎧 Listened' : '📖 Read',
    book.days > 1 ? `${book.days} days` : null,
    book.words > 0 ? `${book.words_estimated ? '≈' : ''}${fmtWords(book.words)} words` : null,
    book.format === 'listened' && book.hours > 0 ? `${book.hours} hrs` : (book.pages > 0 ? `${fmtNum(book.pages)} pp` : null),
  ].filter(Boolean);
  if (statBits.length) {
    ctx.fillStyle = pal.muted;
    ctx.font = `600 21px ${FONT}`;
    ctx.fillText(fitText(ctx, statBits.join('  ·  '), contentW), W / 2, yCur + 12);
    yCur += 42;
  }

  // Public note pull-quote if available
  if (hasNote) {
    const availH = (H - 110) - yCur;
    if (availH >= 100) {
      const qPadX = 28, qPadY = 20, qFont = 22;
      ctx.font = `italic 500 ${qFont}px ${FONT}`;
      const maxLines = Math.max(2, Math.min(4, Math.floor((availH - qPadY * 2) / (qFont * 1.38))));
      const lines = wrapLines(ctx, `“${book.notes.trim()}”`, contentW - qPadX * 2, maxLines);
      const boxH = lines.length * (qFont * 1.38) + qPadY * 2;
      roundRect(ctx, pad, yCur + 8, contentW, boxH, 16);
      ctx.fillStyle = pal.panel;
      ctx.fill();
      ctx.strokeStyle = pal.line;
      ctx.lineWidth = 1.5;
      ctx.stroke();
      ctx.fillStyle = pal.text;
      lines.forEach((ln, idx) => ctx.fillText(ln, W / 2, yCur + 8 + qPadY + qFont + idx * (qFont * 1.38)));
    }
  }

  drawSlideDots(ctx, W, H - 72, 2, pal);
  drawBrandFooter(ctx, W, H - 36, pal);
  return canvas;
}

// ---------- Slide 4: Monthly Stats, Format Split & Tier Breakdown ----------
async function renderMonthStatsSlide(calData, year, monthIndex, monthItems, { showName = true, bgStyle = 'theme' } = {}) {
  const W = IG_FEED.w;
  const H = IG_FEED.h;
  const pad = IG_FEED.pad;
  const innerW = W - pad * 2;
  const pal = paletteForStyle(bgStyle);
  const moName = MONTHS[monthIndex] || 'Month';
  const mt = monthTotals(monthItems);
  const approx = mt.anyEst ? '≈' : '';

  const firstCover = monthItems.find((i) => i.cover_url)?.cover_url;
  const blurImg = bgStyle === 'blur' ? await loadImage(coverProxySrc(firstCover)) : null;

  const canvas = document.createElement('canvas');
  canvas.width = W;
  canvas.height = H;
  const ctx = canvas.getContext('2d');
  drawBackdrop(ctx, W, H, pal, { style: bgStyle, blurImg });

  // Header
  ctx.textAlign = 'left';
  ctx.fillStyle = pal.accent;
  ctx.font = `700 20px ${FONT}`;
  const kicker = showName && calData?.member_name
    ? `${calData.member_name.toUpperCase()} · MONTHLY STATS`
    : 'INKHEARTH · MONTHLY STATS';
  ctx.fillText(kicker, pad, pad + 26);

  ctx.fillStyle = pal.text;
  ctx.font = `800 54px ${FONT}`;
  ctx.fillText(`${moName} ${year} by the Numbers`, pad, pad + 88);

  // Aggregate objective stats: format split, pace, records, tiers
  let readBooks = 0, listenBooks = 0, readPages = 0, listenHours = 0;
  const tiers = { S: 0, A: 0, B: 0, C: 0, D: 0 };
  let longest = null;
  let fastest = null;
  const spans = monthItems.filter((it) => it.span_source !== 'finish_only' && it.days > 0);
  const avgDays = spans.length ? Math.round((spans.reduce((s, it) => s + it.days, 0) / spans.length) * 10) / 10 : null;

  for (const it of monthItems) {
    if (it.format === 'listened') { listenBooks++; listenHours += it.hours || 0; }
    else { readBooks++; readPages += it.pages || 0; }
    if (it.rating && it.rating in tiers) tiers[it.rating]++;
    if ((it.words || 0) > 0 && (!longest || it.words > longest.words)) longest = it;
    if (it.status === 'finished' && it.span_source !== 'finish_only' && (it.words || 0) >= 15_000) {
      if (!fastest || it.days < fastest.days || (it.days === fastest.days && it.words > fastest.words)) fastest = it;
    }
  }

  let yCur = pad + 124;

  // 1) Headline 2×2 Metrics Grid
  const avgWords = mt.books ? Math.round(mt.words / mt.books) : 0;
  const metrics = [
    { k: 'BOOKS', v: String(mt.books), sub: `${readBooks} read · ${listenBooks} listened` },
    { k: 'WORDS READ', v: mt.words > 0 ? `${approx}${fmtWords(mt.words)}` : '—', sub: avgWords > 0 ? `avg ${approx}${fmtWords(avgWords)} / book` : '' },
    { k: 'PAGES READ', v: readPages > 0 ? fmtNum(readPages) : '—', sub: readBooks ? `across ${readBooks} book${readBooks === 1 ? '' : 's'}` : 'no print/ebook reads' },
    { k: 'AUDIO LISTENED', v: listenHours > 0 ? `${Math.round(listenHours * 10) / 10} hrs` : '—', sub: listenBooks ? `across ${listenBooks} audiobook${listenBooks === 1 ? '' : 's'}` : 'no audiobooks' },
  ];
  const mGap = 20;
  const mW = (innerW - mGap) / 2;
  const mH = 148;
  metrics.forEach((m, idx) => {
    const col = idx % 2;
    const row = Math.floor(idx / 2);
    const mx = pad + col * (mW + mGap);
    const my = yCur + row * (mH + mGap);
    roundRect(ctx, mx, my, mW, mH, 18);
    ctx.fillStyle = pal.panel;
    ctx.fill();
    ctx.strokeStyle = pal.line;
    ctx.lineWidth = 1.5;
    ctx.stroke();

    ctx.textAlign = 'left';
    ctx.fillStyle = pal.muted;
    ctx.font = `700 15px ${FONT}`;
    ctx.fillText(m.k, mx + 26, my + 36);

    ctx.fillStyle = pal.text;
    ctx.font = `800 42px ${FONT}`;
    ctx.fillText(fitText(ctx, m.v, mW - 52), mx + 26, my + 90);

    if (m.sub) {
      ctx.fillStyle = pal.muted;
      ctx.font = `500 18px ${FONT}`;
      ctx.fillText(fitText(ctx, m.sub, mW - 52), mx + 26, my + 124);
    }
  });
  yCur += mH * 2 + mGap + 26;

  // 2) Format Split card
  const fmtH = 158;
  roundRect(ctx, pad, yCur, innerW, fmtH, 18);
  ctx.fillStyle = pal.panel;
  ctx.fill();
  ctx.strokeStyle = pal.line;
  ctx.lineWidth = 1.5;
  ctx.stroke();

  ctx.textAlign = 'left';
  ctx.fillStyle = pal.muted;
  ctx.font = `700 15px ${FONT}`;
  ctx.fillText('FORMAT SPLIT', pad + 26, yCur + 34);

  const totFmt = Math.max(1, readBooks + listenBooks);
  const readPct = Math.round((readBooks / totFmt) * 100);
  const listenPct = 100 - readPct;
  const barX = pad + 26, barY = yCur + 54, barW = innerW - 52, barH = 26;
  roundRect(ctx, barX, barY, barW, barH, 13);
  ctx.fillStyle = pal.line;
  ctx.fill();
  if (readBooks > 0) {
    roundRect(ctx, barX, barY, Math.max(24, Math.round((readBooks / totFmt) * barW)), barH, 13);
    ctx.fillStyle = '#4f7cac';
    ctx.fill();
  }
  if (listenBooks > 0) {
    const lw = Math.max(24, Math.round((listenBooks / totFmt) * barW));
    roundRect(ctx, barX + barW - lw, barY, lw, barH, 13);
    ctx.fillStyle = '#c46b53';
    ctx.fill();
  }

  ctx.textAlign = 'left';
  ctx.fillStyle = pal.text;
  ctx.font = `700 21px ${FONT}`;
  ctx.fillText(`📖 Read · ${readBooks} (${readPct}%)`, barX, yCur + 122);
  ctx.textAlign = 'right';
  ctx.fillText(`🎧 Listened · ${listenBooks} (${listenPct}%)`, barX + barW, yCur + 122);
  yCur += fmtH + 24;

  // 3) Month Highlights card (Longest, Fastest, Avg Pace)
  const hlRows = [];
  if (longest) hlRows.push(['LONGEST BOOK', longest.title, `${approx}${fmtWords(longest.words)} words`]);
  if (fastest) hlRows.push(['FASTEST READ', fastest.title, `${fastest.days} day${fastest.days === 1 ? '' : 's'}`]);
  if (avgDays != null) hlRows.push(['AVERAGE PACE', `${avgDays} days per book`, `${spans.length} tracked span${spans.length === 1 ? '' : 's'}`]);

  if (hlRows.length) {
    const hlH = 54 + hlRows.length * 64 + 14;
    roundRect(ctx, pad, yCur, innerW, hlH, 18);
    ctx.fillStyle = pal.panel;
    ctx.fill();
    ctx.strokeStyle = pal.line;
    ctx.lineWidth = 1.5;
    ctx.stroke();

    ctx.textAlign = 'left';
    ctx.fillStyle = pal.muted;
    ctx.font = `700 15px ${FONT}`;
    ctx.fillText('MONTH HIGHLIGHTS', pad + 26, yCur + 34);

    hlRows.forEach(([lbl, main, sub], idx) => {
      const ry = yCur + 68 + idx * 64;
      ctx.textAlign = 'left';
      ctx.fillStyle = pal.accent;
      ctx.font = `700 13px ${FONT}`;
      ctx.fillText(lbl, pad + 26, ry);

      ctx.fillStyle = pal.text;
      ctx.font = `700 22px ${FONT}`;
      ctx.fillText(fitText(ctx, main, innerW - 220), pad + 26, ry + 28);

      ctx.textAlign = 'right';
      ctx.fillStyle = pal.muted;
      ctx.font = `600 19px ${FONT}`;
      ctx.fillText(sub, pad + innerW - 26, ry + 26);
    });
    yCur += hlH + 24;
  }

  // 4) Tier Spread strip
  const tierKeys = ['S', 'A', 'B', 'C', 'D'];
  const pillW = Math.floor((innerW - 16 * 4) / 5);
  const pillH = 92;
  const tierY = Math.min(yCur, H - 106 - pillH);
  tierKeys.forEach((tk, idx) => {
    const px = pad + idx * (pillW + 16);
    roundRect(ctx, px, tierY, pillW, pillH, 14);
    ctx.fillStyle = pal.panel;
    ctx.fill();
    ctx.strokeStyle = tiers[tk] > 0 ? (TIER_COLORS[tk] || pal.line) : pal.line;
    ctx.lineWidth = tiers[tk] > 0 ? 2 : 1.5;
    ctx.stroke();

    ctx.textAlign = 'center';
    ctx.fillStyle = TIER_COLORS[tk] || pal.accent;
    ctx.font = `900 25px ${FONT}`;
    ctx.fillText(tk, px + pillW / 2, tierY + 36);

    ctx.fillStyle = pal.text;
    ctx.font = `700 23px ${FONT}`;
    ctx.fillText(String(tiers[tk]), px + pillW / 2, tierY + 70);
  });

  drawSlideDots(ctx, W, H - 72, 3, pal);
  drawBrandFooter(ctx, W, H - 36, pal);
  return canvas;
}

// ---------- Interactive 4-Slide Carousel Studio Modal ----------

export function openMonthlyCarouselModal(calData, year, monthIndex, { renderCalendarSlide } = {}) {
  const moName = MONTHS[monthIndex] || 'Month';
  const ym = `${year}-${String(monthIndex + 1).padStart(2, '0')}`;
  const daysInMonth = new Date(Date.UTC(Number(year), monthIndex + 1, 0)).getUTCDate();
  const mStart = `${ym}-01`;
  const mEnd = `${ym}-${String(daysInMonth).padStart(2, '0')}`;
  const monthItems = (calData?.items || []).filter((it) => it.end_in_year >= mStart && it.start_in_year <= mEnd);
  if (!monthItems.length) return;

  // Default Book of the Month: highest-rated finished book, tie-break by words.
  const sortedForTop = [...monthItems].sort((a, b) =>
    (TIER_SCORE[b.rating] || 0) - (TIER_SCORE[a.rating] || 0)
    || (b.words || 0) - (a.words || 0));

  let slideIdx = 0; // 0..3
  let bgStyle = getSavedBgStyle('theme');
  let showName = getSavedShowName(false);
  let topBookEvId = sortedForTop[0]?.event_id;

  const SLIDE_NAMES = ['1. Cover Grid', '2. Calendar', '3. Top Pick', '4. Stats & Tiers'];
  const SLIDE_SLUGS = ['covers', 'calendar', 'top-pick', 'breakdown'];
  const canShare = canNativeShareFiles();
  const canCopy = canCopyImage();

  const renderSlide = (idx) => {
    const opts = { showName, bgStyle };
    if (idx === 0) return renderMonthGridSlide(calData, year, monthIndex, monthItems, opts);
    if (idx === 1) return renderCalendarSlide(calData, year, monthIndex, opts);
    if (idx === 2) {
      const picked = monthItems.find((i) => i.event_id === topBookEvId) || sortedForTop[0];
      return renderBookOfMonthSlide(calData, year, monthIndex, picked, opts);
    }
    return renderMonthStatsSlide(calData, year, monthIndex, monthItems, opts);
  };

  openModal(`
    <h2 style="margin:0 0 4px">🎞 ${esc(moName)} ${esc(year)} — Instagram Carousel</h2>
    <p class="muted small" style="margin:0 0 12px">4 coordinated 4:5 (1080×1350) slides ready to post as a monthly Instagram carousel.</p>
    <div class="wrapped-studio" id="mc-studio">
      <div class="wrapped-studio-controls">
        <div class="seg-group" role="group" aria-label="Carousel slide">
          ${SLIDE_NAMES.map((lbl, i) => `
            <button type="button" class="btn ghost seg-btn${i === 0 ? ' on' : ''}" data-slide="${i}">${esc(lbl)}</button>
          `).join('')}
        </div>
      </div>
      <div class="wrapped-studio-controls">
        ${bgPickerHTML(bgStyle)}
        ${calData?.member_name ? `<label class="wrapped-chk"><input type="checkbox" id="mc-name"${showName ? ' checked' : ''}> Show my name</label>` : ''}
      </div>
      ${monthItems.length > 1 ? `
      <div class="wrapped-studio-controls" id="mc-top-wrap" style="display:none">
        <label class="small muted" for="mc-top-sel">Book of the Month:</label>
        <select id="mc-top-sel" style="font-size:13px;max-width:300px">
          ${sortedForTop.map((it) => `<option value="${it.event_id}"${it.event_id === topBookEvId ? ' selected' : ''}>${esc(it.title)}${it.rating ? ` (${it.rating})` : ''}</option>`).join('')}
        </select>
      </div>` : ''}
      <div style="display:flex;align-items:center;gap:10px;width:100%;justify-content:center">
        <button type="button" class="btn ghost" id="mc-prev" aria-label="Previous slide">‹</button>
        <div class="wrapped-preview-wrap" id="mc-preview" style="flex:1"><div class="muted small">Rendering slide…</div></div>
        <button type="button" class="btn ghost" id="mc-next" aria-label="Next slide">›</button>
      </div>
      <div class="wrapped-studio-actions">
        ${canShare ? '<button type="button" class="btn" id="mc-share">📤 Share slide</button>' : ''}
        <button type="button" class="btn${canShare ? ' ghost' : ''}" id="mc-dl">⬇ Download slide</button>
        ${canCopy ? '<button type="button" class="btn ghost" id="mc-copy">📋 Copy slide</button>' : ''}
        <button type="button" class="btn ghost" id="mc-dl-all">⬇ Download all 4</button>
      </div>
      ${captionBoxHTML({ defaultStats: true, defaultTags: true })}
    </div>`);

  const root = document.getElementById('mc-studio');
  if (!root) return;
  const slugMo = moName.toLowerCase();

  let seq = 0;
  const preview = root.querySelector('#mc-preview');
  const syncControls = () => {
    root.querySelectorAll('[data-slide]').forEach((b) => b.classList.toggle('on', Number(b.dataset.slide) === slideIdx));
    const topWrap = root.querySelector('#mc-top-wrap');
    if (topWrap) topWrap.style.display = slideIdx === 2 ? 'flex' : 'none';
    const prevBtn = root.querySelector('#mc-prev');
    const nextBtn = root.querySelector('#mc-next');
    if (prevBtn) prevBtn.disabled = slideIdx === 0;
    if (nextBtn) nextBtn.disabled = slideIdx === 3;
  };

  const refresh = async () => {
    syncControls();
    const mySeq = ++seq;
    preview.innerHTML = '<div class="muted small">Rendering slide…</div>';
    try {
      const canvas = await renderSlide(slideIdx);
      if (mySeq !== seq || !preview.isConnected) return;
      canvas.className = 'wrapped-preview-canvas is-square';
      preview.innerHTML = '';
      preview.appendChild(canvas);
    } catch {
      if (mySeq === seq && preview.isConnected) {
        preview.innerHTML = '<div class="muted small">Preview unavailable — try Download slide.</div>';
      }
    }
  };

  root.querySelectorAll('[data-slide]').forEach((btn) => {
    btn.addEventListener('click', () => { slideIdx = Number(btn.dataset.slide); refresh(); });
  });
  root.querySelector('#mc-prev')?.addEventListener('click', () => { if (slideIdx > 0) { slideIdx--; refresh(); } });
  root.querySelector('#mc-next')?.addEventListener('click', () => { if (slideIdx < 3) { slideIdx++; refresh(); } });
  bindBgPicker(root, (s) => { bgStyle = s; refresh(); });
  root.querySelector('#mc-name')?.addEventListener('change', (e) => { showName = e.target.checked; setSavedShowName(showName); refresh(); });
  root.querySelector('#mc-top-sel')?.addEventListener('change', (e) => { topBookEvId = Number(e.target.value); refresh(); });

  root.querySelector('#mc-share')?.addEventListener('click', guard(async () => {
    const canvas = await renderSlide(slideIdx);
    await shareCanvasPng(canvas, `inkhearth-${year}-${slugMo}-${slideIdx + 1}-${SLIDE_SLUGS[slideIdx]}.png`, `${moName} ${year} Wrap-Up`);
  }));
  root.querySelector('#mc-dl')?.addEventListener('click', guard(async () => {
    const canvas = await renderSlide(slideIdx);
    const ok = await downloadCanvasPng(canvas, `inkhearth-${year}-${slugMo}-${slideIdx + 1}-${SLIDE_SLUGS[slideIdx]}.png`);
    if (ok) toast(`Saved slide ${slideIdx + 1} of 4`);
  }));
  root.querySelector('#mc-copy')?.addEventListener('click', guard(async () => {
    try {
      const canvas = await renderSlide(slideIdx);
      const ok = await copyCanvasPng(canvas);
      toast(ok ? 'Copied slide to clipboard' : 'Copy not supported in this browser', !ok);
    } catch {
      toast('Could not copy slide — try Download slide', true);
    }
  }));
  root.querySelector('#mc-dl-all')?.addEventListener('click', guard(async (e) => {
    const btn = e.currentTarget;
    const prev = btn.textContent;
    btn.disabled = true;
    try {
      for (let i = 0; i < 4; i++) {
        btn.textContent = `Saving ${i + 1}/4…`;
        const canvas = await renderSlide(i);
        await downloadCanvasPng(canvas, `inkhearth-${year}-${slugMo}-${i + 1}-${SLIDE_SLUGS[i]}.png`);
        await new Promise((r) => setTimeout(r, 250));
      }
      toast(`Downloaded all 4 ${moName} ${year} carousel slides`);
    } finally {
      btn.disabled = false;
      btn.textContent = prev;
    }
  }));

  const syncCaption = bindCaptionBox(root, ({ stats, tags }) => {
    const readCount = monthItems.filter((i) => i.format !== 'listened').length;
    const listenCount = monthItems.filter((i) => i.format === 'listened').length;
    const topBook = monthItems.find((i) => i.event_id === topBookEvId) || sortedForTop[0] || null;
    const fmtBits = [];
    if (readCount) fmtBits.push(`${readCount} read`);
    if (listenCount) fmtBits.push(`${listenCount} listened`);
    const lines = [`${moName} ${year} Reading Wrap-Up — ${monthItems.length} book${monthItems.length === 1 ? '' : 's'}${fmtBits.length ? ` (${fmtBits.join(', ')})` : ''}.`];
    if (topBook) {
      lines.push(`Book of the month: ${topBook.title}${topBook.author ? ` by ${topBook.author}` : ''}${topBook.rating ? ` (${topBook.rating} Tier)` : ''}.`);
    }
    if (stats) {
      const words = monthItems.reduce((s, i) => s + (i.words || 0), 0);
      const sBits = [];
      if (words > 0) sBits.push(`~${fmtWords(words)} words`);
      const rated = monthItems.filter((i) => i.rating);
      const sCount = rated.filter((i) => i.rating === 'S').length;
      if (sCount) sBits.push(`${sCount} S Tier`);
      if (sBits.length) lines.push(sBits.join(' · '));
    }
    if (tags) {
      lines.push('', `#bookstagram #readingwrapup #${moName.toLowerCase()}reads #monthlywrapup #inkhearth`);
    }
    return lines.join('\n');
  });

  root.querySelector('#mc-top-sel')?.addEventListener('change', () => syncCaption());

  refresh();
}
