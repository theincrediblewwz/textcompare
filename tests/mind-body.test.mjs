import assert from 'node:assert/strict';
import test from 'node:test';
import { createMindBody } from '../client/mind-body.mjs';

test('a visible formula is rendered with its plan and corrected without a width scan', async t => {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'document');
  t.after(() => {
    if (original) Object.defineProperty(globalThis, 'document', original);
    else Reflect.deleteProperty(globalThis, 'document');
  });
  const node = () => ({ style: {}, append() {}, setAttribute() {}, remove() {} });
  globalThis.document = { createElement: node };
  const parts = [];
  const element = { ...node(), insertBefore(part) { parts.push(part); } };
  const calls = [];
  const body = createMindBody(element, {}, {
    firstHeight: 309, observe() {}, unobserve() {}, changed() {},
    request: async (part, plan) => {
      calls.push([part, plan]);
      return part === 'layout' ? { planId: 42, heights: [100, 100, 100] } : { html: 'formula' };
    },
  });
  await body.next(0, 300, 150)(() => true);
  assert.deepEqual(calls, [['layout', undefined], [1, 42]]);
  await body.next(0, 300, 50)(() => true);
  const [middle, first] = parts;
  assert.equal(middle.style.top, '100px');
  middle.offsetHeight = 100;
  first.offsetHeight = 154;
  assert.equal(body.measureHeight(150), 54);
  assert.equal(middle.style.top, '154px');
  assert.equal(body.height(), 363);
  first.offsetHeight = 0; // Hidden when switching modes.
  assert.equal(body.measureHeight(204), 0);
  assert.equal(middle.style.top, '154px');
  body.destroy();
});

test('a card removed during layout cannot schedule a stale formula render', async () => {
  const calls = [];
  const body = createMindBody({ style: {}, remove() {} }, {}, {
    firstHeight: 109,
    request: async part => {
      calls.push(part);
      return { planId: 1, heights: [100] };
    },
  });
  const pending = body.next(0, 100, 50)(() => true);
  body.destroy();
  await pending;
  assert.deepEqual(calls, ['layout']);
});
