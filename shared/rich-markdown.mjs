import { tex } from '@mdit/plugin-tex';
import MarkdownIt from 'markdown-it';
import { MarkdownParser, MarkdownSerializer, defaultMarkdownParser, defaultMarkdownSerializer, schema as basic } from 'prosemirror-markdown';
import { Schema } from 'prosemirror-model';
import { MAX_FILE_BYTES } from './documents.mjs';
import { lineOffsets, markdownStructure } from './markdown-structure.mjs';
import { deepHeadings, headingAttributes, headingLevel } from './markdown-headings.mjs';
import { richSource } from './rich-source.mjs';

function formulaSpec(inline) {
  return {
    inline, group: inline ? 'inline' : 'block', atom: true,
    attrs: { latex: { default: '' }, delimiter: { default: inline ? '$' : '$$' }, compact: { default: false } },
    toDOM: ({ attrs }) => [inline ? 'span' : 'div', { 'data-latex': attrs.latex, 'data-delimiter': attrs.delimiter }, attrs.latex],
    parseDOM: [{
      tag: `${inline ? 'span' : 'div'}[data-latex]`,
      getAttrs: (dom) => ({ latex: dom.dataset.latex, delimiter: dom.dataset.delimiter }),
    }],
  };
}

const heading = basic.spec.nodes.get('heading');
const nodes = basic.spec.nodes.update('heading', {
  ...heading, content: 'inline*',
  toDOM: ({ attrs: { level } }) => level > 6 ? ['div', headingAttributes(level), 0] : [`h${level}`, { 'data-heading-level': level }, 0],
  parseDOM: [...heading.parseDOM, {
    tag: 'div[data-heading-level]',
    getAttrs(dom) {
      const level = Number(dom.getAttribute('data-heading-level'));
      return Number.isSafeInteger(level) && level > 6 && level <= MAX_FILE_BYTES ? { level } : false;
    },
  }],
})
  .addBefore('text', 'math_inline', formulaSpec(true)).append({
    math_block: formulaSpec(false),
    markdown_table: {
      group: 'block', atom: true, attrs: { source: { default: '' } },
      toDOM: ({ attrs }) => ['pre', { 'data-markdown-table': '' }, attrs.source],
      parseDOM: [{ tag: 'pre[data-markdown-table]', getAttrs: (dom) => ({ source: dom.textContent }) }],
    },
  });
export const richSchema = new Schema({
  nodes,
  marks: basic.spec.marks.addToEnd('strike', { parseDOM: [{ tag: 's' }, { tag: 'del' }], toDOM: () => ['s', 0] }),
});

const tokenizer = new MarkdownIt('commonmark', { html: false }).enable(['table', 'strikethrough']).use(deepHeadings)
  .use(tex, { delimiters: 'all', render: () => '' });
tokenizer.core.ruler.after('block', 'rich_blocks', (state) => {
  const result = [];
  let offsets;
  const tokens = state.tokens;
  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index];
    if (token.type === 'fence' && token.info.trim() === 'math') token.type = 'math_block';
    if (token.type === 'table_open') {
      offsets ??= lineOffsets(state.src);
      const [from, to] = token.map;
      token.type = 'markdown_table';
      token.nesting = 0;
      token.content = state.src.slice(offsets[from], offsets[to] ?? state.src.length).replace(/\n$/, '');
      while (tokens[index + 1]?.type !== 'table_close') index++;
      index++;
    }
    result.push(token);
  }
  state.tokens = result;
});

const mathAttrs = (token) => ({
  latex: token.content.trim(), delimiter: token.markup,
  compact: token.map?.[1] - token.map?.[0] === 1,
});
export const richParser = new MarkdownParser(richSchema, tokenizer, {
  ...defaultMarkdownParser.tokens,
  heading: { block: 'heading', getAttrs: (token) => ({ level: headingLevel(token) }) },
  math_inline: { node: 'math_inline', getAttrs: mathAttrs },
  math_block: { node: 'math_block', getAttrs: mathAttrs },
  markdown_table: { node: 'markdown_table', getAttrs: (token) => ({ source: token.content }) },
  s: { mark: 'strike' },
});

export const richSerializer = new MarkdownSerializer({
  ...defaultMarkdownSerializer.nodes,
  math_inline(state, { attrs: { latex, delimiter } }) {
    state.text(delimiter === '\\(' ? `\\(${latex}\\)` : `$${latex}$`, false);
  },
  math_block(state, node) {
    const { latex, delimiter, compact } = node.attrs;
    const space = compact && !latex.includes('\n') ? '' : '\n';
    if (delimiter === '\\[') state.text(`\\[${space}${latex}${space}\\]`, false);
    else if (delimiter === '$$') state.text(`$$${space}${latex}${space}$$`, false);
    else {
      let fence = delimiter;
      for (const match of latex.matchAll(/^\s*(`{3,}|~{3,})\s*$/gm)) {
        if (match[1][0] === fence[0] && match[1].length >= fence.length) fence = match[1] + fence[0];
      }
      state.text(`${fence}math\n${latex}\n${fence}`, false);
    }
    state.closeBlock(node);
  },
  markdown_table(state, node) {
    state.text(node.attrs.source, false);
    state.closeBlock(node);
  },
}, { ...defaultMarkdownSerializer.marks, strike: { open: '~~', close: '~~', mixable: true } },
{ escapeExtraCharacters: /\$/g });

export function writeRichMarkdown(source, original, draft) {
  if (original.eq(draft)) return source;
  const { blocks } = markdownStructure(source);
  const serialize = (nodes) => richSerializer.serialize(richSchema.topNodeType.create(null, nodes));
  if (!blocks.length) {
    const prefix = source && !/\n\s*\n$/.test(source) ? source + '\n\n' : source;
    return prefix + richSerializer.serialize(draft);
  }
  return richSource(source, original, draft, { blocks, serialize });
}
