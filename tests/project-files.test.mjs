import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { WorkspaceFiles } from '../lib/workspace-files.mjs';
import { ProjectFiles } from '../lib/project-files.mjs';

async function fixture(t, options = {}) {
  const temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'codex-project-files-'));
  const workspaceRoot = path.join(temporary, 'code');
  const root = path.join(workspaceRoot, 'project');
  const uploadDirectory = path.join(root, '.runtime', 'uploads');
  await fs.mkdir(root, { recursive: true });
  const workspaceFiles = new WorkspaceFiles({ workspaceRoot, uploadDirectory, maxPreviewBytes: 20 });
  let selected = root;
  const files = new ProjectFiles({ workspaceFiles, getProjectDirectory: () => selected, ...options });
  t.after(() => fs.rm(temporary, { recursive: true, force: true }));
  return { temporary, workspaceRoot, root, uploadDirectory, files, select(value) { selected = value; } };
}

test('project tree keeps source dotfiles, sorts directories first, and excludes dependencies', async t => {
  const { root, files } = await fixture(t);
  for (const name of ['src', '.github', 'node_modules', '.git', 'build']) await fs.mkdir(path.join(root, name));
  for (const name of ['file10.ts', 'file2.ts', '.env.example']) await fs.writeFile(path.join(root, name), 'source');
  const listing = await files.list();
  assert.equal(listing.root, await fs.realpath(root));
  assert.equal(listing.parent, null);
  assert.equal(listing.truncated, false);
  assert.deepEqual(listing.entries.map(entry => entry.type), ['directory', 'directory', 'file', 'file', 'file']);
  assert.ok(listing.entries.some(entry => entry.name === '.env.example'));
  assert.ok(listing.entries.findIndex(entry => entry.name === 'file2.ts') < listing.entries.findIndex(entry => entry.name === 'file10.ts'));
  assert.deepEqual((await files.list({ path: 'src' })).entries, []);
  assert.equal((await files.list('src')).parent, await fs.realpath(root));
});

test('project previews preserve line targeting and limits while refusing sibling projects and uploads', async t => {
  const { root, workspaceRoot, uploadDirectory, files } = await fixture(t);
  await fs.mkdir(path.join(root, 'src'));
  await fs.mkdir(path.join(workspaceRoot, 'sibling'));
  await fs.mkdir(uploadDirectory, { recursive: true });
  await fs.writeFile(path.join(root, 'src', 'file.ts'), 'first\nsecond\nthird\nfourth\nfifth');
  await fs.writeFile(path.join(workspaceRoot, 'sibling', 'private.ts'), 'sibling');
  await fs.writeFile(path.join(uploadDirectory, 'upload.txt'), 'uploaded');
  const preview = await files.preview({ path: 'src/file.ts', cwd: path.join(workspaceRoot, 'sibling'), line: 3 });
  assert.equal(preview.relativePath, 'src/file.ts');
  assert.equal(preview.line, 3);
  assert.equal(preview.truncated, true);
  assert.equal(preview.text.length, 20);
  await assert.rejects(files.preview({ path: '../sibling/private.ts' }), /当前工作区/);
  await assert.rejects(files.list('..'), /当前工作区/);
  await assert.rejects(files.preview({ path: path.join(uploadDirectory, 'upload.txt') }), /当前工作区/);
  await assert.rejects(files.preview({ path: 'src', hostId: 'remote' }), /本机/);
  await assert.rejects(files.preview({ path: 'missing.ts' }), error => error.code === 'ENOENT' && /不存在/.test(error.message));
});

