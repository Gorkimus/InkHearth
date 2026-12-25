// "Pick My Next Read" TBR Poll Story Card (9:16 with Instagram Poll Sticker zone).
// Pick 2-4 books from your TBR queue, label them A-D or 1-4, choose a background
// style, and export a 9:16 Story graphic with clean negative space in the lower
// third specifically sized for dropping Instagram's native Poll sticker.
import { esc, fmtWords, fmtNum, estWordsClient } from './ui.js';
import { openModal } from './modal-shell.js';
import {
  FONT, IG_STORY,
  getSavedBgStyle, coverProxySrc, loadImage, paletteForStyle,
  roundRect, fitText, wrapLines, drawBackdrop, drawCoverTile, drawBrandFooter,
  bgPickerHTML, bindBgPicker, shareActionsHTML, bindShareActions,
} from './share-kit.js';

const LETTERS = ['A', 'B', 'C', 'D'];
const NUMBERS = ['1', '2', '3', '4'];

function bookLengthTag(b) {
  const words = estWordsClient(b, b.audio_runtime_minutes && !b.page_count ? 'listened' : 'read');
  const parts = [];
  if (b.page_count) parts.push(`${fmtNum(b.page_count)}p`);
  else if (b.audio_runtime_minutes) parts.push(`${Math.round((b.audio_runtime_minutes / 60) * 10) / 10}h`);
  if (words > 0) parts.push(`≈${fmtWords(words)}`);
  return parts.join(' · ');
}

