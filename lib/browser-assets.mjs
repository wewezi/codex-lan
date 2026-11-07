import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';

export const browserBridgeFiles = Object.freeze([
  'draft-state.js', 'attachment-state.js', 'connection.js', 'app-install.js', 'workspace-picker.js', 'project-tools.js', 'ui.js', 'native-navigation.js', 'bridge.js',
]);
export const browserNativeUiFiles = Object.freeze([
  'native-ui.mjs', 'native-workspace.mjs', 'native-project-tools.mjs', 'native-install.mjs',
]);

// These classic scripts must initialize before the installed renderer runs.
// Serving one snapshot avoids asynchronous module loading and mixed versions.
export async function readBrowserBridge({ directory = fileURLToPath(new URL('../browser/', import.meta.url)) } = {}) {
  const files = [...browserBridgeFiles, ...browserNativeUiFiles];
  const sources = await Promise.all(files.map(file => fs.readFile(path.join(directory, file), 'utf8')));
  const source = sources.slice(0, browserBridgeFiles.length)
    .map((content, index) => `\n/* Codex local browser: ${browserBridgeFiles[index]} */\n${content}\n;`).join('\n');
  // Keep native ES modules out of the classic bootstrap, but serve and version
  // both from the same startup snapshot. An upgrade cannot mix their bytes.
  const nativeUi = Object.freeze(Object.fromEntries(browserNativeUiFiles
    .map((file, index) => [file, sources[browserBridgeFiles.length + index]])));
  const fingerprint = createHash('sha256').update(source);
  for (const file of browserNativeUiFiles) fingerprint.update('\0').update(file).update('\0').update(nativeUi[file]);
  return { source, nativeUi, fingerprint: fingerprint.digest('hex'), files: [...browserBridgeFiles] };
}
