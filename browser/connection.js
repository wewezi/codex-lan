(() => {
  const modules = globalThis.CodexWebModules ||= {};
  modules.createConnection = ({ canQueueStartup, onMessage, onSent, onStatus, onReady, onRecovering, onReload, onBackup, saveRecovery, hasPendingDrafts }) => {
    const queue = [];
    const backendStates = new Set(['starting', 'ready', 'recovering', 'failed', 'stopped']);
    let socket;
    let retryTimer;
    let heartbeatTimer;
    let heartbeatDeadline;
    let handshakeTimer;
    let reloadTimer;
    let attempt = 0;
    let heartbeatId = 0;
    let generation;
    let hasConnected = false;
    let recovering = false;
    let leaving = false;
    let reloading = false;
    let disconnectedAt = 0;
    let disconnectedSocket;
    let backendState = 'starting';
    let connected = false;

    function stopConnectionTimers() {
      clearTimeout(handshakeTimer);
      clearTimeout(heartbeatTimer);
      clearTimeout(heartbeatDeadline);
      handshakeTimer = heartbeatTimer = heartbeatDeadline = undefined;
    }
    function ping(current) {
      if (current !== socket || current.readyState !== WebSocket.OPEN || leaving || reloading) return;
      clearTimeout(heartbeatTimer);
      clearTimeout(heartbeatDeadline);
      const id = ++heartbeatId;
      try { current.send(JSON.stringify({ type: 'local-bridge-ping', id })); }
      catch { disconnect(current); return; }
      heartbeatDeadline = setTimeout(() => disconnect(current), 10000);
    }
    function heartbeat(current) {
      clearTimeout(heartbeatTimer);
      heartbeatTimer = setTimeout(() => ping(current), 20000);
    }
    function beginRecovery() {
      connected = false;
      if (!recovering) disconnectedAt = Date.now();
      recovering = true;
      queue.length = 0;
      saveRecovery();
      onRecovering();
    }
    function disconnect(current) {
      if (!current || current !== socket || current === disconnectedSocket || leaving || reloading) return;
      disconnectedSocket = current;
      stopConnectionTimers();
      beginRecovery();
      onStatus('与电脑的连接已断开，正在自动重连。草稿已保留。', true);
      if (current.readyState < 2) { try { current.close(); } catch {} }
      scheduleReconnect();
    }
    function scheduleReconnect(immediate = false) {
      if (leaving || reloading) return;
      clearTimeout(retryTimer);
      // Backend recovery does not mean the transport is lost. Reuse a live
      // socket so foreground/online events cannot accumulate connections.
      if (socket?.readyState < 2) return;
      const delay = immediate ? 0 : Math.min(1000 * 2 ** Math.min(attempt++, 5), 30000);
      retryTimer = setTimeout(connect, delay);
    }
    function restorePage() {
      if (reloading) return;
      beginRecovery();
      reloading = true;
      stopConnectionTimers();
      clearTimeout(retryTimer);
      onStatus('连接已恢复，正在恢复当前会话和草稿…');
      // The original composer publishes edits after 250 ms. Give those
      // updates time to reach the draft store before refreshing the page.
      reloadTimer = setTimeout(() => {
        if (!saveRecovery() && hasPendingDrafts()) {
          reloading = false;
          onStatus('连接已恢复。浏览器暂时无法保存草稿，请先复制草稿再刷新。');
          onBackup();
          return;
        }
        reload();
      }, Math.max(0, 400 - (Date.now() - disconnectedAt)));
    }
    function releaseSocket() {
      const previous = socket;
      socket = undefined;
      stopConnectionTimers();
      // Invalidate callbacks before close(), which may fire synchronously.
      if (previous?.readyState < 2) { try { previous.close(); } catch {} }
    }
    function connect() {
      clearTimeout(retryTimer);
      if (leaving || reloading || socket?.readyState < 2) return;
      releaseSocket();
      // Internet reachability does not determine whether the LAN peer is online.
      let current;
      try { current = new WebSocket(`${location.protocol === 'https:' ? 'wss:' : 'ws:'}//${location.host}/bridge`); }
      catch {
        beginRecovery();
        onStatus('暂时无法连接电脑，正在自动重连。草稿已保留。', true);
        scheduleReconnect();
        return;
      }
      socket = current;
      handshakeTimer = setTimeout(() => disconnect(current), 15000);
      current.addEventListener('open', () => {
        if (current !== socket || leaving || reloading) return;
        heartbeat(current);
      });
      current.addEventListener('message', event => {
        if (current !== socket || leaving || reloading) return;
        let message;
        try { message = JSON.parse(event.data); } catch { disconnect(current); return; }
        if (!message || typeof message !== 'object' || Array.isArray(message) || typeof message.type !== 'string') { disconnect(current); return; }
        if (message.type === 'local-bridge-pong') {
          if (message.id === heartbeatId) { clearTimeout(heartbeatDeadline); heartbeat(current); }
          return;
        }
        if (message.type === 'local-connection-state') {
          if (!backendStates.has(message.state)) { disconnect(current); return; }
          clearTimeout(handshakeTimer);
          backendState = message.state;
          if (message.state === 'ready') {
            if (recovering || (generation !== undefined && generation !== message.generation)) { restorePage(); return; }
            generation = message.generation;
            hasConnected = true;
            connected = true;
            attempt = 0;
            onStatus('已连接');
            onReady();
            for (const queued of queue.splice(0)) postMessage(queued);
          } else {
            if (hasConnected && !recovering) beginRecovery();
            connected = false;
            onRecovering();
            onStatus(message.state === 'failed' ? '电脑上的 Codex 暂时无法恢复。请点击重试，草稿已保留。'
              : message.state === 'stopped' ? '电脑上的服务已停止，重新启动后会自动连接。草稿已保留。'
                : message.state === 'starting' ? '正在启动电脑上的 Codex…'
                  : '电脑上的 Codex 正在恢复，草稿已保留。', message.state === 'failed' || message.state === 'stopped');
          }
          return;
        }
        onMessage(message);
      });
      current.addEventListener('close', () => disconnect(current));
      current.addEventListener('error', () => disconnect(current));
    }
    function postMessage(message) {
      if (connected && socket?.readyState === WebSocket.OPEN) {
        try {
          socket.send(JSON.stringify(message));
          onSent(message);
          return true;
        } catch { disconnect(socket); return false; }
      }
      // Queue only initial bootstrap; a lost connection never queues tasks.
      if (!hasConnected && !recovering && !reloading && canQueueStartup(message)) { queue.push(message); return true; }
      return false;
    }
    async function retryConnection() {
      if (socket?.readyState === WebSocket.OPEN && backendState === 'failed') {
        onStatus('正在重新启动电脑上的 Codex…');
        try {
          const response = await fetch('/api/retry', { method: 'POST' });
          if (!response.ok) throw new Error('retry rejected');
        } catch { onStatus('暂时无法恢复，请稍后重试。草稿已保留。', true); }
        return;
      }
      if (socket?.readyState < 2) {
        beginRecovery();
        releaseSocket();
      }
      scheduleReconnect(true);
    }
    function wake() {
      if (leaving || reloading) return;
      if (socket?.readyState === WebSocket.OPEN) ping(socket);
      else scheduleReconnect(true);
    }
    function reload() {
      leaving = true;
      clearTimeout(retryTimer);
      clearTimeout(reloadTimer);
      releaseSocket();
      onReload();
    }
    window.addEventListener('online', wake);
    window.addEventListener('offline', wake);
    document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') wake(); });
    window.addEventListener('pagehide', () => {
      leaving = true;
      clearTimeout(retryTimer);
      clearTimeout(reloadTimer);
      releaseSocket();
    });
    window.addEventListener('pageshow', event => {
      if (event.persisted) {
        leaving = false;
        reloading = false;
        beginRecovery();
        releaseSocket();
        scheduleReconnect(true);
      }
    });
    return { start: connect, postMessage, retryConnection, reload, get connected() { return connected; }, get recovering() { return recovering; } };
  };
})();
