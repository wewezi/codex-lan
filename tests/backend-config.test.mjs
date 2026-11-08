import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rename, writeFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { once } from 'node:events';
import os from 'node:os';
import path from 'node:path';
import { CodexBackend } from '../lib/backend.mjs';
import { BackendSupervisor } from '../lib/backend-supervisor.mjs';
import { installedExtension } from './helpers/installed-extension.mjs';

test('native model requests retain the installed IDE host originator', { timeout: 30_000 }, async context => {
  const extension = await installedExtension(context, { compatible: true });
  if (!extension) return;

  const directory = await mkdtemp(path.join(os.tmpdir(), 'codex-web-originator-'));
  const server = createServer((request, response) => {
    request.resume();
    // Stop locally: this fixture never performs inference or calls an upstream.
    response.writeHead(400, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify({ error: { message: 'Local fixture stops before inference', type: 'invalid_request_error' } }));
  });
  let backend;
  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const config = [
      'model = "gpt-6.1-sol"',
      'model_provider = "fixture"',
      'approval_policy = "never"',
      'sandbox_mode = "read-only"',
      '[model_providers.fixture]',
      'name = "Local test fixture"',
      `base_url = "http://127.0.0.1:${server.address().port}"`,
      'wire_api = "responses"',
      'requires_openai_auth = false',
      'supports_websockets = false',
      'request_max_retries = 0',
      'stream_max_retries = 0',
      '',
    ].join('\n');
    await writeFile(path.join(directory, 'config.toml'), config);
    const env = {};
    for (const key of ['SystemRoot', 'WINDIR', 'COMSPEC', 'PATHEXT', 'PATH', 'TEMP', 'TMP']) {
      if (process.env[key] !== undefined) env[key] = process.env[key];
    }
    // Do not inherit the editor's originator override, provider keys, or proxies:
    // ordinary terminal launches must behave the same as launches from the IDE.
    Object.assign(env, { CODEX_HOME: directory, HOME: directory, USERPROFILE: directory });
    backend = new CodexBackend({ executable: extension.executable, cwd: directory, env });
    const { thread } = await backend.request('thread/start', { cwd: directory, ephemeral: true });
    const received = once(server, 'request', { signal: AbortSignal.timeout(10_000) });
    const [[request]] = await Promise.all([received,
      backend.request('turn/start', { threadId: thread.id,
        input: [{ type: 'text', text: 'Local fixture request only', text_elements: [] }] }),
    ]);
    assert.equal(request.method, 'POST');
    assert.equal(request.url, '/responses');
    assert.equal(request.headers.originator, 'codex_vscode');
    assert.equal(env.CODEX_INTERNAL_ORIGINATOR_OVERRIDE, undefined, 'Launching a backend must not mutate its caller environment.');
    assert.equal(await readFile(path.join(directory, 'config.toml'), 'utf8'), config);
  } finally {
    await backend?.close();
    server.closeAllConnections();
    if (server.listening) await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    await rm(directory, { recursive: true, force: true });
  }
});

test('native IDE feature overrides preserve shared model and permission configuration', async context => {
  const extension = await installedExtension(context, { compatible: true });
  if (!extension) return;

  const directory = await mkdtemp(path.join(os.tmpdir(), 'codex-web-config-'));
  const configFile = path.join(directory, 'config.toml');
  const config = [
    'model = "fixture-model"',
    'model_provider = "openai"',
    'model_reasoning_effort = "xhigh"',
    'approval_policy = "never"',
    'sandbox_mode = "read-only"',
    '[features]',
    'code_mode_host = false',
    'windows_sandbox_service = false',
    '',
  ].join('\n');
  let backend;
  try {
    await writeFile(configFile, config);
    backend = new CodexBackend({ executable: extension.executable, cwd: directory,
      env: { ...process.env, CODEX_HOME: directory } });
    const result = await backend.request('config/read', { cwd: directory, includeLayers: true });
    assert.equal(result.config.features.code_mode_host, true);
    assert.equal(result.config.features.windows_sandbox_service, process.platform === 'win32');
    assert.equal(result.config.model, 'fixture-model');
    assert.equal(result.config.model_provider, 'openai');
    assert.equal(result.config.model_reasoning_effort, 'xhigh');
    assert.equal(result.config.approval_policy, 'never');
    assert.equal(result.config.sandbox_mode, 'read-only');
    assert.equal(await readFile(configFile, 'utf8'), config);
  } finally {
    await backend?.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('native recovery starts in the committed project after the original project moves', { timeout: 30_000 }, async context => {
  const extension = await installedExtension(context, { compatible: true });
  if (!extension) return;

  const directory = await mkdtemp(path.join(os.tmpdir(), 'codex-web-recovery-'));
  const firstProject = path.join(directory, 'project-a');
  const nextProject = path.join(directory, 'project-b');
  const codexHome = path.join(directory, 'codex-home');
  let committedProject = firstProject;
  const children = [];
  const errors = [];
  const supervisor = new BackendSupervisor({ executable: extension.executable,
    getCwd: () => committedProject, env: { ...process.env, CODEX_HOME: codexHome },
    createBackend(options) {
      const child = new CodexBackend(options);
      children.push(child);
      return child;
    }, retryDelays: [25], startupTimeoutMs: 10_000 });
  supervisor.on('diagnostic', error => errors.push(error.message));
  try {
    await Promise.all([mkdir(firstProject), mkdir(nextProject), mkdir(codexHome)]);
    await supervisor.start();
    const firstChild = supervisor.child;
    committedProject = nextProject;
    // Close only the process owned by this isolated supervisor, then move A.
    // Its next launch must use B even though the initial directory no longer exists.
    const original = supervisor.active;
    const close = original.close;
    original.close = async function () {
      await close.call(this);
      await rename(firstProject, path.join(directory, 'project-a-moved'));
    };
    firstChild.kill();
    const deadline = Date.now() + 15_000;
    while (supervisor.state !== 'failed' && !(supervisor.state === 'ready' && supervisor.generation === 2)
      && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 25));
    assert.equal(supervisor.state, 'ready', errors.join('\n'));
    assert.equal(supervisor.generation, 2);
    assert.equal(children[1].cwd, nextProject);
    assert.notEqual(supervisor.child.pid, firstChild.pid);
    const configuration = await supervisor.request('config/read', { cwd: nextProject, includeLayers: false });
    assert.ok(configuration.config);
  } finally {
    await supervisor.close();
    await rm(directory, { recursive: true, force: true });
  }
});
