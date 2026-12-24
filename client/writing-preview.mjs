import { atViewportTop, scrollOffset, topBlock } from './reading-progress.mjs';
import { h } from './ui.mjs';

function retainNode(current, next) {
  if (current.isEqualNode(next)) return true;
  if (current.nodeType !== Node.ELEMENT_NODE || next.nodeType !== Node.ELEMENT_NODE
      || current.localName !== next.localName || current.namespaceURI !== next.namespaceURI) return false;
  const line = next.getAttribute('data-preview-line');
  if (line === null || !current.hasAttribute('data-preview-line') || current.attributes.length !== next.attributes.length
      || current.childNodes.length !== next.childNodes.length) return false;
  if ([...current.attributes].some(({ name, namespaceURI, localName, value }) => (
    name !== 'data-preview-line' && next.getAttributeNS(namespaceURI, localName) !== value
  )) || [...current.childNodes].some((child, index) => !child.isEqualNode(next.childNodes[index]))) return false;
  current.setAttribute('data-preview-line', line);
  return true;
}

function patchNode(current, next) {
  if (retainNode(current, next)) return;
  if (current.nodeType === Node.TEXT_NODE && next.nodeType === Node.TEXT_NODE) {
    current.data = next.data;
  } else if (current.nodeType === Node.ELEMENT_NODE && next.nodeType === Node.ELEMENT_NODE
      && current.localName === next.localName && current.namespaceURI === next.namespaceURI) {
    for (const { namespaceURI, localName } of [...current.attributes]) {
      if (!next.hasAttributeNS(namespaceURI, localName)) current.removeAttributeNS(namespaceURI, localName);
    }
    for (const { namespaceURI, localName, name, value } of next.attributes) {
      if (current.getAttributeNS(namespaceURI, localName) !== value) current.setAttributeNS(namespaceURI, name, value);
    }
    patchChildren(current, next);
  } else {
    current.replaceWith(next);
  }
}

