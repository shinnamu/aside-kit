// Feature Lab toggle configuration.
// Toggle state is hot-reloaded when features.json changes. Plugin modules themselves are
// not hot-reloaded because ESM imports are cached; restart the Socket Mode receiver after
// editing plugin code.
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { randomUUID } from "node:crypto";
import { resolveStateDir } from "../lib/state-dir.mjs";

const cache = new Map();

const nonEmpty = (value) => typeof value === "string" && value.trim() ? value.trim() : "";

export function defaultConfigPath(env = process.env) {
  return nonEmpty(env.ASIDE_SLACK_FEATURES_CONFIG) || nonEmpty(env.SLACK_FEATURES_CONFIG) || join(resolveStateDir(env), "features.json");
}

export function resolveConfigPath(configPath) {
  return configPath || defaultConfigPath();
}

const emptyConfig = () => ({ version: 1, features: {} });

function normalizeConfig(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return emptyConfig();
  const features = value.features && typeof value.features === "object" && !Array.isArray(value.features) ? { ...value.features } : {};
  return { ...value, version: typeof value.version === "number" ? value.version : 1, features };
}

const copyConfig = (value) => JSON.parse(JSON.stringify(normalizeConfig(value)));

function statConfig(path) {
  try {
    const stat = statSync(path);
    return { exists: true, mtimeMs: stat.mtimeMs };
  } catch {
    return { exists: false, mtimeMs: 0 };
  }
}

export function loadConfig(configPath) {
  const path = resolveConfigPath(configPath);
  const stat = statConfig(path);
  const hit = cache.get(path);
  if (hit && hit.exists === stat.exists && hit.mtimeMs === stat.mtimeMs) return copyConfig(hit.data);
  let data = emptyConfig();
  if (stat.exists) {
    try {
      data = normalizeConfig(JSON.parse(readFileSync(path, "utf8")));
    } catch {
      data = emptyConfig();
    }
  }
  cache.set(path, { ...stat, data: copyConfig(data) });
  return copyConfig(data);
}

export function saveConfig(data, configPath) {
  const path = resolveConfigPath(configPath);
  const normalized = normalizeConfig(data);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = join(dirname(path), `.${randomUUID()}.tmp`);
  try {
    writeFileSync(tmp, `${JSON.stringify(normalized, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
    renameSync(tmp, path);
  } catch (error) {
    try { if (existsSync(tmp)) unlinkSync(tmp); } catch {}
    throw error;
  }
  const stat = statConfig(path);
  cache.set(path, { ...stat, data: copyConfig(normalized) });
  return copyConfig(normalized);
}

export function isFeatureEnabled(plugin, configPath) {
  const configured = loadConfig(configPath).features[plugin?.id];
  return typeof configured === "boolean" ? configured : Boolean(plugin?.defaultEnabled);
}

export function setFeatureEnabled(id, enabled, configPath) {
  const next = loadConfig(configPath);
  next.features[id] = Boolean(enabled);
  return saveConfig(next, configPath);
}

export function listStates(pluginsOrPath = [], maybeConfigPath) {
  const plugins = typeof pluginsOrPath === "string" ? [] : (Array.isArray(pluginsOrPath) ? pluginsOrPath : []);
  const configPath = typeof pluginsOrPath === "string" ? pluginsOrPath : maybeConfigPath;
  const config = loadConfig(configPath);
  const byId = new Map(plugins.filter((plugin) => plugin?.id).map((plugin) => [plugin.id, plugin]));
  const ids = new Set([...Object.keys(config.features), ...byId.keys()]);
  const out = {};
  for (const id of [...ids].sort()) {
    const configured = config.features[id];
    out[id] = typeof configured === "boolean" ? configured : Boolean(byId.get(id)?.defaultEnabled);
  }
  return out;
}

export const isEnabled = isFeatureEnabled;
export const setEnabled = setFeatureEnabled;
