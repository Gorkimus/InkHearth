import { api } from '../api.js';
import { $, esc, toast, bindPasswordPeek } from '../ui.js';
import { view, registerRoute } from '../router.js';
import { accountStyleHTML, bindAccountStyle } from './account-style.js';
import { accountIntegrationsHTML, bindAccountIntegrations } from './account-integrations.js';

// The stock portrait wall (keys mirror the server's set in
// server/routes/avatar.js; the SVGs live in public/avatars/).
const STOCK_AVATARS = ['hearth', 'lantern', 'openbook', 'stack', 'mug'];
const STOCK_NAMES = {
  hearth: 'hearth fire', lantern: 'reading lantern', openbook: 'open book',
  stack: 'book pile', mug: 'tea on a book',
};

// Header user menu — click-to-toggle (hover menus drop the moment the
// pointer crosses the gap between the name and the popup).
let outsideBound = false;
function bindOutsideClose() {
  if (outsideBound) return;
  outsideBound = true;
  document.addEventListener('click', (e) => {
    document.querySelectorAll('.user-menu.open').forEach((m) => {
      if (!m.contains(e.target)) {
        m.classList.remove('open');
        m.querySelector('#user-name-toggle')?.setAttribute('aria-expanded', 'false');
      }
    });
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      document.querySelectorAll('.user-menu.open').forEach((m) => {
        m.classList.remove('open');
        m.querySelector('#user-name-toggle')?.setAttribute('aria-expanded', 'false');
      });
    }
  });
}

export async function renderUserMenu() {
  let user = null;
  try { user = (await api('/auth/me')).user; } catch { user = null; }
  bindOutsideClose();
  const slot = document.getElementById('user-menu');
  if (!slot) return;
  slot.innerHTML = !user
    ? `<a class="user-link" href="#login">Sign in</a>`
    : `<button id="user-name-toggle" type="button" class="user-name" aria-haspopup="menu" aria-expanded="false">${user.has_avatar ? `<img class="avatar avatar-s" src="/api/avatar/${user.id}?v=${Date.now()}" alt="">` : ''}<span>${esc(user.name)}${user.is_admin ? ' · admin' : ''}</span> ▾</button>
       <div class="user-dropdown" role="menu">
         <a href="#account" role="menuitem">Account</a>
         <a href="#feedback" role="menuitem">💡 Feature requests</a>
         ${user.is_admin ? '<a href="#invites" role="menuitem">Invites</a><a href="#admin" role="menuitem">Admin</a>' : ''}
         <button id="menu-logout" type="button" role="menuitem">Log out</button>
       </div>`;
  slot.querySelector('#menu-logout')?.addEventListener('click', async () => {
    await api('/auth/logout', { method: 'POST' });
    toast('Signed out');
    location.hash = '#login';
    renderUserMenu();
  });
  if (user) {
    slot.classList.remove('open');
    const toggle = slot.querySelector('#user-name-toggle');
    toggle?.addEventListener('click', (e) => {
      e.stopPropagation();
      const isOpen = slot.classList.toggle('open');
      toggle.setAttribute('aria-expanded', String(isOpen));
    });
    // Choosing an item closes the menu (the href handles the navigation).
    slot.querySelectorAll('.user-dropdown a').forEach((el) =>
      el.addEventListener('click', () => {
        slot.classList.remove('open');
        toggle?.setAttribute('aria-expanded', 'false');
      }));
  }
}

async function signIn() {
  try {
    const user = await api('/auth/login', {
      method: 'POST',
      body: { name: $('#l-name').value.trim(), password: $('#l-pass').value },
    });
    toast(`Welcome back, ${user.name}`);
    await renderUserMenu();
    location.hash = '#dashboard';
  } catch (err) {
    $('#l-err').textContent = err.message;
  }
}

