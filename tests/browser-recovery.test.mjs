import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { browserSource as source } from './helpers/browser-source.mjs';
const recoveryKey = 'codex-local-connection-recovery';

function boot({ session = new Map(), route = '/local/thread-one', online = true, socketFailures = 0 } = {}) {
  let now = 0;
  let nextTimer = 1;
  let reloads = 0;
  let socketAttempts = 0;
  const timers = new Map();
  const sockets = [];
  const posted = [];
  const windowListeners = new Map();
  function on(listeners, type, callback) { const list = listeners.get(type) || []; list.push(callback); listeners.set(type, list); }
  function fire(listeners, type, event = {}) { for (const callback of listeners.get(type) || []) callback(event); }
  const elements = [];
  class Element {
    constructor(tag) { this.tag = tag; this.listeners = new Map(); this.children = []; this.attributes = {}; this.dataset = {}; this.classList = {
      add: (...tokens) => { this.className = [...new Set([...(this.className || '').split(/\s+/).filter(Boolean), ...tokens])].join(' '); },
      contains: token => (this.className || '').split(/\s+/).includes(token),
      toggle: (token, enabled) => { const values = new Set((this.className || '').split(/\s+/).filter(Boolean)); if (enabled) values.add(token); else values.delete(token); this.className = [...values].join(' '); },
    }; this.hidden = false; this.open = false; this.textContent = ''; elements.push(this); }
    setAttribute(key, value) { this.attributes[key] = value; }
    addEventListener(type, callback) { on(this.listeners, type, callback); }
    append(...children) { this.children.push(...children); }
    replaceChildren(...children) { this.children = children; }
    showModal() { this.open = true; }
    close() { if (!this.open) return; this.open = false; fire(this.listeners, 'close'); }
    remove() { this.removed = true; }
    click() { fire(this.listeners, 'click'); }
    scrollIntoView() {}
  }
  class Socket {
    static OPEN = 1;
    constructor(url) {
      if (socketAttempts++ < socketFailures) throw new Error('WebSocket SecurityError');
      this.url = url; this.readyState = 0; this.listeners = new Map(); this.sent = []; sockets.push(this);
    }
    addEventListener(type, callback) { on(this.listeners, type, callback); }
    send(value) { if (this.readyState !== 1) throw new Error('socket closed'); this.sent.push(JSON.parse(value)); }
    close() { if (this.readyState === 3) return; this.readyState = 3; fire(this.listeners, 'close'); }
    open() { this.readyState = 1; fire(this.listeners, 'open'); }
    message(value) { fire(this.listeners, 'message', { data: JSON.stringify(value) }); }
    fire(type) { fire(this.listeners, type); }
  }
  const root = new Element('root');
  const document = {
    documentElement: { dataset: {} }, body: new Element('body'), listeners: new Map(), visibilityState: 'visible',
    addEventListener(type, callback) { on(this.listeners, type, callback); },
    createElement(tag) { return new Element(tag); },
    getElementById(id) { return id === 'root' ? root : null; },
    querySelector(selector) { return selector === '.codex-local-toolbar' ? elements.find(element => element.className === 'codex-local-toolbar') : null; },
    querySelectorAll() { return elements.filter(element => element.tag === 'dialog' && element.open); },
  };
  const location = new URL(`http://192.168.183.95:3210/?initialRoute=${encodeURIComponent(route)}`);
  location.reload = () => { reloads += 1; };
  location.assign = value => { location.href = new URL(value, location).href; };
  const sandbox = {
    WebSocket: Socket, URL, AbortController, console, Date: class extends Date { static now() { return now; } },
    crypto: { randomUUID() { return 'test-id'; } }, navigator: { onLine: online }, document, location,
    setTimeout(callback, delay = 0) { const id = nextTimer++; timers.set(id, { at: now + delay, callback }); return id; },
    clearTimeout(id) { timers.delete(id); },
    localStorage: { getItem() { return null; }, setItem() {}, removeItem() {} },
    sessionStorage: { getItem(key) { return session.get(key) ?? null; }, setItem(key, value) { session.set(key, value); }, removeItem(key) { session.delete(key); } },
    history: { state: null, replaceState(_state, _title, url) { location.href = url.href; } },
    fetch: async () => ({ ok: true, json: async () => ({ root: 'D:\\Code', directory: 'D:\\Code\\example' }) }),
    addEventListener(type, callback) { on(windowListeners, type, callback); },
    postMessage(message) { posted.push(JSON.parse(JSON.stringify(message))); },
  };
  sandbox.window = sandbox;
  vm.runInNewContext(source, sandbox);
  function advance(milliseconds) {
    const end = now + milliseconds;
    for (let count = 0; count < 1000; count += 1) {
      const first = [...timers].filter(([, timer]) => timer.at <= end).sort((a, b) => a[1].at - b[1].at || a[0] - b[0])[0];
      if (!first) break;
      const [id, timer] = first;
      timers.delete(id);
      now = timer.at;
      timer.callback();
    }
    now = end;
  }
  function ready(socket = sockets.at(-1), generation = 1) { socket.open(); socket.message({ type: 'local-connection-state', state: 'ready', generation }); }
  return { sandbox, sockets, posted, elements, document, root, session, advance, ready, get reloads() { return reloads; },
    get socketAttempts() { return socketAttempts; },
    fireWindow(type, event) { fire(windowListeners, type, event); },
    fireDocument(type, event) { fire(document.listeners, type, event); },
    timerCallbacks() { return [...timers.values()].map(timer => timer.callback); },
    mount() { fire(document.listeners, 'DOMContentLoaded'); },
  };
}

