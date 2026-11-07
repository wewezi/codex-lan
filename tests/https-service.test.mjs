import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { createHash, X509Certificate } from 'node:crypto';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import WebSocket from 'ws';
import { createCodexWebService } from '../lib/service.mjs';
import { LanAccess } from '../lib/lan-access.mjs';
import { createHttpHandler } from '../lib/http-handler.mjs';

// Public test-only key/certificate. Never used by the installed application.
const tlsFixture = {"key":"-----BEGIN PRIVATE KEY-----\nMIIEvgIBADANBgkqhkiG9w0BAQEFAASCBKgwggSkAgEAAoIBAQDgViqhXLe9sxAm\nSMTiEbYSiT2Co6zVN5BapMUjrXeI5sJata3zEBPHe5F0X3a7PPy6Awu45RQ41B8Z\n6ogyg4pawwv6iqZyPIFkP+fcY2WArClgGQae+cfjiIrBxI8E1vCfyY4edB4xF83M\nIISBtt2cQc+eweZgrs+XVB+VOb+aRHR2gaLK+XllqnONGExjiaf0HoZn1BFI0WE+\nMwF7HpcW8gULsPeuSRk35Au5Pg2glW24bOd9u3u0PESs2wiuTdt7NwjiO0Z1EWul\nrrGxVZsF15wmoB6HylEnK1uOelKSbdoJv8fHRQv9CsGIqIpihF6MZjPkC8kpNCsg\nL2wYx8dZAgMBAAECggEADB/cEfiG3bPNzaPlMCqw4nOUZXkfIC7umFeLaBA6A6Yl\nHu3uxtI5n3BoPhfivN/g8NS1T3riCug7/hSU49YEJj+gaBwSPt5SR+7EQz8D/15O\npij0GKd7TCrXBP3wlNxhCOHF0pOIBjM5Ji0jvDb75zQPWo80Okl4Yr9jLZd/aYDr\ntlNkrdqLwjrL1bI/HBPAi4RneqpRMllXGxaOsyJh9lmAYg2DOna3ycSrDl/HktF5\nCDyRqKLgRUializfMGy+/ahnvpjbJf8pTz6PKJJeCUJIolPcJtbxIYlSgF061sMd\ngbM3zSCZpvAkTF/dTGqTjBZramfcv9xlyVy/On5RGQKBgQD40K9q23xOhDz6JNoF\nIsE+ZzcXo+w9hdCZvYIg3yf/S825iCfVMHcybm3Adyx4588EQvFXmIKG2SzowwJN\nGhvNiDkg/F/bYYlTSWEpgND2Tsz0jIgXMkK7KYBiIvLQ5SDye88G43vZX8tlobzA\ngGw4Bfi0g11w0nycixiNUgsBSwKBgQDm0IdEtd56eOCIQqd0Cl6OUbbKn1lPTgW7\nw1pzftSLTyfbFdQ1bexWDmFGRJw1kF6ik94CSvKjmz/wBaO6eStNhcE80kyew5KN\nj+rGQ8cXzgCLOcmAtNq0dOPHt5Um5kHBMIIQOS/FzPbZesj5tZTmleWnytVvV6Ve\ndtbvmWGXawKBgQC1TvxElaPDY0E71la4n1bJrlTK+TxQqI4VOa71XSe8NPS4WasN\nAsAZE7cOJMlXYTPNGyraddvHf8Hl6xRmMrxHzRg0HTOMnUqAUlxm7eNXWJypJy6U\nGJ/f2qIe4PCnoA+eIvH9Rw8cm12PtYfhjrNNL6zHfWI9sGP1frZpZHt4eQKBgQDD\n1OEv1u6wEqbOdV8GAVZAgewI9jIcKyKKMDEqFM3YdIxoQZkOy/jc+s5lhAjVGWxx\nm+udHmHHlg0lZGOJ7wxidb2CERuZCG3rVdPn69GbzNiBR8JDRS7aNOKdrJELtAjO\nFI4Fnb9+n2xBEQA7fWicS0nSlzGHimFwSHwMRaKbiQKBgHzgTlcvegPGaJWa+QcK\nWjLccNwYrmHvq5Trem9xI3Sl5Vjhuc10wu+h7tfRf6CTT2IBgojwwJcRSCcfgZwC\nbBLxdCtxXhyEKQLWA+/FcZ6PfOw3OzYpJFEhYTgI/Ot9ZpbRrEWHD6dVbPT6HzSo\nyq99/pYznYRvzHKfdVCAN5ku\n-----END PRIVATE KEY-----","cert":"-----BEGIN CERTIFICATE-----\nMIIC/jCCAeagAwIBAgIIL287MnWPDVAwDQYJKoZIhvcNAQELBQAwIDEeMBwGA1UE\nAxMVQ29kZXggSFRUUFMgVGVzdCBPbmx5MB4XDTE5MTIzMTE2MDAwMFoXDTQ5MTIz\nMTE2MDAwMFowIDEeMBwGA1UEAxMVQ29kZXggSFRUUFMgVGVzdCBPbmx5MIIBIjAN\nBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEA4FYqoVy3vbMQJkjE4hG2Eok9gqOs\n1TeQWqTFI613iObCWrWt8xATx3uRdF92uzz8ugMLuOUUONQfGeqIMoOKWsML+oqm\ncjyBZD/n3GNlgKwpYBkGnvnH44iKwcSPBNbwn8mOHnQeMRfNzCCEgbbdnEHPnsHm\nYK7Pl1QflTm/mkR0doGiyvl5ZapzjRhMY4mn9B6GZ9QRSNFhPjMBex6XFvIFC7D3\nrkkZN+QLuT4NoJVtuGznfbt7tDxErNsIrk3bezcI4jtGdRFrpa6xsVWbBdecJqAe\nh8pRJytbjnpSkm3aCb/Hx0UL/QrBiKiKYoRejGYz5AvJKTQrIC9sGMfHWQIDAQAB\nozwwOjAaBgNVHREEEzARhwR/AAABgglsb2NhbGhvc3QwDAYDVR0TAQH/BAIwADAO\nBgNVHQ8BAf8EBAMCB4AwDQYJKoZIhvcNAQELBQADggEBAGVL784//l+g7TNmZelO\nCVFZrqeSguQeMRlgki0SvJqvoBLdGVz7113Y8z9+ICWluCHSpmpKWORzAK0svBDV\nAli+G6QPo0ay+BFzksAydJSthnF7HukKidRiJT+SuvD1peXJQHuyJQ4pe0DfR/GO\nhD4z4ei3XagWzQqOTcxrDKFLhDvZCMFoIzaDXH5TltfcLPZKz3ST7d5y2jjQzkvn\nbg3VESj4YC6m8l7iE/M81RdqbhmtF8Q5DJ6m8FihS0snte3pyCy18MT6rX0YFw9g\nsuaMC2d0zdx13k+41+bblwTML1LhmPcP2qJGLF5V4MGKC7bw9yxfFiV+KXmZqjGe\nct8=\n-----END CERTIFICATE-----"};
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(check) {
  const deadline = Date.now() + 5000;
  while (!check()) { assert.ok(Date.now() < deadline, 'HTTPS fixture did not reach its expected state.'); await pause(5); }
}
function gate() { let release; const promise = new Promise(resolve => { release = resolve; }); return { promise, release }; }

