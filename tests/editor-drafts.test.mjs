import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createDraftSaver } from '../client/editor-drafts.mjs';
import { startService } from '../server/service.mjs';

test('draft autosaves survive a new port, rotate five backups, and retain concurrent edits', async (t) => {
  const dataDirectory = await mkdtemp(join(tmpdir(), 'textcompare-editor-'));
  let service = await startService({ dataDirectory, port: 0 });
  const stop = () => new Promise((resolve, reject) => service.server.close((error) => error ? reject(error) : resolve()));
  t.after(async () => { await stop(); await rm(dataDirectory, { recursive: true, force: true }); });

  const key = `draft-${randomUUID()}`;
  const root = '/api/editor-drafts';
  const endpoint = `${root}/${key}`;
  async function request(path, payload) {
    const response = await fetch(new URL(path, service.url), payload === undefined ? undefined : {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload),
    });
    assert.equal(response.status, 200);
    return response.json();
  }
  const documentAt = (version) => ({ name: '论文试写', text: `# 试写\r\n\r\n正文 ${version}。\r\n` });
  let revision = null;
  for (let version = 0; version < 8; version++) {
    const next = await request(endpoint, { revision, document: documentAt(version) });
    assert.equal(next.conflict, false);
    revision = next.revision;
  }
  await stop();
  service = await startService({ dataDirectory, port: 0 });

  const previous = await request(endpoint);
  assert.equal(previous.current.text, documentAt(7).text);
  assert.equal(previous.current.name, '论文试写');
  assert.equal(previous.backups.length, 5);
  assert.equal((await request(`${endpoint}/${previous.backups.at(-1).id}`)).text, documentAt(2).text);
  assert.equal((await readdir(join(dataDirectory, 'editor-drafts', key))).length, 7);

  const [one, two] = await Promise.all([8, 9].map((version) => request(endpoint, { revision, document: documentAt(version) })));
  assert.notEqual(one.conflict, two.conflict);
  const state = await request(endpoint);
  const alternate = await request(`${endpoint}/${state.backups[0].id}`);
  assert.equal(state.current.text, documentAt(one.conflict ? 9 : 8).text);
  assert.equal(alternate.text, documentAt(one.conflict ? 8 : 9).text);
  const restored = await request(endpoint, { revision: state.revision, document: alternate });
  const updated = await request(endpoint);
  assert.equal(restored.conflict, false);
  assert.equal(updated.current.text, alternate.text);
  assert.equal(restored.at, updated.current.at);
  const duplicate = await request(endpoint, { revision: restored.revision, document: alternate });
  assert.equal(duplicate.at, restored.at);
  assert.equal((await request(`${endpoint}/${updated.backups[0].id}`)).text, state.current.text);
  assert.equal((await request(root))[0].key, key);

  const otherKey = `lumen-${randomUUID()}`;
  await request(`${root}/${otherKey}`, { revision: null, document: documentAt(1) });
  assert.equal((await request(root)).length, 1);
  assert.equal((await request(endpoint)).current.text, alternate.text);
});

test('the draft light reports the stored timestamp, stays pending across writes and allows retry', async (t) => {
  const statuses = [];
  const initial = { name: '论文.md', text: 'A' };
  const draft = { ...initial };
  const saver = createDraftSaver({
    key: 'test', initial, revision: null,
    read: () => ({ ...draft }), onStatus: (...args) => statuses.push(args),
  });
  let finishFirst;
  const at = '2026-01-01T08:11:30.000Z';
  const ok = { json: async () => ({ revision: 'first', at, conflict: false }), ok: true };
  const request = t.mock.method(globalThis, 'fetch', async () => ok);
  request.mock.mockImplementationOnce(() => new Promise(resolve => { finishFirst = resolve; }));
  request.mock.mockImplementationOnce(async () => { throw new Error('写入失败'); }, 1);
  draft.text = 'B';
  saver.changed();
  const first = saver.flush();
  await Promise.resolve();
  draft.text = 'C';
  saver.changed();
  finishFirst(ok);
  assert.equal(await first, true);
  assert.equal(statuses.at(-1)[0], 'pending');
  assert.equal(await saver.flush(), false);
  assert.deepEqual(statuses.at(-1), ['error', '写入失败', at]);
  assert.equal(saver.pending(), true);
  assert.equal(await saver.flush(), true);
  assert.deepEqual(statuses.at(-1), ['saved', '', at]);
  assert.equal(saver.pending(), false);
});

test('the exact last editor version is saved across a service restart', async (t) => {
  const dataDirectory = await mkdtemp(join(tmpdir(), 'textcompare-editor-location-'));
  let service = await startService({ dataDirectory, port: 0 });
  const stop = () => new Promise((resolve, reject) => service.server.close((error) => error ? reject(error) : resolve()));
  t.after(async () => { await stop(); await rm(dataDirectory, { recursive: true, force: true }); });

  const request = (path, payload) => fetch(new URL(path, service.url), payload === undefined ? undefined : {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload),
  });
  const endpoint = '/api/editor-location';
  assert.deepEqual(await (await request(endpoint)).json(), { hash: null });
  const id = randomUUID();
  const first = `#editor/${id}/2`;
  const last = `#editor/${id}/3`;
  assert.equal((await request(endpoint, { hash: first })).status, 200);
  assert.deepEqual(await (await request(endpoint, { hash: last })).json(), { hash: last });
  assert.equal((await request(endpoint, { hash: '#editor' })).status, 400);
  assert.equal((await request(endpoint, { hash: `https://example.com/${last}` })).status, 400);
  await stop();
  service = await startService({ dataDirectory, port: 0 });

  assert.deepEqual(await (await request(endpoint)).json(), { hash: last });
  const standalone = `#editor/draft/${randomUUID()}`;
  assert.deepEqual(await (await request(endpoint, { hash: standalone })).json(), { hash: standalone });
  assert.deepEqual(await (await request(endpoint)).json(), { hash: standalone });
});
