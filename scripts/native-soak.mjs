import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify, parseArgs } from 'node:util';
import { createHash } from 'node:crypto';
import { monitorEventLoopDelay, performance } from 'node:perf_hooks';
import { CodexBackend, discoverExtension } from '../lib/backend.mjs';
import { hasUltraReasoningEffort } from '../lib/model-capabilities.mjs';
import { createCodexWebService } from '../lib/service.mjs';

const { values } = parseArgs({ options: {
  duration: { type: 'string', default: '300' }, 'fault-every': { type: 'string', default: '60' },
  output: { type: 'string', default: 'output/reliability/native-soak-validation.json' },
} });
function integer(name, minimum, maximum) {
  const value = Number(values[name]);
  if (!Number.isInteger(value) || value < minimum || value > maximum) throw new Error(`--${name} must be an integer from ${minimum} to ${maximum}.`);
  return value;
}
const durationSeconds = integer('duration', 1, 86400 * 7);
const faultEverySeconds = integer('fault-every', 1, 86400 * 7);
const output = path.resolve(values.output);
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
const run = promisify(execFile);
const allowedRequests = new Set(['initialize', 'config/read', 'model/list']);
const stats = { spawnedProcesses: 0, closedProcesses: 0, peakLiveProcesses: 0, overlappingProcesses: 0,
  samples: 0, healthChecks: 0, recoveries: 0, diagnostics: 0, initializeRequests: 0,
  configReads: 0, modelLists: 0, initializedNotifications: 0, forbiddenRequests: 0,
  closedWithPendingRequests: 0, peakNativeWorkingSetBytes: 0 };
const livePids = new Set();
const instances = new Set();
const processHistory = [];
const samples = [];
const recoveries = [];
const errors = [];
const onUnhandled = error => errors.push(error?.stack ?? String(error));
process.on('unhandledRejection', onUnhandled);
const lag = monitorEventLoopDelay({ resolution: 20 });
lag.enable();
const temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'codex-native-soak-'));
const codexHome = path.join(temporary, 'codex-home');
const project = path.join(temporary, 'project');
const runtimeDirectory = path.join(temporary, 'runtime');
const originalCodexHome = process.env.CODEX_HOME;
const configFile = path.join(codexHome, 'config.toml');
const config = 'model = "gpt-6.1-sol"\nmodel_provider = "openai"\nmodel_reasoning_effort = "ultra"\napproval_policy = "never"\nsandbox_mode = "read-only"\n';
const configHash = createHash('sha256').update(config).digest('hex');
const childEnvironment = {};
for (const key of ['SystemRoot', 'WINDIR', 'COMSPEC', 'PATHEXT', 'PATH', 'OS', 'PROCESSOR_ARCHITECTURE', 'NUMBER_OF_PROCESSORS']) {
  if (process.env[key] !== undefined) childEnvironment[key] = process.env[key];
}
Object.assign(childEnvironment, { CODEX_HOME: codexHome, HOME: path.join(temporary, 'user'),
  USERPROFILE: path.join(temporary, 'user'), APPDATA: path.join(temporary, 'appdata'),
  LOCALAPPDATA: path.join(temporary, 'localappdata'), TEMP: path.join(temporary, 'temp'), TMP: path.join(temporary, 'temp') });
let service;
let extension;
let failure;
let finalResources;
let lastModelCount = 0;
let catalogAdvertisesUltra = false;
let testStarted;
let elapsedSeconds = 0;
let nextMemoryCheck = 0;
let nativeMemory;
let lastProgress = 0;

