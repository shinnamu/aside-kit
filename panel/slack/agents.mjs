import { readFileSync } from "node:fs";
import path from "node:path";

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

export function loadAgentsRegistry(configPath) {
  let raw;
  try {
    raw = readFileSync(configPath, "utf8");
  } catch (error) {
    if (error?.code === "ENOENT") {
      throw new Error(`agents config not found: ${configPath}`);
    }
    throw new Error(`failed to read agents config (${configPath}): ${error?.message || error}`);
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new Error(`invalid agents config JSON (${configPath}): ${error?.message || error}`);
  }
  if (!isPlainObject(parsed)) {
    throw new Error(`invalid agents config (${configPath}): expected a JSON object`);
  }
  if (Object.hasOwn(parsed, "agents")) {
    if (!isPlainObject(parsed.agents)) {
      throw new Error(`invalid agents config (${configPath}): "agents" must be an object`);
    }
    const looksLikeEntry = typeof parsed.agents.name === "string" || typeof parsed.agents.username === "string";
    if (!looksLikeEntry) return parsed.agents;
  }
  return parsed;
}

export function resolveAgentIdentity(env = process.env, stateDir = "") {
  const key = (env?.SLACK_AGENT || "").trim();
  if (!key) return null;

  const configuredPath = (env?.SLACK_AGENTS_CONFIG || "").trim();
  if (!configuredPath && !stateDir) {
    throw new Error("agents config path could not be resolved");
  }
  const configPath = configuredPath || path.join(stateDir, "agents.json");
  const registry = loadAgentsRegistry(configPath);

  let entry = Object.hasOwn(registry, key) ? registry[key] : undefined;
  if (entry === undefined) {
    const folded = key.toLowerCase();
    const matchedKey = Object.keys(registry).find((candidate) => candidate.toLowerCase() === folded);
    if (matchedKey !== undefined) entry = registry[matchedKey];
  }
  if (entry === undefined) {
    throw new Error(`unknown SLACK_AGENT "${key}" in ${configPath}`);
  }
  if (!isPlainObject(entry)) {
    throw new Error(`invalid agent entry for "${key}" in ${configPath}`);
  }

  const rawName = typeof entry.name === "string" && entry.name.trim()
    ? entry.name
    : typeof entry.username === "string"
      ? entry.username
      : "";
  const username = rawName.trim();
  if (!username) {
    throw new Error(`agent "${key}" in ${configPath} must have a non-empty "name" or "username"`);
  }

  let iconUrl = "";
  if (entry.icon_url !== undefined && entry.icon_url !== null) {
    if (typeof entry.icon_url !== "string" || !entry.icon_url.trim().startsWith("https://")) {
      throw new Error(`agent "${key}" in ${configPath} has invalid icon_url (must start with https://)`);
    }
    iconUrl = entry.icon_url.trim();
  }

  let iconEmoji = "";
  if (entry.icon_emoji !== undefined && entry.icon_emoji !== null) {
    if (typeof entry.icon_emoji !== "string") {
      throw new Error(`agent "${key}" in ${configPath} has invalid icon_emoji (must be a string)`);
    }
    iconEmoji = entry.icon_emoji.trim();
  }

  return { username, iconUrl, iconEmoji };
}