function loginView() {
  view.innerHTML = `
    <h1>Sign in</h1>
    <div class="card auth-card">
      <div class="form-grid">
        <div class="field"><label>Name</label><input id="l-name" autocomplete="username" autofocus></div>
        <div class="field"><label>Password</label><input id="l-pass" type="password" autocomplete="current-password"></div>
      </div>
      <button class="btn" id="l-go">Sign in</button>
      <div class="muted small" id="l-err" style="margin-top:10px;min-height:18px"></div>
      <div style="margin-top:14px"><a href="#pair" class="muted small">Locked out? Get approved from a signed-in device →</a></div>
      <div id="l-discord" class="hidden" style="margin-top:8px"><a id="l-discord-a" target="_blank" rel="noopener noreferrer" class="muted small">Need an invite? Join the Discord community →</a></div>
    </div>`;
  $('#l-go').addEventListener('click', signIn);
  $('#l-pass').addEventListener('keydown', (e) => { if (e.key === 'Enter') signIn(); });
  bindPasswordPeek('#l-pass');
  $('#l-name').focus();
  api('/meta').then((m) => {
    if (!m?.discord_invite_url) return;
    const a = $('#l-discord-a');
    if (a) { a.href = m.discord_invite_url; $('#l-discord')?.classList.remove('hidden'); }
  }).catch(() => {});
}

// ---------- locked-out device pairing (#pair) ----------
// Forgot the password but still signed in somewhere else? This device shows a
// short code and waits; a signed-in device of the same member (or the admin)
// approves it by matching the code, and this page lands on the usual
// set-a-new-password screen. Nothing here needs the old password.

function pairView() {
  view.innerHTML = `
    <h1>Locked out?</h1>
    <p class="muted">If you're still signed in on another device — laptop, tablet, anything —
    approve this one from there and pick a new password. No password needed to start.</p>
    <div class="card auth-card">
      <div class="form-grid">
        <div class="field"><label>Your member name</label><input id="p-name" autocomplete="username" autofocus></div>
      </div>
      <button class="btn" id="p-go">Ask for approval</button>
      <div class="muted small" id="p-err" style="margin-top:10px;min-height:18px"></div>
      <div class="muted small" style="margin-top:14px">Not signed in anywhere? Ask the admin for a reset link
      (Invites &amp; resets) — they can mint one in seconds.</div>
    </div>`;
  $('#p-go').addEventListener('click', startPairing);
  $('#p-name').addEventListener('keydown', (e) => { if (e.key === 'Enter') startPairing(); });
  $('#p-name').focus();

  async function startPairing() {
    const err = $('#p-err');
    err.textContent = '';
    let out;
    try {
      out = await api('/auth/pair', { method: 'POST', body: { name: $('#p-name').value.trim() } });
    } catch (e) {
      err.textContent = e.message;
      return;
    }
    view.innerHTML = `
      <h1>Waiting for approval</h1>
      <div class="card auth-card" style="text-align:center">
        <p class="muted" style="margin:4px 0 10px">On a signed-in device, approve the request with this code:</p>
        <div class="pair-code">${out.code.slice(0, 3)} ${out.code.slice(3)}</div>
        <p class="muted small" id="p-note">Asking every few seconds — keep this page open (requests expire in 10 minutes).</p>
        <div class="muted small" id="p-state" style="min-height:20px"></div>
        <button class="btn ghost" id="p-cancel">Cancel</button>
      </div>`;
    $('#p-cancel').addEventListener('click', () => { location.hash = '#login'; });
    const deadline = Date.now() + 11 * 60 * 1000;
    const tick = async () => {
      if ((location.hash || '') !== '#pair') return; // navigated away
      if (Date.now() > deadline) { $('#p-state').textContent = 'Request expired — start again.'; return; }
      let s;
      try { s = await api('/auth/pair/' + out.token); } catch { s = { status: 'pending' }; }
      if (s.status === 'approved' && s.reset_token) {
        $('#p-note').textContent = 'Approved!';
        location.hash = '#reset/' + s.reset_token;
        return;
      }
      if (s.status === 'approved') { $('#p-state').textContent = 'Approved — continue on the device that started the reset.'; return; }
      if (s.status === 'denied') {
        $('#p-note').textContent = 'That request was denied. Ask the admin for a reset link instead.';
        $('#p-cancel').textContent = '← Back to sign in';
        return;
      }
      if (s.status === 'expired') {
        $('#p-note').textContent = 'Request expired — start again.';
        $('#p-cancel').textContent = '← Start over';
        return;
      }
      setTimeout(tick, 2500);
    };
    tick();
  }
}

