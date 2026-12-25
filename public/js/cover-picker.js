// Cover picker modal (🖼 Different cover): search providers, paste a URL, or
// upload a file. The server downloads/validates the pick and stores the bytes
// locally (data/covers), flagging the book cover_locked so metadata re-pulls
// never overwrite the choice. Previews hotlink the provider CDNs — display
// only; what gets saved is the server's own copy.
import { api } from './api.js';
import { $, esc, toast } from './ui.js';
import { openModal, markViewDirty } from './modal-shell.js';

const SOURCE_LABELS = {
  hardcover: 'Hardcover',
  itunes: 'Apple Books',
  audible: 'Audible',
  google: 'Google Books',
  openlibrary: 'Open Library',
};

function aspectLabel(w, h) {
  if (!w || !h) return '';
  const r = w / h;
  const known = [
    [1, '1:1', 0.08],
    [2 / 3, '2:3', 0.08],
    [3 / 4, '3:4', 0.06],
    [5 / 8, '5:8', 0.05],
    [3 / 2, '3:2', 0.08],
    [4 / 3, '4:3', 0.08],
  ];
  for (const [target, label, tol] of known) {
    if (Math.abs(r - target) <= tol) return label;
  }
  return h >= w ? `1:${(h / w).toFixed(1)}` : `${(w / h).toFixed(1)}:1`;
}

function attachCoverBadges(grid) {
  grid.querySelectorAll('.cover-pick').forEach((btn) => {
    const img = btn.querySelector('img');
    const badge = btn.querySelector('.cover-dim-badge');
    if (!img || !badge) return;
    const baseTitle = btn.title || '';

    const onLoad = () => {
      const w = img.naturalWidth || 0;
      const h = img.naturalHeight || 0;
      if (!w || !h) return onError();
      const lowRes = Math.max(w, h) < 250;
      const landscape = w > h * 1.15;
      const ratio = aspectLabel(w, h);
      const parts = [`${w}×${h}`, ratio];
      if (lowRes) parts.push('Low-res');
      if (landscape) parts.push('Landscape');
      const label = parts.filter(Boolean).join(' · ');
      badge.textContent = label;
      badge.classList.remove('hidden');
      badge.classList.toggle('cover-dim-warn', lowRes || landscape);
      btn.title = baseTitle ? `${baseTitle} — ${label}` : label;
    };

    const onError = () => {
      badge.textContent = 'Broken';
      badge.classList.remove('hidden');
      badge.classList.add('cover-dim-warn');
      img.style.opacity = '0.2';
      btn.title = baseTitle ? `${baseTitle} — Broken image` : 'Broken image';
    };

    img.addEventListener('load', onLoad, { once: true });
    img.addEventListener('error', onError, { once: true });
    if (img.complete) {
      if (img.naturalWidth > 0) onLoad();
      else onError();
    }
  });
}

