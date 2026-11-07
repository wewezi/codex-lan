import { readBrowserBridge } from '../../lib/browser-assets.mjs';

// The VM boots the same synchronous snapshot served to real browsers.
export const { source: browserSource } = await readBrowserBridge({ directory: process.env.CODEX_TEST_BROWSER_DIRECTORY });
