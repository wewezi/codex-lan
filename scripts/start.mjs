import { parseArguments, resolveLaunchOptions, startUsage } from '../lib/cli-config.mjs';
import { launchService, printService, serviceStatus } from '../lib/service-launcher.mjs';

try {
  const input = parseArguments(process.argv.slice(2), { start: true });
  if (input.help) console.log(startUsage);
  else {
    const options = await resolveLaunchOptions(input);
    if (options.foreground) {
      const existing = await serviceStatus(options.port);
      if (existing) printService(existing, options.port);
      else await (await import('../server.mjs')).runServer(options);
    } else await launchService(options);
  }
} catch (error) { console.error(error.message); process.exitCode = 1; }
