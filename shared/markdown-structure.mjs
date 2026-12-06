import { createBlockParser } from './markdown-preview.mjs';
import { headingLevel } from './markdown-headings.mjs';

const parser = createBlockParser();

export function lineOffsets(source) {
  const offsets = [0];
  for (const line of source.matchAll(/\r\n|\r|\n/g)) offsets.push(line.index + line[0].length);
  return offsets;
}

export function markdownStructure(source) {
  const environment = {};
  const tokens = parser.parse(source, environment);
  const offsets = lineOffsets(source);
  const offset = (line) => offsets[line] ?? source.length;
  const blocks = [];
  const headings = [];
  const roots = [];
  const literalLines = [];
  const ancestors = [];
  const occurrences = new Map();
  for (const [index, token] of tokens.entries()) {
    if (token.map && ['fence', 'code_block', 'math_block'].includes(token.type)) literalLines.push(token.map);
    if (token.level !== 0 || !token.map || token.nesting < 0) continue;
    const [line, afterLine] = token.map;
    const block = { from: offset(line), to: offset(afterLine), line, afterLine };
    blocks.push(block);
    if (token.type !== 'heading_open') continue;

    const level = headingLevel(token);
    while (ancestors.at(-1)?.level >= level) {
      const ancestor = ancestors.pop();
      ancestor.to = block.from;
      ancestor.endLine = line;
    }
    const parent = ancestors.at(-1);
    const title = tokens[index + 1].content;
    const prefix = `${parent?.key ?? ''}/${level}/${title.length}:${title}`;
    const occurrence = occurrences.get(prefix) ?? 0;
    occurrences.set(prefix, occurrence + 1);
    const heading = {
      ...block, key: `${prefix}/${occurrence}`, level, title, depth: (parent?.depth ?? -1) + 1,
      parent, children: [], headerTo: block.to, bodyTo: source.length,
      to: source.length, endLine: offsets.length,
    };
    block.heading = true;
    if (headings.length) headings.at(-1).bodyTo = heading.from;
    (parent?.children ?? roots).push(heading);
    headings.push(heading);
    ancestors.push(heading);
  }
  return { blocks, headings, roots, literalLines, references: environment.references };
}

export function headingAtLine(headings, line) {
  let first = 0;
  let last = headings.length;
  while (first < last) {
    const index = Math.floor((first + last) / 2);
    if (headings[index].line < line) first = index + 1;
    else last = index;
  }
  return headings[first - 1];
}

export function sectionBody(source, structure, heading) {
  return source.slice(heading?.headerTo ?? 0, heading?.bodyTo ?? structure.headings[0]?.from ?? source.length);
}

export function richSections(source, structure) {
  if (source.length < 45_000 && structure.blocks.length < 100) {
    return [{ source, height: 42 }];
  }
  const sections = [];
  let from = 0;
  let firstLine = 0;
  let blocks = 0;
  for (const block of structure.blocks) {
    if (blocks >= 14 || (blocks >= 8 && block.heading) || (blocks && block.from - from >= 14_000)) {
      sections.push({ source: source.slice(from, block.from), height: Math.max(42, (block.line - firstLine) * 22) });
      from = block.from;
      firstLine = block.line;
      blocks = 0;
    }
    blocks++;
  }
  sections.push({ source: source.slice(from), height: Math.max(42, (lineOffsets(source.slice(from)).length - 1) * 22) });
  return sections;
}

export function removeSection(source, heading) {
  return source.slice(0, heading.from) + source.slice(heading.to);
}
