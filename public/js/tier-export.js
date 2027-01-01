// Tier-board client-side exports: combined covers+list PNG, list-only PNG,
// and Markdown book list. Uses /cover-proxy so remote cover CDNs never taint
// the canvas, and steps DPI down smoothly under Safari's ~16.7M px² cap.
import { $, toast, TIERS, booksWordsLabel } from './ui.js';
import { planExport, planTextSection, textColW, TEXT_LAYOUT, LAYOUT } from './tier-export-layout.js';
import { mdEntry, listMarkdown, saveTextList } from './text-export.js';
import { downloadOptimizedImage, formatBytes } from './share-kit.js';

const TIER_DESC = { S: 'Loved it!', A: 'excellent', B: 'liked it', C: 'fine', D: 'disliked' };
const TIER_COLORS = { S: '#e6b84c', A: '#7fb069', B: '#5b9bd5', C: '#9a9aa5', D: '#c0504d' };

const TITLE_FONT = '600 15px sans-serif';
const AUTHOR_FONT = '13px sans-serif';

const coverSrc = (u) => (u.startsWith('/') ? u : '/cover-proxy?url=' + encodeURIComponent(u));

function loadImage(src) {
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => resolve(null);
    img.src = src;
  });
}

function tileRect(ctx, x, y, w, h, r) {
  ctx.beginPath();
  if (ctx.roundRect) ctx.roundRect(x, y, w, h, r);
  else ctx.rect(x, y, w, h);
}

function buildTextGroups(rows, authorLabel) {
  const colW = textColW();
  const measure = document.createElement('canvas').getContext('2d');
  const fit = (font, s, maxW) => {
    measure.font = font;
    let out = String(s);
    while (out.length > 1 && measure.measureText(out).width > maxW) out = out.slice(0, -1);
    return out === String(s) ? out : out + '…';
  };
  const wrap = (t) => {
    const maxW = colW - 4;
    measure.font = TITLE_FONT;
    const words = String(t || '?').split(/\s+/).filter(Boolean);
    const lines = [];
    let cur = '';
    for (const w of words) {
      const test = cur ? cur + ' ' + w : w;
      if (measure.measureText(test).width <= maxW) { cur = test; continue; }
      if (cur) lines.push(cur);
      cur = measure.measureText(w).width <= maxW ? w : '';
      if (!cur) lines.push(w);
    }
    if (cur) lines.push(cur);
    if (lines.length > 3) {
      lines.length = 3;
      lines[2] = fit(TITLE_FONT, lines[2], colW - measure.measureText('…').width);
    }
    return lines.length ? lines : ['?'];
  };
  const wraps = new Map();
  const groups = rows.filter((r) => r.books.length).map((r) => {
    for (const b of r.books) {
      wraps.set(b.id, { lines: wrap(b.title), author: fit(AUTHOR_FONT, authorLabel(b), colW) });
    }
    return {
      tier: r.tier,
      desc: r.tier ? TIER_DESC[r.tier] : 'to be rated',
      items: r.books.map((b) => ({ titleLines: wraps.get(b.id).lines.length })),
    };
  });
  return { groups, wraps };
}

function groupRows(pool) {
  const rows = TIERS.map((t) => ({ tier: t, books: pool.filter((b) => b.rating === t) }));
  const unrated = pool.filter((b) => !b.rating);
  if (unrated.length) rows.push({ tier: '', books: unrated });
  return rows;
}

function boardCountLabel(pool) {
  return `${booksWordsLabel(pool)} · ${new Date().toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' })}`;
}

const boardTitle = (boardOwner, kind) => (boardOwner ? `InkHearth — ${boardOwner.name}'s ${kind}` : `InkHearth — ${kind}`);

