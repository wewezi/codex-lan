import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { BrowserHost } from '../lib/host.mjs';

const tick = () => new Promise(resolve => setImmediate(resolve));
function deferred() {
  let resolve;
  const promise = new Promise(accept => { resolve = accept; });
  return { promise, resolve };
}
async function until(check) {
  for (let i = 0; i < 100; i++) {
    if (check()) return;
    await new Promise(resolve => setTimeout(resolve, 2));
  }
  assert.fail('Host lifecycle did not settle.');
}
function fixture(t, options = {}) {
  const backend = new EventEmitter();
  backend.calls = [];
  backend.initializeResult = {};
  backend.request = async (method, params) => { backend.calls.push({ method, params }); return {}; };
  backend.respond = () => {};
  backend.writeMessage = () => {};
  const host = new BrowserHost({ backend, extension: {}, projectDirectory: 'D:\\Code\\fixture', ...options });
  t.after(() => host.close());
  const frames = [];
  const send = frame => frames.push(frame);
  host.attach(send);
  return { host, backend, frames, send };
}
const connect = (host, send, id = 'rpc') => host.handle({ type: 'vscode-capn-rpc-connect', sessionId: id }, send);
const rpcMessage = (host, send, id = 'rpc') => host.handle({ type: 'vscode-capn-rpc-message', sessionId: id, message: 'payload' }, send);
const disconnect = (host, send, id = 'rpc') => host.handle({ type: 'vscode-capn-rpc-disconnect', sessionId: id }, send);

test('disconnect during RPC initialization cancels queued messages and closes the late session once', async t => {
  const initialized = deferred();
  const received = [];
  let closed = 0;
  const { host, send } = fixture(t, { createRpcSession: () => initialized.promise });
  const connecting = connect(host, send);
  await tick();
  const receiving = rpcMessage(host, send);
  await disconnect(host, send);
  await Promise.all([connecting, receiving]);
  assert.equal(host.rpcSessions.size, 0);
  assert.equal(host.snapshot().rpcInitializationTimers, 0);
  initialized.resolve({ receive: frame => received.push(frame), close() { closed++; } });
  await until(() => closed === 1 && host.snapshot().pendingRpcInitializations === 0);
  assert.deepEqual(received, []);
});

test('a detached RPC factory cannot send, subscribe, or write host state when it completes late', async t => {
  const initialized = deferred();
  let callbacks;
  let closeCalls = 0;
  const { host, send, frames } = fixture(t, { createRpcSession: options => { callbacks = options; return initialized.promise; } });
  const connecting = connect(host, send);
  await tick();
  host.detach(send);
  await connecting;
  callbacks.send({ type: 'unexpected-old-frame' });
  callbacks.hostState.subscribeSetting('theme', () => {});
  await callbacks.hostState.writeApplicationState('old', 'must not persist');
  assert.deepEqual(frames, []);
  assert.equal(host.settingListeners.size, 0);
  assert.equal(host.readApplicationState('old'), undefined);
  initialized.resolve({ receive() {}, close() { closeCalls++; } });
  await until(() => closeCalls === 1);
  assert.equal(host.rpcSessions.size, 0);
});

test('failed RPC initialization releases its ID for another browser', async t => {
  let attempts = 0;
  const { host, send } = fixture(t, { createRpcSession: async () => {
    if (++attempts === 1) throw new Error('fixture initialization failed');
    return { receive() {}, close() {} };
  } });
  await assert.rejects(connect(host, send), /initialization failed/);
  assert.equal(host.rpcSessions.size, 0);
  const otherFrames = [];
  const otherSend = frame => otherFrames.push(frame);
  host.attach(otherSend);
  await connect(host, otherSend);
  assert.equal(attempts, 2);
  assert.deepEqual(otherFrames, []);
});

