import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.dirname(path.dirname(here));
const manifestsDir = path.join(repoRoot, "panel", "slack", "apps");
const iconsDir = manifestsDir;

function parseScalar(raw) {
  const s = raw.trim();
  if (s === "true") return true;
  if (s === "false") return false;
  if (/^-?\d+$/.test(s)) return Number(s);
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    return s.slice(1, -1);
  }
  return s;
}

function parseSimpleYaml(text) {
  const lines = text
    .split(/\r?\n/)
    .map((line) => line.replace(/\s+$/, ""))
    .filter((line) => line.trim() !== "" && !line.trim().startsWith("#"));

  function parseBlock(startIndex, minIndent) {
    let i = startIndex;
    const firstIndent = lines[i].search(/\S/);
    const isArray = lines[i].trim().startsWith("- ");

    if (isArray) {
      const arr = [];
      while (i < lines.length) {
        const indent = lines[i].search(/\S/);
        if (indent < minIndent || indent !== firstIndent) break;
        const trimmed = lines[i].trim();
        if (!trimmed.startsWith("- ")) break;
        const rest = trimmed.slice(2);
        const colonIdx = rest.indexOf(":");
        if (colonIdx !== -1 && (rest.endsWith(":") || rest[colonIdx + 1] === " ")) {
          const item = {};
          const key = rest.slice(0, colonIdx).trim();
          const valStr = rest.slice(colonIdx + 1).trim();
          item[key] = parseScalar(valStr);
          i += 1;
          while (i < lines.length) {
            const subIndent = lines[i].search(/\S/);
            if (subIndent <= indent) break;
            const subTrim = lines[i].trim();
            const subColon = subTrim.indexOf(":");
            assert.notEqual(subColon, -1, `Expected key:value in list item: ${lines[i]}`);
            const subKey = subTrim.slice(0, subColon).trim();
            const subVal = subTrim.slice(subColon + 1).trim();
            item[subKey] = parseScalar(subVal);
            i += 1;
          }
          arr.push(item);
        } else {
          arr.push(parseScalar(rest));
          i += 1;
        }
      }
      return [arr, i];
    }

    const obj = {};
    while (i < lines.length) {
      const indent = lines[i].search(/\S/);
      if (indent < minIndent) break;
      assert.equal(indent, firstIndent, `Unexpected indentation at line: ${lines[i]}`);
      const trimmed = lines[i].trim();
      const colonIdx = trimmed.indexOf(":");
      assert.notEqual(colonIdx, -1, `Expected key:value at line: ${lines[i]}`);
      const key = trimmed.slice(0, colonIdx).trim();
      const valStr = trimmed.slice(colonIdx + 1).trim();
      i += 1;
      if (valStr === "") {
        assert.ok(i < lines.length, `Missing nested block for key "${key}"`);
        const nextIndent = lines[i].search(/\S/);
        assert.ok(nextIndent > indent, `Expected indented block under "${key}"`);
        const [nested, nextIdx] = parseBlock(i, nextIndent);
        obj[key] = nested;
        i = nextIdx;
      } else {
        obj[key] = parseScalar(valStr);
      }
    }
    return [obj, i];
  }

  const [root, endIndex] = parseBlock(0, 0);
  assert.equal(endIndex, lines.length, "Did not consume entire YAML document");
  return root;
}

const APPS = ["agent", "browser", "routines"];

test("all 3 app icons exist as 240x240 monochrome SVGs", () => {
  for (const app of APPS) {
    const iconPath = path.join(iconsDir, `${app}.svg`);
    assert.ok(existsSync(iconPath), `Missing icon: panel/slack/apps/${app}.svg`);
    const svg = readFileSync(iconPath, "utf8");
    assert.ok(svg.includes('viewBox="0 0 240 240"'), `${app}.svg must use 240x240 viewBox`);
    assert.ok(svg.includes("#FFFFFF"), `${app}.svg must use #FFFFFF background`);
    assert.ok(svg.includes("#090B0C"), `${app}.svg must use #090B0C ink`);
  }
});

test("all 3 split manifests exist, parse structurally, and contain no private leaks", () => {
  const forbidden = [
    "xoxb" + "-",
    "xapp" + "-",
    "ts" + ".net",
    "/" + "Users" + "/",
  ];
  const slackIdRe = /\b[CDUA]0[A-Z0-9]{8,10}\b/;

  for (const app of APPS) {
    const filePath = path.join(manifestsDir, `${app}.yaml`);
    assert.ok(existsSync(filePath), `Missing manifest: panel/slack/apps/${app}.yaml`);
    const raw = readFileSync(filePath, "utf8");
    for (const needle of forbidden) {
      assert.ok(!raw.includes(needle), `${app}.yaml must not contain private token/path`);
    }
    assert.ok(!slackIdRe.test(raw), `${app}.yaml must not contain real Slack IDs`);
    assert.ok(!raw.includes("\u2014"), `${app}.yaml must not use em dashes`);

    const doc = parseSimpleYaml(raw);
    assert.equal(doc._metadata?.major_version, 2);
    assert.equal(doc._metadata?.minor_version, 1);
    assert.equal(typeof doc.display_information?.name, "string");
    assert.equal(typeof doc.display_information?.description, "string");
    assert.equal(typeof doc.display_information?.long_description, "string");
    assert.equal(typeof doc.features?.bot_user?.display_name, "string");
    assert.ok(Array.isArray(doc.oauth_config?.scopes?.bot));
    assert.ok(doc.oauth_config.scopes.bot.length > 0);
    assert.ok(Array.isArray(doc.settings?.event_subscriptions?.bot_events));
    assert.ok(doc.settings.event_subscriptions.bot_events.length > 0);
    assert.equal(doc.settings?.socket_mode_enabled, true);
  }
});

