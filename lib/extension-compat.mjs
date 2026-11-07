import fs from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { extractExtensionSettingsRegistry } from './vscode-settings.mjs';
import { findExtensionLocaleAsset } from './locale.mjs';

export const compatibilityRevision = 2;
export const defaultCompatibilityStateFile = fileURLToPath(new URL('../.runtime/extension-compat.json', import.meta.url));

function dataModule(source) {
  return `data:text/javascript;base64,${Buffer.from(source).toString('base64')}`;
}

function sameExtension(candidate, record) {
  return record?.revision === compatibilityRevision && record.version === candidate.version
    && path.resolve(record.directory) === path.resolve(candidate.directory);
}

// Check the concrete interfaces this adapter uses, without activating VS Code
// or starting Codex. This is a preflight, not proof of an end-to-end session.
export async function probeExtensionCompatibility(extension) {
  const webview = extension.webviewDirectory ?? path.join(extension.directory, 'webview');
  const assets = path.join(webview, 'assets');
  const fingerprint = createHash('sha256').update(`adapter-compatibility-${compatibilityRevision}\n`);
  const checks = [];
  async function read(file) {
    const content = await fs.readFile(file, 'utf8');
    fingerprint.update(path.relative(extension.directory, file)).update('\0').update(content).update('\0');
    return content;
  }
  const manifest = JSON.parse(await read(path.join(extension.directory, 'package.json')));
  if (manifest.publisher !== 'openai' || manifest.name !== 'chatgpt' || manifest.version !== extension.version) {
    throw new Error('插件身份或版本信息不匹配。');
  }
  const executable = await fs.stat(extension.executable);
  if (!executable.isFile()) throw new Error('插件的 Codex 程序不存在。');
  fingerprint.update(path.relative(extension.directory, extension.executable)).update('\0');
  // Content identity is required: an in-place upgrade can keep both size and
  // timestamps while replacing the executable under the same version number.
  for await (const chunk of createReadStream(extension.executable)) fingerprint.update(chunk);
  fingerprint.update('\0');
  checks.push('extension-and-backend');

  const index = await read(path.join(webview, 'index.html'));
  if (!index.includes('<head>') || !index.includes('type="module"')) throw new Error('插件页面入口格式发生变化。');
  for (const [, asset] of index.matchAll(/(?:src|href)="\.\/([^"?#]+)"/gu)) {
    const resolved = path.resolve(webview, asset);
    if (!resolved.startsWith(path.resolve(webview) + path.sep)) throw new Error('插件页面入口包含无效资源路径。');
    const info = await fs.stat(resolved);
    if (!info.isFile()) throw new Error(`插件页面资源缺失：${path.basename(asset)}`);
    await read(resolved);
  }
  checks.push('webview-entry');

  const names = await fs.readdir(assets);
  const runtimeName = names.find(name => /^rolldown-runtime-.*\.js$/u.test(name));
  if (!runtimeName) throw new Error('插件前端模块运行时缺失。');
  const runtimeUrl = dataModule(await read(path.join(assets, runtimeName)));
  let rpcSource;
  for (const name of names.filter(name => /^dist-.*\.js$/u.test(name))) {
    const source = await fs.readFile(path.join(assets, name), 'utf8');
    if (source.includes('jsonCompatibleWithBytes') && source.includes('getRemoteMain')) {
      rpcSource = await read(path.join(assets, name));
      break;
    }
  }
  if (!rpcSource) throw new Error('插件前端 RPC 接口缺失。');
  const library = await import(dataModule(rpcSource.replaceAll(`./${runtimeName}`, runtimeUrl)));
  if (typeof library.a !== 'function') {
    throw new Error('插件前端 RPC 导出接口发生变化。');
  }
  library.a();
  if (typeof library.r !== 'function' || typeof library.t !== 'function') {
    throw new Error('插件前端 RPC 导出接口发生变化。');
  }
  new library.r();
  checks.push('rpc-runtime');

  const settings = extractExtensionSettingsRegistry(await read(path.join(extension.directory, 'out', 'extension.js')));
  if (!settings.length || !settings.some(setting => setting.key === 'enabled-reasoning-efforts')
    || !settings.some(setting => setting.key === 'show-ultra-in-model-picker-slider')) {
    throw new Error('插件设置定义缺少本地适配所需的推理档位设置。');
  }
  const efforts = settings.find(setting => setting.key === 'enabled-reasoning-efforts');
  const ultraSlider = settings.find(setting => setting.key === 'show-ultra-in-model-picker-slider');
  try {
    if (efforts.schema?.type !== 'array' || ultraSlider.schema?.type !== 'boolean') throw new Error('schema');
    efforts.validate(['ultra']);
    ultraSlider.validate(true);
  } catch {
    throw new Error('插件推理档位设置的类型或 Ultra 枚举发生变化。');
  }
  checks.push('settings-registry');

  const localeLoaderName = names.find(name => /^initialize-app-host-services\.extension-[\w-]+\.js$/u.test(name));
  if (!localeLoaderName) throw new Error('插件语言初始化模块缺失。');
  const localeLoader = await read(path.join(assets, localeLoaderName));
  if (!/72216192/u.test(localeLoader) || !/enable_i18n/u.test(localeLoader) || !/locale_source/u.test(localeLoader)) {
    throw new Error('插件语言初始化协议发生变化。');
  }
  const statsigName = names.find(name => /^statsig-[\w-]+\.js$/u.test(name));
  if (!statsigName) throw new Error('插件前端功能配置模块缺失。');
  const statsig = await read(path.join(assets, statsigName));
  const layerHook = /([\w$]+) as m[,}]/u.exec(statsig.slice(statsig.lastIndexOf('export{')))?.[1];
  const layerHookOffset = layerHook ? statsig.indexOf(`function ${layerHook}(`) : -1;
  if (layerHookOffset < 0 || !statsig.slice(layerHookOffset, layerHookOffset + 700).includes('getLayer')) {
    throw new Error('插件中文配置的前端 Layer 接口发生变化。');
  }
  const localeResolverName = names.find(name => /^locale-resolver-[\w-]+\.js$/u.test(name));
  if (!localeResolverName) throw new Error('插件语言资源解析器缺失。');
  await read(path.join(assets, localeResolverName));
  const chinese = await findExtensionLocaleAsset(extension, 'zh-CN');
  if (!chinese) throw new Error('插件中文语言包缺失。');
  const languageSource = await read(chinese.filePath);
  const messages = await import(dataModule(languageSource.replaceAll(`./${runtimeName}`, runtimeUrl)));
  if (typeof messages.default?.['settings.ide.language.label'] !== 'string') {
    throw new Error('插件中文语言包接口发生变化。');
  }
  checks.push('chinese-locale');

  const modelQueriesName = names.find(name => /^model-queries-[\w-]+\.js$/u.test(name));
  if (!modelQueriesName) throw new Error('插件模型目录模块缺失。');
  const modelQueries = await read(path.join(assets, modelQueriesName));
  if (!modelQueries.includes('includeUltraReasoningEffort') || !modelQueries.includes('1186680773')) {
    throw new Error('插件 Ultra 档位协议发生变化。');
  }
  checks.push('model-capabilities');
  return { fingerprint: fingerprint.digest('hex'), checks };
}

