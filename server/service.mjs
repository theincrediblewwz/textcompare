import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { MAX_FILE_BYTES } from '../shared/documents.mjs';
import { createHistoryStore, RequestError } from './history.mjs';
import { createEditorDraftStore } from './editor-drafts.mjs';
import { SERIES_ID } from './library-files.mjs';
import { BRIDGE_BODY_LIMIT, BRIDGE_PATH, BRIDGE_VERSION, bridgeHealth, createLumenBridge } from './lumen-bridge.mjs';
import { createReadingStore, readingRoute } from './reading-progress.mjs';

const HOST = '127.0.0.1';
const DEFAULT_PORT = 4387;
const APP_ID = 'textcompare-local-v1';
const STORAGE_API = 9;
const runFile = promisify(execFile);
const WEB_ROOT = fileURLToPath(new URL('../build/web/', import.meta.url));
const MAX_REQUEST_BYTES = 64 * 1024 * 1024;
const uuidPattern = SERIES_ID.source.slice(1, -1);
const draftRoute = new RegExp(`^/api/editor-drafts/((?:draft|lumen)-${uuidPattern}|series-${uuidPattern}-[1-9]\\d{0,5})(?:/(${uuidPattern}))?$`);
const TYPES = {
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.html': 'text/html; charset=utf-8',
  '.woff2': 'font/woff2',
};
const SECURITY_HEADERS = {
  'Cache-Control': 'no-store',
  'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; style-src-attr 'unsafe-inline'; img-src 'self'; font-src 'self'; connect-src 'self'; worker-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff',
};

export const defaultDataDirectory = () => resolve(process.env.TEXTCOMPARE_DATA_DIR
  || join(homedir(), 'Library', 'Application Support', 'TextCompare'));

function send(response, status, contentType, content, headers = {}) {
  response.writeHead(status, { ...SECURITY_HEADERS, 'Content-Type': contentType, ...headers });
  response.end(content);
}

function json(response, status, content) {
  send(response, status, 'application/json; charset=utf-8', JSON.stringify(content));
}

