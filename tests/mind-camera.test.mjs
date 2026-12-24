import assert from 'node:assert/strict';
import test from 'node:test';
import { createMindCamera } from '../client/mind-camera.mjs';

function harness(t) {
  const browser = Object.assign(new EventTarget(), { matchMedia: () => ({ matches: true }) });
  const replacements = {
    window: browser,
    requestAnimationFrame: () => 1,
    cancelAnimationFrame: () => {},
    ResizeObserver: class { observe() {} disconnect() {} },
  };
  const originals = new Map();
  let camera;
  t.after(() => {
    try { camera?.destroy(); }
    finally {
      for (const [key, descriptor] of originals) {
        if (descriptor) Object.defineProperty(globalThis, key, descriptor);
        else Reflect.deleteProperty(globalThis, key);
      }
    }
  });
  for (const [key, value] of Object.entries(replacements)) {
    originals.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { value, configurable: true });
  }
  let reading = true;
  const classes = new Set();
  const board = Object.assign(new EventTarget(), {
    clientWidth: 600, clientHeight: 400,
    getBoundingClientRect: () => ({ left: 10, top: 20 }),
    closest: (selector) => selector === '.mind-node-body' ? board : null,
    setPointerCapture() {},
    classList: { add: (name) => classes.add(name), remove: (name) => classes.delete(name) },
  });
  camera = createMindCamera(board, {
    isReading: () => reading, paint() {}, onNodeDrag() { assert.fail('A reading gesture moved a node'); },
  });

  function emit(type, fields, target = board) {
    const event = Object.assign(new Event(type, { cancelable: true }), fields);
    target.dispatchEvent(event);
    return event;
  }

  return {
    board, camera, classes, emit, normalMode: () => { reading = false; },
    wheel: (deltaY, options = {}) => emit('wheel', { clientX: 160, clientY: 140, deltaMode: 0, deltaX: 0, deltaY, ...options }),
    pointer: (type, options = {}) => emit(type,
      { clientX: 160, clientY: 140, pointerType: 'mouse', pointerId: 1, button: 0, ...options },
      type === 'pointerup' ? browser : board),
  };
}

test('resizing, hiding and reopening a map preserve the document point at the viewport centre', t => {
  const { camera, board } = harness(t);
  camera.resizeView();
  camera.set({ x: -75, y: 12, zoom: 1.25 });
  board.clientWidth = 0;
  board.clientHeight = 0;
  camera.resizeView();
  assert.deepEqual(camera.view(), { x: -75, y: 12, zoom: 1.25 });
  board.clientWidth = 400;
  board.clientHeight = 520;
  camera.resizeView();
  camera.resizeView();
  assert.deepEqual(camera.view(), { x: -175, y: 72, zoom: 1.25 });
});

test('adjusting a formula above the viewport keeps an ongoing pan anchored', t => {
  const { camera, pointer } = harness(t);
  camera.set({ x: 5, y: 10, zoom: 1.5 });
  pointer('pointerdown');
  pointer('pointermove', { clientY: 180 });
  camera.shiftContent(20);
  assert.equal(camera.view().y, 20);
  pointer('pointermove', { clientY: 190 });
  assert.deepEqual(camera.view(), { x: 5, y: 30, zoom: 1.5 });
  pointer('pointerup');
});

test('adjusting content during magnification preserves its anchor at the next scale', t => {
  const { camera, emit } = harness(t);
  emit('gesturestart', {});
  emit('gesturechange', { scale: 1.5 });
  camera.shiftContent(24);
  assert.equal(camera.view().y, -136);
  emit('gesturechange', { scale: 2 });
  assert.equal(camera.view().y, -248);
  emit('gestureend', {});
});

test('vertical trackpad input zooms over reading text, while sideways scrolling still pans', (t) => {
  const { camera, wheel, normalMode } = harness(t);
  assert.ok(wheel(-80).defaultPrevented);
  const expanded = camera.view();
  assert.ok(expanded.zoom > 1);
  assert.ok(Math.abs(expanded.x + 150 * expanded.zoom - 150) < 0.0001);
  assert.ok(Math.abs(expanded.y + 120 * expanded.zoom - 120) < 0.0001);

  wheel(80);
  assert.ok(Math.abs(camera.view().zoom - 1) < 0.0001);
  const beforePan = camera.view();
  wheel(3, { deltaX: 24 });
  assert.deepEqual(camera.view(), { ...beforePan, x: beforePan.x - 24, y: beforePan.y - 3 });

  normalMode();
  const beforeBodyScroll = camera.view();
  wheel(34);
  assert.deepEqual(camera.view(), { ...beforeBodyScroll, y: beforeBodyScroll.y - 34 });
});

test('trackpad pinching takes over a pending reading drag and the next drag still pans', (t) => {
  const { camera, pointer, wheel, classes } = harness(t);
  pointer('pointerdown');
  pointer('pointermove', { clientX: 180 });
  assert.ok(classes.has('is-dragging'));

  wheel(-22, { ctrlKey: true });
  const zoomed = camera.view();
  assert.ok(zoomed.zoom > 1);
  assert.ok(!classes.has('is-dragging'));
  pointer('pointermove', { clientX: 190 });
  pointer('pointerup');
  assert.equal(camera.view(), zoomed);

  pointer('pointerdown');
  pointer('pointermove', { clientX: 190, clientY: 156 });
  pointer('pointerup');
  assert.deepEqual(camera.view(), { ...zoomed, x: zoomed.x + 30, y: zoomed.y + 16 });
  assert.ok(!classes.has('is-dragging'));
});

test('a browser magnification gesture takes over from a pointer press and can use the canvas center', (t) => {
  const { camera, pointer, emit } = harness(t);
  pointer('pointerdown');
  assert.ok(emit('gesturestart', {}).defaultPrevented);
  assert.ok(emit('gesturechange', { scale: 1.5 }).defaultPrevented);
  assert.deepEqual(camera.view(), { zoom: 1.5, x: -150, y: -100 });
  emit('gestureend', {});
  pointer('pointerup');
  assert.equal(camera.moving(), false);
});