test('disconnected turns are rejected and never queued or replayed after reconnect', () => {
  const browser = boot();
  const api = browser.sandbox.acquireVsCodeApi();
  api.postMessage({ type: 'ready' });
  browser.ready();
  const first = browser.sockets[0];
  assert.deepEqual(first.sent, [{ type: 'ready', localRoute: '/local/thread-one' }]);
  const turn = { type: 'mcp-request', request: { id: 7, method: 'turn/start', params: { input: 'once' } } };
  assert.equal(api.postMessage(turn), true);
  first.close();
  assert.equal(api.postMessage(turn), false);
  browser.advance(1000);
  const reconnect = browser.sockets[1];
  browser.ready(reconnect);
  browser.advance(0);
  assert.equal(browser.reloads, 1);
  assert.equal(first.sent.filter(frame => frame.request?.method === 'turn/start').length, 1);
  assert.equal(reconnect.sent.filter(frame => frame.request?.method === 'turn/start').length, 0);
});

test('legacy bookmarks keep their route until the native sidebar restores it', () => {
  const browser = boot({ route: '/local/thread-one' });
  const location = browser.sandbox.location;
  assert.equal(location.searchParams.get('webRoute'), '/local/thread-one');
  assert.equal(location.searchParams.has('initialRoute'), false);
  const nativeRoute = browser.sandbox.CodexWebModules.onNativeRoute;
  nativeRoute('/');
  assert.equal(location.searchParams.get('webRoute'), '/local/thread-one');
  const api = browser.sandbox.acquireVsCodeApi();
  api.postMessage({ type: 'browser-use-session-route-capture', conversationId: '01a1ada0-48b6-7fd1-b608-d9662addc70f' });
  assert.equal(location.searchParams.get('webRoute'), '/local/thread-one');
  api.postMessage({ type: 'ready' });
  browser.ready();
  assert.equal(browser.sockets[0].sent.find(frame => frame.type === 'ready').localRoute, '/local/thread-one');
  nativeRoute('/local/thread-one');
  nativeRoute('/');
  assert.equal(location.searchParams.get('webRoute'), '/');
  assert.equal(location.searchParams.has('initialRoute'), false);
});

test('initial connection queues bootstrap and prewarm but rejects turns and configuration writes', () => {
  const browser = boot();
  const api = browser.sandbox.acquireVsCodeApi();
  assert.equal(api.postMessage({ type: 'ready' }), true);
  assert.equal(api.postMessage({ type: 'thread-prewarm-start', request: { id: 1, method: 'thread/start', params: {} } }), true);
  assert.equal(api.postMessage({ type: 'mcp-request', request: { id: 2, method: 'config/read', params: {} } }), true);
  for (const method of ['turn/start', 'turn/steer', 'turn/interrupt', 'config/value/write', 'config/batchWrite', 'thread/archive', 'thread/rollback']) {
    assert.equal(api.postMessage({ type: 'mcp-request', request: { id: method, method, params: {} } }), false);
  }
  browser.ready();
  assert.deepEqual(browser.sockets[0].sent.map(frame => frame.request?.method || frame.type), ['ready', 'thread/start', 'config/read']);
});