test('same-ID replacement isolates pending messages from both the old factory and its successor', async t => {
  const first = deferred();
  let calls = 0;
  let oldClosed = 0;
  const received = [];
  const { host, send } = fixture(t, { createRpcSession: () => ++calls === 1 ? first.promise
    : { receive: frame => received.push(frame), close() {} } });
  const previousConnect = connect(host, send);
  await tick();
  const previousMessage = rpcMessage(host, send);
  await connect(host, send);
  await Promise.all([previousConnect, previousMessage]);
  first.resolve({ receive() { throw new Error('Old session received a message'); }, close() { oldClosed++; } });
  await until(() => oldClosed === 1);
  assert.deepEqual(received, []);
  await rpcMessage(host, send);
  assert.deepEqual(received, ['payload']);
});

test('RPC timeout releases its timer and a late session cannot reclaim a reused ID', async t => {
  const delayed = deferred();
  let calls = 0;
  let oldClosed = 0;
  const received = [];
  const { host, send } = fixture(t, { rpcInitializationTimeoutMs: 10,
    createRpcSession: () => ++calls === 1 ? delayed.promise : { receive: frame => received.push(frame), close() {} } });
  let timedOut = false;
  const rejection = assert.rejects(connect(host, send), /初始化已超时/).then(() => { timedOut = true; });
  await until(() => timedOut);
  await rejection;
  assert.equal(host.rpcSessions.size, 0);
  assert.equal(host.snapshot().rpcInitializationTimers, 0);
  await connect(host, send);
  delayed.resolve({ receive() { throw new Error('Timed-out session received a message'); }, close() { oldClosed++; } });
  await until(() => oldClosed === 1);
  await rpcMessage(host, send);
  assert.deepEqual(received, ['payload']);
});

test('detach during attachment validation settles cancellation and never restores the stale selection', async t => {
  const validation = deferred();
  const { host, send, frames } = fixture(t, { workspaceFiles: { validatePickedFiles: () => validation.promise } });
  const picking = host.pickFiles({}, send);
  const requestId = frames[0].requestId;
  const answer = host.handle({ type: 'local-attachment-picker-result', requestId, files: [] }, send);
  host.detach(send);
  assert.deepEqual(await picking, []);
  validation.resolve([{ fsPath: 'D:\\uploads\\stale.txt' }]);
  await answer;
  assert.equal(host.filePickers.size, 0);
  assert.equal(host.snapshot().pickerTimers, 0);
});

test('a picker send failure removes the pending request and timeout immediately', async t => {
  const { host } = fixture(t, { workspaceFiles: {} });
  const failingSend = () => { throw new Error('fixture transport closed'); };
  host.attach(failingSend);
  await assert.rejects(host.pickFiles({}, failingSend), /transport closed/);
  assert.equal(host.filePickers.size, 0);
  assert.equal(host.snapshot().pickerTimers, 0);
});

test('backend replacement releases old prewarm reservations and ignores their late results', async t => {
  const previous = deferred();
  const current = deferred();
  const { host, backend, send, frames } = fixture(t, { prewarmTtlMs: 10 });
  let starts = 0;
  backend.request = (method, params) => {
    backend.calls.push({ method, params });
    return method === 'thread/start' ? (++starts === 1 ? previous.promise : current.promise) : Promise.resolve({});
  };
  const first = host.handle({ type: 'thread-prewarm-start', request: { id: 1, params: {} } }, send);
  assert.equal(host.pendingPrewarmStarts, 1);
  backend.emit('closed');
  assert.equal(host.pendingPrewarmStarts, 0);
  const second = host.handle({ type: 'thread-prewarm-start', request: { id: 2, params: {} } }, send);
  backend.emit('notification', { method: 'thread/started', params: { thread: { id: 'current-prewarm' } } });
  previous.resolve({ thread: { id: 'old-prewarm' } });
  await first;
  assert.equal(host.pendingPrewarmStarts, 1);
  assert.equal(host.prewarmedThreads.has('old-prewarm'), false);
  assert.deepEqual(frames, []);
  current.resolve({ thread: { id: 'current-prewarm' } });
  await second;
  assert.equal(host.pendingPrewarmStarts, 0);
  assert.equal(host.queuedThreadStarted.length, 0);
  assert.equal(frames.length, 1);
  assert.equal(frames[0].message.id, 2);
  await until(() => host.prewarmedThreads.size === 0);
  assert.deepEqual(backend.calls.filter(call => call.method === 'thread/delete'), [
    { method: 'thread/delete', params: { threadId: 'current-prewarm' } },
  ]);
});

