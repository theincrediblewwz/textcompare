import assert from 'node:assert/strict';
import test from 'node:test';
import { bindDropTarget, dropFile, readDocument } from '../client/ui.mjs';

function dragEvent(type, types, files = []) {
  const event = new Event(type, { cancelable: true });
  return Object.assign(event, { dataTransfer: { types, files } });
}

test('an editor drop target consumes external files and leaves ordinary text drops to the editor', async () => {
  const target = new EventTarget();
  const classes = new Set();
  target.classList = { add: (name) => classes.add(name), remove: (name) => classes.delete(name) };
  const imports = [];
  const errors = [];
  bindDropTarget(target, {
    capture: true,
    receive: (event) => dropFile(event, (file) => imports.push(readDocument(file)), (error) => errors.push(error)),
  });
  const file = new File(['# 从外部拖入\r\n\r\n正文。\r\n'], '改稿.md');
  const hover = dragEvent('dragover', ['Files']);
  target.dispatchEvent(hover);
  assert.equal(hover.defaultPrevented, true);
  assert.equal(hover.dataTransfer.dropEffect, 'copy');
  assert.ok(classes.has('is-drop-target'));

  const text = dragEvent('drop', ['text/plain']);
  target.dispatchEvent(text);
  assert.equal(text.defaultPrevented, false);
  assert.equal(imports.length, 0);

  const dropped = dragEvent('drop', ['Files'], [file]);
  target.dispatchEvent(dropped);
  assert.equal(dropped.defaultPrevented, true);
  assert.equal(dropped.cancelBubble, true);
  assert.ok(!classes.has('is-drop-target'));
  assert.deepEqual(await imports[0], { name: '改稿.md', text: '# 从外部拖入\r\n\r\n正文。\r\n' });

  target.dispatchEvent(dragEvent('drop', ['Files'], [file, file]));
  assert.equal(imports.length, 1);
  assert.deepEqual(errors, ['请一次拖入一份文件。']);
});
