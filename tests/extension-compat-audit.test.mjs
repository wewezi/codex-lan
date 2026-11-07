import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { listInstalledExtensions } from '../lib/backend.mjs';
import { probeExtensionCompatibility, recordCompatibleExtension, selectCompatibleExtension } from '../lib/extension-compat.mjs';
import { auditInstalledExtensions, probeNativeExtensionCompatibility, requiredNativeMethods, validateNativeSchema,
  ensureNativeExtensionCompatibility, nativeCompatibilityChecks } from '../lib/extension-audit.mjs';
import { createCodexWebService } from '../lib/service.mjs';
import { extensionPlatformDirectory } from '../lib/platform-config.mjs';

const execFileAsync = promisify(execFile);
const registry = `function g(fn){return fn;}var E,A,V,D;
var Z={toJSONSchema:s=>s.json},F={lazy:fn=>fn};
var Boot=g(()=>{E=[
{key:"enabled-reasoning-efforts",agentAccess:"read-write",default:["ultra"],hostStorage:{kind:"globalState"},schema:{json:{type:"array",items:{type:"string",enum:["ultra"]}},safeParse(v){return {success:Array.isArray(v)&&v.every(x=>x==="ultra"),data:v};}}},
{key:"show-ultra-in-model-picker-slider",agentAccess:"read-write",default:false,hostStorage:{kind:"globalState"},schema:{json:{type:"boolean"},safeParse(v){return {success:typeof v==="boolean",data:v};}}}
];A=[...E],V=E.filter(e=>e.agentAccess!=="hidden"),D=(0,F.lazy)(()=>V.map(e=>({key:e.key,schema:Z.toJSONSchema(e.schema)})));});`;

async function environment(t) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'codex-compat-matrix-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  return { directory, stateFile: path.join(directory, 'state.json') };
}

async function installation(root, version) {
  const directory = path.join(root, `openai.chatgpt-${version}`);
  const webviewDirectory = path.join(directory, 'webview');
  const platformDirectory = extensionPlatformDirectory();
  const executable = path.join(directory, 'bin', platformDirectory, process.platform === 'win32' ? 'codex.exe' : 'codex');
  const files = {
    'package.json': JSON.stringify({ publisher: 'openai', name: 'chatgpt', version }),
    'out/extension.js': registry,
    'webview/index.html': '<head><script type="module" src="./assets/entry-test.js"></script></head>',
    'webview/assets/entry-test.js': 'export const entry = true;',
    'webview/assets/rolldown-runtime-test.js': 'export const runtime = true;',
    'webview/assets/dist-test.js': 'export function a(){} export class r{} export class t{} // jsonCompatibleWithBytes getRemoteMain',
    'webview/assets/initialize-app-host-services.extension-test.js': 'const protocol="72216192 enable_i18n locale_source";',
    'webview/assets/statsig-test.js': 'function layer(){return client.getLayer("x");}export{layer as m};',
    'webview/assets/locale-resolver-test.js': 'const locales={"../locales/zh-CN.json":()=>import("./zh-CN-test.js")};',
    'webview/assets/zh-CN-test.js': 'export default {"settings.ide.language.label":"语言"};',
    'webview/assets/model-queries-test.js': 'const includeUltraReasoningEffort=true;const gate="1186680773";',
  };
  await fs.mkdir(path.dirname(executable), { recursive: true });
  await fs.writeFile(executable, 'fixture1');
  for (const [file, content] of Object.entries(files)) {
    const target = path.join(directory, file);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, content);
  }
  return { directory, webviewDirectory, executable, version, modified: Number(version.split('.')[0]) };
}

const nativeProbe = async () => ({ checks: ['fixture-native'], isolatedConfig: true, modelTurnsSent: 0 });
async function pin(extension, stateFile) {
  return recordCompatibleExtension(await selectCompatibleExtension([extension], { stateFile }), { stateFile });
}
async function replace(extension, file, before, after) {
  const target = path.join(extension.directory, file);
  const source = await fs.readFile(target, 'utf8');
  assert.ok(source.includes(before));
  await fs.writeFile(target, source.replace(before, after));
}

