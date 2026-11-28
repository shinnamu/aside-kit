// 30-second consumer proof: only public aside-kit subpaths, no network, no tokens.
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { formatHeader, parseHeader, validateOutput } from "aside-kit/slack/output";
import { extractChoices, renderChoiceButtons, renderUnbuttonedReply } from "aside-kit/slack/render";
import { createKillSwitch, createTraceSink, verifyTrace } from "aside-kit/slack/gate";

const trace = createTraceSink({ filePath: join(mkdtempSync(join(tmpdir(), "aside-kit-bot-")), "trace.jsonl") });
const halts = [];
const kill = createKillSwitch({ onHalt: (state) => halts.push(state.reason) });

const text = formatHeader("demo", "minimal bot") + "Ship the change?\n\n1. Ship now\n2. Test in a copy first\nRecommendation: option 2: the original stays safe.\n\nWaiting on you.";
const check = validateOutput(text, { requireHeader: true, requireClosing: true });
console.log(`header: ${parseHeader(text).bare} | valid: ${check.ok} | ${check.length}/${check.max} chars`);
trace.append("post", { header: parseHeader(text).bare });

const { choices, recommended } = extractChoices(text);
const message = { text, blocks: [{ type: "markdown", text }, renderChoiceButtons(choices, recommended)] };
console.log(`buttons: ${message.blocks[1].elements.map((button) => button.action_id).join(",")}`);

const typed = renderUnbuttonedReply(message, "2, test in a copy first");
trace.append("typed_reply", { consumed: typed.consumed });
console.log(`buttons left after typed reply: ${typed.blocks.filter((block) => block.type === "actions").length}`);
console.log(`second typed reply consumed: ${renderUnbuttonedReply({ ...message, blocks: typed.blocks }, "again").consumed}`);

const lines = readFileSync(trace.filePath, "utf8").trim().split("\n");
console.log(`trace intact: ${verifyTrace(lines).ok}`);
console.log(`trace tampered: ${verifyTrace(lines.map((line, i) => (i === 0 ? line.replace("minimal", "forged") : line))).ok}`);

kill.halt("stop button", { by: "demo" });
try { kill.assertActive(); } catch (error) { console.log(`blocked after halt: ${error.code} aborted=${kill.signal.aborted} onHalt=${halts.length}`); }
