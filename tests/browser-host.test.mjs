import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { BrowserHost } from '../lib/host.mjs';
import { createThreadProjectAssignmentsAdapter } from '../lib/rpc-services.mjs';

class FakeBackend extends EventEmitter {
  constructor(handleRequest = async () => ({})) {
    super();
    this.initializeResult = {
      userAgent: 'codex_webview_local/0.164.0 (Windows)',
      codexHome: 'C:\\Users\\fixture\\.codex',
      platformFamily: 'windows',
      platformOs: 'windows',
    };
    this.handleRequest = handleRequest;
    this.calls = [];
    this.responses = [];
    this.notifications = [];
  }

  request(method, params) {
    this.calls.push({ method, params });
    return this.handleRequest(method, params);
  }

  respond(id, result, error) {
    this.responses.push({ id, result, error });
  }

  writeMessage(message) { this.notifications.push(message); }
}

function fixture(backend = new FakeBackend(), options = {}) {
  const host = new BrowserHost({
    backend,
    extension: { directory: 'C:\\fixture\\codex-extension' },
    projectDirectory: 'D:\\Code\\fixture-project',
    ...options,
  });
  const messages = [];
  const send = message => messages.push(message);
  host.attach(send);
  return { host, backend, messages, send };
}

function deferred() {
  let resolve;
  const promise = new Promise(accept => { resolve = accept; });
  return { promise, resolve };
}

for (const kind of ['commandExecution', 'fileChange']) {
  test(`${kind} approval reaches the browser and its answer keeps the native request ID`, async () => {
    const { host, backend, messages, send } = fixture();
    const request = {
      id: `approval-${kind}-7`,
      method: `item/${kind}/requestApproval`,
      params: {
        threadId: 'thread-1',
        turnId: 'turn-2',
        itemId: 'item-3',
        startedAtMs: 1,
        ...(kind === 'commandExecution' ? { command: 'node --version' } : {}),
      },
    };

    backend.emit('request', request);
    assert.deepEqual(messages, [{ type: 'mcp-request', hostId: 'local', request }]);

    await host.handle({
      type: 'mcp-response',
      response: { id: request.id, result: { decision: 'accept' } },
    }, send);
    assert.deepEqual(backend.responses, [{
      id: request.id,
      result: { decision: 'accept' },
      error: undefined,
    }]);
  });
}

test('agent text deltas reach each browser as flat MCP notifications in order', () => {
  const { host, backend, messages } = fixture();
  const otherMessages = [];
  host.attach(message => otherMessages.push(message));
  const deltas = ['正在', '读取项目', '。'];
  for (const delta of deltas) {
    backend.emit('notification', {
      method: 'item/agentMessage/delta',
      params: { threadId: 'thread-1', turnId: 'turn-2', itemId: 'item-3', delta },
    });
  }
  const expected = deltas.map(delta => ({
    type: 'mcp-notification',
    hostId: 'local',
    method: 'item/agentMessage/delta',
    params: { threadId: 'thread-1', turnId: 'turn-2', itemId: 'item-3', delta },
  }));
  assert.deepEqual(messages, expected);
  assert.deepEqual(otherMessages, expected);
  assert.equal(messages.map(message => message.params.delta).join(''), '正在读取项目。');
});

test('two browser clients can reuse a request ID while replies complete out of order', async () => {
  const first = deferred();
  const second = deferred();
  const backend = new FakeBackend((_method, params) => params.threadId === 'first'
    ? first.promise : second.promise);
  const { host, send, messages } = fixture(backend);
  const otherMessages = [];
  const otherSend = message => otherMessages.push(message);
  host.attach(otherSend);

  const firstRequest = host.handle({
    type: 'mcp-request',
    request: { id: 1, method: 'thread/read', params: { threadId: 'first' } },
  }, send);
  const secondRequest = host.handle({
    type: 'mcp-request',
    request: { id: 1, method: 'thread/read', params: { threadId: 'second' } },
  }, otherSend);

  second.resolve({ thread: { id: 'second' } });
  await secondRequest;
  assert.deepEqual(messages, []);
  assert.deepEqual(otherMessages, [{
    type: 'mcp-response', hostId: 'local',
    message: { id: 1, result: { thread: { id: 'second' } } },
  }]);

  first.resolve({ thread: { id: 'first' } });
  await firstRequest;
  assert.deepEqual(messages, [{
    type: 'mcp-response', hostId: 'local',
    message: { id: 1, result: { thread: { id: 'first' } } },
  }]);
  assert.equal(otherMessages.length, 1);
});

