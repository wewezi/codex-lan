// Keep the installed renderer's route, providers and diff component. Only its
// standalone project view needs a threadless, read-only variant.
import { tokenizer } from 'acorn';
import { parseAsset } from './extension-assets.mjs';
export const nativeDiffPagePattern = /^editor-diff-page-[a-zA-Z0-9_-]+\.js$/;

const dataGuard = 'if(i?.unifiedDiff&&i.conversationId)';
const fileWrapper = 'function Ae(e){let t=(0,j.c)(6),n,r;t[0]===e?(n=t[1],r=t[2]):({initialOpen:n,...r}=e,t[0]=e,t[1]=n,t[2]=r);let[i,a]=(0,M.useState)(n),o;return t[3]!==i||t[4]!==r?(o=(0,N.jsx)(S,{...r,open:i,onOpenChange:a}),t[3]=i,t[4]=r,t[5]=o):o=t[5],o}';
const readOnlyWrapper = 'function Ae(e){let t=(0,j.c)(7),n,r;t[0]===e?(n=t[1],r=t[2]):({initialOpen:n,...r}=e,t[0]=e,t[1]=n,t[2]=r);let[i,a]=(0,M.useState)(n),o,codexWebReadOnlyProjectDiff=ie().state?.readOnlyProjectDiff===true;return t[3]!==i||t[4]!==r||t[6]!==codexWebReadOnlyProjectDiff?(o=(0,N.jsx)(S,{...r,...(codexWebReadOnlyProjectDiff?{enableComments:false,allowCommentDrafts:false,disableNewCommentDrafts:true,loadFullContent:false,loadDiffFiles:false,fullContentNextFallbackToDisk:false,showHunkActions:false,showFileActions:false,disableNativeContextMenu:true,richPreviewEnabled:false}:{}),open:i,onOpenChange:a}),t[3]=i,t[4]=r,t[5]=o,t[6]=codexWebReadOnlyProjectDiff):o=t[5],o}';

function requireUnique(source, marker, label) {
  const position = source.indexOf(marker);
  if (position < 0 || source.indexOf(marker, position + marker.length) >= 0) {
    const error = new Error(`原插件 Diff 页面结构不兼容：${label}，请检查插件版本。`);
    error.code = 'native_diff_incompatible';
    throw error;
  }
}

export function adaptNativeDiffPage(source) {
  if (typeof source !== 'string') throw new TypeError('Diff 页面源码必须是字符串。');
  if (!source.includes(dataGuard)) return adaptBundledDiff(source);
  // Fail closed when a plugin update changes either contract. Never guess at
  // another component or return a partly adapted renderer.
  requireUnique(source, dataGuard, '未找到唯一的数据校验入口');
  requireUnique(source, fileWrapper, '未找到唯一的文件组件入口');
  return source.replace(dataGuard, 'if(i?.unifiedDiff&&(i.conversationId||i.readOnlyProjectDiff===true))')
    .replace(fileWrapper, readOnlyWrapper);
}

function rename(source, names) {
  const tokens = tokenizer(source, { ecmaVersion: 'latest' });
  let result = '', offset = 0;
  for (let token = tokens.getToken(); token.type.label !== 'eof'; token = tokens.getToken()) {
    if (token.type.label !== 'name' || !Object.hasOwn(names, token.value)) continue;
    result += source.slice(offset, token.start) + names[token.value];
    offset = token.end;
  }
  return result + source.slice(offset);
}

function adaptBundledDiff(source) {
  // A public entry shim delegates to the implementation chunk. That chunk is
  // adapted separately when served in the same versioned module graph.
  if (/from["']\.\/editor-diff-page-[\w-]+\.js["']/.test(source)
    && /export\{[\w$]+ as EditorDiffPage\}/.test(source) && source.length < 1000) return source;
  const guard = /if\(([\w$]+)\?\.unifiedDiff&&\1\.conversationId\)/.exec(source);
  requireUnique(source, guard?.[0] ?? dataGuard, '未找到唯一的数据校验入口');
  const body = parseAsset(source).body;
  const wrappers = body.filter(node => node.type === 'FunctionDeclaration'
    && source.slice(node.start, node.end).includes('initialOpen:')
    && source.slice(node.start, node.end).includes('.useState)'));
  if (wrappers.length !== 1) { requireUnique('', fileWrapper, '未找到唯一的文件组件入口'); }
  const wrapper = source.slice(wrappers[0].start, wrappers[0].end);
  const head = /^function ([\w$]+)\(([\w$]+)\)\{let ([\w$]+)=\(0,([\w$]+)\.c\)\(6\),([\w$]+),([\w$]+);/.exec(wrapper);
  const state = /let\[([\w$]+),([\w$]+)\]=\(0,([\w$]+)\.useState\)\([\w$]+\),([\w$]+);/.exec(wrapper);
  const jsx = /=\(0,([\w$]+)\.jsx\)\(([\w$]+),/.exec(wrapper);
  const guardNode = body.find(node => node.start <= guard.index && guard.index < node.end);
  const guardSource = guardNode && source.slice(guardNode.start, guardNode.end);
  const location = /([\w$]+)\.state/.exec(guardSource ?? '')?.[1];
  const getter = location && new RegExp(`\\b${location.replaceAll('$', '\\$')}=([\\w$]+)\\(\\)`).exec(guardSource)?.[1];
  if (!head || !state || !jsx || !getter) requireUnique('', fileWrapper, '文件组件或路由接口发生变化');
  const names = { Ae: head[1], e: head[2], t: head[3], j: head[4], n: head[5], r: head[6],
    i: state[1], a: state[2], M: state[3], o: state[4], N: jsx[1], S: jsx[2], ie: 'codexWebReadDiffLocation' };
  const expected = rename(fileWrapper, names);
  requireUnique(source, expected, '文件组件接口发生变化');
  const value = guard[1];
  return source.replace(guard[0], `if(${value}?.unifiedDiff&&(${value}.conversationId||${value}.readOnlyProjectDiff===true))`)
    .replace(expected, rename(readOnlyWrapper, names))
    + `\nfunction codexWebReadDiffLocation(){return ${getter}();}\n`;
}
