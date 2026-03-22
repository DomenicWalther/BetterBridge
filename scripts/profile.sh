#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

echo "When Firefox Profiler opens after you quit the app, move that tab to your second monitor"
echo "before sampling finishes so you can keep using the app on the primary display."
echo ""

APP_BIN="$ROOT/src-tauri/target/profiling/betterbridge"

if cargo --list 2>/dev/null | grep -q '^tauri '; then
  (cd "$ROOT/src-tauri" && cargo tauri build --no-bundle -- --profile profiling)
else
  (cd "$ROOT" && bun run tauri build --no-bundle -- --profile profiling)
fi

if [[ ! -x "$APP_BIN" ]]; then
  echo "Expected profiling binary not found or not executable: $APP_BIN" >&2
  exit 1
fi

exec samply record "$APP_BIN"
