import http from 'node:http';
import https from 'node:https';
import { createSecureContext } from 'node:tls';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { discoverExtension } from './backend.mjs';
import { BackendSupervisor, backendUnavailableError } from './backend-supervisor.mjs';
import { recordCompatibleExtension } from './extension-compat.mjs';
import { ensureNativeExtensionCompatibility } from './extension-audit.mjs';
import { readBrowserBridge } from './browser-assets.mjs';
import { createRpcSession } from './rpc-services.mjs';
import { WorkspaceFiles } from './workspace-files.mjs';
import { BrowserHost } from './host.mjs';
import { createVsCodeSettingsSource } from './vscode-settings.mjs';
import { LanAccess, readAccessKey } from './lan-access.mjs';
import { ProjectWorkspace } from './project-workspace.mjs';
import { ProjectFiles } from './project-files.mjs';
import { ProjectGit } from './project-git.mjs';
import { createHttpHandler } from './http-handler.mjs';
import { createWebSocketBridge } from './websocket-bridge.mjs';
import { isPathInside } from './platform-config.mjs';

const appDirectory = fileURLToPath(new URL('../', import.meta.url));
async function writeState(file, value) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file + '.tmp', JSON.stringify(value) + '\n');
  await fs.rename(file + '.tmp', file);
}

async function initializeExtension(native, { host, extension, workspace, assertCurrent, extensionStateFile }) {
  await workspace.committedDirectory();
  assertCurrent();
  const [catalog, configuration] = await Promise.all([
    native.request('model/list', { includeHidden: false }),
    native.request('config/read', { cwd: host.projectDirectory, includeLayers: false }),
  ]);
  assertCurrent();
  await host.settingsSource.readAll(host.settingsOptions());
  assertCurrent();
  const rpc = await createRpcSession({ extension, sessionId: 'compatibility-preflight',
    send() {}, projectDirectory: host.projectDirectory, workspaceRoot: workspace.root });
  rpc.close();
  assertCurrent();
  host.modelCatalog = catalog;
  await host.syncComposerConfig(configuration.config);
  assertCurrent();
  await recordCompatibleExtension(extension, { stateFile: extensionStateFile });
  extension.compatibility.status = 'verified';
}

