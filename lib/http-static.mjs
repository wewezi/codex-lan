import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { adaptNativeDiffPage, nativeDiffPagePattern } from './native-diff-adapter.mjs';
import { readNativeUiAssets } from './native-ui-assets.mjs';
import { browserNativeUiFiles } from './browser-assets.mjs';
import { createPwaAssetHandler, pwaHead } from './pwa-assets.mjs';

const mimeTypes = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg',
  '.webp': 'image/webp', '.gif': 'image/gif', '.ico': 'image/x-icon',
  '.woff': 'font/woff', '.woff2': 'font/woff2', '.ttf': 'font/ttf',
  '.wasm': 'application/wasm', '.mp3': 'audio/mpeg', '.mp4': 'video/mp4',
};

export function createStaticHandler({ directory, extension, browserBridge }) {
  const pwaHandler = createPwaAssetHandler({ directory });
  let frontend;
  let nativeUiAssets;
  const javascript = new Map();
  async function readFrontend() {
    if (!frontend) frontend = (async () => {
      const [original, assets, adapter] = await Promise.all([
        fs.readFile(path.join(extension.webviewDirectory, 'index.html'), 'utf8'),
        fs.readdir(path.join(extension.webviewDirectory, 'assets')),
        fs.readFile(new URL('./native-diff-adapter.mjs', import.meta.url)),
      ]);
      const entry = original.match(/src="\.\/assets\/(index-[a-zA-Z0-9_-]+\.js)"/i)?.[1];
      const navigation = assets.find(name => /^app-navigation-signal-[a-zA-Z0-9_-]+\.js$/.test(name));
      const revision = createHash('sha256').update(JSON.stringify([
        'native-module-namespace-1', extension.version, extension.compatibility?.fingerprint,
        browserBridge.fingerprint, original,
      ])).update(adapter).digest('hex').slice(0, 24);
      return { original, entry, navigation, prefix: `/native-assets/${revision}/` };
    })();
    return frontend;
  }
  return async (request, response, url) => {
    if (!['GET', 'HEAD'].includes(request.method)) { response.writeHead(405).end(); return; }
    if (url.pathname === '/scripts' || url.pathname.startsWith('/scripts/')) {
      response.writeHead(404, { 'Cache-Control': 'no-store' }).end();
      return;
    }
    if (await pwaHandler(request, response, url)) return;
    if (url.pathname === '/bridge.js') {
      response.writeHead(200, { 'Content-Type': mimeTypes['.js'], 'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff' });
      response.end(request.method === 'HEAD' ? undefined : browserBridge.source);
      return;
    }
    if (url.pathname === '/renderer.js') {
      const { entry, navigation } = await readFrontend();
      if (!entry) throw new Error('原插件页面入口不可用。');
      const bundledNavigation = navigation ? null : (await (nativeUiAssets ||= readNativeUiAssets(extension))).navigation;
      if (!navigation && !bundledNavigation) throw new Error('原插件页面路由模块不可用。');
      // The import map sends both entrypoints and absolute dynamic imports to
      // one module graph. Relative imports retain that graph's versioned path.
      const source = `import * as navigation from ${JSON.stringify(`/assets/${navigation ?? bundledNavigation.file}`)};\nnavigation[${JSON.stringify(bundledNavigation?.initialize ?? 'r')}]();\nglobalThis.CodexWebModules.installNativeNavigation(navigation[${JSON.stringify(bundledNavigation?.export ?? 't')}]);\ntry { await import('/local-ui/native-ui.mjs'); } catch (error) { console.error('Codex project components:', error); }\nawait import(${JSON.stringify(`/assets/${entry}`)});\n`;
      response.writeHead(200, { 'Content-Type': mimeTypes['.js'], 'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff' });
      response.end(request.method === 'HEAD' ? undefined : source);
      return;
    }
    if (url.pathname.startsWith('/local-ui/')) {
      const name = url.pathname.slice('/local-ui/'.length);
      let source;
      if (name === 'native-imports.mjs') {
        const [{ prefix }, assets] = await Promise.all([
          readFrontend(), nativeUiAssets ||= readNativeUiAssets(extension),
        ]);
        source = assets.bindings ? Object.entries(assets.bindings).map(([name, binding]) =>
          `import * as ${name}Module from ${JSON.stringify(`/assets/${binding.file}`)};\n`
          + (binding.initialize ? `${name}Module[${JSON.stringify(binding.initialize)}]();\n` : '')
          + `export const ${name} = ${name}Module[${JSON.stringify(binding.export)}]${binding.getter ? '()' : ''};\n`).join('')
          : `import * as initial from ${JSON.stringify(`/assets/${assets.initial}`)};\n`
          + `import * as dialog from ${JSON.stringify(`/assets/${assets.dialog}`)};\n`
          + `import * as button from ${JSON.stringify(`/assets/${assets.button}`)};\n`
          + `import * as input from ${JSON.stringify(`/assets/${assets.input}`)};\n`
          + `dialog.o(); button.r(); input.r();\n`
          + `export const React = initial.rS(), ReactDOMClient = initial.gm(), Dialog = dialog.n, DialogTitle = dialog.a, Button = button.t, Input = input.n;\n`;
        source += `export const icons = ${JSON.stringify(assets.icons)};\n`
          + `for (const name of ${JSON.stringify(assets.styles)}) {\n`
          + `  const href = new URL(${JSON.stringify(`${prefix}assets/`)} + name, location.href).href;\n`
          + `  if (![...document.querySelectorAll('link[rel="stylesheet"]')].some(link => link.href === href)) {\n`
          + `    const link = document.createElement('link'); link.rel = 'stylesheet'; link.href = href; document.head.append(link);\n`
          + `  }\n}\n`;
      } else if (browserNativeUiFiles.includes(name)) {
        source = browserBridge.nativeUi?.[name] ?? await fs.readFile(path.join(directory, 'browser', name));
      } else { response.writeHead(404).end(); return; }
      response.writeHead(200, { 'Content-Type': mimeTypes['.mjs'], 'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff' });
      response.end(request.method === 'HEAD' ? undefined : source);
      return;
    }
    let file;
    let nativePath = url.pathname;
    const namespaced = nativePath.startsWith('/native-assets/');
    if (namespaced) {
      const { prefix } = await readFrontend();
      if (!nativePath.startsWith(prefix)) { response.writeHead(404).end(); return; }
      nativePath = '/' + nativePath.slice(prefix.length);
      if (!/^\/(assets|images|apps|licenses|service-worker)\//.test(nativePath)) {
        response.writeHead(404).end(); return;
      }
    }
    if (url.pathname === '/theme.css') {
      file = path.join(directory, 'browser', 'theme.css');
    } else if (/^\/(assets|images|apps|licenses|service-worker)\//.test(nativePath)) {
      file = path.resolve(extension.webviewDirectory, `.${decodeURIComponent(nativePath)}`);
      if (!file.startsWith(extension.webviewDirectory + path.sep)) { response.writeHead(403).end(); return; }
    } else {
      const { original, prefix } = await readFrontend();
      const initialRoute = url.searchParams.get('webRoute') || url.searchParams.get('initialRoute')
        || (url.pathname === '/' ? '/' : url.pathname + url.search);
      const escapedRoute = initialRoute.replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;');
      // initial-route makes the original renderer use an editor panel. Restore
      // our browser route after its ready message, keeping sidebar semantics.
      const importMap = JSON.stringify({ imports: { '/assets/': `${prefix}assets/` } });
      const html = original.replace('<head>', `<head><base href="/">${pwaHead}<meta name="codex-web-route" content="${escapedRoute}"><script type="importmap">${importMap}</script><script src="/bridge.js"></script><link rel="stylesheet" href="/theme.css">`)
        .replace('<title>ChatGPT</title>', '<title>Codex LAN</title>')
        .replace(/<script type="module" crossorigin src="\.\/assets\/index-[a-zA-Z0-9_-]+\.js"><\/script>/i,
          '<script type="module" src="/renderer.js"></script>')
        .replace(/(<link\b[^>]*\brel="modulepreload"[^>]*\bhref=")\.\/assets\//gi,
          `$1${prefix}assets/`)
        .replace('<meta name="referrer" content="origin" />', '<meta name="referrer" content="no-referrer" />');
      response.writeHead(200, { 'Content-Type': mimeTypes['.html'], 'Cache-Control': 'no-store' });
      response.end(request.method === 'HEAD' ? undefined : html);
      return;
    }
    let data;
    if (namespaced && nativePath.startsWith('/assets/') && nativeDiffPagePattern.test(path.basename(file))) {
      if (!javascript.has(file)) javascript.set(file, (async () => {
        const source = await fs.readFile(file, 'utf8');
        return Buffer.from(adaptNativeDiffPage(source));
      })());
      data = await javascript.get(file);
    } else data = await fs.readFile(file);
    response.writeHead(200, { 'Content-Type': mimeTypes[path.extname(file)] || 'application/octet-stream',
      'Cache-Control': nativePath.startsWith('/assets/') ? 'public, max-age=31536000, immutable' : 'no-cache',
      'X-Content-Type-Options': 'nosniff' });
    response.end(request.method === 'HEAD' ? undefined : data);
  };
}