test('reconnect uses backoff and online resumes immediately', () => {
  const browser = boot();
  browser.ready();
  browser.sockets[0].close();
  browser.advance(999);
  assert.equal(browser.sockets.length, 1);
  browser.advance(1);
  assert.equal(browser.sockets.length, 2);
  browser.sockets[1].close();
  browser.advance(1999);
  assert.equal(browser.sockets.length, 2);
  browser.fireWindow('online');
  browser.advance(0);
  assert.equal(browser.sockets.length, 3);
});

test('a browser reporting offline can still connect to a reachable LAN computer', () => {
  const browser = boot({ online: false });
  browser.mount();
  const api = browser.sandbox.acquireVsCodeApi();
  assert.equal(browser.sockets.length, 1);
  assert.equal(api.postMessage({ type: 'ready' }), true);
  browser.ready();
  assert.equal(browser.root.inert, false);
  assert.equal(browser.document.documentElement.dataset.codexConnectionState, 'ready');
  assert.deepEqual(browser.sockets[0].sent, [{ type: 'ready', localRoute: '/local/thread-one' }]);
});

test('offline Internet events probe a live LAN connection and only actual failures start recovery', () => {
  const browser = boot();
  browser.mount();
  browser.ready();
  const socket = browser.sockets[0];
  browser.sandbox.navigator.onLine = false;
  browser.fireWindow('offline');
  assert.equal(socket.readyState, 1);
  assert.equal(browser.root.inert, false);
  assert.deepEqual(socket.sent.at(-1), { type: 'local-bridge-ping', id: 1 });
  socket.message({ type: 'local-bridge-pong', id: 1 });
  browser.advance(10000);
  assert.equal(socket.readyState, 1);
  assert.equal(browser.sockets.length, 1);
  socket.close();
  assert.equal(browser.root.inert, true);
  const api = browser.sandbox.acquireVsCodeApi();
  assert.equal(api.postMessage({ type: 'mcp-request', request: { method: 'turn/start' } }), false);
  browser.advance(999);
  assert.equal(browser.sockets.length, 1);
  browser.advance(1);
  assert.equal(browser.sockets.length, 2);
  browser.sockets[1].close();
  browser.advance(1999);
  assert.equal(browser.sockets.length, 2);
  browser.advance(1);
  assert.equal(browser.sockets.length, 3);
});

test('WebSocket constructor failures show retry status and recover with backoff without replaying tasks', () => {
  const browser = boot({ socketFailures: 2 });
  browser.mount();
  const status = browser.elements.find(element => element.className === 'codex-connection-status');
  assert.equal(browser.socketAttempts, 1);
  assert.equal(browser.sockets.length, 0);
  assert.match(status.children[0].textContent, /自动重连/);
  assert.equal(status.children[1].hidden, false);
  assert.equal(browser.root.inert, true);
  const api = browser.sandbox.acquireVsCodeApi();
  assert.equal(api.postMessage({ type: 'mcp-request', request: { method: 'turn/start' } }), false);
  const staleRetries = browser.timerCallbacks();
  browser.advance(999);
  assert.equal(browser.socketAttempts, 1);
  browser.advance(1);
  assert.equal(browser.socketAttempts, 2);
  browser.advance(1999);
  assert.equal(browser.socketAttempts, 2);
  browser.advance(1);
  assert.equal(browser.socketAttempts, 3);
  assert.equal(browser.sockets.length, 1);
  for (const callback of staleRetries) callback();
  assert.equal(browser.socketAttempts, 3);
  browser.ready();
  browser.advance(0);
  assert.equal(browser.reloads, 1);
  assert.equal(browser.sockets[0].sent.some(frame => frame.request?.method === 'turn/start'), false);
});

test('handshake timeout replaces a socket even when its close handshake stays pending', () => {
  const browser = boot();
  const first = browser.sockets[0];
  first.close = () => { first.readyState = 2; };
  browser.advance(15000);
  assert.equal(first.readyState, 2);
  browser.advance(1000);
  assert.equal(browser.sockets.length, 2);
  const replacement = browser.sockets[1];
  first.fire('close');
  first.fire('error');
  first.message({ type: 'local-connection-state', state: 'ready', generation: 999 });
  browser.ready(replacement);
  browser.advance(0);
  assert.equal(browser.reloads, 1);
  assert.equal(browser.sockets.length, 2);
});

