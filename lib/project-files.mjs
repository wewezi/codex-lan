import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const omittedDirectories = new Set([
  '.git', '.runtime', 'node_modules', '.next', '.nuxt', '.cache',
  'dist', 'build', 'coverage', 'vendor', 'target',
]);
const inside = (root, candidate) => {
  const relative = path.relative(root, candidate);
  return relative === '' || (relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative));
};
const relativePath = (root, candidate) => path.relative(root, candidate).split(path.sep).join('/');
const sortEntries = (first, second) => Number(second.type === 'directory') - Number(first.type === 'directory')
  || first.name.localeCompare(second.name, 'zh-CN', { numeric: true });

function readableError(error) {
  if (error.code === 'ENOENT' || error.code === 'ENOTDIR') {
    return Object.assign(new Error('文件或文件夹不存在，请刷新后重新选择。'), { code: 'ENOENT' });
  }
  if (error.code === 'EACCES' || error.code === 'EPERM') return new Error('无法读取该文件或文件夹，请检查电脑上的访问权限。');
  return error;
}
function checkedLimit(value, name) {
  if (!Number.isInteger(value) || value < 1) throw new Error(`${name}必须是正整数。`);
  return value;
}

// Project browsing is narrower than attachment access: a sibling project and
// uploaded files are never available through the selected project's browser.
export class ProjectFiles {
  constructor({ workspaceFiles, getProjectDirectory, maxListEntries = 500,
    maxSearchResults = 100, maxSearchVisited = 10000, maxSearchDepth = 20 }) {
    if (!workspaceFiles || typeof getProjectDirectory !== 'function') throw new Error('没有配置项目文件访问。');
    Object.assign(this, { workspaceFiles, getProjectDirectory,
      maxListEntries: checkedLimit(maxListEntries, '列表数量'),
      maxSearchResults: checkedLimit(maxSearchResults, '搜索结果数量'),
      maxSearchVisited: checkedLimit(maxSearchVisited, '搜索遍历数量'),
      maxSearchDepth: checkedLimit(maxSearchDepth, '搜索深度') });
  }

  async context() {
    const selected = await this.getProjectDirectory();
    if (typeof selected !== 'string' || !selected) throw new Error('请先选择工作区。');
    try {
      const [root, workspaceRoot] = await Promise.all([
        fs.realpath(path.resolve(selected)), fs.realpath(this.workspaceFiles.workspaceRoot),
      ]);
      if (!inside(workspaceRoot, root)) throw new Error('请选择工作区根目录内的项目。');
      if (!(await fs.stat(root)).isDirectory()) throw new Error('工作区路径不是文件夹。');
      let uploadRoot;
      try { uploadRoot = await fs.realpath(this.workspaceFiles.uploadDirectory); }
      catch (error) { if (error.code !== 'ENOENT') throw error; }
      if (uploadRoot && inside(uploadRoot, root)) throw new Error('上传附件目录不能作为项目文件浏览。');
      return { root, uploadRoot };
    } catch (error) { throw readableError(error); }
  }

  async resolve(input, context) {
    if (typeof input !== 'string' || !input || /[\0\r\n]/u.test(input)) throw new Error('请提供有效的文件或文件夹路径。');
    if (input.startsWith('file:')) input = fileURLToPath(input);
    const candidate = path.resolve(context.root, input);
    if (!inside(context.root, candidate)) throw new Error('请选择当前工作区内的文件或文件夹。');
    try {
      const file = await fs.realpath(candidate);
      if (!inside(context.root, file) || context.uploadRoot && inside(context.uploadRoot, file)) {
        throw new Error('请选择当前工作区内的文件或文件夹。');
      }
      return { file, info: await fs.stat(file) };
    } catch (error) { throw readableError(error); }
  }

  async entry(parent, item, context) {
    if (item.isDirectory() && omittedDirectories.has(item.name.toLowerCase())) return null;
    try {
      const resolved = await this.resolve(path.join(parent, item.name), context);
      const type = resolved.info.isDirectory() ? 'directory' : resolved.info.isFile() ? 'file' : null;
      if (!type || type === 'directory' && omittedDirectories.has(item.name.toLowerCase())) return null;
      return { name: item.name, path: resolved.file, relativePath: relativePath(context.root, resolved.file), type };
    } catch (error) {
      // Broken links, links outside the project, and unreadable entries cannot
      // be selected. Continue listing the readable entries in this directory.
      if (item.isSymbolicLink() || error.code === 'ENOENT' || /无法读取/.test(error.message)) return null;
      throw error;
    }
  }

  async list(input) {
    const context = await this.context();
    const requested = input == null || input === '' ? context.root : typeof input === 'object' && !Array.isArray(input) ? input.path : input;
    const resolved = await this.resolve(requested, context);
    if (!resolved.info.isDirectory()) throw new Error('该路径不是文件夹。');
    const entries = [];
    let truncated = false;
    try {
      const directory = await fs.opendir(resolved.file);
      for await (const item of directory) {
        const entry = await this.entry(resolved.file, item, context);
        if (!entry) continue;
        if (entries.length >= this.maxListEntries) { truncated = true; break; }
        entries.push(entry);
      }
    } catch (error) { throw readableError(error); }
    entries.sort(sortEntries);
    return { root: context.root, path: resolved.file,
      parent: resolved.file === context.root ? null : path.dirname(resolved.file), entries, truncated };
  }

  async search(query) {
    if (typeof query !== 'string' || query.length > 300 || /[\0\r\n]/u.test(query)) throw new Error('搜索内容无效，请输入不超过 300 个字符的文件名。');
    const context = await this.context();
    const needle = query.trim().replaceAll('\\', '/').toLowerCase();
    const entries = [];
    let visited = 0;
    let truncated = false;
    let stopped = false;
    const seen = new Set();
    const matched = new Set();
    const queue = [{ directory: context.root, depth: 0 }];
    if (!needle) return { root: context.root, entries, truncated };
    for (let index = 0; index < queue.length && !stopped; index++) {
      const { directory: target, depth } = queue[index];
      if (seen.has(target)) continue;
      seen.add(target);
      try {
        const directory = await fs.opendir(target);
        for await (const item of directory) {
          if (++visited > this.maxSearchVisited) { truncated = stopped = true; break; }
          const entry = await this.entry(target, item, context);
          if (!entry) continue;
          if (!matched.has(entry.path) && entry.relativePath.toLowerCase().includes(needle)) {
            matched.add(entry.path);
            entries.push(entry);
            if (entries.length >= this.maxSearchResults) { truncated = stopped = true; break; }
          }
          if (entry.type === 'directory') {
            if (depth < this.maxSearchDepth) queue.push({ directory: entry.path, depth: depth + 1 });
            else truncated = true;
          }
        }
      } catch (error) {
        const readable = readableError(error);
        if (index === 0 || readable.code !== 'ENOENT' && !/无法读取/.test(readable.message)) throw readable;
      }
    }
    entries.sort(sortEntries);
    return { root: context.root, entries, truncated };
  }

  async preview(input) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('请提供文件路径。');
    if (input.hostId && input.hostId !== 'local') throw new Error('网页目前只能打开本机文件。');
    const context = await this.context();
    const resolved = await this.resolve(input.path, context);
    if (!resolved.info.isFile()) throw new Error('该路径不是文件。');
    const preview = await this.workspaceFiles.preview({ ...input, path: resolved.file, cwd: context.root });
    return { ...preview, root: context.root, relativePath: relativePath(context.root, preview.path) };
  }
}
