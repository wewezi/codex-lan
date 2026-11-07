import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFile } from 'node:fs/promises';

const source = await readFile(new URL('../browser/attachment-state.js', import.meta.url), 'utf8');
const storageKey = 'codex-local-attachment-drafts-v1';
const threadOne = '/local/00000000-0000-0000-0000-000000000001';
const threadTwo = '/local/00000000-0000-0000-0000-000000000002';
const contextKey = (directory, route = threadOne) => JSON.stringify([directory.toLowerCase(), route.startsWith('/local/') ? `thread:${route.slice(7)}` : 'new']);
const file = (label, id) => ({ label, path: `D:\\uploads\\${id}\\${label}`, fsPath: `D:\\uploads\\${id}\\${label}` });

class Node {
  constructor(attributes = {}, text = '') { this.attributes = attributes; this.children = []; this.text = text; }
  get textContent() { return this.text + this.children.map(child => child.textContent).join(''); }
  getAttribute(name) { return this.attributes[name] ?? null; }
  append(child) { this.children.push(child); child.parent = this; }
  querySelectorAll() { return this.children.flatMap(child => [child, ...child.querySelectorAll()]); }
  closest() { return this.attributes.class?.split(' ').includes('group/composer-attachment') ? this : this.parent?.closest(); }
}
function chip(label, { chinese = false, path = null, tile = false, image = false } = {}) {
  const root = new Node({ class: 'group/composer-attachment relative', ...(path ? { 'data-attachment-path': path } : {}) });
  if (image) root.append(new Node({ alt: '用户附件' }));
  else root.append(new Node({}, label));
  if (tile) root.append(new Node({}, 'PNG'));
  const control = new Node({ 'aria-label': chinese ? `移除“${label}”` : `Remove ${label}` });
  root.append(control);
  return { root, control };
}
function boot({ storage = new Map(), route = threadOne, project = 'D:\\Code\\one', now = 100000000 } = {}) {
  const document = { chips: [], documentElement: {}, querySelectorAll() { return this.chips; } };
  const notices = [];
  const observers = [];
  class MutationObserver {
    constructor(callback) { this.callback = callback; observers.push(this); }
    observe() {}
    disconnect() { this.disconnected = true; }
  }
  const sandbox = { MutationObserver };
  vm.runInNewContext(source, sandbox);
  const state = sandbox.CodexWebModules.createAttachmentState({
    document, currentRoute: () => route, getProjectDirectory: () => project, now: () => now,
    storage: { getItem: key => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, value) },
    showFeature: message => notices.push(message),
  });
  return { state, storage, document, observers, notices,
    setRoute(value) { route = value; }, setProject(value) { project = value; },
    paths(key) { return Array.from(state.files(key), file => file.fsPath); },
  };
}
function submit(state, id) { state.recordTurn({ type: 'mcp-request', request: { id, method: 'turn/start' } }); }
function respond(state, id, error = null) { state.acknowledgeTurn({ type: 'mcp-response', message: { id, ...(error ? { error } : { result: { turn: {} } }) } }); }

test('removing myphoto.png keeps photo.png, including an image chip with no filename text', () => {
  const browser = boot();
  const photo = file('photo.png', 'one');
  const myphoto = file('myphoto.png', 'two');
  browser.state.saveSelection([photo, myphoto]);
  const first = chip(photo.label, { image: true });
  const second = chip(myphoto.label, { image: true });
  browser.document.chips = [first.root, second.root];
  assert.equal(browser.state.removeFromControl(second.control), true);
  assert.deepEqual(browser.paths(), [photo.fsPath]);
  assert.deepEqual(JSON.parse(browser.storage.get(storageKey))[browser.state.context()].files, [photo]);
});

