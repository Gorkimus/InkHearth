// Shared Instagram / social share-card toolkit:
// - Native mobile Web Share API (navigator.share({ files })) with desktop fallback
// - 4 aesthetic background styles (InkHearth Theme, Soft Cover Blur, Cream Light, Dark Editorial)
// - Instagram 4:5 Feed & 9:16 Story safe-zone presets
// - Common canvas drawing primitives (covers via /cover-proxy, wrapped text, badges)
import { esc, toast, guard } from './ui.js';

export const FONT = '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';

export const IG_FEED = { w: 1080, h: 1350, pad: 56 };
export const IG_STORY = { w: 1080, h: 1920, pad: 64, safeTop: 240, safeBottom: 280 };

export const TIER_COLORS = {
  S: '#d94848',
  A: '#e07a38',
  B: '#d4a72c',
  C: '#4ea865',
  D: '#5b8def',
};

export const BG_STYLES = [
  ['theme', 'App Theme'],
  ['blur', 'Cover Blur'],
  ['cream', 'Cream'],
  ['editorial', 'Editorial Dark'],
];

const BG_STORAGE_KEY = 'bt-share-bg';
const SHOW_NAME_STORAGE_KEY = 'bt-export-show-name';

export function getSavedBgStyle(fallback = 'theme') {
  try {
    const v = localStorage.getItem(BG_STORAGE_KEY);
    if (v && BG_STYLES.some(([k]) => k === v)) return v;
  } catch {}
  return fallback;
}

export function setSavedBgStyle(style) {
  try {
    if (BG_STYLES.some(([k]) => k === style)) localStorage.setItem(BG_STORAGE_KEY, style);
  } catch {}
}

export function getSavedShowName(fallback = false) {
  try {
    const v = localStorage.getItem(SHOW_NAME_STORAGE_KEY);
    if (v === '1') return true;
    if (v === '0') return false;
  } catch {}
  return fallback;
}

export function setSavedShowName(show) {
  try {
    localStorage.setItem(SHOW_NAME_STORAGE_KEY, show ? '1' : '0');
  } catch {}
}

export const coverProxySrc = (u) => {
  if (typeof u !== 'string' || !/^(https?:\/\/|\/)/.test(u)) return null;
  return u.startsWith('/') ? u : '/cover-proxy?url=' + encodeURIComponent(u);
};

export function loadImage(src) {
  if (!src) return Promise.resolve(null);
  return new Promise((resolve) => {
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => resolve(img);
    img.onerror = () => resolve(null);
    img.src = src;
  });
}

export function readLiveThemePalette() {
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
    isLight: false,
  };
}

export function paletteForStyle(style = 'theme') {
  if (style === 'cream') {
    return {
      bg: '#f6f1e7',
      panel: '#fffdf8',
      panel2: '#efe8da',
      line: '#ddd3c0',
      text: '#1f1c18',
      muted: '#6c6356',
      accent: '#9c5a2b',
      isLight: true,
    };
  }
  if (style === 'editorial') {
    return {
      bg: '#0d0e12',
      panel: '#15171e',
      panel2: '#1e212b',
      line: '#2a2e3c',
      text: '#f5f2eb',
      muted: '#9a968c',
      accent: '#d8a657',
      isLight: false,
    };
  }
  if (style === 'blur') {
    return {
      bg: '#101218',
      panel: 'rgba(18, 21, 30, 0.72)',
      panel2: 'rgba(28, 32, 44, 0.78)',
      line: 'rgba(255, 255, 255, 0.16)',
      text: '#f6f7fb',
      muted: '#c5cbd8',
      accent: '#f0b86e',
      isLight: false,
      isBlur: true,
    };
  }
  return readLiveThemePalette();
}

export function roundRect(ctx, x, y, w, h, r) {
  const rr = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + rr, y);
  ctx.arcTo(x + w, y, x + w, y + h, rr);
  ctx.arcTo(x + w, y + h, x, y + h, rr);
  ctx.arcTo(x, y + h, x, y, rr);
  ctx.arcTo(x, y, x + w, y, rr);
  ctx.closePath();
}