test('frontend initialization reuses the existing native initialization result', async () => {
  const backend = new FakeBackend(() => {
    throw new Error('The native connection must not initialize twice.');
  });
  const { host, send, messages } = fixture(backend);
  await host.handle({
    type: 'mcp-request',
    request: { id: 'browser-init', method: 'initialize', params: { clientInfo: { name: 'webview', version: '1' } } },
  }, send);
  assert.deepEqual(backend.calls, []);
  assert.equal(messages.length, 1);
  assert.equal(messages[0].message.id, 'browser-init');
  assert.equal(messages[0].message.result, backend.initializeResult);
});

test('an active writer resume failure becomes a correlated browser error without throwing', async () => {
  const conflict = Object.assign(new Error('thread locked-thread already has an active writer'), { code: -32000 });
  const backend = new FakeBackend(async () => { throw conflict; });
  const { host, send, messages } = fixture(backend);
  await assert.doesNotReject(host.handle({
    type: 'mcp-request',
    request: { id: 'resume-9', method: 'thread/resume', params: { threadId: 'locked-thread' } },
  }, send));
  assert.deepEqual(messages, [{
    type: 'mcp-response',
    hostId: 'local',
    message: { id: 'resume-9', error: { code: -32000, message: conflict.message } },
  }]);
});

test('global state round trips through the webview fetch bodyJsonString envelope', async () => {
  const { host, send, messages } = fixture();
  const value = { text: '下一条消息', project: 'D:\\Code\\fixture-project' };
  await host.handle({
    type: 'fetch', requestId: 'set-state',
    url: 'vscode://codex/set-global-state',
    body: JSON.stringify({ key: 'composer-draft', value }),
  }, send);
  await host.handle({
    type: 'fetch', requestId: 'get-state',
    url: 'vscode://codex/get-global-state',
    body: JSON.stringify({ key: 'composer-draft' }),
  }, send);

  const responses = messages.filter(message => message.type === 'fetch-response');
  assert.equal(responses.length, 2);
  for (const [index, id] of ['set-state', 'get-state'].entries()) {
    assert.equal(responses[index].type, 'fetch-response');
    assert.equal(responses[index].responseType, 'success');
    assert.equal(responses[index].requestId, id);
    assert.equal(responses[index].status, 200);
    assert.equal(typeof responses[index].bodyJsonString, 'string');
  }
  assert.deepEqual(JSON.parse(responses[0].bodyJsonString), { success: true });
  assert.deepEqual(JSON.parse(responses[1].bodyJsonString), { value });
});

test('thread prewarming uses the native thread/start method and preserves the browser response ID', async () => {
  const result = { thread: { id: 'prewarmed-thread' } };
  const { host, backend, messages, send } = fixture(new FakeBackend(async () => result));
  const params = { cwd: 'D:\\Code\\fixture-project', model: 'fixture-model' };
  await host.handle({ type: 'thread-prewarm-start', request: { id: 'prewarm-1', params }, hostId: 'local' }, send);
  assert.deepEqual(backend.calls, [{ method: 'thread/start', params }]);
  assert.deepEqual(messages, [{ type: 'mcp-response', hostId: 'local', message: { id: 'prewarm-1', result } }]);

  backend.handleRequest = async () => { throw Object.assign(new Error('Fixture failure'), { code: -32000 }); };
  await host.handle({ type: 'thread-prewarm-start', request: { id: 'prewarm-2', params } }, send);
  assert.deepEqual(messages[1].message, { id: 'prewarm-2', error: { code: -32000, message: 'Fixture failure' } });
});