function drawExportHeader(ctx, title, countLabel, W, pad, titleTop, { exportUrl, exportBrandUrl }) {
  ctx.fillStyle = '#8b93a7';
  ctx.font = '600 15px sans-serif';
  ctx.textBaseline = 'top';
  ctx.textAlign = 'left';
  ctx.fillText(title, pad, titleTop);
  if (exportUrl && exportBrandUrl) {
    const titleW = ctx.measureText(title).width;
    ctx.fillStyle = '#5f677a';
    ctx.font = '13px sans-serif';
    ctx.fillText(`  ·  ${exportBrandUrl}`, pad + titleW, titleTop + 2);
  }
  ctx.fillStyle = '#8b93a7';
  ctx.font = '13px sans-serif';
  ctx.textAlign = 'right';
  ctx.fillText(countLabel, W - pad, titleTop + 3);
  ctx.textAlign = 'left';
}

function drawTextSection(ctx, text, rows, wraps, bookDnf) {
  const booksFor = new Map(rows.map((r) => [r.tier, r.books]));
  for (const g of text.groups) {
    ctx.strokeStyle = '#232936';
    ctx.beginPath();
    ctx.moveTo(LAYOUT.pad, g.dividerY + 0.5);
    ctx.lineTo(LAYOUT.W - LAYOUT.pad, g.dividerY + 0.5);
    ctx.stroke();

    const isUnrated = g.tier === '';
    ctx.font = '600 12px sans-serif';
    const label = `${isUnrated ? '?' : g.tier} · ${g.desc.toUpperCase()}`;
    const pillW = Math.ceil(ctx.measureText(label).width) + 22;
    tileRect(ctx, LAYOUT.pad, g.pillY, pillW, TEXT_LAYOUT.pillH, 13);
    ctx.fillStyle = isUnrated ? '#232936' : TIER_COLORS[g.tier];
    ctx.fill();
    ctx.fillStyle = isUnrated ? '#8b93a7' : '#10131a';
    ctx.textBaseline = 'middle';
    ctx.fillText(label, LAYOUT.pad + 11, g.pillY + TEXT_LAYOUT.pillH / 2 + 1);
    ctx.textBaseline = 'top';

    const books = booksFor.get(g.tier);
    for (const col of g.cols) {
      for (const it of col.items) {
        const w = wraps.get(books[it.i].id);
        ctx.font = TITLE_FONT;
        ctx.fillStyle = '#e8ebf2';
        w.lines.forEach((ln, i) => ctx.fillText(ln, it.x, it.y + i * TEXT_LAYOUT.titleLineH));
        ctx.font = AUTHOR_FONT;
        ctx.fillStyle = '#c9a06b';
        ctx.fillText(w.author, it.x, it.y + w.lines.length * TEXT_LAYOUT.titleLineH);
        if (bookDnf(books[it.i])) {
          ctx.font = TITLE_FONT;
          const lastW = ctx.measureText(w.lines[w.lines.length - 1]).width;
          const firstW = ctx.measureText(w.lines[0]).width;
          ctx.font = AUTHOR_FONT;
          const authW = ctx.measureText(w.author).width;
          const colEnd = col.x + text.colW;
          const spots = [
            { x: it.x + lastW + 8, y: it.y + (w.lines.length - 1) * TEXT_LAYOUT.titleLineH + 4 },
            { x: it.x + authW + 8, y: it.y + w.lines.length * TEXT_LAYOUT.titleLineH + 2 },
            { x: it.x + firstW + 8, y: it.y + 4 },
          ];
          const spot = spots.find((s) => s.x + 28 <= colEnd) || spots[2];
          tileRect(ctx, spot.x, spot.y, 28, 13, 6.5);
          ctx.fillStyle = '#c0504d';
          ctx.fill();
          ctx.font = 'bold 8px sans-serif';
          ctx.fillStyle = '#fff';
          ctx.textAlign = 'center';
          ctx.textBaseline = 'middle';
          ctx.fillText('DNF', spot.x + 14, spot.y + 7);
          ctx.textAlign = 'left';
          ctx.textBaseline = 'top';
        }
      }
    }
  }
}