export function fitText(ctx, str, maxW) {
  const s = String(str || '');
  if (maxW <= 8) return '';
  if (ctx.measureText(s).width <= maxW) return s;
  let lo = 0, hi = s.length;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (ctx.measureText(s.slice(0, mid) + '…').width <= maxW) lo = mid;
    else hi = mid - 1;
  }
  return lo > 0 ? s.slice(0, lo) + '…' : '';
}

export function wrapLines(ctx, str, maxW, maxLines = 4) {
  const words = String(str || '').trim().split(/\s+/).filter(Boolean);
  if (!words.length) return [];
  const lines = [];
  let cur = '';
  for (let i = 0; i < words.length; i++) {
    const w = words[i];
    const test = cur ? `${cur} ${w}` : w;
    if (ctx.measureText(test).width <= maxW) {
      cur = test;
    } else if (!cur) {
      lines.push(fitText(ctx, w, maxW));
      if (lines.length >= maxLines) return lines;
    } else {
      lines.push(cur);
      if (lines.length >= maxLines - 1) {
        const rest = words.slice(i).join(' ');
        lines.push(fitText(ctx, rest, maxW));
        return lines;
      }
      cur = w;
    }
  }
  if (cur && lines.length < maxLines) lines.push(cur);
  return lines;
}

export function drawBackdrop(ctx, W, H, pal, { style = 'theme', blurImg = null } = {}) {
  ctx.fillStyle = pal.bg;
  ctx.fillRect(0, 0, W, H);

  if (style === 'blur' && blurImg && blurImg.naturalWidth > 0 && blurImg.naturalHeight > 0) {
    ctx.save();
    // Draw zoomed blurred cover art to fill canvas with atmospheric colour.
    const scale = Math.max((W * 1.2) / blurImg.naturalWidth, (H * 1.2) / blurImg.naturalHeight);
    const dw = blurImg.naturalWidth * scale;
    const dh = blurImg.naturalHeight * scale;
    ctx.filter = 'blur(48px) saturate(1.25)';
    ctx.drawImage(blurImg, (W - dw) / 2, (H - dh) / 2, dw, dh);
    ctx.filter = 'none';
    // Dark scrim so foreground text & covers stay effortlessly legible.
    const scrim = ctx.createLinearGradient(0, 0, 0, H);
    scrim.addColorStop(0, 'rgba(10, 12, 18, 0.62)');
    scrim.addColorStop(0.5, 'rgba(10, 12, 18, 0.54)');
    scrim.addColorStop(1, 'rgba(10, 12, 18, 0.78)');
    ctx.fillStyle = scrim;
    ctx.fillRect(0, 0, W, H);
    ctx.restore();
    return;
  }

  // Subtle radial accent wash for non-blur themes.
  const g1 = ctx.createRadialGradient(W * 0.2, H * 0.14, 30, W * 0.2, H * 0.14, W * 0.85);
  g1.addColorStop(0, pal.isLight ? 'rgba(156, 90, 43, 0.11)' : (pal.accent + '24'));
  g1.addColorStop(1, 'transparent');
  ctx.fillStyle = g1;
  ctx.fillRect(0, 0, W, H);
}

