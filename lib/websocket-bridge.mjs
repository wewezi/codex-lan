import { WebSocketServer } from 'ws';
import { backendUnavailableError } from './backend-supervisor.mjs';

export function createWebSocketBridge({ server, backend, host, getAccess, isReady,
  heartbeatMs = 15_000, logger = console }) {
  const maxPendingPerConnection = 64;
  const maxBufferedBytes = 8 * 1024 * 1024;
  const maxResponseBytes = 32 * 1024 * 1024;
  const sockets = new WebSocketServer({ noServer: true, maxPayload: 32 * 1024 * 1024 });
  const connections = new Map();
  let accepted = 0;
  let closed = 0;
  let pendingMessages = 0;
  let closing;
  let heartbeat;
  const upgrade = (request, socket, head) => {
    const access = getAccess();
    if (request.url !== '/bridge' || !access.acceptsPeer(request) || !access.acceptsHost(request)
      || !access.acceptsOrigin(request, true) || !access.hasSession(request)) {
      socket.end('HTTP/1.1 403 Forbidden\r\n\r\n'); return;
    }
    sockets.handleUpgrade(request, socket, head, connection => sockets.emit('connection', connection, request));
  };
  server.on('upgrade', upgrade);
  sockets.on('connection', connection => {
    accepted++;
    connection.backendGeneration = isReady() ? backend.generation : null;
    connection.alive = true;
    connection.on('pong', () => { connection.alive = true; });
    let pending = 0;
    let largeFrame;
    let limitCloseTimer;
    const rejectOverload = (reason, code = 1008) => {
      if (connection.readyState !== 1) return;
      connection.close(code, reason);
      // A peer which is not reading may never receive the close frame.
      limitCloseTimer = setTimeout(() => connection.terminate(), 5000);
      limitCloseTimer.unref();
    };
    const send = message => {
      if (connection.readyState !== 1) return;
      try {
        const payload = JSON.stringify(message);
        const size = Buffer.byteLength(payload);
        const queued = connection.bufferedAmount;
        if (size > maxResponseBytes) { rejectOverload('Bridge response is too large', 1009); return; }
        let token;
        if (size > maxBufferedBytes) {
          // Keep the existing 20 MB attachment API: one encoded response can
          // exceed 8 MiB, provided all previous queued data fits the small budget.
          if (queued > maxBufferedBytes) { rejectOverload('Bridge send buffer is full'); return; }
          token = { bytes: size };
          largeFrame = token;
        } else if (queued + size > maxBufferedBytes + (largeFrame?.bytes ?? 0)) {
          rejectOverload('Bridge send buffer is full'); return;
        }
        connection.send(payload, error => {
          if (largeFrame === token) largeFrame = undefined;
          if (error && connection.readyState === 1) connection.terminate();
        });
      } catch (error) {
        logger.error('Browser connection:', error.message);
        connection.terminate();
      }
    };
    connections.set(connection, send);
    send({ type: 'local-connection-state', ...backend.snapshot() });
    host.attach(send);
    connection.on('message', async bytes => {
      if (connection.readyState !== 1 || closing) return;
      // Heartbeats are small independent control frames. Reject a saturated
      // connection before parsing any potentially large business body.
      if (pending >= maxPendingPerConnection && bytes.length > 1024) {
        rejectOverload('Too many pending bridge requests'); return;
      }
      let admitted = false;
      try {
        const message = JSON.parse(bytes.toString());
        if (!message || typeof message !== 'object' || Array.isArray(message) || typeof message.type !== 'string') {
          connection.close(1003, 'Invalid bridge message'); return;
        }
        if (message.type === 'local-bridge-ping') { send({ type: 'local-bridge-pong', id: message.id }); return; }
        if (pending >= maxPendingPerConnection) { rejectOverload('Too many pending bridge requests'); return; }
        if (!isReady()) {
          send({ type: 'local-connection-state', ...backend.snapshot() });
          if (message.request?.id != null) send({ type: 'mcp-response', hostId: message.hostId || 'local',
            message: { id: message.request.id, error: { code: -32002, message: backendUnavailableError().message } } });
          return;
        }
        if (connection.backendGeneration == null) connection.backendGeneration = backend.generation;
        if (connection.backendGeneration !== backend.generation) { send({ type: 'local-connection-state', ...backend.snapshot() }); return; }
        pending++;
        pendingMessages++;
        admitted = true;
        await host.handle(message, send);
      } catch (error) { logger.error('Browser bridge:', error.message); }
      finally { if (admitted) { pending--; pendingMessages--; } }
    });
    connection.on('close', () => {
      if (!connections.delete(connection)) return;
      clearTimeout(limitCloseTimer);
      closed++;
      host.detach(send);
    });
    connection.on('error', error => logger.error('Browser connection:', error.message));
  });
  const checkHeartbeat = () => {
    for (const connection of connections.keys()) {
      if (!connection.alive) { connection.terminate(); continue; }
      connection.alive = false;
      connection.ping();
    }
  };
  return {
    start() {
      if (heartbeat || closing) return;
      heartbeat = setInterval(checkHeartbeat, heartbeatMs);
      heartbeat.unref();
    },
    snapshot: () => ({ connections: connections.size, accepted, closed, pendingMessages, heartbeatRunning: Boolean(heartbeat) && !closing }),
    close() {
      if (closing) return closing;
      clearInterval(heartbeat);
      server.off('upgrade', upgrade);
      for (const connection of connections.keys()) connection.terminate();
      closing = new Promise(resolve => sockets.close(() => resolve()));
      return closing;
    },
  };
}
