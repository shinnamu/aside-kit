# Precedent 05: streaming is thread-only

`streamReply` and `streamPlan` refuse to run without a thread (`ERR_THREAD_REQUIRED`).

Why: a root post must pass the 450 character root rule, and a stream has no such rule. Without the refusal, streaming would be the quiet way around the editorial floor.

`streamPlan` adds two more checks: the message must be a composed message (`isComposedMessage`), so the text went through `order/output.mjs`, and the gate must not be halted. The raw chunk streaming primitive (`streamStructuredChunks`) is never exported; feedback buttons on a streamed plan are handled by the plan card through `cards.mjs`, which checks owner and halt on every dispatch.