export function drawCoverTile(ctx, img, book, x, y, w, h, pal, { radius = 16, shadow = true } = {}) {
  if (shadow) {
    ctx.save();
    ctx.shadowColor = pal.isLight ? 'rgba(30, 22, 12, 0.24)' : 'rgba(0, 0, 0, 0.48)';
    ctx.shadowBlur = Math.min(34, Math.round(w * 0.14));
    ctx.shadowOffsetY = Math.min(16, Math.round(w * 0.06));
    roundRect(ctx, x, y, w, h, radius);
    ctx.fillStyle = pal.panel2;
    ctx.fill();
    ctx.restore();
  }

  ctx.save();
  roundRect(ctx, x, y, w, h, radius);
  ctx.clip();
  if (img && img.naturalWidth > 0 && img.naturalHeight > 0) {
    const scale = Math.max(w / img.naturalWidth, h / img.naturalHeight);
    const dw = img.naturalWidth * scale;
    const dh = img.naturalHeight * scale;
    ctx.drawImage(img, x + (w - dw) / 2, y + (h - dh) / 2, dw, dh);
  } else {
    ctx.fillStyle = pal.panel2;
    ctx.fillRect(x, y, w, h);
    ctx.fillStyle = pal.accent;
    ctx.globalAlpha = 0.3;
    ctx.fillRect(x, y, Math.max(8, Math.round(w * 0.05)), h);
    ctx.globalAlpha = 1;
    ctx.fillStyle = pal.text;
    ctx.textAlign = 'left';
    const fs = Math.max(16, Math.round(w * 0.11));
    ctx.font = `700 ${fs}px ${FONT}`;
    const lines = wrapLines(ctx, book?.title || '?', w - 32, 4);
    lines.forEach((ln, idx) => ctx.fillText(ln, x + 20, y + 40 + idx * (fs * 1.25)));
  }
  ctx.restore();

  roundRect(ctx, x, y, w, h, radius);
  ctx.strokeStyle = pal.line;
  ctx.lineWidth = 1.5;
  ctx.stroke();
}

export function drawBrandFooter(ctx, W, y, pal) {
  ctx.textAlign = 'center';
  ctx.fillStyle = pal.muted;
  ctx.font = `600 21px ${FONT}`;
  ctx.fillText('tracked with InkHearth', W / 2, y);
}

// ---------- Native Mobile Share / Download / Copy Helpers ----------

export function canNativeShareFiles() {
  try {
    if (typeof navigator === 'undefined' || !navigator.share || !navigator.canShare) return false;
    const probe = new File(['x'], 'probe.png', { type: 'image/png' });
    return navigator.canShare({ files: [probe] });
  } catch {
    return false;
  }
}

export function canCopyImage() {
  return Boolean(typeof navigator !== 'undefined' && navigator.clipboard?.write && typeof ClipboardItem !== 'undefined');
}

function canvasToBlob(canvas, type = 'image/png', quality) {
  return new Promise((resolve) => canvas.toBlob(resolve, type, quality));
}

export function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return '';
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

const EXPORT_FMT_KEY = 'bt-export-jpg';

export function getSavedExportFormat() {
  try {
    return localStorage.getItem(EXPORT_FMT_KEY) === '1' ? 'jpg' : 'webp';
  } catch {
    return 'webp';
  }
}

export function setSavedExportFormat(fmt) {
  try {
    localStorage.setItem(EXPORT_FMT_KEY, fmt === 'jpg' || fmt === 'jpeg' ? '1' : '0');
  } catch {}
}

// Encode a cover-heavy canvas as high-quality WebP by default (or JPEG when
// requested via the compatibility toggle, or if the browser lacks canvas WebP
// encoding) and automatically keep the file under maxBytes (default 8 MB —
// safely below Discord's 10 MB limit and Reddit's heavy server-side
// recompression threshold) while preserving crispness.
export async function encodeOptimizedImage(canvas, { format = getSavedExportFormat(), maxBytes = 8 * 1024 * 1024, quality = 0.90 } = {}) {
  const wantJpg = format === 'jpg' || format === 'jpeg';
  let mime = wantJpg ? 'image/jpeg' : 'image/webp';
  let ext = wantJpg ? 'jpg' : 'webp';
  let blob = await canvasToBlob(canvas, mime, quality);
  if (!wantJpg && (!blob || blob.type !== 'image/webp')) {
    mime = 'image/jpeg';
    ext = 'jpg';
    blob = await canvasToBlob(canvas, mime, quality);
  }
  if (!blob) throw new Error('canvas export failed');

  // Step quality down gently only if the image exceeds maxBytes.
  for (const q of [0.84, 0.78, 0.72]) {
    if (blob.size <= maxBytes) break;
    const next = await canvasToBlob(canvas, mime, q);
    if (next && next.size < blob.size) blob = next;
  }

  // Last resort for gigantic canvases: one high-quality downscale pass.
  if (blob.size > maxBytes && canvas.width > 800 && canvas.height > 800) {
    const ratio = Math.max(0.5, Math.min(0.92, Math.sqrt(maxBytes / blob.size) * 0.92));
    const small = document.createElement('canvas');
    small.width = Math.max(1, Math.round(canvas.width * ratio));
    small.height = Math.max(1, Math.round(canvas.height * ratio));
    const sctx = small.getContext('2d');
    sctx.imageSmoothingEnabled = true;
    sctx.imageSmoothingQuality = 'high';
    sctx.drawImage(canvas, 0, 0, small.width, small.height);
    const shrunk = await canvasToBlob(small, mime, 0.86);
    if (shrunk && shrunk.size < blob.size) blob = shrunk;
  }

  return { blob, ext, mime };
}

