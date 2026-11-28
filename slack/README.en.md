# aside-kit `slack/`

[Korean README](./README.md)

`slack/` is a dependency-free package for a personal Slack agent control room. It uses only Node.js 18 or newer, bash, and python3. There are no external npm packages. It runs on macOS and Linux, and on Windows inside a bash environment such as Git Bash or WSL.

This package is part of an unofficial community kit and is not affiliated with the Aside team.

## Run the 1-minute verification first

Before creating a Slack app or token, run the local checks. They need neither network access nor tokens.

```bash
node --test slack/tests/*.test.mjs slack/test.mjs
```

From the repository root:

```bash
npm run test:slack
```

## File map

- `slack-app-manifest.yaml`: minimal base Slack app manifest. Enables Socket Mode, Agent view, DM events, and button interactivity.
- `slack-app-manifest.lab.yaml`: experimental Feature Lab manifest that adds the `/lab` and `/routines` slash commands to the base manifest.
- `prompt/slack-output-rules.ko.md`: Korean Slack output rules.
- `prompt/slack-output-rules.md`: English Slack output rules.
- `scripts/slack-post.sh`: posts a stdin body to Slack. `--dry-run` prints the payload without network access.
- `scripts/slack-edit.sh`: edits one of the bot's posts using the same format.
- `scripts/slack_cli.py`: implementation of post/edit/state-dir using only the Python standard library.
- `scripts/slack-feature.mjs`: local CLI for listing and toggling Feature Lab plugins.
- `lib/slack-buttons.mjs`: long-running Socket Mode receiver. Routes buttons, DMs, slash commands, and modal submissions to a command hook or Feature Lab.
- `lib/slack-unbutton.mjs`: removes a button block when the user replies in text instead.
- `lib/slack-stream.mjs`: Slack streaming replies and structured stream chunk helpers.
- `lib/owner-check.mjs`: single owner-check implementation.
- `lib/state-dir.mjs`: JavaScript state-directory contract, matching the Python implementation.
- `lab/`: experimental Feature Lab registry and three plugins.

## Create the Slack app

