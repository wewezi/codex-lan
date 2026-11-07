import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { WorkspaceFiles } from '../lib/workspace-files.mjs';

async function fixture(t, options = {}) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'codex-web-files-'));
  const workspaceRoot = path.join(directory, 'code');
  const uploadDirectory = path.join(workspaceRoot, '.runtime', 'uploads');
  await fs.mkdir(workspaceRoot);
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  return { directory, workspaceRoot, uploadDirectory,
    files: new WorkspaceFiles({ workspaceRoot, uploadDirectory, ...options }) };
}

test('workspace previews are bounded plain text and accept native diff-relative paths', async t => {
  const { files, workspaceRoot } = await fixture(t, { maxPreviewBytes: 8 });
  await fs.writeFile(path.join(workspaceRoot, 'main.js'), '<script>hello</script>');
  const preview = await files.preview({ path: 'a/main.js', cwd: workspaceRoot, line: 4 });
  assert.equal(preview.text, '<script>');
  assert.equal(preview.truncated, true);
  assert.equal(preview.line, 4);
  assert.equal(preview.title, 'main.js');
});

test('workspace access rejects paths outside roots and remote hosts', async t => {
  const { files, directory, workspaceRoot } = await fixture(t);
  await fs.writeFile(path.join(directory, 'outside.txt'), 'outside');
  await assert.rejects(files.preview({ path: '../outside.txt', cwd: workspaceRoot }), error => error.message.includes(workspaceRoot));
  await assert.rejects(files.readBinary({ path: 'main.js', hostId: 'remote' }), /本机/);
});

test('binary content is refused in text previews', async t => {
  const { files, workspaceRoot } = await fixture(t);
  const file = path.join(workspaceRoot, 'binary.dat');
  await fs.writeFile(file, Buffer.from([0, 1, 2, 3]));
  await assert.rejects(files.preview({ path: file }), /二进制/);
});

test('raw uploads preserve bytes and produce genuine native attachment descriptors', async t => {
  const { files } = await fixture(t);
  const attachment = await files.upload('../phone.png', Readable.from([Buffer.from([1, 2]), Buffer.from([3, 4])]));
  assert.equal(attachment.label, 'phone.png');
  assert.equal(attachment.fsPath, attachment.path);
  assert.deepEqual(await fs.readFile(attachment.path), Buffer.from([1, 2, 3, 4]));
  assert.deepEqual(await files.validatePickedFiles([attachment], { imagesOnly: true }), [attachment]);
  assert.equal((await files.readBinary({ path: attachment.path })).contentsBase64, 'AQIDBA==');
});

test('oversize uploads are refused and leave no partial file', async t => {
  const { files, uploadDirectory } = await fixture(t, { maxUploadBytes: 3 });
  await assert.rejects(files.upload('too-big.txt', Readable.from([Buffer.from('12'), Buffer.from('34')])), /20 MB/);
  const directories = await fs.readdir(uploadDirectory);
  assert.equal(directories.length, 1);
  assert.deepEqual(await fs.readdir(path.join(uploadDirectory, directories[0])), []);
});

test('uploads through directory aliases use canonical identities without accepting forged descriptors', async t => {
  const { directory, workspaceRoot, uploadDirectory } = await fixture(t);
  await fs.mkdir(uploadDirectory, { recursive: true });
  const alias = path.join(directory, 'uploads-alias');
  await fs.symlink(uploadDirectory, alias, process.platform === 'win32' ? 'junction' : 'dir');
  const files = new WorkspaceFiles({ workspaceRoot, uploadDirectory: alias });
  const first = await files.upload('same.txt', Readable.from(['first']));
  const second = await files.upload('same.txt', Readable.from(['second']));
  const canonicalRoot = await fs.realpath(uploadDirectory);
  assert.equal(path.dirname(path.dirname(first.path)), canonicalRoot);
  assert.equal(first.path, await fs.realpath(first.path));
  assert.equal(first.fsPath, first.path);
  assert.deepEqual(await files.validatePickedFiles([first, second]), [first, second]);
  assert.equal((await files.preview({ path: first.path })).text, 'first');
  assert.equal((await files.preview({ path: second.path })).text, 'second');

  await assert.rejects(files.validatePickedFiles([{ ...first, path: second.path }]), /附件路径或大小无效/);
  const notUploaded = path.join(workspaceRoot, 'not-uploaded.txt');
  await fs.writeFile(notUploaded, 'not uploaded');
  await assert.rejects(files.validatePickedFiles([{ label: 'not-uploaded.txt', path: notUploaded, fsPath: notUploaded }]), /网页已上传的附件/);
  await fs.symlink(workspaceRoot, path.join(uploadDirectory, 'escape'), process.platform === 'win32' ? 'junction' : 'dir');
  const escaped = path.join(alias, 'escape', 'not-uploaded.txt');
  await assert.rejects(files.validatePickedFiles([{ label: 'not-uploaded.txt', path: escaped, fsPath: escaped }]), /网页已上传的附件/);
});

test('picker results allow native default multiple files but reject forged paths, counts and image types', async t => {
  const { files, workspaceRoot } = await fixture(t);
  const first = await files.upload('a.txt', Readable.from(['a']));
  const second = await files.upload('b.txt', Readable.from(['b']));
  assert.equal((await files.validatePickedFiles([first, second])).length, 2);
  await assert.rejects(files.validatePickedFiles([first, second], { allowMultiple: false }), /数量/);
  await assert.rejects(files.validatePickedFiles([first], { imagesOnly: true }), /图片/);
  await assert.rejects(files.validatePickedFiles([first], { acceptedFileExtensions: ['png'] }), /格式/);
  await fs.writeFile(path.join(workspaceRoot, 'not-uploaded.txt'), 'not uploaded');
  await assert.rejects(files.validatePickedFiles([{ path: path.join(workspaceRoot, 'not-uploaded.txt'), fsPath: path.join(workspaceRoot, 'not-uploaded.txt') }]), /网页已上传的附件/);
});
