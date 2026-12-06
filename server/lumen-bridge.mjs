import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { link, mkdir, readdir, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { DOCUMENT_EXTENSIONS, MAX_FILE_BYTES } from '../shared/documents.mjs';
import { RequestError, SERIES_ID, readJSON, writeJSON } from './library-files.mjs';

export const BRIDGE_PATH = '/api/markdown-bridge/v1';
export const BRIDGE_PROTOCOL = 'textcompare-lumen-markdown';
export const BRIDGE_VERSION = 1;
export const BRIDGE_BODY_LIMIT = 32 * 1024 * 1024;
export const DEFAULT_LUMEN_PORT = 4388;
const TOKEN = /^[A-Za-z0-9_-]{43}$/;

export const bridgeHealth = (app) => ({ app, protocol: BRIDGE_PROTOCOL, version: BRIDGE_VERSION,
  ...(app === 'textcompare' && { acceptsLumenDrafts: true }),
});

function markdownDocument(document, incoming = false) {
  const { name, text } = document ?? {};
  if (typeof name !== 'string' || name.length > 255 || /[\x00-\x1f\x7f/\\]/.test(name) || !name.isWellFormed()
      || !(incoming ? /\.md$/i : DOCUMENT_EXTENSIONS).test(name)
      || typeof text !== 'string' || !text.isWellFormed() || text.includes('\0')) {
    throw new RequestError(400, '需要一份有效的 Markdown 文档和文件名。');
  }
  if (Buffer.byteLength(text) > MAX_FILE_BYTES) throw new RequestError(413, 'Markdown 大小上限为 5 MB。');
  return { name: incoming ? name : name.replace(DOCUMENT_EXTENSIONS, '') + '.md', text };
}

function noTransfer() {
  return new RequestError(404, '找不到这次 Lumen 往返记录。');
}

async function readTransferFile(path) {
  try {
    return await readJSON(path);
  } catch (error) {
    if (error.code === 'ENOENT') throw noTransfer();
    throw error;
  }
}

async function peerJSON(url, { milliseconds, statuses, document }) {
  const response = await fetch(url, {
    signal: AbortSignal.timeout(milliseconds), redirect: 'error',
    ...(document && { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(document) }),
  });
  if (!statuses.includes(response.status) || !/^application\/json(?:;|$)/i.test(response.headers.get('content-type') ?? '')) {
    await response.body?.cancel();
    return null;
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.byteLength;
    if (size > 16 * 1024) return null;
    chunks.push(chunk);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { return null; }
}

async function commitDocument(directory, filename, record) {
  const path = join(directory, filename);
  const stage = join(directory, '.draft-' + randomUUID());
  try {
    await writeJSON(stage, record);
    await link(stage, path);
    return true;
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    const previous = (await readTransferFile(path)).document;
    if (previous.name !== record.document.name || previous.text !== record.document.text) {
      throw new RequestError(409, '同一个 Lumen 联动编号已用于另一份稿件。');
    }
    return false;
  } finally {
    await rm(stage, { force: true });
  }
}

export function createLumenBridge({ dataDirectory, lumenPort, history, openInDesktop }) {
  const root = join(dataDirectory, 'lumen-transfers');
  const inbox = join(dataDirectory, 'lumen-inbox');
  const lumen = `http://127.0.0.1:${lumenPort}${BRIDGE_PATH}`;
  const transferPath = (transferId) => join(root, transferId);
  const comparisonHash = (transferId, returnId) => `lumen/${transferId}${returnId ? '/' + returnId : ''}`;
  const comparisonUrl = (origin, transferId, returnId) => `${origin}/#${comparisonHash(transferId, returnId)}`;

  async function checkPeer() {
    let status;
    try {
      status = await peerJSON(`${lumen}/health`, { milliseconds: 1600, statuses: [200] });
    } catch (error) {
      if (error.cause?.code === 'ECONNREFUSED') throw new RequestError(503, 'Lumen 没有打开。请打开 Lumen 后再试。');
      throw new RequestError(504, 'Lumen 暂时没有响应。请确认它已打开，再试一次。');
    }
    const expected = bridgeHealth('lumen');
    if (status?.app !== expected.app || status?.protocol !== expected.protocol || status?.version !== expected.version) {
      throw new RequestError(502, 'Lumen 端口没有提供兼容的 Markdown 联动接口。请检查 Lumen 的版本。');
    }
  }

  async function getTransfer(transferId) {
    if (typeof transferId !== 'string' || !SERIES_ID.test(transferId)) throw noTransfer();
    return readTransferFile(join(transferPath(transferId), 'transfer.json'));
  }

  async function deliver(transfer, origin) {
    const { transferId, original: document, token } = transfer;
    let receipt;
    try {
      receipt = await peerJSON(`${lumen}/import`, {
        milliseconds: 12_000, statuses: [200, 201],
        document: { transferId, document, reply: { url: `${origin}${BRIDGE_PATH}/return`, token } },
      });
    } catch {
      // Keep the transfer for retries if Lumen accepted it but its response was lost.
    }
    return {
      transferId, comparisonUrl: comparisonUrl(origin, transferId),
      confirmed: receipt?.transferId === transferId && receipt.accepted === true,
    };
  }

  async function send(input, origin) {
    const original = markdownDocument(input.document);
    let series = null;
    if (input.seriesId != null || input.sourceVersion != null) {
      const entry = await history.getSeries(input.seriesId);
      if (!entry.versions.some((version) => version.number === input.sourceVersion)) {
        throw new RequestError(404, '找不到送往 Lumen 的来源版本。');
      }
      series = { id: entry.id, title: entry.title, sourceVersion: input.sourceVersion };
    }

    await checkPeer();
    const transferId = randomUUID();
    const transfer = { transferId, original, series, desktop: input.desktop === true, token: randomBytes(32).toString('base64url') };
    const directory = transferPath(transferId);
    await mkdir(directory, { recursive: true, mode: 0o700 });
    await writeJSON(join(directory, 'transfer.json'), transfer);
    return deliver(transfer, origin);
  }

  async function retry(transferId, origin) {
    const transfer = await getTransfer(transferId);
    await checkPeer();
    return deliver(transfer, origin);
  }

  async function importDocument(input, origin) {
    const { transferId } = input;
    if (typeof transferId !== 'string' || !SERIES_ID.test(transferId)) {
      throw new RequestError(400, '需要有效的 Lumen 联动编号。');
    }
    const document = markdownDocument(input.document, true);
    await checkPeer();
    await mkdir(inbox, { recursive: true, mode: 0o700 });
    const created = await commitDocument(inbox, `${transferId}.json`, { document });
    const hash = `editor/lumen/${transferId}`;
    const openedInDesktop = await openDraft(hash);
    return { status: created ? 201 : 200, payload: { transferId, accepted: true, editorUrl: `${origin}/#${hash}`, openedInDesktop } };
  }

  async function importedDocument(transferId) {
    if (!SERIES_ID.test(transferId)) throw new RequestError(404, '找不到这份 Lumen 稿件。');
    const record = await readTransferFile(join(inbox, `${transferId}.json`));
    return record.document;
  }

  async function openDraft(hash) {
    try { return (await openInDesktop?.(hash)) === true; } catch { return false; }
  }

  async function returnDocument(input, authorization, origin) {
    const { transferId, returnId } = input;
    if (typeof returnId !== 'string' || !SERIES_ID.test(returnId)) {
      throw new RequestError(400, '需要有效的 Lumen 回传编号。');
    }
    const token = authorization?.match(/^Bearer ([A-Za-z0-9_-]+)$/i)?.[1];
    if (!token || !TOKEN.test(token)) throw new RequestError(403, '缺少有效的 Lumen 回传凭据。');
    const transfer = await getTransfer(transferId);
    if (!timingSafeEqual(Buffer.from(transfer.token), Buffer.from(token))) {
      throw new RequestError(403, 'Lumen 回传凭据与本次往返记录不匹配。');
    }

    const document = markdownDocument(input.document, true);
    const directory = transferPath(transferId);
    const created = await commitDocument(directory, `${returnId}.json`, { returnId, document, receivedAt: new Date().toISOString() });
    const openedInDesktop = transfer.desktop && await openDraft(comparisonHash(transferId, returnId));
    return { status: created ? 201 : 200, payload: { transferId, returnId, comparisonUrl: comparisonUrl(origin, transferId, returnId), openedInDesktop } };
  }

  async function comparison(transferId, returnId) {
    const { original, series } = await getTransfer(transferId);
    const directory = transferPath(transferId);
    const receiptPath = (id) => join(directory, `${id}.json`);
    if (!returnId) {
      const files = (await readdir(directory)).filter((file) => file.endsWith('.json')).map((file) => file.slice(0, -5))
        .filter((id) => SERIES_ID.test(id));
      const arrivals = await Promise.all(files.map(async (id) => ({ id, time: (await stat(receiptPath(id))).mtimeMs })));
      arrivals.sort((a, b) => b.time - a.time || b.id.localeCompare(a.id));
      returnId = arrivals[0]?.id;
    }
    if (!returnId) return { transferId, original: { name: original.name }, series, result: null };
    if (!SERIES_ID.test(returnId)) throw noTransfer();
    const result = await readTransferFile(receiptPath(returnId));
    return { transferId, original, series, result };
  }

  return { send, retry, returnDocument, comparison, importDocument, importedDocument };
}
