import fs from 'node:fs/promises';
import path from 'node:path';

const resources = new Map([
  ['/app.webmanifest', { file: 'app.webmanifest', type: 'application/manifest+json; charset=utf-8' }],
  ['/app-service-worker.js', { file: 'app-service-worker.js', type: 'text/javascript; charset=utf-8' }],
  ['/app-icons/icon-192.png', { file: 'app-icons/icon-192.png', type: 'image/png' }],
  ['/app-icons/icon-512.png', { file: 'app-icons/icon-512.png', type: 'image/png' }],
  ['/app-icons/apple-touch-icon.png', { file: 'app-icons/apple-touch-icon.png', type: 'image/png' }],
]);

// Keep launch URLs independent of pairing keys, current chats and UI routes.
export const pwaHead = '<link rel="manifest" href="/app.webmanifest" crossorigin="use-credentials">'
  + '<link rel="icon" type="image/png" sizes="192x192" href="/app-icons/icon-192.png">'
  + '<link rel="apple-touch-icon" sizes="180x180" href="/app-icons/apple-touch-icon.png">'
  + '<meta name="theme-color" content="#1f1f1f">'
  + '<meta name="mobile-web-app-capable" content="yes">'
  + '<meta name="apple-mobile-web-app-capable" content="yes">'
  + '<meta name="apple-mobile-web-app-title" content="Codex LAN">'
  + '<meta name="apple-mobile-web-app-status-bar-style" content="default">';

export function createPwaAssetHandler({ directory }) {
  const snapshots = new Map();
  return async (request, response, url) => {
    const resource = resources.get(url.pathname);
    if (!resource) {
      if (url.pathname === '/app-icons' || url.pathname.startsWith('/app-icons/')) {
        response.writeHead(404, { 'Cache-Control': 'no-store' }).end();
        return true;
      }
      return false;
    }
    if (!['GET', 'HEAD'].includes(request.method)) {
      response.writeHead(405, { Allow: 'GET, HEAD' }).end();
      return true;
    }
    if (!snapshots.has(resource.file)) {
      snapshots.set(resource.file, fs.readFile(path.join(directory, 'browser', resource.file)));
    }
    const data = await snapshots.get(resource.file);
    response.writeHead(200, {
      'Content-Type': resource.type,
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      ...(url.pathname === '/app-service-worker.js' ? { 'Service-Worker-Allowed': '/' } : {}),
    });
    response.end(request.method === 'HEAD' ? undefined : data);
    return true;
  };
}
