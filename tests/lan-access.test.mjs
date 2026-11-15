import test from 'node:test';
import assert from 'node:assert/strict';
import { LanAccess, isPrivateAddress } from '../lib/lan-access.mjs';

const key = 'example-access-key-with-at-least-32-characters';
const access = new LanAccess({ port: 3210, key, computerName: 'codex-pc', interfaces: {
  WLAN: [{ family: 'IPv4', internal: false, address: '192.168.183.95' }],
  Loopback: [{ family: 'IPv4', internal: true, address: '127.0.0.1' }],
} });
const request = (headers = {}, peer = '192.168.183.22') => ({ socket: { remoteAddress: peer }, headers: { host: '192.168.183.95:3210', ...headers } });

test('LAN access accepts phone addresses and rejects public, malformed and unspecified addresses', () => {
  for (const address of ['192.168.183.22', '::ffff:192.168.183.22', '10.1.2.3', '172.16.1.2', '172.31.1.2']) assert.equal(isPrivateAddress(address), true);
  for (const address of ['8.8.8.8', '172.32.1.2', '192.168.183.999', '0.0.0.0', '192.168.bad.1', '', '::']) assert.equal(isPrivateAddress(address), false);
  assert.equal(access.acceptsPeer(request()), true);
  assert.equal(access.acceptsPeer(request({}, '8.8.8.8')), false);
});

test('a valid LAN host and its own browser origin are accepted, foreign and rebound origins are rejected', () => {
  assert.equal(access.acceptsHost(request()), true);
  assert.equal(access.acceptsOrigin(request({ origin: 'http://192.168.183.95:3210' }), true), true);
  assert.equal(access.acceptsHost(request({ host: 'attacker.example:3210' })), false);
  for (const origin of ['http://attacker.example:3210', 'http://127.0.0.1:3210', 'http://192.168.183.95:3211', 'null', 'http://192.168.183.95:3210/path']) {
    assert.equal(access.acceptsOrigin(request({ origin }), true), false);
  }
  assert.equal(access.acceptsOrigin(request(), true), false);
});

test('phone HTTP and WebSocket requests need the paired session; local start and stop remain available', () => {
  assert.equal(access.hasSession(request()), false);
  assert.equal(access.hasSession(request({ cookie: `${access.cookieName}=incorrect` })), false);
  assert.equal(access.hasSession(request({ cookie: `unrelated=1; ${access.cookieName}=${key}` })), true);
  assert.equal(access.hasSession(request({}, '127.0.0.1')), true);
  assert.equal(access.matchesKey(key), true);
  assert.equal(access.matchesKey(key.slice(1)), false);
  assert.equal(access.matchesKey(key.replace('example', 'EXAMPLE')), false);
  assert.match(access.sessionCookie(), /HttpOnly; SameSite=Strict/);
});

test('startup links point at LAN interfaces and contain only the local pairing key', () => {
  assert.deepEqual(access.lanUrls, [`http://192.168.183.95:3210/?key=${key}`]);
});

test('network changes update HTTP and HTTPS links, accepting the new host and revoking the removed host', () => {
  for (const [protocol, port] of [['http:', 3210], ['https:', 3212]]) {
    let interfaces = { WLAN: [{ family: 'IPv4', internal: false, address: '192.168.115.95' }] };
    const dynamicAccess = new LanAccess({ protocol, port, key, computerName: 'codex-pc', getInterfaces: () => interfaces });
    const peer = (hostname, origin = `${protocol}//${hostname}:${port}`) => request({ host: `${hostname}:${port}`, origin });
    assert.equal(dynamicAccess.acceptsHost(peer('192.168.115.95')), true);
    assert.equal(dynamicAccess.acceptsHost(peer('192.168.5.95')), false);
    assert.deepEqual(dynamicAccess.lanUrls, [`${protocol}//192.168.115.95:${port}/?key=${key}`]);

    interfaces = { WLAN: [{ family: 4, internal: false, address: '192.168.5.95' }] };
    // Host validation must refresh independently, before generating new links.
    assert.equal(dynamicAccess.acceptsHost(peer('192.168.5.95')), true);
    assert.equal(dynamicAccess.acceptsHost(peer('192.168.115.95')), false);
    assert.deepEqual(dynamicAccess.lanUrls, [`${protocol}//192.168.5.95:${port}/?key=${key}`]);
    assert.equal(dynamicAccess.acceptsOrigin(peer('192.168.5.95'), true), true);
    assert.equal(dynamicAccess.acceptsOrigin(peer('192.168.5.95', `${protocol}//192.168.115.95:${port}`), true), false);
    assert.equal(dynamicAccess.acceptsOrigin(peer('192.168.115.95'), true), false);
    assert.equal(dynamicAccess.acceptsHost(request({ host: `192.168.5.95:${port + 1}` })), false);

    interfaces = {};
    assert.deepEqual(dynamicAccess.lanUrls, []);
    assert.equal(dynamicAccess.acceptsHost(peer('192.168.5.95')), false);
    for (const hostname of ['127.0.0.1', 'localhost', 'CODEX-PC']) {
      assert.equal(dynamicAccess.acceptsHost(peer(hostname)), true);
    }
  }
});

test('refreshed network data still excludes public, link-local, internal and IPv6 addresses', () => {
  const dynamicAccess = new LanAccess({ port: 3210, key, getInterfaces: () => ({
    WLAN: [
      { family: 'IPv4', internal: false, address: '192.168.5.95' },
      { family: 4, internal: false, address: '192.168.5.95' },
      { family: 'IPv4', internal: false, address: '8.8.8.8' },
      { family: 'IPv4', internal: false, address: '169.254.135.95' },
      { family: 'IPv4', internal: true, address: '192.168.5.96' },
      { family: 'IPv6', internal: false, address: 'fd00::95' },
    ],
  }) });
  assert.deepEqual(dynamicAccess.lanUrls, [`http://192.168.5.95:3210/?key=${key}`]);
  for (const host of ['8.8.8.8:3210', '169.254.135.95:3210', '192.168.5.96:3210', '[fd00::95]:3210']) {
    assert.equal(dynamicAccess.acceptsHost(request({ host })), false);
  }
});

test('explicit interface fixtures retain priority over the system interface provider', () => {
  const fixedAccess = new LanAccess({ port: 3210, key,
    interfaces: { WLAN: [{ family: 'IPv4', internal: false, address: '192.168.183.95' }] },
    getInterfaces: () => { throw new Error('the live network must not override an explicit fixture'); },
  });
  assert.deepEqual(fixedAccess.lanUrls, [`http://192.168.183.95:3210/?key=${key}`]);
  assert.equal(fixedAccess.acceptsHost(request()), true);
});
