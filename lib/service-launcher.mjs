import fs from 'node:fs/promises';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { appDirectory } from './cli-config.mjs';

const originFor = port => `http://127.0.0.1:${port}`;

export function requestLocal(port, route = '/health', method = 'GET', timeoutMs = 2000) {
  return new Promise((resolve, reject) => {
    const request = http.request(originFor(port) + route, { method,
      headers: { Origin: originFor(port), Connection: 'close' } }, response => {
      let length = 0;
      const chunks = [];
      response.on('data', chunk => {
        length += chunk.length;
        if (length > 128 * 1024) { response.destroy(new Error('本地服务响应过大。')); return; }
        chunks.push(chunk);
      });
      response.on('error', reject);
      response.on('end', () => {
        try { resolve({ status: response.statusCode, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) }); }
        catch { reject(new Error(`端口 ${port} 上的服务不是有效的 Codex 网页服务。`)); }
      });
    });
    request.setTimeout(timeoutMs, () => request.destroy(new Error(`访问本地端口 ${port} 超时。`)));
    request.on('error', reject);
    request.end();
  });
}

export async function serviceStatus(port) {
  let response;
  try { response = await requestLocal(port); }
  catch (error) { if (error.code === 'ECONNREFUSED') return null; throw error; }
  if (![200, 503].includes(response.status) || response.body?.service !== 'codex-webview-local') {
    throw new Error(`端口 ${port} 不属于 Codex 网页服务。`);
  }
  return response.body;
}

export function printService(health, port, log = console.log) {
  log(health.ready ? 'Codex 网页已运行。' : `Codex 网页服务已运行，后端状态：${health.backend?.state || 'starting'}。`);
  if (health.keepAwake?.supported) {
    log(health.keepAwake.active ? '防休眠已启用，电脑锁屏或熄屏后仍可通过手机使用。'
      : `防休眠未生效：${health.keepAwake.error || '正在启动'}。`);
  }
  log(`电脑地址：${originFor(port)}`);
  for (const url of health.lanUrls ?? []) log(`手机地址（同一局域网）：${url}`);
  for (const url of health.httpsLanUrls ?? []) log(`手机 HTTPS 地址：${url}`);
  if (health.extensionUpdateAvailable) log(`检测到插件更新 ${health.extensionUpdateAvailable}，当前使用 ${health.extensionVersion}。`);
}

export async function launchService(options, { entrypoint = path.join(appDirectory, 'server.mjs'),
  env = process.env, timeoutMs = 45000, pollMs = 200, log = console.log } = {}) {
  const existing = await serviceStatus(options.port);
  if (existing) { printService(existing, options.port, log); return { existing: true, health: existing }; }
  await fs.mkdir(options.runtimeDirectory, { recursive: true });
  const output = await fs.open(path.join(options.runtimeDirectory, 'server.log'), 'a', 0o600);
  let errors;
  let child;
  let startupComplete = false;
  try {
    errors = await fs.open(path.join(options.runtimeDirectory, 'server.error.log'), 'a', 0o600);
    const args = [entrypoint, '--port', String(options.port), '--runtime-dir', options.runtimeDirectory,
      '--workspace-root', options.workspaceRoot,
      ...(options.projectDirectory ? ['--project', options.projectDirectory] : [])];
    child = spawn(process.execPath, args, { cwd: appDirectory, env, detached: true,
      windowsHide: true, stdio: ['ignore', output.fd, errors.fd, 'ipc'] });
    child.on('message', message => {
      if (message?.type === 'codex-web-started' && message.pid === child.pid) startupComplete = true;
    });
    await new Promise((resolve, reject) => { child.once('spawn', resolve); child.once('error', reject); });
    child.unref();
    child.channel?.unref();
  } finally { await output.close(); await errors?.close(); }
  const deadline = Date.now() + timeoutMs;
  try {
    while (Date.now() < deadline) {
      if (child.exitCode !== null || child.signalCode !== null) {
        throw new Error(`Codex 网页启动失败。查看日志：${path.join(options.runtimeDirectory, 'server.error.log')}`);
      }
      // HTTP can answer before HTTPS binding and state persistence have finished.
      // Only this child's completion signal confirms a successful service start.
      if (startupComplete) {
        const health = await serviceStatus(options.port);
        if (health) { printService(health, options.port, log); return { existing: false, pid: child.pid, health }; }
      }
      await delay(pollMs);
    }
    log(`Codex 仍在后台初始化（PID ${child.pid}）。运行 pnpm status --port ${options.port} 查看状态。`);
    log(`日志目录：${options.runtimeDirectory}`);
    return { existing: false, pid: child.pid, starting: true };
  } finally { if (child.connected) child.disconnect(); }
}

export async function stopService(port, { timeoutMs = 10000, pollMs = 200, log = console.log } = {}) {
  const health = await serviceStatus(port);
  if (!health) { log(`Codex 网页已停止：${originFor(port)}`); return; }
  const response = await requestLocal(port, '/api/shutdown', 'POST', 5000);
  if (response.status !== 202 || response.body?.stopping !== true) throw new Error('Codex 网页没有确认停止请求。');
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      if (!await serviceStatus(port)) { log(`Codex 网页已停止：${originFor(port)}`); return; }
    } catch (error) {
      if (!['ECONNRESET', 'EPIPE'].includes(error.code)) throw error;
    }
    await delay(pollMs);
  }
  throw new Error('停止请求已接受，但服务尚未关闭。请查看日志。');
}