test('audit examines a broken upgrade even when a usable pinned installation remains preferred', async t => {
  const { directory, stateFile } = await environment(t);
  const old = await installation(directory, '1.0.0');
  const upgrade = await installation(directory, '2.0.0');
  await pin(old, stateFile);
  const before = await fs.readFile(stateFile, 'utf8');
  await replace(upgrade, 'webview/assets/dist-test.js', 'class t', 'class renamed');
  const report = await auditInstalledExtensions({ roots: [directory], stateFile, nativeProbe });
  assert.equal(report.usable, true);
  assert.equal(report.selected.version, old.version);
  assert.equal(report.installations.length, 2);
  assert.match(report.rejectedVersions[0].reason, /RPC 导出/u);
  assert.equal(await fs.readFile(stateFile, 'utf8'), before);
});

test('removing the pinned version selects a compatible installed upgrade without rewriting the pin', async t => {
  const { directory, stateFile } = await environment(t);
  const old = await installation(directory, '1.0.0');
  const upgrade = await installation(directory, '2.0.0');
  await pin(old, stateFile);
  const before = await fs.readFile(stateFile, 'utf8');
  await fs.rm(old.directory, { recursive: true, force: true });
  const report = await auditInstalledExtensions({ roots: [directory], stateFile, nativeProbe });
  assert.equal(report.usable, true);
  assert.equal(report.selected.version, upgrade.version);
  assert.equal(report.selected.status, 'preflight');
  assert.equal(await fs.readFile(stateFile, 'utf8'), before);
});

for (const scenario of [
  { name: 'settings key removal', file: 'out/extension.js', before: 'show-ultra-in-model-picker-slider', after: 'future-slider', reason: /设置定义/u },
  { name: 'settings type change', file: 'out/extension.js', before: 'json:{type:"boolean"}', after: 'json:{type:"string"}', reason: /类型或 Ultra 枚举/u },
  { name: 'Chinese initialization protocol change', file: 'webview/assets/initialize-app-host-services.extension-test.js', before: 'locale_source', after: 'future_locale', reason: /语言初始化协议/u },
  { name: 'Chinese message export change', file: 'webview/assets/zh-CN-test.js', before: 'settings.ide.language.label', after: 'future.language.label', reason: /中文语言包接口/u },
  { name: 'Ultra feature protocol change', file: 'webview/assets/model-queries-test.js', before: '1186680773', after: 'future_gate', reason: /Ultra 档位协议/u },
]) {
  test(`asset upgrade matrix rejects ${scenario.name} with its concrete reason`, async t => {
    const { directory, stateFile } = await environment(t);
    const extension = await installation(directory, '2.0.0');
    await replace(extension, scenario.file, scenario.before, scenario.after);
    const report = await auditInstalledExtensions({ roots: [directory], stateFile, nativeProbe });
    assert.equal(report.usable, false);
    assert.equal(report.rejectedVersions[0].stage, 'frontend');
    assert.match(report.rejectedVersions[0].reason, scenario.reason);
    await assert.rejects(fs.access(stateFile), { code: 'ENOENT' });
  });
}

test('in-place binary changes invalidate verified identity even when size and timestamps are preserved', async t => {
  const { directory, stateFile } = await environment(t);
  const extension = await installation(directory, '1.0.0');
  const timestamp = new Date('2020-01-01T00:00:00Z');
  await fs.utimes(extension.executable, timestamp, timestamp);
  await pin(extension, stateFile);
  const record = await fs.readFile(stateFile, 'utf8');
  const before = await fs.stat(extension.executable);
  await fs.writeFile(extension.executable, 'fixture2');
  await fs.utimes(extension.executable, timestamp, timestamp);
  const after = await fs.stat(extension.executable);
  assert.equal(before.size, after.size);
  assert.equal(before.mtimeMs, after.mtimeMs);
  const selected = await selectCompatibleExtension([extension], { stateFile });
  assert.equal(selected.compatibility.status, 'preflight');
  assert.notEqual(selected.compatibility.fingerprint, JSON.parse(record).fingerprint);
  assert.equal(await fs.readFile(stateFile, 'utf8'), record);
});