1. Open [Slack app management](https://api.slack.com/apps) and choose **Create New App → From a manifest**.
2. Use `slack-app-manifest.yaml` for the base setup. Use `slack-app-manifest.lab.yaml` if you also want to test Feature Lab slash commands.
3. Install the app to your workspace and copy the Bot User OAuth Token.
4. In **Basic Information → App-Level Tokens**, create a token with `connections:write`.
5. Copy `.env.example` to `.env` and fill it in.

```bash
cp .env.example .env
set -a; . ./.env; set +a
```

Pass tokens through environment variables rather than files or command-line arguments. This package does not read OS keychains.

## Owner checks are fail-closed

The receiver refuses to start without `SLACK_OWNER_ID` by default. Buttons, DMs, slash commands, and modals from anyone else are ignored.

```bash
export SLACK_OWNER_ID=U0123456789
```

For local experiments only, you can explicitly set `ALLOW_ANY_USER=1` to allow every user. Do not use it in a shared workspace.

## Posting and editing

```bash
printf 'Hello. This is the first post.' | ./scripts/slack-post.sh C0123456789
printf 'Thread reply.' | ./scripts/slack-post.sh C0123456789 1712345678.000100
printf 'Edited body.' | ./scripts/slack-edit.sh C0123456789 1712345678.000100
```

Use `--dry-run` to print generated JSON without sending it to Slack:

```bash
printf '1. Do it now\n2. Do it later\nRecommendation: option 2: safer.\n' \
  | ./scripts/slack-post.sh --dry-run C0123456789
```

A line containing `===THREAD===` splits the body into a root post and thread replies. At most five replies are supported. When `REQUIRE_HEADER=1`, root posts must use the `owner/desk kind YYYY-MM-DD` first-line format. The default is no header check.

Setting `MENTION='manual approval needed'` mentions the `SLACK_OWNER_ID` user. If `SLACK_OWNER_ID` is missing, mention posts fail so missing notifications are easier to notice.

## Numbered choice buttons

Put `추천은 N번:` or `Recommendation: option N:` immediately below numbered choices to create buttons.

```text
1. Apply now
2. Test in a copy first
Recommendation: option 2: the original stays safe.
```

Start the receiver:

```bash
node lib/slack-buttons.mjs
```

Button clicks and DMs are passed to `ON_ACTION_CMD`. The command can interpolate `{kind}`, `{channel}`, `{ts}`, `{thread}`, `{action}`, `{label}`, and `{prompt}`. The complete event JSON is written to stdin. Without placeholders, the command receives `kind channel ts thread action label` as trailing arguments.

Example:

```bash
export ON_ACTION_CMD='aside session queue SESSION_ID {prompt}'
```

Replace `SESSION_ID` with a real session id. To route to multiple sessions, connect a small wrapper script as `ON_ACTION_CMD`. After a button press, the actions block is removed and the selection time remains as a context line.

If the command hook is missing or fails, the event is appended to `queue.jsonl` in the state directory. Queues larger than 1 MB rotate to `queue.jsonl.1`.

## Streaming replies

```bash
printf 'streaming body' | node lib/slack-stream.mjs D0123456789 1712345678.000100
```

Messages that need actions buttons safely fall back to `chat.postMessage` instead of streaming. When imported as a module, `streamReply` and `streamStructuredChunks` are available directly.

## Removing buttons

```bash
printf 'original body' | node lib/slack-unbutton.mjs C0123456789 1712345678.000100 'replied in text'
```

If stdin does not provide the original body, the tool looks for the cached body in the state directory. If no cache exists, it tries `conversations.history`.

## State directory

The JavaScript and Python implementations use the same rule:

1. `SLACK_BUTTONS_STATE_DIR`
2. `XDG_STATE_HOME/aside-kit-slack`
3. `LOCALAPPDATA/aside-kit-slack`
4. `~/.local/state/aside-kit-slack`

Print the resolved value with:

```bash
python3 scripts/slack_cli.py state-dir
```

## Feature Lab

Feature Lab is experimental. v1 includes only three plugins:

- `streaming-plan`: plan/task update chunks, source chips, and feedback buttons
- `block-kit-demo`: layout/table blocks, modal, select menu, and datepicker
- `slash-commands`: status, toggles, panel, and demo execution through `/lab` and `/routines`

Local CLI:

```bash
node scripts/slack-feature.mjs ls --json
node scripts/slack-feature.mjs on streaming-plan
node scripts/slack-feature.mjs off streaming-plan
node scripts/slack-feature.mjs toggle streaming-plan
```

The config file is `features.json` in the state directory by default. Override it with `ASIDE_SLACK_FEATURES_CONFIG` or `SLACK_FEATURES_CONFIG`.

To receive Lab events in the receiver, set the following and use an app created from `slack-app-manifest.lab.yaml`:

```bash
export ASIDE_SLACK_LAB=1
```

`/routines` is a compatibility alias for `/lab`. Slash commands cannot be invoked inside a thread.

## Three-split bot icons and Aside dark theme

[`assets/icons/`](../assets/icons/) in the repository root provides three ready-to-upload SVGs for workspace and bot profiles:

- `browser.svg`: outer circle (`Browser` / harness)
- `routines.svg`: tilted ellipse (`Routines` bot)
- `agent.svg`: X-shaped four-point star (`Agent` bot)

To match the Aside dark tone in Slack Desktop (Preferences → Themes → Create a custom theme), paste this four-color string (`#0069A8` gives 5.86:1 contrast with white text for WCAG AA; Slack custom themes apply per user on desktop only, while workspace name and bot icons carry over to mobile):

```text
#171717,#0069A8,#00C950,#FB2C36
```

## Verification scope

The self-tests cover manifests, output rules, shell syntax, dry-run payloads, hook arguments and stdin, the WebSocket 4 MB limit, reconnect backoff, queue rotation, fail-closed owner behavior, JavaScript/Python state-path parity, Feature Lab core and plugins, and the Feature Lab CLI.
