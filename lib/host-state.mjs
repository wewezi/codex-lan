import { isDeepStrictEqual } from 'node:util';
import { browserHostStateKey as hostStateKey } from './composer-config.mjs';
import { createFetchSuccess, createFetchError } from './bootstrap.mjs';

function applyRecordUpdate(previous, update) {
  const record = previous && typeof previous === 'object' && !Array.isArray(previous) ? { ...previous } : {};
  const timestamp = value => update.timestampField == null ? 0
    : (typeof value?.[update.timestampField] === 'number' ? value[update.timestampField] : 0);
  for (const [key, entry] of Object.entries(update.entries)) {
    if (entry?.expectedValue !== undefined && !isDeepStrictEqual(record[key], entry.expectedValue)) continue;
    if (entry == null || Object.hasOwn(entry, 'delete')) { delete record[key]; continue; }
    if (entry.createOnly && Object.hasOwn(record, key)) continue;
    if (update.timestampField != null && timestamp(record[key]) > timestamp(entry.value)) continue;
    if (entry.updateOnly && !Object.hasOwn(record, key)) continue;
    if (!entry.updateOnly) delete record[key];
    Object.defineProperty(record, key, { configurable: true, enumerable: true, writable: true, value: entry.value });
  }
  if (update.minNumericValue != null) {
    for (const [key, value] of Object.entries(record)) {
      if (typeof value === 'number' && value < update.minNumericValue) delete record[key];
    }
  }
  if (update.maxEntries != null) {
    const keys = Object.keys(record);
    if (update.timestampField != null) keys.sort((left, right) => timestamp(record[left]) - timestamp(record[right]));
    for (const key of keys.slice(0, Math.max(0, keys.length - update.maxEntries))) delete record[key];
  }
  if (update.maxBytes != null) {
    let size = 2;
    for (const [key, value] of Object.entries(record).reverse()) {
      const entrySize = Buffer.byteLength(JSON.stringify({ [key]: value }), 'utf8') - 2;
      const nextSize = size + entrySize + (size > 2 && entrySize > 0 ? 1 : 0);
      if (nextSize > update.maxBytes) delete record[key];
      else size = nextSize;
    }
  }
  return record;
}

