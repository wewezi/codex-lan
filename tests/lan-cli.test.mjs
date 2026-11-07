import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { firewallInstructions, parseLanArguments } from '../scripts/lan.mjs';

const run = promisify(execFile);
const script = fileURLToPath(new URL('../scripts/lan.mjs', import.meta.url));

test('LAN options accept the port bounds and explicit ports override the environment', () => {
  assert.deepEqual(parseLanArguments([], {}), { help: false, port: 3210 });
  assert.deepEqual(parseLanArguments([], { CODEX_WEB_PORT: '' }), { help: false, port: 3210 });
  assert.deepEqual(parseLanArguments([], { CODEX_WEB_PORT: '3211' }), { help: false, port: 3211 });
  for (const port of ['1', '65535']) {
    assert.deepEqual(parseLanArguments(['--port', port], { CODEX_WEB_PORT: 'invalid' }), { help: false, port: Number(port) });
  }
});

test('LAN options reject invalid ports and malformed arguments before printing commands', () => {
  for (const port of ['0', '65536', '-1', '1.5', '1e3', '0x10', 'invalid', '']) {
    assert.throws(() => parseLanArguments(['--port', port], {}), /--port.*1.*65535/);
    if (port) assert.throws(() => parseLanArguments([], { CODEX_WEB_PORT: port }), /1.*65535/);
  }
  assert.throws(() => parseLanArguments(['--port'], {}), /必须提供端口号/);
  assert.throws(() => parseLanArguments(['--port', '--help'], {}), /必须提供端口号/);
  assert.throws(() => parseLanArguments(['--port', '3210', '--port', '3212'], {}), /只能指定一次/);
  assert.throws(() => parseLanArguments(['--apply'], {}), /未知参数/);
  assert.deepEqual(parseLanArguments(['--help'], { CODEX_WEB_PORT: 'invalid' }), { help: true });
});

test('Windows instructions scope the rule to the current executable, port and local subnet', () => {
  const output = firewallInstructions({ port: 3212, platform: 'win32', executable: 'C:\\Program Files\\nodejs\\node.exe' });
  assert.match(output, /netsh advfirewall firewall add rule/);
  assert.match(output, /program="C:\\Program Files\\nodejs\\node\.exe"/);
  assert.match(output, /protocol=TCP localport=3212 remoteip=LocalSubnet/);
  assert.match(output, /尚未检查或更改防火墙规则/);
  assert.doesNotMatch(output, /已放行/);
});

test('Linux instructions restrict both firewall examples to a subnet and explain placeholders', () => {
  const output = firewallInstructions({ port: 3211, platform: 'linux' });
  assert.match(output, /执行前替换.*实际局域网子网/);
  assert.match(output, /ufw allow proto tcp from 192\.168\.1\.0\/24 to any port 3211/);
  assert.match(output, /source address="192\.168\.1\.0\/24" port port="3211" protocol="tcp"/);
  assert.match(output, /--get-active-zones/);
  assert.doesNotMatch(output, /--add-port/);
  assert.match(firewallInstructions({ port: 3210, platform: 'darwin', executable: '/opt/node/bin/node' }), /\/opt\/node\/bin\/node/);
});

test('LAN CLI displays help and exits unsuccessfully for an invalid environment', async () => {
  const env = { ...process.env, CODEX_WEB_PORT: 'invalid' };
  const help = await run(process.execPath, [script, '--help'], { env, windowsHide: true });
  assert.match(help.stdout, /pnpm lan/);
  assert.equal(help.stderr, '');
  await assert.rejects(run(process.execPath, [script], { env, windowsHide: true }), error => {
    assert.equal(error.code, 1);
    assert.equal(error.stdout, '');
    assert.match(error.stderr, /CODEX_WEB_PORT.*1.*65535/);
    return true;
  });
  const explicit = await run(process.execPath, [script, '--port', '3212'], { env, windowsHide: true });
  assert.match(explicit.stdout, /TCP 3212/);
  assert.match(explicit.stdout, /尚未检查或更改防火墙规则/);
});