test('Chinese quoted removal labels distinguish equal basenames with different upload paths', () => {
  const browser = boot();
  const firstFile = file('photo.png', 'one');
  const secondFile = file('photo.png', 'two');
  browser.state.saveSelection([firstFile, secondFile]);
  const first = chip('photo.png', { chinese: true, tile: true });
  const second = chip('photo.png', { chinese: true, tile: true });
  browser.document.chips = [first.root, second.root];
  assert.equal(browser.state.removeFromControl(second.control), true);
  assert.deepEqual(browser.paths(), [firstFile.fsPath]);
});

test('exact path hints identify a same-name chip independently of selection order', () => {
  const browser = boot();
  const firstFile = file('photo.png', 'one');
  const secondFile = file('photo.png', 'two');
  browser.state.saveSelection([firstFile, secondFile]);
  const first = chip('photo.png', { path: secondFile.fsPath });
  const second = chip('photo.png', { path: firstFile.fsPath });
  assert.equal(browser.state.removeChip(first.root, [first.root, second.root]), true);
  assert.deepEqual(browser.paths(), [firstFile.fsPath]);
});

test('exact path matching never treats a longer upload path as containing another identity', () => {
  const browser = boot();
  const firstFile = { label: 'photo.png', path: 'D:\\uploads\\photo.png', fsPath: 'D:\\uploads\\photo.png' };
  const secondFile = { label: 'photo.png.bak', path: `${firstFile.path}.bak`, fsPath: `${firstFile.fsPath}.bak` };
  browser.state.saveSelection([firstFile, secondFile]);
  const second = chip(secondFile.label, { path: secondFile.fsPath });
  assert.equal(browser.state.removeChip(second.root, [second.root]), true);
  assert.deepEqual(browser.paths(), [firstFile.fsPath]);
});

test('full path hints supersede earlier basename bindings when React reuses DOM elements', () => {
  const browser = boot();
  const firstFile = file('photo.png', 'one');
  const secondFile = file('photo.png', 'two');
  browser.state.saveSelection([firstFile, secondFile]);
  const first = chip('photo.png');
  const second = chip('photo.png');
  browser.state.syncChips([first.root, second.root]);
  second.root.attributes['data-attachment-path'] = firstFile.fsPath;
  assert.equal(browser.state.removeChip(second.root, [first.root, second.root]), true);
  assert.deepEqual(browser.paths(), [secondFile.fsPath]);
});

test('reordering same-name DOM chips preserves the original file identity', () => {
  const browser = boot();
  const firstFile = file('photo.png', 'one');
  const secondFile = file('photo.png', 'two');
  browser.state.saveSelection([firstFile, secondFile]);
  const first = chip('photo.png');
  const second = chip('photo.png');
  browser.state.syncChips([first.root, second.root]);
  assert.equal(browser.state.removeChip(first.root, [second.root, first.root]), true);
  assert.deepEqual(browser.paths(), [secondFile.fsPath]);
});

test('same-name uploads added in separate selections bind only the new DOM chip', () => {
  const browser = boot();
  const firstFile = file('photo.png', 'one');
  const secondFile = file('photo.png', 'two');
  const first = chip('photo.png');
  const second = chip('photo.png');
  browser.state.saveSelection([firstFile]);
  browser.state.syncChips([first.root]);
  browser.state.saveSelection([secondFile]);
  assert.equal(browser.state.removeChip(second.root, [first.root, second.root]), true);
  assert.deepEqual(browser.paths(), [firstFile.fsPath]);
});

test('ambiguous basename chips preserve all backup records instead of guessing', () => {
  const browser = boot();
  const firstFile = file('photo.png', 'one');
  const secondFile = file('photo.png', 'two');
  browser.state.saveSelection([firstFile, secondFile]);
  const only = chip('photo.png');
  assert.equal(browser.state.removeChip(only.root, [only.root]), false);
  assert.deepEqual(browser.paths(), [firstFile.fsPath, secondFile.fsPath]);
  const extra = chip('photo.png');
  const third = chip('photo.png');
  assert.equal(browser.state.removeChip(only.root, [only.root, extra.root, third.root]), false);
  assert.deepEqual(browser.paths(), [firstFile.fsPath, secondFile.fsPath]);
});

