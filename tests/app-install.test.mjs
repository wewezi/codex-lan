import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import vm from 'node:vm';

const source = await fs.readFile(new URL('../browser/app-install.js', import.meta.url), 'utf8');

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

function eventTarget() {
  const listeners = new Map();
  return {
    addEventListener(type, callback) {
      const callbacks = listeners.get(type) || new Set();
      callbacks.add(callback);
      listeners.set(type, callbacks);
    },
    removeEventListener(type, callback) { listeners.get(type)?.delete(callback); },
    dispatch(type, event = {}) { for (const callback of [...(listeners.get(type) || [])]) callback(event); },
    count(type) { return listeners.get(type)?.size || 0; },
    get total() { return [...listeners.values()].reduce((sum, callbacks) => sum + callbacks.size, 0); },
  };
}

function boot({ secure = false, userAgent = 'Mozilla/5.0 (Linux; Android 15) Chrome/140',
  maxTouchPoints = 0, standalone = false, mediaAvailable = true, serviceWorkerAvailable = true,
  registrationError = null, location = null, fetch = null } = {}) {
  const windowEvents = eventTarget();
  const mediaEvents = eventTarget();
  const media = { matches: standalone, ...mediaEvents };
  const registrations = [];
  const panels = [];
  const warnings = [];
  const sandbox = {
    isSecureContext: secure,
    location: new URL(location || (secure ? 'http://localhost:3210/' : 'http://192.168.183.95:3210/')),
    URL, AbortController,
    navigator: { userAgent, maxTouchPoints, standalone },
    document: { activeElement: null },
    console: { warn: (...args) => warnings.push(args), error: (...args) => warnings.push(args), log() {} },
    addEventListener: windowEvents.addEventListener,
    removeEventListener: windowEvents.removeEventListener,
    CodexWebModules: { nativeUi: { openAppInstall(props) { panels.push(props); return { open: true, close() {}, focus() {} }; } } },
  };
  if (fetch) sandbox.fetch = fetch;
  if (mediaAvailable) sandbox.matchMedia = () => media;
  if (serviceWorkerAvailable) sandbox.navigator.serviceWorker = {
    register(...args) { registrations.push(args); return registrationError ? Promise.reject(registrationError) : Promise.resolve({}); },
  };
  sandbox.window = sandbox;
  vm.runInNewContext(source, sandbox);
  const installer = sandbox.CodexWebModules.createAppInstaller();
  installer.initialize();
  function installEvent({ choice = deferred(), promptError = null } = {}) {
    let calls = 0;
    let prevented = 0;
    const event = {
      preventDefault() { prevented += 1; },
      prompt() { calls += 1; if (promptError) throw promptError; return Promise.resolve(); },
      userChoice: choice.promise,
    };
    windowEvents.dispatch('beforeinstallprompt', event);
    return { choice, get calls() { return calls; }, get prevented() { return prevented; } };
  }
  return { installer, sandbox, windowEvents, mediaEvents, media, registrations, panels, warnings, installEvent };
}

test('LAN HTTP cannot install an independent app and never registers a service worker', async () => {
  const browser = boot();
  await Promise.resolve();
  const state = browser.installer.getState();
  assert.equal(state.isSecureContext, false);
  assert.equal(state.platform, 'android');
  assert.equal(state.installed, false);
  assert.equal(state.canPrompt, false);
  assert.equal(state.pending, false);
  assert.equal(state.setupAvailable, false);
  assert.equal(browser.registrations.length, 0);
  await browser.installer.requestInstall();
  assert.equal(browser.installer.getState().installed, false, 'Opening instructions must not claim an installation.');
});

const setup = {
  enabled: true, httpsUrl: 'https://192.168.183.95:3212/?webRoute=%2Fsettings%2Fgeneral-settings',
  certificateUrl: '/local-ca.cer', certificateSha256: 'a1'.repeat(32),
};
const settleSetup = () => new Promise(resolve => setImmediate(resolve));

