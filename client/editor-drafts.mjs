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

export function createDraftSaver({ key, revision, initial, read, onStatus }) {
  const current = { key, revision, saved: initial, changes: 0, stored: 0 };
  let timer;
  let firstChange;

  function changed() {
    current.changes++;
    onStatus('pending');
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
          target.conflict = result.conflict;
          if (!result.conflict) target.revision = result.revision;
        }
        target.stored = change;
        if (target.changes === change) onStatus(target.conflict ? 'conflict' : 'saved');
        return true;
      } catch (error) {
        if (target.changes === change) onStatus('error', error.message);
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

  return { dialog, button: action('草稿备份', show, { kind: 'small' }) };
}
