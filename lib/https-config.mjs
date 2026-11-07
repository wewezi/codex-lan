import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash, createPrivateKey, X509Certificate } from 'node:crypto';
import { createSecureContext } from 'node:tls';

const expectedFiles = Object.freeze({ keyFile: 'server-key.pem', certFile: 'server-cert.pem', caFile: 'root-ca.cer' });
const inside = (root, file) => {
  const relative = path.relative(root, file);
  return relative === '' || (relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative));
};

function invalid(message, cause) {
  const error = new Error(`本地 HTTPS 配置无效：${message}`, { cause });
  error.code = 'https_configuration_invalid';
  return error;
}

// No TLS configuration means the existing HTTP service remains available.
// Paths are fixed files inside this runtime, never paths supplied by JSON.
export async function readHttpsConfiguration(runtimeDirectory) {
  const directory = path.join(path.resolve(runtimeDirectory), 'tls');
  let source;
  try { source = await fs.readFile(path.join(directory, 'settings.json'), 'utf8'); }
  catch (error) {
    if (error.code === 'ENOENT') return null;
    throw invalid('无法读取设置。', error);
  }
  try {
    const settings = JSON.parse(source.replace(/^\uFEFF/, ''));
    if (!settings || typeof settings !== 'object' || Array.isArray(settings)) throw invalid('设置必须为对象。');
    if (!Number.isInteger(settings.httpsPort) || settings.httpsPort < 1 || settings.httpsPort > 65535) throw invalid('HTTPS 端口必须为 1 到 65535 的整数。');
    for (const [name, expected] of Object.entries(expectedFiles)) {
      if (settings[name] !== expected) throw invalid(`${name} 必须为 ${expected}。`);
    }
    const runtimeRoot = await fs.realpath(runtimeDirectory);
    const tlsRoot = await fs.realpath(directory);
    if (!inside(runtimeRoot, tlsRoot)) throw invalid('证书目录不能位于运行目录之外。');
    const files = await Promise.all(Object.values(expectedFiles).map(async name => {
      const resolved = await fs.realpath(path.join(directory, name));
      if (!inside(tlsRoot, resolved) || !(await fs.stat(resolved)).isFile()) throw invalid('证书文件不能指向证书目录之外。');
      return fs.readFile(resolved);
    }));
    const [key, cert, caCertificate] = files;
    const server = new X509Certificate(cert);
    const authority = new X509Certificate(caCertificate);
    const privateKey = createPrivateKey(key);
    if (!server.checkPrivateKey(privateKey)) throw invalid('服务证书与私钥不匹配。');
    const now = Date.now();
    for (const item of [server, authority]) {
      if (Date.parse(item.validFrom) > now || Date.parse(item.validTo) <= now) throw invalid('证书尚未生效或已过期，请重新准备证书。');
    }
    if (!authority.ca || !server.checkIssued(authority) || !server.verify(authority.publicKey)) throw invalid('服务证书不是由本项目的 CA 签发。');
    if (!server.checkHost('localhost') || !server.checkIP('127.0.0.1')) throw invalid('服务证书缺少本机访问地址。');
    createSecureContext({ key, cert, minVersion: 'TLSv1.2' });
    return { port: settings.httpsPort, key, cert, caCertificate,
      caFingerprint: createHash('sha256').update(authority.raw).digest('hex').toUpperCase().match(/.{2}/g).join(':') };
  } catch (error) {
    if (error.code === 'https_configuration_invalid') throw error;
    throw invalid('设置或证书无法解析。', error);
  }
}
