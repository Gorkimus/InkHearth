// "Currently Reading" Instagram Story Card (9:16 with IG safe zones).
// Renders 1 book in a spotlight layout or 2-3 active reads in a sleek card
// stack, with live progress bars, remaining time/pages, and 4 background styles.
import { openModal } from './modal-shell.js';
import {
  FONT, IG_STORY,
  getSavedBgStyle, coverProxySrc, loadImage, paletteForStyle,
  roundRect, fitText, wrapLines, drawBackdrop, drawCoverTile, drawBrandFooter,
  bgPickerHTML, bindBgPicker, shareActionsHTML, bindShareActions,
} from './share-kit.js';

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
  let bgStyle = getSavedBgStyle(rows[0]?.cover_url ? 'blur' : 'theme');

  openModal(`
    <h2 style="margin:0 0 6px">Currently Reading Story</h2>
    <p class="muted small" style="margin:0 0 12px">Instagram Story (9:16) with safe top/bottom margins — shows up to 3 active reads.</p>
    <div class="wrapped-studio" id="rn-studio">
      <div class="wrapped-studio-controls">
        ${bgPickerHTML(bgStyle)}
      </div>
      <div class="wrapped-preview-wrap" id="rn-preview"><div class="muted small">Rendering preview…</div></div>
      ${shareActionsHTML()}
    </div>`);

  const root = document.getElementById('rn-studio');
  if (!root) return;
  const render = () => renderReadingNowCanvas(rows, { bgStyle });

  let seq = 0;
  const preview = root.querySelector('#rn-preview');
  const refresh = async () => {
    const mySeq = ++seq;
    preview.innerHTML = '<div class="muted small">Rendering preview…</div>';
    try {
      const canvas = await render();
      if (mySeq !== seq || !preview.isConnected) return;
      canvas.className = 'wrapped-preview-canvas is-story';
      preview.innerHTML = '';
      preview.appendChild(canvas);
    } catch {
      if (mySeq === seq && preview.isConnected) {
        preview.innerHTML = '<div class="muted small">Preview unavailable — use Download PNG.</div>';
      }
    }
  };

  bindBgPicker(root, (s) => { bgStyle = s; refresh(); });
  bindShareActions(root, {
    render,
    filename: () => `inkhearth-currently-reading-story.png`,
    title: () => 'Currently Reading — InkHearth',
  });
  refresh();
}
