import fs from 'node:fs/promises';
import path from 'node:path';
import { dataModule, parseAsset, readEntryAssets } from './extension-assets.mjs';

function bundledRpc(source) {
  const body = parseAsset(source).body;
  const initializers = body.filter(node => node.type === 'FunctionDeclaration'
    && source.slice(node.start, node.end).includes('Symbol(`workers-module`)'));
  if (initializers.length !== 1) throw new Error('插件前端 RPC 初始化接口不可识别。');
  const initializer = initializers[0];
  const index = body.indexOf(initializer);
  const variables = body[index - 1];
  if (variables?.type !== 'VariableDeclaration') throw new Error('插件前端 RPC 模块边界发生变化。');
  let start = index - 1;
  while (body[start - 1]?.type === 'FunctionDeclaration') start--;
  const block = source.slice(body[start].start, initializer.end);
  if (!block.includes('jsonCompatibleWithBytes') || !block.includes('getRemoteMain()')) {
    throw new Error('插件前端 RPC 协议发生变化。');
  }
  const target = /([\w$]+)=[\w$]+\?[\w$]+\.RpcTarget:class\{\}/.exec(block)?.[1];
  const session = /([\w$]+)=class\{#[\w$]+;/.exec(block)?.[1];
  const runtime = body.find(node => node.type === 'ImportDeclaration' && /^\.\/rolldown-runtime-/.test(node.source.value));
  const initSource = source.slice(initializer.start, initializer.end);
  const runtimeBinding = new RegExp(`return\\(${initializer.id.name.replaceAll('$', '\\$')}=([\\w$]+)\\(`).exec(initSource)?.[1];
  const runtimeExport = runtime?.specifiers.find(specifier => specifier.local.name === runtimeBinding)?.imported.name;
  if (!target || !session || !runtimeExport) throw new Error('插件前端 RPC 导出接口发生变化。');
  return { runtimeName: runtime.source.value.slice(2),
    source: `import {${runtimeExport} as ${runtimeBinding}} from ${JSON.stringify(runtime.source.value)};\n${block}\nexport {${initializer.id.name} as a,${target} as r,${session} as t};` };
}

export async function readExtensionRpc(extension, read = file => fs.readFile(file, 'utf8')) {
  const assets = path.join(extension.webviewDirectory ?? path.join(extension.directory, 'webview'), 'assets');
  const names = await fs.readdir(assets);
  const entries = await readEntryAssets(extension, read);
  const matches = [...entries.values()].filter(source => source.includes('jsonCompatibleWithBytes')
    && source.includes('getRemoteMain') && source.includes('Symbol(`workers-module`)'));
  if (matches.length > 1) throw new Error('插件前端 RPC 接口不唯一。');
  let rpc;
  if (matches.length) rpc = bundledRpc(matches[0]);
  else for (const name of names.filter(name => /^dist-.*\.js$/.test(name))) {
    const source = await read(path.join(assets, name));
    if (source.includes('jsonCompatibleWithBytes') && source.includes('getRemoteMain')) {
      const runtimeName = source.match(/\.\/(rolldown-runtime-[\w-]+\.js)/)?.[1]
        ?? names.find(name => /^rolldown-runtime-.*\.js$/.test(name));
      rpc = { source, runtimeName };
      break;
    }
  }
  if (!rpc) throw new Error('插件前端 RPC 接口缺失。');
  if (!rpc.runtimeName) throw new Error('插件前端模块运行时缺失。');
  const runtimeUrl = dataModule(await read(path.join(assets, rpc.runtimeName)));
  const library = await import(dataModule(rpc.source.replaceAll(`./${rpc.runtimeName}`, runtimeUrl)));
  if (typeof library.a !== 'function') throw new Error('插件前端 RPC 导出接口发生变化。');
  library.a();
  if (typeof library.r !== 'function' || typeof library.t !== 'function') throw new Error('插件前端 RPC 导出接口发生变化。');
  new library.r();
  return library;
}
