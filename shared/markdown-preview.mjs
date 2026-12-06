import { tex } from '@mdit/plugin-tex';
import MarkdownIt from 'markdown-it';

const blocksPerChunk = 12;
const sourceMarker = 'data-preview-math';
const blocksOnly = ['normalize', 'block', 'strip_references'];

function createParser(render) {
  return new MarkdownIt({ html: false, linkify: true }).use(tex, {
    delimiters: 'all', mathFence: true, render,
  });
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

export function createBlockParser(render = renderMathSource) {
  const parser = createParser(render);
  parser.core.ruler.enableOnly(blocksOnly);
  return parser;
}

export function createPreviewLayout(renderMath = renderMathSource, { headingAnchors = false } = {}) {
  const blockParser = createBlockParser(renderMath);
  const inlineParser = createParser(renderMath);
  inlineParser.core.ruler.disable(blocksOnly);
  let previous = new Map();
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
    const current = new Map();
    const layout = [];
    const sections = [];
    let start = 0;
    let firstLine;
    let lastLine = 0;
    let depth = 0;
    let blocks = 0;
    for (let index = 0; index < tokens.length; index++) {
      const token = tokens[index];
      if (token.map) {
        firstLine ??= token.map[0];
        lastLine = Math.max(lastLine, token.map[1]);
      }
      depth += token.nesting;
      if (depth) continue;
      blocks++;
      if (blocks < blocksPerChunk && index < tokens.length - 1) continue;

      const raw = firstLine === undefined ? '' : src.slice(offsets[firstLine], offsets[lastLine] ?? src.length);
      const id = current.get(raw) ?? previous.get(raw) ?? nextId++;
      current.set(raw, id);
      layout.push({ id, firstLine: firstLine ?? 0, lastLine, height: Math.max(32, (lastLine - (firstLine ?? lastLine)) * 24 + blocks * 10) });
      sections.push({ tokens: tokens.slice(start, index + 1), firstLine: firstLine ?? 0, parsed: false });
      start = index + 1;
      firstLine = undefined;
      lastLine = 0;
      blocks = 0;
    }
    previous = current;

    return {
      layout,
      render(index) {
        const section = sections[index];
        if (!section.parsed) {
          if (headingAnchors) {
            for (const token of section.tokens) {
              if (token.level === 0 && token.type === 'heading_open') token.attrSet('data-preview-line', String(token.map[0] - section.firstLine));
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
