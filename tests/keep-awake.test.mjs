import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { PassThrough, Writable } from 'node:stream';
import { spawn as spawnChild } from 'node:child_process';
import { createKeepAwake } from '../lib/keep-awake.mjs';

const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(check) {
  const deadline = Date.now() + 1000;
  while (!check()) { assert.ok(Date.now() < deadline, 'The sleep inhibitor did not reach its expected state.'); await pause(5); }
}

class Helper extends EventEmitter {
  constructor({ exitsOnInputEnd = true } = {}) {
    super();
    this.pid = 12345;
    this.exitCode = null;
    this.signalCode = null;
    this.killed = false;
    this.killCalls = [];
    this.stdout = new PassThrough();
    this.stderr = new PassThrough();
    this.stdin = new Writable({ write(_chunk, _encoding, callback) { callback(); } });
    this.stdin.once('finish', () => { if (exitsOnInputEnd) queueMicrotask(() => this.exit(0)); });
  }
  exit(code, signal = null) {
    if (this.exitCode !== null || this.signalCode !== null) return;
    this.exitCode = code;
    this.signalCode = signal;
    this.stdout.end();
    this.stderr.end();
    this.emit('exit', code, signal);
    this.emit('close', code, signal);
  }
  kill(signal = 'SIGTERM') {
    this.killed = true;
    this.killCalls.push(signal);
    queueMicrotask(() => this.exit(null, signal));
    return true;
  }
  unref() {}
}

function fixture(t, options = {}, helperOptions = {}) {
  const launches = [];
  const errors = [];
  const helper = new Helper(helperOptions);
  const keeper = createKeepAwake({ platform: 'win32',
    spawn(command, args, spawnOptions) { launches.push({ command, args, options: spawnOptions }); return helper; },
    logger: { error: (...args) => errors.push(args.join(' ')) },
    startupTimeoutMs: 100, shutdownTimeoutMs: 30, ...options });
  t.after(() => keeper.close());
  return { keeper, helper, launches, errors };
}

test('construction is idle, native acknowledgement gates readiness, and duplicate starts acquire only one request', async t => {
  const { keeper, helper, launches } = fixture(t);
  assert.deepEqual(keeper.snapshot(), { supported: true, active: false });
  assert.equal(launches.length, 0);
  const starting = keeper.start();
  const duplicate = keeper.start();
  await until(() => launches.length === 1);
  assert.equal(keeper.snapshot().active, false);
  helper.stdout.write('codex-keep-');
  await pause(5);
  assert.equal(keeper.snapshot().active, false);
  helper.stdout.write('awake-ready\n');
  await Promise.all([starting, duplicate]);
  assert.equal(keeper.snapshot().active, true);
  assert.equal(launches.length, 1);
  await keeper.close();
  assert.equal(keeper.snapshot().active, false);
  assert.equal(helper.stdin.writableEnded, true);
  assert.equal(helper.exitCode, 0);
  assert.equal(helper.killCalls.length, 0);
});

test('the hidden Windows helper requests system availability and releases it in a finally block', async t => {
  const { keeper, helper, launches } = fixture(t);
  const starting = keeper.start();
  await until(() => launches.length === 1);
  helper.stdout.write('codex-keep-awake-ready\n');
  await starting;
  const launch = launches[0];
  assert.match(launch.command, /powershell(?:\.exe)?$/i);
  assert.equal(launch.options.windowsHide, true);
  assert.equal(launch.options.shell ?? false, false);
  assert.equal(launch.options.stdio[0], 'pipe');
  const encodedIndex = launch.args.findIndex(value => value.toLowerCase() === '-encodedcommand');
  assert.ok(encodedIndex >= 0);
  const script = Buffer.from(launch.args[encodedIndex + 1], 'base64').toString('utf16le');
  assert.match(script, /SetThreadExecutionState/);
  assert.match(script, /2147483649/); // ES_CONTINUOUS | ES_SYSTEM_REQUIRED; display may turn off.
  assert.match(script, /finally[\s\S]*2147483648/);
  assert.match(script, /ReadLine/);
  assert.doesNotMatch(script, /SendKeys|mouse_event|SetCursorPos|powercfg|LockWorkStation|2147483651/i);
});

test('unsupported platforms never launch a Windows helper', async () => {
  for (const platform of ['linux', 'darwin']) {
    let spawns = 0;
    const keeper = createKeepAwake({ platform, spawn() { spawns++; throw new Error('unexpected helper'); } });
    await keeper.start();
    await keeper.close();
    assert.equal(spawns, 0);
    assert.deepEqual(keeper.snapshot(), { supported: false, active: false });
  }
});

