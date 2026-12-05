import { h } from './ui.mjs';

export function createWritingPreview(pane, onError) {
  const worker = new Worker('/assets/preview-worker.js', { type: 'module' });
  const byNode = new Map();
  const nearby = new Set();
  const leaving = new Set();
  const placeholder = h('p', { class: 'muted preview-placeholder' }, '正在生成预览…');
  pane.append(placeholder);

  let entries = [];
  let revision = 0;
  let layoutRevision;
  let pendingDocument;
  let inFlight = false;
  let active = true;
  let failed = false;
  let timer;
  let frame;
  const observer = new IntersectionObserver((observations) => {
    for (const observation of observations) {
      const entry = byNode.get(observation.target);
      if (!entry) continue;
      if (observation.isIntersecting) {
        nearby.add(entry);
        leaving.delete(entry);
      } else {
        nearby.delete(entry);
        if (entry.mounted) leaving.add(entry);
      }
    }
    requestFrame();
  }, { root: pane, rootMargin: '380px 0px' });

  function requestFrame() {
    if (frame === undefined) frame = requestAnimationFrame(reconcile);
  }

  function reconcile() {
    frame = undefined;
    if (leaving.size) {
      const measured = [...leaving].map((entry) => [entry, entry.node.getBoundingClientRect().height]);
      leaving.clear();
      for (const [entry, height] of measured) {
        if (height) entry.height = height;
        entry.node.style.minHeight = `${entry.height}px`;
        entry.node.replaceChildren();
        entry.mounted = false;
      }
    }
    if (!active || failed || inFlight) return;
    if (pendingDocument) {
      worker.postMessage(pendingDocument);
      pendingDocument = undefined;
      inFlight = true;
      return;
    }
    if (layoutRevision !== revision) return;

    const viewport = pane.getBoundingClientRect();
    let next;
    let nearest = Infinity;
    for (const entry of nearby) {
      if (entry.mounted || entry.failed) continue;
      const box = entry.node.getBoundingClientRect();
      let distance = Math.max(0, box.top - viewport.top);
      if (box.bottom <= viewport.top) distance = viewport.height + viewport.top - box.bottom;
      if (distance >= nearest) continue;
      next = entry;
      nearest = distance;
    }
    if (next) {
      inFlight = true;
      worker.postMessage({ type: 'render', revision, index: next.index });
    }
  }

  function applyLayout(layout) {
    const before = entries;
    const sharedLength = Math.min(before.length, layout.length);
    let prefix = 0;
    let suffix = 0;
    while (prefix < sharedLength && before[prefix].id === layout[prefix].id) prefix++;
    while (suffix < sharedLength - prefix && before.at(-1 - suffix).id === layout.at(-1 - suffix).id) suffix++;

    const end = before.length - suffix;
    const anchor = before[end]?.node ?? null;
    const fragment = document.createDocumentFragment();
    const added = layout.slice(prefix, layout.length - suffix).map(({ id, height }, index) => {
      const node = h('section', { class: 'preview-chunk' });
      node.style.minHeight = `${height}px`;
      fragment.append(node);
      return { id, height, node, index: prefix + index };
    });
    placeholder.remove();
    pane.insertBefore(fragment, anchor);
    for (const entry of before.slice(prefix, end)) {
      observer.unobserve(entry.node);
      byNode.delete(entry.node);
      nearby.delete(entry);
      leaving.delete(entry);
      entry.node.remove();
    }
    entries = [...before.slice(0, prefix), ...added, ...before.slice(end)];
    for (let index = entries.length - suffix; index < entries.length; index++) entries[index].index = index;
    for (const entry of added) {
      byNode.set(entry.node, entry);
      observer.observe(entry.node);
    }
    if (!layout.length) {
      placeholder.textContent = '输入 Markdown 后在这里预览。';
      pane.append(placeholder);
    }
  }

  worker.addEventListener('message', ({ data }) => {
    inFlight = false;
    if (active && data.revision === revision) {
      if (data.type === 'layout') {
        layoutRevision = revision;
        applyLayout(data.layout);
      } else if (data.type === 'chunk') {
        const entry = entries[data.index];
        if (nearby.has(entry)) {
          entry.node.innerHTML = data.html;
          entry.node.style.removeProperty('min-height');
          entry.mounted = true;
        }
      } else {
        if (entries[data.index]) entries[data.index].failed = true;
        onError(data.error);
      }
    }
    requestFrame();
  });
  worker.addEventListener('error', () => {
    failed = true;
    onError('暂时无法启动 Markdown 预览。');
  });

  return {
    update(doc, delay = 60) {
      active = true;
      const next = ++revision;
      pendingDocument = undefined;
      clearTimeout(timer);
      timer = setTimeout(() => {
        pendingDocument = { type: 'document', revision: next, text: doc.toString() };
        requestFrame();
      }, delay);
    },
    pause() {
      active = false;
      clearTimeout(timer);
      pendingDocument = undefined;
    },
    destroy() {
      this.pause();
      cancelAnimationFrame(frame);
      observer.disconnect();
      worker.terminate();
    },
  };
}