test('incomplete installed versions are visible to audits rather than silently disappearing', async t => {
  const { directory, stateFile } = await environment(t);
  const incomplete = path.join(directory, 'openai.chatgpt-3.0.0');
  await fs.mkdir(incomplete);
  assert.equal((await listInstalledExtensions({ roots: [directory] })).length, 0);
  const report = await auditInstalledExtensions({ roots: [directory], stateFile, nativeProbe });
  assert.equal(report.usable, false);
  assert.equal(report.installations.length, 1);
  assert.equal(report.rejectedVersions[0].stage, 'installation');
  assert.match(report.rejectedVersions[0].reason, /缺少必需文件/u);
});

function nativeSchema() {
  return { oneOf: requiredNativeMethods.map(method => ({ properties: { method: { enum: [method] } } })), definitions: {
    ConfigReadParams: { properties: { cwd: { type: ['string', 'null'] } } },
    ThreadStartParams: { properties: { cwd: { type: ['string', 'null'] } } },
    ThreadResumeParams: { properties: { threadId: { type: 'string' } } },
    TurnStartParams: { properties: { threadId: { type: 'string' }, input: { type: 'array' },
      collaborationMode: { $ref: '#/definitions/CollaborationMode' } } },
    CollaborationMode: { type: 'object', properties: { settings: { $ref: '#/definitions/Settings' } } },
    Settings: { type: 'object', properties: { model: { type: 'string' },
      reasoning_effort: { $ref: '#/definitions/ReasoningEffort' }, developer_instructions: { type: ['string', 'null'] } } },
    ReasoningEffort: { type: 'string' },
  } };
}

test('native upgrade matrix rejects removed methods, changed turn fields, and restricted reasoning enums', () => {
  assert.equal(validateNativeSchema(nativeSchema()).ultraProtocol, true);
  const missingMethod = nativeSchema();
  missingMethod.oneOf.pop();
  assert.throws(() => validateNativeSchema(missingMethod), /turn\/start/u);
  const missingField = nativeSchema();
  delete missingField.definitions.TurnStartParams.properties.collaborationMode;
  assert.throws(() => validateNativeSchema(missingField), /TurnStartParams/u);
  const missingUltra = nativeSchema();
  missingUltra.definitions.ReasoningEffort.enum = ['low', 'high'];
  assert.throws(() => validateNativeSchema(missingUltra), /Ultra/u);
  const changedType = nativeSchema();
  changedType.definitions.ThreadResumeParams.properties.threadId.type = 'number';
  assert.throws(() => validateNativeSchema(changedType), /ThreadResumeParams/u);
  const changedCollaboration = nativeSchema();
  delete changedCollaboration.definitions.Settings.properties.reasoning_effort;
  assert.throws(() => validateNativeSchema(changedCollaboration), /协作模式/u);
});

function fakeNative(platform = process.platform) {
  return { closes: 0, async start() {}, async request(method) {
    if (method === 'config/read') return { config: { features: { code_mode_host: true,
      ...(platform === 'win32' ? { windows_sandbox_service: true } : {}) } } };
    return { data: [{ supportedReasoningEfforts: [{ reasoningEffort: 'ultra' }] }] };
  }, async close() { this.closes++; } };
}

function nativeCommands(platform = process.platform) {
  let directory;
  return { get directory() { return directory; }, async runCommand(_executable, args, options) {
    directory = options.cwd;
    assert.equal(options.env.CODEX_HOME, directory);
    assert.equal(options.env.OPENAI_API_KEY, undefined);
    assert.equal(options.windowsHide, true);
    if (args[0] === '--version') return { stdout: 'fixture-codex\n' };
    assert.ok(args.includes('features.code_mode_host=true'));
    assert.equal(args.includes('features.windows_sandbox_service=true'), platform === 'win32');
    const schemaDirectory = args[args.indexOf('--out') + 1];
    await fs.mkdir(schemaDirectory);
    await fs.writeFile(path.join(schemaDirectory, 'ClientRequest.json'), JSON.stringify(nativeSchema()));
    return { stdout: '' };
  } };
}

