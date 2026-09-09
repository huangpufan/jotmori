#!/usr/bin/env bash
set -euo pipefail
# Tauri deliberately clears NSISDIR before invoking makensis. Restore it here
# for the project-local package layout, after Tauri's environment filtering.
project_root=$(cd "$(dirname "$(readlink -f "$0")")/.." && pwd)
export NSISDIR="$project_root/.tools/nsis/usr/share/nsis"
exec "$project_root/.tools/nsis/usr/bin/makensis" "$@"
