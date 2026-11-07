import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { randomFillSync } from 'node:crypto';
import { browserSource as bridgeSource } from './helpers/browser-source.mjs';

function bootBridge({ crypto, protocol = 'http:' }) {
  const sockets = [];
  class Socket {
    static OPEN = 1;
    constructor(url) {
      this.url = url;
      this.readyState = 0;
      this.listeners = new Map();
      this.sent = [];
      sockets.push(this);
    }
    addEventListener(type, callback) { this.listeners.set(type, callback); }
    send(message) { this.sent.push(message); }
  }
  const sandbox = {
    crypto, WebSocket: Socket, URL, console,
    setTimeout() { return 1; }, clearTimeout() {}, navigator: { onLine: true },
    location: new URL(`${protocol}//192.168.183.95:3210/`),
    localStorage: { getItem() { return null; }, setItem() {} },
    sessionStorage: { getItem() { return null; }, setItem() {}, removeItem() {} },
    document: { documentElement: { dataset: {} }, addEventListener() {} },
    history: { state: null, replaceState() {} },
    addEventListener() {},
  };
  sandbox.window = sandbox;
  vm.runInNewContext(bridgeSource, sandbox);
  return { sandbox, socket: sockets[0] };
}

test('LAN HTTP boots with secure UUID v4 generation when native randomUUID is absent', () => {
  let randomCalls = 0;
  const crypto = {
    getRandomValues(bytes) { randomCalls += 1; randomFillSync(bytes); return bytes; },
  };
  const { sandbox, socket } = bootBridge({ crypto });
  assert.equal(socket.url, 'ws://192.168.183.95:3210/bridge');
  const uuids = Array.from({ length: 128 }, () => sandbox.crypto.randomUUID());
  assert.equal(new Set(uuids).size, 128);
  assert.equal(randomCalls, 128);
  assert.ok(uuids.every(uuid => /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(uuid)));
  sandbox.acquireVsCodeApi().postMessage({ type: 'ready' });
  assert.deepEqual(socket.sent, []);
  socket.readyState = 1;
  socket.listeners.get('open')();
  socket.listeners.get('message')({ data: JSON.stringify({ type: 'local-connection-state', state: 'ready', generation: 1 }) });
  assert.deepEqual(socket.sent.map(JSON.parse), [{ type: 'ready' }]);
});

test('native UUID remains unchanged and HTTPS selects a secure WebSocket', () => {
  const nativeRandomUUID = () => 'native-id';
  const crypto = { randomUUID: nativeRandomUUID, getRandomValues() { throw new Error('native UUID should be used'); } };
  const { sandbox, socket } = bootBridge({ crypto, protocol: 'https:' });
  assert.equal(sandbox.crypto.randomUUID, nativeRandomUUID);
  assert.equal(socket.url, 'wss://192.168.183.95:3210/bridge');
});
