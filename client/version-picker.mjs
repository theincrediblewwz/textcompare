import { historyPageCount, historyPageEntries, historyPageForVersion } from './history-view.mjs';
import { action, api, h } from './ui.mjs';

export function openVersionPicker(label, preferred, choose) {
  const dialog = document.getElementById('series-dialog');
  const lifetime = new AbortController();
  const { signal } = lifetime;
  let series;
  let page = 0;
  let request = 0;
  let applying = false;
  const seriesSelect = h('select', { disabled: true, onchange: () => loadVersions() });
  const versionSelect = h('select', { disabled: true });
  const previous = action('上一页', () => paintPage(page - 1), { kind: 'link' });
  const next = action('下一页', () => paintPage(page + 1), { kind: 'link' });
  const pageNumber = h('input', { type: 'number', min: 1, step: 1, required: true, 'aria-label': '版本页码' });
  const totalPages = h('span');
  const pages = h('nav', { class: 'version-picker-pages', 'aria-label': '版本分页', hidden: true },
    previous, h('form', { onsubmit: (event) => { event.preventDefault(); paintPage(pageNumber.valueAsNumber - 1); } },
      pageNumber, totalPages), next);
  const notice = h('p', { class: 'muted', role: 'status', hidden: true });
  const confirm = action(`用作${label}`, apply, { kind: 'primary', disabled: true });
  const cancel = action('取消', () => { lifetime.abort(); dialog.close(); });
  const content = h('div', { class: 'dialog-form' },
    h('h2', { id: 'compare-version-title' }, `从版本历史选择${label}`),
    h('label', { class: 'field' }, '文档系列', seriesSelect),
    h('label', { class: 'field' }, '版本', versionSelect),
    pages, notice, h('div', { class: 'dialog-footer' }, cancel, confirm));

  const active = () => dialog.open && content.isConnected && !signal.aborted;
  function showNotice(text, failed = false) {
    notice.className = failed ? 'notice error dialog-error' : 'muted';
    notice.textContent = text;
    notice.hidden = !text;
  }

  function paintPage(target, selected) {
    if (!series || applying) return;
    const versions = series.versions;
    const total = historyPageCount(versions);
    page = Math.max(0, Math.min(target, total - 1));
    versionSelect.replaceChildren(...historyPageEntries(versions, page).map((entry) =>
      h('option', { value: entry.number, selected: entry.number === selected }, `v${entry.number} · ${entry.title}`)));
    versionSelect.disabled = !versions.length;
    confirm.disabled = !versions.length;
    pages.hidden = total < 2;
    pageNumber.max = String(total);
    pageNumber.value = String(page + 1);
    totalPages.textContent = `/ ${total}`;
    previous.disabled = page === 0;
    next.disabled = page === total - 1;
  }

  async function loadVersions(selected) {
    const ticket = ++request;
    series = undefined;
    confirm.disabled = versionSelect.disabled = true;
    versionSelect.replaceChildren();
    pages.hidden = true;
    showNotice('正在读取版本…');
    try {
      const item = await api(`/api/series/${seriesSelect.value}`, undefined, { signal });
      if (!active() || ticket !== request) return;
      series = item;
      paintPage(historyPageForVersion(item.versions, selected), selected);
      showNotice(item.versions.length ? '' : '这个系列还没有可选版本。');
    } catch (error) {
      if (active() && ticket === request) showNotice(error.message, true);
    }
  }

  async function apply() {
    if (applying || !series || !versionSelect.value) return;
    applying = true;
    confirm.disabled = seriesSelect.disabled = versionSelect.disabled = true;
    showNotice('正在读取原文…');
    try {
      await choose(series, Number(versionSelect.value), signal);
      if (active()) dialog.close();
    } catch (error) {
      if (active()) showNotice(error.message, true);
    } finally {
      applying = false;
      if (active()) confirm.disabled = seriesSelect.disabled = versionSelect.disabled = false;
    }
  }

  dialog.setAttribute('aria-labelledby', 'compare-version-title');
  dialog.oncancel = () => lifetime.abort();
  dialog.addEventListener('close', () => lifetime.abort(), { once: true });
  dialog.replaceChildren(content);
  dialog.showModal();
  showNotice('正在读取版本系列…');
  void api('/api/series', undefined, { signal }).then((list) => {
    if (!active()) return;
    const available = list.filter((entry) => entry.count > 0);
    if (!available.length) {
      showNotice('版本历史里还没有可选的版本。');
      return;
    }
    seriesSelect.replaceChildren(...available.map((entry) =>
      h('option', { value: entry.id, selected: entry.id === preferred?.id }, entry.title)));
    seriesSelect.disabled = false;
    seriesSelect.focus();
    void loadVersions(preferred?.id === seriesSelect.value ? preferred.number : undefined);
  }).catch((error) => { if (active()) showNotice(error.message, true); });
}


// Keep the full series picker on the explicit action. The card itself only browses its own series.
export async function showSlotHistory(card, label, current, choose) {
  const lifetime = new AbortController();
  const { signal } = lifetime;
  const heading = h('strong', {}, current.title);
  const notice = h('p', { class: 'muted', role: 'status' }, '正在读取版本…');
  const list = h('div', { class: 'slot-history-list' });
  const popup = h('section', { popover: 'auto', role: 'dialog', class: 'slot-history',
    'aria-label': label + '所在的版本历史' }, heading, notice, list);
  const close = () => {
    lifetime.abort();
    popup.remove();
  };
  function place() {
    if (!card.isConnected) return close();
    const box = card.getBoundingClientRect();
    const left = box.left + box.width / 2 < innerWidth / 2 ? box.left : box.right - popup.offsetWidth;
    popup.style.left = Math.max(8, Math.min(innerWidth - popup.offsetWidth - 8, left)) + 'px';
    const top = box.bottom + 6;
    popup.style.top = Math.max(8, top + popup.offsetHeight > innerHeight && box.top > popup.offsetHeight
      ? box.top - popup.offsetHeight - 6 : Math.min(top, innerHeight - popup.offsetHeight - 8)) + 'px';
  }
  card.after(popup);
  popup.addEventListener('beforetoggle', event => {
    if (event.newState === 'closed') queueMicrotask(close);
  });
  popup.showPopover({ source: card });
  place();
  window.addEventListener('resize', place, { signal });
  window.addEventListener('scroll', place, { signal });
  const onNavigation = () => close();
  window.addEventListener('hashchange', onNavigation, { signal });
  try {
    const series = await api('/api/series/' + current.id, undefined, { signal });
    if (!popup.isConnected) return close();
    heading.textContent = series.title;
    notice.hidden = true;
    let busy = false;
    for (const version of series.versions.slice().reverse()) {
      const selected = version.number === current.number;
      const button = h('button', { type: 'button', 'aria-current': selected ? 'true' : null,
        onclick: async () => {
          if (busy) return;
          busy = true;
          try {
            await choose(series, version.number, signal);
            close();
          } catch (error) {
            notice.hidden = false;
            notice.textContent = error.message;
            busy = false;
          }
        } }, h('strong', {}, 'v' + version.number), h('span', {}, version.title), selected ? '✓' : '');
      list.append(button);
    }
    place();
    const active = list.querySelector('[aria-current]') ?? list.firstElementChild;
    if (active) {
      list.scrollTop = active.offsetTop - list.clientHeight / 2;
      active.focus({ preventScroll: true });
    }
  } catch (error) {
    if (!signal.aborted) notice.textContent = error.message;
  }
}