// ---------- invite signup (#invite/<token>) ----------

function inviteView() {
  const token = location.hash.split('/').slice(1).join('/');
  view.innerHTML = `
    <h1>You're invited</h1>
    <div class="card auth-card" id="invite-banner" style="margin-bottom:14px"><div class="loading">Loading…</div></div>
    <p class="muted">Create your account to start tracking your own reading — your imports,
    tiers and stats are yours alone. Step-by-step guidance follows right after signup.</p>
    <div class="card auth-card">
      <div class="form-grid">
        <div class="field"><label>Your name *</label><input id="i-name" placeholder="what you'll sign in with"></div>
        <div class="field"><label>Password *</label><input id="i-pass" type="password" placeholder="8+ characters"></div>
        <div class="field"><label>Confirm password *</label><input id="i-pass2" type="password" placeholder="same again"></div>
      </div>
      <button class="btn" id="i-go">Create account</button>
      <div class="muted small" id="i-err" style="margin-top:10px;min-height:18px"></div>
    </div>`;
  // Who sent the link — surfaces as a warm banner while the form is filled in.
  // A dead token gets called out immediately instead of failing on submit.
  api('/auth/invite/info?token=' + encodeURIComponent(token))
    .then((info) => {
      const reserved = info.recipient ? ` — this link was reserved for ${esc(info.recipient)}` : '';
      $('#invite-banner').innerHTML = `<span>📨 ${esc(info.invited_by)} invited you to join our book
        tracker${reserved}. Pick a name and password — a guided walkthrough follows.</span>`;
    })
    .catch(() => {
      // Covers every way a link dies: claimed (single), its uses filled up
      // (community), revoked, or expired.
      $('#invite-banner').innerHTML = `<span style="color:var(--t-d)">This invite link is no longer
        available — it was used, filled up, or revoked. Ask for a fresh one.</span>`;
      const go = $('#i-go');
      if (go) go.disabled = true;
    });
  $('#i-go').addEventListener('click', async () => {
    const err = $('#i-err');
    if ($('#i-pass').value !== $('#i-pass2').value) {
      err.textContent = 'Passwords do not match.';
      return;
    }
    try {
      const user = await api('/auth/invite/accept', {
        method: 'POST',
        body: { token, name: $('#i-name').value.trim(), password: $('#i-pass').value },
      });
      toast(`Welcome, ${user.name}!`);
      if (user.invited_by) sessionStorage.setItem('bt-invited-by', user.invited_by);
      await renderUserMenu();
      location.hash = '#welcome';
    } catch (e) {
      err.textContent = e.message;
    }
  });
  bindPasswordPeek('#i-pass, #i-pass2');
  $('#i-name').focus();
}

// ---------- account management ----------

// Square-crop any image the browser can decode into a small JPEG. Resizing
// client-side keeps uploads tiny (~10-30 KB) so the server needs no image
// library — it stores the bytes as-is. Cover-fit: the center square wins,
// portraits don't squash.
function squareJpeg(file, size = 256) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      const side = Math.min(img.naturalWidth, img.naturalHeight);
      if (!side) { URL.revokeObjectURL(url); return reject(new Error('that file does not look like an image')); }
      const c = document.createElement('canvas');
      c.width = c.height = size;
      c.getContext('2d').drawImage(img,
        (img.naturalWidth - side) / 2, (img.naturalHeight - side) / 2, side, side,
        0, 0, size, size);
      URL.revokeObjectURL(url);
      c.toBlob((b) => (b ? resolve(b) : reject(new Error('could not read that image'))), 'image/jpeg', 0.85);
    };
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('that file does not look like an image')); };
    img.src = url;
  });
}

