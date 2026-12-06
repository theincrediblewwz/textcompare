import { mayContainMath } from '../shared/bare-math.mjs';
import { centerOn, fitToBounds } from '../shared/lumen-camera.mjs';
import { layoutTree } from '../shared/lumen-tree-layout.mjs';
import { sectionBody } from '../shared/markdown-structure.mjs';
import { createMindCamera } from './mind-camera.mjs';
import { action, h } from './ui.mjs';

const svg = 'http://www.w3.org/2000/svg';
const base = '';

function detailHeight(body) {
  const content = body.trim();
  if (!content) return 54;
  if (content.length > 850) return 272;
  let height = 60;
  for (const block of content.split(/\n[ \t\r]*\n/)) {
    if (/^(?:\$\$|\\\[|`{3,}math)/.test(block)) {
      height += 54 + 13 * (block.match(/\\\\/g)?.length ?? 0);
    } else {
      const narrow = block.match(/[\x20-\x7e]/g)?.length ?? 0;
      height += 8 + 20 * Math.ceil((block.length - narrow * 0.49) / 19);
    }
  }
  return Math.min(272, height);
}

function pathBetween(parent, children) {
  const first = children[0], last = children.at(-1);
  const x = Math.min(...children.map((child) => child.x)) - 24;
  if (children.length === 1 || x < parent.x + 12) {
    return children.map((child) => {
      const bend = (parent.x + child.x) / 2;
      return `M ${parent.x},${parent.y} C ${bend},${parent.y} ${bend},${child.y} ${child.x},${child.y}`;
    }).join(' ');
  }
  const top = Math.min(...children.map((child) => child.y));
  const bottom = Math.max(...children.map((child) => child.y));
  const mid = (top + bottom) / 2;
  const bend = Math.min(12, (bottom - top) / 4);
  const control = (parent.x + x - bend) / 2;
  const links = children.map((child) => `M ${x + (child === first || child === last ? bend : 0)},${child.y} H ${child.x}`).join(' ');
  return `M ${parent.x},${parent.y} C ${control},${parent.y} ${control},${mid} ${x - bend},${mid}
    M ${x + bend},${top} Q ${x},${top} ${x},${top + bend} L ${x},${mid - bend}
    Q ${x},${mid} ${x - bend},${mid} Q ${x},${mid} ${x},${mid + bend}
    L ${x},${bottom - bend} Q ${x},${bottom} ${x + bend},${bottom} ${links}`;
}

export function createMindMap({ onSelect, onEdit, onDelete, onUndo, renderBody, renderHeading }) {
  let active = base;
  let graphSource = '';
  let graph;
  let filename;
  let details = false;
  let firstFit = true;
  let snapshot;
  let dragOrigin;
  let popup;
  const collapsed = new Set();
  const offsets = new Map();
  const mounted = new Map();
  const paths = new Map();
  let headings = new Map();
  let boxes = new Map();
  const layout = h('div', { class: 'mind-drawing' });
  const lines = document.createElementNS(svg, 'svg');
  lines.classList.add('mind-edges');
  lines.setAttribute('aria-hidden', 'true');
  layout.append(lines);
  const board = h('div', { class: 'mind-board', tabindex: '0', 'aria-label': '思维导图画布' }, layout);

  const edit = action('编辑节点', () => onEdit(headings.get(active)), { kind: 'small' });
  const remove = action('删除分支', () => onDelete(headings.get(active)), { kind: 'small' });
  const undo = action('撤销', onUndo, { kind: 'small', disabled: true });
  const titleMode = action('标题', () => showDetails(false), { kind: 'small' });
  const detailMode = action('详情', () => showDetails(true), { kind: 'small' });
  const percent = h('output', { 'aria-label': '缩放比例' }, '100%');
  const controls = h('div', { class: 'mind-zoom' },
    h('button', { type: 'button', 'aria-label': '缩小导图', onclick: () => camera.zoom(1 / 1.2) }, '−'),
    percent,
    h('button', { type: 'button', 'aria-label': '放大导图', onclick: () => camera.zoom(1.2) }, '+'),
  );
  const element = h('section', { class: 'mind-map', 'aria-label': '编辑文档思维导图' },
    h('div', { class: 'mind-toolbar' },
      action('适应画布', () => fit(), { kind: 'small' }),
      action('定位节点', () => locate(true), { kind: 'small' }),
      action('自动排布', () => { offsets.clear(); arrange(); fit(); }, { kind: 'small' }),
      edit, remove, undo,
      h('div', { class: 'mind-modes', role: 'group', 'aria-label': '节点预览方式' }, titleMode, detailMode),
    ),
    h('div', { class: 'mind-workspace' }, board, controls),
  );

  const camera = createMindCamera(board, {
    paint,
    onNodeDrag(key, delta, stage) {
      if (stage === 'start') {
        dragOrigin = offsets.get(key) ?? { x: 0, y: 0 };
        select(key);
      } else if (stage === 'move' && dragOrigin) {
        offsets.set(key, { x: dragOrigin.x + delta.x, y: dragOrigin.y + delta.y });
      } else if (stage === 'cancel' && dragOrigin) {
        offsets.set(key, dragOrigin);
      }
    },
  });

  function coordinate(key) {
    const box = boxes.get(key);
    const shift = offsets.get(key);
    return { ...box, x: box.x + (shift?.x ?? 0), y: box.y + (shift?.y ?? 0) };
  }

  function branch(heading) {
    const key = heading?.key ?? base;
    const children = heading?.children ?? graph.roots;
    const title = heading ? heading.title || '未命名标题' : filename;
    const body = details ? sectionBody(graphSource, graph, heading) : '';
    return {
      key, title, body, level: heading?.level, expandable: children.length > 0, w: details ? 284 : 226,
      h: detailHeight(body),
      children: collapsed.has(key) ? [] : children.map(branch),
    };
  }

  function arrange() {
    for (const { card } of mounted.values()) card.remove();
    mounted.clear();
    for (const path of paths.values()) path.remove();
    paths.clear();
    const { positions } = layoutTree(branch(), { hGap: details ? 68 : 77, vGap: details ? 17 : 14 });
    boxes = new Map([...positions].map(([node, point]) => [node.key, { ...node, ...point }]));
    camera.invalidate();
  }

  function viewportCovers(box, view, size, padding = 110) {
    return box.x * view.zoom + view.x < size.width + padding
      && (box.x + box.w) * view.zoom + view.x > -padding
      && box.y * view.zoom + view.y < size.height + padding
      && (box.y + box.h) * view.zoom + view.y > -padding;
  }

  function paint(view, size) {
    if (!graph) return;
    layout.style.transform = `translate3d(${view.x}px, ${view.y}px, 0) scale(${view.zoom})`;
    percent.textContent = Math.round(view.zoom * 100) + '%';
    for (const [key, node] of boxes) {
      const box = coordinate(key);
      const visible = viewportCovers(box, view, size);
      const found = mounted.get(key);
      if (visible || found?.card.contains(document.activeElement)) {
        const card = found?.card ?? mount(node);
        const transform = `translate(${box.x}px, ${box.y}px)`;
        if (card.style.transform !== transform) card.style.transform = transform;
      } else if (found) {
        found.card.remove();
        mounted.delete(key);
      }
      const children = node.children.map((child) => coordinate(child.key));
      if (!children.length) continue;
      const all = [box, ...children];
      const x = Math.min(...all.map((item) => item.x)), y = Math.min(...all.map((item) => item.y));
      const bounds = { x, y, w: Math.max(...all.map((item) => item.x + item.w)) - x,
        h: Math.max(...all.map((item) => item.y + item.h)) - y };
      let path = paths.get(key);
      if (!viewportCovers(bounds, view, size)) {
        path?.remove();
        paths.delete(key);
        continue;
      }
      if (!path) {
        path = document.createElementNS(svg, 'path');
        lines.append(path);
        paths.set(key, path);
      }
      const d = pathBetween({ x: box.x + box.w, y: box.y + box.h / 2 },
        children.map((child) => ({ x: child.x, y: child.y + child.h / 2 })));
      if (path.getAttribute('d') !== d) path.setAttribute('d', d);
    }
  }

  function mount(node) {
    const { key, title } = node;
    const headingText = h('span', {}, title);
    const label = h('button', {
      type: 'button', class: 'mind-node-button', 'aria-pressed': String(key === active), title,
      onclick: () => select(key),
    }, node.level ? h('span', { class: 'heading-level', title: `标题层级 ${node.level}` }, String(node.level)) : null, headingText);
    const children = h('div', { class: 'mind-card-head' }, label);
    if (node.expandable) {
      const closed = collapsed.has(key);
      children.append(h('button', {
        class: 'mind-branch-toggle', type: 'button', 'aria-expanded': String(!closed),
        'aria-label': `${closed ? '展开' : '折叠'} ${title}`,
        onclick: () => toggleBranch(key),
      }, closed ? '+' : '−'));
    }
    const card = h('article', {
      class: 'mind-card', 'data-key': key, 'data-active': String(key === active),
      ondblclick: (event) => {
        if (!event.target.closest('a, .mind-branch-toggle')) onEdit(headings.get(key));
      },
    }, children);
    card.style.width = node.w + 'px';
    card.style.height = node.h + 'px';
    if (node.body.trim()) {
      const content = h('div', {
        class: 'mind-node-body markdown-reading', tabindex: '0', 'aria-label': `${title}的直属正文`,
        onclick: (event) => { if (event.target.closest('a')) event.preventDefault(); else select(key); },
      });
      let part = 0;
      let pending = false;
      let more = true;
      const extra = h('button', { class: 'mind-more', type: 'button', onclick: () => load() }, '继续预览');
      content.append(extra);
      async function load() {
        if (pending || !more || !card.isConnected) return;
        pending = true;
        extra.textContent = '正在加载…';
        const result = await renderBody(node.body, graph.references, part);
        if (!card.isConnected) return;
        pending = false;
        more = Boolean(result.more);
        if (result.failed) {
          extra.textContent = '正文预览暂时不可用';
          extra.disabled = true;
          return;
        }
        const chunk = h('div', { class: 'mind-body-part' });
        chunk.innerHTML = result.html;
        content.insertBefore(chunk, extra);
        part++;
        extra.textContent = '继续预览';
        extra.hidden = !more;
      }
      content.addEventListener('scroll', () => {
        if (content.scrollHeight - content.scrollTop - content.clientHeight < 50) void load();
      }, { passive: true });
      card.append(content);
      if (key === active) queueMicrotask(load);
      else setTimeout(load, 35);
    }
    mounted.set(key, { card, label });
    layout.append(card);
    if (node.level && mayContainMath(title)) {
      void renderHeading(title, graph.references).then(({ html }) => {
        if (html && card.isConnected) headingText.innerHTML = html;
      });
    }
    return card;
  }

  function syncSelection(key, canUndo) {
    active = key ?? base;
    if (canUndo !== undefined) undo.disabled = !canUndo;
    remove.disabled = !headings.has(active);
    for (const [id, { card, label }] of mounted) {
      card.dataset.active = String(id === active);
      label.setAttribute('aria-pressed', String(id === active));
    }
  }

  function select(key) {
    syncSelection(key);
    onSelect(headings.get(active));
  }

  function toggleBranch(key) {
    if (collapsed.has(key)) collapsed.delete(key);
    else {
      collapsed.add(key);
      let parent = headings.get(active);
      while (parent && parent.key !== key) parent = parent.parent;
      if (key === base || parent) select(key);
    }
    arrange();
  }

  function locate(force = false, animate = true) {
    const box = coordinate(boxes.has(active) ? active : base);
    const size = camera.size();
    const view = camera.view();
    if (!force && viewportCovers(box, view, size, -24)) return;
    const next = centerOn(box, size, Math.max(.65, view.zoom));
    if (animate) camera.travel(next);
    else camera.set(next);
  }

  function fit(animate = true, readable = false) {
    const all = [...boxes.keys()].map(coordinate);
    let x = Infinity, y = Infinity, right = -Infinity, bottom = -Infinity;
    for (const box of all) {
      x = Math.min(x, box.x);
      y = Math.min(y, box.y);
      right = Math.max(right, box.x + box.w);
      bottom = Math.max(bottom, box.y + box.h);
    }
    const size = camera.size();
    const fitted = fitToBounds({ x, y, w: right - x, h: bottom - y }, size);
    const next = readable && fitted.zoom < 0.65 ? centerOn(coordinate(active), size, 0.83) : fitted;
    if (animate) camera.travel(next);
    else camera.set(next);
  }

  function showDetails(value) {
    if (details === value && snapshot !== undefined) return;
    details = value;
    titleMode.setAttribute('aria-pressed', String(!value));
    detailMode.setAttribute('aria-pressed', String(value));
    element.classList.toggle('mind-details', value);
    arrange();
    fit(boxes.size < 45, true);
  }

  function closeMenu() {
    popup?.remove();
    popup = undefined;
  }

  board.addEventListener('contextmenu', (event) => {
    const card = event.target.closest('.mind-card');
    if (!card) { closeMenu(); return; }
    event.preventDefault();
    const key = card.dataset.key;
    select(key);
    closeMenu();
    const menuItem = (label, run) => h('button', { type: 'button', role: 'menuitem', onclick: () => { closeMenu(); run(); } }, label);
    popup = h('div', { class: 'mind-popup', role: 'menu', 'aria-label': '节点操作' },
      menuItem('编辑节点', () => onEdit(headings.get(key))),
      boxes.get(key).expandable ? menuItem(collapsed.has(key) ? '展开分支' : '折叠分支', () => toggleBranch(key)) : null,
      menuItem('定位节点', () => locate(true)),
      key !== base ? menuItem('删除分支', () => onDelete(headings.get(key))) : null,
    );
    board.append(popup);
    const rect = board.getBoundingClientRect();
    popup.style.left = Math.max(4, Math.min(event.clientX - rect.left, rect.width - popup.offsetWidth - 4)) + 'px';
    popup.style.top = Math.max(4, Math.min(event.clientY - rect.top, rect.height - popup.offsetHeight - 4)) + 'px';
    popup.firstElementChild.focus({ preventScroll: true });
  });
  board.addEventListener('pointerdown', (event) => { if (!event.target.closest('.mind-popup')) closeMenu(); });
  board.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') closeMenu();
    if (event.target.closest('.mind-popup')) return;
    if (event.key === 'Delete' || event.key === 'Backspace') {
      const heading = headings.get(active);
      if (heading) {
        event.preventDefault();
        onDelete(heading);
      }
    }
  });
  titleMode.setAttribute('aria-pressed', 'true');
  detailMode.setAttribute('aria-pressed', 'false');

  return {
    element,
    update(source, structure, name, key, canUndo) {
      const old = headings;
      headings = new Map(structure.headings.map((node) => [node.key, node]));
      if (graph?.headings.length === structure.headings.length) {
        for (const [index, before] of graph.headings.entries()) {
          const after = structure.headings[index];
          if (headings.has(before.key) || old.has(after.key) || before.level !== after.level) continue;
          if (collapsed.delete(before.key)) collapsed.add(after.key);
          if (offsets.has(before.key)) offsets.set(after.key, offsets.get(before.key));
        }
      }
      const shape = JSON.stringify([name, ...headings.keys()]);
      const rebuild = shape !== snapshot || (details && source !== graphSource);
      graph = structure;
      graphSource = source;
      filename = name;
      snapshot = shape;
      for (const key of collapsed) if (key !== base && !headings.has(key)) collapsed.delete(key);
      for (const key of offsets.keys()) if (key !== base && !headings.has(key)) offsets.delete(key);
      syncSelection(key, canUndo);
      if (rebuild) arrange();
    },
    focus() {
      closeMenu();
      let expanded = false;
      for (let heading = headings.get(active)?.parent; heading; heading = heading.parent) {
        if (collapsed.delete(heading.key)) expanded = true;
      }
      if (active !== base && collapsed.delete(base)) expanded = true;
      if (expanded) arrange();
      if (firstFit) {
        firstFit = false;
        fit(false, true);
      } else locate(false);
      camera.invalidate();
    },
    destroy() {
      camera.destroy();
      element.remove();
    },
  };
}
