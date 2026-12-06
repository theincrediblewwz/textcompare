import { api } from './ui.mjs';

const path = (key) => `/api/reading-progress/${key}`;

export function createReadingProgress() {
  const records = new Map();
  const dirty = new Map();
  const writing = new Map();

  async function load(key) {
    if (!records.has(key)) {
      const value = await api(path(key), undefined, { signal: AbortSignal.timeout(3500) }).catch(() => null);
      if (value && !records.has(key)) records.set(key, value);
    }
    return records.get(key) ?? null;
  }

  function set(key, value) {
    const previous = records.get(key);
    if (previous === value || (key !== 'comparison' && JSON.stringify(previous) === JSON.stringify(value))) return;
    records.set(key, value);
    dirty.set(key, value);
  }

  async function write(key, keepalive) {
    if (writing.has(key) && !await writing.get(key)) return false;
    if (writing.has(key)) return write(key, keepalive);
    const value = dirty.get(key);
    if (!value) return true;
    const leave = keepalive && key !== 'comparison' && new Blob([JSON.stringify(value)]).size <= 48 * 1024;
    const work = api(path(key), value, { keepalive: leave, signal: AbortSignal.timeout(8000) }).then(() => {
      if (dirty.get(key) === value) dirty.delete(key);
      return true;
    }, () => false).finally(() => writing.delete(key));
    writing.set(key, work);
    return work;
  }

  return {
    load, set,
    async flush(keepalive = false) {
      return (await Promise.all([...dirty.keys()].map((key) => write(key, keepalive)))).every(Boolean);
    },
  };
}

export const scrollOffset = (pixels) => Math.round(pixels * 10) / 10;

export function topBlock(viewport, elements, lineOf) {
  let position;
  for (const [index, element] of [...elements].entries()) {
    const line = lineOf(element, index);
    if (!Number.isFinite(line) || element.getClientRects().length === 0) continue;
    const distance = element.getBoundingClientRect().top - viewport;
    if (distance > 0 && position) break;
    position = { line, offset: scrollOffset(distance) };
    if (distance > 0) break;
  }
  return position;
}

export function atViewportTop(entries, top) {
  let low = 0;
  let high = entries.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (entries[middle].node.getBoundingClientRect().bottom <= top) low = middle + 1;
    else high = middle;
  }
  return entries[low] ?? entries.at(-1);
}