test('native audit closes its backend and RPC and removes its isolated configuration directory', async () => {
  const backend = fakeNative();
  const commands = nativeCommands();
  let rpcCloses = 0;
  const result = await probeNativeExtensionCompatibility({ executable: 'fixture' }, {
    runCommand: commands.runCommand, createBackend: () => backend,
    createRpc: async () => ({ close() { rpcCloses++; } }),
  });
  assert.equal(result.isolatedConfig, true);
  assert.equal(result.modelTurnsSent, 0);
  assert.equal(backend.closes, 1);
  assert.equal(rpcCloses, 1);
  await assert.rejects(fs.access(commands.directory), { code: 'ENOENT' });
});

test('Linux native audit omits the Windows feature and passes the configured workspace root to RPC', async () => {
  const commands = nativeCommands('linux');
  const backend = fakeNative('linux');
  const workspaceRoot = path.resolve('fixture-workspaces');
  let backendOptions;
  let rpcOptions;
  const result = await probeNativeExtensionCompatibility({ executable: 'fixture' }, {
    platform: 'linux', workspaceRoot, runCommand: commands.runCommand,
    createBackend(options) { backendOptions = options; return backend; },
    async createRpc(options) { rpcOptions = options; return { close() {} }; },
  });
  assert.equal(result.isolatedConfig, true);
  assert.equal(backendOptions.platform, 'linux');
  assert.equal(rpcOptions.workspaceRoot, workspaceRoot);
  assert.equal(rpcOptions.projectDirectory, commands.directory);
  assert.equal(backend.closes, 1);
});

test('a late RPC initialization after native audit timeout is closed and cannot survive cleanup', async () => {
  const backend = fakeNative();
  const commands = nativeCommands();
  let resolveRpc;
  let rpcCloses = 0;
  const audit = probeNativeExtensionCompatibility({ executable: 'fixture' }, {
    timeoutMs: 150, runCommand: commands.runCommand, createBackend: () => backend,
    createRpc: () => new Promise(resolve => { resolveRpc = resolve; }),
  });
  await assert.rejects(audit, /超时/u);
  assert.ok(resolveRpc);
  assert.equal(backend.closes, 1);
  await assert.rejects(fs.access(commands.directory), { code: 'ENOENT' });
  resolveRpc({ close() { rpcCloses++; } });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(rpcCloses, 1);
});

test('a native backend failure can fall back to another statically compatible installation', async t => {
  const { directory, stateFile } = await environment(t);
  const old = await installation(directory, '1.0.0');
  const upgrade = await installation(directory, '2.0.0');
  const report = await auditInstalledExtensions({ candidates: [upgrade, old], stateFile,
    nativeProbe: async extension => { if (extension.version === upgrade.version) throw new Error('native handshake changed'); return nativeProbe(); },
  });
  assert.equal(report.usable, true);
  assert.equal(report.selected.version, old.version);
  assert.match(report.rejectedVersions[0].reason, /native handshake changed/u);
});

test('the command exits nonzero with a structured report when no usable version is installed', async t => {
  const { directory } = await environment(t);
  const output = path.join(directory, 'report.json');
  await assert.rejects(execFileAsync(process.execPath, ['scripts/check-extension-compat.mjs', '--root', directory, '--output', output],
    { windowsHide: true, cwd: path.resolve('.') }), error => error.code === 1);
  const report = JSON.parse(await fs.readFile(output, 'utf8'));
  assert.equal(report.usable, false);
  assert.equal(report.policy.writesCompatibilityPin, false);
  assert.equal(report.policy.modelTurnsSent, 0);
});

const completedNativeProbe = async () => ({ checks: [...nativeCompatibilityChecks] });

test('a completed native audit is retained in the successful-version record and skips an unchanged installation', async t => {
  const { directory, stateFile } = await environment(t);
  const extension = await installation(directory, '1.0.0');
  const selected = await selectCompatibleExtension([extension], { stateFile });
  let audits = 0;
  const probe = async () => { audits++; return completedNativeProbe(); };
  await ensureNativeExtensionCompatibility(selected, { probe });
  assert.equal(audits, 1);
  await recordCompatibleExtension(selected, { stateFile });
  const unchanged = await selectCompatibleExtension([extension], { stateFile });
  assert.equal(unchanged.compatibility.status, 'verified');
  await ensureNativeExtensionCompatibility(unchanged, { probe });
  assert.equal(audits, 1);
  assert.ok(nativeCompatibilityChecks.every(check => unchanged.compatibility.checks.includes(check)));
});