test('foreground and online events reuse a live transport while the backend is recovering or failed', () => {
  for (const state of ['recovering', 'failed']) {
    const browser = boot();
    browser.ready();
    const first = browser.sockets[0];
    first.message({ type: 'local-connection-state', state, generation: 1 });
    for (let index = 0; index < 3; index += 1) {
      browser.fireDocument('visibilitychange');
      browser.fireWindow('online');
      browser.advance(0);
    }
    assert.equal(browser.sockets.length, 1, state);
    assert.equal(first.readyState, 1);
    assert.equal(browser.sandbox.acquireVsCodeApi().postMessage({ type: 'mcp-request', request: { method: 'turn/start' } }), false);
    first.message({ type: 'local-connection-state', state: 'ready', generation: 2 });
    browser.advance(400);
    assert.equal(browser.reloads, 1);
    assert.equal(first.sent.filter(frame => frame.request?.method === 'turn/start').length, 0);
  }
});

test('foreground events during the initial handshake do not replace a connecting socket', () => {
  const browser = boot();
  browser.fireWindow('online');
  browser.fireDocument('visibilitychange');
  browser.advance(0);
  assert.equal(browser.sockets.length, 1);
  assert.equal(browser.sockets[0].readyState, 0);
  assert.equal(browser.sandbox.acquireVsCodeApi().postMessage({ type: 'ready' }), true);
  browser.ready();
  assert.deepEqual(browser.sockets[0].sent, [{ type: 'ready', localRoute: '/local/thread-one' }]);
});

test('manual replacement closes the old transport and ignores its callbacks and timers', async () => {
  const browser = boot();
  browser.mount();
  browser.ready();
  const first = browser.sockets[0];
  browser.advance(20000);
  const staleTimers = browser.timerCallbacks();
  first.message({ type: 'local-connection-state', state: 'stopped', generation: 1 });
  const status = browser.elements.find(element => element.className === 'codex-connection-status');
  await status.children[1].listeners.get('click')[0]();
  browser.advance(0);
  assert.equal(first.readyState, 3);
  const replacement = browser.sockets[1];
  replacement.open();
  replacement.message({ type: 'local-connection-state', state: 'starting', generation: 2 });
  const text = status.children[0].textContent;
  first.fire('open');
  first.fire('error');
  first.fire('close');
  first.message({ type: 'local-connection-state', state: 'ready', generation: 999 });
  first.message({ type: 'local-bridge-pong', id: 1 });
  for (const callback of staleTimers) callback();
  assert.equal(replacement.readyState, 1);
  assert.equal(browser.sockets.length, 2);
  assert.equal(browser.reloads, 0);
  assert.equal(status.children[0].textContent, text);
  replacement.message({ type: 'local-connection-state', state: 'ready', generation: 2 });
  browser.advance(400);
  assert.equal(browser.reloads, 1);
});

test('pagehide releases the transport and a restored page opens exactly one new connection', () => {
  const browser = boot();
  browser.ready();
  const first = browser.sockets[0];
  browser.fireWindow('pagehide');
  assert.equal(first.readyState, 3);
  browser.advance(60000);
  assert.equal(browser.sockets.length, 1);
  browser.fireWindow('pageshow', { persisted: true });
  browser.advance(0);
  assert.equal(browser.sockets.length, 2);
  assert.equal(browser.sockets[1].readyState, 0);
  browser.fireDocument('visibilitychange');
  browser.advance(0);
  assert.equal(browser.sockets.length, 2);
});

test('invalid protocol JSON values close the current socket without crashing the browser bridge', () => {
  for (const value of [null, [], 7, true, 'message']) {
    const browser = boot();
    browser.ready();
    assert.doesNotThrow(() => browser.sockets[0].message(value));
    assert.equal(browser.sockets[0].readyState, 3);
    assert.equal(browser.sandbox.document.documentElement.dataset.codexConnectionState, 'waiting');
    assert.equal(browser.posted.length, 0);
  }
});

