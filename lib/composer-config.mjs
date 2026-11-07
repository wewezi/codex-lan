import { isDeepStrictEqual } from 'node:util';

export const browserHostStateKey = 'codex-local-browser-host-state';
export const recentModelConfigurationsKey = 'composer-recent-model-configurations-v1';

// The renderer stores recent model presets independently of config.toml.
// Reconcile them when adopting shared config and when that config changes,
// preserving later choices while the shared defaults stay unchanged.
export function reconcileComposerConfig(previous, config) {
  if (typeof config?.model !== 'string' || !config.model) return null;
  const defaults = {
    model: config.model,
    reasoningEffort: config.model_reasoning_effort ?? null,
    serviceTier: config.service_tier ?? null,
  };
  const fingerprint = { version: 1, provider: config.model_provider ?? null, ...defaults };
  const stored = previous[browserHostStateKey] ?? {};
  if (isDeepStrictEqual(stored.composerConfigDefaults, fingerprint)) return null;
  const recent = Array.isArray(previous[recentModelConfigurationsKey]) ? previous[recentModelConfigurationsKey] : [];
  const value = [defaults, ...recent.filter(entry => entry?.model && entry.model !== defaults.model)];
  return {
    state: {
      ...previous,
      [recentModelConfigurationsKey]: value,
      [browserHostStateKey]: { ...stored, composerConfigDefaults: fingerprint },
    },
    frame: { type: 'persisted-atom-updated', key: recentModelConfigurationsKey, value, deleted: false },
  };
}
