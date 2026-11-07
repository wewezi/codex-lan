import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { installedExtension } from './helpers/installed-extension.mjs';
import { compatibilityRevision, selectCompatibleExtension, recordCompatibleExtension, probeExtensionCompatibility } from '../lib/extension-compat.mjs';

async function fixture(t) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'codex-extension-compat-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  return { directory, stateFile: path.join(directory, 'state', 'extension-compat.json') };
}

function candidate(directory, version, modified = 0) {
  const root = path.join(directory, `openai.chatgpt-${version}`);
  return { directory: root, webviewDirectory: path.join(root, 'webview'), executable: path.join(root, 'codex.exe'), version, modified };
}

const probe = async extension => ({ fingerprint: `fixture-${extension.version}`, checks: ['fixture-interface'] });

test('preflight success is not called verified and does not write a successful version record', async t => {
  const { directory, stateFile } = await fixture(t);
  const result = await selectCompatibleExtension([candidate(directory, '1')], { stateFile, probe });
  assert.equal(result.compatibility.status, 'preflight');
  await assert.rejects(fs.access(stateFile), { code: 'ENOENT' });
  await recordCompatibleExtension(result, { stateFile });
  const record = JSON.parse(await fs.readFile(stateFile, 'utf8'));
  assert.equal(record.revision, compatibilityRevision);
  assert.equal(record.version, '1');
  assert.equal(record.fingerprint, 'fixture-1');
});

test('the last successfully initialized installed version remains preferred after a plugin upgrade', async t => {
  const { directory, stateFile } = await fixture(t);
  const older = candidate(directory, '1', 1);
  await recordCompatibleExtension(await selectCompatibleExtension([older], { stateFile, probe }), { stateFile });
  const examined = [];
  const result = await selectCompatibleExtension([candidate(directory, '2', 200), older], {
    stateFile, probe: async extension => { examined.push(extension.version); return probe(extension); },
  });
  assert.equal(result.version, '1');
  assert.equal(result.compatibility.status, 'verified');
  assert.equal(result.compatibility.updateAvailable, '2');
  assert.deepEqual(examined, ['1']);
});

test('a changed previously working installation must pass preflight again and loses its verified status', async t => {
  const { directory, stateFile } = await fixture(t);
  const extension = candidate(directory, '1');
  await recordCompatibleExtension(await selectCompatibleExtension([extension], { stateFile, probe }), { stateFile });
  const result = await selectCompatibleExtension([extension], {
    stateFile, probe: async () => ({ fingerprint: 'replacement', checks: ['fixture-interface'] }),
  });
  assert.equal(result.compatibility.status, 'preflight');
  assert.equal(JSON.parse(await fs.readFile(stateFile, 'utf8')).fingerprint, 'fixture-1');
});

test('an incompatible update falls back to another installed version with its failure explained', async t => {
  const { directory, stateFile } = await fixture(t);
  const result = await selectCompatibleExtension([candidate(directory, '2', 100), candidate(directory, '1', 1)], {
    stateFile, probe: async extension => {
      if (extension.version === '2') throw new Error('RPC exports changed');
      return probe(extension);
    },
  });
  assert.equal(result.version, '1');
  assert.deepEqual(result.compatibility.skippedVersions, [{ version: '2', reason: 'RPC exports changed' }]);
  assert.match(result.compatibility.warning, /2.*1/u);
});

test('the preferred version is still checked, and a broken preferred version can fall back', async t => {
  const { directory, stateFile } = await fixture(t);
  const older = candidate(directory, '1', 1);
  await recordCompatibleExtension(await selectCompatibleExtension([older], { stateFile, probe }), { stateFile });
  const result = await selectCompatibleExtension([older, candidate(directory, '2', 2)], {
    stateFile, probe: async extension => {
      if (extension.version === '1') throw new Error('Missing runtime');
      return probe(extension);
    },
  });
  assert.equal(result.version, '2');
  assert.equal(result.compatibility.status, 'preflight');
  assert.equal(result.compatibility.skippedVersions[0].version, '1');
});

test('a corrupt or removed successful-version record cannot prevent a valid installation from starting', async t => {
  const { directory, stateFile } = await fixture(t);
  await fs.mkdir(path.dirname(stateFile), { recursive: true });
  await fs.writeFile(stateFile, 'broken JSON');
  assert.equal((await selectCompatibleExtension([candidate(directory, '2')], { stateFile, probe })).version, '2');
  await fs.writeFile(stateFile, JSON.stringify({ revision: compatibilityRevision, directory: path.join(directory, 'removed'), version: '1' }));
  assert.equal((await selectCompatibleExtension([candidate(directory, '2')], { stateFile, probe })).version, '2');
});

test('all incompatible installed versions produce a useful diagnostic without recording success', async t => {
  const { directory, stateFile } = await fixture(t);
  await assert.rejects(selectCompatibleExtension([candidate(directory, '1'), candidate(directory, '2')], {
    stateFile, probe: async extension => { throw new Error(`Changed interface ${extension.version}`); },
  }), error => {
    assert.equal(error.code, 'extension_incompatible');
    assert.equal(error.failures.length, 2);
    assert.match(error.message, /1.*Changed interface 1/u);
    assert.match(error.message, /2.*Changed interface 2/u);
    return true;
  });
  await assert.rejects(fs.access(stateFile), { code: 'ENOENT' });
  await assert.rejects(recordCompatibleExtension(candidate(directory, '1'), { stateFile }), /未经兼容预检/u);
});

test('the installed extension passes real RPC, settings, Chinese locale and Ultra interface preflight', async t => {
  const extension = await installedExtension(t, { compatible: true });
  if (!extension) return;
  const before = await probeExtensionCompatibility(extension);
  const after = await probeExtensionCompatibility(extension);
  assert.equal(before.fingerprint, after.fingerprint);
  assert.match(before.fingerprint, /^[a-f0-9]{64}$/u);
  assert.deepEqual(before.checks, ['extension-and-backend', 'webview-entry', 'rpc-runtime', 'settings-registry', 'chinese-locale', 'model-capabilities']);
});
