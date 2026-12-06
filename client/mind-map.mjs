import { mayContainMath } from '../shared/bare-math.mjs';
import { centerOn, fitToBounds } from '../shared/lumen-camera.mjs';
import { branchPath, layoutTree } from '../shared/lumen-tree-layout.mjs';
import { sectionBody } from '../shared/markdown-structure.mjs';
import { createMindCamera } from './mind-camera.mjs';
import { scrollOffset } from './reading-progress.mjs';
import { action, h } from './ui.mjs';

const svg = 'http://www.w3.org/2000/svg';
const base = '';
const titleHeight = 54;
const cardBorder = 4;
const layoutDuration = 240;

function detailHeight(body) {
  const content = body.trim();
  if (!content) return titleHeight;
  if (content.length > 850) return 60 + 22 * Math.ceil(content.length / 28);
  let height = 60;
  for (const block of content.split(/\n[ \t\r]*\n/)) {
    if (/^(?:\$\$|\\\[|`{3,}math)/.test(block)) {
      height += 54 + 13 * (block.match(/\\\\/g)?.length ?? 0);
    } else {
      const narrow = block.match(/[\x20-\x7e]/g)?.length ?? 0;
      height += 8 + 20 * Math.ceil((block.length - narrow * 0.49) / 19);
    }
  }
  return height;
}

function mixBox(from, to, progress) {
  const mix = (key) => from[key] + (to[key] - from[key]) * progress;
  return { x: mix('x'), y: mix('y'), w: mix('w'), h: mix('h') };
}

export function createMindMap({ onSelect, onEdit, onDelete, onUndo, onProgress, renderBody, renderHeading }) {
  let active = base;
  let graphSource = '';
  let graph;
  let filename;
  let details = false;
  let firstFit = true;
  let snapshot;
  let dragOrigin;
  let popup;
  let movement;
  let measureFrame;
  let titleReturn;
  let restoredAnchor;
  const collapsed = new Set();
  const offsets = new Map();
  const mounted = new Map();
  const paths = new Map();
  const sizes = new Map();
  const sizing = new Set();
  const sizeTargets = new WeakMap();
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

  const resize = new ResizeObserver((entries) => {
    for (const { target } of entries) {
      const entry = sizeTargets.get(target);
      if (entry) scheduleMeasure(entry);
    }
  });

  function displayedBoxes(now) {
    if (!movement) return boxes;
    const t = Math.max(0, (now - movement.start) / layoutDuration);
    if (t >= 1) {
      movement = undefined;
      return boxes;
    }
    const progress = t * t * (3 - 2 * t);
    return new Map([...boxes].map(([key, target]) => [key, mixBox(movement.from.get(key) ?? target, target, progress)]));
  }

  function coordinate(key, positions = boxes) {
    const box = positions.get(key);
    const shift = offsets.get(key);
    return { ...box, x: box.x + (shift?.x ?? 0), y: box.y + (shift?.y ?? 0) };
  }

  function branch(heading) {
    const key = heading?.key ?? base;
    const children = heading?.children ?? graph.roots;
    const title = heading ? heading.title || '未命名标题' : filename;
    const source = details ? sectionBody(graphSource, graph, heading) : '';
    const body = source.trim() ? source : '';
    const measured = details ? sizes.get(key) : undefined;
    const estimate = detailHeight(body);
    return {
      key, title, body, estimate, level: heading?.level, expandable: children.length > 0,
      w: measured?.w ?? (details ? 284 : 226), h: measured?.h ?? estimate,
      children: collapsed.has(key) ? [] : children.map(branch),
    };
  }

  function anchor(previous) {
    const view = camera.view();
    const size = camera.size();
    if (previous.has(active) && viewportCovers(coordinate(active, previous), view, size, 0)) return active;
    let key = previous.has(active) ? active : base;
    let nearest = Infinity;
    for (const candidate of mounted.keys()) {
      const box = coordinate(candidate, previous);
      const distance = Math.hypot(box.x * view.zoom + view.x - size.width / 2, box.y * view.zoom + view.y - size.height / 2);
      if (distance < nearest) {
        key = candidate;
        nearest = distance;
      }
    }
    return key;
  }

  function arrange(animate = false, origin) {
    const now = performance.now();
    const previous = displayedBoxes(now);
    const keepCards = animate && previous.size > 0;
    const anchorKey = keepCards && !origin ? restoredAnchor ?? anchor(previous) : base;
    const { positions } = layoutTree(branch(), { hGap: details ? 68 : 77, vGap: details ? 17 : 14 });
    const next = new Map([...positions].map(([node, point]) => [node.key, { ...node, ...point }]));
    const before = origin ?? previous.get(anchorKey);
    const after = next.get(anchorKey);
    if (before && after) {
      const x = before.x - after.x, y = before.y - after.y;
      for (const box of next.values()) { box.x += x; box.y += y; }
    }
    if (!keepCards) {
      for (const entry of mounted.values()) unmount(entry);
      for (const path of paths.values()) path.remove();
      paths.clear();
    }
    boxes = next;
    movement = keepCards && !camera.reducedMotion() ? { from: previous, start: now } : undefined;
    camera.invalidate();
  }

  function viewportCovers(box, view, size, padding = 110) {
    return box.x * view.zoom + view.x < size.width + padding
      && (box.x + box.w) * view.zoom + view.x > -padding
      && box.y * view.zoom + view.y < size.height + padding
      && (box.y + box.h) * view.zoom + view.y > -padding;
  }

  function paint(view, size, now) {
    if (!graph) return;
    const positions = displayedBoxes(now);
    layout.style.transform = `translate3d(${view.x}px, ${view.y}px, 0) scale(${view.zoom})`;
    percent.textContent = Math.round(view.zoom * 100) + '%';
    for (const [key, node] of boxes) {
      const box = coordinate(key, positions);
      const visible = viewportCovers(box, view, size);
      const found = mounted.get(key);
      if (visible || found?.card.contains(document.activeElement)) {
        placeCard(found ?? mount(node), node, box);
      } else if (found) {
        unmount(found);
      }
      if (!node.children.length) continue;
      const parent = { x: box.x + box.w, y: box.y + Math.min(box.h, titleHeight) / 2 };
      const children = node.children.map((child) => {
        const box = coordinate(child.key, positions);
        return { x: box.x, y: box.y + Math.min(box.h, titleHeight) / 2 };
      });
      const all = [parent, ...children];
      const x = Math.min(...all.map((item) => item.x)), y = Math.min(...all.map((item) => item.y));
      const bounds = { x, y, w: Math.max(...all.map((item) => item.x)) - x, h: Math.max(...all.map((item) => item.y)) - y };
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
      const d = branchPath(parent, children);
      if (path.getAttribute('d') !== d) path.setAttribute('d', d);
    }
    if (movement) camera.invalidate();
    else if (!details) titleReturn = undefined;
    onProgress();
  }

  function observe(entry, element) {
    sizeTargets.set(element, entry);
    resize.observe(element);
  }

  function unmount(entry) {
    entry.card.remove();
    resize.unobserve(entry.head);
    if (entry.body) resize.unobserve(entry.body.element);
    sizing.delete(entry);
    mounted.delete(entry.key);
  }

  function scheduleMeasure(entry) {
    if (!details) return;
    sizing.add(entry);
    if (measureFrame !== undefined) return;
    measureFrame = requestAnimationFrame(() => {
      measureFrame = undefined;
      let changed = false;
      for (const entry of sizing) {
        const node = boxes.get(entry.key);
        if (!details || !node || mounted.get(entry.key) !== entry || entry.head.offsetWidth + cardBorder !== node.w) continue;
        const body = entry.body?.element;
        let overflow = entry.headingText.scrollWidth - entry.headingText.clientWidth;
        if (body) {
          overflow = Math.max(overflow, body.scrollWidth - body.clientWidth);
          for (const block of body.querySelectorAll('.katex-display, pre')) {
            overflow = Math.max(overflow, block.scrollWidth - block.clientWidth);
          }
        }
        const w = node.w + Math.max(0, overflow);
        const actual = entry.head.offsetHeight + (body?.offsetHeight ?? 0) + cardBorder;
        const h = Math.max(!body || entry.body.complete ? titleHeight : node.estimate, actual);
        if (w === node.w && h === node.h) continue;
        sizes.set(entry.key, { w, h });
        changed = true;
      }
      sizing.clear();
      if (changed) arrange(true);
    });
  }

  function mountBody(entry) {
    const status = h('p', { class: 'muted', role: 'status' }, '正在排版正文…');
    const body = h('div', {
      class: 'mind-node-body markdown-reading', 'aria-label': `${entry.label.title}的直属正文`,
      onclick: (event) => { if (event.target.closest('a')) event.preventDefault(); else select(entry.key); },
    }, status);
    entry.body = { element: body, status, part: 0, pending: false, complete: false };
    entry.card.append(body);
    observe(entry, body);
  }

  async function loadBody(entry, text) {
    const body = entry.body;
    if (body.pending || body.complete) return;
    body.pending = true;
    try {
      while (details && board.clientWidth && entry.card.isConnected && !body.complete) {
        const result = await renderBody(text, graph.references, body.part);
        if (!entry.card.isConnected) return;
        if (result.failed) {
          body.status.textContent = '正文预览暂时不可用';
          body.complete = true;
        } else {
          const chunk = h('div', { class: 'mind-body-part' });
          chunk.innerHTML = result.html;
          body.element.insertBefore(chunk, body.status);
          body.part++;
          body.complete = !result.more;
          body.status.hidden = body.complete;
        }
        scheduleMeasure(entry);
      }
    } finally {
      body.pending = false;
    }
  }

  function placeCard(entry, node, box) {
    const transform = `translate(${box.x}px, ${box.y}px)`;
    const width = `${box.w}px`, height = `${box.h}px`;
    if (entry.card.style.transform !== transform) entry.card.style.transform = transform;
    if (entry.card.style.width !== width) entry.card.style.width = width;
    if (entry.card.style.height !== height) entry.card.style.height = height;
    // Measure the body at its destination width even while the outside of the card is moving.
    const inside = `${node.w - cardBorder}px`;
    if (entry.head.style.width !== inside) entry.head.style.width = inside;
    if (node.body) {
      if (!entry.body) mountBody(entry);
      const { element } = entry.body;
      if (element.style.width !== inside) element.style.width = inside;
      if (element.hidden) element.hidden = false;
      void loadBody(entry, node.body);
    } else if (entry.body && !movement) {
      entry.body.element.hidden = true;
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
    const entry = { key, card, label, head: children, headingText };
    mounted.set(key, entry);
    layout.append(card);
    observe(entry, children);
    if (node.level && mayContainMath(title)) {
      void renderHeading(title, graph.references).then(({ html }) => {
        if (html && card.isConnected) {
          headingText.innerHTML = html;
          scheduleMeasure(entry);
        }
      });
    }
    return entry;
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
    const all = [...boxes.keys()].map((key) => coordinate(key));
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

  function displayDetails(value) {
    details = value;
    titleMode.setAttribute('aria-pressed', String(!value));
    detailMode.setAttribute('aria-pressed', String(value));
    element.classList.toggle('mind-details', value);
  }

  function showDetails(value) {
    if (details === value && snapshot !== undefined) return;
    if (value && !titleReturn) {
      const { x, y } = boxes.get(base);
      titleReturn = { origin: { x, y }, view: camera.view() };
    }
    restoredAnchor = undefined;
    displayDetails(value);
    arrange(true, value ? undefined : titleReturn?.origin);
    if (!value && titleReturn && camera.view() !== titleReturn.view) camera.travel(titleReturn.view);
  }

  function position() {
    if (firstFit || !boxes.size) return;
    const view = camera.view();
    const { width, height } = camera.size();
    const positions = displayedBoxes(performance.now());
    const key = anchor(positions);
    const box = coordinate(positions.has(key) ? key : base, positions);
    const line = (key) => (headings.get(key)?.line ?? -1) + 1;
    return {
      details, selected: line(active), collapsed: [...collapsed].map(line),
      offsets: [...offsets].map(([key, { x, y }]) => [line(key), scrollOffset(x), scrollOffset(y)]),
      frame: { line: line(key), zoom: view.zoom,
        x: scrollOffset(box.x * view.zoom + view.x - width / 2), y: scrollOffset(box.y * view.zoom + view.y - height / 2) },
      titleReturn,
    };
  }

  function restore(position) {
    const keys = new Map([[0, base], ...graph.headings.map((heading) => [heading.line + 1, heading.key])]);
    for (const line of position.collapsed ?? []) if (keys.has(line)) collapsed.add(keys.get(line));
    for (const [line, x, y] of position.offsets ?? []) if (keys.has(line)) offsets.set(keys.get(line), { x, y });
    titleReturn = position.titleReturn;
    displayDetails(Boolean(position.details));
    syncSelection(keys.get(position.selected));
    arrange();
    const { line, zoom, x, y } = position.frame;
    const key = keys.get(line);
    if (!boxes.has(key)) {
      focus();
      return;
    }
    const box = coordinate(key);
    const { width, height } = camera.size();
    camera.set({ zoom, x: width / 2 + x - box.x * zoom, y: height / 2 + y - box.y * zoom });
    restoredAnchor = key;
    firstFit = false;
  }

  function focus(force = false) {
    closeMenu();
    restoredAnchor = undefined;
    let expanded = false;
    for (let heading = headings.get(active)?.parent; heading; heading = heading.parent) {
      if (collapsed.delete(heading.key)) expanded = true;
    }
    if (active !== base && collapsed.delete(base)) expanded = true;
    if (expanded) arrange();
    if (firstFit) {
      firstFit = false;
      fit(false, true);
    } else locate(force);
    camera.invalidate();
  }

  function closeMenu() {
    popup?.remove();
    popup = undefined;
  }

  for (const type of ['pointerdown', 'wheel', 'keydown']) {
    element.addEventListener(type, () => { restoredAnchor = undefined; }, { capture: true, passive: true });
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
    element, position, restore, focus, wake: camera.invalidate,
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
      if (shape !== snapshot || source !== graphSource) sizes.clear();
      graph = structure;
      graphSource = source;
      filename = name;
      snapshot = shape;
      for (const key of collapsed) if (key !== base && !headings.has(key)) collapsed.delete(key);
      for (const key of offsets.keys()) if (key !== base && !headings.has(key)) offsets.delete(key);
      syncSelection(key === undefined ? (headings.has(active) ? active : base) : key, canUndo);
      if (rebuild) arrange();
    },
    destroy() {
      resize.disconnect();
      cancelAnimationFrame(measureFrame);
      camera.destroy();
      element.remove();
    },
  };
}