test('host close releases listeners, timers and pickers, cancels pending RPC, and waits for state writes', async t => {
  const initialized = deferred();
  const persisted = deferred();
  const settingsRead = deferred();
  let rpcClosed = 0;
  const seen = [];
  const { host, backend, send } = fixture(t, {
    workspaceFiles: {}, prewarmTtlMs: 10,
    settingsSource: { readAll: () => settingsRead.promise },
    createRpcSession: () => initialized.promise,
    persistPersistedAtomState: () => persisted.promise,
  });
  const connecting = connect(host, send);
  await tick();
  const picking = host.pickFiles({}, send);
  host.subscribeSetting('theme', value => seen.push(value));
  const refreshing = host.refreshSettings();
  host.trackPrewarmedThread({ id: 'hidden' });
  const writing = host.writeApplicationState('saved', 1);
  await tick();
  let settled = false;
  const closing = host.close().then(() => { settled = true; });
  await connecting;
  assert.deepEqual(await picking, []);
  assert.equal(settled, false);
  assert.equal(host.snapshot().backendListeners, 0);
  assert.equal(host.snapshot().settingsPolling, false);
  assert.equal(host.snapshot().prewarmedThreads, 0);
  assert.equal(host.snapshot().rpcInitializationTimers, 0);
  settingsRead.resolve({ values: { theme: 'dark' }, configuredValues: { theme: 'dark' } });
  await refreshing;
  assert.deepEqual(seen, []);
  persisted.resolve();
  await Promise.all([writing, closing]);
  initialized.resolve({ receive() {}, close() { rpcClosed++; } });
  await until(() => rpcClosed === 1 && host.snapshot().pendingRpcInitializations === 0);
  assert.equal(host.readApplicationState('saved'), 1);
  assert.equal(host.snapshot().closingRpcSessions, 0);
  assert.equal(host.snapshot().clients, 0);
  assert.equal(backend.listenerCount('notification'), 0);
  assert.deepEqual(backend.calls, []);
  host.attach(send);
  await host.handle({ type: 'mcp-request', request: { id: 3, method: 'turn/start', params: {} } }, send);
  assert.equal(host.snapshot().clients, 0);
  assert.deepEqual(backend.calls, []);
});

test('repeated RPC subscriptions and detach return maps, settings cache and timers to baseline', async t => {
  let sessionsClosed = 0;
  const { host, send } = fixture(t, { settingsSource: {
    async readAll() { return { values: { theme: 'dark' }, configuredValues: { theme: 'dark' } }; },
  }, createRpcSession: async ({ hostState }) => {
    const unsubscribe = hostState.subscribeSetting('theme', () => {});
    return { receive() {}, close() { unsubscribe(); sessionsClosed++; } };
  } });
  host.detach(send);
  for (let i = 0; i < 30; i++) {
    const owner = () => {};
    host.attach(owner);
    await connect(host, owner, `session-${i}`);
    await host.refreshSettings();
    host.detach(owner);
    await until(() => host.snapshot().closingRpcSessions === 0);
    assert.equal(host.snapshot().clients, 0);
    assert.equal(host.snapshot().rpcSessions, 0);
    assert.equal(host.snapshot().pendingRpcInitializations, 0);
    assert.equal(host.snapshot().settingListeners, 0);
    assert.equal(host.snapshot().settingsPolling, false);
    assert.equal(host.lastSettingsValues.size, 0);
    assert.equal(host.snapshot().backendListeners, 3);
  }
  assert.equal(sessionsClosed, 30);
});

