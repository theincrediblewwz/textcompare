import { documentTitle, reportFilename } from '../shared/documents.mjs';
import { exportSeriesReport, reportBody } from './report-view.mjs';
import { action, api, bindDropTarget, dropFile, emptyState, fileInput, h, icon, readDocument, showStatus } from './ui.mjs';

const day = new Intl.DateTimeFormat('zh-CN', { month: 'long', day: 'numeric' });
const fullDay = new Intl.DateTimeFormat('sv-SE', { year: 'numeric', month: '2-digit', day: '2-digit' });
const pageSize = 40;
export const versionPath = (id, number) => `/api/series/${id}/versions/${number}`;
export const historyLink = (id, number) => `#history/${id}${number ? `/${number}` : ''}`;
export const editorLink = (id, number) => id ? `#editor/${id}/${number}` : '#editor';
export const historyPageCount = (versions) => Math.max(1, Math.ceil(versions.length / pageSize));

export function historyPageForVersion(versions, number) {
  const index = versions.findIndex((version) => version.number === number);
  return index < 0 ? 0 : Math.floor((versions.length - 1 - index) / pageSize);
}

export function historyPageEntries(versions, page) {
  const end = Math.max(0, versions.length - page * pageSize);
  return versions.slice(Math.max(0, end - pageSize), end).reverse();
}

function downloadLink(path, text, filename) {
  return h('a', { class: 'button button-secondary', href: path, download: filename },
    icon('download'), text);
}

function openVersionDialog(series, onChanged, target) {
  const dialog = document.getElementById('series-dialog');
  const removing = Boolean(target);
  const message = h('p', { class: 'notice error dialog-error', role: 'alert', hidden: true });
  let saving = false;
  const close = action(removing ? '取消' : '关闭', () => dialog.close());

  async function change(version) {
    if (saving) return;
    saving = true;
    const buttons = [...dialog.querySelectorAll('button')];
    for (const button of buttons) button.disabled = true;
    message.hidden = true;
    try {
      const result = await api(`${versionPath(series.id, version.number)}/${removing ? 'trash' : 'restore'}`, {});
      dialog.close();
      onChanged(result, removing);
    } catch (error) {
      message.textContent = error.message;
      message.hidden = false;
    } finally {
      saving = false;
      for (const button of buttons) button.disabled = false;
    }
  }

  const items = removing ? h('p', { class: 'muted' },
    `v${target.number} · ${target.title} 将移到「已删除」，可以随时恢复。`)
    : h('ul', { class: 'deleted-version-list' }, series.deletedVersions.slice().reverse().map((version) =>
      h('li', {},
        h('span', {}, `v${version.number} · ${version.title}`),
        action('恢复', () => change(version), { title: `恢复 v${version.number}` }),
      ),
    ));

  dialog.setAttribute('aria-labelledby', 'version-dialog-title');
  dialog.oncancel = (event) => { if (saving) event.preventDefault(); };
  dialog.replaceChildren(h('div', { class: 'dialog-form' },
    h('h2', { id: 'version-dialog-title' }, removing ? `删除 v${target.number}` : '已删除的版本'),
    items,
    message,
    h('div', { class: 'dialog-footer' }, close,
      removing ? action('删除版本', () => change(target), { kind: 'danger' }) : null),
  ));
  dialog.showModal();
  close.focus();
}

function versionMenu(series, onChanged, choose, reveal) {
  let target;
  const canDelete = series.versions.length > 1;
  const item = (label, run, attrs = {}) => h('button', {
    type: 'button', role: 'menuitem', ...attrs,
    onclick: () => {
      menu.hidePopover();
      run(target);
    },
  }, label);
  const oldSlot = item('用作旧版', (version) => choose('older', version));
  const newSlot = item('用作新版', (version) => choose('newer', version));
  const finder = item('在 Finder 中显示', reveal);
  const remove = item('删除版本', (version) => openVersionDialog(series, onChanged, version),
    { class: 'danger', disabled: !canDelete });
  const hint = canDelete ? null : h('p', {}, '至少保留一个版本');
  const menu = h('div', { class: 'version-menu', popover: 'auto', role: 'menu', 'aria-label': '版本操作' },
    oldSlot, newSlot, finder, remove, hint);

  function open(event, version, compareOnly = false) {
    event.preventDefault();
    if (!menu.showPopover) {
      if (!compareOnly && canDelete) openVersionDialog(series, onChanged, version);
      return;
    }
    finder.hidden = remove.hidden = compareOnly;
    if (hint) hint.hidden = compareOnly;
    menu.setAttribute('aria-label', compareOnly ? '加入对比' : '版本操作');
    const bounds = event.currentTarget.getBoundingClientRect();
    const atPointer = event.type === 'contextmenu' && (event.clientX || event.clientY);
    const x = atPointer ? event.clientX : bounds.right;
    const y = atPointer ? event.clientY : bounds.bottom;
    target = version;
    if (!menu.matches(':popover-open')) menu.showPopover();
    menu.style.left = `${Math.max(6, Math.min(x, innerWidth - menu.offsetWidth - 6))}px`;
    menu.style.top = `${Math.max(6, Math.min(y, innerHeight - menu.offsetHeight - 6))}px`;
    oldSlot.focus({ preventScroll: true });
  }

  return { menu, open };
}