test('a prewarm notification arriving before its response stays hidden until the first turn', async () => {
  const prewarm = deferred();
  const hidden = { id: 'prewarmed-thread', cwd: 'D:\\Code\\fixture-project' };
  const ordinary = { id: 'ordinary-thread' };
  const backend = new FakeBackend(async method => {
    if (method === 'thread/start') return prewarm.promise;
    if (method === 'thread/list') return { data: [hidden, ordinary], nextCursor: null };
    return { turn: { id: 'turn-1' } };
  });
  const { host, messages, send } = fixture(backend);
  const pending = host.handle({ type: 'thread-prewarm-start', request: { id: 'prewarm-1', params: {} } }, send);
  backend.emit('notification', { method: 'thread/started', params: { thread: hidden } });
  backend.emit('notification', { method: 'thread/started', params: { thread: ordinary } });
  assert.deepEqual(messages, []);
  prewarm.resolve({ thread: hidden });
  await pending;
  assert.equal(messages[0].type, 'mcp-response');
  assert.deepEqual(messages[1], { type: 'mcp-notification', hostId: 'local', method: 'thread/started', params: { thread: ordinary } });
  messages.length = 0;
  await host.handle({ type: 'mcp-request', request: { id: 'list-1', method: 'thread/list', params: {} } }, send);
  assert.deepEqual(messages.pop().message.result, { data: [ordinary], nextCursor: null });
  await host.handle({ type: 'mcp-request', request: { id: 'turn-1', method: 'turn/start', params: { threadId: hidden.id } } }, send);
  assert.deepEqual(messages[0], { type: 'mcp-notification', hostId: 'local', method: 'thread/started', params: { thread: hidden } });
  assert.equal(messages[1].type, 'mcp-response');
  await host.handle({ type: 'mcp-request', request: { id: 'turn-2', method: 'turn/start', params: { threadId: hidden.id } } }, send);
  assert.equal(messages.filter(message => message.method === 'thread/started').length, 1);
});

test('late native prewarm notifications are suppressed and only unused prewarms expire', async () => {
  const unused = { id: 'unused-prewarm' };
  const used = { id: 'used-prewarm' };
  const backend = new FakeBackend(async (method, params) => method === 'thread/start'
    ? { thread: params.fixtureThread } : {});
  const { host, messages, send } = fixture(backend, { prewarmTtlMs: 20 });
  await host.handle({ type: 'thread-prewarm-start', request: { id: 'prewarm-unused', params: { fixtureThread: unused } } }, send);
  await host.handle({ type: 'thread-prewarm-start', request: { id: 'prewarm-used', params: { fixtureThread: used } } }, send);
  messages.length = 0;
  await host.handle({ type: 'mcp-request', request: { id: 'turn-used', method: 'turn/start', params: { threadId: used.id } } }, send);
  backend.emit('notification', { method: 'thread/started', params: { thread: used } });
  backend.emit('notification', { method: 'thread/started', params: { thread: unused } });
  assert.deepEqual(messages.filter(message => message.method === 'thread/started').map(message => message.params.thread.id), [used.id]);
  await new Promise(resolve => setTimeout(resolve, 40));
  assert.deepEqual(backend.calls.filter(call => call.method === 'thread/delete'), [{ method: 'thread/delete', params: { threadId: unused.id } }]);
  assert.equal(host.prewarmedThreads.size, 0);
});