export async function renderTbrPollCanvas(books, {
  bgStyle = 'blur',
  labels = 'letters',
  showGuide = false,
  headline = 'Help me pick my next read!',
} = {}) {
  const chosen = (books || []).slice(0, 4);
  const W = IG_STORY.w;
  const H = IG_STORY.h;
  const pal = paletteForStyle(bgStyle);
  const tags = labels === 'numbers' ? NUMBERS : LETTERS;

  const images = await Promise.all(chosen.map((b) => loadImage(coverProxySrc(b.cover_url))));
  const blurImg = images.find(Boolean) || null;

  const canvas = document.createElement('canvas');
  canvas.width = W;
  canvas.height = H;
  const ctx = canvas.getContext('2d');

  drawBackdrop(ctx, W, H, pal, { style: bgStyle, blurImg });

  const topY = IG_STORY.safeTop;
  const footY = H - IG_STORY.safeBottom + 44;
  const padX = 58;
  const contentW = W - padX * 2;

  // Header
  ctx.textAlign = 'center';
  ctx.fillStyle = pal.accent;
  ctx.font = `700 21px ${FONT}`;
  ctx.fillText('NEXT READ POLL', W / 2, topY + 18);

  ctx.fillStyle = pal.text;
  ctx.font = `800 46px ${FONT}`;
  ctx.fillText(fitText(ctx, headline || 'Help me pick my next read!', contentW), W / 2, topY + 76);

  // Reserve lower third (~340px above footer) as dedicated clean space for
  // Instagram's native Poll sticker.
  const stickerZoneH = 320;
  const gridTop = topY + 114;
  const gridBottom = footY - stickerZoneH - 28;
  const gridAvailH = gridBottom - gridTop;

  const n = chosen.length;
  if (n <= 2) {
    // Side-by-side large covers for 2 options
    const gap = 36;
    const cardW = Math.floor((contentW - gap) / 2);
    const cardH = Math.min(gridAvailH, 760);
    const cy = gridTop + Math.max(0, Math.round((gridAvailH - cardH) / 2));

    chosen.forEach((b, idx) => {
      const cx = padX + idx * (cardW + gap);
      roundRect(ctx, cx, cy, cardW, cardH, 22);
      ctx.fillStyle = pal.panel;
      ctx.fill();
      ctx.strokeStyle = pal.line;
      ctx.lineWidth = 1.5;
      ctx.stroke();

      const cw = Math.min(cardW - 52, 270);
      const ch = Math.round(cw * 1.5);
      const imgX = cx + Math.round((cardW - cw) / 2);
      const imgY = cy + 28;
      drawCoverTile(ctx, images[idx], b, imgX, imgY, cw, ch, pal, { radius: 14, shadow: true });

      // Option badge (A / B) pinned top-left of cover
      const bSize = 48;
      roundRect(ctx, imgX - 10, imgY - 10, bSize, bSize, 14);
      ctx.fillStyle = pal.accent;
      ctx.fill();
      ctx.textAlign = 'center';
      ctx.fillStyle = pal.isLight ? '#ffffff' : '#10131a';
      ctx.font = `900 26px ${FONT}`;
      ctx.fillText(tags[idx], imgX - 10 + bSize / 2, imgY - 10 + 33);

      // Title, author, length, moods
      let ty = imgY + ch + 38;
      ctx.textAlign = 'center';
      ctx.fillStyle = pal.text;
      ctx.font = `700 25px ${FONT}`;
      for (const ln of wrapLines(ctx, b.title || 'Untitled', cardW - 32, 2)) {
        ctx.fillText(ln, cx + cardW / 2, ty);
        ty += 31;
      }
      if (b.author) {
        ctx.fillStyle = pal.muted;
        ctx.font = `500 19px ${FONT}`;
        ctx.fillText(fitText(ctx, b.author, cardW - 32), cx + cardW / 2, ty + 4);
        ty += 30;
      }
      const lenStr = bookLengthTag(b);
      if (lenStr) {
        ctx.fillStyle = pal.accent;
        ctx.font = `600 18px ${FONT}`;
        ctx.fillText(lenStr, cx + cardW / 2, ty + 6);
      }
    });
  } else {
    // 2×2 compact cards for 3 or 4 options
    const gapX = 24;
    const gapY = 24;
    const cardW = Math.floor((contentW - gapX) / 2);
    const cardH = Math.min(Math.floor((gridAvailH - gapY) / 2), 460);
    const totalH = cardH * 2 + gapY;
    const startY = gridTop + Math.max(0, Math.round((gridAvailH - totalH) / 2));

    chosen.forEach((b, idx) => {
      const col = idx % 2;
      const row = Math.floor(idx / 2);
      // Center the 3rd card when there are 3 options
      const rowOffset = (n === 3 && row === 1) ? Math.round((cardW + gapX) / 2) : 0;
      const cx = padX + col * (cardW + gapX) + rowOffset;
      const cy = startY + row * (cardH + gapY);

      roundRect(ctx, cx, cy, cardW, cardH, 20);
      ctx.fillStyle = pal.panel;
      ctx.fill();
      ctx.strokeStyle = pal.line;
      ctx.lineWidth = 1.5;
      ctx.stroke();

      const ch = Math.min(cardH - 160, 255);
      const cw = Math.round(ch * (2 / 3));
      const imgX = cx + Math.round((cardW - cw) / 2);
      const imgY = cy + 20;
      drawCoverTile(ctx, images[idx], b, imgX, imgY, cw, ch, pal, { radius: 12, shadow: true });

      // Option badge (A/B/C/D)
      const bSize = 42;
      roundRect(ctx, imgX - 8, imgY - 8, bSize, bSize, 12);
      ctx.fillStyle = pal.accent;
      ctx.fill();
      ctx.textAlign = 'center';
      ctx.fillStyle = pal.isLight ? '#ffffff' : '#10131a';
      ctx.font = `900 22px ${FONT}`;
      ctx.fillText(tags[idx], imgX - 8 + bSize / 2, imgY - 8 + 29);

      let ty = imgY + ch + 32;
      ctx.textAlign = 'center';
      ctx.fillStyle = pal.text;
      ctx.font = `700 22px ${FONT}`;
      for (const ln of wrapLines(ctx, b.title || 'Untitled', cardW - 28, 2)) {
        ctx.fillText(ln, cx + cardW / 2, ty);
        ty += 27;
      }
      const lenStr = bookLengthTag(b);
      if (lenStr) {
        ctx.fillStyle = pal.muted;
        ctx.font = `500 17px ${FONT}`;
        ctx.fillText(fitText(ctx, lenStr, cardW - 28), cx + cardW / 2, Math.min(ty + 6, cy + cardH - 16));
      }
    });
  }

  // Optional IG Poll Sticker placement guide (off by default for clean export)
  if (showGuide) {
    const gzY = gridBottom + 34;
    const gzW = contentW - 120;
    const gzX = (W - gzW) / 2;
    const gzH = stickerZoneH - 74;
    ctx.save();
    roundRect(ctx, gzX, gzY, gzW, gzH, 24);
    ctx.setLineDash([12, 10]);
    ctx.strokeStyle = pal.accent;
    ctx.globalAlpha = 0.6;
    ctx.lineWidth = 2.5;
    ctx.stroke();
    ctx.setLineDash([]);
    ctx.textAlign = 'center';
    ctx.fillStyle = pal.muted;
    ctx.globalAlpha = 0.85;
    ctx.font = `600 22px ${FONT}`;
    ctx.fillText('Drop Instagram Poll sticker here', W / 2, gzY + gzH / 2 + 8);
    ctx.restore();
  }

  drawBrandFooter(ctx, W, footY, pal);
  return canvas;
}

