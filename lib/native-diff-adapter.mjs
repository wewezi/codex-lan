// Keep the installed renderer's route, providers and diff component. Only its
// standalone project view needs a threadless, read-only variant.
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
  // Fail closed when a plugin update changes either contract. Never guess at
  // another component or return a partly adapted renderer.
  requireUnique(source, dataGuard, '未找到唯一的数据校验入口');
  requireUnique(source, fileWrapper, '未找到唯一的文件组件入口');
  return source.replace(dataGuard, 'if(i?.unifiedDiff&&(i.conversationId||i.readOnlyProjectDiff===true))')
    .replace(fileWrapper, readOnlyWrapper);
}