async function accountView() {
  const me = (await api('/auth/me')).user;
  if (!me) { location.hash = '#login'; return; }
  const llm = await api('/account/llm');
  const priv = await api('/auth/privacy');
  const prefs = await api('/account/prefs');
  const theme = ['classic', 'custom'].includes(prefs.theme) ? prefs.theme : 'warm';
  const progressUnit = prefs.progress_unit === 'pages' ? 'pages' : 'percent';
  const modalRatingsScope = prefs.modal_ratings_scope === 'all' ? 'all' : 'circle';
  const abs = await api('/abs/link').catch(() => ({ link: null }));
  const bb = await api('/bookbridge/link').catch(() => ({ configured: false, link: null, users: [] }));
  const bo = await api('/bookorbit/link').catch(() => ({ link: null, default_url: '' }));
  const kos = await api('/kosync/docs').catch(() => ({ connected: false, last_push_at: null, docs: [] }));
  view.innerHTML = `
    <h1>Account</h1>
    <div class="grid-2">
      <div class="card">
        <div style="display:flex;gap:14px;align-items:center">
          ${me.has_avatar
            ? `<img class="avatar avatar-xl" src="/api/avatar/${me.id}?v=${Date.now()}" alt="Your avatar">`
            : `<div class="avatar avatar-xl blank">${esc((me.name || '?')[0].toUpperCase())}</div>`}
          <div>
            <div class="k">Signed in as</div>
            <div class="v" style="font-size:22px">${esc(me.name)}</div>
            <div class="sub">${me.is_admin ? 'admin' : 'reader'}</div>
          </div>
        </div>
        <div style="margin-top:12px;display:flex;gap:10px;align-items:center;flex-wrap:wrap">
          <input type="file" id="a-avatar-file" accept="image/*" class="hidden">
          <button class="btn ghost" id="a-avatar-upload">${me.avatar_custom ? 'Change picture' : 'Upload a picture'}</button>
          ${me.avatar_custom ? '<button class="btn ghost" id="a-avatar-remove">Remove</button>' : ''}
          <span class="muted small">square-cropped, shrunk to 256px — shown next to your name across the app</span>
        </div>
        <h3>Hearth portraits</h3>
        <div class="muted small">${me.avatar_custom
          ? 'Your uploaded photo is showing. Remove it to wear your hearth portrait instead.'
          : 'No photo? Wear one of the house portraits — everyone gets one to start, and it shows wherever your name does.'}</div>
        <div style="display:flex;gap:10px;align-items:center;margin-top:8px;flex-wrap:wrap" id="a-stock-row">
          ${STOCK_AVATARS.map((k) => `<button type="button" class="stock-pick${!me.avatar_custom && me.avatar_effective === k ? ' sel' : ''}"
            data-key="${k}" title="Wear the ${STOCK_NAMES[k] || k} portrait"><img src="/avatars/${k}.svg" alt="${STOCK_NAMES[k] || k}"></button>`).join('')}
          <button type="button" class="btn ghost" id="a-stock-auto" style="padding:4px 10px;font-size:12px"
            title="Let the house assign one by your name">Auto</button>
        </div>
        <h3>Display name</h3>
        <div class="form-grid" style="grid-template-columns:1fr auto;align-items:end">
          <div class="field"><input id="a-name" value="${esc(me.name)}"></div>
          <button class="btn ghost" id="a-name-go">Save</button>
        </div>
        <div class="muted small" id="a-name-msg"></div>
      </div>
      <div class="card">
        <h3 style="margin-top:0">Change password</h3>
        <div class="form-grid">
          <div class="field"><label>Current</label><input id="a-cur" type="password" autocomplete="current-password"></div>
          <div class="field"><label>New (8+)</label><input id="a-new" type="password" autocomplete="new-password"></div>
          <div class="field wide"><label>Confirm new</label><input id="a-new2" type="password" autocomplete="new-password"></div>
        </div>
        <button class="btn ghost" id="a-pass-go">Update password</button>
        <div class="muted small" id="a-pass-msg" style="margin-top:8px"></div>
        <h3>Sessions</h3>
        <button class="btn danger" id="a-logout-all">Log out everywhere</button>
      </div>
    </div>
    ${accountStyleHTML({ theme, progressUnit, modalRatingsScope })}
    <div class="card" style="margin-top:14px">
      <h3 style="margin-top:0">Privacy &amp; notifications</h3>
      <label style="display:block;margin:6px 0">
        <input type="checkbox" id="a-priv-finish" ${priv.notify_finishes ? 'checked' : ''}>
        Ring my bell when someone in my circle finishes a book
      </label>
      <label style="display:block;margin:6px 0">
        <input type="checkbox" id="a-priv-polls" ${priv.notify_polls ? 'checked' : ''}>
        Ring my bell when the club opens a poll, picks its next read, or starts a readalong
      </label>
      <label style="display:block;margin:6px 0">
        <input type="checkbox" id="a-priv-profile" ${priv.profile_public ? 'checked' : ''}>
        Public profile — list me on the Members page with my recent activity
      </label>
      <label style="display:block;margin:6px 0">
        <input type="checkbox" id="a-priv-share" ${priv.share_compare ? 'checked' : ''}>
        Share my tiers — let members who opt in compare their ratings with mine
      </label>
      <label style="display:block;margin:6px 0">
        <input type="checkbox" id="a-board-url" ${prefs?.board?.exportUrl !== false ? 'checked' : ''}>
        Show the InkHearth URL on exported tier-list images
      </label>
      <div class="muted small">Turning any of these off takes effect immediately; nothing is deleted.
      The Compare page has a shortcut to the same share setting.</div>
      <div style="margin-top:12px;display:flex;gap:10px;align-items:center;flex-wrap:wrap">
        <button class="btn ghost" id="a-export">⬇ Download my data</button>
        <span class="muted small">every book, entry, tier and preference as one JSON file</span>
      </div>
    </div>
    ${accountIntegrationsHTML({ llm, abs, bb, bo, kos })}`;

  bindPasswordPeek('#a-cur, #a-new, #a-new2, #a-llm-key');

  $('#a-avatar-upload').addEventListener('click', () => $('#a-avatar-file').click());
  $('#a-avatar-file').addEventListener('change', async (e) => {
    const f = e.target.files[0];
    e.target.value = ''; // a re-pick of the same file after a failed try must still fire
    if (!f) return;
    try {
      const blob = await squareJpeg(f);
      await api('/account/avatar', { method: 'PUT', headers: { 'Content-Type': 'image/jpeg' }, body: blob });
      toast('Avatar updated');
      renderUserMenu();
      accountView();
    } catch (err) { toast(err.message, 5000); }
  });
  $('#a-avatar-remove')?.addEventListener('click', async () => {
    await api('/account/avatar', { method: 'DELETE' });
    toast('Photo removed — back to your hearth portrait');
    renderUserMenu();
    accountView();
  });
  // Hearth portraits: pick one (or hand the choice back to the auto-assign).
  // A photo still wins over the pick, so the picker works while wearing one.
  view.querySelectorAll('#a-stock-row .stock-pick').forEach((btn) =>
    btn.addEventListener('click', async () => {
      btn.disabled = true;
      try {
        await api('/account/avatar-stock', { method: 'PUT', body: { key: btn.dataset.key } });
        toast('Portrait updated');
        renderUserMenu();
        accountView();
      } catch (err) { toast(err.message); btn.disabled = false; }
    }));
  $('#a-stock-auto')?.addEventListener('click', async () => {
    try {
      await api('/account/avatar-stock', { method: 'PUT', body: { key: null } });
      toast('Portrait set to auto');
      renderUserMenu();
      accountView();
    } catch (err) { toast(err.message); }
  });

  $('#a-name-go').addEventListener('click', async () => {
    try {
      await api('/auth/name', { method: 'POST', body: { name: $('#a-name').value.trim() } });
      $('#a-name-msg').textContent = 'Saved.';
      toast('Name updated');
      renderUserMenu();
    } catch (err) { $('#a-name-msg').textContent = err.message; }
  });

  $('#a-pass-go').addEventListener('click', async () => {
    const msg = $('#a-pass-msg');
    if ($('#a-new').value !== $('#a-new2').value) {
      msg.textContent = 'New passwords do not match.';
      return;
    }
    try {
      await api('/auth/password', {
        method: 'POST',
        body: { current: $('#a-cur').value, password: $('#a-new').value },
      });
      msg.textContent = 'Password updated.';
      $('#a-cur').value = ''; $('#a-new').value = ''; $('#a-new2').value = '';
      toast('Password updated');
    } catch (err) { msg.textContent = err.message; }
  });

  $('#a-logout-all').addEventListener('click', async () => {
    await api('/auth/logout-all', { method: 'POST' });
    location.hash = '#login';
    renderUserMenu();
  });

  // Data export: a plain fetch (the api() helper JSON-parses; we want the blob).
  $('#a-export')?.addEventListener('click', async () => {
    const btn = $('#a-export');
    btn.disabled = true;
    try {
      const res = await fetch('/api/account/export');
      if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || res.statusText);
      const blob = await res.blob();
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = (res.headers.get('content-disposition') || '').match(/filename="([^"]+)"/)?.[1] || 'booktracker-export.json';
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 5000);
      toast('Data exported');
    } catch (err) {
      toast(err.message, 5000);
    } finally {
      btn.disabled = false;
    }
  });

  const bindPrivacy = (id, key) => {
    $(id).addEventListener('change', async (e) => {
      try {
        await api('/auth/privacy', { method: 'PUT', body: { [key]: e.target.checked } });
        toast(e.target.checked ? 'Privacy setting on' : 'Privacy setting off');
      } catch (err) {
        toast(err.message);
        e.target.checked = !e.target.checked;
      }
    });
  };
  bindPrivacy('#a-priv-finish', 'notify_finishes');
  bindPrivacy('#a-priv-polls', 'notify_polls');
  bindPrivacy('#a-priv-profile', 'profile_public');
  bindPrivacy('#a-priv-share', 'share_compare');
  $('#a-board-url')?.addEventListener('change', async (e) => {
    const on = e.target.checked;
    try {
      await api('/account/prefs', { method: 'PUT', body: { board: { exportUrl: on } } });
      toast(on ? 'Tier-list exports will show the InkHearth URL' : 'Tier-list export URL hidden');
    } catch (err) {
      toast(err.message);
      e.target.checked = !on;
    }
  });

  bindAccountStyle({ theme, prefs });
  bindAccountIntegrations({ llm, bb, kos, reload: accountView });
}

