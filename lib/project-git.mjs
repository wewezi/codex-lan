import fs from 'node:fs/promises';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const executeFile = promisify(execFile);
const inside = (root, file) => {
  const relative = path.relative(root, file);
  return relative === '' || (relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative));
};
const slash = value => value.split(path.sep).join('/');
const languageFor = file => ({ js: 'javascript', jsx: 'jsx', ts: 'typescript', tsx: 'tsx',
  py: 'python', rs: 'rust', sh: 'bash', yml: 'yaml', md: 'markdown', cs: 'csharp' })[path.extname(file).slice(1)] || path.extname(file).slice(1) || 'text';

function statusName(code) {
  if (code === '??') return 'untracked';
  if (code.includes('U') || ['AA', 'DD'].includes(code)) return 'conflict';
  if (code.includes('R')) return 'renamed';
  if (code.includes('C')) return 'copied';
  if (code.includes('D')) return 'deleted';
  if (code.includes('A')) return 'added';
  if (code.includes('T')) return 'typechanged';
  return 'modified';
}

export class ProjectGit {
  constructor({ getProjectDirectory, workspaceFiles, maxContentBytes = 512 * 1024,
    maxPatchBytes = 512 * 1024, maxFiles = 1000, maxGitBytes = 4 * 1024 * 1024 }) {
    Object.assign(this, { getProjectDirectory, workspaceFiles, maxContentBytes, maxPatchBytes, maxFiles, maxGitBytes });
  }

  async git(root, arguments_, maxBuffer = this.maxGitBytes, allowTruncation = false) {
    try {
      const result = await executeFile('git', ['--literal-pathspecs', '-c', 'core.fsmonitor=false', '-C', root, ...arguments_], {
        encoding: 'buffer', windowsHide: true, timeout: 10000, maxBuffer,
        env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0' },
      });
      return { contents: result.stdout, truncated: false };
    } catch (error) {
      if (allowTruncation && error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
        return { contents: Buffer.from(error.stdout || '').subarray(0, maxBuffer), truncated: true };
      }
      if (error.code === 'ENOENT') throw new Error('电脑上没有可用的 Git，请先安装 Git。');
      throw error;
    }
  }

  async repository() {
    let root;
    try { root = await fs.realpath(await this.getProjectDirectory()); }
    catch (error) {
      if (error.code === 'ENOENT') throw new Error('当前项目目录不存在，请重新选择工作区。');
      throw error;
    }
    if (this.workspaceFiles?.workspaceRoot) {
      const allowed = await fs.realpath(this.workspaceFiles.workspaceRoot);
      if (!inside(allowed, root)) throw new Error('请选择当前工作区内的项目。');
    }
    let repositoryRoot;
    try {
      const result = await this.git(root, ['rev-parse', '--show-toplevel']);
      repositoryRoot = await fs.realpath(result.contents.toString('utf8').trim());
    } catch (error) {
      if (/not a git repository/i.test(String(error.stderr || ''))) throw new Error('当前项目不是 Git 仓库，无法查看 Git 改动。');
      throw error;
    }
    return { root, repositoryRoot };
  }

  async readStatus(repository) {
    const { root, repositoryRoot } = repository;
    const scope = slash(path.relative(repositoryRoot, root)) || '.';
    const result = await this.git(repositoryRoot,
      ['status', '--renames', '--porcelain=v1', '-z', '--untracked-files=all', '--', scope], this.maxGitBytes, true);
    let contents = result.contents.toString('utf8');
    if (result.truncated) contents = contents.slice(0, contents.lastIndexOf('\0') + 1);
    const records = contents.split('\0');
    const files = [];
    let truncated = result.truncated;
    for (let index = 0; index < records.length; index++) {
      const record = records[index];
      if (record.length < 4) continue;
      const code = record.slice(0, 2);
      const repoPath = record.slice(3);
      let oldRepoPath;
      if (/[RC]/.test(code)) {
        oldRepoPath = records[++index];
        if (!oldRepoPath) { truncated = true; break; }
      }
      const absolute = path.resolve(repositoryRoot, repoPath);
      if (!inside(root, absolute)) continue;
      if (files.length >= this.maxFiles) { truncated = true; break; }
      const previous = oldRepoPath ? path.resolve(repositoryRoot, oldRepoPath) : null;
      files.push({ path: absolute, relativePath: slash(path.relative(root, absolute)),
        status: statusName(code), staged: code[0] !== ' ' && code[0] !== '?',
        unstaged: code[1] !== ' ' && code[1] !== '?', untracked: code === '??',
        ...(previous && inside(root, previous) ? { oldPath: previous } : {}) });
    }
    return { files, truncated };
  }

  async status() {
    const repository = await this.repository();
    const result = await this.readStatus(repository);
    let branch = null;
    let isDetached = false;
    try { branch = (await this.git(repository.repositoryRoot, ['symbolic-ref', '--quiet', '--short', 'HEAD'])).contents.toString('utf8').trim(); }
    catch (error) { if (error.code === 1) isDetached = true; else throw error; }
    return { ...repository, branch, isDetached, ...result };
  }

