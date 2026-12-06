import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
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
  assert.equal((await request(`${endpoint}/${updated.backups[0].id}`)).text, state.current.text);
  assert.equal((await request(root))[0].key, key);

  const otherKey = `lumen-${randomUUID()}`;
  await request(`${root}/${otherKey}`, { revision: null, document: documentAt(1) });
  assert.equal((await request(root)).length, 1);
  assert.equal((await request(endpoint)).current.text, alternate.text);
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
