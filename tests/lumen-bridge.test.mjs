import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { MAX_FILE_BYTES } from '../shared/documents.mjs';
import { BRIDGE_PATH, bridgeHealth } from '../server/lumen-bridge.mjs';
import { startService } from '../server/service.mjs';

const transfers = '/api/lumen/transfers';
const baseline = { name: '论文.md', text: '# 论文\r\n\r\n## 保留\r\n$x^2$\r\n\r\n## 删除\r\n整节正文\r\n' };
const sentDraft = { ...baseline, text: baseline.text.replace('$x^2$', '$x^3$') };
const returnedDraft = { name: '论文-Lumen.md', text: sentDraft.text.slice(0, sentDraft.text.indexOf('## 删除')) };

function json(response, status, value) {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  response.end(JSON.stringify(value));
}

async function listen(server, port = 0) {
  server.listen(port, '127.0.0.1');
  await once(server, 'listening');
  return server.address().port;
}

function stop(server) {
  return new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
}

async function request(url, { body, headers = {} } = {}) {
  const response = await fetch(url, body === undefined ? { headers: { Connection: 'close', ...headers } } : {
    method: 'POST', headers: { 'Content-Type': 'application/json', Connection: 'close', ...headers }, body: JSON.stringify(body),
  }).catch((error) => { throw new Error(`Request to ${new URL(url).pathname} failed.`, { cause: error }); });
  return { status: response.status, value: await response.json() };
}

test('an offline or incompatible Lumen never receives a draft or creates a transfer', async (t) => {
  const dataDirectory = await mkdtemp(join(tmpdir(), 'textcompare-lumen-offline-'));
  const other = createServer((incoming, outgoing) => {
    assert.equal(incoming.url, `${BRIDGE_PATH}/health`);
    json(outgoing, 200, { ...bridgeHealth('lumen'), version: 2 });
  });
  const lumenPort = await listen(other);
  const service = await startService({ port: 0, dataDirectory, lumenPort });
  t.after(async () => {
    if (other.listening) await stop(other);
    await stop(service.server);
    await rm(dataDirectory, { recursive: true, force: true });
  });
  const send = () => request(new URL(transfers, service.url), { body: { document: baseline } });
  const incompatible = await send();
  assert.equal(incompatible.status, 502);
  assert.match(incompatible.value.error, /兼容/);
  await stop(other);
  const offline = await send();
  assert.equal(offline.status, 503);
  assert.match(offline.value.error, /Lumen 没有打开/);
  assert.ok(!(await readdir(dataDirectory)).includes('lumen-transfers'));
});

