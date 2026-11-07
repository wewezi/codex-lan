import fs from 'node:fs/promises';
import path from 'node:path';
import { backendUnavailableError } from './backend-supervisor.mjs';
import { isPathInside, pathKey } from './platform-config.mjs';

async function persistDirectory(file, directory, recent) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file + '.tmp', JSON.stringify({ directory, recent }) + '\n');
  await fs.rename(file + '.tmp', file);
}

// A host may stage a new directory while refreshing settings. Native launches
// must wait for that operation and see only its committed result.
export class ProjectWorkspace {
  constructor({ root, stateFile, directory, backend, getHost, isReady,
    persist = persistDirectory }) {
    this.root = path.resolve(root);
    this.stateFile = stateFile;
    this.directory = path.resolve(directory);
    this.backend = backend;
    this.getHost = getHost;
    this.isReady = isReady;
    this.persist = persist;
    this.pending = Promise.resolve();
    this.recent = [];
  }

  async resolve(input = this.root) {
    if (typeof input !== 'string') throw new Error('项目路径必须是文件夹。');
    const candidate = path.resolve(input || this.root);
    const outsideRoot = () => new Error(`请选择 ${this.root} 下的项目目录。`);
    if (!isPathInside(this.root, candidate)) throw outsideRoot();
    const [realRoot, realCandidate] = await Promise.all([fs.realpath(this.root), fs.realpath(candidate)]);
    if (!isPathInside(realRoot, realCandidate)) throw outsideRoot();
    if (!(await fs.stat(candidate)).isDirectory()) throw new Error('项目路径必须是文件夹。');
    return candidate;
  }

  async load({ projectDirectory } = {}) {
    let saved;
    try { saved = JSON.parse(await fs.readFile(this.stateFile, 'utf8')); } catch {}
    if (Array.isArray(saved?.recent)) this.recent = saved.recent.filter(value => typeof value === 'string').slice(0, 12);
    if (projectDirectory !== undefined) this.directory = await this.resolve(projectDirectory);
    else {
      try { this.directory = await this.resolve(saved?.directory ?? this.directory); }
      catch { this.directory = await this.resolve(this.directory); }
    }
    this.recent = this.withRecent(this.directory);
    return this.directory;
  }

  withRecent(directory) {
    const seen = new Set();
    return [directory, ...this.recent].filter(value => {
      const key = pathKey(value);
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    }).slice(0, 12);
  }

  async recentDirectories() {
    await this.pending.catch(() => {});
    const directories = await Promise.all(this.withRecent(this.directory).map(directory => this.resolve(directory).catch(() => null)));
    return directories.filter(Boolean);
  }

  async committedDirectory() {
    await this.pending.catch(() => {});
    return this.directory;
  }

  async list(input) {
    const target = await this.resolve(input ?? this.root);
    const entries = (await fs.readdir(target, { withFileTypes: true }))
      .filter(entry => (entry.isDirectory() || entry.isSymbolicLink()) && !entry.name.startsWith('.'));
    const directories = (await Promise.all(entries.map(async entry => {
      const directory = path.join(target, entry.name);
      try { await this.resolve(directory); return { name: entry.name, path: directory }; }
      catch (error) {
        if (entry.isSymbolicLink() || error.code === 'ENOENT' || error.code === 'EACCES') return null;
        throw error;
      }
    }))).filter(Boolean)
      .sort((a, b) => a.name.localeCompare(b.name, 'zh-CN', { numeric: true }));
    return { path: target, parent: pathKey(target) === pathKey(this.root) ? null : path.dirname(target), directories };
  }

  select(input) {
    const switched = this.pending.catch(() => {}).then(async () => {
      if (!this.isReady()) throw backendUnavailableError();
      const nextProject = await this.resolve(input);
      const generation = this.backend.generation;
      const host = this.getHost();
      const previousProject = host.projectDirectory;
      const configuration = await this.backend.request('config/read', { cwd: nextProject, includeLayers: false });
      if (!this.isReady() || this.backend.generation !== generation) throw backendUnavailableError();
      host.projectDirectory = nextProject;
      try {
        await host.syncComposerConfig(configuration.config);
        await host.refreshSettings();
        if (!this.isReady() || this.backend.generation !== generation) throw backendUnavailableError();
        const recent = this.withRecent(nextProject);
        await this.persist(this.stateFile, nextProject, recent);
        this.directory = nextProject;
        this.recent = recent;
        return nextProject;
      } catch (error) {
        host.projectDirectory = previousProject;
        if (this.isReady()) {
          await host.syncComposerConfig().catch(() => {});
          await host.refreshSettings().catch(() => {});
        }
        throw error;
      }
    });
    this.pending = switched;
    return switched;
  }
}
