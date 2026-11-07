import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import vm from 'node:vm';
import { adaptNativeDiffPage, nativeDiffPagePattern } from '../lib/native-diff-adapter.mjs';
import { installedExtension } from './helpers/installed-extension.mjs';
import { nativeDiffFixtureSource as source } from './helpers/native-diff-fixture.mjs';

const adapted = adaptNativeDiffPage(source);

test('the installed native Diff module adapts completely and keeps valid JavaScript', async t => {
  const extension = await installedExtension(t);
  if (!extension) return;
  const assets = path.join(extension.webviewDirectory, 'assets');
  const name = (await fs.readdir(assets)).find(name => nativeDiffPagePattern.test(name));
  assert.ok(name, 'The installed extension is missing its native Diff renderer.');
  const installedSource = await fs.readFile(path.join(assets, name), 'utf8');
  const installedAdapted = adaptNativeDiffPage(installedSource);
  // The module only has static imports and a final export list. Parse its body
  // without executing the installed renderer or opening any real thread.
  const body = installedAdapted.replace(/^(?:import[^;]*;)+/, '').replace(/export\{[^}]*\};/, '');
  assert.doesNotThrow(() => new vm.Script(body));
  assert.match(installedAdapted, /export\{O as EditorDiffPage\}/);
  assert.match(installedAdapted, /readOnlyProjectDiff===true/);
  assert.ok(installedSource.includes('if(i?.unifiedDiff&&i.conversationId)'));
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
