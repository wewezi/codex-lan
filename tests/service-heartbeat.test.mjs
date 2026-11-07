import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import WebSocket from 'ws';
import { createCodexWebService } from '../lib/service.mjs';

const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(check, label) {
  const deadline = Date.now() + 5000;
  while (!check()) { assert.ok(Date.now() < deadline, `Heartbeat condition timed out: ${label}`); await pause(5); }
}

test('real heartbeat evicts a non-pong peer with its RPC and picker while healthy peers survive without task replay', { timeout: 15000 }, async t => {
  const temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'codex-heartbeat-test-'));
  const project = path.join(temporary, 'project');
  await fs.mkdir(project);
  const requests = [];
  const peers = new Set();
  const errors = [];
  let rpcCreated = 0;
  let rpcClosed = 0;
  let rpcSignal;
  class Native extends EventEmitter {
    constructor() { super(); this.initializeResult = {}; }
    async start() { return {}; }
    async request(method, params) {
      requests.push({ method, params });
      if (method === 'turn/start') return { turn: { id: 'fixture-turn', status: 'completed', items: [] } };
      return { healthy: true };
    }
    respond() {}
    writeMessage() {}
    async close() { this.emit('closed'); }
  }
  const service = await createCodexWebService({ port: 0, listenHost: '127.0.0.1', heartbeatMs: 250,
    workspaceRoot: project, projectDirectory: project, runtimeDirectory: path.join(temporary, 'runtime'),
    accessKey: 'heartbeat-fixture-isolated-key-with-32-bytes',
    extension: { version: 'fixture', executable: 'fixture', webviewDirectory: temporary },
    settingsSource: null, preflight: async () => {}, createBackend: () => new Native(),
    logger: { error: (...args) => errors.push(args.join(' ')) },
    hostOptions: { createRpcSession: async ({ hostState, signal }) => {
      rpcCreated++;
      rpcSignal = signal;
      hostState.subscribeSetting('heartbeat-owned-lease', () => {});
      return { receive() {}, close() { rpcClosed++; } };
    } } });
  t.after(async () => {
    for (const peer of peers) peer.socket.terminate();
    await service.close();
    assert.equal(path.dirname(temporary), os.tmpdir());
    assert.ok(path.basename(temporary).startsWith('codex-heartbeat-test-'));
    await fs.rm(temporary, { recursive: true, force: true });
  });
  const { origin } = await service.start();
  await until(() => service.ready, 'native initialization');
  async function connect(autoPong) {
    const socket = new WebSocket(origin.replace('http:', 'ws:') + '/bridge', { origin, autoPong });
    const peer = { socket, frames: [], pings: 0,
      send: frame => socket.send(JSON.stringify(frame)),
      async frame(predicate) {
        await until(() => peer.frames.some(predicate), 'matching application frame');
        return peer.frames.find(predicate);
      } };
    peers.add(peer);
    socket.on('message', bytes => peer.frames.push(JSON.parse(bytes.toString())));
    socket.on('ping', () => { peer.pings++; });
    await once(socket, 'open');
    await peer.frame(frame => frame.type === 'local-connection-state' && frame.state === 'ready');
    return peer;
  }
  const unresponsive = await connect(false);
  const closedUnresponsive = once(unresponsive.socket, 'close');
  const healthy = await connect(true);
  unresponsive.send({ type: 'vscode-capn-rpc-connect', sessionId: 'heartbeat-owned-rpc' });
  await until(() => rpcCreated === 1 && service.host.rpcSessions.size === 1, 'owned RPC initialization');
  assert.equal(service.host.snapshot().settingListeners, 1);
  const [unresponsiveSend] = service.host.clients;
  const pendingPicker = service.host.pickFiles({}, unresponsiveSend);
  await unresponsive.frame(frame => frame.type === 'local-attachment-picker');
  assert.equal(service.host.filePickers.size, 1);
  unresponsive.send({ type: 'mcp-request', request: { id: 'heartbeat-turn-once', method: 'turn/start', params: { threadId: 'fixture-thread' } } });
  await unresponsive.frame(frame => frame.type === 'mcp-response' && frame.message?.id === 'heartbeat-turn-once');
  assert.equal(requests.filter(request => request.method === 'turn/start').length, 1);

  const [closeCode] = await closedUnresponsive;
  assert.equal(closeCode, 1006);
  assert.ok(unresponsive.pings >= 1);
  assert.deepEqual(await pendingPicker, []);
  await until(() => rpcClosed === 1 && service.host.clients.size === 1
    && service.host.rpcSessions.size === 0 && service.host.filePickers.size === 0, 'dead peer disposal');
  assert.equal(rpcSignal.aborted, true);
  assert.equal(service.host.snapshot().settingListeners, 0);
  assert.equal(service.host.snapshot().pickerTimers, 0);
  assert.equal(service.host.snapshot().rpcInitializationTimers, 0);
  await until(() => healthy.pings >= 5, 'healthy peer receives repeated protocol pings');
  assert.equal(healthy.socket.readyState, WebSocket.OPEN);
  assert.equal(service.transport.snapshot().connections, 1);
  assert.equal(service.transport.snapshot().closed, 1);
  assert.equal(service.transport.snapshot().pendingMessages, 0);
  healthy.send({ type: 'mcp-request', request: { id: 'healthy-after-eviction', method: 'account/read', params: {} } });
  const response = await healthy.frame(frame => frame.type === 'mcp-response' && frame.message?.id === 'healthy-after-eviction');
  assert.deepEqual(response.message.result, { healthy: true });
  assert.equal((await fetch(origin + '/health')).status, 200);

  const replacement = await connect(true);
  replacement.send({ type: 'local-bridge-ping', id: 'reconnected-control' });
  await replacement.frame(frame => frame.type === 'local-bridge-pong' && frame.id === 'reconnected-control');
  assert.equal(requests.filter(request => request.method === 'turn/start').length, 1);
  assert.equal(service.backend.generation, 1);
  assert.equal(service.ready, true);
  assert.deepEqual(errors, []);
});
