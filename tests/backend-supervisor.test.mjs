import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { BackendSupervisor } from '../lib/backend-supervisor.mjs';

const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(check) {
  for (let index = 0; index < 100; index++) {
    if (check()) return;
    await pause(5);
  }
  assert.fail('Recovery condition did not complete.');
}

class FakeBackend extends EventEmitter {
  constructor({ failStart = false, closeWait = Promise.resolve(), handle = async () => ({}) } = {}) {
    super();
    this.failStart = failStart;
    this.closeWait = closeWait;
    this.handle = handle;
    this.calls = [];
    this.closeCalls = 0;
    this.initializeResult = { userAgent: 'fixture' };
  }
  async start() { if (this.failStart) throw new Error('fixture failed startup'); return this.initializeResult; }
  async request(method, params) { this.calls.push({ method, params }); return this.handle(method, params); }
  async close() { this.closeCalls++; await this.closeWait; this.emit('closed'); }
  respond() {}
  writeMessage() {}
}

function fixture(t, factory, options = {}) {
  const children = [];
  const supervisor = new BackendSupervisor({ createBackend(backendOptions) {
    const child = factory(children.length, backendOptions);
    children.push(child);
    return child;
  }, retryDelays: [5, 5], startupTimeoutMs: 200, ...options });
  t.after(() => supervisor.close());
  return { supervisor, children };
}

test('unexpected exit restores the backend and forwards only current-generation notifications', async t => {
  const { supervisor, children } = fixture(t, () => new FakeBackend());
  const events = [];
  supervisor.on('notification', event => events.push(event));
  await supervisor.start();
  children[0].emit('closed');
  await until(() => children.length === 2 && supervisor.state === 'ready');
  children[0].emit('notification', { method: 'stale' });
  children[1].emit('notification', { method: 'current' });
  assert.deepEqual(events, [{ method: 'current' }]);
  assert.equal(supervisor.generation, 2);
  assert.equal(children[0].closeCalls, 1);
});

test('duplicate failure events never create duplicate replacement writers', async t => {
  const { supervisor, children } = fixture(t, () => new FakeBackend());
  await supervisor.start();
  children[0].emit('backendError', new Error('fixture'));
  children[0].emit('closed');
  children[0].emit('backendError', new Error('fixture again'));
  await until(() => supervisor.state === 'ready' && children.length === 2);
  await pause(20);
  assert.equal(children.length, 2);
});

test('a replacement waits until the owned previous process finishes closing', async t => {
  let finishClose;
  const closeWait = new Promise(resolve => { finishClose = resolve; });
  const { supervisor, children } = fixture(t, index => new FakeBackend(index === 0 ? { closeWait } : {}));
  await supervisor.start();
  children[0].emit('backendError', new Error('fixture'));
  await pause(25);
  assert.equal(children.length, 1);
  assert.equal(supervisor.state, 'recovering');
  finishClose();
  await until(() => supervisor.state === 'ready' && children.length === 2);
});

test('recovery uses the latest committed project after the previous child closes', async t => {
  const launches = [];
  let committedProject = 'project-a';
  let finishClose;
  const closeWait = new Promise(resolve => { finishClose = resolve; });
  const { supervisor, children } = fixture(t, (index, options) => {
    launches.push(options);
    return new FakeBackend(index === 0 ? { closeWait } : {});
  }, { executable: 'fixture-codex', cwd: 'stale-initial-project', env: { FIXTURE: 'value' },
    getCwd: () => committedProject });
  await supervisor.start();
  children[0].emit('closed');
  committedProject = 'project-b';
  finishClose();
  await until(() => supervisor.state === 'ready' && children.length === 2);
  assert.deepEqual(launches, [
    { executable: 'fixture-codex', cwd: 'project-a', env: { FIXTURE: 'value' } },
    { executable: 'fixture-codex', cwd: 'project-b', env: { FIXTURE: 'value' } },
  ]);
});

