import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import WebSocket from 'ws';
import { createCodexWebService } from '../lib/service.mjs';

const MiB = 1024 * 1024;
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(check) {
  const deadline = Date.now() + 8000;
  while (!check()) { assert.ok(Date.now() < deadline, 'Resource limit condition timed out.'); await pause(5); }
}

async function fixture(t) {
  const temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'codex-ws-budget-'));
  const project = path.join(temporary, 'project');
  await fs.mkdir(project);
  const requests = [];
  const releases = [];
  class Native extends EventEmitter {
    constructor() { super(); this.initializeResult = {}; }
    async start() { return {}; }
    async request(method, params) {
      requests.push({ method, params });
      if (params?.slow) return new Promise(resolve => releases.push(() => resolve({ success: true })));
      return { success: true };
    }
    async close() { for (const release of releases.splice(0)) release(); this.emit('closed'); }
    respond() {}
    writeMessage() {}
  }
  const errors = [];
  const service = await createCodexWebService({ port: 0, listenHost: '127.0.0.1', workspaceRoot: project,
    projectDirectory: project, runtimeDirectory: path.join(temporary, 'runtime'),
    accessKey: 'resource-test-access-key-with-at-least-32-bytes',
    extension: { version: 'fixture', executable: 'fixture', webviewDirectory: temporary },
    settingsSource: null, preflight: async () => {}, createBackend: () => new Native(),
    logger: { error: (...args) => errors.push(args.join(' ')) } });
  const { origin } = await service.start();
  await until(() => service.ready);
  t.after(async () => {
    for (const release of releases.splice(0)) release();
    await service.close();
    assert.equal(path.dirname(temporary), os.tmpdir());
    await fs.rm(temporary, { recursive: true, force: true });
  });
  async function peer() {
    const socket = new WebSocket(origin.replace('http:', 'ws:') + '/bridge', { origin });
    const frames = [];
    socket.on('message', bytes => frames.push(JSON.parse(bytes.toString())));
    t.after(() => socket.terminate());
    await once(socket, 'open');
    await until(() => frames.some(frame => frame.type === 'local-connection-state'));
    return { socket, frames, send: message => socket.send(JSON.stringify(message)),
      async wait(predicate) { await until(() => frames.some(predicate)); return frames.find(predicate); } };
  }
  return { service, requests, releases, peer, errors };
}

test('a saturated client admits only 64 unfinished requests, still answers heartbeat, and leaves another client usable', { timeout: 15000 }, async t => {
  const { service, requests, releases, peer, errors } = await fixture(t);
  const busy = await peer();
  const healthy = await peer();
  for (let id = 0; id < 64; id++) busy.send({ type: 'mcp-request', request: { id, method: 'account/read', params: { slow: true } } });
  await until(() => requests.length === 64);
  assert.equal(service.transport.snapshot().pendingMessages, 64);
  busy.send({ type: 'local-bridge-ping', id: 'control-at-capacity' });
  await busy.wait(frame => frame.type === 'local-bridge-pong' && frame.id === 'control-at-capacity');
  assert.equal(requests.length, 64);
  const closed = once(busy.socket, 'close');
  for (let id = 64; id < 1000; id++) busy.send({ type: 'mcp-request', request: { id, method: 'account/read', params: { slow: true } } });
  assert.equal((await closed)[0], 1008);
  assert.equal(requests.length, 64);
  healthy.send({ type: 'mcp-request', request: { id: 'healthy', method: 'account/read', params: {} } });
  assert.deepEqual((await healthy.wait(frame => frame.type === 'mcp-response' && frame.message.id === 'healthy')).message.result, { success: true });
  for (const release of releases.splice(0)) release();
  await until(() => service.transport.snapshot().pendingMessages === 0);
  assert.equal(requests.filter(request => request.params?.slow).length, 64);
  assert.equal(healthy.socket.readyState, WebSocket.OPEN);
  assert.equal(service.host.clients.size, 1);
  assert.deepEqual(errors, []);
});

