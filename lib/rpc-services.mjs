import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { createHash } from 'node:crypto';
import { readVsCodeLocaleInfo, withLocaleInitialization } from './locale.mjs';
import { withModelCapabilitiesInitialization } from './model-capabilities.mjs';
import { platformOsName } from './platform-config.mjs';

const modules = new Map();

export function createUnavailableFeatureReporter({ notify, now = Date.now, cooldownMs = 5000 } = {}) {
  const shown = new Map();
  const backgroundMethod = /^(?:read|get|is|has|can|subscribe|watch|on[A-Z]|cancel|dispose|flush)/;
  function messageFor(feature) {
    if (feature.startsWith('fileAttachments.')) return '网页附件选择尚未接通，文件没有上传。请在电脑 VS Code 中添加附件。';
    if (feature.startsWith('openIn.') || feature.startsWith('workspaceFiles.')) return '暂时无法在网页中打开电脑文件，请在电脑 VS Code 中查看。';
    if (/cloud|remoteProjects/i.test(feature)) return '当前网页尚未接通云端功能，请在电脑 VS Code 中操作。';
    return '当前网页尚未接通此功能，请在电脑 VS Code 中操作。';
  }
  return (feature, { visible, message: detail } = {}) => {
    const message = detail || messageFor(feature);
    const method = feature.slice(feature.lastIndexOf('.') + 1);
    const shouldShow = visible ?? !backgroundMethod.test(method);
    const time = now();
    if (shouldShow && (!shown.has(feature) || time - shown.get(feature) >= cooldownMs)) {
      shown.set(feature, time);
      // Keep diagnostics bounded even if a future plugin sends many new methods.
      if (shown.size > 100) shown.delete(shown.keys().next().value);
      try { notify?.({ type: 'local-feature-unavailable', feature, message }); } catch {}
    }
    const error = new Error(message);
    error.code = 'local_feature_unavailable';
    return error;
  };
}

export function createThreadProjectAssignmentsAdapter({ readMemberships, updateMemberships }) {
  function validate(request, { assignmentRequired = false, projectlessRequired = false } = {}) {
    if (!request || typeof request.threadId !== 'string' || !request.threadId) throw new Error('A thread ID is required.');
    const update = { threadId: request.threadId };
    if (assignmentRequired || Object.hasOwn(request, 'assignment')) {
      const assignment = request.assignment;
      if (assignment !== null && (!assignment || !['local', 'remote'].includes(assignment.projectKind) || typeof assignment.projectId !== 'string')) {
        throw new Error('The thread project assignment is invalid.');
      }
      update.assignment = assignment === null ? null : { ...assignment };
    }
    if (projectlessRequired || Object.hasOwn(request, 'projectless')) {
      if (typeof request.projectless !== 'boolean') throw new Error('The projectless membership must be a boolean.');
      update.projectless = request.projectless;
    }
    return update;
  }
  const validateMemberships = requests => {
    if (!Array.isArray(requests)) throw new Error('Thread memberships must be an array.');
    return requests.map(request => validate(request, { assignmentRequired: true, projectlessRequired: true }));
  };
  return {
    async readMemberships() { return structuredClone(await readMemberships()); },
    async setAssignment(request) { return updateMemberships([validate(request, { assignmentRequired: true })]); },
    async setProjectless(request) { return updateMemberships([validate(request, { projectlessRequired: true })]); },
    async setMembership(request) { return updateMemberships(validateMemberships([request])); },
    async restoreMemberships(requests) { return updateMemberships(validateMemberships(requests)); },
    async assignIfUnassigned(requests) { return updateMemberships(validateMemberships(requests), true); },
    async moveLocalProjectThreadsToProjectless(projectId) {
      const memberships = await readMemberships();
      return updateMemberships(Object.entries(memberships.assignments).filter(([, assignment]) => assignment.projectKind === 'local' && assignment.projectId === projectId)
        .map(([threadId]) => ({ threadId, assignment: null, projectless: true })));
    },
    async reset() {
      const memberships = await readMemberships();
      return updateMemberships([...new Set([...Object.keys(memberships.assignments), ...memberships.projectlessThreadIds])]
        .map(threadId => ({ threadId, assignment: null, projectless: false })));
    },
    async flush() { await readMemberships(); },
  };
}