export function openTbrPollModal(entries = []) {
  if (entries.length < 2) return;
  // Pre-select up to 4 books, prioritizing ⭐ Next Up first.
  const ordered = [...entries].sort((a, b) => (b.is_next_up ? 1 : 0) - (a.is_next_up ? 1 : 0));
  const selectedIds = new Set(ordered.slice(0, Math.min(4, ordered.length)).map((e) => e.book_id));

  let bgStyle = getSavedBgStyle('blur');
  let labels = 'letters';
  let showGuide = false;

  const pickedBooks = () => ordered.filter((e) => selectedIds.has(e.book_id)).slice(0, 4);

  openModal(`
    <h2 style="margin:0 0 6px">🗳 Pick My Next Read — Poll Card</h2>
    <p class="muted small" style="margin:0 0 12px">Choose 2–4 TBR books. Exports as a 9:16 Instagram Story with open space at the bottom for Instagram's native Poll sticker.</p>
    <div class="wrapped-studio" id="tp-studio">
      <div class="wrapped-studio-controls">
        <div class="seg-group" role="group" aria-label="Option labels">
          <button type="button" class="btn ghost seg-btn on" data-lbl="letters">A / B / C / D</button>
          <button type="button" class="btn ghost seg-btn" data-lbl="numbers">1 / 2 / 3 / 4</button>
        </div>
        ${bgPickerHTML(bgStyle)}
        <label class="wrapped-chk" title="Shows a dashed guide box where Instagram's Poll sticker fits">
          <input type="checkbox" id="tp-guide"> Sticker guide
        </label>
      </div>
      <div class="tp-picker" id="tp-picker" style="width:100%;max-height:140px;overflow:auto;display:flex;flex-wrap:wrap;gap:6px;padding:8px;border:1px solid var(--line);border-radius:10px;background:var(--panel-2)">
        ${ordered.slice(0, 30).map((e) => `
          <label class="pill" style="cursor:pointer;display:inline-flex;align-items:center;gap:5px;user-select:none">
            <input type="checkbox" class="tp-chk" value="${e.book_id}"${selectedIds.has(e.book_id) ? ' checked' : ''}>
            <span>${e.is_next_up ? '⭐ ' : ''}${esc(e.title)}</span>
          </label>`).join('')}
      </div>
      <div class="wrapped-preview-wrap" id="tp-preview"><div class="muted small">Rendering preview…</div></div>
      ${shareActionsHTML()}
    </div>`);

  const root = document.getElementById('tp-studio');
  if (!root) return;

  const render = () => renderTbrPollCanvas(pickedBooks(), { bgStyle, labels, showGuide });

  let seq = 0;
  const preview = root.querySelector('#tp-preview');
  const refresh = async () => {
    const books = pickedBooks();
    if (books.length < 2) {
      preview.innerHTML = '<div class="muted small">Select at least 2 books to render the poll card.</div>';
      return;
    }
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

  root.querySelectorAll('.tp-chk').forEach((cb) => {
    cb.addEventListener('change', () => {
      const id = Number(cb.value);
      if (cb.checked) {
        if (selectedIds.size >= 4) {
          cb.checked = false;
          return;
        }
        selectedIds.add(id);
      } else {
        if (selectedIds.size <= 2) {
          cb.checked = true;
          return;
        }
        selectedIds.delete(id);
      }
      refresh();
    });
  });

  root.querySelectorAll('[data-lbl]').forEach((btn) => {
    btn.addEventListener('click', () => {
      labels = btn.dataset.lbl;
      root.querySelectorAll('[data-lbl]').forEach((b) => b.classList.toggle('on', b === btn));
      refresh();
    });
  });
  bindBgPicker(root, (s) => { bgStyle = s; refresh(); });
  root.querySelector('#tp-guide')?.addEventListener('change', (e) => { showGuide = e.target.checked; refresh(); });

  bindShareActions(root, {
    render,
    filename: () => 'inkhearth-tbr-poll-story.png',
    title: () => 'Help me pick my next read — InkHearth',
  });
  refresh();
}
