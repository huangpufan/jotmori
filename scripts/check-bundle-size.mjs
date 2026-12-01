import { readdir, readFile } from 'node:fs/promises';
import { gzipSync } from 'node:zlib';

const assets = new URL('../dist/assets/', import.meta.url);
const files = await readdir(assets);
// Vite reports decimal kB. Sum chunks so splitting a bundle cannot bypass the budget.
for (const [extension, rawLimit, gzipLimit] of [['js', 320_000, 105_000], ['css', 35_000, 10_000]]) {
  const chunks = files.filter(name => name.endsWith('.' + extension)).sort();
  if (!chunks.length) throw Error(`Missing built .${extension} assets`);
  let raw = 0, gzip = 0;
  for (const name of chunks) {
    const content = await readFile(new URL(name, assets));
    const compressed = gzipSync(content).length;
    console.log(`${name}: raw ${content.length} B, gzip ${compressed} B`);
    raw += content.length;
    gzip += compressed;
  }
  console.log(`${extension} total: raw ${raw}/${rawLimit} B, gzip ${gzip}/${gzipLimit} B`);
  if (raw > rawLimit || gzip > gzipLimit) process.exitCode = 1;
}