test('Lumen round trips retain the exact sent draft, survive restarts and stay attached to the source series', async (t) => {
  const dataDirectory = await mkdtemp(join(tmpdir(), 'textcompare-lumen-roundtrip-'));
  const imports = [];
  const peer = createServer(async (incoming, outgoing) => {
    if (incoming.url === `${BRIDGE_PATH}/health`) return json(outgoing, 200, bridgeHealth('lumen'));
    assert.equal(incoming.method, 'POST');
    assert.equal(incoming.url, `${BRIDGE_PATH}/import`);
    const chunks = [];
    for await (const chunk of incoming) chunks.push(chunk);
    const draft = JSON.parse(Buffer.concat(chunks));
    imports.push(draft);
    if (imports.length === 1) return json(outgoing, 503, {});
    json(outgoing, 200, { accepted: true, transferId: draft.transferId });
  });
  const lumenPort = await listen(peer);
  const opened = [];
  const openInDesktop = (hash) => { opened.push(hash); return true; };
  let service = await startService({ port: 0, dataDirectory, lumenPort, openInDesktop });
  t.after(async () => {
    if (service.server.listening) await stop(service.server);
    await stop(peer);
    await rm(dataDirectory, { recursive: true, force: true });
  });
  const textCompare = (path, options) => request(new URL(path, service.url), options);
  assert.deepEqual((await textCompare(`${BRIDGE_PATH}/health`)).value, bridgeHealth('textcompare'));
  const created = await textCompare('/api/series', { body: { title: '论文系列', first: baseline } });
  const { id } = created.value;
  const sent = await textCompare(transfers, { body: { document: sentDraft, seriesId: id, sourceVersion: 1, desktop: true } });
  assert.equal(sent.status, 202);
  assert.equal(sent.value.confirmed, false);
  const [{ transferId, reply }] = imports;
  const sessionPath = `${transfers}/${transferId}`;
  assert.deepEqual(imports[0].document, sentDraft);
  assert.deepEqual(Object.keys(imports[0]).sort(), ['document', 'reply', 'transferId']);
  assert.equal(reply.url, new URL(`${BRIDGE_PATH}/return`, service.url).href);
  assert.match(reply.token, /^[a-zA-Z0-9_-]{43}$/);
  const waiting = (await textCompare(sessionPath)).value;
  assert.equal(waiting.result, null);
  assert.equal(waiting.original.text, undefined);
  assert.equal(waiting.token, undefined);
  assert.deepEqual(waiting.series, { id, title: '论文系列', sourceVersion: 1 });

  const listenPort = service.server.address().port;
  await stop(service.server);
  service = await startService({ port: listenPort, dataDirectory, lumenPort, openInDesktop });
  const retried = await textCompare(`${sessionPath}/retry`, { body: {} });
  assert.equal(retried.status, 200);
  assert.equal(retried.value.confirmed, true);
  assert.deepEqual(imports[1], imports[0]);

  const returnId = randomUUID();
  const body = { transferId, returnId, document: returnedDraft };
  const headers = { Authorization: `Bearer ${reply.token}` };
  assert.equal((await request(reply.url, { body })).status, 403);
  assert.equal((await request(reply.url, { body, headers: { ...headers, Origin: 'http://outside.invalid' } })).status, 403);
  assert.equal((await request(reply.url, { body: { ...body, document: { ...returnedDraft, name: '../论文.md' } }, headers })).status, 400);
  const duplicate = await Promise.all([request(reply.url, { body, headers }), request(reply.url, { body, headers })]);
  assert.deepEqual(duplicate.map((response) => response.status).sort(), [200, 201]);
  const [receipt] = duplicate.map((response) => response.value);
  assert.equal(receipt.comparisonUrl, `${service.url}#lumen/${transferId}/${returnId}`);
  assert.equal(receipt.openedInDesktop, true);
  assert.ok(opened.every((hash) => hash === `lumen/${transferId}/${returnId}`));

  const conflict = await request(reply.url, { body: { ...body, document: { ...returnedDraft, text: '不同内容' } }, headers });
  assert.equal(conflict.status, 409);
  const later = { ...body, returnId: randomUUID(), document: { ...returnedDraft, text: returnedDraft.text + '再改一处。\r\n' } };
  assert.equal((await request(reply.url, { body: later, headers })).status, 201);
  const comparison = (await textCompare(`${sessionPath}/${returnId}`)).value;
  assert.deepEqual(comparison.original, sentDraft);
  assert.deepEqual(comparison.result.document, returnedDraft);
  assert.equal(comparison.result.returnId, returnId);
  assert.deepEqual((await textCompare(`${sessionPath}/${later.returnId}`)).value.result.document, later.document);
  assert.equal((await textCompare(`/api/series/${id}`)).value.versions.length, 1);
  const saved = await textCompare(`/api/series/${id}/versions`, { body: { document: comparison.result.document, baseVersion: 1 } });
  assert.equal(saved.status, 201);
  assert.equal(saved.value.number, 2);
  assert.deepEqual((await textCompare(`/api/series/${id}/versions/2/sources`)).value, {
    older: { ...baseline, name: '论文-V1.md' }, newer: { ...returnedDraft, name: '论文-V2.md' },
  });
});

test('invalid UTF text and oversized documents are rejected before probing Lumen', async (t) => {
  const dataDirectory = await mkdtemp(join(tmpdir(), 'textcompare-lumen-size-'));
  const service = await startService({ port: 0, dataDirectory });
  t.after(async () => { await stop(service.server); await rm(dataDirectory, { recursive: true, force: true }); });
  const send = (text) => request(new URL(transfers, service.url), { body: { document: { name: '论文.md', text } } });
  assert.equal((await send('\ud800')).status, 400);
  assert.equal((await send('a'.repeat(MAX_FILE_BYTES + 1))).status, 413);
  assert.equal((await send('a\0b')).status, 400);
});

