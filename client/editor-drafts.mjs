import { action, api, h } from './ui.mjs';

export const draftsPath = '/api/editor-drafts';
export const draftPath = (key) => `${draftsPath}/${key}`;
export const standaloneDraft = (key) => `#editor/draft/${key.slice(6)}`;

export async function saveEditorDraft(key, revision, document, allowKeepalive = false) {
  const body = JSON.stringify({ revision, document });
  // Browsers can keep only a small amount of request data alive while unloading.
  const keepalive = allowKeepalive && new Blob([body]).size <= 48 * 1024;
  const response = await fetch(draftPath(key), {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body, keepalive,
    signal: AbortSignal.timeout(8000),
  });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error);
  return result;
}

export function createDraftSaver({ key, revision, initial, savedAt, read, onStatus }) {
  const current = { key, revision, saved: initial, savedAt, changes: 0, stored: 0 };
  let timer;
  let firstChange;

  function changed() {
    current.changes++;
    onStatus('pending', '', current.savedAt);
    firstChange ??= performance.now();
    clearTimeout(timer);
    const delay = Math.min(750, Math.max(0, 3000 - (performance.now() - firstChange)));
    timer = setTimeout(() => void flush(), delay);
  }

  function flush({ document, keepalive = false } = {}) {
    clearTimeout(timer);
    firstChange = undefined;
    const target = current;
    const change = target.changes;
    if (change === target.stored) return Promise.resolve(true);
    if (target.saving === change) return target.work;
    const draft = document ?? read();
    target.saving = change;
    target.work = (target.work ?? Promise.resolve()).then(async () => {
      try {
        if (target.saved?.name !== draft.name || target.saved?.text !== draft.text) {
          const result = await saveEditorDraft(target.key, target.revision, draft, keepalive);
          target.saved = draft;
          target.savedAt = result.at;
          target.conflict = result.conflict;
          if (!result.conflict) target.revision = result.revision;
        }
        target.stored = change;
        if (target.changes === change) {
          onStatus(target.conflict ? 'conflict' : target.revision ? 'saved' : 'ready', '', target.savedAt);
        }
        return true;
      } catch (error) {
        if (target.changes === change) onStatus('error', error.message, target.savedAt);
        return false;
      } finally {
        if (target.saving === change) target.saving = undefined;
      }
    });
    return target.work;
  }

  return {
    changed, flush,
    pending: () => current.changes !== current.stored,
    useRevision(next) { current.revision = next; current.saved = undefined; },
  };
}

const timeFormat = new Intl.DateTimeFormat('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit' });

export function draftIndicator({ show, flush }) {
  const message = h('span', { class: 'draft-tooltip', role: 'status' });
  const indicator = h('button', { type: 'button', class: 'draft-indicator', onclick: show }, message);
  const warning = h('div', { class: 'draft-warning notice error', role: 'alert', hidden: true });
  const labels = {
    ready: '暂无修改', pending: '正在保存草稿…', saved: '草稿已自动保存', restored: '已恢复自动保存的草稿',
    conflict: '另一窗口已更新，这份稿件已另存为备份', error: '草稿保存失败',
  };
  function update(state, detail, at) {
    const text = detail ? labels[state] + ' · ' + detail : labels[state];
    const lastSaved = at ? ' · ' + timeFormat.format(new Date(at)) : '';
    indicator.dataset.state = state;
    indicator.setAttribute('aria-label', text + lastSaved + '，打开草稿备份');
    message.textContent = text + lastSaved;
    warning.hidden = state !== 'error' && state !== 'conflict';
    if (!warning.hidden) {
      warning.replaceChildren(text, state === 'error'
        ? action('重试保存', () => flush(), { kind: 'small' })
        : action('查看备份', show, { kind: 'small' }));
    }
  }
  return { indicator, warning, update };
}

export function draftRecovery({ key, flush, restore, openDraft }) {
  const status = h('p', { class: 'notice error', role: 'alert', hidden: true });
  const list = h('div', { class: 'draft-backup-list' });
  const recent = h('details', { class: 'draft-recent' }, h('summary', {}, '最近的独立草稿'));
  const dialog = h('dialog', { class: 'dialog draft-backup-dialog', 'aria-labelledby': 'draft-backup-title' },
    h('div', { class: 'dialog-form' },
      h('h2', { id: 'draft-backup-title' }, '草稿备份'),
      h('p', { class: 'muted' }, '当前草稿和最近 5 份备份保存在本机。'),
      status, list, recent,
      h('div', { class: 'dialog-footer' }, action('关闭', () => dialog.close())),
    ));

  function failure(error) {
    status.textContent = error.message;
    status.hidden = false;
  }

  async function show() {
    status.hidden = true;
    recent.open = false;
    recent.replaceChildren(h('summary', {}, '最近的独立草稿'));
    list.replaceChildren(h('p', { class: 'muted', role: 'status' }, '正在读取…'));
    dialog.showModal();
    const selected = key();
    try {
      const saved = await flush();
      const { backups } = await api(`${draftPath(selected)}?metadata`);
      if (!dialog.open || selected !== key()) return;
      if (!saved) failure(new Error('当前草稿还在编辑器中。请先重试自动保存。'));
      list.replaceChildren(...(backups.length ? backups.map((item) => {
        const label = `${item.name || '未命名.md'} · ${timeFormat.format(new Date(item.at))}`;
        const use = action('恢复', async () => {
          use.disabled = true;
          status.hidden = true;
          try {
            const document = await api(`${draftPath(selected)}/${item.id}`);
            if (!dialog.open || selected !== key()) return;
            if (!await flush()) throw new Error('无法备份当前草稿。请重试保存后再恢复。');
            const { revision } = await api(`${draftPath(selected)}?metadata`);
            if (!dialog.open || selected !== key()) return;
            dialog.close();
            restore(document, revision);
          } catch (error) { failure(error); }
          finally { use.disabled = false; }
        }, { kind: 'small' });
        use.setAttribute('aria-label', `恢复 ${label}`);
        return h('div', { class: 'draft-backup-row' }, h('span', {}, label), use);
      }) : [h('p', { class: 'muted' }, '草稿再次自动保存后，这里就会出现上一份备份。')]));
    } catch (error) { failure(error); }
  }

  recent.addEventListener('toggle', async () => {
    if (!recent.open || recent.childElementCount > 1) return;
    const loading = h('p', { class: 'muted' }, '正在读取…');
    recent.append(loading);
    try {
      const drafts = (await api(draftsPath)).filter(({ key: item }) => item !== key());
      loading.replaceWith(drafts.length ? h('div', { class: 'draft-backup-list' }, drafts.map((draft) => (
        h('a', {
          href: standaloneDraft(draft.key), class: 'draft-backup-row', onclick: (event) => {
            event.preventDefault();
            dialog.close();
            openDraft(draft.key);
          },
        }, h('span', {}, draft.name || '未命名.md'), h('span', { class: 'muted' }, timeFormat.format(new Date(draft.at))))
      ))) : h('p', { class: 'muted' }, '还没有其他独立草稿。'));
    } catch (error) { loading.remove(); failure(error); }
  });

  return { dialog, show, button: action('草稿备份', show, { kind: 'small' }) };
}
