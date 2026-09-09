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
  ln -sfn ../../scripts/makensis-local.sh .tools/bin/makensis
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
npm ci
npm run tauri -- build --runner cargo-xwin --target x86_64-pc-windows-msvc --bundles nsis -- --locked
node scripts/collect-installer.mjs
