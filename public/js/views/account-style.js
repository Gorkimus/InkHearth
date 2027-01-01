// Account → Style section: Warm / Classic / Custom palettes, saved custom
// palette presets (up to 4), reading progress unit (% vs pages), and book
// modal ratings scope (circle vs everyone).
import { api } from '../api.js';
import { $, esc, toast, applyTheme, PALETTE_SLOTS, validPalette, WARM } from '../ui.js';

export function accountStyleHTML({ theme, progressUnit, modalRatingsScope }) {
  return `
    <div class="card" style="margin-top:14px">
      <h3 style="margin-top:0">Style</h3>
      <div class="seg" id="a-theme-seg" role="group" aria-label="Colour style">
        <button type="button" data-val="warm" class="${theme === 'warm' ? 'sel' : ''}" aria-pressed="${theme === 'warm'}">🔥 Warm</button>
        <button type="button" data-val="classic" class="${theme === 'classic' ? 'sel' : ''}" aria-pressed="${theme === 'classic'}">❄️ Classic</button>
        <button type="button" data-val="custom" class="${theme === 'custom' ? 'sel' : ''}" aria-pressed="${theme === 'custom'}">🎨 Custom</button>
      </div>
      <div id="a-pal-presets" class="pal-presets hidden" aria-label="Saved custom palettes"></div>
      <div id="a-palette" class="${theme === 'custom' ? '' : 'hidden'}" style="margin-top:12px">
        <div class="palette-grid">
          ${PALETTE_SLOTS.map(([slot, label]) => `
            <div class="palette-slot" title="${label}">
              <div class="pal-row">
                <input type="color" id="a-pal-${slot}" data-slot="${slot}" aria-label="${label} colour">
                <input type="text" id="a-pal-hex-${slot}" class="palette-hex" maxlength="7" spellcheck="false"
                  autocomplete="off" placeholder="#rrggbb" aria-label="${label} hex code">
              </div>
              <span>${label}</span>
            </div>`).join('')}
        </div>
        <div style="display:flex;gap:10px;align-items:center;margin-top:10px;flex-wrap:wrap">
          <button class="btn" id="a-pal-save" style="padding:5px 14px">Save palette</button>
          <button class="btn ghost" id="a-pal-warm" style="padding:5px 14px">Start from Warm</button>
          <span class="muted small">pick or paste a code — preview is live, Save makes it yours on every device</span>
        </div>
        <div style="display:flex;gap:8px;align-items:center;margin-top:10px;flex-wrap:wrap">
          <input id="a-pal-name" type="text" maxlength="24" placeholder="Preset name (e.g. Forest)"
            aria-label="Preset name" style="width:190px;padding:5px 9px;font-size:13px">
          <button type="button" class="btn ghost" id="a-pal-save-preset" style="padding:5px 12px">+ Save preset</button>
          <span class="muted small" id="a-pal-preset-hint">save up to 4 custom palettes for one-click swapping</span>
        </div>
      </div>
      <div class="muted small" style="margin-top:8px">Warm is the hearth-and-ember palette; Classic is the
        original cool slate; Custom wears your own colours — plain colour values only, so a palette can
        never be anything but a palette. Saved to your account, so it follows you across devices — and it
        applies instantly, no reload.</div>
      <h3>Reading progress</h3>
      <div class="seg" id="a-prog-seg" role="group" aria-label="Reading progress unit">
        <button type="button" data-val="percent" class="${progressUnit === 'percent' ? 'sel' : ''}" aria-pressed="${progressUnit === 'percent'}">% Percent</button>
        <button type="button" data-val="pages" class="${progressUnit === 'pages' ? 'sel' : ''}" aria-pressed="${progressUnit === 'pages'}">📖 Pages</button>
      </div>
      <div class="muted small" style="margin-top:8px">Choose how you update in-progress books on your dashboard.
        In <b>Pages</b> mode, enter the page you're on to see <i>x / y pages</i> with the percentage calculated
        automatically (everyone else still sees percentages). Audiobooks and books without a page count still use percentages.</div>
      <h3>Ratings in book modals</h3>
      <div class="seg" id="a-modal-ratings-seg" role="group" aria-label="Ratings shown in book modals">
        <button type="button" data-val="circle" class="${modalRatingsScope === 'circle' ? 'sel' : ''}" aria-pressed="${modalRatingsScope === 'circle'}">★ Circle only</button>
        <button type="button" data-val="all" class="${modalRatingsScope === 'all' ? 'sel' : ''}" aria-pressed="${modalRatingsScope === 'all'}">👥 Everyone</button>
      </div>
      <div class="muted small" style="margin-top:8px">Choose whose finished ratings and DNFs appear when you open a book modal — only people you've starred in your circle, or everyone with a public profile.</div>
    </div>`;
}

