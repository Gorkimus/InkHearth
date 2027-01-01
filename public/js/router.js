// Hash router. View modules call registerRoute(hash, fn) at import time, so
// app.js only needs their side effects — no router→views import cycle.
// Prefix routes (key ending in '/') pass the raw hash through — e.g. '#invite/<token>'.

import { $, esc } from './ui.js';

export const view = $('#view');

const routes = {};
export function registerRoute(hash, fn) { routes[hash] = fn; }

function resolve(hash) {
  if (routes[hash]) return routes[hash];
  for (const key of Object.keys(routes)) {
    if (key.endsWith('/') && hash.startsWith(key)) return routes[key];
  }
  return null;
}

let navSeq = 0;
export const currentNavSeq = () => navSeq;

export async function rerender() {
  const seq = ++navSeq;
  // Keep the active link highlighted AND visible — on phones the strip scrolls,
  // so navigating to a far-right page centers that link in the strip.
  const baseHash = (location.hash || '#dashboard').split('/')[0];
  const active = [...document.querySelectorAll('header nav a')]
    .find((a) => a.getAttribute('href') === baseHash);
  document.querySelectorAll('header nav a').forEach((a) => {
    const isCurrent = a === active;
    a.classList.toggle('active', isCurrent);
    if (isCurrent) a.setAttribute('aria-current', 'page');
    else a.removeAttribute('aria-current');
  });
  active?.scrollIntoView({ inline: 'center', block: 'nearest', behavior: 'smooth' });
  const fn = resolve(location.hash) || routes['#dashboard'];
  view.innerHTML = '<div class="loading">Loading…</div>';
  try {
    await fn();
  } catch (err) {
    if (seq === navSeq) view.innerHTML = `<div class="empty">Something broke: ${esc(err.message)}</div>`;
  }
  if (seq !== navSeq) return;
  // Every rendered view gets one announcement — the bell listens for it to
  // refresh its unread badge (a custom event keeps the router decoupled).
  document.dispatchEvent(new CustomEvent('inkhearth:view'));
}

export function startRouter() {
  window.addEventListener('hashchange', rerender);
  rerender();
}
