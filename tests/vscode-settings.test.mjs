import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { createVsCodeSettingsSource, extractExtensionSettingsRegistry, parseJsonc, updateJsoncSetting } from '../lib/vscode-settings.mjs';
import { installedExtension } from './helpers/installed-extension.mjs';

function entry(key, { kind = 'configuration', type = 'string', choices, defaultValue, access = 'read-write', vscode } = {}) {
  return { key, description: key, agentAccess: access, default: defaultValue, hostStorage: { kind, key }, vscode,
    schema: { type, ...(choices ? { enum: choices } : {}) },
    validate(value) {
      const actual = value === null ? 'null' : typeof value;
      if (!(Array.isArray(type) ? type : [type]).includes(actual) || choices && !choices.includes(value)) throw new Error(`Invalid value for setting: ${key}`);
      return structuredClone(value);
    },
  };
}

const fixtureRegistry = { extensionId: 'openai.chatgpt', entries: [
  entry('followUpQueueMode', { choices: ['queue', 'steer', 'interrupt'], defaultValue: 'steer', vscode: { default: 'queue' } }),
  entry('reviewDelivery', { choices: ['inline', 'detached'], defaultValue: 'inline' }),
  entry('localeOverride', { type: ['string', 'null'], defaultValue: null, vscode: { scope: 'application', default: null } }),
  entry('git-branch-prefix', { kind: 'global-state', defaultValue: 'codex/' }),
  entry('git-commit-instructions', { kind: 'global-state', defaultValue: '', access: 'read-only' }),
  entry('show-context-window-usage', { kind: 'persisted-atom', type: 'boolean', defaultValue: false }),
  entry('runCodexInWindowsSubsystemForLinux', { type: 'boolean', defaultValue: false, access: 'hidden' }),
  entry('optional-setting'),
] };

async function fixture(t, options = {}) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'codex-vscode-settings-test-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const userDirectory = path.join(directory, 'User');
  const projectDirectory = path.join(directory, 'project');
  await fs.mkdir(userDirectory, { recursive: true });
  await fs.mkdir(path.join(projectDirectory, '.vscode'), { recursive: true });
  const userSettingsPath = path.join(userDirectory, 'settings.json');
  const workspaceSettingsPath = path.join(projectDirectory, '.vscode', 'settings.json');
  await fs.writeFile(userSettingsPath, options.user ?? '{}\n');
  if (options.workspace !== undefined) await fs.writeFile(workspaceSettingsPath, options.workspace);
  const stateDatabasePath = path.join(userDirectory, 'globalStorage', 'state.vscdb');
  if (options.state) {
    await fs.mkdir(path.dirname(stateDatabasePath), { recursive: true });
    const database = new DatabaseSync(stateDatabasePath);
    database.exec('CREATE TABLE ItemTable (key TEXT UNIQUE, value TEXT)');
    database.prepare('INSERT INTO ItemTable(key, value) VALUES (?, ?)').run('openai.chatgpt', JSON.stringify(options.state));
    database.prepare('INSERT INTO ItemTable(key, value) VALUES (?, ?)').run('other.extension', JSON.stringify({ secret: 'unrelated-state' }));
    database.close();
  }
  const source = await createVsCodeSettingsSource({ registry: fixtureRegistry, userDataDirectory: userDirectory, projectDirectory, ...options.sourceOptions });
  return { directory, userSettingsPath, workspaceSettingsPath, stateDatabasePath, projectDirectory, source };
}

test('JSONC supports comments and trailing commas without changing comment-like string values', () => {
  const parsed = parseJsonc('\uFEFF{ // comment\n "url":"https://example.test/a/*b*/", "quoted":"\\\"//", /* comment */ "nested":{"list":[1,true,null,],}, }');
  assert.deepEqual(parsed, { url: 'https://example.test/a/*b*/', quoted: '"//', nested: { list: [1, true, null] } });
  assert.throws(() => parseJsonc('{/* missing terminator'), /Unterminated/);
  assert.throws(() => parseJsonc('{"a":1 "b":2}'), /comma/);
  assert.throws(() => parseJsonc('[]'), /object/);
});

