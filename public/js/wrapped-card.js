// Shareable Wrapped card renderer (Square 1080x1080 & Story 1080x1920).
// Draws real book covers via the same-origin /cover-proxy endpoint so remote
// cover CDNs never taint the canvas, and pulls live palette variables from the
// active InkHearth theme.
import { fmtWords, fmtNum } from './ui.js';
import { paletteForStyle } from './share-kit.js';

const FONT = '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
const TIER_COLORS = {
  S: '#d94848',
  A: '#e07a38',
  B: '#d4a72c',
  C: '#4ea865',
  D: '#5b8def',
};

const coverSrc = (u) => (!u ? null : (u.startsWith('/') ? u : '/cover-proxy?url=' + encodeURIComponent(u)));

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

function roundRect(ctx, x, y, w, h, r) {
  const rr = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + rr, y);
  ctx.arcTo(x + w, y, x + w, y + h, rr);
  ctx.arcTo(x + w, y + h, x, y + h, rr);
  ctx.arcTo(x, y + h, x, y, rr);
  ctx.arcTo(x, y, x + w, y, rr);
  ctx.closePath();
}

function fitText(ctx, str, maxW) {
  const s = String(str || '');
  if (ctx.measureText(s).width <= maxW) return s;
  let lo = 0, hi = s.length;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (ctx.measureText(s.slice(0, mid) + '…').width <= maxW) lo = mid;
    else hi = mid - 1;
  }
  return s.slice(0, lo) + '…';
}

function drawCoverTile(ctx, img, book, x, y, w, h, pal, { showBadge = true, radius = 14 } = {}) {
  ctx.save();
  ctx.shadowColor = 'rgba(0,0,0,0.42)';
  ctx.shadowBlur = Math.min(22, Math.round(w * 0.14));
  ctx.shadowOffsetY = Math.min(10, Math.round(w * 0.06));
  roundRect(ctx, x, y, w, h, radius);
  ctx.fillStyle = pal.panel2;
  ctx.fill();
  ctx.restore();

  ctx.save();
  roundRect(ctx, x, y, w, h, radius);
  ctx.clip();
  if (img && img.naturalWidth > 0 && img.naturalHeight > 0) {
    // Cover-fit crop so covers never stretch.
    const scale = Math.max(w / img.naturalWidth, h / img.naturalHeight);
    const dw = img.naturalWidth * scale;
    const dh = img.naturalHeight * scale;
    ctx.drawImage(img, x + (w - dw) / 2, y + (h - dh) / 2, dw, dh);
  } else {
    // Graceful typographic cover fallback.
    const grad = ctx.createLinearGradient(x, y, x + w, y + h);
    grad.addColorStop(0, pal.panel2);
    grad.addColorStop(1, pal.panel);
    ctx.fillStyle = grad;
    ctx.fillRect(x, y, w, h);
    ctx.fillStyle = pal.accent;
    ctx.globalAlpha = 0.25;
    ctx.fillRect(x, y, 10, h);
    ctx.globalAlpha = 1;
    ctx.fillStyle = pal.text;
    ctx.textAlign = 'left';
    ctx.font = `700 ${Math.round(w * 0.13)}px ${FONT}`;
    const words = String(book.title || '?').split(/\s+/);
    let line = '', ly = y + 36;
    for (const wd of words) {
      const test = line ? `${line} ${wd}` : wd;
      if (ctx.measureText(test).width > w - 30 && line) {
        ctx.fillText(fitText(ctx, line, w - 30), x + 18, ly);
        ly += Math.round(w * 0.16);
        line = wd;
        if (ly > y + h - 42) break;
      } else {
        line = test;
      }
    }
    if (line && ly <= y + h - 22) ctx.fillText(fitText(ctx, line, w - 30), x + 18, ly);
    ctx.fillStyle = pal.muted;
    ctx.font = `500 ${Math.round(w * 0.095)}px ${FONT}`;
    ctx.fillText(fitText(ctx, book.author || '', w - 30), x + 18, y + h - 18);
  }
  ctx.restore();

  // Subtle crisp border around each cover tile.
  roundRect(ctx, x, y, w, h, radius);
  ctx.strokeStyle = 'rgba(255,255,255,0.12)';
  ctx.lineWidth = Math.max(1, Math.min(2, w / 80));
  ctx.stroke();

  // Tier pill in top-right corner if rated (omitted for covers-only walls).
  if (showBadge && book.rating && TIER_COLORS[book.rating]) {
    const bw = 38, bh = 32;
    const bx = x + w - bw - 8, by = y + 8;
    roundRect(ctx, bx, by, bw, bh, 8);
    ctx.fillStyle = TIER_COLORS[book.rating];
    ctx.fill();
    ctx.fillStyle = '#ffffff';
    ctx.font = `800 18px ${FONT}`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(book.rating, bx + bw / 2, by + bh / 2 + 1);
    ctx.textBaseline = 'alphabetic';
  }
}

