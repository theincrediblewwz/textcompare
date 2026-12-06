import { markdown } from '@codemirror/lang-markdown';
import { foldEffect, foldedRanges, foldService, unfoldEffect } from '@codemirror/language';
import { basicSetup, EditorView } from 'codemirror';
import { DOCUMENT_EXTENSIONS, MAX_FILE_BYTES } from '../shared/documents.mjs';
import { numericHeading } from '../shared/markdown-headings.mjs';
import { headingAtLine, markdownStructure, removeSection } from '../shared/markdown-structure.mjs';
import { createOutline } from './editor-outline.mjs';
import { draftRecovery } from './editor-drafts.mjs';
import { lumenTransfers } from './lumen-view.mjs';
import { action, api, bindDropTarget, downloadText, dropFile, fileInput, h, readDocument } from './ui.mjs';
import { createWritingPreview } from './writing-preview.mjs';

const writingMarker = '【】';
const writingPrompt = '只处理待编辑 Markdown 中的第一对【】。按其中的提示写正文，用正文替换整对括号和提示。其余内容一字不改，只输出修改后的完整 Markdown。';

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
  let applyingFolds = false;
  let outlineFolds = [];
  let structure;
  let structuredText;
  let disposed = false;
  let saving = false;
  let exporting = false;
  let openingFile = 0;
  const branchUndo = [];
  const sourceStructures = new WeakMap();
  const livePreview = createWritingPreview(preview, (message) => notify(message, true));
  const nonce = document.querySelector('meta[name="style-nonce"]')?.content ?? '';

  function sourceStructure(doc) {
    if (!sourceStructures.has(doc)) {
      const model = markdownStructure(doc.toString());
      model.atFoldLine = new Map(model.headings.map((heading) => [heading.afterLine, heading]));
      sourceStructures.set(doc, model);
    }
    return sourceStructures.get(doc);
  }

  function foldRange(doc, { afterLine, endLine }) {
    return { from: doc.line(afterLine).to, to: doc.line(Math.min(endLine, doc.lines)).to };
  }

  function isLiteralLine(doc, number) {
    return sourceStructure(doc).literalLines.some(([from, to]) => from < number && number <= to);
  }

  const editor = new EditorView({
    doc: record.text,
    parent: sourcePane,
    extensions: [
      basicSetup, markdown(), editorTheme, EditorView.lineWrapping, EditorView.cspNonce.of(nonce),
      foldService.of((state, start) => {
        const line = state.doc.lineAt(start);
        if (!/^ {0,3}(?:#+(?:[ \t]|$)|[-=]+[ \t]*$)/.test(line.text)) return null;
        const heading = sourceStructure(state.doc).atFoldLine.get(line.number);
        if (!heading) return null;
        const range = foldRange(state.doc, heading);
        return range.from < range.to ? range : null;
      }),
      EditorView.contentAttributes.of({ 'aria-label': 'Markdown 源码编辑区', spellcheck: 'false' }),
      EditorView.inputHandler.of((view, from, to, text) => {
        if (text !== ' ' || from !== to || view.composing || view.state.selection.ranges.length !== 1) return false;
        const { doc } = view.state;
        const line = doc.lineAt(from);
        const match = numericHeading.exec(doc.sliceString(line.from, from) + text);
        if (!match || isLiteralLine(doc, line.number)) return false;
        const insert = match[1] + '#'.repeat(Number(match[2])) + ' ';
        view.dispatch({
          changes: { from: line.from, to, insert }, selection: { anchor: line.from + insert.length },
          scrollIntoView: true, userEvent: 'input.type',
        });
        return true;
      }),
      EditorView.updateListener.of((update) => {
        if (update.docChanged) {
          outlineFolds = outlineFolds.map(({ from, to }) => ({
            from: update.changes.mapPos(from, 1), to: update.changes.mapPos(to, -1),
          }));
          if (!copyingDraft) actions.changed();
          if (mode === 'split') livePreview.update(update.state.doc);
        }
        if (mode === 'split' && !movingCaret && !copyingDraft && (update.docChanged || update.selectionSet)) {
          activeLine = update.state.doc.lineAt(update.state.selection.main.head).number;
          scheduleSync();
        }
        if (!applyingFolds && !movingCaret && mode === 'split' && update.transactions.some((transaction) => (
          transaction.effects.some((effect) => effect.is(foldEffect) || effect.is(unfoldEffect))
        ))) queueMicrotask(syncSourceFolds);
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
  }

  function snapshot() { return { name: fileName.value, text: rich ? rich.read() : sourceText() }; }

  function readDraft() {
    const draft = snapshot();
    const baseName = draft.name.trim() || '未命名.md';
    return { name: DOCUMENT_EXTENSIONS.test(baseName) ? baseName : baseName + '.md', text: draft.text };
  }

  function notify(text, failed = false, control) {
    status.replaceChildren(text, ...(control ? [control] : []));
    status.hidden = !text;
    status.classList.toggle('error', failed);
  }

  function updateControls() {
    save.textContent = saving ? '正在保存…' : (record.id ? '保存为新版本' : '保存到系列');
    save.disabled = saving;
    versionLabel.textContent = record.id
      ? `${record.title} · v${record.number}${record.number !== record.latest ? ` · 保存时与最新的 v${record.latest} 比较` : ''}`
      : record.lumenDraftId ? '来自 Lumen' : '';
    versionLabel.hidden = !record.id && !record.lumenDraftId;
  }

  function draftStatus(state, message) {
    const labels = {
      ready: '草稿自动保存', pending: '正在备份草稿…', saved: '草稿已自动保存', restored: '已恢复自动保存的草稿',
      conflict: '另一窗口已更新，这份稿件已另存为备份', error: '草稿备份失败',
    };
    dirtyLabel.textContent = message && state === 'error' ? `${labels.error} · ${message}` : labels[state];
    dirtyLabel.classList.toggle('draft-save-error', state === 'error');
  }

  const splitPanel = h('div', { class: 'writing-split' },
    h('section', { class: 'writing-column' }, h('h2', {}, 'Markdown 源码'), sourcePane),
    h('section', { class: 'writing-column' }, h('h2', {}, '实时预览'), preview),
  );
  const mapPane = h('div', { class: 'writing-map-panel', hidden: true });
  const outline = createOutline({ onFold: foldHeadings, onJump: jumpToHeading });

  function foldPreference() { return `textcompare:editor-folds:${actions.key()}`; }

  function saveFolds(headings) {
    try {
      if (headings.length) localStorage.setItem(foldPreference(), JSON.stringify(headings.map(({ key }) => key)));
      else localStorage.removeItem(foldPreference());
    } catch { /* Folding remains available when browser preferences cannot be stored. */ }
  }

  function syncDocument({ reveal = false, followPreview = false } = {}) {
    const draft = readDraft();
    if (rich) replaceSource(draft.text);
    if (draft.text !== structuredText) {
      structure = draft.text.includes('\r') ? markdownStructure(draft.text) : sourceStructure(editor.state.doc);
      structuredText = draft.text;
    }
    const previous = activeHeading;
    activeHeading = headingAtLine(structure.headings, activeLine);
    outline.update(structure);
    if (reveal) outline.reveal(activeHeading);
    if (mode === 'split' && followPreview && previous?.line !== activeHeading?.line) {
      livePreview.place((activeHeading?.line ?? 0) + 1);
    }
    mindMap?.update(draft.text, structure, draft.name, activeHeading?.key, branchUndo.at(-1)?.after === draft.text);
  }

  function scheduleSync() {
    clearTimeout(syncTimer);
    syncTimer = setTimeout(() => syncDocument({ followPreview: true }), 95);
  }

  function foldHeadings(headings) {
    if (!structure) return;
    saveFolds(headings);
    if (mode === 'rich') {
      rich?.fold(headings, structure.headings);
      return;
    }
    const state = editor.state;
    const { doc } = state;
    const existing = foldedRanges(state);
    const next = headings.map((heading) => foldRange(doc, heading)).filter(({ from, to }) => from < to);
    const key = ({ from, to }) => from + ':' + to;
    const desired = new Set(next.map(key));
    const effects = outlineFolds.filter((range) => !desired.has(key(range))).map((range) => unfoldEffect.of(range));
    for (const range of next) {
      let matches = false;
      existing.between(range.from, range.to, (from, to) => { matches ||= range.from === from && range.to === to; });
      if (!matches) effects.push(foldEffect.of(range));
    }
    outlineFolds = next;
    if (effects.length) {
      applyingFolds = true;
      try { editor.dispatch({ effects }); }
      finally { applyingFolds = false; }
    }
  }

  function syncSourceFolds() {
    if (disposed || mode !== 'split') return;
    const { state } = editor;
    const { doc } = state;
    const model = sourceStructure(doc);
    const keys = new Set();
    foldedRanges(state).between(0, doc.length, (from, to) => {
      const heading = model.atFoldLine.get(doc.lineAt(from).number);
      if (heading && heading.to > heading.headerTo && foldRange(doc, heading).to === to) keys.add(heading.key);
    });
    syncDocument();
    outline.setFolds(keys);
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
    const marker = /^ {0,3}#+[ \t]+/.exec(line.text);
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
    actions.changed();
    syncDocument();
    notify('已删除分支，可撤销。');
  }

  function undoBranch() {
    const undo = branchUndo.at(-1);
    const text = sourceText();
    if (!undo || text !== undo.after) return;
    branchUndo.pop();
    replaceSource(text.slice(0, undo.from) + undo.deleted + text.slice(undo.from));
    actions.changed();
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
    writingTools.hidden = mode === 'map';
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
        syncDocument({ reveal: Boolean(heading) });
        const hidden = outline.currentFolds().find((item) => activeLine > item.afterLine && activeLine <= item.endLine);
        if (hidden) activeLine = hidden.line + 1;
        foldHeadings(outline.currentFolds());
        placeSplit();
      } else {
        livePreview.pause();
        if (next === 'rich') {
          rich = module.createRichEditor(richPane, sourceText(), {
            onInput: () => { actions.changed(); scheduleSync(); },
            onHeadingLevel: chooseHeadingLevel,
            onToggleHeading: (key) => {
              const target = structure.headings.find((item) => item.key === key);
              if (!target) return;
              activeLine = target.line + 1;
              outline.toggle(target);
            },
            onPosition(line) {
              if (mode === 'rich') {
                activeLine = line;
                scheduleSync();
              }
            },
            typeset: livePreview.typeset,
            renderBody: livePreview.body,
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
            renderHeading: livePreview.heading,
          });
          mapPane.append(mindMap.element);
        }
        syncDocument({ reveal: Boolean(heading) });
        foldHeadings(outline.currentFolds());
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
    if (outlineOpen) { syncDocument(); outline.paint(); }
    if (mode === 'split') editor.requestMeasure();
  }, { kind: 'small' });
  outlineButton.setAttribute('aria-pressed', 'false');

  const insertMarker = action('插入【】', () => {
    if (mode === 'rich') {
      rich?.insertMarker(writingMarker);
    } else {
      const position = editor.state.selection.main.head;
      editor.dispatch({ changes: { from: position, insert: writingMarker },
        selection: { anchor: position + 1 }, scrollIntoView: true, userEvent: 'input' });
      editor.focus();
    }
  }, { kind: 'small', title: '在光标处插入写作标记' });
  const copyPrompt = action('复制 Prompt', async () => {
    try {
      await navigator.clipboard.writeText(writingPrompt);
      notify('已复制 Prompt。');
    } catch {
      notify('暂时无法复制 Prompt，请检查剪贴板权限后重试。', true);
    }
  }, { kind: 'small' });
  const headingInput = h('input', {
    type: 'number', required: true, min: 1, max: MAX_FILE_BYTES - 1, step: 1, 'aria-label': '标题层级',
  });
  const headingIssue = h('p', { class: 'notice error dialog-error', role: 'alert', hidden: true });
  const headingDialog = h('dialog', { class: 'dialog', 'aria-labelledby': 'heading-level-title' },
    h('form', { class: 'dialog-form', onsubmit: (event) => {
      event.preventDefault();
      const level = headingInput.valueAsNumber;
      if (!(mode === 'rich' ? rich?.setHeading(level) : setSourceHeading(level))) {
        headingIssue.textContent = '请把光标放在正文或标题中，再设置层级。';
        headingIssue.hidden = false;
        return;
      }
      headingDialog.close();
      if (mode === 'rich') rich.focus();
      else editor.focus();
    } },
    h('h2', { id: 'heading-level-title' }, '设置标题层级'),
    h('label', { class: 'field' }, '标题层级', headingInput),
    h('p', { class: 'muted' }, '也可以在行首输入 #30 并按空格，直接生成 30 级标题。'),
    headingIssue,
    h('div', { class: 'dialog-footer' }, action('取消', () => headingDialog.close()),
      h('button', { class: 'button button-primary', type: 'submit' }, '应用')),
    ));

  function sourceHeadingAtCaret() {
    const { doc, selection } = editor.state;
    const head = selection.main.head;
    const line = doc.lineAt(head);
    const heading = sourceStructure(doc).headings.find((item) => item.line < line.number && line.number <= item.afterLine);
    return { doc, head, line, heading };
  }

  function setSourceHeading(level) {
    const { doc, head, line, heading } = sourceHeadingAtCaret();
    if (isLiteralLine(doc, line.number)) return false;
    const title = heading ? doc.line(heading.line + 1) : line;
    const prefix = /^( {0,3})(?:#+(?:[ \t]+|$))?/.exec(title.text);
    const insert = prefix[1] + '#'.repeat(level) + ' ';
    const changes = [{ from: title.from, to: title.from + prefix[0].length, insert }];
    if (heading?.afterLine === title.number + 1) {
      const underline = doc.line(heading.afterLine);
      if (/^ {0,3}(?:=+|-+)[ \t]*$/.test(underline.text)) changes.push({ from: title.to, to: underline.to });
    }
    const offset = Math.max(0, Math.min(head, title.to) - title.from - prefix[0].length);
    editor.dispatch({ changes, selection: { anchor: title.from + insert.length + offset },
      scrollIntoView: true, userEvent: 'input' });
    return true;
  }

  function chooseHeadingLevel() {
    headingInput.value = String((mode === 'rich' ? rich?.headingLevel() : sourceHeadingAtCaret().heading?.level) ?? 1);
    headingIssue.hidden = true;
    headingDialog.showModal();
    headingInput.select();
  }

  const writingTools = h('div', { class: 'writing-more-group', role: 'group', 'aria-label': '写作工具' },
    action('标题层级…', chooseHeadingLevel), insertMarker, copyPrompt);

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
    updateControls();
    saveFolds(outline.currentFolds());
    notify(result.storageWarning ?? `已保存为 v${result.number}。`, Boolean(result.storageWarning));
  }

  function restore(document) {
    const previousMode = mode;
    closeRich();
    if (previousMode === 'rich') displayMode('split');
    fileName.value = document.name;
    replaceSource(document.text);
    activeLine = 1;
    actions.changed();
    syncDocument();
    notify('已恢复备份，可以继续编辑。');
    if (previousMode === 'rich') void changeMode('rich');
  }

  const recovery = draftRecovery({ key: actions.key, flush: actions.flush, restore: actions.restore, openDraft: actions.openDraft });

  async function openFile(item) {
    const request = ++openingFile;
    try {
      const document = await readDocument(item);
      if (!disposed && request === openingFile) await actions.open(document);
    } catch (error) {
      if (!disposed && request === openingFile) notify(error.message, true);
    }
  }
  const file = fileInput('选择要编辑的 Markdown', openFile);
  const moreToggle = h('summary', { class: 'button button-secondary' }, '更多',
    h('span', { 'aria-hidden': 'true', class: 'writing-more-arrow' }, '⌄'));
  const more = h('details', { class: 'writing-more' }, moreToggle,
    h('div', { class: 'writing-more-panel', 'aria-label': '更多编辑操作', role: 'group',
      onclick: (event) => { if (event.target.closest('button')) more.open = false; } },
    h('div', { class: 'writing-more-group', role: 'group', 'aria-label': '文件与备份' },
      action('新建', () => actions.open({ name: '未命名.md', text: '' })),
      action('打开文件', () => file.click()), recovery.button),
    writingTools,
    h('div', { class: 'writing-more-group', role: 'group', 'aria-label': '应用联动' }, sendToLumen)),
  );
  function dismissMore(event) {
    if (more.open && !more.contains(event.target)) more.open = false;
  }
  document.addEventListener('pointerdown', dismissMore);
  more.addEventListener('focusout', (event) => {
    if (event.relatedTarget && !more.contains(event.relatedTarget)) more.open = false;
  });
  more.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape' || !more.open) return;
    event.preventDefault();
    more.open = false;
    moreToggle.focus();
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
        outlineButton, file, exportMarkdown,
        record.compareSlot ? action('应用到对比', () => {
          try { actions.apply(validatedDraft()); } catch (error) { notify(error.message, true); }
        }) : null,
        save, more,
      ),
    ),
    status, h('div', { class: 'writing-body' }, outline.pane, splitPanel, richPane, mapPane,
      h('div', { class: 'writing-drop-prompt', 'aria-hidden': 'true' }, h('span', {}, '松开以打开文档'))),
    recovery.dialog, headingDialog,
  );
  bindDropTarget(element, {
    capture: true,
    receive: (event) => dropFile(event, openFile, (error) => notify(error, true)),
  });

  fileName.addEventListener('input', () => { actions.changed(); scheduleSync(); });
  updateControls();
  displayMode('split');
  try {
    const remembered = JSON.parse(localStorage.getItem(foldPreference()));
    if (Array.isArray(remembered)) outline.setFolds(new Set(remembered));
  } catch { /* The document can still be edited and folded. */ }
  syncDocument();
  livePreview.update(editor.state.doc, 0);

  return {
    element,
    saved, snapshot, draftStatus, restore, notify,
    destroy() {
      disposed = true;
      document.removeEventListener('pointerdown', dismissMore);
      clearTimeout(syncTimer);
      rich?.destroy();
      mindMap?.destroy();
      livePreview.destroy();
      editor.destroy();
    },
  };
}
