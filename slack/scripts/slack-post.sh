#!/usr/bin/env bash
# Post a markdown-shaped Slack message. Implementation lives in slack_cli.py.
set -euo pipefail
exec python3 "$(dirname "$0")/slack_cli.py" post "$@"
