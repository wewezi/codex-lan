import { toWebviewAppServerFrame } from './bootstrap.mjs';

// Prewarm reservations belong to one backend lifetime. An old request must not
// suppress notifications or register timers on the replacement backend.
export class HostPrewarm {
  constructor({ backend, broadcast, ttlMs = 10 * 60_000 }) {
    this.backend = backend;
    this.broadcast = broadcast;
    this.ttlMs = ttlMs;
    this.threads = new Map();
    this.reservations = new Set();
    this.queuedThreadStarted = [];
    this.epoch = 0;
    this.closed = false;
  }
  get pendingStarts() { return this.reservations.size; }
  begin() {
    const reservation = { epoch: this.epoch };
    if (!this.closed) this.reservations.add(reservation);
    return reservation;
  }
  current(reservation) {
    return !this.closed && reservation?.epoch === this.epoch && this.reservations.has(reservation);
  }
  finish(reservation) {
    if (!this.reservations.delete(reservation)) return;
    this.flush();
  }
  stop(threadId) {
    const entry = this.threads.get(threadId);
    if (entry) clearTimeout(entry.timeout);
    this.threads.delete(threadId);
  }
  track(thread) {
    if (this.closed) return;
    this.stop(thread.id);
    const entry = { thread, epoch: this.epoch, visible: false, originalStartedSuppressed: false };
    entry.timeout = setTimeout(() => {
      if (this.closed || entry.epoch !== this.epoch || this.threads.get(thread.id) !== entry) return;
      this.threads.delete(thread.id);
      if (!entry.visible) {
        Promise.resolve().then(() => this.backend.request('thread/delete', { threadId: thread.id })).catch(error => {
          console.warn('Codex prewarmed thread cleanup:', error.message);
        });
      }
    }, this.ttlMs);
    entry.timeout.unref?.();
    this.threads.set(thread.id, entry);
  }
  publish(threadId) {
    const entry = this.threads.get(threadId);
    if (!entry || entry.visible) return;
    entry.visible = true;
    this.broadcast(toWebviewAppServerFrame({ method: 'thread/started', params: { thread: entry.thread } }));
    if (entry.originalStartedSuppressed) this.stop(threadId);
  }
  notification(message) {
    if (this.closed) return;
    const threadId = message.params?.thread?.id ?? message.params?.threadId;
    if (message.method === 'thread/deleted' && threadId) this.stop(threadId);
    if (message.method === 'thread/started') {
      const entry = this.threads.get(threadId);
      if (entry) {
        entry.originalStartedSuppressed = true;
        if (entry.visible) this.stop(threadId);
        return;
      }
      if (this.pendingStarts > 0) {
        this.queuedThreadStarted.push(message);
        return;
      }
    }
    this.broadcast(toWebviewAppServerFrame(message));
  }
  flush() {
    if (this.pendingStarts > 0 || this.closed) return;
    for (const message of this.queuedThreadStarted.splice(0)) this.notification(message);
  }
  reset() {
    this.epoch++;
    this.reservations.clear();
    for (const threadId of this.threads.keys()) this.stop(threadId);
    this.queuedThreadStarted.length = 0;
  }
  close() { this.closed = true; this.reset(); }
}