test('HTTP discovers same-host HTTPS and its public certificate once without storing pairing keys', async () => {
  const requests = [];
  const browser = boot({ fetch: async (...args) => { requests.push(args); return { ok: true, json: async () => setup }; } });
  browser.installer.initialize();
  browser.installer.open();
  await settleSetup();
  assert.equal(requests.length, 1);
  assert.equal(requests[0][0], '/api/app-installation');
  assert.equal(requests[0][1].credentials, 'same-origin');
  assert.equal(requests[0][1].cache, 'no-store');
  const state = browser.installer.getState();
  assert.equal(state.setupAvailable, true);
  assert.equal(state.httpsUrl, setup.httpsUrl);
  assert.equal(state.certificateUrl, '/local-ca.cer');
  assert.equal(state.certificateSha256, setup.certificateSha256.toUpperCase());
  assert.equal(state.isSecureContext, false);
  assert.equal(state.canPrompt, false);
  assert.doesNotMatch(state.httpsUrl, /key=/);
});

test('installation discovery rejects external, injected, credentialled, and pairing-bearing URLs', async () => {
  for (const changes of [
    { httpsUrl: 'javascript:alert(1)' },
    { httpsUrl: 'https://example.com:3212/' },
    { httpsUrl: 'https://192.168.183.96:3212/' },
    { httpsUrl: 'http://192.168.183.95:3212/' },
    { httpsUrl: 'https://user:password@192.168.183.95:3212/' },
    { httpsUrl: 'https://192.168.183.95:3212/?key=secret' },
    { httpsUrl: 'https://192.168.183.95:3212/?webRoute=%2Flocal%2Fthread' },
    { certificateUrl: 'https://example.com/local-ca.cer' },
    { certificateUrl: '/local-ca.cer?key=secret' },
    { certificateUrl: '/server-key.pem' },
    { certificateSha256: 'not-a-certificate-fingerprint' },
  ]) {
    const browser = boot({ fetch: async () => ({ ok: true, json: async () => ({ ...setup, ...changes }) }) });
    browser.installer.open();
    await settleSetup();
    assert.equal(browser.installer.getState().setupAvailable, false, JSON.stringify(changes));
    assert.equal(browser.installer.getState().httpsUrl, null);
  }
});

test('installation discovery failure leaves normal browser installation state usable', async () => {
  for (const response of [
    async () => { throw new Error('network unavailable'); },
    async () => ({ ok: false }),
    async () => ({ ok: true, json: async () => { throw new Error('invalid response'); } }),
    async () => ({ ok: true, json: async () => ({ enabled: false }) }),
  ]) {
    const browser = boot({ fetch: response });
    browser.installer.open();
    await settleSetup();
    assert.equal(browser.installer.getState().setupAvailable, false);
    assert.equal(browser.installer.getState().pending, false);
    browser.installer.open();
    assert.equal(browser.panels.length, 1);
  }
});

test('pagehide aborts discovery and isolates late HTTPS configuration from a disposed page', async () => {
  const request = deferred();
  let signal;
  const browser = boot({ fetch: (_url, options) => { signal = options.signal; return request.promise; } });
  browser.installer.open();
  await Promise.resolve();
  assert.equal(signal.aborted, false);
  let changes = 0;
  browser.installer.subscribe(() => { changes += 1; });
  browser.windowEvents.dispatch('pagehide');
  assert.equal(signal.aborted, true);
  const state = JSON.stringify(browser.installer.getState());
  request.resolve({ ok: true, json: async () => setup });
  await settleSetup();
  assert.equal(changes, 0);
  assert.equal(JSON.stringify(browser.installer.getState()), state);
});

