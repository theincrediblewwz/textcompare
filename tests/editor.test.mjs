import assert from 'node:assert/strict';
import test from 'node:test';
import { EditorState } from 'prosemirror-state';
import { createHeadingPreview, createPreviewLayout, hasMathPreview, renderMarkdown } from '../shared/markdown-preview.mjs';
import { branchPath, layoutTree } from '../shared/lumen-tree-layout.mjs';
import { fitToBounds, interpolateViewport, zoomAtPoint } from '../shared/lumen-camera.mjs';
import { headingAtLine, markdownStructure, removeSection, richSections, sectionBody } from '../shared/markdown-structure.mjs';
import { richParser, richSchema as schema, richSerializer, typedFormulaTransaction, writeRichMarkdown } from '../shared/rich-markdown.mjs';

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

test('adding or deleting a paragraph does not invalidate later editor preview chunks', () => {
  const source = Array.from({ length: 44 }, (_item, index) => `# 小节 ${index}\n\n公式 $x_${index}$。\n\n`).join('');
  const prepare = createPreviewLayout(undefined, { headingAnchors: true });
  const initial = prepare(source);
  const tail = initial.layout.at(-1);
  const added = prepare(source.replace('# 小节 2', '新增说明。\n\n# 小节 2'));
  assert.equal(added.layout.at(-1).id, tail.id);
  assert.equal(added.layout.at(-1).firstLine, tail.firstLine + 2);
  for (const chunk of initial.layout.slice(1)) assert.ok(added.layout.some(({ id }) => id === chunk.id));
  assert.match(added.render(0), /data-heading-level="1"/);
  const restored = prepare(source);
  assert.equal(restored.layout.at(-1).id, tail.id);
  assert.equal(restored.layout.at(-1).firstLine, tail.firstLine);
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

test('bare LaTeX is typeset in headings, prose and tables without consuming nearby words', () => {
  const source = String.raw`## 估计\varphi_s^{(0)}的余项

范数 H_1和H^2，源项F_{j,s}和G_s。 See H_1 and H^2 today.

比较 x≥0、|x|^{1/3}、(x+1)^2、f'(x) 与 \sqrt[3]{8}。

| 估计 | 公式 |
| --- | --- |
| 上界 | a \le \frac{x_{i}^{\alpha}}{2} |

已有 \(y^3\) 与 $z_i$。
`;
  const formulas = [];
  const preview = createPreviewLayout((latex) => {
    const index = formulas.push(latex.trim());
    return `<math data-formula="${index}"></math>`;
  }, { headingAnchors: true })(source);
  assert.equal(formulas.length, 0);
  const html = preview.render(0);
  assert.deepEqual(formulas, [String.raw`\varphi_s^{(0)}`, 'H_1', 'H^2', 'F_{j,s}', 'G_s', 'H_1', 'H^2',
    'x≥0', '|x|^{1/3}', '(x+1)^2', "f'(x)", String.raw`\sqrt[3]{8}`, String.raw`a \le \frac{x_{i}^{\alpha}}{2}`, 'y^3', 'z_i']);
  assert.match(html, /See <math[^>]*><\/math> and <math[^>]*><\/math> today\./);
  assert.match(html, /<td><math/);
});

test('bare math detection skips code, links, paths, identifiers and escaped symbols', () => {
  const source = [
    String.raw`snake_case file_1.md H_1.md src/H_1 H\_1 H\^2 \\alpha_x \Users\name`,
    '[H_1](https://example.com/H_1) ![H^2](sample_1.png) lumen://board?key=H^2',
    '`H_1` and _TS_',
    '```tex\nH^2\n```',
  ].join('\n\n');
  assert.equal(hasMathPreview(renderMarkdown(source)), false);
  assert.match(renderMarkdown(source), /<a href="https:\/\/example\.com\/H_1">H_1<\/a>/);
  const document = richParser.parse(source);
  document.descendants((node) => assert.notEqual(node.type.name, 'math_inline'));
});

test('mind-map headings render inline formulas while keeping links and images out of the node button', () => {
  const heading = createHeadingPreview();
  const html = heading('估计 H_1、$H^2$ 与 [参考](https://example.com) ![图片](example.png)');
  assert.equal((html.match(/data-preview-math/g) ?? []).length, 2);
  assert.match(html, /参考 图片/);
  assert.doesNotMatch(html, /<(?:a|img)\b/);
  assert.equal(heading('普通标题与 `H_1`'), '');
});

test('rich editing preserves bare LaTeX source when editing surrounding text', () => {
  const source = String.raw`## 估计\varphi_s^{(0)}

范数 H_1 和 H^2。转义 H\_1 和 H\^2。
`;
  const original = richParser.parse(source);
  assert.equal(original.firstChild.lastChild.type.name, 'math_inline');
  assert.equal(original.lastChild.child(1).attrs.latex, 'H_1');
  assert.equal(original.lastChild.child(3).attrs.latex, 'H^2');
  assert.equal(writeRichMarkdown(source, original, original), source);
  const state = EditorState.create({ schema, doc: original });
  const changed = state.tr.insertText('常用', original.firstChild.nodeSize + 1).doc;
  const saved = writeRichMarkdown(source, original, changed);
  assert.equal(saved, source.replace('范数', '常用范数'));
  assert.ok(richParser.parse(saved).eq(changed));
});

test('editing one rich-text block preserves the untouched source markers and spacing', () => {
  const source = '# 论文\n\n## 摘要\n\n原有段落。\n\n- 第一项\n- 第二项\n\n## 归档\n后续章节。\n';
  const original = richParser.parse(source);
  const state = EditorState.create({ schema, doc: original });
  const changed = state.tr.replaceWith(0, original.firstChild.nodeSize, schema.nodes.heading.create({ level: 1 }, schema.text('论文新标题'))).doc;
  assert.equal(writeRichMarkdown(source, original, original), source);
  assert.equal(writeRichMarkdown(source, original, changed), source.replace('# 论文', '# 论文新标题'));
});

test('rich formulas remain editable atoms in headings, paragraphs and display math without changing surrounding Markdown', () => {
  const source = [
    '# 参数 $x$',
    '用 \\(y^2\\) 和 **粗体**。',
    '\\[\\frac{1}{3}\\]',
    '```math\nw=2\n```'.replaceAll('\n', '\r\n'),
    '| a | b |\r\n| - | - |\r\n| 1 | 2 |',
    '- 原有列表\r\n- 第二项',
  ].join('\r\n\r\n') + '\r\n';
  const original = richParser.parse(source);
  assert.equal(original.firstChild.lastChild.type.name, 'math_inline');
  assert.equal(original.child(1).child(1).attrs.delimiter, '\\(');
  assert.equal(original.child(3).attrs.delimiter, '```');
  assert.equal(original.child(4).type.name, 'markdown_table');
  assert.ok(richParser.parse(richSerializer.serialize(original)).eq(original));
  const formula = original.child(2);
  const state = EditorState.create({ schema, doc: original });
  const position = original.child(0).nodeSize + original.child(1).nodeSize;
  const changed = state.tr.setNodeMarkup(position, undefined, { ...formula.attrs, latex: '\\frac{2}{3}' }).doc;
  assert.equal(writeRichMarkdown(source, original, changed), source.replace('\\frac{1}{3}', '\\frac{2}{3}'));
});

test('heading trees ignore literal hashes, keep skipped levels and remove exactly a selected subtree', () => {
  const intro = '论文前言\r\n\r\n';
  const start = '# 总章\r\n父节点的正文。\n\n';
  const kept = '## 保留\r\n\r\n$$\r\n# 字面量\r\n$$\r\n\r\n';
  const deleted = '## 删除\r\n本节点。\r\n\r\n#### 子节点\r\n子内容。\r\n\r\n';
  const end = '## 另一兄弟\r\n\r\n```markdown\r\n# 示例\r\n```\r\n';
  const source = intro + start + kept + deleted + end;
  const tree = markdownStructure(source);
  assert.equal(tree.headings.length, 5);
  const parent = tree.roots[0];
  assert.deepEqual(parent.children.map(({ title }) => title), ['保留', '删除', '另一兄弟']);
  assert.equal(parent.children[1].children[0].level, 4);
  assert.equal(removeSection(source, parent.children[1]), intro + start + kept + end);
  assert.equal(sectionBody(source, tree), intro);
  assert.equal(sectionBody(source, tree, parent), '父节点的正文。\n\n');
  assert.equal(sectionBody(source, tree, parent.children[1]), '本节点。\r\n\r\n');
  const child = parent.children[1].children[0];
  assert.equal(sectionBody(source, tree, child), '子内容。\r\n\r\n');
  assert.equal(headingAtLine(tree.headings, child.line + 2), child);
});

test('deep headings share a tree and semantic levels in preview and rich editing', () => {
  const level12 = '#'.repeat(12);
  const level30 = '#'.repeat(30);
  const branch = `${level12} 建模 $x$ ###\r\n\r\n本层正文。\r\n\r\n`;
  const child = `${level30} 求解\r\n\r\n保留模型。\r\n\r\n`;
  const source = '# 论文\r\n\r\n' + branch + child + `${level12} 讨论\r\n\r\n`
    + '```md\r\n' + level30 + ' 代码示例\r\n```\r\n\r\n'
    + '$$\r\n' + level30 + ' 公式源码\r\n$$\r\n\r\n'
    + level12 + '没有空格\r\n\r\n    ' + level12 + ' 缩进代码\r\n';
  const tree = markdownStructure(source);
  assert.deepEqual(tree.headings.map(({ level, title }) => [level, title]), [[1, '论文'], [12, '建模 $x$'], [30, '求解'], [12, '讨论']]);
  assert.equal(tree.headings[2].parent, tree.headings[1]);
  assert.equal(sectionBody(source, tree, tree.headings[1]), '\r\n本层正文。\r\n\r\n');
  assert.equal(removeSection(source, tree.headings[1]), source.replace(branch + child, ''));

  const layout = createPreviewLayout(undefined, { headingAnchors: true })(source);
  const html = layout.layout.map((_, index) => layout.render(index)).join('');
  assert.match(html, /role="heading" aria-level="30" data-heading-level="30" data-preview-line="\d+">求解/);
  assert.doesNotMatch(html, /<h(?:12|30)>/);
  const original = richParser.parse(source);
  assert.equal(original.child(1).attrs.level, 12);
  assert.equal(original.child(1).lastChild.type.name, 'math_inline');
  const state = EditorState.create({ schema, doc: original });
  const position = original.child(0).nodeSize + original.child(1).nodeSize + original.child(2).nodeSize;
  const draft = state.tr.insertText('过程', position + 3).doc;
  assert.equal(writeRichMarkdown(source, original, draft), source.replace('求解', '求解过程'));
  assert.ok(richParser.parse(richSerializer.serialize(original)).eq(original));
});

test('camera zoom keeps the pointer fixed and fits the board around its center', () => {
  const from = { x: 280, y: 146, zoom: 1 };
  const anchor = { x: 515, y: 312 };
  const to = zoomAtPoint(from, anchor, 2.1);
  const middle = interpolateViewport(from, to, 0.43);
  for (const { x, y, zoom } of [middle, to]) {
    assert.ok(Math.abs((anchor.x - x) / zoom - 235) < 0.001);
    assert.ok(Math.abs((anchor.y - y) / zoom - 166) < 0.001);
  }
  const size = { width: 1200, height: 800 };
  assert.deepEqual(fitToBounds({ x: 100, y: -100, w: 800, h: 480 }, size), { x: 100, y: 260, zoom: 1 });
});

test('large braced branches keep their small curls and connect at every child in any order', () => {
  const path = branchPath({ x: 100, y: 90 }, [
    { x: 165, y: 850 }, { x: 160, y: 50 }, { x: 160, y: 90 }, { x: 172, y: 170 },
  ]);
  assert.match(path, /^M 100,90 C 112,90 112,90 124,90/);
  assert.match(path, /M 148,50 Q 136,50 136,62/);
  assert.match(path, /V 838 Q 136,850 148,850/);
  assert.match(path, /M 148,850 H 165 M 148,50 H 160 M 124,90 H 160 M 136,170 H 172$/);
});

test('long rich sections rejoin without rewriting and Lumen right layout separates branches', () => {
  const source = Array.from({ length: 180 }, (_, index) => `# ${index}\n\n普通正文\n\n$$\nx^2\n$$\n\n`).join('');
  const segments = richSections(source, markdownStructure(source));
  assert.ok(segments.length > 25);
  assert.equal(segments.map((part) => part.source).join(''), source);
  const leaf = () => ({ w: 160, h: 50, children: [] });
  const left = { w: 160, h: 50, children: [leaf(), leaf()] };
  const right = leaf();
  const root = { w: 180, h: 50, children: [left, right] };
  const { positions } = layoutTree(root);
  assert.equal(positions.get(left).x, positions.get(right).x);
  assert.ok(positions.get(left.children[1]).y + left.h < positions.get(right).y);
});

test('vertical map layout keeps natural sizes and separates variable-width sibling subtrees', () => {
  const child = { w: 480, h: 170, children: [] };
  const a = { w: 90, h: 240, children: [child] };
  const b = { w: 220, h: 60, children: [] };
  const root = { w: 360, h: 88, children: [a, b] };
  const { positions, width, height } = layoutTree(root, { vertical: true });
  assert.equal(positions.get(a).y, positions.get(b).y);
  assert.ok(positions.get(a).y > root.h);
  assert.ok(positions.get(child).y > positions.get(a).y + a.h);
  assert.ok(positions.get(b).x > positions.get(child).x + child.w);
  assert.equal(positions.get(b).x + b.w, width);
  assert.equal(positions.get(child).y + child.h, height);
});

test('direct bare math becomes editable inline math without changing the Markdown source', () => {
  const original = richParser.parse('正文');
  const raw = ' x^2 + y^2 和 \\frac{1}{2} 。';
  let state = EditorState.create({ schema, doc: original });
  state = state.apply(state.tr.insertText(raw, 3));
  const typed = state.apply(typedFormulaTransaction(state, original));
  assert.equal(typed.doc.firstChild.childCount, 5);
  assert.equal(typed.doc.firstChild.child(1).type.name, 'math_inline');
  assert.equal(writeRichMarkdown('正文', original, typed.doc), '正文' + raw);
  assert.equal(typedFormulaTransaction(typed, original), undefined);
  const code = state.apply(state.tr.addMark(1, state.doc.content.size - 1, schema.marks.code.create()));
  assert.equal(typedFormulaTransaction(code, original), undefined);
});