test('changing and adding JSONC settings preserves comments, unrelated text, and CRLF', () => {
  const original = '{\r\n\t// user comment\r\n\t"editor.fontSize" : 15, // keep inline\r\n\t"chatgpt.reviewDelivery": "inline" // keep tail\r\n}\r\n';
  const changed = updateJsoncSetting(original, 'chatgpt.reviewDelivery', 'detached');
  assert.equal(changed, original.replace('"inline"', '"detached"'));
  const added = updateJsoncSetting(changed, 'chatgpt.followUpQueueMode', 'steer');
  assert.equal(parseJsonc(added)['chatgpt.followUpQueueMode'], 'steer');
  assert.ok(added.includes('\t"editor.fontSize" : 15, // keep inline\r\n'));
  assert.ok(added.includes('"detached", // keep tail\r\n'));
  assert.ok(added.endsWith('}\r\n'));
  assert.equal(added.replaceAll('\r\n', '').includes('\n'), false);
});

test('clearing a setting preserves comments and leaves valid JSONC', () => {
  const original = '{\n  "other": 1, // keep\n  "remove": true // explanation\n}\n';
  const changed = updateJsoncSetting(original, 'remove', undefined);
  assert.deepEqual(parseJsonc(changed), { other: 1 });
  assert.ok(changed.includes('// keep'));
  assert.ok(changed.includes('// explanation'));
  assert.deepEqual(parseJsonc(updateJsoncSetting('{"only":true,}', 'only', undefined)), {});
});

test('workspace settings override user settings while application settings remain at user scope', async t => {
  const { source } = await fixture(t, {
    user: '{"chatgpt.reviewDelivery":"inline","chatgpt.localeOverride":"zh-CN"}',
    workspace: '{/* project */"chatgpt.reviewDelivery":"detached","chatgpt.localeOverride":"fr",}',
  });
  assert.deepEqual(await source.read('reviewDelivery'), { effective: 'detached', configured: 'detached' });
  assert.deepEqual(await source.read('localeOverride'), { effective: 'zh-CN', configured: 'zh-CN' });
  assert.deepEqual(await source.read('followUpQueueMode'), { effective: 'queue', configured: undefined });
  const { sources } = await source.snapshot();
  assert.deepEqual(sources.map(value => value.kind), ['user', 'workspace']);
  assert.ok(sources.every(value => value.revision?.length === 64));
  assert.ok(sources.every(value => !Object.hasOwn(value, 'text') && !Object.hasOwn(value, 'value')));
});

test('invalid configured values fall back to defaults and undefined settings stay omitted', async t => {
  const { source } = await fixture(t, { user: '{"chatgpt.followUpQueueMode":"unsupported","chatgpt.localeOverride":null}' });
  const result = await source.readAll();
  assert.equal(result.values.followUpQueueMode, 'queue');
  assert.equal(Object.hasOwn(result.configuredValues, 'followUpQueueMode'), false);
  assert.equal(result.values.localeOverride, null);
  assert.equal(Object.hasOwn(result.configuredValues, 'localeOverride'), false);
  assert.equal(Object.hasOwn(result.values, 'optional-setting'), false);
  assert.throws(() => source.validate('followUpQueueMode', 'unsupported'), /Invalid/);
  assert.throws(() => source.definition('unknown'), /Unknown/);
});

test('extension state imports global and atom preferences through a read-only database', async t => {
  const { source, stateDatabasePath } = await fixture(t, { state: {
    'git-branch-prefix': 'feature/', 'persisted-atom-state': { 'show-context-window-usage': true, 'model-picker-preference': 'selected-model' },
  } });
  const before = await fs.readFile(stateDatabasePath);
  const snapshot = await source.snapshot();
  assert.equal(snapshot.values['git-branch-prefix'], 'feature/');
  assert.equal(snapshot.values['show-context-window-usage'], true);
  assert.equal(snapshot.persistedAtomState['model-picker-preference'], 'selected-model');
  assert.equal(snapshot.globalState.secret, undefined);
  const overrides = await source.readAll({ globalStateOverrides: { 'git-branch-prefix': 'web/' }, persistedAtomOverrides: { 'show-context-window-usage': false } });
  assert.equal(overrides.values['git-branch-prefix'], 'web/');
  assert.equal(overrides.values['show-context-window-usage'], false);
  assert.deepEqual(await fs.readFile(stateDatabasePath), before);
  await assert.rejects(source.write('git-branch-prefix', 'change/'), /state storage/);
  assert.deepEqual(await fs.readFile(stateDatabasePath), before);
});

