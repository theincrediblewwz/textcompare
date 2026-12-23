import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { access, mkdir, mkdtemp, realpath, rename, rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { compareDocuments, reportMarkdown } from '../shared/comparison.mjs';
import { DOCUMENT_EXTENSIONS, MAX_FILE_BYTES, documentTitle, reportFilename, versionFilename } from '../shared/documents.mjs';
import {
  RequestError, SERIES_ID, commitSnapshot, compactVersionSources, copyLibrary, createSeriesFolder, findSeries,
  importLegacyLibrary, readChanges, readJSON, readReport, readSource, readVersions, sourceForFinder, writeJSON, writeUniqueFile,
  writeVersionDeletion,
} from './library-files.mjs';

export { RequestError };

function validDocument(input) {
  if (!input || typeof input.name !== 'string' || typeof input.text !== 'string'
      || input.name.length > 255 || /[\x00-\x1f/\\]/.test(input.name) || !DOCUMENT_EXTENSIONS.test(input.name)) {
    throw new RequestError(400, '请导入一份 Markdown 或纯文本文件。');
  }
  if (Buffer.byteLength(input.text) > MAX_FILE_BYTES || input.text.includes('\0')) {
    throw new RequestError(400, '文本文件需为有效的 UTF 文本，大小上限为 5 MB。');
  }
  return { name: input.name, text: input.text.toWellFormed() };
}

function optionalLabel(value) {
  return typeof value === 'string' ? value.replace(/[\x00-\x1f]/g, ' ').trim().slice(0, 100) : '';
}

function directoryAddress(value) {
  if (typeof value !== 'string' || !value.trim() || value.includes('\0')) {
    throw new RequestError(400, '请输入一个数据文件夹的路径。');
  }
  const expanded = value === '~' || value.startsWith('~/') ? join(homedir(), value.slice(2)) : value;
  if (!isAbsolute(expanded)) throw new RequestError(400, '请输入完整的文件夹路径。');
  return resolve(expanded);
}

function inside(parent, path) {
  const suffix = relative(parent, path);
  return !suffix || (!isAbsolute(suffix) && suffix !== '..' && !suffix.startsWith('..' + sep));
}

function titleForRevision(report, document) {
  const [section] = report.sections;
  if (report.sections.length === 1 && section.heading !== '正文') return '更新' + section.heading;
  return '导入 ' + document.name;
}

function compareVersions(older, document, number, baseVersion, seriesTitle, createdAt) {
  const compared = compareDocuments(older, document, { includeRows: false }).report;
  return { ...compared, title: seriesTitle, version: number, baseVersion, createdAt };
}

function revision(older, document, number, baseVersion, seriesTitle, label, createdAt) {
  const report = compareVersions(older, document, number, baseVersion, seriesTitle, createdAt);
  const version = {
    number, baseVersion, fileName: document.name, title: label || titleForRevision(report, document), createdAt,
    addedCount: report.addedCount, removedCount: report.removedCount,
  };
  return { version, source: document.text, report, markdown: reportMarkdown(report) };
}

function orderedVersions(series) {
  return series.deletedVersions.length
    ? [...series.versions, ...series.deletedVersions].sort((a, b) => a.number - b.number)
    : series.versions;
}

export function createHistoryStore(dataDirectory) {
  const defaultDirectory = join(dataDirectory, '文档库');
  const configPath = join(dataDirectory, 'storage.json');
  let directory;
  let ready;
  let scanningRoot;
  let previousWrite = Promise.resolve();

  function serialize(action) {
    const write = previousWrite.then(action);
    previousWrite = write.catch(() => {});
    return write;
  }

  async function writeSettings(next) {
    await mkdir(dataDirectory, { recursive: true, mode: 0o700 });
    const stage = await mkdtemp(join(dataDirectory, '.storage-'));
    try {
      const file = join(stage, 'storage.json');
      await writeJSON(file, { directory: next });
      await rename(file, configPath);
    } finally {
      await rm(stage, { recursive: true, force: true });
    }
  }

  async function initialize() {
    try {
      directory = directoryAddress((await readJSON(configPath)).directory);
      return;
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    await mkdir(defaultDirectory, { recursive: true, mode: 0o700 });
    const root = await realpath(defaultDirectory);
    await importLegacyLibrary(join(dataDirectory, 'series'), root);
    await writeSettings(root);
    directory = root;
  }

  async function storage() {
    ready ??= initialize().catch((error) => {
      ready = undefined;
      throw error;
    });
    await ready;
    return { directory };
  }

  async function catalog(root) {
    try {
      return await findSeries(root);
    } catch (error) {
      if (['EACCES', 'EPERM'].includes(error.code)) {
        throw new RequestError(403, '无法访问数据文件夹。请在系统设置中允许「文本对比」访问该文件夹，再点重试。');
      }
      if (['ENOENT', 'ENOTDIR'].includes(error.code)) {
        throw new RequestError(409, '无法读取当前数据文件夹。请检查文件夹是否可用。');
      }
      throw error;
    }
  }

  async function compactLibrary(signal) {
    const { directory: root } = await storage();
    // The first directory listing can wait for macOS consent. Only gate on
    // that listing, never on the subsequent snapshot maintenance.
    scanningRoot = root;
    let entries;
    try {
      entries = await catalog(root);
    } finally {
      scanningRoot = undefined;
    }
    for (const entry of entries) {
      if (signal?.aborted) return;
      await serialize(async () => {
        if (directory !== root || signal?.aborted) return;
        await compactVersionSources(entry.directory, await readVersions(entry.directory), signal);
      }).catch((error) => {
        if (!signal?.aborted) console.error('无法整理版本快照：', error.message);
      });
    }
  }

  function changeDirectory(address) {
    const target = directoryAddress(address);
    return serialize(async () => {
      const { directory: root } = await storage();
      const entries = await catalog(root);
      function validate(path) {
        if (entries.some((entry) => inside(entry.directory, path))) {
          throw new RequestError(400, '请在现有系列文件夹之外选择数据位置。');
        }
      }
      validate(target);
      let destination;
      try {
        await mkdir(target, { recursive: true, mode: 0o700 });
        destination = await realpath(target);
        await access(destination, constants.R_OK | constants.W_OK | constants.X_OK);
      } catch (error) {
        if (['ENOENT', 'ENOTDIR', 'EEXIST', 'EACCES', 'EPERM', 'EROFS'].includes(error.code)) {
          throw new RequestError(400, '无法创建或写入所选文件夹，请选择一个可写入的位置。');
        }
        throw error;
      }
      if (root === destination) return { directory, copied: 0 };
      validate(destination);
      await copyLibrary(entries, destination);
      await writeSettings(destination);
      directory = destination;
      return { directory, copied: entries.length };
    });
  }

  async function getSeries(id, root) {
    if (typeof id !== 'string' || !SERIES_ID.test(id)) throw new RequestError(404, '找不到这份版本系列。');
    root ??= (await storage()).directory;
    const entry = (await catalog(root)).find((series) => series.id === id);
    if (!entry) throw new RequestError(404, '找不到这份版本系列。');
    const versions = await readVersions(entry.directory);
    return {
      ...entry,
      initialFilename: versions[0]?.fileName ?? entry.title,
      versions: versions.filter((version) => !version.deletedAt),
      deletedVersions: versions.filter((version) => version.deletedAt),
    };
  }

  async function list() {
    const { directory: root } = await storage();
    const entries = await catalog(root);
    const series = await Promise.all(entries.map(async (entry) => {
      const versions = (await readVersions(entry.directory)).filter((version) => !version.deletedAt);
      return { ...entry, count: versions.length, updatedAt: versions.at(-1)?.createdAt ?? entry.createdAt };
    }));
    return series.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  async function readVersion(id, number) {
    if (!Number.isInteger(number) || number < 1 || number > 999999) {
      throw new RequestError(404, '找不到这个版本。');
    }
    const series = await getSeries(id);
    const index = series.versions.findIndex((entry) => entry.number === number);
    const version = series.versions[index];
    if (!version) throw new RequestError(404, '找不到这个版本。');
    return { series, version, previous: series.versions[index - 1] };
  }

  async function readDocument(directory, version, versions) {
    return { name: version.fileName, text: await readSource(directory, version, versions) };
  }

  async function source(id, number, { download = false } = {}) {
    const { series, version } = await readVersion(id, number);
    const document = await readDocument(series.directory, version, orderedVersions(series));
    if (download) document.name = versionFilename(series.initialFilename, number);
    return document;
  }

  function revealVersion(id, number, reveal) {
    return serialize(async () => {
      const { series, version } = await readVersion(id, number);
      const file = await sourceForFinder(series, version, orderedVersions(series), join(dataDirectory, '.finder-preview'));
      await reveal(file.path);
      return file;
    });
  }

  async function versionSources({ series, version, previous }) {
    const versions = orderedVersions(series);
    const [older, newer] = await Promise.all([
      previous ? readDocument(series.directory, previous, versions) : null,
      readDocument(series.directory, version, versions),
    ]);
    return { older, newer };
  }

  function usesSavedReport({ version, previous }) {
    return previous.number === (version.baseVersion ?? version.number - 1);
  }

  async function updatedReport(entry) {
    const { series, version, previous } = entry;
    const { older, newer } = await versionSources(entry);
    return compareVersions(older, newer, version.number, previous.number, series.title, version.createdAt);
  }

  function create(input) {
    const first = validDocument(input.first);
    const second = input.second == null ? null : validDocument(input.second);
    const title = optionalLabel(input.title) || documentTitle(first);
    const label = optionalLabel(input.label);
    first.name = versionFilename(first.name, 1);
    if (second) second.name = versionFilename(first.name, 2);
    return serialize(async () => {
      const { directory: root } = await storage();
      const id = randomUUID();
      const createdAt = new Date().toISOString();
      const series = { id, title, createdAt };
      const folder = await createSeriesFolder(root, series, async (stage) => {
        const baseline = { number: 1, fileName: first.name, title: '初始版本', createdAt };
        await commitSnapshot(stage, { version: baseline, source: first.text });
        if (second) {
          await commitSnapshot(stage, revision(first, second, 2, 1, title, label, createdAt), { number: 1, text: first.text });
        }
      });
      return { id, title, number: second ? 2 : 1, filename: (second ?? first).name, directory: folder };
    });
  }

  function append(id, input) {
    const document = validDocument(input.document);
    const label = optionalLabel(input.label);
    return serialize(async () => {
      const series = await getSeries(id);
      const latest = series.versions.at(-1);
      if (input.baseVersion !== latest.number) {
        throw new RequestError(409, `当前的最新版本为 v${latest.number}。请刷新版本历史，再确认要导入的文件。`);
      }
      const versions = orderedVersions(series);
      const tail = versions.at(-1);
      const number = tail.number + 1;
      if (number > 999999) throw new RequestError(409, '此系列已达到版本数量上限。');
      document.name = versionFilename(series.initialFilename, number);
      const older = await readDocument(series.directory, latest, versions);
      const previous = {
        number: tail.number,
        text: tail === latest ? older.text : await readSource(series.directory, tail, versions),
      };
      const next = revision(older, document, number, latest.number, series.title, label, new Date().toISOString());
      try {
        await commitSnapshot(series.directory, next, previous);
      } catch (error) {
        if (error.code === 'EEXIST' || error.code === 'ENOTEMPTY') {
          throw new RequestError(409, '另一窗口已添加新版本，请刷新后重试。');
        }
        throw error;
      }
      const result = { id, number, filename: document.name, directory: series.directory };
      try {
        await compactVersionSources(series.directory, await readVersions(series.directory));
      } catch (error) {
        console.error('无法整理版本快照：', error.message);
        result.storageWarning = `v${number} 已保存，全文快照整理暂未完成。`;
      }
      return result;
    });
  }

  function setVersionDeleted(id, number, remove) {
    return serialize(async () => {
      const series = await getSeries(id);
      const version = series.versions.find((entry) => entry.number === number)
        ?? series.deletedVersions.find((entry) => entry.number === number);
      if (!version) throw new RequestError(404, '找不到这个版本。');
      if (remove && !version.deletedAt && series.versions.length === 1) {
        throw new RequestError(409, '每个系列至少保留一个版本。');
      }
      const deletedAt = remove ? version.deletedAt ?? new Date().toISOString() : undefined;
      await writeVersionDeletion(series.directory, version, deletedAt);
      return { id, number };
    });
  }

  async function getVersion(id, number) {
    const entry = await readVersion(id, number);
    const { series, version, previous } = entry;
    if (!previous) return { version, report: null };
    const report = usesSavedReport(entry) ? await readReport(series.directory, version) : await updatedReport(entry);
    return { version, report };
  }

  async function reportDownload(id, number) {
    const entry = await readVersion(id, number);
    const { series, version, previous } = entry;
    if (!previous) throw new RequestError(404, '初始版本可下载原文。');
    const markdown = usesSavedReport(entry)
      ? await readChanges(series.directory, version)
      : reportMarkdown(await updatedReport(entry));
    return { filename: reportFilename(series.title, number, previous.number), markdown, directory: series.directory };
  }

  function exportVersion(id, number) {
    return serialize(async () => {
      const { filename, markdown, directory } = await reportDownload(id, number);
      const output = await writeUniqueFile(join(directory, 'Export'), filename, markdown);
      return { filename: output.name, path: output.path, markdown };
    });
  }

  function exportDocument(id, input) {
    const document = validDocument(input);
    return serialize(async () => {
      const series = await getSeries(id);
      const version = input.version;
      if (version !== undefined && !orderedVersions(series).some(({ number }) => number === version)) {
        throw new RequestError(404, '找不到这个版本。');
      }
      const filename = version === undefined
        ? document.name.replace(DOCUMENT_EXTENSIONS, '') + '.md'
        : versionFilename(series.initialFilename, version);
      const output = await writeUniqueFile(join(series.directory, 'Export'), filename, document.text);
      return { filename: output.name, path: output.path };
    });
  }

  return {
    checkingAccess: () => scanningRoot !== undefined && scanningRoot === directory,
    storage, compactLibrary, changeDirectory, list, create, getSeries, append, setVersionDeleted, getVersion, source, revealVersion,
    sources: async (id, number) => versionSources(await readVersion(id, number)),
    markdown: async (id, number) => (await reportDownload(id, number)).markdown,
    reportDownload, exportVersion, exportDocument,
  };
}
