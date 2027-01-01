// Instagram-Native Tier List exporter:
// - 4:5 Carousel (1080x1350): 1 crisp slide per non-empty tier (S -> D),
//   large 2:3 covers, optional titles, swipe indicator, Download All ZIP.
// - 9:16 Top Reads Story (1080x1920): vertical highlight grid of top tiers
//   (S & A, or all rated if few) with IG Story safe zones.
// - All 4 share-kit background styles + clean emoji-free Instagram caption.
import { esc, toast, guard } from './ui.js';
import { openModal } from './modal-shell.js';
import {
  FONT, IG_FEED, IG_STORY, TIER_COLORS,
  getSavedBgStyle, getSavedShowName, setSavedShowName,
  coverProxySrc, loadImage, paletteForStyle,
  roundRect, fitText, drawBackdrop, drawCoverTile, drawBrandFooter,
  bgPickerHTML, bindBgPicker, canNativeShareFiles, canCopyImage,
  shareCanvasPng, downloadCanvasPng, copyCanvasPng,
  captionBoxHTML, bindCaptionBox,
} from './share-kit.js';
import { buildStoreZip } from './cover-sticker.js';

const TIERS = ['S', 'A', 'B', 'C', 'D'];
const TIER_SUBTITLES = {
  S: 'Favorites',
  A: 'Excellent',
  B: 'Liked it',
  C: 'Fine',
  D: 'Disliked',
};

function groupRatedByTier(pool) {
  const byTier = Object.fromEntries(TIERS.map((t) => [t, []]));
  for (const b of pool || []) {
    if (b?.rating && byTier[b.rating]) byTier[b.rating].push(b);
  }
  return TIERS.filter((t) => byTier[t].length > 0).map((t) => ({ tier: t, books: byTier[t] }));
}

function chooseGrid(count, availW, availH, showTitles) {
  let best = { cols: 2, cw: 120, ch: 180, gapX: 24, gapY: 24, shown: Math.min(count, 16) };
  const maxShown = Math.min(count, 20);
  const titleH = showTitles ? 34 : 0;
  for (let cols = 2; cols <= 5; cols++) {
    const rows = Math.ceil(maxShown / cols);
    const gapX = cols >= 4 ? 18 : 26;
    const gapY = (cols >= 4 ? 18 : 24) + titleH;
    const maxW = Math.floor((availW - gapX * (cols - 1)) / cols);
    const maxH = Math.floor((availH - gapY * (rows - 1) - titleH) / rows);
    const cw = Math.min(maxW, Math.floor(maxH / 1.5));
    const ch = Math.round(cw * 1.5);
    if (cw > best.cw && cw >= 90) {
      best = { cols, cw, ch, gapX, gapY, shown: maxShown };
    }
  }
  return best;
}

