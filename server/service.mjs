import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { reportFilename } from '../shared/documents.mjs';
import { createHistoryStore, RequestError } from './history.mjs';
import { BRIDGE_BODY_LIMIT, BRIDGE_PATH, BRIDGE_VERSION, DEFAULT_LUMEN_PORT, bridgeHealth, createLumenBridge } from './lumen-bridge.mjs';

const HOST = '127.0.0.1';
const APP_ID = 'textcompare-local-v1';
const STORAGE_API = 2;
const runFile = promisify(execFile);
const WEB_ROOT = fileURLToPath(new URL('../build/web/', import.meta.url));
const MAX_REQUEST_BYTES = 64 * 1024 * 1024;
const TYPES = {
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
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
    throw new RequestError(403, '请在文本对比页面中提交。');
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

async function serveAPI(request, response, url, store, lumen) {
  const path = url.pathname;
  const method = request.method;
  if (request.headers['sec-fetch-site'] === 'cross-site') throw new RequestError(403, '请从本机打开文本对比。');

  if (path === '/api/health' && method === 'GET') {
    return json(response, 200, { app: APP_ID, storageApi: STORAGE_API, markdownBridge: BRIDGE_VERSION });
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
    if (!versions && method === 'GET') return json(response, 200, await store.getSeries(id));
    if (versions && method === 'POST') return json(response, 201, await store.append(id, await body(request, url.origin)));
  }
  const documentExport = path.match(/^\/api\/series\/([a-f0-9-]+)\/export-document$/);
  if (documentExport && method === 'POST') {
    return json(response, 200, await store.exportDocument(documentExport[1], await body(request, url.origin)));
  }

  const version = path.match(/^\/api\/series\/([a-f0-9-]+)\/versions\/(\d+)(?:\/(sources|document|report\.md|source\.md|export))?$/);
  if (version?.[3] === 'export' && method === 'POST') {
    await body(request, url.origin);
    return json(response, 200, await store.exportVersion(version[1], Number(version[2])));
  }
  if (version && method === 'GET') {
    const [, id, rawNumber, action] = version;
    const number = Number(rawNumber);
    if (action === 'sources') {
      const [older, newer] = await Promise.all([
        number > 1 ? store.source(id, number - 1) : null,
        store.source(id, number),
      ]);
      return json(response, 200, { older, newer });
    }
    if (action === 'source.md') {
      const source = await store.source(id, number);
      return sendMarkdown(response, source.name, source.text);
    }
    if (action === 'document') return json(response, 200, await store.source(id, number));
    if (action === 'report.md') {
      const [series, markdown] = await Promise.all([store.getSeries(id), store.markdown(id, number)]);
      return sendMarkdown(response, reportFilename(series.title, number), markdown);
    }
    if (action) throw new RequestError(405, '请求方式不支持。');
    return json(response, 200, await store.getVersion(id, number));
  }
  throw new RequestError(404, '找不到这个页面。');
}

async function handle(request, response, port, store, lumen) {
  const authority = `${HOST}:${port}`;
  if (request.headers.host !== authority) throw new RequestError(403, '请使用本机地址打开文本对比。');
  const url = new URL(request.url, `http://${authority}`);
  if (url.host !== authority) throw new RequestError(400, '地址不正确。');
  if (url.pathname.startsWith('/api/')) return serveAPI(request, response, url, store, lumen);
  if (request.method !== 'GET' && request.method !== 'HEAD') throw new RequestError(405, '请求方式不支持。');

  const file = url.pathname === '/' ? 'index.html' : url.pathname.slice(1);
  if (!/^(?:index\.html|assets\/(?:app\.js|compare-worker\.js|preview-worker\.js|chunk-[a-zA-Z0-9_-]+\.js|styles\.css|[a-z0-9-]+\.svg|fonts\/KaTeX_[A-Za-z0-9-]+\.woff2))$/.test(file)) {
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

export async function startService({
  port = Number(process.env.TEXTCOMPARE_PORT || 4387), dataDirectory = defaultDataDirectory(),
  lumenPort = Number(process.env.TEXTCOMPARE_LUMEN_PORT || DEFAULT_LUMEN_PORT), openInDesktop,
} = {}) {
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('TEXTCOMPARE_PORT 需要是有效的端口号。');
  if (!Number.isInteger(lumenPort) || lumenPort < 1 || lumenPort > 65535) throw new Error('TEXTCOMPARE_LUMEN_PORT 需要是有效的端口号。');
  const store = createHistoryStore(dataDirectory);
  const lumen = createLumenBridge({ dataDirectory, lumenPort, history: store, openInDesktop });
  const server = createServer((request, response) => {
    handle(request, response, server.address().port, store, lumen).catch((error) => {
      if (response.destroyed) return;
      if (!(error instanceof RequestError)) console.error(error);
      json(response, error.status || 500, { error: error.status ? error.message : '暂时无法读写本机数据，请重试。' });
    });
  });
  server.requestTimeout = 30_000;
  server.headersTimeout = 10_000;
  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, HOST, resolve);
    });
    // A failed library initialization should still leave single comparisons and Settings accessible.
    store.storage().catch((error) => console.error(error.message));
    return { url: `http://${HOST}:${server.address().port}/`, server };
  } catch (error) {
    if (error.code !== 'EADDRINUSE') throw error;
    const url = `http://${HOST}:${port}/`;
    let running;
    try {
      const response = await fetch(new URL('api/health', url), { signal: AbortSignal.timeout(1600) });
      if (response.ok) running = await response.json();
    } catch {
      // The existing listener is unavailable or belongs to a different application.
    }
    if (running?.app === APP_ID) {
      if (running.storageApi === STORAGE_API && running.markdownBridge === BRIDGE_VERSION) return { url, server: null };
      throw new Error('本机已有一个旧版文本对比服务，请先结束它再打开新版。');
    }
    throw new Error(`本机端口 ${port} 已被其他程序占用。`);
  }
}
