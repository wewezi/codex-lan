import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const usage = `用法：pnpm lan [--port 端口]

显示当前平台的局域网访问与防火墙配置说明，不修改防火墙。

  --port <端口>  TCP 端口，范围 1–65535；默认 CODEX_WEB_PORT 或 3210
  --help, -h     显示此帮助

HTTPS 使用单独的端口，例如：pnpm lan --port 3212`;

export function parseLanArguments(args, env = process.env) {
  let selectedPort;
  let help = false;
  for (let index = 0; index < args.length; index++) {
    const option = args[index];
    if (option === '--help' || option === '-h') {
      help = true;
    } else if (option === '--port') {
      if (selectedPort !== undefined) throw new Error('--port 只能指定一次。');
      const value = args[++index];
      if (value === undefined || value.startsWith('--')) throw new Error('--port 后必须提供端口号。');
      selectedPort = value;
    } else {
      throw new Error(`未知参数：${option}。运行 pnpm lan --help 查看用法。`);
    }
  }
  if (help) return { help: true };
  const source = selectedPort !== undefined ? '--port' : env.CODEX_WEB_PORT ? 'CODEX_WEB_PORT' : '默认端口';
  const value = selectedPort ?? (env.CODEX_WEB_PORT || '3210');
  const port = Number(value);
  if (!/^\d+$/.test(value) || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`${source} 必须是 1 到 65535 之间的整数端口号。`);
  }
  return { help: false, port };
}

export function firewallInstructions({ port, platform = process.platform, executable = process.execPath }) {
  const lines = [
    `局域网访问配置：TCP ${port}`,
    '手机和电脑需要连接同一局域网；启动服务后，使用启动输出中的完整手机配对地址。',
    '以下仅为配置说明，尚未检查或更改防火墙规则；是否可连接仍需实际验证。',
    '',
  ];
  if (platform === 'win32') {
    lines.push(
      'Windows：如需新增放行规则，在管理员命令提示符中运行：',
      `netsh advfirewall firewall add rule name="CodexWebviewLocal-LAN-TCP-${port}" dir=in action=allow enable=yes profile=any program="${executable}" protocol=TCP localport=${port} remoteip=LocalSubnet`,
      '',
      '该规则仅允许当前 Node.js 程序在指定 TCP 端口接收同一子网的连接。',
      'Node.js 安装路径改变后需要更新规则；重复执行会添加同名规则，请先查看已有规则：',
      `netsh advfirewall firewall show rule name="CodexWebviewLocal-LAN-TCP-${port}" verbose`,
    );
  } else if (platform === 'linux') {
    lines.push(
      'Linux：按实际使用的防火墙选择下面一种方式。',
      '示例子网为 192.168.1.0/24；执行前替换成手机所在的实际局域网子网。',
      'UFW：',
      `sudo ufw allow proto tcp from 192.168.1.0/24 to any port ${port}`,
      '',
      'firewalld：先查看活动区域，将下面 public 替换成局域网网卡所在区域。',
      'sudo firewall-cmd --get-active-zones',
      `sudo firewall-cmd --zone=public --permanent --add-rich-rule='rule family="ipv4" source address="192.168.1.0/24" port port="${port}" protocol="tcp" accept'`,
      'sudo firewall-cmd --reload',
      '',
      '如使用其他防火墙，请只允许实际局域网子网访问此 TCP 端口。',
    );
  } else if (platform === 'darwin') {
    lines.push(
      'macOS：打开“系统设置 → 网络 → 防火墙 → 选项”，允许 Node.js 接收传入连接。',
      `当前 Node.js 路径：${executable}`,
      'macOS 应用防火墙按程序授权；需要限制到子网和端口时，请在所用网络防火墙中配置相应规则。',
    );
  } else {
    lines.push(`当前平台：${platform}。请在所用防火墙中允许实际局域网子网访问 TCP ${port}。`);
  }
  return lines.join('\n');
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const options = parseLanArguments(process.argv.slice(2));
    console.log(options.help ? usage : firewallInstructions(options));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
