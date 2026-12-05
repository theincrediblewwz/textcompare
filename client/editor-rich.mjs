import { exampleSetup } from 'prosemirror-example-setup';
import { defaultMarkdownParser, defaultMarkdownSerializer, schema } from 'prosemirror-markdown';
import { EditorState } from 'prosemirror-state';
import { EditorView } from 'prosemirror-view';
import { hasMathPreview, renderMarkdown } from '../shared/markdown-preview.mjs';
import { richSource } from '../shared/rich-source.mjs';

export function createRichEditor(parent, source, onInput) {
  // The rich surface renders a document tree. Use the virtualized source surface for longer drafts.
  if (source.length > 200_000) {
    throw new Error('这篇长文可在分栏模式中继续编辑和实时预览。所见即所得模式适用于较短的文档。');
  }
  const original = defaultMarkdownParser.parse(source);
  const preview = renderMarkdown(source);
  if (hasMathPreview(preview)) {
    throw new Error('含 LaTeX 公式的文档可在分栏模式中编辑和预览。');
  }
  if (preview !== renderMarkdown(defaultMarkdownSerializer.serialize(original))) {
    throw new Error('这篇 Markdown 包含表格或其他富文本无法原样表示的内容。请继续用分栏模式编辑。');
  }

  const view = new EditorView(parent, {
    state: EditorState.create({ schema, doc: original, plugins: exampleSetup({ schema, floatingMenu: false }) }),
    attributes: { 'aria-label': '所见即所得编辑区' },
    dispatchTransaction(transaction) {
      view.updateState(view.state.apply(transaction));
      if (transaction.docChanged) onInput();
    },
  });
  return {
    changed: () => !view.state.doc.eq(original),
    read: () => richSource(source, original, view.state.doc),
    focus: () => view.focus(),
    destroy: () => view.destroy(),
  };
}
