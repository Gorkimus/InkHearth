// "Currently Reading" Instagram Story Card (9:16 with IG safe zones).
// Renders 1 book in a spotlight layout or 2-3 active reads in a sleek card
// stack, with live progress bars, remaining time/pages, and 4 background styles.
import { esc } from './ui.js';
import { openModal } from './modal-shell.js';
import {
  FONT, IG_STORY,
  getSavedBgStyle, coverProxySrc, loadImage, paletteForStyle, readLiveThemePalette,
  roundRect, fitText, wrapLines, drawBackdrop, drawCoverTile, drawBrandFooter,
  bgPickerHTML, bindBgPicker, shareActionsHTML, bindShareActions,
} from './share-kit.js';

function hexToRgba(color, alpha) {
  const m = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(String(color || '').trim());
  if (!m) return color || `rgba(23, 27, 36, ${alpha})`;
  let h = m[1];
  if (h.length === 3) h = h[0] + h[0] + h[1] + h[1] + h[2] + h[2];
  const n = parseInt(h, 16);
  return `rgba(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255}, ${alpha})`;
}

function glassPalette(theme) {
  if (theme === 'cream') {
    return {
      fill: 'rgba(252, 248, 240, 0.90)',
      stroke: 'rgba(31, 28, 24, 0.14)',
      text: '#1f1c18',
      muted: '#6c6356',
      accent: '#9c5a2b',
      track: 'rgba(31, 28, 24, 0.12)',
    };
  }
  if (theme === 'theme') {
    const live = readLiveThemePalette();
    return {
      fill: hexToRgba(live.panel, 0.88),
      stroke: hexToRgba(live.line, 0.72),
      text: live.text,
      muted: live.muted,
      accent: live.accent,
      track: hexToRgba(live.line, 0.55),
    };
  }
  return {
    fill: 'rgba(18, 22, 32, 0.86)',
    stroke: 'rgba(255, 255, 255, 0.18)',
    text: '#f8fafc',
    muted: '#94a3b8',
    accent: '#e8b058',
    track: 'rgba(255, 255, 255, 0.16)',
  };
}

export async function renderReadingWidgetCanvas(book, { glassTheme = 'theme' } = {}) {
  const pal = glassPalette(glassTheme);
  const pad = 56;
  const cw = 920;
  const ch = 332;
  const W = cw + pad * 2;
  const H = ch + pad * 2;
  const x = pad;
  const y = pad;

  const img = await loadImage(coverProxySrc(book.cover_url));
  const canvas = document.createElement('canvas');
  canvas.width = W;
  canvas.height = H;
  const ctx = canvas.getContext('2d');
  ctx.clearRect(0, 0, W, H);

  // Frosted glass pill with soft drop shadow
  ctx.save();
  ctx.shadowColor = 'rgba(0, 0, 0, 0.38)';
  ctx.shadowBlur = 44;
  ctx.shadowOffsetY = 18;
  roundRect(ctx, x, y, cw, ch, 44);
  ctx.fillStyle = pal.fill;
  ctx.fill();
  ctx.restore();

  roundRect(ctx, x, y, cw, ch, 44);
  ctx.strokeStyle = pal.stroke;
  ctx.lineWidth = 3;
  ctx.stroke();

  // Cover tile
  const covW = 172;
  const covH = 258;
  drawCoverTile(ctx, img, book, x + 36, y + 37, covW, covH, pal, { radius: 18, shadow: true });

  // Text & progress
  const tx = x + 36 + covW + 38;
  const textW = cw - (tx - x) - 40;
  ctx.textAlign = 'left';
  ctx.textBaseline = 'top';

  ctx.fillStyle = pal.accent;
  ctx.font = `800 22px ${FONT}`;
  ctx.fillText('CURRENTLY READING', tx, y + 44);

  ctx.fillStyle = pal.text;
  ctx.font = `800 42px ${FONT}`;
  ctx.fillText(fitText(ctx, book.title || 'Untitled', textW), tx, y + 80);

  if (book.author) {
    ctx.fillStyle = pal.muted;
    ctx.font = `500 28px ${FONT}`;
    ctx.fillText(fitText(ctx, book.author, textW), tx, y + 134);
  }

  // Progress bar
  const pct = Math.max(0, Math.min(100, Math.round(Number(book.percent || 0))));
  const barY = y + 206;
  const barH = 18;
  roundRect(ctx, tx, barY, textW, barH, barH / 2);
  ctx.fillStyle = pal.track;
  ctx.fill();
  const fillW = Math.max(pct > 0 ? barH : 0, Math.round((pct / 100) * textW));
  if (fillW > 0) {
    roundRect(ctx, tx, barY, fillW, barH, barH / 2);
    ctx.fillStyle = pal.accent;
    ctx.fill();
  }

  const rem = remainingText(book);
  const fmt = book.format === 'listened' ? 'Audiobook' : 'Reading';
  const subParts = [`${pct}%`, fmt];
  if (book.current_page != null && book.page_count) {
    subParts.push(`Page ${book.current_page} of ${book.page_count}`);
  } else if (rem) {
    subParts.push(rem);
  }
  ctx.fillStyle = pal.muted;
  ctx.font = `600 24px ${FONT}`;
  ctx.fillText(fitText(ctx, subParts.join('  ·  '), textW), tx, barY + 34);

  return canvas;
}

