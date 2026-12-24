import { versionFilename } from '../shared/documents.mjs';
import {
  editorLink, historyLink, historyPageCount, historyPageForVersion, historyView, openSeriesDialog, versionPath,
} from './history-view.mjs';
import { createDraftSaver, draftPath, draftsPath, saveEditorDraft, standaloneDraft } from './editor-drafts.mjs';
import { loadEditorModule, readEditor, readEditorSeries } from './editor-loading.mjs';
import { lumenReview } from './lumen-view.mjs';
import { createReadingProgress, scrollOffset } from './reading-progress.mjs';
import { counts, exportReport, exportSeriesReport, reportView } from './report-view.mjs';
import { settingsView } from './settings-view.mjs';
import { action, api, bindDropTarget, dropFile, emptyState, fileInput, h, hasFiles, icon, readDocument, showStatus } from './ui.mjs';
import { openVersionPicker, showSlotHistory } from './version-picker.mjs';

if (new URLSearchParams(location.search).get('window') === 'mac') {
  document.documentElement.classList.add('mac-window');
}

const workspace = document.getElementById('workspace');
const editorNav = document.getElementById('nav-editor');
const brand = document.querySelector('.brand');
const draftSlot = document.getElementById('draft-slot');
const historyNav = document.getElementById('nav-history');
const editorLocationPath = '/api/editor-location';
const lumenHash = /^#lumen\/[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}(?:\/[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})?$/;
const compareLabels = { older: '旧版', newer: '新版' };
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
let parkedEditor;
let lastWritingHash;
let writingLocationSave = Promise.resolve();
let writingRequest = 0;
let openingEditor;
let openingDraftRequest = 0;
let writingError;
let review;
const pendingDrafts = new Map();
const reading = createReadingProgress();
let ready = false;
let capturePage = () => {};
let readingTimer;
let rememberedPage = '#compare';
let resumedEditor;
let lastHistoryHash = null;
let comparisonId;
let comparePosition = {};
let reportPosition = {};

let comparisonWorker;

function route(hash = location.hash) {
  const [page, id, number] = hash.slice(1).split('/');
  if (page === 'editor' && id === 'lumen' && number) return { page, lumenDraft: number };
  if (page === 'editor' && id === 'draft' && number) return { page, draftId: number };
  if (page === 'history' || page === 'editor') return { page, id, number: Number(number) };
  if (page === 'lumen') return { page, id, returnId: number };
  return { page: page === 'report' || page === 'settings' ? page : 'compare' };
}

function announceError(message) {
  error = message;
  render();
}

function refreshComparison(paint = true) {
  const id = ++comparisonRequest;
  comparison = null;
  pending = Boolean(files.older && files.newer);
  if (pending) {
    if (!comparisonWorker) {
      comparisonWorker = new Worker('/assets/compare-worker.js', { type: 'module' });
      comparisonWorker.addEventListener('message', receiveComparison);
      comparisonWorker.addEventListener('error', () => {
        comparisonWorker.terminate();
        comparisonWorker = undefined;
        pending = false;
        announceError('暂时无法启动对比引擎。请重新打开页面再试。');
      });
    }
    comparisonWorker.postMessage({ id, older: files.older, newer: files.newer });
  }
  if (paint) render();
}

const versionLabel = ({ title, number }) => `${title} · v${number}`;

function receiveComparison({ data }) {
  if (data.id !== comparisonRequest) return;
  pending = false;
  comparison = data.comparison;
  if (data.error) error = data.error;
  if (comparison) {
    for (const slot of ['older', 'newer']) {
      const file = files[slot];
      if (file.history) comparison.report[slot] = `${versionLabel(file.history)} · ${file.name}`;
    }
    showStatus(counts(comparison.report));
  }
  if (route().page === 'compare' || route().page === 'report') render();
}

function setCompareFile(slot, document) {
  files[slot] = document;
  savedRevision = undefined;
  reportMessage = undefined;
  if (slot === 'newer') promoted = false;
  error = '';
  rememberComparison();
  refreshComparison();
}

function rememberComparison() {
  comparisonId = crypto.randomUUID();
  visibleRows = pageSize;
  comparePosition = {};
  reportPosition = {};
  reportMode = 'preview';
  storeComparison();
}

