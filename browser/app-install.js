(() => {
  'use strict';
  const modules = globalThis.CodexWebModules ||= {};

  modules.createAppInstaller = (options = {}) => {
    const browser = globalThis.navigator || {};
    const userAgent = String(browser.userAgent || '');
    const platform = /iPhone|iPad|iPod/i.test(userAgent)
      || /Macintosh/i.test(userAgent) && browser.maxTouchPoints > 1 ? 'ios'
      : /Android/i.test(userAgent) ? 'android' : 'desktop';
    const secure = globalThis.isSecureContext === true;
    const isHttps = globalThis.location?.protocol === 'https:';
    let media;
    try { media = globalThis.matchMedia?.('(display-mode: standalone)'); } catch {}
    let standalone = browser.standalone === true || media?.matches === true;
    let installed = standalone;
    let deferredPrompt;
    let pending = false;
    let message = '';
    let initialized = false;
    let disposed = false;
    let operation = 0;
    let panel;
    let setupRequest;
    let httpsUrl = null;
    let certificateUrl = null;
    let certificateSha256 = null;
    let setupAvailable = false;
    let certificateError = false;
    const subscribers = new Set();
    let snapshot;

    function publish() {
      snapshot = Object.freeze({ platform, isSecureContext: secure, standalone, installed,
        canPrompt: secure && !certificateError && !installed && !pending && Boolean(deferredPrompt), pending, message,
        isHttps, httpsUrl, certificateUrl, certificateSha256, setupAvailable, certificateError });
      for (const subscriber of subscribers) subscriber(snapshot);
    }
    publish();

    function localHost(hostname) {
      if (hostname === 'localhost') return true;
      const octets = hostname.split('.').map(Number);
      return octets.length === 4 && octets.every(value => Number.isInteger(value) && value >= 0 && value <= 255)
        && (octets[0] === 127 || octets[0] === 10 || octets[0] === 192 && octets[1] === 168
          || octets[0] === 172 && octets[1] >= 16 && octets[1] <= 31);
    }
    function setupLinks(value) {
      if (!value || value.enabled !== true || typeof value.httpsUrl !== 'string'
        || typeof value.certificateUrl !== 'string' || typeof value.certificateSha256 !== 'string'
        || !/^[a-f0-9]{64}$/i.test(value.certificateSha256)) return null;
      try {
        const current = new URL(globalThis.location.href);
        const destination = new URL(value.httpsUrl);
        const certificate = new URL(value.certificateUrl, current);
        if (!localHost(current.hostname) || destination.protocol !== 'https:' || destination.hostname !== current.hostname
          || destination.username || destination.password || destination.pathname !== '/' || destination.hash
          || [...destination.searchParams.keys()].some(key => key !== 'webRoute')
          || certificate.origin !== current.origin || certificate.pathname !== '/local-ca.cer'
          || certificate.search || certificate.hash || certificate.username || certificate.password) return null;
        const route = destination.searchParams.get('webRoute');
        if (route && !/^\/settings(?:\/|$)/.test(route)) return null;
        return { httpsUrl: destination.href, certificateUrl: '/local-ca.cer',
          certificateSha256: value.certificateSha256.toUpperCase() };
      } catch { return null; }
    }
    function discoverSetup() {
      if (secure && !certificateError || typeof globalThis.fetch !== 'function' || setupRequest || disposed) return;
      const controller = typeof globalThis.AbortController === 'function' ? new AbortController() : null;
      const request = { controller };
      setupRequest = request;
      Promise.resolve().then(() => {
        if (disposed) return null;
        return globalThis.fetch('/api/app-installation', {
          credentials: 'same-origin', cache: 'no-store', ...(controller ? { signal: controller.signal } : {}),
        });
      }).then(response => response?.ok ? response.json() : null).then(value => {
        if (disposed || setupRequest !== request) return;
        const links = setupLinks(value);
        if (!links) return;
        ({ httpsUrl, certificateUrl, certificateSha256 } = links);
        setupAvailable = true;
        publish();
      }).catch(() => {});
    }

    function beforeInstall(event) {
      if (disposed || !secure || certificateError || installed || typeof event?.prompt !== 'function') return;
      event.preventDefault?.();
      deferredPrompt = event;
      if (!pending) message = '';
      publish();
    }
    function installedFromBrowser() {
      if (disposed) return;
      installed = true;
      deferredPrompt = undefined;
      pending = false;
      operation += 1;
      setupRequest?.controller?.abort();
      setupRequest = null;
      message = 'Codex LAN 已安装到桌面。';
      publish();
    }
    function displayModeChanged(event) {
      if (disposed) return;
      standalone = browser.standalone === true || event?.matches === true;
      if (standalone) {
        installed = true;
        deferredPrompt = undefined;
        pending = false;
        operation += 1;
        message = '';
      }
      publish();
    }
    function dispose() {
      if (disposed) return;
      disposed = true;
      operation += 1;
      setupRequest?.controller?.abort();
      setupRequest = null;
      pending = false;
      deferredPrompt = undefined;
      window.removeEventListener?.('beforeinstallprompt', beforeInstall);
      window.removeEventListener?.('appinstalled', installedFromBrowser);
      window.removeEventListener?.('pagehide', dispose);
      if (media?.removeEventListener) media.removeEventListener('change', displayModeChanged);
      else media?.removeListener?.(displayModeChanged);
      panel?.close();
      panel = null;
      subscribers.clear();
      publish();
    }

    function initialize() {
      if (initialized || disposed) return;
      initialized = true;
      window.addEventListener('beforeinstallprompt', beforeInstall);
      window.addEventListener('appinstalled', installedFromBrowser);
      window.addEventListener('pagehide', dispose, { once: true });
      if (media?.addEventListener) media.addEventListener('change', displayModeChanged);
      else media?.addListener?.(displayModeChanged);
      if (secure && typeof browser.serviceWorker?.register === 'function') {
        const registrationFailed = error => {
          if (disposed || installed || pending || deferredPrompt || message) return;
          certificateError = isHttps && /SSL|certificat|证书/i.test(String(error?.message || ''));
          message = certificateError ? '请先安装并信任本机证书，再重新打开 HTTPS 地址。'
            : '浏览器暂时不能自动安装。请按下方步骤添加到桌面。';
          if (certificateError) discoverSetup();
          publish();
        };
        try {
          Promise.resolve(browser.serviceWorker.register('/app-service-worker.js', { scope: '/' }))
            .catch(registrationFailed);
        } catch (error) { registrationFailed(error); }
      }
    }

    async function requestInstall() {
      if (disposed) return { outcome: 'unavailable' };
      if (installed) return { outcome: 'installed' };
      if (pending) return { outcome: 'pending' };
      if (!secure || certificateError || !deferredPrompt) return { outcome: 'unavailable' };
      const event = deferredPrompt;
      deferredPrompt = undefined;
      pending = true;
      message = '请在浏览器弹出的窗口中确认安装。';
      const current = ++operation;
      publish();
      try {
        // Calling prompt before the first await preserves the click's user
        // activation. Each browser event can be consumed only once.
        await event.prompt();
        const choice = await event.userChoice;
        const outcome = choice?.outcome === 'accepted' ? 'accepted' : 'dismissed';
        if (!disposed && operation === current) {
          pending = false;
          message = outcome === 'accepted' ? '已确认安装，等待浏览器完成。'
            : '已取消安装。仍可按下方步骤添加到桌面。';
          publish();
        }
        return { outcome };
      } catch {
        if (!disposed && operation === current) {
          pending = false;
          message = '浏览器未能完成安装，请按下方步骤添加到桌面。';
          publish();
        }
        return { outcome: 'failed' };
      }
    }

    const installer = {
      initialize,
      getState: () => snapshot,
      subscribe(subscriber) {
        if (disposed || typeof subscriber !== 'function') return () => {};
        subscribers.add(subscriber);
        return () => subscribers.delete(subscriber);
      },
      requestInstall,
      open() {
        if (disposed) return;
        initialize();
        discoverSetup();
        if (panel?.open) { panel.focus(); return panel; }
        if (!modules.nativeUi?.openAppInstall) {
          options.showFeature?.('安装入口尚未加载，请刷新页面后重试。');
          return;
        }
        panel = modules.nativeUi.openAppInstall({ installer,
          returnFocus: globalThis.document?.activeElement, onClose() { panel = null; } });
        return panel;
      },
    };
    return installer;
  };
})();
