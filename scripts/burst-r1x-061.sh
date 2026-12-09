#!/usr/bin/env bash
# R1X-061: five turns with no deliberate spacing, then an honest account of
# what was spent.
#
# Rehearsed against a local stub before being pointed at production, so the
# production run exercises the code path this script was debugged on. The
# rehearsal found two bugs that would otherwise have been paid for in real
# requests -- see the notes at each site.
#
# Usage:
#   burst-r1x-061.sh <model-id> <trace-file> [count]
#
# Deliberately does NOT read the clock. The window check is
# `allowance-window-guard.sh`, run separately and first: one concept, one
# implementation, because two copies of a check are two things that can
# disagree.

set -uo pipefail

MODEL="${1:?usage: burst-r1x-061.sh <model-id> <trace-file> [count]}"
TRACE="${2:?usage: burst-r1x-061.sh <model-id> <trace-file> [count]}"
COUNT="${3:-5}"
CLI="${EVENTIUM_CLI:-cli/dist/main.js}"

rm -f "$TRACE" "$TRACE".out.* "$TRACE".err.*

echo "=== burst: $COUNT x exec --max-steps 1 --model $MODEL (sequential, no sleep) ==="

for i in $(seq 1 "$COUNT"); do
  # --max-steps 1 bounds this to ONE turn request: measured against a stub and
  # pinned by cli/test/step-bound.test.ts. --model skips the models preflight,
  # so these are unbroken POSTs rather than interleaved GET/POST -- which
  # matters because a rate 429 landing on a models read would be the
  # right-shaped observation about the wrong request.
  #
  # SEQUENTIAL, which is the literal reading of the agreed "unspaced". BUG
  # FOUND IN REHEARSAL: the first draft used `&` + `wait` and fired all five
  # CONCURRENTLY. That is a different and more aggressive arm -- a burst
  # limiter can refuse five simultaneous requests it would allow back-to-back
  # -- and concurrency was never registered. Swapping in the stronger
  # experiment after the window opened is exactly what pre-registration exists
  # to prevent.
  # WALL CLOCK. The trace durationMs is time-to-FIRST-BYTE: it is computed right
  # after response.ok and the header read, BEFORE the SSE stream is consumed. A turn
  # that streams for ten seconds can report 300ms. "How long is the connection held
  # open" -- the question for overlapping a concurrent read -- needs this number.
  t0=$(date -u +%s%3N)
  EVENTIUM_TRACE="$TRACE" \
    node "$CLI" exec "Reply with the single word: ok" \
    --max-steps 1 --model "$MODEL" --quiet \
    >"$TRACE.out.$i" 2>"$TRACE.err.$i"
  rc=$?
  t1=$(date -u +%s%3N)
  printf "  %d/%d issued (exit %s) wall=%sms  [UPPER BOUND on the turn: incl. ~160ms CLI startup (measured) + session bookkeeping]
" "$i" "$COUNT" "$rc" "$((t1 - t0))"
done

echo
echo "=== every request on the wire, from the client's own trace ==="
python3 - "$TRACE" <<'PY'
import io, json, sys

path = sys.argv[1]
rows = []
try:
    for line in io.open(path, encoding="utf-8"):
        line = line.strip()
        if line:
            rows.append(json.loads(line))
except FileNotFoundError:
    print("NO TRACE WRITTEN -- the burst did not reach the transport at all.")
    raise SystemExit(1)

rows.sort(key=lambda r: r.get("ts", ""))
for r in rows:
    # `reason` and `code` pass through safeTraceToken, so neither can carry a
    # credential this client holds.
    extra = " ".join(f"{k}={r[k]}" for k in ("reason", "code", "requestId") if r.get(k))
    print(f"  {r.get('ts','?')}  {r.get('method','?'):4} {r.get('path','?'):28} "
          f"{str(r.get('status','-')):>4}  {r.get('durationMs','?')}ms  {extra}")

turns = [r for r in rows if str(r.get("path", "")).endswith("/turn")]
models = [r for r in rows if "models" in str(r.get("path", ""))]
by_status = {}
for r in turns:
    by_status[r.get("status")] = by_status.get(r.get("status"), 0) + 1

print()
print(f"  requests on the wire : {len(rows)}")
print(f"  turn POSTs           : {len(turns)}   by status: {by_status}")
print(f"  models GETs          : {len(models)}   (expected 0 with --model supplied)")

stamps = sorted(r["ts"] for r in rows if "ts" in r)
if len(stamps) > 1:
    print(f"  first -> last        : {stamps[0]} -> {stamps[-1]}")
    print("  (the spread IS the spacing: 'no deliberate delay', not 'simultaneous')")

# An implausible zero is its own detector.
if not turns:
    print("\n  NO TURN REQUESTS. The burst measured nothing -- do not report a result.")
    raise SystemExit(1)
PY

echo
echo "=== per invocation: stdout (the answer) and stderr (progress AND errors) ==="
# NOT a success signal. BUG FOUND IN REHEARSAL: `exec` writes to stderr on a
# SUCCESSFUL run -- all five rehearsal invocations printed "ok" there -- and an
# earlier version of this script labelled non-empty stderr as failure, which
# would have read five successes as five failures. The status codes in the
# trace above are the verdict; this block is only context for reading them.
for i in $(seq 1 "$COUNT"); do
  printf -- '--- %d --- stdout: %s | stderr: %s\n' "$i" \
    "$(head -c 120 "$TRACE.out.$i" 2>/dev/null | tr '\n' ' ')" \
    "$(head -c 160 "$TRACE.err.$i" 2>/dev/null | tr '\n' ' ')"
done
