import { randomUUID } from 'node:crypto';
import { mkdir, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { MAX_FILE_BYTES } from '../shared/documents.mjs';
import { readJSON, RequestError, SERIES_ID, writeJSON } from './library-files.mjs';

const uuid = SERIES_ID.source.slice(1, -1);
const version = '[1-9]\\d{0,5}';
const editor = new RegExp(`^#editor(?:/(?:${uuid}/${version}|(?:draft|lumen)/${uuid}))?$`);
const history = new RegExp(`^#history(?:/${uuid}(?:/${version})?)?$`);
const lumen = new RegExp(`^#lumen/${uuid}(?:/${uuid})?$`);
export const readingRoute = new RegExp(`^/api/reading-progress/(workspace|comparison|history-${uuid}|(?:draft|lumen)-${uuid}|series-${uuid}-${version})$`);

const isId = (value) => typeof value === 'string' && SERIES_ID.exec(value)?.[0] === value;
const isVersion = (value) => Number.isInteger(value) && value >= 1 && value <= 999999;
const matches = (pattern, value) => typeof value === 'string' && pattern.exec(value)?.[0] === value;
const validHash = (hash) => ['#compare', '#report', '#settings'].includes(hash)
  || matches(editor, hash) || matches(history, hash) || matches(lumen, hash);
const invalid = () => new RequestError(400, '阅读进度格式无效。');

function comparisonFile(file) {
  if (file === null) return null;
  const { name, text, history } = file ?? {};
  if (typeof name !== 'string' || !name || name.includes('\0') || name.length > 255
    || typeof text !== 'string' || text.includes('\0') || Buffer.byteLength(text) > MAX_FILE_BYTES) throw invalid();
  if (history === undefined) return { name, text };
  const { id, title, number } = history ?? {};
  if (!isId(id) || typeof title !== 'string' || title.length > 255 || !isVersion(number)) throw invalid();
  return { name, text, history: { id, title, number } };
}

function check(key, value) {
  if (key === 'comparison') {
    const { id, older, newer, promoted, savedVersion } = value;
    if (!isId(id) || typeof promoted !== 'boolean' || (savedVersion !== null
      && (!isId(savedVersion?.id) || !isVersion(savedVersion.number) || !isVersion(savedVersion.base)))) throw invalid();
    return { id, older: comparisonFile(older), newer: comparisonFile(newer), promoted, savedVersion };
  }
  if (key === 'workspace' && (!validHash(value.hash) || (value.historyHash !== null && !matches(history, value.historyHash)))) {
    throw invalid();
  }
  return value;
}

export function createReadingStore(dataDirectory) {
  const root = join(dataDirectory, 'reading-progress');
  const path = (key) => join(root, `${key}.json`);
  const pending = new Map();

  return {
    async read(key) {
      await pending.get(key)?.catch(() => {});
      try { return await readJSON(path(key)); }
      catch (error) {
        if (error.code === 'ENOENT' || error instanceof SyntaxError) return null;
        throw error;
      }
    },
    save(key, input) {
      const value = check(key, input);
      const work = (pending.get(key) ?? Promise.resolve()).catch(() => {}).then(async () => {
        await mkdir(root, { recursive: true, mode: 0o700 });
        const stage = join(root, `.${randomUUID()}.json`);
        try {
          await writeJSON(stage, value);
          await rename(stage, path(key));
        } finally {
          await rm(stage, { force: true });
        }
      });
      pending.set(key, work);
      const done = () => { if (pending.get(key) === work) pending.delete(key); };
      work.then(done, done);
      return work;
    },
  };
}
