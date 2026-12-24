/* Isolated renderer benchmark. No user preferences, library or paper is opened. */
const electron = require('electron');
const { spawnSync } = require('node:child_process');
const { mkdtempSync, rmSync } = require('node:fs');
const { randomUUID } = require('node:crypto');
const { join } = require('node:path');
const { tmpdir } = require('node:os');
// Chromium can still write cache files while quitting. Clean up in the parent.
if (!process.versions.electron) {
  const profile = mkdtempSync(join(tmpdir(), 'gaoxu-render-'));
  let exitCode = 1;
  try {
    const child = spawnSync(electron, [__filename, profile], { stdio: 'inherit' });
    if (child.error) throw child.error;
    exitCode = child.status ?? 1;
  } finally {
    rmSync(profile, { recursive: true, force: true, maxRetries: 3 });
  }
  process.exit(exitCode);
}
const { app, BrowserWindow } = electron;
const dir = process.argv[2];
app.setPath('userData', dir);
app.dock?.hide();

function paper() {
  return Array.from({ length: 180 }, (_, i) => {
    const paragraphs = Array.from({ length: i === 0 ? 108 : 6 }, (_, j) => {
      const n = i * 108 + j;
      return '设 $u_{' + n + '}$ 为光滑函数，下面分别估计 H^2 和 $\\varphi_s^{(0)}$。取极限并检验边界条件。\n\n'
        + '$$\\sum_{k=0}^{' + n + '}\\frac{\\partial_Y^k u}{k+1} \\le C\\Vert u_n \\Vert^2$$\n\n';
    });
    return '#'.repeat(i % 6 + 1) + ' 第' + i + '节 估计 H_1\n\n' + paragraphs.join('');
  }).join('');
}

