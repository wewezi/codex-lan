import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { ProjectGit } from '../lib/project-git.mjs';

const execute = promisify(execFile);
const git = (root, ...args) => execute('git', ['-C', root, ...args], { windowsHide: true });

async function fixture(t, options = {}) {
  const temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'codex-project-git-'));
  const projectDirectory = path.join(temporary, 'project');
  await fs.mkdir(projectDirectory);
  // Windows runners may expose TEMP through an 8.3 alias. Match the canonical
  // repository paths returned by ProjectGit when building expected file paths.
  const root = await fs.realpath(projectDirectory);
  t.after(async () => {
    const resolved = path.resolve(temporary);
    const relative = path.relative(path.resolve(os.tmpdir()), resolved);
    assert.ok(relative && !relative.startsWith('..') && !path.isAbsolute(relative));
    await fs.rm(resolved, { recursive: true, force: true });
  });
  await git(root, 'init', '--quiet');
  await git(root, 'config', 'user.email', 'fixture@example.invalid');
  await git(root, 'config', 'user.name', 'Codex fixture');
  await git(root, 'config', 'core.autocrlf', 'false');
  const adapter = new ProjectGit({ getProjectDirectory: () => root, workspaceFiles: { workspaceRoot: temporary }, ...options });
  return { temporary, root, adapter };
}

test('Git review combines staged and unstaged edits against HEAD and preserves filenames', async t => {
  const { root, adapter } = await fixture(t);
  await fs.writeFile(path.join(root, 'source file.ts'), 'const answer = 1;\n');
  await git(root, 'add', '--', 'source file.ts');
  await git(root, 'commit', '--quiet', '-m', 'initial');
  await fs.writeFile(path.join(root, 'source file.ts'), 'const answer = 2;\n');
  await git(root, 'add', '--', 'source file.ts');
  await fs.writeFile(path.join(root, 'source file.ts'), 'const answer = 3;\n');
  const status = await adapter.status();
  assert.equal(status.files.length, 1);
  assert.equal(status.files[0].relativePath, 'source file.ts');
  assert.equal(status.files[0].status, 'modified');
  assert.equal(status.files[0].staged, true);
  assert.equal(status.files[0].unstaged, true);
  assert.ok(status.branch);
  const diff = await adapter.diff({ path: status.files[0].path });
  assert.equal(diff.before, 'const answer = 1;\n');
  assert.equal(diff.after, 'const answer = 3;\n');
  assert.match(diff.patch, /-const answer = 1;/);
  assert.match(diff.patch, /\+const answer = 3;/);
  assert.equal(diff.language, 'typescript');
  assert.equal(diff.truncated, false);
});

test('new, deleted and renamed files have useful before and after contents', async t => {
  const { root, adapter } = await fixture(t);
  await fs.writeFile(path.join(root, 'deleted.txt'), 'old deleted\n');
  await fs.writeFile(path.join(root, 'old name.txt'), 'original\n');
  await git(root, 'add', '.');
  await git(root, 'commit', '--quiet', '-m', 'initial');
  await fs.unlink(path.join(root, 'deleted.txt'));
  await git(root, 'mv', '--', 'old name.txt', 'new name.txt');
  await fs.writeFile(path.join(root, 'new file.txt'), 'hello without newline');
  const status = await adapter.status();
  const renamed = status.files.find(file => file.relativePath === 'new name.txt');
  assert.equal(renamed.status, 'renamed');
  assert.equal(renamed.oldPath, path.join(root, 'old name.txt'));
  const renameDiff = await adapter.diff({ path: renamed.path });
  assert.equal(renameDiff.before, 'original\n');
  assert.equal(renameDiff.after, 'original\n');
  assert.match(renameDiff.patch, /rename from old name.txt/);
  const deleted = await adapter.diff({ path: 'deleted.txt' });
  assert.equal(deleted.before, 'old deleted\n');
  assert.equal(deleted.after, '');
  assert.match(deleted.patch, /deleted file mode/);
  const added = await adapter.diff({ path: 'new file.txt' });
  assert.equal(added.status, 'untracked');
  assert.equal(added.before, '');
  assert.equal(added.after, 'hello without newline');
  assert.match(added.patch, /new file mode/);
  assert.match(added.patch, /No newline at end of file/);
});

test('unborn repositories support staged additions and binary files are identified', async t => {
  const { root, adapter } = await fixture(t);
  await fs.writeFile(path.join(root, 'new.ts'), 'export {};\n');
  await fs.writeFile(path.join(root, 'binary.bin'), Buffer.from([0, 1, 2, 3]));
  await git(root, 'add', '--', 'new.ts');
  const staged = await adapter.diff({ path: 'new.ts' });
  assert.equal(staged.status, 'added');
  assert.equal(staged.before, '');
  assert.equal(staged.after, 'export {};\n');
  const binary = await adapter.diff({ path: 'binary.bin' });
  assert.equal(binary.binary, true);
  assert.equal(binary.before, '');
  assert.equal(binary.after, '');
  assert.match(binary.patch, /Binary files/);
});

