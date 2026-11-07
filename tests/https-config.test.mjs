import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { generateKeyPairSync, X509Certificate } from 'node:crypto';
import { readHttpsConfiguration } from '../lib/https-config.mjs';
import { setupHttps } from '../lib/certificate-setup.mjs';

const run = promisify(execFile);
const signer = fileURLToPath(new URL('../scripts/setup-https.mjs', import.meta.url));
let seed;
const settings = { httpsPort: 3212, keyFile: 'server-key.pem', certFile: 'server-cert.pem', caFile: 'root-ca.cer' };

async function generate(directory, port = 3212) {
  const result = await run(process.execPath, [signer, '--runtime-dir', directory, '--port', String(port)],
    { windowsHide: true, timeout: 30_000 });
  assert.doesNotMatch(result.stdout + result.stderr, /BEGIN (?:RSA )?PRIVATE KEY/);
  return JSON.parse(result.stdout);
}

before(async () => {
  seed = await fs.mkdtemp(path.join(os.tmpdir(), 'codex-https-cert-seed-'));
  await generate(seed);
});
after(async () => {
  if (!seed) return;
  assert.equal(path.dirname(seed), os.tmpdir());
  await fs.rm(seed, { recursive: true, force: true });
});

async function fixture(t, { certificates = true } = {}) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'codex-https-config-'));
  t.after(async () => {
    assert.equal(path.dirname(directory), os.tmpdir());
    await fs.rm(directory, { recursive: true, force: true });
  });
  if (certificates) await fs.cp(path.join(seed, 'tls'), path.join(directory, 'tls'), { recursive: true });
  return { directory, tls: path.join(directory, 'tls'),
    writeSettings: value => fs.writeFile(path.join(directory, 'tls', 'settings.json'), JSON.stringify(value)) };
}
const rejects = (directory, pattern) => assert.rejects(readHttpsConfiguration(directory),
  error => error.code === 'https_configuration_invalid' && pattern.test(error.message));

test('HTTP-only runtimes need no certificate or TLS configuration', async t => {
  const { directory } = await fixture(t, { certificates: false });
  assert.equal(await readHttpsConfiguration(directory), null);
});

test('a real local CA and server key pair enable TLS without exposing the CA private key', async t => {
  const { directory } = await fixture(t);
  const config = await readHttpsConfiguration(directory);
  assert.equal(config.port, 3212);
  assert.ok(Buffer.isBuffer(config.key));
  assert.ok(Buffer.isBuffer(config.cert));
  assert.ok(Buffer.isBuffer(config.caCertificate));
  assert.match(config.caFingerprint, /^(?:[0-9A-F]{2}:){31}[0-9A-F]{2}$/);
  assert.deepEqual(Object.keys(config).sort(), ['caCertificate', 'caFingerprint', 'cert', 'key', 'port']);
  const certificate = new X509Certificate(config.cert);
  assert.equal(certificate.checkIP('127.0.0.1'), '127.0.0.1');
  assert.equal(certificate.checkHost('localhost'), 'localhost');
  for (const interfaces of Object.values(os.networkInterfaces())) {
    for (const address of interfaces || []) {
      if (address.internal || address.family !== 'IPv4') continue;
      if (/^(?:10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)/.test(address.address)) {
        assert.equal(certificate.checkIP(address.address), address.address);
      }
    }
  }
});

test('repeated setup retains phone trust and valid server files while permitting a new HTTPS port', async t => {
  const { directory, tls } = await fixture(t);
  const before = await readHttpsConfiguration(directory);
  const result = await generate(directory, 3215);
  assert.equal(result.caReused, true);
  assert.equal(result.serverReused, true);
  const after = await readHttpsConfiguration(directory);
  assert.equal(after.port, 3215);
  assert.equal(after.caFingerprint, before.caFingerprint);
  assert.deepEqual(after.cert, before.cert);
  assert.deepEqual(after.key, before.key);
  assert.equal((await fs.stat(path.join(tls, 'settings.json'))).isFile(), true);
  assert.equal((await fs.readdir(tls)).some(name => name.endsWith('.tmp')), false);
});