test('factories ignoring cancellation stay visible but bounded across repeated detach and timeout', async t => {
  const factories = [deferred(), deferred()];
  const signals = [];
  let calls = 0;
  let disposed = 0;
  const { host, send } = fixture(t, { maxPendingRpcInitializations: 2, rpcInitializationTimeoutMs: 10,
    rpcShutdownWaitMs: 15, createRpcSession: ({ signal }) => {
      signals.push(signal);
      return factories[calls++].promise;
    } });
  host.detach(send);
  for (let i = 0; i < 12; i++) {
    const notices = [];
    const owner = frame => notices.push(frame);
    host.attach(owner);
    const result = connect(host, owner, `stalled-${i}`).then(() => null, error => error);
    await tick();
    if (i === 1) {
      const error = await result;
      assert.match(error.message, /初始化已超时/);
    } else {
      if (i > 1) assert.equal(notices[0]?.type, 'local-feature-unavailable');
      host.detach(owner);
      assert.equal(await result, null);
    }
    host.detach(owner);
    assert.ok(host.snapshot().pendingRpcInitializations <= 2);
    assert.equal(host.snapshot().rpcSessions, 0);
    assert.equal(host.snapshot().rpcInitializationTimers, 0);
  }
  assert.equal(calls, 2);
  assert.equal(host.snapshot().pendingRpcInitializations, 2);
  assert.equal(host.snapshot().cancelledRpcInitializations, 2);
  assert.ok(signals.every(signal => signal.aborted));
  const started = performance.now();
  await host.close();
  assert.ok(performance.now() - started < 500, 'Close waited indefinitely for an uncancellable factory');
  assert.equal(host.snapshot().pendingRpcInitializations, 2, 'Incomplete work must remain visible');
  for (const factory of factories) factory.resolve({ receive() {}, close() { disposed++; } });
  await until(() => disposed === 2 && host.snapshot().pendingRpcInitializations === 0);
  assert.equal(host.snapshot().closingRpcSessions, 0);
});

test('factories observing AbortSignal settle on detach so reconnects can reuse the bounded capacity', async t => {
  let calls = 0;
  const { host, send } = fixture(t, { maxPendingRpcInitializations: 1, createRpcSession: ({ signal }) => {
    calls++;
    return new Promise((_, reject) => signal.addEventListener('abort', () => reject(new Error('fixture cancelled')), { once: true }));
  } });
  host.detach(send);
  for (let i = 0; i < 8; i++) {
    const owner = () => {};
    host.attach(owner);
    const connecting = connect(host, owner);
    await tick();
    host.detach(owner);
    await connecting;
    await until(() => host.snapshot().pendingRpcInitializations === 0);
  }
  assert.equal(calls, 8);
  assert.equal(host.snapshot().rpcInitializationTimers, 0);
});

test('RPC factory failure releases subscriptions acquired before any session was returned', async t => {
  const { host, send } = fixture(t, { createRpcSession: async ({ hostState }) => {
    hostState.subscribeSetting('theme', () => {});
    throw new Error('fixture failed after subscription');
  } });
  await assert.rejects(connect(host, send), /failed after subscription/);
  assert.equal(host.snapshot().settingListeners, 0);
  assert.equal(host.snapshot().rpcSessions, 0);
});

test('disposing an old subscription twice cannot remove a newer subscriber for the same key', async t => {
  const { host } = fixture(t, { settingsSource: {
    async readAll() { return { values: { theme: 'dark' }, configuredValues: { theme: 'dark' } }; },
  } });
  const oldStop = host.subscribeSetting('theme', () => {});
  oldStop();
  const seen = [];
  const currentStop = host.subscribeSetting('theme', value => seen.push(value));
  oldStop();
  await host.refreshSettings();
  assert.deepEqual(seen, [{ effective: 'dark', configured: 'dark' }]);
  assert.equal(host.snapshot().settingListeners, 1);
  currentStop();
  assert.equal(host.snapshot().settingListeners, 0);
  assert.equal(host.lastSettingsValues.size, 0);
});