async function fixture(t, options = {}) {
  const temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'codex-https-service-'));
  const project = path.join(temporary, 'project');
  await fs.mkdir(project);
  const children = [];
  const diagnostics = [];
  class Native extends EventEmitter {
    constructor(configuration) { super(); this.cwd = configuration.cwd; this.initializeResult = {}; this.calls = []; this.closeCalls = 0; }
    async start() { return {}; }
    async request(method, params) { this.calls.push({ method, params }); return { source: params?.source, nativeCwd: this.cwd }; }
    respond() {}
    writeMessage() {}
    async close() { this.closeCalls++; this.emit('closed'); }
  }
  const service = await createCodexWebService({
    port: 0, listenHost: '127.0.0.1', https: { port: 0, ...tlsFixture },
    workspaceRoot: project, projectDirectory: project, runtimeDirectory: path.join(temporary, 'runtime'),
    accessKey: 'https-fixture-public-pairing-key-32-bytes',
    accessOptions: { interfaces: { WLAN: [{ family: 'IPv4', internal: false, address: '192.168.1.2' }] } },
    browserBridge: { source: 'globalThis.httpsFixture = true;', fingerprint: 'https-fixture' },
    extension: { version: 'https-fixture', executable: 'not-a-real-codex', webviewDirectory: temporary },
    settingsSource: null, preflight: async () => {},
    createBackend(configuration) { const child = new Native(configuration); children.push(child); return child; },
    logger: { error: (...args) => diagnostics.push(args) },
    ...options,
  });
  t.after(async () => {
    await service.close();
    assert.equal(path.dirname(temporary), os.tmpdir());
    assert.ok(path.basename(temporary).startsWith('codex-https-service-'));
    await fs.rm(temporary, { recursive: true, force: true });
  });
  return { service, children, diagnostics, project, temporary };
}

