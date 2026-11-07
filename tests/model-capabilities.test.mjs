import test from 'node:test';
import assert from 'node:assert/strict';
import { hasUltraReasoningEffort, withModelCapabilitiesInitialization, ultraReasoningFeatureGate } from '../lib/model-capabilities.mjs';

const models = [{ model: 'gpt-6.1-sol', supportedReasoningEfforts: [
  { reasoningEffort: 'high' }, { reasoningEffort: 'xhigh' }, { reasoningEffort: 'ultra' },
] }];

test('Ultra availability is derived from the actual catalog in either native response shape', () => {
  assert.equal(hasUltraReasoningEffort(models), true);
  assert.equal(hasUltraReasoningEffort({ data: models, nextCursor: null }), true);
  for (const catalog of [undefined, null, {}, { data: {} }, [], [{ supportedReasoningEfforts: ['ultra'] }],
    [{ model: 'gpt-6.1-sol', supportedReasoningEfforts: [{ reasoningEffort: 'xhigh' }, { reasoningEffort: 'max' }] }]]) {
    assert.equal(hasUltraReasoningEffort(catalog), false);
  }
});

test('capability initialization exposes Ultra through the extension SDK gate and preserves other config', () => {
  const original = { has_updates: false, time: Date.now() + 60_000, feature_gates: { other: { value: true } },
    dynamic_configs: { language: { value: { enable_i18n: true } } } };
  const result = withModelCapabilitiesInitialization(original, { data: models });
  assert.equal(result.has_updates, true);
  assert.equal(result.hash_used, 'djb2');
  assert.ok(result.time > original.time);
  const gate = Object.values(result.feature_gates).find(gate => gate.name === ultraReasoningFeatureGate);
  assert.equal(gate.value, true);
  assert.equal(gate.rule_id, 'local_native_capability');
  assert.deepEqual(result.dynamic_configs, original.dynamic_configs);
  assert.deepEqual(result.feature_gates.other, original.feature_gates.other);
  assert.deepEqual(original.feature_gates, { other: { value: true } });
});

test('an unsupported catalog disables a stale literal or hashed Ultra flag', () => {
  const supported = withModelCapabilitiesInitialization({}, models);
  const unsupported = withModelCapabilitiesInitialization({ ...supported, feature_gates: {
    ...supported.feature_gates, [ultraReasoningFeatureGate]: { name: ultraReasoningFeatureGate, value: true },
  } }, []);
  assert.equal(Object.hasOwn(unsupported.feature_gates, ultraReasoningFeatureGate), false);
  const gate = Object.values(unsupported.feature_gates).find(gate => gate.name === ultraReasoningFeatureGate);
  assert.equal(gate.value, false);
});
