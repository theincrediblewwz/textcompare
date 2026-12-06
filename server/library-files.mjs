import { cp, lstat, mkdir, mkdtemp, open, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, extname, join } from 'node:path';
import { MAX_STEM_BYTES } from '../shared/documents.mjs';
import { applyVersionDelta, decodeVersionDelta, encodeVersionDelta } from './version-deltas.mjs';

export class RequestError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export const SERIES_ID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const VERSION_NAME = /^v\d{6}$/;
const EDITION_META = '.textcompare';
const VERSION_KEY = (number) => `v${String(number).padStart(6, '0')}`;
const CHECKPOINTS = 5;
const FINDER_PREVIEW_LIMIT = 5;
const FINDER_PREVIEW_NAME = new RegExp(`^v\\d{6}-.+ \\(${SERIES_ID.source.slice(1, -1)}\\)\\.[^.]+$`);
export const readJSON = async (path) => JSON.parse(await readFile(path, 'utf8'));
export const writeJSON = (path, value) => writeFile(path, JSON.stringify(value), { mode: 0o600 });

async function statIfPresent(path) {
  try {
    return await lstat(path);
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

function safeName(value, fallback) {
  const cleaned = value.normalize('NFC').replace(/[<>:"/\\|?*\x00-\x1f\x7f]/g, '-')
    .trim().replace(/^\.+|[. ]+$/g, '');
  let name = '';
  for (const character of cleaned) {
    if (Buffer.byteLength(name) + Buffer.byteLength(character) > MAX_STEM_BYTES) break;
    name += character;
  }
  return name.trim() || fallback;
}

function insideFolder(directory, filename) {
  if (typeof filename !== 'string' || !filename || basename(filename) !== filename || /^\.{1,2}$/.test(filename)) {
    throw new RequestError(409, '文件夹中的版本记录无效。');
  }
  return join(directory, filename);
}

async function directories(path, predicate) {
  return (await readdir(path, { withFileTypes: true }))
    .filter((entry) => entry.isDirectory() && predicate(entry.name))
    .map((entry) => entry.name).sort();
}

function versionsPath(directory) {
  return join(directory, EDITION_META, 'versions');
}

function deltaPath(directory, version) {
  return join(versionsPath(directory), VERSION_KEY(version.number), 'delta.json.gz');
}

function originalPath(directory, version) {
  return insideFolder(join(directory, 'Versions'), version.sourceFile);
}

async function writeAtomically(path, content) {
  const stage = await mkdtemp(join(dirname(path), '.source-'));
  try {
    const file = join(stage, 'source');
    await writeFile(file, content, { mode: 0o600, flush: true });
    await rename(file, path);
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}

export async function findSeries(root) {
  const folders = await directories(root, (name) => !name.startsWith('.'));
  const items = await Promise.all(folders.map(async (folder) => {
    const directory = join(root, folder);
    try {
      const stored = await readJSON(join(directory, EDITION_META, 'series.json'));
      return typeof stored?.title === 'string' && SERIES_ID.test(stored.id) ? { ...stored, directory } : null;
    } catch (error) {
      if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null;
      throw error;
    }
  }));
  const series = items.filter(Boolean);
  if (new Set(series.map((entry) => entry.id)).size !== series.length) {
    throw new RequestError(409, '这个数据文件夹里有同一系列的多份副本。请选择只包含一份副本的位置。');
  }
  return series;
}

export async function readVersions(directory) {
  const versions = versionsPath(directory);
  const entries = await directories(versions, (name) => VERSION_NAME.test(name));
  return Promise.all(entries.map((entry) => readJSON(join(versions, entry, 'version.json'))));
}

export async function writeVersionDeletion(directory, version, deletedAt) {
  const { deletedAt: previous, ...metadata } = version;
  if (previous === deletedAt) return;
  const entry = join(versionsPath(directory), VERSION_KEY(version.number));
  const stage = await mkdtemp(join(entry, '.update-'));
  try {
    const file = join(stage, 'version.json');
    await writeJSON(file, deletedAt ? { ...metadata, deletedAt } : metadata);
    await rename(file, join(entry, 'version.json'));
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}

export async function snapshot(directory, version, versions) {
  const source = await readSource(directory, version, versions);
  if (version.number === 1) return { version, source, report: null, markdown: null };
  const [report, markdown] = await Promise.all([
    readReport(directory, version),
    readChanges(directory, version),
  ]);
  return { version, source, report, markdown };
}

async function restoreSource(directory, versions, from, to, text) {
  const step = from < to ? 1 : -1;
  for (let index = from; index !== to; index += step) {
    const left = versions[Math.min(index, index + step)];
    const right = versions[Math.max(index, index + step)];
    const delta = await decodeVersionDelta(await readFile(deltaPath(directory, right)));
    if (delta.from !== left.number || delta.to !== right.number) throw new Error('版本差异顺序不一致。');
    text = applyVersionDelta(delta, text, step < 0);
  }
  return text;
}

function byDistance(indices, target) {
  return indices.slice().sort((a, b) => Math.abs(a - target) - Math.abs(b - target) || b - a);
}

async function availableSources(directory) {
  const files = await readdir(join(directory, 'Versions'));
  return new Set(files);
}

export async function readSource(directory, version, versions) {
  try {
    return await readFile(originalPath(directory, version), 'utf8');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  versions ??= await readVersions(directory);
  // A save may move the checkpoints while an older source is being opened.
  for (let attempt = 0; attempt < 2; attempt++) {
    const target = versions.findIndex((item) => item.number === version.number);
    if (target === -1) break;
    const files = await availableSources(directory);
    const choices = versions.flatMap((item, index) => files.has(item.sourceFile) ? [index] : []);
    for (const from of byDistance(choices, target)) {
      try {
        const text = await readFile(originalPath(directory, versions[from]), 'utf8');
        return await restoreSource(directory, versions, from, target, text);
      } catch {
        // A different checkpoint may still have an intact path to this version.
      }
    }
    if (attempt === 0) versions = await readVersions(directory);
  }
  throw new RequestError(409, `无法从本机的版本快照与差异记录还原 v${version.number}。`);
}

export async function sourceForFinder(series, version, versions, cache) {
  const original = originalPath(series.directory, version);
  const saved = await statIfPresent(original);
  if (saved?.isFile()) return { path: original, temporary: false };
  if (saved) throw new RequestError(409, '这个版本的原文路径不是文件。');

  const text = await readSource(series.directory, version, versions);
  await mkdir(cache, { recursive: true, mode: 0o700 });
  const suffix = extname(original);
  const stem = basename(original, suffix);
  const prefix = `${VERSION_KEY(version.number)}-`;
  const name = `${stem.startsWith(prefix) ? stem : prefix + stem} (${series.id})${suffix}`;
  const path = join(cache, name);
  await writeAtomically(path, text);

  const previews = (await readdir(cache, { withFileTypes: true })).filter((entry) =>
    entry.isFile() && entry.name !== name && FINDER_PREVIEW_NAME.test(entry.name));
  if (previews.length >= FINDER_PREVIEW_LIMIT) {
    const previous = await Promise.all(previews.map(async ({ name }) => {
      const path = join(cache, name);
      return { path, touched: (await statIfPresent(path))?.mtimeMs ?? 0 };
    }));
    previous.sort((a, b) => b.touched - a.touched);
    await Promise.allSettled(previous.slice(FINDER_PREVIEW_LIMIT - 1).map(({ path }) => rm(path, { force: true })));
  }
  return { path, temporary: true };
}

export async function compactVersionSources(directory, versions, signal) {
  if (versions.length <= CHECKPOINTS) return;
  const files = await availableSources(directory);
  const keep = Array.from({ length: CHECKPOINTS }, (_, index) =>
    Math.ceil((index + 1) * versions.length / CHECKPOINTS) - 1);
  const wanted = new Set(keep.map((index) => versions[index].sourceFile));
  const missing = keep.filter((index) => !files.has(versions[index].sourceFile));
  const retiring = versions.flatMap((version, index) =>
    files.has(version.sourceFile) && !wanted.has(version.sourceFile) ? [index] : []);
  if (!missing.length && !retiring.length) return;

  for (let index = 1; index < versions.length; index++) {
    if (signal?.aborted) return;
    const version = versions[index];
    const file = deltaPath(directory, version);
    if (await statIfPresent(file)) continue;
    const previous = versions[index - 1];
    const [before, after] = await Promise.all([
      readSource(directory, previous, versions), readSource(directory, version, versions),
    ]);
    await writeAtomically(file, await encodeVersionDelta(previous.number, before, version.number, after));
  }
  for (const index of missing) {
    if (signal?.aborted) return;
    const version = versions[index];
    await writeAtomically(originalPath(directory, version), await readSource(directory, version, versions));
  }

  // Verify the retained snapshots and the on-disk patches before removing any full text.
  let cursor;
  for (const index of retiring) {
    if (signal?.aborted) return;
    const [nearest] = byDistance(keep, index);
    if (!cursor || Math.abs(cursor.index - index) >= Math.abs(nearest - index)) {
      cursor = { index: nearest, text: await readFile(originalPath(directory, versions[nearest]), 'utf8') };
    }
    const restored = await restoreSource(directory, versions, cursor.index, index, cursor.text);
    if (restored !== await readFile(originalPath(directory, versions[index]), 'utf8')) {
      throw new Error(`校验 v${versions[index].number} 失败，已保留全文。`);
    }
    cursor = { index, text: restored };
  }
  for (const index of retiring) {
    if (signal?.aborted) return;
    await rm(originalPath(directory, versions[index]), { force: true });
  }
}

export async function readChanges(directory, version) {
  return readFile(insideFolder(join(directory, 'Changes'), version.changeFile), 'utf8');
}

export async function readReport(directory, version) {
  return readJSON(join(versionsPath(directory), VERSION_KEY(version.number), 'report.json'));
}

export async function writeUniqueFile(directory, requested, content) {
  const suffix = extname(requested);
  const stem = safeName(basename(requested, suffix), '文档');
  const version = /-V[1-9]\d{0,5}$/.exec(stem)?.[0] ?? '';
  const base = stem.slice(0, stem.length - version.length);
  const bytes = Buffer.isBuffer(content) ? content : Buffer.from(content);
  for (let index = 1; ; index++) {
    const name = `${base}${index === 1 ? '' : ` (${index})`}${version}${suffix}`;
    const path = join(directory, name);
    let file;
    try {
      file = await open(path, 'wx', 0o600);
    } catch (error) {
      if (error.code !== 'EEXIST' && error.code !== 'EISDIR') throw error;
      if ((await statIfPresent(path))?.isFile() && (await readFile(path)).equals(bytes)) return { name, path, created: false };
      continue;
    }
    try {
      await file.writeFile(bytes);
      await file.close();
    } catch (error) {
      await file.close().catch(() => {});
      await rm(path, { force: true });
      throw error;
    }
    return { name, path, created: true };
  }
}

export async function commitSnapshot(directory, entry, previous) {
  const { version, source, report, markdown } = entry;
  const key = VERSION_KEY(version.number);
  const ledger = versionsPath(directory);
  const stage = await mkdtemp(join(ledger, '.new-'));
  const assets = [];
  let committed = false;
  try {
    const filename = version.sourceFile ?? (version.fileName.endsWith(`-V${version.number}.md`) ? version.fileName : `${key}-${version.fileName}`);
    const original = await writeUniqueFile(join(directory, 'Versions'), filename, source);
    assets.push(original);
    const next = { ...version, sourceFile: original.name };
    if (previous) {
      const delta = await encodeVersionDelta(previous.number, previous.text, version.number, source);
      await writeFile(join(stage, 'delta.json.gz'), delta, { mode: 0o600, flush: true });
    }
    if (report) {
      const base = version.baseVersion ?? version.number - 1;
      const changes = await writeUniqueFile(join(directory, 'Changes'), `v${base}-to-v${version.number}.md`, markdown);
      assets.push(changes);
      next.changeFile = changes.name;
      await writeJSON(join(stage, 'report.json'), report);
    }
    await writeJSON(join(stage, 'version.json'), next);
    await rename(stage, join(ledger, key));
    committed = true;
  } finally {
    // A version is visible to readers only after its manifest has been published.
    if (!committed) await Promise.allSettled(assets.filter((item) => item.created).map((item) => rm(item.path, { force: true })));
    await rm(stage, { recursive: true, force: true });
  }
}

async function publishSeries(root, stage, title) {
  const name = safeName(title, '文档系列');
  for (let index = 1; ; index++) {
    const destination = join(root, index === 1 ? name : `${name} (${index})`);
    if (await statIfPresent(destination)) continue;
    try {
      await rename(stage, destination);
      return destination;
    } catch (error) {
      if (!['EEXIST', 'ENOTEMPTY'].includes(error.code)) throw error;
    }
  }
}

export async function createSeriesFolder(root, series, fill) {
  const reserved = await mkdtemp(join(root, '.textcompare-new-'));
  try {
    await mkdir(versionsPath(reserved), { recursive: true, mode: 0o700 });
    for (const folder of ['Versions', 'Changes', 'Export']) {
      await mkdir(join(reserved, folder), { mode: 0o700 });
    }
    await writeJSON(join(reserved, EDITION_META, 'series.json'), series);
    await fill(reserved);
    return await publishSeries(root, reserved, series.title);
  } finally {
    await rm(reserved, { recursive: true, force: true });
  }
}

export async function importLegacyLibrary(legacy, root) {
  if (!(await statIfPresent(legacy))?.isDirectory()) return;
  const imported = new Set((await findSeries(root)).map((series) => series.id));
  for (const id of await directories(legacy, (name) => SERIES_ID.test(name))) {
    if (imported.has(id)) continue;
    const directory = join(legacy, id);
    const series = await readJSON(join(directory, 'series.json'));
    const versions = join(directory, 'versions');
    await createSeriesFolder(root, series, async (destination) => {
      let previous;
      for (const name of await directories(versions, (entry) => VERSION_NAME.test(entry))) {
        const dir = join(versions, name);
        const version = await readJSON(join(dir, 'version.json'));
        const source = await readFile(join(dir, 'document.md'), 'utf8');
        const report = version.number > 1 ? await readJSON(join(dir, 'report.json')) : null;
        const markdown = report ? await readFile(join(dir, 'changes.md'), 'utf8') : null;
        await commitSnapshot(destination, { version, source, report, markdown }, previous);
        previous = { number: version.number, text: source };
      }
      await compactVersionSources(destination, await readVersions(destination));
    });
  }
}

async function verifyOverlap(source, target) {
  for (let index = 0; index < Math.min(source.versions.length, target.versions.length); index++) {
    const first = source.versions[index];
    const second = target.versions[index];
    const [a, b] = await Promise.all([
      snapshot(source.directory, first, source.versions), snapshot(target.directory, second, target.versions),
    ]);
    if (first.number !== second.number || first.fileName !== second.fileName
        || first.createdAt !== second.createdAt || first.title !== second.title
        || a.source !== b.source || a.markdown !== b.markdown) {
      throw new RequestError(409, `「${source.title}」在两个数据位置有不同内容。请选择另一个文件夹。`);
    }
  }
}

async function copySeries(root, entry) {
  const stage = await mkdtemp(join(root, '.textcompare-copy-'));
  try {
    const copy = join(stage, 'copy');
    await cp(entry.directory, copy, { recursive: true, force: false, errorOnExist: true, verbatimSymlinks: true });
    await publishSeries(root, copy, basename(entry.directory));
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}

export async function copyLibrary(sources, destination) {
  const byId = new Map((await findSeries(destination)).map((entry) => [entry.id, entry]));
  const merges = new Map();
  for (const entry of sources) {
    const target = byId.get(entry.id);
    if (!target) continue;
    const [sourceVersions, targetVersions] = await Promise.all([readVersions(entry.directory), readVersions(target.directory)]);
    await verifyOverlap({ ...entry, versions: sourceVersions }, { ...target, versions: targetVersions });
    merges.set(entry.id, { target, sourceVersions, targetVersions });
  }
  for (const entry of sources) {
    const merge = merges.get(entry.id);
    if (!merge) {
      await copySeries(destination, entry);
      continue;
    }
    const remaining = merge.sourceVersions.slice(merge.targetVersions.length);
    const base = merge.sourceVersions[merge.targetVersions.length - 1];
    let previous = remaining.length && base
      ? { number: base.number, text: await readSource(entry.directory, base, merge.sourceVersions) }
      : null;
    for (const version of remaining) {
      const record = await snapshot(entry.directory, version, merge.sourceVersions);
      await commitSnapshot(merge.target.directory, record, previous);
      previous = { number: version.number, text: record.source };
    }
    for (const [index, version] of merge.targetVersions.entries()) {
      const source = merge.sourceVersions[index];
      if (source) await writeVersionDeletion(merge.target.directory, version, source.deletedAt);
    }
    const oldExports = join(entry.directory, 'Export');
    const newExports = join(merge.target.directory, 'Export');
    for (const file of await readdir(oldExports, { withFileTypes: true })) {
      if (file.isFile()) await writeUniqueFile(newExports, file.name, await readFile(join(oldExports, file.name)));
    }
    await compactVersionSources(merge.target.directory, await readVersions(merge.target.directory));
  }
}
