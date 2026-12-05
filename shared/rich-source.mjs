import MarkdownIt from 'markdown-it';
import { defaultMarkdownSerializer } from 'prosemirror-markdown';
import { renderMarkdown } from './markdown-preview.mjs';

const parser = new MarkdownIt('commonmark', { html: false });

export function richSource(source, original, edited) {
  if (original.eq(edited)) return source;
  const canonical = defaultMarkdownSerializer.serialize(edited);
  const newline = source.includes('\r\n') && !/(?<!\r)\n/.test(source) ? '\r\n' : '\n';
  const keepEnding = (text) => text && /[\r\n]$/.test(source) ? text + newline : text;
  const offsets = [0];
  for (const match of source.matchAll(/\r\n|\r|\n/g)) offsets.push(match.index + match[0].length);
  const ranges = parser.parse(source, {}).filter((token) => token.level === 0 && token.map && token.nesting >= 0);
  if (ranges.length !== original.childCount) return keepEnding(canonical.replace(/\n/g, newline));

  const originalNodes = new Map();
  original.forEach((node, _offset, index) => {
    const [start, end] = ranges[index].map;
    const from = offsets[start];
    const block = source.slice(from, offsets[end] ?? source.length).replace(/(?:\r\n|\r|\n)+$/, '');
    originalNodes.set(node, { index, from, to: from + block.length, text: block });
  });
  const pieces = [];
  let previous;
  edited.forEach((node) => {
    const current = originalNodes.get(node);
    if (previous && current && previous.index + 1 === current.index) pieces.push(source.slice(previous.to, current.from));
    else if (pieces.length) pieces.push(newline + newline);
    else if (current?.index === 0) pieces.push(source.slice(0, current.from));
    if (current) pieces.push(current.text);
    else pieces.push(defaultMarkdownSerializer.serialize(edited.type.create(null, node)).replace(/\n/g, newline));
    previous = current;
  });
  const candidate = pieces.join('');
  return keepEnding(renderMarkdown(candidate) === renderMarkdown(canonical) ? candidate : canonical.replace(/\n/g, newline));
}
