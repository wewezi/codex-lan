import { EventEmitter } from 'node:events';
import { spawn } from 'node:child_process';
import { readdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { selectCompatibleExtension } from './extension-compat.mjs';
import { appServerFeatureArgs, extensionPlatformDirectory, extensionRoots } from './platform-config.mjs';

export async function listInstalledExtensions(options = {}) {
  const platform = options.platform ?? process.platform;
  const roots = options.roots ?? extensionRoots(options);
  const candidates = [];

  for (const root of roots) {
    let entries;
    try {
      entries = await readdir(root, { withFileTypes: true });
    } catch (error) {
      if (error.code === 'ENOENT') continue;
      throw error;
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || !entry.name.startsWith('openai.chatgpt-')) continue;
      const directory = path.join(root, entry.name);
      const webviewDirectory = path.join(directory, 'webview');
      const platformDirectory = extensionPlatformDirectory(platform, options.arch ?? process.arch);
      const executable = path.join(directory, 'bin', platformDirectory, platform === 'win32' ? 'codex.exe' : 'codex');
      try {
        const [manifest, executableStat, webviewStat] = await Promise.all([
          readFile(path.join(directory, 'package.json'), 'utf8').then(JSON.parse),
          stat(executable),
          stat(path.join(webviewDirectory, 'index.html')),
        ]);
        if (executableStat.isFile() && webviewStat.isFile()) {
          candidates.push({ directory, webviewDirectory, executable, version: manifest.version, modified: executableStat.mtimeMs });
        }
      } catch (error) {
        if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error;
        if (options.includeIncomplete) {
          candidates.push({ directory, webviewDirectory, executable,
            version: entry.name.slice('openai.chatgpt-'.length), modified: 0,
            discoveryError: error.code === 'ENOENT' ? '插件安装缺少必需文件。' : '插件清单不是有效的 JSON。' });
        }
      }
    }
  }

  return candidates;
}

export async function discoverExtension(options = {}) {
  return selectCompatibleExtension(await listInstalledExtensions(options), options);
}

export class CodexBackend extends EventEmitter {
  constructor({ executable, cwd, env = process.env, platform = process.platform }) {
    super();
    this.executable = executable;
    this.cwd = cwd;
    this.env = env;
    this.platform = platform;
    this.child = null;
    this.initializeResult = null;
    this.pending = new Map();
    this.nextId = 1;
    this.startPromise = null;
    this.closePromise = null;
    this.closing = false;
    this.closed = false;
  }

  start() {
    if (this.startPromise) return this.startPromise;
    if (this.closing || this.closed) return Promise.reject(new Error('Codex 后端已关闭。'));
    this.startPromise = this.startProcess();
    return this.startPromise;
  }

  async startProcess() {
    // Match the installed IDE host's native feature overrides. These are
    // process-local settings; the user's provider and permission policy still
    // come from the shared Codex configuration layers.
    const child = spawn(this.executable, [
      ...appServerFeatureArgs(this.platform),
      'app-server', '--listen', 'stdio://',
    ], {
      cwd: this.cwd,
      // The installed IDE host sets this independently of initialize.clientInfo.
      // Keep its native originator so provider routing matches desktop launches.
      env: { ...this.env, CODEX_INTERNAL_ORIGINATOR_OVERRIDE: 'codex_vscode' },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    this.child = child;
    this.processExitPromise = new Promise((resolve) => {
      child.once('close', (code, signal) => {
        this.closed = true;
        this.rejectPending(new Error(this.closing
          ? 'Codex 后端已关闭。'
          : `Codex 后端进程已退出（${signal || (code ?? 'unknown')}）。`));
        this.emit('closed', { code, signal });
        resolve();
      });
    });
    child.on('error', (error) => {
      this.rejectPending(error);
      this.emit('backendError', error);
    });
    child.stdin.on('error', (error) => {
      this.rejectPending(error);
      if (!this.closing) this.emit('backendError', error);
    });
    // Drain diagnostics without logging parameters, account data, or credentials.
    child.stderr.on('data', () => {});
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
    lines.on('line', (line) => this.handleLine(line));
    lines.on('error', (error) => this.emit('backendError', error));
    await new Promise((resolve, reject) => {
      child.once('spawn', resolve);
      child.once('error', reject);
    });

    this.initializeResult = await this.sendRequest('initialize', {
      clientInfo: { name: 'codex_webview_local', title: 'Codex LAN', version: '0.1.0' },
      capabilities: { experimentalApi: true },
    });
    this.writeMessage({ method: 'initialized' });
    return this.initializeResult;
  }

  handleLine(line) {
    if (!line.trim()) return;
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      this.emit('backendError', new Error('Codex 后端返回了无效的 JSON 消息。'));
      return;
    }
    if (!message || typeof message !== 'object' || Array.isArray(message)) {
      this.emit('backendError', new Error('Codex 后端返回了无效的消息类型。'));
      return;
    }
    if (message.method) {
      this.emit(Object.hasOwn(message, 'id') ? 'request' : 'notification', message);
      return;
    }
    const pending = this.pending.get(message.id);
    if (!pending) return;
    this.pending.delete(message.id);
    clearTimeout(pending.timer);
    if (message.error) {
      const error = new Error(message.error.message || 'Codex 请求失败。');
      error.code = message.error.code;
      error.data = message.error.data;
      pending.reject(error);
    } else {
      pending.resolve(message.result);
    }
  }

  async request(method, params = {}) {
    await this.start();
    return this.sendRequest(method, params);
  }

  sendRequest(method, params) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Codex 请求超时：${method}`));
      }, 120_000);
      timer.unref?.();
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.writeMessage({ id, method, params }, (error) => {
          if (!error) return;
          const pending = this.pending.get(id);
          if (!pending) return;
          this.pending.delete(id);
          clearTimeout(pending.timer);
          pending.reject(error);
        });
      } catch (error) {
        this.pending.delete(id);
        clearTimeout(timer);
        reject(error);
      }
    });
  }

  respond(id, result, error) {
    const response = error
      ? { id, error: { code: error.code ?? -32603, message: error.message || String(error), ...(error.data === undefined ? {} : { data: error.data }) } }
      : { id, result };
    this.writeMessage(response);
  }

  writeMessage(message, callback) {
    if (this.closing || this.closed || !this.child?.stdin.writable) {
      throw new Error('Codex 后端连接不可用。');
    }
    this.child.stdin.write(`${JSON.stringify(message)}\n`, callback);
  }

  rejectPending(error) {
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.pending.clear();
  }

  close() {
    if (this.closePromise) return this.closePromise;
    this.closing = true;
    this.closePromise = this.closeProcess();
    return this.closePromise;
  }

  async closeProcess() {
    this.rejectPending(new Error('Codex 后端已关闭。'));
    if (!this.child || this.closed) return;
    this.child.stdin.end();
    const timeout = setTimeout(() => {
      if (!this.closed) this.child.kill();
    }, 2_000);
    timeout.unref?.();
    await this.processExitPromise;
    clearTimeout(timeout);
  }
}