test('a pending project switch cannot change recovery cwd before commit', async t => {
  const launches = [];
  const project = { committed: 'project-a', pending: 'project-a' };
  const { supervisor, children } = fixture(t, (_, options) => {
    launches.push(options.cwd);
    return new FakeBackend();
  }, { getCwd: () => project.committed });
  await supervisor.start();
  project.pending = 'project-b';
  children[0].emit('closed');
  await until(() => supervisor.state === 'ready' && children.length === 2);
  assert.deepEqual(launches, ['project-a', 'project-a']);
  project.committed = project.pending;
  children[1].emit('closed');
  await until(() => supervisor.state === 'ready' && children.length === 3);
  assert.deepEqual(launches, ['project-a', 'project-a', 'project-b']);
});

test('recovery waits for a delayed project commit before creating its replacement child', async t => {
  const launches = [];
  let committedProject = 'project-a';
  let finishCommit;
  let projectSwitch = Promise.resolve();
  let lookups = 0;
  const { supervisor, children } = fixture(t, (_, options) => {
    launches.push(options.cwd);
    return new FakeBackend();
  }, { async getCwd() {
    lookups++;
    await projectSwitch;
    return committedProject;
  } });
  await supervisor.start();
  projectSwitch = new Promise(resolve => { finishCommit = resolve; });
  children[0].emit('closed');
  await until(() => lookups === 2);
  assert.equal(children.length, 1);
  assert.equal(supervisor.state, 'recovering');
  committedProject = 'project-b';
  finishCommit();
  await until(() => supervisor.state === 'ready' && children.length === 2);
  assert.deepEqual(launches, ['project-a', 'project-b']);
});

test('stopping during an asynchronous recovery directory lookup prevents a late child', async t => {
  let lookups = 0;
  let finishLookup;
  const lookup = new Promise(resolve => { finishLookup = resolve; });
  const { supervisor, children } = fixture(t, () => new FakeBackend(), {
    getCwd() { return ++lookups === 1 ? 'project-a' : lookup; },
  });
  await supervisor.start();
  children[0].emit('closed');
  await until(() => lookups === 2);
  await supervisor.close();
  finishLookup('project-b');
  await pause(20);
  assert.equal(children.length, 1);
  assert.equal(supervisor.generation, 1);
  assert.equal(supervisor.state, 'stopped');
});

test('manual retries supersede pending directory lookups without creating duplicate writers', async t => {
  let lookups = 0;
  let finishLookup;
  const lookup = new Promise(resolve => { finishLookup = resolve; });
  const { supervisor, children } = fixture(t, () => new FakeBackend(), {
    getCwd() { return ++lookups === 1 ? 'project-a' : lookup; },
  });
  await supervisor.start();
  children[0].emit('closed');
  await until(() => lookups === 2);
  await Promise.all([supervisor.retry(), supervisor.retry()]);
  await until(() => lookups === 4);
  finishLookup('project-b');
  await until(() => supervisor.state === 'ready' && children.length === 2);
  await pause(20);
  assert.equal(children.length, 2);
  assert.equal(supervisor.generation, 2);
  assert.equal(supervisor.attempt, 1);
});

test('asynchronous directory lookup failures use the bounded recovery budget', async t => {
  let lookups = 0;
  const { supervisor, children } = fixture(t, () => new FakeBackend(), {
    async getCwd() { lookups++; throw new Error('directory lookup failed'); },
  });
  await assert.rejects(supervisor.start(), /directory lookup failed/);
  await until(() => supervisor.state === 'failed');
  assert.equal(lookups, 3);
  assert.equal(children.length, 0);
  assert.equal(supervisor.generation, 3);
});

