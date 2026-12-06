import { setBlockType, toggleMark } from 'prosemirror-commands';
import { buildMenuItems } from 'prosemirror-example-setup';
import { redo, undo } from 'prosemirror-history';
import { richSchema } from '../shared/rich-markdown.mjs';
import { MAX_FILE_BYTES } from '../shared/documents.mjs';
import { action, h, icon } from './ui.mjs';

const items = buildMenuItems(richSchema);

export function richToolbar(viewAtCaret, insertFormula) {
  const entries = [];
  const { marks, nodes } = richSchema;
  let inputTarget;
  const field = h('input', { type: 'text', required: true, maxlength: '4096', autocomplete: 'off', 'aria-label': '地址' });
  const title = h('h2');
  const issue = h('p', { class: 'notice error', hidden: true, role: 'alert' });
  const dialog = h('dialog', { class: 'dialog', 'aria-labelledby': 'rich-address-title' },
    h('form', { class: 'dialog-form', onsubmit: saveAddress },
      title, h('label', { class: 'field' }, '地址', field), issue,
      h('div', { class: 'dialog-footer' },
        action('取消', () => dialog.close()),
        h('button', { class: 'button button-primary', type: 'submit' }, '插入'),
      ),
    ),
  );
  title.id = 'rich-address-title';

  let levelTarget;
  const levelField = h('input', { type: 'number', required: true, min: 1, max: MAX_FILE_BYTES, step: 1, 'aria-label': '标题层级' });
  const levelDialog = h('dialog', { class: 'dialog', 'aria-labelledby': 'rich-level-title' },
    h('form', { class: 'dialog-form', onsubmit: (event) => {
      event.preventDefault();
      const { state, dispatch } = levelTarget;
      setBlockType(nodes.heading, { level: levelField.valueAsNumber })(state, dispatch);
      levelDialog.close();
      levelTarget.focus();
    } },
    h('h2', { id: 'rich-level-title' }, '设置标题层级'), h('label', { class: 'field' }, '标题层级', levelField),
    h('div', { class: 'dialog-footer' }, action('取消', () => levelDialog.close()),
      h('button', { class: 'button button-primary', type: 'submit' }, '应用')),
    ));

  function saveAddress(event) {
    event.preventDefault();
    const href = field.value.trim();
    if (!href || /[\u0000-\u0020]/.test(href) || (/^[a-z][a-z0-9+.-]*:/i.test(href) && !/^(https?:|mailto:|tel:)/i.test(href))) {
      issue.textContent = '请输入有效的链接或相对路径。';
      issue.hidden = false;
      return;
    }
    const { view, kind } = inputTarget;
    const { state, dispatch } = view;
    const transaction = kind === 'image'
      ? state.tr.replaceSelectionWith(nodes.image.create({ src: href, alt: '' }))
      : state.selection.empty
        ? state.tr.replaceSelectionWith(richSchema.text(href, [marks.link.create({ href })]), false)
        : state.tr.addMark(state.selection.from, state.selection.to, marks.link.create({ href }));
    dialog.close();
    dispatch(transaction.scrollIntoView());
    view.focus();
  }

  function address(view, kind) {
    if (kind === 'link' && !view.state.selection.empty && items.toggleLink.spec.active?.(view.state)) {
      view.dispatch(view.state.tr.removeMark(view.state.selection.from, view.state.selection.to, marks.link));
      return;
    }
    title.textContent = kind === 'link' ? '插入链接' : '插入图片';
    issue.hidden = true;
    field.value = '';
    inputTarget = { view, kind };
    dialog.showModal();
    field.focus();
  }

  function item(buttonLabel, symbol, command, spec = {}) {
    const button = h('button', {
      class: 'rich-control', type: 'button', 'aria-label': buttonLabel, onmousedown: (event) => event.preventDefault(),
      onclick: (event) => {
        const view = viewAtCaret();
        if (!view) return;
        view.focus();
        command(view, event);
        update(view);
      },
    }, symbol === 'sigma' ? h('span', { class: 'rich-sigma', 'aria-hidden': 'true' }, 'Σ') : icon(symbol), buttonLabel);
    entries.push({ button, ...spec });
    return button;
  }

  const menu = (label, symbol, { spec }) => item(label, symbol, (view, event) => {
    spec.run(view.state, view.dispatch, view, event);
  }, spec);
  const currentDeep = h('option', { value: 'currentDeep', disabled: true, hidden: true });
  const types = h('select', { class: 'rich-type', 'aria-label': '段落样式', onchange: changeType },
    h('option', { value: 'makeParagraph' }, '正文'),
    Array.from({ length: 6 }, (_, index) => h('option', { value: 'makeHead' + (index + 1) }, `标题 ${index + 1}`)),
    currentDeep,
    h('option', { value: 'deep' }, '更多标题层级…'),
    h('option', { value: 'makeCodeBlock' }, '代码块'),
    h('optgroup', { label: '插入' },
      h('option', { value: 'image' }, '插入图片'),
      h('option', { value: 'insertHorizontalRule' }, '插入分隔线'),
    ),
  );

  function changeType(event) {
    const view = viewAtCaret();
    if (!view) return;
    if (types.value === 'image') address(view, 'image');
    else if (types.value === 'deep') {
      levelTarget = view;
      levelField.value = String(Math.max(7, view.state.selection.$from.parent.attrs.level ?? 7));
      levelDialog.showModal();
      levelField.select();
    }
    else {
      items[types.value].spec.run(view.state, view.dispatch, view, event);
      view.focus();
    }
    update(view);
  }

  const group = (...children) => h('div', { class: 'rich-tool-group' }, children);
  const bar = h('div', { class: 'rich-toolbar', role: 'toolbar', 'aria-label': '正文格式' },
    group(types),
    group(menu('加粗', 'type-bold', items.toggleStrong), menu('斜体', 'type-italic', items.toggleEm),
      item('删除线', 'type-strikethrough', (view) => toggleMark(marks.strike)(view.state, view.dispatch),
        { active: (state) => state.selection.empty
          ? marks.strike.isInSet(state.storedMarks ?? state.selection.$from.marks())
          : state.doc.rangeHasMark(state.selection.from, state.selection.to, marks.strike) }),
      menu('代码', 'code-slash', items.toggleCode), item('链接', 'link-45deg', (view) => address(view, 'link'), { active: items.toggleLink.spec.active })),
    group(menu('列表', 'list-ul', items.wrapBulletList), menu('编号', 'list-ol', items.wrapOrderedList)),
    group(menu('引用', 'quote', items.wrapBlockQuote), item('公式', 'sigma', (view) => insertFormula(view))),
    group(item('撤销', 'arrow-counterclockwise', (view) => undo(view.state, view.dispatch), { enable: undo }),
      item('重做', 'arrow-clockwise', (view) => redo(view.state, view.dispatch), { enable: redo })),
  );

  function update(view) {
    if (!view) return;
    const { state } = view;
    const current = state.selection.$from.parent;
    const isDeep = current.type === nodes.heading && current.attrs.level > 6;
    currentDeep.hidden = !isDeep;
    if (isDeep) currentDeep.textContent = `标题 ${current.attrs.level}`;
    types.value = current.type === nodes.heading ? isDeep ? 'currentDeep' : 'makeHead' + current.attrs.level
      : current.type === nodes.code_block ? 'makeCodeBlock' : 'makeParagraph';
    for (const { button, active, enable, select } of entries) {
      button.disabled = select?.(state) === false || enable?.(state) === false;
      if (active) button.setAttribute('aria-pressed', String(Boolean(active(state))));
    }
  }

  return { bar, dialogs: [dialog, levelDialog], update };
}
