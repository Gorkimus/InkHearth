// Shared touch drag-and-drop helper for mobile browsers (iOS Safari & Android
// Chrome), where HTML5 draggable is unsupported or fights with scrolling and
// native image long-press menus.
//
// Supports two pickup modes on the same container:
//   - immediateSelector: e.g. a dedicated grip handle (touch-action: none)
//     starts dragging right away on touchstart.
//   - itemSelector + holdMs: short tap still clicks, swipe still scrolls, and
//     holding still for ~220ms picks the item up with a floating ghost, haptic
//     nudge, and smooth edge auto-scroll.

const EDGE_ZONE = 72;
const MAX_SCROLL = 14;
const MOVE_CANCEL_PX = 10;

export function bindTouchDrag(container, {
  itemSelector,
  immediateSelector = null,
  ignoreSelector = 'button, a, input, select, textarea',
  holdMs = 220,
  onStart,
  onMove,
  onEnd,
}) {
  let active = false;
  let item = null;
  let ghost = null;
  let holdTimer = null;
  let rafId = null;
  let startX = 0;
  let startY = 0;
  let lastX = 0;
  let lastY = 0;
  let offX = 0;
  let offY = 0;
  let suppressClickUntil = 0;

  const clearHold = () => {
    if (holdTimer) { clearTimeout(holdTimer); holdTimer = null; }
  };

  const stopAutoScroll = () => {
    if (rafId) { cancelAnimationFrame(rafId); rafId = null; }
  };

  const makeGhost = (el, x, y) => {
    const r = el.getBoundingClientRect();
    offX = x - r.left;
    offY = y - r.top;
    const g = el.cloneNode(true);
    g.classList.add('touch-drag-ghost');
    g.style.width = `${r.width}px`;
    g.style.height = `${r.height}px`;
    g.style.left = `${r.left}px`;
    g.style.top = `${r.top}px`;
    document.body.appendChild(g);
    return g;
  };

  const positionGhost = (x, y) => {
    if (!ghost) return;
    ghost.style.left = `${x - offX}px`;
    ghost.style.top = `${y - offY}px`;
  };

  const tickAutoScroll = () => {
    if (!active) { rafId = null; return; }
    if (!item?.isConnected || !container.isConnected) { finish(true); return; }
    const vh = window.innerHeight;
    let dy = 0;
    if (lastY < EDGE_ZONE) {
      dy = -Math.max(3, Math.round(((EDGE_ZONE - lastY) / EDGE_ZONE) * MAX_SCROLL));
    } else if (lastY > vh - EDGE_ZONE) {
      dy = Math.max(3, Math.round(((lastY - (vh - EDGE_ZONE)) / EDGE_ZONE) * MAX_SCROLL));
    }
    if (dy !== 0) {
      const before = window.scrollY;
      window.scrollBy(0, dy);
      if (window.scrollY !== before) onMove?.(item, lastX, lastY);
    }
    rafId = requestAnimationFrame(tickAutoScroll);
  };

  const cancelOnNav = () => finish(true);

  const activate = (el, x, y) => {
    if (active || !el?.isConnected || !container.isConnected) return;
    active = true;
    item = el;
    lastX = x;
    lastY = y;
    navigator.vibrate?.(15);
    ghost = makeGhost(el, x, y);
    el.classList.add('dragging');
    window.addEventListener('hashchange', cancelOnNav);
    window.addEventListener('pagehide', cancelOnNav);
    onStart?.(el, x, y);
    rafId = requestAnimationFrame(tickAutoScroll);
  };

  const finish = (cancelled) => {
    clearHold();
    stopAutoScroll();
    window.removeEventListener('hashchange', cancelOnNav);
    window.removeEventListener('pagehide', cancelOnNav);
    if (!active) { item = null; return; }
    const droppedEl = item;
    active = false;
    item = null;
    if (ghost) { ghost.remove(); ghost = null; }
    droppedEl?.classList.remove('dragging');
    // Swallow the synthetic click mobile browsers fire right after touchend.
    suppressClickUntil = Date.now() + 350;
    onEnd?.(droppedEl, lastX, lastY, cancelled);
  };

  container.addEventListener('touchstart', (e) => {
    if (e.touches.length !== 1) { finish(true); return; }
    if (ignoreSelector && e.target.closest(ignoreSelector)) return;
    const el = e.target.closest(itemSelector);
    if (!el || !container.contains(el)) return;
    const t = e.touches[0];
    startX = lastX = t.clientX;
    startY = lastY = t.clientY;
    item = el;
    if (immediateSelector && e.target.closest(immediateSelector)) {
      e.preventDefault();
      activate(el, t.clientX, t.clientY);
      return;
    }
    clearHold();
    holdTimer = setTimeout(() => {
      holdTimer = null;
      if (item === el && el.isConnected && container.isConnected) activate(el, lastX, lastY);
    }, holdMs);
  }, { passive: false });

  container.addEventListener('touchmove', (e) => {
    if (!item || e.touches.length !== 1) return;
    const t = e.touches[0];
    lastX = t.clientX;
    lastY = t.clientY;
    if (!active) {
      if (Math.hypot(t.clientX - startX, t.clientY - startY) > MOVE_CANCEL_PX) {
        clearHold();
        item = null;
      }
      return;
    }
    e.preventDefault();
    positionGhost(t.clientX, t.clientY);
    onMove?.(item, t.clientX, t.clientY);
  }, { passive: false });

  container.addEventListener('touchend', () => finish(false));
  container.addEventListener('touchcancel', () => finish(true));

  // Block native long-press image/link context menu on draggable items on touch.
  container.addEventListener('contextmenu', (e) => {
    if (active || (e.target.closest(itemSelector) && matchMedia('(hover: none)').matches)) {
      e.preventDefault();
    }
  });

  // Prevent the post-drag tap from opening a book modal.
  container.addEventListener('click', (e) => {
    if (Date.now() < suppressClickUntil) {
      e.preventDefault();
      e.stopPropagation();
    }
  }, true);
}
