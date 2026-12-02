import { createGateInternal, HaltedError, verifyTrace } from "./trace.mjs";

export { HaltedError, verifyTrace };

const MAX_URL_LENGTH = 2048;

export function isValidResponseUrl(url) {
  try {
    const text = String(url ?? "");
    if (!text || text.length > MAX_URL_LENGTH) return false;
    const parsed = new URL(text);
    return parsed.protocol === "https:" && parsed.hostname === "hooks.slack.com" && parsed.port === "" && !parsed.username && !parsed.password;
  } catch {
    return false;
  }
}

export function createGate({ ownerId, stateDir, onHalt, onError, now, askTtlMs } = {}) {
  if (typeof ownerId !== "string" || !ownerId.trim()) throw Object.assign(new TypeError("createGate: ownerId is required (fail closed)"), { code: "ERR_OWNER_REQUIRED" });
  const owner = ownerId.trim();
  return createGateInternal({ ownerCheck: (user) => typeof user === "string" && user === owner, stateDir, onHalt, onError, now, askTtlMs });
}
