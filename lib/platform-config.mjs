import path from 'node:path';
import { homedir } from 'node:os';

const pathsFor = platform => platform === 'win32' ? path.win32 : path.posix;

export function pathKey(value, platform = process.platform) {
  if (typeof value !== 'string' || !value) return '';
  const normalized = pathsFor(platform).resolve(value);
  return platform === 'win32' ? normalized.toLowerCase() : normalized;
}

export function isPathInside(root, candidate, platform = process.platform) {
  const paths = pathsFor(platform);
  const relative = paths.relative(pathKey(root, platform), pathKey(candidate, platform));
  return relative === '' || (relative !== '..' && !relative.startsWith('..' + paths.sep) && !paths.isAbsolute(relative));
}

export function appServerFeatureArgs(platform = process.platform) {
  return ['-c', 'features.code_mode_host=true',
    ...(platform === 'win32' ? ['-c', 'features.windows_sandbox_service=true'] : [])];
}

export function platformOsName(platform = process.platform) {
  return { win32: 'windows', darwin: 'macos' }[platform] ?? platform;
}

export function extensionPlatformDirectory(platform = process.platform, arch = process.arch) {
  const architecture = { x64: 'x86_64', arm64: 'aarch64' }[arch];
  if (!['win32', 'darwin', 'linux'].includes(platform) || !architecture) {
    throw new Error(`不支持当前 Codex 平台：${platform}/${arch}。`);
  }
  return `${platformOsName(platform)}-${architecture}`;
}

export function extensionRoots({ env = process.env, homeDirectory = homedir(), platform = process.platform } = {}) {
  const paths = pathsFor(platform);
  const userDirectory = platform === 'win32' ? env.USERPROFILE || homeDirectory : homeDirectory;
  const roots = [
    env.VSCODE_EXTENSIONS,
    env.VSCODE_PORTABLE && paths.join(env.VSCODE_PORTABLE, 'extensions'),
    env.VSCODE_AGENT_FOLDER && paths.join(env.VSCODE_AGENT_FOLDER, 'extensions'),
    ...['.vscode', '.vscode-insiders', '.vscode-server', '.vscode-server-insiders']
      .map(name => paths.join(userDirectory, name, 'extensions')),
  ].filter(Boolean);
  const seen = new Set();
  return roots.map(root => paths.resolve(root)).filter(root => {
    const key = pathKey(root, platform);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}
