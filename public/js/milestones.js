// Duolingo-style progressive milestone celebrations for Reading Streaks,
// Books Finished, and Words Read. Tracks seen watermarks in account prefs
// (`prefs.milestones_seen`) with a localStorage guard so each milestone
// celebrates once per account across devices, never spams on bulk imports,
// and respects `prefers-reduced-motion` + user mute preference.
import { api } from './api.js';
import { esc, fmtWords, fmtNum, toast } from './ui.js';
import { openModal, closeModal, trapFocus } from './modal-shell.js';

export const MILESTONE_TRACKS = {
  streak: {
    key: 'streak',
    label: 'Reading Streak',
    unit: 'days',
    thresholds: [7, 10, 14, 25, 30, 50, 75, 100, 150, 200, 250, 300, 365, 500, 750, 1000],
    fmtValue: (n) => `${fmtNum(n)} ${n === 1 ? 'day' : 'days'}`,
    fmtShort: (n) => `${n}d`,
    valueOf: (s) => Number(s?.streaks?.current || 0),
    bestOf: (s) => Number(s?.streaks?.longest || 0),
    describe: (n) => {
      if (n >= 365) return { emoji: '👑', headline: `${n}-Day Reading Streak!`, copy: 'A full year (and beyond) of showing up to the page. Truly legendary.' };
      if (n >= 200) return { emoji: '🌟', headline: `${n}-Day Reading Streak!`, copy: 'Reading isn’t just a habit anymore — it’s part of who you are.' };
      if (n >= 100) return { emoji: '🏆', headline: `${n}-Day Reading Streak!`, copy: 'Triple digits! Every single day, chapter after chapter.' };
      if (n >= 50)  return { emoji: '🔥', headline: `${n}-Day Reading Streak!`, copy: 'Unstoppable momentum — you’re keeping the hearth burning bright.' };
      if (n >= 25)  return { emoji: '🔥', headline: `${n}-Day Reading Streak!`, copy: 'Weeks of steady reading under your belt. Keep the flame alive!' };
      return { emoji: '✨', headline: `${n}-Day Reading Streak!`, copy: 'You’re building a real reading rhythm — nice work!' };
    },
    tierOf: (n) => (n >= 250 ? 'mythic' : n >= 100 ? 'blaze' : n >= 30 ? 'flame' : 'spark'),
  },
  books: {
    key: 'books',
    label: 'Books Finished',
    unit: 'books',
    thresholds: [10, 25, 50, 75, 100, 150, 200, 250, 300, 400, 500, 750, 1000],
    fmtValue: (n) => `${fmtNum(n)} books`,
    fmtShort: (n) => `${n}`,
    valueOf: (s) => Number(s?.all_time?.books_read || 0),
    bestOf: (s) => Number(s?.all_time?.books_read || 0),
    describe: (n) => {
      if (n >= 300) return { emoji: '🏛️', headline: `${fmtNum(n)} Books Finished!`, copy: 'A whole personal library of worlds lived through.' };
      if (n >= 100) return { emoji: '📚', headline: `${fmtNum(n)} Books Finished!`, copy: 'Welcome to the century club — what a shelf!' };
      if (n >= 50)  return { emoji: '📖', headline: `${fmtNum(n)} Books Finished!`, copy: 'Fifty stories and counting — your shelf is filling up fast.' };
      return { emoji: '📗', headline: `${fmtNum(n)} Books Finished!`, copy: 'Another milestone on the shelf — here’s to the next great read.' };
    },
    tierOf: (n) => (n >= 300 ? 'mythic' : n >= 100 ? 'blaze' : n >= 50 ? 'flame' : 'spark'),
  },
  words: {
    key: 'words',
    label: 'Words Read',
    unit: 'words',
    thresholds: [1_000_000, 2_500_000, 5_000_000, 10_000_000, 15_000_000, 25_000_000, 50_000_000, 100_000_000],
    fmtValue: (n) => `${fmtWords(n)} words`,
    fmtShort: (n) => fmtWords(n),
    valueOf: (s) => Number(s?.all_time?.words || 0),
    bestOf: (s) => Number(s?.all_time?.words || 0),
    describe: (n) => {
      if (n >= 50_000_000) return { emoji: '🌌', headline: `${fmtWords(n)} Words Read!`, copy: 'Tens of millions of words — an epic odyssey across genres.' };
      if (n >= 10_000_000) return { emoji: '💫', headline: `${fmtWords(n)} Words Read!`, copy: 'Eight-figure word count! That’s dozens of doorstoppers.' };
      if (n >= 2_500_000)  return { emoji: '⚡', headline: `${fmtWords(n)} Words Read!`, copy: 'Millions of words read and listened — serious staying power.' };
      return { emoji: '🖋️', headline: `${fmtWords(n)} Words Read!`, copy: 'Your first million words — and every page counted.' };
    },
    tierOf: (n) => (n >= 50_000_000 ? 'mythic' : n >= 10_000_000 ? 'blaze' : n >= 2_500_000 ? 'flame' : 'spark'),
  },
};

