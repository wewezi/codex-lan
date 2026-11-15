import { networkInterfaces, hostname } from 'node:os';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs/promises';

export const isLoopback = address => ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(address);

export function isPrivateAddress(address) {
  const value = String(address || '').replace(/^::ffff:/i, '');
  const octets = value.split('.').map(Number);
  if (octets.length !== 4 || octets.some(part => !Number.isInteger(part) || part < 0 || part > 255)) return false;
  return octets[0] === 10 || (octets[0] === 172 && octets[1] >= 16 && octets[1] <= 31)
    || (octets[0] === 192 && octets[1] === 168);
}

export async function readAccessKey(directory) {
  await fs.mkdir(directory, { recursive: true });
  const file = `${directory}/access-key`;
  try {
    const existing = (await fs.readFile(file, 'utf8')).trim();
    if (/^[A-Za-z0-9_-]{32,}$/.test(existing)) return existing;
    throw new Error('本地访问码文件格式有误，请检查 .runtime/access-key。');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  const key = randomBytes(24).toString('base64url');
  try { await fs.writeFile(file, key + '\n', { flag: 'wx', mode: 0o600 }); }
  catch (error) {
    if (error.code !== 'EEXIST') throw error;
    return readAccessKey(directory);
  }
  return key;
}

export class LanAccess {
  constructor({ port, key, protocol = 'http:', interfaces, getInterfaces = networkInterfaces, computerName = hostname() }) {
    if (!['http:', 'https:'].includes(protocol)) throw new TypeError('局域网地址只支持 HTTP 或 HTTPS。');
    this.port = port;
    this.key = key;
    this.protocol = protocol;
    this.cookieName = `${protocol === 'https:' ? '__Host-' : ''}codex_lan_access_${port}`;
    // Re-read the active network for links and Host checks after Wi-Fi changes.
    this.getInterfaces = interfaces === undefined ? getInterfaces : () => interfaces;
    this.computerName = computerName.toLowerCase();
  }
  get addresses() {
    return [...new Set(Object.values(this.getInterfaces()).flat().filter(info =>
      info && !info.internal && (info.family === 'IPv4' || info.family === 4) && isPrivateAddress(info.address)
    ).map(info => info.address))];
  }
  get hostnames() { return new Set(['127.0.0.1', 'localhost', this.computerName, ...this.addresses]); }
  get lanUrls() { return this.addresses.map(address => `${this.protocol}//${address}:${this.port}/?key=${encodeURIComponent(this.key)}`); }
  acceptsHost(request) {
    try {
      const url = new URL(`${this.protocol}//${request.headers.host}`);
      return !url.username && !url.password && url.pathname === '/' && !url.search && !url.hash
        && Number(url.port || (this.protocol === 'https:' ? 443 : 80)) === this.port && this.hostnames.has(url.hostname.toLowerCase());
    } catch { return false; }
  }
  acceptsPeer(request) { return isLoopback(request.socket.remoteAddress) || isPrivateAddress(request.socket.remoteAddress); }
  acceptsOrigin(request, required = false) {
    const origin = request.headers.origin;
    if (!origin) return !required;
    if (!this.acceptsHost(request)) return false;
    try {
      const url = new URL(origin);
      return origin === url.origin && url.origin === new URL(`${this.protocol}//${request.headers.host}`).origin;
    } catch { return false; }
  }
  matchesKey(candidate) {
    if (typeof candidate !== 'string') return false;
    const supplied = Buffer.from(candidate);
    const expected = Buffer.from(this.key);
    return supplied.length === expected.length && timingSafeEqual(supplied, expected);
  }
  hasSession(request) {
    if (isLoopback(request.socket.remoteAddress)) return true;
    const cookies = String(request.headers.cookie || '').split(';');
    return cookies.some(cookie => {
      const index = cookie.indexOf('=');
      return index > 0 && cookie.slice(0, index).trim() === this.cookieName && this.matchesKey(cookie.slice(index + 1).trim());
    });
  }
  sessionCookie() { return `${this.cookieName}=${this.key}; Path=/; HttpOnly; SameSite=Strict; Max-Age=2592000${this.protocol === 'https:' ? '; Secure' : ''}`; }
}

export const pairingPage = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>连接 Codex</title><style>html{color-scheme:dark;background:#1f1f1f;color:#ddd;font:16px system-ui}body{max-width:360px;margin:12vh auto;padding:24px}h1{font-size:24px}p{color:#aaa;line-height:1.6}input,button{box-sizing:border-box;width:100%;padding:12px;border-radius:8px;margin:8px 0;font:inherit}input{border:1px solid #555;background:#292929;color:#fff}button{border:0;background:#0078d4;color:white;cursor:pointer}</style></head><body><h1>连接电脑上的 Codex</h1><p>打开电脑启动时显示的手机链接，或输入访问码。连接后，此浏览器会记住访问权限。</p><form action="/" method="get"><input type="password" name="key" aria-label="访问码" placeholder="访问码" autocomplete="off" required><button>连接</button></form></body></html>`;