function historyTimeline(series, version, page, actions, open) {
  const renderEntry = (entry) => h('li', { class: 'version-row', oncontextmenu: (event) => open(event, entry) },
    h('a', {
      href: historyLink(series.id, entry.number),
      'aria-current': entry.number === version.number ? 'true' : null,
      class: 'version-entry',
      onkeydown: (event) => {
        if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) open(event, entry);
      },
    },
      h('span', { class: 'timeline-dot', 'aria-hidden': 'true' }),
      h('span', { class: 'version-entry-body' },
        h('strong', {}, `v${entry.number}`),
        h('span', { class: 'version-entry-title' }, entry.title),
        h('time', { datetime: entry.createdAt }, day.format(new Date(entry.createdAt))),
      ),
    ),
    h('button', {
      type: 'button', class: 'version-more', 'aria-label': `v${entry.number} 的操作`, 'aria-haspopup': 'menu',
      onclick: (event) => open(event, entry),
    }, '⋯'),
  );
  const versions = h('ol', { class: 'timeline-list' });
  const scroll = h('div', { class: 'timeline-scroll' }, versions);
  const total = historyPageCount(series.versions);
  const previous = action('上一页', () => goToPage(page - 1), { kind: 'link' });
  const next = action('下一页', () => goToPage(page + 1), { kind: 'link' });
  const field = h('input', { type: 'number', min: 1, max: total, step: 1, required: true, 'aria-label': '版本页码' });
  const pager = h('nav', { class: 'timeline-pager', 'aria-label': '版本分页', hidden: total < 2 },
    previous,
    h('form', { onsubmit: (event) => { event.preventDefault(); goToPage(field.valueAsNumber - 1); } },
      field, h('span', {}, `/ ${total}`)),
    next,
  );

  function paintPage() {
    versions.replaceChildren(...historyPageEntries(series.versions, page).map(renderEntry));
    field.value = String(page + 1);
    previous.disabled = page === 0;
    next.disabled = page === total - 1;
    scroll.scrollTop = 0;
  }

  function goToPage(target) {
    page = Math.max(0, Math.min(target, total - 1));
    paintPage();
    actions.setPage(page);
    showStatus(`版本记录第 ${page + 1} 页，共 ${total} 页。`);
  }

  paintPage();
  return h('aside', { class: 'timeline', 'aria-label': '版本记录' },
    h('div', { class: 'timeline-heading' }, h('h2', {}, '版本记录'),
      series.deletedVersions?.length
        ? action(`已删除 (${series.deletedVersions.length})`, () => openVersionDialog(series, actions.changed), { kind: 'link' })
        : null),
    pager, scroll,
  );
}

