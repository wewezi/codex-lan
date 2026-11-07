import fs from 'node:fs/promises';
import { Resvg } from '@resvg/resvg-js';

const directory = new URL('../browser/app-icons/', import.meta.url);
const source = await fs.readFile(new URL('icon-source.svg', directory), 'utf8');

for (const size of [192, 512, 180]) {
  // Preserve the original SVG and the existing 14% margin on each side.
  const canvas = `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 24 24">`
    + `<g transform="translate(3.36 3.36) scale(0.72)">${source}</g></svg>`;
  const image = new Resvg(canvas, { background: '#1f1f1f', font: { loadSystemFonts: false } }).render();
  const name = size === 180 ? 'apple-touch-icon.png' : `icon-${size}.png`;
  await fs.writeFile(new URL(name, directory), image.asPng());
  console.log(`已生成 browser/app-icons/${name}（${size}×${size}）。`);
}