test('agent settings distinguish configured values, effective defaults, and hidden definitions', async t => {
  const { source } = await fixture(t, { user: '{"chatgpt.reviewDelivery":"detached"}' });
  const result = await source.readForAgent();
  assert.equal(result.filePath, null);
  assert.deepEqual(Object.keys(result).sort(), ['definitions', 'effectiveSettings', 'filePath', 'settings']);
  assert.deepEqual(result.settings, { reviewDelivery: 'detached' });
  assert.equal(result.effectiveSettings.followUpQueueMode, 'queue');
  assert.equal(Object.hasOwn(result.settings, 'followUpQueueMode'), false);
  assert.equal(result.definitions.some(definition => definition.key === 'runCodexInWindowsSubsystemForLinux'), false);
  assert.equal(Object.hasOwn(result.effectiveSettings, 'runCodexInWindowsSubsystemForLinux'), false);
  assert.equal(result.definitions.find(definition => definition.key === 'git-commit-instructions').agentAccess, 'read-only');
  assert.deepEqual(Object.keys(result.definitions[0]).sort(), ['agentAccess', 'default', 'description', 'key', 'schema']);
});

test('re-reading a changed file immediately exposes VS Code edits and chat font settings', async t => {
  const { source, userSettingsPath, workspaceSettingsPath } = await fixture(t, { user: '{"chat.fontSize":14,"chat.editor.fontSize":12}' });
  assert.deepEqual(await source.readChatFontSettings(), { chatFontSize: 14, chatCodeFontSize: 12 });
  await fs.writeFile(workspaceSettingsPath, '{"chatgpt.followUpQueueMode":"interrupt","chat.fontSize":17}');
  assert.equal((await source.read('followUpQueueMode')).effective, 'interrupt');
  assert.deepEqual(await source.readChatFontSettings(), { chatFontSize: 17, chatCodeFontSize: 12 });
  await fs.writeFile(userSettingsPath, '{"chat.editor.fontSize":"invalid"}');
  assert.deepEqual(await source.readChatFontSettings(), { chatFontSize: 17, chatCodeFontSize: null });
});

test('writes update the effective configuration file without changing unrelated content', async t => {
  const user = '{\r\n  // unrelated\r\n  "editor.fontSize": 16,\r\n  "chatgpt.localeOverride": "zh-CN"\r\n}\r\n';
  const workspace = '{\n // project\n "chatgpt.reviewDelivery": "detached"\n}\n';
  const { source, userSettingsPath, workspaceSettingsPath } = await fixture(t, { user, workspace });
  await source.readAll();
  const result = await source.write('reviewDelivery', 'inline');
  assert.equal(result.filePath, workspaceSettingsPath);
  assert.equal(await fs.readFile(workspaceSettingsPath, 'utf8'), workspace.replace('"detached"', '"inline"'));
  assert.equal(await fs.readFile(userSettingsPath, 'utf8'), user);
  await source.write('localeOverride', 'en-US', { target: 'workspace' });
  assert.equal(await fs.readFile(userSettingsPath, 'utf8'), user.replace('"zh-CN"', '"en-US"'));
  await source.write('reviewDelivery', undefined);
  assert.equal((await source.read('reviewDelivery')).effective, 'inline');
  assert.equal((await source.read('reviewDelivery')).configured, undefined);
});

test('concurrent browser writes are serialized and preserve both settings', async t => {
  const { source, userSettingsPath } = await fixture(t);
  await source.readAll();
  await Promise.all([source.write('reviewDelivery', 'detached'), source.write('followUpQueueMode', 'interrupt')]);
  assert.deepEqual(parseJsonc(await fs.readFile(userSettingsPath, 'utf8')), { 'chatgpt.reviewDelivery': 'detached', 'chatgpt.followUpQueueMode': 'interrupt' });
  assert.deepEqual((await fs.readdir(path.dirname(userSettingsPath))).filter(name => name.startsWith('.codex-settings-')), []);
});