test('a stalled directory lookup times out and a late result cannot start a child', async t => {
  let finishLookup;
  const lookup = new Promise(resolve => { finishLookup = resolve; });
  const { supervisor, children } = fixture(t, () => new FakeBackend(), {
    getCwd: () => lookup, startupTimeoutMs: 15,
  });
  await assert.rejects(supervisor.start(), /初始化超时/);
  await until(() => supervisor.state === 'failed');
  assert.equal(children.length, 0);
  assert.equal(supervisor.generation, 3);
  finishLookup('project-b');
  await pause(20);
  assert.equal(children.length, 0);
  assert.equal(supervisor.state, 'failed');
});

test('an in-flight turn is rejected once and is never retried on the replacement backend', async t => {
  let rejectTurn;
  const { supervisor, children } = fixture(t, index => new FakeBackend(index === 0 ? {
    handle: () => new Promise((_, reject) => { rejectTurn = reject; }),
  } : {}));
  await supervisor.start();
  const turn = supervisor.request('turn/start', { threadId: 'fixture' });
  const rejected = assert.rejects(turn, /lost reply/);
  children[0].emit('backendError', new Error('lost transport'));
  rejectTurn(new Error('lost reply'));
  await rejected;
  await assert.rejects(supervisor.request('turn/start', {}), error => error.code === -32002);
  await until(() => supervisor.state === 'ready' && children.length === 2);
  assert.equal(children[0].calls.length, 1);
  assert.equal(children[1].calls.length, 0);
});

test('repeated startup failure exhausts a bounded budget and allows a manual retry', async t => {
  let broken = true;
  const { supervisor, children } = fixture(t, () => new FakeBackend({ failStart: broken }));
  await assert.rejects(supervisor.start(), /failed startup/);
  await until(() => supervisor.state === 'failed');
  assert.equal(children.length, 3);
  await pause(20);
  assert.equal(children.length, 3);
  broken = false;
  await supervisor.retry();
  await until(() => supervisor.state === 'ready');
  assert.equal(children.length, 4);
});

test('stopping during pending automatic recovery cancels replacement startup', async t => {
  const { supervisor, children } = fixture(t, () => new FakeBackend(), { retryDelays: [50] });
  await supervisor.start();
  children[0].emit('closed');
  await supervisor.close();
  await pause(75);
  assert.equal(children.length, 1);
  assert.equal(supervisor.state, 'stopped');
});

test('a stuck initialization times out, closes the owned child, and stops after its retry budget', async t => {
  const { supervisor, children } = fixture(t, () => new FakeBackend(), {
    initialize: () => new Promise(() => {}), retryDelays: [], startupTimeoutMs: 15,
  });
  await assert.rejects(supervisor.start(), /初始化超时/);
  assert.equal(supervisor.state, 'failed');
  assert.equal(children[0].closeCalls, 1);
});

test('manual recovery during child cleanup invalidates the previous automatic retry timer', async t => {
  let finishClose;
  const closeWait = new Promise(resolve => { finishClose = resolve; });
  const { supervisor, children } = fixture(t, index => new FakeBackend(index === 0
    ? { closeWait } : { failStart: true }), { retryDelays: [25] });
  await supervisor.start();
  children[0].emit('backendError', new Error('fixture'));
  const retried = supervisor.retry();
  finishClose();
  await retried;
  await until(() => supervisor.state === 'failed');
  await pause(60);
  assert.equal(children.length, 3);
  assert.equal(supervisor.state, 'failed');
});

test('a backend which crashes immediately after every ready state exhausts its budget', async t => {
  const { supervisor, children } = fixture(t, () => new FakeBackend(), { stableAfterMs: 1000 });
  supervisor.on('state', state => {
    if (state.state === 'ready') setTimeout(() => supervisor.active?.emit('closed'), 1);
  });
  await supervisor.start();
  await until(() => supervisor.state === 'failed');
  assert.equal(children.length, 3);
});

test('a backend factory failure also uses bounded automatic retries', async t => {
  let calls = 0;
  const { supervisor } = fixture(t, () => { calls++; throw new Error('constructor failed'); });
  await assert.rejects(supervisor.start(), /constructor failed/);
  await until(() => supervisor.state === 'failed');
  assert.equal(calls, 3);
});