export async function downloadOptimizedImage(canvas, baseFilename, opts = {}) {
  const { blob, ext, mime } = await encodeOptimizedImage(canvas, opts);
  const filename = `${String(baseFilename || 'inkhearth').replace(/\.(png|webp|jpe?g)$/i, '')}.${ext}`;
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
  return { ok: true, bytes: blob.size, ext, mime, filename };
}

export async function shareCanvasPng(canvas, filename, title = 'InkHearth') {
  const blob = await canvasToBlob(canvas);
  if (!blob) return { ok: false, fallback: false };
  if (canNativeShareFiles()) {
    const file = new File([blob], filename, { type: 'image/png' });
    try {
      await navigator.share({ files: [file], title });
      return { ok: true, shared: true };
    } catch (err) {
      if (err?.name === 'AbortError') return { ok: false, aborted: true };
      // Fall through to download if share fails unexpectedly.
    }
  }
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
  return { ok: true, downloaded: true };
}

export async function downloadCanvasPng(canvas, filename) {
  const blob = await canvasToBlob(canvas);
  if (!blob) return false;
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
  return true;
}

export async function copyCanvasPng(canvas) {
  if (!canCopyImage()) return false;
  const blob = await canvasToBlob(canvas);
  if (!blob) return false;
  await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
  return true;
}

// Shared UI snippets for Background Style switcher + Share/Download/Copy bar.
export function bgPickerHTML(active = 'theme') {
  return `
    <div class="seg-group share-bg-picker" role="group" aria-label="Background style">
      ${BG_STYLES.map(([k, lbl]) => `
        <button type="button" class="btn ghost seg-btn${active === k ? ' on' : ''}" data-bg-style="${k}">${esc(lbl)}</button>
      `).join('')}
    </div>`;
}

export function bindBgPicker(root, onChange) {
  root.querySelectorAll('.share-bg-picker [data-bg-style]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const style = btn.dataset.bgStyle;
      setSavedBgStyle(style);
      root.querySelectorAll('.share-bg-picker [data-bg-style]').forEach((b) => b.classList.toggle('on', b === btn));
      onChange(style);
    });
  });
}

export function shareActionsHTML() {
  const nativeShare = canNativeShareFiles();
  const copyOk = canCopyImage();
  return `
    <div class="wrapped-studio-actions">
      ${nativeShare ? '<button type="button" class="btn" id="sk-share">📤 Share</button>' : ''}
      <button type="button" class="btn${nativeShare ? ' ghost' : ''}" id="sk-download">⬇ Download PNG</button>
      ${copyOk ? '<button type="button" class="btn ghost" id="sk-copy">📋 Copy image</button>' : ''}
    </div>`;
}

