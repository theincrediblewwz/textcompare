import { createHash } from 'node:crypto';
import { promisify } from 'node:util';
import { gunzip, gzip } from 'node:zlib';
import { diffArrays } from 'diff';
import { MAX_FILE_BYTES } from '../shared/documents.mjs';

const compress = promisify(gzip);
const decompress = promisify(gunzip);
const format = 1;
const checksum = (text) => createHash('sha256').update(text).digest('hex');
const lines = (text) => text.match(/[^\n]*\n|[^\n]+$/g) ?? [];

function editsBetween(before, after) {
  if (before === after) return [];
  const edits = [];
  let keep = 0;
  let removed = '';
  let added = '';
  function flush() {
    let start = 0;
    while (start < removed.length && start < added.length && removed[start] === added[start]) start++;
    let end = 0;
    while (end < removed.length - start && end < added.length - start
        && removed.at(-end - 1) === added.at(-end - 1)) end++;
    keep += start;
    const replaced = removed.slice(start, removed.length - end);
    const replacement = added.slice(start, added.length - end);
    if (replaced || replacement) {
      edits.push([keep, replaced, replacement]);
      keep = end;
    }
    removed = '';
    added = '';
  }

  const changes = diffArrays(lines(before), lines(after), { maxEditLength: 5_000, timeout: 200 });
  if (!changes) {
    removed = before;
    added = after;
  } else {
    for (const change of changes) {
      const text = change.value.join('');
      if (change.removed) removed += text;
      else if (change.added) added += text;
      else {
        flush();
        keep += text.length;
      }
    }
  }
  flush();
  return edits;
}

export function applyVersionDelta(delta, source, reverse = false) {
  const before = reverse ? delta.after : delta.before;
  const after = reverse ? delta.before : delta.after;
  if (delta.format !== format || !Array.isArray(delta.edits) || checksum(source) !== before) {
    throw new Error('版本差异的起点校验失败。');
  }
  const pieces = [];
  let cursor = 0;
  for (const [keep, oldText, newText] of delta.edits) {
    const [removed, inserted] = reverse ? [newText, oldText] : [oldText, newText];
    const start = cursor + keep;
    if (!Number.isSafeInteger(keep) || keep < 0 || start > source.length
        || typeof removed !== 'string' || typeof inserted !== 'string' || !source.startsWith(removed, start)) {
      throw new Error('版本差异的记录无效。');
    }
    pieces.push(source.slice(cursor, start), inserted);
    cursor = start + removed.length;
  }
  pieces.push(source.slice(cursor));
  const result = pieces.join('');
  if (checksum(result) !== after) throw new Error('版本差异的还原结果校验失败。');
  return result;
}

export async function encodeVersionDelta(from, before, to, after) {
  const delta = { format, from, to, before: checksum(before), after: checksum(after), edits: editsBetween(before, after) };
  if (applyVersionDelta(delta, before) !== after || applyVersionDelta(delta, after, true) !== before) {
    throw new Error('版本差异无法无损还原。');
  }
  return compress(JSON.stringify(delta));
}

export async function decodeVersionDelta(bytes) {
  const json = await decompress(bytes, { maxOutputLength: 12 * MAX_FILE_BYTES + 1024 * 1024 });
  return JSON.parse(json.toString('utf8'));
}
