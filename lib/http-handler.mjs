import { backendUnavailableError } from './backend-supervisor.mjs';
import { pairingPage, isLoopback } from './lan-access.mjs';
import { createStaticHandler } from './http-static.mjs';
import { createHash, X509Certificate } from 'node:crypto';

const json = (response, status, value) => response.writeHead(status, {
  'Content-Type': 'application/json', 'Cache-Control': 'no-store',
}).end(JSON.stringify(value));

async function readWorkspaceRequest(request) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > 4096) throw new Error('请求太大。');
    chunks.push(chunk);
  }
  const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  if (!body || typeof body !== 'object' || Array.isArray(body) || typeof body.directory !== 'string') {
    throw new Error('请提供项目文件夹路径。');
  }
  return body.directory;
}

export function createHttpHandler({ directory, extension, browserBridge, backend, host,
  workspace, workspaceFiles, projectFiles, projectGit, getAccess, getHttpsAccess, httpsConfiguration,
  isReady, health, close, logger = console }) {
  const staticHandler = createStaticHandler({ directory, extension, browserBridge });
  const caCertificate = httpsConfiguration?.caCertificate
    ? new X509Certificate(httpsConfiguration.caCertificate).raw : null;
  const caFingerprint = caCertificate ? createHash('sha256').update(caCertificate).digest('hex').toUpperCase() : null;
  return async (request, response) => {
    try {
      const access = getAccess();
      if (!access.acceptsPeer(request) || !access.acceptsHost(request)) { response.writeHead(403).end('LAN access only'); return; }
      if (!access.acceptsOrigin(request, !['GET', 'HEAD'].includes(request.method))) { response.writeHead(403).end('Origin rejected'); return; }
      const url = new URL(request.url, `${access.protocol || 'http:'}//127.0.0.1:${access.port}`);
      response.setHeader('Referrer-Policy', 'no-referrer');
      if (request.method === 'GET' && url.searchParams.has('key') && access.matchesKey(url.searchParams.get('key'))) {
        url.searchParams.delete('key');
        response.writeHead(303, { 'Set-Cookie': access.sessionCookie(), Location: url.pathname + url.search, 'Cache-Control': 'no-store' }).end();
        return;
      }
      if (!access.hasSession(request)) {
        const api = url.pathname.startsWith('/api/') || url.pathname === '/health';
        if (api) json(response, 401, { error: '请先使用电脑启动时显示的手机链接连接。' });
        else response.writeHead(401, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' }).end(pairingPage);
        return;
      }
      if (url.pathname === '/api/app-installation' && request.method === 'GET') {
        const secureAccess = getHttpsAccess?.();
        const hostname = new URL(`${access.protocol || 'http:'}//${request.headers.host}`).hostname;
        const available = Boolean(secureAccess && caCertificate);
        const destination = available ? new URL(`https://${hostname}:${secureAccess.port}/`) : null;
        if (destination) destination.searchParams.set('webRoute', '/settings/general-settings');
        json(response, 200, { enabled: available, httpsUrl: destination?.href ?? null,
          certificateUrl: available ? '/local-ca.cer' : null, certificateSha256: available ? caFingerprint : null });
        return;
      }
      if (url.pathname === '/local-ca.cer') {
        if (!['GET', 'HEAD'].includes(request.method)) { response.writeHead(405, { Allow: 'GET, HEAD' }).end(); return; }
        if (!caCertificate) { response.writeHead(404, { 'Cache-Control': 'no-store' }).end(); return; }
        response.writeHead(200, { 'Content-Type': 'application/x-x509-ca-cert', 'Cache-Control': 'no-store',
          'Content-Disposition': 'attachment; filename="Codex-Local-CA.cer"', 'X-Content-Type-Options': 'nosniff' });
        response.end(request.method === 'HEAD' ? undefined : caCertificate);
        return;
      }
      if (url.pathname === '/api/retry' && request.method === 'POST') { json(response, 202, await backend.retry()); return; }
      if (url.pathname === '/api/attachments' && request.method === 'POST') {
        if (!isReady()) throw backendUnavailableError();
        if (Number(request.headers['content-length']) > workspaceFiles.maxUploadBytes) {
          json(response, 413, { error: '每个附件最大支持 20 MB。' }); return;
        }
        json(response, 201, await workspaceFiles.upload(url.searchParams.get('name'), request));
        return;
      }
      if (url.pathname === '/api/threads' && request.method === 'GET') {
        const result = await backend.request('thread/list', { limit: 50, sortKey: 'updated_at' });
        const threads = result.data.filter(thread => host.prewarmedThreads.get(thread.id)?.visible !== false)
          .map(({ id, name, preview, cwd, updatedAt }) => ({ id, name, preview, cwd, updatedAt }));
        json(response, 200, { threads }); return;
      }
      if (url.pathname === '/api/shutdown' && request.method === 'POST') {
        if (!isLoopback(request.socket.remoteAddress) || !access.acceptsOrigin(request, true)) { response.writeHead(403).end('Origin rejected'); return; }
        response.once('finish', () => { close().catch(error => logger.error('Codex shutdown:', error.message)); });
        json(response, 202, { stopping: true }); return;
      }
      if (url.pathname === '/api/project/files' && request.method === 'GET') { json(response, 200, await projectFiles.list(url.searchParams.get('path') || undefined)); return; }
      if (url.pathname === '/api/project/search' && request.method === 'GET') { json(response, 200, await projectFiles.search(url.searchParams.get('q') || '')); return; }
      if (url.pathname === '/api/project/preview' && request.method === 'GET') { json(response, 200, await projectFiles.preview({ path: url.searchParams.get('path') })); return; }
      if (url.pathname === '/api/project/changes' && request.method === 'GET') { json(response, 200, await projectGit.status()); return; }
      if (url.pathname === '/api/project/diff' && request.method === 'GET') { json(response, 200, await projectGit.diff({ path: url.searchParams.get('path') })); return; }
      if (url.pathname === '/api/workspace' && request.method === 'GET') {
        const recent = (await workspace.recentDirectories()).map(directory => ({ directory, name: directory.split(/[\\/]/).filter(Boolean).at(-1) || directory }));
        json(response, 200, { root: workspace.root, directory: workspace.directory, recent }); return;
      }
      if (url.pathname === '/api/directories' && request.method === 'GET') { json(response, 200, await workspace.list(url.searchParams.get('path'))); return; }
      if (url.pathname === '/api/workspace' && request.method === 'POST') {
        if (!isReady()) throw backendUnavailableError();
        json(response, 200, { directory: await workspace.select(await readWorkspaceRequest(request)) }); return;
      }
      if (url.pathname === '/health') { json(response, isReady() ? 200 : 503, health()); return; }
      if (url.pathname.startsWith('/api/')) { json(response, 404, { error: '接口不存在。' }); return; }
      await staticHandler(request, response, url);
    } catch (error) {
      if (response.destroyed || response.writableEnded) return;
      const api = request.url?.startsWith('/api/');
      const status = error.code === -32002 ? 503 : (error.code === 'ENOENT' ? 404 : (api ? 400 : 500));
      if (response.headersSent) { response.destroy(); return; }
      if (api) json(response, status, { error: error.message });
      else response.writeHead(status, { 'Content-Type': 'text/plain' }).end('Resource unavailable');
    }
  };
}
