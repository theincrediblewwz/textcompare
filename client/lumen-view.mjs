import { editorLink, historyLink, openSeriesDialog } from './history-view.mjs';
import { counts, exportReport, reportBody } from './report-view.mjs';
import { action, api, downloadText, h, icon } from './ui.mjs';

export const lumenTransfers = '/api/lumen/transfers';

export function lumenReview({ id, returnId }, onSaved) {
  const element = h('section', { class: 'page lumen-page' });
  const path = `${lumenTransfers}/${encodeURIComponent(id ?? '')}`;
  const heading = h('h1', {}, 'Lumen 回传对比');
  const description = h('p', { class: 'page-description' });
  const headingActions = h('div', { class: 'actions' });
  const headingRow = h('div', { class: 'page-heading' }, h('div', {}, heading, description), headingActions);
  const notice = h('p', { class: 'notice', hidden: true, role: 'status' });
  const content = h('div', {}, h('p', { class: 'muted', role: 'status' }, '正在读取 Lumen 回传…'));
  element.append(headingRow, notice, content);
  let worker;
  let timer;
  let disposed = false;
  let checking = false;
  let awaitingReturn = false;

  function notify(text, failed = false) {
    notice.textContent = text;
    notice.hidden = !text;
    notice.classList.toggle('error', failed);
  }

  function compare({ original, result, series }) {
    const returned = result.document;
    if (!returnId) window.history.replaceState(null, '', `#lumen/${id}/${result.returnId}`);
    const save = action(series ? '保存回原系列' : '存为版本系列', async () => {
      save.disabled = true;
      try {
        const latestSeries = series ? await api(`/api/series/${series.id}`) : null;
        if (disposed) return;
        notify('');
        openSeriesDialog(latestSeries
          ? { series: latestSeries, initial: returned, onSaved }
          : { pair: { older: original, newer: returned }, onSaved });
      } catch (error) {
        notify(error.message, true);
      } finally {
        save.disabled = false;
      }
    }, { kind: 'primary' });
    const exportDiff = action('导出差异报告', () => exportReport(report), { symbol: 'download', disabled: true });
    const summary = h('p', { class: 'report-meta', role: 'status' }, '正在对比发送时的稿件和 Lumen 回传稿…');
    const changes = h('div');
    let report;

    headingActions.append(action('下载回传 Markdown', () => downloadText(returned.name, returned.text), { symbol: 'download' }), save);
    content.replaceChildren(h('div', { class: 'report-toolbar' },
      h('div', { class: 'report-sources' },
        h('div', {}, h('strong', {}, '发送时的稿件'), h('span', {}, original.name)),
        icon('arrow-right'),
        h('div', {}, h('strong', {}, 'Lumen 回传稿'), h('span', {}, returned.name))),
      exportDiff,
    ), h('article', { class: 'report-document' }, h('h2', {}, '章节差异'), summary, changes));

    worker = new Worker('/assets/compare-worker.js', { type: 'module' });
    function failed(message) {
      summary.textContent = message;
      summary.classList.add('error');
    }
    worker.addEventListener('message', ({ data }) => {
      if (data.error) return failed(data.error);
      report = data.comparison.report;
      if (series) report.title = series.title;
      summary.textContent = counts(report);
      changes.replaceChildren(reportBody(report));
      exportDiff.disabled = false;
    }, { once: true });
    worker.addEventListener('error', () => failed('暂时无法对比这两份文档。请重新打开此页。'), { once: true });
    worker.postMessage({ older: original, newer: returned, includeRows: false });
  }

  function showWaiting(state) {
    awaitingReturn = true;
    const retry = action('重新发送到 Lumen', async () => {
      retry.disabled = true;
      try {
        const sent = await api(`${path}/retry`, {});
        if (!disposed && awaitingReturn) notify(sent.confirmed ? 'Lumen 已确认收到。' : 'Lumen 仍未确认收到，可以稍后再试。', !sent.confirmed);
      } catch (error) {
        if (!disposed && awaitingReturn) notify(error.message, true);
      } finally {
        retry.disabled = false;
      }
    });
    content.replaceChildren(h('div', { class: 'settings-card' },
      h('h2', {}, '等待 Lumen 回传'),
      h('p', { class: 'muted' }, `在 Lumen 编辑「${state.original.name}」，完成后点「送回 TextCompare」。本页会自动显示结果。`),
      h('div', { class: 'actions' }, retry,
        h('a', { class: 'button button-secondary', href: editorLink(state.series?.id, state.series?.sourceVersion) }, '返回编辑器')),
    ));
  }

  async function load() {
    if (disposed || checking) return;
    checking = true;
    clearTimeout(timer);
    try {
      const state = await api(returnId ? `${path}/${encodeURIComponent(returnId)}` : path);
      if (disposed) return;
      if (state.series && !headingActions.children.length) {
        const { id: seriesId, title, sourceVersion } = state.series;
        description.textContent = `从「${title}」v${sourceVersion} 的编辑器发出`;
        headingActions.append(h('a', { class: 'button button-secondary', href: historyLink(seriesId, sourceVersion) }, '打开原系列'));
      }
      if (state.result) {
        awaitingReturn = false;
        notify('');
        compare(state);
      } else {
        if (!awaitingReturn) showWaiting(state);
        timer = setTimeout(load, 2500);
      }
    } catch (error) {
      if (disposed) return;
      if (awaitingReturn && error.status !== 404) {
        timer = setTimeout(load, 2500);
      } else {
        notify(error.message, true);
        content.replaceChildren(action('重新读取', load));
      }
    } finally {
      checking = false;
    }
  }

  void load();
  return { element, destroy() { disposed = true; clearTimeout(timer); worker?.terminate(); } };
}
