#!/usr/bin/env bash
# Exercise verify-lane-boundary.mjs against known outcomes before it is ever
# used to measure. Each scenario names the exit code the script DOCUMENTS.
#
# Two guards, both earned:
#   * the stub binds an OS-ASSIGNED port and the runner reads it back, because
#     two hand-picked ports were already occupied on this machine;
#   * every response carries a NONCE the runner verifies, because the first
#     version probed a stranger on an occupied port and reported five
#     confident scenario results that all measured one foreign server.
set -u

S="$(dirname "$0")"
# Resolved against THIS SCRIPT, not the caller cwd. It was cwd-relative,
# so running it from devtools/ looked for devtools/devtools/... and node
# exited 1 -- which happens to be the expected exit for four of the eight
# scenarios, so a crash reported as four passes. A harness that cannot
# find the instrument must say so, not score.
PROBE="$S/verify-lane-boundary.mjs"
[ -f "$PROBE" ] || { echo "ABORT: probe not found at $PROBE"; exit 1; }
PASS=0
FAIL=0

# scenario:expected_exit:key_class
CASES="
holds:0:real
widened:1:real
lane-a-refused:1:real
control-not-404:1:real
lane-b-wrong-gate:1:real
dependency:2:real
holds:2:sandbox
"

for case in $CASES; do
  sc="${case%%:*}"
  rest="${case#*:}"
  want="${rest%%:*}"
  klass="${rest#*:}"

  nonce="nonce-$RANDOM-$RANDOM"
  : > "${TMPDIR:-/tmp}/lane-stub.out"
  SCENARIO="$sc" STUB_NONCE="$nonce" node "$S/lane-boundary-stub.mjs" > "${TMPDIR:-/tmp}/lane-stub.out" 2>&1 &
  stub_pid=$!

  port=""
  for _ in 1 2 3 4 5 6 7 8 9 10; do
    port=$(grep -ao 'STUB READY port=[0-9]*' "${TMPDIR:-/tmp}/lane-stub.out" 2>/dev/null | head -1 | cut -d= -f2)
    [ -n "$port" ] && break
    grep -q 'STUB FAILED TO BIND' "${TMPDIR:-/tmp}/lane-stub.out" 2>/dev/null && break
    sleep 0.3
  done

  if [ -z "$port" ]; then
    echo "SKIPPED $sc -- stub never became ready:"
    sed 's/^/    /' "${TMPDIR:-/tmp}/lane-stub.out"
    kill "$stub_pid" 2>/dev/null
    FAIL=$((FAIL + 1))
    continue
  fi

  # THE INSTRUMENT CHECK: is the thing answering actually mine?
  seen=$(curl -s -o /dev/null -D - "http://127.0.0.1:$port/api/dev/agent/models" 2>/dev/null \
         | tr -d '\r' | awk -F': ' 'tolower($1)=="x-lane-stub"{print $2}')
  if [ "$seen" != "$nonce" ]; then
    echo "ABORTED $sc -- answered by something that is NOT my stub (nonce '$seen')"
    kill "$stub_pid" 2>/dev/null
    FAIL=$((FAIL + 1))
    continue
  fi

  out=$(EVENTIUM_API_HOST="http://127.0.0.1:$port" \
        EVENTIUM_API_KEY=stub-key-not-a-real-credential \
        EVENTIUM_KEY_CLASS="$klass" \
        node "$PROBE" 2>&1)
  got=$?
  kill "$stub_pid" 2>/dev/null

  headline=$(printf '%s\n' "$out" | grep -aE '^OK:|^COULD NOT RUN|^BOUNDARY IS NOT|^LANE A OK' | head -1 | cut -c1-50)
  if [ "$got" = "$want" ]; then
    PASS=$((PASS + 1))
    printf '  ok    %-18s class=%-7s exit=%s  %s\n' "$sc" "$klass" "$got" "$headline"
  else
    FAIL=$((FAIL + 1))
    printf '  FAIL  %-18s class=%-7s exit=%s want=%s  %s\n' "$sc" "$klass" "$got" "$want" "$headline"
  fi
done

# The unreachable path needs NO stub: point the probe at a port nothing
# listens on. This is the one case the scenario loop cannot stage, and it
# exercises `fail()` after four transport failures rather than after an HTTP
# status — a different code path to the same exit 2.
out=$(EVENTIUM_API_HOST="http://127.0.0.1:9" \
      EVENTIUM_API_KEY=stub-key-not-a-real-credential \
      EVENTIUM_KEY_CLASS=real \
      node "$PROBE" 2>&1)
got=$?
headline=$(printf '%s\n' "$out" | grep -aE '^COULD NOT RUN' | head -1 | cut -c1-50)
if [ "$got" = 2 ]; then
  PASS=$((PASS + 1))
  printf '  ok    %-18s class=%-7s exit=%s  %s\n' "unreachable" "real" "$got" "$headline"
else
  FAIL=$((FAIL + 1))
  printf '  FAIL  %-18s class=%-7s exit=%s want=2  %s\n' "unreachable" "real" "$got" "$headline"
fi

echo
echo "exercised: $PASS matched, $FAIL did not"
[ "$FAIL" = 0 ] || exit 1
