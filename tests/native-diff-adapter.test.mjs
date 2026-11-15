import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import vm from 'node:vm';
import { adaptNativeDiffPage, nativeDiffPagePattern } from '../lib/native-diff-adapter.mjs';
import { installedExtension } from './helpers/installed-extension.mjs';
import { nativeDiffFixtureSource as source } from './helpers/native-diff-fixture.mjs';
import { parseAsset } from '../lib/extension-assets.mjs';

const adapted = adaptNativeDiffPage(source);

test('the installed native Diff module adapts completely and keeps valid JavaScript', async t => {
  const extension = await installedExtension(t);
  if (!extension) return;
  const assets = path.join(extension.webviewDirectory, 'assets');
  const names = (await fs.readdir(assets)).filter(name => nativeDiffPagePattern.test(name));
  assert.ok(names.length, 'The installed extension is missing its native Diff renderer.');
  const sources = await Promise.all(names.map(name => fs.readFile(path.join(assets, name), 'utf8')));
  const installedSource = sources.find(source => /if\(([\w$]+)\?\.unifiedDiff&&\1\.conversationId\)/.test(source));
  assert.ok(installedSource, 'The installed Diff implementation must validate its route data.');
  const installedAdapted = adaptNativeDiffPage(installedSource);
  // The module only has static imports and a final export list. Parse its body
  // without executing the installed renderer or opening any real thread.
  assert.doesNotThrow(() => parseAsset(installedAdapted));
  assert.match(installedAdapted, /readOnlyProjectDiff===true/);
  for (const source of sources.filter(source => source !== installedSource)) {
    assert.equal(adaptNativeDiffPage(source), source);
  }
});

test('only an explicit read-only project view can show a Diff without a thread', () => {
  const condition = adapted.match(/if\((i\?\.unifiedDiff&&\(i\.conversationId\|\|i\.readOnlyProjectDiff===true\))\)/)?.[1];
  assert.ok(condition);
  const hasData = new Function('i', `return Boolean(${condition});`);
  assert.equal(hasData({ unifiedDiff: 'patch', conversationId: 'real-thread' }), true);
  assert.equal(hasData({ unifiedDiff: 'patch', conversationId: null }), false);
  assert.equal(hasData({ unifiedDiff: 'patch', conversationId: null, readOnlyProjectDiff: true }), true);
  assert.equal(hasData({ unifiedDiff: 'patch', conversationId: null, readOnlyProjectDiff: 'true' }), false);
  assert.equal(hasData({ unifiedDiff: '', readOnlyProjectDiff: true }), false);
});

test('read-only mode blocks comment and mutation controls, including after a mode change', () => {
  const wrapper = adapted.match(/function Ae\(e\)\{[\s\S]*?\}function A\(\)/)?.[0].replace(/function A\(\)$/, '');
  assert.ok(wrapper);
  const cache = Array(7).fill(Symbol('empty'));
  let state = {};
  const sandbox = {
    j: { c: () => cache }, M: { useState: initial => [initial, () => {}] },
    N: { jsx: (component, props) => ({ component, props }) }, S() {}, ie: () => ({ state }),
  };
  vm.runInNewContext(wrapper, sandbox);
  const input = { initialOpen: true, enableComments: true, loadFullContent: true, showHunkActions: true, showFileActions: true };
  const normal = sandbox.Ae(input);
  assert.equal(normal.props.enableComments, true);
  assert.equal(normal.props.loadFullContent, true);
  assert.equal(normal.props.showHunkActions, true);
  state = { readOnlyProjectDiff: true };
  const readOnly = sandbox.Ae(input);
  for (const field of ['enableComments', 'allowCommentDrafts', 'loadFullContent', 'loadDiffFiles', 'fullContentNextFallbackToDisk', 'showHunkActions', 'showFileActions', 'richPreviewEnabled']) {
    assert.equal(readOnly.props[field], false, field);
  }
  assert.equal(readOnly.props.disableNewCommentDrafts, true);
  assert.equal(readOnly.props.disableNativeContextMenu, true);
  state = {};
  const restored = sandbox.Ae(input);
  assert.equal(restored.props.enableComments, true);
  assert.equal(restored.props.showHunkActions, true);
  assert.equal(restored.props.disableNativeContextMenu, undefined);
});

test('unknown and ambiguous native module structures are rejected before any replacement', () => {
  assert.throws(() => adaptNativeDiffPage('export const OtherPage = 1;'), { code: 'native_diff_incompatible' });
  assert.throws(() => adaptNativeDiffPage(source.replace('if(i?.unifiedDiff&&i.conversationId)', 'if(i?.unifiedDiff)')), { code: 'native_diff_incompatible' });
  assert.throws(() => adaptNativeDiffPage(source + 'if(i?.unifiedDiff&&i.conversationId)'), { code: 'native_diff_incompatible' });
  assert.throws(() => adaptNativeDiffPage(adapted), { code: 'native_diff_incompatible' });
});

test('the native Diff adaptation only targets its dedicated JavaScript page', () => {
  assert.equal(nativeDiffPagePattern.test('editor-diff-page-1aff7b195239.js'), true);
  assert.equal(nativeDiffPagePattern.test('code-diff-a66d4d75eedf.js'), false);
  assert.equal(nativeDiffPagePattern.test('../editor-diff-page-1aff7b195239.js'), false);
  assert.equal(nativeDiffPagePattern.test('editor-diff-page-1aff7b195239.js.map'), false);
});

test('renamed Diff bindings preserve read-only controls when the location getter is shadowed by local state', () => {
  const current = `function Tt(e){let t=(0,Dt.c)(6),n,r;t[0]===e?(n=t[1],r=t[2]):({initialOpen:n,...r}=e,t[0]=e,t[1]=n,t[2]=r);let[i,a]=(0,Ot.useState)(n),o;return t[3]!==i||t[4]!==r?(o=(0,$.jsx)(B,{...r,open:i,onOpenChange:a}),t[3]=i,t[4]=r,t[5]=o):o=t[5],o}
function Et(){let r=n();let i=r.state;if(i?.unifiedDiff&&i.conversationId)return i;}`;
  const transformed = adaptNativeDiffPage(current.replaceAll('i?.unifiedDiff&&i.conversationId', 'state?.unifiedDiff&&state.conversationId')
    .replace('let i=r.state', 'let state=r.state').replace('return i;', 'return state;'));
  const cache = Array(7).fill(Symbol('empty'));
  let state = { unifiedDiff: 'patch', conversationId: null, readOnlyProjectDiff: true };
  const sandbox = { Dt: { c: () => cache }, Ot: { useState: initial => [initial, () => {}] },
    $: { jsx: (component, props) => ({ component, props }) }, B() {}, n: () => ({ state }) };
  vm.runInNewContext(transformed, sandbox);
  const input = { initialOpen: true, enableComments: true, loadFullContent: true, showFileActions: true };
  const readOnly = sandbox.Tt(input);
  assert.equal(readOnly.props.enableComments, false);
  assert.equal(readOnly.props.loadFullContent, false);
  assert.equal(readOnly.props.showFileActions, false);
  assert.equal(sandbox.Et().readOnlyProjectDiff, true);
  state = { conversationId: 'thread' };
  assert.equal(sandbox.Tt(input).props.enableComments, true);
});
