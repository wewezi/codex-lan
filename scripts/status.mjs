import { parseArguments, resolveLaunchOptions, managementUsage } from '../lib/cli-config.mjs';
import { printService, serviceStatus } from '../lib/service-launcher.mjs';

try {
  const input = parseArguments(process.argv.slice(2));
  if (input.help) console.log(managementUsage('status'));
  else {
    const { port } = await resolveLaunchOptions(input);
    const health = await serviceStatus(port);
    if (health) printService(health, port);
    else { console.log(`Codex 网页未运行：http://127.0.0.1:${port}`); process.exitCode = 1; }
  }
} catch (error) { console.error(error.message); process.exitCode = 1; }