test('a Lumen-initiated draft opens in the editor and is persisted once across duplicate sends and restarts', async (t) => {
  const dataDirectory = await mkdtemp(join(tmpdir(), 'textcompare-lumen-inbox-'));
  const peer = createServer((incoming, outgoing) => {
    assert.equal(incoming.url, `${BRIDGE_PATH}/health`);
    json(outgoing, 200, bridgeHealth('lumen'));
  });
  const lumenPort = await listen(peer);
  const opened = [];
  let service = await startService({ port: 0, dataDirectory, lumenPort, openInDesktop: (hash) => { opened.push(hash); return true; } });
  t.after(async () => {
    if (service.server.listening) await stop(service.server);
    await stop(peer);
    await rm(dataDirectory, { recursive: true, force: true });
  });

  const transferId = randomUUID();
  const document = { name: '独立稿件.md', text: '\uFEFF# 论文\r\n\r\n$$x^3$$\r\n\r\n' };
  const body = { transferId, document };
  const send = (draft = body, headers = {}) => request(new URL(`${BRIDGE_PATH}/import`, service.url), { body: draft, headers });
  assert.equal((await request(new URL(`${BRIDGE_PATH}/health`, service.url))).value.acceptsLumenDrafts, true);
  assert.equal((await send(body, { Origin: 'http://127.0.0.1:9000' })).status, 403);
  assert.equal((await send({ ...body, transferId: 'invalid' })).status, 400);
  const results = await Promise.all([send(), send()]);
  assert.deepEqual(results.map(({ status }) => status).sort(), [200, 201]);
  assert.deepEqual(results[0].value, {
    transferId, accepted: true, editorUrl: `${service.url}#editor/lumen/${transferId}`, openedInDesktop: true,
  });
  assert.deepEqual(opened, Array(2).fill(`editor/lumen/${transferId}`));
  assert.equal((await send({ ...body, document: { ...document, text: '另一份稿件' } })).status, 409);
  assert.deepEqual(await readdir(join(dataDirectory, 'lumen-inbox')), [`${transferId}.json`]);

  const port = service.server.address().port;
  await stop(service.server);
  service = await startService({ port, dataDirectory, lumenPort });
  const inbox = await request(new URL(`/api/lumen/inbox/${transferId}`, service.url));
  assert.deepEqual(inbox.value, document);
  const repeated = await send();
  assert.equal(repeated.status, 200);
  assert.equal(repeated.value.openedInDesktop, false);
  assert.deepEqual((await request(new URL('/api/series', service.url))).value, []);
});

test('a legacy Lumen draft gains a return binding and retries the same edited snapshot after an interrupted request', async (t) => {
  const dataDirectory = await mkdtemp(join(tmpdir(), 'textcompare-lumen-review-'));
  const booked = [];
  const token = 'A'.repeat(43);
  const peer = createServer(async (incoming, outgoing) => {
    if (incoming.url === `${BRIDGE_PATH}/health`) return json(outgoing, 200, { ...bridgeHealth('lumen'), acceptsDraftReturns: true });
    assert.equal(incoming.headers.authorization, `Bearer ${token}`);
    assert.equal(incoming.url, `${BRIDGE_PATH}/return`);
    const chunks = [];
    for await (const chunk of incoming) chunks.push(chunk);
    const draft = JSON.parse(Buffer.concat(chunks));
    booked.push(draft);
    if (booked.length === 1) return outgoing.destroy();
    return json(outgoing, 201, { transferId: draft.transferId, returnId: draft.returnId, accepted: true, pending: true });
  });
  const lumenPort = await listen(peer);
  const service = await startService({ port: 0, dataDirectory, lumenPort });
  t.after(async () => { await stop(peer); await stop(service.server); await rm(dataDirectory, { recursive: true, force: true }); });
  const transferId = randomUUID();
  const importPath = new URL(`${BRIDGE_PATH}/import`, service.url);
  const editorPath = new URL(`/api/lumen/inbox/${transferId}`, service.url);
  const returnPath = new URL(`${editorPath.pathname}/return`, service.url);
  const body = { document: sentDraft };
  assert.equal((await request(importPath, { body: { transferId, document: baseline } })).status, 201);
  assert.equal((await request(returnPath, { body })).status, 409);
  const reply = { url: `http://127.0.0.1:${lumenPort}${BRIDGE_PATH}/return`, token };
  assert.equal((await request(importPath, { body: { transferId, document: baseline, reply } })).status, 200);
  assert.deepEqual((await request(editorPath)).value, baseline);
  assert.equal((await request(returnPath, { body })).status, 504);
  const retried = await request(returnPath, { body });
  assert.equal(retried.status, 200);
  assert.equal(retried.value.pending, true);
  assert.deepEqual(booked[0], booked[1]);
  assert.deepEqual(booked[1].document, sentDraft);
  assert.equal(retried.value.returnId, booked[0].returnId);
});

