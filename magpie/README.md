# aside-kit Magpie hooks

Zero-dependency Magpie gateway plugins for Aside Browser:

1. `tool-guard.middleware.js`: pure JS (moejs-safe) argument repairs (`bash` title/guardrails, `write_todos` `merge: true`, `repl` session ID date-prefix strip and top-level `const`/`let` -> `var`, `ask_user_question` Slack mrkdwn flatten), tool description pitfalls, and cache-stable error gates.
2. `skill-read-gate.middleware.js`: pure JS (moejs-safe) cache-stable gate reminding Aside to read `SKILL.md` before calling gated write APIs (`aside.sessions.update`, `aside.settings.set`, `aside.channels.*`, plus custom `extraRules`).
3. `entry-slack-thread/slack-thread.hooks.ts`: Bun gateway hook that hydrates Slack channel/group thread context on turn 1 with cache-stable placement. Fails open silently when no token is configured.
4. `entry-voice/voice-transcribe.hooks.ts`: Bun gateway hook that pre-transcribes inbound audio attachments and injects a cache-stable `<system_message>` transcript. Fails open cleanly when `transcribeBin` is unset or missing on disk.
5. `lib/shot.js`: optional REPL screenshot crop helper used when `tool-guard.middleware.js` is configured with `shotHelperPath`.

## Standard setup (`~/.config/magpie/plugins.json`)

Replace `/path/to/aside-kit` with your local clone path:

```json
{
  "plugins": [
    {
      "spec": "/path/to/aside-kit/magpie/entry-voice/voice-transcribe.hooks.ts",
      "options": {
        "gatewayTimeoutMs": 30000,
        "transcribeBin": "/path/to/transcribe"
      }
    },
    {
      "spec": "/path/to/aside-kit/magpie/entry-slack-thread/slack-thread.hooks.ts",
      "options": {
        "gatewayTimeoutMs": 2000,
        "tokenEnv": "SLACK_USER_TOKEN"
      }
    },
    {
      "spec": "/path/to/aside-kit/magpie/tool-guard.middleware.js",
      "options": {
        "shotHelperPath": "/path/to/aside-kit/magpie/lib/shot.js"
      }
    },
    {
      "spec": "/path/to/aside-kit/magpie/skill-read-gate.middleware.js"
    }
  ]
}
```

## Custom options

### `tool-guard.middleware.js`

```json
{
  "repairArgs": true,
  "hardenTools": true,
  "errorGate": true,
  "shotHelperPath": "/path/to/aside-kit/magpie/lib/shot.js",
  "extraBashGuards": [
    {
      "id": "launchctlEnableBlocked",
      "cmds": ["launchctl"],
      "subcmds": ["load", "bootstrap", "enable"],
      "envBypass": "OWNER_APPROVED",
      "message": "[tool-guard] Enabling a launchd job requires explicit approval (set OWNER_APPROVED=1)."
    }
  ],
  "toolNotes": {
    "ask_user_question": "[Card] Use unnumbered English action pairs for approvals (e.g. Confirm / Hold, Send / Don't send; never Submit / Cancel)."
  }
}
```

### `skill-read-gate.middleware.js`

```json
{
  "skillsRoot": "~/.aside/u/0/skills",
  "extraRules": [
    {
      "skill": "feeds",
      "tools": ["webfetch", "repl", "bash"],
      "pattern": "https?://(?:www\\.)?example\\.com/feed",
      "usedLabel": "example.com/feed"
    },
    {
      "skill": "ops",
      "path": "~/.aside/u/0/skills/user/ops/SKILL.md",
      "tools": ["edit_file", "write_file"],
      "pattern": "(?:^|/)deploy\\.yaml$",
      "usedLabel": "deploy.yaml"
    }
  ]
}
```

### `entry-slack-thread/slack-thread.hooks.ts`

```json
{
  "gatewayTimeoutMs": 2000,
  "ownerUserId": "U0123456789",
  "ownerName": "Owner",
  "tokenEnv": "SLACK_USER_TOKEN",
  "keychainService": "my-slack-user-token",
  "timeoutMs": 1500
}
```

`tokenEnv` is checked first (`process.env[tokenEnv]`, default `"SLACK_USER_TOKEN"`). `keychainService` is only queried on macOS when explicitly set in options. If neither yields a token, the hook fails open without calling Slack.

### `entry-voice/voice-transcribe.hooks.ts`

```json
{
  "gatewayTimeoutMs": 30000,
  "transcribeBin": "~/bin/transcribe",
  "sessionsRoot": "~/.aside/u/0/sessions",
  "timeoutMs": 25000,
  "extraArgs": ["--lang", "en"]
}
```

If `transcribeBin` is omitted, `process.env.VOICE_TRANSCRIBE_BIN` is checked as fallback. If unset or missing on disk, the hook fails open silently.
