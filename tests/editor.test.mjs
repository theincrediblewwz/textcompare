import assert from 'node:assert/strict';
import test from 'node:test';
import { defaultMarkdownParser, schema } from 'prosemirror-markdown';
import { EditorState } from 'prosemirror-state';
import { createPreviewLayout, hasMathPreview, renderMarkdown } from '../shared/markdown-preview.mjs';
import { richSource } from '../shared/rich-source.mjs';

test('preview chunks preserve complete lists, tables, fenced code and safe rendering', () => {
  const piece = '# Section\n\n- Entry\n  - Nested\n\n| A | B |\n| - | - |\n| 1 | 2 |\n\n```js\n<script>\n```\n\nSee [notes][ref].\n\n';
  const text = piece.repeat(48) + '<script>alert(1)</script>\n\n[ref]: https://example.com/old\n';
  const prepare = createPreviewLayout();
  const preview = prepare(text);
  const chunks = preview.layout.map((_, index) => preview.render(index));
  assert.ok(chunks.length > 1);
  assert.equal(chunks.join(''), renderMarkdown(text));
  assert.match(chunks.join(''), /<table>/);
  assert.doesNotMatch(chunks.join(''), /<script>/);
  const edited = prepare(text.replace('# Section', '# Update'));
  assert.notEqual(edited.layout[0].id, preview.layout[0].id);
  assert.equal(edited.layout[1].id, preview.layout[1].id);
  const linksChanged = prepare(text.replace('example.com/old', 'example.com/new'));
  assert.notEqual(linksChanged.layout[1].id, preview.layout[1].id);
  assert.match(linksChanged.render(1), /href="https:\/\/example\.com\/new"/);
});

test('formula-heavy previews typeset by requested section and preserve literal delimiters in code', () => {
  const equations = ['Use $x^2$ and \\(y^3\\).', '`$currency$` \n', '$$\n\\begin{aligned}z &= 1\\end{aligned}\n$$',
    '\\[y=x\\]', '```math\na=b\n```'];
  const piece = equations.join('\n\n') + '\n\n';
  const rendered = [];
  const preview = createPreviewLayout((latex, display) => {
    rendered.push([latex.trim(), display]);
    return '<span class="rendered-formula"></span>';
  })(piece.repeat(100));
  assert.ok(preview.layout.length > 30);
  assert.equal(rendered.length, 0);
  const last = preview.render(preview.layout.length - 1);
  assert.match(last, /rendered-formula/);
  assert.match(last, /<code>\$currency\$<\/code>/);
  assert.ok(rendered.some(([latex, display]) => display && latex === 'a=b'));
  assert.ok(rendered.some(([latex, display]) => !display && latex === 'y^3'));
  assert.ok(rendered.length < 20);
  assert.ok(hasMathPreview(renderMarkdown(piece)));
  assert.equal(hasMathPreview(renderMarkdown('`$currency$`')), false);
});

test('editing one rich-text block preserves the untouched source markers and spacing', () => {
  const source = '# 论文\n\n## 摘要\n\n原有段落。\n\n- 第一项\n- 第二项\n\n## 归档\n后续章节。\n';
  const original = defaultMarkdownParser.parse(source);
  const state = EditorState.create({ schema, doc: original });
  const changed = state.tr.replaceWith(0, original.firstChild.nodeSize, schema.nodes.heading.create({ level: 1 }, schema.text('论文新标题'))).doc;
  assert.equal(richSource(source, original, original), source);
  assert.equal(richSource(source, original, changed), source.replace('# 论文', '# 论文新标题'));
});
