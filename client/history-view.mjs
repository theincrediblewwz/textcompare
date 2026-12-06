import { documentTitle, reportFilename } from '../shared/documents.mjs';
import { exportSeriesReport, reportBody } from './report-view.mjs';
import { action, api, bindDropTarget, dropFile, emptyState, fileInput, h, icon, readDocument, showStatus } from './ui.mjs';

const day = new Intl.DateTimeFormat('zh-CN', { month: 'long', day: 'numeric' });
const fullDay = new Intl.DateTimeFormat('sv-SE', { year: 'numeric', month: '2-digit', day: '2-digit' });
export const versionPath = (id, number) => `/api/series/${id}/versions/${number}`;
export const historyLink = (id, number) => `#history/${id}${number ? `/${number}` : ''}`;
export const editorLink = (id, number) => id ? `#editor/${id}/${number}` : '#editor';

function downloadLink(path, text, filename) {
  return h('a', { class: 'button button-secondary', href: path, download: filename },
    icon('download'), text);
}

export function historyView(state, actions) {
  if (state.loading) {
    return h('section', { class: 'page' }, h('h1', {}, '版本历史'), h('p', { role: 'status', class: 'muted' }, '正在读取版本历史…'));
  }
  if (state.error) {
    return h('section', { class: 'page' }, h('h1', {}, '版本历史'), h('p', { role: 'alert', class: 'notice error' }, state.error),
      action('重新读取', actions.reload));
  }
  const { list, series, selection } = state;
  if (!series) {
    return h('section', { class: 'page' }, h('h1', {}, '版本历史'),
      emptyState('clock-history', '建立一份文档的版本历史', '导入初始版本，之后每次更新都会和上一版比较。',
        action('新建系列', actions.create, { kind: 'primary', symbol: 'plus-lg' })),
    );
  }

  const { version, report } = selection;
  const path = versionPath(series.id, version.number);
  const filename = report ? reportFilename(series.title, version.number) : version.fileName;
  const notice = h('p', { class: 'notice', role: 'status', hidden: true });
  function showNotice(text, failed = false) {
    notice.textContent = text;
    notice.classList.toggle('error', failed);
    notice.hidden = false;
  }
  const name = list.length === 1 ? h('h1', {}, series.title) : h('h1', {},
    h('select', {
      class: 'series-select', 'aria-label': '选择文档系列',
      onchange: (event) => { location.hash = historyLink(event.target.value); },
    }, list.map((entry) => h('option', { value: entry.id, selected: entry.id === series.id }, entry.title))),
  );

  const revisions = series.versions.slice().reverse().map((entry) =>
    h('li', {},
      h('a', {
        href: historyLink(series.id, entry.number),
        'aria-current': entry.number === version.number ? 'true' : null,
        class: 'version-entry',
      },
        h('span', { class: 'timeline-dot', 'aria-hidden': 'true' }),
        h('span', { class: 'version-entry-body' },
          h('strong', {}, `v${entry.number}`),
          h('span', { class: 'version-entry-title' }, entry.title),
          h('time', { datetime: entry.createdAt }, day.format(new Date(entry.createdAt))),
        ),
      ),
    ),
  );

  return h('section', { class: 'history-page' },
    h('div', { class: 'history-heading' },
      h('div', { class: 'series-heading-wrap' },
        h('div', { class: 'series-heading' }, name,
          h('span', { class: 'series-count' }, `${series.versions.length} 个版本`)),
        h('div', { class: 'series-location' },
          h('code', {}, series.directory),
          action('打开系列文件夹', async () => {
            try {
              await api('/api/storage/reveal', { seriesId: series.id });
            } catch (error) {
              showNotice(error.message, true);
            }
          }, { kind: 'link', symbol: 'folder2-open' }),
        ),
      ),
      h('div', { class: 'actions' },
        action('新建系列', actions.create),
        action('添加版本', () => actions.append(series), { kind: 'primary', symbol: 'plus-lg' }),
      ),
    ),
    h('div', { class: 'history-layout' },
      h('aside', { class: 'timeline', 'aria-label': '版本记录' },
        h('h2', {}, '版本记录'),
        h('ol', { class: 'timeline-list' }, revisions),
      ),
      h('article', { class: 'history-document' },
        h('header', { class: 'history-document-heading' },
          h('div', { class: 'history-document-title' },
            h('h2', {}, `v${version.number} · ${version.title}`),
            h('p', { class: 'report-meta' },
              report ? `v${version.number - 1} → v${version.number}　·　` : '',
              h('time', { datetime: version.createdAt }, fullDay.format(new Date(version.createdAt))),
            ),
            h('p', { class: 'history-filename' }, filename),
          ),
          h('div', { class: 'actions' },
            h('a', { class: 'button button-secondary', href: editorLink(series.id, version.number) }, '打开编辑器'),
            report
            ? action('导出 Markdown', async (event) => {
                const button = event.currentTarget;
                button.disabled = true;
                try {
                  const message = await exportSeriesReport(path);
                  showNotice(message);
                } catch (error) {
                  showNotice(error.message, true);
                } finally {
                  button.disabled = false;
                }
              }, { symbol: 'download' })
            : downloadLink(`${path}/source.md`, '下载原文', filename)),
        ),
        notice,
        report ? reportBody(report) : h('p', { class: 'muted' }, '这是本系列的初始版本，后续版本会以它为起点。'),
        report ? action('对照原文', () => actions.compare(series.id, version.number), { kind: 'link' }) : null,
      ),
    ),
  );
}

