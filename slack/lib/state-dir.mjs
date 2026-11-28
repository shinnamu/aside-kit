// Shared state-directory contract for aside-kit-slack.
// Resolution order is intentionally identical across every supported OS:
// SLACK_BUTTONS_STATE_DIR -> XDG_STATE_HOME/aside-kit-slack -> LOCALAPPDATA/aside-kit-slack
// -> ~/.local/state/aside-kit-slack.
import { chmodSync, mkdirSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const nonEmpty = (value) => typeof value === "string" && value.trim() ? value.trim() : "";

export function resolveStateDir(env = process.env) {
  const override = nonEmpty(env.SLACK_BUTTONS_STATE_DIR);
  if (override) return override;
  const xdg = nonEmpty(env.XDG_STATE_HOME);
  if (xdg) return path.join(xdg, "aside-kit-slack");
  const localAppData = nonEmpty(env.LOCALAPPDATA);
  if (localAppData) return path.join(localAppData, "aside-kit-slack");
  return path.join(os.homedir(), ".local", "state", "aside-kit-slack");
}

export function ensureStateDir(dir = resolveStateDir()) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  return dir;
}
