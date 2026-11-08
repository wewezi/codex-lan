import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { parseArguments, resolveLaunchOptions, saveLaunchOptions } from '../lib/cli-config.mjs';
import { launchService, printService, serviceStatus, stopService } from '../lib/service-launcher.mjs';

const run = promisify(execFile);
const script = (name, args, env = process.env) => run(process.execPath,
  [fileURLToPath(new URL(`../scripts/${name}.mjs`, import.meta.url)), ...args],
  { env, windowsHide: true, timeout: 15000 });

async function temporary(t) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'codex launcher '));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  return directory;
}

async function listener(t, handler) {
  const server = http.createServer(handler);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.close(); server.closeAllConnections(); });
  return server;
}

async function unusedPort() {
  const server = http.createServer();
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  await new Promise(resolve => server.close(resolve));
  return port;
}

test('status reports whether sleep prevention succeeded and exposes a failure reason', () => {
  const lines = [];
  const health = { ready: true, keepAwake: { supported: true, active: true } };
  printService(health, 3210, line => lines.push(line));
  assert.match(lines.join('\n'), /防休眠已启用/);
  lines.length = 0;
  health.keepAwake = { supported: true, active: false, error: 'native helper failed' };
  printService(health, 3210, line => lines.push(line));
  assert.match(lines.join('\n'), /防休眠未生效：native helper failed/);
});

test('Node start/dev recognize an existing recovering service and stop identifies a 503 service', async t => {
  const runtime = await temporary(t);
  let stops = 0;
  const server = await listener(t, (request, response) => {
    if (request.url === '/health') {
      response.writeHead(503, { 'Content-Type': 'application/json' }).end(JSON.stringify({
        service: 'codex-webview-local', ready: false, lanUrls: [], backend: { state: 'recovering' },
      }));
    } else if (request.url === '/api/shutdown' && request.method === 'POST') {
      stops++;
      assert.equal(request.headers.origin, `http://127.0.0.1:${server.address().port}`);
      response.once('finish', () => { server.close(); server.closeAllConnections(); });
      response.writeHead(202, { 'Content-Type': 'application/json' }).end(JSON.stringify({ stopping: true }));
    } else response.writeHead(404).end();
  });
  const port = String(server.address().port);
  const args = ['--port', port, '--runtime-dir', runtime];
  for (const extra of [[], ['--foreground']]) {
    const started = await script('start', [...args, ...extra]);
    assert.ok(started.stdout.includes(`http://127.0.0.1:${port}`));
    assert.equal(stops, 0);
  }
  assert.match((await script('status', args)).stdout, /recovering/);
  assert.ok((await script('stop', args)).stdout.includes(`http://127.0.0.1:${port}`));
  assert.equal(stops, 1);
  assert.equal(server.listening, false);
  assert.match((await script('stop', args)).stdout, /已停止/);
});

test('launch and shutdown refuse unrelated services and never send a stop request', async t => {
  const runtime = await temporary(t);
  let stops = 0;
  const server = await listener(t, (request, response) => {
    if (request.method === 'POST') stops++;
    response.writeHead(200, { 'Content-Type': 'application/json' }).end('{"service":"unrelated"}');
  });
  const args = ['--port', String(server.address().port), '--runtime-dir', runtime];
  await assert.rejects(script('start', args), /不属于 Codex/);
  await assert.rejects(script('stop', args), /不属于 Codex/);
  assert.equal(stops, 0);
});

test('explicit options override environment and persisted defaults; legacy project remains selected as root', async t => {
  const runtimeDirectory = await temporary(t);
  const legacy = path.join(runtimeDirectory, 'legacy project');
  await fs.writeFile(path.join(runtimeDirectory, 'workspace.json'), JSON.stringify({ directory: legacy }));
  assert.equal((await resolveLaunchOptions({ runtimeDirectory }, { env: {}, cwd: runtimeDirectory })).workspaceRoot, legacy);
  await saveLaunchOptions({ runtimeDirectory, workspaceRoot: runtimeDirectory, port: 4444 });
  const saved = await resolveLaunchOptions({ runtimeDirectory }, { env: {} });
  assert.equal(saved.port, 4444);
  assert.equal(saved.workspaceRoot, runtimeDirectory);
  const options = await resolveLaunchOptions({ runtimeDirectory, port: '5555', workspaceRoot: legacy }, {
    env: { CODEX_WEB_PORT: 'invalid', CODEX_WEB_WORKSPACE_ROOT: '/ignored' },
  });
  assert.equal(options.port, 5555);
  assert.equal(options.workspaceRoot, legacy);
  const fromEnv = await resolveLaunchOptions({}, { env: { CODEX_WEB_RUNTIME_DIR: runtimeDirectory, CODEX_WEB_PORT: '5556' } });
  assert.equal(fromEnv.port, 5556);
});

