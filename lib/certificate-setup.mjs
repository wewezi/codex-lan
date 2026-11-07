import 'reflect-metadata';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createHash, createPrivateKey, randomBytes, randomUUID, webcrypto, X509Certificate } from 'node:crypto';
import {
  BasicConstraintsExtension, ExtendedKeyUsageExtension, KeyUsageFlags, KeyUsagesExtension,
  SubjectAlternativeNameExtension, SubjectKeyIdentifierExtension, X509CertificateGenerator,
  X509Certificate as ParsedCertificate,
} from '@peculiar/x509';
import { isPrivateAddress } from './lan-access.mjs';

const run = promisify(execFile);
const day = 24 * 60 * 60 * 1000;
const algorithm = { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' };
const certificateFiles = ['root-ca-key.pem', 'root-ca.cer', 'root-ca.pem', 'server-key.pem', 'server-cert.pem', 'settings.json'];
const serialNumber = () => {
  const bytes = randomBytes(16);
  bytes[0] &= 0x7f;
  return bytes.toString('hex');
};

async function existingFile(file) {
  try {
    const info = await fs.lstat(file);
    if (info.isSymbolicLink() || !info.isFile()) throw new Error('证书文件不能是链接或目录，已有文件没有改动。');
    return true;
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
}

async function protectDirectory(directory) {
  if (process.platform !== 'win32') {
    await fs.chmod(directory, 0o700);
    return async file => fs.chmod(file, 0o600);
  }
  const options = { windowsHide: true, timeout: 10_000, maxBuffer: 64 * 1024 };
  const { stdout } = await run('whoami.exe', ['/user', '/fo', 'csv', '/nh'], options);
  const sid = stdout.match(/S-1-\d+(?:-\d+)+/)?.[0];
  if (!sid) throw new Error('无法确定当前 Windows 用户，不能安全保存 HTTPS 私钥。');
  const principals = [sid, 'S-1-5-18', 'S-1-5-32-544'];
  // Remove old explicit grants as well as inherited grants. Key files are
  // created only after the directory grants are restricted to these accounts.
  await run('icacls.exe', [directory, '/reset'], options);
  await run('icacls.exe', [directory, '/inheritance:r', '/grant:r',
    ...principals.map(value => `*${value}:(OI)(CI)F`)], options);
  return async file => {
    await run('icacls.exe', [file, '/reset'], options);
    await run('icacls.exe', [file, '/inheritance:r', '/grant:r',
      ...principals.map(value => `*${value}:F`)], options);
  };
}

async function generateKeys(modulusLength) {
  return webcrypto.subtle.generateKey({ ...algorithm, modulusLength,
    publicExponent: new Uint8Array([1, 0, 1]) }, true, ['sign', 'verify']);
}

async function privatePem(key) {
  return createPrivateKey({ key: Buffer.from(await webcrypto.subtle.exportKey('pkcs8', key)),
    type: 'pkcs8', format: 'der' }).export({ type: 'pkcs8', format: 'pem' });
}

async function importPrivateKey(pem) {
  const key = createPrivateKey(pem);
  if (key.asymmetricKeyType !== 'rsa') throw new Error('已有 CA 私钥必须为 RSA，不能自动更换手机信任的 CA。');
  return webcrypto.subtle.importKey('pkcs8', key.export({ type: 'pkcs8', format: 'der' }), algorithm, true, ['sign']);
}

function validAuthority(certificate, key, now) {
  if (!certificate.checkPrivateKey(createPrivateKey(key))) throw new Error('CA 证书和私钥不匹配，不会自动替换。');
  if (!certificate.ca || !certificate.checkIssued(certificate) || !certificate.verify(certificate.publicKey)) {
    throw new Error('已有证书不是有效的自签名 CA，不会自动替换。');
  }
  if (Date.parse(certificate.validFrom) > now) throw new Error('本机 CA 尚未生效，不会自动替换。');
  if (Date.parse(certificate.validTo) < now + 45 * day) {
    throw new Error('本机 CA 即将到期或已过期，需要明确重建证书并让手机重新信任。');
  }
}

function alternatives(interfaces, computerName) {
  const addresses = [...new Set(Object.values(interfaces).flat().filter(info => info && !info.internal
    && (info.family === 'IPv4' || info.family === 4) && isPrivateAddress(info.address)).map(info => info.address))].sort();
  return { addresses, names: [
    ...[...new Set(['localhost', computerName.toLowerCase()])].map(value => ({ type: 'dns', value })),
    ...['127.0.0.1', '::1', ...addresses].map(value => ({ type: 'ip', value })),
  ] };
}

function sameAlternativeNames(certificate, expected) {
  const extension = new ParsedCertificate(certificate.raw).getExtension(SubjectAlternativeNameExtension);
  if (!extension) return false;
  const normalize = values => values.map(item => `${item.type}:${item.value.toLowerCase()}`).sort().join('\n');
  // Parse both sets through the library so IPv6 spelling is normalized equally.
  return normalize(extension.names.items) === normalize(new SubjectAlternativeNameExtension(expected).names.items);
}

async function reusableServer(directory, authority, names, now) {
  try {
    const [pem, key] = await Promise.all(['server-cert.pem', 'server-key.pem'].map(name => fs.readFile(path.join(directory, name))));
    const certificate = new X509Certificate(pem);
    return certificate.checkPrivateKey(createPrivateKey(key)) && certificate.checkIssued(authority)
      && certificate.verify(authority.publicKey) && !certificate.ca
      && Date.parse(certificate.validFrom) <= now && Date.parse(certificate.validTo) > now + 30 * day
      && sameAlternativeNames(certificate, names);
  } catch { return false; }
}

// Certificate contents and filenames remain compatible with existing phone
// trust and readHttpsConfiguration. No system trust store is changed here.
export async function setupHttps({ runtimeDirectory, port = 3212, interfaces = os.networkInterfaces(),
  computerName = os.hostname(), now = Date.now() } = {}) {
  if (typeof runtimeDirectory !== 'string' || !runtimeDirectory) throw new Error('请提供运行目录。');
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('HTTPS 端口必须为 1 到 65535 的整数。');
  if (!Number.isFinite(now)) throw new Error('证书准备时间无效。');
  const directory = path.join(path.resolve(runtimeDirectory), 'tls');
  await fs.mkdir(directory, { recursive: true, mode: 0o700 });
  if ((await fs.lstat(directory)).isSymbolicLink()) throw new Error('证书目录不能是链接或 junction，已有文件没有改动。');
  for (const name of certificateFiles) {
    await existingFile(path.join(directory, name));
    await existingFile(path.join(directory, name + '.tmp'));
  }
  const lockPath = path.join(directory, '.setup.lock');
  let lock;
  try { lock = await fs.open(lockPath, 'wx', 0o600); }
  catch (error) {
    if (error.code === 'EEXIST') throw new Error('另一次 HTTPS 准备尚未结束。若进程已退出，请移除 tls/.setup.lock 后重试。');
    throw error;
  }
  try {
    const caCertificatePath = path.join(directory, 'root-ca.cer');
    const caKeyPath = path.join(directory, 'root-ca-key.pem');
    const caExists = await existingFile(caCertificatePath);
    const caKeyExists = await existingFile(caKeyPath);
    const previousCertificates = !caExists && (await existingFile(path.join(directory, 'root-ca.pem'))
      || await existingFile(path.join(directory, 'server-cert.pem')) || await existingFile(path.join(directory, 'server-key.pem')));
    if (caExists !== caKeyExists || previousCertificates) {
      throw new Error('CA 文件不完整。保留已有文件并修复，不会自动更换手机已经信任的 CA。');
    }
    let authority;
    let signingKey;
    let caKeyPem;
    if (caExists) {
      const [raw, pem] = await Promise.all([fs.readFile(caCertificatePath), fs.readFile(caKeyPath)]);
      authority = new X509Certificate(raw);
      validAuthority(authority, pem, now);
      signingKey = await importPrivateKey(pem);
    } else {
      const keys = await generateKeys(3072);
      const certificate = await X509CertificateGenerator.createSelfSigned({ serialNumber: serialNumber(),
        name: `CN=Codex Local CA ${randomUUID().replaceAll('-', '').slice(0, 12)}`,
        notBefore: new Date(now - day), notAfter: new Date(now + 3 * 365 * day),
        signingAlgorithm: algorithm, keys, extensions: [
          new BasicConstraintsExtension(true, 0, true),
          new KeyUsagesExtension(KeyUsageFlags.keyCertSign | KeyUsageFlags.cRLSign, true),
          await SubjectKeyIdentifierExtension.create(keys.publicKey, false, webcrypto),
        ] }, webcrypto);
      authority = new X509Certificate(Buffer.from(certificate.rawData));
      signingKey = keys.privateKey;
      caKeyPem = await privatePem(signingKey);
    }
    const { addresses, names } = alternatives(interfaces, computerName);
    const serverReused = await reusableServer(directory, authority, names, now);
    let serverKeyPem;
    let serverPem;
    if (!serverReused) {
      const keys = await generateKeys(2048);
      const certificate = await X509CertificateGenerator.create({ serialNumber: serialNumber(),
        subject: 'CN=Codex Local Web', issuer: new ParsedCertificate(authority.raw).subject,
        notBefore: new Date(Math.max(now - day, Date.parse(authority.validFrom))),
        notAfter: new Date(Math.min(now + 365 * day, Date.parse(authority.validTo) - day)),
        signingAlgorithm: algorithm, publicKey: keys.publicKey, signingKey, extensions: [
          new BasicConstraintsExtension(false, undefined, true),
          new KeyUsagesExtension(KeyUsageFlags.digitalSignature | KeyUsageFlags.keyEncipherment, true),
          new ExtendedKeyUsageExtension(['1.3.6.1.5.5.7.3.1']),
          new SubjectAlternativeNameExtension(names),
          await SubjectKeyIdentifierExtension.create(keys.publicKey, false, webcrypto),
        ] }, webcrypto);
      serverKeyPem = await privatePem(keys.privateKey);
      serverPem = certificate.toString('pem') + '\n';
    }
    const protectKey = await protectDirectory(directory);
    for (const name of ['root-ca-key.pem', 'server-key.pem']) {
      const file = path.join(directory, name);
      if (await existingFile(file)) await protectKey(file);
    }
    async function write(name, contents, privateKey = false) {
      const destination = path.join(directory, name);
      await existingFile(destination);
      const temporary = path.join(directory, `.${name}.${randomUUID()}.tmp`);
      try {
        await fs.writeFile(temporary, contents, { flag: 'wx', mode: privateKey ? 0o600 : 0o644 });
        if (privateKey) await protectKey(temporary);
        await fs.rename(temporary, destination);
      } finally { await fs.rm(temporary, { force: true }); }
    }
    if (!caExists) {
      await write('root-ca-key.pem', caKeyPem, true);
      await write('root-ca.cer', authority.raw);
    }
    await write('root-ca.pem', authority.toString() + '\n');
    if (!serverReused) {
      await write('server-key.pem', serverKeyPem, true);
      await write('server-cert.pem', serverPem);
    }
    await write('settings.json', JSON.stringify({ httpsPort: port, keyFile: 'server-key.pem',
      certFile: 'server-cert.pem', caFile: 'root-ca.cer' }) + '\n');
    return { httpsPort: port, certificateDirectory: directory, caCertificate: caCertificatePath,
      caSHA256: createHash('sha256').update(authority.raw).digest('hex').toUpperCase(),
      caReused: caExists, serverReused, addresses, phoneTrustRequired: true };
  } finally {
    await lock.close();
    await fs.rm(lockPath, { force: true });
  }
}