test('failed prewarming releases unrelated buffered thread notifications', async () => {
  const prewarm = deferred();
  const backend = new FakeBackend(async () => {
    await prewarm.promise;
    throw new Error('Fixture prewarm failure');
  });
  const { host, messages, send } = fixture(backend);
  const pending = host.handle({ type: 'thread-prewarm-start', request: { id: 'failed-prewarm', params: {} } }, send);
  const ordinary = { id: 'ordinary-thread' };
  backend.emit('notification', { method: 'thread/started', params: { thread: ordinary } });
  prewarm.resolve();
  await pending;
  assert.equal(messages[0].message.error.message, 'Fixture prewarm failure');
  assert.deepEqual(messages[1].params, { thread: ordinary });
  assert.equal(host.pendingPrewarmStarts, 0);
  assert.deepEqual(host.queuedThreadStarted, []);
});

test('browser notifications reach the native connection without initializing it again', async () => {
  const { host, backend, send } = fixture();
  await host.handle({ type: 'mcp-notification', request: { method: 'initialized' } }, send);
  await host.handle({ type: 'mcp-notification', request: { method: 'fixture/notification', params: { enabled: true }, trace: 'renderer' } }, send);
  assert.deepEqual(backend.notifications, [{ method: 'fixture/notification', params: { enabled: true } }]);
});

test('persisted atoms synchronize, broadcast updates to both browsers, delete and reset', async () => {
  const saved = [];
  const { host, messages, send } = fixture(undefined, {
    persistedAtomState: { theme: 'dark' },
    persistPersistedAtomState: async state => saved.push(state),
  });
  const otherMessages = [];
  const otherSend = message => otherMessages.push(message);
  host.attach(otherSend);
  await host.handle({ type: 'persisted-atom-sync-request' }, send);
  assert.deepEqual(messages.pop(), { type: 'persisted-atom-sync', state: { theme: 'dark' } });
  assert.deepEqual(otherMessages, []);
  await host.handle({ type: 'persisted-atom-update', key: 'theme', value: 'light' }, send);
  const update = { type: 'persisted-atom-updated', key: 'theme', value: 'light', deleted: false };
  assert.deepEqual(messages.pop(), update);
  assert.deepEqual(otherMessages.pop(), update);
  await host.handle({ type: 'ready' }, send);
  assert.deepEqual(messages.find(frame => frame.type === 'persisted-atom-sync').state, { theme: 'light' });
  messages.length = 0;
  await host.handle({ type: 'persisted-atom-update', key: 'theme', deleted: true }, send);
  assert.deepEqual(messages.pop(), { type: 'persisted-atom-updated', key: 'theme', value: null, deleted: true });
  await host.handle({ type: 'persisted-atom-reset' }, send);
  assert.deepEqual(messages.pop(), { type: 'persisted-atom-sync', state: {} });
  assert.deepEqual(saved, [{ theme: 'light' }, {}, {}]);
});

test('persisted record updates respect native merge guards, timestamps and bounded history', async () => {
  const { host, messages, send } = fixture(undefined, { persistedAtomState: {
    legacy: { old: { time: 10 }, existing: { time: 20 }, remove: { time: 25 } },
  } });
  await host.handle({ type: 'persisted-atom-update', key: 'history', value: 'ignored', recordUpdate: {
    legacyStorageKey: 'legacy', timestampField: 'time', maxEntries: 3,
    entries: {
      old: { value: { time: 1 } },
      existing: { createOnly: true, value: { time: 99 } },
      absent: { updateOnly: true, value: { time: 99 } },
      remove: { delete: true, expectedValue: { time: 25 } },
      newest: { value: { time: 30 } },
      extra: { value: { time: 40 } },
    },
  } }, send);
  assert.deepEqual(messages.pop().value, { existing: { time: 20 }, newest: { time: 30 }, extra: { time: 40 } });
  await host.handle({ type: 'persisted-atom-update', key: 'numbers', recordUpdate: {
    entries: { old: { value: 1 }, retained: { value: 10 }, latest: { value: 20 } },
    minNumericValue: 5, maxBytes: Buffer.byteLength('{"latest":20}', 'utf8'),
  } }, send);
  assert.deepEqual(messages.pop().value, { latest: 20 });
});

