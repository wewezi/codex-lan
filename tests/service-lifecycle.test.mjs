import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import WebSocket from 'ws';
import { createCodexWebService } from '../lib/service.mjs';

const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
function gate() { let release; const promise = new Promise(resolve => { release = resolve; }); return { promise, release }; }
async function until(check) {
  const deadline = Date.now() + 5000;
  while (!check()) {
    assert.ok(Date.now() < deadline, 'The service did not reach its expected state.');
    await pause(5);
  }
}

class NativeFixture extends EventEmitter {
  constructor(options) { super(); this.cwd = options.cwd; this.calls = []; this.initializeResult = { userAgent: 'service-fixture' }; this.closeCalls = 0; }
  async start() { return this.initializeResult; }
  async request(method, params) {
    this.calls.push({ method, params });
    if (method === 'config/read') return { config: { model: 'fixture-model', model_reasoning_effort: 'high', model_provider: 'openai' } };
    if (method === 'thread/list') return { data: [] };
    return { fixture: true };
  }
  respond() {}
  writeMessage() {}
  async close() { this.closeCalls++; this.emit('closed'); }
}

async function fixture(t, options = {}) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'codex-service-test-'));
  const root = path.join(directory, 'projects');
  const first = path.join(root, 'first');
  const second = path.join(root, 'second');
  const runtimeDirectory = path.join(directory, 'runtime');
  const webviewDirectory = path.join(directory, 'webview');
  await Promise.all([fs.mkdir(first, { recursive: true }), fs.mkdir(second, { recursive: true }),
    fs.mkdir(path.join(webviewDirectory, 'assets'), { recursive: true })]);
  await fs.writeFile(path.join(webviewDirectory, 'index.html'), '<html><head><title>ChatGPT</title></head><body>fixture</body></html>');
  await fs.writeFile(path.join(webviewDirectory, 'assets', 'fixture.js'), 'fixture asset');
  const children = [];
  const errors = [];
  const service = await createCodexWebService({ port: 0, listenHost: '127.0.0.1', workspaceRoot: root,
    projectDirectory: first, runtimeDirectory, accessKey: 'fixture-key-that-is-at-least-32-bytes',
    extension: { version: 'fixture', executable: 'fixture-codex', webviewDirectory, compatibility: { status: 'fixture' } },
    settingsSource: null, preflight: async () => {},
    createBackend(nativeOptions) { const child = new NativeFixture(nativeOptions); children.push(child); return child; },
    backendOptions: { retryDelays: [5], startupTimeoutMs: 1000 },
    logger: { error: (...args) => errors.push(args.join(' ')) }, ...options });
  t.after(async () => {
    await service.close();
    assert.equal(path.dirname(directory), os.tmpdir());
    await fs.rm(directory, { recursive: true, force: true });
  });
  return { service, children, errors, directory, root, first, second, runtimeDirectory, webviewDirectory };
}

