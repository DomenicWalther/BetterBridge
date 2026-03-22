#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

echo "Noisier than scripts/profile.sh — use for quick iteration. Ctrl+C stops samply first."
echo ""

cleanup() {
  if [[ -n "${DEV_PID:-}" ]]; then
    kill "$DEV_PID" 2>/dev/null || true
  fi
}
trap cleanup EXIT INT TERM

if cargo --list 2>/dev/null | grep -q '^tauri '; then
  (cd "$ROOT/src-tauri" && cargo tauri dev) &
else
  (cd "$ROOT" && bun run tauri dev) &
fi
DEV_PID=$!

# Wait for the dev Rust binary (path appears in argv) so samply attaches to the app, not cargo.
PID=""
for _ in $(seq 1 240); do
  PID=$(pgrep -f 'src-tauri/target/debug/betterbridge' | head -1 || true)
  if [[ -n "${PID:-}" ]]; then
    echo "Attaching samply to PID $PID (Ctrl+C stops sampling; dev server may exit)"
    samply record --pid "$PID" || true
    break
  fi
  sleep 0.5
done

if [[ -z "${PID:-}" ]]; then
  echo "Timed out waiting for src-tauri/target/debug/betterbridge — is the dev build still compiling?" >&2
  cleanup
  exit 1
fi

wait "$DEV_PID" || true
