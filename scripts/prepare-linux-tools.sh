#!/usr/bin/env bash
# Ubuntu/Debian, without sudo: unpack real host build packages into .tools.
# Tauri CLI 2 also resolves the Linux tray library while assembling Windows bundle settings.
set -euo pipefail
cd "$(dirname "$0")/.."
mkdir -p .tools/packages .tools/linux-deps .tools/nsis
mapfile -t development_packages < <(apt-cache depends --recurse --no-recommends --no-suggests --no-conflicts --no-breaks --no-replaces --no-enhances libayatana-appindicator3-dev | awk '/^[a-zA-Z0-9][^ ]*-dev$/ { print }' | sort -u)
(
  cd .tools/packages
  apt-get download nsis nsis-common libayatana-appindicator3-1 "${development_packages[@]}"
)
for package in .tools/packages/*.deb; do
  if [[ "$package" == */nsis_* || "$package" == */nsis-common_* ]]; then
    dpkg-deb -x "$package" .tools/nsis
  else
    dpkg-deb -x "$package" .tools/linux-deps
  fi
done
printf '%s\n' 'Host build packages are in .tools. Use scripts/build-windows-cross.sh.'