test('frontend-only verified records receive the missing native audit and update the same pin', async t => {
  const { directory, stateFile } = await environment(t);
  const extension = await installation(directory, '1.0.0');
  await pin(extension, stateFile);
  const before = JSON.parse(await fs.readFile(stateFile, 'utf8'));
  const selected = await selectCompatibleExtension([extension], { stateFile });
  assert.equal(selected.compatibility.status, 'verified');
  let audits = 0;
  await ensureNativeExtensionCompatibility(selected, { probe: async () => { audits++; return completedNativeProbe(); } });
  await recordCompatibleExtension(selected, { stateFile });
  const after = JSON.parse(await fs.readFile(stateFile, 'utf8'));
  assert.equal(audits, 1);
  assert.equal(after.fingerprint, before.fingerprint);
  assert.ok(nativeCompatibilityChecks.every(check => after.checks.includes(check)));
});

test('content replacement and selection after pinned-version removal both require a fresh native audit', async t => {
  const { directory, stateFile } = await environment(t);
  const old = await installation(directory, '1.0.0');
  const initial = await selectCompatibleExtension([old], { stateFile });
  await ensureNativeExtensionCompatibility(initial, { probe: completedNativeProbe });
  await recordCompatibleExtension(initial, { stateFile });
  await fs.writeFile(old.executable, 'fixture2');
  const replacement = await selectCompatibleExtension([old], { stateFile });
  let auditedVersions = [];
  const probe = async extension => { auditedVersions.push(extension.version); return completedNativeProbe(); };
  await ensureNativeExtensionCompatibility(replacement, { probe });
  assert.equal(replacement.compatibility.status, 'preflight');
  await fs.rm(old.directory, { recursive: true, force: true });
  const upgrade = await installation(directory, '2.0.0');
  const newlySelected = await selectCompatibleExtension([upgrade], { stateFile });
  await ensureNativeExtensionCompatibility(newlySelected, { probe });
  assert.deepEqual(auditedVersions, [old.version, upgrade.version]);
});

test('default service construction rejects missing native thread/turn protocol before starting a shared child or recording the upgrade', async t => {
  const { directory } = await environment(t);
  const runtimeDirectory = path.join(directory, 'runtime');
  const stateFile = path.join(runtimeDirectory, 'extension-compat.json');
  const old = await installation(directory, '1.0.0');
  const upgrade = await installation(directory, '2.0.0');
  await pin(old, stateFile);
  const before = await fs.readFile(stateFile, 'utf8');
  const selected = await selectCompatibleExtension([upgrade], { stateFile });
  let sharedChildren = 0;
  await assert.rejects(createCodexWebService({ port: 0, workspaceRoot: directory, projectDirectory: directory,
    runtimeDirectory, accessKey: 'fixture-access-key-with-at-least-32-bytes', extension: selected, settingsSource: null,
    createBackend() { sharedChildren++; },
    nativeCompatibilityProbe: async () => { const schema = nativeSchema(); schema.oneOf.pop(); validateNativeSchema(schema); },
  }), error => error.code === 'extension_incompatible' && /turn\/start/u.test(error.message));
  assert.equal(sharedChildren, 0);
  assert.equal(await fs.readFile(stateFile, 'utf8'), before);
  await assert.rejects(fs.access(path.join(runtimeDirectory, 'server.json')), { code: 'ENOENT' });
});

test('injected service preflight skips native installation audit for isolated reliability fixtures', async t => {
  const { directory } = await environment(t);
  const extension = await installation(directory, '1.0.0');
  extension.compatibility = { status: 'preflight', checks: ['fixture-interface'], fingerprint: 'fixture' };
  let audits = 0;
  const service = await createCodexWebService({ port: 0, workspaceRoot: directory, projectDirectory: directory,
    runtimeDirectory: path.join(directory, 'runtime'), accessKey: 'fixture-access-key-with-at-least-32-bytes',
    extension, settingsSource: null, preflight: async () => {},
    nativeCompatibilityProbe: async () => { audits++; throw new Error('must not execute'); },
  });
  await service.close();
  assert.equal(audits, 0);
  assert.equal(service.backend.active, null);
});
