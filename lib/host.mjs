import { createBootstrapMessages, toWebviewAppServerFrame } from './bootstrap.mjs';
import { handleWorkerRequest } from './workers.mjs';
import { reconcileComposerConfig } from './composer-config.mjs';
import { HostState } from './host-state.mjs';
import { HostSettings } from './host-settings.mjs';
import { HostSessions } from './host-sessions.mjs';
import { HostPrewarm } from './host-prewarm.mjs';
import { pathKey } from './platform-config.mjs';

const stateMessages = new Set(['persisted-atom-sync-request', 'persisted-atom-update', 'persisted-atom-reset', 'fetch']);

// Coordinates the renderer protocol. Each service owns and releases its state,
// subscriptions, sessions, or prewarm reservations independently.
export class BrowserHost {
  constructor({ backend, extension, projectDirectory, workspaceRoot, settingsSource, workspaceFiles, readProjectDirectories, persistedAtomState = {},
    persistPersistedAtomState, prewarmTtlMs = 10 * 60_000, createRpcSession, rpcInitializationTimeoutMs, pickerTimeoutMs,
    maxPendingRpcInitializations, rpcShutdownWaitMs }) {
    Object.assign(this, { backend, extension, projectDirectory, workspaceRoot, settingsSource, workspaceFiles, readProjectDirectories });
    this.modelCatalog = [];
    this.clients = new Set();
    this.closed = false;
    this.backendEpoch = 0;
    this.state = new HostState({ persistedAtomState, persistPersistedAtomState, broadcast: frame => this.broadcast(frame) });
    this.settings = new HostSettings({ state: this.state, settingsSource, getProjectDirectory: () => this.projectDirectory });
    this.prewarm = new HostPrewarm({ backend, ttlMs: prewarmTtlMs, broadcast: frame => this.broadcast(frame) });
    this.sessions = new HostSessions({ extension, workspaceFiles, workspaceRoot, getProjectDirectory: () => this.projectDirectory,
      isAttached: send => this.clients.has(send), rpcFactory: createRpcSession, rpcInitializationTimeoutMs, pickerTimeoutMs,
      maxPendingRpcInitializations, rpcShutdownWaitMs,
      createHostState: (send, isCurrent, owner, lease) => this.createRpcHostState(send, isCurrent, owner, lease) });
    this.backendHandlers = {
      notification: message => this.handleBackendNotification(message),
      request: message => this.broadcast(toWebviewAppServerFrame(message)),
      closed: () => { this.backendEpoch++; this.prewarm.reset(); },
    };
    for (const [event, handler] of Object.entries(this.backendHandlers)) backend.on(event, handler);
  }
  get filePickers() { return this.sessions.filePickers; }
  get rpcSessions() { return this.sessions.rpcSessions; }
  get globalState() { return this.state.globalState; }
  get persistedAtomState() { return this.state.persistedAtomState; }
  get persistedStateWrite() { return this.state.persistedStateWrite; }
  get settingListeners() { return this.settings.settingListeners; }
  get settingsPoll() { return this.settings.settingsPoll; }
  get settingsRefresh() { return this.settings.settingsRefresh; }
  get lastSettingsValues() { return this.settings.lastSettingsValues; }
  get prewarmedThreads() { return this.prewarm.threads; }
  get prewarmTtlMs() { return this.prewarm.ttlMs; }
  get pendingPrewarmStarts() { return this.prewarm.pendingStarts; }
  get queuedThreadStarted() { return this.prewarm.queuedThreadStarted; }
  attach(send) {
    if (this.closed) return;
    this.clients.add(send);
    this.settings.startPolling();
  }
  detach(send) {
    this.clients.delete(send);
    this.sessions.detach(send);
    if (!this.clients.size) this.settings.stopPolling();
  }
  broadcast(message) { if (!this.closed) for (const send of this.clients) send(message); }
  pickFiles(options, send) { return this.sessions.pickFiles(options, send); }
  stopTrackingPrewarmedThread(threadId) { this.prewarm.stop(threadId); }
  trackPrewarmedThread(thread) { this.prewarm.track(thread); }
  publishPrewarmedThreadStarted(threadId) { this.prewarm.publish(threadId); }
  handleBackendNotification(message) { this.prewarm.notification(message); }
  flushQueuedThreadStarted() { this.prewarm.flush(); }
  updatePersistedState(update) { return this.state.updatePersistedState(update); }
  async syncComposerConfig(config) {
    if (!config) ({ config } = await this.backend.request('config/read', { cwd: this.projectDirectory, includeLayers: false }));
    await this.updatePersistedState(previous => reconcileComposerConfig(previous, config));
  }
  readPersistedAtomSnapshot() { return this.state.readPersistedAtomSnapshot(); }
  readApplicationState(key) { return this.state.readApplicationState(key); }
  writeApplicationState(key, value) { return this.state.writeApplicationState(key, value); }
  readSettings() { return this.state.readSettings(); }
  settingsOptions() { return this.settings.settingsOptions(); }
  readAllSettings() { return this.settings.readAllSettings(); }
  readSetting(key) { return this.settings.readSetting(key); }
  readSettingsForAgent() { return this.settings.readSettingsForAgent(); }
  writeSettingsForAgent(values) { return this.settings.writeSettingsForAgent(values); }
  refreshSettings() { return this.settings.refreshSettings(); }
  writeSetting(key, value) { return this.settings.writeSetting(key, value); }
  subscribeSetting(key, listener) { return this.settings.subscribeSetting(key, listener); }
  readThreadProjectMemberships() { return this.state.readThreadProjectMemberships(); }
  updateThreadProjectMemberships(updates, onlyUnassigned) { return this.state.updateThreadProjectMemberships(updates, onlyUnassigned); }
  createRpcHostState(send, isCurrent, owner, lease) {
    return {
      broadcast: send,
      pickFiles: options => isCurrent() ? this.pickFiles(options, owner) : [],
      openFile: async request => {
        if (!isCurrent()) return { success: false };
        if (!this.workspaceFiles) throw new Error('当前网页未启用文件预览。');
        const preview = await this.workspaceFiles.preview({ ...request, cwd: request?.cwd ?? this.projectDirectory });
        send({ type: 'local-file-preview', ...preview });
        return { success: isCurrent() };
      },
      readBinary: request => {
        if (!this.workspaceFiles) throw new Error('当前网页未启用图片附件读取。');
        return this.workspaceFiles.readBinary(request);
      },
      readApplicationState: key => this.readApplicationState(key),
      readProjectDirectories: () => this.readProjectDirectories?.() ?? [this.projectDirectory],
      writeApplicationState: (key, value) => isCurrent() ? this.writeApplicationState(key, value) : undefined,
      readSettings: () => this.readSettings(),
      readAllSettings: () => this.readAllSettings(),
      readModelCatalog: () => this.modelCatalog,
      readSetting: key => this.readSetting(key),
      readSettingsForAgent: () => this.readSettingsForAgent(),
      writeSettingsForAgent: values => isCurrent() ? this.writeSettingsForAgent(values) : undefined,
      writeSetting: (key, value) => isCurrent() ? this.writeSetting(key, value) : undefined,
      subscribeSetting: (key, listener) => {
        if (!isCurrent()) return () => {};
        const stop = this.subscribeSetting(key, listener);
        lease(stop);
        return stop;
      },
      readMemberships: async () => { await this.persistedStateWrite.catch(() => {}); return this.readThreadProjectMemberships(); },
      updateMemberships: (updates, onlyUnassigned) => isCurrent() ? this.updateThreadProjectMemberships(updates, onlyUnassigned) : [],
    };
  }
  snapshot() {
    return {
      closed: this.closed, clients: this.clients.size, rpcSessions: this.rpcSessions.size, filePickers: this.filePickers.size,
      settingListeners: [...this.settingListeners.values()].reduce((count, listeners) => count + listeners.size, 0),
      settingKeys: this.settingListeners.size, settingsPolling: Boolean(this.settingsPoll),
      prewarmedThreads: this.prewarmedThreads.size, pendingPrewarmStarts: this.pendingPrewarmStarts,
      queuedThreadStarted: this.queuedThreadStarted.length, pendingRpcInitializations: this.sessions.pendingInitializations.size,
      maxPendingRpcInitializations: this.sessions.maxPendingRpcInitializations,
      cancelledRpcInitializations: [...this.sessions.pendingInitializations.values()].filter(entry => entry.cancelled).length,
      closingRpcSessions: this.sessions.closingSessions.size,
      rpcInitializationTimers: [...this.rpcSessions.values()].filter(entry => entry.timer).length,
      pickerTimers: [...this.filePickers.values()].filter(picker => !picker.answered).length,
      backendListeners: Object.entries(this.backendHandlers).filter(([event, handler]) => this.backend.listeners(event).includes(handler)).length,
    };
  }
  close() {
    if (this.closePromise) return this.closePromise;
    this.closed = true;
    for (const [event, handler] of Object.entries(this.backendHandlers)) this.backend.removeListener(event, handler);
    this.settings.close();
    this.prewarm.close();
    this.clients.clear();
    this.closePromise = Promise.all([this.sessions.close(), this.persistedStateWrite]);
    return this.closePromise;
  }
  async handle(message, clientSend) {
    if (this.closed || !this.clients.has(clientSend) || !message || typeof message.type !== 'string' || Array.isArray(message)) return;
    const send = frame => { if (!this.closed && this.clients.has(clientSend)) clientSend(frame); };
    if (process.env.CODEX_WEB_DEBUG === '1') console.log('Host request:', message.type, message.request?.method || '');
    if (stateMessages.has(message.type)) return this.state.handle(message, send);
    if (message.type === 'local-attachment-picker-result') return this.sessions.answerPicker(message, clientSend);
    if (message.type === 'vscode-capn-rpc-connect') return this.sessions.connect(message, clientSend);
    if (message.type === 'vscode-capn-rpc-message') return this.sessions.receive(message, clientSend);
    if (message.type === 'vscode-capn-rpc-disconnect') return this.sessions.disconnect(message, clientSend);
    if (message.type === 'log-message') {
      if (['error', 'warn'].includes(message.level)) {
        const detail = message.tags?.sensitive?.errorMessage;
        console.warn('[webview]', message.message, typeof detail === 'string' ? detail : '');
      }
      return;
    }
    if (message.type === 'open-vscode-command') {
      if (message.command === 'chatgpt.newChat' || message.command === 'chatgpt.newCodexPanel') {
        // A browser has one view; use the plugin's own sidebar new-chat flow.
        send({ type: 'new-chat' });
      }
      return;
    }
    if (message.type === 'show-settings') { send({ type: 'navigate-to-route', path: `/settings/${message.section}`, state: { section: message.section } }); return; }
    if (message.type === 'show-diff' && typeof message.unifiedDiff === 'string' && message.conversationId) {
      send({ type: 'navigate-to-route', path: '/diff', state: { unifiedDiff: message.unifiedDiff, conversationId: message.conversationId, cwd: message.cwd } }); return;
    }
    if (message.type === 'navigate-in-new-editor-tab') { send({ type: 'navigate-to-route', path: message.path }); return; }
    if (message.type === 'worker-request' || message.type === 'worker-request-cancel') {
      const response = await handleWorkerRequest(message);
      if (response) send(response);
      return;
    }
    if (message.type === 'ready' || message.type === 'webview-ready') {
      const fonts = await this.settingsSource?.readChatFontSettings?.(this.settingsOptions()) ?? {};
      for (const frame of createBootstrapMessages(this.backend.initializeResult, {
        ...fonts, persistedAtomState: this.readPersistedAtomSnapshot(),
      })) send(frame);
      if (typeof message.localRoute === 'string' && message.localRoute.startsWith('/') && !message.localRoute.startsWith('//')) {
        send({ type: 'navigate-to-route', path: message.localRoute, replace: true,
          ...(message.localRoute === '/diff' && typeof message.localRouteState?.unifiedDiff === 'string' && (message.localRouteState.conversationId || message.localRouteState.readOnlyProjectDiff === true) ? { state: message.localRouteState } : {}) });
      }
      return;
    }
    if (message.type === 'mcp-request' || message.type === 'thread-prewarm-start') {
      const request = message.request;
      const isPrewarm = message.type === 'thread-prewarm-start';
      if (!request || typeof request !== 'object' || Array.isArray(request) || (!isPrewarm && typeof request.method !== 'string')) return;
      const epoch = this.backendEpoch;
      const reservation = isPrewarm ? this.prewarm.begin() : null;
      try {
        const method = isPrewarm ? 'thread/start' : request.method;
        if (method === 'turn/start') this.publishPrewarmedThreadStarted(request.params?.threadId);
        const params = method === 'config/read' ? { ...request.params, cwd: request.params?.cwd ?? this.projectDirectory } : request.params;
        let result = method === 'initialize' ? this.backend.initializeResult : await this.backend.request(method, params);
        if (this.closed || epoch !== this.backendEpoch) return;
        if (method === 'thread/search' && typeof message.localProjectDirectory === 'string' && Array.isArray(result?.data)) {
          const filter = pathKey(message.localProjectDirectory);
          const matches = result.data.filter(item => pathKey(item.thread?.cwd) === filter);
          const limit = Math.max(1, Math.min(Number(params?.limit) || 50, 100));
          let cursor = result.nextCursor;
          for (let page = 1; page < 20 && matches.length < limit && cursor; page++) {
            const next = await this.backend.request(method, { ...params, cursor, limit: limit - matches.length });
            if (this.closed || epoch !== this.backendEpoch) return;
            matches.push(...(next.data || []).filter(item => pathKey(item.thread?.cwd) === filter));
            if (next.nextCursor === cursor) { cursor = null; break; }
            cursor = next.nextCursor;
          }
          result = { ...result, data: matches, nextCursor: cursor ?? null };
        }
        if (method === 'model/list') this.modelCatalog = result;
        if (method === 'config/read' && params.cwd === this.projectDirectory && result?.config) await this.syncComposerConfig(result.config);
        if (method === 'config/value/write' || method === 'config/batchWrite') await this.syncComposerConfig();
        if (isPrewarm && this.prewarm.current(reservation) && typeof result?.thread?.id === 'string') this.trackPrewarmedThread(result.thread);
        if (method === 'thread/list' && Array.isArray(result?.data)) {
          result = { ...result, data: result.data.filter(thread => this.prewarmedThreads.get(thread.id)?.visible !== false) };
        }
        if (epoch === this.backendEpoch) send({ type: 'mcp-response', hostId: message.hostId || 'local', message: { id: request.id, result } });
      } catch (error) {
        if (epoch === this.backendEpoch) send({ type: 'mcp-response', hostId: message.hostId || 'local', message: {
          id: request.id, error: { code: error.code || -32603, message: error.message },
        } });
      } finally { if (isPrewarm) this.prewarm.finish(reservation); }
      return;
    }
    if (message.type === 'mcp-response') {
      const response = message.response || message.message;
      if (response && typeof response === 'object' && !Array.isArray(response)) this.backend.respond(response.id, response.result, response.error);
      return;
    }
    if (message.type === 'mcp-notification') {
      if (message.request?.method === 'initialized') return;
      if (message.request?.method) this.backend.writeMessage({ method: message.request.method, params: message.request.params });
    }
  }
}
