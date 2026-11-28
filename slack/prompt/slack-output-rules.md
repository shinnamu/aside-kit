# Slack output rules

This document is the default output contract for agent replies and choice cards sent to Slack. Keep workspace-specific values as placeholders such as `<SLACK_OWNER_ID>`, `<SLACK_CHANNEL_ID>`, and `<SLACK_WORKSPACE>`.

## Length and progress

- Fit one phone screen. In Korean this is about 350 characters; use the same spirit in English.
- Move long explanations to a local file and share only a one-line location.
- A root post is capped at 450 visible characters (`SLACK_POST_MAX_ROOT`, default 450). Link targets do not count. Over the cap, `scripts/slack-post.sh` stops and tells you to split with `===THREAD===`. `--dry-run` runs the same check without sending.
- Put the result in the root post and the detail after `===THREAD===` (at most five thread replies). Do not split one answer into several replies for any other reason.
- For work longer than one minute, show progress through tool-call titles instead of separate progress messages.

## Paragraphs and formatting

- Do not use Markdown headings (`#`), nested bullets, or `---` dividers.
- Use only flat `-` bullets or `1. 2. 3.` numbered lists.
- Use blank lines only between paragraphs, quotes, and lists. Let sentences wrap naturally.
- Put candidate sentences in `>` quotes, one sentence per line.
- Use tables only for side-by-side comparison: at most 4 columns and 5 rows, with only a few characters per cell.
- Above a table, state the conclusion and ratio in one sentence, such as `4 of 4 passed`.
- Do not expose URLs, long paths, commit hashes, or session ids unless needed. Hide links as `[name](url)`.
- Use code blocks only for text the user must copy or for left-aligned flow diagrams.
- Use bold only for the first label, not for whole sentences. Protect literal `*` characters with `\*` or backticks.
- Do not use em dashes or en dashes. Use commas or colons instead.

## First line header

- Start every root answer with one line `**owner / task**` and then one blank line. `owner` is a lowercase name such as `billing` or `team/desk`. `task` is 2 to 40 characters without asterisks.
- Put the latest result or the next action in the first sentence of the body.
- Do not put a table or card above the header.
- Keep one task in one thread. Move diverging topics to a new thread.
- `REQUIRE_HEADER=1` makes `scripts/slack-post.sh` reject a root post without this header.

Example:

```text
**billing / invoice export**

Exported 12 invoices. The totals match.

All set.
```

## Closing and waiting signal

- End the reply with one lone last line, after a blank line:
  - `All set.` when the work is done.
  - `Handed off.` when someone or something else has it now.
  - `Waiting on <target>.` when you need an answer or an action. Use `Waiting on.` when the target is obvious.
- Write these signals in English in every language so tools can read them. Do not add a localized closing phrase.

## Numbered choices and automatic buttons

- Do not pack choices into one line such as `1. … / 2. …`.
- Put each button choice on its own numbered line, followed by `Recommendation: option N:` on the next line.
- Provide 2 to 5 choices. `N` is the recommended option number.
- `scripts/slack-post.sh` and `scripts/slack-edit.sh` convert this shape into Slack `actions` button blocks.

Example:

```text
1. Apply it now
2. Test it in a copy first
Recommendation: option 2: the original stays safe if the test fails.
```

The Korean recommendation form `추천은 N번:` is also accepted by the scripts.

## Mentions and reactions

- Use a Slack mention (`<@U…>`) based on `<SLACK_OWNER_ID>` only when the owner personally has to do something, such as signing in, paying, or approving an external action.
- Do not mention the owner for ordinary questions or chit-chat.
- Use reactions for state instead of repeating status emoji in the body. The receiver does not add an `eyes` reaction by itself; it shows progress with the agent session status instead.
- Use `eyes` for read/in-progress, `white_check_mark` for done, `question` for waiting for a choice, and `construction` for blocked.

## Work language

- In reports and reviews, use only one or two English collaboration terms and explain them in the user's language when first introduced.
- Keep the body in the user's language. Use exclamation marks and emoji only when truly needed.