test('backend recovery blocks interaction and late composer drafts survive the page refresh', () => {
  const browser = boot();
  browser.mount();
  browser.ready();
  const socket = browser.sockets[0];
  socket.message({ type: 'local-connection-state', state: 'recovering', generation: 1 });
  assert.equal(browser.root.inert, true);
  const status = browser.elements.find(element => element.className === 'codex-connection-status');
  assert.equal(status.hidden, false);
  assert.match(status.children[0].textContent, /正在恢复/);
  browser.advance(100);
  socket.message({ type: 'local-connection-state', state: 'ready', generation: 2 });
  browser.advance(150);
  const draft = { prompt: { document: { type: 'doc', content: [{ type: 'text', text: '刚输入的草稿' }] } }, pullRequestChecks: [] };
  assert.equal(browser.sandbox.acquireVsCodeApi().postMessage({ type: 'persisted-atom-update', key: 'composer-prompt-drafts-v2', recordUpdate: { entries: { 'thread-one': { value: draft } } } }), false);
  browser.advance(149);
  assert.equal(browser.reloads, 0);
  browser.advance(1);
  assert.equal(browser.reloads, 1);
  assert.deepEqual(JSON.parse(browser.session.get(recoveryKey)).drafts['composer-prompt-drafts-v2'].entries['thread-one'].value, draft);
});

test('recovery merges only pending draft entries and honors newer timestamped server values', () => {
  const session = new Map([[recoveryKey, JSON.stringify({ time: 0, route: '/local/thread-one', drafts: {
    'composer-prompt-drafts-v2': { entries: { 'thread-one': { value: { prompt: 'local draft' } } } },
    'composer-retained-documents-v1': { timestampField: 'time', entries: { 'thread-one': { value: { time: 1, prompt: 'older local' } } } },
    theme: { entries: { value: { value: 'light' } } },
  } })]]);
  const browser = boot({ session });
  browser.ready();
  browser.sockets[0].message({ type: 'persisted-atom-sync', state: {
    theme: 'dark', 'composer-prompt-drafts-v2': { other: { prompt: 'another device' } },
    'composer-retained-documents-v1': { 'thread-one': { time: 2, prompt: 'newer server' } },
  } });
  const state = browser.posted.find(frame => frame.type === 'persisted-atom-sync').state;
  assert.deepEqual(state['composer-prompt-drafts-v2'], { other: { prompt: 'another device' }, 'thread-one': { prompt: 'local draft' } });
  assert.equal(state['composer-retained-documents-v1']['thread-one'].prompt, 'newer server');
  assert.equal(state.theme, 'dark');
  const restored = browser.sockets[0].sent.filter(frame => frame.type === 'persisted-atom-update');
  assert.equal(restored.length, 1);
  assert.equal(restored[0].key, 'composer-prompt-drafts-v2');
});

test('acknowledged drafts do not override a newer server draft after reconnect', () => {
  const browser = boot();
  browser.ready();
  const draft = { prompt: 'confirmed' };
  browser.sandbox.acquireVsCodeApi().postMessage({ type: 'persisted-atom-update', key: 'composer-prompt-drafts-v2', recordUpdate: { entries: { 'thread-one': { value: draft } } } });
  browser.sockets[0].message({ type: 'persisted-atom-updated', key: 'composer-prompt-drafts-v2', value: { 'thread-one': draft } });
  browser.sockets[0].close();
  assert.deepEqual(JSON.parse(browser.session.get(recoveryKey)).drafts, {});
  const restored = boot({ session: browser.session });
  restored.ready();
  restored.sockets[0].message({ type: 'persisted-atom-sync', state: { 'composer-prompt-drafts-v2': { 'thread-one': { prompt: 'newer server' } } } });
  assert.equal(restored.posted.find(frame => frame.type === 'persisted-atom-sync').state['composer-prompt-drafts-v2']['thread-one'].prompt, 'newer server');
});

test('heartbeat detects a half-open connection and starts recovery', () => {
  const browser = boot();
  browser.ready();
  browser.advance(20000);
  assert.deepEqual(browser.sockets[0].sent.at(-1), { type: 'local-bridge-ping', id: 1 });
  browser.advance(10000);
  assert.equal(browser.sockets[0].readyState, 3);
  assert.equal(browser.sandbox.document.documentElement.dataset.codexConnectionState, 'waiting');
  browser.advance(1000);
  assert.equal(browser.sockets.length, 2);
});