test('capacity is checked before parsing a large body from an already saturated connection', { timeout: 15000 }, async t => {
  const { service, requests, releases, peer, errors } = await fixture(t);
  const busy = await peer();
  for (let id = 0; id < 64; id++) busy.send({ type: 'mcp-request', request: { id, method: 'account/read', params: { slow: true } } });
  await until(() => requests.length === 64);
  const closed = once(busy.socket, 'close');
  // Parsing this would produce SyntaxError. At capacity the body must be
  // discarded as an overload without spending work on its JSON structure.
  busy.socket.send('{' + 'unparsed business body'.repeat(100000));
  assert.equal((await closed)[0], 1008);
  assert.deepEqual(errors, []);
  for (const release of releases.splice(0)) release();
  await until(() => service.transport.snapshot().pendingMessages === 0);
});

test('a peer which stops reading cannot accumulate unbounded ordinary responses', { timeout: 15000 }, async t => {
  const { service, peer, errors } = await fixture(t);
  const slow = await peer();
  const healthy = await peer();
  const [sendToSlow] = service.host.clients;
  slow.socket._socket.pause();
  const closed = once(slow.socket, 'close');
  const contents = 'x'.repeat(MiB);
  for (let index = 0; index < 64; index++) sendToSlow({ type: 'bounded-response', index, contents });
  healthy.send({ type: 'local-bridge-ping', id: 'healthy-buffer' });
  await healthy.wait(frame => frame.type === 'local-bridge-pong' && frame.id === 'healthy-buffer');
  slow.socket._socket.resume();
  assert.equal((await closed)[0], 1008);
  assert.ok(slow.frames.filter(frame => frame.type === 'bounded-response').length < 64);
  assert.equal(healthy.socket.readyState, WebSocket.OPEN);
  assert.equal(service.ready, true);
  assert.deepEqual(errors, []);
});

test('one encoded 20 MB attachment-sized response remains valid, while further large responses are bounded', { timeout: 15000 }, async t => {
  const { service, peer, errors } = await fixture(t);
  let serverSocket;
  service.server.once('connection', socket => { serverSocket = socket; });
  const recipient = await peer();
  const [send] = service.host.clients;
  const attachment = 'x'.repeat(28 * MiB);
  send({ type: 'attachment-sized-response', contents: attachment });
  const response = await recipient.wait(frame => frame.type === 'attachment-sized-response');
  assert.equal(response.contents.length, 28 * MiB);
  assert.equal(recipient.socket.readyState, WebSocket.OPEN);
  await pause(20);
  recipient.socket._socket.pause();
  const closed = once(recipient.socket, 'close');
  // A single legal large frame plus up to 8 MiB of other data is bounded by
  // 40 MiB. TCP may accept initial frames into its own bounded OS buffers;
  // keep producing until the JavaScript send queue encounters backpressure.
  const queuedBytes = [];
  for (let index = 0; index < 8; index++) {
    send({ type: 'large-backlog', index, contents: attachment });
    queuedBytes.push(serverSocket.writableLength);
  }
  assert.ok(Math.max(...queuedBytes) <= 40 * MiB);
  recipient.socket._socket.resume();
  assert.equal((await closed)[0], 1008);
  assert.ok(recipient.frames.filter(frame => frame.type === 'large-backlog').length < 8);
  assert.equal(service.ready, true);
  assert.deepEqual(errors, []);
});

test('a response above the 32 MiB single-frame ceiling is refused without sending it', { timeout: 15000 }, async t => {
  const { service, peer } = await fixture(t);
  const recipient = await peer();
  const [send] = service.host.clients;
  const closed = once(recipient.socket, 'close');
  send({ type: 'oversize-response', contents: 'x'.repeat(33 * MiB) });
  assert.equal((await closed)[0], 1009);
  assert.equal(recipient.frames.some(frame => frame.type === 'oversize-response'), false);
  assert.equal(service.ready, true);
});
