// Cover Sticker & Instagram Cutout exporter (single book + batch).
// Modes:
// - 'transparent': Transparent PNG sticker ready to copy/paste directly into
//   Instagram Stories (Aa -> Paste) or save/share as a sticker.
// - 'cutout': Centered cover with generous high-contrast solid padding so
//   Instagram's Cutouts AI cleanly selects the whole rectangular book in one tap.
//
// Zero external dependencies: includes a compact uncompressed (STORE) ZIP
// builder for batch exports (PNGs are already compressed, so STORE is faster
// and opens natively on iOS Files, Android, macOS, and Windows).
import { esc, toast, guard } from './ui.js';
import { openModal } from './modal-shell.js';
import {
  FONT, TIER_COLORS, coverProxySrc, loadImage, roundRect,
  canNativeShareFiles, canCopyImage, copyCanvasPng,
  shareActionsHTML, bindShareActions,
} from './share-kit.js';

const PREFS_KEY = 'bt-cover-sticker-prefs';

const DEFAULT_PREFS = {
  mode: 'transparent', // 'transparent' | 'cutout'
  bg: 'auto',          // 'auto' | 'white' | 'dark' | 'green' (cutout mode only)
  rounded: true,
  border: false,       // white die-cut sticker outline
  shadow: true,
  spine: false,        // subtle 3D book spine + page edge
  showTier: false,     // optional corner tier badge (S/A/B/C/D)
  showProgress: false, // optional bottom progress bar pill
  showFormat: false,   // optional top-left format pill (Reading / Audiobook)
};

function loadPrefs() {
  try {
    const raw = JSON.parse(localStorage.getItem(PREFS_KEY) || '{}');
    return {
      mode: raw.mode === 'cutout' ? 'cutout' : 'transparent',
      bg: ['auto', 'white', 'dark', 'green'].includes(raw.bg) ? raw.bg : 'auto',
      rounded: raw.rounded !== false,
      border: Boolean(raw.border),
      shadow: raw.shadow !== false,
      spine: Boolean(raw.spine),
      showTier: Boolean(raw.showTier),
      showProgress: Boolean(raw.showProgress),
      showFormat: Boolean(raw.showFormat),
    };
  } catch {
    return { ...DEFAULT_PREFS };
  }
}

function savePrefs(p) {
  try {
    localStorage.setItem(PREFS_KEY, JSON.stringify(p));
  } catch {}
}

function slugify(str) {
  return String(str || 'book')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48) || 'book';
}

// Sample the average luminance around the outer edge of the cover image so
// 'auto' cutout backgrounds pick crisp white for dark covers and deep charcoal
// for light covers (maximizing edge contrast for Instagram's Cutouts AI).
function pickAutoContrastBg(img) {
  if (!img) return '#ffffff';
  try {
    const s = 32;
    const c = document.createElement('canvas');
    c.width = s;
    c.height = s;
    const ctx = c.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(img, 0, 0, s, s);
    const { data } = ctx.getImageData(0, 0, s, s);
    let sum = 0;
    let count = 0;
    for (let y = 0; y < s; y++) {
      for (let x = 0; x < s; x++) {
        if (x > 2 && x < s - 3 && y > 2 && y < s - 3) continue;
        const idx = (y * s + x) * 4;
        const lum = 0.2126 * data[idx] + 0.7152 * data[idx + 1] + 0.0722 * data[idx + 2];
        sum += lum;
        count++;
      }
    }
    const avg = count ? sum / count : 128;
    return avg > 155 ? '#14161c' : '#ffffff';
  } catch {
    return '#ffffff';
  }
}

function resolveCutoutBg(bgChoice, img) {
  if (bgChoice === 'white') return '#ffffff';
  if (bgChoice === 'dark') return '#14161c';
  if (bgChoice === 'green') return '#00c853';
  return pickAutoContrastBg(img);
}

