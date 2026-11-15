import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { parseJsonc } from './vscode-settings.mjs';
import { readEntryAssets } from './extension-assets.mjs';

// The original renderer checks this Statsig layer before importing locale
// messages. Its default is false, even when IDE locale is already Chinese.
export const localeConfigurationName = '72216192';

export function statsigNameHash(name) {
  let result = 0;
  for (let index = 0; index < name.length; index++) {
    result = ((result << 5) - result + name.charCodeAt(index)) | 0;
  }
  return String(result >>> 0);
}

export function withLocaleInitialization(payload = {}, { sinceTime = 0, time = Date.now() } = {}) {
  if (payload.response_format === 'init-v2') throw new Error('Local locale initialization requires the Statsig v1 response format.');
  const latestTime = Math.max(...[Number.isFinite(time) && time >= 0 ? time : Date.now(), Number(payload.time) + 1, Number(sinceTime) + 1]
    .filter(value => Number.isFinite(value) && value >= 0));
  const key = statsigNameHash(localeConfigurationName);
  const layers = { ...payload.layer_configs };
  const previous = layers[localeConfigurationName] ?? layers[key];
  // The SDK checks an unhashed key first, so an old disabled record must not
  // shadow the updated hashed record.
  delete layers[localeConfigurationName];
  layers[key] = { ...previous, name: localeConfigurationName, rule_id: 'local-locale-support', secondary_exposures: [],
    undelegated_secondary_exposures: [], allocated_experiment_name: '',
    explicit_parameters: [...new Set([...(previous?.explicit_parameters ?? []), 'enable_i18n', 'locale_source'])],
    value: { ...previous?.value, enable_i18n: true, locale_source: 'IDE' } };
  const dynamicConfigs = { ...payload.dynamic_configs };
  for (const oldKey of [localeConfigurationName, key]) {
    if (dynamicConfigs[oldKey]?.rule_id === 'local-locale-support') delete dynamicConfigs[oldKey];
  }
  return { ...payload, has_updates: true, hash_used: 'djb2', time: latestTime,
    feature_gates: { ...payload.feature_gates },
    layer_configs: layers,
    dynamic_configs: dynamicConfigs,
  };
}

function validLocale(value) {
  if (typeof value !== 'string' || !value.trim()) return null;
  try { return Intl.getCanonicalLocales(value.trim().replaceAll('_', '-'))[0] ?? null; }
  catch { return null; }
}

export async function readVsCodeLocaleInfo({ argvPath = path.join(os.homedir(), '.vscode', 'argv.json'),
  nlsConfig = process.env.VSCODE_NLS_CONFIG, ideLocale, systemLocale = Intl.DateTimeFormat().resolvedOptions().locale } = {}) {
  let nls = {};
  try { nls = typeof nlsConfig === 'string' ? JSON.parse(nlsConfig) : nlsConfig ?? {}; } catch {}
  const runtimeLocale = validLocale(ideLocale) ?? validLocale(nls.resolvedLanguage) ?? validLocale(nls.availableLanguages?.['*'])
    ?? validLocale(nls.locale) ?? validLocale(nls.userLocale);
  let argv = {};
  if (!runtimeLocale) {
    try { argv = parseJsonc(await fs.readFile(argvPath, 'utf8')); }
    catch (error) { if (error.code !== 'ENOENT') throw new Error(`Cannot read VS Code display language: ${error.message}`); }
  }
  const resolved = runtimeLocale ?? validLocale(argv.locale) ?? validLocale(systemLocale) ?? 'en-US';
  return { ideLocale: resolved, systemLocale: validLocale(nls.osLocale) ?? validLocale(systemLocale) ?? 'en-US' };
}

function extensionDirectory(extension) {
  return typeof extension === 'string' ? extension : extension?.directory ?? extension?.root ?? extension?.path ?? extension?.extensionDirectory;
}

// This exposes the original asset for diagnostics and tests. The renderer's
// existing locale-resolver continues to import and display the actual messages.
export async function findExtensionLocaleAsset(extension, requestedLocale) {
  const locale = validLocale(requestedLocale);
  if (!locale || locale === 'en' || locale.startsWith('en-')) return null;
  const directory = extensionDirectory(extension);
  const assetsDirectory = path.join(directory, 'webview', 'assets');
  const resolverName = (await fs.readdir(assetsDirectory)).find(name => /^locale-resolver-[\w-]+\.js$/u.test(name));
  const resolver = resolverName ? await fs.readFile(path.join(assetsDirectory, resolverName), 'utf8')
    : [...(await readEntryAssets(typeof extension === 'string' ? { directory: extension } : extension)).values()]
      .find(source => source.includes('../locales/zh-CN.json'));
  if (!resolver) throw new Error('The original Codex locale resolver is missing.');
  const imports = [...resolver.matchAll(/["`]\.\.\/locales\/([^"`]+)\.json["`]:[^,]{0,100}?import\(["`]\.\/([^"`]+)["`]\)/gu)]
    .map(([, code, asset]) => ({ locale: code, asset }));
  let match = imports.find(entry => entry.locale.toLowerCase() === locale.toLowerCase());
  if (!match) {
    const preferred = new Intl.Locale(locale).maximize();
    match = imports.find(entry => {
      const candidate = new Intl.Locale(entry.locale).maximize();
      return preferred.language === candidate.language && preferred.script === candidate.script && preferred.region === candidate.region;
    }) ?? imports.find(entry => {
      const candidate = new Intl.Locale(entry.locale).maximize();
      return preferred.language === candidate.language && preferred.script === candidate.script;
    });
  }
  if (!match) return null;
  if (path.basename(match.asset) !== match.asset || !/^[\w.-]+\.js$/u.test(match.asset)) throw new Error('Invalid Codex locale asset path.');
  const filePath = path.join(assetsDirectory, match.asset);
  await fs.access(filePath);
  return { locale: match.locale, assetUrl: `/assets/${match.asset}`, filePath };
}
