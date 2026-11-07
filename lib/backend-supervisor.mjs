import { EventEmitter } from 'node:events';
import { CodexBackend } from './backend.mjs';

export function backendUnavailableError() {
  const error = new Error('Codex 连接正在恢复，请保留草稿，连接恢复后再发送。');
  error.code = -32002;
  return error;
}

// Owns only the child this service created. Requests are never replayed after
// a failure: a turn may have reached Codex even if its response was lost.
export class BackendSupervisor extends EventEmitter {
  constructor({ executable, cwd, getCwd = () => cwd, env, createBackend, initialize = async () => {},
    retryDelays = [500, 1000, 2000, 4000], startupTimeoutMs = 30_000, stableAfterMs = 30_000 } = {}) {
    super();
    this.createBackend = createBackend ?? (options => new CodexBackend(options));
    this.backendOptions = { executable, env };
    this.getCwd = getCwd;
    this.initialize = initialize;
    this.retryDelays = retryDelays;
    this.startupTimeoutMs = startupTimeoutMs;
    this.stableAfterMs = stableAfterMs;
    this.active = null;
    this.generation = 0;
    this.attempt = 0;
    this.state = 'starting';
    this.retryInMs = 0;
    this.started = false;
    this.stopping = false;
    this.retiring = Promise.resolve();
    this.failedChildren = new WeakSet();
    this.recoveryEpoch = 0;
  }

  snapshot() {
    return { state: this.state, generation: this.generation,
      attempt: this.attempt, retryInMs: this.retryInMs };
  }

  updateState(state, retryInMs = 0) {
    this.state = state;
    this.retryInMs = retryInMs;
    this.emit('state', this.snapshot());
  }

  get initializeResult() { return this.active?.initializeResult; }
  get child() { return this.active?.child; }
  get closed() { return this.stopping && !this.active; }

  start() {
    if (this.stopping) return Promise.reject(backendUnavailableError());
    if (!this.started) {
      this.started = true;
      this.startPromise = this.launch();
    }
    return this.startPromise;
  }

  async launch() {
    const epoch = this.recoveryEpoch;
    const canLaunch = () => !this.stopping && !this.active && epoch === this.recoveryEpoch;
    await this.retiring;
    if (!canLaunch()) return;
    let backend = null;
    let attempted = false;
    let timer;
    try {
      // One startup budget includes waiting for the committed directory and the
      // native handshake; a stalled project commit must not hang recovery.
      const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('Codex 后端初始化超时。')), this.startupTimeoutMs);
        timer.unref?.();
      });
      const cwd = await Promise.race([this.getCwd(), timeout]);
      // Stop, retry, or another launch can supersede a pending directory lookup.
      if (!canLaunch()) return;
      attempted = true;
      this.attempt += 1;
      this.generation += 1;
      backend = this.createBackend({ ...this.backendOptions, cwd });
      this.active = backend;
      this.updateState(this.generation === 1 ? 'starting' : 'recovering');
      const forward = event => message => {
        if (this.active === backend && !this.stopping) this.emit(event, message);
      };
      backend.on('request', forward('request'));
      backend.on('notification', forward('notification'));
      backend.on('backendError', error => { void this.fail(backend, error); });
      backend.on('closed', () => { void this.fail(backend, new Error('Codex 后端进程退出。')); });
      const initialize = (async () => {
        await backend.start();
        await this.initialize(backend);
      })();
      await Promise.race([initialize, timeout]);
      if (this.active !== backend || this.stopping) throw backendUnavailableError();
      this.updateState('ready');
      this.stableTimer = setTimeout(() => {
        if (this.active === backend && this.state === 'ready' && !this.stopping) this.attempt = 0;
      }, this.stableAfterMs);
      this.stableTimer.unref?.();
      return backend.initializeResult;
    } catch (error) {
      if (!attempted) {
        if (!canLaunch()) return;
        this.attempt += 1;
        this.generation += 1;
      }
      await this.fail(backend, error);
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  async fail(backend, error) {
    if ((backend && this.failedChildren.has(backend)) || this.active !== backend || this.stopping) return;
    if (backend) this.failedChildren.add(backend);
    clearTimeout(this.stableTimer);
    const epoch = ++this.recoveryEpoch;
    this.active = null;
    // A stable run starts a new retry budget; repeated startup failures consume it.
    if (this.attempt === 0) this.attempt = 1;
    this.emit('closed', { unexpected: true });
    this.emit('diagnostic', error);
    const delay = this.retryDelays[this.attempt - 1];
    this.updateState(delay === undefined ? 'failed' : 'recovering', delay ?? 0);
    this.retiring = Promise.resolve().then(() => backend?.close()).catch(closeError => {
      this.emit('diagnostic', closeError);
      // Never start another writer until the previous owned process is gone.
      this.updateState('failed');
      throw closeError;
    });
    try { await this.retiring; }
    catch { return; }
    if (this.stopping || delay === undefined || epoch !== this.recoveryEpoch) return;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      if (!this.stopping && epoch === this.recoveryEpoch && !this.active) this.launch().catch(() => {});
    }, delay);
    this.retryTimer.unref?.();
  }

  async retry() {
    if (this.stopping) throw backendUnavailableError();
    if (this.active) return this.snapshot();
    this.recoveryEpoch += 1;
    // A manual retry cannot race the automatic timer or old child cleanup.
    clearTimeout(this.retryTimer);
    clearTimeout(this.stableTimer);
    this.retryTimer = null;
    await this.retiring;
    clearTimeout(this.retryTimer);
    this.retryTimer = null;
    if (!this.active && !this.stopping) {
      this.attempt = 0;
      this.launch().catch(() => {});
    }
    return this.snapshot();
  }

  async request(method, params = {}) {
    if (!this.started) await this.start();
    const backend = this.active;
    if (this.state !== 'ready' || !backend || this.stopping) throw backendUnavailableError();
    const result = await backend.request(method, params);
    if (this.active !== backend) throw backendUnavailableError();
    return result;
  }

  respond(id, result, error) {
    if (this.state !== 'ready' || !this.active) throw backendUnavailableError();
    this.active.respond(id, result, error);
  }

  writeMessage(message) {
    if (this.state !== 'ready' || !this.active) throw backendUnavailableError();
    this.active.writeMessage(message);
  }

  close() {
    if (this.closePromise) return this.closePromise;
    this.stopping = true;
    this.recoveryEpoch += 1;
    clearTimeout(this.retryTimer);
    clearTimeout(this.stableTimer);
    this.retryTimer = null;
    this.updateState('stopped');
    const backend = this.active;
    this.active = null;
    this.closePromise = (async () => {
      await this.retiring.catch(() => {});
      await backend?.close();
      this.emit('closed', { unexpected: false });
    })();
    return this.closePromise;
  }
}
