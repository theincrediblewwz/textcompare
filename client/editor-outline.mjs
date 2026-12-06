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

  function branch(heading) {
    const closed = folded.has(heading.key);
    const label = heading.title || '未命名标题';
    const toggle = heading.children.length || heading.to > heading.headerTo
      ? h('button', {
        type: 'button', class: 'outline-toggle', 'aria-expanded': String(!closed),
        'aria-label': `${closed ? '展开' : '折叠'} ${label}`,
        onclick: () => {
          if (closed) folded.delete(heading.key);
          else folded.add(heading.key);
          refresh();
          list.querySelectorAll('.outline-toggle')[buttonOrder.get(heading.key)]?.focus({ preventScroll: true });
        },
      }, closed ? '▸' : '▾')
      : h('span', { class: 'outline-toggle', 'aria-hidden': 'true' });
    if (toggle instanceof HTMLButtonElement) buttonOrder.set(heading.key, buttonOrder.size);
    return h('li', {},
      h('div', { class: 'outline-row' }, toggle,
        h('button', { class: 'outline-title', type: 'button', title: label, onclick: () => onJump(heading) }, label),
      ),
      heading.children.length ? h('ul', { hidden: closed }, heading.children.map(branch)) : null,
    );
  }

  const buttonOrder = new Map();
  function currentFolds() {
    return structure?.headings.filter((heading) => folded.has(heading.key) && heading.to > heading.headerTo) ?? [];
  }

  function refresh() {
    buttonOrder.clear();
    const scrollTop = list.scrollTop;
    const headings = structure?.roots ?? [];
    expand.disabled = !folded.size;
    collapse.disabled = !headings.some((heading) => heading.to > heading.headerTo && !folded.has(heading.key));
    list.replaceChildren(headings.length
      ? h('ul', {}, headings.map(branch))
      : h('p', { class: 'muted' }, '添加 Markdown 标题后，这里会显示文档结构。'));
    list.scrollTop = scrollTop;
    onFold(currentFolds());
  }

  return {
    pane, currentFolds,
    reveal(heading) {
      for (let item = heading; item; item = item.parent) folded.delete(item.key);
    },
    update(model) {
      structure = model;
      const existing = new Set(model.headings.map((heading) => heading.key));
      for (const key of folded) if (!existing.has(key)) folded.delete(key);
      refresh();
    },
  };
}
