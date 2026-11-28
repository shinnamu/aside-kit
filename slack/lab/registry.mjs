// Feature Lab plugin registry.
// Feature toggle state is hot-reloaded when features.json changes. Plugin modules are not
// hot-reloaded because ESM imports are cached; restart the Socket Mode receiver after editing
// plugin code. Dispatch is fail-open: a broken plugin is logged and skipped.
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isFeatureEnabled, listStates, loadConfig, saveConfig, setFeatureEnabled } from "./config.mjs";
import { actorId, isOwner } from "../lib/owner-check.mjs";

const DEFAULT_PLUGINS_DIR = fileURLToPath(new URL("./plugins/", import.meta.url));
const noopLog = () => {};
const errorText = (error) => String(error?.message || error || "unknown").split("\n")[0];

export function buildFeaturePanelBlocks(items) {
  const list = Array.isArray(items) ? items : [];
  const on = list.filter((feature) => feature.enabled);
  const off = list.filter((feature) => !feature.enabled);
  const line = (feature) => `• \`${feature.id}\` - ${feature.name || feature.id}${feature.version ? ` (${feature.version})` : ""}`;
  const textFor = (rows, empty) => rows.length ? rows.map(line).join("\n") : empty;
  return [
    { type: "header", text: { type: "plain_text", text: "Slack Feature Lab" } },
    {
      type: "section",
      text: {
        type: "mrkdwn",
        text: list.length
          ? `*ON - ${on.length}*\n${textFor(on, "None")}\n\n*OFF - ${off.length}*\n${textFor(off, "None")}`
          : "No feature plugins are installed. Add .mjs files under lab/plugins/ to make them appear here.",
      },
    },
    {
      type: "actions",
      elements: [
        {
          type: "button",
          action_id: "feature_lab_open",
          style: "primary",
          text: { type: "plain_text", text: "Configure features" },
        },
      ],
    },
    { type: "context", elements: [{ type: "mrkdwn", text: "Changes are saved immediately and apply without restarting the receiver." }] },
  ];
}

