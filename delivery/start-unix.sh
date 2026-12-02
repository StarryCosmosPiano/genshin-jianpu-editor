#!/bin/sh
set -eu
YUANQIN_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
YUANQIN_NODE="$YUANQIN_DIR/runtime/node"
if [ ! -x "$YUANQIN_NODE" ]; then
  if command -v node >/dev/null 2>&1; then
    YUANQIN_NODE=$(command -v node)
  else
    printf '%s\n' 'Node.js 18+ is required on macOS/Linux. The Windows node.exe cannot run here.' >&2
    exit 1
  fi
fi
exec "$YUANQIN_NODE" "$YUANQIN_DIR/portable-server.mjs" "$@"
