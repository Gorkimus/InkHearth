// Single-Book "Just Finished" / Review Share Card (Feed 4:5 & Story 9:16).
// Uses share-kit.js for 4 background styles (including blurred cover art),
// IG Story safe zones, and mobile native Web Share API.
import { esc, fmtWords, fmtNum, estWordsClient } from './ui.js';
import { openModal } from './modal-shell.js';
import {
  FONT, IG_FEED, IG_STORY, TIER_COLORS,
  getSavedBgStyle, coverProxySrc, loadImage, paletteForStyle,
  roundRect, fitText, wrapLines, drawBackdrop, drawCoverTile, drawBrandFooter,
  bgPickerHTML, bindBgPicker, shareActionsHTML, bindShareActions,
  genreHashtags, captionBoxHTML, bindCaptionBox,
} from './share-kit.js';

const TIER_LABEL = { S: 'S Tier · Loved it', A: 'A Tier · Excellent', B: 'B Tier · Liked it', C: 'C Tier · Fine', D: 'D Tier · Disliked' };

function diffDays(a, b) {
  if (!a || !b) return null;
  const d = Math.round((new Date(b.slice(0, 10) + 'T12:00:00Z') - new Date(a.slice(0, 10) + 'T12:00:00Z')) / 86_400_000);
  return Number.isFinite(d) && d >= 0 && d <= 3650 ? d + 1 : null;
}

function bookStatLine(book, ev) {
  const parts = [];
  if (ev?.format === 'listened') parts.push('🎧 Listened');
  else if (ev?.format === 'read') parts.push('📖 Read');

  const days = ev?.started_at && ev?.finished_at ? diffDays(ev.started_at, ev.finished_at) : null;
  if (days != null) parts.push(`${days} day${days === 1 ? '' : 's'}`);

  const words = estWordsClient(book, ev?.format || 'read');
  if (words > 0) parts.push(`${book.word_count ? '' : '≈'}${fmtWords(words)} words`);

  if (ev?.format === 'listened' && book.audio_runtime_minutes) {
    parts.push(`${Math.round((book.audio_runtime_minutes / 60) * 10) / 10} hrs`);
  } else if (book.page_count) {
    parts.push(`${fmtNum(book.page_count)} pages`);
  }
  return parts.join('  ·  ');
}

