import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { readExtensionRpc } from '../lib/extension-rpc.mjs';

const bundled = `import {n as boot} from './rolldown-runtime-fixture.js';
throw new Error('Renderer must not execute in the host');
function classify(value){return typeof value;}
var workers,platform,Target,Session;
function initialize(){return(initialize=boot(()=>{
workers=Symbol(\`workers-module\`);platform=globalThis[workers];
Target=platform?platform.RpcTarget:class{};
Session=class{#main;encodingLevel='jsonCompatibleWithBytes';constructor(main){this.#main=main;}getRemoteMain(){return this.#main;}};
}))();}
export {initialize as changedInit, Target as changedTarget, Session as changedSession};`;

async function fixture(t, source = bundled) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'codex-rpc-bundle-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const webviewDirectory = path.join(directory, 'webview');
  const assets = path.join(webviewDirectory, 'assets');
  await fs.mkdir(assets, { recursive: true });
  await fs.writeFile(path.join(webviewDirectory, 'index.html'), '<head><script type="module" src="./assets/index-fixture.js"></script></head>');
  await fs.writeFile(path.join(assets, 'index-fixture.js'), `import './unused.js'; import {changedInit} from './app-initial-fixture.js';`);
  await fs.writeFile(path.join(assets, 'app-initial-fixture.js'), source);
  await fs.writeFile(path.join(assets, 'rolldown-runtime-fixture.js'), 'export const n = fn => {let done=false;return ()=>{if(!done){done=true;fn();}};};');
  return { directory, webviewDirectory, assets };
}

test('merged RPC initializes with renamed exports without executing renderer code or a stale standalone library', async t => {
  const extension = await fixture(t);
  await fs.writeFile(path.join(extension.assets, 'dist-stale.js'), '// jsonCompatibleWithBytes getRemoteMain\nthrow new Error("Stale library selected");');
  const library = await readExtensionRpc(extension);
  const main = new library.r();
  assert.equal(new library.t(main).getRemoteMain(), main);
});

test('a merged RPC contract change is rejected instead of falling back to stale files', async t => {
  const extension = await fixture(t, bundled.replace('platform.RpcTarget', 'platform.OtherTarget'));
  await assert.rejects(readExtensionRpc(extension), /RPC 导出接口/);
});

test('an unrelated merged RPC asset cannot supply a missing entry dependency', async t => {
  const extension = await fixture(t);
  await fs.writeFile(path.join(extension.assets, 'index-fixture.js'), 'export const noRpc = true;');
  await assert.rejects(readExtensionRpc(extension), /RPC 接口缺失/);
});