export function openSeriesDialog({ pair, initial, series, onSaved }) {
  const dialog = document.getElementById('series-dialog');
  let selected = initial ?? pair?.older;
  let reading = 0;
  let saving = false;
  const latest = series?.versions.at(-1)?.number;
  const title = series ? '添加版本' : '新建版本系列';
  const message = h('p', { class: 'notice error dialog-error', role: 'alert', hidden: true });
  const titleField = h('input', {
    type: 'text', name: 'title', maxlength: '100', placeholder: '例如：写作手册',
    value: selected ? documentTitle(selected) : '',
  });
  const labelField = h('input', { type: 'text', name: 'label', maxlength: '100', placeholder: '例如：完善发布前检查' });
  const fileName = h('span', { class: 'dialog-filename' }, '拖入 Markdown 文件');
  const save = h('button', { type: 'submit', class: 'button button-primary', disabled: !selected }, '保存');

  function error(text) {
    message.hidden = !text;
    message.textContent = text;
  }

  async function select(file) {
    if (saving) return;
    const ticket = ++reading;
    save.disabled = true;
    error('');
    try {
      const document = await readDocument(file);
      if (!dialog.open || ticket !== reading) return;
      selected = document;
      fileName.textContent = document.name;
      if (!series && !titleField.value.trim()) titleField.value = documentTitle(document);
    } catch (failure) {
      if (ticket === reading) error(failure.message);
    } finally {
      if (ticket === reading) save.disabled = !selected;
    }
  }

  const picker = fileInput(series ? '选择新版本文件' : '选择初始版本文件', select);
  const drop = h('div', { class: 'dialog-drop' }, icon('file-earmark-text'), fileName,
    action('选择文件', () => picker.click(), { kind: 'link' }), picker);
  bindDropTarget(drop, { receive: (event) => dropFile(event, select, error) });

  const cancel = action('取消', () => dialog.close());
  const form = h('form', {
    class: 'dialog-form',
    onsubmit: async (event) => {
      event.preventDefault();
      if (saving || !selected || save.disabled) return;
      saving = true;
      cancel.disabled = true;
      save.disabled = true;
      save.textContent = '正在保存…';
      error('');
      try {
        const label = labelField.value.trim();
        const result = await (series
          ? api(`/api/series/${series.id}/versions`, { document: selected, label, baseVersion: latest })
          : api('/api/series', { first: selected, second: pair?.newer, title: titleField.value.trim(), label }));
        dialog.close();
        showStatus(`已保存 v${result.number}。`);
        onSaved(result);
      } catch (failure) {
        error(failure.message);
      } finally {
        saving = false;
        cancel.disabled = false;
        save.disabled = !selected;
        save.textContent = '保存';
      }
    },
  },
    h('h2', { id: 'series-dialog-title' }, title),
    series
      ? h('p', { class: 'muted' }, `v${latest + 1} 将与 v${latest} 比较，差异报告会随版本一起保存。`)
      : h('label', { class: 'field' }, '系列名称', titleField),
    pair
      ? h('div', { class: 'picked-pair' }, h('p', {}, `v1　${pair.older.name}`), h('p', {}, `v2　${pair.newer.name}`))
      : initial ? h('div', { class: 'picked-pair' }, h('p', {}, `v${series ? latest + 1 : 1}　${initial.name}`)) : drop,
    (series || pair) ? h('label', { class: 'field' }, '版本标题（可选）', labelField) : null,
    message,
    h('div', { class: 'dialog-footer' }, cancel, save),
  );
  dialog.setAttribute('aria-labelledby', 'series-dialog-title');
  dialog.oncancel = (event) => { if (saving) event.preventDefault(); };
  dialog.replaceChildren(form);
  dialog.showModal();
  if (series && !initial) drop.querySelector('button').focus();
  else (series ? labelField : titleField).focus();
}