export function openCoverPicker(book, { onChanged, onBack } = {}) {
  const q0 = [book.title, book.author].filter(Boolean).join(' ');
  openModal(`
    <h2 style="margin-top:0">Cover for "${esc(book.title)}"</h2>
    <p class="muted small" style="margin:0 0 12px">Your pick is downloaded to the server, so it can never break or change on its own —
    re-pulls keep it. Unlock + re-pull returns to Hardcover's choice.</p>
    <div style="display:flex;gap:12px;align-items:center;margin-bottom:12px">
      ${book.cover_url ? `<img class="cover-m" src="${esc(book.cover_url)}">` : '<div class="cover-m blank"></div>'}
      <div class="muted small">Current cover${book.cover_locked ? ' <span class="pill">picked by you</span>' : ''}</div>
    </div>
    <div class="cover-tabs" role="tablist">
      <button type="button" class="btn ghost sel" role="tab" aria-selected="true" data-tab="search">🔍 Search</button>
      <button type="button" class="btn ghost" role="tab" aria-selected="false" data-tab="url">🔗 URL</button>
      <button type="button" class="btn ghost" role="tab" aria-selected="false" data-tab="upload">📤 Upload</button>
    </div>
    <div id="cover-search-pane">
      <div style="display:flex;gap:8px;margin-bottom:10px;flex-wrap:wrap">
        <select id="cover-provider" aria-label="Cover source">
          <option value="all">All sources</option>
          <option value="hardcover">Hardcover editions</option>
          <option value="itunes">Apple Books</option>
          <option value="audible">Audible</option>
          <option value="google">Google Books</option>
          <option value="openlibrary">Open Library</option>
        </select>
        <input id="cover-q" aria-label="Search covers" placeholder="Title, author, or ISBN…" style="flex:1;min-width:160px" value="${esc(q0)}">
        <button type="button" class="btn ghost" id="cover-search">Search</button>
      </div>
      <div id="cover-notes" class="muted small hidden" style="margin-bottom:8px"></div>
      <div id="cover-grid" class="cover-grid"><div class="muted small">Search to see covers from every source.</div></div>
    </div>
    <div id="cover-url-pane" class="hidden">
      <div style="display:flex;gap:8px;margin-bottom:8px;flex-wrap:wrap">
        <input id="cover-url" style="flex:1;min-width:200px" placeholder="https://… address of an image">
        <button type="button" class="btn ghost" id="cover-url-save">Use this cover</button>
      </div>
      <div class="muted small">https:// only — the server downloads it and checks the image before using it.</div>
    </div>
    <div id="cover-upload-pane" class="hidden">
      <input type="file" id="cover-file" accept="image/jpeg,image/png,image/webp,image/gif">
      <div id="cover-preview" class="cover-grid" style="margin-top:10px"></div>
      <button type="button" class="btn ghost" id="cover-upload-save" style="margin-top:10px" disabled>Use this image</button>
    </div>
    <div style="margin-top:14px;display:flex;gap:8px;flex-wrap:wrap">
      <button type="button" class="btn ghost" id="cover-back">← Back to book</button>
      ${book.cover_locked ? `<button type="button" class="btn ghost" id="cover-unlock">Use Hardcover's pick (unlock)</button>` : ''}
    </div>`);

  const panes = { search: $('#cover-search-pane'), url: $('#cover-url-pane'), upload: $('#cover-upload-pane') };
  document.querySelectorAll('.cover-tabs button').forEach((b) => b.addEventListener('click', () => {
    document.querySelectorAll('.cover-tabs button').forEach((x) => {
      const sel = x === b;
      x.classList.toggle('sel', sel);
      x.setAttribute('aria-selected', sel ? 'true' : 'false');
    });
    for (const [k, el] of Object.entries(panes)) el.classList.toggle('hidden', k !== b.dataset.tab);
  }));

  const pickCover = async (btn, body) => {
    btn.disabled = true;
    try {
      await api(`/books/${book.id}/cover`, { method: 'POST', body });
      toast('Cover updated — re-pulls will keep it');
      markViewDirty();
      onChanged?.();
    } catch (err) {
      btn.disabled = false;
      toast(err.message, 6000);
    }
  };

  let searchSeq = 0;
  const runSearch = async () => {
    const seq = ++searchSeq;
    const grid = $('#cover-grid');
    const notesEl = $('#cover-notes');
    if (!grid) return;
    const provider = $('#cover-provider')?.value || 'all';
    const q = ($('#cover-q')?.value || '').trim();
    const qs = new URLSearchParams({ provider });
    if (q) qs.set('q', q);
    if (notesEl) { notesEl.textContent = ''; notesEl.classList.add('hidden'); }
    grid.innerHTML = '<div class="loading">Searching the sources…</div>';
    try {
      const r = await api(`/books/${book.id}/cover-candidates?${qs.toString()}`);
      if (seq !== searchSeq || !grid.isConnected) return;
      const notes = Array.isArray(r.notes) ? r.notes.filter(Boolean) : [];
      if (notesEl && notes.length) {
        notesEl.textContent = notes.join(' · ');
        notesEl.classList.remove('hidden');
      }
      const covers = Array.isArray(r.covers) ? r.covers : [];
      if (!covers.length) {
        grid.innerHTML = `<div class="muted small">No covers found.${notes.length ? `<br>${esc(notes.join(' · '))}` : ''}</div>`;
        return;
      }
      grid.innerHTML = covers.map((c, i) => {
        const srcName = SOURCE_LABELS[c.source] || c.source || 'Cover';
        const tip = c.label ? `${srcName} · ${c.label}` : srcName;
        return `
        <button type="button" class="cover-pick" data-i="${i}" style="position:relative" title="${esc(tip)}">
          <img src="${esc(c.url)}" loading="lazy" alt="">
          <span class="cover-dim-badge hidden" aria-hidden="true"></span>
        </button>`;
      }).join('');
      attachCoverBadges(grid);
      grid.querySelectorAll('.cover-pick').forEach((b) => b.addEventListener('click', () => {
        b.classList.add('sel');
        pickCover(b, { url: covers[+b.dataset.i].url });
      }));
    } catch (err) {
      if (seq !== searchSeq || !grid.isConnected) return;
      grid.innerHTML = `<div class="muted small">Search failed: ${esc(err.message)}</div>`;
    }
  };
  $('#cover-search').addEventListener('click', runSearch);
  $('#cover-provider').addEventListener('change', runSearch);
  $('#cover-q').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); runSearch(); } });

  $('#cover-url-save').addEventListener('click', (e) => {
    const v = $('#cover-url').value.trim();
    if (!/^https:\/\//i.test(v)) return toast('Cover URL must start with https://');
    pickCover(e.currentTarget, { url: v });
  });

  // Uploads resize in the browser (max 600×900 JPEG) so a phone photo doesn't
  // try to squeeze through a JSON field; the server sniffs the bytes anyway.
  let uploadData = null;
  $('#cover-file').addEventListener('change', async () => {
    const f = $('#cover-file').files[0];
    const save = $('#cover-upload-save');
    uploadData = null;
    save.disabled = true;
    $('#cover-preview').innerHTML = '';
    if (!f) return;
    try {
      const img = await createImageBitmap(f);
      const scale = Math.min(1, 600 / img.width, 900 / img.height);
      const canvas = document.createElement('canvas');
      canvas.width = Math.max(1, Math.round(img.width * scale));
      canvas.height = Math.max(1, Math.round(img.height * scale));
      canvas.getContext('2d').drawImage(img, 0, 0, canvas.width, canvas.height);
      uploadData = canvas.toDataURL('image/jpeg', 0.85).split(',')[1];
      $('#cover-preview').innerHTML = `<div class="cover-pick sel"><img src="${canvas.toDataURL('image/jpeg', 0.85)}" alt=""></div>`;
      save.disabled = false;
    } catch { toast('Could not read that image'); }
  });
  $('#cover-upload-save').addEventListener('click', (e) => {
    if (uploadData) pickCover(e.currentTarget, { data: uploadData });
  });

  $('#cover-back').addEventListener('click', () => onBack?.());
  $('#cover-unlock')?.addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    btn.disabled = true;
    btn.textContent = 'Re-pulling…';
    try {
      await api('/books/' + book.id, { method: 'PUT', body: { cover_locked: 0 } });
      await api(`/books/${book.id}/refresh`, { method: 'POST' });
      toast("Cover unlocked — Hardcover's pick restored");
      markViewDirty();
      onChanged?.();
    } catch (err) {
      btn.disabled = false;
      btn.textContent = "Use Hardcover's pick (unlock)";
      toast(err.message, 6000);
    }
  });
}
