#!/usr/bin/env bash
# Print one JSON line: UTC time plus each Claude/Codex seat's 7-day used fraction, fresh from acct.
set -euo pipefail
acct status --json --fresh 2>/dev/null | jq -c --arg t "$(date -u +%FT%TZ)" '{at:$t, seats:[.. | objects | select(has("tool") and has("windows") and (.email? != null)) | {tool, email, used:(.windows[0][1] // null)}]}'
