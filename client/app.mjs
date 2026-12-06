import { editorLink, historyLink, historyView, openSeriesDialog, versionPath } from './history-view.mjs';
import { lumenReview } from './lumen-view.mjs';
import { counts, exportReport, exportSeriesReport, reportView } from './report-view.mjs';
import { settingsView } from './settings-view.mjs';
import { action, api, bindDropTarget, dropFile, emptyState, fileInput, h, hasFiles, icon, readDocument, showStatus } from './ui.mjs';

if (new URLSearchParams(location.search).get('window') === 'mac') {
  document.documentElement.classList.add('mac-window');
}

const workspace = document.getElementById('workspace');
const olderRole = '旧版';
const newerRole = '新版';
const pageSize = 400;
const files = { older: null, newer: null };
const fileReads = { older: 0, newer: 0 };
let comparison;
let pending = false;
let promoted = false;
let error = '';
let comparisonRequest = 0;
let historyRequest = 0;
let visibleRows = pageSize;
let reportMode = 'preview';
let savedRevision;
let reportMessage;
let historyState = { loading: true };
let writing;
let writingRequest = 0;
let writingError = '';
let review;
const drafts = new Map();

const worker = new Worker('/assets/compare-worker.js', { type: 'module' });

function route() {
  const [page, id, number] = location.hash.slice(1).split('/');
  if (page === 'editor' && id === 'lumen' && number) return { page, lumenDraft: number };
  if (page === 'history' || page === 'editor') return { page, id, number: Number(number) };
  if (page === 'lumen') return { page, id, returnId: number };
  return { page: page === 'report' || page === 'settings' ? page : 'compare' };
}

function announceError(message) {
  error = message;
  render();
}

function refreshComparison() {
  const id = ++comparisonRequest;
  comparison = null;
  visibleRows = pageSize;
  pending = Boolean(files.older && files.newer);
  if (pending) worker.postMessage({ id, older: files.older, newer: files.newer });
  render();
}

worker.addEventListener('message', ({ data }) => {
  if (data.id !== comparisonRequest) return;
  pending = false;
  comparison = data.comparison;
  if (data.error) error = data.error;
  if (comparison) showStatus(counts(comparison.report));
  if (route().page === 'compare' || route().page === 'report') render();
});
worker.addEventListener('error', () => {
  pending = false;
  announceError('暂时无法启动文本对比。请重新打开页面再试。');
});

async function loadFile(slot, file) {
  const ticket = ++fileReads[slot];
  try {
    const document = await readDocument(file);
    if (ticket !== fileReads[slot]) return;
    files[slot] = document;
    savedRevision = undefined;
    reportMessage = undefined;
    if (slot === 'newer') promoted = false;
    error = '';
    refreshComparison();
  } catch (failure) {
    if (ticket === fileReads[slot]) announceError(failure.message);
  }
}

function promoteNewer() {
  if (!files.newer) return;
  fileReads.older++;
  fileReads.newer++;
  files.older = files.newer;
  files.newer = null;
  savedRevision = undefined;
  reportMessage = undefined;
  promoted = true;
  error = '';
  showStatus('原新版已移到左侧。请在右侧导入下一版。');
  refreshComparison();
}

function bindPromotion(card) {
  let gesture;

  function overOlder(event) {
    const underPointer = document.elementFromPoint(event.clientX, event.clientY);
    return underPointer?.closest('#drop-older');
  }

  function clear() {
    gesture = undefined;
    card.classList.remove('is-moving');
    workspace.querySelector('#drop-older')?.classList.remove('is-drop-target');
  }

  card.addEventListener('pointerdown', (event) => {
    if (event.button !== 0 || event.target.closest('button, input')) return;
    gesture = { id: event.pointerId, x: event.clientX, y: event.clientY };
    card.setPointerCapture(event.pointerId);
  });
  card.addEventListener('pointermove', (event) => {
    if (gesture?.id !== event.pointerId || Math.hypot(event.clientX - gesture.x, event.clientY - gesture.y) < 5) return;
    card.classList.add('is-moving');
    workspace.querySelector('#drop-older')?.classList.toggle('is-drop-target', Boolean(overOlder(event)));
  });
  card.addEventListener('pointerup', (event) => {
    if (gesture?.id !== event.pointerId) return;
    const destination = overOlder(event);
    clear();
    if (destination) promoteNewer();
  });
  card.addEventListener('pointercancel', clear);
  card.addEventListener('lostpointercapture', clear);
}

