"""Package only project sources and checked screenshots, excluding machine state."""
from hashlib import sha256
import json
from pathlib import Path
from zipfile import ZipFile, ZIP_DEFLATED

root = Path(__file__).resolve().parent.parent
version = json.loads((root / 'src-tauri/tauri.conf.json').read_text())['version']
archive = root / f'artifacts/jotmori-{version}-source.zip'
files = [root / name for name in [
    'README.md', 'LICENSE', 'Cargo.toml', 'Cargo.lock', 'package.json', 'package-lock.json',
    'index.html', 'tsconfig.json', 'vite.config.ts', 'vitest.config.ts', 'playwright.config.ts', '.gitignore',
]]
for folder in ['src', 'src-tauri', 'crates', 'tests', 'scripts', 'docs', '.github']:
    files.extend(p for p in (root / folder).rglob('*') if p.is_file()
                 and '__pycache__' not in p.parts and 'gen' not in p.parts)
# Explicit public allowlist: native verification screenshots can contain real notes.
public_screenshots = ['light.png', 'dark.png', 'history.png', 'settings-dark.png', 'minimum-size.png']
files.extend(root / 'artifacts' / name for name in public_screenshots)
files = sorted(set(files))
manifest = ''.join(f'{sha256(file.read_bytes()).hexdigest()}  {file.relative_to(root).as_posix()}\n' for file in files)
with ZipFile(archive, 'w', compression=ZIP_DEFLATED, compresslevel=9) as output:
    for file in files:
        output.write(file, f'jotmori-{version}/{file.relative_to(root).as_posix()}')
    output.writestr(f'jotmori-{version}/source-files.sha256', manifest)
with ZipFile(archive) as output:
    assert output.testzip() is None
    assert not any('/artifacts/windows-' in name for name in output.namelist())
    assert all('node_modules/' not in name and '/target/' not in name and '/.tools/' not in name for name in output.namelist())
archive.with_suffix('.zip.sha256').write_text(f'{sha256(archive.read_bytes()).hexdigest()}  {archive.name}\n')
print(f'{archive.relative_to(root)}: {len(files)} source/evidence files, {archive.stat().st_size} bytes')
