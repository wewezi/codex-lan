import fs from 'node:fs/promises';
import path from 'node:path';
import { assetExports, parseAsset, readEntryAssets } from './extension-assets.mjs';

const textOf = (source, node) => source.slice(node.start, node.end);
const escape = value => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
function unique(values, label) {
  if (values.length !== 1) throw new Error(`${label}需要唯一资源，实际找到 ${values.length} 个。`);
  return values[0];
}

export async function readBundledNativeUi(extension) {
  const entries = await readEntryAssets(extension);
  const directory = path.join(extension.webviewDirectory, 'assets');
  const entrySource = unique([...entries].filter(([file]) => /^index-/.test(file)), '页面入口')[1];
  const client = unique([...new Set([...entrySource.matchAll(/["'`]\.\/(client-[\w-]+\.js)["'`]/g)]
    .map(match => match[1]))], 'ReactDOMClient');
  entries.set(client, await fs.readFile(path.join(directory, client), 'utf8'));
  const modules = [...entries].filter(([, source]) => ['react.transitional.element', '.createRoot=function', 'uniformAtMobile:']
    .some(marker => source.includes(marker))).map(([file, source]) => ({ file, source, body: parseAsset(source).body, exports: assetExports(source) }));

  function getter(markers, label) {
    const matches = [];
    for (const module of modules) {
      const declarations = module.body.flatMap(node => node.declarations ?? []);
      for (const factory of declarations.filter(node => markers.every(marker => textOf(module.source, node).includes(marker)))) {
        for (const declaration of declarations.filter(node => module.exports.has(node.id.name)
          && textOf(module.source, node).includes(`.exports=${factory.id.name}()`))) {
          matches.push({ file: module.file, export: module.exports.get(declaration.id.name), getter: true });
        }
      }
    }
    return unique(matches, label);
  }

  function component(markers, label, { wrapper = false, initializedArrow = false } = {}) {
    const candidates = modules.flatMap(module => module.body.filter(node => node.type === 'FunctionDeclaration'
      && (wrapper || module.exports.has(node.id.name))
      && markers.every(marker => textOf(module.source, node).includes(marker))).map(node => ({ module, node })));
    const { module, node } = unique(candidates, label);
    const body = textOf(module.source, node);
    let binding = node.id.name;
    let initializer;
    if (initializedArrow) {
      binding = unique([...body.matchAll(/([\w$]+)=[\w$]+=>/g)].map(match => match[1])
        .filter(name => module.exports.has(name)), `${label}导出`);
      initializer = node;
    } else {
      if (wrapper) {
        binding = unique(module.body.filter(candidate => candidate.type === 'FunctionDeclaration'
          && candidate.end - candidate.start < 300 && module.exports.has(candidate.id.name)
          && textOf(module.source, candidate).includes(`(${binding},{...`)), `${label}包装组件`).id.name;
      }
      initializer = module.body.slice(module.body.indexOf(node) + 1).find(candidate => candidate.type === 'FunctionDeclaration'
        && new RegExp(`^function ${escape(candidate.id.name)}\\(\\)\\{return\\(`).test(textOf(module.source, candidate)));
    }
    if (!module.exports.has(binding) || !initializer || !module.exports.has(initializer.id.name)) {
      throw new Error(`${label}缺少已验证的导出契约。`);
    }
    return { file: module.file, export: module.exports.get(binding), initialize: module.exports.get(initializer.id.name) };
  }

  const bindings = {
    React: getter(['react.transitional.element', '.useState=function', '.createElement=function'], 'React'),
    ReactDOMClient: getter(['.createRoot=function'], 'ReactDOMClient'),
    Dialog: component(['dialogCloseLabel:', 'shouldIgnoreClickOutside:', 'contentPosition:'], 'dialog'),
    DialogTitle: component(['promotionalTitle', 'expressiveBeaconTitle'], 'DialogTitle'),
    Button: component(['uniformAtMobile:', 'sizingLabels:', 'loading:'], 'button', { wrapper: true }),
    Input: component(['inputClassName:', 'startAdornment:', 'onAutofill:'], 'input', { initializedArrow: true }),
  };
  const navigationModule = unique(modules.filter(module => module.source.includes('navigateToLocalConversation:')
    && module.source.includes('prepareNavigation:')), '页面路由');
  const navigationInitializer = unique(navigationModule.body.filter(node => node.type === 'FunctionDeclaration'
    && /[\w$]+=\{navigate:[\w$]+,navigateToLocalConversation:[\w$]+,prepareNavigation:[\w$]+\}/
      .test(textOf(navigationModule.source, node))), '页面路由初始化');
  const navigationSource = textOf(navigationModule.source, navigationInitializer);
  const defaults = /([\w$]+)=\{navigate:[\w$]+,navigateToLocalConversation:[\w$]+,prepareNavigation:[\w$]+\}/.exec(navigationSource)?.[1];
  const signal = defaults && new RegExp(`([\\w$]+)=[\\w$]+\\([\\w$]+,${escape(defaults)}\\)`).exec(navigationSource)?.[1];
  const navigation = { file: navigationModule.file, initialize: navigationModule.exports.get(navigationInitializer.id.name),
    export: navigationModule.exports.get(signal) };
  if (!navigation.initialize || !navigation.export) throw new Error('页面路由导出契约不可识别。');
  const html = await fs.readFile(path.join(extension.webviewDirectory, 'index.html'), 'utf8');
  const styles = [...new Set([...html.matchAll(/href="\.\/assets\/([^"?#]+\.css)"/g)].map(match => match[1]))];
  if (!styles.length) throw new Error('原生组件样式缺失。');
  const iconNames = { folder: 'folder-light-16', file: 'document-light-16', changes: 'branch-light-16',
    chevronRight: 'chevron-right-md-light-16', arrowUp: 'arrow-up-lg-light-16', root: 'folder-on-folder-light-16',
    refresh: 'arrows-clockwise-rotate-lg-light-16', search: 'magnifying-glass-lg-light-16',
    check: 'checkmark-lg-light-16', clock: 'clock-light-16', arrowRight: 'arrow-right-lg-light-16' };
  const icons = {};
  for (const [kind, name] of Object.entries(iconNames)) {
    const descriptors = modules.flatMap(module => module.body.filter(node => node.type === 'FunctionDeclaration'
      && textOf(module.source, node).includes(`name:\`${name}\``)).map(node => textOf(module.source, node)));
    const descriptor = unique(descriptors, `${kind} 图标`);
    const viewBox = /viewBox:`([^`]+)`/.exec(descriptor)?.[1];
    const body = /body:`([^`]+)`/.exec(descriptor)?.[1];
    if (!viewBox || !body || body.includes('${') || !body.includes('currentColor')) throw new Error(`${kind} 图标描述不可识别。`);
    icons[kind] = `data:image/svg+xml;base64,${Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="${viewBox}">${body}</svg>`).toString('base64')}`;
  }
  return { initial: bindings.React.file, dialog: bindings.Dialog.file, button: bindings.Button.file,
    input: bindings.Input.file, bindings, navigation, styles, icons };
}
