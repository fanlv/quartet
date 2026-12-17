#!/usr/bin/env bash
# Build the sophia-cli binary into skill/workflow/bin/.
#
# Run from anywhere; paths are resolved relative to this script. Requires the
# Go toolchain and the Sophia checkout (the CLI lives at cmd/sophia-cli and
# reuses the repo's backend/types/model package). The skill drives `sophia-cli
# workflow <...>`.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# skill/workflow -> skill -> repo root
REPO_ROOT="$(cd "$SCRIPT_DIR/../.." && pwd)"
OUT="$SCRIPT_DIR/bin/sophia-cli"

mkdir -p "$SCRIPT_DIR/bin"
cd "$REPO_ROOT"
go build -o "$OUT" ./cmd/sophia-cli
echo "built $OUT"