test('Bonjour port changes preserve a transfer and a busy listener falls back to a published free port', async (t) => {
  const dataDirectory = await mkdtemp(join(tmpdir(), 'textcompare-lumen-discovery-'));
  const returned = [];
  const peer = createServer(async (incoming, outgoing) => {
    if (incoming.url === `${BRIDGE_PATH}/health`) {
      return json(outgoing, 200, { ...bridgeHealth('lumen'), acceptsDraftReturns: true });
    }
    const chunks = [];
    for await (const chunk of incoming) chunks.push(chunk);
    returned.push(JSON.parse(Buffer.concat(chunks)));
    assert.equal(incoming.headers.authorization, `Bearer ${'A'.repeat(43)}`);
    const { transferId, returnId } = returned.at(-1);
    json(outgoing, 201, { transferId, returnId, accepted: true, pending: true });
  });
  const oldPort = await listen(peer);
  const busy = createServer((incoming, outgoing) => {
    assert.equal(incoming.method, 'GET');
    json(outgoing, 200, { app: 'other' });
  });
  const preferred = await listen(busy);
  const ports = new Map([['lumen', oldPort]]);
  let stalePort;
  const discovery = {
    available: true,
    isolated: true,
    find: async (role) => {
      if (role === 'lumen' && stalePort) {
        const port = stalePort;
        stalePort = undefined;
        return port;
      }
      return ports.get(role);
    },
    publish: (role, port) => {
      ports.set(role, port);
      return () => ports.delete(role);
    },
  };
  const service = await startService({ port: preferred, dataDirectory, discovery });
  const newPeer = createServer(peer.listeners('request')[0]);
  t.after(async () => {
    for (const server of [peer, newPeer, busy, service.server]) if (server.listening) await stop(server);
    await rm(dataDirectory, { recursive: true, force: true });
  });
  const bound = service.server.address().port;
  assert.notEqual(bound, preferred);
  assert.equal(ports.get('textcompare'), bound);
  assert.deepEqual(await startService({ port: preferred, dataDirectory, discovery }), { url: service.url, server: null });

  const transferId = randomUUID();
  const importUrl = new URL(`${BRIDGE_PATH}/import`, service.url);
  const payload = (port, token = 'A'.repeat(43)) => ({
    transferId, document: baseline, reply: { url: `http://127.0.0.1:${port}${BRIDGE_PATH}/return`, token },
  });
  assert.equal((await request(importUrl, { body: payload(oldPort) })).status, 201);

  const newPort = await listen(newPeer);
  await stop(peer);
  ports.set('lumen', newPort);
  stalePort = preferred;
  const returnUrl = new URL(`/api/lumen/inbox/${transferId}/return`, service.url);
  assert.equal((await request(returnUrl, { body: { document: sentDraft } })).status, 200);
  assert.equal((await request(importUrl, { body: payload(newPort) })).status, 200);
  assert.equal((await request(importUrl, { body: payload(newPort, 'B'.repeat(43)) })).status, 409);
  assert.equal(returned.length, 1);
  assert.deepEqual(returned[0].document, sentDraft);
  await stop(service.server);
  assert.equal(ports.has('textcompare'), false);
});
