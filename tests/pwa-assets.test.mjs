import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import http from 'node:http';
import vm from 'node:vm';
import { createStaticHandler } from '../lib/http-static.mjs';
import { createHttpHandler } from '../lib/http-handler.mjs';

const browserDirectory = new URL('../browser/', import.meta.url);
const workerSource = await fs.readFile(new URL('app-service-worker.js', browserDirectory), 'utf8');
const pwaFiles = ['app.webmanifest', 'app-service-worker.js', 'app-icons/icon-192.png',
  'app-icons/icon-512.png', 'app-icons/apple-touch-icon.png'];

async function fixture(t) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'codex-pwa-assets-'));
  const webviewDirectory = path.join(directory, 'webview');
  await fs.mkdir(path.join(directory, 'browser', 'app-icons'), { recursive: true });
  await fs.mkdir(path.join(webviewDirectory, 'assets'), { recursive: true });
  await fs.writeFile(path.join(webviewDirectory, 'index.html'), '<html><head><title>ChatGPT</title>'
    + '<script type="module" crossorigin src="./assets/index-fixture.js"></script>'
    + '</head><body><div id="root"></div></body></html>');
  await fs.writeFile(path.join(webviewDirectory, 'assets', 'app-navigation-signal-fixture.js'), 'export const t = {};');
  await Promise.all(pwaFiles.map(file => fs.copyFile(new URL(file, browserDirectory), path.join(directory, 'browser', file))));
  const extension = { version: 'fixture', webviewDirectory };
  const browserBridge = { source: '', fingerprint: 'pwa-fixture' };
  const servers = [];
  async function serve(handler = createStaticHandler({ directory, extension, browserBridge })) {
    const server = http.createServer((request, response) => {
      Promise.resolve(handler(request, response, new URL(request.url, 'http://localhost')))
        .catch(() => response.writeHead(500).end());
    });
    servers.push(server);
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    return `http://127.0.0.1:${server.address().port}`;
  }
  t.after(async () => {
    await Promise.all(servers.map(server => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); })));
    assert.equal(path.dirname(directory), os.tmpdir());
    await fs.rm(directory, { recursive: true, force: true });
  });
  return { directory, extension, browserBridge, serve };
}