function request(url, options = {}) {
  return new Promise((resolve, reject) => {
    const connection = https.request(url, { ca: tlsFixture.cert, ...options }, response => {
      const chunks = [];
      response.on('data', chunk => chunks.push(chunk));
      response.on('end', () => resolve({ status: response.statusCode, headers: response.headers, body: Buffer.concat(chunks).toString() }));
    });
    connection.on('error', reject);
    connection.end(options.body);
  });
}
async function connect(t, origin) {
  const socket = new WebSocket(origin.replace(/^http/, 'ws') + '/bridge', { origin, ca: tlsFixture.cert });
  const frames = [];
  socket.on('message', bytes => frames.push(JSON.parse(bytes.toString())));
  t.after(() => socket.terminate());
  await once(socket, 'open');
  return { socket, frames, async frame(predicate) { await until(() => frames.some(predicate)); return frames.find(predicate); } };
}

test('HTTPS LAN access uses its exact secure origin and a separate Secure host-only session cookie', () => {
  const access = new LanAccess({ protocol: 'https:', port: 3212, key: 'public-test-key',
    interfaces: { WLAN: [{ family: 'IPv4', internal: false, address: '192.168.1.2' }] } });
  const peer = origin => ({ headers: { host: '192.168.1.2:3212', origin }, socket: { remoteAddress: '192.168.1.3' } });
  assert.deepEqual(access.lanUrls, ['https://192.168.1.2:3212/?key=public-test-key']);
  assert.equal(access.acceptsOrigin(peer('https://192.168.1.2:3212'), true), true);
  for (const origin of ['http://192.168.1.2:3212', 'https://192.168.1.2:3210', 'https://127.0.0.1:3212', 'https://192.168.1.2:3212/path', 'null']) {
    assert.equal(access.acceptsOrigin(peer(origin), true), false);
  }
  assert.ok(access.cookieName.startsWith('__Host-'));
  assert.match(access.sessionCookie(), /; Secure$/);
  assert.match(access.sessionCookie(), /Path=\/; HttpOnly; SameSite=Strict/);
  assert.doesNotMatch(access.sessionCookie(), /Domain=/i);
  const paired = peer('https://192.168.1.2:3212');
  paired.headers.cookie = 'codex_lan_access_3212=public-test-key';
  assert.equal(access.hasSession(paired), false);
  paired.headers.cookie = `${access.cookieName}=public-test-key`;
  assert.equal(access.hasSession(paired), true);
});