test('an independently generated legacy RSA CA retains its original DER certificate and PKCS8 key', async t => {
  const { directory, tls } = await fixture(t, { certificates: false });
  const legacy = JSON.parse(await fs.readFile(new URL('./fixtures/legacy-local-ca.json', import.meta.url), 'utf8'));
  const originalCertificate = Buffer.from(legacy.certificateBase64, 'base64');
  await fs.mkdir(tls);
  await fs.writeFile(path.join(tls, 'root-ca.cer'), originalCertificate);
  await fs.writeFile(path.join(tls, 'root-ca-key.pem'), legacy.privateKeyPem, { mode: 0o600 });
  const result = await setupHttps({ runtimeDirectory: directory });
  assert.equal(result.caReused, true);
  assert.equal(result.serverReused, false);
  assert.deepEqual(await fs.readFile(path.join(tls, 'root-ca.cer')), originalCertificate);
  assert.equal(await fs.readFile(path.join(tls, 'root-ca-key.pem'), 'utf8'), legacy.privateKeyPem);
  const configuration = await readHttpsConfiguration(directory);
  const authority = new X509Certificate(originalCertificate);
  assert.ok(new X509Certificate(configuration.cert).verify(authority.publicKey));
  assert.equal((await setupHttps({ runtimeDirectory: directory })).serverReused, true);
});

test('malformed settings, invalid ports and JSON file redirection are rejected', async t => {
  const { directory, writeSettings } = await fixture(t);
  for (const value of [null, [], { ...settings, httpsPort: 0 }, { ...settings, httpsPort: '3212' },
    { ...settings, keyFile: '../access-key' }, { ...settings, caFile: 'root-ca-key.pem' }]) {
    await writeSettings(value);
    await rejects(directory, /设置必须|端口|必须为/);
  }
});

test('a mismatched private key is rejected before a TLS listener can start', async t => {
  const { directory, tls } = await fixture(t);
  const unrelated = generateKeyPairSync('rsa', { modulusLength: 2048,
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } });
  await fs.writeFile(path.join(tls, 'server-key.pem'), unrelated.privateKey);
  await rejects(directory, /私钥不匹配/);
});

test('missing or malformed certificate data produces a bounded configuration error', async t => {
  const { directory, tls } = await fixture(t);
  await fs.writeFile(path.join(tls, 'server-cert.pem'), 'not a certificate');
  await rejects(directory, /无法解析/);
  await fs.unlink(path.join(tls, 'server-cert.pem'));
  await rejects(directory, /无法解析/);
});

test('a different CA cannot validate the existing server certificate', async t => {
  const { directory, tls } = await fixture(t);
  const other = await fixture(t, { certificates: false });
  await generate(other.directory);
  await fs.copyFile(path.join(other.tls, 'root-ca.cer'), path.join(tls, 'root-ca.cer'));
  await rejects(directory, /不是由本项目的 CA/);
});

test('a linked TLS directory outside the runtime is refused without reading its certificate key', async t => {
  const runtime = await fixture(t, { certificates: false });
  const outside = await fixture(t);
  await fs.symlink(outside.tls, runtime.tls, process.platform === 'win32' ? 'junction' : 'dir');
  await rejects(runtime.directory, /运行目录之外/);
});

test('certificate setup help and invalid arguments do not create TLS files', async t => {
  const { directory, tls } = await fixture(t, { certificates: false });
  const help = await run(process.execPath, [signer, '--help', '--runtime-dir', directory], { windowsHide: true });
  assert.match(help.stdout, /--runtime-dir/);
  await assert.rejects(run(process.execPath, [signer, '--runtime-dir', directory, '--port', '0'], { windowsHide: true }),
    error => /端口/.test(error.stderr));
  await assert.rejects(fs.stat(tls), { code: 'ENOENT' });
});

test('certificate setup refuses incomplete or mismatched CAs without replacing phone trust', async t => {
  const { directory, tls } = await fixture(t);
  const originalCertificate = await fs.readFile(path.join(tls, 'root-ca.cer'));
  const originalKey = await fs.readFile(path.join(tls, 'root-ca-key.pem'));
  await fs.unlink(path.join(tls, 'root-ca-key.pem'));
  await assert.rejects(setupHttps({ runtimeDirectory: directory }), /CA 文件不完整/);
  assert.deepEqual(await fs.readFile(path.join(tls, 'root-ca.cer')), originalCertificate);
  const unrelated = generateKeyPairSync('rsa', { modulusLength: 2048,
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } });
  await fs.writeFile(path.join(tls, 'root-ca-key.pem'), unrelated.privateKey);
  await assert.rejects(setupHttps({ runtimeDirectory: directory }), /CA 证书和私钥不匹配/);
  assert.deepEqual(await fs.readFile(path.join(tls, 'root-ca.cer')), originalCertificate);
  assert.equal(await fs.readFile(path.join(tls, 'root-ca-key.pem'), 'utf8'), unrelated.privateKey);
  await fs.writeFile(path.join(tls, 'root-ca-key.pem'), originalKey);
  await fs.unlink(path.join(tls, 'root-ca.cer'));
  await fs.unlink(path.join(tls, 'root-ca-key.pem'));
  await assert.rejects(setupHttps({ runtimeDirectory: directory }), /CA 文件不完整/);
  await fs.unlink(path.join(tls, 'root-ca.pem'));
  await assert.rejects(setupHttps({ runtimeDirectory: directory }), /CA 文件不完整/);
});