async function loadImagesBatched(books, batchSize = 12) {
  const out = new Array(books.length).fill(null);
  for (let i = 0; i < books.length; i += batchSize) {
    const slice = books.slice(i, i + batchSize);
    const loaded = await Promise.all(slice.map((b) => loadImage(coverSrc(b.cover_url))));
    for (let j = 0; j < loaded.length; j++) out[i + j] = loaded[j];
  }
  return out;
}

function finishedInReadingOrder(yr) {
  const isFullDate = (s) => /^\d{4}-\d{2}-\d{2}$/.test(String(s || ''));
  return [...(yr.top_books || [])]
    .filter((b) => b && b.status === 'finished')
    .sort((a, b) => {
      const ad = isFullDate(a.finished);
      const bd = isFullDate(b.finished);
      if (ad !== bd) return ad ? -1 : 1;
      if (ad && bd && a.finished !== b.finished) return a.finished.localeCompare(b.finished);
      return ((a.event_id || 0) - (b.event_id || 0)) || ((a.book_id || 0) - (b.book_id || 0));
    });
}

async function renderReadingOrderCanvas(yr, year, { showName = true, bgStyle = 'theme' } = {}) {
  const pal = paletteForStyle(bgStyle);
  const t = yr.totals || {};
  const approx = t.any_estimated ? '≈' : '';
  const books = finishedInReadingOrder(yr);
  const n = books.length;
  const images = await loadImagesBatched(books, 12);

  const cols = n <= 5 ? Math.max(1, n)
    : n <= 12 ? 4
    : n <= 24 ? 6
    : n <= 49 ? 7
    : n <= 80 ? 8
    : n <= 120 ? 10
    : 12;
  const rows = Math.max(1, Math.ceil(n / cols));

  const W = 1440;
  const pad = 52;
  const innerPad = 42;
  const gap = cols >= 10 ? 12 : cols >= 7 ? 16 : 22;
  const gridAvailW = W - (pad + innerPad) * 2;
  const cw = Math.floor((gridAvailW - (cols - 1) * gap) / cols);
  const ch = Math.round(cw * 1.5);
  const gridW = cols * cw + (cols - 1) * gap;
  const gridH = rows * ch + (rows - 1) * gap;

  const headerH = 132;
  const footerH = 66;
  const rawH = Math.max(760, pad + headerH + gridH + footerH + pad);

  // Respect Safari's ~16.7M px² canvas cap on very large libraries.
  const MAX_PX = 14_000_000;
  const scale = W * rawH > MAX_PX ? Math.sqrt(MAX_PX / (W * rawH)) : 1;

  const canvas = document.createElement('canvas');
  canvas.width = Math.round(W * scale);
  canvas.height = Math.round(rawH * scale);
  const ctx = canvas.getContext('2d');
  if (scale !== 1) ctx.scale(scale, scale);

  // Background + ambient radial glow.
  ctx.fillStyle = pal.bg;
  ctx.fillRect(0, 0, W, rawH);
  const glow = ctx.createRadialGradient(W * 0.5, 160, 40, W * 0.5, 260, W * 0.85);
  glow.addColorStop(0, pal.accent);
  glow.addColorStop(1, 'transparent');
  ctx.save();
  ctx.globalAlpha = 0.16;
  ctx.fillStyle = glow;
  ctx.fillRect(0, 0, W, rawH);
  ctx.restore();

  // Outer card frame.
  roundRect(ctx, pad, pad, W - pad * 2, rawH - pad * 2, 34);
  ctx.strokeStyle = pal.line;
  ctx.lineWidth = 2;
  ctx.stroke();

  // Header.
  const owner = showName && yr.member_name ? `${yr.member_name.toUpperCase()} · ` : '';
  ctx.textAlign = 'center';
  ctx.fillStyle = pal.muted;
  ctx.font = `700 22px ${FONT}`;
  ctx.fillText(`${owner}${year} IN READING ORDER`, W / 2, pad + 56);

  ctx.fillStyle = pal.text;
  ctx.font = `700 32px ${FONT}`;
  const bookWord = n === 1 ? 'book' : 'books';
  ctx.fillText(`${n} ${bookWord}  ·  ${approx}${fmtWords(t.words || 0)} words`, W / 2, pad + 100);

  // Covers grid (left-to-right, top-to-bottom in chronological reading order).
  const gx0 = (W - gridW) / 2;
  const gy0 = pad + headerH;
  const tileRadius = Math.max(6, Math.min(14, Math.round(cw * 0.08)));
  if (n > 0) {
    books.forEach((b, idx) => {
      const col = idx % cols;
      const row = Math.floor(idx / cols);
      drawCoverTile(
        ctx,
        images[idx],
        b,
        gx0 + col * (cw + gap),
        gy0 + row * (ch + gap),
        cw,
        ch,
        pal,
        { showBadge: false, radius: tileRadius }
      );
    });
  } else {
    ctx.fillStyle = pal.muted;
    ctx.font = `500 26px ${FONT}`;
    ctx.fillText(`No finished books logged in ${year}.`, W / 2, gy0 + 120);
  }

  // Brand footer.
  ctx.textAlign = 'center';
  ctx.fillStyle = pal.muted;
  ctx.font = `600 22px ${FONT}`;
  ctx.fillText('tracked with InkHearth  ·  oldest → newest', W / 2, rawH - pad - 24);

  return canvas;
}