test('partial recovery never deletes a same-name backup that was not restored', () => {
  const firstFile = file('photo.png', 'one');
  const secondFile = file('photo.png', 'two');
  const storage = new Map([[storageKey, JSON.stringify({ [contextKey('D:\\Code\\one')]: { time: 100000000, files: [firstFile, secondFile] } })]]);
  const browser = boot({ storage });
  browser.state.saveSelection([secondFile]);
  const restored = chip('photo.png', { chinese: true });
  assert.equal(browser.state.removeChip(restored.root, [restored.root]), true);
  assert.deepEqual(browser.paths(), [firstFile.fsPath]);
});

test('successful submission removes only the restored subset and preserves older backups', () => {
  const firstFile = file('one.txt', 'one');
  const secondFile = file('two.txt', 'two');
  const storage = new Map([[storageKey, JSON.stringify({ [contextKey('D:\\Code\\one')]: { time: 100000000, files: [firstFile, secondFile] } })]]);
  const browser = boot({ storage });
  browser.state.saveSelection([secondFile]);
  submit(browser.state, 1);
  respond(browser.state, 1);
  assert.deepEqual(browser.paths(), [firstFile.fsPath]);
});

test('failed submissions preserve attachments and successful retries clear the matching snapshot', () => {
  const browser = boot();
  const firstFile = file('one.txt', 'one');
  const secondFile = file('two.txt', 'two');
  browser.state.saveSelection([firstFile]);
  submit(browser.state, 1);
  respond(browser.state, 1, { message: 'failed' });
  assert.deepEqual(browser.paths(), [firstFile.fsPath]);
  submit(browser.state, 2);
  browser.state.saveSelection([secondFile]);
  respond(browser.state, 2);
  assert.deepEqual(browser.paths(), [secondFile.fsPath]);
  submit(browser.state, 3);
  respond(browser.state, 3);
  assert.deepEqual(browser.paths(), []);
});

test('unrelated responses and missing results cannot acknowledge attachment submission', () => {
  const browser = boot();
  const firstFile = file('one.txt', 'one');
  browser.state.saveSelection([firstFile]);
  browser.state.recordTurn({ type: 'mcp-request', request: { id: 5, method: 'config/read' } });
  respond(browser.state, 5);
  assert.deepEqual(browser.paths(), [firstFile.fsPath]);
  submit(browser.state, 6);
  browser.state.acknowledgeTurn({ type: 'mcp-response', response: { id: 6 } });
  respond(browser.state, 6);
  assert.deepEqual(browser.paths(), [firstFile.fsPath]);
});

test('project and route contexts isolate removal and pending submission cleanup', () => {
  const browser = boot();
  const firstFile = file('one.txt', 'one');
  const secondFile = file('two.txt', 'two');
  const thirdFile = file('three.txt', 'three');
  browser.state.saveSelection([firstFile]);
  submit(browser.state, 1);
  browser.setRoute(threadTwo);
  browser.state.saveSelection([secondFile]);
  browser.setProject('D:\\Code\\two');
  browser.state.saveSelection([thirdFile]);
  respond(browser.state, 1);
  assert.deepEqual(browser.paths(), [thirdFile.fsPath]);
  browser.setProject('D:\\Code\\one');
  assert.deepEqual(browser.paths(), [secondFile.fsPath]);
  browser.setRoute(threadOne);
  assert.deepEqual(browser.paths(), []);
});

test('new-thread migration moves pending turns and preserves same-name chip bindings', () => {
  const browser = boot({ route: '/extension/panel/new' });
  const firstFile = file('photo.png', 'one');
  const secondFile = file('photo.png', 'two');
  browser.state.saveSelection([firstFile, secondFile]);
  const first = chip('photo.png');
  const second = chip('photo.png');
  browser.state.syncChips([first.root, second.root]);
  const newKey = browser.state.context();
  submit(browser.state, 1);
  browser.state.moveContext(threadOne);
  browser.setRoute(threadOne);
  assert.deepEqual(browser.paths(newKey), []);
  assert.equal(browser.state.removeChip(second.root, [second.root, first.root]), true);
  assert.deepEqual(browser.paths(), [firstFile.fsPath]);
  respond(browser.state, 1);
  assert.deepEqual(browser.paths(), []);
});