export async function exportBoardImage({ pool, boardOwner, exportList, exportUrl, exportBrandUrl, bookDnf, authorLabel }) {
  const toastBtn = $('#board-image');
  toastBtn.disabled = true;
  toastBtn.textContent = 'Rendering…';
  try {
    const rows = groupRows(pool);
    const geo = planExport(rows.map((r) => ({
      tier: r.tier,
      desc: r.tier ? TIER_DESC[r.tier] : 'to be rated',
      count: r.books.length,
    })));

    let text = null;
    let wraps = null;
    if (exportList) {
      const built = buildTextGroups(rows, authorLabel);
      wraps = built.wraps;
      text = planTextSection(built.groups, geo.H);
    }

    const fullH = geo.H + (text?.H || 0);
    if (fullH > 10000) throw new Error('too many books for one image — narrow it with ▽ Filter');
    const scale = Math.max(1, Math.min(2, Math.sqrt(16e6 / (geo.W * fullH))));
    const canvas = document.createElement('canvas');
    canvas.width = geo.W * scale;
    canvas.height = fullH * scale;
    const ctx = canvas.getContext('2d');
    ctx.scale(scale, scale);

    ctx.fillStyle = '#10131a';
    ctx.fillRect(0, 0, geo.W, fullH);
    drawExportHeader(ctx, boardTitle(boardOwner, 'tier list'), boardCountLabel(pool), geo.W, geo.pad, geo.titleTop, { exportUrl, exportBrandUrl });

    const wanted = pool.filter((b) => b.cover_url);
    const coverJobs = new Map();
    let done = 0;
    await Promise.all(wanted.map((b) => loadImage(coverSrc(b.cover_url)).then((img) => {
      coverJobs.set(b.id, img);
      toastBtn.textContent = `Rendering… ${++done}/${wanted.length}`;
    })));

    const drawTile = (b, x, y) => {
      tileRect(ctx, x, y, geo.coverW, geo.coverH, 4);
      ctx.fillStyle = '#1f2532';
      ctx.fill();
      const img = coverJobs.get(b.id);
      if (img) {
        ctx.save();
        tileRect(ctx, x, y, geo.coverW, geo.coverH, 4);
        ctx.clip();
        const s = Math.max(geo.coverW / img.width, geo.coverH / img.height);
        ctx.drawImage(img, x + (geo.coverW - img.width * s) / 2, y + (geo.coverH - img.height * s) / 2,
          img.width * s, img.height * s);
        ctx.restore();
      } else {
        ctx.fillStyle = '#8b93a7';
        ctx.font = `bold ${Math.round(geo.coverW * 0.34)}px sans-serif`;
        ctx.textAlign = 'center';
        ctx.fillText((b.title || '?')[0], x + geo.coverW / 2, y + Math.round(geo.coverH * 0.36));
        ctx.textAlign = 'left';
      }
      if (bookDnf(b)) {
        tileRect(ctx, x + geo.coverW - 29, y + 3, 26, 13, 6.5);
        ctx.fillStyle = '#c0504d';
        ctx.fill();
        ctx.font = 'bold 8px sans-serif';
        ctx.fillStyle = '#fff';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText('DNF', x + geo.coverW - 16, y + 10);
        ctx.textAlign = 'left';
        ctx.textBaseline = 'top';
      }
    };

    for (const row of geo.rows) {
      const books = rows.find((r) => r.tier === row.tier).books;
      const isUnrated = row.tier === '';
      tileRect(ctx, geo.pad, row.y, geo.labelW, row.h, 8);
      ctx.fillStyle = isUnrated ? '#232936' : TIER_COLORS[row.tier];
      ctx.fill();
      if (isUnrated) {
        ctx.setLineDash([4, 4]);
        ctx.strokeStyle = '#3a4152';
        ctx.stroke();
        ctx.setLineDash([]);
      }
      ctx.fillStyle = isUnrated ? '#8b93a7' : '#10131a';
      ctx.textAlign = 'center';
      ctx.font = 'bold 40px sans-serif';
      ctx.fillText(isUnrated ? '?' : row.tier, geo.pad + geo.labelW / 2, row.y + row.h / 2 - 26);
      ctx.font = '600 10px sans-serif';
      ctx.fillText(row.desc.toUpperCase(), geo.pad + geo.labelW / 2, row.y + row.h / 2 + 22);
      ctx.textAlign = 'left';
      books.forEach((b, i) => drawTile(b, row.cells[i].x, row.cells[i].y));
    }

    if (text && text.groups.length) drawTextSection(ctx, text, rows, wraps, bookDnf);

    const { bytes, ext } = await downloadOptimizedImage(
      canvas,
      `tier-list-${new Date().getFullYear()}${text && text.groups.length ? '-with-list' : ''}`
    );
    toast(`Tier list image downloaded (${formatBytes(bytes)} ${ext.toUpperCase()})`);
  } catch (err) {
    toast('Image export failed: ' + err.message, 6000);
  } finally {
    toastBtn.disabled = false;
    toastBtn.textContent = '⬇ Export as image';
  }
}