function remainingText(r) {
  if (r.est_hours_left) return `≈ ${r.est_hours_left} hrs left`;
  if (r.est_pages_left) return `${r.current_page != null ? '' : '≈ '}${r.est_pages_left} pages left`;
  return '';
}

function drawProgressBar(ctx, x, y, w, h, pct, pal) {
  roundRect(ctx, x, y, w, h, h / 2);
  ctx.fillStyle = pal.line;
  ctx.fill();
  const fillW = Math.max(pct > 0 ? h : 0, Math.round((Math.min(100, Math.max(0, pct)) / 100) * w));
  if (fillW > 0) {
    roundRect(ctx, x, y, fillW, h, h / 2);
    ctx.fillStyle = pal.accent;
    ctx.fill();
  }
}

export async function renderReadingNowCanvas(rows, { bgStyle = 'blur' } = {}) {
  const active = (rows || []).slice(0, 3);
  const W = IG_STORY.w;
  const H = IG_STORY.h;
  const pal = paletteForStyle(bgStyle);

  const images = await Promise.all(active.map((r) => loadImage(coverProxySrc(r.cover_url))));
  const blurImg = images.find(Boolean) || null;

  const canvas = document.createElement('canvas');
  canvas.width = W;
  canvas.height = H;
  const ctx = canvas.getContext('2d');

  drawBackdrop(ctx, W, H, pal, { style: bgStyle, blurImg });

  const topY = IG_STORY.safeTop;
  const footY = H - IG_STORY.safeBottom + 44;
  const padX = 64;
  const contentW = W - padX * 2;

  // Header
  ctx.textAlign = 'center';
  ctx.fillStyle = pal.accent;
  ctx.font = `700 22px ${FONT}`;
  ctx.fillText('CURRENTLY READING', W / 2, topY + 20);

  const monthStamp = new Date().toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric' });
  ctx.fillStyle = pal.muted;
  ctx.font = `500 21px ${FONT}`;
  ctx.fillText(monthStamp, W / 2, topY + 54);

  if (active.length === 1) {
    // Single-book spotlight layout
    const r = active[0];
    const cw = 400;
    const ch = 600;
    let yCur = topY + 100;
    drawCoverTile(ctx, images[0], r, Math.round((W - cw) / 2), yCur, cw, ch, pal, { radius: 22, shadow: true });
    yCur += ch + 52;

    ctx.textAlign = 'center';
    ctx.fillStyle = pal.text;
    ctx.font = `800 44px ${FONT}`;
    for (const ln of wrapLines(ctx, r.title || 'Untitled', contentW, 2)) {
      ctx.fillText(ln, W / 2, yCur);
      yCur += 52;
    }
    if (r.author) {
      ctx.fillStyle = pal.muted;
      ctx.font = `500 27px ${FONT}`;
      ctx.fillText(fitText(ctx, r.author, contentW), W / 2, yCur + 6);
      yCur += 46;
    }

    // Progress card
    const cardW = contentW - 80;
    const cardX = (W - cardW) / 2;
    const cardH = 126;
    yCur += 22;
    roundRect(ctx, cardX, yCur, cardW, cardH, 20);
    ctx.fillStyle = pal.panel;
    ctx.fill();
    ctx.strokeStyle = pal.line;
    ctx.lineWidth = 1.5;
    ctx.stroke();

    const pct = Number(r.percent || 0);
    const fmtLbl = r.format === 'listened' ? '🎧 Listening' : '📖 Reading';
    const rem = remainingText(r);

    ctx.textAlign = 'left';
    ctx.fillStyle = pal.text;
    ctx.font = `700 24px ${FONT}`;
    ctx.fillText(`${fmtLbl} · ${pct}%`, cardX + 28, yCur + 42);

    if (rem) {
      ctx.textAlign = 'right';
      ctx.fillStyle = pal.muted;
      ctx.font = `600 21px ${FONT}`;
      ctx.fillText(rem, cardX + cardW - 28, yCur + 42);
    }

    drawProgressBar(ctx, cardX + 28, yCur + 68, cardW - 56, 20, pct, pal);
  } else {
    // 2-3 book stacked horizontal card layout
    const n = active.length;
    const cardH = n === 2 ? 360 : 300;
    const gap = 28;
    const totalStackH = n * cardH + (n - 1) * gap;
    const availH = (footY - 40) - (topY + 90);
    let yCur = topY + 90 + Math.max(0, Math.round((availH - totalStackH) / 2));

    active.forEach((r, idx) => {
      roundRect(ctx, padX, yCur, contentW, cardH, 24);
      ctx.fillStyle = pal.panel;
      ctx.fill();
      ctx.strokeStyle = pal.line;
      ctx.lineWidth = 1.5;
      ctx.stroke();

      const cPad = 24;
      const ch = cardH - cPad * 2;
      const cw = Math.round(ch * (2 / 3));
      drawCoverTile(ctx, images[idx], r, padX + cPad, yCur + cPad, cw, ch, pal, { radius: 14, shadow: true });

      const tx = padX + cPad + cw + 28;
      const tw = (padX + contentW - 28) - tx;
      let ty = yCur + 46;

      ctx.textAlign = 'left';
      ctx.fillStyle = pal.accent;
      ctx.font = `700 18px ${FONT}`;
      ctx.fillText(r.format === 'listened' ? '🎧 LISTENING' : '📖 READING', tx, ty);
      ty += 38;

      ctx.fillStyle = pal.text;
      ctx.font = `800 ${n === 2 ? 34 : 30}px ${FONT}`;
      const tLines = wrapLines(ctx, r.title || 'Untitled', tw, 2);
      for (const ln of tLines) {
        ctx.fillText(ln, tx, ty);
        ty += (n === 2 ? 40 : 36);
      }

      if (r.author) {
        ctx.fillStyle = pal.muted;
        ctx.font = `500 22px ${FONT}`;
        ctx.fillText(fitText(ctx, r.author, tw), tx, ty + 2);
      }

      // Progress bar anchored near bottom of card
      const pct = Number(r.percent || 0);
      const barY = yCur + cardH - 42;
      const rem = remainingText(r);

      ctx.textAlign = 'left';
      ctx.fillStyle = pal.text;
      ctx.font = `700 21px ${FONT}`;
      ctx.fillText(pct ? `${pct}%` : 'Just started', tx, barY - 14);

      if (rem) {
        ctx.textAlign = 'right';
        ctx.fillStyle = pal.muted;
        ctx.font = `600 19px ${FONT}`;
        ctx.fillText(rem, padX + contentW - 28, barY - 14);
      }

      drawProgressBar(ctx, tx, barY, tw, 16, pct, pal);
      yCur += cardH + gap;
    });
  }

  drawBrandFooter(ctx, W, footY, pal);
  return canvas;
}