async function loadRpc(extension) {
  const directory = typeof extension === 'string' ? extension
    : extension?.directory ?? extension?.root ?? extension?.path ?? extension?.extensionDirectory;
  if (!directory) throw new Error('The Codex extension directory is required.');
  if (!modules.has(directory)) {
    modules.set(directory, (async () => {
      const assets = path.join(directory, 'webview', 'assets');
      const names = await fs.readdir(assets);
      const runtimeName = names.find(name => /^rolldown-runtime-.*\.js$/.test(name));
      if (!runtimeName) throw new Error('The Codex frontend module runtime is missing.');
      let libraryName;
      for (const name of names.filter(name => /^dist-.*\.js$/.test(name))) {
        const source = await fs.readFile(path.join(assets, name), 'utf8');
        if (source.includes('jsonCompatibleWithBytes') && source.includes('getRemoteMain')) {
          libraryName = name;
          break;
        }
      }
      if (!libraryName) throw new Error('The Codex frontend RPC library is missing.');
      const runtime = await fs.readFile(path.join(assets, runtimeName), 'utf8');
      const runtimeUrl = `data:text/javascript;base64,${Buffer.from(runtime).toString('base64')}`;
      const source = (await fs.readFile(path.join(assets, libraryName), 'utf8'))
        .replaceAll(`./${runtimeName}`, runtimeUrl);
      const library = await import(`data:text/javascript;base64,${Buffer.from(source).toString('base64')}`);
      library.a();
      const manifest = JSON.parse(await fs.readFile(path.join(directory, 'package.json'), 'utf8'));
      return { library, manifest };
    })());
  }
  return modules.get(directory);
}