class MonitoredBackend extends CodexBackend {
  constructor(options) { super(options); instances.add(this); }
  async startProcess() {
    if (livePids.size) stats.overlappingProcesses++;
    const initialize = super.startProcess();
    const child = this.child;
    let history;
    child.once('spawn', () => {
      livePids.add(child.pid);
      stats.spawnedProcesses++;
      stats.peakLiveProcesses = Math.max(stats.peakLiveProcesses, livePids.size);
      history = { pid: child.pid, startedAt: Date.now(), cwdIsIsolated: this.cwd === project };
      processHistory.push(history);
      if (processHistory.length > 1000) processHistory.shift();
    });
    child.once('close', () => {
      if (livePids.delete(child.pid)) stats.closedProcesses++;
      if (this.pending.size) stats.closedWithPendingRequests++;
      instances.delete(this);
      if (history) history.closedAt = Date.now();
    });
    return initialize;
  }
  sendRequest(method, params) {
    if (!allowedRequests.has(method)) { stats.forbiddenRequests++; throw new Error(`Forbidden native soak method: ${method}`); }
    if (method === 'initialize') stats.initializeRequests++;
    if (method === 'config/read') stats.configReads++;
    if (method === 'model/list') stats.modelLists++;
    return super.sendRequest(method, params);
  }
  writeMessage(message, callback) {
    if (message.method === 'initialized') stats.initializedNotifications++;
    else if (message.method && !allowedRequests.has(message.method)) { stats.forbiddenRequests++; throw new Error(`Forbidden native soak message: ${message.method}`); }
    return super.writeMessage(message, callback);
  }
}

async function bounded(promise, label, timeoutMs = 20000) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`Timed out: ${label}`)), timeoutMs); timer.unref(); })]);
  } finally { clearTimeout(timer); }
}
async function ready(label) {
  const deadline = performance.now() + 20000;
  while (!service.ready) {
    if (service.stopping || service.backend.state === 'failed') throw new Error(`Native backend failed: ${label}`);
    if (performance.now() >= deadline) throw new Error(`Timed out: ${label}`);
    await pause(10);
  }
}

async function readNativeMemory(pid) {
  if (!livePids.has(pid)) return null;
  try {
    if (process.platform === 'win32') {
      const { stdout } = await run('tasklist.exe', ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'],
        { env: childEnvironment, windowsHide: true, timeout: 5000, maxBuffer: 65536 });
      for (const line of stdout.split(/\r?\n/)) {
        const fields = [...line.matchAll(/"((?:[^"]|"")*)"(?:,|$)/g)].map(match => match[1].replaceAll('""', '"'));
        if (fields.length !== 5 || Number(fields[1]) !== pid) continue;
        // tasklist reports integer KiB with locale-dependent grouping. Its
        // CSV output does not expose a thread count.
        if (!/^[\d\s,.]+K(?:B)?$/i.test(fields[4].trim())) return null;
        const digits = fields[4].replace(/\D/g, '');
        const workingSetBytes = Number(digits) * 1024;
        return digits && Number.isSafeInteger(workingSetBytes) && livePids.has(pid)
          ? { workingSetBytes, threads: null } : null;
      }
      return null;
    }
    if (process.platform === 'linux') {
      const status = await fs.readFile(`/proc/${pid}/status`, 'utf8');
      const workingSet = /^VmRSS:\s+(\d+)/mu.exec(status);
      const threads = /^Threads:\s+(\d+)/mu.exec(status);
      return { workingSetBytes: workingSet ? Number(workingSet[1]) * 1024 : null,
        threads: threads ? Number(threads[1]) : null };
    }
  } catch { return null; }
  return null;
}