export class HostState {
  constructor({ persistedAtomState = {}, persistPersistedAtomState, broadcast }) {
    this.persistedAtomState = structuredClone(persistedAtomState);
    this.persistPersistedAtomState = persistPersistedAtomState;
    this.persistedStateWrite = Promise.resolve();
    this.globalState = new Map();
    this.broadcast = broadcast;
  }
  updatePersistedState(update) {
    const pending = this.persistedStateWrite.catch(() => {}).then(async () => {
      const updated = update(this.persistedAtomState);
      if (!updated) return;
      const { state, frame } = updated;
      await this.persistPersistedAtomState?.(structuredClone(state));
      this.persistedAtomState = state;
      if (frame) this.broadcast(frame);
    });
    this.persistedStateWrite = pending;
    return pending;
  }
  readPersistedAtomSnapshot() {
    const snapshot = structuredClone(this.persistedAtomState);
    delete snapshot[hostStateKey];
    return snapshot;
  }
  readApplicationState(key) {
    return this.persistedAtomState[hostStateKey]?.applicationState?.[key] ?? this.globalState.get(key);
  }
  async writeApplicationState(key, value) {
    await this.updatePersistedState(previous => {
      const stored = previous[hostStateKey] ?? {};
      return { state: { ...previous, [hostStateKey]: { ...stored, applicationState: { ...stored.applicationState, [key]: value } } },
        frame: { type: 'global-state-updated', keys: [key] } };
    });
  }
  readSettings() { return this.persistedAtomState[hostStateKey]?.settings ?? {}; }
  readThreadProjectMemberships() {
    return { assignments: this.readApplicationState('thread-project-assignments') ?? {},
      projectlessThreadIds: this.readApplicationState('projectless-thread-ids') ?? [] };
  }
  async updateThreadProjectMemberships(updates, onlyUnassigned = false) {
    let previousMemberships = [];
    await this.updatePersistedState(previous => {
      const stored = previous[hostStateKey] ?? {};
      const applicationState = stored.applicationState ?? {};
      const assignments = { ...applicationState['thread-project-assignments'] };
      const projectless = new Set(applicationState['projectless-thread-ids'] ?? []);
      const memberships = {};
      for (const update of updates) {
        const assignment = assignments[update.threadId] ?? null;
        const isProjectless = projectless.has(update.threadId);
        if (onlyUnassigned && (assignment != null || isProjectless)) continue;
        const nextAssignment = Object.hasOwn(update, 'assignment') ? update.assignment : assignment;
        const nextProjectless = Object.hasOwn(update, 'projectless') ? update.projectless : isProjectless;
        if (isDeepStrictEqual(assignment, nextAssignment) && isProjectless === nextProjectless) continue;
        previousMemberships.push({ threadId: update.threadId, assignment, projectless: isProjectless });
        if (nextAssignment == null) delete assignments[update.threadId];
        else Object.defineProperty(assignments, update.threadId, { value: nextAssignment, configurable: true, enumerable: true, writable: true });
        if (nextProjectless) projectless.add(update.threadId);
        else projectless.delete(update.threadId);
        memberships[update.threadId] = { assignment: nextAssignment, projectless: nextProjectless };
      }
      return { state: { ...previous, [hostStateKey]: { ...stored, applicationState: { ...applicationState,
        'thread-project-assignments': assignments, 'projectless-thread-ids': [...projectless] } } },
        frame: { type: 'thread-project-memberships-updated', memberships } };
    });
    return previousMemberships;
  }
  async handle(message, send) {
    if (message.type === 'persisted-atom-sync-request') {
      await this.persistedStateWrite.catch(() => {});
      send({ type: 'persisted-atom-sync', state: this.readPersistedAtomSnapshot() });
      return;
    }
    if (message.type === 'persisted-atom-update') {
      await this.updatePersistedState(previous => {
        const state = { ...previous };
        const value = message.recordUpdate == null ? message.value : applyRecordUpdate(
          state[message.key] ?? (message.recordUpdate.legacyStorageKey == null ? undefined : state[message.recordUpdate.legacyStorageKey]),
          message.recordUpdate,
        );
        const deleted = message.recordUpdate == null ? Boolean(message.deleted) || value === undefined : value === undefined;
        if (deleted) delete state[message.key];
        else Object.defineProperty(state, message.key, { configurable: true, enumerable: true, writable: true, value });
        return { state, frame: { type: 'persisted-atom-updated', key: message.key, value: deleted ? null : value, deleted } };
      });
      return;
    }
    if (message.type === 'persisted-atom-reset') {
      await this.updatePersistedState(previous => ({ state: previous[hostStateKey] == null ? {} : { [hostStateKey]: previous[hostStateKey] },
        frame: { type: 'persisted-atom-sync', state: {} } }));
      return;
    }
    if (message.type === 'fetch') {
      try {
        const url = new URL(message.url);
        let body = message.body;
        if (typeof body === 'string') body = JSON.parse(body);
        if (url.protocol !== 'vscode:' || url.hostname !== 'codex') throw new Error('Unsupported local fetch route');
        const operation = url.pathname.replace(/^\//, '');
        if (operation === 'get-global-state') {
          send(createFetchSuccess(message.requestId, { value: this.readApplicationState(body?.key) }));
        } else if (operation === 'set-global-state') {
          await this.writeApplicationState(body.key, body.value);
          send(createFetchSuccess(message.requestId, { success: true }));
        } else if (operation === 'set-remote-wsl-connections-enabled') {
          send(createFetchSuccess(message.requestId, { remoteWslConnections: [] }));
        } else {
          throw new Error(`Unsupported local fetch operation: ${operation}`);
        }
      } catch (error) { send(createFetchError(message.requestId, error)); }
    }
  }
}
