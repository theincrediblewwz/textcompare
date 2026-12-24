import { h } from './ui.mjs';

const bottomPadding = 9;

function offsets(heights) {
  const tops = [0];
  for (const height of heights) tops.push(tops.at(-1) + height);
  return tops;
}

function partAt(tops, y) {
  let lo = 0;
  let hi = tops.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (tops[mid + 1] <= y) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

export function createMindBody(element, state, { request, firstHeight, observe, unobserve, changed }) {
  const rendered = new Map();
  let removed = false;

  function drop(index, node) {
    unobserve(node);
    node.remove();
    rendered.delete(index);
  }

  function positionParts() {
    element.style.height = `${height()}px`;
    for (const [index, node] of rendered) node.style.top = `${state.tops[index]}px`;
  }

  function height() {
    return state.tops ? state.tops.at(-1) + bottomPadding : firstHeight;
  }

  function next(top, bottom, center) {
    if (state.failed) return;
    if (!state.planId) return async (stillVisible) => {
      const result = await request('layout');
      if (removed) return;
      if (result.failed) {
        state.failed = true;
        if (stillVisible()) element.append(h('p', { class: 'muted mind-body-error' }, '正文预览暂时不可用'));
        return;
      }
      state.planId = result.planId;
      if (!state.tops) {
        const total = result.heights.reduce((sum, value) => sum + value, 0);
        const scale = Math.max(1, firstHeight - bottomPadding) / (total || 1);
        state.heights = result.heights.map((value) => Math.max(16, Math.round(value * scale)));
        state.tops = offsets(state.heights);
        positionParts();
        changed();
      }
      // The layout contains only estimates. Fetch the first visible part now
      // so a newly opened card does not spend another frame empty.
      if (state.planId && stillVisible()) await next(top, bottom, center)?.(stillVisible);
    };

    const { tops } = state;
    const first = partAt(tops, top);
    const last = Math.min(tops.length - 1, partAt(tops, bottom) + 1);
    for (const [index, node] of rendered) {
      if (index < first || index >= last) drop(index, node);
    }
    let nearest = Infinity;
    let target;
    for (let index = first; index < last; index++) {
      const distance = Math.max(0, tops[index] - center, center - tops[index + 1]);
      if (rendered.has(index) || distance >= nearest) continue;
      target = index;
      nearest = distance;
    }
    if (target === undefined) return;
    return async (stillVisible) => {
      const result = await request(target, state.planId);
      if (removed) return;
      if (result.expired) state.planId = undefined;
      else if (result.failed) state.failed = true;
      else if (stillVisible()) {
        const part = h('div', { class: 'mind-body-part', 'data-part': target });
        part.innerHTML = result.html;
        part.style.top = `${state.tops[target]}px`;
        const following = [...rendered].filter(([index]) => index > target).sort(([a], [b]) => a - b)[0]?.[1];
        element.insertBefore(part, following ?? null);
        rendered.set(target, part);
        observe(part);
        changed();
      }
    };
  }

  function measureHeight(reference) {
    let changedHeight = false;
    const indexAtReference = reference === undefined || !state.tops ? null : partAt(state.tops, reference);
    const before = state.tops?.[indexAtReference] ?? 0;
    for (const [index, part] of rendered) {
      const actual = part.offsetHeight;
      if (!actual) continue;
      if (state.heights[index] === actual) continue;
      state.heights[index] = actual;
      changedHeight = true;
    }
    if (changedHeight) {
      state.tops = offsets(state.heights);
      positionParts();
    }
    return (state.tops?.[indexAtReference] ?? 0) - before;
  }

  function measure(reference) {
    let overflow = 0;
    for (const part of rendered.values()) {
      overflow = Math.max(overflow, part.scrollWidth - part.clientWidth);
      for (const block of part.querySelectorAll('.katex-display, pre')) {
        overflow = Math.max(overflow, block.scrollWidth - block.clientWidth);
      }
    }
    return { overflow, shift: measureHeight(reference) };
  }

  positionParts();
  return {
    element, next, measure, measureHeight, height,
    destroy() {
      removed = true;
      for (const [index, node] of rendered) drop(index, node);
      element.remove();
    },
  };
}