function fileSlot(slot, label) {
  const file = files[slot];
  const movable = Boolean(slot === 'newer' && file);
  const picker = fileInput(`选择${label}文件`, (next) => loadFile(slot, next));
  const card = h('div', {
    id: `drop-${slot}`,
    class: `file-slot${file ? ' populated' : ''}${movable ? ' movable' : ''}`,
    'aria-label': `${label}文件拖放区`,
  },
    h('div', { class: 'file-symbol' }, icon(file ? 'file-earmark-text' : 'file-earmark-arrow-up')),
    h('div', { class: 'file-info' },
      h('strong', {}, label),
      h('span', { class: 'filename', title: file?.name },
        file?.name ?? (promoted && slot === 'newer' ? '拖入下一版 Markdown' : '拖入 Markdown 文件')),
    ),
    h('div', { class: 'file-actions' },
      movable ? action('移到左侧', promoteNewer, { kind: 'small', symbol: 'arrow-left', title: '也可以把新版文件拖到旧版区域' }) : null,
      file ? action('编辑', () => startDraft(file, slot), { kind: 'link', title: `打开${label}编辑器` }) : null,
      action(file ? '更换' : '选择文件', () => picker.click(), { kind: 'link' }),
      picker,
    ),
  );
  bindDropTarget(card, {
    receive: (event) => dropFile(event, (next) => loadFile(slot, next), announceError),
  });
  if (movable) bindPromotion(card);
  return card;
}

function cell(line) {
  const marker = line?.kind === 'added' ? '+' : line?.kind === 'removed' ? '−' : '';
  const kind = line ? line.kind ?? 'same' : 'gap';
  return h('div', { class: `diff-cell ${kind}` },
    h('span', { class: 'line-marker', 'aria-label': marker === '+' ? '新增' : marker ? '删除' : null }, marker),
    h('span', { class: 'line-number' }, line?.number),
    h('code', {}, line?.text),
  );
}

function diffSurface() {
  if (!comparison) {
    const title = pending ? '正在对比文档…'
      : files.older ? '等待新版文件'
        : files.newer ? '等待旧版文件' : '放入两份文件开始对比';
    const message = pending ? ''
      : files.older || files.newer ? '拖入另一份文件后，差异会显示在这里。' : '将旧版和新版分别拖到上方，也可以点选文件。';
    return h('div', { class: 'diff-surface diff-empty' },
      pending ? h('p', { role: 'status', class: 'muted' }, title) : emptyState('files', title, message));
  }

  const rows = comparison.rows.slice(0, visibleRows).map((row) =>
    h('div', { class: 'diff-row' }, cell(row.older), cell(row.newer)));
  const more = comparison.rows.length > visibleRows
    ? action('显示更多行', () => {
        const surface = document.querySelector('.diff-scroll');
        const position = surface.scrollTop;
        visibleRows += pageSize;
        render();
        document.querySelector('.diff-scroll').scrollTop = position;
        document.querySelector('.diff-more button')?.focus({ preventScroll: true });
      })
    : null;
  const report = comparison.report;
  return h('div', { class: 'diff-surface' },
    h('div', { class: 'diff-scroll', tabindex: '0', 'aria-label': '逐行差异' },
      h('div', { class: 'diff-grid' }, rows),
      more ? h('div', { class: 'diff-more' }, more) : null,
    ),
    report.finalNewline === null ? null : h('p', { class: 'diff-note' },
      report.finalNewline ? '新版新增了末尾换行。' : '新版删除了末尾换行。'),
  );
}

function compareView() {
  const report = comparison?.report;
  const description = report ? counts(report) : '将旧版和新版放到对应位置。';
  return h('section', { class: 'page compare-page' },
    h('div', { class: 'page-heading' },
      h('div', {},
        h('h1', {}, '对比 Markdown'),
        h('p', { class: 'page-description', role: 'status' }, description),
      ),
      h('div', { class: 'actions' },
        action('预览报告', () => { location.hash = '#report'; }, { disabled: !report }),
        action('导出 Markdown', exportCurrentReport, { kind: 'primary', symbol: 'download', disabled: !report }),
      ),
    ),
    h('div', { class: 'file-slots' }, fileSlot('older', olderRole), fileSlot('newer', newerRole)),
    error ? h('p', { class: 'notice error', role: 'alert' }, error) : null,
    reportMessage ? h('p', { class: `notice${reportMessage.failed ? ' error' : ''}`, role: 'status' }, reportMessage.text) : null,
    report?.coarse ? h('p', { class: 'notice' }, '改动较多，部分内容按整段展示。') : null,
    diffSurface(),
  );
}

