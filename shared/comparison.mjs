import { diffArrays } from 'diff';
import { documentTitle } from './documents.mjs';

function splitLines(text) {
  const normalized = text.replace(/\r\n?/g, '\n');
  const finalNewline = normalized.endsWith('\n');
  const content = finalNewline ? normalized.slice(0, -1) : normalized;
  return {
    lines: normalized === '' ? [] : content.split('\n'),
    finalNewline,
  };
}

function trimmedChanges(older, newer) {
  let start = 0;
  const sharedLength = Math.min(older.length, newer.length);
  while (start < sharedLength && older[start] === newer[start]) start++;
  let end = 0;
  while (end < sharedLength - start && older.at(-1 - end) === newer.at(-1 - end)) end++;
  return [
    { value: older.slice(0, start) },
    { value: older.slice(start, older.length - end), removed: true },
    { value: newer.slice(start, newer.length - end), added: true },
    { value: older.slice(older.length - end) },
  ].filter((part) => part.value.length);
}

export function compareDocuments(older, newer, { includeRows = true, changesOnly = false } = {}) {
  const left = splitLines(older.text);
  const right = splitLines(newer.text);
  const preciseChanges = diffArrays(left.lines, right.lines, { timeout: 450, maxEditLength: 5000 });
  const changes = preciseChanges ?? trimmedChanges(left.lines, right.lines);
  const rows = [];
  const sections = [];
  let previousLine = 0;
  let nextLine = 0;
  let removedCount = 0;
  let addedCount = 0;
  let heading = '正文';
  let fence;
  let section;
  let pending;

  function flush() {
    if (!pending) return;
    const { removed, added } = pending;
    if (!section) {
      section = { heading, removed: [], added: [] };
      sections.push(section);
    }
    for (const line of removed) section.removed.push(line);
    for (const line of added) section.added.push(line);

    if (includeRows) {
      for (let row = 0; row < Math.max(removed.length, added.length); row++) {
        rows.push({
          older: removed[row] ? { ...removed[row], kind: 'removed' } : null,
          newer: added[row] ? { ...added[row], kind: 'added' } : null,
        });
      }
    }
    pending = undefined;
  }

  for (const change of changes) {
    if (change.removed || change.added) {
      pending ??= { removed: [], added: [] };
      for (const text of change.value) {
        if (change.removed) {
          removedCount++;
          pending.removed.push({ text, number: ++previousLine });
        } else {
          addedCount++;
          pending.added.push({ text, number: ++nextLine });
        }
      }
      continue;
    }

    flush();
    for (const text of change.value) {
      previousLine++;
      nextLine++;
      const marker = text.match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
      if (marker) {
        if (!fence) fence = marker[1];
        else if (marker[1][0] === fence[0] && marker[1].length >= fence.length && !marker[2].trim()) fence = undefined;
      }
      const match = !fence && text.match(/^ {0,3}#+[ \t]+(.+?)\s*#*\s*$/);
      if (match) {
        heading = match[1];
        section = undefined;
      }
      if (includeRows && !changesOnly) {
        rows.push({ older: { text, number: previousLine }, newer: { text, number: nextLine } });
      }
    }
  }
  flush();

  return {
    rows,
    report: {
      title: documentTitle(newer),
      older: older.name,
      newer: newer.name,
      addedCount,
      removedCount,
      sections,
      finalNewline: left.finalNewline === right.finalNewline ? null : right.finalNewline,
      coarse: !preciseChanges,
    },
  };
}

function escapeMarkdown(text) {
  return text.replace(/[\\`*_{}\[\]<>#|]/g, '\\$&');
}

function groupRuns(lines) {
  const runs = [];
  for (const line of lines) {
    const run = runs.at(-1);
    if (run?.at(-1).number === line.number - 1) run.push(line);
    else runs.push([line]);
  }
  return runs;
}

function markdownChanges(lines, side) {
  return groupRuns(lines).flatMap((run) => {
    const first = run[0].number;
    const last = run.at(-1).number;
    const location = first === last ? `第 ${first} 行` : `第 ${first}–${last} 行`;
    const content = run.map((line) => line.text).join('\n');
    let fenceLength = 3;
    for (const match of content.matchAll(/`+/g)) fenceLength = Math.max(fenceLength, match[0].length + 1);
    const fence = '`'.repeat(fenceLength);
    return [`${side}${location}`, '', `${fence}text`, content, fence, ''];
  });
}

export function reportMarkdown(report) {
  const markdown = [
    `# ${escapeMarkdown(report.title)} · 差异报告`, '',
    `- 旧版：${escapeMarkdown(report.older)}`,
    `- 新版：${escapeMarkdown(report.newer)}`,
    `- 新增 ${report.addedCount} 行 · 删除 ${report.removedCount} 行`,
  ];
  if (report.version) {
    markdown.push(`- 版本：v${report.baseVersion ?? report.version - 1} → v${report.version}`);
    markdown.push(`- 时间：${report.createdAt}`);
  }
  markdown.push('');

  if (report.coarse) markdown.push('改动较多，部分内容按整段展示。', '');
  if (!report.sections.length && report.finalNewline === null) markdown.push('两份文档的内容一致。', '');
  for (const section of report.sections) {
    markdown.push(`## ${escapeMarkdown(section.heading)}`, '');
    if (section.added.length) markdown.push('### 新增', '', ...markdownChanges(section.added, '新版'));
    if (section.removed.length) markdown.push('### 删除', '', ...markdownChanges(section.removed, '旧版'));
  }
  if (report.finalNewline !== null) {
    markdown.push('## 文件末尾', '', report.finalNewline ? '新增末尾换行。' : '删除末尾换行。', '');
  }
  return `${markdown.join('\n').trimEnd()}\n`;
}