test('unsupported feature notices and native file previews preserve payloads without blocking connected chat', () => {
  const browser = boot();
  browser.mount();
  browser.ready();
  browser.sockets[0].message({ type: 'local-feature-unavailable', feature: 'cloud.open', message: '此功能需要 VS Code。' });
  const notice = browser.elements.find(element => element.className === 'codex-feature-notice');
  assert.equal(notice.children[0].textContent, '此功能需要 VS Code。');
  assert.equal(browser.root.inert, false);
  notice.children[1].click();
  assert.equal(notice.hidden, true);
  let preview;
  browser.sandbox.CodexWebModules.nativeUi = {
    showPreview(options) { preview = options; },
  };
  browser.sockets[0].message({ type: 'local-file-preview', title: 'example.txt', path: 'D:\\Code\\example.txt', text: '<script>danger()</script>', line: 7 });
  assert.equal(preview.file.text, '<script>danger()</script>');
  assert.equal(preview.file.path, 'D:\\Code\\example.txt');
  assert.equal(preview.file.line, 7);
  assert.equal(browser.root.inert, false);
  preview.addContextFile({ label: 'example.txt', path: preview.file.path, fsPath: preview.file.path, startLine: 1, endLine: 1 });
  assert.deepEqual(browser.posted.at(-1), { type: 'add-context-file', file: { label: 'example.txt', path: 'D:\\Code\\example.txt', fsPath: 'D:\\Code\\example.txt', startLine: 1, endLine: 1 } });
  assert.equal(browser.sockets[0].sent.filter(frame => frame.request?.method === 'turn/start').length, 0);
});

test('attachment cancellation resolves once and disconnect closes the picker without replaying', () => {
  const browser = boot();
  browser.ready();
  browser.sockets[0].message({ type: 'local-attachment-picker', requestId: 'pick-1', options: { imagesOnly: true, allowMultiple: false } });
  const picker = browser.elements.find(element => element.className === 'codex-project-dialog codex-attachment-picker');
  assert.equal(picker.children[2].accept, 'image/*');
  assert.equal(picker.children[2].multiple, false);
  picker.close();
  assert.deepEqual(browser.sockets[0].sent.filter(frame => frame.type === 'local-attachment-picker-result'), [{ type: 'local-attachment-picker-result', requestId: 'pick-1', files: [] }]);
  browser.sockets[0].message({ type: 'local-attachment-picker', requestId: 'pick-2', options: {} });
  const second = browser.elements.filter(element => element.className === 'codex-project-dialog codex-attachment-picker').at(-1);
  browser.sockets[0].close();
  assert.equal(second.open, false);
  assert.equal(browser.sockets[0].sent.filter(frame => frame.requestId === 'pick-2').length, 0);
});

test('older draft acknowledgements and duplicate bootstrap snapshots retain the latest local edit', () => {
  const browser = boot();
  browser.ready();
  const api = browser.sandbox.acquireVsCodeApi();
  for (const prompt of ['first', 'second']) api.postMessage({ type: 'persisted-atom-update', key: 'composer-prompt-drafts-v2', recordUpdate: { entries: { 'thread-one': { value: { prompt } } } } });
  browser.sockets[0].message({ type: 'persisted-atom-updated', key: 'composer-prompt-drafts-v2', value: { 'thread-one': { prompt: 'first' } } });
  assert.equal(browser.posted.at(-1).value['thread-one'].prompt, 'second');
  browser.sockets[0].message({ type: 'persisted-atom-sync', state: { 'composer-prompt-drafts-v2': { 'thread-one': { prompt: 'first' } } } });
  assert.equal(browser.posted.at(-1).state['composer-prompt-drafts-v2']['thread-one'].prompt, 'second');
});