export function createRegistry({ pluginsDir = DEFAULT_PLUGINS_DIR, configPath, log = noopLog, ownerEnv = process.env } = {}) {
  let loadPromise = null;
  let plugins = [];

  const ownerAllowed = (payload) => isOwner(actorId(payload), ownerEnv);
  const denyOwner = (kind, payload) => {
    log("ignore", `${kind} from ${actorId(payload) || "unknown"} (not owner)`);
    return false;
  };

  async function loadPlugins() {
    if (loadPromise) return loadPromise;
    loadPromise = (async () => {
      let files = [];
      try {
        files = readdirSync(pluginsDir).filter((file) => file.endsWith(".mjs")).sort();
      } catch {
        plugins = [];
        return plugins;
      }
      const loaded = [];
      for (const file of files) {
        const full = join(pluginsDir, file);
        try {
          const mod = await import(pathToFileURL(full).href);
          const plugin = mod.default || mod.plugin;
          if (!plugin || typeof plugin !== "object" || typeof plugin.id !== "string" || !plugin.id) {
            log("error", `feature plugin ${file} invalid: missing id`);
            continue;
          }
          loaded.push(plugin);
        } catch (error) {
          log("error", `feature plugin ${file} import failed: ${errorText(error)}`);
        }
      }
      plugins = loaded;
      return plugins;
    })();
    return loadPromise;
  }

  async function list() {
    const loaded = await loadPlugins();
    return loaded.map((plugin) => ({
      id: plugin.id,
      name: plugin.name || plugin.id,
      version: plugin.version || "",
      description: plugin.description || "",
      enabled: isFeatureEnabled(plugin, configPath),
      defaultEnabled: Boolean(plugin.defaultEnabled),
      requiresPaidPlan: Boolean(plugin.requiresPaidPlan),
      scopes: Array.isArray(plugin.scopes) ? [...plugin.scopes] : [],
      events: Array.isArray(plugin.events) ? [...plugin.events] : [],
    }));
  }

  const configFacade = () => ({
    ...loadConfig(configPath),
    load: () => loadConfig(configPath),
    save: (data) => saveConfig(data, configPath),
    isEnabled: (plugin) => isFeatureEnabled(plugin, configPath),
    isFeatureEnabled: (plugin) => isFeatureEnabled(plugin, configPath),
    setEnabled: (id, enabled) => setFeatureEnabled(id, enabled, configPath),
    setFeatureEnabled: (id, enabled) => setFeatureEnabled(id, enabled, configPath),
    listStates: (pluginsForStates) => listStates(pluginsForStates, configPath),
  });

  const withCtx = (ctx = {}) => ({
    ...ctx,
    config: ctx.config ? { ...configFacade(), ...ctx.config } : configFacade(),
    registry: ctx.registry || api(),
    log: ctx.log || log,
  });

  async function dispatchHook(hookName, args, ctx) {
    const loaded = await loadPlugins();
    let handled = false;
    for (const plugin of loaded) {
      if (!isFeatureEnabled(plugin, configPath) || typeof plugin[hookName] !== "function") continue;
      try {
        const result = await plugin[hookName](...args, withCtx(ctx));
        handled = handled || Boolean(result);
      } catch (error) {
        log("error", `feature ${plugin.id}.${hookName} ${errorText(error)}`);
      }
    }
    return handled;
  }

  async function dispatchEvent(event, ctx) {
    return dispatchHook("onEvent", [event], ctx);
  }

  async function dispatchAction(payload, act, ctx) {
    if (!ownerAllowed(payload)) return denyOwner("block_actions", payload);
    return dispatchHook("onAction", [payload, act], ctx);
  }

  async function dispatchViewSubmission(payload, ctx) {
    if (!ownerAllowed(payload)) return denyOwner("view_submission", payload);
    return dispatchHook("onViewSubmission", [payload], ctx);
  }

  async function dispatchSlashCommand(payload, ctx) {
    if (!ownerAllowed(payload)) return denyOwner("slash_command", payload);
    return dispatchHook("onSlashCommand", [payload], ctx);
  }

  async function runDemo(id, ctx = {}) {
    const loaded = await loadPlugins();
    const plugin = loaded.find((candidate) => candidate.id === id);
    if (!plugin) return { ok: false, error: `unknown feature: ${id}` };
    const enabled = isFeatureEnabled(plugin, configPath);
    if (typeof plugin.buildDemo !== "function") return { ok: false, error: `feature has no demo: ${id}`, enabled };
    try {
      const result = await plugin.buildDemo(withCtx(ctx));
      return { enabled, ...(result && typeof result === "object" ? result : { ok: true, detail: String(result ?? "demo finished") }) };
    } catch (error) {
      const message = errorText(error);
      log("error", `feature ${id}.buildDemo ${message}`);
      return { ok: false, error: message, enabled };
    }
  }

  const tokenOf = (ctx = {}) => ctx.bot || ctx.token || "";
  const apiOf = (ctx = {}) => ctx.api;

  async function postFeaturePanel(channelOrOptions, threadArg, ctxArg) {
    let channel = channelOrOptions;
    let thread = threadArg;
    let ctx = ctxArg || {};
    if (channelOrOptions && typeof channelOrOptions === "object") {
      channel = channelOrOptions.channel;
      thread = channelOrOptions.thread ?? channelOrOptions.thread_ts;
      ctx = channelOrOptions;
    }
    const apiFn = apiOf(ctx);
    if (typeof apiFn !== "function") return { ok: false, error: "missing api" };
    if (!channel) return { ok: false, error: "missing channel" };
    const items = await list();
    const body = {
      channel,
      text: `Slack Feature Lab: ${items.filter((feature) => feature.enabled).length} of ${items.length} features enabled`,
      blocks: buildFeaturePanelBlocks(items),
    };
    if (thread) body.thread_ts = thread;
    try {
      const result = await apiFn("chat.postMessage", tokenOf(ctx), body);
      log(result?.ok ? "feature-panel" : "error", result?.ok ? `${channel}${thread ? ` ${thread}` : ""}` : `chat.postMessage ${result?.error || "?"}`);
      return result;
    } catch (error) {
      log("error", `feature panel ${errorText(error)}`);
      return { ok: false, error: errorText(error) };
    }
  }

  async function openFeatureLabModal(payload, ctx = {}) {
    if (!ownerAllowed(payload)) {
      denyOwner("feature modal", payload);
      return { ok: false, error: "not-owner" };
    }
    const apiFn = apiOf(ctx);
    if (typeof apiFn !== "function") return { ok: false, error: "missing api" };
    const items = await list();
    const options = items.map((feature) => ({
      text: { type: "plain_text", text: `${feature.name}${feature.enabled ? " - ON" : " - OFF"}`.slice(0, 75) },
      value: feature.id,
      description: { type: "plain_text", text: (feature.description || feature.id).slice(0, 75) },
    }));
    const initialOptions = options.filter((option) => items.find((feature) => feature.id === option.value)?.enabled);
    const message = payload.message || {};
    const channel = payload.channel?.id || payload.channel_id || payload.container?.channel_id || ctx.channel || "";
    const thread = message.thread_ts || message.ts || payload.thread_ts || payload.container?.message_ts || ctx.thread || "";
    const element = {
      type: "checkboxes",
      action_id: "feature_lab_checkboxes",
      options,
    };
    if (initialOptions.length) element.initial_options = initialOptions;
    const view = {
      type: "modal",
      callback_id: "feature_lab_submit",
      private_metadata: JSON.stringify({ channel, thread }),
      title: { type: "plain_text", text: "Slack Feature Lab" },
      submit: { type: "plain_text", text: "Save" },
      close: { type: "plain_text", text: "Cancel" },
      blocks: [
        {
          type: "section",
          text: { type: "mrkdwn", text: options.length ? "Choose the features to enable, then save. Changes apply immediately." : "No feature plugins are installed." },
        },
        ...(options.length ? [{
          type: "input",
          block_id: "feature_lab_features",
          label: { type: "plain_text", text: "Features" },
          element,
        }] : []),
      ],
    };
    try {
      const result = await apiFn("views.open", tokenOf(ctx), { trigger_id: payload.trigger_id, view });
      log(result?.ok ? "feature-modal-open" : "error", result?.ok ? `${channel} ${thread}` : `views.open ${result?.error || "?"}`);
      return result;
    } catch (error) {
      log("error", `feature modal ${errorText(error)}`);
      return { ok: false, error: errorText(error) };
    }
  }

  function selectedFeatureIds(view) {
    const selected = new Set();
    for (const block of Object.values(view?.state?.values || {})) {
      for (const input of Object.values(block || {})) {
        for (const option of input?.selected_options || []) {
          if (option?.value) selected.add(option.value);
        }
      }
    }
    return selected;
  }

  async function handleFeatureLabSubmit(payload, ctx = {}) {
    if (!ownerAllowed(payload)) {
      denyOwner("feature submit", payload);
      return { ok: false, error: "not-owner", changes: [] };
    }
    const items = await list();
    const selected = selectedFeatureIds(payload.view);
    const current = loadConfig(configPath);
    const before = new Map(items.map((feature) => [feature.id, feature.enabled]));
    const next = { ...current, features: { ...current.features } };
    for (const item of items) next.features[item.id] = selected.has(item.id);
    const saved = saveConfig(next, configPath);
    const changes = items
      .filter((feature) => before.get(feature.id) !== selected.has(feature.id))
      .map((feature) => `${feature.id} ${selected.has(feature.id) ? "ON" : "OFF"}`);
    let meta = {};
    try { meta = JSON.parse(payload.view?.private_metadata || "{}"); } catch {}
    const channel = meta.channel || ctx.channel || "";
    const thread = meta.thread || ctx.thread || "";
    const text = changes.length
      ? `Slack feature settings saved: ${changes.join(", ")}`
      : "Slack feature settings saved: no changes";
    let posted = { ok: true, skipped: true };
    const apiFn = apiOf(ctx);
    if (channel && typeof apiFn === "function") {
      const body = { channel, text };
      if (thread) body.thread_ts = thread;
      try {
        posted = await apiFn("chat.postMessage", tokenOf(ctx), body);
      } catch (error) {
        posted = { ok: false, error: errorText(error) };
      }
    }
    log("feature-modal-submit", changes.length ? changes.join(", ") : "no change");
    return { ok: posted?.ok !== false, changes, config: saved, posted };
  }

  function api() {
    return {
      loadPlugins,
      list,
      dispatchEvent,
      dispatchAction,
      dispatchViewSubmission,
      dispatchSlashCommand,
      runDemo,
      buildFeaturePanelBlocks,
      openFeatureLabModal,
      handleFeatureLabSubmit,
      postFeaturePanel,
      isEnabled: async (id) => {
        const loaded = await loadPlugins();
        const plugin = loaded.find((candidate) => candidate.id === id);
        return plugin ? isFeatureEnabled(plugin, configPath) : false;
      },
    };
  }

  return api();
}
