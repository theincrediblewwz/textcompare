import { markdown } from '@codemirror/lang-markdown';
import { foldEffect, foldedRanges, foldService, unfoldEffect } from '@codemirror/language';
import { basicSetup, EditorView } from 'codemirror';
import { DOCUMENT_EXTENSIONS, MAX_FILE_BYTES } from '../shared/documents.mjs';
import { numericHeading } from '../shared/markdown-headings.mjs';
import { headingAtLine, markdownStructure, removeSection } from '../shared/markdown-structure.mjs';
import { createOutline } from './editor-outline.mjs';
import { draftIndicator, draftRecovery } from './editor-drafts.mjs';
import { lumenTransfers } from './lumen-view.mjs';
import { scrollOffset } from './reading-progress.mjs';
import { action, api, bindDropTarget, downloadText, dropFile, fileInput, h, icon, readDocument, tool } from './ui.mjs';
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
  const fileDisplay = h('span', { class: 'writing-filename', 'aria-hidden': 'true' });
  const versionLabel = h('span', { class: 'writing-version', id: 'writing-version' });
  const fileName = h('input', {
    type: 'text', value: record.name, maxlength: '255', 'aria-label': '文档文件名',
    spellcheck: 'false', autocomplete: 'off', 'aria-describedby': 'writing-version',
  });
  let rich;
  let parkedRich;
  let followFrame;
  let mindMap;
  let mode = 'split';
  const savedMode = ['rich', 'map'].includes(record.progress?.mode) ? record.progress.mode : 'split';
  const positions = { ...record.progress?.positions };
  const jumps = { ...record.progress?.jumps };
  let started = false;
  let tracking = false;
  let sourceRestore;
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
          actions.progress();
        }
        if (!applyingFolds && !movingCaret && mode === 'split' && update.transactions.some((transaction) => (
          transaction.effects.some((effect) => effect.is(foldEffect) || effect.is(unfoldEffect))
        ))) queueMicrotask(syncSourceFolds);
      }),
    ],
  });
  let sourceSnapshot = { doc: editor.state.doc, text: record.text };

  // Follow CodeMirror's first visible source line, including partially scrolled long lines.
  // The preview may also be scrolled independently. Only source scrolls drive synchronization.
  function followSource() {
    if (disposed || !tracking || mode !== 'split' || sourceRestore !== undefined || followFrame !== undefined) return;
    followFrame = requestAnimationFrame(() => {
      followFrame = undefined;
      const scroller = editor.scrollDOM;
      if (disposed || mode !== 'split' || !scroller.clientHeight || sourceRestore !== undefined) return;
      if (!scroller.scrollTop) return livePreview.place(0, 0);
      const top = scroller.getBoundingClientRect().top - editor.documentTop;
      const block = editor.lineBlockAtHeight(top);
      const line = editor.state.doc.lineAt(block.from).number;
      const fraction = Math.max(0, (top - block.top) / Math.max(1, block.height));
      livePreview.follow(line, fraction, scroller.scrollTop + scroller.clientHeight >= scroller.scrollHeight - 1);
    });
  }
  editor.scrollDOM.addEventListener('scroll', followSource, { passive: true });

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

  function displayFilename() {
    const name = fileName.value || '未命名.md';
    const suffix = name.match(/(?:-V\d+)?\.(?:md|markdown|mdown|mkd|txt)$/i)?.[0] ?? '';
    fileDisplay.replaceChildren(h('span', {}, name.slice(0, name.length - suffix.length)), suffix);
    fileName.title = [name, versionLabel.textContent].filter(Boolean).join(' · ');
  }

  function updateControls() {
    const label = saving ? '正在保存…' : (record.id ? '保存为新版本' : '保存到系列');
    save.querySelector('span').textContent = label;
    save.setAttribute('aria-label', label);
    save.title = label + ' (⌘S)';
    save.disabled = saving;
    versionLabel.textContent = record.id
      ? `${record.title} · v${record.number}${record.number !== record.latest ? ` · 保存时与最新的 v${record.latest} 比较` : ''}`
      : record.lumenDraftId ? '来自 Lumen' : '';
    versionLabel.hidden = !versionLabel.textContent;
    if (record.id && record.number !== record.latest) {
      save.title += ' · ' + versionLabel.textContent;
      save.setAttribute('aria-describedby', versionLabel.id);
    } else save.removeAttribute('aria-describedby');
    displayFilename();
  }

  const splitPanel = h('div', { class: 'writing-split' },
    h('section', { class: 'writing-column' }, h('h2', {}, 'Markdown 源码'), sourcePane),
    h('section', { class: 'writing-column' }, h('h2', {}, '实时预览'), preview),
  );
  const mapPane = h('div', { class: 'writing-map-panel', hidden: true });
  const outline = createOutline({ onFold: foldHeadings, onJump: jumpToHeading });

  function foldPreference() { return `textcompare:editor-folds:${actions.key()}`; }

  function capturePosition() {
    if (!tracking || !element.isConnected) return;
    if (mode === 'split') {
      if (sourceRestore === undefined) {
        const { doc, selection } = editor.state;
        const { scrollTop } = editor.scrollDOM;
        const top = editor.scrollDOM.getBoundingClientRect().top;
        const block = editor.lineBlockAtHeight(top - editor.documentTop);
        positions.source = { line: scrollTop ? doc.lineAt(block.from).number : 0,
          offset: scrollTop ? scrollOffset(editor.documentTop + block.top - top) : 0,
          head: selection.main.head, anchor: selection.main.anchor };
      }
      positions.preview = livePreview.position();
    } else if (mode === 'rich') positions.rich = rich.position();
    else positions.map = mindMap.position();
  }

  function restoreSplit() {
    if (positions.source) {
      const { line, offset, head, anchor } = positions.source;
      const { doc } = editor.state;
      const point = doc.line(Math.max(1, Math.min(line, doc.lines))).from;
      const selection = { head: Math.min(doc.length, head), anchor: Math.min(doc.length, anchor) };
      activeLine = doc.lineAt(selection.head).number;
      movingCaret = true;
      try {
        editor.dispatch({ selection, effects: EditorView.scrollIntoView(point, { y: 'start', yMargin: offset }) });
      } finally { movingCaret = false; }
      sourceRestore = requestAnimationFrame(() => {
        sourceRestore = undefined;
        if (mode !== 'split' || disposed) return;
        const scroller = editor.scrollDOM;
        if (line === 0) scroller.scrollTop = 0;
        else scroller.scrollTop += editor.documentTop + editor.lineBlockAt(point).top - scroller.getBoundingClientRect().top - offset;
      });
    }
    if (positions.preview) livePreview.place(positions.preview.line, positions.preview.offset);
  }

  function syncDocument({ reveal = false, selectMap = false } = {}) {
    const draft = readDraft();
    if (rich) replaceSource(draft.text);
    if (draft.text !== structuredText) {
      structure = draft.text.includes('\r') ? markdownStructure(draft.text) : sourceStructure(editor.state.doc);
      structuredText = draft.text;
    }
    activeHeading = headingAtLine(structure.headings, activeLine);
    outline.update(structure);
    if (reveal) outline.reveal(activeHeading);
    if (mode === 'map') mindMap.update(draft.text, structure, draft.name,
      selectMap ? activeHeading?.key ?? null : undefined, branchUndo.at(-1)?.after === draft.text);
  }

  function scheduleSync() {
    clearTimeout(syncTimer);
    syncTimer = setTimeout(syncDocument, 95);
  }

  function foldHeadings(headings) {
    if (!structure) return;
    if (tracking) actions.progress();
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
    for (const target of modes.keys()) if (target !== mode) jumps[target] = activeLine;
    syncDocument({ reveal: true, selectMap: true });
    actions.progress();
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
    syncDocument({ selectMap: true });
    mindMap.showFeedback('已删除分支', true);
  }

  function undoBranch() {
    const undo = branchUndo.at(-1);
    const text = sourceText();
    if (!undo || text !== undo.after) return;
    branchUndo.pop();
    replaceSource(text.slice(0, undo.from) + undo.deleted + text.slice(undo.from));
    actions.changed();
    activeLine = undo.line;
    syncDocument({ selectMap: true });
    mindMap.showFeedback('已恢复分支');
  }

  function closeRich(park = false) {
    if (!park) {
      parkedRich?.editor.destroy();
      parkedRich = undefined;
    }
    if (!rich) return;
    const text = rich.read();
    if (park) parkedRich = { editor: rich, text };
    else rich.destroy();
    rich = undefined;
    replaceSource(text);
  }

  function displayMode(next) {
    if (next !== 'map') mindMap?.leaveImmersive();
    mode = next;
    splitPanel.hidden = mode !== 'split';
    richPane.hidden = mode !== 'rich';
    mapPane.hidden = mode !== 'map';
    if (mindMap) mindMap.modes.hidden = mindMap.menu.hidden = mapPane.hidden;
    outline.pane.hidden = !outlineOpen || mode === 'map';
    outlineButton.hidden = mode === 'map';
    writingTools.hidden = mode === 'map';
    for (const [name, button] of modes) button.setAttribute('aria-pressed', String(name === mode));
  }

  async function changeMode(next, jump = jumps[next]) {
    const request = ++modeRequest;
    if (mode === next) return;
    const button = modes.get(next);
    button.disabled = true;
    try {
      const module = next === 'rich' ? await import('./editor-rich.mjs')
        : next === 'map' && !mindMap ? await import('./mind-map.mjs') : undefined;
      if (disposed || request !== modeRequest) return;
      capturePosition();
      const previous = mode;
      const newMap = next === 'map' && !mindMap;
      cancelAnimationFrame(sourceRestore);
      sourceRestore = undefined;
      if (jump) activeLine = jump;
      else if (rich) activeLine = rich.location();
      closeRich(true);
      clearTimeout(syncTimer);
      notify('');
      displayMode(next);
      if (next === 'split') {
        editor.requestMeasure();
        livePreview.update(editor.state.doc, true);
        syncDocument({ reveal: Boolean(jump) });
        const hidden = outline.currentFolds().find((item) => activeLine > item.afterLine && activeLine <= item.endLine);
        if (hidden) activeLine = hidden.line + 1;
        foldHeadings(outline.currentFolds());
        if (jump || !positions.source) placeSplit();
        else restoreSplit();
      } else {
        livePreview.pause();
        if (next === 'rich') {
          const source = sourceText();
          if (parkedRich?.text !== source) parkedRich?.editor.destroy();
          else rich = parkedRich.editor;
          parkedRich = undefined;
          rich ??= module.createRichEditor(richPane, source, {
            structure: structuredText === source ? structure : undefined,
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
          });
        } else if (!mindMap) {
          mindMap = module.createMindMap({
            onSelect: selectHeading,
            onEdit: (target) => {
              selectHeading(target);
              jumps.split = activeLine;
              void changeMode('rich', activeLine);
            },
            onDelete: deleteBranch,
            onUndo: undoBranch,
            onProgress: actions.progress,
            renderBody: livePreview.body,
            renderHeading: livePreview.heading,
          });
          mapPane.append(mindMap.element);
          modeGroup.after(mindMap.modes);
          writingTools.after(mindMap.menu);
        }
        syncDocument({ reveal: Boolean(jump), selectMap: next === 'map' && (Boolean(jump) || (newMap && !positions.map)) });
        foldHeadings(outline.currentFolds());
        if (next === 'rich') {
          const position = positions.rich;
          if (jump || !position) rich.place(activeLine, true);
          else rich.place(position.line, false, position.offset);
        } else {
          if (newMap && positions.map) mindMap.restore(positions.map);
          if (jump) {
            syncDocument({ selectMap: true });
            mindMap.focus(true);
          } else if (newMap && !positions.map) mindMap.focus();
          else mindMap.wake();
        }
      }
      delete jumps[next];
      tracking = true;
      if (previous !== mode) actions.progress();
    } catch (error) {
      if (request !== modeRequest || disposed) return;
      closeRich();
      richPane.replaceChildren();
      displayMode('split');
      editor.requestMeasure();
      livePreview.update(editor.state.doc, true);
      restoreSplit();
      tracking = true;
      actions.progress();
      notify(error.message, true);
    } finally {
      button.disabled = false;
    }
  }

  const modes = new Map([
    ['split', tool('分栏', 'layout-split', () => changeMode('split'))],
    ['rich', tool('所见即所得', 'journal-text', () => changeMode('rich'))],
    ['map', tool('思维导图', 'diagram-3', () => changeMode('map'))],
  ]);
  const modeGroup = h('div', { class: 'writing-modes', role: 'group', 'aria-label': '编辑模式' }, [...modes.values()]);
  const outlineButton = tool('目录', 'list-ul', () => {
    outlineOpen = !outlineOpen;
    outlineButton.setAttribute('aria-pressed', String(outlineOpen));
    outline.pane.hidden = !outlineOpen;
    if (outlineOpen) { syncDocument(); outline.paint(); }
    if (mode === 'split') editor.requestMeasure();
  });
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

  async function exportTo(destination) {
    if (exporting) return;
    try {
      const draft = validatedDraft();
      const name = record.exportName ?? draft.name.replace(DOCUMENT_EXTENSIONS, '') + '.md';
      const output = { ...draft, name };
      const desktop = window.textCompareDesktop;
      exporting = true;
      exportMarkdown.disabled = true;
      if (destination === 'series') {
        const { filename, revealed } = await api(`/api/series/${record.id}/export-document`, {
          ...output, version: record.number, reveal: true,
        });
        notify(revealed === false ? `已导出「${filename}」到系列的 Export 文件夹。Finder 暂时无法定位。`
          : `已导出「${filename}」到系列的 Export 文件夹。`, revealed === false);
      } else if (desktop?.saveMarkdown) {
        const saved = await desktop.saveMarkdown(output);
        if (!saved) return;
        const reveal = action('在 Finder 中显示', () => desktop.revealExport(), { kind: 'small' });
        notify(`已导出「${saved.filename}」。`, false, reveal);
      } else {
        downloadText(name, draft.text);
        notify(`已下载「${name}」。`);
      }
    } catch (error) {
      notify(error.message, true);
    } finally {
      exporting = false;
      exportMarkdown.disabled = false;
    }
  }

  const exportDialog = h('dialog', { class: 'dialog', 'aria-labelledby': 'export-title' },
    h('div', { class: 'dialog-form' },
      h('h2', { id: 'export-title' }, '导出 Markdown'),
      h('div', { class: 'dialog-footer' },
        action('取消', () => exportDialog.close()),
        action(window.textCompareDesktop?.saveMarkdown ? '选择保存位置…' : '下载到本机', () => chooseExport('file')),
        action('导出到系列 Export', () => chooseExport('series'), { kind: 'primary' }),
      ),
    ),
  );
  function chooseExport(destination) {
    exportDialog.close();
    void exportTo(destination);
  }
  const exportMarkdown = tool('导出 Markdown', 'download', () => {
    if (record.id) exportDialog.showModal();
    else void exportTo('file');
  });
  exportMarkdown.classList.add('icon-only');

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

  const save = tool('保存为新版本', 'floppy', async () => {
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
  }, 'primary');

  function saved(result, draft) {
    if (readDraft().name === draft.name) fileName.value = result.filename;
    record.id = result.id;
    record.number = result.number;
    record.latest = result.number;
    record.title = result.title || record.title;
    record.savedText = draft.text;
    record.savedName = result.filename;
    record.exportName = result.filename;
    updateControls();
    notify(result.storageWarning ?? `已保存为 v${result.number}。`, Boolean(result.storageWarning));
  }

  function restore(document) {
    const previousMode = mode;
    closeRich();
    if (previousMode === 'rich') displayMode('split');
    fileName.value = document.name;
    displayFilename();
    replaceSource(document.text);
    activeLine = 1;
    actions.changed();
    syncDocument();
    notify('已恢复备份，可以继续编辑。');
    if (previousMode === 'rich') void changeMode('rich');
  }

  const recovery = draftRecovery({ key: actions.key, flush: actions.flush, restore: actions.restore, openDraft: actions.openDraft });
  const drafts = draftIndicator({ show: recovery.show, flush: actions.flush });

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
  const moreToggle = h('summary', { class: 'button button-secondary', title: '更多', 'aria-label': '更多' }, icon('three-dots'));
  const more = h('details', { class: 'writing-more' }, moreToggle,
    h('div', { class: 'writing-more-panel', 'aria-label': '更多编辑操作', role: 'group',
      onclick: (event) => { if (event.target.closest('button')) more.open = false; } },
    versionLabel,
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
      if (mode === 'map' && !event.isComposing && (event.metaKey || event.ctrlKey)
          && !event.altKey && !event.shiftKey && event.key.toLowerCase() === 'z'
          && !event.target.closest('input, textarea, [contenteditable], dialog') && mindMap?.undoDeletion()) {
        event.preventDefault();
      }
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 's') {
        event.preventDefault();
        save.click();
      }
    },
  },
    h('header', { class: 'writing-heading' },
      h('h1', { class: 'sr-only' }, 'Markdown 编辑器'),
      h('div', { class: 'writing-name' }, fileName, fileDisplay),
      modeGroup,
      h('div', { class: 'actions writing-actions' },
        outlineButton, file, exportMarkdown,
        record.compareSlot ? tool('应用到对比', 'file-earmark-check', () => {
          try { actions.apply(validatedDraft()); } catch (error) { notify(error.message, true); }
        }) : null,
        save, more,
      ),
    ),
    drafts.warning, status, h('div', { class: 'writing-body' }, outline.pane, splitPanel, richPane, mapPane,
      h('div', { class: 'writing-drop-prompt', 'aria-hidden': 'true' }, h('span', {}, '松开以打开文档'))),
    recovery.dialog, headingDialog, exportDialog,
  );
  bindDropTarget(element, {
    capture: true,
    receive: (event) => dropFile(event, openFile, (error) => notify(error, true)),
  });
  element.addEventListener('scroll', actions.progress, { capture: true, passive: true });

  fileName.addEventListener('input', () => { displayFilename(); actions.changed(); scheduleSync(); });
  updateControls();
  displayMode('split');
  syncDocument();
  try {
    const savedFolds = record.progress?.folds;
    const lines = new Set(savedFolds);
    const remembered = savedFolds ? structure.headings.filter((heading) => lines.has(heading.line)).map(({ key }) => key)
      : JSON.parse(localStorage.getItem(foldPreference()));
    if (Array.isArray(remembered)) outline.setFolds(new Set(remembered));
  } catch { /* The document can still be edited and folded. */ }

  return {
    element,
    saved, snapshot, indicator: drafts.indicator, draftStatus: drafts.update, restore, notify,
    deactivate() { mindMap?.leaveImmersive(); },
    activate() {
      if (started) {
        if (mode === 'rich' && positions.rich) rich.place(positions.rich.line, false, positions.rich.offset);
        if (mode === 'map') mindMap.wake();
        if (mode === 'split') { editor.requestMeasure(); restoreSplit(); }
        return;
      }
      started = true;
      if (savedMode !== 'split') {
        void changeMode(savedMode);
        return;
      }
      livePreview.update(editor.state.doc, true);
      restoreSplit();
      tracking = true;
    },
    progress() {
      capturePosition();
      return { mode: tracking ? mode : savedMode, positions: { ...positions }, jumps: { ...jumps },
        folds: outline.currentFolds().map(({ line }) => line) };
    },
    destroy() {
      disposed = true;
      document.removeEventListener('pointerdown', dismissMore);
      clearTimeout(syncTimer);
      cancelAnimationFrame(sourceRestore);
      editor.scrollDOM.removeEventListener('scroll', followSource);
      cancelAnimationFrame(followFrame);
      parkedRich?.editor.destroy();
      rich?.destroy();
      mindMap?.destroy();
      livePreview.destroy();
      editor.destroy();
    },
  };
}
