import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { compareDocuments, reportMarkdown } from '../shared/comparison.mjs';
import { createHistoryStore } from '../server/history.mjs';
import { commitSnapshot, compactVersionSources, readVersions } from '../server/library-files.mjs';

function doc(number) {
  return {
    name: '历次修订.md',
    text: ['# 有公式的论文 👩‍🔬', '', `第 ${number} 版：${'段落\n'.repeat(number % 4)}`, '$x^2$'].join('\r\n')
      + (number % 2 ? '' : '\r\n'),
  };
}

const archived = (number) => ({ ...doc(number), name: `历次修订-V${number}.md` });

async function makeStore(t) {
  const data = await mkdtemp(join(tmpdir(), 'textcompare-checkpoints-'));
  t.after(() => rm(data, { recursive: true, force: true }));
  return { data, store: createHistoryStore(data) };
}

async function checkpointNumbers(directory) {
  const names = new Set(await readdir(join(directory, 'Versions')));
  return (await readVersions(directory)).filter((version) => names.has(version.sourceFile)).map((version) => version.number);
}

test('five checkpoints rebalance while all 200 versions remain byte-for-byte readable', async (t) => {
  const { data, store } = await makeStore(t);
  const { id, directory } = await store.create({ first: doc(1) });
  for (let number = 2; number <= 200; number++) {
    const saved = await store.append(id, { baseVersion: number - 1, document: doc(number) });
    assert.equal(saved.storageWarning, undefined);
    if (number === 100) assert.deepEqual(await checkpointNumbers(directory), [20, 40, 60, 80, 100]);
  }
  assert.deepEqual(await checkpointNumbers(directory), [40, 80, 120, 160, 200]);
  assert.equal((await readdir(join(directory, 'Changes'))).length, 199);
  const reopened = createHistoryStore(data);
  assert.equal((await reopened.getSeries(id)).versions.length, 200);
  for (let number = 1; number <= 200; number++) assert.deepEqual(await reopened.source(id, number), archived(number));
  assert.deepEqual(await reopened.sources(id, 43), { older: archived(42), newer: archived(43) });
  assert.match((await reopened.reportDownload(id, 43)).markdown, /v42 → v43/);
});

test('Finder selects stored snapshots and keeps at most five byte-exact restored previews', async (t) => {
  const { data, store } = await makeStore(t);
  const { id, directory } = await store.create({ first: doc(1) });
  for (let number = 2; number <= 15; number++) {
    await store.append(id, { baseVersion: number - 1, document: doc(number) });
  }
  const checkpoints = [3, 6, 9, 12, 15];
  const select = (number) => {
    let selected;
    return store.revealVersion(id, number, async (path) => {
      selected = path;
      assert.equal(await readFile(path, 'utf8'), doc(number).text);
    }).then((file) => {
      assert.equal(file.path, selected);
      return file;
    });
  };
  const saved = await select(15);
  assert.equal(saved.temporary, false);
  assert.equal(saved.path, join(directory, 'Versions', archived(15).name));
  const previews = await Promise.all([1, 2, 4, 5, 7, 8].map(select));
  assert.ok(previews.every(({ temporary }) => temporary));
  assert.equal(await readFile(previews.at(-1).path, 'utf8'), doc(8).text);
  assert.equal((await readdir(join(data, '.finder-preview'))).length, 5);
  assert.deepEqual(await checkpointNumbers(directory), checkpoints);
  await store.setVersionDeleted(id, 8, true);
  await assert.rejects(select(8), { status: 404 });
});

test('legacy full files are removed only after the saved deltas can reconstruct them', async (t) => {
  const { data, store } = await makeStore(t);
  const { id, directory } = await store.create({ first: doc(1), title: '旧论文' });
  const createdAt = new Date().toISOString();
  for (let number = 2; number <= 6; number++) {
    const document = doc(number);
    const report = { ...compareDocuments(doc(number - 1), document).report, title: '旧论文', version: number, createdAt };
    await commitSnapshot(directory, {
      version: { number, fileName: document.name, title: `改稿 ${number}`, createdAt },
      source: document.text, report, markdown: reportMarkdown(report),
    });
  }
  const patch = join(directory, '.textcompare', 'versions', 'v000002', 'delta.json.gz');
  await writeFile(patch, 'corrupted fixture');
  const versions = await readVersions(directory);
  await assert.rejects(compactVersionSources(directory, versions));
  assert.deepEqual(await checkpointNumbers(directory), [1, 2, 3, 4, 5, 6]);
  await rm(patch);

  const reopened = createHistoryStore(data);
  await reopened.compactLibrary();
  assert.deepEqual(await checkpointNumbers(directory), [2, 3, 4, 5, 6]);
  assert.deepEqual(await reopened.source(id, 1), archived(1));
  const beforeReport = await readFile(join(directory, 'Changes', 'v1-to-v2.md'), 'utf8');
  assert.equal(await reopened.markdown(id, 2), beforeReport);

  const { directory: original } = await reopened.storage();
  await reopened.changeDirectory(join(data, '换个位置'));
  await reopened.setVersionDeleted(id, 6, true);
  assert.equal((await reopened.append(id, { baseVersion: 5, document: doc(7) })).number, 7);
  await reopened.changeDirectory(original);
  assert.equal((await reopened.getSeries(id)).deletedVersions[0].number, 6);
  assert.deepEqual(await reopened.source(id, 7), archived(7));
  await reopened.setVersionDeleted(id, 6, false);
  assert.deepEqual(await reopened.sources(id, 7), { older: doc(6), newer: archived(7) });
  assert.deepEqual(await checkpointNumbers(directory), [2, 3, 5, 6, 7]);
});