function storeComparison() {
  reading.set('comparison', {
    id: comparisonId, ...files, promoted,
    savedVersion: savedRevision?.report ? {
      id: savedRevision.id, number: savedRevision.number, base: savedRevision.report.baseVersion ?? savedRevision.number - 1,
    } : null,
  });
  void reading.flush();
  queueReading();
}

async function loadFile(slot, file) {
  const ticket = ++fileReads[slot];
  try {
    const document = await readDocument(file);
    if (ticket !== fileReads[slot]) return;
    setCompareFile(slot, document);
  } catch (failure) {
    if (ticket === fileReads[slot]) announceError(failure.message);
  }
}

async function useVersionForCompare(slot, series, number, signal) {
  const requestedHash = location.hash;
  const ticket = ++fileReads[slot];
  const document = await api(`${versionPath(series.id, number)}/document`, undefined, { signal });
  if (signal?.aborted || ticket !== fileReads[slot] || requestedHash !== location.hash) return;
  const history = { id: series.id, title: series.title, number };
  location.hash = '#compare';
  setCompareFile(slot, { ...document, history });
  showStatus(`已将 ${versionLabel(history)} 用作${compareLabels[slot]}。`);
}

function chooseCompareVersion(slot) {
  const other = files[slot === 'older' ? 'newer' : 'older'];
  const preferred = files[slot]?.history ?? { id: other?.history?.id };
  openVersionPicker(compareLabels[slot], preferred,
    (series, number, signal) => useVersionForCompare(slot, series, number, signal));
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
  rememberComparison();
  refreshComparison();
}