test('attachment upload sends binary File contents and returns the server items once', async () => {
  const browser = boot();
  browser.ready();
  const requests = [];
  browser.sandbox.fetch = async (url, options) => {
    requests.push({ url, options });
    return { ok: true, json: async () => ({ label: 'phone.txt', path: 'D:\\Code\\uploads\\phone.txt', fsPath: 'D:\\Code\\uploads\\phone.txt' }) };
  };
  browser.sockets[0].message({ type: 'local-attachment-picker', requestId: 'upload-1', options: { acceptedFileExtensions: ['txt'] } });
  const picker = browser.elements.find(element => element.className === 'codex-project-dialog codex-attachment-picker');
  const input = picker.children[2];
  const file = { name: 'phone.txt', size: 17 };
  input.files = [file];
  await input.listeners.get('change')[0]();
  assert.equal(input.accept, '.txt');
  assert.equal(requests[0].url, '/api/attachments?name=phone.txt');
  assert.equal(requests[0].options.body, file);
  assert.equal(requests[0].options.headers['Content-Type'], 'application/octet-stream');
  assert.deepEqual(browser.sockets[0].sent.filter(frame => frame.type === 'local-attachment-picker-result'), [{ type: 'local-attachment-picker-result', requestId: 'upload-1', files: [{ label: 'phone.txt', path: 'D:\\Code\\uploads\\phone.txt', fsPath: 'D:\\Code\\uploads\\phone.txt' }] }]);
  assert.equal(picker.open, false);
});

test('backend failed retry invokes the recovery endpoint without replaying app messages', async () => {
  const browser = boot();
  browser.mount();
  browser.ready();
  const requests = [];
  browser.sandbox.fetch = async (url, options) => { requests.push({ url, options }); return { ok: true }; };
  browser.sockets[0].message({ type: 'local-connection-state', state: 'failed', generation: 1 });
  const status = browser.elements.find(element => element.className === 'codex-connection-status');
  assert.equal(status.children[1].hidden, false);
  await status.children[1].listeners.get('click')[0]();
  assert.deepEqual(JSON.parse(JSON.stringify(requests)), [{ url: '/api/retry', options: { method: 'POST' } }]);
  assert.equal(browser.sockets[0].sent.filter(frame => frame.request?.method === 'turn/start').length, 0);
});

test('unavailable browser storage pauses refresh and offers the unsaved draft for copying', () => {
  const browser = boot();
  browser.ready();
  browser.sandbox.sessionStorage.setItem = () => { throw new Error('storage unavailable'); };
  browser.sandbox.acquireVsCodeApi().postMessage({ type: 'persisted-atom-update', key: 'composer-prompt-drafts-v2', recordUpdate: { entries: { 'thread-one': { value: { prompt: '请保留这段草稿' } } } } });
  browser.sockets[0].message({ type: 'local-connection-state', state: 'recovering', generation: 1 });
  browser.sockets[0].message({ type: 'local-connection-state', state: 'ready', generation: 2 });
  browser.advance(400);
  assert.equal(browser.reloads, 0);
  const backup = browser.elements.find(element => element.className === 'codex-project-dialog codex-draft-backup');
  assert.equal(backup.open, true);
  assert.equal(backup.children[2].value, '请保留这段草稿');
});

test('the unsaved draft stays available for copying when the connection drops again', () => {
  const browser = boot();
  browser.mount();
  browser.ready();
  browser.sandbox.sessionStorage.setItem = () => { throw new Error('storage unavailable'); };
  browser.sandbox.acquireVsCodeApi().postMessage({ type: 'persisted-atom-update', key: 'composer-prompt-drafts-v2', recordUpdate: { entries: { 'thread-one': { value: { prompt: '断网时仍能复制这段草稿' } } } } });
  browser.sockets[0].message({ type: 'local-connection-state', state: 'recovering', generation: 1 });
  browser.sockets[0].message({ type: 'local-connection-state', state: 'ready', generation: 2 });
  browser.advance(400);
  const backup = browser.elements.find(element => element.className === 'codex-project-dialog codex-draft-backup');
  assert.equal(backup.open, true);
  browser.sandbox.navigator.onLine = false;
  browser.fireWindow('offline');
  browser.advance(31000);
  assert.equal(browser.sockets[0].readyState, 3);
  assert.equal(browser.root.inert, true);
  assert.equal(browser.reloads, 0);
  assert.equal(backup.open, true);
  assert.equal(backup.children[2].readOnly, true);
  assert.equal(backup.children[2].value, '断网时仍能复制这段草稿');
});

