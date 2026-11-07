import { isDeepStrictEqual } from 'node:util';
import { browserHostStateKey as hostStateKey } from './composer-config.mjs';

export class HostSettings {
  constructor({ state, settingsSource, getProjectDirectory }) {
    this.state = state;
    this.settingsSource = settingsSource;
    this.getProjectDirectory = getProjectDirectory;
    this.settingListeners = new Map();
    this.lastSettingsValues = new Map();
    this.closed = false;
  }
  get projectDirectory() { return this.getProjectDirectory(); }
  get persistedAtomState() { return this.state.persistedAtomState; }
  readSettings() { return this.state.readSettings(); }
  readPersistedAtomSnapshot() { return this.state.readPersistedAtomSnapshot(); }
  updatePersistedState(update) { return this.state.updatePersistedState(update); }
  startPolling() {
    if (this.closed || !this.settingsSource || this.settingsPoll) return;
    this.settingsPoll = setInterval(() => {
      this.refreshSettings().catch(() => console.warn('Could not refresh VS Code settings.'));
    }, 2_000);
    this.settingsPoll.unref?.();
  }
  stopPolling() { clearInterval(this.settingsPoll); this.settingsPoll = null; }
  close() {
    this.closed = true;
    this.stopPolling();
    this.settingListeners.clear();
    this.lastSettingsValues.clear();
  }
  settingsOptions() {
    return {
      projectDirectory: this.projectDirectory,
      settingsOverrides: Object.fromEntries(Object.entries(this.readSettings()).filter(([key]) => {
        try { return this.settingsSource?.definition(key)?.hostStorage?.kind !== 'configuration'; }
        catch { return false; }
      })),
      globalStateOverrides: this.persistedAtomState[hostStateKey]?.applicationState ?? {},
      persistedAtomOverrides: this.readPersistedAtomSnapshot(),
    };
  }
  async readAllSettings() {
    if (this.settingsSource) return this.settingsSource.readAll(this.settingsOptions());
    const values = this.readSettings();
    return { values, configuredValues: { ...values } };
  }
  async readSetting(key) {
    if (this.settingsSource) return this.settingsSource.read(key, this.settingsOptions());
    const value = this.readSettings()[key];
    return { effective: value, configured: value };
  }
  async readSettingsForAgent() {
    if (this.settingsSource) return this.settingsSource.readForAgent(this.settingsOptions());
    const { values, configuredValues } = await this.readAllSettings();
    return { filePath: null, settings: configuredValues, effectiveSettings: values, definitions: [] };
  }
  async writeSettingsForAgent(values) {
    const entries = Object.entries(values);
    for (const [key, value] of entries) {
      const definition = this.settingsSource?.definition(key);
      if (!definition) throw new Error(`Unknown setting: ${key}`);
      if (definition.agentAccess !== 'read-write') throw new Error(`Setting cannot be written by Codex: ${key}`);
      this.settingsSource.validate(key, value);
    }
    for (const [key, value] of entries) await this.writeSetting(key, value);
    const { settings, effectiveSettings } = await this.readSettingsForAgent();
    return { settings, effectiveSettings };
  }
  async refreshSettings() {
    if (this.closed || !this.settingListeners.size) return;
    if (this.settingsRefresh) return this.settingsRefresh;
    this.settingsRefresh = (async () => {
      const result = await this.readAllSettings();
      if (this.closed) return;
      for (const [key, listeners] of this.settingListeners) {
        const next = { effective: result.values[key], configured: result.configuredValues[key] };
        if (isDeepStrictEqual(this.lastSettingsValues?.get(key), next)) continue;
        (this.lastSettingsValues ??= new Map()).set(key, structuredClone(next));
        for (const listener of listeners) listener(next);
      }
    })();
    try { await this.settingsRefresh; } finally { this.settingsRefresh = null; }
  }
  async writeSetting(key, value) {
    const definition = this.settingsSource?.definition(key);
    if (this.settingsSource && value !== undefined) value = this.settingsSource.validate(key, value);
    const shared = definition?.hostStorage?.kind === 'configuration';
    if (shared) await this.settingsSource.write(key, value, this.settingsOptions());
    await this.updatePersistedState(previous => {
      const stored = previous[hostStateKey] ?? {};
      const settings = { ...stored.settings };
      if (shared || value === undefined) delete settings[key];
      else settings[key] = value;
      return { state: { ...previous, [hostStateKey]: { ...stored, settings } },
        frame: { type: 'global-state-updated', keys: [] } };
    });
    const next = await this.readSetting(key);
    (this.lastSettingsValues ??= new Map()).set(key, structuredClone(next));
    for (const listener of this.settingListeners.get(key) ?? []) listener(next);
  }
  subscribeSetting(key, listener) {
    if (this.closed) return () => {};
    const listeners = this.settingListeners.get(key) ?? new Set();
    listeners.add(listener);
    this.settingListeners.set(key, listeners);
    let subscribed = true;
    return () => {
      if (!subscribed) return;
      subscribed = false;
      listeners.delete(listener);
      if (!listeners.size && this.settingListeners.get(key) === listeners) {
        this.settingListeners.delete(key);
        this.lastSettingsValues.delete(key);
      }
    };
  }
}
