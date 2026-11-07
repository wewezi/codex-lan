import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { ProjectWorkspace } from '../lib/project-workspace.mjs';

async function fixture(t, count = 3) {
  const temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'codex-workspace-history-'));
  const root = path.join(temporary, 'code');
  const stateFile = path.join(temporary, 'runtime', 'workspace.json');
  const projects = Array.from({ length: count }, (_, index) => path.join(root, `project-${index}`));
  await Promise.all(projects.map(project => fs.mkdir(project, { recursive: true })));
  t.after(() => fs.rm(temporary, { recursive: true, force: true }));
  async function save(value) {
    await fs.mkdir(path.dirname(stateFile), { recursive: true });
    await fs.writeFile(stateFile, JSON.stringify(value));
  }
  function create(options = {}) {
    const requests = [];
    const host = { projectDirectory: projects[0], async syncComposerConfig() {}, async refreshSettings() {} };
    const backend = { generation: 1, async request(method, params) {
      requests.push({ method, params });
      return { config: { model: 'fixture-model' } };
    } };
    const workspace = new ProjectWorkspace({ root, stateFile, directory: projects[0],
      backend, getHost: () => host, isReady: () => true, ...options });
    return { workspace, host, requests };
  }
  return { temporary, root, stateFile, projects, save, create };
}

test('legacy workspace state seeds recent directories with the restored current project', async t => {
  const { projects, save, create } = await fixture(t);
  await save({ directory: projects[1] });
  const { workspace } = create();
  assert.equal(await workspace.load(), projects[1]);
  assert.deepEqual(workspace.recent, [projects[1]]);
  assert.deepEqual(await workspace.recentDirectories(), [projects[1]]);
});

test('an explicit startup project overrides saved selection without losing recent history', async t => {
  const { projects: [first, saved], save, create } = await fixture(t);
  await save({ directory: saved, recent: [saved] });
  const { workspace } = create();
  assert.equal(await workspace.load({ projectDirectory: first }), first);
  assert.deepEqual(await workspace.recentDirectories(), [first, saved]);
  await assert.rejects(create().workspace.load({ projectDirectory: path.join(first, 'missing') }), { code: 'ENOENT' });
});

test('workspace selections keep most recent project first and deduplicate revisits', async t => {
  const { projects: [a, b, c], stateFile, create } = await fixture(t);
  const { workspace, host, requests } = create();
  await workspace.load();
  await workspace.select(b);
  await workspace.select(c);
  assert.deepEqual(await workspace.recentDirectories(), [c, b, a]);
  await workspace.select(b);
  assert.deepEqual(await workspace.recentDirectories(), [b, c, a]);
  assert.equal(host.projectDirectory, b);
  assert.equal(await workspace.committedDirectory(), b);
  assert.deepEqual(JSON.parse(await fs.readFile(stateFile, 'utf8')), { directory: b, recent: [b, c, a] });
  assert.deepEqual(requests.map(request => request.params.cwd), [b, c, b]);
  assert.ok(requests.every(request => request.method === 'config/read' && request.params.includeLayers === false));
});

test('recent workspace history caps at twelve projects and restores their order after restart', async t => {
  const { projects, stateFile, create } = await fixture(t, 15);
  const { workspace } = create();
  await workspace.load();
  for (const project of projects.slice(1)) await workspace.select(project);
  const expected = projects.slice(-12).reverse();
  assert.deepEqual(workspace.recent, expected);
  assert.equal(workspace.recent.length, 12);
  assert.deepEqual(JSON.parse(await fs.readFile(stateFile, 'utf8')).recent, expected);
  const restarted = create().workspace;
  assert.equal(await restarted.load(), projects.at(-1));
  assert.deepEqual(await restarted.recentDirectories(), expected);
});

test('recent directory reads filter missing paths, files, outside roots, and duplicate entries', async t => {
  const { projects: [a, b, c], temporary, root, save, create } = await fixture(t);
  const outside = path.join(temporary, 'outside');
  const file = path.join(root, 'plain-file.txt');
  const missing = path.join(root, 'missing-project');
  await fs.mkdir(outside);
  await fs.writeFile(file, 'not a directory');
  await save({ directory: a, recent: [missing, b, file, outside, b, 42, null, c, a] });
  const { workspace } = create();
  await workspace.load();
  assert.deepEqual(await workspace.recentDirectories(), [a, b, c]);
  await fs.rm(b, { recursive: true });
  assert.deepEqual(await workspace.recentDirectories(), [a, c]);
});

test('persistence failure leaves both current workspace and recent history unchanged', async t => {
  const { projects: [a, b, c], stateFile, save, create } = await fixture(t);
  await save({ directory: a, recent: [a, c] });
  let fail = true;
  const { workspace, host } = create({ async persist(file, directory, recent) {
    assert.equal(file, stateFile);
    if (fail) throw new Error('fixture history persistence failure');
    await save({ directory, recent });
  } });
  await workspace.load();
  const previousState = await fs.readFile(stateFile, 'utf8');
  await assert.rejects(workspace.select(b), /history persistence failure/);
  assert.equal(workspace.directory, a);
  assert.equal(host.projectDirectory, a);
  assert.deepEqual(workspace.recent, [a, c]);
  assert.deepEqual(await workspace.recentDirectories(), [a, c]);
  assert.equal(await fs.readFile(stateFile, 'utf8'), previousState);
  fail = false;
  await workspace.select(b);
  assert.equal(await workspace.committedDirectory(), b);
  assert.deepEqual(await workspace.recentDirectories(), [b, a, c]);
});

test('new installations initialize recent history and malformed saved history cannot prevent startup', async t => {
  const { projects: [a, b], save, create } = await fixture(t);
  const fresh = create().workspace;
  await fresh.load();
  assert.deepEqual(await fresh.recentDirectories(), [a]);
  await save({ directory: b, recent: { invalid: true } });
  const restored = create().workspace;
  await restored.load();
  assert.deepEqual(await restored.recentDirectories(), [b]);
});

test('workspace selection rejects an escaping symlink or junction but accepts an internal one', async t => {
  const { temporary, root, projects: [project], create } = await fixture(t);
  const outside = path.join(temporary, 'outside');
  const escaped = path.join(root, 'escape-link');
  const internal = path.join(root, 'inside-link');
  await fs.mkdir(outside);
  await fs.symlink(outside, escaped, process.platform === 'win32' ? 'junction' : 'dir');
  await fs.symlink(project, internal, process.platform === 'win32' ? 'junction' : 'dir');
  const { workspace, requests } = create();
  await workspace.load();
  await assert.rejects(workspace.select(escaped), /项目目录/);
  assert.equal(requests.length, 0);
  assert.equal(await workspace.select(internal), internal);
  const listing = await workspace.list(root);
  assert.ok(listing.directories.some(entry => entry.path === internal));
  assert.ok(!listing.directories.some(entry => entry.path === escaped));
});

test('case-distinct recent Linux paths remain separate', async t => {
  if (process.platform === 'win32') return;
  const { root, save, create } = await fixture(t);
  const upper = path.join(root, 'Project');
  const lower = path.join(root, 'project');
  await Promise.all([fs.mkdir(upper), fs.mkdir(lower)]);
  await save({ directory: upper, recent: [upper, lower] });
  const { workspace } = create();
  await workspace.load();
  assert.deepEqual(await workspace.recentDirectories(), [upper, lower]);
});