try {
  await Promise.all([...new Set([codexHome, project, childEnvironment.HOME, childEnvironment.APPDATA,
    childEnvironment.LOCALAPPDATA, childEnvironment.TEMP])].map(directory => fs.mkdir(directory, { recursive: true })));
  await fs.writeFile(configFile, config);
  extension = await discoverExtension();
  // The original RPC preflight also resolves CODEX_HOME in this Node process.
  // This change is confined to the test process and restored during cleanup.
  process.env.CODEX_HOME = codexHome;
  service = await createCodexWebService({ port: 0, listenHost: '127.0.0.1', extension,
    runtimeDirectory, workspaceRoot: project, projectDirectory: project,
    accessKey: 'native-soak-isolated-access-key-32-bytes',
    settingsSource: { definition: () => ({ hostStorage: { kind: 'global-state' } }),
      readAll: async () => ({ values: {}, configuredValues: {} }) },
    backendOptions: { env: childEnvironment, retryDelays: [100, 250, 500, 1000], startupTimeoutMs: 15000, stableAfterMs: 1000 },
    createBackend: options => new MonitoredBackend(options),
    logger: { error() { stats.diagnostics++; } } });
  const { origin } = await service.start();
  await ready('initial startup');
  testStarted = performance.now();
  const deadline = testStarted + durationSeconds * 1000;
  let nextFault = testStarted + faultEverySeconds * 1000;
  while (performance.now() < deadline) {
    const [configuration, catalog] = await bounded(Promise.all([
      service.backend.request('config/read', { cwd: project, includeLayers: false }),
      service.backend.request('model/list', { includeHidden: false }),
    ]), 'read-only configuration and model catalog');
    assert.equal(configuration.config.model, 'gpt-6.1-sol');
    assert.equal(configuration.config.model_provider, 'openai');
    assert.equal(configuration.config.model_reasoning_effort, 'ultra');
    assert.equal(configuration.config.approval_policy, 'never');
    assert.equal(configuration.config.sandbox_mode, 'read-only');
    lastModelCount = catalog.data.length;
    catalogAdvertisesUltra = hasUltraReasoningEffort(catalog);
    const response = await bounded(fetch(origin + '/health'), 'native health check');
    stats.healthChecks++;
    assert.equal(response.status, 200);
    assert.equal((await response.json()).ready, true);
    assert.equal(livePids.size, 1);
    stats.samples++;
    const elapsed = (performance.now() - testStarted) / 1000;
    if (elapsed >= nextMemoryCheck) {
      nativeMemory = await readNativeMemory(service.backend.child.pid);
      stats.peakNativeWorkingSetBytes = Math.max(stats.peakNativeWorkingSetBytes, nativeMemory?.workingSetBytes ?? 0);
      samples.push({ elapsedSeconds: Math.round(elapsed * 100) / 100, generation: service.backend.generation,
        liveProcesses: livePids.size, nativeMemory, nodeMemory: process.memoryUsage() });
      if (samples.length > 2000) samples.shift();
      nextMemoryCheck = elapsed + 30;
    }
    if (performance.now() >= nextFault && performance.now() < deadline) {
      const oldChild = service.backend.child;
      const generation = service.backend.generation;
      assert.ok(livePids.has(oldChild.pid));
      const faultStarted = performance.now();
      assert.equal(oldChild.kill(), true);
      await bounded(service.backend.retiring.then(async () => {
        while (livePids.has(oldChild.pid)) await pause(5);
      }), 'owned process exit');
      const recoveringHealth = await bounded(fetch(origin + '/health'), 'recovering health');
      stats.healthChecks++;
      assert.equal(recoveringHealth.status, 503);
      await ready('owned process recovery');
      assert.ok(service.backend.generation > generation);
      assert.notEqual(service.backend.child.pid, oldChild.pid);
      assert.equal(livePids.size, 1);
      stats.recoveries++;
      recoveries.push({ fromGeneration: generation, toGeneration: service.backend.generation,
        oldPid: oldChild.pid, newPid: service.backend.child.pid,
        elapsedMs: Math.round(performance.now() - faultStarted), healthDuringRecovery: 503 });
      if (recoveries.length > 1000) recoveries.shift();
      nextFault = performance.now() + faultEverySeconds * 1000;
    }
    if (elapsed - lastProgress >= 30) {
      console.log(JSON.stringify({ nativeSoakProgress: true, elapsedSeconds: Math.round(elapsed),
        samples: stats.samples, recoveries: stats.recoveries, liveProcesses: livePids.size }));
      lastProgress = elapsed;
    }
    if (errors.length) throw new Error('Unhandled rejection in native soak.');
    await pause(Math.min(1000, Math.max(0, deadline - performance.now())));
  }
  elapsedSeconds = (performance.now() - testStarted) / 1000;
  assert.equal(stats.forbiddenRequests, 0);
  assert.equal(stats.overlappingProcesses, 0);
  assert.equal(stats.peakLiveProcesses, 1);
  assert.equal(await fs.readFile(configFile, 'utf8'), config);
} catch (error) {
  failure = error;
  errors.push(error?.stack ?? String(error));
} finally {
  try { await service?.close(); } catch (error) { failure ??= error; errors.push(error?.stack ?? String(error)); }
  if (testStarted) elapsedSeconds = (performance.now() - testStarted) / 1000;
  finalResources = service?.snapshot();
  if (service) {
    finalResources.remainingNativeProcesses = livePids.size;
    finalResources.remainingNativeInstances = instances.size;
    finalResources.remainingBackendListeners = service.backend.eventNames().reduce((count, event) => count + service.backend.listenerCount(event), 0);
    if (livePids.size || instances.size || finalResources.remainingBackendListeners
      || stats.closedWithPendingRequests || stats.closedProcesses !== stats.spawnedProcesses
      || finalResources.transport.connections || finalResources.transport.heartbeatRunning
      || finalResources.host.clients || finalResources.host.rpcSessions || finalResources.host.filePickers
      || finalResources.host.settingListeners || finalResources.host.settingsPolling
      || finalResources.host.prewarmedThreads || finalResources.host.pendingRpcInitializations
      || finalResources.host.backendListeners) {
      failure ??= new Error('Native soak left owned resources open.');
      errors.push(failure.message);
    }
  }
  if (originalCodexHome === undefined) delete process.env.CODEX_HOME;
  else process.env.CODEX_HOME = originalCodexHome;
  lag.disable();
  process.removeListener('unhandledRejection', onUnhandled);
  assert.equal(path.dirname(temporary), os.tmpdir());
  assert.ok(path.basename(temporary).startsWith('codex-native-soak-'));
  await fs.rm(temporary, { recursive: true, force: true });
}

