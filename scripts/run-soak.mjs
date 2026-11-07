import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { parseArgs } from 'node:util';
import { createHash } from 'node:crypto';
import { monitorEventLoopDelay, performance } from 'node:perf_hooks';
import WebSocket from 'ws';
import { discoverExtension } from '../lib/backend.mjs';
import { createCodexWebService } from '../lib/service.mjs';
import { createSoakBackendFactory, createSoakSettingsSource, loadSoakRpcLibrary, createSoakRpcClient } from './soak-fixture.mjs';

const { values } = parseArgs({ options: {
  duration: { type: 'string', default: '300' }, clients: { type: 'string', default: '6' },
  pause: { type: 'string', default: '40' }, 'fail-every': { type: 'string', default: '20' },
  output: { type: 'string', default: 'output/reliability/soak-validation.json' },
} });
function integer(name, minimum, maximum) {
  const number = Number(values[name]);
  if (!Number.isInteger(number) || number < minimum || number > maximum) {
    throw new Error(`--${name} must be an integer from ${minimum} to ${maximum}.`);
  }
  return number;
}
const durationSeconds = integer('duration', 1, 86400 * 7);
const concurrency = integer('clients', 1, 50);
const pauseMs = integer('pause', 0, 10000);
const faultEvery = integer('fail-every', 1, 100000);
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(check, label, timeoutMs = 5000) {
  const deadline = performance.now() + timeoutMs;
  while (!check()) {
    if (performance.now() >= deadline) throw new Error(`Timed out: ${label}`);
    await pause(5);
  }
}

const stats = { batches: 0, openedClients: 0, closedClients: 0, httpChecks: 0,
  framesReceived: 0, createdBackends: 0, closedBackends: 0, liveBackends: 0,
  peakBackends: 0, backendRequests: 0, sentTurns: 0, receivedTurns: 0,
  recoveries: 0, staleTasksRejected: 0, rpcCycles: 0, canceledPickers: 0,
  rpcMethodCycles: 0, rpcCancellationCycles: 0, rpcSettingsReads: 0, rpcFilePickerCalls: 0,
  rpcSubscriptions: 0, rpcSettingNotifications: 0, rpcWireSent: 0, rpcWireReceived: 0,
  projectSwitches: 0, settingNotifications: 0, diagnostics: 0 };
const errors = [];
const onUnhandled = error => errors.push(error?.stack ?? String(error));
process.on('unhandledRejection', onUnhandled);
process.on('uncaughtException', onUnhandled);
const samples = [];
const maxSamples = 512;
let samplesCollected = 0;
const lag = monitorEventLoopDelay({ resolution: 20 });
lag.enable();
const temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'codex-service-soak-'));
const originalCodexHome = process.env.CODEX_HOME;
process.env.CODEX_HOME = path.join(temporary, 'codex-home');
let service;
let origin;
let failure;
let finalResources;
let baselineHeap;
let finalHeap;
let lastProgress = 0;
const startedAt = new Date().toISOString();
const started = performance.now();
const peers = new Set();
const rpcClients = new Set();

async function rpcCall(value, label) {
  let timer;
  try {
    return await Promise.race([Promise.resolve(value), new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`Timed out: RPC ${label}`)), 5000);
    })]);
  } finally { clearTimeout(timer); }
}