test('persisted writes complete in order before another browser receives a sync snapshot', async () => {
  const firstWrite = deferred();
  const saved = [];
  const { host, messages, send } = fixture(undefined, {
    persistPersistedAtomState: async state => {
      saved.push(state);
      if (saved.length === 1) await firstWrite.promise;
    },
  });
  const first = host.handle({ type: 'persisted-atom-update', key: 'first', value: 1 }, send);
  const second = host.handle({ type: 'persisted-atom-update', key: 'second', value: 2 }, send);
  const sync = host.handle({ type: 'persisted-atom-sync-request' }, send);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(saved, [{ first: 1 }]);
  assert.deepEqual(messages, []);
  firstWrite.resolve();
  await Promise.all([first, second, sync]);
  assert.deepEqual(saved, [{ first: 1 }, { first: 1, second: 2 }]);
  assert.deepEqual(messages.at(-1), { type: 'persisted-atom-sync', state: { first: 1, second: 2 } });
});

test('native new-chat requests reach the original sidebar flow and settings use their original route', async () => {
  const { host, messages, send } = fixture();
  await host.handle({ type: 'open-vscode-command', command: 'chatgpt.newChat' }, send);
  await host.handle({ type: 'open-vscode-command', command: 'chatgpt.newCodexPanel' }, send);
  await host.handle({ type: 'show-settings', section: 'general' }, send);
  await host.handle({ type: 'navigate-in-new-editor-tab', path: '/local/thread-1' }, send);
  for (const frame of messages.slice(0, 2)) {
    assert.deepEqual(frame, { type: 'new-chat' });
  }
  assert.deepEqual(messages.slice(2), [
    { type: 'navigate-to-route', path: '/settings/general', state: { section: 'general' } },
    { type: 'navigate-to-route', path: '/local/thread-1' },
  ]);
});

test('sidebar route restoration follows draft bootstrap and rejects external routes', async () => {
  const { host, messages, send } = fixture();
  await host.handle({ type: 'ready', localRoute: '/settings/general-settings' }, send);
  const bootstrap = messages.findIndex(frame => frame.type === 'persisted-atom-sync');
  const navigation = messages.findIndex(frame => frame.type === 'navigate-to-route');
  assert.ok(bootstrap >= 0 && navigation > bootstrap);
  assert.deepEqual(messages[navigation], { type: 'navigate-to-route', path: '/settings/general-settings', replace: true });
  messages.length = 0;
  await host.handle({ type: 'ready', localRoute: '//other-computer.invalid/' }, send);
  assert.ok(!messages.some(frame => frame.type === 'navigate-to-route'));
});

test('accepted thread membership persists, broadcasts native updates and survives host restart and atom reset', async () => {
  let saved;
  const { host, messages, send } = fixture(undefined, { persistPersistedAtomState: async state => { saved = state; } });
  const otherMessages = [];
  host.attach(message => otherMessages.push(message));
  const service = createThreadProjectAssignmentsAdapter({
    readMemberships: () => host.readThreadProjectMemberships(),
    updateMemberships: (updates, onlyUnassigned) => host.updateThreadProjectMemberships(updates, onlyUnassigned),
  });
  const assignment = { projectKind: 'local', projectId: 'vscode-fixture-project' };
  assert.deepEqual(await service.setMembership({ threadId: 'accepted-thread', assignment, projectless: false }),
    [{ threadId: 'accepted-thread', assignment: null, projectless: false }]);
  const update = { type: 'thread-project-memberships-updated', memberships: {
    'accepted-thread': { assignment, projectless: false },
  } };
  assert.deepEqual(messages.pop(), update);
  assert.deepEqual(otherMessages.pop(), update);
  assert.deepEqual(await service.readMemberships(), { assignments: { 'accepted-thread': assignment }, projectlessThreadIds: [] });
  assert.deepEqual(host.readApplicationState('thread-project-assignments'), { 'accepted-thread': assignment });
  await service.assignIfUnassigned([{ threadId: 'accepted-thread', assignment: null, projectless: true }]);
  assert.deepEqual((await service.readMemberships()).assignments, { 'accepted-thread': assignment });
  await host.writeSetting('theme', 'dark');
  const restored = fixture(undefined, { persistedAtomState: saved }).host;
  assert.deepEqual(restored.readThreadProjectMemberships(), await service.readMemberships());
  assert.deepEqual(restored.readSettings(), { theme: 'dark' });
  await host.handle({ type: 'persisted-atom-reset' }, send);
  assert.deepEqual(host.readThreadProjectMemberships(), restored.readThreadProjectMemberships());
  assert.deepEqual(host.readSettings(), { theme: 'dark' });
  await host.handle({ type: 'persisted-atom-sync-request' }, send);
  assert.deepEqual(messages.at(-1), { type: 'persisted-atom-sync', state: {} });
});

