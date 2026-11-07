import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

export async function loadSoakRpcLibrary(extension) {
  const assets = path.join(extension.webviewDirectory, 'assets');
  const names = await fs.readdir(assets);
  const runtimeName = names.find(name => /^rolldown-runtime-.*\.js$/u.test(name));
  if (!runtimeName) throw new Error('Installed RPC runtime asset was not found.');
  const runtimeSource = await fs.readFile(path.join(assets, runtimeName), 'utf8');
  const runtimeUrl = `data:text/javascript;base64,${Buffer.from(runtimeSource).toString('base64')}`;
  for (const name of names.filter(name => /^dist-.*\.js$/u.test(name))) {
    const source = await fs.readFile(path.join(assets, name), 'utf8');
    if (!source.includes('jsonCompatibleWithBytes') || !source.includes('getRemoteMain')) continue;
    const patched = source.replaceAll(`./${runtimeName}`, runtimeUrl);
    const library = await import(`data:text/javascript;base64,${Buffer.from(patched).toString('base64')}`);
    library.a();
    return library;
  }
  throw new Error('Installed RPC library asset was not found.');
}

// Both ends use the installed RPC wire protocol over an actual WebSocket.
// The backend fixture below receives no model or account network work.
export function createSoakRpcClient(library, peer, sessionId, stats) {
  const queue = [];
  let waiting;
  let ended;
  let disposed = false;
  let session;
  const abort = error => {
    if (ended) return;
    ended = error instanceof Error ? error : new Error('Soak RPC client closed.');
    queue.length = 0;
    waiting?.reject(ended);
    waiting = undefined;
  };
  const unregister = peer.registerRpc(sessionId, message => {
    if (ended) return;
    stats.rpcWireReceived++;
    if (waiting) {
      const current = waiting;
      waiting = undefined;
      current.resolve(message);
    } else {
      if (queue.length >= 128) throw new Error('Soak RPC receive queue exceeded its bound.');
      queue.push(message);
    }
  }, () => abort(new Error('Soak RPC transport closed.')));
  const transport = {
    encodingLevel: 'jsonCompatible',
    send(message) {
      if (ended) throw ended;
      stats.rpcWireSent++;
      peer.send({ type: 'vscode-capn-rpc-message', sessionId, message });
    },
    receive() {
      if (queue.length) return Promise.resolve(queue.shift());
      if (ended) return Promise.reject(ended);
      return new Promise((resolve, reject) => { waiting = { resolve, reject }; });
    },
    abort,
  };
  try { session = new library.t(transport, new library.r()); }
  catch (error) { unregister(); abort(error); throw error; }
  return {
    services: session.getRemoteMain().services,
    close() {
      if (disposed) return;
      disposed = true;
      if (peer.socket.readyState === 1) peer.send({ type: 'vscode-capn-rpc-disconnect', sessionId });
      try { session[Symbol.dispose]?.(); }
      finally { unregister(); abort(new Error('Soak RPC client disposed.')); }
    },
  };
}

// The real service and transports run against this controlled backend. No
// model request, user configuration, or user project is involved.
export function createSoakBackendFactory(stats, codexHome) {
  return options => {
    class SoakBackend extends EventEmitter {
      constructor() {
        super();
        this.cwd = options.cwd;
        this.live = true;
        this.initializeResult = { userAgent: 'codex-soak-fixture/1', codexHome,
          platformFamily: 'windows', platformOs: 'windows' };
        stats.createdBackends++;
        stats.liveBackends++;
        stats.peakBackends = Math.max(stats.peakBackends, stats.liveBackends);
      }
      async start() { return this.initializeResult; }
      async request(method, params = {}) {
        if (!this.live) throw new Error('Controlled backend has exited.');
        stats.backendRequests++;
        if (method === 'config/read') return { config: {
          model: 'soak-fixture', model_provider: 'fixture', model_reasoning_effort: 'high',
        } };
        if (method === 'model/list') return { data: [] };
        if (method === 'thread/list') return { data: [] };
        if (method === 'thread/start') {
          const thread = { id: randomUUID(), cwd: params.cwd ?? this.cwd,
            name: 'Isolated transport exercise', preview: '', updatedAt: Date.now() };
          this.emit('notification', { method: 'thread/started', params: { thread } });
          return { thread };
        }
        if (method === 'turn/start') {
          stats.receivedTurns++;
          const turn = { id: randomUUID(), status: 'completed', items: [] };
          this.emit('notification', { method: 'item/agentMessage/delta', params: {
            threadId: params.threadId, turnId: turn.id, itemId: 'fixture', delta: 'local fixture',
          } });
          this.emit('notification', { method: 'turn/completed', params: { threadId: params.threadId, turn } });
          return { turn };
        }
        return {};
      }
      respond() { if (!this.live) throw new Error('Controlled backend has exited.'); }
      writeMessage() { if (!this.live) throw new Error('Controlled backend has exited.'); }
      crash() {
        if (!this.live) return;
        this.live = false;
        stats.liveBackends--;
        stats.closedBackends++;
        this.emit('backendError', new Error('Intentional soak fault'));
        this.emit('closed');
      }
      async close() {
        if (!this.live) return;
        this.live = false;
        stats.liveBackends--;
        stats.closedBackends++;
        this.emit('closed');
      }
    }
    return new SoakBackend();
  };
}

export function createSoakSettingsSource() {
  return {
    tick: 0,
    definition() { return { hostStorage: { kind: 'global-state' }, agentAccess: 'read-only' }; },
    async readAll() {
      return { values: { followUpQueueMode: this.tick % 2 ? 'steer' : 'queue' }, configuredValues: {} };
    },
    async read(key) {
      const result = await this.readAll();
      return { effective: result.values[key], configured: result.configuredValues[key] };
    },
    async readChatFontSettings() { return {}; },
  };
}