async function renderTierCarouselSlide(group, {
  slideNum,
  totalSlides,
  bgStyle = 'theme',
  showTitles = true,
  ownerName = null,
} = {}) {
  const W = IG_FEED.w;
  const H = IG_FEED.h;
  const pad = IG_FEED.pad;
  const pal = paletteForStyle(bgStyle);

  const imgs = await Promise.all(group.books.slice(0, 20).map((b) => loadImage(coverProxySrc(b.cover_url))));
  const blurImg = imgs.find(Boolean) || null;

  const canvas = document.createElement('canvas');
  canvas.width = W;
  canvas.height = H;
  const ctx = canvas.getContext('2d');
  drawBackdrop(ctx, W, H, pal, { style: bgStyle, blurImg });

  const tierColor = TIER_COLORS[group.tier] || pal.accent;

  // Soft tier-tinted top wash
  const glow = ctx.createRadialGradient(W * 0.25, 0, 20, W * 0.25, 0, W * 0.9);
  glow.addColorStop(0, tierColor + '33');
  glow.addColorStop(1, 'rgba(0,0,0,0)');
  ctx.fillStyle = glow;
  ctx.fillRect(0, 0, W, H);

  // Header badge + title
  const topY = 58;
  roundRect(ctx, pad, topY, 92, 92, 22);
  ctx.fillStyle = tierColor;
  ctx.fill();
  ctx.fillStyle = '#ffffff';
  ctx.font = `900 50px ${FONT}`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(group.tier, pad + 46, topY + 48);

  const heading = `${group.tier} Tier · ${TIER_SUBTITLES[group.tier] || ''}`.replace(/ · $/, '');
  ctx.textAlign = 'left';
  ctx.textBaseline = 'top';
  ctx.fillStyle = pal.text;
  ctx.font = `800 44px ${FONT}`;
  ctx.fillText(heading, pad + 116, topY + 4);

  const subParts = [`${group.books.length} book${group.books.length === 1 ? '' : 's'}`];
  if (ownerName) subParts.push(ownerName);
  subParts.push(`Slide ${slideNum} of ${totalSlides}`);
  ctx.fillStyle = pal.muted;
  ctx.font = `600 24px ${FONT}`;
  ctx.fillText(subParts.join('  ·  '), pad + 116, topY + 58);

  // Cover grid
  const gridTop = topY + 130;
  const footY = H - 54;
  const availW = W - pad * 2;
  const availH = footY - 48 - gridTop;
  const books = group.books.slice(0, 20);
  const g = chooseGrid(books.length, availW, availH, showTitles);
  const rows = Math.ceil(books.length / g.cols);
  const totalGridW = g.cols * g.cw + (g.cols - 1) * g.gapX;
  const totalGridH = rows * g.ch + (rows - 1) * g.gapY + (showTitles ? 34 : 0);
  const startX = Math.round((W - totalGridW) / 2);
  const startY = gridTop + Math.max(0, Math.round((availH - totalGridH) / 2));

  books.forEach((b, i) => {
    const col = i % g.cols;
    const row = Math.floor(i / g.cols);
    // Center last incomplete row nicely
    const rowCount = row === rows - 1 ? books.length - row * g.cols : g.cols;
    const rowW = rowCount * g.cw + (rowCount - 1) * g.gapX;
    const rowStartX = Math.round((W - rowW) / 2);
    const cx = rowStartX + col * (g.cw + g.gapX);
    const cy = startY + row * (g.ch + g.gapY);
    drawCoverTile(ctx, imgs[i], b, cx, cy, g.cw, g.ch, pal, { radius: 14, shadow: true });

    if (showTitles) {
      ctx.fillStyle = pal.text;
      ctx.font = `600 20px ${FONT}`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'top';
      ctx.fillText(fitText(ctx, b.title || '', g.cw + 8), cx + g.cw / 2, cy + g.ch + 10);
    }
  });

  if (group.books.length > 20) {
    ctx.fillStyle = pal.muted;
    ctx.font = `600 20px ${FONT}`;
    ctx.textAlign = 'center';
    ctx.fillText(`+ ${group.books.length - 20} more in ${group.tier} Tier`, W / 2, footY - 34);
  }

  drawBrandFooter(ctx, W, footY, pal, slideNum < totalSlides ? 'Swipe for next tier →' : null);
  return canvas;
}

