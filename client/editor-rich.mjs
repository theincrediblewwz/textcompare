import { exampleSetup } from 'prosemirror-example-setup';
import { EditorState, Selection } from 'prosemirror-state';
import { Decoration, DecorationSet, EditorView } from 'prosemirror-view';
import { renderMarkdown } from '../shared/markdown-preview.mjs';
import { richParser, richSchema, writeRichMarkdown } from '../shared/rich-markdown.mjs';
import { lineOffsets, markdownStructure, richSections } from '../shared/markdown-structure.mjs';
import { formulaEditor } from './formula-editor.mjs';
import { richToolbar } from './rich-toolbar.mjs';
import { h } from './ui.mjs';

export function createRichEditor(parent, source, { onInput, onPosition, typeset, startLine = 1 }) {
  const structure = markdownStructure(source);
  const editorSections = richSections(source, structure);
  const formula = formulaEditor(parent, typeset);
  const plugins = exampleSetup({ schema: richSchema, menuBar: false });
  const reader = h('div', { class: 'rich-scroll' });
  const content = h('div', { class: 'rich-document', 'aria-label': '所见即所得编辑区' });
  let activeEntry;
  let positionFrame;
  const toolbar = richToolbar(() => {
    const entry = activeEntry?.view ? activeEntry : [...mounted][0] ?? entries[0];
    mount(entry);
    activeEntry = entry;
    return entry.view;
  }, (view) => {
    formula.insert((latex, display) => {
      const type = richSchema.nodes[display ? 'math_block' : 'math_inline'];
      const node = type.create({ latex, delimiter: display ? '$$' : '\\(' });
      view.dispatch(view.state.tr.replaceSelectionWith(node, false).scrollIntoView());
      view.focus();
    });
  });
  reader.append(content);
  parent.prepend(toolbar.bar, reader, toolbar.dialog);
  const entries = editorSections.map((part) => {
    const node = h('section', { class: 'rich-piece' });
    node.style.minHeight = part.height + 'px';
    return { ...part, node, text: part.source, lines: lineOffsets(part.source).length - 1,
      localFolds: [], decorations: DecorationSet.empty };
  });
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

  function write(entry) {
    if (entry.dirty) {
      entry.text = writeRichMarkdown(entry.source, entry.original, entry.state.doc);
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
    if (!activeEntry?.state) return startLine;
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
    dom.innerHTML = renderMarkdown(node.attrs.source);
    return { dom, ignoreMutation: () => true };
  }

  function decorations(entry) {
    if (!entry.localFolds.length) return DecorationSet.empty;
    const blocks = blocksIn(entry);
    if (blocks.length !== entry.state.doc.childCount) return DecorationSet.empty;
    const hidden = [];
    entry.state.doc.forEach((node, position, index) => {
      const block = blocks[index];
      if (entry.localFolds.some((fold) => block.from >= fold.from && block.to <= fold.to)) {
        hidden.push(Decoration.node(position, position + node.nodeSize, { class: 'rich-folded-block' }));
      }
    });
    return DecorationSet.create(entry.state.doc, hidden);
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
          onInput();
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

  function reveal(line, focus = false) {
    let local = line - 1;
    let entry = entries.find((item) => {
      write(item);
      if (local <= item.lines - (item === entries.at(-1) ? 0 : 1) && !item.node.hidden) return true;
      local -= item.lines;
      return false;
    });
    if (!entry) {
      entry = entries.find((item) => !item.node.hidden);
      local = 0;
    }
    if (!entry) return;
    if (!entry.view) mount(entry);
    const index = Math.max(0, blocksIn(entry).findIndex((block) => block.afterLine > local));
    const block = entry.view.dom.children[index] ?? entry.node;
    if (focus) {
      let offset = 0;
      for (let i = 0; i < index && i < entry.state.doc.childCount; i++) offset += entry.state.doc.child(i).nodeSize;
      entry.view.dispatch(entry.state.tr.setSelection(Selection.near(entry.state.doc.resolve(offset), 1)));
      entry.view.focus();
    }
    reader.scrollTop += block.getBoundingClientRect().top - reader.getBoundingClientRect().top - 18;
  }

  const focusKeeper = () => refresh();
  parent.addEventListener('focusout', focusKeeper);
  for (const entry of entries) observer.observe(entry.node);
  if (startLine > 1) reveal(startLine, true);
  else {
    mount(entries[0]);
    if (entries.length === 1) entries[0].view.focus();
  }

  return {
    read: () => entries.map(write).join(''),
    location,
    place: reveal,
    fold(folds) {
      let from = 0;
      let first = 0;
      for (const entry of entries) {
        const end = from + write(entry).length;
        while (folds[first] && folds[first].to <= from) first++;
        const local = [];
        for (let index = first; folds[index] && folds[index].from < end; index++) {
          local.push({ from: folds[index].from - from, to: folds[index].to - from });
        }
        const hidden = local.some((fold) => fold.from <= 0 && fold.to >= end - from);
        entry.localFolds = local;
        entry.node.hidden = hidden;
        if (entry.view && hidden) unmount(entry);
        if (entry.view) {
          entry.decorations = decorations(entry);
          entry.view.setProps({ decorations: () => entry.decorations });
        }
        from = end;
      }
      refresh();
    },
    destroy() {
      observer.disconnect();
      cancelAnimationFrame(frame);
      cancelAnimationFrame(positionFrame);
      parent.removeEventListener('focusout', focusKeeper);
      formula.destroy();
      for (const entry of mounted) entry.view.destroy();
      toolbar.bar.remove();
      toolbar.dialog.remove();
      reader.remove();
    },
  };
}
