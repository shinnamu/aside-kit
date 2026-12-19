#!/usr/bin/env bash
set -euo pipefail
RUNTIME="${ASIDE_KIT_RUNTIME:-$(command -v node || command -v bun || true)}"
if [[ -z "$RUNTIME" ]]; then
  echo "edit.sh: node or bun is required" >&2
  exit 127
fi
exec "$RUNTIME" "$(dirname "$0")/slack.mjs" edit "$@"