// Draw the cover into a 2:3 box using center-crop ('cover' fit) so covers with
// slightly non-2:3 dimensions fill cleanly with no hairline bars or stretching.
function drawCoverFill(ctx, img, x, y, w, h) {
  const ir = img.naturalWidth / Math.max(1, img.naturalHeight);
  const tr = w / h;
  let sx = 0, sy = 0, sw = img.naturalWidth, sh = img.naturalHeight;
  if (ir > tr) {
    sw = Math.round(img.naturalHeight * tr);
    sx = Math.round((img.naturalWidth - sw) / 2);
  } else if (ir < tr) {
    sh = Math.round(img.naturalWidth / tr);
    sy = Math.round((img.naturalHeight - sh) / 2);
  }
  ctx.drawImage(img, sx, sy, sw, sh, x, y, w, h);
}

export async function renderCoverStickerCanvas(book, opts = {}) {
  const cfg = { ...DEFAULT_PREFS, ...opts };
  const isCutout = cfg.mode === 'cutout';

  // High-res 2:3 cover tile inside a padded frame.
  // Cutout mode uses slightly wider solid margins (~18%) so Instagram's AI
  // segmentation isolates the entire book rectangle cleanly on the first tap.
  const cw = 680;
  const ch = 1020;
  const padX = isCutout ? 180 : 90;
  const padY = isCutout ? 180 : 90;
  const W = cw + padX * 2;
  const H = ch + padY * 2;
  const x = padX;
  const y = padY;
  const r = cfg.rounded ? 28 : 0;
  const borderW = cfg.border ? 22 : 0;

  const img = await loadImage(coverProxySrc(book.cover_url));

  const canvas = document.createElement('canvas');
  canvas.width = W;
  canvas.height = H;
  const ctx = canvas.getContext('2d');
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';

  // Background
  if (isCutout) {
    ctx.fillStyle = resolveCutoutBg(cfg.bg, img);
    ctx.fillRect(0, 0, W, H);
  } else {
    ctx.clearRect(0, 0, W, H);
  }

  // Drop shadow behind outer silhouette (border if enabled, else cover)
  const ox = x - borderW;
  const oy = y - borderW;
  const ow = cw + borderW * 2;
  const oh = ch + borderW * 2;
  const or = cfg.rounded ? r + Math.round(borderW * 0.7) : 0;

  if (cfg.shadow) {
    ctx.save();
    ctx.shadowColor = isCutout ? 'rgba(0, 0, 0, 0.24)' : 'rgba(0, 0, 0, 0.44)';
    ctx.shadowBlur = isCutout ? 30 : 42;
    ctx.shadowOffsetX = 0;
    ctx.shadowOffsetY = isCutout ? 14 : 20;
    ctx.fillStyle = cfg.border ? '#ffffff' : '#11151d';
    if (or > 0) {
      roundRect(ctx, ox, oy, ow, oh, or);
      ctx.fill();
    } else {
      ctx.fillRect(ox, oy, ow, oh);
    }
    ctx.restore();
  }

  // Optional white die-cut sticker border
  if (cfg.border) {
    ctx.save();
    ctx.fillStyle = '#ffffff';
    if (or > 0) {
      roundRect(ctx, ox, oy, ow, oh, or);
      ctx.fill();
    } else {
      ctx.fillRect(ox, oy, ow, oh);
    }
    ctx.restore();
  }

  // Cover art (clipped to rounded rect if enabled)
  ctx.save();
  if (r > 0) {
    roundRect(ctx, x, y, cw, ch, r);
    ctx.clip();
  } else {
    ctx.beginPath();
    ctx.rect(x, y, cw, ch);
    ctx.clip();
  }

  if (img) {
    drawCoverFill(ctx, img, x, y, cw, ch);
  } else {
    ctx.fillStyle = '#1f2532';
    ctx.fillRect(x, y, cw, ch);
    ctx.fillStyle = '#8b93a7';
    ctx.font = `700 44px ${FONT}`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText((book.title || '?').slice(0, 18), x + cw / 2, y + ch / 2);
  }

  // Optional subtle 3D book spine groove + glossy highlight + right page edge
  if (cfg.spine) {
    // Left spine crease gradient
    const spineG = ctx.createLinearGradient(x, 0, x + 54, 0);
    spineG.addColorStop(0, 'rgba(0, 0, 0, 0.34)');
    spineG.addColorStop(0.22, 'rgba(255, 255, 255, 0.16)');
    spineG.addColorStop(0.36, 'rgba(0, 0, 0, 0.22)');
    spineG.addColorStop(0.55, 'rgba(255, 255, 255, 0.08)');
    spineG.addColorStop(1, 'rgba(0, 0, 0, 0)');
    ctx.fillStyle = spineG;
    ctx.fillRect(x, y, 54, ch);

    // Subtle top-to-bottom sheen
    const sheen = ctx.createLinearGradient(x, y, x + cw, y + ch);
    sheen.addColorStop(0, 'rgba(255, 255, 255, 0.09)');
    sheen.addColorStop(0.45, 'rgba(255, 255, 255, 0)');
    sheen.addColorStop(1, 'rgba(0, 0, 0, 0.10)');
    ctx.fillStyle = sheen;
    ctx.fillRect(x, y, cw, ch);

    // Thin right-edge rim
    const rightG = ctx.createLinearGradient(x + cw - 12, 0, x + cw, 0);
    rightG.addColorStop(0, 'rgba(0, 0, 0, 0)');
    rightG.addColorStop(1, 'rgba(255, 255, 255, 0.22)');
    ctx.fillStyle = rightG;
    ctx.fillRect(x + cw - 12, y, 12, ch);
  }

  // Crisp subtle inner edge definition (especially helpful on dark/white covers)
  ctx.strokeStyle = 'rgba(255, 255, 255, 0.10)';
  ctx.lineWidth = 2;
  if (r > 0) {
    roundRect(ctx, x + 1, y + 1, cw - 2, ch - 2, Math.max(0, r - 1));
    ctx.stroke();
  } else {
    ctx.strokeRect(x + 1, y + 1, cw - 2, ch - 2);
  }
  ctx.restore();

  // Optional Photo-Overlay Badges (great for pasting onto real-life IG Story photos)
  const tierVal = book.tier || book.rating || null;
  if (cfg.showTier && tierVal) {
    ctx.save();
    ctx.shadowColor = 'rgba(0, 0, 0, 0.36)';
    ctx.shadowBlur = 18;
    ctx.shadowOffsetY = 6;
    const bw = 188;
    const bh = 74;
    const bx = x + cw - bw + 26;
    const by = y - 28;
    roundRect(ctx, bx, by, bw, bh, bh / 2);
    ctx.fillStyle = TIER_COLORS[tierVal] || '#5b8def';
    ctx.fill();
    ctx.strokeStyle = '#ffffff';
    ctx.lineWidth = 6;
    ctx.stroke();
    ctx.fillStyle = '#ffffff';
    ctx.font = `800 34px ${FONT}`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(`${tierVal} TIER`, bx + bw / 2, by + bh / 2 + 1);
    ctx.restore();
  }

  const fmtVal = book.format || null;
  if (cfg.showFormat && fmtVal) {
    ctx.save();
    ctx.shadowColor = 'rgba(0, 0, 0, 0.34)';
    ctx.shadowBlur = 16;
    ctx.shadowOffsetY = 6;
    const lbl = fmtVal === 'listened' ? 'Audiobook' : 'Reading';
    ctx.font = `700 30px ${FONT}`;
    const tw = Math.ceil(ctx.measureText(lbl).width);
    const bw = tw + 52;
    const bh = 66;
    const bx = x - 22;
    const by = y - 24;
    roundRect(ctx, bx, by, bw, bh, bh / 2);
    ctx.fillStyle = 'rgba(16, 19, 26, 0.90)';
    ctx.fill();
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.28)';
    ctx.lineWidth = 4;
    ctx.stroke();
    ctx.fillStyle = '#ffffff';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(lbl, bx + bw / 2, by + bh / 2 + 1);
    ctx.restore();
  }

  const pctVal = Number.isFinite(Number(book.percent)) ? Math.max(0, Math.min(100, Math.round(Number(book.percent)))) : null;
  if (cfg.showProgress && pctVal != null && pctVal > 0 && pctVal < 100) {
    ctx.save();
    ctx.shadowColor = 'rgba(0, 0, 0, 0.40)';
    ctx.shadowBlur = 22;
    ctx.shadowOffsetY = 8;
    const pw = cw - 72;
    const ph = 76;
    const px = x + 36;
    const py = y + ch - 42;
    roundRect(ctx, px, py, pw, ph, ph / 2);
    ctx.fillStyle = 'rgba(16, 19, 26, 0.92)';
    ctx.fill();
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.22)';
    ctx.lineWidth = 4;
    ctx.stroke();

    const barX = px + 34;
    const barY = py + 29;
    const barW = pw - 168;
    const barH = 18;
    roundRect(ctx, barX, barY, barW, barH, barH / 2);
    ctx.fillStyle = 'rgba(255, 255, 255, 0.18)';
    ctx.fill();
    const fillW = Math.max(barH, Math.round((pctVal / 100) * barW));
    roundRect(ctx, barX, barY, fillW, barH, barH / 2);
    ctx.fillStyle = '#e8b058';
    ctx.fill();

    ctx.fillStyle = '#ffffff';
    ctx.font = `800 30px ${FONT}`;
    ctx.textAlign = 'right';
    ctx.textBaseline = 'middle';
    ctx.fillText(`${pctVal}%`, px + pw - 30, py + ph / 2 + 1);
    ctx.restore();
  }

  return canvas;
}