export function bindAccountStyle({ theme, prefs }) {
  // Style — applies the moment you click, then persists on the account so it
  // follows the member to other devices (the dashboard re-applies on load).
  // Custom is different: clicking it opens the pickers and previews live,
  // but nothing is saved until "Save palette" — playing with colours
  // shouldn't half-commit an account setting.
  const segBtns = () => [...$('#a-theme-seg').querySelectorAll('button')];
  const pickSeg = (val) => segBtns().forEach((b) => {
    const sel = b.dataset.val === val;
    b.classList.toggle('sel', sel);
    b.setAttribute('aria-pressed', String(sel));
  });
  const readSlots = () => Object.fromEntries(PALETTE_SLOTS.map(([slot]) => [slot, $(`#a-pal-${slot}`)?.value || '']));
  const currentHex = (slot) => {
    const v = getComputedStyle(document.documentElement)
      .getPropertyValue('--' + (slot === 'panel2' ? 'panel-2' : slot)).trim();
    return /^#[0-9a-f]{6}$/i.test(v) ? v : null;
  };
  const seedPickers = (from) => {
    const seed = validPalette(from) || Object.fromEntries(PALETTE_SLOTS.map(([slot]) => [slot, currentHex(slot) || WARM[slot]]));
    for (const [slot] of PALETTE_SLOTS) {
      const hex = seed[slot] || WARM[slot];
      $(`#a-pal-${slot}`).value = hex;
      $(`#a-pal-hex-${slot}`).value = hex;
    }
  };
  let activeTheme = theme;
  let savedPresets = Array.isArray(prefs.theme_presets) ? prefs.theme_presets.slice(0, 4) : [];
  const samePalette = (a, b) => !!a && !!b && PALETTE_SLOTS.every(([slot]) =>
    String(a[slot] || '').toLowerCase() === String(b[slot] || '').toLowerCase());

  const renderPresets = () => {
    const box = $('#a-pal-presets');
    const saveBtn = $('#a-pal-save-preset');
    if (saveBtn) saveBtn.textContent = `+ Save preset (${savedPresets.length}/4)`;
    if (!box) return;
    if (!savedPresets.length) {
      box.classList.add('hidden');
      box.innerHTML = '';
      return;
    }
    box.classList.remove('hidden');
    box.innerHTML = `<span class="muted small" style="font-weight:600">Saved:</span>` + savedPresets.map((p) => {
      const active = activeTheme === 'custom' && samePalette(prefs.theme_custom, p.colors);
      const dots = ['bg', 'panel', 'accent', 'text'].map((k) =>
        `<span class="pal-dot" style="background:${esc(p.colors?.[k] || '#888')}"></span>`).join('');
      return `<div class="pal-preset${active ? ' sel' : ''}">
        <button type="button" class="pal-preset-apply" data-id="${esc(p.id)}" title="Switch to ${esc(p.name)}" aria-pressed="${active}">
          <span class="pal-dots">${dots}</span>
          <span>${esc(p.name)}</span>
        </button>
        <button type="button" class="pal-preset-del" data-id="${esc(p.id)}" title="Delete ${esc(p.name)}" aria-label="Delete preset ${esc(p.name)}">×</button>
      </div>`;
    }).join('');
    box.querySelectorAll('.pal-preset-apply').forEach((btn) => btn.addEventListener('click', async () => {
      const preset = savedPresets.find((p) => p.id === btn.dataset.id);
      if (!preset) return;
      try {
        const res = await api('/account/prefs', { method: 'PUT', body: { theme: 'custom', theme_custom: preset.colors } });
        activeTheme = 'custom';
        prefs.theme = 'custom';
        prefs.theme_custom = res.theme_custom || preset.colors;
        pickSeg('custom');
        seedPickers(prefs.theme_custom);
        applyTheme('custom', prefs.theme_custom);
        renderPresets();
        toast(`Switched to "${preset.name}"`);
      } catch (err) { toast(err.message); }
    }));
    box.querySelectorAll('.pal-preset-del').forEach((btn) => btn.addEventListener('click', async () => {
      const target = savedPresets.find((p) => p.id === btn.dataset.id);
      if (!target) return;
      const next = savedPresets.filter((p) => p.id !== target.id);
      try {
        const res = await api('/account/prefs', { method: 'PUT', body: { theme_presets: next } });
        savedPresets = Array.isArray(res.theme_presets) ? res.theme_presets : [];
        renderPresets();
        toast(`Deleted preset "${target.name}"`);
      } catch (err) { toast(err.message); }
    }));
  };
  renderPresets();

  segBtns().forEach((btn) => btn.addEventListener('click', async () => {
    const val = btn.dataset.val;
    if (val === 'custom') {
      const wasHidden = $('#a-palette').classList.contains('hidden');
      $('#a-palette').classList.remove('hidden');
      if (!btn.classList.contains('sel') || wasHidden) seedPickers(prefs.theme_custom);
      pickSeg('custom');
      applyTheme('custom', readSlots(), { persist: false });
      return;
    }
    $('#a-palette').classList.add('hidden');
    if (btn.classList.contains('sel')) return;
    try {
      await api('/account/prefs', { method: 'PUT', body: { theme: val } });
      activeTheme = val;
      prefs.theme = val;
      pickSeg(val);
      applyTheme(val);
      renderPresets();
      toast(val === 'warm' ? 'Warm style on — the hearth is lit' : 'Classic style on — cool slate restored');
    } catch (err) { toast(err.message); }
  }));

  const progBtns = () => [...$('#a-prog-seg').querySelectorAll('button')];
  progBtns().forEach((btn) => btn.addEventListener('click', async () => {
    const val = btn.dataset.val;
    if (btn.classList.contains('sel')) return;
    try {
      await api('/account/prefs', { method: 'PUT', body: { progress_unit: val } });
      progBtns().forEach((b) => {
        const on = b.dataset.val === val;
        b.classList.toggle('sel', on);
        b.setAttribute('aria-pressed', String(on));
      });
      toast(val === 'pages' ? 'Progress tracking set to pages' : 'Progress tracking set to percent');
    } catch (err) { toast(err.message); }
  }));

  const mrBtns = () => [...$('#a-modal-ratings-seg').querySelectorAll('button')];
  mrBtns().forEach((btn) => btn.addEventListener('click', async () => {
    const val = btn.dataset.val;
    if (btn.classList.contains('sel')) return;
    try {
      await api('/account/prefs', { method: 'PUT', body: { modal_ratings_scope: val } });
      mrBtns().forEach((b) => {
        const on = b.dataset.val === val;
        b.classList.toggle('sel', on);
        b.setAttribute('aria-pressed', String(on));
      });
      toast(val === 'all' ? 'Book modals will show ratings from everyone' : 'Book modals will show ratings from your circle only');
    } catch (err) { toast(err.message); }
  }));

  $('#a-palette')?.querySelectorAll('input[type=color]').forEach((inp) =>
    inp.addEventListener('input', () => {
      $(`#a-pal-hex-${inp.dataset.slot}`).value = inp.value;
      applyTheme('custom', readSlots(), { persist: false });
    }));
  $('#a-palette')?.querySelectorAll('.palette-hex').forEach((field) =>
    field.addEventListener('input', () => {
      const slot = field.id.replace('a-pal-hex-', '');
      const v = field.value.trim();
      const hex = /^#?[0-9a-f]{6}$/i.test(v) ? (v.startsWith('#') ? v : '#' + v).toLowerCase() : null;
      field.classList.toggle('bad', !!v && !hex);
      if (hex) $(`#a-pal-${slot}`).value = hex;
      applyTheme('custom', readSlots(), { persist: false });
    }));
  $('#a-pal-save')?.addEventListener('click', async () => {
    try {
      const colors = readSlots();
      const res = await api('/account/prefs', { method: 'PUT', body: { theme: 'custom', theme_custom: colors } });
      activeTheme = 'custom';
      prefs.theme = 'custom';
      prefs.theme_custom = res.theme_custom || colors;
      applyTheme('custom', prefs.theme_custom);
      renderPresets();
      toast('Palette saved — it follows you everywhere now');
    } catch (err) { toast(err.message); }
  });

  const savePreset = async () => {
    const nameInput = $('#a-pal-name');
    const rawName = (nameInput?.value || '').trim().slice(0, 24);
    const colors = readSlots();
    const existingIdx = rawName
      ? savedPresets.findIndex((p) => p.name.toLowerCase() === rawName.toLowerCase())
      : -1;
    if (existingIdx < 0 && savedPresets.length >= 4) {
      toast('You can save up to 4 presets — delete one or reuse a name to update it', 4500);
      return;
    }
    const name = rawName || `Palette ${savedPresets.length + 1}`;
    const next = savedPresets.slice();
    if (existingIdx >= 0) {
      next[existingIdx] = { ...next[existingIdx], name, colors };
    } else {
      const id = 'p_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 6);
      next.push({ id, name, colors });
    }
    try {
      const res = await api('/account/prefs', {
        method: 'PUT',
        body: { theme: 'custom', theme_custom: colors, theme_presets: next },
      });
      activeTheme = 'custom';
      prefs.theme = 'custom';
      prefs.theme_custom = res.theme_custom || colors;
      savedPresets = Array.isArray(res.theme_presets) ? res.theme_presets : [];
      pickSeg('custom');
      applyTheme('custom', prefs.theme_custom);
      if (nameInput) nameInput.value = '';
      renderPresets();
      toast(existingIdx >= 0 ? `Updated preset "${name}"` : `Saved preset "${name}"`);
    } catch (err) { toast(err.message); }
  };
  $('#a-pal-save-preset')?.addEventListener('click', savePreset);
  $('#a-pal-name')?.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); savePreset(); } });
  $('#a-pal-warm')?.addEventListener('click', () => {
    seedPickers(WARM);
    applyTheme('custom', readSlots(), { persist: false });
  });
  if (theme === 'custom') seedPickers(prefs.theme_custom);
}