test('thread membership updates preserve independent assignment/projectless values and reject invalid records', async () => {
  const { host } = fixture();
  const service = createThreadProjectAssignmentsAdapter({
    readMemberships: () => host.readThreadProjectMemberships(),
    updateMemberships: (updates, onlyUnassigned) => host.updateThreadProjectMemberships(updates, onlyUnassigned),
  });
  const assignment = { projectKind: 'local', projectId: 'fixture' };
  await service.setAssignment({ threadId: 'thread-1', assignment });
  await service.setProjectless({ threadId: 'thread-1', projectless: true });
  assert.deepEqual(await service.readMemberships(), { assignments: { 'thread-1': assignment }, projectlessThreadIds: ['thread-1'] });
  await service.restoreMemberships([{ threadId: 'thread-1', assignment: null, projectless: true }]);
  assert.deepEqual(await service.readMemberships(), { assignments: {}, projectlessThreadIds: ['thread-1'] });
  await assert.rejects(service.setMembership({ threadId: 'thread-2', assignment: undefined, projectless: false }), /assignment is invalid/);
  await assert.rejects(service.setMembership({ threadId: 'thread-2', assignment, projectless: 'true' }), /boolean/);
});

test('config reads follow the selected project and reconcile stale composer choices before replying', async () => {
  const { host, backend, send, messages } = fixture(new FakeBackend(async () => ({ config: {
    model: 'fixture-model', model_reasoning_effort: 'xhigh', model_provider: 'custom',
  } })), { persistedAtomState: { 'composer-recent-model-configurations-v1': [
    { model: 'fixture-model', reasoningEffort: 'low', serviceTier: null },
  ] } });
  host.projectDirectory = 'D:\\Code\\selected';
  await host.handle({ type: 'mcp-request', request: { id: 8, method: 'config/read', params: { includeLayers: false } } }, send);
  assert.deepEqual(backend.calls, [{ method: 'config/read', params: { includeLayers: false, cwd: host.projectDirectory } }]);
  assert.equal(host.readPersistedAtomSnapshot()['composer-recent-model-configurations-v1'][0].reasoningEffort, 'xhigh');
  assert.equal(messages[0].type, 'persisted-atom-updated');
  assert.equal(messages[1].message.id, 8);
  await host.handle({ type: 'persisted-atom-update', key: 'composer-recent-model-configurations-v1',
    value: [{ model: 'fixture-model', reasoningEffort: 'low', serviceTier: null }] }, send);
  await host.handle({ type: 'mcp-request', request: { id: 9, method: 'config/read', params: {} } }, send);
  assert.equal(host.readPersistedAtomSnapshot()['composer-recent-model-configurations-v1'][0].reasoningEffort, 'low');
});

