import { actorId } from "./owner.mjs";
import { planCard } from "./cards/plan.mjs";
import { tableCard } from "./cards/table.mjs";
import { routinesCard } from "./cards/routines.mjs";

const errorText = (error) => String(error?.message || error || "unknown").split("\n")[0];
const noopLog = () => {};

export function createCards({
  cards = [],
  gate,
  api,
  token,
  log = noopLog,
  fetch: fetchFn,
  locale,
  timeZone,
  routinesDbPath,
  channelMap,
  describeRoutine,
  readRoutines,
  readRoutineById,
  readRoutineRuns,
  edgeCmd,
  readEdges,
} = {}) {
  if (!gate || typeof gate.isHalted !== "function" || typeof gate.isOwner !== "function") {
    throw new TypeError("createCards: gate with isHalted() and isOwner() is required; card dispatch must fail closed");
  }
  const loaded = [planCard, tableCard, routinesCard, ...(Array.isArray(cards) ? cards : [])].filter((card) => card && typeof card.id === "string");

  const baseCtx = (ctx = {}) => ({
    api,
    token,
    bot: token,
    log,
    fetch: fetchFn ?? globalThis.fetch,
    ...(locale !== undefined ? { locale } : {}),
    ...(timeZone !== undefined ? { timeZone } : {}),
    ...(routinesDbPath !== undefined ? { routinesDbPath } : {}),
    ...(channelMap ? { channelMap } : {}),
    ...(describeRoutine ? { describeRoutine } : {}),
    ...(readRoutines ? { readRoutines } : {}),
    ...(readRoutineById ? { readRoutineById } : {}),
    ...(readRoutineRuns ? { readRoutineRuns } : {}),
    ...(edgeCmd !== undefined ? { edgeCmd } : {}),
    ...(readEdges ? { readEdges } : {}),
    ...ctx,
  });

  const allowed = (payload) => {
    if (gate.isHalted()) return false;
    return gate.isOwner(actorId(payload));
  };

  async function dispatchHook(hookName, args, payload, ctx) {
    if (!allowed(payload)) {
      log("ignore", `card ${hookName} refused: halted or not owner`);
      return false;
    }
    let handled = false;
    for (const card of loaded) {
      if (typeof card[hookName] !== "function") continue;
      try {
        const result = await card[hookName](...args, baseCtx(ctx));
        handled = handled || Boolean(result);
      } catch (error) {
        log("error", `card ${card.id}.${hookName} ${errorText(error)}`);
      }
    }
    return handled;
  }

  return {
    cards: loaded.map((card) => card.id),
    dispatchSlashCommand: (payload, ctx) => dispatchHook("onSlashCommand", [payload], payload, ctx),
    dispatchAction: (payload, action, ctx) => dispatchHook("onAction", [payload, action], payload, ctx),
    dispatchViewSubmission: (payload, ctx) => dispatchHook("onViewSubmission", [payload], payload, ctx),
    dispatchEvent: (event, ctx) => dispatchHook("onEvent", [event], event, ctx),
  };
}
