import { tex } from '@mdit/plugin-tex';
import MarkdownIt from 'markdown-it';
import { bareMath } from './bare-math.mjs';
import { deepHeadings, headingLevel } from './markdown-headings.mjs';

const blocksPerChunk = 12;
const sourceMarker = 'data-preview-math';
const blocksOnly = ['normalize', 'block', 'strip_references'];

function createParser(render) {
  return new MarkdownIt({ html: false, linkify: true }).use(deepHeadings).use(tex, {
    delimiters: 'all', mathFence: true, render,
  }).use(bareMath);
}

function renderMathSource(content, display) {
  const tag = display ? 'pre' : 'code';
  return `<${tag} ${sourceMarker}>${sourceParser.utils.escapeHtml(content.trim())}</${tag}>`;
}
const sourceParser = createParser(renderMathSource);

// The rich-text compatibility check needs to know where formulas are, without loading KaTeX.
export function renderMarkdown(text) {
  return sourceParser.render(text);
}

export function hasMathPreview(html) {
  return html.includes(` ${sourceMarker}>`);
}

export function createHeadingPreview(render = renderMathSource) {
  const parser = createParser(render);
  // A mind-map heading is inside a button, so only show link labels and image descriptions.
  parser.renderer.rules.link_open = parser.renderer.rules.link_close = () => '';
  parser.renderer.rules.image = (tokens, index) => parser.utils.escapeHtml(tokens[index].content);
  return (text, references) => {
    const environment = { references };
    const [{ children }] = parser.parseInline(text, environment);
    if (!children.some((token) => token.type === 'math_inline')) return '';
    return parser.renderer.renderInline(children, parser.options, environment);
  };
}

export function createBlockParser(render = renderMathSource) {
  const parser = createParser(render);
  parser.core.ruler.enableOnly(blocksOnly);
  return parser;
}

function renderBlocks(tokens, source, offsets) {
  const blocks = [];
  let start = 0;
  let depth = 0;
  let firstLine;
  let lastLine = 0;
  for (const [index, token] of tokens.entries()) {
    if (token.map) {
      firstLine ??= token.map[0];
      lastLine = Math.max(lastLine, token.map[1]);
    }
    depth += token.nesting;
    if (depth) continue;
    const raw = firstLine === undefined ? '' : source.slice(offsets[firstLine], offsets[lastLine] ?? source.length);
    blocks.push({ raw, start, end: index + 1, firstLine, lastLine });
    start = index + 1;
    firstLine = undefined;
    lastLine = 0;
  }
  return blocks;
}

function chunkStarts(blocks, previous, previousStarts) {
  if (!blocks.length) return [];
  if (blocks.length === previous.length) return previousStarts;
  const common = Math.min(blocks.length, previous.length);
  let prefix = 0;
  let suffix = 0;
  while (prefix < common && blocks[prefix].raw === previous[prefix].raw) prefix++;
  while (suffix < common - prefix && blocks.at(-1 - suffix).raw === previous.at(-1 - suffix).raw) suffix++;

  // Retain boundaries on either side so a new paragraph does not shift every later chunk.
  const boundaries = previousStarts.slice(1).flatMap((index) => {
    if (index >= previous.length - suffix) return [index + blocks.length - previous.length];
    return index <= prefix ? [index] : [];
  });
  const starts = [0];
  for (const boundary of [...boundaries, blocks.length]) {
    for (let next = starts.at(-1) + blocksPerChunk; next < boundary; next += blocksPerChunk) starts.push(next);
    if (boundary > starts.at(-1) && boundary < blocks.length) starts.push(boundary);
  }
  return starts;
}

export function createPreviewLayout(renderMath = renderMathSource, { headingAnchors = false } = {}) {
  const blockParser = createBlockParser(renderMath);
  const inlineParser = createParser(renderMath);
  inlineParser.core.ruler.disable(blocksOnly);
  if (headingAnchors) {
    const mathBlock = inlineParser.renderer.rules.math_block;
    inlineParser.renderer.rules.math_block = (tokens, index, ...args) => {
      const line = tokens[index].attrGet('data-preview-line');
      const html = mathBlock(tokens, index, ...args);
      return line === null ? html : `<div data-preview-line="${line}">${html}</div>`;
    };
  }
  let previous = new Map();
  let previousBlocks = [];
  let previousStarts = [];
  let previousReferences;
  let nextId = 0;

  return (text, referencesFromDocument) => {
    const environment = referencesFromDocument ? { references: { ...referencesFromDocument } } : {};
    const document = new blockParser.core.State(text, blockParser, environment);
    blockParser.core.process(document);
    const { src, tokens } = document;
    const references = JSON.stringify(environment.references);
    if (references !== previousReferences) previous.clear();
    previousReferences = references;

    const offsets = [0];
    for (let newline = src.indexOf('\n'); newline !== -1; newline = src.indexOf('\n', newline + 1)) {
      offsets.push(newline + 1);
    }
    const blocks = renderBlocks(tokens, src, offsets);
    const starts = headingAnchors ? chunkStarts(blocks, previousBlocks, previousStarts)
      : blocks.flatMap((_block, index) => index % blocksPerChunk === 0 ? [index] : []);
    if (headingAnchors) {
      previousBlocks = blocks;
      previousStarts = starts;
    }
    const current = new Map();
    const layout = [];
    const sections = [];
    for (const [index, start] of starts.entries()) {
      const end = starts[index + 1] ?? blocks.length;
      const section = blocks.slice(start, end);
      const firstLine = section.find((block) => block.firstLine !== undefined)?.firstLine;
      const lastLine = Math.max(...section.map((block) => block.lastLine));
      const raw = firstLine === undefined ? '' : src.slice(offsets[firstLine], offsets[lastLine] ?? src.length);
      const id = current.get(raw) ?? previous.get(raw) ?? nextId++;
      current.set(raw, id);
      layout.push({ id, firstLine: firstLine ?? 0, lastLine, height: Math.max(32, (lastLine - (firstLine ?? lastLine)) * 24 + section.length * 10) });
      sections.push({ tokens: tokens.slice(section[0].start, section.at(-1).end), firstLine: firstLine ?? 0, parsed: false });
    }
    previous = current;

    return {
      layout,
      render(index) {
        const section = sections[index];
        if (!section.parsed) {
          if (headingAnchors) {
            for (const token of section.tokens) {
              if (token.type === 'heading_open') token.attrSet('data-heading-level', String(headingLevel(token)));
              if (token.level === 0 && token.map) token.attrSet('data-preview-line', String(token.map[0] - section.firstLine));
            }
          }
          const inline = new inlineParser.core.State('', inlineParser, environment);
          inline.tokens = section.tokens;
          inlineParser.core.process(inline);
          section.parsed = true;
        }
        return inlineParser.renderer.render(section.tokens, inlineParser.options, environment);
      },
    };
  };
}
