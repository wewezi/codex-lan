import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import vm from 'node:vm';
import { localeConfigurationName, statsigNameHash, withLocaleInitialization, readVsCodeLocaleInfo, findExtensionLocaleAsset } from '../lib/locale.mjs';
import { installedExtension } from './helpers/installed-extension.mjs';
import { readEntryAssets } from '../lib/extension-assets.mjs';

test('locale initialization enables the original renderer layer through the SDK hash', () => {
  assert.equal(statsigNameHash(localeConfigurationName), '4269166702');
  const existing = { has_updates: false, time: 20, feature_gates: { existing: { value: false } },
    dynamic_configs: { existing: { value: { preserved: true } } }, layer_configs: {} };
  const payload = withLocaleInitialization(existing, { time: 21, sinceTime: 30 });
  assert.equal(payload.has_updates, true);
  assert.equal(payload.time, 31);
  assert.equal(payload.hash_used, 'djb2');
  assert.deepEqual(payload.layer_configs['4269166702'].value, { enable_i18n: true, locale_source: 'IDE' });
  assert.deepEqual(payload.layer_configs['4269166702'].explicit_parameters, ['enable_i18n', 'locale_source']);
  assert.equal(Object.hasOwn(payload.dynamic_configs, '4269166702'), false);
  assert.deepEqual(payload.dynamic_configs.existing, existing.dynamic_configs.existing);
  assert.deepEqual(payload.feature_gates, existing.feature_gates);
  assert.equal(existing.has_updates, false);
  assert.equal(existing.dynamic_configs['4269166702'], undefined);
});

test('locale initialization time always advances old SDK values and rejects unsupported v2 layout', () => {
  assert.equal(withLocaleInitialization({ time: 80 }, { time: 70 }).time, 81);
  assert.equal(withLocaleInitialization({}, { time: 123, sinceTime: NaN }).time, 123);
  assert.throws(() => withLocaleInitialization({ response_format: 'init-v2' }), /v1/);
  const replacement = withLocaleInitialization({ layer_configs: { [localeConfigurationName]: { value: { enable_i18n: false, preserved: 'value' } } },
    dynamic_configs: { '4269166702': { rule_id: 'local-locale-support', value: { enable_i18n: true } } } });
  assert.equal(Object.hasOwn(replacement.layer_configs, localeConfigurationName), false);
  assert.equal(replacement.layer_configs['4269166702'].value.enable_i18n, true);
  assert.equal(replacement.layer_configs['4269166702'].value.preserved, 'value');
  assert.equal(Object.hasOwn(replacement.dynamic_configs, '4269166702'), false);
});

test('IDE language follows VS Code JSONC display language rather than a hardcoded webpage language', async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'codex-locale-test-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const argvPath = path.join(directory, 'argv.json');
  await fs.writeFile(argvPath, '{// VS Code display language\n "locale":"zh-cn",\n}');
  assert.deepEqual(await readVsCodeLocaleInfo({ argvPath, nlsConfig: null, systemLocale: 'en-US' }), { ideLocale: 'zh-CN', systemLocale: 'en-US' });
  await fs.writeFile(argvPath, '{"locale":"ja"}');
  assert.equal((await readVsCodeLocaleInfo({ argvPath, nlsConfig: null })).ideLocale, 'ja');
  const nlsConfig = JSON.stringify({ resolvedLanguage: 'zh-tw', osLocale: 'zh-hk', userLocale: 'en' });
  assert.deepEqual(await readVsCodeLocaleInfo({ argvPath, nlsConfig }), { ideLocale: 'zh-TW', systemLocale: 'zh-HK' });
  assert.equal((await readVsCodeLocaleInfo({ argvPath, nlsConfig, ideLocale: 'de-DE' })).ideLocale, 'de-DE');
  await fs.writeFile(argvPath, 'broken JSONC');
  assert.equal((await readVsCodeLocaleInfo({ argvPath, nlsConfig, ideLocale: 'de-DE' })).ideLocale, 'de-DE');
});