function bindPromotion(card) {
  let gesture;
  let suppressClick = false;
  card.addEventListener('click', event => {
    if (suppressClick && event.detail && !event.target.closest('button, input')) event.stopImmediatePropagation();
    suppressClick = false;
  }, true);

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
    suppressClick = false;
    gesture = { id: event.pointerId, x: event.clientX, y: event.clientY };
    card.setPointerCapture(event.pointerId);
  });
  card.addEventListener('pointermove', (event) => {
    if (gesture?.id !== event.pointerId || Math.hypot(event.clientX - gesture.x, event.clientY - gesture.y) < 5) return;
    gesture.dragged = true;
    card.classList.add('is-moving');
    workspace.querySelector('#drop-older')?.classList.toggle('is-drop-target', Boolean(overOlder(event)));
  });
  card.addEventListener('pointerup', (event) => {
    if (gesture?.id !== event.pointerId) return;
    suppressClick = Boolean(gesture.dragged);
    const destination = gesture.dragged && overOlder(event);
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
      file?.history ? h('span', { class: 'file-version', title: versionLabel(file.history) }, versionLabel(file.history)) : null,
    ),
    h('div', { class: 'file-actions' },
      movable ? action('移到左侧', promoteNewer, { kind: 'small', symbol: 'arrow-left', title: '也可以把新版文件拖到旧版区域' }) : null,
      file ? action('编辑', () => startDraft(file, slot), { kind: 'link', title: `打开${label}编辑器` }) : null,
      action(file ? '更换文件' : '选择文件', () => picker.click(), { kind: 'link' }),
      action('从版本历史选择', () => chooseCompareVersion(slot), { kind: 'link' }),
      picker,
    ),
  );
  bindDropTarget(card, {
    receive: (event) => dropFile(event, (next) => loadFile(slot, next), announceError),
  });
  const history = () => {
    if (!file?.history) return chooseCompareVersion(slot);
    showSlotHistory(card, label, file.history,
      (series, number, signal) => useVersionForCompare(slot, series, number, signal));
  };
  card.tabIndex = 0;
  card.setAttribute('aria-haspopup', 'dialog');
  card.addEventListener('click', event => {
    if (!event.target.closest('button, input, a') && !window.getSelection()?.toString()) history();
  });
  card.addEventListener('keydown', event => {
    if (event.target !== card || !['Enter', ' '].includes(event.key)) return;
    event.preventDefault();
    history();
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
      : files.older || files.newer ? '选好另一侧后，差异会显示在这里。' : '拖入文件，或分别从版本历史选择旧版和新版。';
    return h('div', { class: 'diff-surface diff-empty' },
      pending ? h('p', { role: 'status', class: 'muted' }, title) : emptyState('files', title, message));
  }

  const rows = comparison.rows.slice(0, visibleRows).map((row) =>
    h('div', { class: 'diff-row' }, cell(row.older), cell(row.newer)));
  const more = comparison.rows.length > visibleRows
    ? action('显示更多行', () => {
        visibleRows += pageSize;
        render();
        document.querySelector('.diff-more button')?.focus({ preventScroll: true });
      })
    : null;
  const report = comparison.report;
  return h('div', { class: 'diff-surface' },
    h('div', { class: 'diff-scroll', tabindex: '0', 'aria-label': '逐行差异' },
      rows.length ? h('div', { class: 'diff-grid' }, rows)
        : h('p', { class: 'diff-note', role: 'status' }, report.finalNewline === null ? '两份文档内容相同。' : '只有末尾换行不同。'),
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
    h('div', { class: 'file-slots' }, fileSlot('older', compareLabels.older), fileSlot('newer', compareLabels.newer)),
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

function versionAfterDeletion(series, number) {
  if (!series.deletedVersions?.some((version) => version.number === number)) return;
  return series.versions.findLast((version) => version.number < number) ?? series.versions[0];
}

function afterVersionChange({ id, number }, removed) {
  if (savedRevision?.id === id) {
    savedRevision = undefined;
    reportMessage = undefined;
    storeComparison();
  }
  showStatus(removed ? `已删除 v${number}。` : `已恢复 v${number}。`);
  if (route().page !== 'history') return;
  if (!removed && historyState.series?.id === id) {
    window.history.replaceState(null, '', historyLink(id, number));
  }
  void loadHistory(false, true);
}

async function compareVersion({ id, title }, number) {
  const requestedHash = location.hash;
  const olderTicket = ++fileReads.older;
  const newerTicket = ++fileReads.newer;
  const current = () => requestedHash === location.hash && olderTicket === fileReads.older && newerTicket === fileReads.newer;
  try {
    const path = versionPath(id, number);
    const [sources, version] = await Promise.all([api(`${path}/sources`), api(path)]);
    if (!current()) return;
    files.older = sources.older && { ...sources.older, history: { id, title, number: version.report?.baseVersion ?? number - 1 } };
    files.newer = { ...sources.newer, history: { id, title, number } };
    savedRevision = version.report ? { id, number, report: version.report } : undefined;
    reportMessage = undefined;
    error = '';
    promoted = false;
    location.hash = '#compare';
    rememberComparison();
    refreshComparison();
  } catch (failure) {
    if (!current()) return;
    historyState = { error: failure.message };
    render();
  }
}

async function loadHistory(showLoading = true, focusSelection = false) {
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
    const replacement = series && series.id === current.id ? versionAfterDeletion(series, current.number) : null;
    const number = replacement?.number
      ?? series?.versions.find((entry) => entry.number === current.number)?.number
      ?? series?.versions.at(-1)?.number;
    const selection = series ? await api(versionPath(series.id, number)) : null;
    if (ticket !== historyRequest || route().page !== 'history') return;
    capturePage();
    const position = series && await reading.load(`history-${series.id}`);
    if (ticket !== historyRequest || route().page !== 'history') return;
    const sameVersion = Boolean(position && position.number === number);
    const page = !series ? 0 : sameVersion
      ? Math.min(position.page, historyPageCount(series.versions) - 1)
      : historyPageForVersion(series.versions, number);
    if (series) {
      lastHistoryHash = historyLink(series.id, number);
      window.history.replaceState(null, '', lastHistoryHash);
    }
    historyState = { list, series, selection, page,
      position: { timeline: position?.page === page ? position.timeline : 0, top: sameVersion ? position.top : 0 } };
    capturePage = () => {};
    render();
    const timeline = workspace.querySelector('.timeline-scroll');
    const active = timeline?.querySelector('[aria-current="true"]');
    if (focusSelection) active?.focus({ preventScroll: true });
    if (!sameVersion || focusSelection) {
      active?.scrollIntoView({ block: 'nearest' });
      window.scrollTo(0, historyState.position.top);
    }
  } catch (failure) {
    if (ticket !== historyRequest || route().page !== 'history') return;
    historyState = { error: failure.message };
    render();
  }
}

function savePending(key, entry, keepalive = false) {
  entry.work = entry.backup.flush({ document: entry.document, keepalive }).then((saved) => {
    if (saved && pendingDrafts.get(key) === entry) pendingDrafts.delete(key);
    return saved;
  });
  return entry.work;
}

function protectWriting({ key, backup, controller }) {
  if (!backup.pending()) return;
  const entry = { backup, document: controller.snapshot() };
  pendingDrafts.set(key, entry);
  void savePending(key, entry);
}

function leaveWriting(park = false) {
  if (!writing) return;
  checkpointWriting();
  protectWriting(writing);
  if (park) {
    writing.controller.deactivate();
    parkedEditor?.controller.destroy();
    parkedEditor = writing;
  } else writing.controller.destroy();
  writing = undefined;
}

async function startDraft(document, compareSlot) {
  const request = ++openingDraftRequest;
  const from = location.hash;
  const fromComparison = comparisonId;
  try {
    const key = `draft-${crypto.randomUUID()}`;
    await saveEditorDraft(key, null, document);
    if (request !== openingDraftRequest || location.hash !== from) return;
    if (compareSlot) {
      reading.set(key, { comparisonSlot: { id: fromComparison, slot: compareSlot } });
      void reading.flush();
    }
    location.hash = standaloneDraft(key);
  } catch (failure) {
    if (request !== openingDraftRequest || location.hash !== from) return;
    if (writing) writing.controller.notify(failure.message, true);
    else announceError(failure.message);
  }
}

function bindDraft(entry, revision, initial, savedAt) {
  const backup = createDraftSaver({ key: entry.key, revision, initial, savedAt,
    read: entry.controller.snapshot, onStatus(...args) {
      // A write for the previous version can finish after “保存为新版本”.
      if (entry.backup === backup) entry.controller.draftStatus(...args);
    } });
  entry.backup = backup;
}

function rememberWriting(hash) {
  lastWritingHash = hash;
  brand.href = editorNav.href = hash;
  writingLocationSave = writingLocationSave.then(() => api(editorLocationPath, { hash }, {
    keepalive: true, signal: AbortSignal.timeout(2500),
  })).catch(() => {
    if (writing?.hash === hash) writing.controller.notify('暂时无法记住这篇文档的编辑位置。', true);
  });
}

function storedWriting(entry, result, draft, title) {
  if (writing !== entry) return;
  checkpointWriting();
  protectWriting(entry);
  entry.key = `series-${result.id}-${result.number}`;
  entry.hash = editorLink(result.id, result.number);
  entry.controller.saved({ ...result, title }, draft);
  const saved = { ...draft, name: result.filename };
  bindDraft(entry, null, saved);
  const visible = entry.controller.snapshot();
  if (visible.text !== saved.text || visible.name !== saved.name) entry.backup.changed();
  else entry.controller.draftStatus('ready');
  window.history.replaceState(null, '', entry.hash);
  rememberWriting(entry.hash);
  rememberedPage = entry.hash;
  queueReading();
}

async function loadWriting(current, resumeLast = true) {
  const generic = !current.id && !current.lumenDraft && !current.draftId;
  if (writing?.hash === location.hash) return;
  const ticket = ++writingRequest;
  openingEditor?.abort();
  const opening = new AbortController();
  openingEditor = opening;
  const read = (path) => readEditor(path, opening.signal);
  leaveWriting();
  writingError = undefined;
  // Keep the last editor offscreen until the draft and version have been revalidated.
  if (parkedEditor?.hash !== location.hash) render();
  let rememberedHash;
  let moduleError;
  try {
    const definition = loadEditorModule().catch((error) => {
      moduleError = error;
      opening.abort();
    });
    if (generic && resumeLast) {
      rememberedHash = (await read(editorLocationPath)
        .catch((error) => {
          if (error.status === 404) return null;
          throw error;
        }))?.hash;
      if (rememberedHash) current = route(rememberedHash);
    }
    const status = workspace.querySelector('[role="status"]');
    const series = current.id ? await readEditorSeries(current.id, opening.signal, () => {
      if (status) status.textContent = '正在等待数据文件夹可用。如果系统询问访问权限，请选择「允许」，随后会自动打开原稿。';
    }) : null;
    if (status) status.textContent = '正在打开编辑器…';
    const replacement = series && versionAfterDeletion(series, current.number);
    const redirectedHash = replacement ? editorLink(series.id, replacement.number) : undefined;
    if (replacement) current = { ...current, number: replacement.number };
    if (ticket !== writingRequest) return;
    let key = current.lumenDraft ? `lumen-${current.lumenDraft}` : current.id ? `series-${current.id}-${current.number}`
      : current.draftId ? `draft-${current.draftId}` : null;
    key ??= (await read(draftsPath))[0]?.key ?? `draft-${crypto.randomUUID()}`;
    await pendingDrafts.get(key)?.work;
    const sourcePath = series ? `${versionPath(current.id, current.number)}/document`
      : current.lumenDraft ? `/api/lumen/inbox/${encodeURIComponent(current.lumenDraft)}` : null;
    const [persisted, progress, source, editorModule] = await Promise.all([
      read(draftPath(key)), reading.load(key), sourcePath ? read(sourcePath) : null, definition,
    ]);
    if (moduleError) throw moduleError;
    if (ticket !== writingRequest || route().page !== 'editor') return;
    let record;
    if (current.lumenDraft) {
      record = { ...source, savedName: source.name, savedText: source.text, lumenDraftId: current.lumenDraft };
    }
    if (series) {
      record = {
        ...source, savedName: source.name, savedText: source.text,
        exportName: versionFilename(series.initialFilename, current.number),
        title: series.title, id: current.id, number: current.number, latest: series.versions.at(-1).number,
      };
    }
    record ??= { name: '未命名.md', text: '', savedName: '未命名.md', savedText: '' };
    record.progress = progress;
    const comparisonSlot = progress?.comparisonSlot;
    if (comparisonSlot?.id === comparisonId) record.compareSlot = comparisonSlot?.slot;
    const initial = { name: persisted.current?.name ?? record.name, text: persisted.current?.text ?? record.text };
    const queued = pendingDrafts.get(key);
    Object.assign(record, queued?.document ?? initial);
    const { writingView } = editorModule;
    const hash = redirectedHash ?? rememberedHash ?? (generic ? standaloneDraft(key) : location.hash);
    const cached = parkedEditor;
    parkedEditor = undefined;
    if (cached?.hash === hash && cached.key === key && !queued
        && cached.record.compareSlot === record.compareSlot && cached.record.latest === record.latest
        && cached.record.title === record.title && cached.record.savedText === record.savedText) {
      const draft = cached.controller.snapshot();
      if (draft.name === record.name && draft.text === record.text) {
        writing = cached;
        bindDraft(cached, persisted.revision, initial, persisted.current?.at);
        render();
        return;
      }
    }
    cached?.controller.destroy();
    const entry = { key, hash, record, comparisonSlot };
    entry.controller = writingView(record, {
      open: startDraft,
      openDraft: (key) => { location.hash = standaloneDraft(key); },
      key: () => entry.key,
      changed: () => entry.backup.changed(),
      progress: queueReading,
      flush: () => entry.backup.flush(),
      restore(document, revision) {
        entry.backup.useRevision(revision);
        entry.controller.restore(document);
        void entry.backup.flush();
      },
      apply: (document) => {
        fileReads[record.compareSlot]++;
        promoted = false;
        location.hash = '#compare';
        setCompareFile(record.compareSlot, document);
      },
      save: async (draft) => {
        if (!record.id) {
          const destinations = await api('/api/series');
          if (writing !== entry) return;
          openSeriesDialog({
            initial: draft, destinations,
            onSaved: (result) => storedWriting(entry, result, draft, result.title),
          });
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
    bindDraft(entry, persisted.revision, initial, persisted.current?.at);
    if (queued) {
      pendingDrafts.delete(key);
      entry.backup.changed();
    } else entry.controller.draftStatus(persisted.current ? 'restored' : 'ready', '', persisted.current?.at);
    writing = entry;
    resumedEditor = undefined;
    if (generic || redirectedHash || window.history.state?.editorReload) window.history.replaceState(null, '', hash);
    rememberWriting(hash);
    render();
  } catch (failure) {
    if (ticket !== writingRequest || route().page !== 'editor') return;
    if (moduleError) {
      // A stalled import is shared by subsequent imports in the same page.
      if (!window.history.state?.editorReload && !draftPending() && !parkedEditor) {
        window.history.replaceState({ editorReload: true }, '', location.href);
        location.reload();
        return;
      }
      writingError = { message: '编辑器组件加载失败。', reload: true };
      render();
      return;
    }
    if (rememberedHash && failure.status === 404) return loadWriting(route(), false);
    if (resumedEditor === location.hash && failure.status === 404) {
      resumedEditor = undefined;
      window.history.replaceState(null, '', '#editor');
      return loadWriting(route(), false);
    }
    writingError = { message: failure.message };
    render();
  } finally {
    opening.abort();
    if (openingEditor === opening) openingEditor = undefined;
  }
}

function checkpointWriting() {
  if (!writing) return;
  reading.set(writing.key, { ...writing.controller.progress(), comparisonSlot: writing.comparisonSlot });
}

function flushReading(keepalive = false) {
  clearTimeout(readingTimer);
  readingTimer = undefined;
  if (!ready) return Promise.resolve(true);
  capturePage();
  checkpointWriting();
  reading.set('workspace', { hash: rememberedPage, historyHash: lastHistoryHash,
    comparison: comparisonId ? { id: comparisonId, rows: visibleRows, comparePosition, reportMode, reportPosition } : null });
  return reading.flush(keepalive);
}

function queueReading() {
  if (ready && readingTimer === undefined) readingTimer = setTimeout(() => void flushReading(), 275);
}

function mountReading(view, page) {
  const id = comparisonId;
  const mode = reportMode;
  const diff = view.querySelector('.diff-scroll');
  const timeline = view.querySelector('.timeline-scroll');
  let top = 0;
  capturePage = () => {};
  if (view.classList.contains('report-page')) {
    top = reportPosition[mode] ?? 0;
    capturePage = () => {
      if (id === comparisonId) reportPosition = { ...reportPosition, [mode]: scrollOffset(window.scrollY) };
    };
  } else if (diff) {
    top = comparePosition.top ?? 0;
    diff.scrollTop = comparePosition.scroll ?? 0;
    diff.scrollLeft = comparePosition.left ?? 0;
    capturePage = () => {
      if (id === comparisonId) comparePosition = { top: scrollOffset(window.scrollY),
        scroll: scrollOffset(diff.scrollTop), left: scrollOffset(diff.scrollLeft) };
    };
  } else if (timeline) {
    const shown = historyState;
    top = shown.position.top;
    timeline.scrollTop = shown.position.timeline;
    capturePage = () => {
      const position = { top: scrollOffset(window.scrollY), timeline: scrollOffset(timeline.scrollTop) };
      shown.position = position;
      reading.set(`history-${shown.series.id}`, { number: shown.selection.version.number, page: shown.page, ...position });
    };
  }
  window.scrollTo(0, top);
  if (page === 'editor') writing?.controller.activate();
}

function render() {
  const { page } = route();
  capturePage();
  brand.href = editorNav.href = page === 'editor' ? location.hash : (lastWritingHash ?? editorLink());
  historyNav.href = lastHistoryHash ?? '#history';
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
      useVersion: useVersionForCompare,
      changed: afterVersionChange,
      setPage: (page) => { historyState.page = page; queueReading(); },
      reload: loadHistory,
    });
  } else if (page === 'settings') {
    view = settingsView();
  } else if (page === 'lumen') {
    view = review.element;
  } else if (page === 'editor') {
    view = writing?.controller.element ?? h('section', { class: 'page' }, h('h1', {}, 'Markdown 编辑器'),
      writingError
        ? h('div', { class: 'notice error', role: 'alert' }, writingError.message,
          writingError.reload ? action('重新加载', () => location.reload(), { kind: 'small' })
            : action('重试', () => loadWriting(route()), { kind: 'small' }))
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
  if (workspace.firstElementChild !== view) {
    draftSlot.replaceChildren(...(page === 'editor' && writing ? [writing.controller.indicator] : []));
    workspace.replaceChildren(view);
    mountReading(view, page);
  }
  rememberedPage = page === 'editor' ? writing?.hash ?? location.hash
    : page === 'history' ? lastHistoryHash ?? '#history'
      : page === 'lumen' ? (lumenHash.test(location.hash) ? location.hash : '#history') : `#${page}`;
  queueReading();
}

function navigate() {
  if (!ready) return;
  if (location.hash === editorLink() && lastWritingHash) {
    window.history.replaceState(null, '', lastWritingHash);
  }
  const current = route();
  review?.destroy();
  review = current.page === 'lumen' ? lumenReview(current, afterSave) : null;
  if (current.page === 'editor') {
    historyRequest++;
    void loadWriting(current);
    return;
  }
  writingRequest++;
  openingEditor?.abort();
  leaveWriting(true);
  if (current.page === 'history') {
    loadHistory();
  } else {
    historyRequest++;
    render();
  }
}

window.addEventListener('hashchange', navigate);
window.addEventListener('scroll', queueReading, { passive: true, capture: true });
window.addEventListener('focus', () => {
  if (route().page !== 'history' || document.getElementById('series-dialog').open) return;
  const menu = workspace.querySelector('.version-menu');
  if (!menu?.showPopover || !menu.matches(':popover-open')) loadHistory(false);
});
window.addEventListener('dragover', (event) => {
  if (hasFiles(event)) event.preventDefault();
});
window.addEventListener('drop', (event) => {
  if (hasFiles(event)) event.preventDefault();
});
const draftPending = () => writing?.backup.pending() || pendingDrafts.size > 0;

async function flushDrafts(keepalive = false) {
  const writes = [...pendingDrafts].map(([key, entry]) => savePending(key, entry, keepalive));
  if (writing?.backup.pending()) writes.push(writing.backup.flush({ keepalive }));
  return (await Promise.all(writes)).every(Boolean);
}

window.textCompareFlushDrafts = async () => {
  let locationSave;
  do {
    while (draftPending()) if (!await flushDrafts()) return false;
    locationSave = writingLocationSave;
    await locationSave;
  } while (draftPending() || locationSave !== writingLocationSave);
  return await flushReading() ? true : 'reading-progress';
};
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) return;
  if (draftPending()) void flushDrafts(true);
  void flushReading(true);
});
window.addEventListener('beforeunload', (event) => {
  void flushReading(true);
  if (!draftPending()) return;
  void flushDrafts(true);
  event.preventDefault();
  event.returnValue = '';
});

async function resumeWorkspace() {
  window.history.scrollRestoration = 'manual';
  const [previous, pair, editorLocation] = await Promise.all([reading.load('workspace'), reading.load('comparison'),
    api(editorLocationPath, undefined, { signal: AbortSignal.timeout(2500) }).catch(() => null)]);
  lastWritingHash = editorLocation?.hash;
  lastHistoryHash = previous?.historyHash ?? null;
  if (pair) {
    comparisonId = pair.id;
    files.older = pair.older;
    files.newer = pair.newer;
    promoted = pair.promoted;
    const position = previous?.comparison;
    if (position?.id === comparisonId) {
      visibleRows = Math.max(pageSize, position.rows || pageSize);
      comparePosition = position.comparePosition ?? {};
      reportMode = position.reportMode === 'source' ? 'source' : 'preview';
      reportPosition = position.reportPosition ?? {};
    }
    const version = pair.savedVersion;
    if (version) {
      const saved = await api(versionPath(version.id, version.number), undefined, { signal: AbortSignal.timeout(3000) }).catch(() => null);
      if (saved?.report && (saved.report.baseVersion ?? version.number - 1) === version.base) {
        savedRevision = { ...version, report: saved.report };
      }
    }
  }
  if (!location.hash) {
    const hash = previous?.hash ?? lastWritingHash ?? '#editor';
    if (hash.startsWith('#editor/')) resumedEditor = hash;
    window.history.replaceState(null, '', hash);
  }
  if (route().page === 'report' && !(files.older && files.newer)) window.history.replaceState(null, '', '#compare');
  ready = true;
  refreshComparison(false);
  navigate();
}

void resumeWorkspace();