export async function renderWrappedCanvas(yr, year, { format = 'square', showName = true, bgStyle = 'theme' } = {}) {
  if (format === 'reading-order') {
    return renderReadingOrderCanvas(yr, year, { showName, bgStyle });
  }
  const isStory = format === 'story';
  const W = 1080;
  const H = isStory ? 1920 : 1080;
  const pal = paletteForStyle(bgStyle);
  const t = yr.totals || {};
  const approx = t.any_estimated ? '≈' : '';

  // Pick up to 4 showcase books: favorites first (S/A tier), topped up from top_books.
  const seenIds = new Set();
  const showcase = [];
  for (const b of [...(yr.highlights?.favorites || []), ...(yr.top_books || [])]) {
    if (!b || seenIds.has(b.book_id)) continue;
    seenIds.add(b.book_id);
    showcase.push(b);
    if (showcase.length >= 4) break;
  }
  const images = await Promise.all(showcase.map((b) => loadImage(coverSrc(b.cover_url))));

  const canvas = document.createElement('canvas');
  canvas.width = W;
  canvas.height = H;
  const ctx = canvas.getContext('2d');

  // Background + ambient radial glow.
  ctx.fillStyle = pal.bg;
  ctx.fillRect(0, 0, W, H);
  const glow = ctx.createRadialGradient(W * 0.5, isStory ? H * 0.16 : H * 0.18, 40, W * 0.5, isStory ? H * 0.25 : H * 0.3, W * 0.85);
  glow.addColorStop(0, pal.accent);
  glow.addColorStop(1, 'transparent');
  ctx.save();
  ctx.globalAlpha = 0.18;
  ctx.fillStyle = glow;
  ctx.fillRect(0, 0, W, H);
  ctx.restore();

  // Outer card frame.
  const pad = 56;
  roundRect(ctx, pad, pad, W - pad * 2, H - pad * 2, 34);
  ctx.strokeStyle = pal.line;
  ctx.lineWidth = 2;
  ctx.stroke();

  // Header kicker.
  const owner = showName && yr.member_name ? `${yr.member_name.toUpperCase()} · ` : '';
  ctx.textAlign = 'center';
  ctx.fillStyle = pal.muted;
  ctx.font = `700 24px ${FONT}`;
  ctx.fillText(`${owner}${year} IN BOOKS`, W / 2, isStory ? 148 : 124);

  // Archetype pill if available.
  let yCur = isStory ? 210 : 176;
  if (yr.persona?.title) {
    const label = `${yr.persona.emoji || '📖'}  ${yr.persona.title}`;
    ctx.font = `700 26px ${FONT}`;
    const pillW = Math.min(W - 180, ctx.measureText(label).width + 54);
    const pillH = 50;
    roundRect(ctx, (W - pillW) / 2, yCur - 34, pillW, pillH, 25);
    ctx.fillStyle = pal.panel2;
    ctx.fill();
    ctx.strokeStyle = pal.accent;
    ctx.lineWidth = 2;
    ctx.stroke();
    ctx.fillStyle = pal.text;
    ctx.fillText(fitText(ctx, label, pillW - 32), W / 2, yCur);
    yCur += isStory ? 124 : 96;
  } else {
    yCur += isStory ? 60 : 40;
  }

  // Hero stat: Books + Words.
  ctx.fillStyle = pal.accent;
  ctx.font = `800 ${isStory ? 148 : 114}px ${FONT}`;
  ctx.fillText(String(t.books_read || 0), W / 2, yCur + (isStory ? 54 : 36));
  yCur += isStory ? 114 : 84;

  ctx.fillStyle = pal.text;
  ctx.font = `600 ${isStory ? 38 : 32}px ${FONT}`;
  const bookWord = t.books_read === 1 ? 'book' : 'books';
  ctx.fillText(`${bookWord}  ·  ${approx}${fmtWords(t.words || 0)} words`, W / 2, yCur);
  yCur += isStory ? 66 : 48;

  // Stat pill row (Pages · Hours · Streak / Active days).
  const statCells = [
    { k: 'PAGES', v: fmtNum(t.pages || 0) },
    { k: 'LISTENED', v: `${fmtNum(Math.round(t.hours || 0))} hrs` },
    yr.rhythm?.longest_streak >= 3
      ? { k: 'BEST STREAK', v: `${yr.rhythm.longest_streak} days` }
      : { k: 'ACTIVE DAYS', v: fmtNum(yr.rhythm?.reading_days_count || 0) },
  ];
  const boxW = (W - pad * 2 - 96 - 32) / 3;
  const boxH = isStory ? 116 : 92;
  const startX = pad + 48;
  statCells.forEach((sc, idx) => {
    const bx = startX + idx * (boxW + 16);
    roundRect(ctx, bx, yCur, boxW, boxH, 18);
    ctx.fillStyle = pal.panel;
    ctx.fill();
    ctx.strokeStyle = pal.line;
    ctx.lineWidth = 1.5;
    ctx.stroke();
    ctx.textAlign = 'center';
    ctx.fillStyle = pal.muted;
    ctx.font = `700 18px ${FONT}`;
    ctx.fillText(sc.k, bx + boxW / 2, yCur + (isStory ? 38 : 32));
    ctx.fillStyle = pal.text;
    ctx.font = `700 ${isStory ? 34 : 28}px ${FONT}`;
    ctx.fillText(sc.v, bx + boxW / 2, yCur + (isStory ? 84 : 70));
  });
  yCur += boxH + (isStory ? 64 : 42);

  // Showcase covers section.
  if (showcase.length) {
    ctx.textAlign = 'center';
    ctx.fillStyle = pal.muted;
    ctx.font = `700 20px ${FONT}`;
    const heading = (yr.highlights?.favorites || []).length ? 'CROWN JEWELS' : 'TOP READS';
    ctx.fillText(heading, W / 2, yCur);
    yCur += 24;

    if (isStory) {
      // 2x2 generous cover grid in Story mode.
      const cols = showcase.length === 1 ? 1 : 2;
      const rows = Math.ceil(showcase.length / cols);
      const cw = cols === 1 ? 260 : 210;
      const ch = Math.round(cw * 1.5);
      const gapX = 36, gapY = 30;
      const gridW = cols * cw + (cols - 1) * gapX;
      const gx0 = (W - gridW) / 2;
      showcase.forEach((b, idx) => {
        const col = idx % cols;
        const row = Math.floor(idx / cols);
        drawCoverTile(ctx, images[idx], b, gx0 + col * (cw + gapX), yCur + row * (ch + gapY), cw, ch, pal);
      });
      yCur += rows * ch + (rows - 1) * gapY + 56;
    } else {
      // Single horizontal row of up to 4 covers in Square mode.
      const n = showcase.length;
      const cw = n <= 3 ? 176 : 162;
      const ch = Math.round(cw * 1.5);
      const gap = 24;
      const rowW = n * cw + (n - 1) * gap;
      const rx0 = (W - rowW) / 2;
      showcase.forEach((b, idx) => {
        drawCoverTile(ctx, images[idx], b, rx0 + idx * (cw + gap), yCur, cw, ch, pal);
      });
      yCur += ch + 40;
    }
  }

  // Signature highlights footer pills (objective stats: Top Author, Top Voice, Series Done, Best Streak).
  const sigs = [];
  if (yr.authors?.[0]) sigs.push({ k: 'TOP AUTHOR', v: yr.authors[0].author });
  if (yr.narrators?.[0]) sigs.push({ k: 'TOP VOICE', v: yr.narrators[0].name });
  if (yr.series?.completed_in_year?.length) {
    const n = yr.series.completed_in_year.length;
    sigs.push({ k: 'SERIES DONE', v: `${n} completed` });
  }
  if (yr.rhythm?.longest_streak >= 3) {
    sigs.push({ k: 'BEST STREAK', v: `${yr.rhythm.longest_streak} days` });
  }
  const shownSigs = sigs.slice(0, isStory ? 4 : 3);
  if (shownSigs.length) {
    const cols = isStory ? 2 : shownSigs.length;
    const sw = (W - pad * 2 - 96 - (cols - 1) * 16) / cols;
    const sh = isStory ? 96 : 82;
    const sx0 = pad + 48;
    shownSigs.forEach((s, idx) => {
      const col = idx % cols;
      const row = Math.floor(idx / cols);
      const sx = sx0 + col * (sw + 16);
      const sy = yCur + row * (sh + 16);
      roundRect(ctx, sx, sy, sw, sh, 16);
      ctx.fillStyle = pal.panel;
      ctx.fill();
      ctx.strokeStyle = pal.line;
      ctx.lineWidth = 1.5;
      ctx.stroke();
      ctx.textAlign = 'center';
      ctx.fillStyle = pal.muted;
      ctx.font = `700 16px ${FONT}`;
      ctx.fillText(s.k, sx + sw / 2, sy + 30);
      ctx.fillStyle = pal.text;
      ctx.font = `600 22px ${FONT}`;
      ctx.fillText(fitText(ctx, s.v, sw - 26), sx + sw / 2, sy + (isStory ? 66 : 60));
    });
  }

  // Brand footer.
  ctx.textAlign = 'center';
  ctx.fillStyle = pal.muted;
  ctx.font = `600 22px ${FONT}`;
  ctx.fillText('tracked with InkHearth', W / 2, H - pad - 24);

  return canvas;
}

export async function downloadWrappedCard(yr, year, opts = {}) {
  const canvas = await renderWrappedCanvas(yr, year, opts);
  const fmt = opts.format === 'story' ? 'story' : opts.format === 'reading-order' ? 'reading-order' : 'square';
  return new Promise((resolve) => {
    canvas.toBlob((blob) => {
      if (!blob) return resolve(false);
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `inkhearth-${year}-wrapped-${fmt}.png`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 5000);
      resolve(true);
    }, 'image/png');
  });
}

export async function copyWrappedCard(yr, year, opts = {}) {
  if (!navigator.clipboard?.write || typeof ClipboardItem === 'undefined') return false;
  const canvas = await renderWrappedCanvas(yr, year, opts);
  const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/png'));
  if (!blob) return false;
  await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
  return true;
}