test('missing or invalid display language falls back safely without changing configuration', async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'codex-locale-test-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const argvPath = path.join(directory, 'missing.json');
  assert.deepEqual(await readVsCodeLocaleInfo({ argvPath, nlsConfig: 'invalid JSON', systemLocale: 'zh_CN' }), { ideLocale: 'zh-CN', systemLocale: 'zh-CN' });
  await fs.writeFile(argvPath, '{"locale":"../../bad-locale"}');
  assert.equal((await readVsCodeLocaleInfo({ argvPath, nlsConfig: null, systemLocale: 'en-US' })).ideLocale, 'en-US');
  assert.equal(await fs.readFile(argvPath, 'utf8'), '{"locale":"../../bad-locale"}');
});

test('the original renderer hook and bundled Statsig layer lookup accept the locale record', async t => {
  const extension = await installedExtension(t);
  if (!extension) return;
  const assets = path.join(extension.webviewDirectory, 'assets');
  const sdkName = (await fs.readdir(assets)).find(name => /^statsig-[\w-]+\.js$/u.test(name));
  const rendererName = (await fs.readdir(assets)).find(name => /^initialize-app-host-services\.extension-[\w-]+\.js$/u.test(name));
  const entries = sdkName && rendererName ? null : await readEntryAssets(extension);
  const source = sdkName ? await fs.readFile(path.join(assets, sdkName), 'utf8')
    : [...entries.values()].find(source => source.includes('V1InitializeContainer=class'));
  const renderer = rendererName ? await fs.readFile(path.join(assets, rendererName), 'utf8')
    : [...entries.values()].find(source => source.includes('72216192') && source.includes('locale_source'));
  assert.ok(source);
  assert.ok(renderer);
  const exportedHook = sdkName ? /([\w$]+) as m[,}]/u.exec(source.slice(source.lastIndexOf('export{')))?.[1]
    : /([\w$]+)\(`72216192`\)/u.exec(renderer)?.[1];
  assert.ok(exportedHook);
  const hookSource = sdkName ? source : renderer;
  const hookStart = hookSource.indexOf(`function ${exportedHook}(`);
  assert.ok(hookStart >= 0);
  assert.match(hookSource.slice(hookStart, hookStart + 700), /getLayer/u);
  const classSource = /e\.V1InitializeContainer=(class\{.*?_getResultFromLookup\(e,n\)\{return e\?e\[n\]\?\?e\[\(0,t\._DJB2\)\(n\)\]\?\?null:null\}\})/su.exec(source)?.[1];
  assert.ok(classSource, 'The installed original SDK lookup must be recognized.');
  const OriginalContainer = vm.runInNewContext(`(${classSource})`, { t: { _DJB2: statsigNameHash } }, { timeout: 1000 });
  const payload = withLocaleInitialization();
  const value = new OriginalContainer(payload).getLayer(localeConfigurationName);
  assert.equal(value.value.enable_i18n, true);
  assert.equal(value.value.locale_source, 'IDE');
  assert.equal(new OriginalContainer(payload).getConfig(localeConfigurationName), null);
});

test('the original Chinese language asset imports real application messages', async t => {
  const extension = await installedExtension(t);
  if (!extension) return;
  const simplified = await findExtensionLocaleAsset(extension, 'zh-cn');
  assert.equal(simplified.locale, 'zh-CN');
  assert.match(simplified.assetUrl, /^\/assets\/zh-CN-[\w-]+\.js$/u);
  assert.equal((await findExtensionLocaleAsset(extension, 'zh')).locale, 'zh-CN');
  assert.equal((await findExtensionLocaleAsset(extension, 'zh-Hant-TW')).locale, 'zh-TW');
  assert.equal(await findExtensionLocaleAsset(extension, 'en-US'), null);
  const source = await fs.readFile(simplified.filePath, 'utf8');
  const runtimeName = /from["`]\.\/([^"`]+)["`]/u.exec(source)?.[1];
  const runtime = await fs.readFile(path.join(path.dirname(simplified.filePath), runtimeName), 'utf8');
  const runtimeUrl = `data:text/javascript;base64,${Buffer.from(runtime).toString('base64')}`;
  const messages = await import(`data:text/javascript;base64,${Buffer.from(source.replaceAll(`./${runtimeName}`, runtimeUrl)).toString('base64')}`);
  assert.equal(messages.default['settings.ide.language.label'], '语言');
  assert.equal(messages.default['settings.ide.language.description'], '应用界面语言');
  assert.equal(messages.default['settings.ide.language.search'], '搜索语言');
});
