import { mayContainMath } from '../shared/bare-math.mjs';
import { centerOn, fitToBounds } from '../shared/lumen-camera.mjs';
import { branchPath, layoutTree } from '../shared/lumen-tree-layout.mjs';
import { sectionBody } from '../shared/markdown-structure.mjs';
import { createMindCamera } from './mind-camera.mjs';
import { scrollOffset } from './reading-progress.mjs';
import { action, h, tool } from './ui.mjs';
import { createMindBody } from './mind-body.mjs';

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
  let reading = false;
  let vertical = false;
  let undoAvailable = false;
  let readableZoom = false;
  let previewPending = false;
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
  const edgeGeometry = new Map();
  const bodyStates = new Map();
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

  function resetLayout() {
    if (reading || (offsets.size && !window.confirm('自动排布会清除手动移动过的节点位置。继续吗？'))) return;
    offsets.clear();
    arrange();
    fit();
    onProgress();
  }
  const locateNode = action('定位节点', () => locate(true), { kind: 'small' });
  const undo = action('撤销删除分支', onUndo, { kind: 'small', disabled: true, title: '撤销删除分支 (⌘Z)' });
  const autoLayout = action('自动排布', resetLayout, { kind: 'small' });
  const menu = h('div', { class: 'writing-more-group', role: 'group', 'aria-label': '画布操作' },
    action('适应画布', () => fit(), { kind: 'small' }), locateNode, autoLayout, undo);
  const feedback = h('div', { class: 'mind-feedback', role: 'status', hidden: true });
  let feedbackTimer;
  function showFeedback(text, canUndo) {
    clearTimeout(feedbackTimer);
    feedback.replaceChildren(text);
    if (canUndo) feedback.append(action('撤销', onUndo, { kind: 'link' }));
    feedback.hidden = false;
    board.focus({ preventScroll: true });
    feedbackTimer = setTimeout(() => { feedback.hidden = true; }, 6500);
  }
  const titleMode = action('标题', () => showDetails(false), { kind: 'small' });
  const detailMode = action('详情', () => showDetails(true), { kind: 'small' });
  const direction = tool('横向展开', 'arrow-right', () => {
    setDirection(!vertical);
    restoredAnchor = undefined;
    titleReturn = undefined;
    arrange(true);
    onProgress();
  });
  function setDirection(down) {
    vertical = down;
    const label = vertical ? '纵向展开' : '横向展开';
    direction.querySelector('.icon').src = vertical ? '/assets/arrow-down.svg' : '/assets/arrow-right.svg';
    direction.querySelector('span').textContent = label;
    direction.title = vertical ? '切换到横向展开' : '切换到纵向展开';
    direction.setAttribute('aria-label', label + '，' + direction.title);
    lines.style.transform = vertical ? 'matrix(0, 1, 1, 0, 0, 0)' : '';
    lines.style.transformOrigin = '0 0';
  }
  setDirection(false);
  const readMode = tool('阅读模式', 'book', () => setReading(!reading));
  readMode.title = '阅读模式 · 在文字上拖动也可平移画布';
  readMode.querySelector('span').textContent = '阅读';
  readMode.classList.add('mind-reading-mode');
  const enterImmersive = tool('沉浸', 'fullscreen', () => setImmersive(true));
  enterImmersive.classList.add('icon-only');
  const exitImmersive = action('', () => setImmersive(false), {
    kind: 'small', symbol: 'fullscreen-exit',
  });
  exitImmersive.setAttribute('aria-label', '退出沉浸');
  exitImmersive.setAttribute('aria-keyshortcuts', 'Escape');
  exitImmersive.classList.add('mind-exit');
  exitImmersive.hidden = true;
  const percent = h('output', { 'aria-label': '缩放比例' }, '100%');
  const controls = h('div', { class: 'mind-zoom' },
    h('button', { type: 'button', 'aria-label': '缩小导图', onclick: () => camera.zoom(1 / 1.2) }, '−'),
    percent,
    h('button', { type: 'button', 'aria-label': '放大导图', onclick: () => camera.zoom(1.2) }, '+'),
  );
  const modes = h('div', { class: 'mind-modes', role: 'group', 'aria-label': '导图显示方式' },
    h('div', { class: 'mind-detail-group' }, titleMode, detailMode), direction, readMode, enterImmersive);
  const element = h('section', { class: 'mind-map', 'aria-label': '编辑文档思维导图' },
    h('div', { class: 'mind-workspace' }, board, controls, exitImmersive, feedback));

  const camera = createMindCamera(board, {
    paint,
    isReading: () => reading,
    onResize(dx, dy) {
      if (!titleReturn) return;
      const { view } = titleReturn;
      titleReturn = { ...titleReturn, view: { ...view, x: view.x + dx, y: view.y + dy } };
    },
    onNodeDrag(key, delta, stage) {
      if (stage === 'start') {
        dragOrigin = offsets.get(key) ?? { x: 0, y: 0 };
        select(key);
      } else if (stage === 'move' && dragOrigin) {
        offsets.set(key, { x: dragOrigin.x + delta.x, y: dragOrigin.y + delta.y });
        edgeGeometry.clear();
      } else if (stage === 'cancel' && dragOrigin) {
        offsets.set(key, dragOrigin);
        edgeGeometry.clear();
      }
    },
  });

  const resize = new ResizeObserver((entries) => {
    const changedBodies = new Set();
    for (const { target } of entries) {
      const entry = sizeTargets.get(target);
      if (!entry || !entry.card.isConnected) continue;
      scheduleMeasure(entry);
      if (entry.body && target !== entry.head && camera.moving()) changedBodies.add(entry);
    }
    // A new formula can be much taller than its placeholder. Correct only the
    // visible parts before paint, without recomputing the entire moving tree.
    if (changedBodies.size) {
      const view = camera.view();
      const center = (camera.size().height / 2 - view.y) / view.zoom;
      const fixed = anchor(boxes);
      for (const entry of changedBodies) {
        const top = entry.placed.y + entry.headHeight;
        const reference = entry.key === fixed && top * view.zoom + view.y < 0 && center < top + entry.body.height()
          ? center - top : undefined;
        camera.shiftContent(entry.body.measureHeight(reference));
      }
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
    return shift ? { ...box, x: box.x + shift.x, y: box.y + shift.y } : box;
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
      w: measured?.w ?? (details ? 308 : 226), h: measured?.h ?? estimate,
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
      if (!previous.has(candidate)) continue;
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
    const { positions } = layoutTree(branch(), { vertical, hGap: details ? 68 : 77, vGap: details ? 17 : 14 });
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
    edgeGeometry.clear();
    movement = keepCards && !camera.reducedMotion() ? { from: previous, start: now } : undefined;
    camera.invalidate();
  }

  function viewportCovers(box, view, size, padding = 110) {
    return box.x * view.zoom + view.x < size.width + padding
      && (box.x + box.w) * view.zoom + view.x > -padding
      && box.y * view.zoom + view.y < size.height + padding
      && (box.y + box.h) * view.zoom + view.y > -padding;
  }

  function edge(node, box, positions) {
    const cached = !movement && edgeGeometry.get(node.key);
    if (cached) return cached;
    const parent = vertical ? { x: box.y + box.h, y: box.x + box.w / 2 } : { x: box.x + box.w, y: box.y + box.h / 2 };
    let x = parent.x, y = parent.y, right = x, bottom = y;
    const children = node.children.map((child) => {
      const box = coordinate(child.key, positions);
      const point = vertical ? { x: box.y, y: box.x + box.w / 2 } : { x: box.x, y: box.y + box.h / 2 };
      x = Math.min(x, point.x);
      y = Math.min(y, point.y);
      right = Math.max(right, point.x);
      bottom = Math.max(bottom, point.y);
      return point;
    });
    const bounds = vertical ? { x: y, y: x, w: bottom - y, h: right - x } : { x, y, w: right - x, h: bottom - y };
    const geometry = { bounds, d: branchPath(parent, children) };
    if (!movement) edgeGeometry.set(node.key, geometry);
    return geometry;
  }

  function paint(view, size, now) {
    if (!graph) return;
    const positions = displayedBoxes(now);
    const moving = camera.moving();
    readableZoom = view.zoom >= (readableZoom ? 0.33 : 0.42);
    let next;
    let nearest = Infinity;
    layout.style.transform = `translate3d(${view.x}px, ${view.y}px, 0) scale(${view.zoom})`;
    const zoomText = Math.round(view.zoom * 100) + '%';
    if (percent.textContent !== zoomText) percent.textContent = zoomText;
    for (const [key, node] of boxes) {
      const box = coordinate(key, positions);
      const visible = viewportCovers(box, view, size);
      const found = mounted.get(key);
      if (visible || found?.card.contains(document.activeElement)) {
        const entry = found ?? mount(node);
        placeCard(entry, node, box);
        // Keep the centre readable during a continuous scroll. Work is bounded
        // to one part at a time, with layout of the tree deferred.
        if (visible && readableZoom && !previewPending) {
          const dx = Math.max(0, box.x * view.zoom + view.x - size.width / 2,
            size.width / 2 - ((box.x + box.w) * view.zoom + view.x));
          const dy = Math.max(0, box.y * view.zoom + view.y - size.height / 2,
            size.height / 2 - ((box.y + box.h) * view.zoom + view.y));
          const distance = dx * dx + dy * dy;
          const request = nextPreview(entry, box, view, size);
          if (request && distance < nearest) {
            nearest = distance;
            next = { entry, request };
          }
        }
      } else if (found) {
        unmount(found);
      }
      if (!node.children.length) continue;
      const { bounds, d } = edge(node, box, positions);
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
      if (path.getAttribute('d') !== d) path.setAttribute('d', d);
    }
    if (next) {
      const { entry, request } = next;
      previewPending = true;
      void request(() => entry.card.isConnected && readableZoom && Boolean(board.clientWidth)).finally(() => {
        previewPending = false;
        camera.invalidate();
      });
    }
    if (!moving && sizing.size) measureSoon();
    if (movement) camera.invalidate();
    else if (!details) titleReturn = undefined;
    onProgress();
  }

  function observe(entry, element) {
    sizeTargets.set(element, entry);
    resize.observe(element);
  }

  function unmount(entry) {
    removeBody(entry);
    resize.unobserve(entry.head);
    sizing.delete(entry);
    entry.card.remove();
    mounted.delete(entry.key);
  }

  function scheduleMeasure(entry) {
    if (!details) return;
    sizing.add(entry);
    measureSoon();
  }

  function measureSoon() {
    if (measureFrame !== undefined || camera.moving()) return;
    measureFrame = requestAnimationFrame(() => {
      measureFrame = undefined;
      if (camera.moving()) return;
      const view = camera.view();
      const { height } = camera.size();
      const positions = displayedBoxes(performance.now());
      const fixed = restoredAnchor ?? anchor(positions);
      let changed = false;
      let shift = 0;
      for (const entry of sizing) {
        const node = boxes.get(entry.key);
        if (!details || !node || !entry.head.offsetWidth || entry.head.offsetWidth + cardBorder !== node.w) continue;
        const previousHead = entry.headHeight;
        entry.headHeight = entry.head.offsetHeight;
        let reference;
        if (entry.key === fixed && entry.body) {
          const box = coordinate(entry.key, positions);
          const start = (box.y + previousHead) * view.zoom + view.y;
          const bottom = (box.y + box.h) * view.zoom + view.y;
          if (start < 0 && bottom > 0) reference = bottom <= height ? entry.body.height() : (height / 2 - start) / view.zoom;
        }
        const measurement = entry.body?.measure(reference);
        if (reference !== undefined) shift = (measurement?.shift ?? 0) + entry.headHeight - previousHead;
        const overflow = Math.max(entry.headingText.scrollWidth - entry.headingText.clientWidth, measurement?.overflow ?? 0);
        const w = node.w + Math.max(0, overflow);
        // When the zoomed-out card has no mounted body, keep its last known height.
        const h = node.body && !entry.body ? node.h
          : Math.max(titleHeight, entry.headHeight + (entry.body?.height() ?? 0) + cardBorder);
        if (w === node.w && h === node.h) continue;
        sizes.set(entry.key, { w, h });
        changed = true;
      }
      sizing.clear();
      if (shift) camera.set({ ...view, y: view.y - shift * view.zoom });
      if (changed) arrange(true);
    });
  }

  function mountBody(entry, node) {
    const body = h('div', {
      class: 'mind-node-body markdown-reading', 'aria-label': `${entry.label.title}的直属正文`,
      onclick: (event) => { if (event.target.closest('a')) event.preventDefault(); else select(entry.key); },
    });
    let state = bodyStates.get(entry.key);
    if (!state) { state = {}; bodyStates.set(entry.key, state); }
    const references = graph.references;
    entry.body = createMindBody(body, state, {
      firstHeight: Math.max(18, node.h - entry.headHeight - cardBorder),
      request: (part, planId) => planId === undefined ? renderBody(node.body, references, part)
        : renderBody(undefined, undefined, part, planId),
      observe: (part) => observe(entry, part),
      unobserve: (part) => resize.unobserve(part),
      changed: () => scheduleMeasure(entry),
    });
    entry.card.append(body);
    entry.card.classList.add('has-live-preview');
    scheduleMeasure(entry);
  }

  function removeBody(entry) {
    if (!entry.body) return;
    entry.body.destroy();
    entry.body = undefined;
    entry.card.classList.remove('has-live-preview');
  }

  function nextPreview(entry, box, view, size) {
    if (!entry.headingReady) return async (stillVisible) => {
      const { html } = await renderHeading(entry.label.title, graph.references);
      if (html && !stillVisible()) return;
      if (html) entry.headingText.innerHTML = html;
      entry.headingReady = true;
      scheduleMeasure(entry);
    };
    if (!details || !entry.body) return;
    const bodyTop = box.y + entry.headHeight;
    const top = (-view.y - 300) / view.zoom - bodyTop;
    const bottom = (size.height - view.y + 300) / view.zoom - bodyTop;
    if (bottom < 0) return;
    return entry.body.next(top, bottom, (top + bottom) / 2);
  }

  function placeCard(entry, node, box) {
    // The parent transform already moves every card. Compare numeric values
    // rather than the browser's rounded CSS strings on each camera frame.
    const previous = entry.placed;
    if (previous?.x !== box.x || previous?.y !== box.y) entry.card.style.transform = `translate(${box.x}px, ${box.y}px)`;
    if (previous?.w !== box.w) entry.card.style.width = `${box.w}px`;
    if (previous?.h !== box.h) entry.card.style.height = `${box.h}px`;
    entry.placed = box;
    // Measure the body at its destination width even while the outside of the card is moving.
    const inside = `${node.w - cardBorder}px`;
    if (entry.head.style.width !== inside) entry.head.style.width = inside;
    if (node.body) {
      if (!entry.card.classList.contains('has-body')) entry.card.classList.add('has-body');
      if (readableZoom && !entry.body) mountBody(entry, node);
      if (!readableZoom) removeBody(entry);
    } else if (!movement) {
      removeBody(entry);
      if (entry.card.classList.contains('has-body')) entry.card.classList.remove('has-body');
    }
    if (entry.body && entry.body.element.style.width !== inside) entry.body.element.style.width = inside;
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
        if (!reading && !event.target.closest('a, .mind-branch-toggle')) onEdit(headings.get(key));
      },
    }, children);
    const entry = { key, card, label, head: children, headingText, headHeight: titleHeight,
      headingReady: !node.level || !mayContainMath(title) };
    mounted.set(key, entry);
    layout.append(card);
    observe(entry, children);
    return entry;
  }

  function syncSelection(key, canUndo) {
    active = key;
    if (canUndo !== undefined) undoAvailable = canUndo;
    undo.disabled = reading || !undoAvailable;
    locateNode.disabled = active === null;
    if (undo.disabled) feedback.hidden = true;
    for (const [id, { card, label }] of mounted) {
      card.dataset.active = String(id === active);
      label.setAttribute('aria-pressed', String(id === active));
    }
  }

  function handleEscape(event) {
    if (event.key !== 'Escape' || event.isComposing || document.querySelector('dialog[open]')) return;
    event.preventDefault();
    if (popup) {
      closeMenu();
      board.focus({ preventScroll: true });
    } else {
      setImmersive(false);
    }
  }

  function setImmersive(enabled) {
    if (element.classList.contains('is-immersive') === enabled) return;
    closeMenu();
    camera.resizeView();
    element.classList.toggle('is-immersive', enabled);
    exitImmersive.hidden = !enabled;
    window.textCompareDesktop?.setImmersive?.(enabled);
    if (enabled) document.addEventListener('keydown', handleEscape, true);
    else document.removeEventListener('keydown', handleEscape, true);

    camera.resizeView();
    (enabled ? board : enterImmersive).focus({ preventScroll: true });
  }

  function setReading(value) {
    reading = value;
    const selection = document.getSelection();
    if (value && selection?.anchorNode && board.contains(selection.anchorNode)) selection.removeAllRanges();
    readMode.setAttribute('aria-pressed', String(value));
    board.classList.toggle('is-reading', value);
    autoLayout.disabled = value;
    closeMenu();
    syncSelection(active);
    onProgress();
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
      if (active !== null && (key === base || parent)) select(key);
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
    const next = readable && fitted.zoom < 0.65 ? centerOn(coordinate(active ?? base), size, 0.83) : fitted;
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
      details, reading, vertical, selected: active === null ? null : line(active), collapsed: [...collapsed].map(line),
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
    setDirection(position.vertical === true);
    displayDetails(Boolean(position.details));
    setReading(Boolean(position.reading));
    syncSelection(position.selected === null ? null : keys.get(position.selected) ?? base);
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
    event.preventDefault();
    const key = card?.dataset.key;
    if (card) select(key);
    closeMenu();
    const menuItem = (label, run) => h('button', { type: 'button', role: 'menuitem', onclick: () => { closeMenu(); run(); } }, label);
    popup = h('div', { class: 'mind-popup', role: 'menu', 'aria-label': card ? '节点操作' : '画布操作' }, card ? [
      !reading ? menuItem('编辑节点', () => onEdit(headings.get(key))) : null,
      boxes.get(key).expandable ? menuItem(collapsed.has(key) ? '展开分支' : '折叠分支', () => toggleBranch(key)) : null,
      menuItem('定位节点', () => locate(true)),
      !reading && key !== base ? menuItem('删除分支', () => onDelete(headings.get(key))) : null,
    ] : [
      menuItem('适应画布', () => fit()),
      active !== null ? menuItem('定位节点', () => locate(true)) : null,
      !reading ? menuItem('自动排布', resetLayout) : null,
      !undo.disabled ? menuItem('撤销删除分支', onUndo) : null,
    ]);
    board.append(popup);
    const rect = board.getBoundingClientRect();
    popup.style.left = Math.max(4, Math.min(event.clientX - rect.left, rect.width - popup.offsetWidth - 4)) + 'px';
    popup.style.top = Math.max(4, Math.min(event.clientY - rect.top, rect.height - popup.offsetHeight - 4)) + 'px';
    popup.firstElementChild.focus({ preventScroll: true });
  });
  board.addEventListener('pointerdown', (event) => { if (!event.target.closest('.mind-popup')) closeMenu(); });
  board.addEventListener('click', (event) => {
    if (active === null || event.target.closest('.mind-card, .mind-popup')) return;
    syncSelection(null);
    onProgress();
  });
  board.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') { closeMenu(); board.focus({ preventScroll: true }); }
    if (reading || event.target.closest('.mind-popup')) return;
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
  readMode.setAttribute('aria-pressed', 'false');

  return {
    element, modes, menu, position, restore, focus, showFeedback, wake: camera.invalidate,
    undoDeletion() {
      if (undo.disabled) return false;
      closeMenu();
      onUndo();
      return true;
    },
    leaveImmersive: () => setImmersive(false),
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
      if (shape !== snapshot || source !== graphSource) {
        sizes.clear();
        bodyStates.clear();
      }
      graph = structure;
      graphSource = source;
      filename = name;
      snapshot = shape;
      for (const key of collapsed) if (key !== base && !headings.has(key)) collapsed.delete(key);
      for (const key of offsets.keys()) if (key !== base && !headings.has(key)) offsets.delete(key);
      const current = active === null || headings.has(active) ? active : base;
      syncSelection(key === undefined ? current : key ?? base, canUndo);
      if (rebuild) arrange();
    },
    destroy() {
      clearTimeout(feedbackTimer);
      setImmersive(false);
      resize.disconnect();
      cancelAnimationFrame(measureFrame);
      camera.destroy();
      element.remove();
    },
  };
}
