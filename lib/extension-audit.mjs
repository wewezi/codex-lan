import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { CodexBackend, listInstalledExtensions } from './backend.mjs';
import { probeExtensionCompatibility, selectCompatibleExtension, defaultCompatibilityStateFile } from './extension-compat.mjs';
import { createRpcSession } from './rpc-services.mjs';
import { hasUltraReasoningEffort } from './model-capabilities.mjs';
import { appServerFeatureArgs } from './platform-config.mjs';

const execFileAsync = promisify(execFile);
export const requiredNativeMethods = Object.freeze([
  'initialize', 'config/read', 'model/list', 'thread/start', 'thread/resume', 'thread/list', 'turn/start',
]);
export const nativeCompatibilityChecks = Object.freeze([
  'native-version', 'native-schema', 'native-handshake', 'native-config', 'native-model-directory', 'native-host-rpc',
]);

// Reuse the successful-version record: only a complete native preflight for
// this exact adapter/content fingerprint permits skipping the disposable audit.
export async function ensureNativeExtensionCompatibility(extension, { probe = probeNativeExtensionCompatibility, workspaceRoot } = {}) {
  const compatibility = extension.compatibility;
  if (!compatibility || !Array.isArray(compatibility.checks)) throw new Error('不能审计未经前端兼容预检的插件。');
  if (compatibility.status === 'verified' && nativeCompatibilityChecks.every(check => compatibility.checks.includes(check))) return;
  try {
    const native = await probe(extension, { workspaceRoot });
    if (!Array.isArray(native?.checks) || !nativeCompatibilityChecks.every(check => native.checks.includes(check))) {
      throw new Error('原生兼容检查未完成全部必需步骤。');
    }
    compatibility.checks = [...new Set([...compatibility.checks, ...native.checks])];
  } catch (cause) {
    const error = new Error(`插件 ${extension.version} 未通过原生兼容检查：${cause.message}`);
    error.code = 'extension_incompatible';
    error.failures = [{ version: extension.version, stage: cause.stage ?? 'native', reason: cause.message }];
    throw error;
  }
}

export function validateNativeSchema(schema) {
  const methods = new Set((schema.oneOf || schema.anyOf || [])
    .flatMap(variant => variant.properties?.method?.enum || []));
  const missing = requiredNativeMethods.filter(method => !methods.has(method));
  if (missing.length) throw new Error(`原生协议缺少必需方法：${missing.join('、')}。`);
  const definitions = schema.definitions || {};
  const variants = node => {
    if (!node) return [];
    if (node.$ref?.startsWith('#/definitions/')) return variants(definitions[node.$ref.slice('#/definitions/'.length)]);
    if (node.anyOf || node.oneOf) return (node.anyOf || node.oneOf).flatMap(variants);
    return [node];
  };
  const acceptsType = (node, type) => variants(node).some(value =>
    Array.isArray(value.type) ? value.type.includes(type) : value.type === type);
  for (const [name, fields] of [
    ['ConfigReadParams', { cwd: 'string' }], ['ThreadStartParams', { cwd: 'string' }],
    ['ThreadResumeParams', { threadId: 'string' }],
    ['TurnStartParams', { threadId: 'string', input: 'array', collaborationMode: 'object' }],
  ]) {
    if (Object.entries(fields).some(([field, type]) => !acceptsType(definitions[name]?.properties?.[field], type))) {
      throw new Error(`原生协议 ${name} 的必需字段发生变化。`);
    }
  }
  const efforts = definitions.ReasoningEffort;
  if (efforts?.type !== 'string' || (efforts.enum && !efforts.enum.includes('ultra'))) {
    throw new Error('原生协议不再接受 Ultra 推理档位。');
  }
  const collaboration = variants(definitions.TurnStartParams.properties.collaborationMode)
    .find(value => value.type === 'object');
  const settings = variants(collaboration?.properties?.settings).find(value => value.type === 'object');
  if (!acceptsType(settings?.properties?.model, 'string') || !acceptsType(settings?.properties?.reasoning_effort, 'string')
    || !acceptsType(settings?.properties?.developer_instructions, 'string')) {
    throw new Error('原生协作模式的模型或推理设置字段发生变化。');
  }
  return { methods: [...requiredNativeMethods], ultraProtocol: true };
}

function isolatedEnvironment(directory) {
  const required = new Set(['PATH', 'PATHEXT', 'SYSTEMROOT', 'WINDIR', 'COMSPEC', 'TMP', 'TEMP', 'HOME',
    'USERPROFILE', 'LOCALAPPDATA', 'APPDATA', 'PROGRAMFILES', 'PROGRAMFILES(X86)', 'HOMEDRIVE', 'HOMEPATH',
    'TERM', 'LANG', 'LC_ALL', 'LC_CTYPE']);
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => required.has(key.toUpperCase())));
  return { ...env, CODEX_HOME: directory };
}

function deadline(promise, timeoutMs) {
  let timer;
  return Promise.race([promise, new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error('原生兼容验证超时。')), timeoutMs);
  })]).finally(() => clearTimeout(timer));
}