test('install metadata has one clean launch URL and PNG icons with their declared dimensions', async t => {
  const { serve } = await fixture(t);
  const origin = await serve();
  const response = await fetch(origin + '/app.webmanifest?key=private-pairing-key&webRoute=%2Flocal%2Fthread');
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type'), 'application/manifest+json; charset=utf-8');
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
  const text = await response.text();
  assert.doesNotMatch(text, /private-pairing-key|webRoute|thread|\?key=/);
  const manifest = JSON.parse(text);
  assert.equal(manifest.id, '/');
  assert.equal(manifest.name, 'Codex LAN');
  assert.equal(manifest.short_name, 'Codex LAN');
  assert.equal(manifest.start_url, '/');
  assert.equal(manifest.scope, '/');
  assert.equal(manifest.display, 'standalone');
  assert.equal(manifest.lang, 'zh-CN');
  assert.equal(manifest.theme_color, '#1f1f1f');
  for (const [url, size] of [['/app-icons/icon-192.png', 192], ['/app-icons/icon-512.png', 512], ['/app-icons/apple-touch-icon.png', 180]]) {
    const image = await fetch(origin + url);
    assert.equal(image.headers.get('content-type'), 'image/png');
    assert.equal(image.headers.get('cache-control'), 'no-store');
    const png = Buffer.from(await image.arrayBuffer());
    assert.equal(png.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
    assert.equal(png.readUInt32BE(16), size);
    assert.equal(png.readUInt32BE(20), size);
    const head = await fetch(origin + url, { method: 'HEAD' });
    assert.equal(head.status, 200);
    assert.equal(await head.text(), '');
  }
});

test('app metadata is injected before the renderer without putting pairing or chat state in install links', async t => {
  const { serve } = await fixture(t);
  const origin = await serve();
  const document = await (await fetch(origin + '/?webRoute=%2Flocal%2Fexample')).text();
  assert.match(document, /<title>Codex LAN<\/title>/);
  assert.match(document, /<link rel="manifest" href="\/app\.webmanifest" crossorigin="use-credentials">/);
  assert.match(document, /<link rel="apple-touch-icon" sizes="180x180" href="\/app-icons\/apple-touch-icon\.png">/);
  assert.match(document, /<meta name="apple-mobile-web-app-capable" content="yes">/);
  assert.match(document, /<meta name="apple-mobile-web-app-title" content="Codex LAN">/);
  assert.match(document, /<meta name="theme-color" content="#1f1f1f">/);
  assert.ok(document.indexOf('rel="manifest"') < document.indexOf('src="/renderer.js"'));
  assert.match(document, /<script type="importmap">/);
  assert.doesNotMatch(document.match(/<link rel="manifest"[^>]*>/)[0], /webRoute|example|key=/);
});

test('app resources are allowlisted, support HEAD, and use a service worker with root scope', async t => {
  const { serve } = await fixture(t);
  const origin = await serve();
  const worker = await fetch(origin + '/app-service-worker.js');
  assert.equal(worker.status, 200);
  assert.equal(worker.headers.get('content-type'), 'text/javascript; charset=utf-8');
  assert.equal(worker.headers.get('cache-control'), 'no-store');
  assert.equal(worker.headers.get('service-worker-allowed'), '/');
  assert.equal(await worker.text(), workerSource);
  const head = await fetch(origin + '/app.webmanifest', { method: 'HEAD' });
  assert.equal(head.status, 200);
  assert.equal(await head.text(), '');
  for (const url of ['/scripts/generate-icons.mjs', '/app-icons/icon-source.svg', '/app-icons/not-found.png', '/app-icons/%2e%2e%2fpackage.json']) {
    assert.equal((await fetch(origin + url)).status, 404);
  }
  assert.equal((await fetch(origin + '/app-service-worker.js', { method: 'POST' })).status, 405);
});

test('install resources keep the same pairing requirement as the application', async t => {
  const { directory, extension, browserBridge, serve } = await fixture(t);
  const handler = createHttpHandler({ directory, extension, browserBridge, getAccess: () => ({
    port: 3210, acceptsPeer: () => true, acceptsHost: () => true,
    acceptsOrigin: () => true, hasSession: () => false,
  }) });
  const origin = await serve(handler);
  for (const url of ['/app.webmanifest', '/app-service-worker.js', '/app-icons/icon-192.png']) {
    const response = await fetch(origin + url);
    assert.equal(response.status, 401);
    assert.match(await response.text(), /访问码/);
  }
});

function worker(fetch) {
  const listeners = new Map();
  const self = { addEventListener: (type, callback) => listeners.set(type, callback),
    skipWaiting: async () => {}, clients: { claim: async () => {} } };
  const sandbox = { self, fetch, Response };
  Object.defineProperty(sandbox, 'caches', { get() { throw new Error('Private data must not touch CacheStorage.'); } });
  vm.runInNewContext(workerSource, sandbox);
  function dispatch(request) {
    let result;
    listeners.get('fetch')({ request, respondWith(value) { result = value; } });
    return result;
  }
  return { dispatch };
}

test('the worker preserves online responses including auth failures and never handles API or mutation requests', async () => {
  const unauthorized = new Response('pairing required', { status: 401 });
  let calls = 0;
  const { dispatch } = worker(async () => { calls += 1; return unauthorized; });
  assert.equal(await dispatch({ method: 'GET', mode: 'navigate', url: 'http://localhost/' }), unauthorized);
  assert.equal(dispatch({ method: 'GET', mode: 'cors', url: 'http://localhost/api/threads' }), undefined);
  assert.equal(dispatch({ method: 'POST', mode: 'navigate', url: 'http://localhost/api/workspace' }), undefined);
  assert.equal(calls, 1);
});

test('navigation network failures display an honest offline page without scripts or stored response data', async () => {
  const { dispatch } = worker(async () => { throw new Error('offline'); });
  const response = await dispatch({ method: 'GET', mode: 'navigate', url: 'http://localhost/?key=private-key' });
  assert.equal(response.status, 503);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  const body = await response.text();
  assert.match(body, /电脑在线/);
  assert.match(body, /同一网络/);
  assert.doesNotMatch(body, /<script|private-key|key=/);
  assert.match(body, /href="\/"/);
});