test('selected project subdirectories restrict status and diff access to their own files', async t => {
  const { root, temporary } = await fixture(t);
  const selected = path.join(root, 'inside');
  await fs.mkdir(selected);
  await fs.writeFile(path.join(root, 'outside.txt'), 'outside secret\n');
  await fs.writeFile(path.join(selected, 'inside.txt'), 'inside\n');
  await git(root, 'add', '.');
  await git(root, 'commit', '--quiet', '-m', 'initial');
  await fs.writeFile(path.join(root, 'outside.txt'), 'outside changed secret\n');
  await fs.writeFile(path.join(selected, 'inside.txt'), 'inside changed\n');
  const adapter = new ProjectGit({ getProjectDirectory: () => selected, workspaceFiles: { workspaceRoot: temporary } });
  const status = await adapter.status();
  assert.equal(status.root, await fs.realpath(selected));
  assert.equal(status.repositoryRoot, await fs.realpath(root));
  assert.deepEqual(status.files.map(file => file.relativePath), ['inside.txt']);
  await assert.rejects(adapter.diff({ path: '../outside.txt' }), /当前项目/);
  await assert.rejects(adapter.diff({ path: path.join(root, 'outside.txt') }), /当前项目/);
  const tracked = await adapter.diff({ path: 'inside.txt' });
  assert.match(tracked.patch, /^diff --git a\/inside\/inside\.txt b\/inside\/inside\.txt/m);
  assert.doesNotMatch(tracked.patch, /outside changed secret/);
  await fs.writeFile(path.join(selected, 'new.txt'), 'new code\n');
  const untracked = await adapter.diff({ path: 'new.txt' });
  assert.equal(untracked.relativePath, 'new.txt');
  assert.equal(untracked.repositoryRoot, await fs.realpath(root));
  assert.match(untracked.patch, /^diff --git a\/inside\/new\.txt b\/inside\/new\.txt/m);
  assert.match(untracked.patch, /^\+\+\+ b\/inside\/new\.txt/m);
});

test('literal pathspecs prevent bracket filenames from including adjacent files', async t => {
  const { root, adapter } = await fixture(t);
  await fs.writeFile(path.join(root, '[ab].txt'), 'target before\n');
  await fs.writeFile(path.join(root, 'a.txt'), 'other before\n');
  await git(root, 'add', '.');
  await git(root, 'commit', '--quiet', '-m', 'initial');
  await fs.writeFile(path.join(root, '[ab].txt'), 'target after\n');
  await fs.writeFile(path.join(root, 'a.txt'), 'other after\n');
  const diff = await adapter.diff({ path: '[ab].txt' });
  assert.match(diff.patch, /target after/);
  assert.doesNotMatch(diff.patch, /other after/);
});

test('review content, patches and file lists are bounded', async t => {
  const { root, adapter } = await fixture(t, { maxContentBytes: 64, maxPatchBytes: 80, maxFiles: 2 });
  await fs.writeFile(path.join(root, 'large.txt'), 'old line\n'.repeat(100));
  await git(root, 'add', '.');
  await git(root, 'commit', '--quiet', '-m', 'initial');
  await fs.writeFile(path.join(root, 'large.txt'), 'changed line\n'.repeat(100));
  await fs.writeFile(path.join(root, 'a.txt'), 'a');
  await fs.writeFile(path.join(root, 'b.txt'), 'b');
  const status = await adapter.status();
  assert.equal(status.files.length, 2);
  assert.equal(status.truncated, true);
  const diff = await adapter.diff({ path: 'large.txt' });
  assert.equal(diff.truncated, true);
  assert.ok(Buffer.byteLength(diff.before) <= 64);
  assert.ok(Buffer.byteLength(diff.after) <= 64);
  assert.ok(Buffer.byteLength(diff.patch) <= 80);
});

test('non-repository projects and paths outside the allowed workspace return readable errors', async t => {
  const { root, temporary, adapter } = await fixture(t);
  const ordinary = path.join(temporary, 'ordinary');
  await fs.mkdir(ordinary);
  const plain = new ProjectGit({ getProjectDirectory: () => ordinary, workspaceFiles: { workspaceRoot: temporary } });
  await assert.rejects(plain.status(), /不是 Git 仓库/);
  const restricted = new ProjectGit({ getProjectDirectory: () => root, workspaceFiles: { workspaceRoot: ordinary } });
  await assert.rejects(restricted.status(), /当前工作区/);
  await assert.rejects(adapter.diff({ path: 'not-there.txt' }), /不存在或已移动/);
});

test('directory junctions cannot expose files outside the selected project', async t => {
  const { root, temporary, adapter } = await fixture(t);
  const outside = path.join(temporary, 'outside');
  await fs.mkdir(outside);
  await fs.writeFile(path.join(outside, 'private.txt'), 'private');
  await fs.symlink(outside, path.join(root, 'escape'), process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(adapter.diff({ path: 'escape/private.txt' }), /项目之外/);
  await assert.rejects(adapter.diff({ path: 'escape/missing.txt' }), /项目之外/);
});
