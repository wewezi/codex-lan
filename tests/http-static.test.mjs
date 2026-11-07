import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createStaticHandler } from '../lib/http-static.mjs';
import { adaptNativeDiffPage } from '../lib/native-diff-adapter.mjs';
import { nativeDiffFixtureName, nativeDiffFixtureSource } from './helpers/native-diff-fixture.mjs';

const names = {
  entry: 'index-fixture1234.js',
  navigation: 'app-navigation-signal-fixture1234.js',
  runtime: 'app-runtime-fixture1234.js',
  shared: 'esm-fixture1234.js',
};
const sources = {
  [names.entry]: `import './${names.runtime}';\nawait import('/assets/${names.shared}');\n`,
  [names.navigation]: 'export function r() {}\nexport const t = {};\n',
  [names.runtime]: `import './${names.shared}';\nexport const icon = new URL('../images/fixture.svg', import.meta.url);\n`,
  [names.shared]: 'globalThis.sharedModuleLoads = (globalThis.sharedModuleLoads || 0) + 1;\nexport class Shared {}\n',
};

async function fixture(t) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'codex-http-static-'));
  const webviewDirectory = path.join(directory, 'webview');
  const files = {
    'webview/index.html': `<html><head><title>ChatGPT</title><script type="module" crossorigin src="./assets/${names.entry}"></script><link rel="modulepreload" crossorigin href="./assets/${names.runtime}"><link rel="stylesheet" crossorigin href="./assets/index-fixture1234.css"></head><body><div id="root"></div></body></html>`,
    'browser/theme.css': '.fixture { color: red; }',
    'webview/assets/index-fixture1234.css': '.native { color: blue; }',
    'webview/images/fixture.svg': '<svg xmlns="http://www.w3.org/2000/svg"/>',
    'webview/assets/pdf.worker-fixture1234.mjs': 'export const worker = true;',
    'outside.js': 'do not serve this file',
    ...Object.fromEntries(Object.entries(sources).map(([name, source]) => [`webview/assets/${name}`, source])),
  };
  await Promise.all(Object.entries(files).map(async ([name, source]) => {
    const file = path.join(directory, name);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, source);
  }));
  const extension = { version: 'fixture-1', webviewDirectory };
  const browserBridge = { source: 'globalThis.fixture = true;', fingerprint: 'fixture-bridge-1' };
  const servers = [];
  async function serve(overrides = {}) {
    const handler = createStaticHandler({ directory, extension, browserBridge, ...overrides });
    const server = http.createServer(async (request, response) => {
      try { await handler(request, response, new URL(request.url, 'http://127.0.0.1')); }
      catch (error) { response.writeHead(error.code === 'ENOENT' ? 404 : 500).end('unavailable'); }
    });
    servers.push(server);
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    return `http://127.0.0.1:${server.address().port}`;
  }
  t.after(async () => {
    await Promise.all(servers.map(server => new Promise(resolve => {
      server.closeAllConnections();
      server.close(resolve);
    })));
    assert.equal(path.dirname(directory), os.tmpdir());
    await fs.rm(directory, { recursive: true, force: true });
  });
  return { directory, webviewDirectory, extension, browserBridge, serve };
}

function importMap(html) {
  const match = html.match(/<script\b[^>]*\btype="importmap"[^>]*>([\s\S]*?)<\/script>/);
  assert.ok(match, 'The page must install an import map before running native modules.');
  const imports = JSON.parse(match[1]).imports;
  assert.match(imports['/assets/'], /^\/native-assets\/[a-z0-9-]+\/assets\/$/);
  return { imports, start: match.index, prefix: imports['/assets/'] };
}

async function html(origin) {
  const response = await fetch(origin + '/');
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  return response.text();
}

test('HTML and renderer resolve native entry, preloads, and dynamic imports into one module graph', async t => {
  const { serve } = await fixture(t);
  const origin = await serve();
  const document = await html(origin);
  const map = importMap(document);
  assert.ok(map.start < document.indexOf('<script type="module"'));
  assert.match(document, /<script type="module" src="\/renderer\.js"><\/script>/);
  assert.ok(document.includes(`href="${map.prefix}${names.runtime}"`));
  assert.ok(!document.includes(`href="./assets/${names.runtime}"`));
  assert.ok(document.includes('href="./assets/index-fixture1234.css"'));
  assert.ok(!document.includes('codexWeb='));

  const rendererResponse = await fetch(origin + '/renderer.js');
  assert.equal(rendererResponse.headers.get('cache-control'), 'no-store');
  const renderer = await rendererResponse.text();
  assert.ok(renderer.includes(JSON.stringify(`/assets/${names.navigation}`)));
  assert.ok(renderer.includes(JSON.stringify(`/assets/${names.entry}`)));
  assert.ok(renderer.indexOf('installNativeNavigation') < renderer.indexOf('await import('));
  assert.ok(renderer.indexOf('/local-ui/native-ui.mjs') < renderer.indexOf(JSON.stringify(`/assets/${names.entry}`)));
  assert.ok(!renderer.includes('codexWeb='));

  // An absolute dynamic import and a relative dependency must share one URL,
  // so host services and constructor checks use the same module instance.
  const sharedViaRuntime = new URL(`./${names.shared}`, origin + map.prefix + names.runtime).href;
  const sharedViaDynamic = new URL(map.imports['/assets/'] + names.shared, origin).href;
  assert.equal(sharedViaRuntime, sharedViaDynamic);
  const image = new URL('../images/fixture.svg', origin + map.prefix + names.runtime);
  const response = await fetch(image);
  assert.equal(response.status, 200);
  assert.equal(await response.text(), '<svg xmlns="http://www.w3.org/2000/svg"/>');
});