test('explicit per-turn model settings are forwarded unchanged after adopting shared defaults', async () => {
  const { host, backend, send } = fixture();
  await host.syncComposerConfig({ model: 'fixture-model', model_reasoning_effort: 'xhigh' });
  const params = { threadId: 'chosen-thread', model: 'fixture-model', effort: 'medium', serviceTier: 'fast', input: [] };
  await host.handle({ type: 'mcp-request', request: { id: 10, method: 'turn/start', params } }, send);
  assert.deepEqual(backend.calls, [{ method: 'turn/start', params }]);
});

test('shared editor settings ignore stale web overrides and writes update their source', async () => {
  const shared = { followUpQueueMode: 'steer' };
  const writes = [];
  const settingsSource = {
    definition(key) {
      if (key !== 'followUpQueueMode') throw new Error('Unknown setting');
      return { hostStorage: { kind: 'configuration' }, agentAccess: 'read-write' };
    },
    validate(key, value) { assert.equal(key, 'followUpQueueMode'); assert.ok(['queue', 'steer'].includes(value)); return value; },
    async read(key, options) {
      assert.equal(options.projectDirectory, 'D:\\Code\\fixture-project');
      return { effective: options.settingsOverrides[key] ?? shared[key], configured: shared[key] };
    },
    async write(key, value) { writes.push({ key, value }); shared[key] = value; },
  };
  const { host, send } = fixture(undefined, { settingsSource, persistedAtomState: {
    'codex-local-browser-host-state': { settings: { followUpQueueMode: 'queue', oldRemovedSetting: true } },
  } });
  try {
    assert.deepEqual(await host.readSetting('followUpQueueMode'), { effective: 'steer', configured: 'steer' });
    await host.writeSetting('followUpQueueMode', 'queue');
    assert.deepEqual(writes, [{ key: 'followUpQueueMode', value: 'queue' }]);
    assert.equal(host.readSettings().followUpQueueMode, undefined);
    assert.deepEqual(await host.readSetting('followUpQueueMode'), { effective: 'queue', configured: 'queue' });
  } finally { host.detach(send); }
});

test('external setting changes notify subscriptions and agent reads receive real definitions', async () => {
  let configured = 'inline';
  const definition = { key: 'reviewDelivery', agentAccess: 'read-write', hostStorage: { kind: 'configuration' } };
  const settingsSource = {
    definition() { return definition; },
    async readAll() { return { values: { reviewDelivery: configured }, configuredValues: { reviewDelivery: configured } }; },
    async readForAgent() { return { filePath: null, settings: { reviewDelivery: configured },
      effectiveSettings: { reviewDelivery: configured }, definitions: [definition] }; },
  };
  const { host, send } = fixture(undefined, { settingsSource });
  const seen = [];
  const unsubscribe = host.subscribeSetting('reviewDelivery', value => seen.push(value));
  try {
    await host.refreshSettings();
    configured = 'newThread';
    await host.refreshSettings();
    await host.refreshSettings();
    assert.deepEqual(seen, [{ effective: 'inline', configured: 'inline' }, { effective: 'newThread', configured: 'newThread' }]);
    assert.equal((await host.readSettingsForAgent()).definitions[0].key, 'reviewDelivery');
  } finally { unsubscribe(); host.detach(send); }
});

test('native show-diff requests open the original diff route with the thread and project context', async t => {
  const { host, backend, send, messages } = fixture();
  t.after(() => host.close());
  const unifiedDiff = 'diff --git a/file.ts b/file.ts\n--- a/file.ts\n+++ b/file.ts\n@@ -1 +1 @@\n-old\n+new\n';
  const cwd = 'D:\\Code\\fixture-project';
  await host.handle({ type: 'show-diff', conversationId: 'diff-thread', unifiedDiff, cwd }, send);
  assert.deepEqual(messages, [{ type: 'navigate-to-route', path: '/diff', state: { unifiedDiff, conversationId: 'diff-thread', cwd } }]);
  assert.deepEqual(backend.calls, []);
});

