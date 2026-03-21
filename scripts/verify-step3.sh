#!/usr/bin/env bash
# Step 3 (thumbnail pipeline) — automated verification: Rust + frontend tests.
# Invoke by path from any cwd, e.g. ./scripts/verify-step3.sh or /path/to/repo/scripts/verify-step3.sh
# Frontend: prefers `bun run test`; `npm run test` is equivalent (vitest run).

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
cd "$REPO_ROOT"

rust_ok=0
frontend_ok=0

echo "==> Rust: cargo test (src-tauri/)"
if (cd "$REPO_ROOT/src-tauri" && cargo test); then
  echo "PASS: cargo test"
  rust_ok=1
else
  echo "FAIL: cargo test"
fi

if command -v bun >/dev/null 2>&1; then
  frontend_cmd=(bun run test)
else
  frontend_cmd=(npm run test)
fi

echo ""
echo "==> Frontend: ${frontend_cmd[*]}"
if "${frontend_cmd[@]}"; then
  echo "PASS: ${frontend_cmd[*]}"
  frontend_ok=1
else
  echo "FAIL: ${frontend_cmd[*]}"
fi

echo ""
if [[ "$rust_ok" -eq 1 && "$frontend_ok" -eq 1 ]]; then
  echo "PASS: verify-step3 (all checks succeeded)"
  exit 0
fi

echo "FAIL: verify-step3 (one or more checks failed)"
exit 1
