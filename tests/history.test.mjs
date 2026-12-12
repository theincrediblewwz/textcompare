import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import { compareDocuments, reportMarkdown } from '../shared/comparison.mjs';
import { historyPageCount, historyPageEntries, historyPageForVersion } from '../client/history-view.mjs';
import { startService } from '../server/service.mjs';
import { createHistoryStore } from '../server/history.mjs';

const first = { name: '写作手册-V1.md', text: '# 写作手册\n\n## 发布前检查\n- 检查附件。\n- 记录变更。\n' };
const second = { name: '写作手册-V2.md', text: '# 写作手册\n\n## 发布前检查\n- 检查链接。\n- 记录变更。\n- 核对版本号。\n' };
const third = { name: '写作手册-V3.md', text: second.text + '- 核对日期。\n' };

test('history pages keep all version links in newest-first pages of 40', () => {
  const versions = Array.from({ length: 202 }, (_, index) => ({ number: index + 1 }))
    .filter(({ number }) => number !== 141);
  const count = historyPageCount(versions);
  const pages = Array.from({ length: count }, (_, index) => historyPageEntries(versions, index));
  assert.deepEqual(pages.map((page) => page.length), [40, 40, 40, 40, 40, 1]);
  assert.deepEqual(pages.flat(), versions.slice().reverse());
  assert.equal(historyPageForVersion(versions, 202), 0);
  assert.equal(historyPageForVersion(versions, pages[2][0].number), 2);
  assert.equal(historyPageForVersion(versions, 1), 5);
});

test('a line inserted on the right does not change the old file’s displayed line numbers', () => {
  const { rows, report } = compareDocuments(first, second);
  assert.equal(report.addedCount, 2);
  assert.equal(report.removedCount, 1);
  assert.equal(rows[5].older, null);
  assert.equal(rows[5].newer.number, 6);
  assert.deepEqual(report.sections.map((section) => section.heading), ['发布前检查']);
  assert.match(reportMarkdown(report), /- 检查链接。/);
  assert.match(reportMarkdown(report), /- 检查附件。/);
});

