#!/usr/bin/env bash
# The six directed handoff tests between CLI, VS Code and Apex.
#
# "Directed" = ordered pairs, because a handoff is not symmetric: CLI -> VS Code
# exercises a different path from VS Code -> CLI. Three surfaces give six.
#
#   H1  CLI      -> VS Code
#   H2  VS Code  -> CLI
#   H3  CLI      -> Apex
#   H4  Apex     -> CLI
#   H5  VS Code  -> Apex
#   H6  Apex     -> VS Code
#
# WHAT THIS SCRIPT DOES AND DOES NOT CLAIM.
#
# Each test has an OFFLINE part (does the handle survive the transfer, and do
# both surfaces agree about what it means) and a LIVE part (does the execution
# itself continue). This script runs the offline parts now and reports the live
# parts as BLOCKED with the reason, rather than skipping them silently.
#
# A BLOCKED test is not a passing test. The exit code counts only what ran.
#
# Usage:  bash devtools/scripts/handoff-tests.sh
set -uo pipefail

# Exit 0 even when tests are BLOCKED. Opt-in, because the default must not let
# a gate read an incomplete run as a complete one.
ALLOW_BLOCKED=0
for arg in "$@"; do
  case "$arg" in
    --allow-blocked) ALLOW_BLOCKED=1 ;;
    -h|--help)
      echo "usage: handoff-tests.sh [--allow-blocked]"
      echo
      echo "exit codes:"
      echo "   0  every test ran and passed"
      echo "   1  a test FAILED"
      echo "  75  ran clean but INCOMPLETE -- tests were blocked by a prerequisite."
      echo "      EX_TEMPFAIL: the right action is to re-run once the prerequisite"
      echo "      lands, which is what makes it distinct from a failure."
      echo "      Pass --allow-blocked to accept an incomplete run as 0."
      exit 0
      ;;
  esac
done

cd "$(dirname "$0")/.." || exit 1
ROOT="$PWD"
# A FUNCTION, not a string. `CLI="node $ROOT/..."` word-splits on the space in
# "Eventium Platform" and every invocation failed with exit 1 -- which looked
# exactly like a broken feature. The binary was fine; the harness was not.
cli() { node "$ROOT/cli/dist/main.js" "$@"; }

PASS=0
FAIL=0
BLOCKED=0

ok()      { printf '  \033[32mPASS\033[0m  %s\n' "$1"; PASS=$((PASS + 1)); }
bad()     { printf '  \033[31mFAIL\033[0m  %s\n' "$1"; FAIL=$((FAIL + 1)); }
blocked() { printf '  \033[33mBLOCKED\033[0m  %s\n     reason: %s\n' "$1" "$2"; BLOCKED=$((BLOCKED + 1)); }

# A handle in the exact form the VS Code picker copies (formatHandle).
SESSION="22222222-2222-4222-8222-222222222222"
REQUEST="aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"
PROJECT="11111111-1111-4111-8111-111111111111"
HANDLE="session=$SESSION request=$REQUEST cursor=1234"

expect_exit() { # label, expected, command...
  local label="$1" want="$2"; shift 2
  "$@" >/dev/null 2>&1
  local got=$?
  if [ "$got" = "$want" ]; then ok "$label (exit $got)"; else bad "$label (exit $got, wanted $want)"; fi
}

echo
echo "=============================================================="
echo " Directed handoff tests — offline parts"
echo "=============================================================="

if [ ! -f "$ROOT/cli/dist/main.js" ]; then
  echo "  cli/dist/main.js missing — run: (cd cli && npm run build)"
  exit 1
fi

echo
echo "H2  VS Code -> CLI   (a handle copied from the picker, read by the CLI)"
# This is the one directed pair fully exercisable with no credential and no
# deploy, because the artifact crossing the boundary is text.
expect_exit "accepts the handle the picker produces" 0 \
  cli sessions --handle "$HANDLE"
expect_exit "refuses a handle with no request id" 2 \
  cli sessions --handle "session=$SESSION"
