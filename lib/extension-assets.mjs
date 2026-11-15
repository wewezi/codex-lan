import fs from 'node:fs/promises';
import path from 'node:path';
import { parse } from 'acorn';

export const dataModule = source => `data:text/javascript;base64,${Buffer.from(source).toString('base64')}`;
const parsed = new Map();

export function parseAsset(source) {
  if (!parsed.has(source)) {
    const ast = parse(source, { ecmaVersion: 'latest', sourceType: 'module' });
    // Keep only module boundaries and bindings, not the multi-megabyte React
    // implementation AST. Runtime discovery never executes the renderer.
    const body = ast.body.map(({ type, start, end, id, source, specifiers, declarations }) => ({
      type, start, end, id, source, specifiers,
      declarations: declarations?.map(({ id, start, end, init }) => ({ id, start, end,
        init: init && { type: init.type, start: init.start, end: init.end } })),
    }));
    if (parsed.size >= 16) parsed.delete(parsed.keys().next().value);
    parsed.set(source, { body });
  }
  return parsed.get(source);
}

export function assetExports(source) {
  return new Map(parseAsset(source).body.filter(node => node.type === 'ExportNamedDeclaration')
    .flatMap(node => node.specifiers.map(specifier => [specifier.local.name, specifier.exported.name])));
}

// Follow the entry's imports, rather than selecting an unrelated chunk with a
// matching filename. New builds merge shared libraries into app-initial chunks.
export async function readEntryAssets(extension, read = file => fs.readFile(file, 'utf8')) {
  const directory = extension.webviewDirectory ?? path.join(extension.directory, 'webview');
  const html = await read(path.join(directory, 'index.html'));
  const names = [...new Set([...html.matchAll(/(?:src|href)="\.\/assets\/([^"?#]+\.js)"/g)].map(match => match[1]))];
  const entries = new Map();
  for (let index = 0; index < names.length; index++) {
    const name = names[index];
    if (path.basename(name) !== name) throw new Error('插件页面入口包含无效资源路径。');
    const source = await read(path.join(directory, 'assets', name));
    entries.set(name, source);
    // Only static imports are needed to locate the shared host interfaces.
    for (const match of source.matchAll(/\bfrom\s*["']\.\/([^"']+\.js)["']/g)) {
      if (!names.includes(match[1])) names.push(match[1]);
    }
  }
  return entries;
}