test('line endings and literal Markdown remain readable in exports', () => {
  const older = { name: 'a.md', text: '# A\r\n\r\n```js\r\n' };
  const newer = { name: 'b.md', text: '# A\n\n```text' };
  const { report } = compareDocuments(older, newer);
  assert.equal(report.removedCount, 1);
  assert.equal(report.addedCount, 1);
  assert.equal(report.finalNewline, false);
  assert.match(reportMarkdown(report), /````text\n```text\n````/);
});

test('reports survive service restart and a concurrent append cannot change the comparison base', async (t) => {
  const dataDirectory = await mkdtemp(join(tmpdir(), 'textcompare-test-'));
  let service = await startService({ port: 0, dataDirectory });
  t.after(async () => {
    if (service.server.listening) {
      service.server.close();
      await once(service.server, 'close');
    }
    await rm(dataDirectory, { recursive: true, force: true });
  });
  const request = (path, body) => fetch(new URL(path, service.url), body ? {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  } : {});
  const create = await request('api/series', { first, second, title: '写作手册' });
  assert.equal(create.status, 201);
  const { id, number } = await create.json();
  assert.equal(number, 2);
  const seriesPath = `api/series/${id}`;
  const append = () => request(`${seriesPath}/versions`, { document: third, baseVersion: 2 });
  const both = await Promise.all([append(), append()]);
  assert.deepEqual(both.map((response) => response.status).sort(), [201, 409]);
  await Promise.all(both.map((response) => response.json()));
  service.server.close();
  await once(service.server, 'close');
  service = await startService({ port: 0, dataDirectory });

  const series = await (await request(seriesPath)).json();
  assert.equal(series.versions.length, 3);
  const response = await request(`${seriesPath}/versions/3/report.md`);
  const markdown = await response.text();
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-disposition'), /attachment;.*v2-to-v3\.md/);
  assert.match(markdown, /v2 → v3/);
  assert.match(markdown, /核对日期。/);
  assert.doesNotMatch(markdown, /核对版本号。/);
  assert.equal(markdown, await readFile(join(series.directory, 'Changes', 'v2-to-v3.md'), 'utf8'));
  assert.deepEqual(await readdir(join(series.directory, 'Export')), []);
  for (let index = 0; index < 2; index++) {
    const exported = await (await request(`${seriesPath}/versions/3/export`, {})).json();
    assert.equal(exported.markdown, markdown);
    assert.equal(await readFile(exported.path, 'utf8'), markdown);
  }
  assert.deepEqual(await readdir(join(series.directory, 'Export')), ['写作手册-v2-to-v3.md']);
  const draft = { name: '当前稿.txt', text: '# 调整\r\n\r\n保留 Markdown 原文。\r\n' };
  for (const input of [draft, draft, { ...draft, text: draft.text + '补充。' }]) {
    const response = await request(`${seriesPath}/export-document`, input);
    assert.equal(response.status, 200);
    const { filename } = await response.json();
    assert.equal(filename, input === draft ? '当前稿.md' : '当前稿 (2).md');
    assert.equal(await readFile(join(series.directory, 'Export', filename), 'utf8'), input.text);
  }
  const sources = await (await request(`${seriesPath}/versions/3/sources`)).json();
  assert.deepEqual(sources, { older: second, newer: third });
});

test('external versions and exports use the initial document name and the assigned version number', async (t) => {
  const data = await mkdtemp(join(tmpdir(), 'textcompare-version-filenames-'));
  t.after(() => rm(data, { recursive: true, force: true }));
  const store = createHistoryStore(data);
  const first = { name: '论文V19.txt', text: '# 论文\n\n初稿。\n' };
  const { id, directory, filename } = await store.create({ first, title: '论文修订记录' });
  assert.equal(filename, '论文-V1.md');
  const second = { name: '外部工具-改稿-V42.txt', text: first.text + '修订。\n' };
  const saved = await store.append(id, { document: second, baseVersion: 1 });
  assert.equal(saved.filename, '论文-V2.md');
  assert.equal((await store.getVersion(id, 2)).version.fileName, saved.filename);
  assert.equal(await readFile(join(directory, 'Versions', saved.filename), 'utf8'), second.text);
  const output = await store.exportDocument(id, { ...second, version: 2 });
  assert.equal(output.path, join(directory, 'Export', '论文-V2.md'));
  assert.equal(await readFile(output.path, 'utf8'), second.text);
  const duplicate = await store.exportDocument(id, { ...second, version: 2, text: second.text + '草稿补充。' });
  assert.equal(duplicate.filename, '论文 (2)-V2.md');
  await assert.rejects(store.exportDocument(id, { ...second, version: 42 }), { status: 404 });
  await store.setVersionDeleted(id, 1, true);
  const next = await store.append(id, { document: second, baseVersion: 2 });
  assert.equal(next.filename, '论文-V3.md');
  const pair = await store.create({ first: { ...first, name: '长'.repeat(100) + '-v2.md' }, second });
  assert.match(pair.filename, /^长+-V2\.md$/);
  assert.ok((await readdir(join(pair.directory, 'Versions'))).includes(pair.filename));
});

test('changing the storage folder copies named series and can resume when switching back', async (t) => {
  const data = await mkdtemp(join(tmpdir(), 'textcompare-storage-'));
  t.after(() => rm(data, { recursive: true, force: true }));
  const store = createHistoryStore(data);
  const original = (await store.storage()).directory;
  const { id, directory } = await store.create({ first, second, title: '论文' });
  assert.equal(directory, join(original, '论文'));
  assert.equal(await readFile(join(directory, 'Versions', first.name), 'utf8'), first.text);
  assert.equal(await readFile(join(directory, 'Versions', second.name), 'utf8'), second.text);
  const firstExport = await store.exportVersion(id, 2);

  const selected = join(data, '选定的数据');
  await mkdir(join(selected, '论文'), { recursive: true });
  await writeFile(join(selected, '论文', '保留.txt'), '已有文件');
  const settings = await store.changeDirectory(selected);
  const copied = await store.getSeries(id);
  assert.equal(settings.directory, await realpath(selected));
  assert.equal(copied.directory, join(settings.directory, '论文 (2)'));
  assert.equal(await readFile(join(selected, '论文', '保留.txt'), 'utf8'), '已有文件');
  assert.equal(await readFile(join(copied.directory, 'Export', firstExport.filename), 'utf8'), firstExport.markdown);
  await store.append(id, { document: third, baseVersion: 2 });
  await store.exportVersion(id, 3);
  assert.deepEqual(await readSourceNames(directory), [first.name, second.name]);

  const reopened = createHistoryStore(data);
  assert.equal((await reopened.storage()).directory, settings.directory);
  await reopened.changeDirectory(original);
  const merged = await reopened.getSeries(id);
  assert.equal(merged.directory, directory);
  assert.equal(merged.versions.length, 3);
  assert.equal(await readFile(join(directory, 'Versions', third.name), 'utf8'), third.text);
  assert.equal(await readFile(join(directory, 'Changes', 'v2-to-v3.md'), 'utf8'), await reopened.markdown(id, 3));
  assert.equal((await readdir(join(directory, 'Export'))).length, 2);
  await assert.rejects(reopened.changeDirectory(join(directory, '嵌套')), { status: 400 });
  assert.equal((await reopened.storage()).directory, original);
});

function readSourceNames(series) {
  return readdir(join(series, 'Versions')).then((files) => files.sort());
}

test('deleted versions stay out of history and surviving reports use the previous visible version', async (t) => {
  const dataDirectory = await mkdtemp(join(tmpdir(), 'textcompare-trash-'));
  let service = await startService({ port: 0, dataDirectory });
  async function stop() {
    service.server.close();
    await once(service.server, 'close');
  }
  t.after(async () => {
    if (service.server.listening) await stop();
    await rm(dataDirectory, { recursive: true, force: true });
  });
  const request = (path, payload) => fetch(new URL(path, service.url), payload === undefined ? undefined : {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload),
  });
  const { id } = await (await request('/api/series', { first, second })).json();
  const series = `/api/series/${id}`;
  const versions = `${series}/versions`;
  assert.equal((await request(versions, { document: third, baseVersion: 2 })).status, 201);
  const original = await (await request(`${versions}/3/report.md`)).text();
  assert.equal((await request(`${versions}/2/trash`, {})).status, 200);
  assert.equal((await request(`${versions}/2/trash`, {})).status, 200);
  await stop();
  service = await startService({ port: 0, dataDirectory });

  const visible = await (await request(series)).json();
  assert.deepEqual(visible.versions.map((version) => version.number), [1, 3]);
  assert.deepEqual(visible.deletedVersions.map((version) => version.number), [2]);
  assert.equal((await request(`${versions}/2/document`)).status, 404);
  assert.deepEqual(await (await request(`${versions}/3/sources`)).json(), { older: first, newer: third });
  const { report } = await (await request(`${versions}/3`)).json();
  assert.equal(report.baseVersion, 1);
  const downloaded = await request(`${versions}/3/report.md`);
  assert.match(downloaded.headers.get('content-disposition'), /v1-to-v3\.md/);
  const markdown = await downloaded.text();
  assert.match(markdown, /v1 → v3/);
  const exported = await (await request(`${versions}/3/export`, {})).json();
  assert.equal(exported.markdown, markdown);
  assert.match(exported.filename, /v1-to-v3\.md$/);

  assert.equal((await request(`${versions}/2/restore`, {})).status, 200);
  assert.deepEqual(await (await request(`${versions}/2/document`)).json(), second);
  assert.equal(await (await request(`${versions}/3/report.md`)).text(), original);
});

test('deleting the latest version preserves its number and follows the series when moving storage', async (t) => {
  const data = await mkdtemp(join(tmpdir(), 'textcompare-trash-storage-'));
  t.after(() => rm(data, { recursive: true, force: true }));
  const store = createHistoryStore(data);
  const { directory: original } = await store.storage();
  const { id } = await store.create({ first, second });
  await store.changeDirectory(join(data, '新位置'));
  await store.setVersionDeleted(id, 2, true);
  await assert.rejects(store.setVersionDeleted(id, 1, true), { status: 409 });
  await assert.rejects(store.append(id, { document: third, baseVersion: 2 }), { status: 409 });
  assert.equal((await store.append(id, { document: third, baseVersion: 1 })).number, 3);

  await store.changeDirectory(original);
  const series = await store.getSeries(id);
  assert.deepEqual(series.versions.map((version) => version.number), [1, 3]);
  assert.deepEqual(series.deletedVersions.map((version) => version.number), [2]);
  assert.match(await readFile(join(series.directory, 'Changes', 'v1-to-v3.md'), 'utf8'), /v1 → v3/);
  await store.setVersionDeleted(id, 1, true);
  assert.equal((await store.getVersion(id, 3)).report, null);
  assert.deepEqual(await store.sources(id, 3), { older: null, newer: third });
  await assert.rejects(store.markdown(id, 3), { status: 404 });
});

test('the previous UUID library is adopted with identical revisions and reports', async (t) => {
  const data = await mkdtemp(join(tmpdir(), 'textcompare-legacy-'));
  t.after(() => rm(data, { recursive: true, force: true }));
  const id = 'cafef00d-8080-4000-9000-123456789abc';
  const oldSeries = join(data, 'series', id);
  const createdAt = '2026-12-05T14:00:00.000Z';
  const initial = { ...first, name: '原稿.md' };
  const imported = { ...second, name: '随手命名的旧版.md' };
  const previousReport = { ...compareDocuments(initial, imported).report, title: '原有论文', version: 2, createdAt };
  for (const [index, document] of [initial, imported].entries()) {
    const revision = join(oldSeries, 'versions', `v00000${index + 1}`);
    await mkdir(revision, { recursive: true });
    await writeFile(join(revision, 'version.json'), JSON.stringify({
      number: index + 1, fileName: document.name, title: index ? '之前的标题' : '初始版本', createdAt,
    }));
    await writeFile(join(revision, 'document.md'), document.text);
    if (index) {
      await writeFile(join(revision, 'report.json'), JSON.stringify(previousReport));
      await writeFile(join(revision, 'changes.md'), reportMarkdown(previousReport));
    }
  }
  await writeFile(join(oldSeries, 'series.json'), JSON.stringify({ id, title: '原有论文', createdAt }));
  const store = createHistoryStore(data);
  assert.equal((await store.list()).length, 1);
  assert.equal((await store.getSeries(id)).versions.at(-1).title, '之前的标题');
  assert.deepEqual(await store.source(id, 2), imported);
  assert.deepEqual(await store.source(id, 2, { download: true }), { ...imported, name: '原稿-V2.md' });
  assert.equal(await store.markdown(id, 2), reportMarkdown(previousReport));
  assert.equal(await readFile(join(oldSeries, 'versions', 'v000002', 'document.md'), 'utf8'), second.text);
  assert.equal((await createHistoryStore(data).list()).length, 1);
  assert.equal((await store.append(id, { document: third, baseVersion: 2 })).filename, '原稿-V3.md');
});

test('single comparison skips long matching regions but preserves both source line numbers and reports', () => {
  const same = '相同正文\n'.repeat(400);
  const older = { name: 'a.md', text: same + '旧版\n' + same };
  const newer = { name: 'b.md', text: same + '新版\n' + same };
  const { rows, report } = compareDocuments(older, newer, { changesOnly: true });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].older.number, 401);
  assert.equal(rows[0].newer.number, 401);
  assert.deepEqual(report, compareDocuments(older, newer).report);
  assert.deepEqual(compareDocuments(older, older, { changesOnly: true }).rows, []);
});
