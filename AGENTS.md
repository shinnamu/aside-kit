# aside-kit (`~/Projects/aside-kit`)

Zero-dependency local parts kit for Aside Browser (`order/`, `panel/slack/`, `magpie/`), using Node.js >=20 and bash only.

## Boundaries
- Keep runtime dependencies at zero (no external npm packages). Preserve the public module exports in `package.json`.
- Keep all code, comments, and fixtures sanitized (no personal tokens, IDs, or private paths).
- Public OSS repo (`github.com/shinnamu/aside-kit`): push only when explicitly requested. Shared repo rule: no `git stash`, stage only files you edited.

## Verification
```sh
cd ~/Projects/aside-kit && npm test
```

## Repo order

Where journeys and primary sources live and in what shape. See `docs/agents/repo-order.md`.