test('HTTP and trusted HTTPS/WSS share one backend, project, and independently correlated requests', async t => {
  const { service, children, project } = await fixture(t);
  assert.equal(service.server.listening, false);
  assert.equal(service.httpsServer.listening, false);
  const starting = service.start();
  assert.equal(service.start(), starting);
  const started = await starting;
  await until(() => service.ready);
  assert.equal(children.length, 1);
  const plain = await connect(t, started.origin);
  const secure = await connect(t, started.httpsOrigin);
  await until(() => service.host.clients.size === 2);
  for (const [client, source] of [[plain, 'http'], [secure, 'https']]) {
    client.socket.send(JSON.stringify({ type: 'mcp-request', request: { id: 'same-browser-id', method: 'account/read', params: { source } } }));
    const response = await client.frame(frame => frame.type === 'mcp-response' && frame.message?.id === 'same-browser-id');
    assert.deepEqual(response.message.result, { source, nativeCwd: project });
  }
  assert.equal(children[0].calls.length, 2);
  const health = JSON.parse((await request(started.httpsOrigin + '/health')).body);
  assert.equal(health.ready, true);
  assert.equal(health.httpsOrigin, started.httpsOrigin);
  assert.equal(health.httpsLanUrls.length, 1);
  assert.ok(health.httpsLanUrls[0].startsWith('https://192.168.1.2:'));
  assert.equal((await fetch(started.origin + '/health')).status, 200);
  const persisted = JSON.parse(await fs.readFile(path.join(service.host.projectDirectory, '..', 'runtime', 'server.json'), 'utf8'));
  assert.equal(persisted.httpsPort, Number(new URL(started.httpsOrigin).port));
  const closing = service.close();
  assert.equal(service.close(), closing);
  await closing;
  assert.equal(children[0].closeCalls, 1);
  assert.equal(service.server.listening, false);
  assert.equal(service.httpsServer.listening, false);
  assert.equal(service.host.clients.size, 0);
  assert.equal(service.transport.snapshot().connections, 0);
  assert.equal(service.httpsTransport.snapshot().connections, 0);
  assert.equal(service.httpsTransport.snapshot().heartbeatRunning, false);
  assert.equal(service.backend.listenerCount('notification'), 0);
});

test('secure HTTP and WebSocket endpoints reject origins from the other protocol', async t => {
  const { service, children } = await fixture(t);
  const started = await service.start();
  await until(() => service.ready);
  const insecureOrigin = started.httpsOrigin.replace('https:', 'http:');
  const denied = await request(started.httpsOrigin + '/api/workspace', { method: 'POST',
    headers: { Origin: insecureOrigin, 'Content-Type': 'application/json' }, body: '{}' });
  assert.equal(denied.status, 403);
  const allowed = await request(started.httpsOrigin + '/api/workspace', { headers: { Origin: started.httpsOrigin } });
  assert.equal(allowed.status, 200);
  const paired = await request(started.httpsOrigin + '/?key=https-fixture-public-pairing-key-32-bytes');
  assert.equal(paired.status, 303);
  assert.match(paired.headers['set-cookie'][0], /^__Host-codex_lan_access_/);
  assert.match(paired.headers['set-cookie'][0], /; Secure$/);
  assert.equal(paired.headers.location, '/');
  const socket = new WebSocket(started.httpsOrigin.replace('https:', 'wss:') + '/bridge', { origin: insecureOrigin, ca: tlsFixture.cert });
  const rejected = new Promise(resolve => socket.once('unexpected-response', (_request, response) => { response.resume(); resolve(response.statusCode); socket.terminate(); }));
  socket.on('error', () => {});
  t.after(() => socket.terminate());
  assert.equal(await rejected, 403);
  assert.equal(service.httpsTransport.snapshot().accepted, 0);
  assert.equal(children[0].calls.length, 0);
});

test('an occupied HTTPS port rolls back HTTP and both transports before starting any backend', async t => {
  const occupied = http.createServer();
  await new Promise(resolve => occupied.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => occupied.close(resolve)));
  const { service, children } = await fixture(t, { https: { ...tlsFixture, port: occupied.address().port } });
  await assert.rejects(service.start(), error => error.code === 'EADDRINUSE');
  assert.equal(children.length, 0);
  assert.equal(service.server.listening, false);
  assert.equal(service.httpsServer.listening, false);
  assert.equal(service.transport.snapshot().heartbeatRunning, false);
  assert.equal(service.httpsTransport.snapshot().heartbeatRunning, false);
  assert.equal(service.backend.listenerCount('notification'), 0);
});

