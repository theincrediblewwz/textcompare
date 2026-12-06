import { action, api, h, showStatus } from './ui.mjs';

function storageForm(initial) {
  let activeDirectory = initial.directory;
  let saving = false;
  const field = h('input', {
    id: 'data-directory', type: 'text', value: activeDirectory, required: true,
    spellcheck: 'false', autocomplete: 'off', dir: 'ltr',
  });
  const status = h('p', { class: 'notice settings-status', role: 'status', hidden: true });
  const save = h('button', { type: 'submit', class: 'button button-primary', disabled: true }, '保存位置');

  function message(text, failed = false) {
    status.hidden = !text;
    status.classList.toggle('error', failed);
    status.textContent = text;
  }

  function updateSave() {
    const value = field.value.trim();
    save.disabled = saving || !value || value === activeDirectory;
  }

  field.addEventListener('input', () => { message(''); updateSave(); });
  const choose = typeof window.textCompareDesktop?.chooseDirectory === 'function'
    ? action('选择文件夹', async () => {
        try {
          const selected = await window.textCompareDesktop.chooseDirectory(activeDirectory);
          if (!selected) return;
          field.value = selected;
          message('');
          updateSave();
        } catch {
          message('暂时无法打开文件夹选择窗口。可在这里输入完整路径。', true);
        }
      })
    : null;
  const reveal = action('在 Finder 中打开', async () => {
    try {
      await api('/api/storage/reveal', {});
    } catch (error) {
      message(error.message, true);
    }
  }, { symbol: 'folder2-open' });

  return h('form', {
    class: 'settings-card',
    onsubmit: async (event) => {
      event.preventDefault();
      if (save.disabled) return;
      saving = true;
      field.disabled = true;
      reveal.disabled = true;
      if (choose) choose.disabled = true;
      updateSave();
      save.textContent = '正在保存…';
      message('');
      try {
        const result = await api('/api/storage', { directory: field.value.trim() });
        activeDirectory = result.directory;
        field.value = activeDirectory;
        const text = result.copied
          ? `已使用新位置，${result.copied} 个已有系列可继续使用。`
          : '已保存数据文件夹位置。';
        message(text);
        showStatus(text);
      } catch (error) {
        message(error.message, true);
      } finally {
        saving = false;
        field.disabled = false;
        reveal.disabled = false;
        if (choose) choose.disabled = false;
        save.textContent = '保存位置';
        updateSave();
      }
    },
  },
    h('h2', {}, '数据文件夹'),
    h('p', { class: 'muted' }, '每个系列在这里创建自己的文件夹。更换位置时会复制已有系列，原位置的文件也会保留。'),
    h('label', { for: 'data-directory', class: 'settings-label' }, '文件夹位置'),
    h('div', { class: 'settings-path' }, field, choose),
    choose ? null : h('p', { class: 'muted settings-hint' }, '输入这台 Mac 上的完整路径。新文件夹会在保存时创建。'),
    h('div', { class: 'actions' }, save, reveal),
    status,
    h('dl', { class: 'settings-structure' },
      h('dt', {}, h('code', {}, 'Versions')), h('dd', {}, '最多五份 Markdown 全文快照'),
      h('dt', {}, h('code', {}, 'Changes')), h('dd', {}, '每次更新生成的差异报告'),
      h('dt', {}, h('code', {}, 'Export')), h('dd', {}, '通过导出按钮保存的报告'),
    ),
  );
}

export function settingsView() {
  const content = h('div', { class: 'settings-content' });
  async function load() {
    content.replaceChildren(h('p', { class: 'muted', role: 'status' }, '正在读取设置…'));
    try {
      content.replaceChildren(storageForm(await api('/api/storage')));
    } catch (error) {
      content.replaceChildren(
        h('p', { class: 'notice error', role: 'alert' }, error.message),
        action('重新读取', load),
      );
    }
  }
  void load();
  return h('section', { class: 'page settings-page' }, h('h1', {}, '设置'), content);
}
