(() => {
  const storageKey = 'codex-local-attachment-drafts-v1';
  const chipSelector = '[class~="group/composer-attachment"]';
  const pathAttributes = ['data-fs-path', 'data-fspath', 'data-path', 'data-attachment-path', 'data-attachment-fspath', 'data-codex-attachment-path', 'data-attachment-transition-target'];
  const hintAttributes = [...pathAttributes, 'alt', 'title', 'aria-label'];
  const validFile = file => file && ['label', 'path', 'fsPath'].every(key => typeof file[key] === 'string' && file[key].length > 0);
  const copyFile = file => ({ label: file.label, path: file.path, fsPath: file.fsPath });
  const basename = path => path.split(/[\\/]/).at(-1);
  const removalName = label => /^(?:移除|删除)“(.+)”$/.exec(label || '')?.[1]
    || /^Remove (.+)$/i.exec(label || '')?.[1];

  function createAttachmentState(options = {}) {
    let storage;
    // Some browsers throw while obtaining storage, before any method is called.
    try { storage = options.storage || globalThis.sessionStorage; } catch {}
    const document = options.document || globalThis.document;
    const getRoute = options.currentRoute || options.getRoute;
    const now = options.now || (() => Date.now());
    const drafts = Object.create(null);
    const active = new Map();
    const turns = new Map();
    const bindings = new WeakMap();
    let visibleChips = new Set();
    let observer;
    try {
      const saved = JSON.parse(storage.getItem(storageKey) || '{}');
      if (saved && typeof saved === 'object' && !Array.isArray(saved)) {
        for (const [key, value] of Object.entries(saved)) {
          if (!Number.isFinite(value?.time) || value.time < now() - 86400000 || !Array.isArray(value.files)) continue;
          const files = new Map(value.files.filter(validFile).map(file => [file.fsPath, copyFile(file)]));
          drafts[key] = { time: value.time, files: [...files.values()].slice(-50) };
        }
      }
    } catch {}

    function context(route = getRoute?.()) {
      const directory = options.getProjectDirectory?.();
      if (!directory) return null;
      const thread = /\/local\/([0-9a-f-]{36})(?:[/?]|$)/i.exec(route || '')?.[1];
      return JSON.stringify([directory.toLowerCase(), thread ? `thread:${thread}` : 'new']);
    }
    function persist() {
      try { storage.setItem(storageKey, JSON.stringify(drafts)); return true; }
      catch { return false; }
    }
    function files(key = context()) {
      return (drafts[key]?.files || []).map(copyFile);
    }
    function saveSelection(selected) {
      const key = context();
      const selection = Array.isArray(selected) ? selected.filter(validFile) : [];
      if (!key || !selection.length) return;
      const saved = new Map(files(key).map(file => [file.fsPath, file]));
      const current = active.get(key) || new Map();
      for (const file of selection) {
        saved.set(file.fsPath, copyFile(file));
        current.set(file.fsPath, copyFile(file));
      }
      active.set(key, current);
      drafts[key] = { time: now(), files: [...saved.values()].slice(-50) };
      if (!persist()) {
        if (options.onStorageError) options.onStorageError();
        else options.showFeature?.('附件已上传，但浏览器无法保存恢复记录。刷新后可能需要重新选择附件。');
      }
    }
    function clear(key = context()) {
      delete drafts[key];
      persist();
    }
    function moveContext(route) {
      const previous = context();
      const next = context(route);
      if (!previous || !next || previous === next || !previous.endsWith(',"new"]')) return;
      if (drafts[previous]) {
        const saved = new Map(files(next).map(file => [file.fsPath, file]));
        for (const file of files(previous)) saved.set(file.fsPath, file);
        drafts[next] = { time: now(), files: [...saved.values()].slice(-50) };
        delete drafts[previous];
      }
      const current = active.get(next) || new Map();
      for (const [path, file] of active.get(previous) || []) current.set(path, file);
      active.set(next, current);
      active.delete(previous);
      for (const pending of turns.values()) if (pending.key === previous) pending.key = next;
      for (const chip of visibleChips) {
        const binding = bindings.get(chip);
        if (binding?.key === previous) binding.key = next;
      }
      persist();
    }
    function captureTurn(requestId) {
      const key = context();
      if (key && requestId != null) turns.set(requestId, { key, paths: [...(active.get(key)?.keys() || [])] });
    }
    function recordTurn(message) {
      if (message?.type === 'mcp-request' && message.request?.method === 'turn/start') captureTurn(message.request.id);
    }
    function acknowledgeTurn(message) {
      if (message?.type !== 'mcp-response') return;
      const response = message.message || message.response;
      const pending = turns.get(response?.id);
      if (!pending) return;
      turns.delete(response.id);
      if (response.error || response.result == null) return;
      const submitted = new Set(pending.paths);
      if (drafts[pending.key]) {
        drafts[pending.key].files = files(pending.key).filter(file => !submitted.has(file.fsPath));
        if (!drafts[pending.key].files.length) delete drafts[pending.key];
      }
      for (const path of submitted) active.get(pending.key)?.delete(path);
      persist();
    }

    function chipHints(chip) {
      const nodes = [chip, ...Array.from(chip.querySelectorAll?.('*') || [])];
      const values = new Set();
      const names = new Set();
      for (const node of nodes) {
        if (node.textContent) values.add(node.textContent.trim());
        for (const attribute of hintAttributes) {
          const value = node.getAttribute?.(attribute);
          if (value) values.add(value);
        }
        const name = removalName(node.getAttribute?.('aria-label'));
        if (name) { names.add(name); values.add(name); }
      }
      return { values, names: names.size ? names : values };
    }
    function hasName(hints, file) {
      return [file.label, basename(file.fsPath), basename(file.path)].some(name => hints.names.has(name));
    }
    function allChips(sourceDocument = document) {
      return Array.from(sourceDocument?.querySelectorAll?.(chipSelector) || []);
    }
    function syncChips(chips = allChips()) {
      const list = Array.from(chips);
      visibleChips = new Set(list);
      const key = context();
      const current = active.get(key) || new Map();
      const hints = new Map(list.map(chip => [chip, chipHints(chip)]));
      const claimed = new Set();
      const exactPaths = new Map(list.map(chip => [chip, [...current.values()]
        .filter(file => hints.get(chip).values.has(file.fsPath) || hints.get(chip).values.has(file.path))
        .map(file => file.fsPath)]));
      const exactCounts = new Map();
      for (const paths of exactPaths.values()) for (const path of paths) exactCounts.set(path, (exactCounts.get(path) || 0) + 1);
      // Path hints take priority even when React reuses a same-name DOM element.
      for (const chip of list) {
        const paths = exactPaths.get(chip);
        if (paths.length === 1 && exactCounts.get(paths[0]) === 1) {
          bindings.set(chip, { key, path: paths[0] });
          claimed.add(paths[0]);
        } else if (paths.length) bindings.delete(chip);
      }
      for (const chip of list) {
        if (exactPaths.get(chip).length) continue;
        const prior = bindings.get(chip);
        const file = prior?.key === key ? current.get(prior.path) : null;
        const path = file && hasName(hints.get(chip), file) ? prior.path : null;
        if (path && !claimed.has(path)) {
          bindings.set(chip, { key, path });
          claimed.add(path);
        } else bindings.delete(chip);
      }
      // A basename is only sufficient when every remaining same-name chip can
      // be paired with one active upload. Keep that DOM identity on reordering.
      const groups = new Map();
      for (const chip of list) {
        if (bindings.has(chip) || exactPaths.get(chip).length) continue;
        const matches = [...current.values()].filter(file => !claimed.has(file.fsPath) && hasName(hints.get(chip), file));
        if (!matches.length) continue;
        const paths = matches.map(file => file.fsPath);
        const groupKey = JSON.stringify(paths);
        const group = groups.get(groupKey) || { paths, chips: [] };
        group.chips.push(chip);
        groups.set(groupKey, group);
      }
      for (const group of groups.values()) {
        if (group.chips.length !== group.paths.length || group.paths.some(path => claimed.has(path))) continue;
        group.chips.forEach((chip, index) => {
          const path = group.paths[index];
          bindings.set(chip, { key, path });
          claimed.add(path);
        });
      }
    }
    function removeChip(chip, chips = allChips()) {
      const list = Array.from(chips);
      if (!list.includes(chip)) list.push(chip);
      syncChips(list);
      const binding = bindings.get(chip);
      const key = context();
      if (!binding || binding.key !== key || !active.get(key)?.has(binding.path)) return false;
      active.get(key).delete(binding.path);
      bindings.delete(chip);
      if (drafts[key]) {
        drafts[key].files = files(key).filter(file => file.fsPath !== binding.path);
        if (!drafts[key].files.length) delete drafts[key];
      }
      persist();
      return true;
    }
    function removeFromControl(control) {
      if (control?.disabled || !/^(?:Remove |移除|删除)/i.test(control?.getAttribute?.('aria-label') || '')) return false;
      const chip = control.closest?.(chipSelector);
      return chip ? removeChip(chip) : false;
    }
    function installChipObserver(sourceDocument = document) {
      function stop(current) {
        current.disconnect();
        if (observer === current) observer = null;
      }
      if (observer) { const current = observer; return () => stop(current); }
      syncChips(allChips(sourceDocument));
      if (!globalThis.MutationObserver || !sourceDocument?.documentElement) return () => {};
      observer = new MutationObserver(() => syncChips(allChips(sourceDocument)));
      observer.observe(sourceDocument.documentElement, {
        childList: true, subtree: true, characterData: true,
        attributes: true, attributeFilter: ['class', ...hintAttributes],
      });
      const current = observer;
      return () => stop(current);
    }
    return {
      context, files, savedFiles: files, saveSelection, clear, clearBackup: clear,
      moveContext, captureTurn, recordTurn, acknowledgeTurn,
      syncChips, removeChip, removeFromControl, installChipObserver,
    };
  }
  (globalThis.CodexWebModules ||= {}).createAttachmentState = createAttachmentState;
})();