test('ready restores a read-only project diff after bootstrap and drops invalid route state', async t => {
  const { host, backend, send, messages } = fixture();
  t.after(() => host.close());
  const state = { unifiedDiff: '--- a/file.ts\n+++ b/file.ts\n', cwd: 'D:\\Code\\fixture-project', readOnlyProjectDiff: true };
  await host.handle({ type: 'ready', localRoute: '/diff', localRouteState: state }, send);
  const restored = messages.at(-1);
  assert.deepEqual(restored, { type: 'navigate-to-route', path: '/diff', replace: true, state });
  assert.ok(messages.findIndex(message => message.type === 'persisted-atom-sync') < messages.length - 1);
  messages.length = 0;
  await host.handle({ type: 'ready', localRoute: '/diff', localRouteState: { ...state, unifiedDiff: 42 } }, send);
  assert.deepEqual(messages.at(-1), { type: 'navigate-to-route', path: '/diff', replace: true });
  messages.length = 0;
  await host.handle({ type: 'ready', localRoute: '/settings/general-settings', localRouteState: state }, send);
  assert.deepEqual(messages.at(-1), { type: 'navigate-to-route', path: '/settings/general-settings', replace: true });
  assert.deepEqual(backend.calls, []);
});

test('project thread search fills a page and follows platform path case rules', async t => {
  const project = process.platform === 'win32' ? 'D:\\Code\\fixture-project' : '/work/Code/fixture-project';
  const firstMatch = { thread: { id: 'match-1',
    cwd: process.platform === 'win32' ? 'd:/CODE/fixture-project/' : project + '/' }, snippet: 'first result' };
  const secondMatch = { thread: { id: 'match-2', cwd: project }, snippet: 'second result' };
  const other = { thread: { id: 'other',
    cwd: process.platform === 'win32' ? 'D:\\Code\\other-project' : '/work/code/fixture-project' } };
  const pages = {
    first: { data: [other, firstMatch], nextCursor: 'page-2' },
    'page-2': { data: [other], nextCursor: 'page-3' },
    'page-3': { data: [secondMatch], nextCursor: 'page-4' },
  };
  const backend = new FakeBackend(async (method, params) => {
    assert.equal(method, 'thread/search');
    return pages[params.cursor || 'first'];
  });
  const { host, send, messages } = fixture(backend);
  t.after(() => host.close());
  await host.handle({ type: 'mcp-request', localProjectDirectory: project,
    request: { id: 'project-search', method: 'thread/search', params: { query: 'source', limit: 2 } } }, send);
  assert.deepEqual(messages, [{ type: 'mcp-response', hostId: 'local', message: {
    id: 'project-search', result: { data: [firstMatch, secondMatch], nextCursor: 'page-4' },
  } }]);
  assert.deepEqual(backend.calls.map(call => call.params), [
    { query: 'source', limit: 2 },
    { query: 'source', limit: 1, cursor: 'page-2' },
    { query: 'source', limit: 1, cursor: 'page-3' },
  ]);
});

test('project thread search stops repeated cursors and leaves an unfiltered search response intact', async t => {
  const other = { thread: { id: 'other', cwd: 'D:\\Code\\other-project' } };
  const result = { data: [other], nextCursor: 'repeated-cursor' };
  const backend = new FakeBackend(async () => result);
  const { host, send, messages } = fixture(backend);
  t.after(() => host.close());
  await host.handle({ type: 'mcp-request', localProjectDirectory: 'D:\\Code\\fixture-project',
    request: { id: 'filtered-search', method: 'thread/search', params: { query: 'source', limit: 2 } } }, send);
  assert.equal(backend.calls.length, 2);
  assert.deepEqual(messages[0].message.result, { data: [], nextCursor: null });
  await host.handle({ type: 'mcp-request', request: { id: 'all-search', method: 'thread/search', params: { query: 'source', limit: 2 } } }, send);
  assert.deepEqual(messages[1].message.result, result);
  assert.equal(backend.calls.length, 3);
});
