import { renderToString } from 'katex';
import MarkdownIt from 'markdown-it';
import { createHeadingPreview, createPreviewLayout } from '../shared/markdown-preview.mjs';

function cachedHtml(characterLimit) {
  const entries = new Map();
  let length = 0;
  return (key, render) => {
    if (entries.has(key)) {
      const html = entries.get(key);
      entries.delete(key);
      entries.set(key, html);
      return html;
    }
    const html = render();
    if (html.length > characterLimit) return html;
    while (length + html.length > characterLimit) {
      const oldest = entries.keys().next().value;
      length -= entries.get(oldest).length;
      entries.delete(oldest);
    }
    entries.set(key, html);
    length += html.length;
    return html;
  };
}

const formulaHtml = cachedHtml(4_000_000);
const chunkHtml = cachedHtml(3_000_000);
const { escapeHtml } = new MarkdownIt().utils;

function renderMath(content, displayMode) {
  const source = content.trim();
  return formulaHtml((displayMode ? 'block:' : 'inline:') + source, () => {
    try {
      return renderToString(source, { displayMode, trust: false, strict: 'ignore', maxSize: 40 });
    } catch {
      const element = displayMode ? 'pre' : 'code';
      return `<${element} class="math-fallback">${escapeHtml(source)}</${element}>`;
    }
  });
}

const prepare = createPreviewLayout(renderMath, { headingAnchors: true });
const prepareBody = createPreviewLayout(renderMath);
const renderHeading = createHeadingPreview(renderMath);
const bodyPlans = new Map();
let current;

self.addEventListener('message', ({ data }) => {
  const { type, revision, index } = data;
  if (type === 'formulas') {
    const formulas = data.formulas.map(({ id, latex, display }) => ({ id, html: renderMath(latex, display) }));
    self.postMessage({ type: 'formulas', formulas });
    return;
  }
  if (type === 'node-markdown') {
    const { id, text, references, part, planId } = data;
    try {
      if (planId !== undefined) {
        const plan = bodyPlans.get(planId);
        if (!plan) {
          self.postMessage({ type, id, expired: true });
          return;
        }
        bodyPlans.delete(planId);
        bodyPlans.set(planId, plan);
        const html = chunkHtml(`card:${planId}:${part}`, () => plan.render(part));
        self.postMessage({ type, id, html });
        return;
      }
      if (part === 'layout') {
        const plan = prepareBody(text, references);
        if (bodyPlans.size >= 12) bodyPlans.delete(bodyPlans.keys().next().value);
        bodyPlans.set(id, plan);
        self.postMessage({ type, id, planId: id, heights: plan.layout.map(({ height }) => height) });
        return;
      }
      const key = JSON.stringify([text, references]);
      if (part === null) {
        const html = chunkHtml('heading:' + key, () => renderHeading(text, references));
        self.postMessage({ type, id, html });
        return;
      }
      let plan = bodyPlans.get(key);
      if (!plan) {
        plan = prepareBody(text, references);
        if (bodyPlans.size >= 12 || text.length > 130_000) bodyPlans.delete(bodyPlans.keys().next().value);
        bodyPlans.set(key, plan);
      }
      const html = part < plan.layout.length ? plan.render(part) : '';
      self.postMessage({ type, id, html, more: part + 1 < plan.layout.length });
    } catch {
      self.postMessage({ type, id, html: '', more: false, failed: true });
    }
    return;
  }
  try {
    if (type === 'document') {
      current = { revision, ...prepare(data.text) };
      self.postMessage({ type: 'layout', revision, layout: current.layout });
    } else if (current?.revision === revision) {
      const html = chunkHtml(current.layout[index].id, () => current.render(index));
      self.postMessage({ type: 'chunk', revision, index, html });
    }
  } catch {
    self.postMessage({ type: 'error', revision, index, error: '暂时无法生成 Markdown 预览。' });
  }
});