async function exportCurrentReport(event) {
  if (!savedRevision) {
    exportReport(comparison.report);
    return;
  }
  const current = savedRevision;
  const button = event.currentTarget;
  button.disabled = true;
  let message;
  try {
    message = { text: await exportSeriesReport(versionPath(current.id, current.number)) };
  } catch (error) {
    message = { text: error.message, failed: true };
  } finally {
    button.disabled = false;
  }
  if (savedRevision !== current) return;
  reportMessage = message;
  if (route().page === 'compare' || route().page === 'report') render();
}

function afterSave(result) {
  location.hash = historyLink(result.id, result.number);
}

async function compareVersion(id, number) {
  const requestedHash = location.hash;
  try {
    const path = versionPath(id, number);
    const [sources, version] = await Promise.all([api(`${path}/sources`), api(path)]);
    if (requestedHash !== location.hash) return;
    fileReads.older++;
    fileReads.newer++;
    files.older = sources.older;
    files.newer = sources.newer;
    savedRevision = { id, number, report: version.report };
    reportMessage = undefined;
    error = '';
    promoted = false;
    location.hash = '#compare';
    refreshComparison();
  } catch (failure) {
    historyState = { error: failure.message };
    render();
  }
}

async function loadHistory(showLoading = true) {
  const ticket = ++historyRequest;
  const current = route();
  if (current.page !== 'history') return;
  if (showLoading && !historyState.series) {
    historyState = { loading: true };
    render();
  }
  try {
    const list = await api('/api/series');
    const selected = list.find((entry) => entry.id === current.id) ?? list[0];
    const series = selected ? await api(`/api/series/${selected.id}`) : null;
    const number = series?.versions.find((entry) => entry.number === current.number)?.number ?? series?.versions.at(-1)?.number;
    const selection = series ? await api(versionPath(series.id, number)) : null;
    if (ticket !== historyRequest || route().page !== 'history') return;
    const oldScroll = workspace.querySelector('.timeline')?.scrollTop;
    historyState = { list, series, selection };
    render();
    const timeline = workspace.querySelector('.timeline');
    if (timeline && oldScroll !== undefined) timeline.scrollTop = oldScroll;
    if (!oldScroll) timeline?.querySelector('[aria-current="true"]')?.scrollIntoView({ block: 'nearest' });
  } catch (failure) {
    if (ticket !== historyRequest || route().page !== 'history') return;
    historyState = { error: failure.message };
    render();
  }
}

function leaveWriting() {
  if (!writing) return;
  const { controller, key, record } = writing;
  if (!record.id || controller.edited()) {
    const draft = controller.readDraft();
    drafts.set(key, { ...record, ...draft });
  } else {
    drafts.delete(key);
  }
  controller.destroy();
  writing = undefined;
}

function startDraft(document, compareSlot) {
  const previous = drafts.get('#editor');
  const changingDraft = writing?.key === '#editor'
    ? writing.controller.edited()
    : previous && (previous.text !== previous.savedText || previous.name !== previous.savedName);
  if (changingDraft && !window.confirm('替换当前未保存的独立稿件？')) return;
  leaveWriting();
  drafts.set('#editor', { ...document, savedText: document.text, savedName: document.name, compareSlot });
  if (location.hash === '#editor') void loadWriting(route());
  else location.hash = '#editor';
}

function storedWriting(entry, result, draft, title) {
  const lastKey = entry.key;
  const key = editorLink(result.id, result.number);
  const active = writing === entry;
  const savedDraft = !active ? drafts.get(lastKey) : null;
  if (savedDraft) {
    drafts.set(key, { ...savedDraft, id: result.id, number: result.number, latest: result.number,
      title, savedName: draft.name, savedText: draft.text });
  }
  drafts.delete(lastKey);
  entry.key = key;
  if (active) {
    entry.controller.saved({ ...result, title }, draft);
    window.history.replaceState(null, '', key);
  }
}