export async function renderBookShareCanvas(book, ev, {
  format = 'feed',
  bgStyle = 'blur',
  showStats = true,
  showQuote = true,
  quoteText = '',
} = {}) {
  const isStory = format === 'story';
  const dim = isStory ? IG_STORY : IG_FEED;
  const W = dim.w;
  const H = dim.h;
  const pal = paletteForStyle(bgStyle);

  const img = await loadImage(coverProxySrc(book.cover_url));
  const canvas = document.createElement('canvas');
  canvas.width = W;
  canvas.height = H;
  const ctx = canvas.getContext('2d');

  drawBackdrop(ctx, W, H, pal, { style: bgStyle, blurImg: img });

  // Content vertical bounds respecting IG Story safe zones.
  const topY = isStory ? dim.safeTop : 74;
  const footY = isStory ? H - dim.safeBottom + 44 : H - 46;
  const padX = 76;
  const contentW = W - padX * 2;

  // Kicker
  const kicker = ev?.status === 'reading'
    ? 'CURRENTLY READING'
    : ev?.status === 'dnf'
      ? `DID NOT FINISH · ${ev.dnf_percent || 50}%`
      : ev?.status === 'finished'
        ? 'JUST FINISHED'
        : 'ON MY SHELF';
  ctx.textAlign = 'center';
  ctx.fillStyle = pal.accent;
  ctx.font = `700 22px ${FONT}`;
  ctx.fillText(kicker, W / 2, topY + 20);

  // Cover tile
  const hasQuote = Boolean(showQuote && quoteText.trim());
  const cw = isStory ? (hasQuote ? 350 : 410) : (hasQuote ? 290 : 350);
  const ch = Math.round(cw * 1.5);
  const cx = Math.round((W - cw) / 2);
  let yCur = topY + (isStory ? 56 : 44);
  drawCoverTile(ctx, img, book, cx, yCur, cw, ch, pal, { radius: 20, shadow: true });
  yCur += ch + (isStory ? 48 : 38);

  // Title (up to 2 lines)
  ctx.textAlign = 'center';
  ctx.fillStyle = pal.text;
  const titleSize = isStory ? 44 : 40;
  ctx.font = `800 ${titleSize}px ${FONT}`;
  const titleLines = wrapLines(ctx, book.title || 'Untitled', contentW, 2);
  for (const ln of titleLines) {
    ctx.fillText(ln, W / 2, yCur);
    yCur += titleSize * 1.18;
  }

  // Author + Series
  const authors = (book.authors?.length ? book.authors.join(', ') : book.author) || '';
  if (authors) {
    ctx.fillStyle = pal.muted;
    ctx.font = `500 26px ${FONT}`;
    ctx.fillText(fitText(ctx, authors, contentW), W / 2, yCur + 4);
    yCur += 38;
  }
  if (book.series_name) {
    const serLabel = book.series_order != null ? `${book.series_name} #${book.series_order}` : book.series_name;
    ctx.fillStyle = pal.accent;
    ctx.font = `600 21px ${FONT}`;
    ctx.fillText(fitText(ctx, serLabel, contentW), W / 2, yCur + 2);
    yCur += 34;
  }

  // Tier & Narration Rating pills
  const badges = [];
  if (ev?.rating) badges.push({ text: TIER_LABEL[ev.rating] || `Tier ${ev.rating}`, color: TIER_COLORS[ev.rating] || pal.accent });
  if (ev?.narration_rating) badges.push({ text: `🎧 Narration ${ev.narration_rating}`, color: TIER_COLORS[ev.narration_rating] || pal.accent });
  if (badges.length) {
    yCur += 12;
    ctx.font = `700 22px ${FONT}`;
    const pillH = 48;
    const gap = 14;
    const widths = badges.map((b) => Math.round(ctx.measureText(b.text).width + 40));
    const totalW = widths.reduce((a, b) => a + b, 0) + gap * (badges.length - 1);
    let bx = (W - totalW) / 2;
    badges.forEach((b, idx) => {
      const bw = widths[idx];
      roundRect(ctx, bx, yCur, bw, pillH, 24);
      ctx.fillStyle = b.color;
      ctx.fill();
      ctx.fillStyle = '#ffffff';
      ctx.textAlign = 'center';
      ctx.fillText(b.text, bx + bw / 2, yCur + 31);
      bx += bw + gap;
    });
    yCur += pillH + 22;
  }

  // Stat line
  if (showStats) {
    const statsStr = bookStatLine(book, ev);
    if (statsStr) {
      yCur += 6;
      ctx.textAlign = 'center';
      ctx.fillStyle = pal.muted;
      ctx.font = `600 22px ${FONT}`;
      ctx.fillText(fitText(ctx, statsStr, contentW), W / 2, yCur + 12);
      yCur += 36;
    }
  }

  // Optional Review Pull-Quote card
  if (hasQuote) {
    const availH = footY - 46 - yCur;
    if (availH >= 110) {
      yCur += 14;
      const qPadX = 30;
      const qPadY = 22;
      const qFont = isStory ? 25 : 23;
      ctx.font = `italic 500 ${qFont}px ${FONT}`;
      const maxLines = Math.max(2, Math.min(5, Math.floor((availH - qPadY * 2) / (qFont * 1.38))));
      const lines = wrapLines(ctx, `“${quoteText.trim()}”`, contentW - qPadX * 2, maxLines);
      const boxH = lines.length * (qFont * 1.38) + qPadY * 2;
      roundRect(ctx, padX, yCur, contentW, boxH, 18);
      ctx.fillStyle = pal.panel;
      ctx.fill();
      ctx.strokeStyle = pal.line;
      ctx.lineWidth = 1.5;
      ctx.stroke();

      ctx.textAlign = 'center';
      ctx.fillStyle = pal.text;
      lines.forEach((ln, idx) => {
        ctx.fillText(ln, W / 2, yCur + qPadY + qFont + idx * (qFont * 1.38));
      });
    }
  }

  drawBrandFooter(ctx, W, footY, pal);
  return canvas;
}