test('stored records expire after one day, validate descriptors, and retain at most 50 files', () => {
  const savedFiles = Array.from({ length: 55 }, (_, index) => file(`${index}.txt`, index));
  const key = contextKey('D:\\Code\\one');
  const otherKey = contextKey('D:\\Code\\one', threadTwo);
  const storage = new Map([[storageKey, JSON.stringify({
    [key]: { time: 100000000, files: [...savedFiles, { label: 'bad', path: null, fsPath: 'bad' }] },
    [otherKey]: { time: 100000000 - 86400001, files: [savedFiles[0]] },
  })]]);
  const browser = boot({ storage });
  assert.deepEqual(browser.paths(), savedFiles.slice(-50).map(file => file.fsPath));
  browser.setRoute(threadTwo);
  assert.deepEqual(browser.paths(), []);
});

test('a sessionStorage getter throwing SecurityError leaves attachments usable and reports unsaved recovery', () => {
  const sandbox = {};
  Object.defineProperty(sandbox, 'sessionStorage', {
    get() { throw Object.assign(new Error('Storage is disabled'), { name: 'SecurityError' }); },
  });
  vm.runInNewContext(source, sandbox);
  const notices = [];
  let state;
  assert.doesNotThrow(() => {
    state = sandbox.CodexWebModules.createAttachmentState({
      currentRoute: () => threadOne, getProjectDirectory: () => 'D:\\Code\\one',
      showFeature: message => notices.push(message),
    });
  });
  const selected = file('one.txt', 'one');
  assert.doesNotThrow(() => state.saveSelection([selected]));
  assert.match(notices[0], /无法保存恢复记录/);
  assert.equal(state.savedFiles()[0].fsPath, selected.fsPath);
  submit(state, 1);
  respond(state, 1);
  assert.equal(state.savedFiles().length, 0);
});

test('setItem failures report unsaved recovery while preserving usable attachment state', () => {
  const sandbox = {};
  vm.runInNewContext(source, sandbox);
  const notices = [];
  const state = sandbox.CodexWebModules.createAttachmentState({
    currentRoute: () => threadOne, getProjectDirectory: () => 'D:\\Code\\one',
    storage: { getItem() { return null; }, setItem() { throw new Error('unavailable'); } },
    showFeature: message => notices.push(message),
  });
  state.saveSelection([file('one.txt', 'one')]);
  assert.match(notices[0], /无法保存恢复记录/);
  assert.equal(state.savedFiles().length, 1);
  submit(state, 1);
  respond(state, 1);
  assert.equal(state.savedFiles().length, 0);
});

test('the observer establishes DOM identities before a same-name reorder and disconnects cleanly', () => {
  const browser = boot();
  const firstFile = file('photo.png', 'one');
  const secondFile = file('photo.png', 'two');
  browser.state.saveSelection([firstFile, secondFile]);
  const first = chip('photo.png');
  const second = chip('photo.png');
  const stop = browser.state.installChipObserver();
  browser.document.chips = [first.root, second.root];
  browser.observers[0].callback();
  browser.document.chips = [second.root, first.root];
  assert.equal(browser.state.removeFromControl(first.control), true);
  assert.deepEqual(browser.paths(), [secondFile.fsPath]);
  stop();
  assert.equal(browser.observers[0].disconnected, true);
});

test('English filenames ending in a Chinese quote retain the entire exact filename', () => {
  const browser = boot();
  const firstFile = file('photo.png”', 'one');
  browser.state.saveSelection([firstFile]);
  const first = chip(firstFile.label, { image: true });
  assert.equal(browser.state.removeChip(first.root, [first.root]), true);
  assert.deepEqual(browser.paths(), []);
});