const attachmentDraftKey = 'codex-local-attachment-drafts-v1';
const attachmentProject = 'D:\\Code\\example';
async function uploadForRecovery(browser, name = 'phone.txt') {
  const item = { label: name, path: `D:\\Code\\uploads\\${name}`, fsPath: `D:\\Code\\uploads\\${name}` };
  browser.sandbox.fetch = async () => ({ ok: true, json: async () => item });
  browser.sockets[0].message({ type: 'local-attachment-picker', requestId: `upload-${name}`, projectDirectory: attachmentProject, options: {} });
  const picker = browser.elements.filter(element => element.className === 'codex-project-dialog codex-attachment-picker').at(-1);
  const input = picker.children[2];
  input.files = [{ name, size: 15 }];
  await input.listeners.get('change')[0]();
  return item;
}

test('uploaded attachments survive refresh and restore through the original picker without another upload', async () => {
  const browser = boot();
  browser.ready();
  const file = await uploadForRecovery(browser, 'phone.png');
  const restored = boot({ session: browser.session });
  restored.ready();
  let uploadCount = 0;
  restored.sandbox.fetch = async () => { uploadCount += 1; throw new Error('unexpected upload'); };
  restored.sockets[0].message({ type: 'local-attachment-picker', requestId: 'restore-1', projectDirectory: attachmentProject, options: {} });
  const restore = restored.elements.find(element => element.tag === 'button' && element.textContent === '恢复附件');
  assert.ok(restore);
  restore.click();
  assert.equal(uploadCount, 0);
  assert.deepEqual(restored.sockets[0].sent.filter(frame => frame.type === 'local-attachment-picker-result'), [{ type: 'local-attachment-picker-result', requestId: 'restore-1', files: [file] }]);
  assert.equal(restored.sockets[0].sent.filter(frame => frame.request?.method === 'turn/start').length, 0);
});

test('successful turns clear attachment backups while failed turns retain them', async () => {
  const browser = boot();
  browser.ready();
  await uploadForRecovery(browser);
  const api = browser.sandbox.acquireVsCodeApi();
  api.postMessage({ type: 'mcp-request', request: { id: 'failed', method: 'turn/start', params: {} } });
  browser.sockets[0].message({ type: 'mcp-response', message: { id: 'failed', error: { message: 'failure' } } });
  assert.equal(Object.values(JSON.parse(browser.session.get(attachmentDraftKey)))[0].files.length, 1);
  api.postMessage({ type: 'mcp-request', request: { id: 'success', method: 'turn/start', params: {} } });
  browser.sockets[0].message({ type: 'mcp-response', message: { id: 'success', result: { turn: { id: 'turn-1' } } } });
  assert.deepEqual(JSON.parse(browser.session.get(attachmentDraftKey)), {});
});

test('native attachment removal also removes its recovery record', async () => {
  const browser = boot();
  browser.ready();
  await uploadForRecovery(browser);
  const chip = { textContent: 'phone.txt', querySelectorAll() { return []; } };
  const control = { disabled: false, getAttribute() { return '移除附件'; }, closest() { return chip; } };
  browser.fireWindow('click', { target: { closest() { return control; } } });
  assert.deepEqual(JSON.parse(browser.session.get(attachmentDraftKey)), {});
});

test('attachment backups stay with their project and unselected backups survive a different attachment submission', async () => {
  const browser = boot();
  browser.ready();
  await uploadForRecovery(browser, 'first.txt');
  await uploadForRecovery(browser, 'second.txt');
  const restored = boot({ session: browser.session });
  restored.ready();
  restored.sockets[0].message({ type: 'local-attachment-picker', requestId: 'different-project', projectDirectory: 'D:\\Code\\other', options: {} });
  assert.equal(restored.elements.filter(element => element.tag === 'button' && element.textContent === '恢复附件').length, 0);
  restored.sockets[0].message({ type: 'local-attachment-picker', requestId: 'same-project', projectDirectory: attachmentProject, options: {} });
  const second = restored.elements.find(element => element.tag === 'input' && element.attributes['aria-label'] === '恢复 second.txt');
  second.checked = false;
  restored.elements.find(element => element.tag === 'button' && element.textContent === '恢复附件').click();
  restored.sandbox.acquireVsCodeApi().postMessage({ type: 'mcp-request', request: { id: 'first-only', method: 'turn/start', params: {} } });
  restored.sockets[0].message({ type: 'mcp-response', message: { id: 'first-only', result: { turn: { id: 'turn-1' } } } });
  const remaining = Object.values(JSON.parse(restored.session.get(attachmentDraftKey)))[0].files;
  assert.deepEqual(remaining.map(file => file.label), ['second.txt']);
});