expect_exit "refuses a non-integer cursor rather than rounding it" 2 \
  cli sessions --handle "session=$SESSION request=$REQUEST cursor=1.5"
expect_exit "refuses text assembled from two handles" 2 \
  cli sessions --handle "session=$SESSION session=other request=$REQUEST"
expect_exit "refuses an unknown field rather than ignoring it" 2 \
  cli sessions --handle "session=$SESSION request=$REQUEST tenant=acme"

# A 19-digit cursor must survive verbatim: Number() would round it to a
# position the server never issued, and a mangled cursor reads as an unknown
# id, which DISPATCHES instead of tailing.
out=$(cli sessions --handle "session=$SESSION request=$REQUEST cursor=9007199254740993" 2>&1)
if printf '%s' "$out" | grep -q '9007199254740993'; then
  ok "carries a 19-digit cursor without precision loss"
else
  bad "19-digit cursor was altered: $(printf '%s' "$out" | grep -o 'cursor.*' | head -1)"
fi

echo
echo "H2b  VS Code -> CLI   (the handle driving the DEPLOYED /v1 commands)"
# `GET /v1/approvals` and `POST /v1/requests/{id}/cancel` are both in the
# deployed route table, and the handle carries the ids they need. So the
# handle-to-command half of these is exercisable offline: a good handle must
# reach the credential step, and a bad one must be refused BEFORE any network
# call -- which is the part that matters, since a wrong id would read the wrong
# session or cancel the wrong execution.
expect_exit "approvals refuses a malformed handle before calling out" 2 \
  cli approvals --handle "session=$SESSION request=$REQUEST cursor=1.5"
expect_exit "approvals refuses a handle with no session id" 2 \
  cli approvals --handle "request=$REQUEST"
expect_exit "cancel refuses a malformed handle before calling out" 2 \
  cli cancel --handle "session=$SESSION session=other request=$REQUEST"
expect_exit "cancel refuses a handle with no request id" 2 \
  cli cancel --handle "session=$SESSION"
expect_exit "approvals requires a session when given neither" 2 cli approvals
expect_exit "cancel requires an execution when given neither" 2 cli cancel

expect_exit "events refuses a malformed handle before calling out" 2 \
  cli events --handle "session=$SESSION request=$REQUEST cursor=1.5"
expect_exit "events requires a session when given neither" 2 cli events

# `reattach` is requirement 1 and addresses ONE exact (project, session,
# request) tuple, so its refusals are the ones that matter most offline: a
# wrong id here reads another execution's history, and the server checks the
# three against each other before any lookup.
expect_exit "reattach refuses a malformed handle before calling out" 2 \
  cli reattach --handle "session=$SESSION request=$REQUEST cursor=1.5"
expect_exit "reattach requires all three ids, not two" 2 \
  cli reattach --handle "$HANDLE"
expect_exit "reattach requires an execution when given nothing" 2 cli reattach
# --since here is a SEQUENCE, not a cursor id. A value from `events` is
# meaningless to this route, and a client that accepted one would resume from
# a position this route never issued.
expect_exit "reattach refuses a non-integer sequence" 2 \
  cli reattach --session "$SESSION" --request "$REQUEST" --project "$PROJECT" --since 1.5
expect_exit "reattach refuses a negative sequence" 2 \
  cli reattach --session "$SESSION" --request "$REQUEST" --project "$PROJECT" --since -1

# The handle gained an OPTIONAL project field; a handle carrying one must
# supply it without a flag, and one carrying an EMPTY project is refused
# rather than sent as an empty path segment.
expect_exit "reattach refuses a handle with an empty project" 2 \
  cli reattach --handle "session=$SESSION request=$REQUEST project="  
expect_exit "events refuses a malformed --since rather than sending it" 2 \
  cli events --session "$SESSION" --since "1.5"

