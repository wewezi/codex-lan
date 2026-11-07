import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { appServerFeatureArgs, extensionPlatformDirectory, extensionRoots, isPathInside, pathKey, platformOsName } from '../lib/platform-config.mjs';
import { listInstalledExtensions } from '../lib/backend.mjs';

test('native arguments and executable directories follow the requested platform and architecture', () => {
  assert.deepEqual(appServerFeatureArgs('linux'), ['-c', 'features.code_mode_host=true']);
  assert.deepEqual(appServerFeatureArgs('win32'), ['-c', 'features.code_mode_host=true', '-c', 'features.windows_sandbox_service=true']);
  assert.equal(extensionPlatformDirectory('linux', 'x64'), 'linux-x86_64');
  assert.equal(extensionPlatformDirectory('linux', 'arm64'), 'linux-aarch64');
  assert.equal(extensionPlatformDirectory('win32', 'x64'), 'windows-x86_64');
  assert.equal(platformOsName('linux'), 'linux');
  assert.equal(platformOsName('win32'), 'windows');
});

test('path identity preserves Linux case and applies Windows separators and case rules', () => {
  assert.notEqual(pathKey('/work/Project', 'linux'), pathKey('/work/project', 'linux'));
  assert.equal(pathKey('D:/Code/Project/', 'win32'), pathKey('d:\\code\\project', 'win32'));
  assert.equal(isPathInside('/work/Code', '/work/code/project', 'linux'), false);
  assert.equal(isPathInside('/work/Code', '/work/Code/project', 'linux'), true);
  assert.equal(isPathInside('/work/Code', '/work/Code-other', 'linux'), false);
  assert.equal(isPathInside('D:\\Code', 'd:/code/project', 'win32'), true);
  assert.equal(isPathInside('D:\\Code', 'd:/code-other/project', 'win32'), false);
});

test('extension roots include desktop and remote installations without using Windows home on Linux', () => {
  const roots = extensionRoots({ platform: 'linux', homeDirectory: '/home/codex',
    env: { USERPROFILE: 'C:/wrong', VSCODE_EXTENSIONS: '/opt/extensions', VSCODE_AGENT_FOLDER: '/srv/code-agent' } });
  assert.deepEqual(roots, ['/opt/extensions', '/srv/code-agent/extensions',
    '/home/codex/.vscode/extensions', '/home/codex/.vscode-insiders/extensions',
    '/home/codex/.vscode-server/extensions', '/home/codex/.vscode-server-insiders/extensions']);
});

test('extension discovery finds a Linux executable in a configured remote extension root', async t => {
  const temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'codex-linux-discovery-'));
  t.after(() => fs.rm(temporary, { recursive: true, force: true }));
  const root = path.join(temporary, '.vscode-server', 'extensions');
  const directory = path.join(root, 'openai.chatgpt-1.0.0');
  const executable = path.join(directory, 'bin', 'linux-aarch64', 'codex');
  await Promise.all([fs.mkdir(path.dirname(executable), { recursive: true }),
    fs.mkdir(path.join(directory, 'webview'), { recursive: true })]);
  await Promise.all([fs.writeFile(executable, 'fixture'),
    fs.writeFile(path.join(directory, 'package.json'), JSON.stringify({ version: '1.0.0' })),
    fs.writeFile(path.join(directory, 'webview', 'index.html'), '<head></head>')]);
  const found = await listInstalledExtensions({ roots: [root], platform: 'linux', arch: 'arm64' });
  assert.equal(found.length, 1);
  assert.equal(found[0].executable, executable);
});
