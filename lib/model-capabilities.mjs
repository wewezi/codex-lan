// model-queries in the installed extension gates Ultra behind this UI flag,
// even when the native model/list response advertises that reasoning effort.
// Enable the local UI only for capabilities the current backend reports.
export const ultraReasoningFeatureGate = '1186680773';

function gateLookupKey(name) {
  let hash = 0;
  for (let index = 0; index < name.length; index++) hash = ((hash << 5) - hash + name.charCodeAt(index)) | 0;
  return String(hash >>> 0);
}

export function hasUltraReasoningEffort(catalog) {
  const models = Array.isArray(catalog) ? catalog : catalog?.data;
  return Array.isArray(models) && models.some(model => Array.isArray(model?.supportedReasoningEfforts)
    && model.supportedReasoningEfforts.some(option => option?.reasoningEffort === 'ultra'));
}

export function withModelCapabilitiesInitialization(payload = {}, catalog) {
  const featureGates = { ...payload.feature_gates };
  // The SDK checks a literal name before its hash. Remove a stale literal
  // entry so it cannot disagree with the capability-derived hashed entry.
  delete featureGates[ultraReasoningFeatureGate];
  featureGates[gateLookupKey(ultraReasoningFeatureGate)] = {
    name: ultraReasoningFeatureGate,
    value: hasUltraReasoningEffort(catalog),
    rule_id: 'local_native_capability',
    secondary_exposures: [],
    id_type: '',
  };
  return { ...payload, has_updates: true, hash_used: 'djb2',
    time: Math.max(Date.now(), (typeof payload.time === 'number' ? payload.time : 0) + 1),
    feature_gates: featureGates };
}
