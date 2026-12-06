import { action, h } from './ui.mjs';

export function createOutline({ onFold, onJump }) {
  const folded = new Set();
  let structure;
  const list = h('div', { class: 'outline-list' });
  const expand = action('全部展开', () => { folded.clear(); refresh(); }, { kind: 'small' });
  const collapse = action('折叠顶层', () => {
    for (const heading of structure.roots) {
      if (heading.to > heading.headerTo) folded.add(heading.key);
    }
    refresh();
  }, { kind: 'small' });
  const pane = h('aside', { class: 'writing-outline', 'aria-label': '文档目录', hidden: true },
    h('h2', {}, '文档目录'), h('div', { class: 'outline-actions' }, expand, collapse), list,
  );

  const foldable = (heading) => heading.to > heading.headerTo;

  function toggle(heading) {
    if (!foldable(heading)) return;
    if (folded.has(heading.key)) folded.delete(heading.key);
    else folded.add(heading.key);
    refresh();
  }

  function row(heading) {
    const closed = folded.has(heading.key);
    const label = heading.title || '未命名标题';
    const control = foldable(heading)
      ? h('button', {
        type: 'button', class: 'outline-toggle', 'aria-expanded': String(!closed),
        'aria-label': `${closed ? '展开' : '折叠'} ${label}`,
        onclick: () => {
          toggle(heading);
          list.querySelectorAll('.outline-toggle')[buttonOrder.get(heading.key)]?.focus({ preventScroll: true });
        },
      }, closed ? '▸' : '▾')
      : h('span', { class: 'outline-toggle', 'aria-hidden': 'true' });
    if (control instanceof HTMLButtonElement) buttonOrder.set(heading.key, buttonOrder.size);
    return h('li', { class: 'outline-row', style: `padding-inline-start: ${Math.min(heading.depth, 5) * 9}px` }, control,
      h('button', { class: 'outline-title', type: 'button', title: label, onclick: () => onJump(heading) },
        heading.level > 6 ? h('span', { class: 'heading-level', title: `标题层级 ${heading.level}` }, String(heading.level)) : null, label),
    );
  }

  const buttonOrder = new Map();
  function currentFolds() {
    return structure?.headings.filter((heading) => folded.has(heading.key) && foldable(heading)) ?? [];
  }

  function paint() {
    if (pane.hidden) return;
    buttonOrder.clear();
    const scrollTop = list.scrollTop;
    const headings = structure?.headings ?? [];
    expand.disabled = !folded.size;
    collapse.disabled = !structure?.roots.some((heading) => foldable(heading) && !folded.has(heading.key));
    const visible = [];
    let hiddenUntil = 0;
    for (const heading of headings) {
      if (heading.from < hiddenUntil) continue;
      visible.push(row(heading));
      if (folded.has(heading.key)) hiddenUntil = heading.to;
    }
    list.replaceChildren(visible.length
      ? h('ul', {}, visible)
      : h('p', { class: 'muted' }, '添加 Markdown 标题后，这里会显示文档结构。'));
    list.scrollTop = scrollTop;
  }

  function refresh() {
    paint();
    onFold(currentFolds());
  }

  return {
    pane, currentFolds, paint, toggle,
    setFolds(keys) {
      if (keys.size === folded.size && [...keys].every((key) => folded.has(key))) return;
      folded.clear();
      for (const key of keys) folded.add(key);
      refresh();
    },
    reveal(heading) {
      let changed = false;
      for (let item = heading?.parent; item; item = item.parent) changed = folded.delete(item.key) || changed;
      if (changed) refresh();
    },
    update(model) {
      if (structure === model) return;
      structure = model;
      const existing = new Set(model.headings.map((heading) => heading.key));
      for (const key of folded) if (!existing.has(key)) folded.delete(key);
      refresh();
    },
  };
}
