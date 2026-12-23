import { api } from './ui.mjs';

export async function readEditor(path, signal) {
  // Only retry reads. A stalled draft must never be mistaken for an empty one.
  for (let attempt = 0; attempt < 2; attempt++) {
    const deadline = AbortSignal.timeout(attempt === 0 ? 4000 : 8000);
    try {
      return await api(path, undefined, { signal: AbortSignal.any?.([signal, deadline]) ?? deadline });
    } catch (error) {
      if (signal.aborted) throw error;
      if (!deadline.aborted && !(error instanceof TypeError)) throw error;
      if (attempt === 1) throw new Error('暂时无法读取稿件，请重试。');
    }
  }
}

export async function readEditorSeries(id, signal, onWaiting) {
  const path = `/api/series/${id}?opening=1`;
  let waiting = false;
  while (true) {
    signal.throwIfAborted();
    const series = await readEditor(path, signal);
    signal.throwIfAborted();
    if (!series.waitingForDirectory) return series;
    if (!waiting) onWaiting();
    waiting = true;
    // A live server waiting for folder access is not a failed read.
    await new Promise((resolve) => setTimeout(resolve, 750));
  }
}

export async function loadEditorModule() {
  let timer;
  try {
    return await Promise.race([
      import('./editor-view.mjs'),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('编辑器组件加载超时。')), 6000);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
