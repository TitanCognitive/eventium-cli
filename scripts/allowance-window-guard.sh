#!/usr/bin/env bash
# Refuses to let a measurement start before its allowance window opens, and
# prints the artifact the evidence must be bound to.
#
# WHY THIS IS A SCRIPT AND NOT A JUDGEMENT CALL
#
# On 2026-11-27 the session header said "Today's date is 2026-11-28" while
# api.eventium.ai's own Date header said Fri, 27 Nov 2026 23:24 GMT. Neither was
# wrong: this machine is UTC+01:00, so local and UTC straddled midnight and the
# header was reporting local date, correctly.
#
# Had the burst fired on that header, request #1 would have been refused by the
# EXHAUSTED daily budget rather than by a rate limiter -- and every
# discriminator (a date rather than seconds, no Retry-After, no X-RateLimit-*,
# accounting:"account") would have pointed at the budget. A 429 from an arm
# designed to produce a 429 reads as success, so the contamination would have
# been invisible in the result.
#
# The clock that matters is the one holding the counter. This asks that host.
#
# Usage:  allowance-window-guard.sh 2026-11-28
# Exits 0 and prints DIGEST/SERVER_TIME when the window is open; 1 otherwise.

set -euo pipefail

WINDOW_OPENS_ON="${1:?usage: allowance-window-guard.sh YYYY-MM-DD}"
HOST="${EVENTIUM_HOST:-https://api.eventium.ai}"

headers="$(curl -sS -m 25 -D - -o /dev/null "$HOST/api/health")"
server_date="$(printf '%s' "$headers" | grep -i '^date:' | head -1 | sed 's/^[Dd]ate:[[:space:]]*//' | tr -d '\r')"

if [ -z "$server_date" ]; then
  echo "REFUSED: $HOST served no Date header, so the window cannot be established." >&2
  echo "A missing instrument is not an open window." >&2
  exit 1
fi

# Normalised by the host's own clock, never by this machine's.
server_day="$(date -u -d "$server_date" +%Y-%m-%d)"
server_iso="$(date -u -d "$server_date" +%Y-%m-%dT%H:%M:%SZ)"

# An independent clock with no relationship to this platform. Two instruments
# (the platform host plus the local shell) cannot distinguish "their clock is
# off and my shell drifted with it" from "my own date means something else".
# Phase 7 supplied this arm; it is what separates a wrong clock from a misread
# one, so it is recorded rather than merely consulted.
control_date="$(curl -sS -m 25 -D - -o /dev/null https://www.cloudflare.com 2>/dev/null \
  | grep -i '^date:' | head -1 | sed 's/^[Dd]ate:[[:space:]]*//' | tr -d '\r' || true)"
control_day=""
if [ -n "$control_date" ]; then control_day="$(date -u -d "$control_date" +%Y-%m-%d)"; fi

echo "SERVER_TIME   $server_iso   ($HOST)"
echo "SERVER_DAY    $server_day"
echo "CONTROL_DAY   ${control_day:-UNAVAILABLE}   (www.cloudflare.com, unrelated clock)"
echo "LOCAL_DAY     $(date -u +%Y-%m-%d)   (NOT an authority; recorded to expose a straddle)"

if [ -n "$control_day" ] && [ "$control_day" != "$server_day" ]; then
  echo "REFUSED: the platform host and an unrelated clock disagree on the day." >&2
  echo "That is a real anomaly, not a rounding artifact. Investigate before spending." >&2
  exit 1
fi

if [ "$server_day" \< "$WINDOW_OPENS_ON" ]; then
  echo "REFUSED: window opens $WINDOW_OPENS_ON; the host says it is $server_day." >&2
  exit 1
fi

# Bind the evidence to the serving artifact, not only to a clock. `commit_sha`
# on this host read byte-identical across a successful deploy and labels itself
# identity_verifiable:false, so the DERIVED digest is the usable identity.
digest="$(curl -sS -m 25 "$HOST/api/health" -H 'Accept: application/json' \
  | grep -oE '"source_digest_prefix":"[^"]*"' | cut -d'"' -f4 || true)"
echo "DIGEST        ${digest:-UNAVAILABLE}   (derived; bind evidence to this, not to commit_sha)"
echo "WINDOW OPEN"
