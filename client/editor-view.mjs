import { markdown } from '@codemirror/lang-markdown';
import { basicSetup, EditorView } from 'codemirror';
import { DOCUMENT_EXTENSIONS, MAX_FILE_BYTES } from '../shared/documents.mjs';
import { action, downloadText, fileInput, h, readDocument } from './ui.mjs';
import { createWritingPreview } from './writing-preview.mjs';

const editorTheme = EditorView.theme({
  '&': { height: '100%', backgroundColor: 'white', color: '#152039' },
  '.cm-scroller': { fontFamily: 'var(--mono)', fontSize: '15px', lineHeight: '1.75' },
  '.cm-content': { padding: '16px 0' },
  '.cm-line': { padding: '0 13px' },
  '.cm-gutters': { backgroundColor: '#f4f7fb', borderRight: '1px solid #d6e0ed', color: '#526179' },
  '.cm-activeLineGutter': { backgroundColor: '#e8effe' },
  '&.cm-focused': { outline: 'none' },
});

export function writingView(record, actions) {
  const sourcePane = h('div', { class: 'source-pane' });
  const preview = h('div', { class: 'writing-preview markdown-reading', 'aria-label': '实时预览', tabindex: '0' });
  preview.addEventListener('click', (event) => {
    if (event.target.closest('a')) event.preventDefault();
  });
  const richPane = h('div', { class: 'writing-rich markdown-reading', hidden: true });
  const status = h('p', { class: 'notice writing-notice', role: 'status', hidden: true });
  const versionLabel = h('p', { class: 'writing-version muted' });
  const dirtyLabel = h('span', { class: 'writing-dirty muted', role: 'status' });
  const fileName = h('input', {
    type: 'text', value: record.name, maxlength: '255', 'aria-label': '文档文件名',
    spellcheck: 'false', autocomplete: 'off',
  });
  let rich;
  let edited = record.text !== record.savedText || record.name !== record.savedName;
  let disposed = false;
  let saving = false;
  const livePreview = createWritingPreview(preview, (message) => notify(message, true));
  const nonce = document.querySelector('meta[name="style-nonce"]')?.content ?? '';
  const editor = new EditorView({
    doc: record.text,
    parent: sourcePane,
    extensions: [
      basicSetup, markdown(), editorTheme, EditorView.lineWrapping, EditorView.cspNonce.of(nonce),
      EditorView.contentAttributes.of({ 'aria-label': 'Markdown 源码编辑区', spellcheck: 'false' }),
      EditorView.updateListener.of((update) => {
        if (!update.docChanged) return;
        updateDirty();
        livePreview.update(update.state.doc);
      }),
    ],
  });
  const initialSource = editor.state.doc;

  function readDraft() {
    const baseName = fileName.value.trim() || '未命名.md';
    const name = DOCUMENT_EXTENSIONS.test(baseName) ? baseName : baseName + '.md';
    const current = editor.state.doc.toString();
    const source = editor.state.doc.eq(initialSource) ? record.text
      : (record.text.includes('\r\n') && !/(?<!\r)\n/.test(record.text) ? current.replace(/\n/g, '\r\n') : current);
    return { name, text: rich ? rich.read() : source };
  }

  function notify(text, failed = false) {
    status.textContent = text;
    status.hidden = !text;
    status.classList.toggle('error', failed);
  }

  function updateControls() {
    dirtyLabel.textContent = edited ? '尚未保存' : '';
    save.textContent = saving ? '正在保存…' : (record.id ? '保存为新版本' : '存为版本系列');
    save.disabled = saving;
    versionLabel.textContent = record.id
      ? `${record.title} · v${record.number}${record.number !== record.latest ? ` · 保存时与最新的 v${record.latest} 比较` : ''}`
      : '';
    versionLabel.hidden = !record.id;
  }

  function updateDirty() {
    if (edited) return;
    edited = true;
    updateControls();
  }

  const splitPanel = h('div', { class: 'writing-split' },
    h('section', { class: 'writing-column' }, h('h2', {}, 'Markdown 源码'), sourcePane),
    h('section', { class: 'writing-column' }, h('h2', {}, '实时预览'), preview),
  );

  const splitButton = action('分栏', () => {
    if (!rich) return;
    const text = rich.read();
    const changed = rich.changed();
    rich.destroy();
    rich = undefined;
    richPane.hidden = true;
    splitPanel.hidden = false;
    richButton.setAttribute('aria-pressed', 'false');
    splitButton.setAttribute('aria-pressed', 'true');
    if (changed) editor.dispatch({ changes: { from: 0, to: editor.state.doc.length, insert: text } });
    notify('');
    editor.requestMeasure();
    editor.focus();
    livePreview.update(editor.state.doc, 0);
  }, { kind: 'small' });
  splitButton.setAttribute('aria-pressed', 'true');

  const richButton = action('所见即所得', async () => {
    if (rich) return;
    richButton.disabled = true;
    try {
      const { createRichEditor } = await import('./editor-rich.mjs');
      if (disposed) return;
      rich = createRichEditor(richPane, readDraft().text, updateDirty);
      livePreview.pause();
      splitPanel.hidden = true;
      richPane.hidden = false;
      splitButton.setAttribute('aria-pressed', 'false');
      richButton.setAttribute('aria-pressed', 'true');
      notify('');
      rich.focus();
    } catch (error) {
      notify(error.message, true);
    } finally {
      richButton.disabled = false;
    }
  }, { kind: 'small' });
  richButton.setAttribute('aria-pressed', 'false');

  function validatedDraft() {
    const draft = readDraft();
    if (/[/\\\x00-\x1f]/.test(draft.name) || draft.name.length > 255) throw new Error('请输入有效的文档文件名。');
    if (new TextEncoder().encode(draft.text).length > MAX_FILE_BYTES) throw new Error('保存的 Markdown 文件需在 5 MB 以内。');
    return draft;
  }

  const save = action('保存为新版本', async () => {
    if (saving) return;
    try {
      const draft = validatedDraft();
      if (record.id && draft.name === record.savedName && draft.text === record.savedText) {
        edited = false;
        updateControls();
        notify('当前稿件与已保存版本一致。');
        return;
      }
      saving = true;
      updateControls();
      await actions.save(draft);
    } catch (error) {
      notify(error.message, true);
    } finally {
      saving = false;
      updateControls();
    }
  }, { kind: 'primary' });

  function saved(result, draft) {
    record.id = result.id;
    record.number = result.number;
    record.latest = result.number;
    record.title = result.title || record.title;
    record.savedText = draft.text;
    record.savedName = draft.name;
    const current = readDraft();
    edited = current.text !== draft.text || current.name !== draft.name;
    updateControls();
    notify(`已保存为 v${result.number}。`);
  }

  const file = fileInput('选择要编辑的 Markdown', async (item) => {
    try {
      actions.open(await readDocument(item));
    } catch (error) {
      notify(error.message, true);
    }
  });
  const element = h('section', {
    class: 'page writing-page',
    onkeydown: (event) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 's') {
        event.preventDefault();
        save.click();
      }
    },
  },
    h('header', { class: 'writing-heading' },
      h('div', { class: 'writing-identity' },
        h('div', { class: 'writing-name' }, h('h1', { class: 'sr-only' }, 'Markdown 编辑器'), fileName,
          h('div', { class: 'writing-caption' }, versionLabel, dirtyLabel)),
        h('div', { class: 'writing-modes', role: 'group', 'aria-label': '编辑模式' }, splitButton, richButton),
      ),
      h('div', { class: 'actions writing-actions' },
        file,
        action('新建', () => actions.open({ name: '未命名.md', text: '' })),
        action('打开文件', () => file.click()),
        action('下载 Markdown', () => {
          try {
            const draft = validatedDraft();
            downloadText(draft.name, draft.text);
          } catch (error) { notify(error.message, true); }
        }, { symbol: 'download' }),
        record.compareSlot ? action('应用到对比', () => {
          try { actions.apply(validatedDraft()); } catch (error) { notify(error.message, true); }
        }) : null,
        save,
      ),
    ),
    status, splitPanel, richPane,
  );

  fileName.addEventListener('input', updateDirty);
  updateControls();
  livePreview.update(editor.state.doc, 0);

  return {
    element,
    saved,
    readDraft,
    edited: () => edited,
    destroy() {
      disposed = true;
      livePreview.destroy();
      rich?.destroy();
      editor.destroy();
    },
  };
}
