import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readdir, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { MAX_FILE_BYTES } from '../shared/documents.mjs';
import { readJSON, RequestError, SERIES_ID, writeJSON } from './library-files.mjs';

const backupLimit = 5;
const empty = { current: null, backups: [] };
const uuidPattern = SERIES_ID.source.slice(1, -1);
const editorLocation = new RegExp(`^#editor/(?:${uuidPattern}/[1-9]\\d{0,5}|(?:draft|lumen)/${uuidPattern})$`);
const validLocation = (hash) => typeof hash === 'string' && editorLocation.exec(hash)?.[0] === hash;

function checkDocument(input) {
  const { name, text } = input ?? {};
  if (typeof name !== 'string' || name.length > 255 || !name.isWellFormed() || name.includes('\0')
    || typeof text !== 'string' || !text.isWellFormed() || text.includes('\0')) {
    throw new RequestError(400, '草稿包含无法保存的文字。');
  }
  if (Buffer.byteLength(text) > MAX_FILE_BYTES) throw new RequestError(413, '草稿上限为 5 MB。');
  return { name, text };
}

export function createEditorDraftStore(dataDirectory) {
  const root = join(dataDirectory, 'editor-drafts');
  const locationPath = join(dataDirectory, 'editor-location.json');
  const pending = new Map();

  function serial(key, task) {
    const work = (pending.get(key) ?? Promise.resolve()).catch(() => {}).then(task);
    pending.set(key, work);
    const done = () => { if (pending.get(key) === work) pending.delete(key); };
    work.then(done, done);
    return work;
  }

  async function manifest(key) {
    try { return await readJSON(join(root, key, 'index.json')); }
    catch (error) {
      if (error.code === 'ENOENT') return empty;
      throw error;
    }
  }

  const metadata = ({ id, name, at }) => ({ id, name, at });
  const contents = (key, { id }) => readJSON(join(root, key, `${id}.json`));

  function read(key, includeText) {
    return serial(key, async () => {
      const { current, backups } = await manifest(key);
      return {
        revision: current?.id ?? null,
        current: current && { ...metadata(current), ...(includeText && await contents(key, current)) },
        backups: backups.map(metadata),
      };
    });
  }

  function snapshot(key, id) {
    return serial(key, async () => {
      const { current, backups } = await manifest(key);
      const item = [current, ...backups].find((record) => record?.id === id);
      if (!item) throw new RequestError(404, '找不到这份草稿备份，请刷新备份列表。');
      return contents(key, item);
    });
  }

  async function list() {
    const entries = await readdir(root, { withFileTypes: true }).catch((error) => {
      if (error.code === 'ENOENT') return [];
      throw error;
    });
    const drafts = await Promise.all(entries.filter((entry) => entry.isDirectory()
      && entry.name.startsWith('draft-') && SERIES_ID.test(entry.name.slice(6)))
      .map(async ({ name: key }) => {
        const { current } = await manifest(key);
        return current && { key, ...metadata(current) };
      }));
    return drafts.filter(Boolean).sort((a, b) => b.at.localeCompare(a.at));
  }

  function save(key, { document: input, revision }) {
    const document = checkDocument(input);
    if (revision !== null && (typeof revision !== 'string' || !SERIES_ID.test(revision))) {
      throw new RequestError(400, '草稿版本无效。');
    }
    const data = JSON.stringify(document);
    const hash = createHash('sha256').update(data).digest('hex');
    return serial(key, async () => {
      const { current, backups } = await manifest(key);
      const conflict = current !== null && current.id !== revision && current.hash !== hash;
      const existing = current?.hash === hash ? current : conflict && backups.find((item) => item.hash === hash);
      if (existing) return { revision: current.id, conflict, at: existing.at };

      const id = randomUUID();
      const item = { id, name: document.name, at: new Date().toISOString(), hash };
      const previous = [current, ...backups].filter(Boolean);
      const next = conflict
        ? { current, backups: [item, ...backups].slice(0, backupLimit) }
        : { current: item, backups: previous.filter((entry) => entry.hash !== hash).slice(0, backupLimit) };
      const directory = join(root, key);
      const stage = join(directory, `.${id}.json`);
      await mkdir(directory, { recursive: true, mode: 0o700 });
      try {
        await writeJSON(join(directory, `${id}.json`), document);
        await writeJSON(stage, next);
        await rename(stage, join(directory, 'index.json'));
      } catch (error) {
        await Promise.allSettled([stage, join(directory, `${id}.json`)].map((file) => rm(file, { force: true })));
        throw error;
      }
      const retained = new Set([next.current, ...next.backups].map((entry) => entry.id));
      await Promise.allSettled(previous.filter((entry) => !retained.has(entry.id))
        .map(({ id: old }) => rm(join(directory, `${old}.json`), { force: true })));
      return { revision: next.current.id, conflict, at: item.at };
    });
  }

  function readLocation() {
    return serial('editor-location', async () => {
      try {
        const location = await readJSON(locationPath);
        return { hash: validLocation(location?.hash) ? location.hash : null };
      } catch (error) {
        if (error.code === 'ENOENT' || error instanceof SyntaxError) return { hash: null };
        throw error;
      }
    });
  }

  function saveLocation(hash) {
    if (!validLocation(hash)) throw new RequestError(400, '编辑位置无效。');
    return serial('editor-location', async () => {
      await mkdir(dataDirectory, { recursive: true, mode: 0o700 });
      const stage = join(dataDirectory, `.editor-location-${randomUUID()}.json`);
      try {
        await writeJSON(stage, { hash });
        await rename(stage, locationPath);
      } catch (error) {
        await rm(stage, { force: true }).catch(() => {});
        throw error;
      }
      return { hash };
    });
  }

  return { read, snapshot, list, save, readLocation, saveLocation };
}