const TIER_META = {
  spark:  { label: 'Spark',  colors: ['#f59e0b', '#fbbf24', '#fcd34d', '#fef08a'], count: 42 },
  flame:  { label: 'Flame',  colors: ['#f97316', '#ef4444', '#fbbf24', '#fb923c'], count: 68 },
  blaze:  { label: 'Blaze',  colors: ['#ef4444', '#f59e0b', '#ec4899', '#fde047', '#ffffff'], count: 95 },
  mythic: { label: 'Mythic', colors: ['#fbbf24', '#a855f7', '#ec4899', '#38bdf8', '#fde047', '#ffffff'], count: 130 },
};

const LOCAL_KEY = 'bt_milestones_seen_v1';

function readLocalSeen() {
  try {
    const raw = localStorage.getItem(LOCAL_KEY);
    return raw ? JSON.parse(raw) : {};
  } catch { return {}; }
}

function writeLocalSeen(seen) {
  try { localStorage.setItem(LOCAL_KEY, JSON.stringify(seen)); } catch {}
}

function highestReached(thresholds, value) {
  let hit = 0;
  for (const t of thresholds) {
    if (value >= t) hit = t;
    else break;
  }
  return hit;
}

function nextThreshold(thresholds, value) {
  for (const t of thresholds) {
    if (value < t) return t;
  }
  return null;
}

// Lightweight canvas confetti burst that cleans itself up automatically.
function launchConfetti(canvas, tier) {
  if (window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches) return () => {};
  const ctx = canvas.getContext('2d');
  if (!ctx) return () => {};
  const meta = TIER_META[tier] || TIER_META.spark;
  let w = canvas.width = window.innerWidth;
  let h = canvas.height = window.innerHeight;
  const onResize = () => {
    w = canvas.width = window.innerWidth;
    h = canvas.height = window.innerHeight;
  };
  window.addEventListener('resize', onResize);

  const particles = Array.from({ length: meta.count }, () => {
    const angle = (Math.random() * Math.PI * 1.4) - Math.PI * 1.2;
    const speed = 6 + Math.random() * 11;
    return {
      x: w * (0.25 + Math.random() * 0.5),
      y: h * (0.38 + Math.random() * 0.14),
      vx: Math.cos(angle) * speed * (Math.random() < 0.5 ? 1 : -1),
      vy: -Math.abs(Math.sin(angle) * speed) - 2,
      size: 6 + Math.random() * 7,
      rot: Math.random() * Math.PI * 2,
      vrot: (Math.random() - 0.5) * 0.24,
      color: meta.colors[Math.floor(Math.random() * meta.colors.length)],
      shape: Math.random() < 0.35 ? 'circle' : 'rect',
      alpha: 1,
    };
  });

  let raf = 0;
  const start = performance.now();
  const duration = 3100;
  const tick = (now) => {
    const elapsed = now - start;
    ctx.clearRect(0, 0, w, h);
    let alive = false;
    for (const p of particles) {
      p.vy += 0.26;
      p.vx *= 0.992;
      p.x += p.vx;
      p.y += p.vy;
      p.rot += p.vrot;
      if (elapsed > 1900) p.alpha = Math.max(0, 1 - (elapsed - 1900) / (duration - 1900));
      if (p.alpha > 0.02 && p.y < h + 40) alive = true;
      ctx.save();
      ctx.globalAlpha = p.alpha;
      ctx.translate(p.x, p.y);
      ctx.rotate(p.rot);
      ctx.fillStyle = p.color;
      if (p.shape === 'circle') {
        ctx.beginPath();
        ctx.arc(0, 0, p.size * 0.45, 0, Math.PI * 2);
        ctx.fill();
      } else {
        ctx.fillRect(-p.size / 2, -p.size * 0.3, p.size, p.size * 0.6);
      }
      ctx.restore();
    }
    if (alive && elapsed < duration) raf = requestAnimationFrame(tick);
    else ctx.clearRect(0, 0, w, h);
  };
  raf = requestAnimationFrame(tick);

  return () => {
    cancelAnimationFrame(raf);
    window.removeEventListener('resize', onResize);
  };
}