async function start(service) {
  const address = await service.start();
  await until(() => service.ready);
  return address.origin;
}
async function connect(t, origin) {
  const socket = new WebSocket(origin.replace('http:', 'ws:') + '/bridge', { origin });
  const frames = [];
  socket.on('message', bytes => frames.push(JSON.parse(bytes.toString())));
  t.after(() => socket.terminate());
  await once(socket, 'open');
  return { socket, frames, async frame(predicate) { await until(() => frames.some(predicate)); return frames.find(predicate); } };
}
const post = (origin, route, body) => fetch(origin + route, { method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

function powerFixture() {
  const calls = [];
  let active = false;
  return { calls,
    start() { calls.push('start'); active = true; },
    close() { calls.push('close'); active = false; },
    snapshot: () => ({ supported: true, active }),
  };
}

test('the service owns its sleep inhibitor and publishes its actual state through health', async t => {
  const keepAwake = powerFixture();
  const { service } = await fixture(t, { keepAwake });
  assert.deepEqual(keepAwake.calls, []);
  assert.equal(service.health().keepAwake.active, false);
  const starting = service.start();
  assert.equal(service.start(), starting);
  const { origin } = await starting;
  assert.deepEqual(keepAwake.calls, ['start']);
  const health = await fetch(origin + '/health').then(response => response.json());
  assert.deepEqual(health.keepAwake, { supported: true, active: true });
  const closing = service.close();
  assert.equal(service.close(), closing);
  await closing;
  assert.deepEqual(keepAwake.calls, ['start', 'close']);
  assert.equal(service.health().keepAwake.active, false);
});

test('a startup failure releases the sleep inhibitor without acquiring a request', async t => {
  const keepAwake = powerFixture();
  const { service } = await fixture(t, { keepAwake,
    persistRuntimeState: async () => { throw new Error('power fixture persistence failure'); } });
  await assert.rejects(service.start(), /power fixture persistence failure/);
  assert.deepEqual(keepAwake.calls, ['close']);
});

test('shutdown during sleep inhibitor startup cannot start the backend or transport later', async t => {
  const pending = gate();
  const keepAwake = powerFixture();
  keepAwake.start = async () => { keepAwake.calls.push('start'); await pending.promise; };
  const { service, children } = await fixture(t, { keepAwake });
  const starting = service.start();
  const rejected = assert.rejects(starting, /停止/);
  await until(() => keepAwake.calls.includes('start'));
  await service.close();
  pending.release();
  await rejected;
  assert.deepEqual(keepAwake.calls, ['start', 'close']);
  assert.equal(children.length, 0);
  assert.equal(service.server.listening, false);
  assert.equal(service.transport.snapshot().heartbeatRunning, false);
});

test('construction is idle and start/close are idempotent with all host and transport resources released', async t => {
  const { service, children } = await fixture(t);
  assert.equal(service.server.listening, false);
  assert.equal(children.length, 0);
  assert.equal(service.transport.snapshot().heartbeatRunning, false);
  const starting = service.start();
  assert.equal(service.start(), starting);
  const { origin } = await starting;
  await until(() => service.ready);
  await connect(t, origin);
  await until(() => service.host.clients.size === 1);
  const closing = service.close();
  assert.equal(service.close(), closing);
  await closing;
  assert.equal(service.server.listening, false);
  assert.equal(service.backend.state, 'stopped');
  assert.equal(service.host.clients.size, 0);
  assert.equal(service.backend.listenerCount('notification'), 0);
  assert.deepEqual(service.transport.snapshot(), { connections: 0, accepted: 1, closed: 1, pendingMessages: 0, heartbeatRunning: false });
  await assert.rejects(service.start(), /停止/);
});

test('the configured workspace root reaches every browser RPC session', async t => {
  let rpcOptions;
  const { service, root, first } = await fixture(t, { hostOptions: {
    async createRpcSession(options) { rpcOptions = options; return { receive() {}, close() {} }; },
  } });
  const origin = await start(service);
  const client = await connect(t, origin);
  client.socket.send(JSON.stringify({ type: 'vscode-capn-rpc-connect', sessionId: 'workspace-root' }));
  await until(() => Boolean(rpcOptions));
  assert.equal(service.host.workspaceRoot, root);
  assert.equal(rpcOptions.workspaceRoot, root);
  assert.equal(rpcOptions.projectDirectory, first);
});

test('close before listen and close immediately after starting cannot create a child or leave a listener', async t => {
  const idle = await fixture(t);
  await idle.service.close();
  await assert.rejects(idle.service.start(), /停止/);
  assert.equal(idle.children.length, 0);
  const pending = await fixture(t);
  const starting = pending.service.start();
  const rejected = assert.rejects(starting, /停止/);
  await pending.service.close();
  await rejected;
  await pause(20);
  assert.equal(pending.children.length, 0);
  assert.equal(pending.service.server.listening, false);
});

test('a slow startup state write cannot restart the transport or child after close', async t => {
  const committing = gate();
  let entered = false;
  const { service, children } = await fixture(t, { persistRuntimeState: async () => { entered = true; await committing.promise; } });
  const starting = service.start();
  const rejected = assert.rejects(starting, /停止/);
  await until(() => entered);
  await service.close();
  committing.release();
  await rejected;
  assert.equal(service.server.listening, false);
  assert.equal(service.transport.snapshot().heartbeatRunning, false);
  assert.equal(children.length, 0);
});

test('failed startup state persistence and a busy port close all factory resources and reject start', async t => {
  const failed = await fixture(t, { persistRuntimeState: async () => { throw new Error('fixture state failure'); } });
  await assert.rejects(failed.service.start(), /fixture state failure/);
  assert.equal(failed.service.server.listening, false);
  assert.equal(failed.children.length, 0);
  const occupied = await fixture(t);
  const origin = await start(occupied.service);
  const conflict = await fixture(t, { port: new URL(origin).port * 1 });
  await assert.rejects(conflict.service.start(), error => error.code === 'EADDRINUSE');
  assert.equal(conflict.service.server.listening, false);
  assert.equal(conflict.children.length, 0);
  assert.equal(conflict.service.backend.listenerCount('notification'), 0);
});

test('HTTP routing retains origin checks, immutable bridge snapshots, HEAD behavior, and bounded JSON input', async t => {
  const fixtureData = await fixture(t, { browserBridge: { source: 'globalThis.fixtureBundle = true;', files: ['fixture'], fingerprint: 'fixture' } });
  const { service } = fixtureData;
  const origin = await start(service);
  const health = await fetch(origin + '/health');
  assert.equal(health.status, 200);
  assert.equal((await health.json()).ready, true);
  const html = await fetch(origin + '/?initialRoute=%2Flocal%2Ffixture').then(response => response.text());
  assert.ok(html.indexOf('<script src="/bridge.js"></script>') < html.indexOf('</head>'));
  assert.ok(html.includes('content="/local/fixture"'));
  assert.ok(html.includes('name="codex-web-route"'));
  assert.ok(!html.includes('name="initial-route"'));
  const bridge = await fetch(origin + '/bridge.js');
  assert.equal(bridge.headers.get('cache-control'), 'no-store');
  assert.equal(await bridge.text(), 'globalThis.fixtureBundle = true;');
  const head = await fetch(origin + '/bridge.js', { method: 'HEAD' });
  assert.equal(head.status, 200);
  assert.equal(await head.text(), '');
  assert.equal((await fetch(origin + '/assets/fixture.js')).headers.get('cache-control'), 'public, max-age=31536000, immutable');
  const denied = await fetch(origin + '/api/workspace', { method: 'POST', headers: { Origin: 'http://foreign.invalid', 'Content-Type': 'application/json' }, body: JSON.stringify({ directory: fixtureData.second }) });
  assert.equal(denied.status, 403);
  for (const body of [null, [], 42, 'path', {}]) assert.equal((await post(origin, '/api/workspace', body)).status, 400);
  assert.equal((await post(origin, '/api/workspace', { directory: 'x'.repeat(5000) })).status, 400);
  assert.equal((await fetch(origin + '/api/unknown')).status, 404);
  assert.equal(service.host.projectDirectory, fixtureData.first);
});

test('WebSocket messages reach the current backend while invalid envelope closes only its own connection', async t => {
  const { service, children, errors } = await fixture(t);
  const origin = await start(service);
  const client = await connect(t, origin);
  client.socket.send(JSON.stringify({ type: 'mcp-request', request: { id: 'service-rpc', method: 'account/read', params: {} } }));
  const response = await client.frame(frame => frame.type === 'mcp-response' && frame.message.id === 'service-rpc');
  assert.deepEqual(response.message.result, { fixture: true });
  assert.equal(children[0].calls.filter(call => call.method === 'account/read').length, 1);
  const closed = once(client.socket, 'close');
  client.socket.send('null');
  assert.equal((await closed)[0], 1003);
  await until(() => service.transport.snapshot().connections === 0);
  assert.equal(service.ready, true);
  assert.equal(service.host.clients.size, 0);
  assert.deepEqual(errors, []);
});

test('project persistence failure restores the host and committed cwd, then permits a later selection', async t => {
  let broken = true;
  const { service, first, second, runtimeDirectory } = await fixture(t, { workspaceOptions: { persist: async (file, directory) => {
    if (broken) throw new Error('fixture workspace failure');
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, JSON.stringify({ directory }));
  } } });
  const origin = await start(service);
  const failed = await post(origin, '/api/workspace', { directory: second });
  assert.equal(failed.status, 400);
  assert.match((await failed.json()).error, /fixture workspace failure/);
  assert.equal(service.host.projectDirectory, first);
  assert.equal(await service.workspace.committedDirectory(), first);
  broken = false;
  assert.equal((await post(origin, '/api/workspace', { directory: second })).status, 200);
  assert.equal(service.host.projectDirectory, second);
  assert.equal(await service.workspace.committedDirectory(), second);
  assert.equal(JSON.parse(await fs.readFile(path.join(runtimeDirectory, 'workspace.json'), 'utf8')).directory, second);
});

test('native replacement waits for an in-progress directory commit and starts in B after A moves', async t => {
  const committing = gate();
  let entered = false;
  const { service, children, first, second, root } = await fixture(t, { workspaceOptions: { persist: async (file, directory) => {
    entered = true;
    await committing.promise;
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, JSON.stringify({ directory }));
  } } });
  const origin = await start(service);
  const switching = post(origin, '/api/workspace', { directory: second });
  await until(() => entered);
  children[0].emit('closed');
  await pause(25);
  assert.equal(children.length, 1);
  assert.equal(service.backend.state, 'recovering');
  await fs.rename(first, path.join(root, 'first-moved'));
  committing.release();
  assert.equal((await switching).status, 200);
  await until(() => service.ready && children.length === 2);
  assert.equal(children[1].cwd, second);
  assert.equal(service.host.projectDirectory, second);
  assert.equal(await service.workspace.committedDirectory(), second);
});

