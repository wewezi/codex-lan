import { createCodexWebService } from './lib/service.mjs';
import { readHttpsConfiguration } from './lib/https-config.mjs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { parseArguments, resolveLaunchOptions, saveLaunchOptions, startUsage } from './lib/cli-config.mjs';
import { createKeepAwake } from './lib/keep-awake.mjs';

export async function runServer(options) {
  const https = await readHttpsConfiguration(options.runtimeDirectory);
  const service = await createCodexWebService({ ...options, https, keepAwake: options.keepAwake ?? createKeepAwake() });
  const shutdown = () => service.close().catch(error => {
    console.error('Codex shutdown:', error.message);
    process.exitCode = 1;
  });
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
  try {
    const { origin, lanUrls, httpsLanUrls = [] } = await service.start();
    await saveLaunchOptions(options);
    console.log(`Codex webview: ${origin}`);
    for (const url of lanUrls) console.log(`Phone / LAN: ${url}`);
    for (const url of httpsLanUrls) console.log(`Phone / HTTPS: ${url}`);
    console.log(`Using installed extension ${service.extension.version}`);
    if (service.health().keepAwake?.active) console.log('已启用防休眠，电脑锁屏或熄屏后仍可通过手机使用。');
    if (service.extension.compatibility?.warning) console.warn(service.extension.compatibility.warning);
    if (process.connected) process.send({ type: 'codex-web-started', pid: process.pid }, () => {});
    return service;
  } catch (error) {
    process.off('SIGINT', shutdown);
    process.off('SIGTERM', shutdown);
    await shutdown();
    throw error;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const input = parseArguments(process.argv.slice(2), { start: true });
    if (input.help) console.log(startUsage);
    else await runServer(await resolveLaunchOptions(input));
  } catch (error) { console.error(error.message); process.exitCode = 1; }
}
