// 30-second consumer proof: only public aside-kit subpaths, no network, no tokens.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { composeMessage } from "aside-kit/slack/output";
import { renderMessage } from "aside-kit/slack/render";
import { createGate } from "aside-kit/slack/gate";

const gate = createGate({ ownerId: "U_OWNER", stateDir: mkdtempSync(join(tmpdir(), "aside-kit-bot-")) });
const msg = composeMessage({ owner: "demo", task: "minimal bot", body: "Ship the change?",
  choices: ["Ship now", "Test in a copy first"], recommended: 2, closing: "Waiting on you." });
const post = renderMessage(msg, { ask: gate.ask(msg) });
const choice = post.blocks[1];
const click = { user: { id: "U_OWNER" }, actions: [{ ...choice.elements[1], block_id: choice.block_id }] };

console.log("owner click:", gate.admit(click).ok);
console.log("same click again:", gate.admit(click).reason);
console.log("someone else:", gate.admit({ ...click, user: { id: "U_OTHER" } }).reason);
gate.halt("stop button");
console.log("after halt:", gate.admit(click).reason);
console.log("trace intact:", gate.verify().ok);
