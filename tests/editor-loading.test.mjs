import assert from 'node:assert/strict';
import test from 'node:test';
import { readEditor, readEditorSeries } from '../client/editor-loading.mjs';

const path = '/api/editor-drafts/example';

function stall(t) {
  const deadlines = [];
  t.mock.method(AbortSignal, 'timeout', (ms) => {
    const controller = new AbortController();
    deadlines.push(ms);
    queueMicrotask(() => controller.abort(new DOMException('Stalled', 'TimeoutError')));
    return controller.signal;
  });
  const request = t.mock.method(globalThis, 'fetch', (_, { signal }) => new Promise((_, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
  }));
  return { deadlines, request };
}

test('a stalled editor read retries the same GET and returns the autosaved draft', async (t) => {
  const { deadlines, request } = stall(t);
  const draft = { current: { text: '最新稿' } };
  request.mock.mockImplementationOnce(async () => Response.json(draft), 1);
  assert.deepEqual(await readEditor(path, new AbortController().signal), draft);
  assert.deepEqual(deadlines, [4000, 8000]);
  for (const { arguments: [url, options] } of request.mock.calls) {
    assert.equal(url, path);
    assert.equal(options.method ?? 'GET', 'GET');
  }
});

test('persistent timeouts stop after one retry and never return a blank draft', async (t) => {
  const { request } = stall(t);
  await assert.rejects(readEditor(path, new AbortController().signal), /重试/);
  assert.equal(request.mock.callCount(), 2);
});

test('leaving the editor cancels a pending read without a retry', async (t) => {
  const { request } = stall(t);
  const opening = new AbortController();
  const read = readEditor(path, opening.signal);
  opening.abort();
  await assert.rejects(read, { name: 'AbortError' });
  assert.equal(request.mock.callCount(), 1);
});

test('a deleted version keeps its 404 so the editor can resolve the previous version', async (t) => {
  const request = t.mock.method(globalThis, 'fetch', async () => Response.json({ error: '已删除' }, { status: 404 }));
  await assert.rejects(readEditor(path, new AbortController().signal), { status: 404 });
  assert.equal(request.mock.callCount(), 1);
});

test('directory consent can outlast both network timeouts without exhausting editor reads', async (t) => {
  let elapsed = 0;
  t.mock.method(globalThis, 'setTimeout', (resolve, ms) => {
    elapsed += ms;
    queueMicrotask(resolve);
  });
  const series = { id: 'example', versions: [{ number: 18 }] };
  t.mock.method(globalThis, 'fetch', async (url) => {
    assert.equal(url, '/api/series/example?opening=1');
    return elapsed < 18000 ? Response.json({ waitingForDirectory: true }, { status: 202 }) : Response.json(series);
  });
  const notify = t.mock.fn();
  assert.deepEqual(await readEditorSeries(series.id, new AbortController().signal, notify), series);
  assert.equal(notify.mock.callCount(), 1);
});

test('navigating away during folder consent stops polling', async (t) => {
  const opening = new AbortController();
  const request = t.mock.method(globalThis, 'fetch', async () => Response.json({ waitingForDirectory: true }, { status: 202 }));
  await assert.rejects(readEditorSeries('example', opening.signal, () => opening.abort()), { name: 'AbortError' });
  assert.equal(request.mock.callCount(), 1);
});

test('permission denial preserves the server guidance and does not prompt in a loop', async (t) => {
  const request = t.mock.method(globalThis, 'fetch', async () => Response.json({ error: '访问被拒绝' }, { status: 403 }));
  await assert.rejects(readEditorSeries('example', new AbortController().signal, assert.fail), { status: 403, message: '访问被拒绝' });
  assert.equal(request.mock.callCount(), 1);
});
