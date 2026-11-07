import test from 'node:test';
import assert from 'node:assert/strict';
import { reconcileComposerConfig, browserHostStateKey, recentModelConfigurationsKey } from '../lib/composer-config.mjs';

const config = { model: 'gpt-6.1-sol', model_provider: 'custom', model_reasoning_effort: 'xhigh' };

test('adopting shared config replaces a stale composer default and preserves other local state', () => {
  const original = {
    [recentModelConfigurationsKey]: [{ model: config.model, reasoningEffort: 'low', serviceTier: null }, { model: 'other', reasoningEffort: 'medium' }],
    [browserHostStateKey]: { settings: { localeOverride: 'zh-CN' } },
    drafts: { thread: 'unfinished prompt' },
  };
  const result = reconcileComposerConfig(original, config);
  assert.deepEqual(result.state[recentModelConfigurationsKey], [
    { model: config.model, reasoningEffort: 'xhigh', serviceTier: null },
    { model: 'other', reasoningEffort: 'medium' },
  ]);
  assert.deepEqual(result.state.drafts, original.drafts);
  assert.deepEqual(result.state[browserHostStateKey].settings, original[browserHostStateKey].settings);
  assert.equal(original[recentModelConfigurationsKey][0].reasoningEffort, 'low');
});

test('a subsequent explicit composer selection survives refresh and restart with unchanged config', () => {
  const migrated = reconcileComposerConfig({}, config).state;
  migrated[recentModelConfigurationsKey] = [{ model: config.model, reasoningEffort: 'medium', serviceTier: 'fast' }];
  assert.equal(reconcileComposerConfig(structuredClone(migrated), config), null);
});

test('changes to shared reasoning, model, provider or service tier replace the prior composer override', () => {
  const migrated = reconcileComposerConfig({}, config).state;
  for (const change of [
    { model_reasoning_effort: 'high' }, { model: 'other' }, { model_provider: 'different' }, { service_tier: 'fast' },
  ]) {
    const result = reconcileComposerConfig(migrated, { ...config, ...change });
    assert.ok(result);
    assert.equal(result.state[recentModelConfigurationsKey][0].model, change.model ?? config.model);
    assert.equal(result.state[recentModelConfigurationsKey][0].reasoningEffort, change.model_reasoning_effort ?? config.model_reasoning_effort);
    assert.equal(result.state[recentModelConfigurationsKey][0].serviceTier, change.service_tier ?? null);
  }
});

test('a config without an explicit model preserves choices until a default can be resolved', () => {
  assert.equal(reconcileComposerConfig({ drafts: 'keep' }, { model: null }), null);
});