test('native UI modules are served from the same immutable startup snapshot as the bridge', async t => {
  const { serve, browserBridge } = await fixture(t);
  const source = 'export const fixture = "startup snapshot";\n';
  const origin = await serve({ browserBridge: { ...browserBridge, nativeUi: { 'native-ui.mjs': source } } });
  const response = await fetch(origin + '/local-ui/native-ui.mjs');
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type'), 'text/javascript; charset=utf-8');
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.equal(await response.text(), source);
  const head = await fetch(origin + '/local-ui/native-ui.mjs', { method: 'HEAD' });
  assert.equal(head.status, 200);
  assert.equal(await head.text(), '');
  assert.equal((await fetch(origin + '/local-ui/unknown.mjs')).status, 404);
  assert.equal((await fetch(origin + '/local-ui/%2e%2e%2foutside.js')).status, 404);
});

test('canonical assets retain installed bytes and namespaced modules retain every original import', async t => {
  const { serve } = await fixture(t);
  const origin = await serve();
  const { prefix } = importMap(await html(origin));
  for (const [name, source] of Object.entries(sources)) {
    for (const assetUrl of [`/assets/${name}`, prefix + name]) {
      const response = await fetch(origin + assetUrl);
      assert.equal(response.status, 200);
      assert.equal(response.headers.get('content-type'), 'text/javascript; charset=utf-8');
      assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
      assert.equal(await response.text(), source);
    }
  }
  const response = await fetch(origin + prefix + names.runtime);
  assert.equal(response.headers.get('cache-control'), 'public, max-age=31536000, immutable');
  const worker = await fetch(origin + prefix + 'pdf.worker-fixture1234.mjs');
  assert.equal(worker.headers.get('content-type'), 'text/javascript; charset=utf-8');
  assert.equal(await worker.text(), 'export const worker = true;');
});

test('a revision change avoids old immutable URLs and never serves current bytes under a stale namespace', async t => {
  const { serve, extension, browserBridge } = await fixture(t);
  const originalOrigin = await serve();
  const originalPrefix = importMap(await html(originalOrigin)).prefix;
  const bridgeOrigin = await serve({ browserBridge: { ...browserBridge, fingerprint: 'fixture-bridge-2' } });
  const bridgePrefix = importMap(await html(bridgeOrigin)).prefix;
  assert.notEqual(bridgePrefix, originalPrefix);
  assert.equal((await fetch(bridgeOrigin + originalPrefix + names.entry)).status, 404);
  assert.equal((await fetch(bridgeOrigin + bridgePrefix + names.entry)).status, 200);
  const extensionOrigin = await serve({ extension: { ...extension, version: 'fixture-2' } });
  const extensionPrefix = importMap(await html(extensionOrigin)).prefix;
  assert.notEqual(extensionPrefix, originalPrefix);
  assert.equal((await fetch(extensionOrigin + originalPrefix + names.entry)).status, 404);
  assert.equal((await fetch(extensionOrigin + extensionPrefix + names.entry)).status, 200);
});

test('HEAD preserves asset metadata without a body and namespaced assets cannot escape the webview', async t => {
  const { serve } = await fixture(t);
  const origin = await serve();
  const { prefix } = importMap(await html(origin));
  for (const assetUrl of ['/bridge.js', '/renderer.js', prefix + names.runtime]) {
    const get = await fetch(origin + assetUrl);
    const head = await fetch(origin + assetUrl, { method: 'HEAD' });
    assert.equal(head.status, 200);
    assert.equal(head.headers.get('content-type'), get.headers.get('content-type'));
    assert.equal(head.headers.get('cache-control'), get.headers.get('cache-control'));
    assert.equal(await head.text(), '');
  }
  assert.equal((await fetch(origin + prefix + 'missing.js')).status, 404);
  for (const suffix of ['%2e%2e%2f%2e%2e%2foutside.js', '%2e%2e%5c%2e%2e%5coutside.js']) {
    const response = await fetch(origin + prefix + suffix);
    assert.ok([403, 404].includes(response.status), `An escaped asset path returned ${response.status}.`);
    assert.ok(!(await response.text()).includes('do not serve this file'));
  }
  const post = await fetch(origin + prefix + names.runtime, { method: 'POST' });
  assert.equal(post.status, 405);
});

test('only the namespaced native Diff receives the read-only adapter; source files stay unchanged', async t => {
  const { serve, webviewDirectory } = await fixture(t);
  const fileName = nativeDiffFixtureName;
  const source = nativeDiffFixtureSource;
  await fs.writeFile(path.join(webviewDirectory, 'assets', fileName), source);
  const origin = await serve();
  const { prefix } = importMap(await html(origin));
  assert.equal(await fetch(origin + '/assets/' + fileName).then(response => response.text()), source);
  assert.equal(await fetch(origin + prefix + fileName).then(response => response.text()), adaptNativeDiffPage(source));
  assert.equal(await fs.readFile(path.join(webviewDirectory, 'assets', fileName), 'utf8'), source);
});
