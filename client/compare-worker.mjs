import { compareDocuments } from '../shared/comparison.mjs';

self.addEventListener('message', ({ data: { id, older, newer, includeRows } }) => {
  try {
    self.postMessage({ id, comparison: compareDocuments(older, newer, { includeRows, changesOnly: true }) });
  } catch {
    self.postMessage({ id, error: '暂时无法对比这两份文档。' });
  }
});