// ---------- password reset (#reset/<token>) ----------

function resetView() {
  const token = location.hash.split('/').slice(1).join('/');
  view.innerHTML = `
    <h1>Set a new password</h1>
    <p class="muted">Pick a new password for your account. Your other signed-in devices
    will be logged out.</p>
    <div class="card auth-card">
      <div class="form-grid">
        <div class="field"><label>New password (8+)</label><input id="r-pass" type="password" autocomplete="new-password"></div>
        <div class="field"><label>Confirm password</label><input id="r-pass2" type="password" autocomplete="new-password"></div>
      </div>
      <button class="btn" id="r-go">Save password</button>
      <div class="muted small" id="r-err" style="margin-top:10px;min-height:18px"></div>
    </div>`;
  $('#r-go').addEventListener('click', async () => {
    const err = $('#r-err');
    if ($('#r-pass').value !== $('#r-pass2').value) {
      err.textContent = 'Passwords do not match.';
      return;
    }
    try {
      await api('/auth/reset/accept', { method: 'POST', body: { token, password: $('#r-pass').value } });
      toast('Password updated — sign in with it now');
      location.hash = '#login';
    } catch (e) {
      err.textContent = e.message;
    }
  });
  bindPasswordPeek('#r-pass, #r-pass2');
  $('#r-pass').focus();
}

registerRoute('#login', loginView);
registerRoute('#pair', pairView);
registerRoute('#invite/', inviteView);
registerRoute('#reset/', resetView);
registerRoute('#account', accountView);
