import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { auditInstalledExtensions } from '../lib/extension-audit.mjs';

const roots = [];
let output = fileURLToPath(new URL('../output/compatibility/installed-extensions.json', import.meta.url));
for (let index = 2; index < process.argv.length; index++) {
  const option = process.argv[index];
  if (!['--root', '--output'].includes(option) || !process.argv[index + 1]) {
    throw new Error('用法：node scripts/check-extension-compat.mjs [--root 插件目录] [--output 报告路径]');
  }
  const value = path.resolve(process.argv[++index]);
  if (option === '--root') roots.push(value);
  else output = value;
}
const report = await auditInstalledExtensions(roots.length ? { roots } : {});
await fs.mkdir(path.dirname(output), { recursive: true });
await fs.writeFile(output, JSON.stringify(report, null, 2) + '\n');
console.log(JSON.stringify({ usable: report.usable, selectedVersion: report.selected?.version ?? null,
  checkedVersions: report.installations.map(({ version, compatible }) => ({ version, compatible })),
  rejectedVersions: report.rejectedVersions, report: output }));
process.exitCode = report.usable ? 0 : 1;
