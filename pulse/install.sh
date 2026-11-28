#!/bin/bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" >/dev/null 2>&1 && pwd)"
EXT_ID=""
DRY_RUN=0
TARGET_DIR=""

usage() {
  cat <<'USAGE'
Usage: ./install.sh --ext-id <extension-id> [--dir <native-host-dir>] [--dry-run]

Installs com.asidepulse.host.json for Aside Browser.
The extension id is the 32-letter id shown by the browser after loading the unpacked extension.
USAGE
}

expand_home_path() {
  local value="$1"
  case "$value" in
    "~")
      printf '%s\n' "$HOME"
      ;;
    "~/"*)
      printf '%s/%s\n' "$HOME" "${value#"~/"}"
      ;;
    *)
      printf '%s\n' "$value"
      ;;
  esac
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --ext-id)
      [ $# -ge 2 ] || { echo "error: $1 requires a value" >&2; exit 2; }
      EXT_ID="${2:-}"
      shift 2
      ;;
    --dry-run)
      DRY_RUN=1
      shift
      ;;
    --dir)
      [ $# -ge 2 ] || { echo "error: $1 requires a value" >&2; exit 2; }
      TARGET_DIR="${2:-}"
      shift 2
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "unknown argument: $1" >&2
      usage >&2
      exit 2
      ;;
  esac
done

if [ -z "$EXT_ID" ]; then
  echo "error: --ext-id is required" >&2
  usage >&2
  exit 2
fi
if [[ ! "$EXT_ID" =~ ^[a-p]{32}$ ]]; then
  echo "error: extension id must be 32 letters in the a-p range" >&2
  exit 2
fi

if [ -z "$TARGET_DIR" ]; then
  TARGET_DIR="$HOME/Library/Application Support/Aside/NativeMessagingHosts"
fi
TARGET_DIR="$(expand_home_path "$TARGET_DIR")"

HOST_PATH="$ROOT/native-host/aside-pulse-host.mjs"
if [ ! -f "$HOST_PATH" ]; then
  echo "error: host not found: $HOST_PATH" >&2
  exit 1
fi

PLIST_TEMPLATE="$ROOT/com.asidepulse.daemon.plist.example"
if [ ! -f "$PLIST_TEMPLATE" ]; then
  echo "error: launchd plist template not found: $PLIST_TEMPLATE" >&2
  exit 1
fi

NODE_BIN="$(type -P node || true)"
if [ -z "$NODE_BIN" ] || [ ! -x "$NODE_BIN" ]; then
  echo "error: executable node not found in PATH" >&2
  exit 1
fi

TARGET_DIR="$(ASIDE_TARGET_DIR="$TARGET_DIR" node -e 'process.stdout.write(require("node:path").resolve(process.env.ASIDE_TARGET_DIR))')"
STATE_DIR="$(expand_home_path "${ASIDE_PULSE_STATE_DIR:-$HOME/.local/state/aside-pulse}")"
if [[ "$STATE_DIR" != /* ]]; then
  echo "error: ASIDE_PULSE_STATE_DIR must resolve to an absolute path" >&2
  exit 2
fi

WRAPPER_PATH="$TARGET_DIR/aside-pulse-host"
DAEMON_PATH="$ROOT/daemon/server.mjs"
LOCAL_PLIST_PATH="$ROOT/com.asidepulse.daemon.plist"

WRAPPER="$(ASIDE_NODE_BIN="$NODE_BIN" ASIDE_HOST_PATH="$HOST_PATH" ASIDE_STATE_DIR="$STATE_DIR" ASIDE_WORKMODE_CMD="${ASIDE_WORKMODE_CMD:-}" node - <<'NODE'
const q = String.fromCharCode(39);
const shq = (s) => q + String(s).split(q).join(q + "\\" + q + q) + q;
let out = "#!/bin/sh\n";
out += "export ASIDE_PULSE_STATE_DIR=" + shq(process.env.ASIDE_STATE_DIR) + "\n";
if (process.env.ASIDE_WORKMODE_CMD) {
  out += "export ASIDE_WORKMODE_CMD=" + shq(process.env.ASIDE_WORKMODE_CMD) + "\n";
}
out += "exec " + shq(process.env.ASIDE_NODE_BIN) + " " + shq(process.env.ASIDE_HOST_PATH) + " \"$@\"\n";
process.stdout.write(out);
NODE
)"

MANIFEST="$(ASIDE_HOST_PATH="$WRAPPER_PATH" ASIDE_EXT_ID="$EXT_ID" node - <<'NODE'
const payload = {
  name: 'com.asidepulse.host',
  description: 'Aside Pulse local status and control host',
  path: process.env.ASIDE_HOST_PATH,
  type: 'stdio',
  allowed_origins: [`chrome-extension://${process.env.ASIDE_EXT_ID}/`]
};
process.stdout.write(JSON.stringify(payload, null, 2) + '\n');
NODE
)"

PLIST="$(ASIDE_PLIST_TEMPLATE="$PLIST_TEMPLATE" ASIDE_NODE_BIN="$NODE_BIN" ASIDE_DAEMON_PATH="$DAEMON_PATH" ASIDE_STATE_DIR="$STATE_DIR" node - <<'NODE'
const fs = require('node:fs');
const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const replacements = new Map([
  ['__NODE_PATH__', esc(process.env.ASIDE_NODE_BIN)],
  ['__DAEMON_PATH__', esc(process.env.ASIDE_DAEMON_PATH)],
  ['__STATE_DIR__', esc(process.env.ASIDE_STATE_DIR)]
]);
let output = fs.readFileSync(process.env.ASIDE_PLIST_TEMPLATE, 'utf8');
for (const [placeholder, value] of replacements) {
  output = output.split(placeholder).join(value);
}
process.stdout.write(output);
NODE
)"

if [ "$DRY_RUN" -eq 1 ]; then
  echo "dry run: would create directory: $TARGET_DIR"
  echo "dry run: would write launcher: $WRAPPER_PATH"
  printf '%s\n' "$WRAPPER"
  echo "dry run: would write: $TARGET_DIR/com.asidepulse.host.json"
  printf '%s\n' "$MANIFEST"
  echo "dry run: would create state directory: $STATE_DIR"
  echo "dry run: would write launchd plist: $LOCAL_PLIST_PATH"
  printf '%s\n' "$PLIST"
  exit 0
fi

mkdir -p "$TARGET_DIR"
mkdir -p "$STATE_DIR"
chmod 700 "$STATE_DIR"
chmod +x "$HOST_PATH"
printf '%s\n' "$WRAPPER" > "$WRAPPER_PATH"
chmod +x "$WRAPPER_PATH"
printf '%s\n' "$MANIFEST" > "$TARGET_DIR/com.asidepulse.host.json"
printf '%s\n' "$PLIST" > "$LOCAL_PLIST_PATH"
chmod 600 "$LOCAL_PLIST_PATH"

echo "installed native host manifest: $TARGET_DIR/com.asidepulse.host.json"
echo "wrote launchd plist: $LOCAL_PLIST_PATH"
echo "start the daemon with: node \"$ROOT/daemon/server.mjs\""