export function openReadingNowShareModal(rows) {
  if (!rows || !rows.length) return;
  let mode = 'story'; // 'story' | 'widget'
  let bgStyle = getSavedBgStyle(rows[0]?.cover_url ? 'blur' : 'theme');
  let glassTheme = 'theme'; // 'theme' | 'dark' | 'cream'
  let pickedIdx = 0;

  openModal(`
    <h2 style="margin:0 0 6px">Currently Reading Share</h2>
    <p class="muted small" id="rn-desc" style="margin:0 0 12px">Instagram Story (9:16) with safe top/bottom margins — shows up to 3 active reads.</p>
    <div class="wrapped-studio" id="rn-studio">
      <div class="wrapped-studio-controls">
        <div class="seg-group" role="group" aria-label="Export layout">
          <button type="button" class="btn ghost seg-btn on" data-rn-mode="story">9:16 Story Card</button>
          <button type="button" class="btn ghost seg-btn" data-rn-mode="widget">Glass Widget (Transparent)</button>
        </div>
      </div>
      <div class="wrapped-studio-controls" id="rn-story-ctrl">
        ${bgPickerHTML(bgStyle)}
      </div>
      <div class="wrapped-studio-controls hidden" id="rn-widget-ctrl">
        <div class="seg-group" role="group" aria-label="Glass theme">
          <button type="button" class="btn ghost seg-btn on" data-rn-glass="theme">App Theme</button>
          <button type="button" class="btn ghost seg-btn" data-rn-glass="dark">Dark Glass</button>
          <button type="button" class="btn ghost seg-btn" data-rn-glass="cream">Cream Glass</button>
        </div>
        ${rows.length > 1 ? `
        <select id="rn-book-sel" style="font-size:13px;max-width:260px" aria-label="Select book">
          ${rows.map((r, i) => `<option value="${i}">${esc(r.title || 'Untitled')}</option>`).join('')}
        </select>` : ''}
      </div>
      <div class="wrapped-preview-wrap" id="rn-preview"><div class="muted small">Rendering preview…</div></div>
      ${shareActionsHTML()}
    </div>`);

  const root = document.getElementById('rn-studio');
  if (!root) return;
  const descEl = document.getElementById('rn-desc');
  const storyCtrl = root.querySelector('#rn-story-ctrl');
  const widgetCtrl = root.querySelector('#rn-widget-ctrl');

  const render = () => mode === 'widget'
    ? renderReadingWidgetCanvas(rows[pickedIdx] || rows[0], { glassTheme })
    : renderReadingNowCanvas(rows, { bgStyle });

  let seq = 0;
  const preview = root.querySelector('#rn-preview');
  const refresh = async () => {
    const isWidget = mode === 'widget';
    storyCtrl?.classList.toggle('hidden', isWidget);
    widgetCtrl?.classList.toggle('hidden', !isWidget);
    if (descEl) {
      descEl.textContent = isWidget
        ? 'Transparent glass pill — copy and paste straight over any photo in Instagram Stories (Aa → Paste).'
        : 'Instagram Story (9:16) with safe top/bottom margins — shows up to 3 active reads.';
    }
    const mySeq = ++seq;
    preview.classList.toggle('sticker-preview-wrap', isWidget);
    preview.classList.toggle('is-checker', isWidget);
    preview.innerHTML = '<div class="muted small">Rendering preview…</div>';
    try {
      const canvas = await render();
      if (mySeq !== seq || !preview.isConnected) return;
      canvas.className = isWidget ? 'sticker-preview-canvas' : 'wrapped-preview-canvas is-story';
      preview.innerHTML = '';
      preview.appendChild(canvas);
    } catch {
      if (mySeq === seq && preview.isConnected) {
        preview.innerHTML = '<div class="muted small">Preview unavailable — use Download PNG.</div>';
      }
    }
  };

  root.querySelectorAll('[data-rn-mode]').forEach((btn) => {
    btn.addEventListener('click', () => {
      mode = btn.dataset.rnMode;
      root.querySelectorAll('[data-rn-mode]').forEach((b) => b.classList.toggle('on', b === btn));
      refresh();
    });
  });
  root.querySelectorAll('[data-rn-glass]').forEach((btn) => {
    btn.addEventListener('click', () => {
      glassTheme = btn.dataset.rnGlass;
      root.querySelectorAll('[data-rn-glass]').forEach((b) => b.classList.toggle('on', b === btn));
      refresh();
    });
  });
  root.querySelector('#rn-book-sel')?.addEventListener('change', (e) => {
    pickedIdx = Number(e.target.value) || 0;
    refresh();
  });

  bindBgPicker(root, (s) => { bgStyle = s; refresh(); });
  bindShareActions(root, {
    render,
    filename: () => mode === 'widget'
      ? `inkhearth-reading-widget.png`
      : `inkhearth-currently-reading-story.png`,
    title: () => 'Currently Reading — InkHearth',
  });
  refresh();
}