export function openBookShareModal(book, events = [], { onBack } = {}) {
  // Prefer the latest finished/dnf/reading event with notes or rating.
  const ev = events.find((e) => e.status === 'finished' && e.rating)
    || events.find((e) => e.status === 'finished')
    || events[0]
    || null;
  const initialNote = ev && !ev.private && ev.notes ? String(ev.notes).trim() : '';

  let format = 'feed';
  let bgStyle = getSavedBgStyle(book.cover_url ? 'blur' : 'theme');
  let showStats = true;
  let showQuote = Boolean(initialNote);
  let quoteText = initialNote;

  openModal(`
    <div style="display:flex;align-items:center;gap:10px;margin-bottom:8px">
      ${onBack ? '<button type="button" class="btn ghost" id="bs-back" style="padding:4px 10px;font-size:12px">← Back</button>' : ''}
      <h2 style="margin:0;flex:1">Share Book Card</h2>
    </div>
    <p class="muted small" style="margin:0 0 12px">Ready for Instagram Feed (4:5) or Stories (9:16 with safe margins).</p>
    <div class="wrapped-studio" id="bs-studio">
      <div class="wrapped-studio-controls">
        <div class="seg-group" role="group" aria-label="Aspect ratio">
          <button type="button" class="btn ghost seg-btn on" data-fmt="feed">Feed 4:5</button>
          <button type="button" class="btn ghost seg-btn" data-fmt="story">Story 9:16</button>
        </div>
        ${bgPickerHTML(bgStyle)}
      </div>
      <div class="wrapped-studio-controls" style="margin-top:-2px">
        <label class="wrapped-chk"><input type="checkbox" id="bs-stats" checked> Show stats</label>
        <label class="wrapped-chk"><input type="checkbox" id="bs-quote-on"${showQuote ? ' checked' : ''}> Include quote / note</label>
      </div>
      <div id="bs-quote-wrap" class="${showQuote ? '' : 'hidden'}" style="width:100%">
        <textarea id="bs-quote-in" rows="2" placeholder="Add a short thought or pull-quote for the card…" style="width:100%;font-size:13px">${esc(quoteText)}</textarea>
      </div>
      <div class="wrapped-preview-wrap" id="bs-preview"><div class="muted small">Rendering preview…</div></div>
      ${shareActionsHTML()}
      ${captionBoxHTML({ includeSeries: Boolean(book.series_name), defaultStats: true, defaultTags: true })}
    </div>`);

  const root = document.getElementById('bs-studio');
  if (!root) return;
  document.getElementById('bs-back')?.addEventListener('click', () => onBack?.());

  const slug = String(book.title || 'book').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'book';
  const render = () => renderBookShareCanvas(book, ev, { format, bgStyle, showStats, showQuote, quoteText });

  let seq = 0;
  const preview = root.querySelector('#bs-preview');
  const refresh = async () => {
    const mySeq = ++seq;
    preview.innerHTML = '<div class="muted small">Rendering preview…</div>';
    try {
      const canvas = await render();
      if (mySeq !== seq || !preview.isConnected) return;
      canvas.className = `wrapped-preview-canvas ${format === 'story' ? 'is-story' : 'is-square'}`;
      preview.innerHTML = '';
      preview.appendChild(canvas);
    } catch {
      if (mySeq === seq && preview.isConnected) {
        preview.innerHTML = '<div class="muted small">Preview unavailable — use Download PNG.</div>';
      }
    }
  };

  root.querySelectorAll('[data-fmt]').forEach((btn) => {
    btn.addEventListener('click', () => {
      format = btn.dataset.fmt;
      root.querySelectorAll('[data-fmt]').forEach((b) => b.classList.toggle('on', b === btn));
      refresh();
    });
  });
  bindBgPicker(root, (s) => { bgStyle = s; refresh(); });
  root.querySelector('#bs-stats')?.addEventListener('change', (e) => { showStats = e.target.checked; refresh(); });
  root.querySelector('#bs-quote-on')?.addEventListener('change', (e) => {
    showQuote = e.target.checked;
    root.querySelector('#bs-quote-wrap')?.classList.toggle('hidden', !showQuote);
    refresh();
  });
  let quoteTimer = null;
  root.querySelector('#bs-quote-in')?.addEventListener('input', (e) => {
    quoteText = e.target.value;
    clearTimeout(quoteTimer);
    quoteTimer = setTimeout(refresh, 220);
  });

  bindShareActions(root, {
    render,
    filename: () => `inkhearth-${slug}-${format}.png`,
    title: () => `${book.title} — InkHearth`,
  });

  bindCaptionBox(root, ({ series, stats, tags }) => {
    const authors = (book.authors?.length ? book.authors.join(', ') : book.author) || '';
    const verb = ev?.status === 'reading'
      ? 'Currently reading'
      : ev?.status === 'dnf'
        ? 'Did not finish'
        : 'Just finished';
    const ratingPart = ev?.rating ? ` (${ev.rating} Tier)` : '';
    const lines = [`${verb} ${book.title || 'Untitled'}${authors ? ` by ${authors}` : ''}${ratingPart}.`];
    if (series && book.series_name) {
      lines.push(book.series_order != null ? `${book.series_name} #${book.series_order}` : book.series_name);
    }
    if (quoteText.trim()) {
      lines.push('', quoteText.trim());
    }
    if (stats) {
      const sBits = [];
      const days = ev?.started_at && ev?.finished_at ? diffDays(ev.started_at, ev.finished_at) : null;
      const mode = ev?.format === 'listened' ? 'Listened' : 'Read';
      if (days != null) sBits.push(`${mode} in ${days} day${days === 1 ? '' : 's'}`);
      else if (ev?.format) sBits.push(mode);
      if (ev?.format === 'listened' && book.audio_runtime_minutes) {
        sBits.push(`${Math.round((book.audio_runtime_minutes / 60) * 10) / 10} hrs`);
      } else if (book.page_count) {
        sBits.push(`${fmtNum(book.page_count)} pages`);
      }
      const words = estWordsClient(book, ev?.format || 'read');
      if (words > 0) sBits.push(`${book.word_count ? '' : '~'}${fmtWords(words)} words`);
      if (sBits.length) lines.push(sBits.join(' · '));
    }
    if (tags) {
      const gTags = genreHashtags(book.genres, 3);
      const base = ['#bookstagram', ...gTags, ev?.status === 'reading' ? '#currentlyreading' : '#bookreview', '#inkhearth'];
      lines.push('', [...new Set(base)].join(' '));
    }
    return lines.join('\n');
  });

  refresh();
}
