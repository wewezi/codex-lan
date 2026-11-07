import { randomUUID } from 'node:crypto';
import { createRpcSession } from './rpc-services.mjs';

export class HostSessions {
  constructor({ extension, workspaceFiles, workspaceRoot, getProjectDirectory, isAttached, createHostState,
    rpcFactory = createRpcSession, rpcInitializationTimeoutMs = 30_000, pickerTimeoutMs = 5 * 60_000,
    maxPendingRpcInitializations = 16, rpcShutdownWaitMs = 1_000 }) {
    if (!Number.isInteger(maxPendingRpcInitializations) || maxPendingRpcInitializations < 1) {
      throw new Error('maxPendingRpcInitializations must be a positive integer.');
    }
    Object.assign(this, { extension, workspaceFiles, workspaceRoot, getProjectDirectory, isAttached, createHostState,
      rpcFactory, rpcInitializationTimeoutMs, pickerTimeoutMs, maxPendingRpcInitializations, rpcShutdownWaitMs });
    this.rpcSessions = new Map();
    this.filePickers = new Map();
    this.pendingInitializations = new Map();
    this.closingSessions = new Set();
    this.closed = false;
  }
  current(id, entry) {
    return !this.closed && !entry.cancelled && this.rpcSessions.get(id) === entry && this.isAttached(entry.send);
  }
  closeSession(entry) {
    if (!entry.session || entry.closeStarted) return entry.closePromise;
    entry.closeStarted = true;
    const pending = Promise.resolve().then(() => entry.session.close());
    entry.closePromise = pending.catch(error => console.warn('Could not close browser RPC:', error.message))
      .finally(() => this.closingSessions.delete(entry.closePromise));
    this.closingSessions.add(entry.closePromise);
    return entry.closePromise;
  }
  release(id, entry) {
    if (this.rpcSessions.get(id) === entry) this.rpcSessions.delete(id);
    entry.cancelled = true;
    entry.controller.abort();
    clearTimeout(entry.timer);
    entry.cancel?.(null);
    for (const stop of entry.cleanups) {
      try { stop(); } catch (error) { console.warn('Could not release browser RPC subscription:', error.message); }
    }
    entry.cleanups.clear();
    return this.closeSession(entry);
  }
  async connect(message, send) {
    if (this.closed || !this.isAttached(send)) return;
    const id = message.sessionId;
    const previous = this.rpcSessions.get(id);
    if (previous && previous.send !== send) {
      send({ type: 'local-feature-unavailable', message: '该连接标识已被其他页面使用，请刷新重试。' });
      return;
    }
    // Dynamic imports cannot always observe cancellation. Keep those factories
    // visible and bounded instead of allocating another on every reconnect.
    if (this.pendingInitializations.size >= this.maxPendingRpcInitializations) {
      send({ type: 'local-feature-unavailable', message: '浏览器接口仍在初始化，请稍后刷新重试。' });
      return;
    }
    if (previous) this.release(id, previous);
    const entry = { send, cancelled: false, closeStarted: false, controller: new AbortController(), cleanups: new Set() };
    this.rpcSessions.set(id, entry);
    const isCurrent = () => this.current(id, entry);
    const guardedSend = frame => { if (isCurrent()) send(frame); };
    const cancellation = new Promise(resolve => { entry.cancel = resolve; });
    const factory = Promise.resolve().then(async () => {
      if (previous?.closePromise) await previous.closePromise;
      if (!isCurrent()) return null;
      return this.rpcFactory({ extension: this.extension, sessionId: id, send: guardedSend,
        signal: entry.controller.signal, projectDirectory: this.getProjectDirectory(), workspaceRoot: this.workspaceRoot,
        hostState: this.createHostState(guardedSend, isCurrent, send, stop => {
          if (isCurrent()) entry.cleanups.add(stop);
          else stop();
        }) });
    }).then(session => {
      entry.session = session;
      if (!isCurrent()) { this.closeSession(entry); return null; }
      return session;
    }).finally(() => this.pendingInitializations.delete(factory));
    this.pendingInitializations.set(factory, entry);
    const timeout = new Promise((_, reject) => {
      entry.timer = setTimeout(() => reject(new Error('浏览器接口初始化已超时，请刷新重试。')), this.rpcInitializationTimeoutMs);
      entry.timer.unref?.();
    });
    entry.promise = Promise.race([factory, cancellation, timeout]).catch(error => {
      this.release(id, entry);
      throw error;
    }).finally(() => { clearTimeout(entry.timer); entry.timer = null; });
    await entry.promise;
  }
  async receive(message, send) {
    const entry = this.rpcSessions.get(message.sessionId);
    if (!entry || entry.send !== send) return;
    const session = await entry.promise;
    if (session && this.current(message.sessionId, entry)) await session.receive(message.message);
  }
  async disconnect(message, send) {
    const entry = this.rpcSessions.get(message.sessionId);
    if (entry?.send === send) await this.release(message.sessionId, entry);
  }
  pickFiles(options, send) {
    if (!this.workspaceFiles) throw new Error('当前网页未启用附件上传。');
    if (this.closed || !this.isAttached(send)) return Promise.resolve([]);
    const requestId = randomUUID();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.filePickers.delete(requestId);
        reject(new Error('选择附件已超时，请重新选择。'));
      }, this.pickerTimeoutMs);
      timer.unref?.();
      this.filePickers.set(requestId, { send, options, resolve, reject, timer });
      try { send({ type: 'local-attachment-picker', requestId, options, projectDirectory: this.getProjectDirectory() }); }
      catch (error) { clearTimeout(timer); this.filePickers.delete(requestId); reject(error); }
    });
  }
  async answerPicker(message, send) {
    const picker = this.filePickers.get(message.requestId);
    if (!picker || picker.send !== send || picker.answered) return;
    picker.answered = true;
    clearTimeout(picker.timer);
    try {
      if (message.error) throw new Error(String(message.error));
      const files = await this.workspaceFiles.validatePickedFiles(message.files, picker.options);
      picker.resolve(this.filePickers.get(message.requestId) === picker && this.isAttached(send) ? files : []);
    } catch (error) { picker.reject(error); }
    finally { if (this.filePickers.get(message.requestId) === picker) this.filePickers.delete(message.requestId); }
  }
  detach(send) {
    for (const [id, picker] of this.filePickers) {
      if (picker.send !== send) continue;
      clearTimeout(picker.timer);
      this.filePickers.delete(id);
      picker.resolve([]);
    }
    for (const [id, entry] of this.rpcSessions) if (entry.send === send) this.release(id, entry);
  }
  async close() {
    this.closed = true;
    for (const [id, entry] of this.rpcSessions) this.release(id, entry);
    for (const [id, picker] of this.filePickers) {
      clearTimeout(picker.timer);
      this.filePickers.delete(id);
      picker.resolve([]);
    }
    for (const entry of this.pendingInitializations.values()) entry.controller.abort();
    let timer;
    try {
      await Promise.race([
        Promise.allSettled([...this.pendingInitializations.keys(), ...this.closingSessions]),
        new Promise(resolve => { timer = setTimeout(resolve, this.rpcShutdownWaitMs); }),
      ]);
    } finally { clearTimeout(timer); }
    // A factory can create its closing task while the first drain is settling.
    // Keep that task bounded as well and report it until it really finishes.
    if (this.closingSessions.size) {
      try {
        await Promise.race([
          Promise.allSettled([...this.closingSessions]),
          new Promise(resolve => { timer = setTimeout(resolve, this.rpcShutdownWaitMs); }),
        ]);
      } finally { clearTimeout(timer); }
    }
  }
}
