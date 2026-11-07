import { listInstalledExtensions } from '../../lib/backend.mjs';
import { selectCompatibleExtension } from '../../lib/extension-compat.mjs';

// Only checks that depend on actual installed plugin assets may use this helper.
// Missing installations are optional; broken or incompatible installations are
// test failures, so an upstream contract change cannot silently become a skip.
export async function installedExtension(t, { compatible = false } = {}) {
  const candidates = await listInstalledExtensions({ includeIncomplete: true });
  if (!candidates.length) {
    t.skip('Requires an installed Codex VS Code extension; unit tests use local fixtures.');
    return null;
  }
  if (compatible) return selectCompatibleExtension(candidates, { stateFile: null });
  const extension = candidates.sort((left, right) => (right.modified ?? 0) - (left.modified ?? 0)
    || right.version.localeCompare(left.version, undefined, { numeric: true }))[0];
  if (extension.discoveryError) throw new Error(extension.discoveryError);
  return extension;
}