test('an unavailable helper is reported without preventing the web service from starting', async t => {
  const { keeper, errors } = fixture(t, { spawn() { throw new Error('PowerShell unavailable'); } });
  await keeper.start();
  assert.equal(keeper.snapshot().active, false);
  assert.match(keeper.snapshot().error, /PowerShell unavailable/);
  assert.equal(errors.length, 1);
});

test('an asynchronous spawn failure is handled without an unhandled process error', async t => {
  const { keeper, helper, errors } = fixture(t);
  const starting = keeper.start();
  helper.emit('error', Object.assign(new Error('spawn powershell.exe ENOENT'), { code: 'ENOENT' }));
  helper.exit(-2);
  await starting;
  assert.equal(keeper.snapshot().active, false);
  assert.match(keeper.snapshot().error, /ENOENT/);
  assert.equal(errors.length, 1);
});

test('native request rejection before acknowledgement remains visible and cannot claim protection', async t => {
  const { keeper, helper, errors } = fixture(t);
  const starting = keeper.start();
  helper.stderr.write('SetThreadExecutionState failed');
  helper.exit(1);
  await starting;
  assert.equal(keeper.snapshot().active, false);
  assert.match(keeper.snapshot().error, /SetThreadExecutionState failed/);
  assert.equal(errors.length, 1);
});

test('a helper that never acknowledges startup times out and is released', async t => {
  const { keeper, helper, errors } = fixture(t, { startupTimeoutMs: 15 });
  await Promise.all([keeper.start(), pause(80)]);
  assert.equal(keeper.snapshot().active, false);
  assert.ok(keeper.snapshot().error);
  assert.equal(errors.length, 1);
  await keeper.close();
  assert.equal(helper.killCalls.length, 1);
  assert.ok(helper.exitCode !== null || helper.signalCode !== null);
});

test('unexpected helper exit drops the protection status and reports a diagnostic', async t => {
  const { keeper, helper, errors } = fixture(t);
  const starting = keeper.start();
  helper.stdout.write('codex-keep-awake-ready\n');
  await starting;
  assert.equal(keeper.snapshot().active, true);
  helper.exit(7);
  assert.equal(keeper.snapshot().active, false);
  assert.ok(keeper.snapshot().error);
  assert.equal(errors.length, 1);
});

test('close during startup releases the helper and ignores a late acknowledgement', async t => {
  const { keeper, helper, launches, errors } = fixture(t, {}, { exitsOnInputEnd: false });
  const starting = keeper.start();
  const closing = keeper.close();
  helper.stdout.write('codex-keep-awake-ready\n');
  await Promise.all([starting, closing, pause(80)]);
  assert.equal(keeper.snapshot().active, false);
  assert.equal(helper.stdin.writableEnded, true);
  assert.equal(helper.killCalls.length, 1);
  await keeper.start();
  await keeper.close();
  assert.equal(launches.length, 1);
  assert.equal(errors.length, 0);
});

test('shutdown escalates when EOF does not release a helper and duplicate closes do not kill twice', async t => {
  const { keeper, helper } = fixture(t, {}, { exitsOnInputEnd: false });
  const starting = keeper.start();
  helper.stdout.write('codex-keep-awake-ready\n');
  await starting;
  await Promise.all([keeper.close(), keeper.close(), pause(80)]);
  assert.equal(keeper.snapshot().active, false);
  assert.equal(helper.stdin.writableEnded, true);
  assert.equal(helper.killCalls.length, 1);
  assert.ok(helper.signalCode);
});

test('close before start never acquires a sleep request', async t => {
  const { keeper, launches } = fixture(t);
  await keeper.close();
  await keeper.start();
  assert.equal(keeper.snapshot().active, false);
  assert.equal(launches.length, 0);
});

test('the real Windows helper acknowledges its native request and exits after release', {
  skip: process.platform !== 'win32', timeout: 20000,
}, async t => {
  const errors = [];
  let helper;
  let closed;
  const keeper = createKeepAwake({ logger: { error: (...args) => errors.push(args.join(' ')) },
    spawn(...args) { helper = spawnChild(...args); closed = once(helper, 'close'); return helper; } });
  t.after(() => keeper.close());
  await keeper.start();
  assert.equal(keeper.snapshot().active, true, errors.join('\n'));
  assert.ok(helper.pid > 0);
  await keeper.close();
  await closed;
  assert.equal(keeper.snapshot().active, false);
  assert.equal(helper.exitCode, 0);
  assert.deepEqual(errors, []);
});