// ---------- Minimal STORE (uncompressed) ZIP builder ----------
// PNGs are already compressed, so STORE ZIP is fast, tiny, and opens natively
// everywhere (iOS Files, Android, Windows, macOS).
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    t[i] = c >>> 0;
  }
  return t;
})();

function crc32(bytes) {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

export function buildStoreZip(entries) {
  // entries: [{ name: string, data: Uint8Array }]
  const enc = new TextEncoder();
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBytes = enc.encode(entry.name);
    const data = entry.data;
    const crc = crc32(data);
    const size = data.length;

    const local = new ArrayBuffer(30 + nameBytes.length);
    const lv = new DataView(local);
    lv.setUint32(0, 0x04034b50, true); // local file header sig
    lv.setUint16(4, 20, true);         // version needed
    lv.setUint16(6, 0x0800, true);     // UTF-8 filename flag
    lv.setUint16(8, 0, true);          // method 0 = STORE
    lv.setUint16(10, 0, true);         // mod time
    lv.setUint16(12, 0, true);         // mod date
    lv.setUint32(14, crc, true);
    lv.setUint32(18, size, true);
    lv.setUint32(22, size, true);
    lv.setUint16(26, nameBytes.length, true);
    lv.setUint16(28, 0, true);
    new Uint8Array(local, 30).set(nameBytes);

    localParts.push(new Uint8Array(local), data);

    const central = new ArrayBuffer(46 + nameBytes.length);
    const cv = new DataView(central);
    cv.setUint32(0, 0x02014b50, true); // central dir header sig
    cv.setUint16(4, 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint16(8, 0x0800, true);
    cv.setUint16(10, 0, true);
    cv.setUint16(12, 0, true);
    cv.setUint16(14, 0, true);
    cv.setUint32(16, crc, true);
    cv.setUint32(20, size, true);
    cv.setUint32(24, size, true);
    cv.setUint16(28, nameBytes.length, true);
    cv.setUint16(30, 0, true);
    cv.setUint16(32, 0, true);
    cv.setUint16(34, 0, true);
    cv.setUint16(36, 0, true);
    cv.setUint32(38, 0, true);
    cv.setUint32(42, offset, true);
    new Uint8Array(central, 46).set(nameBytes);

    centralParts.push(new Uint8Array(central));
    offset += 30 + nameBytes.length + size;
  }

  const centralSize = centralParts.reduce((s, p) => s + p.length, 0);
  const eocd = new ArrayBuffer(22);
  const ev = new DataView(eocd);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(4, 0, true);
  ev.setUint16(6, 0, true);
  ev.setUint16(8, entries.length, true);
  ev.setUint16(10, entries.length, true);
  ev.setUint32(12, centralSize, true);
  ev.setUint32(16, offset, true);
  ev.setUint16(20, 0, true);

  return new Blob([...localParts, ...centralParts, new Uint8Array(eocd)], { type: 'application/zip' });
}

function canvasToPngBlob(canvas) {
  return new Promise((resolve) => canvas.toBlob(resolve, 'image/png'));
}

// ---------- Shared controls HTML & binding ----------

function controlsHTML(prefs, { hasTier = false, hasProgress = false, hasFormat = false } = {}) {
  const isCutout = prefs.mode === 'cutout';
  const showOverlays = hasTier || hasProgress || hasFormat;
  return `
    <div class="wrapped-studio-controls" style="justify-content:flex-start;margin-bottom:8px">
      <div class="seg-group" role="group" aria-label="Sticker format">
        <button type="button" class="btn ghost seg-btn${!isCutout ? ' on' : ''}" data-st-mode="transparent"
          title="Transparent PNG — copy & paste directly into Instagram Stories">✨ Transparent Sticker</button>
        <button type="button" class="btn ghost seg-btn${isCutout ? ' on' : ''}" data-st-mode="cutout"
          title="Centered cover on high-contrast matte background so Instagram's Cutouts AI selects the whole book cleanly">✂️ IG Cutout-Ready</button>
      </div>
      <div class="seg-group${isCutout ? '' : ' hidden'}" id="st-bg-group" role="group" aria-label="Cutout background">
        ${[['auto', 'Auto'], ['white', 'White'], ['dark', 'Dark'], ['green', 'Green']].map(([k, lbl]) => `
          <button type="button" class="btn ghost seg-btn${prefs.bg === k ? ' on' : ''}" data-st-bg="${k}">${lbl}</button>
        `).join('')}
      </div>
    </div>
    <div class="wrapped-studio-controls" style="justify-content:flex-start;margin-bottom:6px">
      <label class="wrapped-chk"><input type="checkbox" id="st-rounded"${prefs.rounded ? ' checked' : ''}> Rounded corners</label>
      <label class="wrapped-chk"><input type="checkbox" id="st-border"${prefs.border ? ' checked' : ''}> White sticker border</label>
      <label class="wrapped-chk"><input type="checkbox" id="st-shadow"${prefs.shadow ? ' checked' : ''}> Drop shadow</label>
      <label class="wrapped-chk"><input type="checkbox" id="st-spine"${prefs.spine ? ' checked' : ''}> 3D book spine</label>
    </div>
    ${showOverlays ? `
    <div class="wrapped-studio-controls" style="justify-content:flex-start;margin-bottom:6px">
      <span class="muted small">Overlays:</span>
      ${hasTier ? `<label class="wrapped-chk"><input type="checkbox" id="st-ov-tier"${prefs.showTier ? ' checked' : ''}> Tier badge</label>` : ''}
      ${hasProgress ? `<label class="wrapped-chk"><input type="checkbox" id="st-ov-prog"${prefs.showProgress ? ' checked' : ''}> Progress bar</label>` : ''}
      ${hasFormat ? `<label class="wrapped-chk"><input type="checkbox" id="st-ov-fmt"${prefs.showFormat ? ' checked' : ''}> Format pill</label>` : ''}
    </div>` : ''}
    <div class="muted small" id="st-tip" style="margin:4px 0 12px"></div>`;
}

function tipText(mode) {
  return mode === 'cutout'
    ? 'Save to your camera roll, then open Instagram Stories → Stickers → Cutouts — the padded contrast lets IG grab the whole book cleanly.'
    : 'Tap Copy and paste straight into an Instagram Story (Aa → Paste), or Share / Download as a transparent PNG sticker.';
}

function bindControls(root, prefs, onChange) {
  const tipEl = root.querySelector('#st-tip');
  const bgGroup = root.querySelector('#st-bg-group');
  const syncUI = () => {
    if (tipEl) tipEl.textContent = tipText(prefs.mode);
    if (bgGroup) bgGroup.classList.toggle('hidden', prefs.mode !== 'cutout');
  };
  syncUI();

  root.querySelectorAll('[data-st-mode]').forEach((btn) => {
    btn.addEventListener('click', () => {
      prefs.mode = btn.dataset.stMode;
      savePrefs(prefs);
      root.querySelectorAll('[data-st-mode]').forEach((b) => b.classList.toggle('on', b === btn));
      syncUI();
      onChange();
    });
  });

  root.querySelectorAll('[data-st-bg]').forEach((btn) => {
    btn.addEventListener('click', () => {
      prefs.bg = btn.dataset.stBg;
      savePrefs(prefs);
      root.querySelectorAll('[data-st-bg]').forEach((b) => b.classList.toggle('on', b === btn));
      onChange();
    });
  });

  for (const [id, key] of [
    ['st-rounded', 'rounded'], ['st-border', 'border'], ['st-shadow', 'shadow'], ['st-spine', 'spine'],
    ['st-ov-tier', 'showTier'], ['st-ov-prog', 'showProgress'], ['st-ov-fmt', 'showFormat'],
  ]) {
    root.querySelector('#' + id)?.addEventListener('change', (e) => {
      prefs[key] = e.currentTarget.checked;
      savePrefs(prefs);
      onChange();
    });
  }
}

// ---------- Single-Book Cover Sticker Modal ----------

export function openCoverStickerModal(book, { events, onBack } = {}) {
  if (!book?.cover_url) {
    toast('This book has no cover image yet.', true);
    return;
  }
  const evList = Array.isArray(events) ? events : [];
  const activeEv = evList.find((e) => e.status === 'reading');
  const ratedEv = evList.find((e) => e.rating);
  const latestEv = activeEv || evList[0] || null;
  const enriched = {
    ...book,
    tier: book.tier || book.rating || ratedEv?.rating || null,
    percent: book.percent ?? (activeEv?.percent != null ? activeEv.percent : null),
    format: book.format || latestEv?.format || null,
  };
  const caps = {
    hasTier: Boolean(enriched.tier),
    hasProgress: Number.isFinite(Number(enriched.percent)) && Number(enriched.percent) > 0 && Number(enriched.percent) < 100,
    hasFormat: Boolean(enriched.format),
  };

  const prefs = loadPrefs();
  let seq = 0;

  openModal(`
    <div style="display:flex;align-items:center;gap:10px;margin-bottom:8px;flex-wrap:wrap">
      ${onBack ? '<button type="button" class="btn ghost" id="st-back" style="padding:4px 10px;font-size:12px">← Back</button>' : ''}
      <h2 style="margin:0;flex:1;min-width:180px">✂️ Cover Sticker</h2>
    </div>
    ${controlsHTML(prefs, caps)}
    <div class="sticker-preview-wrap" id="st-preview"><div class="loading">Rendering…</div></div>
    <div style="margin-top:12px">${shareActionsHTML()}</div>
  `);

  const body = document.getElementById('modal-card');
  if (!body) return;
  body.querySelector('#st-back')?.addEventListener('click', () => onBack());

  const renderCurrent = () => renderCoverStickerCanvas(enriched, prefs);
  const preview = body.querySelector('#st-preview');

  const updatePreview = async () => {
    const mySeq = ++seq;
    try {
      const canvas = await renderCurrent();
      if (mySeq !== seq || !preview.isConnected) return;
      canvas.className = 'sticker-preview-canvas';
      preview.classList.toggle('is-checker', prefs.mode === 'transparent');
      preview.replaceChildren(canvas);
    } catch {
      if (mySeq === seq && preview.isConnected) preview.innerHTML = '<div class="muted small">Could not render cover sticker.</div>';
    }
  };

  bindControls(body, prefs, updatePreview);

  bindShareActions(body, {
    render: renderCurrent,
    filename: () => `${slugify(book.title)}-${prefs.mode === 'cutout' ? 'ig-cutout' : 'sticker'}.png`,
    title: () => `${book.title || 'Book'} cover sticker`,
  });

  updatePreview();
}

// ---------- Batch Cover Stickers Modal ----------

function dedupeCoverBooks(books) {
  const seen = new Set();
  const out = [];
  for (const b of books || []) {
    if (!b?.cover_url) continue;
    const key = b.book_id ?? b.id ?? `${b.title}|${b.cover_url}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      id: key,
      title: b.title || 'Untitled',
      author: b.author || '',
      cover_url: b.cover_url,
      tier: b.tier || b.rating || null,
      percent: b.percent ?? null,
      format: b.format || null,
    });
  }
  return out;
}

export function openBatchStickersModal(rawBooks, { title = 'Cover Stickers', subtitle = '', zipPrefix = 'inkhearth-stickers' } = {}) {
  const books = dedupeCoverBooks(rawBooks);
  if (!books.length) {
    toast('No books with covers to export.', true);
    return;
  }
  if (books.length === 1) {
    openCoverStickerModal(books[0]);
    return;
  }

  const caps = {
    hasTier: books.some((b) => Boolean(b.tier)),
    hasProgress: books.some((b) => Number.isFinite(Number(b.percent)) && Number(b.percent) > 0 && Number(b.percent) < 100),
    hasFormat: books.some((b) => Boolean(b.format)),
  };

  const prefs = loadPrefs();
  const selected = new Set(books.map((b) => String(b.id)));
  let previewBook = books[0];
  let seq = 0;

  const canShare = canNativeShareFiles();
  const canCopy = canCopyImage();

  openModal(`
    <div style="display:flex;align-items:baseline;justify-content:space-between;gap:10px;margin-bottom:8px;flex-wrap:wrap">
      <h2 style="margin:0">✂️ ${esc(title)}</h2>
      <span class="muted small">${esc(subtitle || `${books.length} covers available`)}</span>
    </div>
    ${controlsHTML(prefs, caps)}
    <div class="sticker-batch-layout">
      <div class="sticker-batch-left">
        <div class="sticker-preview-wrap" id="st-preview"><div class="loading">Rendering…</div></div>
        <div class="muted small" id="st-preview-title" style="text-align:center;margin-top:6px"></div>
      </div>
      <div class="sticker-batch-right">
        <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:8px">
          <span class="small" id="st-sel-count"></span>
          <span style="display:flex;gap:6px">
            <button type="button" class="btn ghost" id="st-sel-all" style="padding:2px 8px;font-size:12px">All</button>
            <button type="button" class="btn ghost" id="st-sel-none" style="padding:2px 8px;font-size:12px">None</button>
          </span>
        </div>
        <div class="sticker-batch-grid" id="st-grid">
          ${books.map((b) => `
            <div class="sticker-pick on" data-sid="${esc(String(b.id))}" title="${esc(b.title)}">
              <img src="${esc(b.cover_url)}" loading="lazy" alt="${esc(b.title)}">
              <span class="sticker-pick-chk" aria-hidden="true">✓</span>
              ${canCopy ? `<button type="button" class="sticker-pick-copy" data-copy-sid="${esc(String(b.id))}" title="Copy this cover sticker to clipboard">📋</button>` : ''}
            </div>
          `).join('')}
        </div>
      </div>
    </div>
    <div class="wrapped-studio-actions" style="margin-top:12px">
      ${canShare ? '<button type="button" class="btn" id="st-batch-share">📤 Share selected</button>' : ''}
      <button type="button" class="btn${canShare ? ' ghost' : ''}" id="st-batch-zip">📦 Download ZIP</button>
      ${canCopy ? '<button type="button" class="btn ghost" id="st-copy-one">📋 Copy previewed</button>' : ''}
    </div>
  `);

  const body = document.getElementById('modal-card');
  if (!body) return;
  const preview = body.querySelector('#st-preview');
  const previewTitle = body.querySelector('#st-preview-title');
  const countEl = body.querySelector('#st-sel-count');
  const zipBtn = body.querySelector('#st-batch-zip');
  const shareBtn = body.querySelector('#st-batch-share');
  const bookById = new Map(books.map((b) => [String(b.id), b]));

  const syncSelection = () => {
    const n = selected.size;
    if (countEl) countEl.textContent = `${n} of ${books.length} selected`;
    if (zipBtn) zipBtn.disabled = n === 0;
    if (shareBtn) shareBtn.disabled = n === 0;
    body.querySelectorAll('.sticker-pick').forEach((el) => {
      const on = selected.has(el.dataset.sid);
      el.classList.toggle('on', on);
      el.classList.toggle('is-preview', String(previewBook?.id) === el.dataset.sid);
    });
  };

  const updatePreview = async () => {
    const mySeq = ++seq;
    if (!previewBook) return;
    if (previewTitle) previewTitle.textContent = previewBook.title;
    try {
      const canvas = await renderCoverStickerCanvas(previewBook, prefs);
      if (mySeq !== seq || !preview.isConnected) return;
      canvas.className = 'sticker-preview-canvas';
      preview.classList.toggle('is-checker', prefs.mode === 'transparent');
      preview.replaceChildren(canvas);
    } catch {
      if (mySeq === seq && preview.isConnected) preview.innerHTML = '<div class="muted small">Could not render preview.</div>';
    }
  };

  bindControls(body, prefs, updatePreview);

  body.querySelector('#st-grid')?.addEventListener('click', guard(async (e) => {
    const copyBtn = e.target.closest('.sticker-pick-copy');
    if (copyBtn) {
      e.stopPropagation();
      const b = bookById.get(copyBtn.dataset.copySid);
      if (!b) return;
      const canvas = await renderCoverStickerCanvas(b, prefs);
      const ok = await copyCanvasPng(canvas);
      toast(ok ? `Copied "${b.title}" sticker` : 'Copy not supported in this browser', !ok);
      return;
    }
    const card = e.target.closest('.sticker-pick');
    if (!card) return;
    const sid = card.dataset.sid;
    if (selected.has(sid)) selected.delete(sid);
    else selected.add(sid);
    previewBook = bookById.get(sid) || previewBook;
    syncSelection();
    updatePreview();
  }));

  body.querySelector('#st-sel-all')?.addEventListener('click', () => {
    for (const b of books) selected.add(String(b.id));
    syncSelection();
  });
  body.querySelector('#st-sel-none')?.addEventListener('click', () => {
    selected.clear();
    syncSelection();
  });

  body.querySelector('#st-copy-one')?.addEventListener('click', guard(async () => {
    if (!previewBook) return;
    const canvas = await renderCoverStickerCanvas(previewBook, prefs);
    const ok = await copyCanvasPng(canvas);
    toast(ok ? `Copied "${previewBook.title}" sticker` : 'Copy not supported in this browser', !ok);
  }));

  const renderSelectedFiles = async (btn, labelVerb) => {
    const chosen = books.filter((b) => selected.has(String(b.id)));
    const suffix = prefs.mode === 'cutout' ? 'ig-cutout' : 'sticker';
    const usedNames = new Map();
    const out = [];
    for (let i = 0; i < chosen.length; i++) {
      btn.textContent = `${labelVerb} ${i + 1}/${chosen.length}…`;
      const b = chosen[i];
      const canvas = await renderCoverStickerCanvas(b, prefs);
      const blob = await canvasToPngBlob(canvas);
      if (!blob) continue;
      const base = `${String(i + 1).padStart(2, '0')}-${slugify(b.title)}-${suffix}`;
      const seenCount = usedNames.get(base) || 0;
      usedNames.set(base, seenCount + 1);
      const name = seenCount ? `${base}-${seenCount + 1}.png` : `${base}.png`;
      out.push({ name, blob });
    }
    return out;
  };

  zipBtn?.addEventListener('click', guard(async () => {
    const prev = zipBtn.textContent;
    zipBtn.disabled = true;
    try {
      const files = await renderSelectedFiles(zipBtn, 'Rendering');
      if (!files.length) throw new Error('No covers could be rendered');
      zipBtn.textContent = 'Packing ZIP…';
      const zipEntries = [];
      for (const f of files) {
        zipEntries.push({ name: f.name, data: new Uint8Array(await f.blob.arrayBuffer()) });
      }
      const zipBlob = buildStoreZip(zipEntries);
      const url = URL.createObjectURL(zipBlob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `${slugify(zipPrefix)}-${prefs.mode === 'cutout' ? 'ig-cutouts' : 'stickers'}.zip`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 5000);
      toast(`Downloaded ZIP with ${files.length} cover sticker${files.length === 1 ? '' : 's'}`);
    } finally {
      zipBtn.disabled = selected.size === 0;
      zipBtn.textContent = prev;
    }
  }));

  shareBtn?.addEventListener('click', guard(async () => {
    const prev = shareBtn.textContent;
    shareBtn.disabled = true;
    try {
      const files = await renderSelectedFiles(shareBtn, 'Preparing');
      if (!files.length) throw new Error('No covers could be rendered');
      const webFiles = files.map((f) => new File([f.blob], f.name, { type: 'image/png' }));
      if (navigator.canShare && navigator.canShare({ files: webFiles })) {
        try {
          await navigator.share({ files: webFiles, title });
          return;
        } catch (err) {
          if (err?.name === 'AbortError') return;
        }
      }
      // Fallback: if too many files for the OS share sheet, trigger ZIP download.
      toast('Too many files for share sheet — downloading ZIP instead');
      zipBtn?.click();
    } finally {
      shareBtn.disabled = selected.size === 0;
      shareBtn.textContent = prev;
    }
  }));

  syncSelection();
  updatePreview();
}