test('HTTPS with an untrusted certificate remains non-installable; trusted HTTPS retains the native prompt', async () => {
  const untrusted = boot({ location: 'https://192.168.183.95:3212/', fetch: async () => ({ ok: true, json: async () => setup }) });
  untrusted.installer.open();
  await settleSetup();
  assert.equal(untrusted.installer.getState().isHttps, true);
  assert.equal(untrusted.installer.getState().isSecureContext, false);
  assert.equal(untrusted.installer.getState().canPrompt, false);
  assert.equal(untrusted.registrations.length, 0);
  const event = untrusted.installEvent();
  await untrusted.installer.requestInstall();
  assert.equal(event.calls, 0);

  const trusted = boot({ secure: true, location: 'https://192.168.183.95:3212/' });
  assert.equal(trusted.installer.getState().isHttps, true);
  const prompt = trusted.installEvent();
  assert.equal(trusted.installer.getState().canPrompt, true);
  const pending = trusted.installer.requestInstall();
  prompt.choice.resolve({ outcome: 'dismissed' });
  await pending;
  assert.equal(prompt.calls, 1);
});

test('an HTTPS certificate failure still blocks installation when the browser labels its origin secure', async () => {
  const browser = boot({ secure: true, location: 'https://192.168.183.95:3212/',
    registrationError: new Error('An SSL certificate error occurred when fetching the script.'),
    fetch: async () => ({ ok: true, json: async () => setup }) });
  await settleSetup();
  const state = browser.installer.getState();
  assert.equal(state.isSecureContext, true, 'Do not replace the browser secure-context value.');
  assert.equal(state.certificateError, true);
  assert.equal(state.setupAvailable, true);
  assert.equal(state.canPrompt, false);
  assert.match(state.message, /信任本机证书/);
  const event = browser.installEvent();
  await browser.installer.requestInstall();
  assert.equal(event.calls, 0);
});

test('secure origins register only the local worker and registration failure does not break installation support', async () => {
  const browser = boot({ secure: true, registrationError: new Error('worker registration denied') });
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(browser.registrations.length, 1);
  assert.equal(browser.registrations[0][0], '/app-service-worker.js');
  assert.equal(browser.registrations[0][1]?.scope, '/');
  assert.equal(browser.installer.getState().installed, false);
  assert.equal(browser.installer.getState().pending, false);
  browser.installer.open();
  assert.equal(browser.panels.length, 1);
});

test('a prompt runs within the user action and repeated clicks cannot prompt twice', async () => {
  const browser = boot({ secure: true });
  const event = browser.installEvent();
  assert.equal(event.prevented, 1);
  assert.equal(browser.installer.getState().canPrompt, true);
  const first = browser.installer.requestInstall();
  assert.equal(event.calls, 1, 'prompt() must run synchronously while browser user activation is still available.');
  assert.equal(browser.installer.getState().pending, true);
  const second = browser.installer.requestInstall();
  assert.equal(event.calls, 1);
  event.choice.resolve({ outcome: 'dismissed' });
  await Promise.all([first, second]);
  assert.equal(browser.installer.getState().pending, false);
  assert.equal(browser.installer.getState().canPrompt, false);
  assert.equal(browser.installer.getState().installed, false);
  await browser.installer.requestInstall();
  assert.equal(event.calls, 1, 'A consumed browser event cannot be reused.');
  const fresh = browser.installEvent();
  const retry = browser.installer.requestInstall();
  assert.equal(fresh.calls, 1);
  fresh.choice.resolve({ outcome: 'dismissed' });
  await retry;
});

test('acceptance alone does not claim installation; appinstalled confirms it and consumes future prompts', async () => {
  const browser = boot({ secure: true });
  const event = browser.installEvent();
  const pending = browser.installer.requestInstall();
  event.choice.resolve({ outcome: 'accepted' });
  await pending;
  assert.equal(browser.installer.getState().installed, false);
  browser.windowEvents.dispatch('appinstalled');
  assert.equal(browser.installer.getState().installed, true);
  assert.equal(browser.installer.getState().canPrompt, false);
  const later = browser.installEvent();
  await browser.installer.requestInstall();
  assert.equal(later.calls, 0, 'Already installed apps must not show another installation prompt.');
});