# A GOOD handle must get PAST parsing. Without a credential it then stops at
# the credential step, which is a different failure -- so the arm proves the id
# was extracted rather than the handle rejected. Asserted as "not 2", because 2
# is the parse/usage refusal above.
cli approvals --handle "$HANDLE" >/dev/null 2>&1
code=$?
if [ "$code" != "2" ]; then
  ok "a good handle yields a session id and proceeds past parsing (exit $code)"
else
  bad "a good handle was refused as malformed"
fi
cli cancel --handle "$HANDLE" >/dev/null 2>&1
code=$?
if [ "$code" != "2" ]; then
  ok "a good handle yields an execution id and proceeds past parsing (exit $code)"
else
  bad "a good handle was refused as malformed"
fi

echo
echo "H1  CLI -> VS Code   (a handle produced by the CLI, read by the extension)"
# The CLI does not yet PRODUCE a handle for export -- it only consumes one.
# Stated rather than silently skipped.
# The FORMAT half is now exercisable: `--json` re-emits a handle canonically,
# through the same formatHandle the extension's picker uses. What stays blocked
# is the DATA half -- the CLI cannot list remote sessions, so it has nothing of
# its own to export.
canon=$(cli sessions --handle "cursor=0  request=$REQUEST
session=$SESSION" --json 2>/dev/null)
emitted=$(printf '%s' "$canon" | sed -n 's/.*"transfer":"\([^"]*\)".*/\1/p')
if [ -n "$emitted" ] && printf '%s' "$emitted" | grep -q "session=$SESSION"; then
  ok "re-emits a canonical handle from reordered, line-wrapped input"
else
  bad "no canonical handle emitted"
fi
# The emitted form must itself parse, or "canonical" is a claim about a format
# nothing round-trips.
expect_exit "the re-emitted handle parses back" 0 cli sessions --handle "$emitted"
# A zero cursor must survive as 0: absent means "from the beginning" and 0
# means "no events", and they are different positions.
if printf '%s' "$emitted" | grep -q 'cursor=0'; then
  ok "a zero cursor survives re-emission as 0"
else
  bad "zero cursor lost in re-emission: $emitted"
fi
# A refusal must be machine-readable so a consumer cannot read it as success.
rej=$(cli sessions --handle "session=s request=r cursor=1.5" --json 2>/dev/null)
if printf '%s' "$rej" | grep -q '"ok":false'; then
  ok "a refusal is machine-readable and says ok:false"
else
  bad "refusal not machine-readable"
fi

blocked "CLI exports a handle of its OWN (the data half of H1)" \
  "the CLI cannot list remote sessions until discovery is SERVED END TO END, so it has no handle of its own to export. The proxy half landed: 12c4142 is deployed and the route answers 401 at the edge. Apex is the remaining half -- it sits at f3c9cab, which does not implement the discovery COLLECTION (GET /v1/projects/{id}/sessions). It DOES implement the exact-recovery route, so the two must not be spoken of as one. AND THE FOUR-CANDIDATE INTEGRATION 7170a56 DOES NOT RESTORE IT -- Phase 7 and Phase 5 both parsed it by AST with controls (57 route handlers at f3c9cab, 57 at 7170a56, 64 at 2c0642d) and list_project_sessions is absent at the first two. The owner has since ruled 7170a56 is NOT to be deployed. APEX RC 3a29676 HAS CONDITIONAL OWNER GO as of 2026-11-29 and DOES carry the collection -- verified by AST rather than inherited: 30 route handlers, list_project_sessions and exact_request_events both present, and Phase 5s cumulative f2ca2140c1f90bb24595ea53baa3cba9ca1fa5a4 is an ancestor of it, so the two agree rather than compete. An RC with GO is not automatically the RC that fixes a given blocker, which is why this was checked rather than assumed. TWO HOPS REMAIN AND BOTH ARE NEEDED: (a) 3a29676 actually DEPLOYED -- GO is conditional, subject to the existing gates and post-deployment verification, and a pin moving is a different event from an RC being approved; (b) the ATLAS ENTITLEMENT, still absent -- re-measured 2026-11-29T01:25Z, reason atlas_entitlement_absent. The deploy closes the Apex hop; the entitlement closes the authorization hop. Saying \"four Apex candidates approved\" invites the opposite assumption. The FORMAT half above passes."

echo
echo "H3/H4  CLI <-> Apex,  H5/H6  VS Code <-> Apex"
for t in "H3  CLI -> Apex" "H4  Apex -> CLI" "H5  VS Code -> Apex" "H6  Apex -> VS Code"; do
  blocked "$t" \
    "needs TWO things, and the client half is no longer one of them. (1) THE ATLAS ENTITLEMENT: this host holds a working execution key the agent gateway accepts, and every /v1 surface answers 403 atlas_entitlement_absent -- an account grant, so another sign-in mints another key refused identically. (2) THE DISCOVERY COLLECTION SERVED END TO END: the API proxy 12c4142 is deployed (both routes answer 401 at the edge against a 404 control, three runs), but Apex sits at f3c9cab, which does not implement GET /v1/projects/{id}/sessions. NOT a prerequisite any more: a reattach path in this client. As of 2026-11-29 the client reads one exact execution back over GET .../requests/{id}/events, which IS implemented at f3c9cab -- measured by parsing the decorator list, because the decorator spans two lines and single-line greps missed it. Implemented against the contract and unexercised against a live server; that is an evidence gap, not a missing capability. None of this is a client defect."
done

echo
echo "=============================================================="
printf " ran: %d passed, %d failed   |   not run: %d blocked\n" "$PASS" "$FAIL" "$BLOCKED"
echo "=============================================================="
echo
echo " A BLOCKED test is NOT a passing test. H2 is fully exercisable"
echo " offline and passes. H1 passes its FORMAT half; its data half and"
echo " H3-H6 are gated on prerequisites named per test -- discovery SERVED"
echo " END TO END and the ATLAS ENTITLEMENT on this account. The client"
echo " half is no longer a prerequisite: reattach landed 2026-11-29 over"
echo " a GET that is implemented at the deployed Apex pin. Neither"
echo " remaining item is a client defect."
echo
echo " The proxy half of the first one LANDED on 2026-11-28: 12c4142 is"
echo " deployed and both routes answer 401 at the edge against a 404"
echo " control. That is REGISTRATION, not availability -- the 401 comes"
echo " from the gateway before any forward, and Apex sits at f3c9cab,"
echo " which does not implement the discovery COLLECTION. It does"
echo " implement the exact-recovery route, so "predates the routes""
echo " is too broad -- the two moved separately. The blocker MOVED"
echo " rather than cleared, and re-testing the proxy will not change it."
echo

# THE EXIT CODE MUST NOT COLLAPSE "INCOMPLETE" INTO "PASSED".
#
# Phase 7 found this, and it is this project's own principle turned on its own
# harness: BLOCKED was counted, printed, and never reached the exit code, so a
# run with 5 of 15 tests not executed exited 0. The banner said "a BLOCKED test
# is not a passing test" in prose, to a human, while the exit code said success
# to a gate -- exactly the collapse the product code refuses when it keeps
# `unreadable` out of exit 0 so a script cannot read "I could not read the
# response" as "there is nothing there".
#
# Three states, because two cannot carry it:
#   1   something FAILED
#  75   nothing failed and not everything RAN  (EX_TEMPFAIL: re-run when the
#       prerequisite lands -- which is why it is not 1, since nothing is broken)
#   0   everything ran and passed
if [ "$FAIL" -ne 0 ]; then
  echo " exit 1: a test failed."
  exit 1
fi
if [ "$BLOCKED" -ne 0 ] && [ "$ALLOW_BLOCKED" -eq 0 ]; then
  echo " exit 75: nothing failed, and $BLOCKED test(s) did not run."
  echo "          This is NOT a pass. Re-run when the prerequisites land, or"
  echo "          pass --allow-blocked to accept an incomplete run as 0."
  exit 75
fi
exit 0