  async target(repository, input) {
    if (typeof input !== 'string' || !input || input.includes('\0')) throw new Error('请提供需要查看改动的文件路径。');
    const file = path.resolve(repository.root, input);
    if (!inside(repository.root, file) || file === repository.root) throw new Error('只能查看当前项目内的文件改动。');
    let ancestor = file;
    for (;;) {
      try {
        const resolved = await fs.realpath(ancestor);
        if (!inside(repository.root, resolved)) throw new Error('文件链接指向当前项目之外，无法预览。');
        break;
      } catch (error) {
        if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;
        if (ancestor === repository.root) throw new Error('当前项目目录不存在。');
        ancestor = path.dirname(ancestor);
      }
    }
    return file;
  }

  async diskContents(file) {
    let info;
    try { info = await fs.lstat(file); }
    catch (error) { if (error.code === 'ENOENT') return { contents: Buffer.alloc(0), truncated: false, missing: true }; throw error; }
    if (info.isSymbolicLink()) throw new Error('符号链接文件不能作为普通代码文件预览。');
    if (!info.isFile()) throw new Error('请选择普通代码文件，目录和子模块不能预览文本改动。');
    const handle = await fs.open(file, 'r');
    try {
      const contents = Buffer.alloc(Math.min(info.size, this.maxContentBytes));
      const { bytesRead } = await handle.read(contents, 0, contents.length, 0);
      return { contents: contents.subarray(0, bytesRead), truncated: info.size > bytesRead, missing: false };
    } finally { await handle.close(); }
  }

  async headContents(repositoryRoot, repoPath) {
    try { return await this.git(repositoryRoot, ['cat-file', 'blob', `HEAD:${repoPath}`], this.maxContentBytes, true); }
    catch (error) {
      if (/does not exist in ['"]?HEAD|not a valid object name|exists on disk, but not in ['"]?HEAD|invalid object name ['"]?HEAD/i.test(String(error.stderr || ''))) {
        return { contents: Buffer.alloc(0), truncated: false, absent: true };
      }
      throw error;
    }
  }

  newFilePatch(relativePath, after, binary) {
    const quote = value => /[\s"\\]/.test(value) ? JSON.stringify(value) : value;
    const from = quote(`a/${relativePath}`);
    const to = quote(`b/${relativePath}`);
    const header = `diff --git ${from} ${to}\nnew file mode 100644\n`;
    if (binary) return `${header}Binary files /dev/null and ${to} differ\n`;
    if (!after) return header;
    const endsWithNewline = after.endsWith('\n');
    const lines = after.split('\n');
    if (endsWithNewline) lines.pop();
    return `${header}--- /dev/null\n+++ ${to}\n@@ -0,0 +1,${lines.length} @@\n${lines.map(line => '+' + line).join('\n')}\n${endsWithNewline ? '' : '\\ No newline at end of file\n'}`;
  }

  async diff(input) {
    const repository = await this.repository();
    const file = await this.target(repository, typeof input === 'string' ? input : input?.path);
    const relativePath = slash(path.relative(repository.root, file));
    const repoPath = slash(path.relative(repository.repositoryRoot, file));
    const change = (await this.readStatus(repository)).files.find(entry => entry.path === file);
    const oldRepoPath = change?.oldPath ? slash(path.relative(repository.repositoryRoot, change.oldPath)) : repoPath;
    const [beforeResult, afterResult] = await Promise.all([
      this.headContents(repository.repositoryRoot, oldRepoPath), this.diskContents(file),
    ]);
    const binary = beforeResult.contents.includes(0) || afterResult.contents.includes(0);
    const before = binary ? '' : beforeResult.contents.toString('utf8');
    const after = binary ? '' : afterResult.contents.toString('utf8');
    let patchResult;
    if (beforeResult.absent) {
      const generated = Buffer.from(this.newFilePatch(repoPath, after, binary));
      patchResult = { contents: generated.subarray(0, this.maxPatchBytes), truncated: generated.length > this.maxPatchBytes };
    } else {
      const paths = oldRepoPath !== repoPath ? [oldRepoPath, repoPath] : [repoPath];
      patchResult = await this.git(repository.repositoryRoot,
        ['diff', '--no-ext-diff', '--no-textconv', '--no-color', '--ignore-submodules=all', '--unified=3', '--find-renames', 'HEAD', '--', ...paths],
        this.maxPatchBytes, true);
    }
    if (afterResult.missing && beforeResult.absent) throw new Error('文件不存在或已移动，请刷新改动列表。');
    return { ...repository, path: file, relativePath, status: change?.status || 'unchanged',
      ...(change?.oldPath ? { oldPath: change.oldPath } : {}),
      patch: patchResult.contents.toString('utf8'), before, after, language: languageFor(file), binary,
      truncated: beforeResult.truncated || afterResult.truncated || patchResult.truncated };
  }
}