async function openPeer() {
  const socket = new WebSocket(origin.replace('http:', 'ws:') + '/bridge', { origin });
  const frames = [];
  const waiters = new Set();
  const rpcReceivers = new Map();
  const peer = {
    socket,
    send(message) { socket.send(JSON.stringify(message)); },
    registerRpc(sessionId, receive, onClose) {
      if (rpcReceivers.has(sessionId)) throw new Error('Duplicate soak RPC client');
      rpcReceivers.set(sessionId, { receive, onClose });
      return () => rpcReceivers.delete(sessionId);
    },
    wait(predicate, label, timeoutMs = 5000) {
      const index = frames.findIndex(predicate);
      if (index >= 0) return Promise.resolve(frames.splice(index, 1)[0]);
      return new Promise((resolve, reject) => {
        const waiter = { predicate, resolve, reject };
        waiter.timer = setTimeout(() => { waiters.delete(waiter); reject(new Error(`Timed out: ${label}`)); }, timeoutMs);
        waiters.add(waiter);
      });
    },
    async request(method, params = {}, id = `soak-${stats.batches}-${Math.random()}`) {
      const prewarm = method === 'thread-prewarm-start';
      peer.send({ type: prewarm ? method : 'mcp-request', request: { id, method: prewarm ? 'thread/start' : method, params } });
      const frame = await peer.wait(frame => frame.type === 'mcp-response' && frame.message?.id === id, method);
      if (frame.message.error) throw new Error(frame.message.error.message);
      return frame.message.result;
    },
    async close({ terminate = false } = {}) {
      if (socket.readyState === WebSocket.CLOSED) return;
      const closed = new Promise(resolve => socket.once('close', resolve));
      if (terminate) socket.terminate();
      else socket.close();
      let timer;
      try {
        await Promise.race([closed, new Promise((_, reject) => {
          timer = setTimeout(() => { socket.terminate(); reject(new Error('Client close timeout')); }, 5000);
        })]);
      } finally { clearTimeout(timer); }
    },
  };
  peers.add(peer);
  socket.on('message', bytes => {
    const frame = JSON.parse(bytes.toString());
    stats.framesReceived++;
    if (frame.type === 'vscode-capn-rpc-message' && rpcReceivers.has(frame.sessionId)) {
      rpcReceivers.get(frame.sessionId).receive(frame.message);
      return;
    }
    if (frame.type === 'local-attachment-picker') {
      stats.canceledPickers++;
      peer.send({ type: 'local-attachment-picker-result', requestId: frame.requestId, files: [] });
    }
    for (const waiter of waiters) {
      if (!waiter.predicate(frame)) continue;
      clearTimeout(waiter.timer);
      waiters.delete(waiter);
      waiter.resolve(frame);
      return;
    }
    frames.push(frame);
    if (frames.length > 128) frames.shift();
  });
  socket.on('close', () => {
    peers.delete(peer);
    stats.closedClients++;
    for (const receiver of rpcReceivers.values()) receiver.onClose();
    rpcReceivers.clear();
    for (const waiter of waiters) { clearTimeout(waiter.timer); waiter.reject(new Error('Socket closed while awaiting response')); }
    waiters.clear();
  });
  socket.on('error', () => {});
  await once(socket, 'open', { signal: AbortSignal.timeout(5000) });
  stats.openedClients++;
  await peer.wait(frame => frame.type === 'local-connection-state' && frame.state === 'ready', 'initial ready');
  return peer;
}

function assertReleased() {
  assert.equal(service.host.clients.size, 0, 'Host retained a disconnected client');
  assert.equal(service.host.rpcSessions.size, 0, 'Host retained a disconnected RPC session');
  assert.equal(service.host.filePickers.size, 0, 'Host retained a file picker');
  assert.equal(service.host.settingListeners.size, 0, 'Host retained a settings subscription');
  assert.equal(service.host.prewarmedThreads.size, 0, 'Host retained a completed prewarm');
  assert.equal(service.host.pendingPrewarmStarts, 0, 'Host retained an unfinished prewarm');
  assert.ok(!service.host.settingsPoll, 'Settings polling survived the final client');
  assert.equal(peers.size, 0, 'A test client remained connected');
  assert.equal(rpcClients.size, 0, 'A test RPC client remained active');
  const host = service.host.snapshot();
  for (const key of ['queuedThreadStarted', 'pendingRpcInitializations', 'closingRpcSessions', 'rpcInitializationTimers', 'pickerTimers']) {
    assert.equal(host[key], 0, `Host retained ${key}`);
  }
  const transport = service.transport.snapshot();
  assert.equal(transport.connections, 0, 'Service retained a disconnected transport');
  assert.equal(transport.pendingMessages, 0, 'Service retained an unfinished message');
}