test('stale reads and invalid writes cannot overwrite settings changed in VS Code', async t => {
  const { source, userSettingsPath } = await fixture(t);
  await source.readAll();
  const changed = '{// externally edited\n "editor.fontSize":19\n}\n';
  await fs.writeFile(userSettingsPath, changed);
  await assert.rejects(source.write('reviewDelivery', 'detached'), /changed since/);
  assert.equal(await fs.readFile(userSettingsPath, 'utf8'), changed);
  await assert.rejects(source.write('reviewDelivery', 'wrong'), /Invalid/);
  assert.equal(await fs.readFile(userSettingsPath, 'utf8'), changed);
  await source.readAll();
  await source.write('reviewDelivery', 'detached');
  assert.equal(parseJsonc(await fs.readFile(userSettingsPath, 'utf8'))['editor.fontSize'], 19);
});

test('malformed JSONC is reported and never replaced by a write', async t => {
  const malformed = '{"editor.fontSize": 16, broken';
  const { source, userSettingsPath } = await fixture(t, { user: malformed });
  await assert.rejects(source.readAll(), /Cannot parse/);
  await assert.rejects(source.write('reviewDelivery', 'detached'), /Cannot parse/);
  assert.equal(await fs.readFile(userSettingsPath, 'utf8'), malformed);
});

test('code-workspace settings participate in precedence and retain folder definitions on write', async t => {
  const { source, directory, projectDirectory } = await fixture(t);
  const workspaceFilePath = path.join(directory, 'project.code-workspace');
  const original = '{\n // folders\n "folders": [{"path":"project"}],\n "settings": {"chatgpt.reviewDelivery":"detached"}\n}\n';
  await fs.writeFile(workspaceFilePath, original);
  const options = { projectDirectory, workspaceFilePath };
  assert.equal((await source.read('reviewDelivery', options)).effective, 'detached');
  const written = await source.write('reviewDelivery', 'inline', options);
  assert.equal(written.filePath, workspaceFilePath);
  assert.equal(await fs.readFile(workspaceFilePath, 'utf8'), original.replace('"detached"', '"inline"'));
  await fs.writeFile(workspaceFilePath, '{"folders":[{"path":"project"}]}');
  await source.readAll(options);
  await source.write('followUpQueueMode', 'steer', { ...options, target: 'workspace' });
  assert.deepEqual(parseJsonc(await fs.readFile(workspaceFilePath, 'utf8')), { folders: [{ path: 'project' }], settings: { 'chatgpt.followUpQueueMode': 'steer' } });
});

test('the installed extension registry supplies exact defaults, schemas, storage, and supported keys', async t => {
  const extension = await installedExtension(t);
  if (!extension) return;
  const sourceText = await fs.readFile(path.join(extension.directory, 'out', 'extension.js'), 'utf8');
  const entries = extractExtensionSettingsRegistry(sourceText);
  assert.ok(entries.length > 50);
  assert.equal(entries.find(value => value.key === 'git-branch-prefix').hostStorage.kind, 'global-state');
  assert.equal(entries.find(value => value.key === 'show-context-window-usage').hostStorage.kind, 'persisted-atom');
  assert.deepEqual(entries.find(value => value.key === 'reviewDelivery').schema.enum, ['inline', 'detached']);
  assert.ok(entries.excludedKeys.every(key => !entries.some(value => value.key === key)));
  const context = await fixture(t);
  const source = await createVsCodeSettingsSource({ extension, userSettingsPath: context.userSettingsPath, projectDirectory: context.projectDirectory, stateDatabasePath: null });
  assert.equal((await source.read('followUpQueueMode')).effective, 'queue');
  assert.equal(source.definition('show-context-window-usage').default, false);
  assert.throws(() => source.validate('reviewDelivery', 'invalid'), /Invalid/);
  assert.throws(() => source.definition('appshotSoundEnabled'), /Unknown/);
  const settings = await source.readForAgent();
  assert.equal(settings.filePath, null);
  assert.ok(settings.definitions.every(value => value.agentAccess !== 'hidden'));
  assert.equal(settings.effectiveSettings.reviewDelivery, 'inline');
});
