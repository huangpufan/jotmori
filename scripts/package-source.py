"""Export the release allowlist from the Git index, using canonical blob bytes."""
from hashlib import sha256
import json
from pathlib import Path, PurePosixPath
from subprocess import check_output
from zipfile import ZIP_DEFLATED, ZipFile, ZipInfo

root = Path(__file__).resolve().parent.parent
roots = {
    'README.md', 'README_EN.md', 'CONTRIBUTING.md', 'SECURITY.md', 'LICENSE',
    'Cargo.toml', 'Cargo.lock', 'package.json', 'package-lock.json', 'index.html',
    'tsconfig.json', 'tsconfig.test.json', 'vite.config.ts', 'vitest.config.ts',
    'playwright.config.ts', '.gitignore',
}
trees = {'src', 'src-tauri', 'crates', 'tests', 'scripts', 'docs', 'SSOT', '.github', 'packaging'}
excluded = {'target', 'node_modules', 'dist', 'gen', '__pycache__', '.tools', '.test-data',
            'test-results', 'playwright-report', 'markdown-benchmark', 'feishu-benchmark'}
# Native screenshots can contain real notes. Only these synthetic fixtures are public.
screenshots = {f'artifacts/{name}.png' for name in
               ('light', 'dark', 'history', 'settings-dark', 'minimum-size')}


def allowed(name):
    path = PurePosixPath(name)
    return (name in roots or name in screenshots or
            (path.parts[0] in trees and excluded.isdisjoint(path.parts)
             and path.name != 'receipt.json'))


def write_entry(output, name, mode, data):
    entry = ZipInfo(f'jotmori-{version}/{name}', (2026, 1, 1, 0, 0, 0))
    entry.create_system = 3
    entry.external_attr = mode << 16
    output.writestr(entry, data, compress_type=ZIP_DEFLATED, compresslevel=9)


def blob(oid):
    return check_output(['git', 'cat-file', 'blob', oid], cwd=root)


files = {}
index = check_output(['git', 'ls-files', '-z', '--stage'], cwd=root)
for record in index.rstrip(b'\0').split(b'\0'):
    metadata, raw_name = record.split(b'\t', 1)
    name = raw_name.decode('utf-8')
    if allowed(name):
        mode, oid, stage = metadata.split()
        if stage != b'0' or mode not in {b'100644', b'100755'}:
            raise ValueError(f'Expected a resolved regular file: {name}')
        files[name] = (int(mode, 8), oid)

version = json.loads(blob(files['src-tauri/tauri.conf.json'][1]))['version']
archive = root / f'artifacts/jotmori-{version}-source.zip'
archive.parent.mkdir(exist_ok=True)
manifest = []
with ZipFile(archive, 'w') as output:
    for name, (mode, oid) in sorted(files.items()):
        data = blob(oid)
        write_entry(output, name, mode, data)
        manifest.append(f'{sha256(data).hexdigest()}  {name}\n')
    write_entry(output, 'source-files.sha256', 0o100644, ''.join(manifest).encode())
with ZipFile(archive) as output:
    if bad := output.testzip():
        raise ValueError(f'Invalid ZIP entry: {bad}')
archive.with_suffix('.zip.sha256').write_bytes(f'{sha256(archive.read_bytes()).hexdigest()}  {archive.name}\n'.encode())
print(f'{archive.relative_to(root)}: {len(files)} source/evidence files, {archive.stat().st_size} bytes')
