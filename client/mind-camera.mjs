import { interpolateViewport, zoomAtPoint } from '../shared/lumen-camera.mjs';

export function createMindCamera(board, { paint, onNodeDrag, isReading, onResize }) {
  let view = { x: 0, y: 0, zoom: 1 };
  let frame;
  let animation;
  let drag;
  let gesture;
  let wheelIdle;
  let suppressClick = false;
  let spaceDown = false;
  const pointers = new Map();
  const listeners = new AbortController();
  const signal = listeners.signal;
  const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
  const size = () => ({ width: board.clientWidth, height: board.clientHeight });
  const center = () => ({ x: board.clientWidth / 2, y: board.clientHeight / 2 });

  function invalidate() {
    if (frame !== undefined) return;
    frame = requestAnimationFrame((now) => {
      frame = undefined;
      const bounds = size();
      if (bounds.width && bounds.height) paint(view, bounds, now);
    });
  }

  function set(next) {
    view = next;
    invalidate();
  }

  // New content measured above the reader must move the gesture origin too.
  // Otherwise the next pointermove would snap back to the original estimate.
  function shiftContent(deltaY) {
    if (!deltaY || animation !== undefined) return;
    const shift = point => ({ ...point, y: point.y - deltaY * point.zoom });
    if (drag) drag.view = shift(drag.view);
    if (gesture) gesture.view = shift(gesture.view);
    set(shift(view));
  }

  function stop() {
    cancelAnimationFrame(animation);
    animation = undefined;
  }

  function travel(to) {
    stop();
    if (reduceMotion.matches) {
      set(to);
      return;
    }
    const from = view;
    const start = performance.now();
    const duration = 220 + Math.min(110, Math.abs(Math.log2(to.zoom / from.zoom)) * 70);
    function step(now) {
      const t = Math.min(1, (now - start) / duration);
      set(t === 1 ? to : interpolateViewport(from, to, t * t * t * (10 + t * (-15 + 6 * t))));
      animation = t < 1 ? requestAnimationFrame(step) : undefined;
    }
    animation = requestAnimationFrame(step);
  }

  function local(event) {
    if (!Number.isFinite(event.clientX) || !Number.isFinite(event.clientY)) return center();
    const box = board.getBoundingClientRect();
    return { x: event.clientX - box.left, y: event.clientY - box.top };
  }

  function zoom(factor, animate = true) {
    const next = zoomAtPoint(view, center(), view.zoom * factor);
    if (animate) travel(next);
    else set(next);
  }

  function scroll(event) {
    event.preventDefault();
    const overBody = event.target.closest('.mind-node-body');
    // A trackpad pinch arrives as Ctrl+wheel in Chromium. Ordinary vertical
    // scrolling also zooms the reading canvas, leaving pointer drags for panning.
    const pan = !event.ctrlKey && (event.shiftKey || Math.abs(event.deltaX) > Math.abs(event.deltaY)
      || (!isReading() && overBody));
    if (gesture || (drag && pan)) return;
    finishDrag(true);
    stop();
    clearTimeout(wheelIdle);
    wheelIdle = setTimeout(() => {
      wheelIdle = undefined;
      invalidate();
    }, 100);
    const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? board.clientHeight : 1;
    if (pan) {
      const sideways = event.deltaX || (event.shiftKey ? event.deltaY : 0);
      set({ ...view, x: view.x - sideways * unit, y: view.y - (event.shiftKey ? 0 : event.deltaY * unit) });
    } else {
      const factor = Math.exp(-event.deltaY * unit * (event.ctrlKey ? 0.008 : 0.0015));
      set(zoomAtPoint(view, local(event), view.zoom * factor));
    }
  }

  function pinchPoints() {
    const [a, b] = pointers.values();
    return { center: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 }, distance: Math.hypot(a.x - b.x, a.y - b.y) || 1 };
  }

  function pointerDown(event) {
    if (event.pointerType === 'touch') {
      pointers.set(event.pointerId, local(event));
      if (pointers.size === 2) {
        stop();
        for (const id of pointers.keys()) board.setPointerCapture(id);
        finishDrag(true);
        gesture = { ...pinchPoints(), view };
        return;
      }
    }
    const card = event.target.closest('.mind-card');
    if (drag || gesture || (event.button !== 0 && event.button !== 1) || event.ctrlKey) return;
    if (event.target.closest('.mind-branch-toggle, .mind-popup')) return;
    if (!isReading() && !spaceDown && event.button !== 1 && event.target.closest('.mind-node-body')) return;
    stop();
    suppressClick = false;
    const key = isReading() || event.button === 1 || spaceDown ? undefined : card?.dataset.key;
    drag = { id: event.pointerId, key, x: event.clientX, y: event.clientY, view, moved: false };
  }

  function pointerMove(event) {
    if (pointers.has(event.pointerId)) pointers.set(event.pointerId, local(event));
    if (gesture?.distance && pointers.size >= 2) {
      const next = pinchPoints();
      const zoomed = zoomAtPoint(gesture.view, gesture.center, gesture.view.zoom * next.distance / gesture.distance);
      set({ ...zoomed, x: zoomed.x + next.center.x - gesture.center.x, y: zoomed.y + next.center.y - gesture.center.y });
      return;
    }
    if (drag?.id !== event.pointerId) return;
    const x = event.clientX - drag.x;
    const y = event.clientY - drag.y;
    if (!drag.moved) {
      if (Math.hypot(x, y) < 5) return;
      drag.moved = true;
      board.setPointerCapture(event.pointerId);
      board.classList.add('is-dragging');
      if (drag.key !== undefined) onNodeDrag(drag.key, { x: 0, y: 0 }, 'start');
    }
    event.preventDefault();
    if (drag.key === undefined) set({ ...drag.view, x: drag.view.x + x, y: drag.view.y + y });
    else {
      onNodeDrag(drag.key, { x: x / drag.view.zoom, y: y / drag.view.zoom }, 'move');
      invalidate();
    }
  }

  function finishDrag(cancelled) {
    if (!drag) return;
    const previous = drag;
    drag = undefined;
    board.classList.remove('is-dragging');
    suppressClick ||= cancelled || previous.moved;
    if (!previous.moved) return;
    if (previous.key !== undefined) onNodeDrag(previous.key, { x: 0, y: 0 }, cancelled ? 'cancel' : 'end');
    invalidate();
  }

  function endPointer(event, cancelled = false) {
    pointers.delete(event.pointerId);
    if (gesture?.distance && pointers.size < 2) {
      gesture = undefined;
      suppressClick = true;
      invalidate();
    }
    if (drag?.id === event.pointerId) finishDrag(cancelled);
  }

  board.addEventListener('wheel', scroll, { passive: false, signal });
  board.addEventListener('pointerdown', pointerDown, { signal });
  board.addEventListener('pointermove', pointerMove, { signal });
  window.addEventListener('pointerup', endPointer, { signal });
  window.addEventListener('pointercancel', (event) => endPointer(event, true), { signal });
  board.addEventListener('lostpointercapture', (event) => endPointer(event, true), { signal });
  board.addEventListener('click', (event) => {
    if (!suppressClick) return;
    suppressClick = false;
    event.stopPropagation();
    event.preventDefault();
  }, { capture: true, signal });
  board.addEventListener('gesturestart', (event) => {
    event.preventDefault();
    if (gesture?.distance) return;
    finishDrag(true);
    stop();
    gesture = { center: local(event), view };
  }, { passive: false, signal });
  board.addEventListener('gesturechange', (event) => {
    event.preventDefault();
    if (gesture && !gesture.distance && Number.isFinite(event.scale) && event.scale > 0) {
      set(zoomAtPoint(gesture.view, gesture.center, gesture.view.zoom * event.scale));
    }
  }, { passive: false, signal });
  board.addEventListener('gestureend', (event) => {
    event.preventDefault();
    if (gesture?.distance) return;
    gesture = undefined;
    invalidate();
  }, { passive: false, signal });
  window.addEventListener('keydown', (event) => {
    if (event.code !== 'Space' || !board.contains(document.activeElement) || event.target.closest('button, input, textarea, select')) return;
    spaceDown = true;
    event.preventDefault();
  }, { signal });
  window.addEventListener('keyup', (event) => { if (event.code === 'Space') spaceDown = false; }, { signal });
  window.addEventListener('blur', () => {
    finishDrag(true);
    gesture = undefined;
    pointers.clear();
    spaceDown = false;
    invalidate();
  }, { signal });
  // A hidden tab temporarily has a zero-sized board. Keep its last real centre.
  let previousSize;
  function resizeView() {
    const next = size();
    if (!next.width || !next.height) return;
    if (previousSize && (previousSize.width !== next.width || previousSize.height !== next.height)) {
      stop();
      const dx = (next.width - previousSize.width) / 2;
      const dy = (next.height - previousSize.height) / 2;
      set({ ...view, x: view.x + dx, y: view.y + dy });
      onResize?.(dx, dy);
    }
    previousSize = next;
    invalidate();
  }
  const resize = new ResizeObserver(resizeView);
  resize.observe(board);

  return {
    size, view: () => view, reducedMotion: () => reduceMotion.matches, set, stop, travel, zoom, invalidate, resizeView, shiftContent,
    moving: () => Boolean(wheelIdle !== undefined || animation !== undefined || drag?.moved || gesture),
    destroy() {
      listeners.abort();
      resize.disconnect();
      stop();
      clearTimeout(wheelIdle);
      cancelAnimationFrame(frame);
    },
  };
}