test('stop during TLS listen or runtime commit cannot start a late backend', async t => {
  const listening = await fixture(t);
  listening.service.httpsServer.once('listening', () => { listening.service.close(); });
  await assert.rejects(listening.service.start(), /停止/);
  await listening.service.close();
  assert.equal(listening.children.length, 0);
  assert.equal(listening.service.server.listening, false);
  assert.equal(listening.service.httpsServer.listening, false);
  const delayed = gate();
  let committing = false;
  const pending = await fixture(t, { persistRuntimeState: async () => { committing = true; await delayed.promise; } });
  const starting = pending.service.start();
  const rejection = assert.rejects(starting, /停止/);
  await until(() => committing);
  await pending.service.close();
  delayed.release();
  await rejection;
  assert.equal(pending.children.length, 0);
  assert.equal(pending.service.server.listening, false);
  assert.equal(pending.service.httpsServer.listening, false);
});

test('service shutdown also closes a TCP client which never completes its TLS handshake', async t => {
  const { service } = await fixture(t);
  const started = await service.start();
  const socket = net.connect(Number(new URL(started.httpsOrigin).port), '127.0.0.1');
  t.after(() => socket.destroy());
  await once(socket, 'connect');
  await until(() => service.snapshot().httpsConnections === 1);
  const closed = once(socket, 'close');
  await Promise.race([service.close(), pause(2000).then(() => { throw new Error('Pending TLS handshake prevented bounded shutdown.'); })]);
  await closed;
  assert.equal(service.snapshot().httpsConnections, 0);
});

test('invalid HTTPS configuration is rejected before a service can acquire resources', async () => {
  await assert.rejects(createCodexWebService({ port: 3210, https: { port: 3210, ...tlsFixture } }), /不同端口/);
  await assert.rejects(createCodexWebService({ https: { port: -1, ...tlsFixture } }), /HTTPS 端口/);
  await assert.rejects(createCodexWebService({ https: { port: 0 } }), /私钥和证书/);
  await assert.rejects(createCodexWebService({ https: { port: 0, key: 'not-a-key', cert: 'not-a-certificate' } }), error => error.code?.startsWith('ERR_OSSL_'));
});

test('installation metadata keeps the request hostname, uses the HTTPS port, and returns only the public certificate fingerprint', async t => {
  const authority = new X509Certificate(tlsFixture.cert).raw;
  const { service } = await fixture(t, { https: { ...tlsFixture, port: 0, caCertificate: authority } });
  const started = await service.start();
  await until(() => service.ready);
  const fingerprint = createHash('sha256').update(authority).digest('hex').toUpperCase();
  const httpsPort = new URL(started.httpsOrigin).port;
  for (const hostname of ['127.0.0.1', '192.168.1.2']) {
    const reply = await request(started.httpsOrigin + '/api/app-installation', {
      headers: { Host: `${hostname}:${httpsPort}` },
    });
    assert.equal(reply.status, 200);
    assert.equal(reply.headers['cache-control'], 'no-store');
    const metadata = JSON.parse(reply.body);
    assert.equal(metadata.enabled, true);
    assert.equal(new URL(metadata.httpsUrl).hostname, hostname);
    assert.equal(new URL(metadata.httpsUrl).port, httpsPort);
    assert.equal(new URL(metadata.httpsUrl).protocol, 'https:');
    assert.equal(new URL(metadata.httpsUrl).searchParams.get('webRoute'), '/settings/general-settings');
    assert.equal(metadata.certificateUrl, '/local-ca.cer');
    assert.equal(metadata.certificateSha256, fingerprint);
    assert.doesNotMatch(reply.body, /https-fixture-public-pairing-key|PRIVATE KEY|BEGIN CERTIFICATE|\?key=/);
  }
  const plainReply = await fetch(started.origin + '/api/app-installation');
  assert.equal(plainReply.status, 200);
  assert.deepEqual(await plainReply.json(), { enabled: true,
    httpsUrl: `${started.httpsOrigin}/?webRoute=%2Fsettings%2Fgeneral-settings`,
    certificateUrl: '/local-ca.cer', certificateSha256: fingerprint });
});

test('installation setup stays disabled when HTTPS or a public CA is unavailable', async t => {
  for (const httpsConfiguration of [null, { ...tlsFixture, port: 0 }]) {
    const { service } = await fixture(t, { https: httpsConfiguration });
    const { origin } = await service.start();
    await until(() => service.ready);
    const metadata = await fetch(origin + '/api/app-installation');
    assert.equal(metadata.status, 200);
    assert.deepEqual(await metadata.json(), { enabled: false, httpsUrl: null,
      certificateUrl: null, certificateSha256: null });
    const missing = await fetch(origin + '/local-ca.cer');
    assert.equal(missing.status, 404);
    assert.equal(missing.headers.get('cache-control'), 'no-store');
    await service.close();
  }
});

