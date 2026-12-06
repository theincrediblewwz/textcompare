import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { startService } from '../server/service.mjs';

test('the workspace, active comparison and distinct document positions survive a change of port', async (t) => {
  const dataDirectory = await mkdtemp(join(tmpdir(), 'textcompare-progress-'));
  let service = await startService({ dataDirectory, port: 0 });
  const stop = async () => { service.server.close(); await once(service.server, 'close'); };
  t.after(async () => { await stop(); await rm(dataDirectory, { recursive: true, force: true }); });
  const request = (key, payload) => fetch(new URL(`/api/reading-progress/${key}`, service.url), payload === undefined ? {} : {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload),
  });
  const read = async (key) => (await request(key)).json();
  const save = async (key, value) => assert.equal((await request(key, value)).status, 200);
  const id = randomUUID();
  const pair = { id: randomUUID(), older: { name: '原文.md', text: '# A\r\n' },
    newer: { name: '改稿.md', text: '# B\n' + '新稿。'.repeat(12000) }, promoted: false, savedVersion: null };
  const workspace = { hash: '#report', historyHash: `#history/${id}/2`, comparison: {
    id: pair.id, rows: 800, comparePosition: { top: 80, scroll: 3200 }, reportMode: 'source',
    reportPosition: { preview: 550, source: 1800 },
  } };
  const version1 = { mode: 'split', positions: { source: { line: 14, offset: -3, head: 15, anchor: 15 },
    preview: { line: 45, offset: -10 } }, jumps: {}, folds: [] };
  const version2 = { mode: 'map', positions: { rich: { line: 53, offset: 8 }, map: { details: true,
    frame: { line: 49, x: 60, y: -50, zoom: 1.2 }, collapsed: [31], offsets: [], selected: 49 } }, jumps: {}, folds: [0] };
  assert.equal(await read('workspace'), null);
  await Promise.all([save('workspace', workspace), save('comparison', pair), save(`series-${id}-1`, version1),
    save(`series-${id}-2`, version2)]);
  assert.equal((await request('workspace', { ...workspace, hash: 'https://example.com/#report' })).status, 400);
  assert.equal((await request('comparison', { ...pair, newer: { ...pair.newer, text: '\0' } })).status, 400);
  assert.equal((await request('invalid-key', {})).status, 404);
  const previousPort = new URL(service.url).port;
  await stop();
  service = await startService({ dataDirectory, port: 0 });
  assert.notEqual(new URL(service.url).port, previousPort);
  assert.deepEqual(await read('workspace'), workspace);
  assert.deepEqual(await read('comparison'), pair);
  assert.deepEqual(await read(`series-${id}-1`), version1);
  assert.deepEqual(await read(`series-${id}-2`), version2);
  const next = { ...workspace, hash: '#compare' };
  await save('workspace', next);
  assert.deepEqual(await read('workspace'), next);
  assert.equal((await readdir(join(dataDirectory, 'reading-progress'))).length, 4);
  assert.equal(JSON.parse(await readFile(join(dataDirectory, 'reading-progress', 'comparison.json'), 'utf8')).newer.text, pair.newer.text);
});
