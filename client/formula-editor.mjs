import { action, h } from './ui.mjs';

export function formulaEditor(parent, typeset) {
  let editing;
  let rendering = false;
  let revision = 0;
  const input = h('textarea', { id: 'formula-source', rows: 5, spellcheck: 'false' });
  const preview = h('div', { class: 'formula-dialog-preview', 'aria-label': '公式预览', role: 'status' });
  const issue = h('p', { class: 'notice error', role: 'alert', hidden: true });
  const title = h('h2', { id: 'formula-editor-title' }, '编辑 LaTeX 公式');
  const shape = h('select', { onchange: () => { editing.display = shape.value === 'block'; updatePreview(); } },
    h('option', { value: 'block' }, '独立公式'),
    h('option', { value: 'inline' }, '行内公式'),
  );
  const shapeField = h('label', { class: 'field', hidden: true }, '公式位置', shape);
  const submitButton = h('button', { class: 'button button-primary', type: 'submit' }, '更新公式');
  const dialog = h('dialog', { class: 'dialog formula-dialog', 'aria-labelledby': 'formula-editor-title' },
    h('form', { class: 'dialog-form', onsubmit: submit },
      title, shapeField, h('label', { class: 'field', for: 'formula-source' }, 'LaTeX', input),
      preview, issue,
      h('div', { class: 'dialog-footer' }, action('取消', () => dialog.close()), submitButton),
    ),
  );
  parent.append(dialog);

  async function updatePreview() {
    revision++;
    if (rendering) return;
    rendering = true;
    try {
      // If another edit arrives during typesetting, skip directly to the latest value.
      while (dialog.open) {
        const next = revision;
        const latex = input.value.trim();
        const html = latex ? await typeset(latex, editing.display) : '';
        if (!dialog.open || next !== revision) continue;
        if (html) preview.innerHTML = html;
        else preview.textContent = latex || '输入 LaTeX 后预览公式。';
        break;
      }
    } finally {
      rendering = false;
    }
  }

  function submit(event) {
    event.preventDefault();
    const latex = input.value.trim();
    if (!latex || (!editing.display && latex.includes('\n'))) {
      issue.textContent = latex ? '行内公式请写在同一行。' : '请输入 LaTeX 公式。';
      issue.hidden = false;
      return;
    }
    const { apply, display } = editing;
    dialog.close();
    apply(latex, display);
  }

  function open(latex, display, apply, inserting = false) {
    editing = { display, apply };
    title.textContent = inserting ? '插入 LaTeX 公式' : '编辑 LaTeX 公式';
    submitButton.textContent = inserting ? '插入公式' : '更新公式';
    shapeField.hidden = !inserting;
    shape.value = display ? 'block' : 'inline';
    issue.hidden = true;
    input.value = latex;
    preview.replaceChildren();
    dialog.showModal();
    input.focus();
    updatePreview();
  }

  input.addEventListener('input', updatePreview);
  input.addEventListener('keydown', (event) => {
    if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
      event.preventDefault();
      input.form.requestSubmit();
    }
  });
  dialog.addEventListener('close', () => {
    if (dialog.open) return;
    revision++;
    preview.replaceChildren();
    editing = undefined;
  });

  function nodeView(display) {
    return (initial, view, getPos) => {
      let current = initial;
      let latest = 0;
      const dom = h(display ? 'div' : 'span', { class: display ? 'rich-block-formula' : 'rich-inline-formula' });
      const button = h('button', { class: 'rich-formula', type: 'button', 'aria-label': '编辑 LaTeX 公式', title: '编辑 LaTeX 公式' });
      dom.contentEditable = 'false';
      dom.append(button);

      async function draw() {
        const { latex } = current.attrs;
        const ticket = ++latest;
        if (!button.hasChildNodes()) button.textContent = latex;
        const html = await typeset(latex, display);
        if (ticket !== latest) return;
        if (html) button.innerHTML = html;
        else button.textContent = latex;
      }

      button.addEventListener('click', () => {
        const opened = current;
        open(opened.attrs.latex, display, (latex) => {
            const position = getPos();
            if (position === undefined || latex === opened.attrs.latex) return;
            const attributes = { ...opened.attrs, latex };
            if (!display && !attributes.delimiter) attributes.delimiter = '\\(';
            // Keep an edited formula inside a Markdown delimiter even if the new source
            // uses the old closing marker.
            if (!display && attributes.delimiter === '$' && /(?<!\\)\$/.test(latex)) attributes.delimiter = '\\(';
            if (!display && attributes.delimiter === '\\(' && /(?<!\\)\\\)/.test(latex)) attributes.delimiter = '$';
            if (display && attributes.delimiter === '$$' && /\$\$\s*$/m.test(latex)) attributes.delimiter = '\\[';
            if (display && attributes.delimiter === '\\[' && /\\\]\s*$/m.test(latex)) attributes.delimiter = '```';
            view.dispatch(view.state.tr.setNodeMarkup(position, undefined, attributes));
            button.focus();
        });
      });

      void draw();
      return {
        dom,
        update(node) {
          if (node.type !== current.type) return false;
          const changed = node.attrs.latex !== current.attrs.latex;
          current = node;
          if (changed) void draw();
          return true;
        },
        stopEvent: () => true,
        ignoreMutation: () => true,
        destroy() { latest++; },
      };
    };
  }

  return {
    active: () => dialog.open,
    insert: (apply) => open('', true, apply, true),
    views: { math_inline: nodeView(false), math_block: nodeView(true) },
    destroy() {
      revision++;
      if (dialog.open) dialog.close();
      dialog.remove();
    },
  };
}
