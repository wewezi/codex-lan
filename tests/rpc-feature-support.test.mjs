import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { createRpcSession, createUnavailableFeatureReporter } from '../lib/rpc-services.mjs';
import { installedExtension } from './helpers/installed-extension.mjs';
import { localeConfigurationName, statsigNameHash } from '../lib/locale.mjs';
import { ultraReasoningFeatureGate } from '../lib/model-capabilities.mjs';
import { createSoakRpcClient, loadSoakRpcLibrary } from '../scripts/soak-fixture.mjs';
import { platformOsName } from '../lib/platform-config.mjs';

test('unsupported attachment actions explain that no file was uploaded', () => {
  const frames = [];
  const unavailable = createUnavailableFeatureReporter({ notify: frame => frames.push(frame) });
  const error = unavailable('fileAttachments.pickFiles');
  assert.equal(error.code, 'local_feature_unavailable');
  assert.match(error.message, /文件没有上传/);
  assert.deepEqual(frames, [{ type: 'local-feature-unavailable', feature: 'fileAttachments.pickFiles', message: error.message }]);
});

test('unsupported background RPC reads return an error without repeated startup alerts', () => {
  const frames = [];
  const unavailable = createUnavailableFeatureReporter({ notify: frame => frames.push(frame) });
  for (const feature of ['appInfo.getUnknown', 'accountInfo.readUnknown', 'copilot.isUnknown', 'settings.subscribeUnknown']) {
    assert.match(unavailable(feature).message, /尚未接通/);
  }
  assert.equal(frames.length, 0);
  unavailable('openIn.open');
  assert.equal(frames.length, 1);
  assert.match(frames[0].message, /电脑文件/);
});

test('repeated failed actions are deduplicated temporarily and can alert on a later retry', () => {
  const frames = [];
  let current = 0;
  const unavailable = createUnavailableFeatureReporter({ notify: frame => frames.push(frame), now: () => current });
  unavailable('fileAttachments.pickFiles');
  current = 1000;
  unavailable('fileAttachments.pickFiles');
  assert.equal(frames.length, 1);
  current = 6000;
  unavailable('fileAttachments.pickFiles');
  assert.equal(frames.length, 2);
});

test('feature notification failure does not mask the actionable error', () => {
  const unavailable = createUnavailableFeatureReporter({ notify: () => { throw new Error('Disconnected browser'); } });
  const error = unavailable('openIn.open');
  assert.equal(error.code, 'local_feature_unavailable');
  assert.match(error.message, /电脑 VS Code/);
});

test('original RPC returns an empty live overlay without losing locale and Ultra initialization', { timeout: 10_000 }, async t => {
  const extension = await installedExtension(t);
  if (!extension) return;
  const library = await loadSoakRpcLibrary(extension);
  const sessionId = 'statsig-live-overlay-regression';
  const workspaceRoot = path.join(os.tmpdir(), 'codex-rpc-workspaces');
  const projectDirectory = path.join(workspaceRoot, 'project');
  const throughJson = message => JSON.parse(JSON.stringify(message));
  const pending = [];
  let server;
  let receive;
  const peer = {
    socket: { readyState: 1 },
    registerRpc(_id, callback) { receive = callback; return () => { receive = undefined; }; },
    send(frame) {
      if (frame.type === 'vscode-capn-rpc-disconnect') { server?.close(); return; }
      assert.equal(frame.type, 'vscode-capn-rpc-message');
      const message = throughJson(frame.message);
      if (server) queueMicrotask(() => server.receive(message));
      else pending.push(message);
    },
  };
  const client = createSoakRpcClient(library, peer, sessionId, { rpcWireSent: 0, rpcWireReceived: 0 });
  t.after(() => { client.close(); server?.close(); });
  server = await createRpcSession({ extension, sessionId, workspaceRoot, projectDirectory,
    send: frame => {
      assert.equal(frame.type, 'vscode-capn-rpc-message');
      const message = throughJson(frame.message);
      queueMicrotask(() => receive?.(message));
    },
    hostState: { readModelCatalog: () => [{ model: 'fixture-model',
      supportedReasoningEfforts: [{ reasoningEffort: 'ultra' }] }] },
  });
  for (const message of pending.splice(0)) server.receive(message);
  const rootInfo = await client.services.workspaceRoots.read('workspace-root-request', { canonicalizeRoots: [projectDirectory] });
  assert.deepEqual(rootInfo.roots, [workspaceRoot]);
  assert.equal(rootInfo.canonicalPathByRoot[projectDirectory], projectDirectory);
  const appInfo = await client.services.appInfo.get();
  assert.equal(appInfo.osName, platformOsName());
  const systemInfo = await client.services.appInfo.getSystemInfo();
  assert.equal(systemInfo.platform, process.platform);
  const fetchInitialization = body => client.services.httpFetch.fetch('statsig-request', {
    url: 'https://ab.chatgpt.com/v1/initialize', method: 'POST',
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  }, {});

  const live = await fetchInitialization({ responseMode: 'live_overlay', sinceTime: 123 });
  assert.equal(live.response.status, 204);
  assert.equal(await live.response.text(), '');

  const ordinary = await fetchInitialization({ sinceTime: 123 });
  assert.equal(ordinary.response.status, 200);
  const payload = await ordinary.response.json();
  assert.equal(payload.has_updates, true);
  assert.equal(payload.hash_used, 'djb2');
  assert.ok(payload.time > 123);
  assert.deepEqual(payload.layer_configs[statsigNameHash(localeConfigurationName)].value,
    { enable_i18n: true, locale_source: 'IDE' });
  assert.equal(payload.feature_gates[statsigNameHash(ultraReasoningFeatureGate)].value, true);
});
