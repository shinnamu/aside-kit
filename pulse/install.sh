#!/bin/bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" >/dev/null 2>&1 && pwd)"
EXT_ID=""
DRY_RUN=0
TARGET_DIR=""
INSTALL_POWER=0
UNINSTALL=0

usage() {
  cat <<'USAGE'
Usage: ./install.sh --ext-id <extension-id> [--dir <native-host-dir>] [--dry-run] [--install-power]
       ./install.sh --install-power [--dry-run]
       ./install.sh --uninstall [--dir <native-host-dir>] [--dry-run]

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
    --install-power)
      INSTALL_POWER=1
      shift
      ;;
    --uninstall)
      UNINSTALL=1
      shift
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

if [ -z "$TARGET_DIR" ]; then
  TARGET_DIR="$HOME/Library/Application Support/Aside/NativeMessagingHosts"
fi
TARGET_DIR="$(expand_home_path "$TARGET_DIR")"
STATE_DIR="$(expand_home_path "${ASIDE_PULSE_STATE_DIR:-$HOME/.local/state/aside-pulse}")"
if [[ "$STATE_DIR" != /* ]]; then
  echo "error: ASIDE_PULSE_STATE_DIR must resolve to an absolute path" >&2
  exit 2
fi

install_power() {
  local rule='%admin ALL=(root) NOPASSWD: /usr/bin/pmset -a disablesleep 0, /usr/bin/pmset -a disablesleep 1'
  if [ "$DRY_RUN" -eq 1 ]; then
    echo "dry run: would install sudoers rule: /etc/sudoers.d/aside-pulse"
    printf '%s\n' "$rule"
    return 0
  fi
  local tmp
  tmp="$(mktemp)"
  printf '%s\n' "$rule" > "$tmp"
  chmod 440 "$tmp"
  /usr/sbin/visudo -cf "$tmp" >/dev/null
  sudo /usr/bin/install -o root -g wheel -m 440 "$tmp" /etc/sudoers.d/aside-pulse
  rm -f "$tmp"
  echo "installed power sudoers rule: /etc/sudoers.d/aside-pulse"
}

uninstall_pulse() {
  local wrapper="$TARGET_DIR/aside-pulse-host"
  local manifest="$TARGET_DIR/com.asidepulse.host.json"
  local plist="$ROOT/com.asidepulse.daemon.plist"
  if [ "$DRY_RUN" -eq 1 ]; then
    echo "dry run: would restore: /usr/bin/pmset -a disablesleep 0"
    echo "dry run: would remove: /etc/sudoers.d/aside-pulse"
    echo "dry run: would remove: $wrapper"
    echo "dry run: would remove: $manifest"
    echo "dry run: would remove: $plist"
    echo "dry run: would remove: $STATE_DIR"
    return 0
  fi
  if [ -f "$STATE_DIR/caffeinate.pid" ]; then
    local pid
    pid="$(cat "$STATE_DIR/caffeinate.pid" 2>/dev/null || true)"
    if [[ "$pid" =~ ^[0-9]+$ ]]; then
      kill "$pid" 2>/dev/null || true
    fi
  fi
  sudo /usr/bin/pmset -a disablesleep 0 2>/dev/null || sudo -n /usr/bin/pmset -a disablesleep 0 2>/dev/null || true
  sudo rm -f /etc/sudoers.d/aside-pulse 2>/dev/null || rm -f /etc/sudoers.d/aside-pulse 2>/dev/null || true
  rm -f "$wrapper" "$manifest" "$plist"
  rm -rf "$STATE_DIR"
  echo "restored pmset disablesleep 0"
  echo "removed Aside Pulse installed artifacts"
}

if [ "$UNINSTALL" -eq 1 ]; then
  uninstall_pulse
  exit 0
fi

if [ -z "$EXT_ID" ]; then
  if [ "$INSTALL_POWER" -eq 1 ]; then
    install_power
    exit 0
  fi
  echo "error: --ext-id is required" >&2
  usage >&2
  exit 2
fi
if [[ ! "$EXT_ID" =~ ^[a-p]{32}$ ]]; then
  echo "error: extension id must be 32 letters in the a-p range" >&2
  exit 2
fi

HOST_PATH="$ROOT/host.mjs"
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
WRAPPER_PATH="$TARGET_DIR/aside-pulse-host"
DAEMON_PATH="$ROOT/daemon/server.mjs"
LOCAL_PLIST_PATH="$ROOT/com.asidepulse.daemon.plist"
SWIFT_PATH="$ROOT/daemon/macos.swift"
HELPER_PATH="$STATE_DIR/pulse-macos"

WRAPPER="$(ASIDE_NODE_BIN="$NODE_BIN" ASIDE_HOST_PATH="$HOST_PATH" ASIDE_STATE_DIR="$STATE_DIR" ASIDE_AWAKE_CMD="${ASIDE_AWAKE_CMD:-}" node - <<'NODE'
const q = String.fromCharCode(39);
const shq = (s) => q + String(s).split(q).join(q + "\\" + q + q) + q;
let out = "#!/bin/sh\n";
out += "export ASIDE_PULSE_STATE_DIR=" + shq(process.env.ASIDE_STATE_DIR) + "\n";
if (process.env.ASIDE_AWAKE_CMD) {
  out += "export ASIDE_AWAKE_CMD=" + shq(process.env.ASIDE_AWAKE_CMD) + "\n";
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

compile_helper() {
  if [ "$(uname -s)" != "Darwin" ] || [ ! -f "$SWIFT_PATH" ] || ! command -v swiftc >/dev/null 2>&1; then
    return 0
  fi
  if [ "$DRY_RUN" -eq 1 ]; then
    echo "dry run: would compile helper: $HELPER_PATH"
    return 0
  fi
  mkdir -p "$STATE_DIR"
  chmod 700 "$STATE_DIR"
  local tmp="$STATE_DIR/.pulse-macos.tmp.$$"
  rm -f "$tmp"
  if swiftc -O "$SWIFT_PATH" -o "$tmp"; then
    chmod 755 "$tmp"
    mv "$tmp" "$HELPER_PATH"
    echo "compiled helper: $HELPER_PATH"
  else
    rm -f "$tmp"
    echo "warning: swift helper compile failed; continuing with Node fallback" >&2
  fi
}

if [ "$DRY_RUN" -eq 1 ]; then
  echo "dry run: would create directory: $TARGET_DIR"
  echo "dry run: would write launcher: $WRAPPER_PATH"
  printf '%s\n' "$WRAPPER"
  echo "dry run: would write: $TARGET_DIR/com.asidepulse.host.json"
  printf '%s\n' "$MANIFEST"
  echo "dry run: would create state directory: $STATE_DIR"
  echo "dry run: would write launchd plist: $LOCAL_PLIST_PATH"
  printf '%s\n' "$PLIST"
  compile_helper
  if [ "$INSTALL_POWER" -eq 1 ]; then install_power; fi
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
compile_helper
if [ "$INSTALL_POWER" -eq 1 ]; then install_power; fi

echo "installed native host manifest: $TARGET_DIR/com.asidepulse.host.json"
echo "wrote launchd plist: $LOCAL_PLIST_PATH"
echo "start the daemon with: node \"$ROOT/daemon/server.mjs\""