const report = { passed: !failure && errors.length === 0, kind: 'real-native-service-read-only-soak',
  verifiedAt: new Date().toISOString(), durationRequestedSeconds: durationSeconds,
  elapsedSeconds: Math.round(elapsedSeconds * 100) / 100, faultEverySeconds,
  extensionVersion: extension?.version, nativeExecutable: extension?.executable,
  originalRpcPreflightUsed: true, temporaryConfigurationSha256: configHash,
  ultraConfigurationPreserved: !failure, catalogAdvertisesUltra, modelCount: lastModelCount,
  stats, processHistory, recoveries, samples,
  eventLoopDelayMs: { mean: lag.mean / 1e6, max: lag.max / 1e6, p99: lag.percentile(99) / 1e6 },
  finalResources, errors, isolation: { childEnvironmentKeys: Object.keys(childEnvironment).sort(),
    credentialsCopied: false, threadRequests: 0, turnRequests: 0, modelInferenceRequests: 0,
    productionServiceUsed: false, userConfigurationChanged: false, temporaryDirectoryRemoved: true } };
await fs.mkdir(path.dirname(output), { recursive: true });
await fs.writeFile(output, JSON.stringify(report, null, 2) + '\n');
console.log(JSON.stringify({ passed: report.passed, elapsedSeconds: report.elapsedSeconds,
  spawnedProcesses: stats.spawnedProcesses, recoveries: stats.recoveries,
  peakLiveProcesses: stats.peakLiveProcesses, configReads: stats.configReads, modelLists: stats.modelLists,
  catalogAdvertisesUltra, forbiddenRequests: stats.forbiddenRequests, report: output }));
if (!report.passed) process.exitCode = 1;