test("role-specific manifest contracts match 3-app split", () => {
  const agent = parseSimpleYaml(readFileSync(path.join(manifestsDir, "agent.yaml"), "utf8"));
  const browser = parseSimpleYaml(readFileSync(path.join(manifestsDir, "browser.yaml"), "utf8"));
  const routines = parseSimpleYaml(readFileSync(path.join(manifestsDir, "routines.yaml"), "utf8"));

  for (const [name, doc] of [["agent", agent], ["browser", browser]]) {
    assert.ok(doc.features?.agent_view, `${name} must configure agent_view`);
    assert.ok(doc.oauth_config.scopes.bot.includes("assistant:write"), `${name} needs assistant:write`);
    assert.ok(doc.settings.event_subscriptions.bot_events.includes("agent_session_stopped"), `${name} needs agent_session_stopped`);
    assert.equal(doc.settings.interactivity?.is_enabled, true, `${name} needs interactivity`);
  }

  assert.ok(routines.features?.agent_view, "routines must configure agent_view");
  assert.ok(routines.oauth_config.scopes.bot.includes("assistant:write"), "routines needs assistant:write");
  assert.ok(routines.settings.event_subscriptions.bot_events.includes("agent_session_stopped"), "routines needs agent_session_stopped");
  assert.equal(routines.features.app_home.home_tab_enabled, true);
  assert.equal(routines.features.app_home.messages_tab_enabled, true);
  assert.ok(routines.oauth_config.scopes.bot.includes("commands"));
  assert.ok(routines.settings.event_subscriptions.bot_events.includes("app_home_opened"));
  assert.ok(routines.features.slash_commands.some((cmd) => cmd.command === "/routines"));
});

test("agents manifest and icon exist with valid YAML, scopes, interactivity, and no private leaks", () => {
  const iconPath = path.join(iconsDir, "agents.svg");
  assert.ok(existsSync(iconPath), "Missing icon: panel/slack/apps/agents.svg");
  const svg = readFileSync(iconPath, "utf8");
  assert.ok(svg.includes('viewBox="0 0 240 240"'), "agents.svg must use 240x240 viewBox");
  assert.ok(svg.includes("#FFFFFF"), "agents.svg must use #FFFFFF background");
  assert.ok(svg.includes("#090B0C"), "agents.svg must use #090B0C ink");

  const manifestPath = path.join(manifestsDir, "agents.yaml");
  assert.ok(existsSync(manifestPath), "Missing manifest: panel/slack/apps/agents.yaml");
  const raw = readFileSync(manifestPath, "utf8");
  const forbidden = ["xoxb" + "-", "xapp" + "-", "ts" + ".net", "/" + "Users" + "/"];
  for (const needle of forbidden) {
    assert.ok(!raw.includes(needle), "agents.yaml must not contain private token/path");
  }
  assert.ok(!/\b[CDUA]0[A-Z0-9]{8,10}\b/.test(raw), "agents.yaml must not contain real Slack IDs");
  assert.ok(!raw.includes("\u2014"), "agents.yaml must not use em dashes");

  const doc = parseSimpleYaml(raw);
  assert.equal(doc._metadata?.major_version, 2);
  assert.equal(doc._metadata?.minor_version, 1);
  assert.equal(doc.display_information?.name, "aside-agents");
  assert.equal(doc.display_information?.background_color, "#090B0C");
  assert.equal(doc.features?.app_home?.home_tab_enabled, false);
  assert.equal(doc.features?.app_home?.messages_tab_enabled, true);
  assert.equal(doc.features?.app_home?.messages_tab_read_only_enabled, true);
  assert.equal(doc.features?.bot_user?.display_name, "Agents");
  assert.equal(doc.features?.bot_user?.always_online, true);
  assert.ok(doc.oauth_config?.scopes?.bot?.includes("chat:write"));
  assert.ok(doc.oauth_config?.scopes?.bot?.includes("chat:write.customize"));
  assert.equal(doc.settings?.interactivity?.is_enabled, true);
  assert.equal(doc.settings?.socket_mode_enabled, true);
  assert.equal(doc.settings?.org_deploy_enabled, false);
  assert.equal(doc.settings?.token_rotation_enabled, false);
});