test('real directory links cannot expose a sibling project and internal cycles terminate', async t => {
  const { root, workspaceRoot, files } = await fixture(t);
  const outside = path.join(workspaceRoot, 'outside');
  await fs.mkdir(outside);
  await fs.writeFile(path.join(outside, 'private.ts'), 'outside');
  await fs.mkdir(path.join(root, 'src'));
  await fs.writeFile(path.join(root, 'src', 'public.ts'), 'public');
  await fs.symlink(outside, path.join(root, 'escape'), process.platform === 'win32' ? 'junction' : 'dir');
  await fs.symlink(root, path.join(root, 'src', 'cycle'), process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(files.preview({ path: 'escape/private.ts' }), /当前工作区/);
  await assert.rejects(files.list('escape'), /当前工作区/);
  assert.ok(!(await files.list()).entries.some(entry => entry.name === 'escape'));
  const result = await files.search('.ts');
  assert.deepEqual(result.entries.map(entry => entry.relativePath), ['src/public.ts']);
  assert.equal(result.truncated, false);
});

test('selected workspace is captured for each request and a root link outside the configured workspace is rejected', async t => {
  const { root, temporary, workspaceRoot, files, select } = await fixture(t);
  const next = path.join(workspaceRoot, 'next');
  const external = path.join(temporary, 'external');
  await fs.mkdir(next);
  await fs.mkdir(external);
  await fs.writeFile(path.join(next, 'next.ts'), 'next');
  select(next);
  assert.equal((await files.list()).path, await fs.realpath(next));
  await assert.rejects(files.preview({ path: path.join(root, 'file.ts') }), /当前工作区/);
  const alias = path.join(workspaceRoot, 'alias');
  await fs.symlink(external, alias, process.platform === 'win32' ? 'junction' : 'dir');
  select(alias);
  await assert.rejects(files.list(), /根目录/);
});

test('search finds relative paths without reading content and ignores dependency subtrees', async t => {
  const { root, files } = await fixture(t);
  await fs.mkdir(path.join(root, 'src', 'nested'), { recursive: true });
  await fs.mkdir(path.join(root, 'node_modules'));
  await fs.writeFile(path.join(root, 'src', 'nested', 'Main.ts'), 'secret-content-query');
  await fs.writeFile(path.join(root, 'node_modules', 'Main.ts'), 'dependency');
  const result = await files.search('SRC\\NESTED/MAIN');
  assert.deepEqual(result.entries.map(entry => entry.relativePath), ['src/nested/Main.ts']);
  assert.deepEqual((await files.search('secret-content-query')).entries, []);
  assert.deepEqual((await files.search('')).entries, []);
  await assert.rejects(files.search('x'.repeat(301)), /300/);
  await assert.rejects(files.search(null), /搜索内容/);
});

test('listing and search report truncation at result, traversal, and depth limits', async t => {
  const fixtureData = await fixture(t, { maxListEntries: 3, maxSearchResults: 2, maxSearchVisited: 20, maxSearchDepth: 2 });
  const { root, files } = fixtureData;
  for (let index = 0; index < 5; index++) await fs.writeFile(path.join(root, `file${index}.ts`), 'contents');
  const listing = await files.list();
  assert.equal(listing.entries.length, 3);
  assert.equal(listing.truncated, true);
  const matches = await files.search('file');
  assert.equal(matches.entries.length, 2);
  assert.equal(matches.truncated, true);
  await fs.mkdir(path.join(root, 'a', 'b', 'c', 'd'), { recursive: true });
  await fs.writeFile(path.join(root, 'a', 'b', 'c', 'd', 'deep.ts'), 'deep');
  await fs.mkdir(path.join(root, 'z', 'ok'), { recursive: true });
  await fs.writeFile(path.join(root, 'z', 'ok', 'deep.ts'), 'reachable');
  const depthLimited = await files.search('deep.ts');
  assert.equal(depthLimited.truncated, true);
  assert.deepEqual(depthLimited.entries.map(entry => entry.relativePath), ['z/ok/deep.ts']);
  const traversal = new ProjectFiles({ workspaceFiles: files.workspaceFiles, getProjectDirectory: () => root, maxSearchVisited: 2 });
  const exhausted = await traversal.search('absent');
  assert.equal(exhausted.truncated, true);
  assert.deepEqual(exhausted.entries, []);
});

test('project preview rejects binary files and malformed paths with readable errors', async t => {
  const { root, files } = await fixture(t);
  await fs.writeFile(path.join(root, 'binary.bin'), Buffer.from([0, 1, 2]));
  await assert.rejects(files.preview({ path: 'binary.bin' }), /二进制/);
  await assert.rejects(files.preview({ path: '' }), /有效/);
  await assert.rejects(files.list({}), /有效/);
  await assert.rejects(files.list([]), /有效/);
  await assert.rejects(files.preview(null), /路径/);
});