async function renderTierStory(groups, { bgStyle = 'theme', showTitles = false, ownerName = null } = {}) {
  const W = IG_STORY.w;
  const H = IG_STORY.h;
  const pad = IG_STORY.pad;
  const pal = paletteForStyle(bgStyle);

  // Pick S & A tiers first; if fewer than 3 books, include B as well.
  let top = groups.filter((g) => g.tier === 'S' || g.tier === 'A').flatMap((g) => g.books);
  let kicker = 'TOP TIER READS';
  if (top.length < 3) {
    top = groups.flatMap((g) => g.books);
    kicker = 'TIER LIST HIGHLIGHTS';
  }
  const books = top.slice(0, 12);
  const imgs = await Promise.all(books.map((b) => loadImage(coverProxySrc(b.cover_url))));
  const blurImg = imgs.find(Boolean) || null;

  const canvas = document.createElement('canvas');
  canvas.width = W;
  canvas.height = H;
  const ctx = canvas.getContext('2d');
  drawBackdrop(ctx, W, H, pal, { style: bgStyle, blurImg });

  const topY = IG_STORY.safeTop;
  const footY = H - IG_STORY.safeBottom + 44;

  ctx.textAlign = 'center';
  ctx.textBaseline = 'top';
  ctx.fillStyle = pal.accent;
  ctx.font = `700 24px ${FONT}`;
  ctx.fillText(kicker, W / 2, topY);

  ctx.fillStyle = pal.text;
  ctx.font = `800 50px ${FONT}`;
  ctx.fillText(ownerName ? `${ownerName}'s Tier List` : 'My Top Reads', W / 2, topY + 36);

  const counts = groups.map((g) => `${g.tier}: ${g.books.length}`).join('  ·  ');
  ctx.fillStyle = pal.muted;
  ctx.font = `600 23px ${FONT}`;
  ctx.fillText(counts, W / 2, topY + 100);

  const gridTop = topY + 156;
  const availW = W - pad * 2;
  const availH = footY - 46 - gridTop;
  const g = chooseGrid(books.length, availW, availH, showTitles);
  const rows = Math.ceil(books.length / g.cols);
  const totalGridH = rows * g.ch + (rows - 1) * g.gapY + (showTitles ? 34 : 0);
  const startY = gridTop + Math.max(0, Math.round((availH - totalGridH) / 2));

  books.forEach((b, i) => {
    const col = i % g.cols;
    const row = Math.floor(i / g.cols);
    const rowCount = row === rows - 1 ? books.length - row * g.cols : g.cols;
    const rowW = rowCount * g.cw + (rowCount - 1) * g.gapX;
    const rowStartX = Math.round((W - rowW) / 2);
    const cx = rowStartX + col * (g.cw + g.gapX);
    const cy = startY + row * (g.ch + g.gapY);
    drawCoverTile(ctx, imgs[i], b, cx, cy, g.cw, g.ch, pal, { radius: 14, shadow: true });

    // Small tier badge in top-right corner of each cover
    if (b.rating) {
      const tc = TIER_COLORS[b.rating] || pal.accent;
      roundRect(ctx, cx + g.cw - 44, cy + 10, 34, 34, 9);
      ctx.fillStyle = tc;
      ctx.fill();
      ctx.fillStyle = '#ffffff';
      ctx.font = `800 20px ${FONT}`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(b.rating, cx + g.cw - 27, cy + 28);
    }

    if (showTitles) {
      ctx.fillStyle = pal.text;
      ctx.font = `600 20px ${FONT}`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'top';
      ctx.fillText(fitText(ctx, b.title || '', g.cw + 8), cx + g.cw / 2, cy + g.ch + 10);
    }
  });

  drawBrandFooter(ctx, W, footY, pal);
  return canvas;
}

