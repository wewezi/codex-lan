import { parseArguments, resolveLaunchOptions, managementUsage } from '../lib/cli-config.mjs';
import { stopService } from '../lib/service-launcher.mjs';

try {
  const input = parseArguments(process.argv.slice(2));
  if (input.help) console.log(managementUsage('stop'));
  else await stopService((await resolveLaunchOptions(input)).port);
} catch (error) { console.error(error.message); process.exitCode = 1; }