// Construction has no network listeners or shared Codex child. A new extension
// is first audited with a disposable isolated child, before user config is used.
// The same lifecycle serves the entrypoint and injected reliability fixtures.
export async function createCodexWebService(options = {}) {
  const directory = path.resolve(options.directory ?? appDirectory);
  const runtimeDirectory = path.resolve(options.runtimeDirectory ?? path.join(directory, '.runtime'));
  const workspaceRoot = path.resolve(options.workspaceRoot ?? process.cwd());
  const port = options.port ?? 3210;
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('CODEX_WEB_PORT 必须是 1 到 65535 的端口号。');
  const httpsOptions = options.https;
  const httpsPort = httpsOptions?.port ?? 3212;
  if (httpsOptions) {
    if (!Number.isInteger(httpsPort) || httpsPort < 0 || httpsPort > 65535) throw new Error('HTTPS 端口必须是 1 到 65535 的端口号。');
    if (httpsPort !== 0 && httpsPort === port) throw new Error('HTTP 与 HTTPS 必须使用不同端口。');
    if (!httpsOptions.key || !httpsOptions.cert) throw new Error('HTTPS 需要服务器私钥和证书。');
    // Validate before construction acquires workspace state or host resources.
    createSecureContext({ key: httpsOptions.key, cert: httpsOptions.cert });
  }
  const listenHost = options.listenHost ?? '0.0.0.0';
  const logger = options.logger ?? console;
  const keepAwake = options.keepAwake;
  const browserBridge = options.browserBridge ?? await readBrowserBridge();
  const key = options.accessKey ?? await readAccessKey(runtimeDirectory);
  let access = new LanAccess({ port, key, ...options.accessOptions, protocol: 'http:' });
  let httpsAccess = httpsOptions ? new LanAccess({ port: httpsPort, key, ...options.accessOptions, protocol: 'https:' }) : null;
  const extensionStateFile = path.join(runtimeDirectory, 'extension-compat.json');
  const extension = options.extension ?? await discoverExtension({ stateFile: extensionStateFile });
  if (typeof options.preflight !== 'function') {
    await ensureNativeExtensionCompatibility(extension, { probe: options.nativeCompatibilityProbe, workspaceRoot });
  }
  const workspaceFiles = options.workspaceFiles ?? new WorkspaceFiles({ workspaceRoot,
    uploadDirectory: path.join(runtimeDirectory, 'uploads') });
  let stopping = false;
  let host;
  let workspace;
  let startPromise;
  let closePromise;
  let cancelListen;
  const isReady = () => !stopping && backend.state === 'ready';
  const backend = new BackendSupervisor({ ...options.backendOptions, executable: extension.executable,
    createBackend: options.createBackend,
    getCwd: () => workspace.committedDirectory(),
    async initialize(native) {
      const assertCurrent = () => {
        if (backend.active !== native || backend.stopping) throw backendUnavailableError();
      };
      await workspace.committedDirectory();
      assertCurrent();
      await (options.preflight ?? initializeExtension)(native, { host, extension, workspace, assertCurrent, extensionStateFile });
      assertCurrent();
    },
  });
  workspace = new ProjectWorkspace({ ...options.workspaceOptions, root: workspaceRoot,
    stateFile: path.join(runtimeDirectory, 'workspace.json'),
    directory: options.projectDirectory ?? (isPathInside(workspaceRoot, directory) ? directory : workspaceRoot),
    backend, getHost: () => host, isReady });
  await workspace.load({ projectDirectory: options.projectDirectory });
  const projectFiles = new ProjectFiles({ workspaceFiles, getProjectDirectory: () => workspace.committedDirectory() });
  const projectGit = new ProjectGit({ workspaceFiles, getProjectDirectory: () => workspace.committedDirectory() });
  const settingsSource = Object.hasOwn(options, 'settingsSource') ? options.settingsSource
    : await createVsCodeSettingsSource({ extension, projectDirectory: workspace.directory });
  const atomStateFile = path.join(runtimeDirectory, 'preferences.json');
  let persistedAtomState = {};
  try { persistedAtomState = JSON.parse(await fs.readFile(atomStateFile, 'utf8')); } catch {}
  if (!persistedAtomState || typeof persistedAtomState !== 'object' || Array.isArray(persistedAtomState)) persistedAtomState = {};
  host = new BrowserHost({ ...options.hostOptions, backend, extension, projectDirectory: workspace.directory, workspaceRoot,
    settingsSource, persistedAtomState, workspaceFiles, readProjectDirectories: () => workspace.recentDirectories(),
    persistPersistedAtomState: state => writeState(atomStateFile, state) });
  const health = () => ({ service: 'codex-webview-local', ready: isReady(), backend: backend.snapshot(),
    ...(keepAwake ? { keepAwake: keepAwake.snapshot() } : {}),
    extensionVersion: extension.version, extensionCompatibility: extension.compatibility?.status,
    extensionUpdateAvailable: extension.compatibility?.updateAvailable, listenHost, lanUrls: access.lanUrls,
    ...(httpsAccess ? { httpsOrigin: `https://127.0.0.1:${httpsAccess.port}`, httpsLanUrls: httpsAccess.lanUrls } : {}) });
  const server = http.createServer(createHttpHandler({ directory, extension, browserBridge, backend,
    host, workspace, workspaceFiles, projectFiles, projectGit, getAccess: () => access,
    httpsConfiguration: httpsOptions, getHttpsAccess: () => httpsAccess, isReady, health, close, logger }));
  const transport = createWebSocketBridge({ server, backend, host, getAccess: () => access,
    isReady, heartbeatMs: options.heartbeatMs, logger });
  const httpsServer = httpsOptions ? https.createServer({ key: httpsOptions.key, cert: httpsOptions.cert,
    minVersion: 'TLSv1.2' }, createHttpHandler({ directory, extension, browserBridge, backend,
    host, workspace, workspaceFiles, projectFiles, projectGit, getAccess: () => httpsAccess,
    httpsConfiguration: httpsOptions, getHttpsAccess: () => httpsAccess, isReady, health, close, logger })) : null;
  const httpsTransport = httpsServer ? createWebSocketBridge({ server: httpsServer, backend, host,
    getAccess: () => httpsAccess, isReady, heartbeatMs: options.heartbeatMs, logger }) : null;
  const httpsConnections = new Set();
  httpsServer?.on('connection', socket => {
    // Pending TLS handshakes are not necessarily closed by closeAllConnections.
    httpsConnections.add(socket);
    socket.once('close', () => httpsConnections.delete(socket));
  });
  const onState = state => host.broadcast({ type: 'local-connection-state', ...state });
  const onDiagnostic = error => logger.error('Codex backend:', error.message);
  backend.on('state', onState);
  backend.on('diagnostic', onDiagnostic);
  for (const [listener, label] of [[server, 'HTTP'], [httpsServer, 'HTTPS']]) {
    listener?.on('error', error => {
      logger.error(`Codex ${label} service:`, error.message);
      if (listener.listening) close().catch(error => logger.error('Codex shutdown:', error.message));
    });
  }

  function close() {
    if (closePromise) return closePromise;
    stopping = true;
    cancelListen?.();
    closePromise = (async () => {
      const closedHttp = new Promise(resolve => server.close(() => resolve()));
      server.closeAllConnections?.();
      const closedTransport = transport.close();
      const closedHttps = httpsServer ? new Promise(resolve => httpsServer.close(() => resolve())) : Promise.resolve();
      httpsServer?.closeAllConnections?.();
      const closedHttpsTransport = httpsTransport?.close();
      const closedHttpsConnections = Promise.all([...httpsConnections].map(socket => new Promise(resolve => {
        socket.once('close', resolve);
        socket.destroy();
      })));
      const closedKeepAwake = keepAwake?.close();
      let failure;
      try { await backend.close(); } catch (error) { failure = error; }
      await workspace.pending.catch(() => {});
      try { await host.close(); } catch (error) { failure ??= error; }
      try {
        await Promise.all([closedHttp, closedTransport, closedHttps, closedHttpsTransport, closedHttpsConnections, closedKeepAwake]);
      } finally {
        backend.off('state', onState);
        backend.off('diagnostic', onDiagnostic);
      }
      if (failure) throw failure;
    })();
    return closePromise;
  }

  function listen(listener, requestedPort) {
    return new Promise((resolve, reject) => {
      const cleanup = () => { listener.off('error', failed); listener.off('listening', listening); cancelListen = undefined; };
      const failed = error => { cleanup(); reject(error); };
      const listening = () => { cleanup(); resolve(); };
      cancelListen = () => failed(new Error('Codex 网页服务已停止。'));
      listener.once('error', failed);
      listener.once('listening', listening);
      try { listener.listen(requestedPort, listenHost); } catch (error) { failed(error); }
    });
  }

  function start() {
    if (stopping) return Promise.reject(new Error('Codex 网页服务已停止。'));
    if (startPromise) return startPromise;
    startPromise = (async () => {
      try {
        await listen(server, port);
        if (stopping) throw new Error('Codex 网页服务已停止。');
        const address = server.address();
        access = new LanAccess({ port: address.port, key, ...options.accessOptions, protocol: 'http:' });
        if (httpsServer) {
          await listen(httpsServer, httpsPort);
          if (stopping) throw new Error('Codex 网页服务已停止。');
          httpsAccess = new LanAccess({ port: httpsServer.address().port, key, ...options.accessOptions, protocol: 'https:' });
        }
        await (options.persistRuntimeState ?? writeState)(path.join(runtimeDirectory, 'server.json'), { pid: process.pid, port: address.port,
          ...(httpsAccess ? { httpsPort: httpsAccess.port } : {}) });
        if (stopping) throw new Error('Codex 网页服务已停止。');
        await keepAwake?.start();
        if (stopping) throw new Error('Codex 网页服务已停止。');
        transport.start();
        httpsTransport?.start();
        backend.start().catch(() => {});
        return { origin: `http://127.0.0.1:${address.port}`, address, lanUrls: access.lanUrls,
          ...(httpsAccess ? { httpsOrigin: `https://127.0.0.1:${httpsAccess.port}`, httpsLanUrls: httpsAccess.lanUrls } : {}) };
      } catch (error) { await close(); throw error; }
    })();
    return startPromise;
  }

  return { server, httpsServer, backend, host, workspace, transport, httpsTransport, extension, browserBridge,
    get access() { return access; }, get ready() { return isReady(); },
    get httpsAccess() { return httpsAccess; },
    get stopping() { return stopping; }, start, close, health,
    snapshot: () => ({ ready: isReady(), stopping, backend: backend.snapshot(), transport: transport.snapshot(), host: host.snapshot(),
      ...(httpsTransport ? { httpsTransport: httpsTransport.snapshot(), httpsConnections: httpsConnections.size } : {}) }),
  };
}