export async function exportBoardListImage({ pool, boardOwner, exportUrl, exportBrandUrl, bookDnf, authorLabel }) {
  const toastBtn = $('#board-image-list');
  toastBtn.disabled = true;
  toastBtn.textContent = 'Rendering…';
  try {
    if (!pool.length) throw new Error('nothing on the board to list');
    const rows = groupRows(pool);
    const { groups, wraps } = buildTextGroups(rows, authorLabel);
    const text = planTextSection(groups, LAYOUT.headerH);
    const fullH = LAYOUT.headerH + text.H;
    if (fullH > 10000) throw new Error('too many books for one image — narrow it with ▽ Filter');
    const scale = Math.max(1, Math.min(2, Math.sqrt(16e6 / (LAYOUT.W * fullH))));
    const canvas = document.createElement('canvas');
    canvas.width = LAYOUT.W * scale;
    canvas.height = fullH * scale;
    const ctx = canvas.getContext('2d');
    ctx.scale(scale, scale);

    ctx.fillStyle = '#10131a';
    ctx.fillRect(0, 0, LAYOUT.W, fullH);
    drawExportHeader(ctx, boardTitle(boardOwner, 'book list'), boardCountLabel(pool), LAYOUT.W, LAYOUT.pad, LAYOUT.titleTop, { exportUrl, exportBrandUrl });
    drawTextSection(ctx, text, rows, wraps, bookDnf);

    const { bytes, ext } = await downloadOptimizedImage(
      canvas,
      `tier-list-${new Date().getFullYear()}-book-list`
    );
    toast(`Book list image downloaded (${formatBytes(bytes)} ${ext.toUpperCase()})`);
  } catch (err) {
    toast('List export failed: ' + err.message, 6000);
  } finally {
    toastBtn.disabled = false;
    toastBtn.textContent = '⬇ Export list only';
  }
}

const tierLabel = (tier) => (tier
  ? `${tier} · ${TIER_DESC[tier][0].toUpperCase()}${TIER_DESC[tier].slice(1)}`
  : '? · To be rated');

export function exportBoardListText({ pool, boardOwner, bookDnf, authorLabel }) {
  try {
    if (!pool.length) throw new Error('nothing on the board to list');
    const rows = groupRows(pool);
    const text = listMarkdown({
      heading: boardTitle(boardOwner, 'book list'),
      note: boardCountLabel(pool),
      sections: rows.map((r) => ({
        label: tierLabel(r.tier),
        items: r.books.map((b) => mdEntry({
          title: b.title, author: authorLabel(b), notes: bookDnf(b) ? ['DNF'] : [],
        })),
      })),
    });
    saveTextList({
      filename: `tier-list-${new Date().getFullYear()}-book-list.md`,
      text,
      what: 'Book list',
    });
  } catch (err) {
    toast('Text export failed: ' + err.message, 6000);
  }
}