function sendMarkdown(response, filename, markdown) {
  const encoded = encodeURIComponent(filename).replace(/['()*]/g, (character) => `%${character.charCodeAt(0).toString(16)}`);
  send(response, 200, 'text/markdown; charset=utf-8', markdown, {
    'Content-Disposition': `attachment; filename="textcompare.md"; filename*=UTF-8''${encoded}`,
  });
}

async function body(request, origin, limit = MAX_REQUEST_BYTES) {
  if (request.headers.origin && request.headers.origin !== origin) {
    throw new RequestError(403, '请在稿序页面中提交。');
  }
  if (request.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json') {
    throw new RequestError(415, '请求格式不正确。');
  }
  const tooLarge = () => new RequestError(413, '文件太大，单份文件上限为 5 MB。');
  if (Number(request.headers['content-length']) > limit) throw tooLarge();
  const chunks = [];
  let length = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    length += chunk.length;
    if (length > limit) {
      request.resume();
      throw tooLarge();
    }
    chunks.push(chunk);
  }
  try {
    const value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error();
    return value;
  } catch {
    throw new RequestError(400, '请求内容不完整。');
  }
}

async function serveAPI(request, response, url, store, lumen, drafts, reading, health) {
  const path = url.pathname;
  const method = request.method;
  if (request.headers['sec-fetch-site'] === 'cross-site') throw new RequestError(403, '请从本机打开稿序。');

  if (path === '/api/health' && method === 'GET') return json(response, 200, health);
  const progress = path.match(readingRoute);
  if (progress) {
    const [, key] = progress;
    if (method === 'GET') return json(response, 200, await reading.read(key));
    if (method === 'POST') {
      await reading.save(key, await body(request, url.origin, key === 'comparison' ? MAX_REQUEST_BYTES : 512 * 1024));
      return json(response, 200, { saved: true });
    }
  }
  if (path === '/api/editor-location') {
    if (method === 'GET') return json(response, 200, await drafts.readLocation());
    if (method === 'POST') {
      const { hash } = await body(request, url.origin, 512);
      return json(response, 200, await drafts.saveLocation(hash));
    }
  }
  if (path === '/api/editor-drafts' && method === 'GET') return json(response, 200, await drafts.list());
  const draft = path.match(draftRoute);
  if (draft) {
    const [, key, snapshot] = draft;
    if (method === 'GET') {
      const entry = snapshot ? await drafts.snapshot(key, snapshot) : await drafts.read(key, !url.searchParams.has('metadata'));
      return json(response, 200, entry);
    }
    if (method === 'POST' && !snapshot) {
      const input = await body(request, url.origin, MAX_FILE_BYTES * 6 + 4096);
      return json(response, 200, await drafts.save(key, input));
    }
  }
  if (path === `${BRIDGE_PATH}/health` && method === 'GET') return json(response, 200, bridgeHealth('textcompare'));
  if (path === `${BRIDGE_PATH}/import` && method === 'POST') {
    if (request.headers.origin) throw new RequestError(403, '请从 Lumen 的本机服务发送。');
    const result = await lumen.importDocument(await body(request, url.origin, BRIDGE_BODY_LIMIT), url.origin);
    return json(response, result.status, result.payload);
  }
  const lumenDraft = path.match(/^\/api\/lumen\/inbox\/([a-f0-9-]+)(\/return)?$/);
  if (lumenDraft && !lumenDraft[2] && method === 'GET') return json(response, 200, await lumen.importedDocument(lumenDraft[1]));
  if (lumenDraft?.[2] && method === 'POST') {
    const result = await lumen.returnToBoard(lumenDraft[1], await body(request, url.origin, BRIDGE_BODY_LIMIT));
    return json(response, 200, result);
  }
  if (path === `${BRIDGE_PATH}/return` && method === 'POST') {
    if (request.headers.origin) throw new RequestError(403, '请从 Lumen 的本机服务回传。');
    const input = await body(request, url.origin, BRIDGE_BODY_LIMIT);
    const result = await lumen.returnDocument(input, request.headers.authorization, url.origin);
    return json(response, result.status, result.payload);
  }
  if (path === '/api/lumen/transfers' && method === 'POST') {
    const result = await lumen.send(await body(request, url.origin, BRIDGE_BODY_LIMIT), url.origin);
    return json(response, result.confirmed ? 201 : 202, result);
  }
  const lumenTransfer = path.match(/^\/api\/lumen\/transfers\/([a-f0-9-]+)(?:\/([a-f0-9-]+|retry))?$/);
  if (lumenTransfer) {
    const [, transferId, target] = lumenTransfer;
    if (target !== 'retry' && method === 'GET') {
      return json(response, 200, await lumen.comparison(transferId, target));
    }
    if (target === 'retry' && method === 'POST') {
      await body(request, url.origin);
      const result = await lumen.retry(transferId, url.origin);
      return json(response, result.confirmed ? 200 : 202, result);
    }
  }
  if (path === '/api/storage') {
    if (method === 'GET') return json(response, 200, await store.storage());
    if (method === 'POST') {
      const input = await body(request, url.origin);
      return json(response, 200, await store.changeDirectory(input.directory));
    }
  }
  if (path === '/api/storage/reveal' && method === 'POST') {
    const { seriesId } = await body(request, url.origin);
    const entry = seriesId == null ? await store.storage() : await store.getSeries(seriesId);
    if (process.platform !== 'darwin') throw new RequestError(400, '可以复制路径后在文件管理器中打开。');
    try {
      await runFile('/usr/bin/open', [entry.directory]);
    } catch {
      throw new RequestError(409, '无法在 Finder 打开这个文件夹。请检查数据文件夹是否可用。');
    }
    return json(response, 200, { directory: entry.directory });
  }
  if (path === '/api/series') {
    if (method === 'GET') return json(response, 200, await store.list());
    if (method === 'POST') return json(response, 201, await store.create(await body(request, url.origin)));
  }

  const series = path.match(/^\/api\/series\/([a-f0-9-]+)(\/versions)?$/);
  if (series) {
    const [, id, versions] = series;
    if (!versions && method === 'GET') {
      if (url.searchParams.has('opening') && store.checkingAccess()) {
        return json(response, 202, { waitingForDirectory: true });
      }
      return json(response, 200, await store.getSeries(id));
    }
    if (versions && method === 'POST') return json(response, 201, await store.append(id, await body(request, url.origin)));
  }
  const documentExport = path.match(/^\/api\/series\/([a-f0-9-]+)\/export-document$/);
  if (documentExport && method === 'POST') {
    const input = await body(request, url.origin);
    const { filename, path } = await store.exportDocument(documentExport[1], input);
    let revealed;
    if (input.reveal === true && process.platform === 'darwin') {
      revealed = await runFile('/usr/bin/open', ['-R', path], { timeout: 5000 }).then(() => true, () => false);
    }
    return json(response, 200, { filename, revealed });
  }

  const version = path.match(/^\/api\/series\/([a-f0-9-]+)\/versions\/(\d+)(?:\/(sources|document|report\.md|source\.md|export|trash|restore|reveal))?$/);
  if (method === 'POST' && (version?.[3] === 'trash' || version?.[3] === 'restore')) {
    const [, id, rawNumber, action] = version;
    await body(request, url.origin, 512);
    return json(response, 200, await store.setVersionDeleted(id, Number(rawNumber), action === 'trash'));
  }
  if (version?.[3] === 'export' && method === 'POST') {
    await body(request, url.origin);
    return json(response, 200, await store.exportVersion(version[1], Number(version[2])));
  }
  if (version?.[3] === 'reveal' && method === 'POST') {
    await body(request, url.origin, 512);
    if (process.platform !== 'darwin') throw new RequestError(400, '在 Finder 中显示需要 macOS。');
    const { temporary } = await store.revealVersion(version[1], Number(version[2]), async (path) => {
      try {
        await runFile('/usr/bin/open', ['-R', path], { timeout: 5000 });
      } catch {
        throw new RequestError(409, '无法在 Finder 中显示这个版本。请检查数据文件夹是否可用。');
      }
    });
    return json(response, 200, { temporary });
  }
  if (version && method === 'GET') {
    const [, id, rawNumber, action] = version;
    const number = Number(rawNumber);
    if (action === 'sources') return json(response, 200, await store.sources(id, number));
    if (action === 'source.md') {
      const source = await store.source(id, number, { download: true });
      return sendMarkdown(response, source.name, source.text);
    }
    if (action === 'document') return json(response, 200, await store.source(id, number));
    if (action === 'report.md') {
      const { filename, markdown } = await store.reportDownload(id, number);
      return sendMarkdown(response, filename, markdown);
    }
    if (action) throw new RequestError(405, '请求方式不支持。');
    return json(response, 200, await store.getVersion(id, number));
  }
  throw new RequestError(404, '找不到这个页面。');
}

async function handle(request, response, port, store, lumen, drafts, reading, health) {
  const authority = `${HOST}:${port}`;
  if (request.headers.host !== authority) throw new RequestError(403, '请使用本机地址打开稿序。');
  const url = new URL(request.url, `http://${authority}`);
  if (url.host !== authority) throw new RequestError(400, '地址不正确。');
  if (url.pathname.startsWith('/api/')) return serveAPI(request, response, url, store, lumen, drafts, reading, health);
  if (request.method !== 'GET' && request.method !== 'HEAD') throw new RequestError(405, '请求方式不支持。');

  const file = url.pathname === '/' ? 'index.html' : url.pathname.slice(1);
  if (!/^(?:index\.html|assets\/(?:app\.js|compare-worker\.js|preview-worker\.js|chunk-[a-zA-Z0-9_-]+\.js|styles\.css|brand\.png|[a-z0-9-]+\.svg|fonts\/KaTeX_[A-Za-z0-9-]+\.woff2))$/.test(file)) {
    throw new RequestError(404, '找不到这个页面。');
  }
  const content = await readFile(join(WEB_ROOT, file));
  if (file === 'index.html') {
    const nonce = randomBytes(18).toString('base64');
    const html = content.toString().replace('__TEXTCOMPARE_STYLE_NONCE__', nonce);
    const policy = SECURITY_HEADERS['Content-Security-Policy'].replace("style-src 'self'", `style-src 'self' 'nonce-${nonce}'`);
    return send(response, 200, TYPES['.html'], request.method === 'HEAD' ? undefined : html, {
      'Content-Security-Policy': policy,
    });
  }
  send(response, 200, TYPES[file.slice(file.lastIndexOf('.'))], request.method === 'HEAD' ? undefined : content);
}

function listen(server, port) {
  return new Promise((resolve, reject) => {
    const failed = (error) => { server.off('listening', ready); reject(error); };
    const ready = () => { server.off('error', failed); resolve(); };
    server.once('error', failed);
    server.once('listening', ready);
    server.listen(port, HOST);
  });
}

const serviceUrl = (port) => `http://${HOST}:${port}/`;

async function existingHealth(port) {
  try {
    const response = await fetch(serviceUrl(port) + 'api/health', { redirect: 'error', signal: AbortSignal.timeout(900) });
    if (response.ok) return await response.json();
    await response.body?.cancel();
  } catch { /* No compatible service responded on this port. */ }
  return null;
}

export async function startService({
  port = Number(process.env.TEXTCOMPARE_PORT || DEFAULT_PORT), dataDirectory = defaultDataDirectory(),
  lumenPort = process.env.TEXTCOMPARE_LUMEN_PORT ? Number(process.env.TEXTCOMPARE_LUMEN_PORT) : undefined,
  openInDesktop, discovery,
} = {}) {
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('TEXTCOMPARE_PORT 需要是有效的端口号。');
  if (lumenPort !== undefined && (!Number.isInteger(lumenPort) || lumenPort < 1 || lumenPort > 65535)) {
    throw new Error('TEXTCOMPARE_LUMEN_PORT 需要是有效的端口号。');
  }
  const workspace = createHash('sha256').update(resolve(dataDirectory)).digest('hex');
  const health = { app: APP_ID, storageApi: STORAGE_API, markdownBridge: BRIDGE_VERSION, workspace };
  const compatible = (running) => running?.app === APP_ID && running.storageApi === STORAGE_API
    && running.markdownBridge === BRIDGE_VERSION && running.workspace === workspace;
  const published = port && discovery?.available && await discovery.find('textcompare');
  if (published && compatible(await existingHealth(published))) return { url: serviceUrl(published), server: null };

  const store = createHistoryStore(dataDirectory);
  const drafts = createEditorDraftStore(dataDirectory);
  const reading = createReadingStore(dataDirectory);
  const lumen = createLumenBridge({ dataDirectory, lumenPort, history: store, openInDesktop, discovery });
  const server = createServer((request, response) => {
    handle(request, response, server.address().port, store, lumen, drafts, reading, health).catch((error) => {
      if (response.destroyed) return;
      if (!(error instanceof RequestError)) console.error(error);
      json(response, error.status || 500, { error: error.status ? error.message : '暂时无法读写本机数据，请重试。' });
    });
  });
  server.requestTimeout = 30_000;
  server.headersTimeout = 10_000;
  try {
    await listen(server, port);
  } catch (error) {
    if (error.code !== 'EADDRINUSE') throw error;
    const running = await existingHealth(port);
    if (compatible(running)) return { url: serviceUrl(port), server: null };
    if (running?.app === APP_ID && (!running.workspace || running.workspace === workspace)) {
      throw new Error('本机已有一个旧版稿序服务，请先结束它再打开新版。');
    }
    if (!discovery?.available) throw new Error(`本机端口 ${port} 已被其他程序占用。`);
    await listen(server, 0);
  }
  const boundPort = server.address().port;
  if (discovery) server.once('close', discovery.publish('textcompare', boundPort));
  // A failed library initialization should still leave single comparisons and Settings accessible.
  const maintenance = new AbortController();
  server.once('close', () => maintenance.abort());
  try {
    await store.storage();
    store.compactLibrary(maintenance.signal).catch((error) => {
      if (!maintenance.signal.aborted) console.error(error.message);
    });
  } catch (error) {
    console.error(error.message);
  }
  return { url: serviceUrl(boundPort), server };
}
