import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { browserBridgeFiles, browserNativeUiFiles, readBrowserBridge } from '../lib/browser-assets.mjs';

test('the browser bundle is one valid classic script with its dependencies before the entrypoint', async () => {
  const bridge = await readBrowserBridge();
  assert.doesNotThrow(() => new vm.Script(bridge.source));
  assert.equal(bridge.files.at(-1), 'bridge.js');
  let previous = -1;
  for (const file of browserBridgeFiles) {
    const position = bridge.source.indexOf(`/* Codex local browser: ${file} */`);
    assert.ok(position > previous, `${file} is out of order`);
    previous = position;
  }
  assert.match(bridge.fingerprint, /^[a-f0-9]{64}$/);
  assert.deepEqual(bridge.files, [...browserBridgeFiles]);
  assert.deepEqual(Object.keys(bridge.nativeUi), [...browserNativeUiFiles]);
  assert.ok(Object.isFrozen(bridge.nativeUi));
  for (const file of browserNativeUiFiles) assert.equal(bridge.nativeUi[file], await fs.readFile(new URL('../browser/' + file, import.meta.url), 'utf8'));
});

test('an incomplete browser installation fails startup assembly instead of sending a partial bridge', async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'codex-browser-assets-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  await fs.writeFile(path.join(directory, 'bridge.js'), 'globalThis.incomplete = true;');
  await assert.rejects(readBrowserBridge({ directory }), error => error.code === 'ENOENT');
});

async function completeFixture(t) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'codex-browser-assets-snapshot-'));
  t.after(async () => {
    assert.equal(path.dirname(directory), os.tmpdir());
    await fs.rm(directory, { recursive: true, force: true });
  });
  await Promise.all([...browserBridgeFiles, ...browserNativeUiFiles].map(file =>
    fs.copyFile(new URL('../browser/' + file, import.meta.url), path.join(directory, file))));
  return directory;
}

test('native UI changes invalidate the complete snapshot while retaining the original classic source', async t => {
  const directory = await completeFixture(t);
  const before = await readBrowserBridge({ directory });
  const nativeFile = browserNativeUiFiles[1];
  const nativeSource = before.nativeUi[nativeFile];
  await fs.appendFile(path.join(directory, nativeFile), '\n// Native workspace upgrade\n');
  const after = await readBrowserBridge({ directory });
  assert.equal(after.source, before.source);
  assert.deepEqual(after.files, before.files);
  assert.notEqual(after.fingerprint, before.fingerprint);
  assert.equal(before.nativeUi[nativeFile], nativeSource, 'A served snapshot must keep the bytes captured before the disk upgrade.');
  assert.equal(after.nativeUi[nativeFile], nativeSource + '\n// Native workspace upgrade\n');
  assert.equal(before.nativeUi[browserNativeUiFiles[0]], after.nativeUi[browserNativeUiFiles[0]]);
});

test('a missing native UI module fails construction even when every classic script is present', async t => {
  const directory = await completeFixture(t);
  await fs.unlink(path.join(directory, browserNativeUiFiles.at(-1)));
  await assert.rejects(readBrowserBridge({ directory }), error => error.code === 'ENOENT'
    && error.path === path.join(directory, browserNativeUiFiles.at(-1)));
});
