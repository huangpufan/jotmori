# Contributing to Jotmori

## Run the checks

Use Node.js 24 (the CI version), npm and stable Rust. From the repository root, install the locked dependencies and check the frontend, tests and SQLite store.

```sh
npm ci
npm run check
npm run typecheck:tests
rustup component add rustfmt clippy
cargo fmt --all -- --check
cargo clippy -p notes-core --all-targets -- -D warnings
```

For changes to Markdown editing or document interactions, install Chromium and run the browser suites. Both exercise the editor against a Rust/SQLite test bridge.

```sh
npx playwright install chromium
npm run benchmark:markdown
npm run benchmark:feishu
```

On Windows, use the MSVC Rust toolchain, Visual Studio C++ Build Tools, a Windows SDK and WebView2. Run `cargo clippy -p jotmori --all-targets --locked -- -D warnings` for desktop changes. On Linux or WSL, cross-build the x64 NSIS installer with `bash scripts/build-windows-cross.sh` after setting up cargo-xwin, LLVM, Clang, NSIS and host tray libraries. The script writes the installer and checksum under `artifacts/`. Set `FORCE_NPM_CI=1` for a fresh dependency install. [Build workflow](.github/workflows/windows.yml) · [Windows build procedure](SSOT/process.md)

## Report or fix a bug

Open a bug report with the tag or commit, Windows build, WebView2 version, precise actions, expected result and observed result. Use a new note containing invented text. Include only synthetic notes, screenshots and logs. Keep personal databases, clipboard contents, backup archives and account paths private. Report security concerns through the private channel. [Security policy](SECURITY.md)

For a regression, add the smallest failing example beside the behavior it exercises. Use a Vitest `tests/*.test.ts` case for editor logic, an existing Playwright spec for typing, focus, saving or reopening, or a `crates/notes-core/tests/` case with a temporary database for persistence. Run the case before and after the fix. If you add a browser spec, register it with the appropriate benchmark so the coverage check can discover it. In the PR, describe what a user can observe and list the checks you ran.

## Prepare distribution files

From a clean release checkout, run `python3 scripts/package-source.py` to export the allowed files from the Git index. The ZIP includes its per-file checksum manifest. The adjacent `.zip.sha256` identifies the archive. For a new installer, download the tagged asset and verify its size and SHA-256 before updating package-manager versions, URLs and hashes. [Scoop manifest](packaging/scoop/jotmori.json) · [WinGet template](packaging/winget/README.md)
