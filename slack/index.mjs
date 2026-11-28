// Curated public surface of aside-kit/slack. Only names listed here are promised to outside code.
// The long-running receiver stays a separate subpath (aside-kit/slack/receiver) so importing the
// primitives never opens a socket or reads the environment.
export {
  DEFAULT_ROOT_MAX,
  THREAD_MARKER,
  formatHeader,
  parseClosing,
  parseHeader,
  rootMax,
  splitThread,
  validateOutput,
  visibleLength,
} from "./lib/output.mjs";

export {
  extractChoices,
  renderChoiceButtons,
  renderMessageBlocks,
  renderUnbuttonedReply,
} from "./lib/render.mjs";

export {
  AGENT_STATUSES,
  GET_METHODS,
  api,
  buildApiRequest,
  setAgentStatus,
  streamReply,
  streamStructuredChunks,
} from "./lib/slack-stream.mjs";

export {
  HaltedError,
  actorId,
  allowAnyUser,
  boundUntrusted,
  createKillSwitch,
  createTraceSink,
  haltOnStop,
  isOwner,
  isValidResponseUrl,
  ownerConfigured,
  ownerId,
  verifyTrace,
} from "./lib/gate.mjs";
