import { reportMarkdown } from '../shared/comparison.mjs';
import { reportFilename } from '../shared/documents.mjs';
import { action, api, downloadText, h, icon, showStatus } from './ui.mjs';

export const counts = (report) => `新增 ${report.addedCount} 行 · 删除 ${report.removedCount} 行`;

function previewLine(text) {
  return text.replace(/^( {0,3})[-*+][ \t]+(?=\S)/, '$1');
}

function changeList(title, lines, added) {
  if (!lines.length) return null;
  const kind = added ? 'addition' : 'deletion';
  const marker = added ? '+' : '−';
  if (lines.length > 250) {
    return h('div', { class: `report-changes ${kind}` }, h('h3', {}, title),
      h('pre', { class: 'report-long-lines' }, lines.map((line) => `${marker} ${line.text}`).join('\n')));
  }
  return h('div', { class: `report-changes ${kind}` },
    h('h3', {}, title),
    h('ul', { class: 'report-lines' }, lines.map((line) =>
      h('li', { title: `${added ? '新版' : '旧版'}第 ${line.number} 行` },
        h('span', { class: 'change-marker', 'aria-hidden': 'true' }, marker),
        h('span', { class: 'change-text' }, previewLine(line.text) || h('span', { class: 'muted' }, '空行')),
      ),
    )),
  );
}

export function reportBody(report) {
  const identical = !report.sections.length && report.finalNewline === null;
  return h('div', { class: 'report-body' },
    report.coarse ? h('p', { class: 'callout' }, '改动较多，部分内容按整段展示。') : null,
    identical ? h('p', { class: 'muted identical' }, '两份文档的内容一致。') : null,
    report.sections.map((section) => h('section', { class: 'report-section' },
      h('h2', {}, section.heading),
      changeList('新增', section.added, true),
      changeList('删除', section.removed, false),
    )),
    report.finalNewline === null ? null : h('section', { class: 'report-section' },
      h('h2', {}, '文件末尾'), h('p', {}, report.finalNewline ? '新增末尾换行。' : '删除末尾换行。')),
  );
}

export function exportReport(report) {
  downloadText(reportFilename(report.title, report.version, report.baseVersion), reportMarkdown(report));
  showStatus('已发起 Markdown 文件下载。');
}

export async function exportSeriesReport(path) {
  const { filename, markdown } = await api(`${path}/export`, {});
  downloadText(filename, markdown);
  return '报告已保存到系列的 Export 文件夹。';
}

export function reportView(report, mode, changeMode, saveToHistory, exportCurrent, message) {
  return h('section', { class: 'report-page' },
    h('a', { href: '#compare', class: 'back-link' }, icon('chevron-left'), '对照原文'),
    h('div', { class: 'report-toolbar' },
      h('div', { class: 'report-sources' },
        h('div', {}, h('strong', {}, '旧版'), h('span', {}, report.older)),
        icon('arrow-right'),
        h('div', {}, h('strong', {}, '新版'), h('span', {}, report.newer)),
      ),
      h('div', { class: 'actions' },
        action('存为版本系列', saveToHistory),
        action('导出 Markdown', exportCurrent, { kind: 'primary', symbol: 'download' }),
      ),
    ),
    h('div', { class: 'subnav', 'aria-label': '报告显示方式' },
      h('button', { type: 'button', 'aria-pressed': String(mode === 'preview'), onclick: () => changeMode('preview') }, '预览'),
      h('button', { type: 'button', 'aria-pressed': String(mode === 'source'), onclick: () => changeMode('source') }, 'Markdown 源码'),
    ),
    message ? h('p', { class: `notice report-notice${message.failed ? ' error' : ''}`, role: 'status' }, message.text) : null,
    mode === 'preview' ? h('article', { class: 'report-document' },
      h('h1', {}, `${report.title} · 差异报告`),
      h('p', { class: 'report-meta' }, counts(report)),
      reportBody(report),
    ) : h('pre', { class: 'markdown-source', 'aria-label': 'Markdown 源码' }, reportMarkdown(report)),
  );
}