export async function createRpcSession({ extension, sessionId, send, projectDirectory, workspaceRoot, hostState }) {
  const { library, manifest } = await loadRpc(extension);
  const RpcTarget = library.r;
  const RpcSession = library.t;
  const workspaceDirectory = path.resolve(workspaceRoot ?? projectDirectory ?? process.cwd());
  const directory = path.resolve(projectDirectory ?? workspaceDirectory);
  const codexHome = process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
  const applicationState = new Map();
  const leases = new Set();
  const unavailable = createUnavailableFeatureReporter({ notify: frame => (hostState?.broadcast ?? send)(frame) });
  const projectId = `vscode-${createHash('sha256').update(directory).digest('hex').slice(0, 32)}`;
  const project = {
    id: projectId, name: path.basename(directory) || directory, rootPaths: [directory],
    createdAt: 1, updatedAt: 1,
  };
  async function readLocalProjects() {
    const directories = await hostState?.readProjectDirectories?.() ?? [directory];
    const projects = { [projectId]: project };
    for (const root of directories) {
      if (typeof root !== 'string' || !root) continue;
      const id = `vscode-${createHash('sha256').update(path.resolve(root)).digest('hex').slice(0, 32)}`;
      projects[id] = { id, name: path.basename(root) || root, rootPaths: [root], createdAt: 1, updatedAt: 1 };
    }
    return projects;
  }

  class Subscription extends RpcTarget {
    constructor(callback) {
      super();
      this.callback = typeof callback?.dup === 'function' ? callback.dup() : callback;
      leases.add(this);
    }
    emit(...args) {
      const callback = this.callback;
      if (typeof callback === 'function') {
        Promise.resolve(callback(...args)).catch(error => {
          console.warn('[webview RPC] subscription callback failed:', error?.message ?? 'unknown error');
        });
      }
    }
    unsubscribe() {
      const callback = this.callback;
      this.callback = null;
      leases.delete(this);
      this.stop?.();
      this.stop = null;
      callback?.[Symbol.dispose]?.();
    }
    [Symbol.dispose]() { this.unsubscribe(); }
  }

  function service(name, methods) {
    class Service extends RpcTarget {}
    Object.assign(Service.prototype, methods);
    return new Proxy(new Service(), {
      get(target, property, receiver) {
        if (typeof property !== 'string' || Reflect.has(target, property)) {
          return Reflect.get(target, property, receiver);
        }
        if (property === 'then' || property === 'toJSON') return undefined;
        return (..._args) => {
          console.warn(`[webview RPC] unsupported ${name}.${property}`);
          throw unavailable(`${name}.${property}`);
        };
      },
    });
  }

  const settingsValues = new Map();
  const settingsSubscriptions = new Map();
  const settings = service('settings', {
    async readAll() {
      if (hostState?.readAllSettings) return hostState.readAllSettings();
      const values = hostState ? await hostState.readSettings() : Object.fromEntries(settingsValues);
      return { values, configuredValues: { ...values } };
    },
    async read(key) {
      if (hostState?.readSetting) return hostState.readSetting(key);
      const value = hostState ? (await hostState.readSettings())[key] : settingsValues.get(key);
      return { effective: value, configured: value };
    },
    async write(key, value) {
      if (hostState) { await hostState.writeSetting(key, value); return; }
      settingsValues.set(key, value);
      for (const subscription of settingsSubscriptions.get(key) ?? []) {
        subscription.emit({ effective: value, configured: value });
      }
    },
    async readForAgent() {
      if (hostState?.readSettingsForAgent) return hostState.readSettingsForAgent();
      const { values, configuredValues } = await this.readAll();
      return { filePath: null, settings: configuredValues, effectiveSettings: values, definitions: [] };
    },
    async writeForAgent(values) {
      if (!hostState?.writeSettingsForAgent) throw new Error('Setting definitions are unavailable.');
      return hostState.writeSettingsForAgent(values);
    },
    async subscribe(key, callback) {
      const subscription = new Subscription(callback);
      if (hostState) {
        subscription.stop = hostState.subscribeSetting(key, value => subscription.emit(value));
        subscription.emit(await this.read(key));
        return subscription;
      }
      const list = settingsSubscriptions.get(key) ?? new Set();
      list.add(subscription);
      settingsSubscriptions.set(key, list);
      subscription.emit({ effective: settingsValues.get(key), configured: settingsValues.get(key) });
      return subscription;
    },
  });

  const services = {
    httpFetch: service('httpFetch', {
      async fetch(_requestId, request, _options) {
        let url;
        try { url = new URL(request?.url); } catch {}
        let payload;
        // The original SDK also controls local UI language and model choices.
        // Supply verified local capabilities without forwarding analytics.
        if (url?.origin === 'https://ab.chatgpt.com' && url.pathname === '/v1/initialize') {
          let body = request.body;
          try { if (typeof body === 'string') body = JSON.parse(body); } catch { body = {}; }
          if (body?.responseMode === 'live_overlay') {
            return { response: new Response(null, { status: 204, headers: { 'Cache-Control': 'no-store' } }) };
          }
          payload = withModelCapabilitiesInitialization(withLocaleInitialization({}, {
            sinceTime: Number(body?.sinceTime) || 0,
          }), hostState?.readModelCatalog?.() ?? []);
        } else if (url?.origin === 'https://chatgpt.com' && url.pathname === '/ces/v1/rgstr') {
          payload = { success: true };
        } else {
          // Background account and analytics polling must not produce user alerts.
          // Return a clear error to the originating UI if an unsupported action uses it.
          return { error: '当前网页尚未接通此网络功能。',
            status: 503, errorCode: 'unsupported', errorKind: 'unsupported' };
        }
        return { response: new Response(JSON.stringify(payload), {
          status: 200, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
        }) };
      },
      // Responses are generated immediately and have no pending network work.
      async cancel() {},
    }),
    appInfo: service('appInfo', {
      async get() {
        return { version: manifest.version, buildNumber: null, buildFlavor: 'prod',
          osName: platformOsName(), systemVersion: os.release(), appName: 'Codex',
          editor: { name: 'VS Code', vscodeApiVersion: '1.100.0' },
          appIconMedium: null, dockIconPreviews: null };
      },
      async getSystemInfo() { return { platform: process.platform, osVersion: os.release(),
        isVsCodeRunningInsideWsl: process.platform === 'linux' && Boolean(process.env.WSL_DISTRO_NAME || process.env.WSL_INTEROP) }; },
      async getPackagingInfo() { return { isPackaged: false }; },
      async getLocaleInfo() { return readVsCodeLocaleInfo(); },
    }),
    ideOnboarding: service('ideOnboarding', {
      async getState() { return { completed: true }; },
      async complete() {},
      subscribe(callback) {
        const subscription = new Subscription(callback);
        subscription.emit();
        return subscription;
      },
    }),
    executionPaths: service('executionPaths', {
      async readCodexHome() { return codexHome; },
      async readHomePaths() { return { codexHome, workspacesRoot: null, worktreesSegment: null }; },
      async readHomeDirectory() { return { homeDirectory: os.homedir() }; },
    }),
    workspaceRoots: service('workspaceRoots', {
      async read(_requestId, { canonicalizeRoots = [] } = {}) {
        return { roots: [workspaceDirectory], canonicalPathByRoot: Object.fromEntries(canonicalizeRoots.map(root => [root, path.resolve(root)])) };
      },
      cancel() {},
    }),
    runtimeInfo: service('runtimeInfo', {
      async getCliInfo() { return { hasCustomCliExecutable: false }; },
      async getWslBashAvailability() { return { available: false, distro: null }; },
    }),
    hostAuthentication: service('hostAuthentication', { async getEnvironmentApiKey() { return null; } }),
    accountInfo: service('accountInfo', {
      async readAccountInfo() {
        return { status: 'ready', data: { accountId: null, userId: null, plan: null,
          email: null, computeResidency: null, hasChatGptToken: false } };
      },
      async get() { return this.readAccountInfo(); },
    }),
    projectCatalog: service('projectCatalog', {
      readLocalProjects,
      async readRemoteProjects() { return []; },
      async readSelection() { return { type: 'local', projectId }; },
    }),
    threadProjectAssignments: service('threadProjectAssignments', createThreadProjectAssignmentsAdapter({
      readMemberships: async () => hostState ? hostState.readMemberships() : { assignments: {}, projectlessThreadIds: [] },
      updateMemberships: async (updates, onlyUnassigned) => {
        if (!hostState) throw new Error('Thread project membership storage is unavailable.');
        return hostState.updateMemberships(updates, onlyUnassigned);
      },
    })),
    applicationState: service('applicationState', {
      async read(key) {
        if (key === 'local-projects') return { value: await readLocalProjects() };
        if (key === 'selected-project') return { value: { type: 'local', projectId } };
        return { value: hostState ? await hostState.readApplicationState(key) : applicationState.get(key) };
      },
      async write(key, value) {
        if (hostState) await hostState.writeApplicationState(key, value);
        else applicationState.set(key, value);
        return { success: true };
      },
    }),
    settings,
    commandKeybindings: service('commandKeybindings', {
      async get() { return { supported: false, keymapPath: null, bindings: [] }; },
      async update() { throw unavailable('commandKeybindings.update'); },
      async reset() { throw unavailable('commandKeybindings.reset'); },
    }),
    fileAttachments: service('fileAttachments', {
      async pickFiles(request) {
        if (hostState?.pickFiles) {
          try { return await hostState.pickFiles(request); }
          catch (error) { unavailable('fileAttachments.pickFiles', { visible: true, message: error.message }); throw error; }
        }
        throw unavailable('fileAttachments.pickFiles', { visible: true });
      },
    }),
    openIn: service('openIn', {
      // The original extension also exposes no external application targets.
      async detectTarget() { return { available: false }; },
      async getTargets() { return { preferredTarget: null, availableTargets: [], targets: [] }; },
      async open(request) {
        if (hostState?.openFile) {
          try { return await hostState.openFile(request); }
          catch (error) { unavailable('openIn.open', { visible: true, message: error.message }); throw error; }
        }
        throw unavailable('openIn.open', { visible: true });
      },
    }),
    workspaceFiles: service('workspaceFiles', {
      async readBinary(request) {
        if (hostState?.readBinary) return hostState.readBinary(request);
        throw unavailable('workspaceFiles.readBinary');
      },
    }),
    copilot: service('copilot', {
      async getState() { return { isAvailable: false, enabled: false }; },
      async isAvailable() { return false; },
      async getProxyInfo() { return null; },
      async getPreferences() { return { useForInference: false, showLoginFirst: false }; },
      async setUseForInference() { return { success: false }; },
      async setDefaultModel() {},
      subscribePreferences(callback) {
        const subscription = new Subscription(callback);
        subscription.emit();
        return subscription;
      },
      subscribe(callback) {
        const subscription = new Subscription(callback);
        subscription.emit(false);
        return subscription;
      },
    }),
    workbench: service('workbench', { async setContext() {} }),
    permissionPolicy: service('permissionPolicy', { async filter({ permissions }) { return { permissions }; } }),
    // The VS Code host exposes a plain object here. Using an RpcTarget would
    // make optional properties such as whenReady look present to the frontend.
    startup: { reach: () => Promise.resolve() },
  };

  class Main extends RpcTarget {
    get services() { return services; }
  }
  let ended;
  const queue = [];
  let waiting;
  const transport = {
    // WebSocket messages cross a JSON boundary. This encoding represents
    // stream bytes as base64 instead of non-serializable Uint8Array objects.
    encodingLevel: 'jsonCompatible',
    send(message) {
      if (ended) throw ended;
      send({ type: 'vscode-capn-rpc-message', sessionId, message });
    },
    receive() {
      if (queue.length) return Promise.resolve(queue.shift());
      if (ended) return Promise.reject(ended);
      return new Promise((resolve, reject) => { waiting = { resolve, reject }; });
    },
    abort(error) {
      if (ended) return;
      ended = error instanceof Error ? error : new Error('Browser RPC session closed.');
      waiting?.reject(ended);
      waiting = undefined;
    },
  };
  const rpcSession = new RpcSession(transport, new Main());
  return {
    receive(message) {
      if (ended) return;
      if (waiting) {
        const { resolve } = waiting;
        waiting = undefined;
        resolve(message);
      } else queue.push(message);
    },
    close() {
      for (const lease of [...leases]) lease.unsubscribe();
      transport.abort(new Error('Browser RPC session closed.'));
      rpcSession[Symbol.dispose]?.();
    },
  };
}
