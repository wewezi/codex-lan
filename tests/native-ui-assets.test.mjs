import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { readNativeUiAssets } from '../lib/native-ui-assets.mjs';
import { installedExtension } from './helpers/installed-extension.mjs';
import { assetExports } from '../lib/extension-assets.mjs';

const names = {
  entry: 'index-fixture1234.js', initial: 'app-initial-fixture1234.js',
  dialog: 'dialog-fixture1234.js', button: 'button-fixture1234.js', input: 'input-fixture1234.js',
};
const moduleSources = {
  [names.entry]: `import {rS, gm} from './${names.initial}';`,
  [names.initial]: 'var i=r((e=>{e.symbol="react.transitional.element"})),a=r(((e,t)=>{t.exports=i()})),ED=r((e=>{e.createRoot=function(){}})),DD=r(((e,t)=>{t.exports=ED()}));export{a as rS,DD as gm};',
  [names.dialog]: 'const options={dialogCloseLabel:"Close",shouldIgnoreClickOutside:true};const overlay="codex-dialog-overlay",style=`_heightAnimated_fixture_2`;function Le(){return(Le=e((()=>{})))()}function J(e){return e}function ke(e){return e}export{Le as o,J as n,ke as a};',
  [names.button]: 'const options={uniformAtMobile:false,sizingLabels:[]};function S(){return(S=e((()=>{})))()}function p(e){return e}export{S as r,p as t};',
  [names.input]: 'const options={inputClassName:"native-autofill-in",adornment:"data-has-start-adornment"},style=`_Container_fixture_2`;var f=e=>e;function p(){return(p=e((()=>{})))()}export{p as r,f as n};',
};
const iconNames = {
  folder: 'folder', file: 'file', changes: 'git_branch', chevronRight: 'chevron_right',
  arrowUp: 'arrow_up', root: 'folder_root', refresh: 'reload', search: 'search',
  check: 'check', clock: 'clock', arrowRight: 'arrow_right',
};
const svg = '<svg xmlns="http://www.w3.org/2000/svg" fill="currentColor" viewBox="0 0 24 24"><path d="M1 1h2v2H1z"/></svg>';

async function fixture(t) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'codex-native-ui-assets-'));
  const webviewDirectory = path.join(directory, 'webview');
  const assets = path.join(webviewDirectory, 'assets');
  await fs.mkdir(assets, { recursive: true });
  await fs.writeFile(path.join(webviewDirectory, 'index.html'), `<html><head><script type="module" crossorigin src="./assets/${names.entry}"></script></head></html>`);
  const files = {
    ...moduleSources,
    'dialog-style1234.css': '._heightAnimated_fixture_2 { height: auto; }',
    'input-style1234.css': '._Container_fixture_2 { display: flex; }',
    'dialog-unrelated1234.css': '.unrelated { display: none; }',
    'button-unrelated1234.js': 'export{other as t};',
    'check-87654321.svg': '<svg viewBox="0 0 120 120"><path fill="red"/></svg>',
    ...Object.fromEntries(Object.values(iconNames).map(prefix => [`${prefix}-12345678.svg`, svg])),
  };
  await Promise.all(Object.entries(files).map(([name, source]) => fs.writeFile(path.join(assets, name), source)));
  t.after(async () => {
    assert.equal(path.dirname(directory), os.tmpdir());
    await fs.rm(directory, { recursive: true, force: true });
  });
  return { extension: { webviewDirectory }, assets };
}

async function rejects(extension, pattern) {
  await assert.rejects(readNativeUiAssets(extension), error => error.code === 'native_ui_incompatible' && pattern.test(error.message));
}

test('the manifest selects one verified component graph, its own styles, and monochrome control icons', async t => {
  const { extension } = await fixture(t);
  const manifest = await readNativeUiAssets(extension);
  assert.deepEqual({ initial: manifest.initial, dialog: manifest.dialog, button: manifest.button, input: manifest.input },
    { initial: names.initial, dialog: names.dialog, button: names.button, input: names.input });
  assert.deepEqual(manifest.styles, ['dialog-style1234.css', 'input-style1234.css']);
  assert.deepEqual(manifest.icons, Object.fromEntries(Object.entries(iconNames).map(([name, prefix]) => [name, `/assets/${prefix}-12345678.svg`])));
});

