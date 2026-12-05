import { compareDocuments } from '../shared/comparison.mjs';

self.addEventListener('message', ({ data: { id, older, newer } }) => {
  try {
    self.postMessage({ id, comparison: compareDocuments(older, newer) });
  } catch {
    self.postMessage({ id, error: '暂时无法对比这两份文档。' });
  }
});
