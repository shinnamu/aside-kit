# Slack output rules

This document is the default output contract for agent replies and choice cards sent to Slack. Keep workspace-specific values as placeholders such as `<SLACK_OWNER_ID>`, `<SLACK_CHANNEL_ID>`, and `<SLACK_WORKSPACE>`.

## Length and progress

- Fit one phone screen. In Korean this is about 350 characters; use the same spirit in English.
- Move long explanations to a local file and share only a one-line location.
- Do not split one answer across several thread replies.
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

## First two lines of an active thread

- In a work thread lasting two or more turns, start the answer with `**task name**  `. Keep the task name within 20 characters and keep two spaces at the end of the line.
- Put the latest result or next action within 25 characters on the second line.
- Do not add this header to a lightweight one-shot conversation.
- Do not put a table or card above the first line.
- Keep one task in one thread. Move diverging topics to a new thread.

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
- Use reactions for state instead of repeating status emoji in the body.
- Use `eyes` for read/in-progress, `white_check_mark` for done, `question` for waiting for a choice, and `construction` for blocked.

## Work language

- In reports and reviews, use only one or two English collaboration terms and explain them in the user's language when first introduced.
- Keep the body in the user's language. Use exclamation marks and emoji only when truly needed.