async function readRecord(stateFile) {
  if (!stateFile) return null;
  try {
    const record = JSON.parse(await fs.readFile(stateFile, 'utf8'));
    return typeof record?.directory === 'string' && typeof record?.version === 'string' ? record : null;
  } catch { return null; }
}

export async function selectCompatibleExtension(candidates, {
  stateFile = defaultCompatibilityStateFile, probe = probeExtensionCompatibility,
} = {}) {
  if (!candidates.length) throw new Error('没有找到 VS Code Codex 插件自带的网页和可执行程序。');
  const previous = await readRecord(stateFile);
  const ordered = [...candidates].sort((left, right) => Number(sameExtension(right, previous)) - Number(sameExtension(left, previous))
    || (right.modified ?? 0) - (left.modified ?? 0)
    || right.version.localeCompare(left.version, undefined, { numeric: true }));
  const failures = [];
  for (const candidate of ordered) {
    try {
      const result = await probe(candidate);
      if (typeof result?.fingerprint !== 'string' || !Array.isArray(result.checks)) throw new Error('兼容检查未返回有效结果。');
      const verified = sameExtension(candidate, previous) && previous.fingerprint === result.fingerprint;
      const newer = candidates.filter(extension => extension.version.localeCompare(candidate.version, undefined, { numeric: true }) > 0)
        .sort((left, right) => right.version.localeCompare(left.version, undefined, { numeric: true }))[0];
      const { modified, ...extension } = candidate;
      const checks = verified ? [...new Set([...result.checks, ...(previous.checks ?? [])])] : result.checks;
      return { ...extension, compatibility: { status: verified ? 'verified' : 'preflight', ...result, checks,
        skippedVersions: failures,
        ...(verified && newer ? { updateAvailable: newer.version } : {}),
        ...(failures.length ? { warning: `已跳过不兼容插件 ${failures.map(failure => failure.version).join('、')}，使用 ${candidate.version}。` } : {}),
      } };
    } catch (error) {
      failures.push({ version: candidate.version, reason: error.message });
    }
  }
  const error = new Error(`已安装的 Codex 插件均未通过兼容检查：${failures.map(failure => `${failure.version}（${failure.reason}）`).join('；')}。请保留或安装曾验证可用的插件版本。`);
  error.code = 'extension_incompatible';
  error.failures = failures;
  throw error;
}

// Call only after the selected backend and browser-host RPC have initialized.
// It pins this installation without copying or changing the extension files.
export async function recordCompatibleExtension(extension, { stateFile = defaultCompatibilityStateFile } = {}) {
  if (!stateFile || typeof extension.compatibility?.fingerprint !== 'string' || !Array.isArray(extension.compatibility?.checks)) {
    throw new Error('不能记录未经兼容预检的插件。');
  }
  const record = { revision: compatibilityRevision, version: extension.version, directory: path.resolve(extension.directory),
    fingerprint: extension.compatibility.fingerprint, checks: extension.compatibility.checks, verifiedAt: new Date().toISOString() };
  const previous = await readRecord(stateFile);
  if (sameExtension(extension, previous) && previous.fingerprint === record.fingerprint
    && JSON.stringify(previous.checks) === JSON.stringify(record.checks)) return previous;
  await fs.mkdir(path.dirname(stateFile), { recursive: true });
  const temporary = `${stateFile}.${randomUUID()}.tmp`;
  try {
    await fs.writeFile(temporary, JSON.stringify(record) + '\n');
    await fs.rename(temporary, stateFile);
  } finally { await fs.rm(temporary, { force: true }); }
  return record;
}