async function awaitRelease() {
  await until(() => {
    const host = service.host.snapshot();
    return !host.clients && !host.rpcSessions && !host.pendingRpcInitializations && !host.closingRpcSessions
      && !service.transport.snapshot().pendingMessages;
  }, 'client and RPC cleanup');
  assertReleased();
}

try {
  const projectA = path.join(temporary, 'a');
  const projectB = path.join(temporary, 'b');
  await Promise.all([fs.mkdir(projectA), fs.mkdir(projectB), fs.mkdir(process.env.CODEX_HOME)]);
  const extension = await discoverExtension({ stateFile: null });
  const rpcLibrary = await loadSoakRpcLibrary(extension);
  const source = createSoakSettingsSource();
  service = await createCodexWebService({
    runtimeDirectory: path.join(temporary, '.runtime'), workspaceRoot: temporary,
    projectDirectory: projectA, port: 0, listenHost: '127.0.0.1',
    extension, settingsSource: source, accessKey: 'isolated-soak-key-0123456789-abcdef',
    createBackend: createSoakBackendFactory(stats, process.env.CODEX_HOME),
    backendOptions: { retryDelays: [10, 20], stableAfterMs: 1, startupTimeoutMs: 5000 },
    preflight: async () => {}, logger: { log() {}, warn() {}, error() { stats.diagnostics++; } },
  });
  await service.start();
  origin = `http://127.0.0.1:${service.server.address().port}`;
  await until(() => service.ready, 'service initialization');
  const firstBridge = await fetch(origin + '/bridge.js').then(response => response.text());
  const bridgeHash = createHash('sha256').update(firstBridge).digest('hex');
  let selectedProject = projectA;
  while (performance.now() - started < durationSeconds * 1000 || stats.batches < 20) {
    const health = await fetch(origin + '/health');
    assert.equal(health.status, 200);
    assert.equal((await health.json()).ready, true);
    stats.httpChecks++;
    const clients = await Promise.all(Array.from({ length: concurrency }, openPeer));
    const unsubscribe = service.host.subscribeSetting('followUpQueueMode', () => stats.settingNotifications++);
    source.tick++;
    await service.host.refreshSettings();
    await Promise.all(clients.map(async (peer, index) => {
      await peer.request('initialize');
      const { thread } = await peer.request('thread-prewarm-start', { cwd: selectedProject });
      assert.equal(thread.cwd, selectedProject);
      const updateKey = `draft-${index}`;
      peer.send({ type: 'persisted-atom-update', key: 'composer-prompt-drafts-v1',
        recordUpdate: { maxEntries: concurrency, entries: { [updateKey]: { value: { text: `batch ${stats.batches}` } } } } });
      await peer.wait(frame => frame.type === 'persisted-atom-updated' && frame.value?.[updateKey]?.text === `batch ${stats.batches}`, 'draft persistence');
      stats.sentTurns++;
      await peer.request('turn/start', { threadId: thread.id, input: [] });
    }));
    // Exercise the original extension RPC runtime without sending model work.
    const rpcPeer = clients[0];
    const sessionId = `soak-rpc-${stats.batches}`;
    rpcPeer.send({ type: 'vscode-capn-rpc-connect', sessionId });
    await until(() => service.host.rpcSessions.has(sessionId), 'RPC registration');
    const initialization = service.host.rpcSessions.get(sessionId).promise;
    if (stats.batches % 2) {
      await rpcPeer.close();
      await initialization;
      stats.rpcCancellationCycles++;
    } else {
      await initialization;
      const rpc = createSoakRpcClient(rpcLibrary, rpcPeer, sessionId, stats);
      rpcClients.add(rpc);
      try {
        const settings = await rpcCall(rpc.services.settings.readAll(), 'settings.readAll');
        assert.equal(settings.values.followUpQueueMode, source.tick % 2 ? 'steer' : 'queue');
        stats.rpcSettingsReads++;
        assert.deepEqual(await rpcCall(rpc.services.fileAttachments.pickFiles({ allowMultiple: true }), 'fileAttachments.pickFiles'), []);
        stats.rpcFilePickerCalls++;
        const notifications = [];
        const subscription = await rpcCall(rpc.services.settings.subscribe('followUpQueueMode', value => {
          notifications.push(value);
          stats.rpcSettingNotifications++;
        }), 'settings.subscribe');
        await until(() => notifications.length >= 1, 'initial RPC settings notification');
        source.tick++;
        await service.host.refreshSettings();
        await until(() => notifications.length >= 2, 'RPC settings change notification');
        assert.equal(notifications.at(-1).effective, source.tick % 2 ? 'steer' : 'queue');
        await rpcCall(subscription.unsubscribe(), 'settings.unsubscribe');
        subscription[Symbol.dispose]?.();
        assert.equal(service.host.snapshot().settingListeners, 1, 'Remote RPC subscription retained its lease');
        stats.rpcSubscriptions++;
        stats.rpcMethodCycles++;
      } finally {
        rpc.close();
        rpcClients.delete(rpc);
      }
      await until(() => !service.host.rpcSessions.has(sessionId), 'RPC disposal');
    }
    stats.rpcCycles++;
    unsubscribe();
    await Promise.all(clients.map(peer => peer.close()));
    await awaitRelease();
    stats.batches++;
    if (stats.batches % faultEvery === 0) {
      selectedProject = selectedProject === projectA ? projectB : projectA;
      const selected = await fetch(origin + '/api/workspace', {
        method: 'POST', headers: { origin, 'content-type': 'application/json' },
        body: JSON.stringify({ directory: selectedProject }),
      });
      assert.equal(selected.status, 200);
      assert.equal((await selected.json()).directory, selectedProject);
      stats.projectSwitches++;
      const stale = await openPeer();
      const previousGeneration = service.backend.generation;
      service.backend.active.crash();
      await until(() => service.ready && service.backend.generation > previousGeneration, 'backend recovery');
      assert.equal(service.backend.active.cwd, selectedProject, 'Recovered in a stale project');
      const turnsBeforeStaleRequest = stats.receivedTurns;
      stale.send({ type: 'mcp-request', request: { id: 'stale-turn', method: 'turn/start', params: {} } });
      await pause(15);
      assert.equal(stats.receivedTurns, turnsBeforeStaleRequest, 'A stale transport sent work to the new backend');
      stats.staleTasksRejected++;
      await stale.close();
      await awaitRelease();
      stats.recoveries++;
      const bridge = await fetch(origin + '/bridge.js').then(response => response.text());
      assert.equal(createHash('sha256').update(bridge).digest('hex'), bridgeHash, 'Mixed browser versions during recovery');
    }
    assert.equal(stats.receivedTurns, stats.sentTurns, 'A task was lost or replayed');
    assert.equal(stats.peakBackends, 1, 'Multiple backend writers overlapped');
    assert.deepEqual(errors, [], 'Unhandled asynchronous errors');
    const elapsedMs = performance.now() - started;
    if (elapsedMs - lastProgress >= 10000 || stats.batches === 20) {
      globalThis.gc?.();
      const memory = process.memoryUsage();
      if (stats.batches >= 20 && baselineHeap === undefined) baselineHeap = memory.heapUsed;
      samples.push({ elapsedSeconds: Math.round(elapsedMs / 1000), batches: stats.batches,
        heapUsed: memory.heapUsed, rss: memory.rss, host: service.host.snapshot(),
        transport: service.transport.snapshot() });
      samplesCollected++;
      if (samples.length > maxSamples) samples.shift();
      console.log(JSON.stringify({ elapsedSeconds: Math.round(elapsedMs / 1000),
        batches: stats.batches, connections: stats.openedClients, recoveries: stats.recoveries,
        retainedHeapMiB: Math.round(memory.heapUsed / 1024 / 1024 * 10) / 10 }));
      lastProgress = elapsedMs;
    }
    await pause(pauseMs);
  }
  assert.ok(stats.recoveries > 0, 'No recovery was exercised; decrease --fail-every');
  globalThis.gc?.();
  finalHeap = process.memoryUsage().heapUsed;
  if (globalThis.gc) assert.ok(finalHeap - baselineHeap <= 32 * 1024 * 1024, 'Retained heap grew by more than 32 MiB');
} catch (error) {
  failure = error;
} finally {
  for (const rpc of rpcClients) {
    try { rpc.close(); } catch (error) { failure ??= error; }
  }
  rpcClients.clear();
  try {
    const clientCleanup = await Promise.allSettled([...peers].map(peer => peer.close({ terminate: true })));
    for (const result of clientCleanup) if (result.status === 'rejected') failure ??= result.reason;
    await service?.close();
    if (service) {
      assertReleased();
      assert.equal(stats.liveBackends, 0, 'Service shutdown retained a backend');
      assert.equal(service.server.listening, false, 'Service shutdown retained its listener');
      finalResources = { host: service.host.snapshot(), transport: service.transport.snapshot(), liveBackends: stats.liveBackends,
        driver: { peers: peers.size, rpcClients: rpcClients.size } };
      assert.equal(finalResources.host.backendListeners, 0, 'Shutdown retained backend listeners');
      assert.equal(finalResources.host.closed, true, 'Host did not finish closing');
      assert.equal(finalResources.transport.heartbeatRunning, false, 'Shutdown retained its heartbeat');
    }
  } catch (error) { failure ??= error; }
  if (originalCodexHome === undefined) delete process.env.CODEX_HOME;
  else process.env.CODEX_HOME = originalCodexHome;
  const relative = path.relative(path.resolve(os.tmpdir()), path.resolve(temporary));
  if (relative.startsWith('..') || path.isAbsolute(relative)) throw new Error('Temporary cleanup path escaped the expected root');
  await fs.rm(temporary, { recursive: true, force: true });
  lag.disable();
  process.off('unhandledRejection', onUnhandled);
  process.off('uncaughtException', onUnhandled);
}
const report = { startedAt, finishedAt: new Date().toISOString(),
  elapsedSeconds: Math.round((performance.now() - started) / 1000),
  passed: !failure && !errors.length, mode: 'real HTTP/WebSocket and installed RPC method calls; controlled backend',
  rpcMethods: ['settings.readAll', 'fileAttachments.pickFiles', 'settings.subscribe', 'settings.unsubscribe'],
  durationSeconds, concurrency, gcAvailable: typeof globalThis.gc === 'function',
  heapGrowthBudgetBytes: 32 * 1024 * 1024,
  retainedHeap: { baselineBytes: baselineHeap, finalBytes: finalHeap,
    growthBytes: finalHeap === undefined || baselineHeap === undefined ? null : finalHeap - baselineHeap },
  eventLoopP99Ms: Math.round(lag.percentile(99) / 1e6 * 10) / 10,
  stats, samples, sampleRetention: { maximum: maxSamples, collected: samplesCollected, retained: samples.length }, finalResources, errors,
  failure: failure?.stack ?? null,
  isolation: { temporaryWorkspaceRemoved: true, productionServiceUsed: false,
    realModelRequests: 0, userConfigurationChanged: false } };
await fs.mkdir(path.dirname(path.resolve(values.output)), { recursive: true });
await fs.writeFile(values.output, JSON.stringify(report, null, 2));
console.log(JSON.stringify({ passed: report.passed, elapsedSeconds: report.elapsedSeconds, stats, report: values.output }));
if (!report.passed) process.exitCode = 1;
