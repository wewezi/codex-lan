import { spawn as spawnProcess } from 'node:child_process';

const readyLine = 'codex-keep-awake-ready';
const powershellScript = `
$ErrorActionPreference = 'Stop'
try {
  Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class CodexKeepAwake {
  [DllImport("kernel32.dll", SetLastError = true)]
  public static extern UInt32 SetThreadExecutionState(UInt32 flags);
}
'@
  if ([CodexKeepAwake]::SetThreadExecutionState([uint32]2147483649) -eq 0) {
    throw 'SetThreadExecutionState failed.'
  }
  [Console]::Out.WriteLine('${readyLine}')
  [Console]::Out.Flush()
  $null = [Console]::In.ReadLine()
} finally {
  if ('CodexKeepAwake' -as [type]) {
    [void][CodexKeepAwake]::SetThreadExecutionState([uint32]2147483648)
  }
}
`;

// The native request belongs to the helper's thread. EOF on the pipe releases
// it even if the Node server exits without running its shutdown handlers.
export function createKeepAwake({ platform = process.platform, spawn = spawnProcess,
  logger = console, startupTimeoutMs = 10_000, shutdownTimeoutMs = 2_000 } = {}) {
  const supported = platform === 'win32';
  let child;
  let active = false;
  let error;
  let stopping = false;
  let exited = false;
  let startPromise;
  let closePromise;
  let startupTimer;
  let shutdownTimer;
  let settleStart = () => {};
  let settleClose = () => {};

  function fail(message) {
    active = false;
    if (stopping || error) return;
    error = String(message).slice(-2048);
    logger.error?.('电脑防休眠未启用：', error);
  }

  function kill() {
    try { child?.kill(); } catch {}
  }

  function start() {
    if (startPromise) return startPromise;
    if (!supported || stopping) return startPromise = Promise.resolve();
    startPromise = new Promise(resolve => {
      settleStart = () => {
        clearTimeout(startupTimer);
        settleStart = () => {};
        resolve();
      };
      let output = '';
      let stderr = '';
      try {
        child = spawn('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive',
          '-EncodedCommand', Buffer.from(powershellScript, 'utf16le').toString('base64')],
        { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
      } catch (cause) {
        fail(cause.message);
        settleStart();
        return;
      }
      child.stdout.on('data', bytes => {
        if (stopping || exited || error || active) return;
        output = (output + bytes.toString()).slice(-4096);
        if (output.split(/\r?\n/).includes(readyLine)) {
          active = true;
          settleStart();
        }
      });
      child.stderr.on('data', bytes => { stderr = (stderr + bytes.toString()).slice(-4096); });
      const onError = cause => {
        fail(cause.message);
        settleStart();
        kill();
      };
      child.on('error', onError);
      child.stdout.on('error', onError);
      child.stderr.on('error', onError);
      // Ending stdin can race an already exiting helper; EPIPE is harmless.
      child.stdin.on('error', () => {});
      const onExit = (code, signal) => {
        exited = true;
        active = false;
        if (!stopping) fail(stderr.trim() || `防休眠进程已退出（${signal ?? code ?? 'unknown'}）。`);
        settleStart();
        clearTimeout(shutdownTimer);
        settleClose();
      };
      child.once('exit', onExit);
      // A spawn failure emits close without exit.
      child.once('close', onExit);
      startupTimer = setTimeout(() => {
        fail('启动防休眠进程超时。');
        settleStart();
        kill();
      }, startupTimeoutMs);
    });
    return startPromise;
  }

  function close() {
    if (closePromise) return closePromise;
    stopping = true;
    active = false;
    settleStart();
    closePromise = new Promise(resolve => {
      settleClose = () => {
        clearTimeout(shutdownTimer);
        settleClose = () => {};
        resolve();
      };
      if (!child || exited) { settleClose(); return; }
      shutdownTimer = setTimeout(() => { kill(); settleClose(); }, shutdownTimeoutMs);
      try { child.stdin.end(); } catch { kill(); }
    });
    return closePromise;
  }

  return { start, close,
    snapshot: () => ({ supported, active, ...(error ? { error } : {}) }),
  };
}