test('closing a service cancels pending RPC and file selection work and closes a late RPC result', async t => {
  const rpcGate = gate();
  let rpcClosing = 0;
  let initialized = false;
  const { service } = await fixture(t, { hostOptions: { createRpcSession: async () => {
    initialized = true;
    await rpcGate.promise;
    return { receive() {}, close() { rpcClosing++; } };
  } } });
  const origin = await start(service);
  const client = await connect(t, origin);
  client.socket.send(JSON.stringify({ type: 'vscode-capn-rpc-connect', sessionId: 'pending-service-rpc' }));
  await until(() => initialized);
  const [send] = service.host.clients;
  const picker = service.host.pickFiles({}, send);
  await client.frame(frame => frame.type === 'local-attachment-picker');
  await service.close();
  assert.deepEqual(await picker, []);
  await until(() => service.transport.snapshot().pendingMessages === 0);
  assert.equal(service.host.filePickers.size, 0);
  assert.equal(service.host.rpcSessions.size, 0);
  assert.equal(service.host.settingListeners.size, 0);
  rpcGate.release();
  await until(() => rpcClosing === 1);
  assert.equal(service.host.snapshot().pendingRpcInitializations, 0);
});

test('HTTP health reports 503 during initialization and requests are rejected until the same backend is ready', async t => {
  const initialization = gate();
  const { service, children } = await fixture(t, { preflight: async () => initialization.promise });
  const { origin } = await service.start();
  await until(() => children.length === 1);
  const health = await fetch(origin + '/health');
  assert.equal(health.status, 503);
  assert.equal((await health.json()).ready, false);
  assert.equal((await fetch(origin + '/api/threads')).status, 503);
  const client = await connect(t, origin);
  client.socket.send(JSON.stringify({ type: 'mcp-request', request: { id: 'pending-task', method: 'turn/start', params: {} } }));
  const response = await client.frame(frame => frame.type === 'mcp-response' && frame.message.id === 'pending-task');
  assert.equal(response.message.error.code, -32002);
  assert.equal(children[0].calls.length, 0);
  initialization.release();
  await until(() => service.ready);
  assert.equal((await fetch(origin + '/health')).status, 200);
  assert.equal((await fetch(origin + '/api/threads')).status, 200);
  assert.equal(children.length, 1);
  assert.equal(children[0].calls.some(call => call.method === 'turn/start'), false);
});

