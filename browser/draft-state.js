(() => {
  const modules = globalThis.CodexWebModules ||= {};
  modules.createDraftState = ({ currentRoute, isRecovering, send, onRestored }) => {
    const recoveryKey = 'codex-local-connection-recovery';
    const pending = {};
    const state = {};
    const equal = (first, second) => JSON.stringify(first) === JSON.stringify(second);
    const isRecord = value => value != null && typeof value === 'object' && !Array.isArray(value);
    const isDraftKey = key => /^(composer-(?:prompt|pull-request-attachment)-drafts-v\d+|composer-retained-documents-v\d+|chatgpt-conversation-prompt-drafts-v\d+)$/.test(key);
    let recovery;
    try {
      recovery = JSON.parse(sessionStorage.getItem(recoveryKey) || 'null');
      if (recovery?.route !== currentRoute() || Date.now() - recovery.time > 86400000) recovery = null;
      if (isRecord(recovery?.drafts)) Object.assign(pending, recovery.drafts);
    } catch { recovery = null; }

    function saveRecovery() {
      try {
        const value = JSON.stringify({ time: Date.now(), route: currentRoute(), drafts: pending, restoring: true });
        if (value.length > 2 * 1024 * 1024) return false;
        sessionStorage.setItem(recoveryKey, value);
        return true;
      } catch { return false; }
    }
    function applyEntries(previous, update) {
      const next = { ...(isRecord(previous) ? previous : {}) };
      for (const [entry, change] of Object.entries(update.entries || {})) {
        if (change?.expectedValue !== undefined && !equal(next[entry], change.expectedValue)) continue;
        if (change == null || Object.hasOwn(change, 'delete')) { delete next[entry]; continue; }
        if (change.createOnly && Object.hasOwn(next, entry)) continue;
        if (change.updateOnly && !Object.hasOwn(next, entry)) continue;
        if (update.timestampField && Number(next[entry]?.[update.timestampField] || 0) > Number(change.value?.[update.timestampField] || 0)) continue;
        Object.defineProperty(next, entry, { value: change.value, enumerable: true, configurable: true, writable: true });
      }
      return next;
    }
    function record(message) {
      if (message.type !== 'persisted-atom-update' || !isDraftKey(message.key)) return;
      const key = message.key;
      let update = message.recordUpdate;
      if (!update) {
        const next = isRecord(message.value) && !message.deleted ? message.value : {};
        const previous = state[key] || {};
        const entries = {};
        for (const entry of new Set([...Object.keys(previous), ...Object.keys(next)])) {
          if (!equal(previous[entry], next[entry])) entries[entry] = Object.hasOwn(next, entry) ? { value: next[entry] } : { delete: true };
        }
        update = { entries };
      }
      if (!isRecord(update.entries)) return;
      const previous = pending[key];
      pending[key] = { ...previous, ...update, entries: { ...previous?.entries, ...update.entries } };
      state[key] = applyEntries(state[key], update);
      if (isRecovering() || recovery) saveRecovery();
    }
    function acknowledge(message) {
      const key = message.key;
      if (!isDraftKey(key)) return message;
      const value = message.deleted ? {} : (message.value || {});
      const update = pending[key];
      if (update) {
        for (const [entry, change] of Object.entries(update.entries)) {
          if ((change == null || Object.hasOwn(change, 'delete')) ? !Object.hasOwn(value, entry) : equal(value[entry], change.value)) delete update.entries[entry];
        }
        if (!Object.keys(update.entries).length) delete pending[key];
      }
      state[key] = applyEntries(value, pending[key] || { entries: {} });
      if (isRecovering() || recovery) saveRecovery();
      return pending[key] ? { ...message, value: state[key], deleted: false } : message;
    }
    function restore(message) {
      const next = { ...(message.state || {}) };
      for (const [key, value] of Object.entries(next)) if (isDraftKey(key)) state[key] = value;
      for (const [key, update] of Object.entries(pending)) {
        if (!isDraftKey(key)) continue;
        const previous = next[key] ?? next[update.legacyStorageKey];
        next[key] = applyEntries(previous, update);
        state[key] = next[key];
        if (recovery) {
          // Persist only unconfirmed draft records; tasks and RPCs are never replayed.
          if (!equal(previous, next[key])) send({ type: 'persisted-atom-update', key, recordUpdate: update });
          else delete pending[key];
        }
      }
      if (recovery) {
        recovery = null;
        try { sessionStorage.removeItem(recoveryKey); } catch {}
        onRestored();
      }
      return { ...message, state: next };
    }
    function backupText() {
      function readText(value) {
        if (typeof value === 'string') return value;
        if (!value || typeof value !== 'object') return '';
        if (typeof value.text === 'string') return value.text;
        if (Array.isArray(value.content)) return value.content.map(readText).join(value.type === 'doc' ? '\n' : '');
        return readText(value.draft ?? value.prompt ?? value.document);
      }
      return Object.values(pending).flatMap(update => Object.values(update.entries || {}).map(change => readText(change?.value))).filter(Boolean).join('\n\n');
    }
    return { record, acknowledge, restore, saveRecovery, backupText, hasPending: () => Object.keys(pending).length > 0 };
  };
})();
