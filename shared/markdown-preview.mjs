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

export function createPreviewLayout(renderMath = renderMathSource) {
  const blockParser = createParser(renderMath);
  const inlineParser = createParser(renderMath);
  blockParser.core.ruler.enableOnly(blocksOnly);
  inlineParser.core.ruler.disable(blocksOnly);
  let previous = new Map();
  let previousReferences;
  let nextId = 0;

  return (text) => {
    const environment = {};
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
      layout.push({ id, height: Math.max(32, (lastLine - (firstLine ?? lastLine)) * 24 + blocks * 10) });
      sections.push({ tokens: tokens.slice(start, index + 1), parsed: false });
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