// Show the full-screen Duolingo-style milestone celebration overlay.
export function showMilestoneCelebration(trackKey, threshold, { currentValue, isReplay = false, isPreview = false } = {}) {
  const track = MILESTONE_TRACKS[trackKey];
  if (!track) return;
  const info = track.describe(threshold);
  const tier = track.tierOf(threshold);
  const tierLabel = TIER_META[tier]?.label || 'Milestone';
  const val = currentValue ?? threshold;
  const next = nextThreshold(track.thresholds, isPreview ? threshold : val);
  const barVal = isPreview ? threshold : val;
  const pct = next ? Math.max(4, Math.min(99, Math.round((barVal / next) * 100))) : 100;
  const remaining = next ? Math.max(0, next - barVal) : 0;
  const modeTag = isPreview ? ' (Preview)' : isReplay ? ' (Replay)' : '';

  document.getElementById('milestone-overlay')?.remove();
  const prevFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;

  const overlay = document.createElement('div');
  overlay.id = 'milestone-overlay';
  overlay.className = `ms-overlay ms-tier-${tier}`;
  overlay.setAttribute('role', 'dialog');
  overlay.setAttribute('aria-modal', 'true');
  overlay.setAttribute('aria-label', info.headline);
  overlay.innerHTML = `
    <canvas class="ms-confetti" aria-hidden="true"></canvas>
    <div class="ms-card">
      <div class="ms-kicker">${esc(track.label)} · ${esc(tierLabel)} Milestone${modeTag}</div>
      <div class="ms-badge-wrap">
        <div class="ms-aura" aria-hidden="true"></div>
        <div class="ms-badge" aria-hidden="true">
          <span class="ms-emoji">${esc(info.emoji)}</span>
          <span class="ms-num">${esc(track.fmtShort(threshold))}</span>
        </div>
      </div>
      <h1 class="ms-title">${esc(info.headline)}</h1>
      <p class="ms-copy">${esc(info.copy)}</p>
      ${next ? `
      <div class="ms-progress-box">
        <div class="ms-progress-row small">
          <span>Next milestone: <strong>${esc(track.fmtValue(next))}</strong></span>
          <span class="muted">${esc(track.fmtValue(remaining))} to go</span>
        </div>
        <div class="ms-bar"><div class="ms-bar-fill" style="width:${pct}%"></div></div>
      </div>` : `
      <div class="ms-progress-box">
        <div class="small" style="text-align:center;font-weight:600">Top milestone unlocked!</div>
      </div>`}
      <div class="ms-actions">
        <button type="button" class="btn ms-cta" id="ms-dismiss">Keep reading!</button>
      </div>
      ${(!isReplay && !isPreview) ? `
      <div class="ms-foot">
        <button type="button" class="text-btn small muted" id="ms-mute">Mute milestone popups</button>
      </div>` : ''}
    </div>`;

  document.body.appendChild(overlay);
  const stopConfetti = launchConfetti(overlay.querySelector('.ms-confetti'), tier);

  const close = () => {
    stopConfetti();
    window.removeEventListener('keydown', onKey);
    overlay.remove();
    if (prevFocus?.isConnected) prevFocus.focus();
  };
  const onKey = (e) => {
    if (e.key === 'Tab') { trapFocus(overlay, e); return; }
    if (e.key === 'Escape') close();
  };
  window.addEventListener('keydown', onKey);

  overlay.addEventListener('click', (e) => {
    if (e.target === overlay || e.target.classList.contains('ms-confetti')) close();
  });
  overlay.querySelector('#ms-dismiss')?.addEventListener('click', close);
  overlay.querySelector('#ms-mute')?.addEventListener('click', async () => {
    close();
    try {
      await api('/account/prefs', { method: 'PUT', body: { milestones_muted: true } });
      toast('Milestone popups muted (re-enable anytime from 🏆 Milestones on Hearth)');
    } catch {}
  });
  overlay.querySelector('#ms-dismiss')?.focus();
}