export function openTierIgModal({ pool, boardOwner } = {}) {
  const groups = groupRatedByTier(pool);
  if (!groups.length) {
    toast('No rated books to export — rate a few books on your tier board first.', true);
    return;
  }

  let mode = 'carousel'; // 'carousel' | 'story'
  let slideIdx = 0;
  let bgStyle = getSavedBgStyle('theme');
  let showTitles = true;
  const ownerName = boardOwner?.name || null;
  let showName = getSavedShowName(false);
  const activeOwnerName = () => (showName ? ownerName : null);
  const canShare = canNativeShareFiles();
  const canCopy = canCopyImage();

  openModal(`
    <h2 style="margin:0 0 6px">Instagram Tier List</h2>
    <p class="muted small" style="margin:0 0 12px">Sized for Instagram — 4:5 carousel slides (one per tier) or a 9:16 Top Reads Story.</p>
    <div class="wrapped-studio" id="tig-studio">
      <div class="wrapped-studio-controls">
        <div class="seg-group" role="group" aria-label="Instagram layout">
          <button type="button" class="btn ghost seg-btn on" data-tig-mode="carousel">4:5 Carousel (${groups.length} slides)</button>
          <button type="button" class="btn ghost seg-btn" data-tig-mode="story">9:16 Top Reads Story</button>
        </div>
        ${bgPickerHTML(bgStyle)}
      </div>
      <div class="wrapped-studio-controls" style="margin-top:-2px">
        <label class="wrapped-chk"><input type="checkbox" id="tig-titles" checked> Show book titles</label>
        ${ownerName ? `<label class="wrapped-chk"><input type="checkbox" id="tig-name"${showName ? ' checked' : ''}> Show name</label>` : ''}
        <div class="seg-group" id="tig-slides" role="group" aria-label="Tier slides">
          ${groups.map((g, i) => `<button type="button" class="btn ghost seg-btn${i === 0 ? ' on' : ''}" data-tig-slide="${i}">${g.tier} (${g.books.length})</button>`).join('')}
        </div>
      </div>
      <div style="display:flex;align-items:center;gap:10px;width:100%;justify-content:center">
        <button type="button" class="btn ghost" id="tig-prev" aria-label="Previous tier slide">‹</button>
        <div class="wrapped-preview-wrap" id="tig-preview" style="flex:1"><div class="muted small">Rendering…</div></div>
        <button type="button" class="btn ghost" id="tig-next" aria-label="Next tier slide">›</button>
      </div>
      <div class="wrapped-studio-actions">
        ${canShare ? '<button type="button" class="btn" id="tig-share">📤 Share</button>' : ''}
        <button type="button" class="btn${canShare ? ' ghost' : ''}" id="tig-dl">⬇ Download PNG</button>
        ${canCopy ? '<button type="button" class="btn ghost" id="tig-copy">📋 Copy image</button>' : ''}
        <button type="button" class="btn ghost" id="tig-zip">📦 Download all slides (ZIP)</button>
      </div>
      ${captionBoxHTML({ defaultStats: true, defaultTags: true })}
    </div>`);

  const root = document.getElementById('tig-studio');
  if (!root) return;
  const preview = root.querySelector('#tig-preview');
  const slidesBar = root.querySelector('#tig-slides');
  const prevBtn = root.querySelector('#tig-prev');
  const nextBtn = root.querySelector('#tig-next');
  const zipBtn = root.querySelector('#tig-zip');

  const renderCurrent = () => mode === 'story'
    ? renderTierStory(groups, { bgStyle, showTitles, ownerName: activeOwnerName() })
    : renderTierCarouselSlide(groups[slideIdx], {
      slideNum: slideIdx + 1,
      totalSlides: groups.length,
      bgStyle,
      showTitles,
      ownerName: activeOwnerName(),
    });

  let seq = 0;
  const syncUI = () => {
    const isCarousel = mode === 'carousel';
    slidesBar?.classList.toggle('hidden', !isCarousel || groups.length < 2);
    if (prevBtn) { prevBtn.hidden = !isCarousel || groups.length < 2; prevBtn.disabled = slideIdx === 0; }
    if (nextBtn) { nextBtn.hidden = !isCarousel || groups.length < 2; nextBtn.disabled = slideIdx === groups.length - 1; }
    if (zipBtn) zipBtn.hidden = !isCarousel || groups.length < 2;
    root.querySelectorAll('[data-tig-slide]').forEach((b) => b.classList.toggle('on', Number(b.dataset.tigSlide) === slideIdx));
  };

  const refresh = async () => {
    syncUI();
    const mySeq = ++seq;
    preview.innerHTML = '<div class="muted small">Rendering…</div>';
    try {
      const canvas = await renderCurrent();
      if (mySeq !== seq || !preview.isConnected) return;
      canvas.className = `wrapped-preview-canvas ${mode === 'story' ? 'is-story' : 'is-square'}`;
      preview.innerHTML = '';
      preview.appendChild(canvas);
    } catch {
      if (mySeq === seq && preview.isConnected) {
        preview.innerHTML = '<div class="muted small">Preview unavailable — try Download PNG.</div>';
      }
    }
  };

  root.querySelectorAll('[data-tig-mode]').forEach((btn) => {
    btn.addEventListener('click', () => {
      mode = btn.dataset.tigMode;
      root.querySelectorAll('[data-tig-mode]').forEach((b) => b.classList.toggle('on', b === btn));
      refresh();
    });
  });
  root.querySelectorAll('[data-tig-slide]').forEach((btn) => {
    btn.addEventListener('click', () => { slideIdx = Number(btn.dataset.tigSlide); refresh(); });
  });
  prevBtn?.addEventListener('click', () => { if (slideIdx > 0) { slideIdx--; refresh(); } });
  nextBtn?.addEventListener('click', () => { if (slideIdx < groups.length - 1) { slideIdx++; refresh(); } });
  bindBgPicker(root, (s) => { bgStyle = s; refresh(); });
  root.querySelector('#tig-titles')?.addEventListener('change', (e) => { showTitles = e.target.checked; refresh(); });
  root.querySelector('#tig-name')?.addEventListener('change', (e) => { showName = e.target.checked; setSavedShowName(showName); refresh(); });

  const currentFilename = () => mode === 'story'
    ? 'inkhearth-tier-list-story.png'
    : `inkhearth-tier-${slideIdx + 1}-${groups[slideIdx].tier.toLowerCase()}.png`;

  root.querySelector('#tig-share')?.addEventListener('click', guard(async () => {
    const canvas = await renderCurrent();
    await shareCanvasPng(canvas, currentFilename(), 'Tier List — InkHearth');
  }));
  root.querySelector('#tig-dl')?.addEventListener('click', guard(async () => {
    const canvas = await renderCurrent();
    const ok = await downloadCanvasPng(canvas, currentFilename());
    if (ok) toast('Saved PNG');
  }));
  root.querySelector('#tig-copy')?.addEventListener('click', guard(async () => {
    try {
      const canvas = await renderCurrent();
      const ok = await copyCanvasPng(canvas);
      toast(ok ? 'Copied image to clipboard' : 'Copy not supported in this browser', !ok);
    } catch {
      toast('Could not copy image — try Download PNG', true);
    }
  }));
  zipBtn?.addEventListener('click', guard(async () => {
    const prev = zipBtn.textContent;
    zipBtn.disabled = true;
    try {
      const entries = [];
      for (let i = 0; i < groups.length; i++) {
        zipBtn.textContent = `Rendering ${i + 1}/${groups.length}…`;
        const canvas = await renderTierCarouselSlide(groups[i], {
          slideNum: i + 1,
          totalSlides: groups.length,
          bgStyle,
          showTitles,
          ownerName: activeOwnerName(),
        });
        const blob = await new Promise((res) => canvas.toBlob(res, 'image/png'));
        if (!blob) continue;
        entries.push({
          name: `${String(i + 1).padStart(2, '0')}-tier-${groups[i].tier.toLowerCase()}.png`,
          data: new Uint8Array(await blob.arrayBuffer()),
        });
      }
      const zip = buildStoreZip(entries);
      const url = URL.createObjectURL(zip);
      const a = document.createElement('a');
      a.href = url;
      a.download = `inkhearth-tier-list-carousel.zip`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 5000);
      toast(`Downloaded ZIP with ${entries.length} tier slides`);
    } finally {
      zipBtn.disabled = false;
      zipBtn.textContent = prev;
    }
  }));

  bindCaptionBox(root, ({ stats, tags }) => {
    const total = groups.reduce((n, g) => n + g.books.length, 0);
    const sGroup = groups.find((g) => g.tier === 'S');
    const name = activeOwnerName();
    const lines = [name ? `${name}'s Book Tier List (${total} books).` : `My Book Tier List (${total} books).`];
    if (sGroup?.books.length) {
      const topTitles = sGroup.books.slice(0, 3).map((b) => b.title).join(', ');
      lines.push(`S Tier favorites: ${topTitles}${sGroup.books.length > 3 ? ` and ${sGroup.books.length - 3} more` : ''}.`);
    }
    if (stats) {
      lines.push(groups.map((g) => `${g.tier} Tier: ${g.books.length}`).join(' · '));
    }
    if (tags) {
      lines.push('', '#bookstagram #booktierlist #readingwrapup #bookrecommendations #inkhearth');
    }
    return lines.join('\n');
  });

  refresh();
}
