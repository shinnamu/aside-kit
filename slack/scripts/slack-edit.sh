#!/usr/bin/env bash
# Edit one of this bot's Slack posts. Implementation lives in slack_cli.py.
set -euo pipefail
exec python3 "$(dirname "$0")/slack_cli.py" edit "$@"