// This uses no existing account/config directory and sends no model turns.
// CLI flags match the process-local feature overrides used by the IDE adapter.
export async function probeNativeExtensionCompatibility(extension, {
  timeoutMs = 30_000, runCommand = execFileAsync, createBackend = options => new CodexBackend(options),
  createRpc = createRpcSession, platform = process.platform, workspaceRoot,
} = {}) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'codex-extension-audit-'));
  let backend;
  let rpc;
  let active = true;
  const assertActive = () => { if (!active) throw new Error('原生兼容验证已结束。'); };
  let stage = 'native-version';
  try {
    const env = isolatedEnvironment(directory);
    await fs.writeFile(path.join(directory, 'config.toml'),
      'approval_policy = "never"\nsandbox_mode = "read-only"\n[analytics]\nenabled = false\n');
    const commandOptions = { cwd: directory, env, timeout: timeoutMs, windowsHide: true, maxBuffer: 4 * 1024 * 1024 };
    const version = await runCommand(extension.executable, ['--version'], commandOptions);
    stage = 'native-schema';
    const schemaDirectory = path.join(directory, 'schema');
    await runCommand(extension.executable, [
      ...appServerFeatureArgs(platform),
      'app-server', 'generate-json-schema', '--experimental', '--out', schemaDirectory,
    ], commandOptions);
    const source = await fs.readFile(path.join(schemaDirectory, 'ClientRequest.json'), 'utf8');
    const protocol = validateNativeSchema(JSON.parse(source));
    stage = 'native-handshake';
    backend = createBackend({ executable: extension.executable, cwd: directory, env, platform });
    await deadline((async () => {
      await backend.start();
      assertActive();
      stage = 'native-config';
      const config = await backend.request('config/read', { cwd: directory, includeLayers: false });
      assertActive();
      if (config.config?.features?.code_mode_host !== true
        || (platform === 'win32' && config.config?.features?.windows_sandbox_service !== true)) {
        throw new Error('原生程序未应用 IDE 宿主功能参数。');
      }
      stage = 'native-model-directory';
      const catalog = await backend.request('model/list', { includeHidden: false });
      assertActive();
      if (!Array.isArray(catalog.data) || !hasUltraReasoningEffort(catalog)) {
        throw new Error('原生模型目录未提供可用的 Ultra 档位。');
      }
      stage = 'native-host-rpc';
      const createdRpc = await createRpc({ extension, sessionId: 'extension-audit', send() {},
        projectDirectory: directory, workspaceRoot: workspaceRoot ?? directory });
      if (!active) { createdRpc.close(); assertActive(); }
      rpc = createdRpc;
      rpc.close();
      rpc = null;
      return catalog;
    })(), timeoutMs);
    return { version: String(version.stdout).trim(), ...protocol,
      schemaFingerprint: createHash('sha256').update(source).digest('hex'),
      checks: [...nativeCompatibilityChecks],
      isolatedConfig: true, modelTurnsSent: 0 };
  } catch (error) {
    const diagnostic = new Error(`${stage}：${error.code === 'ETIMEDOUT' || error.killed ? '原生验证进程超时。' : error.message}`);
    diagnostic.stage = stage;
    throw diagnostic;
  } finally {
    active = false;
    try { rpc?.close(); }
    finally {
      try { await backend?.close(); }
      finally {
        const target = path.resolve(directory);
        if (path.dirname(target) !== path.resolve(os.tmpdir()) || !path.basename(target).startsWith('codex-extension-audit-')) {
          throw new Error('兼容验证临时目录范围无效。');
        }
        await fs.rm(target, { recursive: true, force: true });
      }
    }
  }
}

// Audit every installation even if selection prefers a previously verified one.
// A rejected update is diagnostic; a usable installed fallback makes exit 0.
export async function auditInstalledExtensions({
  roots, stateFile = defaultCompatibilityStateFile, candidates,
  probe = probeExtensionCompatibility, nativeProbe = probeNativeExtensionCompatibility,
} = {}) {
  const installations = candidates ?? await listInstalledExtensions({ roots, includeIncomplete: true });
  const results = [];
  const outcomes = new Map();
  for (const extension of installations) {
    let stage = 'installation';
    try {
      if (extension.discoveryError) throw new Error(extension.discoveryError);
      stage = 'frontend';
      const frontend = await probe(extension);
      stage = 'native';
      const native = await nativeProbe(extension);
      outcomes.set(extension.directory, { frontend });
      results.push({ version: extension.version, directory: extension.directory, compatible: true,
        fingerprint: frontend.fingerprint, checks: [...frontend.checks, ...native.checks], native });
    } catch (error) {
      const reason = error.message;
      outcomes.set(extension.directory, { reason });
      results.push({ version: extension.version, directory: extension.directory, compatible: false,
        stage: error.stage || stage, reason });
    }
  }
  let selected;
  let selectionError;
  try {
    selected = await selectCompatibleExtension(installations, { stateFile, probe: async extension => {
      const outcome = outcomes.get(extension.directory);
      if (outcome.reason) throw new Error(outcome.reason);
      return outcome.frontend;
    } });
  } catch (error) { selectionError = error.message; }
  return { checkedAt: new Date().toISOString(), usable: Boolean(selected),
    selected: selected ? { version: selected.version, directory: selected.directory,
      status: selected.compatibility.status, fingerprint: selected.compatibility.fingerprint } : null,
    installations: results,
    rejectedVersions: results.filter(result => !result.compatible).map(({ version, stage, reason }) => ({ version, stage, reason })),
    ...(selectionError ? { error: selectionError } : {}),
    policy: { readsUserCodexConfig: false, modifiesInstallation: false, writesCompatibilityPin: false,
      modelTurnsSent: 0, successRequiresUsableInstalledVersion: true } };
}