test('argument validation catches unknown flags, missing paths and invalid ports before launch', async t => {
  const runtimeDirectory = await temporary(t);
  assert.deepEqual(parseArguments(['--', '--port', '1234', '--foreground'], { start: true }), { port: '1234', foreground: true });
  assert.throws(() => parseArguments(['--project', 'foo']), /未知参数/);
  assert.throws(() => parseArguments(['--workspace-root'], { start: true }), /缺少参数/);
  assert.throws(() => parseArguments(['--port', '1', '--port', '2']), /一次/);
  for (const port of ['0', '-1', '65536', '1.5', '1e3', 'no']) {
    await assert.rejects(resolveLaunchOptions({ runtimeDirectory, port }, { env: {} }), /端口/);
  }
  assert.match((await script('start', ['--help'])).stdout, /--workspace-root/);
});

test('background Node launcher starts an isolated child, reuses it and shuts it down through HTTP', async t => {
  const runtimeDirectory = await temporary(t);
  const port = await unusedPort();
  const entrypoint = path.join(runtimeDirectory, 'fixture server.mjs');
  await fs.writeFile(entrypoint, `import http from 'node:http';
const port = Number(process.argv[process.argv.indexOf('--port') + 1]);
const server = http.createServer((request, response) => {
  if (request.url === '/api/shutdown') {
    response.once('finish', () => { server.close(); server.closeAllConnections(); });
    response.writeHead(202).end(JSON.stringify({stopping:true}));
  } else response.end(JSON.stringify({service:'codex-webview-local',ready:true,lanUrls:[]}));
});
server.listen(port, '127.0.0.1', () => process.send({ type: 'codex-web-started', pid: process.pid }));
setTimeout(() => { server.close(); server.closeAllConnections(); }, 15000).unref();
`);
  t.after(async () => { if (await serviceStatus(port)) await stopService(port, { log() {} }); });
  const options = { port, runtimeDirectory, workspaceRoot: runtimeDirectory };
  const launched = await launchService(options, { entrypoint, timeoutMs: 5000, pollMs: 30, log() {} });
  assert.equal(launched.existing, false);
  assert.ok(launched.pid > 0);
  assert.equal((await launchService(options, { entrypoint, log() {} })).existing, true);
  await stopService(port, { pollMs: 30, log() {} });
  assert.equal(await serviceStatus(port), null);
});

test('background launch surfaces child startup failures without claiming the service is ready', async t => {
  const runtimeDirectory = await temporary(t);
  const entrypoint = path.join(runtimeDirectory, 'failed server.mjs');
  await fs.writeFile(entrypoint, 'console.error("fixture failure"); process.exit(12);');
  await assert.rejects(launchService({ port: await unusedPort(), runtimeDirectory, workspaceRoot: runtimeDirectory },
    { entrypoint, timeoutMs: 5000, pollMs: 30, log() {} }), /启动失败/);
  assert.match(await fs.readFile(path.join(runtimeDirectory, 'server.error.log'), 'utf8'), /fixture failure/);
});

test('HTTP health alone cannot acknowledge a child whose remaining startup work fails', async t => {
  const runtimeDirectory = await temporary(t);
  const entrypoint = path.join(runtimeDirectory, 'partial server.mjs');
  await fs.writeFile(entrypoint, `import http from 'node:http';
const port = Number(process.argv[process.argv.indexOf('--port') + 1]);
const server = http.createServer((_request, response) => response.end(JSON.stringify({service:'codex-webview-local',ready:true})));
server.listen(port, '127.0.0.1', () => setTimeout(() => { server.close(); process.exitCode = 1; }, 150));
`);
  await assert.rejects(launchService({ port: await unusedPort(), runtimeDirectory, workspaceRoot: runtimeDirectory },
    { entrypoint, timeoutMs: 3000, pollMs: 20, log() {} }), /启动失败/);
});

test('stop tolerates transient connection resets while its identified service is closing', async t => {
  let stopping = false;
  let resets = 0;
  const server = await listener(t, (request, response) => {
    if (request.url === '/api/shutdown') {
      stopping = true;
      response.writeHead(202).end('{"stopping":true}');
      setTimeout(() => { server.close(); server.closeAllConnections(); }, 80);
    } else if (stopping) { resets++; request.socket.destroy(); }
    else response.end('{"service":"codex-webview-local","ready":true}');
  });
  await stopService(server.address().port, { timeoutMs: 1000, pollMs: 10, log() {} });
  assert.ok(resets > 0);
  assert.equal(server.listening, false);
});