// Runs in a sandboxed Chromium renderer. Frame intervals are rAF data, not screen refresh telemetry.
async function measure(map) {
  const $ = selector => document.querySelector(selector);
  const frame = () => new Promise(resolve => requestAnimationFrame(resolve));
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
  const now = () => performance.now();
  const quantile = (values, percent) => Math.round([...values].sort((a, b) => a - b)[Math.ceil(values.length * percent) - 1] * 10) / 10;
  const stats = values => ({ p50: quantile(values, .5), p95: quantile(values, .95), max: quantile(values, 1) });
  const until = async predicate => {
    const start = now();
    while (!predicate()) {
      if (now() - start > 8000) throw Error('Timed out waiting for ' + predicate);
      await frame();
    }
  };
  async function motion(update, covered, count = 100) {
    const times = [];
    let missing = 0;
    let past = await frame();
    for (let i = 0; i < count; i++) {
      update(i);
      const t = await frame();
      times.push(t - past);
      past = t;
      if (covered && !covered()) missing++;
    }
    return { ...stats(times), over25: times.filter(ms => ms > 25).length, missing };
  }
  if (!map) {
    await until(() => $('.writing-preview .katex-display'));
    const firstPreview = Math.round(now());
    await sleep(480);
    const firstFormula = $('.writing-preview .katex-display');
    const typing = [];
    const content = $('.cm-content');
    content.focus();
    const caret = document.createRange();
    caret.selectNodeContents($('.cm-line'));
    caret.collapse(false);
    const selection = window.getSelection();
    selection.removeAllRanges();
    selection.addRange(caret);
    for (const char of '校对公式检验正文') {
      await frame();
      const t = now();
      document.execCommand('insertText', false, char);
      await until(() => $('.writing-preview h1')?.textContent.includes(char));
      typing.push(now() - t);
      await sleep(80);
    }
    const rapid = '连续输入最后几个字也要跟上';
    let lastKey;
    for (const char of rapid) {
      await frame();
      lastKey = now();
      document.execCommand('insertText', false, char);
    }
    await until(() => $('.writing-preview h1')?.textContent.includes('校对公式检验正文' + rapid));
    const burst = Math.round(now() - lastKey);
    if (firstFormula !== $('.writing-preview .katex-display')) throw Error('Unedited formula replaced');
    await sleep(220);
    const scroll = async (selector, rendered) => {
      const pane = $(selector);
      const start = pane.scrollTop;
      const top = pane.getBoundingClientRect().top + pane.clientHeight / 2;
      const result = await motion(() => { pane.scrollTop += 62; }, () =>
        Array.from(pane.querySelectorAll(rendered)).some(el => {
          const rect = el.getBoundingClientRect();
          return rect.top <= top && rect.bottom >= top;
        }));
      if (pane.scrollTop - start < 5000) throw Error('Scroll did not traverse ' + selector);
      return result;
    };
    const previewScroll = await scroll('.writing-preview', '.preview-chunk:not(:empty)');
    const t = now();
    $('.writing-modes [aria-label="所见即所得"]').click();
    await until(() => $('.writing-rich .katex-display'));
    const firstRich = Math.round(now() - t);
    await sleep(520);
    const equation = $('.writing-rich .rich-block-formula .rich-formula');
    const original = equation.querySelector('annotation').textContent;
    equation.click();
    const input = $('#formula-source');
    const formulaPreview = () => $('.formula-dialog-preview annotation')?.textContent;
    await until(() => formulaPreview() === original);
    const formulaEdits = [];
    for (let i = 0; i < 8; i++) {
      await frame();
      const start = now();
      input.value = 'x_{' + i + '}^2 + y^2';
      input.dispatchEvent(new Event('input', { bubbles: true }));
      await until(() => formulaPreview() === input.value);
      formulaEdits.push(now() - start);
    }
    for (let i = 1; i <= 20; i++) {
      input.value = 'v_{' + i + '}';
      input.dispatchEvent(new Event('input', { bubbles: true }));
    }
    await until(() => formulaPreview() === 'v_{20}');
    input.closest('dialog').close();
    await frame();
    if (equation.querySelector('annotation').textContent !== original) throw Error('Cancelled formula changed');
    const richScroll = await scroll('.rich-scroll', '.rich-piece:not(:empty)');
    await window.textCompareFlushDrafts();
    return { firstPreview, typing: stats(typing), burst, previewScroll, firstRich,
      formulaEdits: stats(formulaEdits), richScroll };
  }

  await until(() => $('.mind-card[data-active=true] .mind-body-part .katex-display'));
  const firstMap = Math.round(now());
  await sleep(1250);
  const card = $('.mind-card[data-active=true]');
  const board = $('.mind-board');
  const { x, y, width, height } = board.getBoundingClientRect();
  const wheel = (target, deltaY, ctrlKey) => target.dispatchEvent(new WheelEvent('wheel', {
    bubbles: true, cancelable: true, ctrlKey, clientX: x + width / 2, clientY: y + height / 2, deltaY,
  }));
  let overlaps = 0;
  const covered = () => {
    const parts = [...card.querySelectorAll('.mind-body-part')].map(el => el.getBoundingClientRect());
    if (parts.some((box, i) => i > 0 && box.top < parts[i - 1].bottom - 1 && box.top < y + height
        && parts[i - 1].bottom > y)) overlaps++;
    return parts.some(box => box.top <= y + height / 2 && box.bottom >= y + height / 2);
  };
  const initialY = card.getBoundingClientRect().top;
  const body = card.querySelector('.mind-node-body');
  if (!body || !covered()) throw Error('Long first section not visible');
  const mapPan = await motion(() => wheel(body, 42, false), covered);
  mapPan.overlap = overlaps;
  const released = now();
  if (Math.abs(initialY - card.getBoundingClientRect().top - 4200) > 80) throw Error('Pan did not traverse the section');
  await until(covered);
  const catchup = Math.round(now() - released);
  await sleep(350);
  overlaps = 0;
  let minZoom = Infinity, maxZoom = 0;
  const mapZoom = await motion(i => wheel(board, i % 50 < 25 ? 12 : -12, true), () => {
    const zoom = parseInt($('.mind-zoom output').textContent, 10);
    minZoom = Math.min(minZoom, zoom);
    maxZoom = Math.max(maxZoom, zoom);
    return zoom < 50 || covered();
  });
  if (!(minZoom <= 11 && maxZoom >= 95)) throw Error('Did not zoom out and back in');
  mapZoom.overlap = overlaps;
  await until(covered);
  return { firstMap, mapPan, catchup, mapZoom };
}

async function main() {
  const { startService } = await import('../server/service.mjs');
  const { url, server } = await startService({ dataDirectory: join(dir, 'data'), port: 0 });
  const win = new BrowserWindow({ width: 1311, height: 820, show: false, useContentSize: true,
    webPreferences: { partition: 'gaoxu-benchmark', sandbox: true, contextIsolation: true, backgroundThrottling: false } });
  const text = paper();
  console.log('UTF-8 bytes', Buffer.byteLength(text), 'display equations', (text.split('$$').length - 1) / 2);
  const post = async (path, data) => {
    const response = await fetch(url + 'api/' + path, { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(data) });
    if (!response.ok) throw Error(await response.text());
  };
  const results = {};
  try {
    for (const map of [false, true]) {
      const id = randomUUID();
      await post('editor-drafts/draft-' + id, { revision: null, document: { name: '测速.md', text } });
      if (map) await post('reading-progress/draft-' + id, { mode: 'map', positions: { map: { details: true,
        reading: false, vertical: false, selected: 1, collapsed: [], offsets: [], frame: { line: 1, zoom: 1, x: -150, y: -270 } } } });
      await win.loadURL(url + '?window=mac&trial=' + Number(map) + '#editor/draft/' + id);
      const result = await win.webContents.executeJavaScript('(' + measure.toString() + ')(' + map + ')', true);
      Object.assign(results, result);
    }
    console.log(JSON.stringify(results));
  } finally {
    win.destroy();
    server.close();
  }
}
app.whenReady().then(main).then(() => app.exit(0), error => { console.error(error); app.exit(1); });