// Evaluate current stats against seen watermarks and celebrate at most ONE
// newly-reached milestone (prioritizing streak > books > words).
let checkInFlight = false;
export async function checkAndCelebrateMilestones(stats, prefsArg = null) {
  if (!stats || checkInFlight) return;
  if (document.getElementById('milestone-overlay')) return;
  checkInFlight = true;
  try {
    const prefs = prefsArg || await api('/account/prefs').catch(() => ({}));
    if (prefs?.milestones_muted) return;

    const remoteSeen = (prefs?.milestones_seen && typeof prefs.milestones_seen === 'object')
      ? prefs.milestones_seen
      : null;
    const localSeen = readLocalSeen();
    const isFirstInit = !remoteSeen && !Object.keys(localSeen).length;

    const merged = {
      streak: Math.max(Number(remoteSeen?.streak || 0), Number(localSeen.streak || 0)),
      books:  Math.max(Number(remoteSeen?.books  || 0), Number(localSeen.books  || 0)),
      words:  Math.max(Number(remoteSeen?.words  || 0), Number(localSeen.words  || 0)),
    };

    const streakVal = MILESTONE_TRACKS.streak.valueOf(stats);
    const booksVal  = MILESTONE_TRACKS.books.valueOf(stats);
    const wordsVal  = MILESTONE_TRACKS.words.valueOf(stats);

    const streakHit = highestReached(MILESTONE_TRACKS.streak.thresholds, streakVal);
    const booksHit  = highestReached(MILESTONE_TRACKS.books.thresholds, booksVal);
    const wordsHit  = highestReached(MILESTONE_TRACKS.words.thresholds, wordsVal);

    // On first initialization, silently seed books & words watermarks so
    // existing imported libraries don't trigger a surprise popup; still
    // celebrate an active streak milestone if the user is on a hot streak!
    if (isFirstInit) {
      merged.books = booksHit;
      merged.words = wordsHit;
    }

    let winner = null;
    if (streakHit > merged.streak) {
      winner = { track: 'streak', threshold: streakHit, currentValue: streakVal };
    } else if (booksHit > merged.books) {
      winner = { track: 'books', threshold: booksHit, currentValue: booksVal };
    } else if (wordsHit > merged.words) {
      winner = { track: 'words', threshold: wordsHit, currentValue: wordsVal };
    }

    const updatedSeen = {
      streak: Math.max(merged.streak, streakHit),
      books:  Math.max(merged.books,  booksHit),
      words:  Math.max(merged.words,  wordsHit),
    };
    const changed = isFirstInit
      || updatedSeen.streak !== Number(remoteSeen?.streak || 0)
      || updatedSeen.books  !== Number(remoteSeen?.books  || 0)
      || updatedSeen.words  !== Number(remoteSeen?.words  || 0);

    if (changed) {
      writeLocalSeen(updatedSeen);
      api('/account/prefs', { method: 'PUT', body: { milestones_seen: updatedSeen } }).catch(() => {});
    }

    if (winner) {
      showMilestoneCelebration(winner.track, winner.threshold, { currentValue: winner.currentValue });
    }
  } finally {
    checkInFlight = false;
  }
}