test('public CA downloads require LAN pairing and expose only DER through GET and HEAD', async () => {
  const authority = new X509Certificate(tlsFixture.cert).raw;
  const access = new LanAccess({ protocol: 'http:', port: 3210,
    key: 'ca-download-fixture-public-pairing-key',
    interfaces: { WLAN: [{ family: 'IPv4', internal: false, address: '192.168.1.2' }] } });
  const secureAccess = new LanAccess({ protocol: 'https:', port: 3212, key: access.key });
  const handler = createHttpHandler({ directory: os.tmpdir(),
    extension: { version: 'fixture', webviewDirectory: path.join(os.tmpdir(), 'nonexistent-codex-download-webview') },
    browserBridge: { source: '', fingerprint: 'public-ca-download-test' },
    getAccess: () => access, getHttpsAccess: () => secureAccess,
    httpsConfiguration: { caCertificate: authority, key: tlsFixture.key, cert: tlsFixture.cert } });
  async function dispatch(url, { method = 'GET', cookie, origin } = {}) {
    const headers = new Map();
    const reply = { destroyed: false, writableEnded: false, headersSent: false,
      setHeader(name, value) { headers.set(name.toLowerCase(), value); },
      writeHead(status, values = {}) { this.status = status; this.headersSent = true;
        for (const [name, value] of Object.entries(values)) headers.set(name.toLowerCase(), value); return this; },
      end(body) { this.body = body == null ? Buffer.alloc(0) : Buffer.from(body); this.writableEnded = true; return this; },
    };
    await handler({ method, url, headers: { host: '192.168.1.2:3210', ...(cookie ? { cookie } : {}), ...(origin ? { origin } : {}) },
      socket: { remoteAddress: '192.168.1.3' } }, reply);
    return { status: reply.status, headers, body: reply.body };
  }
  const unpaired = await dispatch('/local-ca.cer');
  assert.equal(unpaired.status, 401);
  assert.doesNotMatch(unpaired.body.toString(), /PRIVATE KEY|BEGIN CERTIFICATE/);
  const deniedInfo = await dispatch('/api/app-installation');
  assert.equal(deniedInfo.status, 401);
  const pairing = await dispatch('/local-ca.cer?key=' + access.key);
  assert.equal(pairing.status, 303);
  assert.equal(pairing.headers.get('location'), '/local-ca.cer');
  const cookie = pairing.headers.get('set-cookie').split(';')[0];
  const downloaded = await dispatch('/local-ca.cer', { cookie });
  assert.equal(downloaded.status, 200);
  assert.deepEqual(downloaded.body, authority);
  assert.equal(downloaded.headers.get('content-type'), 'application/x-x509-ca-cert');
  assert.equal(downloaded.headers.get('content-disposition'), 'attachment; filename="Codex-Local-CA.cer"');
  assert.equal(downloaded.headers.get('cache-control'), 'no-store');
  assert.equal(downloaded.headers.get('x-content-type-options'), 'nosniff');
  const head = await dispatch('/local-ca.cer', { method: 'HEAD', cookie });
  assert.equal(head.status, 200);
  assert.equal(head.body.length, 0);
  assert.equal(head.headers.get('content-type'), downloaded.headers.get('content-type'));
  const invalidMutation = await dispatch('/local-ca.cer', { method: 'POST', cookie, origin: 'http://192.168.1.2:3210' });
  assert.equal(invalidMutation.status, 405);
  for (const guessed of ['/local-ca-key.pem', '/root-ca.pem', '/server-key.pem', '/.runtime/tls/server-key.pem']) {
    const privateReply = await dispatch(guessed, { cookie });
    assert.doesNotMatch(privateReply.body.toString(), /PRIVATE KEY/);
    assert.ok(!privateReply.body.includes(Buffer.from(tlsFixture.key)));
  }
});