test('the current installed components resolve without copying or modifying native files', async t => {
  const extension = await installedExtension(t);
  if (!extension) return;
  const before = await fs.readFile(path.join(extension.webviewDirectory, 'index.html'), 'utf8');
  const manifest = await readNativeUiAssets(extension);
  for (const [kind, name] of Object.entries(manifest).filter(([kind]) => ['initial', 'dialog', 'button', 'input'].includes(kind))) {
    assert.match(name, /^[\w-]+\.js$/);
    await fs.access(path.join(extension.webviewDirectory, 'assets', name));
  }
  assert.ok(manifest.styles.length >= 2);
  for (const name of manifest.styles) await fs.access(path.join(extension.webviewDirectory, 'assets', name));
  for (const binding of Object.values(manifest.bindings ?? {})) {
    const source = await fs.readFile(path.join(extension.webviewDirectory, 'assets', binding.file), 'utf8');
    const exports = new Set(assetExports(source).values());
    assert.ok(exports.has(binding.export));
    if (binding.initialize) assert.ok(exports.has(binding.initialize));
  }
  assert.equal(Object.keys(manifest.icons).length, 11);
  for (const url of Object.values(manifest.icons)) {
    if (url.startsWith('data:')) {
      assert.match(url, /^data:image\/svg\+xml;base64,/);
      const svg = Buffer.from(url.split(',')[1], 'base64').toString('utf8');
      assert.match(svg, /<svg\b/);
      assert.match(svg, /viewBox="0 0 16 16"/);
      assert.match(svg, /currentColor/);
    } else {
      assert.match(url, /^\/assets\/[\w-]+\.svg$/);
      await fs.access(path.join(extension.webviewDirectory, '.' + url));
    }
  }
  assert.equal(await fs.readFile(path.join(extension.webviewDirectory, 'index.html'), 'utf8'), before);
});

test('missing and ambiguous native components fail before returning a partial manifest', async t => {
  const missing = await fixture(t);
  await fs.unlink(path.join(missing.assets, names.input));
  await rejects(missing.extension, /input 组件需要唯一资源/);
  const ambiguous = await fixture(t);
  await fs.writeFile(path.join(ambiguous.assets, 'button-second1234.js'), moduleSources[names.button]);
  await rejects(ambiguous.extension, /button 组件需要唯一资源.*2 个/);
});

test('component and React public export changes are rejected explicitly', async t => {
  for (const [name, original, replacement] of [
    [names.dialog, 'Le as o', 'Le as changed'],
    [names.button, 'p as t', 'p as changed'],
    [names.input, 'f as n', 'f as changed'],
    [names.initial, 'DD as gm', 'DD as changed'],
  ]) {
    const data = await fixture(t);
    await fs.writeFile(path.join(data.assets, name), moduleSources[name].replace(original, replacement));
    await rejects(data.extension, /导出契约/);
  }
});

test('a public alias bound to the wrong React getter cannot pass the export contract', async t => {
  const { extension, assets } = await fixture(t);
  const swapped = moduleSources[names.initial].replace('export{a as rS,DD as gm}', 'export{DD as rS,a as gm}');
  await fs.writeFile(path.join(assets, names.initial), swapped);
  await rejects(extension, /模块 getter/);
});

test('missing or ambiguous styles and required icons cannot silently fall back', async t => {
  const missingStyle = await fixture(t);
  await fs.unlink(path.join(missingStyle.assets, 'dialog-style1234.css'));
  await rejects(missingStyle.extension, /dialog 样式需要唯一资源/);
  const ambiguousStyle = await fixture(t);
  await fs.writeFile(path.join(ambiguousStyle.assets, 'input-other1234.css'), '._Container_fixture_2 {}');
  await rejects(ambiguousStyle.extension, /input 样式需要唯一资源.*2 个/);
  const missingIcon = await fixture(t);
  await fs.unlink(path.join(missingIcon.assets, 'folder-12345678.svg'));
  await rejects(missingIcon.extension, /folder 图标需要唯一资源/);
  const ambiguousIcon = await fixture(t);
  await fs.writeFile(path.join(ambiguousIcon.assets, 'arrow_up-87654321.svg'), svg);
  await rejects(ambiguousIcon.extension, /arrowUp 图标需要唯一资源.*2 个/);
});
