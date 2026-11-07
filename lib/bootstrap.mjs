// Shapes used by the installed Codex VS Code extension's webview host.
export function parseAppServerVersion(initializeResult) {
  const userAgent = initializeResult?.userAgent;
  return typeof userAgent === 'string' ? /^.+?\/(\S+)/.exec(userAgent)?.[1] ?? null : null;
}

export function createBootstrapMessages(initializeResult, options = {}) {
  return [
    {
      type: 'chat-font-settings',
      chatFontSize: options.chatFontSize ?? null,
      chatCodeFontSize: options.chatCodeFontSize ?? null,
    },
    {
      type: 'codex-app-server-initialized',
      hostId: 'local',
      transport: 'stdio',
      appServerVersion: parseAppServerVersion(initializeResult),
      installedCodexVersion: null,
      isSnapshot: true,
    },
    { type: 'custom-prompts-updated', prompts: options.prompts ?? [] },
    { type: 'persisted-atom-sync', state: options.persistedAtomState ?? {} },
    {
      type: 'request-user-input-auto-resolution-snapshot',
      hostId: 'local',
      pendingRequests: [],
    },
  ];
}

export function toWebviewAppServerFrame(message) {
  if (Object.hasOwn(message, 'id')) {
    if (typeof message.method === 'string') {
      return { type: 'mcp-request', hostId: 'local', request: message };
    }
    return {
      type: 'mcp-response',
      hostId: 'local',
      message: { id: message.id, result: message.result, error: message.error },
    };
  }
  return {
    type: 'mcp-notification',
    hostId: 'local',
    method: message.method,
    params: message.params,
  };
}

export function createFetchSuccess(requestId, value) {
  return {
    type: 'fetch-response',
    responseType: 'success',
    requestId,
    status: 200,
    headers: {},
    bodyJsonString: JSON.stringify(value),
  };
}

export function createFetchError(requestId, error) {
  return {
    type: 'fetch-response',
    responseType: 'error',
    requestId,
    status: 433,
    error: error instanceof Error ? error.message : String(error),
  };
}
