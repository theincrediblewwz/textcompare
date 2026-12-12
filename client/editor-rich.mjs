import { exampleSetup } from 'prosemirror-example-setup';
import { setBlockType } from 'prosemirror-commands';
import { inputRules, textblockTypeInputRule } from 'prosemirror-inputrules';
import { EditorState, Selection, TextSelection } from 'prosemirror-state';
import { Decoration, DecorationSet, EditorView } from 'prosemirror-view';
import { hasMathPreview, renderMarkdown } from '../shared/markdown-preview.mjs';
import { numericHeading } from '../shared/markdown-headings.mjs';
import { richParser, richSchema, typedFormulaTransaction, writeRichMarkdown } from '../shared/rich-markdown.mjs';
import { lineOffsets, markdownStructure, richSections } from '../shared/markdown-structure.mjs';
import { formulaEditor } from './formula-editor.mjs';
import { atViewportTop, scrollOffset, topBlock } from './reading-progress.mjs';
import { richToolbar } from './rich-toolbar.mjs';
import { h } from './ui.mjs';

export function createRichEditor(parent, source, { onInput, onPosition, onToggleHeading, onHeadingLevel, typeset, renderBody }) {
  const structure = markdownStructure(source);
  const editorSections = richSections(source, structure);
  const formula = formulaEditor(parent, typeset);
  const heading = richSchema.nodes.heading;
  const plugins = [
    ...exampleSetup({ schema: richSchema, menuBar: false }),
    inputRules({ rules: [textblockTypeInputRule(numericHeading, heading, (match) => ({ level: Number(match[2]) }))] }),
  ];
  const reader = h('div', { class: 'rich-scroll' });
  const content = h('div', { class: 'rich-document', 'aria-label': '所见即所得编辑区' });
  let activeEntry;
  let positionFrame;
  const toolbar = richToolbar(viewAtCaret, (view) => {
    formula.insert((latex, display) => {
      const type = richSchema.nodes[display ? 'math_block' : 'math_inline'];
      const node = type.create({ latex, delimiter: display ? '$$' : '\\(' });
      view.dispatch(view.state.tr.replaceSelectionWith(node, false).scrollIntoView());
      view.focus();
    });
  }, onHeadingLevel);
  reader.append(content);
  parent.prepend(toolbar.bar, reader, ...toolbar.dialogs);
  const entries = editorSections.map((part) => {
    const node = h('section', { class: 'rich-piece' });
    node.style.minHeight = part.height + 'px';
    return { ...part, node, text: part.source, lines: lineOffsets(part.source).length - 1,
      localFolds: [], headings: new Map(), decorations: DecorationSet.empty };
  });
  let visibleEntries = entries;
  const fragment = document.createDocumentFragment();
  for (const entry of entries) fragment.append(entry.node);
  content.append(fragment);

  let frame;
  const mounted = new Set();
  const nearby = new Set();
  const byNode = new Map(entries.map((entry) => [entry.node, entry]));
  const observer = new IntersectionObserver((records) => {
    for (const item of records) {
      const entry = byNode.get(item.target);
      if (item.isIntersecting && !entry.node.hidden) nearby.add(entry);
      else nearby.delete(entry);
    }
    refresh();
  }, { root: reader, rootMargin: '280px 0px' });

  function viewAtCaret() {
    const entry = activeEntry && !activeEntry.node.hidden ? activeEntry : [...mounted][0] ?? entries.find(({ node }) => !node.hidden);
    if (!entry) return;
    mount(entry);
    activeEntry = entry;
    return entry.view;
  }

  function write(entry) {
    if (entry.dirty) {
      // A save or mode switch can beat the idle timer. Serialize the same formula nodes either way.
      const converted = typedFormulaTransaction(entry.state, entry.original);
      entry.text = writeRichMarkdown(entry.source, entry.original, converted?.doc ?? entry.state.doc);
      entry.lines = lineOffsets(entry.text).length - 1;
      entry.blocks = undefined;
      entry.dirty = false;
    }
    return entry.text;
  }

  function blocksIn(entry) {
    write(entry);
    return entry.blocks ??= markdownStructure(entry.text).blocks;
  }

  function location() {
    if (!activeEntry?.state) return 1;
    let line = 1;
    for (const entry of entries) {
      if (entry === activeEntry) break;
      write(entry);
      line += entry.lines;
    }
    const block = activeEntry.state.selection.$from.index(0);
    return line + (blocksIn(activeEntry)[block]?.line ?? 0);
  }

  function announcePosition() {
    if (positionFrame !== undefined) return;
    positionFrame = requestAnimationFrame(() => {
      positionFrame = undefined;
      onPosition?.(location());
    });
  }

  function tables(node) {
    const dom = h('div', { class: 'rich-table', contenteditable: 'false', title: '可在分栏中编辑表格源码' });
    const html = renderMarkdown(node.attrs.source);
    dom.innerHTML = html;
    if (hasMathPreview(html)) {
      void renderBody(node.attrs.source, structure.references, 0).then((result) => {
        if (!result.failed && dom.isConnected) dom.innerHTML = result.html;
      });
    }
    return { dom, ignoreMutation: () => true };
  }

  function decorations(entry) {
    if (!entry.localFolds.length && !entry.headings.size) return DecorationSet.empty;
    const blocks = blocksIn(entry);
    if (blocks.length !== entry.state.doc.childCount) return DecorationSet.empty;
    const display = [];
    entry.state.doc.forEach((node, position, index) => {
      const block = blocks[index];
      if (entry.localFolds.some((fold) => block.from >= fold.from && block.to <= fold.to)) {
        display.push(Decoration.node(position, position + node.nodeSize, { class: 'rich-folded-block' }));
        return;
      }
      const heading = entry.headings.get(block.from);
      if (node.type !== richSchema.nodes.heading || !heading || heading.to <= heading.headerTo) return;
      const label = `${heading.folded ? '展开' : '折叠'} ${heading.title || '未命名标题'}`;
      display.push(Decoration.widget(position + 1, () => h('button', {
        type: 'button', class: 'rich-fold-control', contenteditable: 'false',
        'aria-label': label, 'aria-expanded': String(!heading.folded), title: label,
        'data-fold-heading': heading.key,
        onclick: () => {
          onToggleHeading(heading.key);
          entry.view?.dom.querySelector(`[data-fold-heading="${CSS.escape(heading.key)}"]`)?.focus({ preventScroll: true });
        },
      }, heading.folded ? '▸' : '▾'), {
        side: -1, key: `fold:${heading.key}:${heading.folded}`, ignoreSelection: true, stopEvent: () => true,
      }));
    });
    return DecorationSet.create(entry.state.doc, display);
  }

  function renderTypedFormulas(entry) {
    clearTimeout(entry.formulaTimer);
    entry.formulaTimer = setTimeout(() => {
      if (!entry.view) return;
      if (entry.view.composing) return renderTypedFormulas(entry);
      const tr = typedFormulaTransaction(entry.state, entry.original);
      if (tr) entry.view.dispatch(tr.setMeta('typedFormula', true).setMeta('addToHistory', false));
    }, 480);
  }

  function mount(entry) {
    if (entry.view || entry.node.hidden) return;
    entry.original ??= richParser.parse(entry.source, { references: { ...structure.references } });
    entry.state ??= EditorState.create({ schema: richSchema, doc: entry.original, plugins });
    entry.decorations = decorations(entry);
    const view = new EditorView(entry.node, {
      state: entry.state,
      attributes: { 'aria-label': '所见即所得编辑区' },
      decorations: () => entry.decorations,
      nodeViews: { ...formula.views, markdown_table: tables },
      handleDOMEvents: {
        focus() {
          activeEntry = entry;
          toolbar.update(view);
          announcePosition();
          return false;
        },
      },
      dispatchTransaction(transaction) {
        entry.state = entry.state.apply(transaction);
        entry.decorations = entry.decorations.map(transaction.mapping, entry.state.doc);
        if (transaction.docChanged) {
          entry.dirty = true;
          if (!transaction.getMeta('typedFormula')) {
            renderTypedFormulas(entry);
            onInput();
          }
        }
        view.updateState(entry.state);
        if (transaction.docChanged || transaction.selectionSet || transaction.storedMarksSet) {
          activeEntry = entry;
          toolbar.update(view);
          announcePosition();
        }
      },
      handleKeyDown(view, event) {
        if (!view.state.selection.empty || !['ArrowUp', 'ArrowDown'].includes(event.key)) return false;
        const up = event.key === 'ArrowUp';
        const boundary = up ? Selection.atStart(view.state.doc) : Selection.atEnd(view.state.doc);
        if (view.state.selection.from !== boundary.from) return false;
        const direction = up ? -1 : 1;
        for (let index = entries.indexOf(entry) + direction; entries[index]; index += direction) {
          const next = entries[index];
          if (next.node.hidden) continue;
          mount(next);
          const target = up ? Selection.atEnd(next.state.doc) : Selection.atStart(next.state.doc);
          next.view.dispatch(next.state.tr.setSelection(target).scrollIntoView());
          next.view.focus();
          return true;
        }
        return false;
      },
    });
    entry.view = view;
    if (entry.state.doc !== entry.original) renderTypedFormulas(entry);
    if (!activeEntry) {
      activeEntry = entry;
      toolbar.update(view);
    }
    mounted.add(entry);
    entry.node.style.removeProperty('min-height');
  }

  function unmount(entry) {
    const height = entry.node.getBoundingClientRect().height;
    if (height) entry.height = height;
    entry.node.style.minHeight = `${entry.height}px`;
    clearTimeout(entry.formulaTimer);
    entry.view.destroy();
    entry.view = undefined;
    mounted.delete(entry);
    if (entry !== activeEntry && entry.state.doc.eq(entry.original) && !entry.dirty && entry.text === entry.source) {
      entry.state = undefined;
      entry.original = undefined;
    }
  }

  function refresh() {
    if (frame !== undefined) return;
    frame = requestAnimationFrame(() => {
      frame = undefined;
      // Hidden panes generate exit observations. Retain their small visible window until resumed.
      if (!reader.isConnected || !reader.clientHeight || !nearby.size) return;
      for (const item of mounted) {
        if (!nearby.has(item) && !item.node.contains(document.activeElement) && !formula.active()) unmount(item);
      }
      const windowTop = reader.getBoundingClientRect().top;
      const candidates = [...nearby].filter((item) => !item.view && !item.node.hidden);
      candidates.sort((a, b) => Math.abs(a.node.getBoundingClientRect().top - windowTop)
        - Math.abs(b.node.getBoundingClientRect().top - windowTop));
      if (candidates.length) mount(candidates[0]);
      if (candidates.length > 1) refresh();
    });
  }

  function reveal(line, focus = false, margin = 18) {
    let local = line - 1;
    let entry;
    let preceding;
    for (const item of entries) {
      write(item);
      if (!item.node.hidden) preceding = item;
      if (local <= item.lines - (item === entries.at(-1) ? 0 : 1)) {
        entry = item.node.hidden ? preceding : item;
        if (entry && entry !== item) local = entry.lines;
        break;
      }
      local -= item.lines;
    }
    if (!entry) {
      entry = preceding ?? visibleEntries[0];
      local = preceding ? entry.lines : 0;
    }
    if (!entry) return;
    if (!entry.view) mount(entry);
    const blocks = blocksIn(entry);
    let index = blocks.findIndex((block) => block.afterLine > local);
    if (index < 0) index = Math.max(0, blocks.length - 1);
    while (index > 0 && entry.view.dom.children[index]?.classList.contains('rich-folded-block')) index--;
    const block = blocks.length === entry.state.doc.childCount ? entry.view.dom.children[index] ?? entry.node : entry.node;
    if (focus) {
      let offset = 0;
      for (let i = 0; i < index && i < entry.state.doc.childCount; i++) offset += entry.state.doc.child(i).nodeSize;
      entry.view.dispatch(entry.state.tr.setSelection(Selection.near(entry.state.doc.resolve(offset), 1)));
      entry.view.focus();
    } else {
      activeEntry = entry;
      toolbar.update(entry.view);
    }
    if (line === 0) reader.scrollTop = 0;
    else reader.scrollTop += block.getBoundingClientRect().top - reader.getBoundingClientRect().top - margin;
  }

  function position() {
    if (!reader.scrollTop || !visibleEntries.length) return { line: 0, offset: 0 };
    const top = reader.getBoundingClientRect().top;
    const entry = atViewportTop(visibleEntries, top);
    let firstLine = 1;
    for (const item of entries) {
      if (item === entry) break;
      write(item);
      firstLine += item.lines;
    }
    const box = entry.node.getBoundingClientRect();
    if (!entry.view) {
      const portion = Math.max(0, Math.min(0.99, (top - box.top) / Math.max(1, box.height)));
      return { line: firstLine + Math.floor(portion * entry.lines), offset: 0 };
    }
    const blocks = blocksIn(entry);
    const block = blocks.length === entry.state.doc.childCount && topBlock(top, entry.view.dom.children,
      (_node, index) => firstLine + blocks[index]?.line);
    return block || { line: firstLine, offset: scrollOffset(box.top - top) };
  }

  const focusKeeper = () => refresh();
  parent.addEventListener('focusout', focusKeeper);
  for (const entry of entries) observer.observe(entry.node);

  return {
    read: () => entries.map(write).join(''),
    location, position,
    place: reveal,
    focus: () => viewAtCaret()?.focus(),
    headingLevel: () => viewAtCaret()?.state.selection.$from.parent.attrs.level,
    setHeading(level) {
      const view = viewAtCaret();
      if (!view) return false;
      const { state, dispatch } = view;
      const changed = setBlockType(heading, { level })(state, dispatch);
      return changed || state.selection.$from.parent.hasMarkup(heading, { level });
    },
    insertMarker(marker) {
      const view = viewAtCaret();
      if (!view) return;
      const { head } = view.state.selection;
      const transaction = view.state.tr.insertText(marker, head, head);
      // A document with a selected table or equation may need a new paragraph for the marker.
      const end = transaction.doc.resolve(transaction.mapping.map(head));
      const after = Selection.findFrom(end, -1, true);
      if (!transaction.docChanged || !after) return;
      transaction.setSelection(TextSelection.create(transaction.doc, after.head - 1));
      view.dispatch(transaction.scrollIntoView());
      view.focus();
    },
    fold(folded, headings) {
      const foldedKeys = new Set(folded.map(({ key }) => key));
      const folds = folded.map(({ headerTo, to }) => ({ from: headerTo, to }));
      const focusLine = content.contains(document.activeElement) ? location() : undefined;
      const hiddenHeading = folded.find((heading) => focusLine > heading.afterLine && focusLine <= heading.endLine);
      let from = 0;
      let first = 0;
      let headingIndex = 0;
      for (const entry of entries) {
        const end = from + write(entry).length;
        while (folds[first] && folds[first].to <= from) first++;
        const local = [];
        for (let index = first; folds[index] && folds[index].from < end; index++) {
          local.push({ from: folds[index].from - from, to: folds[index].to - from });
        }
        const hidden = local.some((fold) => fold.from <= 0 && fold.to >= end - from);
        entry.localFolds = local;
        entry.headings.clear();
        while (headings[headingIndex]?.from < end) {
          const heading = headings[headingIndex++];
          entry.headings.set(heading.from - from, { ...heading, folded: foldedKeys.has(heading.key) });
        }
        entry.node.hidden = hidden;
        if (entry.view && hidden) unmount(entry);
        if (entry.view) {
          entry.decorations = decorations(entry);
          entry.view.setProps({ decorations: () => entry.decorations });
        }
        from = end;
      }
      visibleEntries = entries.filter((entry) => !entry.node.hidden);
      if (hiddenHeading) reveal(hiddenHeading.line + 1, true);
      refresh();
    },
    destroy() {
      observer.disconnect();
      cancelAnimationFrame(frame);
      cancelAnimationFrame(positionFrame);
      parent.removeEventListener('focusout', focusKeeper);
      formula.destroy();
      for (const entry of mounted) {
        clearTimeout(entry.formulaTimer);
        entry.view.destroy();
      }
      toolbar.bar.remove();
      for (const dialog of toolbar.dialogs) dialog.remove();
      reader.remove();
    },
  };
}
