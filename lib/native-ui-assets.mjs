import fs from 'node:fs/promises';
import path from 'node:path';
import { readBundledNativeUi } from './bundled-native-ui.mjs';

function incompatible(message) {
  const error = new Error(`原插件基础组件不兼容：${message}`);
  error.code = 'native_ui_incompatible';
  return error;
}

function unique(values, label) {
  if (values.length !== 1) throw incompatible(`${label}需要唯一资源，实际找到 ${values.length} 个。`);
  return values[0];
}

function exportsOf(source, label) {
  const footer = source.match(/\bexport\s*\{([^}]*)\};\s*(?:\/\/# sourceMappingURL=[^\r\n]*\s*)?$/);
  if (!footer) throw incompatible(`${label}的导出声明不可识别。`);
  const result = new Map();
  for (const item of footer[1].split(',')) {
    const match = item.trim().match(/^([\w$]+)(?:\s+as\s+([\w$]+))?$/);
    if (!match || result.has(match[2] || match[1])) throw incompatible(`${label}的导出声明不唯一。`);
    result.set(match[2] || match[1], match[1]);
  }
  return result;
}

function requireExports(source, names, label) {
  const exports = exportsOf(source, label);
  const bindings = names.map(name => exports.get(name));
  if (bindings.some(binding => !binding) || new Set(bindings).size !== names.length) {
    throw incompatible(`${label}缺少已验证的导出契约 ${names.join('/')}。`);
  }
  return bindings;
}

const escapeRegex = value => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function requireInitializer(source, binding, label) {
  const name = escapeRegex(binding);
  if (!new RegExp(`function ${name}\\(\\)\\{return\\(${name}=`).test(source)) {
    throw incompatible(`${label}的初始化函数不可识别。`);
  }
}

function requireFunction(source, binding, label) {
  if (!new RegExp(`function ${escapeRegex(binding)}\\([\\w$]+\\)`).test(source)) {
    throw incompatible(`${label}的组件函数不可识别。`);
  }
}

function requireGetter(source, binding, marker, label) {
  // The installed build exports CommonJS module getters. Confirm that the
  // public alias resolves to the matching React factory, not another getter.
  const getter = new RegExp(`(?:^|[;,])${escapeRegex(binding)}=[\\w$]+\\(\\(\\([\\w$,]+\\)=>\\{([\\s\\S]{0,1800}?)\\}\\)\\)`).exec(source);
  const factory = getter?.[1].match(/\.exports=([\w$]+)\(\)/)?.[1];
  const start = factory ? new RegExp(`\\b${escapeRegex(factory)}=[\\w$]+\\(`).exec(source)?.index : undefined;
  if (start == null || start >= getter.index || !source.slice(start, getter.index).includes(marker)) {
    throw incompatible(`${label}的模块 getter 不符合已验证契约。`);
  }
}

const moduleSpecs = {
  dialog: { prefix: 'dialog', markers: ['dialogCloseLabel:', 'shouldIgnoreClickOutside:', 'codex-dialog-overlay'], exports: ['o', 'n', 'a'] },
  button: { prefix: 'button', markers: ['uniformAtMobile:', 'sizingLabels:'], exports: ['r', 't'] },
  input: { prefix: 'input', markers: ['native-autofill-in', 'data-has-start-adornment', 'inputClassName:'], exports: ['r', 'n'] },
};

const iconPrefixes = {
  folder: 'folder', file: 'file', changes: 'git_branch', chevronRight: 'chevron_right',
  arrowUp: 'arrow_up', root: 'folder_root', refresh: 'reload', search: 'search',
  check: 'check', clock: 'clock', arrowRight: 'arrow_right',
};

export async function readNativeUiAssets(extension) {
  try {
    if (typeof extension?.webviewDirectory !== 'string') throw incompatible('未提供原插件网页资源目录。');
    const assetsDirectory = path.join(extension.webviewDirectory, 'assets');
    const [html, files] = await Promise.all([
      fs.readFile(path.join(extension.webviewDirectory, 'index.html'), 'utf8'),
      fs.readdir(assetsDirectory),
    ]);
    const entry = unique([...html.matchAll(/src="\.\/assets\/(index-[\w-]+\.js)"/g)].map(match => match[1]), '原页面入口');
    const entrySource = await fs.readFile(path.join(assetsDirectory, entry), 'utf8');
    const initialNames = [...new Set([...entrySource.matchAll(/\bfrom\s*["'`]\.\/(app-initial-[\w-]+\.js)["'`]/g)].map(match => match[1]))];
    if (initialNames.length > 1) {
      return await readBundledNativeUi(extension);
    }
    const initial = unique(initialNames, 'React 入口');
    const initialSource = await fs.readFile(path.join(assetsDirectory, initial), 'utf8');
    const [react, client] = requireExports(initialSource, ['rS', 'gm'], 'React 入口');
    requireGetter(initialSource, react, 'react.transitional.element', 'React');
    requireGetter(initialSource, client, '.createRoot=function', 'ReactDOMClient');

    const result = { initial };
    const selectedSources = {};
    const candidates = files.filter(name => /^(?:dialog|button|input)-[\w-]+\.js$/.test(name));
    const sources = await Promise.all(candidates.map(async name => ({ name, source: await fs.readFile(path.join(assetsDirectory, name), 'utf8') })));
    for (const [kind, spec] of Object.entries(moduleSpecs)) {
      const selected = unique(sources.filter(({ name, source }) => name.startsWith(spec.prefix + '-') && spec.markers.every(marker => source.includes(marker))), `${kind} 组件`);
      const bindings = requireExports(selected.source, spec.exports, `${kind} 组件`);
      requireInitializer(selected.source, bindings[0], `${kind} 组件`);
      if (kind === 'input') {
        if (!new RegExp(`\\b${escapeRegex(bindings[1])}=[\\w$]+=>`).test(selected.source)) throw incompatible('input 的组件函数不可识别。');
      } else {
        for (const binding of bindings.slice(1)) requireFunction(selected.source, binding, `${kind} 组件`);
      }
      result[kind] = selected.name;
      selectedSources[kind] = selected.source;
    }

    const cssCandidates = files.filter(name => /^(?:dialog|input)-[\w-]+\.css$/.test(name));
    const css = await Promise.all(cssCandidates.map(async name => ({ name, source: await fs.readFile(path.join(assetsDirectory, name), 'utf8') })));
    result.styles = ['dialog', 'input'].map(kind => {
      const marker = kind === 'dialog' ? /`(_heightAnimated_[\w]+_\d+)`/ : /`(_Container_[\w]+_\d+)`/;
      const className = selectedSources[kind].match(marker)?.[1];
      if (!className) throw incompatible(`${kind} 的样式关联不可识别。`);
      return unique(css.filter(item => item.name.startsWith(kind + '-') && item.source.includes('.' + className)), `${kind} 样式`).name;
    });

    result.icons = await readIcons(files, assetsDirectory);
    return result;
  } catch (error) {
    if (error.code === 'native_ui_incompatible') throw error;
    throw incompatible(`无法读取原组件资源：${error.message}`);
  }
}

async function readIcons(files, assetsDirectory) {
  const icons = {};
  for (const [kind, prefix] of Object.entries(iconPrefixes)) {
    const pattern = new RegExp(`^${escapeRegex(prefix)}-[a-f0-9]+\\.svg$`);
    const candidates = await Promise.all(files.filter(name => pattern.test(name)).map(async name => ({ name, source: await fs.readFile(path.join(assetsDirectory, name), 'utf8') })));
    // One check asset is a coloured illustration; retain the monochrome
    // control icon. Other native SVGs are used as masks, preserving alpha.
    const icon = unique(candidates.filter(({ source }) => /<svg\b/.test(source)
      && (kind !== 'check' || source.includes('currentColor') && /viewBox="0 0 24 24"/.test(source))), `${kind} 图标`);
    icons[kind] = '/assets/' + icon.name;
  }
  return icons;
}