export function historyView(state, actions) {
  if (state.loading) {
    return h('section', { class: 'page' }, h('h1', {}, '版本历史'), h('p', { role: 'status', class: 'muted' }, '正在读取版本历史…'));
  }
  if (state.error) {
    return h('section', { class: 'page' }, h('h1', {}, '版本历史'), h('p', { role: 'alert', class: 'notice error' }, state.error),
      action('重新读取', actions.reload));
  }
  const { list, series, selection, page } = state;
  if (!series) {
    return h('section', { class: 'page' }, h('h1', {}, '版本历史'),
      emptyState('clock-history', '建立一份文档的版本历史', '导入初始版本，之后每次更新都会和上一版比较。',
        action('新建系列', actions.create, { kind: 'primary', symbol: 'plus-lg' })),
    );
  }

  const { version, report } = selection;
  const path = versionPath(series.id, version.number);
  const base = report?.baseVersion ?? version.number - 1;
  const filename = report ? reportFilename(series.title, version.number, base) : version.fileName;
  const notice = h('p', { class: 'notice', role: 'status', hidden: true });
  function showNotice(text, failed = false) {
    notice.textContent = text;
    notice.classList.toggle('error', failed);
    notice.hidden = false;
  }
  async function chooseVersion(slot, target) {
    try {
      await actions.useVersion(slot, series, target.number);
    } catch (error) {
      showNotice(error.message, true);
    }
  }

  async function revealVersion(target) {
    try {
      const { temporary } = await api(`${versionPath(series.id, target.number)}/reveal`, {});
      showNotice(`已在 Finder 中显示 v${target.number} 的${temporary ? '临时还原文件' : '原文'}。`);
    } catch (error) {
      showNotice(error.message, true);
    }
  }

  const { menu, open } = versionMenu(series, actions.changed, chooseVersion, revealVersion);
  const name = list.length === 1 ? h('h1', {}, series.title) : h('h1', {},
    h('select', {
      class: 'series-select', 'aria-label': '选择文档系列',
      onchange: (event) => { location.hash = historyLink(event.target.value); },
    }, list.map((entry) => h('option', { value: entry.id, selected: entry.id === series.id }, entry.title))),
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
      historyTimeline(series, version, page, actions, open),
      h('article', { class: 'history-document' },
        h('header', { class: 'history-document-heading' },
          h('div', { class: 'history-document-title' },
            h('h2', {}, `v${version.number} · ${version.title}`),
            h('p', { class: 'report-meta' },
              report ? `v${base} → v${version.number}　·　` : '',
              h('time', { datetime: version.createdAt }, fullDay.format(new Date(version.createdAt))),
            ),
            h('p', { class: 'history-filename' }, filename),
          ),
          h('div', { class: 'history-document-actions', role: 'group', 'aria-label': '版本详情操作' },
            h('a', { class: 'button button-secondary', href: editorLink(series.id, version.number) }, '打开编辑器'),
            h('button', { type: 'button', class: 'button button-secondary', 'aria-haspopup': 'menu',
              onclick: (event) => open(event, version, true) }, '加入对比'),
            action('在 Finder 中显示', async (event) => {
              const button = event.currentTarget;
              button.disabled = true;
              try {
                await revealVersion(version);
              } finally {
                button.disabled = false;
              }
            }, { symbol: 'folder2-open' }),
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
        report ? action('对照原文', () => actions.compare(series, version.number), { kind: 'link' }) : null,
      ),
    ),
    menu,
  );
}

export function openSeriesDialog({ pair, initial, series, destinations, normalizeFilename, onSaved }) {
  const dialog = document.getElementById('series-dialog');
  let selected = initial ?? pair?.older;
  let reading = 0;
  let saving = false;
  const latest = series?.versions.at(-1)?.number;
  const title = destinations ? '保存到版本系列' : series ? '添加版本' : '新建版本系列';
  const message = h('p', { class: 'notice error dialog-error', role: 'alert', hidden: true });
  const titleField = h('input', {
    type: 'text', name: 'title', maxlength: '100', placeholder: '例如：写作手册',
    value: selected ? documentTitle(selected) : '',
  });
  const labelField = h('input', { type: 'text', name: 'label', maxlength: '100', placeholder: '例如：完善发布前检查' });
  const fileName = h('span', { class: 'dialog-filename' }, '拖入 Markdown 文件');
  const save = h('button', { type: 'submit', class: 'button button-primary', disabled: !selected }, '保存');
  const destination = destinations?.length ? h('select', {
    name: 'series', onchange: updateDestination,
  },
  h('option', { value: '' }, '新建版本系列'),
  destinations.map((entry) => h('option', { value: entry.id }, entry.title)),
  ) : null;
  const titleRow = h('label', { class: 'field' }, '系列名称', titleField);
  const labelRow = h('label', { class: 'field' }, '版本标题（可选）', labelField);

  function updateDestination() {
    titleRow.hidden = Boolean(destination?.value);
    labelRow.hidden = !series && !pair && !destination?.value;
    save.textContent = destination?.value ? '保存为新版本' : '保存';
  }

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
      if (destination) destination.disabled = true;
      save.textContent = '正在保存…';
      error('');
      try {
        const label = labelField.value.trim();
        const target = series ?? (destination?.value ? await api(`/api/series/${destination.value}`) : null);
        const result = await (target
          ? api(`/api/series/${target.id}/versions`, { document: selected, label, normalizeFilename,
            baseVersion: target.versions.at(-1)?.number })
          : api('/api/series', { first: selected, second: pair?.newer, title: titleField.value.trim(), label, normalizeFilename }));
        dialog.close();
        showStatus(result.storageWarning ?? `已保存 v${result.number}。`);
        onSaved(target ? { ...result, title: target.title } : result);
      } catch (failure) {
        error(failure.message);
      } finally {
        saving = false;
        cancel.disabled = false;
        save.disabled = !selected;
        if (destination) destination.disabled = false;
        updateDestination();
      }
    },
  },
    h('h2', { id: 'series-dialog-title' }, title),
    destination ? h('label', { class: 'field' }, '目标系列', destination) : null,
    series
      ? h('p', { class: 'muted' }, `新版本将与 v${latest} 比较，差异报告会随版本一起保存。`)
      : titleRow,
    pair
      ? h('div', { class: 'picked-pair' }, h('p', {}, `v1　${pair.older.name}`), h('p', {}, `v2　${pair.newer.name}`))
      : initial ? h('div', { class: 'picked-pair' }, h('p', {}, initial.name)) : drop,
    labelRow,
    message,
    h('div', { class: 'dialog-footer' }, cancel, save),
  );
  dialog.setAttribute('aria-labelledby', 'series-dialog-title');
  dialog.oncancel = (event) => { if (saving) event.preventDefault(); };
  dialog.replaceChildren(form);
  updateDestination();
  dialog.showModal();
  if (series && !initial) drop.querySelector('button').focus();
  else (destination ?? (series ? labelField : titleField)).focus();
}
