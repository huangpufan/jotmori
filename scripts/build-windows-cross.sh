#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
# Tauri supports the MSVC target; cargo-xwin supplies the Windows SDK/CRT.
# Ubuntu's LLVM tools may live in a versioned directory rather than PATH.
if ! command -v llvm-lib >/dev/null; then
  for llvm_dir in /usr/lib/llvm-*/bin; do
    if [[ -x "$llvm_dir/llvm-lib" ]]; then export PATH="$llvm_dir:$PATH"; fi
  done
fi
if [[ -x .tools/nsis/usr/bin/makensis ]]; then
  mkdir -p .tools/bin
  if [[ ! .tools/bin/makensis -ef scripts/makensis-local.sh ]]; then
    ln -sfnT ../../scripts/makensis-local.sh .tools/bin/makensis
  fi
  export PATH="$PWD/.tools/bin:$PATH"
fi
if [[ -d .tools/linux-deps/usr/lib/x86_64-linux-gnu/pkgconfig ]]; then
  export PKG_CONFIG_PATH="$PWD/.tools/linux-deps/usr/lib/x86_64-linux-gnu/pkgconfig:$PWD/.tools/linux-deps/usr/share/pkgconfig${PKG_CONFIG_PATH:+:$PKG_CONFIG_PATH}"
  export PKG_CONFIG_SYSROOT_DIR="$PWD/.tools/linux-deps"
fi
if ! PKG_CONFIG_ALLOW_SYSTEM_LIBS=1 pkg-config --libs-only-L ayatana-appindicator3-0.1 >/dev/null 2>&1; then
  echo "Missing host tray development packages. On Ubuntu run scripts/prepare-linux-tools.sh or install libayatana-appindicator3-dev." >&2
  exit 1
fi
for required in cargo-xwin llvm-lib llvm-rc clang makensis; do
  command -v "$required" >/dev/null || { echo "Missing build prerequisite: $required" >&2; exit 1; }
done
# Cargo and the collector may run from different working directories.
if [[ -n "${CARGO_TARGET_DIR:-}" && "$CARGO_TARGET_DIR" != /* ]]; then
  export CARGO_TARGET_DIR="$PWD/$CARGO_TARGET_DIR"
fi
stamp=node_modules/.jotmori-lock.sha256
lock_hash=$(sha256sum package-lock.json)
node_version=$(node --version)
npm_version=$(npm --version)
fingerprint="$lock_hash $node_version $npm_version"
if [[ "${FORCE_NPM_CI:-0}" == 1 || ! -f "$stamp" || "$(< "$stamp")" != "$fingerprint" ]]; then
  rm -f "$stamp"
  npm ci
  printf '%s\n' "$fingerprint" > "$stamp"
fi
npm run tauri -- build --runner cargo-xwin --target x86_64-pc-windows-msvc --bundles nsis -- --locked
node scripts/collect-installer.mjs