export function bindShareActions(root, { render, filename, title }) {
  root.querySelector('#sk-share')?.addEventListener('click', guard(async (e) => {
    const btn = e.currentTarget;
    const prev = btn.textContent;
    btn.disabled = true;
    btn.textContent = 'Preparing…';
    try {
      const canvas = await render();
      const res = await shareCanvasPng(canvas, filename(), title());
      if (res.downloaded) toast('Saved PNG');
    } finally {
      btn.disabled = false;
      btn.textContent = prev;
    }
  }));
  root.querySelector('#sk-download')?.addEventListener('click', guard(async (e) => {
    const btn = e.currentTarget;
    const prev = btn.textContent;
    btn.disabled = true;
    btn.textContent = 'Rendering…';
    try {
      const canvas = await render();
      const ok = await downloadCanvasPng(canvas, filename());
      if (ok) toast('Saved PNG');
    } finally {
      btn.disabled = false;
      btn.textContent = prev;
    }
  }));
  root.querySelector('#sk-copy')?.addEventListener('click', guard(async () => {
    try {
      const canvas = await render();
      const ok = await copyCanvasPng(canvas);
      toast(ok ? 'Copied image to clipboard' : 'Copy not supported in this browser', !ok);
    } catch {
      toast('Could not copy image — try Download PNG', true);
    }
  }));
}

// ---------- Clean, emoji-free Instagram caption box ----------
export function genreHashtags(genres, max = 3) {
  const out = [];
  const seen = new Set();
  for (const g of genres || []) {
    const clean = String(g || '').toLowerCase().replace(/[^a-z0-9]+/g, '');
    if (clean.length < 3 || clean.length > 20 || seen.has(clean)) continue;
    seen.add(clean);
    out.push(`#${clean}books`);
    if (out.length >= max) break;
  }
  return out;
}

export function captionBoxHTML({ includeSeries = false, defaultStats = true, defaultTags = true } = {}) {
  return `
    <details class="share-caption-details" style="width:100%;margin-top:4px">
      <summary class="small muted" style="cursor:pointer;user-select:none">Caption for Instagram (ready to paste)</summary>
      <div class="share-caption-body">
        <div class="wrapped-studio-controls" style="justify-content:flex-start;margin:8px 0 6px">
          ${includeSeries ? '<label class="wrapped-chk"><input type="checkbox" id="sk-cap-series" checked> Series</label>' : ''}
          <label class="wrapped-chk"><input type="checkbox" id="sk-cap-stats"${defaultStats ? ' checked' : ''}> Reading stats</label>
          <label class="wrapped-chk"><input type="checkbox" id="sk-cap-tags"${defaultTags ? ' checked' : ''}> Hashtags</label>
        </div>
        <textarea id="sk-cap-text" rows="4" style="width:100%;font-size:13px;line-height:1.45"></textarea>
        <div style="display:flex;justify-content:flex-end;margin-top:6px">
          <button type="button" class="btn ghost" id="sk-cap-copy" style="padding:4px 12px;font-size:12px">Copy caption</button>
        </div>
      </div>
    </details>`;
}

export function bindCaptionBox(root, buildCaption) {
  const box = root.querySelector('#sk-cap-text');
  if (!box) return () => {};
  let userEdited = false;
  const opts = () => ({
    series: root.querySelector('#sk-cap-series')?.checked ?? false,
    stats: root.querySelector('#sk-cap-stats')?.checked ?? true,
    tags: root.querySelector('#sk-cap-tags')?.checked ?? true,
  });
  const sync = (force = false) => {
    if (userEdited && !force) return;
    box.value = buildCaption(opts());
  };
  box.addEventListener('input', () => { userEdited = true; });
  for (const id of ['#sk-cap-series', '#sk-cap-stats', '#sk-cap-tags']) {
    root.querySelector(id)?.addEventListener('change', () => {
      userEdited = false;
      sync(true);
    });
  }
  root.querySelector('#sk-cap-copy')?.addEventListener('click', guard(async (e) => {
    const btn = e.currentTarget;
    try {
      await navigator.clipboard.writeText(box.value);
      const prev = btn.textContent;
      btn.textContent = 'Copied!';
      setTimeout(() => { if (btn.isConnected) btn.textContent = prev; }, 1500);
      toast('Caption copied to clipboard');
    } catch {
      box.select();
      toast('Select and copy the caption above', true);
    }
  }));
  sync(true);
  return () => sync(false);
}
