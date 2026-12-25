// Shared modal dialog shell (#modal / #modal-card) with keyboard focus
// trapping, focus restoration across modal-to-modal transitions, and deferred
// background-view rerendering on close.
import { $ } from './ui.js';
import { rerender } from './router.js';

export const FOCUSABLE = 'button, [href], input, select, textarea, summary, [tabindex]:not([tabindex="-1"])';

export function trapFocus(container, e) {
  if (e.key !== 'Tab' || !container) return;
  const items = [...container.querySelectorAll(FOCUSABLE)]
    .filter((el) => !el.disabled && el.offsetParent !== null);
  if (!items.length) return;
  const first = items[0];
  const last = items[items.length - 1];
  const outside = !container.contains(document.activeElement);
  if (e.shiftKey && (document.activeElement === first || outside)) {
    e.preventDefault();
    last.focus();
  } else if (!e.shiftKey && (document.activeElement === last || outside)) {
    e.preventDefault();
    first.focus();
  }
}

let lastFocus = null;
let viewDirty = false;

export function getLastFocus() {
  return lastFocus;
}

export function setLastFocus(el) {
  lastFocus = el instanceof HTMLElement ? el : null;
}

export function openModal(html, cls) {
  const modal = $('#modal');
  // Preserve the page trigger when transitioning from one modal straight into
  // another (e.g. cover picker, member modal → book log) so closeModal returns
  // focus to the underlying page instead of a destroyed button.
  if (modal.classList.contains('hidden')) {
    lastFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  }
  const card = $('#modal-card');
  card.className = 'modal-card' + (cls ? ` ${cls}` : '');
  card.innerHTML = html;
  // Explicit close affordance in the top corner — on phones the card fills
  // the screen and the tappable backdrop isn't discoverable. Last in the DOM
  // so keyboard focus still lands on the modal's first real control.
  const x = document.createElement('button');
  x.className = 'modal-x';
  x.type = 'button';
  x.setAttribute('aria-label', 'Close');
  x.textContent = '✕';
  x.addEventListener('click', closeModal);
  card.append(x);
  const title = card.querySelector('h1, h2, h3');
  if (title) {
    title.id ||= 'modal-title';
    modal.setAttribute('aria-labelledby', title.id);
  } else {
    modal.removeAttribute('aria-labelledby');
  }
  modal.classList.remove('hidden');
  // Keyboard users land on the first control; the card itself is the fallback.
  (card.querySelector(FOCUSABLE) || card).focus();
}

// Quick actions refresh the modal in place and defer the page behind to the
// close: markViewDirty() records that the view went stale, and closeModal
// turns that into exactly one rerender. With no modal open there is no later
// close to flush it, so it renders immediately.
export function markViewDirty() {
  if ($('#modal').classList.contains('hidden')) rerender();
  else viewDirty = true;
}

export function closeModal({ skipRerender = false } = {}) {
  const modal = $('#modal');
  const wasOpen = !modal.classList.contains('hidden');
  modal.classList.add('hidden');
  modal.removeAttribute('aria-labelledby');
  $('#modal-card').innerHTML = '';
  if (wasOpen && lastFocus?.isConnected) lastFocus.focus();
  lastFocus = null;
  if (viewDirty) {
    viewDirty = false;
    if (!skipRerender) rerender();
  }
}

$('#modal').addEventListener('click', (e) => { if (e.target.id === 'modal') closeModal(); });
// Nav links inside a modal (author, series, member deep links) must not
// linger over the view they navigate to: close without rerendering the OLD
// view, since the anchor's hash navigation renders the destination route.
$('#modal-card').addEventListener('click', (e) => {
  if (!$('#modal').classList.contains('hidden') && e.target.closest('a[href^="#"]')) {
    closeModal({ skipRerender: true });
  }
});
// While the dialog is open, Tab cycles inside it — focus must not escape to
// the (hidden-from-interaction but still focusable) page behind the overlay.
$('#modal').addEventListener('keydown', (e) => trapFocus($('#modal-card'), e));
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && !$('#modal').classList.contains('hidden')) closeModal();
});