function patchChildren(parent, rendered) {
  const before = [...parent.childNodes];
  const after = [...rendered.childNodes];
  let start = 0;
  let oldEnd = before.length;
  let newEnd = after.length;
  while (start < oldEnd && start < newEnd && retainNode(before[start], after[start])) start++;
  while (oldEnd > start && newEnd > start && retainNode(before[oldEnd - 1], after[newEnd - 1])) {
    oldEnd--;
    newEnd--;
  }
  const shared = Math.min(oldEnd, newEnd);
  for (let index = start; index < shared; index++) patchNode(before[index], after[index]);
  for (let index = shared; index < oldEnd; index++) before[index].remove();
  for (let index = shared; index < newEnd; index++) parent.insertBefore(after[index], before[oldEnd] ?? null);
}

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
  let preferRender = false;
  let active = true;
  let failed = false;
  let submittedDoc;
  let frame;
  let formulaBatch = [];
  let formulaId = 0;
  const formulaCallbacks = new Map();
  const nodePreviews = new Map();
  let jump;
  const observer = new IntersectionObserver((observations) => {
    for (const observation of observations) {
      const entry = byNode.get(observation.target);
      if (!entry) continue;
      if (observation.isIntersecting) {
        nearby.add(entry);
        leaving.delete(entry);
      } else {
        nearby.delete(entry);
        if (entry.renderedId !== undefined) leaving.add(entry);
      }
    }
    if (active && !failed && !inFlight && !pendingDocument) renderNearest();
    if (leaving.size || pendingDocument) requestFrame();
  }, { root: pane, rootMargin: '380px 0px' });

  function requestFrame() {
    if (frame === undefined) frame = requestAnimationFrame(reconcile);
  }

  function sendDocument() {
    const { revision, doc } = pendingDocument;
    pendingDocument = undefined;
    submittedDoc = doc;
    inFlight = true;
    preferRender = false;
    worker.postMessage({ type: 'document', revision, text: doc.toString() });
  }

  function reconcile() {
    frame = undefined;
    if (!active || failed) {
      leaving.clear();
      return;
    }
    if (leaving.size) {
      const measured = [...leaving].map((entry) => [entry, entry.node.getBoundingClientRect().height]);
      leaving.clear();
      for (const [entry, height] of measured) {
        if (height) entry.height = height;
        entry.node.style.minHeight = `${entry.height}px`;
        entry.node.replaceChildren();
        entry.renderedId = undefined;
      }
    }
    if (inFlight) return;
    if (pendingDocument && !preferRender) return sendDocument();
    renderNearest();
    if (!inFlight && pendingDocument) sendDocument();
  }

  function renderNearest() {
    let viewport;
    let next;
    let nearest = Infinity;
    for (const entry of nearby) {
      if (entry.renderedId === entry.id || entry.failed) continue;
      viewport ??= pane.getBoundingClientRect();
      const box = entry.node.getBoundingClientRect();
      let distance = Math.max(0, box.top - viewport.top);
      if (box.bottom <= viewport.top) distance = viewport.height + viewport.top - box.bottom;
      if (distance >= nearest) continue;
      next = entry;
      nearest = distance;
    }
    if (next) {
      inFlight = true;
      preferRender = false;
      worker.postMessage({ type: 'render', revision: layoutRevision, index: next.index });
    }
  }

  function restorePosition() {
    if (!jump || !active || !pane.clientHeight) return;
    if (jump.bottom && layoutRevision === revision) {
      pane.scrollTop = pane.scrollHeight;
      if (entries.at(-1)?.renderedId === entries.at(-1)?.id) jump = undefined;
      return;
    }
    if (jump.line === 0) {
      pane.scrollTop = 0;
      jump = undefined;
      return;
    }
    if (layoutRevision !== revision || !entries.length) return;
    const line = jump.line - 1;
    const entry = entries.find(({ lastLine }) => line < lastLine) ?? entries.at(-1);
    const ready = entry.renderedId === entry.id;
    let target = entry.node;
    if (ready) {
      for (const node of entry.node.querySelectorAll('[data-preview-line]')) {
        if (Number(node.dataset.previewLine) + entry.firstLine > line) break;
        target = node;
      }
    }
    const rect = target.getBoundingClientRect();
    let offset = jump.offset;
    if (jump.fraction !== undefined) {
      const start = entry.firstLine + Number(target.dataset.previewLine ?? 0);
      const next = target.nextElementSibling;
      const end = next?.hasAttribute('data-preview-line') ? entry.firstLine + Number(next.dataset.previewLine) : entry.lastLine;
      const height = next ? next.getBoundingClientRect().top - rect.top : rect.height;
      const portion = Math.min(1, Math.max(0, (line - start + jump.fraction) / Math.max(1, end - start)));
      offset = -height * portion;
    }
    pane.scrollTop += rect.top - pane.getBoundingClientRect().top - offset;
    if (ready) jump = undefined;
  }

  function position() {
    if (jump) return jump;
    if (!pane.scrollTop || !entries.length) return { line: 0, offset: 0 };
    const top = pane.getBoundingClientRect().top;
    const entry = atViewportTop(entries, top);
    const block = topBlock(top, entry.node.querySelectorAll('[data-preview-line]'),
      (node) => entry.firstLine + Number(node.dataset.previewLine) + 1);
    if (block) return block;
    const box = entry.node.getBoundingClientRect();
    const fraction = Math.max(0, Math.min(0.99, (top - box.top) / Math.max(1, box.height)));
    return fraction > 0 && entry.renderedId === undefined
      ? { line: entry.firstLine + 1 + Math.floor((entry.lastLine - entry.firstLine) * fraction), offset: 0 }
      : { line: entry.firstLine + 1, offset: scrollOffset(box.top - top) };
  }

  function applyLayout(layout) {
    const before = entries;
    const sharedLength = Math.min(before.length, layout.length);
    let prefix = 0;
    let suffix = 0;
    while (prefix < sharedLength && before[prefix].id === layout[prefix].id) prefix++;
    while (suffix < sharedLength - prefix && before.at(-1 - suffix).id === layout.at(-1 - suffix).id) suffix++;

    const oldEnd = before.length - suffix;
    const newEnd = layout.length - suffix;
    const shared = Math.min(oldEnd, newEnd);
    const anchor = before[oldEnd]?.node ?? null;
    const fragment = document.createDocumentFragment();
    const added = layout.slice(shared, newEnd).map(({ id, height }) => {
      const node = h('section', { class: 'preview-chunk' });
      node.style.minHeight = `${height}px`;
      fragment.append(node);
      return { id, height, node };
    });
    placeholder.remove();
    pane.insertBefore(fragment, anchor);
    for (const entry of before.slice(shared, oldEnd)) {
      observer.unobserve(entry.node);
      byNode.delete(entry.node);
      nearby.delete(entry);
      leaving.delete(entry);
      entry.node.remove();
    }
    // Keep the last rendered content in edited chunks until their new HTML arrives.
    entries = [...before.slice(0, shared), ...added, ...before.slice(oldEnd)];
    for (let index = 0; index < entries.length; index++) {
      const entry = entries[index];
      const { id, height, firstLine, lastLine } = layout[index];
      if (entry.id !== id) {
        entry.failed = false;
        if (entry.renderedId === undefined) {
          entry.height = height;
          entry.node.style.minHeight = `${height}px`;
        }
      }
      Object.assign(entry, { id, index, firstLine, lastLine });
    }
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
    if (data.type === 'node-markdown') {
      nodePreviews.get(data.id)?.(data);
      nodePreviews.delete(data.id);
      return;
    }
    if (data.type === 'formulas') {
      for (const { id, html } of data.formulas) {
        formulaCallbacks.get(id)?.(html);
        formulaCallbacks.delete(id);
      }
      return;
    }
    inFlight = false;
    if (active) {
      if (data.type === 'layout') {
        layoutRevision = data.revision;
        preferRender = true;
        applyLayout(data.layout);
        restorePosition();
        // A changed block is already observed. Start its render immediately,
        // without waiting a second frame for its unchanged neighbours.
        renderNearest();
      } else if (data.type === 'chunk' && data.revision === layoutRevision) {
        const entry = entries[data.index];
        if (nearby.has(entry)) {
          const rendered = document.createElement('template');
          rendered.innerHTML = data.html;
          patchChildren(entry.node, rendered.content);
          entry.node.style.removeProperty('min-height');
          entry.renderedId = entry.id;
          restorePosition();
        }
      } else if (data.type === 'error') {
        if (data.revision === layoutRevision && entries[data.index]) entries[data.index].failed = true;
        onError(data.error);
      }
    }
    requestFrame();
  });
  worker.addEventListener('error', () => {
    failed = true;
    for (const resolve of formulaCallbacks.values()) resolve('');
    formulaCallbacks.clear();
    for (const resolve of nodePreviews.values()) resolve({ failed: true });
    nodePreviews.clear();
    onError('暂时无法启动 Markdown 预览。');
  });

  function renderNodeMarkdown(text, references, part, planId) {
    if (failed) return Promise.resolve({ failed: true });
    const id = ++formulaId;
    return new Promise((resolve) => {
      nodePreviews.set(id, resolve);
      worker.postMessage({ type: 'node-markdown', id, text, references, part, planId });
    });
  }

  return {
    position,
    follow(line, fraction, bottom) {
      jump = { line, fraction, bottom, offset: 0 };
      restorePosition();
    },
    place(line, offset = 16) {
      jump = { line, offset };
      restorePosition();
    },
    body: renderNodeMarkdown,
    heading(text, references) {
      return renderNodeMarkdown(text, references, null);
    },
    typeset(latex, display) {
      if (failed) return Promise.resolve('');
      return new Promise((resolve) => {
        const id = ++formulaId;
        formulaCallbacks.set(id, resolve);
        if (!formulaBatch.length) {
          queueMicrotask(() => {
            worker.postMessage({ type: 'formulas', formulas: formulaBatch });
            formulaBatch = [];
          });
        }
        formulaBatch.push({ id, latex, display });
      });
    },
    update(doc, immediate = false) {
      active = true;
      if (failed) return;
      if (doc === submittedDoc && layoutRevision === revision) {
        requestFrame();
        return;
      }
      // Coalesce same-frame edits and keep a single worker request in flight.
      pendingDocument = { revision: ++revision, doc };
      if (immediate && !inFlight) sendDocument();
      else requestFrame();
    },
    pause() {
      active = false;
      pendingDocument = undefined;
    },
    destroy() {
      this.pause();
      cancelAnimationFrame(frame);
      observer.disconnect();
      worker.terminate();
      formulaCallbacks.clear();
      nodePreviews.clear();
    },
  };
}
