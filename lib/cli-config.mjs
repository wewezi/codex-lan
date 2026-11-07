import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';

export const appDirectory = fileURLToPath(new URL('../', import.meta.url));

export function parseArguments(args, { start = false } = {}) {
  const result = {};
  const values = { '--port': 'port', '--runtime-dir': 'runtimeDirectory',
    ...(start ? { '--workspace-root': 'workspaceRoot', '--project': 'projectDirectory' } : {}) };
  for (let index = 0; index < args.length; index++) {
    const flag = args[index];
    if (flag === '--') continue;
    if (flag === '--help' || flag === '-h') { result.help = true; continue; }
    if (start && flag === '--foreground') { result.foreground = true; continue; }
    const key = values[flag];
    if (!key) throw new Error(`未知参数：${flag}。使用 --help 查看用法。`);
    if (result[key] !== undefined) throw new Error(`${flag} 只能指定一次。`);
    const value = args[++index];
    if (!value || value.startsWith('--')) throw new Error(`${flag} 缺少参数。`);
    result[key] = value;
  }
  return result;
}

async function readObject(file) {
  try {
    const value = JSON.parse(await fs.readFile(file, 'utf8'));
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('必须为 JSON 对象');
    return value;
  } catch (error) {
    if (error.code === 'ENOENT') return {};
    throw new Error(`无法读取启动配置 ${file}：${error.message}`);
  }
}

export async function resolveLaunchOptions(input = {}, { env = process.env, cwd = process.cwd() } = {}) {
  const runtimeDirectory = path.resolve(input.runtimeDirectory || env.CODEX_WEB_RUNTIME_DIR || path.join(appDirectory, '.runtime'));
  const saved = await readObject(path.join(runtimeDirectory, 'launch.json'));
  const portValue = input.port ?? env.CODEX_WEB_PORT ?? saved.port ?? 3210;
  const port = Number(portValue);
  if (!/^\d+$/.test(String(portValue)) || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('端口必须是 1 到 65535 的整数。');
  }
  let workspaceRoot = input.workspaceRoot || env.CODEX_WEB_WORKSPACE_ROOT || saved.workspaceRoot;
  // Older installations stored only the selected project. Preserve that project
  // without silently granting access to a larger parent directory.
  if (!workspaceRoot) {
    let legacy;
    try { legacy = await readObject(path.join(runtimeDirectory, 'workspace.json')); } catch { legacy = {}; }
    if (typeof legacy.directory === 'string' && path.isAbsolute(legacy.directory)) workspaceRoot = legacy.directory;
  }
  const projectDirectory = input.projectDirectory || env.CODEX_WEB_PROJECT;
  return { ...input, port, runtimeDirectory, workspaceRoot: path.resolve(workspaceRoot || cwd),
    ...(projectDirectory ? { projectDirectory: path.resolve(projectDirectory) } : {}) };
}

export async function saveLaunchOptions({ runtimeDirectory, workspaceRoot, port }) {
  await fs.mkdir(runtimeDirectory, { recursive: true });
  const file = path.join(runtimeDirectory, 'launch.json');
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    await fs.writeFile(temporary, JSON.stringify({ workspaceRoot, port }) + '\n', { mode: 0o600 });
    await fs.rename(temporary, file);
  } finally { await fs.rm(temporary, { force: true }); }
}

export const startUsage = `用法：pnpm start [选项]
  --foreground          在当前终端运行（也可用 pnpm dev）
  --port <端口>         HTTP 端口，默认 3210
  --workspace-root <目录>  允许选择项目的根目录，首次默认当前目录
  --project <目录>      本次启动选择的项目，必须位于工作区根目录内
  --runtime-dir <目录>  独立运行目录，默认项目的 .runtime
  --help                显示说明

也可直接运行 node server.mjs [选项]。根目录与端口在成功启动后记住。
环境变量：CODEX_WEB_PORT、CODEX_WEB_WORKSPACE_ROOT、CODEX_WEB_PROJECT、CODEX_WEB_RUNTIME_DIR。`;

export const managementUsage = command => `用法：pnpm ${command} [--port <端口>] [--runtime-dir <目录>]
默认使用最近成功启动的端口；--port 优先于 CODEX_WEB_PORT。`;
