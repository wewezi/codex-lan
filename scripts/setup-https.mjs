import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setupHttps } from '../lib/certificate-setup.mjs';

const help = `准备手机访问 Codex 的 HTTPS 证书（保留已有 CA 与手机信任）。

用法：node scripts/setup-https.mjs [--port 3212] [--runtime-dir <目录>]
  --port          HTTPS 端口，默认 3212
  --runtime-dir   运行目录，默认项目的 .runtime
  --help          显示说明

完成后重启网页服务。手机需安装并信任输出的公开 CA 证书。
此命令不会更改系统证书信任或防火墙。`;

async function main() {
  const args = process.argv.slice(2);
  if (args.includes('--help') || args.includes('-h')) { console.log(help); return; }
  let port = 3212;
  let runtimeDirectory = process.env.CODEX_WEB_RUNTIME_DIR || fileURLToPath(new URL('../.runtime/', import.meta.url));
  for (let index = 0; index < args.length; index++) {
    const flag = args[index];
    if (flag === '--') continue;
    if (!['--port', '--runtime-dir'].includes(flag)) throw new Error(`未知参数：${flag}`);
    const value = args[++index];
    if (!value || value.startsWith('--')) throw new Error(`${flag} 缺少参数。`);
    if (flag === '--port') {
      if (!/^\d+$/.test(value)) throw new Error('HTTPS 端口必须为 1 到 65535 的整数。');
      port = Number(value);
    } else runtimeDirectory = path.resolve(value);
  }
  console.log(JSON.stringify(await setupHttps({ runtimeDirectory, port }), null, 2));
}

main().catch(error => { console.error(`HTTPS 证书准备失败：${error.message}`); process.exitCode = 1; });
