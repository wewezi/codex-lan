(() => {
  'use strict';
  const modules = globalThis.CodexWebModules ||= {};
  const installations = new WeakMap();
  const maxSubscriptions = 16;

  modules.installNativeNavigation = signal => {
    if (!signal || typeof signal.resolve !== 'function') {
      throw new TypeError('原插件页面路由信号不可用。');
    }
    const existing = installations.get(signal);
    if (existing) return existing;

    const originalResolve = signal.resolve;
    const subscriptions = new Set();
    const stores = new WeakMap();
    let disposed = false;
    let lastPath;

    function remove(subscription) {
      subscription.active = false;
      subscriptions.delete(subscription);
      stores.get(subscription.store)?.delete(subscription.atom);
      try { subscription.unsubscribe?.(); } catch { /* Continue cleaning other subscriptions. */ }
    }

    function publish(subscription) {
      if (disposed || !subscription.active) return;
      try {
        const route = subscription.store.get(subscription.atom);
        // The initial AppNavigation value contains functions, but no location.
        if (typeof route?.pathname !== 'string' || !route.pathname.startsWith('/')) return;
        const path = route.pathname + (typeof route.search === 'string' ? route.search : '');
        if (path === lastPath || typeof modules.onNativeRoute !== 'function') return;
        modules.onNativeRoute(path);
        lastPath = path;
      } catch (error) {
        console.warn('[Codex Web] 原生页面路由同步失败。', error);
      }
    }

    function observeResolve(...args) {
      const atom = originalResolve.apply(this, args);
      const store = args[0]?.store;
      if (disposed || !store || typeof store.sub !== 'function' || typeof store.get !== 'function' || !atom) return atom;
      let atoms = stores.get(store);
      if (!atoms) { atoms = new Map(); stores.set(store, atoms); }
      if (atoms.has(atom)) return atom;

      if (subscriptions.size >= maxSubscriptions) remove(subscriptions.values().next().value);
      const subscription = { store, atom, active: true, unsubscribe: undefined };
      atoms.set(atom, subscription);
      subscriptions.add(subscription);
      try {
        subscription.unsubscribe = store.sub(atom, () => publish(subscription));
        publish(subscription);
      } catch (error) {
        remove(subscription);
        console.warn('[Codex Web] 无法观察原生页面路由。', error);
      }
      return atom;
    }

    function dispose() {
      if (disposed) return;
      disposed = true;
      for (const subscription of subscriptions) remove(subscription);
      window.removeEventListener('pagehide', dispose);
      if (signal.resolve === observeResolve) signal.resolve = originalResolve;
      installations.delete(signal);
    }

    signal.resolve = observeResolve;
    installations.set(signal, dispose);
    window.addEventListener('pagehide', dispose, { once: true });
    return dispose;
  };
})();
