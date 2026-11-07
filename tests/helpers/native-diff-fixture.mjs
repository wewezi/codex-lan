// A minimal synthetic module matching the adapter's input contract. This keeps
// behavior and HTTP routing checks independent of proprietary plugin assets.
export const nativeDiffFixtureName = 'editor-diff-page-fixture.js';
export const nativeDiffFixtureSource = [
  'function Ae(e){let t=(0,j.c)(6),n,r;t[0]===e?(n=t[1],r=t[2]):({initialOpen:n,...r}=e,t[0]=e,t[1]=n,t[2]=r);let[i,a]=(0,M.useState)(n),o;return t[3]!==i||t[4]!==r?(o=(0,N.jsx)(S,{...r,open:i,onOpenChange:a}),t[3]=i,t[4]=r,t[5]=o):o=t[5],o}',
  'function A(){let i=ie().state;if(i?.unifiedDiff&&i.conversationId)return i.unifiedDiff;return null}',
  'function O(){return A()}export{O as EditorDiffPage};',
].join('');