test('failed prompt calls release pending state without claiming success', async () => {
  const browser = boot({ secure: true });
  const event = browser.installEvent({ promptError: new Error('browser rejected user activation') });
  await assert.doesNotReject(() => browser.installer.requestInstall());
  assert.equal(event.calls, 1);
  assert.equal(browser.installer.getState().pending, false);
  assert.equal(browser.installer.getState().canPrompt, false);
  assert.equal(browser.installer.getState().installed, false);
});

test('rejected userChoice releases the consumed event and does not fake an installed app', async () => {
  const browser = boot({ secure: true });
  const event = browser.installEvent();
  const pending = browser.installer.requestInstall();
  event.choice.reject(new Error('browser closed the installation request'));
  await assert.doesNotReject(() => pending);
  assert.equal(browser.installer.getState().pending, false);
  assert.equal(browser.installer.getState().canPrompt, false);
  assert.equal(browser.installer.getState().installed, false);
});

test('standalone detection supports desktop media queries and iOS home-screen mode', () => {
  const desktop = boot({ secure: true, userAgent: 'Mozilla/5.0 (Windows NT 10.0) Chrome/140' });
  desktop.media.matches = true;
  desktop.mediaEvents.dispatch('change', { matches: true });
  assert.equal(desktop.installer.getState().installed, true);
  const iphone = boot({ userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0) AppleWebKit/605.1.15', standalone: true });
  assert.equal(iphone.installer.getState().platform, 'ios');
  assert.equal(iphone.installer.getState().installed, true);
  const ipad = boot({ userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15) AppleWebKit/605.1.15', maxTouchPoints: 5 });
  assert.equal(ipad.installer.getState().platform, 'ios', 'iPad desktop user agents still need Safari home-screen instructions.');
});

test('initialization is idempotent and pagehide removes owned listeners and subscribers', async () => {
  const browser = boot({ secure: true });
  browser.installer.initialize();
  assert.equal(browser.windowEvents.count('beforeinstallprompt'), 1);
  assert.equal(browser.windowEvents.count('appinstalled'), 1);
  assert.equal(browser.registrations.length, 1);
  let changes = 0;
  browser.installer.subscribe(() => { changes += 1; });
  browser.installEvent();
  assert.ok(changes > 0);
  browser.windowEvents.dispatch('pagehide');
  assert.equal(browser.windowEvents.count('beforeinstallprompt'), 0);
  assert.equal(browser.windowEvents.count('appinstalled'), 0);
  assert.equal(browser.mediaEvents.total, 0);
  const before = changes;
  browser.windowEvents.dispatch('appinstalled');
  browser.mediaEvents.dispatch('change', { matches: true });
  assert.equal(changes, before);
});

test('closed pages ignore late installation choices and unsubscribed views receive no updates', async () => {
  const browser = boot({ secure: true });
  let changed = 0;
  const unsubscribe = browser.installer.subscribe(() => { changed += 1; });
  unsubscribe();
  const initial = changed;
  const event = browser.installEvent();
  assert.equal(changed, initial);
  let activeChanges = 0;
  browser.installer.subscribe(() => { activeChanges += 1; });
  const pending = browser.installer.requestInstall();
  browser.windowEvents.dispatch('pagehide');
  const closedChanges = activeChanges;
  const closedState = JSON.stringify(browser.installer.getState());
  event.choice.resolve({ outcome: 'accepted' });
  await pending;
  assert.equal(activeChanges, closedChanges);
  assert.equal(JSON.stringify(browser.installer.getState()), closedState);
});

test('unsupported browsers without media queries or service workers keep manual installation available', async () => {
  const browser = boot({ secure: true, mediaAvailable: false, serviceWorkerAvailable: false,
    userAgent: 'Mozilla/5.0 (Windows NT 10.0) Firefox/140' });
  assert.equal(browser.installer.getState().platform, 'desktop');
  assert.equal(browser.installer.getState().canPrompt, false);
  await assert.doesNotReject(() => browser.installer.requestInstall());
  browser.installer.open();
  assert.equal(browser.panels.length, 1);
  assert.equal(browser.installer.getState().installed, false);
});
