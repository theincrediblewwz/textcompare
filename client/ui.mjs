import { DOCUMENT_EXTENSIONS, MAX_FILE_BYTES } from '../shared/documents.mjs';

export function h(tag, attributes = {}, ...children) {
  const node = document.createElement(tag);
  for (const [attribute, value] of Object.entries(attributes)) {
    if (value == null || value === false) continue;
    if (attribute.startsWith('on')) node.addEventListener(attribute.slice(2), value);
    else node.setAttribute(attribute, value === true ? '' : value);
  }
  node.append(...children.flat(Infinity).filter((child) => child != null && child !== false));
  return node;
}

export function icon(name, className = '') {
  return h('img', {
    class: `icon ${className}`, src: `/assets/${name}.svg`, alt: '', draggable: 'false',
    width: 18, height: 18,
  });
}

export function action(text, handler, { kind = 'secondary', symbol, disabled, title } = {}) {
  return h('button', {
    type: 'button', class: `button button-${kind}`, onclick: handler, disabled, title,
  }, symbol ? icon(symbol) : null, text);
}

// Compact toolbars can hide the visible label without losing the accessible name.
export function tool(label, symbol, handler, kind = 'small') {
  const button = action(h('span', {}, label), handler, { kind, symbol, title: label });
  button.setAttribute('aria-label', label);
  return button;
}

export function emptyState(symbol, title, message, control) {
  return h('div', { class: 'empty-state' },
    h('div', { class: 'empty-symbol' }, icon(symbol)),
    h('h2', {}, title),
    message ? h('p', { class: 'muted' }, message) : null,
    control,
  );
}

export function fileInput(label, onFile) {
  return h('input', {
    type: 'file', accept: '.md,.markdown,.mdown,.mkd,.txt,text/markdown,text/plain',
    hidden: true, 'aria-label': label,
    onchange: (event) => {
      const file = event.target.files[0];
      event.target.value = '';
      if (file) onFile(file);
    },
  });
}

export async function readDocument(file) {
  if (!DOCUMENT_EXTENSIONS.test(file.name)) throw new Error('请选择 .md、.markdown 或 .txt 文本文件。');
  if (file.size > MAX_FILE_BYTES) throw new Error('单份文件的大小上限为 5 MB。');
  const bytes = new Uint8Array(await file.arrayBuffer());
  let encoding = 'utf-8';
  if (bytes[0] === 0xff && bytes[1] === 0xfe) encoding = 'utf-16le';
  if (bytes[0] === 0xfe && bytes[1] === 0xff) encoding = 'utf-16be';
  let text;
  try {
    text = new TextDecoder(encoding, { fatal: true }).decode(bytes);
  } catch {
    throw new Error('无法读取编码。请将文件另存为 UTF-8 后再导入。');
  }
  if (text.includes('\0') || new TextEncoder().encode(text).length > MAX_FILE_BYTES) {
    throw new Error('请选择 5 MB 以内的有效文本文件。');
  }
  return { name: file.name, text };
}

export function hasFiles(event) {
  return Boolean(event.dataTransfer?.types.includes('Files'));
}

export function bindDropTarget(node, { receive, capture = false }) {
  function dragOver(event) {
    if (!hasFiles(event)) return;
    event.preventDefault();
    if (capture) event.stopPropagation();
    event.dataTransfer.dropEffect = 'copy';
    node.classList.add('is-drop-target');
  }

  node.addEventListener('dragenter', dragOver, capture);
  node.addEventListener('dragover', dragOver, capture);
  node.addEventListener('dragleave', (event) => {
    if (!(event.relatedTarget instanceof Node) || !node.contains(event.relatedTarget)) {
      node.classList.remove('is-drop-target');
    }
  }, capture);
  node.addEventListener('drop', (event) => {
    node.classList.remove('is-drop-target');
    if (!hasFiles(event)) return;
    event.preventDefault();
    if (capture) event.stopPropagation();
    receive(event);
  }, capture);
}

export function dropFile(event, onFile, onError) {
  const files = event.dataTransfer.files;
  if (files.length === 1) onFile(files[0]);
  else onError('请一次拖入一份文件。');
}

export function showStatus(message) {
  const node = document.getElementById('announcement');
  node.textContent = message;
}

export async function api(path, payload, { keepalive, signal } = {}) {
  const options = payload === undefined ? {} : {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload),
  };
  const response = await fetch(path, { ...options, keepalive, signal });
  const result = await response.json();
  if (!response.ok) {
    const error = new Error(result.error || '暂时无法连接本机服务。');
    error.status = response.status;
    throw error;
  }
  return result;
}

export function downloadText(filename, text) {
  const url = URL.createObjectURL(new Blob([text], { type: 'text/markdown;charset=utf-8' }));
  const link = h('a', { href: url, download: filename });
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 30_000);
}
