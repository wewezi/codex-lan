import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const executeFile = promisify(execFile);
const pendingRequests = new Map();

function requestKey(workerId, id) {
  return `${workerId}:${String(id)}`;
}

async function git(arguments_, signal) {
  return executeFile('git', arguments_, {
    encoding: 'utf8', windowsHide: true, timeout: 10000,
    maxBuffer: 4 * 1024 * 1024, signal,
    env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0' },
  });
}

function directory(value) {
  if (typeof value !== 'string' || !path.isAbsolute(value)) {
    throw new Error('A Git worker request requires an absolute directory.');
  }
  return value;
}

function isNotRepository(error) {
  return error.code === 'ENOENT' || /not a git repository/i.test(error.stderr ?? '');
}

async function stableMetadata(cwd, signal) {
  const absoluteDirectory = directory(cwd);
  try {
    const root = (await git(['-C', absoluteDirectory, 'rev-parse', '--show-toplevel'], signal)).stdout.trim();
    const commonDir = (await git(['-C', absoluteDirectory, 'rev-parse', '--git-common-dir'], signal)).stdout.trim();
    return { root: path.resolve(root), commonDir: path.resolve(absoluteDirectory, commonDir) };
  } catch (error) {
    if (isNotRepository(error)) return null;
    throw error;
  }
}

async function statusSummary(cwd, includeUntrackedFiles = true, signal) {
  const metadata = await stableMetadata(cwd, signal);
  if (!metadata) return { type: 'error', failureReason: 'repository_unavailable' };
  try {
    const { stdout } = await git([
      '-C', metadata.root, 'status', '--renames', '--porcelain=v1', '-z',
      includeUntrackedFiles ? '--untracked-files=all' : '--untracked-files=no',
    ], signal);
    let stagedCount = 0;
    let unstagedCount = 0;
    let untrackedCount = includeUntrackedFiles ? 0 : null;
    const records = stdout.split('\0');
    for (let index = 0; index < records.length; index += 1) {
      const record = records[index];
      if (record.length < 3) continue;
      const staged = record[0];
      const unstaged = record[1];
      if (staged === '?' && unstaged === '?') {
        if (includeUntrackedFiles) untrackedCount += 1;
        continue;
      }
      if (staged !== ' ') stagedCount += 1;
      if (unstaged !== ' ') unstagedCount += 1;
      // Porcelain -z renames/copies append the previous pathname as a record.
      if ('RC'.includes(staged) || 'RC'.includes(unstaged)) index += 1;
    }
    return { type: 'success', stagedCount, unstagedCount, untrackedCount };
  } catch (error) {
    if (signal?.aborted) return { type: 'error', failureReason: 'canceled' };
    return { type: 'error', failureReason: 'status_command' };
  }
}

async function valueForRequest(request, signal) {
  const params = request.params ?? {};
  switch (request.method) {
    case 'availability':
      try {
        await git(['--version'], signal);
        return { available: true };
      } catch (error) {
        if (error.code === 'ABORT_ERR') throw error;
        return { available: false };
      }
    case 'stable-metadata':
      return stableMetadata(params.cwd, signal);
    case 'status-summary':
      return statusSummary(params.cwd, params.includeUntrackedFiles, signal);
    case 'current-branch':
      try {
        const result = await git(['-C', directory(params.root), 'symbolic-ref', '--quiet', '--short', 'HEAD'], signal);
        return { branch: result.stdout.trim(), isDetached: false };
      } catch (error) {
        if (error.code === 1) return { branch: null, isDetached: true };
        throw error;
      }
    case 'recent-branches': {
      const limit = Math.max(1, Math.min(params.limit ?? 10, 100));
      const result = await git([
        '-C', directory(params.root), 'for-each-ref', '--sort=-committerdate',
        `--count=${limit}`, '--format=%(refname:short)', 'refs/heads/',
      ], signal);
      return { branches: result.stdout.trim().split(/\r?\n/).filter(Boolean) };
    }
    case 'branch-exists':
      if (typeof params.branch !== 'string' || !params.branch) throw new Error('A branch name is required.');
      try {
        await git(['-C', directory(params.root), 'show-ref', '--verify', '--quiet', `refs/heads/${params.branch}`], signal);
        return { exists: true };
      } catch (error) {
        if (error.code === 1) return { exists: false };
        throw error;
      }
    default:
      throw new Error(`The browser adapter does not implement Git worker method ${request.method}.`);
  }
}

export async function handleWorkerRequest(message) {
  if (message?.type === 'worker-request-cancel') {
    pendingRequests.get(requestKey(message.workerId, message.id))?.abort();
    return null;
  }
  const request = message?.request;
  if (!request || request.id == null || typeof request.method !== 'string') {
    throw new Error('The worker request is invalid.');
  }
  const key = requestKey(message.workerId, request.id);
  const controller = new AbortController();
  pendingRequests.set(key, controller);
  let result;
  try {
    if (message.workerId !== 'git') throw new Error(`The browser adapter does not implement worker ${message.workerId}.`);
    result = { type: 'ok', value: await valueForRequest(request, controller.signal) };
  } catch (error) {
    result = { type: 'error', error: { message: error.message ?? String(error) } };
  } finally {
    if (pendingRequests.get(key) === controller) pendingRequests.delete(key);
  }
  return {
    type: 'worker-response', workerId: message.workerId,
    response: { id: request.id, method: request.method, result },
  };
}
