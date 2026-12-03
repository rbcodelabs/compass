#!/usr/bin/env bash
# One real chat turn through the HTTP API: LAN sign-in (with the configured access code and the first allowed email), then POST /api/agent/turn,
# then wait for the run to finish. Exit 0 only if the run SUCCEEDED and an assistant reply was stored. Prints no secrets.
# On exit (including on failure), archives the test conversation through the app API and removes its labeled sandbox container unless --keep is passed.
#   e2e-turn.sh [--keep] [--expect REGEX] ["message"]
#     --keep:   leave the conversation unarchived and its sandbox container in place for debugging
#     --expect: the stored reply must match REGEX (case-insensitive), and the app log must show no
#               OAuth/MCP identifier errors during the turn (proves the Compass tools are reachable)
set -uo pipefail
EXPECT=""; KEEP=0
while [ $# -gt 0 ]; do
  case "$1" in
    --keep) KEEP=1; shift ;;
    --expect) EXPECT="${2:?--expect needs a regex}"; shift 2 ;;
    --) shift; break ;;
    -*) echo "unknown option: $1" >&2; exit 2 ;;
    *) break ;;
  esac
done
COMPASS_HOME="${COMPASS_HOME:-$HOME/compass-lan-test}"; APP="${APP_CONTAINER:-compass-lan-test-app}"; PG="${PG_CONTAINER:-compass-lan-test-pg}"
MSG="${1:-reply with the single word ok}"; H="${LOCAL_HOST:-127.0.0.1:3180}"
ORIGIN=$(grep -E '^NEXT_PUBLIC_APP_URL=' "$COMPASS_HOME/app.conf.env" | tail -1 | cut -d= -f2-)
# An https app URL (Tailscale serve) must be used as is: the session cookie is Secure and is only sent back over https. Plain-http deployments use the local port.
case "$ORIGIN" in https://*) BASE="${BASE_URL:-$ORIGIN}";; *) BASE="${BASE_URL:-http://$H}";; esac
PQ=(podman exec "$PG" psql -U compass -d compass -At)
WS=""; RUN=""; CONV=""; J=""
cleanup() {
  local rc=$?
  if [ "$KEEP" = 0 ]; then
    if [ -z "$CONV" ] && [ -n "$RUN" ]; then
      CONV=$("${PQ[@]}" -c "select conversation_id from compass_prod.agent_runs where id='$RUN'" 2>/dev/null || true)
    fi
    if [ -n "$CONV" ]; then
      if [ -n "$WS" ] && [ -n "$BASE" ] && [ -n "$J" ] && [ -f "$J" ]; then
        local arch
        arch=$(curl -s -m10 -b "$J" -o /dev/null -w '%{http_code}' -X PATCH "$BASE/api/agent/conversations/$CONV?workspaceId=$WS" \
          -H 'content-type: application/json' -H "Origin: $ORIGIN" -d '{"archived":true}' 2>/dev/null || true)
        echo "cleanup: archived conversation $CONV (HTTP ${arch:-err})"
      fi
      local cname lbl
      for cname in "compass-agent-conv-$CONV" "compass-agent-conv-dev-$CONV"; do
        lbl=$(podman exec "$APP" podman inspect --format '{{index .Config.Labels "compass.sandbox"}}' "$cname" 2>/dev/null || true)
        if [ "$lbl" = "1" ]; then
          podman exec "$APP" podman rm -f "$cname" >/dev/null 2>&1 && echo "cleanup: removed sandbox container $cname" || true
        fi
      done
    fi
  elif [ -n "$CONV" ]; then
    echo "cleanup: skipped (--keep); conversation $CONV left unarchived"
  fi
  [ -n "$J" ] && rm -f "$J" "$J".*
  exit "$rc"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

CODE=$(podman exec "$APP" printenv COMPASS_LAN_SIGNIN_CODE); EM=$(podman exec "$APP" printenv COMPASS_LAN_SIGNIN_EMAILS | cut -d, -f1)
START=$(date -u +%Y-%m-%dT%H:%M:%S)
J=$(mktemp)
curl -s -c "$J" -o "$J.page" "$BASE/login"
T=$(grep -o 'name="csrf"[^>]*value="[A-Za-z0-9_-]*"' "$J.page" | grep -o 'value="[^"]*"' | cut -d'"' -f2)
signin=$(curl -s -m10 -b "$J" -c "$J" -o /dev/null -w '%{http_code} %{redirect_url}' -X POST "$BASE/api/lan-signin" -H 'Origin: null' --data-urlencode "email=$EM" --data-urlencode "code=$CODE" --data-urlencode "csrf=$T")
echo "base: $BASE"; echo "sign-in: $signin"; case "$signin" in 303*dashboard*|303*"$ORIGIN"*) ;; *) echo "sign-in failed" >&2; exit 1;; esac
WS=$("${PQ[@]}" -c "select id from compass_prod.workspaces order by created_at limit 1"); [ -n "$WS" ] || { echo "no workspace yet (complete onboarding once)" >&2; exit 1; }
BODY=$(python3 -c 'import json,sys;print(json.dumps({"workspaceId":sys.argv[1],"message":sys.argv[2]}))' "$WS" "$MSG")
resp=$(curl -s -m60 -b "$J" -X POST "$BASE/api/agent/turn" -H 'content-type: application/json' -H "Origin: $ORIGIN" -d "$BODY" -w '\nHTTP %{http_code}')
echo "$resp" | tail -1
RUN=$(echo "$resp" | grep -o '"runId":"[^"]*"' | cut -d'"' -f4 || true)
CONV=$(echo "$resp" | grep -o '"conversationId":"[^"]*"' | cut -d'"' -f4 || true)
[ -n "$RUN" ] || { echo "turn did not start: $resp" >&2; exit 1; }
for _ in $(seq 60); do st=$("${PQ[@]}" -c "select status from compass_prod.agent_runs where id='$RUN'"); case "$st" in RUNNING|QUEUED|"") sleep 5;; *) break;; esac; done
"${PQ[@]}" -F ' | ' -c "select status,coalesce(error_code,''),left(coalesce(error,''),160),event_count,model,round(extract(epoch from finished_at-started_at)::numeric,1)||'s' from compass_prod.agent_runs where id='$RUN'"
reply=$("${PQ[@]}" -c "select left(m.content,200) from compass_prod.agent_messages m join compass_prod.agent_runs r on r.conversation_id=m.conversation_id where r.id='$RUN' and m.role='assistant' order by m.created_at desc limit 1")
echo "assistant reply: ${reply:-<none>}"
[ "$st" = SUCCEEDED ] && [ -n "$reply" ] || exit 1
if [ -n "$EXPECT" ]; then
  full=$("${PQ[@]}" -c "select m.content from compass_prod.agent_messages m join compass_prod.agent_runs r on r.conversation_id=m.conversation_id where r.id='$RUN' and m.role='assistant' order by m.created_at desc limit 1")
  echo "$full" | grep -Eiq -- "$EXPECT" || { echo "reply does not match /$EXPECT/" >&2; exit 1; }
  errs=$(podman logs --since "$START" "$APP" 2>&1 | grep -c "OAuth identifiers must use HTTPS\|unexpected error validating bearer token" || true)
  echo "MCP/OAuth errors in the app log during the turn: $errs"; [ "$errs" = 0 ] || exit 1
  echo "expectation /$EXPECT/ met"
fi