async function loadWriting(current) {
  const key = current.lumenDraft ? `#editor/lumen/${current.lumenDraft}` : editorLink(current.id, current.number);
  if (writing?.key === key) {
    render();
    return;
  }
  const ticket = ++writingRequest;
  leaveWriting();
  writingError = '';
  render();
  try {
    const definition = import('./editor-view.mjs');
    let record = drafts.get(key);
    if (!record && current.lumenDraft) {
      const document = await api(`/api/lumen/inbox/${encodeURIComponent(current.lumenDraft)}`);
      record = { ...document, savedName: document.name, savedText: document.text, lumenDraftId: current.lumenDraft };
    }
    if (!record && current.id) {
      const [series, document] = await Promise.all([
        api(`/api/series/${current.id}`), api(`${versionPath(current.id, current.number)}/document`),
      ]);
      record = {
        ...document, savedName: document.name, savedText: document.text,
        title: series.title, id: current.id, number: current.number, latest: series.versions.at(-1).number,
      };
    }
    record ??= { name: '未命名.md', text: '', savedName: '未命名.md', savedText: '' };
    const { writingView } = await definition;
    if (ticket !== writingRequest || route().page !== 'editor') return;
    const entry = { key, record };
    entry.controller = writingView(record, {
      open: startDraft,
      apply: (document) => {
        fileReads[record.compareSlot]++;
        files[record.compareSlot] = document;
        savedRevision = undefined;
        reportMessage = undefined;
        error = '';
        promoted = false;
        location.hash = '#compare';
        refreshComparison();
      },
      save: async (draft) => {
        if (!record.id) {
          openSeriesDialog({ initial: draft, onSaved: (result) => storedWriting(entry, result, draft, result.title) });
          return;
        }
        const seriesPath = `/api/series/${record.id}`;
        let result;
        try {
          result = await api(`${seriesPath}/versions`, { document: draft, baseVersion: record.latest });
        } catch (error) {
          if (error.status !== 409) throw error;
          const series = await api(seriesPath);
          record.latest = series.versions.at(-1).number;
          throw new Error(`系列的最新版本已更新为 v${record.latest}。稿件仍在编辑器中，确认后可以再次保存。`);
        }
        storedWriting(entry, result, draft, record.title);
      },
    });
    writing = entry;
    render();
  } catch (failure) {
    if (ticket !== writingRequest || route().page !== 'editor') return;
    writingError = failure.message;
    render();
  }
}

function render() {
  const { page } = route();
  const active = page === 'report' ? 'compare' : page === 'lumen' ? 'history' : page;
  for (const name of ['compare', 'history', 'editor', 'settings']) {
    const link = document.getElementById(`nav-${name}`);
    if (name === active) link.setAttribute('aria-current', 'page');
    else link.removeAttribute('aria-current');
  }
  let view;
  if (page === 'history') {
    view = historyView(historyState, {
      create: () => openSeriesDialog({ onSaved: afterSave }),
      append: (series) => openSeriesDialog({ series, onSaved: afterSave }),
      compare: compareVersion,
      reload: loadHistory,
    });
  } else if (page === 'settings') {
    view = settingsView();
  } else if (page === 'lumen') {
    view = review.element;
  } else if (page === 'editor') {
    view = writing?.controller.element ?? h('section', { class: 'page' }, h('h1', {}, 'Markdown 编辑器'),
      writingError
        ? h('p', { class: 'notice error', role: 'alert' }, writingError)
        : h('p', { class: 'muted', role: 'status' }, '正在打开编辑器…'));
  } else if (page === 'report' && comparison) {
    view = reportView(savedRevision?.report ?? comparison.report, reportMode, (mode) => {
      reportMode = mode;
      render();
      workspace.querySelector('.subnav [aria-pressed="true"]')?.focus({ preventScroll: true });
    }, () => openSeriesDialog({ pair: { ...files }, onSaved: afterSave }), exportCurrentReport, reportMessage);
  } else {
    view = compareView();
  }
  workspace.replaceChildren(view);
}

function navigate() {
  const current = route();
  review?.destroy();
  review = current.page === 'lumen' ? lumenReview(current, afterSave) : null;
  if (current.page === 'editor') {
    historyRequest++;
    void loadWriting(current);
    return;
  }
  writingRequest++;
  leaveWriting();
  if (current.page === 'history') {
    loadHistory();
  } else {
    historyRequest++;
    render();
  }
}

window.addEventListener('hashchange', navigate);
window.addEventListener('focus', () => {
  if (route().page === 'history' && !document.getElementById('series-dialog').open) loadHistory(false);
});
window.addEventListener('dragover', (event) => {
  if (hasFiles(event)) event.preventDefault();
});
window.addEventListener('drop', (event) => {
  if (hasFiles(event)) event.preventDefault();
});
window.addEventListener('beforeunload', (event) => {
  const hasUnsavedDraft = [...drafts.values()].some((draft) => draft.text !== draft.savedText || draft.name !== draft.savedName);
  if (writing?.controller.edited() || hasUnsavedDraft) {
    event.preventDefault();
    event.returnValue = '';
  }
});
navigate();