test('the shutdown endpoint completes its accepted response before disposing its own service', async t => {
  const { service, children } = await fixture(t);
  const origin = await start(service);
  const client = await connect(t, origin);
  const closedSocket = once(client.socket, 'close');
  const response = await post(origin, '/api/shutdown', {});
  assert.equal(response.status, 202);
  assert.deepEqual(await response.json(), { stopping: true });
  await closedSocket;
  await service.close();
  assert.equal(service.server.listening, false);
  assert.equal(children[0].closeCalls, 1);
  assert.equal(service.host.clients.size, 0);
  assert.equal(service.transport.snapshot().heartbeatRunning, false);
});

test('project file HTTP endpoints browse and preview the selected project while rejecting sibling and parent paths', async t => {
  const { service, first, second } = await fixture(t);
  await fs.mkdir(path.join(first, 'src'));
  await fs.writeFile(path.join(first, 'src', 'main.ts'), 'export const answer = 42;\n');
  await fs.writeFile(path.join(second, 'private.ts'), 'sibling project');
  const origin = await start(service);
  const listingResponse = await fetch(origin + '/api/project/files');
  assert.equal(listingResponse.status, 200);
  const listing = await listingResponse.json();
  assert.equal(listing.root, await fs.realpath(first));
  assert.equal(listing.path, listing.root);
  assert.equal(listing.parent, null);
  assert.deepEqual(listing.entries.map(entry => ({ name: entry.name, type: entry.type })), [{ name: 'src', type: 'directory' }]);
  const nested = await fetch(origin + '/api/project/files?path=' + encodeURIComponent('src')).then(response => response.json());
  assert.equal(nested.entries[0].relativePath, 'src/main.ts');
  const searched = await fetch(origin + '/api/project/search?q=MAIN.TS').then(response => response.json());
  assert.deepEqual(searched.entries.map(entry => entry.relativePath), ['src/main.ts']);
  const previewResponse = await fetch(origin + '/api/project/preview?path=' + encodeURIComponent('src/main.ts'));
  assert.equal(previewResponse.status, 200);
  const preview = await previewResponse.json();
  assert.equal(preview.relativePath, 'src/main.ts');
  assert.equal(preview.text, 'export const answer = 42;\n');
  assert.equal(preview.truncated, false);
  for (const route of ['/api/project/files?path=..', '/api/project/preview?path=' + encodeURIComponent('../second/private.ts')]) {
    const response = await fetch(origin + route);
    assert.equal(response.status, 400);
    assert.match((await response.json()).error, /当前工作区/);
  }
  assert.equal((await fetch(origin + '/api/project/preview?path=missing.ts')).status, 404);
  assert.equal((await fetch(origin + '/api/project/search?q=' + 'x'.repeat(301))).status, 400);
  assert.equal((await post(origin, '/api/workspace', { directory: second })).status, 200);
  const afterSwitch = await fetch(origin + '/api/project/files').then(response => response.json());
  assert.equal(afterSwitch.root, await fs.realpath(second));
  assert.deepEqual(afterSwitch.entries.map(entry => entry.name), ['private.ts']);
  assert.equal((await fetch(origin + '/api/project/preview?path=' + encodeURIComponent(path.join(first, 'src', 'main.ts')))).status, 400);
});

test('workspace HTTP state returns persisted recent projects in selection order without duplicates', async t => {
  const { service, first, second, runtimeDirectory } = await fixture(t);
  const origin = await start(service);
  const read = () => fetch(origin + '/api/workspace').then(response => response.json());
  const initial = await read();
  assert.equal(initial.directory, first);
  assert.deepEqual(initial.recent, [{ directory: first, name: 'first' }]);
  assert.equal((await post(origin, '/api/workspace', { directory: second })).status, 200);
  const switched = await read();
  assert.equal(switched.directory, second);
  assert.deepEqual(switched.recent.map(project => project.directory), [second, first]);
  assert.equal((await post(origin, '/api/workspace', { directory: first })).status, 200);
  const revisited = await read();
  assert.deepEqual(revisited.recent, [{ directory: first, name: 'first' }, { directory: second, name: 'second' }]);
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(runtimeDirectory, 'workspace.json'), 'utf8')), {
    directory: first, recent: [first, second],
  });
});
