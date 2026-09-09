import { mkdtemp, copyFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
const temp = await mkdtemp(join(tmpdir(), 'suishouji-icons-'));
try {
  const result = spawnSync(process.execPath, ['node_modules/@tauri-apps/cli/tauri.js', 'icon', 'scripts/icon.svg', '--output', temp], { stdio: 'inherit' });
  if (result.status !== 0) throw new Error('Icon generation failed');
  for (const name of ['32x32.png', '128x128.png', 'icon.ico']) await copyFile(join(temp, name), join('src-tauri/icons', name));
} finally { await rm(temp, { recursive: true, force: true }); }
