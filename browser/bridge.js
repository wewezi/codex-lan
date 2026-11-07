(() => {
  // Install UUID v4 before the original app loads on a LAN HTTP page.
  const cryptography = globalThis.crypto;
  if (cryptography && typeof cryptography.randomUUID !== 'function' && typeof cryptography.getRandomValues === 'function') {
    Object.defineProperty(cryptography, 'randomUUID', {
      configurable: true,
      writable: true,
      value() {
        const bytes = cryptography.getRandomValues(new Uint8Array(16));
        bytes[6] = (bytes[6] & 0x0f) | 0x40;
        bytes[8] = (bytes[8] & 0x3f) | 0x80;
        const hex = Array.from(bytes, byte => byte.toString(16).padStart(2, '0'));
        return `${hex.slice(0, 4).join('')}-${hex.slice(4, 6).join('')}-${hex.slice(6, 8).join('')}-${hex.slice(8, 10).join('')}-${hex.slice(10).join('')}`;
      },
    });
  }
  const modules = globalThis.CodexWebModules;
  // The original plugin uses initialRoute to identify an editor panel. Keep
  // browser bookmarks separate before any of its modules read that flag.
  const startupUrl = new URL(location.href);
  const legacyRoute = startupUrl.searchParams.get('initialRoute');
  if (legacyRoute !== null) {
    if (!startupUrl.searchParams.has('webRoute')) startupUrl.searchParams.set('webRoute', legacyRoute);
    startupUrl.searchParams.delete('initialRoute');
    history.replaceState(history.state, '', startupUrl);
  }
  const storageKey = 'codex-local-webview-state';
  let state;
  try { state = JSON.parse(localStorage.getItem(storageKey) || 'null'); } catch { state = null; }
  let projectDirectory;
  let connection;
  let ui;
  let diffState;
  const diffStateKey = 'codex-local-diff-state';
  try { diffState = JSON.parse(sessionStorage.getItem(diffStateKey) || 'null'); } catch {}
  if (currentRoute() === '/diff' && (typeof diffState?.unifiedDiff !== 'string' || (!diffState.conversationId && diffState.readOnlyProjectDiff !== true))) {
    const url = new URL(location.href);
    url.searchParams.set('webRoute', '/');
    history.replaceState(history.state, '', url);
  }
  let restoreRouteRequested = false;
  const initialRestoreTarget = currentRoute() === '/extension/panel/new' ? '/' : currentRoute();
  let restoringInitialRoute = currentRoute() !== '/';
  let submittedThread;
  const startupRequestMethods = new Set([
    'initialize', 'config/read', 'configRequirements/read', 'model/list', 'collaborationMode/list',
    'account/read', 'account/rateLimits/read', 'thread/list', 'thread/read', 'thread/loaded/list',
    'thread/resume', 'skills/list', 'mcpServerStatus/list', 'app/list', 'plugin/list',
    'experimentalFeature/list', 'externalAgentConfig/detect',
  ]);
  const startupMessageTypes = new Set([
    'ready', 'webview-ready', 'persisted-atom-sync-request', 'persisted-atom-update',
    'vscode-capn-rpc-connect', 'vscode-capn-rpc-message', 'vscode-capn-rpc-disconnect',
    'worker-request', 'worker-request-cancel', 'thread-prewarm-start', 'log-message',
    'browser-use-session-route-capture',
  ]);
  function canQueueStartup(message) {
    if (message.type === 'mcp-request') return startupRequestMethods.has(message.request?.method);
    if (message.type === 'mcp-notification') return message.request?.method === 'initialized';
    return startupMessageTypes.has(message.type);
  }
  function currentRoute() {
    const url = new URL(location.href);
    return url.searchParams.get('webRoute') || url.pathname;
  }
  function rememberRoute(path) {
    const url = new URL(location.href);
    const previousRoute = currentRoute();
    url.searchParams.set('webRoute', path);
    url.searchParams.delete('initialRoute');
    history.replaceState(history.state, '', url);
    ui?.updateRoute(path, previousRoute);
  }
  function rememberDiff(value) {
    if (typeof value?.unifiedDiff !== 'string' || (!value.conversationId && !value.readOnlyProjectDiff)) return;
    diffState = value;
    try { const serialized = JSON.stringify(value); if (serialized.length <= 2 * 1024 * 1024) sessionStorage.setItem(diffStateKey, serialized); } catch {}
  }
  function navigate(path, routeState) {
    if (path === '/extension/panel/new') path = '/';
    if (path === '/diff') { routeState ||= diffState; rememberDiff(routeState); }
    restoringInitialRoute = false;
    rememberRoute(path);
    window.postMessage({ type: 'navigate-to-route', path, ...(routeState ? { state: routeState } : {}) }, location.origin);
  }
  function chatFilter() { return new URL(location.href).searchParams.get('projectChats') || null; }
  function setChatFilter(directory) {
    const url = new URL(location.href);
    if (directory) url.searchParams.set('projectChats', directory); else url.searchParams.delete('projectChats');
    history.replaceState(history.state, '', url);
    navigate('/');
  }
  const attachments = modules.createAttachmentState({
    currentRoute,
    getProjectDirectory: () => projectDirectory,
    showFeature: message => ui.showFeature(message),
  });
  const drafts = modules.createDraftState({
    currentRoute,
    isRecovering: () => connection?.recovering,
    send: message => connection.postMessage(message),
    onRestored() {
      ui.showFeature('连接已恢复，未自动重发任务。');
      ui.showAttachmentRecoveryNotice('连接已恢复。');
    },
  });
  modules.onNativeRoute = path => {
    if (restoringInitialRoute && path !== initialRestoreTarget
      && !(path.startsWith('/settings') && initialRestoreTarget.startsWith('/settings'))) return;
    restoringInitialRoute = false;
    if (submittedThread && path === `/local/${submittedThread}`) {
      attachments.moveContext(path);
      submittedThread = undefined;
    }
    rememberRoute(path);
  };
  const api = {
    postMessage(message) {
      if (!message || typeof message !== 'object' || Array.isArray(message) || typeof message.type !== 'string') return false;
      drafts.record(message);
      const filter = chatFilter();
      if (filter && message.type === 'mcp-request' && message.request?.method === 'thread/list') {
        message = { ...message, request: { ...message.request, params: { ...message.request.params, cwd: filter } } };
      }
      if (filter && message.type === 'mcp-request' && message.request?.method === 'thread/search') message = { ...message, localProjectDirectory: filter };
      if ((message.type === 'ready' || message.type === 'webview-ready') && !restoreRouteRequested) {
        restoreRouteRequested = true;
        if (restoringInitialRoute) message = { ...message, localRoute: currentRoute() === '/extension/panel/new' ? '/' : currentRoute(), ...(currentRoute() === '/diff' && diffState ? { localRouteState: diffState } : {}) };
      }
      return connection.postMessage(message);
    },
    getState() { return state; },
    setState(value) {
      state = value;
      localStorage.setItem(storageKey, JSON.stringify(value));
      return value;
    },
  };
  // This must be available synchronously before the original plugin script.
  window.acquireVsCodeApi = () => api;
  connection = modules.createConnection({
    canQueueStartup,
    onMessage(message) {
      if (message.type === 'local-feature-unavailable') { ui.showFeature(message.message || '此功能暂时无法在浏览器中使用。'); return; }
      if (message.type === 'local-file-preview') { ui.showFilePreview(message); return; }
      if (message.type === 'local-attachment-picker') { ui.showAttachmentPicker(message); return; }
      if (!connection.connected) return;
      attachments.acknowledgeTurn(message);
      if (message.type === 'persisted-atom-sync') message = drafts.restore(message);
      if (message.type === 'persisted-atom-updated') message = drafts.acknowledge(message);
      if (message.type === 'new-chat') rememberRoute('/');
      if (message.type === 'navigate-to-route' && typeof message.path === 'string' && message.path.startsWith('/')) {
        if (message.path === '/diff') rememberDiff(message.state);
        rememberRoute(message.path);
      }
      window.postMessage(message, location.origin);
    },
    onSent(message) {
      attachments.recordTurn(message);
      if (message.type === 'mcp-request' && message.request?.method === 'turn/start') submittedThread = message.request.params?.threadId;
    },
    onStatus: (text, retry) => ui.updateStatus(text, retry),
    onReady: () => ui.showAttachmentRecoveryNotice(),
    onRecovering: () => ui.closeLocalDialogs(),
    onReload: () => location.reload(),
    onBackup: () => ui.showDraftBackup(),
    saveRecovery: () => drafts.saveRecovery(),
    hasPendingDrafts: () => drafts.hasPending(),
  });
  ui = modules.createUi({
    isConnected: () => connection.connected,
    retryConnection: () => connection.retryConnection(),
    postMessage: message => api.postMessage(message),
    navigate,
    currentRoute,
    chatFilter, setChatFilter,
    addContextFile: file => window.postMessage({ type: 'add-context-file', file }, location.origin),
    setProjectDirectory(directory) { if (typeof directory === 'string' && directory) projectDirectory = directory; },
    attachments, drafts,
    reload: () => connection.reload(),
  });
  window.addEventListener('click', event => {
    const control = event.target?.closest?.('button[aria-label]');
    if (!control || control.disabled || !/移除|删除|remove/i.test(control.getAttribute('aria-label') || '')) return;
    attachments.removeFromControl(control);
  }, true);
  ui.initialize();
  connection.start();
})();