// Milestones & Streaks showcase modal (opened from Hearth's streak / 🏆 button).
export function openMilestonesModal(stats, prefs = {}) {
  let muted = !!prefs?.milestones_muted;

  const renderTrack = (track) => {
    const cur = track.valueOf(stats);
    const best = track.bestOf(stats);
    const next = nextThreshold(track.thresholds, cur);
    const prev = highestReached(track.thresholds, cur);
    const pct = next ? Math.max(0, Math.min(100, Math.round((cur / next) * 100))) : 100;
    const unlockedCount = track.thresholds.filter((t) => best >= t).length;
    return `
      <div class="ms-track-card">
        <div class="ms-track-head">
          <div>
            <strong>${esc(track.label)}</strong>
            <div class="muted small">${esc(track.fmtValue(cur))}${best > cur ? ` · best ${esc(track.fmtValue(best))}` : ''}</div>
          </div>
          <span class="pill">${unlockedCount} / ${track.thresholds.length} unlocked</span>
        </div>
        ${next ? `
        <div class="ms-bar" style="margin:8px 0 4px"><div class="ms-bar-fill" style="width:${pct}%"></div></div>
        <div class="muted small">Next: <strong>${esc(track.fmtValue(next))}</strong> (${esc(track.fmtValue(next - cur))} to go)</div>`
        : '<div class="muted small" style="margin-top:6px">All milestones unlocked!</div>'}
        <div class="ms-chips">
          ${track.thresholds.map((t) => {
            const unlocked = best >= t;
            const tier = track.tierOf(t);
            const isCurrent = t === prev && cur >= t;
            return `<button type="button" class="ms-chip ms-chip-${tier}${unlocked ? ' is-unlocked' : ' is-locked'}${isCurrent ? ' is-current' : ''}"
              data-replay-track="${track.key}" data-replay-val="${t}" data-unlocked="${unlocked ? '1' : '0'}"
              title="${unlocked ? `Replay ${track.fmtValue(t)} celebration` : `Preview ${track.fmtValue(t)} celebration (reach ${track.fmtValue(t)} to unlock)`}">
              ${esc(track.fmtShort(t))}
            </button>`;
          }).join('')}
        </div>
      </div>`;
  };

  openModal(`
    <h2 style="margin:0 0 4px">🏆 Reading Milestones</h2>
    <p class="muted small" style="margin:0 0 14px">Celebrate your streaks, shelf count, and word totals as you climb. Click any badge to replay or preview its celebration.</p>
    <div class="ms-track-list">
      ${renderTrack(MILESTONE_TRACKS.streak)}
      ${renderTrack(MILESTONE_TRACKS.books)}
      ${renderTrack(MILESTONE_TRACKS.words)}
    </div>
    <div style="display:flex;align-items:center;justify-content:space-between;gap:10px;margin-top:14px;flex-wrap:wrap">
      <label class="wrapped-chk small">
        <input type="checkbox" id="ms-modal-mute"${muted ? ' checked' : ''}> Mute automatic celebration popups
      </label>
      <button type="button" class="btn ghost" id="ms-modal-close">Done</button>
    </div>`);

  document.querySelectorAll('[data-replay-track]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const tk = btn.dataset.replayTrack;
      const val = Number(btn.dataset.replayVal);
      const unlocked = btn.dataset.unlocked === '1';
      const track = MILESTONE_TRACKS[tk];
      closeModal();
      showMilestoneCelebration(tk, val, {
        currentValue: track.valueOf(stats),
        isReplay: unlocked,
        isPreview: !unlocked,
      });
    });
  });
  document.getElementById('ms-modal-mute')?.addEventListener('change', async (e) => {
    muted = e.target.checked;
    prefs.milestones_muted = muted;
    try {
      await api('/account/prefs', { method: 'PUT', body: { milestones_muted: muted } });
      toast(muted ? 'Milestone popups muted' : 'Milestone popups enabled');
    } catch (err) { toast(err.message); }
  });
  document.getElementById('ms-modal-close')?.addEventListener('click', closeModal);
}
