import { markdown } from '@codemirror/lang-markdown';
import { foldEffect, foldedRanges, unfoldEffect } from '@codemirror/language';
import { basicSetup, EditorView } from 'codemirror';
import { DOCUMENT_EXTENSIONS, MAX_FILE_BYTES } from '../shared/documents.mjs';
import { headingAtLine, markdownStructure, removeSection } from '../shared/markdown-structure.mjs';
import { createOutline } from './editor-outline.mjs';
import { lumenTransfers } from './lumen-view.mjs';
import { action, api, downloadText, fileInput, h, readDocument } from './ui.mjs';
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
  const status = h('div', { class: 'notice writing-notice', role: 'status', hidden: true });
  const versionLabel = h('p', { class: 'writing-version muted' });
  const dirtyLabel = h('span', { class: 'writing-dirty muted', role: 'status' });
  const fileName = h('input', {
    type: 'text', value: record.name, maxlength: '255', 'aria-label': '文档文件名',
    spellcheck: 'false', autocomplete: 'off',
  });
  let rich;
  let mindMap;
  let mode = 'split';
  let modeRequest = 0;
  let outlineOpen = false;
  let syncTimer;
  let activeLine = 1;
  let activeHeading;
  let movingCaret = false;
  let copyingDraft = false;
  let outlineFolds = [];
  let structure;
  let structuredText;
  let edited = record.text !== record.savedText || record.name !== record.savedName;
  let disposed = false;
  let saving = false;
  let exporting = false;
  const branchUndo = [];
  const livePreview = createWritingPreview(preview, (message) => notify(message, true));
  const nonce = document.querySelector('meta[name="style-nonce"]')?.content ?? '';
  const editor = new EditorView({
    doc: record.text,
    parent: sourcePane,
    extensions: [
      basicSetup, markdown(), editorTheme, EditorView.lineWrapping, EditorView.cspNonce.of(nonce),
      EditorView.contentAttributes.of({ 'aria-label': 'Markdown 源码编辑区', spellcheck: 'false' }),
      EditorView.updateListener.of((update) => {
        if (update.docChanged) {
          outlineFolds = outlineFolds.map(({ from, to }) => ({
            from: update.changes.mapPos(from, 1), to: update.changes.mapPos(to, -1),
          }));
          updateDirty();
          if (mode === 'split') livePreview.update(update.state.doc);
        }
        if (mode === 'split' && !movingCaret && !copyingDraft && (update.docChanged || update.selectionSet)) {
          activeLine = update.state.doc.lineAt(update.state.selection.main.head).number;
          scheduleSync();
        }
      }),
    ],
  });
  let sourceSnapshot = { doc: editor.state.doc, text: record.text };

  function sourceText() {
    const { doc } = editor.state;
    if (doc.eq(sourceSnapshot.doc)) return sourceSnapshot.text;
    const current = doc.toString();
    return sourceSnapshot.text.includes('\r\n') && !/(?<!\r)\n/.test(sourceSnapshot.text)
      ? current.replace(/\n/g, '\r\n') : current;
  }

  function replaceSource(text) {
    if (sourceText() === text) return;
    const before = editor.state.doc.toString();
    const after = text.replace(/\r\n|\r/g, '\n');
    let from = 0;
    let to = before.length;
    let end = after.length;
    while (from < to && from < end && before[from] === after[from]) from++;
    while (to > from && end > from && before[to - 1] === after[end - 1]) { to--; end--; }
    copyingDraft = true;
    try {
      if (from !== to || from !== end) editor.dispatch({ changes: { from, to, insert: after.slice(from, end) } });
    } finally {
      copyingDraft = false;
    }
    sourceSnapshot = { doc: editor.state.doc, text };
    updateDirty();
  }

  function readDraft() {
    const baseName = fileName.value.trim() || '未命名.md';
    const name = DOCUMENT_EXTENSIONS.test(baseName) ? baseName : baseName + '.md';
    return { name, text: rich ? rich.read() : sourceText() };
  }

  function notify(text, failed = false, control) {
    status.replaceChildren(text, ...(control ? [control] : []));
    status.hidden = !text;
    status.classList.toggle('error', failed);
  }

  function updateControls() {
    dirtyLabel.textContent = edited ? '尚未保存' : '';
    save.textContent = saving ? '正在保存…' : (record.id ? '保存为新版本' : '存为版本系列');
    save.disabled = saving;
    versionLabel.textContent = record.id
      ? `${record.title} · v${record.number}${record.number !== record.latest ? ` · 保存时与最新的 v${record.latest} 比较` : ''}`
      : record.lumenDraftId ? '来自 Lumen' : '';
    versionLabel.hidden = !record.id && !record.lumenDraftId;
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
  const mapPane = h('div', { class: 'writing-map-panel', hidden: true });
  const outline = createOutline({ onFold: foldHeadings, onJump: jumpToHeading });

  function syncDocument({ reveal = false, followPreview = false } = {}) {
    const draft = readDraft();
    if (rich) replaceSource(draft.text);
    if (draft.text !== structuredText) {
      structure = markdownStructure(draft.text);
      structuredText = draft.text;
    }
    const previous = activeHeading;
    activeHeading = headingAtLine(structure.headings, activeLine);
    if (reveal) outline.reveal(activeHeading);
    if (outlineOpen && mode !== 'map') outline.update(structure);
    if (mode === 'split' && followPreview && previous?.key !== activeHeading?.key) {
      livePreview.place((activeHeading?.line ?? 0) + 1);
    }
    mindMap?.update(draft.text, structure, draft.name, activeHeading?.key, branchUndo.at(-1)?.after === draft.text);
  }

  function scheduleSync() {
    clearTimeout(syncTimer);
    syncTimer = setTimeout(() => syncDocument({ followPreview: true }), 95);
  }

  function foldHeadings(headings) {
    if (mode === 'rich') {
      rich.fold(headings.map(({ headerTo, to }) => ({ from: headerTo, to })));
      return;
    }
    const state = editor.state;
    const { doc } = state;
    const existing = foldedRanges(state);
    const next = headings.map(({ afterLine, endLine }) => ({
      from: doc.line(Math.min(afterLine, doc.lines)).to,
      to: doc.line(Math.min(endLine, doc.lines)).to,
    })).filter(({ from, to }) => from < to);
    const key = ({ from, to }) => from + ':' + to;
    const desired = new Set(next.map(key));
    const effects = outlineFolds.filter((range) => !desired.has(key(range))).map((range) => unfoldEffect.of(range));
    for (const range of next) {
      let matches = false;
      existing.between(range.from, range.to, (from, to) => { matches ||= range.from === from && range.to === to; });
      if (!matches) effects.push(foldEffect.of(range));
    }
    outlineFolds = next;
    if (effects.length) editor.dispatch({ effects });
  }

  function jumpToHeading(heading) {
    activeLine = (heading?.line ?? 0) + 1;
    syncDocument({ reveal: true });
    if (mode === 'rich') {
      rich.place(activeLine, true);
      return;
    }
    placeSplit();
  }

  function placeSplit() {
    const { state } = editor;
    const line = state.doc.line(Math.min(activeLine, state.doc.lines));
    const marker = /^ {0,3}#{1,6}[ \t]+/.exec(line.text);
    const position = line.from + (marker?.[0].length ?? 0);
    const effects = [EditorView.scrollIntoView(position, { y: 'start', yMargin: 10 })];
    foldedRanges(state).between(position, position, (from, to) => {
      if (from < position && to >= position) effects.push(unfoldEffect.of({ from, to }));
    });
    movingCaret = true;
    try {
      editor.dispatch({ selection: { anchor: position }, effects });
    } finally {
      movingCaret = false;
    }
    editor.focus();
    livePreview.place((activeHeading?.line ?? 0) + 1);
  }

  function selectHeading(heading) {
    activeLine = (heading?.line ?? 0) + 1;
    syncDocument({ reveal: true });
  }

  function deleteBranch(heading) {
    if (!heading) return;
    const before = sourceText();
    const after = removeSection(before, heading);
    branchUndo.push({ after, from: heading.from, deleted: before.slice(heading.from, heading.to), line: heading.line + 1 });
    activeLine = (heading.parent?.line ?? Math.max(0, heading.line - 1)) + 1;
    replaceSource(after);
    syncDocument();
    notify('已删除分支，可撤销。');
  }

  function undoBranch() {
    const undo = branchUndo.at(-1);
    const text = sourceText();
    if (!undo || text !== undo.after) return;
    branchUndo.pop();
    replaceSource(text.slice(0, undo.from) + undo.deleted + text.slice(undo.from));
    activeLine = undo.line;
    syncDocument();
    notify('已恢复分支。');
  }

  function closeRich() {
    if (rich) {
      const text = rich.read();
      rich.destroy();
      rich = undefined;
      replaceSource(text);
    }
  }

  function displayMode(next) {
    mode = next;
    splitPanel.hidden = mode !== 'split';
    richPane.hidden = mode !== 'rich';
    mapPane.hidden = mode !== 'map';
    outline.pane.hidden = !outlineOpen || mode === 'map';
    outlineButton.hidden = mode === 'map';
    for (const [name, button] of modes) button.setAttribute('aria-pressed', String(name === mode));
  }

  async function changeMode(next, heading) {
    const request = ++modeRequest;
    if (mode === next) return;
    const button = modes.get(next);
    button.disabled = true;
    try {
      const module = next === 'rich' ? await import('./editor-rich.mjs')
        : next === 'map' && !mindMap ? await import('./mind-map.mjs') : undefined;
      if (disposed || request !== modeRequest) return;
      if (heading) activeLine = heading.line + 1;
      else if (rich) activeLine = rich.location();
      closeRich();
      clearTimeout(syncTimer);
      notify('');
      displayMode(next);
      if (next === 'split') {
        editor.requestMeasure();
        livePreview.update(editor.state.doc, 0);
        syncDocument({ reveal: true });
        placeSplit();
      } else {
        livePreview.pause();
        if (next === 'rich') {
          rich = module.createRichEditor(richPane, sourceText(), {
            onInput: () => { updateDirty(); scheduleSync(); },
            onPosition(line) {
              if (mode === 'rich') {
                activeLine = line;
                scheduleSync();
              }
            },
            typeset: livePreview.typeset,
            startLine: activeLine,
          });
        } else if (!mindMap) {
          mindMap = module.createMindMap({
            onSelect: selectHeading,
            onEdit: (target) => {
              selectHeading(target);
              void changeMode('rich', target);
            },
            onDelete: deleteBranch,
            onUndo: undoBranch,
            renderBody: livePreview.body,
          });
          mapPane.append(mindMap.element);
        }
        syncDocument({ reveal: true });
        if (next === 'map') mindMap.focus();
      }
    } catch (error) {
      if (request !== modeRequest || disposed) return;
      closeRich();
      richPane.replaceChildren();
      displayMode('split');
      editor.requestMeasure();
      livePreview.update(editor.state.doc, 0);
      notify(error.message, true);
    } finally {
      button.disabled = false;
    }
  }

  const modes = new Map([
    ['split', action('分栏', () => changeMode('split'), { kind: 'small' })],
    ['rich', action('所见即所得', () => changeMode('rich'), { kind: 'small' })],
    ['map', action('思维导图', () => changeMode('map'), { kind: 'small' })],
  ]);
  const outlineButton = action('目录', () => {
    outlineOpen = !outlineOpen;
    outlineButton.setAttribute('aria-pressed', String(outlineOpen));
    outline.pane.hidden = !outlineOpen;
    if (outlineOpen) syncDocument();
    if (mode === 'split') editor.requestMeasure();
  }, { kind: 'small' });
  outlineButton.setAttribute('aria-pressed', 'false');

  function validatedDraft() {
    const draft = readDraft();
    if (/[/\\\x00-\x1f]/.test(draft.name) || draft.name.length > 255) throw new Error('请输入有效的文档文件名。');
    if (new TextEncoder().encode(draft.text).length > MAX_FILE_BYTES) throw new Error('保存的 Markdown 文件需在 5 MB 以内。');
    return draft;
  }

  const exportMarkdown = action('导出 Markdown', async () => {
    if (exporting) return;
    try {
      const draft = validatedDraft();
      const name = draft.name.replace(DOCUMENT_EXTENSIONS, '').slice(0, 240) + '-导出.md';
      const output = { ...draft, name };
      const desktop = window.textCompareDesktop;
      const { id } = record;
      exporting = true;
      exportMarkdown.disabled = true;
      if (desktop?.saveMarkdown) {
        const saved = await desktop.saveMarkdown(output);
        if (!saved) return;
        const reveal = action('在 Finder 中显示', () => desktop.revealExport(), { kind: 'small' });
        try {
          if (id) await api(`/api/series/${id}/export-document`, output);
          notify(`已导出「${saved.filename}」${id ? '，系列的 Export 文件夹也有一份。' : '。'}`, false, reveal);
        } catch {
          notify(`已导出「${saved.filename}」。暂时无法在系列的 Export 文件夹保存副本。`, true, reveal);
        }
      } else {
        const filename = id ? (await api(`/api/series/${id}/export-document`, output)).filename : name;
        downloadText(filename, draft.text);
        notify(`已下载「${filename}」${id ? '，系列的 Export 文件夹也有一份。' : '。'}`);
      }
    } catch (error) {
      notify(error.message, true);
    } finally {
      exporting = false;
      exportMarkdown.disabled = false;
    }
  }, { symbol: 'download' });

  const sendToLumen = action(record.lumenDraftId ? '送回原白板' : '送到 Lumen', async () => {
    sendToLumen.disabled = true;
    try {
      const document = validatedDraft();
      notify('正在连接 Lumen…');
      if (record.lumenDraftId) {
        const sent = await api(`/api/lumen/inbox/${encodeURIComponent(record.lumenDraftId)}/return`, { document });
        if (!disposed) notify(sent.pending ? '已送回原白板，请在 Lumen 审阅修改。' : '这份稿件已处理或没有需要回传的正文改动。');
        return;
      }
      const sent = await api(lumenTransfers, {
        document, seriesId: record.id, sourceVersion: record.number, desktop: Boolean(window.textCompareDesktop),
      });
      if (disposed) return;
      const link = h('a', { class: 'button button-small', href: new URL(sent.comparisonUrl).hash }, '查看回传');
      notify(sent.confirmed ? '已送到 Lumen。完成编辑后，可从 Lumen 送回当前稿。'
        : 'Lumen 未确认收到。可在回传页面查看进度或重试。', !sent.confirmed, link);
    } catch (error) {
      if (!disposed) notify(error.message, true);
    } finally {
      sendToLumen.disabled = false;
    }
  });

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
        h('div', { class: 'writing-modes', role: 'group', 'aria-label': '编辑模式' }, [...modes.values()]),
      ),
      h('div', { class: 'actions writing-actions' },
        outlineButton,
        file,
        action('新建', () => actions.open({ name: '未命名.md', text: '' })),
        action('打开文件', () => file.click()),
        sendToLumen,
        exportMarkdown,
        record.compareSlot ? action('应用到对比', () => {
          try { actions.apply(validatedDraft()); } catch (error) { notify(error.message, true); }
        }) : null,
        save,
      ),
    ),
    status, h('div', { class: 'writing-body' }, outline.pane, splitPanel, richPane, mapPane),
  );

  fileName.addEventListener('input', () => { updateDirty(); scheduleSync(); });
  updateControls();
  displayMode('split');
  livePreview.update(editor.state.doc, 0);

  return {
    element,
    saved,
    readDraft,
    edited: () => edited,
    destroy() {
      disposed = true;
      clearTimeout(syncTimer);
      rich?.destroy();
      mindMap?.destroy();
      livePreview.destroy();
      editor.destroy();
    },
  };
}