test('certificate setup refuses an expired CA and does not renew it silently', async t => {
  const { directory, tls } = await fixture(t);
  const original = await fs.readFile(path.join(tls, 'root-ca.cer'));
  const certificate = new X509Certificate(original);
  await assert.rejects(setupHttps({ runtimeDirectory: directory, now: Date.parse(certificate.validTo) + 1000 }), /CA 即将到期或已过期/);
  assert.deepEqual(await fs.readFile(path.join(tls, 'root-ca.cer')), original);
  assert.equal((await fs.readdir(tls)).includes('.setup.lock'), false);
});

test('changing LAN addresses renews the server certificate while keeping the existing CA and key', async t => {
  const { directory, tls } = await fixture(t);
  const original = await readHttpsConfiguration(directory);
  const originalCaKey = await fs.readFile(path.join(tls, 'root-ca-key.pem'));
  const options = { runtimeDirectory: directory, computerName: 'test-codex-host',
    interfaces: { lan: [{ address: '192.168.90.12', family: 'IPv4', internal: false }] } };
  const result = await setupHttps(options);
  assert.equal(result.caReused, true);
  assert.equal(result.serverReused, false);
  assert.deepEqual(result.addresses, ['192.168.90.12']);
  const updated = await readHttpsConfiguration(directory);
  assert.deepEqual(updated.caCertificate, original.caCertificate);
  assert.deepEqual(await fs.readFile(path.join(tls, 'root-ca-key.pem')), originalCaKey);
  const certificate = new X509Certificate(updated.cert);
  assert.equal(certificate.checkIP('192.168.90.12'), '192.168.90.12');
  assert.equal(certificate.checkIP('::1'), '::1');
  assert.equal(certificate.checkHost('test-codex-host'), 'test-codex-host');
  assert.equal((await setupHttps(options)).serverReused, true);
});

test('certificate setup refuses linked directories and files before touching their target', async t => {
  const outside = await fixture(t);
  const before = await fs.readFile(path.join(outside.tls, 'root-ca-key.pem'));
  const runtime = await fixture(t, { certificates: false });
  await fs.symlink(outside.tls, runtime.tls, process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(setupHttps({ runtimeDirectory: runtime.directory }), /证书目录不能是链接/);
  const fileRuntime = await fixture(t, { certificates: false });
  await fs.mkdir(fileRuntime.tls);
  await fs.symlink(outside.tls, path.join(fileRuntime.tls, 'root-ca-key.pem'), process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(setupHttps({ runtimeDirectory: fileRuntime.directory }), /证书文件不能是链接/);
  assert.deepEqual(await fs.readFile(path.join(outside.tls, 'root-ca-key.pem')), before);
});

test('certificate setup retains an existing setup lock and does not change certificate data', async t => {
  const { directory, tls } = await fixture(t);
  const lock = path.join(tls, '.setup.lock');
  await fs.writeFile(lock, 'another setup');
  const before = await fs.readFile(path.join(tls, 'root-ca.cer'));
  await assert.rejects(setupHttps({ runtimeDirectory: directory }), /另一次 HTTPS 准备/);
  assert.equal(await fs.readFile(lock, 'utf8'), 'another setup');
  assert.deepEqual(await fs.readFile(path.join(tls, 'root-ca.cer')), before);
});

test('certificate private files are restricted to the current account and system administrators', async t => {
  const { directory, tls } = await fixture(t);
  await setupHttps({ runtimeDirectory: directory });
  for (const name of ['root-ca-key.pem', 'server-key.pem']) {
    const file = path.join(tls, name);
    if (process.platform === 'win32') {
      const result = await run('icacls.exe', [file], { windowsHide: true });
      assert.doesNotMatch(result.stdout, /\(I\)|Everyone:|BUILTIN\\Users:|Authenticated Users:/i);
    } else {
      assert.equal((await fs.stat(file)).mode & 0o777, 0o600);
      assert.equal((await fs.stat(tls)).mode & 0o777, 0o700);
    }
  }
});
