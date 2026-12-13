#!/usr/bin/env bash
# cc-health-check.sh — B.1 single definition of "green". App checks in /api/health/deep.
# Handles: (a) pm2 topology  (b) outside-in asset probe  (c) CF public-URL probe (rows 25-27+new).
# EXIT: 0=green  1=red  3=UNKNOWN (transient—never rollback on 3)  2=usage error
# CF-REDIRECT GUARD: --max-redirs 0 catches CF login-redirect as non-200; a
# genuine Cloudflare Access login-challenge redirect (team.cloudflareaccess.com
# /cdn-cgi/access/login/...) is then recognized as PASS, not FAIL (U51 fix).
#
# U014: added --remote mode (iterates registered clients, probes /api/health/deep
# via each gateway) and --dry-run (prints probes, writes nothing).
#
# PRES-045 / CC-H1 (refusal protection): when HTTP is unreachable (curl could
# not connect at all — code 000) this script no longer reports a blind
# indeterminate. It now inspects the pm2 service state and the cc-start.sh
# refusal receipt (PRES-045 receipt, written by scripts/cc-start.sh on a
# deterministic stale-build refusal):
#   - app stopped/errored, or a CURRENT matching refusal receipt → exit 1 RED.
#   - a just-launched app (pm2_pm_id_path/restart_time within --startup-grace
#     seconds, default 90) with no refusal receipt → exit 3 UNKNOWN
#     ("startup grace"), documented and bounded.
#   - HTTP unreachable with no usable service state for longer than
#     --unknown-deadline seconds (default 300) → exit 1 RED with
#     "persistent_unknown" as a separate actionable incident rather than
#     infinite silence. The deadline is tracked by the caller via
#     --unknown-since (a UTC ISO-8601 timestamp of the first UNKNOWN sighting);
#     without it the script reports exit 3 but stamps the emitted JSON with
#     "persistent_unknown":true once a receipt/state older than the deadline
#     is visible, so watchdog-cc.sh can escalate on the next pass.
#   - Recovery: when a refusal receipt exists and verified recovery is observed
#     (target app online AND the receipt's build digest matches the current
#     .next/BUILD_ID), the receipt is resolved/archived to <receipt>.resolved
#     so an old marker never pins a healthy box RED forever. A receipt whose
#     build digest no longer matches is treated as RESOLVED (stale receipt).
# All service/refusal inspection is read-only (pm2 jlist + file reads); this
# script never starts, stops or deletes anything.

set -uo pipefail
PORT="${CC_PORT:-4000}"; CANONICAL_DIR="${CC_CANONICAL_DIR:-}"; SKIP_PM2=0; JSON_ONLY=0
PUBLIC_URL="${CC_PUBLIC_URL:-}"
DRY_RUN=0; REMOTE_MODE=0
DATABASE_PATH="${DATABASE_PATH:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)/mission-control.db}"
# Trap-4: the pm2 gate scopes to THE TARGET APP (this name + this port), not to
# "every CC-ish process on the box". Boxes legitimately run demo/staging CC
# instances on other ports; those WARN, they never fail a production deploy.
PM2_APP_NAME="${CC_PM2_APP_NAME:-mission-control}"
# PRES-045: refusal receipt location. cc-start.sh writes this OUTSIDE .next so a
# failed build directory cannot destroy the only diagnostic. The default points
# at the CC install root's .cc-state directory; --receipt-path overrides it
# (tests use isolated fixtures).
REFUSAL_RECEIPT="${CC_REFUSAL_RECEIPT:-}"
STARTUP_GRACE="${CC_STARTUP_GRACE:-90}"
UNKNOWN_DEADLINE="${CC_UNKNOWN_DEADLINE:-300}"
UNKNOWN_SINCE="${CC_UNKNOWN_SINCE:-}"
# U51 build item: cc_port fact + override_ack_set fact, read-only, snapshotted
# at invocation time — reported in every JSON shape this script emits so a
# sweep can ledger "did this box report canonical port 4000 with no override
# ACK set" without a second probe. override_ack_set only reflects whether the
# ACK is set in THIS script's own environment right now; it is not a claim
# about what env the running pm2 process was actually launched with.
PORT_OVERRIDE_ACK_SET="false"
[[ "${CC_PORT_OVERRIDE_ACK:-0}" == "1" ]] && PORT_OVERRIDE_ACK_SET="true"
while [[ $# -gt 0 ]]; do
  case "$1" in
    --port)             PORT="$2";             shift 2 ;;
    --canonical-dir)    CANONICAL_DIR="$2";    shift 2 ;;
    --app-name)         PM2_APP_NAME="$2";     shift 2 ;;
    --public-url)       PUBLIC_URL="$2";       shift 2 ;;
    --disk-min-gb)                             shift 2 ;;
    --receipt-path)     REFUSAL_RECEIPT="$2";  shift 2 ;;
    --startup-grace)    STARTUP_GRACE="$2";    shift 2 ;;
    --unknown-deadline) UNKNOWN_DEADLINE="$2"; shift 2 ;;
    --unknown-since)    UNKNOWN_SINCE="$2";    shift 2 ;;
    --skip-pm2)         SKIP_PM2=1;            shift   ;;
    --deploy-gate)      DEPLOY_GATE=1;         shift   ;;
    --json-only)        JSON_ONLY=1;           shift   ;;
    --dry-run)          DRY_RUN=1;             shift   ;;
    --remote)           REMOTE_MODE=1;         shift   ;;
    --db-path)          DATABASE_PATH="$2";    shift 2 ;;
    *) echo "Unknown flag: $1" >&2; exit 2 ;;
  esac
done

BASE_URL="http://127.0.0.1:${PORT}"
# --deploy-gate (atomic-deploy's green gate): only build/serve rows can fail a
# deploy. Content/config rows (company_branding, html_title, disk_headroom,
# next_public_app_url, the CF probe) are reported as deploy_warnings: a box whose
# interview never ran must still receive code updates, and a deploy must never be
# rolled back over data the deploy did not touch.
DEPLOY_GATE="${DEPLOY_GATE:-0}"
DEPLOY_GATE_ROWS="asset_manifest build_content database_path migrations scheduler_liveness"
py() { python3 -s -c "import sys,json; d=json.load(sys.stdin); print($1)" 2>/dev/null || echo "$2"; }
if [[ "$DRY_RUN" -eq 1 ]]; then
  log() { printf '[cc-health] DRY-RUN: %s\n' "$*" >&2; }
else
  log() { [[ "$JSON_ONLY" -eq 0 ]] && printf '[cc-health] %s\n' "$*" >&2 || true; }
fi

# ── interview-lock redirect reconciliation (Wave 5 src/middleware.ts) ─────────
# The Wave-5 interview-mode shell lock 302-redirects EVERY page GET to /interview
# (an in-app, lock-exempt path) until the AI Workforce interview is complete. That
# is a HEALTHY app that is correctly gating — NOT a Cloudflare/tunnel misconfig.
# These helpers let the outside-in and CF probes tell that in-app gate redirect
# apart from a genuine off-origin Cloudflare Access login redirect, so both CI and
# a real mid-interview box read GREEN instead of a false RED.
# host of a URL, lowercased, port stripped (scheme is always lowercase http/https)
url_host() { printf '%s' "$1" | sed -E 's#^[a-z]+://##;s#[/?].*$##;s#:.*$##' | tr 'A-Z' 'a-z'; }
# path component of an absolute URL ('/' if none)
url_path() { local p; p=$(printf '%s' "$1" | sed -E 's#^[a-z]+://[^/]*##;s#\?.*$##'); printf '%s' "${p:-/}"; }
# True iff $1 (a 3xx redirect target) is a SAME-ORIGIN redirect (vs $2 = the base
# URL we probed) to a middleware-exempt in-app path (/interview or /onboarding) —
# i.e. the interview lock on a live app, not an off-origin CF Access login page.
is_interview_gate_redirect() {
  local target="$1" base="$2"
  [[ -n "$target" ]] || return 1
  [[ "$(url_host "$target")" == "$(url_host "$base")" ]] || return 1
  printf '%s' "$(url_path "$target")" | grep -qE '^/(interview|onboarding)(/|$)'
}
# U51 regression fix: True iff $1 (a 3xx redirect target, absolute URL) is
# Cloudflare Access's OWN login-challenge redirect — the documented flow CF
# Access uses to gate an unauthenticated request at the edge, BEFORE it ever
# reaches the origin: https://<team>.cloudflareaccess.com/cdn-cgi/access/login/<app-host>?...
# Reproduced live against this box after Access was newly enabled (was
# previously untested against this code path): a 302 to exactly this
# shape is a REAL, correct security control firing — the tunnel/DNS resolved,
# Cloudflare routed the request, and Access intercepted it pre-origin. That
# is "reachable and correctly protected," not "broken/unreachable," and must
# not be scored the same as a dead origin, wrong DNS, or a captive-portal /
# expired-domain redirect.
#
# Deliberately narrow: only CF's own reserved cloudflareaccess.com host PLUS
# its fixed /cdn-cgi/access/login/ path qualify — not "any off-origin 3xx"
# (scripts/cloudflare/probe-access-login.sh answers that broader, narrower-
# purpose "is Access gating this hostname at all" question elsewhere in this
# repo; cc-health-check.sh's public_probe is the fleet-wide green/red gate
# and stays conservative so a genuinely misdirected redirect — bad DNS, an
# ISP captive portal, an expired-domain parking page — still falls through
# to FAIL below instead of going green).
is_cloudflare_access_login_redirect() {
  local target="$1"
  [[ -n "$target" ]] || return 1
  [[ "$(url_host "$target")" == *.cloudflareaccess.com ]] || return 1
  printf '%s' "$(url_path "$target")" | grep -qE '^/cdn-cgi/access/login/'
}
# ── U014: remote client health probe ────────────────────────────────────────
gateway_to_http_base() {
  local gw="$1"
  echo "${gw}" | sed -E 's#^ws://#http://#;s#^wss://#https://#'
}

probe_remote_client() {
  local client_id="$1" client_name="$2" gateway_url="$3"
  local http_base probe_url probe_json probe_code probe_pass probe_indet ts
  http_base="$(gateway_to_http_base "$gateway_url")"
  probe_url="${http_base}/api/health/deep"
  ts="$(date -u +%Y-%m-%dT%H:%M:%SZ)"

  if [[ "$DRY_RUN" -eq 1 ]]; then
    log "DRY-RUN: would probe remote client '"'"'${client_name}'"'"' (${client_id}) via ${probe_url}"
    printf '{"client_id":"%s","client_name":"%s","gateway_url":"%s","probe_url":"%s","pass":true,"indeterminate":false,"timestamp":"%s","detail":"dry-run — no probes executed"}\n'       "$client_id" "$client_name" "$gateway_url" "$probe_url" "$ts"
    return 0
  fi

  log "remote: probing client '"'"'${client_name}'"'"' (${client_id}) via ${probe_url}"

  probe_json=$(curl -s --max-time 15 --max-redirs 0     --write-out '\n{"_http_code":%{http_code}}'     "${probe_url}" 2>/dev/null || echo '{"_error":"curl_failed"}')

  probe_body=$(printf '%s\n' "$probe_json" | awk 'NR>1{print prev} {prev=$0}')
  probe_code=$(printf '%s\n' "$probe_json" | awk 'END{print}' | py "d.get('_http_code',0)" 0)

  if [[ "$probe_code" == "0" ]]; then
    log "remote: client '"'"'${client_name}'"'"' UNREACHABLE"
    printf '{"client_id":"%s","client_name":"%s","gateway_url":"%s","probe_url":"%s","pass":false,"indeterminate":true,"timestamp":"%s","detail":"unreachable","http_code":0}\n'       "$client_id" "$client_name" "$gateway_url" "$probe_url" "$ts"
    return 3
  fi

  if [[ "$probe_code" != "200" ]]; then
    log "remote: client '"'"'${client_name}'"'"' → HTTP ${probe_code}"
    probe_pass="false"; probe_indet="false"
    case "$probe_code" in
      500|502|503|504) probe_indet="true" ;;
    esac
    printf '{"client_id":"%s","client_name":"%s","gateway_url":"%s","probe_url":"%s","pass":%s,"indeterminate":%s,"timestamp":"%s","detail":"HTTP %s","http_code":%s}\n'       "$client_id" "$client_name" "$gateway_url" "$probe_url" "$probe_pass" "$probe_indet" "$ts" "$probe_code" "$probe_code"
    [[ "$probe_indet" == "true" ]] && return 3 || return 1
  fi

  probe_pass=$(printf '%s' "$probe_body" | py "'true' if d.get('pass') else 'false'" "false")
  probe_indet=$(printf '%s' "$probe_body" | py "'true' if d.get('indeterminate') else 'false'" "false")
  log "remote: client '"'"'${client_name}'"'"' → pass=${probe_pass} indeterminate=${probe_indet}"
  printf '{"client_id":"%s","client_name":"%s","gateway_url":"%s","probe_url":"%s","pass":%s,"indeterminate":%s,"timestamp":"%s","detail":"probed","http_code":200}\n'     "$client_id" "$client_name" "$gateway_url" "$probe_url" "$probe_pass" "$probe_indet" "$ts"
  [[ "$probe_pass" == "true" ]] && return 0
  [[ "$probe_indet" == "true" ]] && return 3
  return 1
}

run_remote_health() {
  log "remote: reading registered clients from ${DATABASE_PATH}"

  if [[ "$DRY_RUN" -eq 1 ]]; then
    log "remote: DRY-RUN — would query clients table in ${DATABASE_PATH}"
  fi

  if ! command -v sqlite3 &>/dev/null; then
    log "remote: sqlite3 not found — cannot read clients table"
    return 0
  fi

  if [[ ! -f "$DATABASE_PATH" ]]; then
    log "remote: database not found at ${DATABASE_PATH} — no remote clients to probe"
    return 0
  fi

  local clients_json
  clients_json=$(sqlite3 -json "$DATABASE_PATH"     "SELECT id, name, gateway_url FROM clients WHERE is_self = 0 ORDER BY name ASC" 2>/dev/null || echo "[]")

  local client_count parse_ok
  parse_ok=0
  client_count=$(printf '%s' "$clients_json" | py "len(d)" 0) && parse_ok=1
  if [[ "$parse_ok" -eq 0 ]]; then
    log "remote: ERROR — failed to parse clients table JSON from ${DATABASE_PATH}; cannot determine client count" >&2
    return 2
  fi

  if [[ "$client_count" -eq 0 ]]; then
    log "remote: no remote clients registered"
    return 0
  fi

  log "remote: found ${client_count} remote client(s)"

  local client_ids=() client_names=() client_gws=() idx count cid cname cgw line IFS_OLD
  IFS_OLD="$IFS"
  while IFS= read -r line; do
    IFS=$'\t' read -r cid cname cgw <<< "$line"
    client_ids+=("$cid")
    client_names+=("$cname")
    client_gws+=("$cgw")
  done < <(python3 -s -c '
import sys, json
clients = json.load(sys.stdin)
for c in clients:
    print("\t".join([c.get("id",""), c.get("name",""), c.get("gateway_url","")]))
' <<< "$clients_json" 2>/dev/null)
  IFS="$IFS_OLD"

  count=${#client_ids[@]}
  for ((idx=0; idx<count; idx++)); do
    probe_remote_client "${client_ids[$idx]}" "${client_names[$idx]}" "${client_gws[$idx]}"
  done
}

# ── (a) /api/health/deep ──────────────────────────────────────────────────────
# EXIT_CODE must be defaulted before the remote gate to avoid unbound variable
# when run_remote_health returns without setting it (e.g. empty client list).
EXIT_CODE=0
if [[ "$REMOTE_MODE" -eq 1 ]]; then
  run_remote_health; EXIT_CODE=$?
  # U014: remote mode skips self-box probe entirely; the operator asked for
  # fleet-wide health, not local health. Run only the remote path and exit.
  exit "$EXIT_CODE"
fi

if [[ "$DRY_RUN" -eq 1 ]]; then
  log "DRY-RUN MODE: would probe ${BASE_URL}/api/health/deep (self-box deep health)"
  log "DRY-RUN: skipping all live probes — printing mock JSON and exiting"
  printf '{"pass":true,"indeterminate":false,"timestamp":"%s","checks":{},"detail":"dry-run — no probes executed","cc_port":%s,"override_ack_set":%s,"dry_run":true}\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "${PORT:-null}" "$PORT_OVERRIDE_ACK_SET"
  exit 0
fi

# WDG-028: ONE bounded retry on a curl-000 deep probe. A single request can
# lose the race against a saturated event loop and come back 000 while the app
# is alive and serving; that miss was then escalated (via --unknown-since) to
# an actionable exit 1 "persistent-unknown" RED after 300s on a box that never
# stopped. A genuinely dead box fails both tries and classifies unchanged.
DEEP_RAW=""; HTTP_CODE=""
for _attempt in 1 2; do
  DEEP_RAW=$(curl -s --max-time 15 --max-redirs 0 \
    --write-out '\n{"_http_code":%{http_code}}' "${BASE_URL}/api/health/deep" 2>/dev/null \
    || echo '{"_error":"curl_failed"}')
  HTTP_CODE=$(printf '%s\n' "$DEEP_RAW" | awk 'END{print}' | py "d.get('_http_code',0)" 0)
  [[ "$HTTP_CODE" != "0" && "$HTTP_CODE" != "000" ]] && break
  [[ "$_attempt" -lt 2 ]] && sleep 3
done
DEEP_BODY=$(printf '%s\n' "$DEEP_RAW" | awk 'NR>1{print prev} {prev=$0}')

# ── (a0) PRES-045 refusal/service inspection when HTTP is unreachable ────────
# On curl code 000 (nothing answered at all — not a 5xx, not a bad body) the old
# behavior was a blind exit 3 UNKNOWN. That is the exact silence CC-H1 forbids:
# a stopped or refused app is a definitive RED, not a transient. Classify using
# (1) the cc-start.sh refusal receipt, (2) pm2 jlist service state, and only
# then fall back to the bounded startup-grace / persistent-unknown ladder.
# Everything here is read-only.
resolve_receipt_path() {
  # Explicit --receipt-path / CC_REFUSAL_RECEIPT wins; otherwise the canonical
  # install-root location (scripts/.. = repo root, .cc-state/ outside .next).
  if [[ -n "$REFUSAL_RECEIPT" ]]; then printf '%s' "$REFUSAL_RECEIPT"; return; fi
  local root
  root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
  printf '%s/.cc-state/cc-start-refused.json' "$root"
}

receipt_field() {
  # receipt_field FILE FIELD — quoted value of FIELD in the receipt JSON.
  # sed, not shell interpolation, so a path containing quotes/space cannot
  # break out (CC-H1 QC: quoted paths give a valid receipt).
  python3 -s - "$1" "$2" <<'PYEOF'
import json, sys
try:
    with open(sys.argv[1], 'r', encoding='utf-8', errors='replace') as fh:
        d = json.load(fh)
    v = d.get(sys.argv[2])
    print(v if v is not None else '')
except Exception:
    print('')
PYEOF
}

receipt_age_seconds() {
  # Age of the receipt in seconds, from its refused_at UTC timestamp. Empty on
  # any parse failure — an unreadable timestamp must not silently read as "old".
  # Accepts second and fractional-second ISO-8601 (cc-start.sh writes
  # refused_at via node's toISOString, which carries milliseconds).
  python3 -s - "$1" <<'PYEOF'
import json, sys, datetime
def _parse_ts(ts):
    s = (ts or '').strip()
    if not s:
        raise ValueError('empty timestamp')
    if s.endswith('Z'):
        s = s[:-1] + '+00:00'
    dt = datetime.datetime.fromisoformat(s)
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=datetime.timezone.utc)
    return dt
try:
    with open(sys.argv[1], 'r', encoding='utf-8', errors='replace') as fh:
        d = json.load(fh)
    dt = _parse_ts(d.get('refused_at') or '')
    age = (datetime.datetime.now(datetime.timezone.utc) - dt).total_seconds()
    print(int(max(0, age)))
except Exception:
    print('')
PYEOF
}

# The pm2 app list as clean JSON: a pm2 CLI that differs from the running daemon
# prints a version banner on STDOUT first, and a bare json.loads then saw "no
# apps" (scripts/lib/pm2_json.py). Without the helper, the raw text passes on.
_PM2_JSON_LIB="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/lib/pm2_json.py"
_pm2_list_json() {
  if [[ -f "$_PM2_JSON_LIB" ]]; then python3 -s "$_PM2_JSON_LIB" 2>/dev/null; else cat; fi
}

service_state_for_target() {
  # Print "STATUS|pm_id|uptime_secs" for the target pm2 app, or "" when pm2
  # cannot tell us anything (binary missing, daemon down, parse failure).
  command -v pm2 >/dev/null 2>&1 || return 1
  local j
  j=$(pm2 jlist 2>/dev/null | _pm2_list_json) || return 1
  [[ -n "$j" ]] || return 1
  python3 -s - "$j" "$PM2_APP_NAME" "$PORT" <<'PYEOF'
import json, sys, time
raw, target, port = sys.argv[1], sys.argv[2], sys.argv[3]
try:
    apps = json.loads(raw)
except Exception:
    sys.exit(0)
if not isinstance(apps, list):
    sys.exit(0)
import re
for a in apps:
    env = a.get('pm2_env') or {}
    name = str(env.get('name') or a.get('name') or '')
    args = env.get('args') or ''
    if isinstance(args, list):
        args = ' '.join(str(x) for x in args)
    m = re.search(r'(?:--port|-p)(?:\s+|=)(\d+)', str(args))
    dport = m.group(1) if m else ''
    for key in ('CC_PORT', 'PORT'):
        if not dport:
            for layer in ('env_data', 'env'):
                v = (env.get(layer) or {}).get(key)
                if v:
                    dport = str(v); break
    if dport == port or (not dport and name.lower() == target.lower()):
        st = env.get('status') or ''
        # With exp_backoff_restart_delay pm2 reports an app it STOPPED on a
        # stop_exit_codes exit as "waiting restart" (God.js sets that status
        # before it decides not to restart), so a refusal (exit 78) that wrote
        # no receipt never read as stopped. It is stopped: pm2 will not start it.
        if st == 'waiting restart':
            codes = env.get('stop_exit_codes')
            codes = [] if codes is None else (codes if isinstance(codes, list) else [codes])
            stop = set()
            for c in codes:
                try: stop.add(int(c))
                except (TypeError, ValueError): pass
            try: last = int(env.get('exit_code'))
            except (TypeError, ValueError): last = None
            if last is not None and last in stop:
                st = 'stopped'
        pm_id = a.get('pm_id')
        rt = env.get('pm_uptime') or 0
        uptime = max(0, int(time.time() * 1000) - int(rt)) if rt else 0
        print(f"{st}|{pm_id if pm_id is not None else ''}|{uptime // 1000}")
        sys.exit(0)
# pm2 answered and none of its apps is the Command Center: nothing is serving it.
print("absent||")
sys.exit(0)
PYEOF
}

# Resolution: an existing refusal receipt is cleared ONLY on verified recovery —
# the target app is online AND the receipt's build digest matches the live
# .next/BUILD_ID (so a receipt from an OLD build cannot pin a healthy box RED).
# The digest field is `build_id` (written by cc-start.sh's JSON encoder); the
# legacy name `build_digest` is still accepted as a fallback.
maybe_resolve_receipt() {
  local receipt; receipt="$(resolve_receipt_path)"
  [[ -f "$receipt" ]] || return 0
  local dig
  dig="$(receipt_field "$receipt" build_id)"
  [[ -n "$dig" ]] || dig="$(receipt_field "$receipt" build_digest)"
  [[ -n "$dig" ]] || return 0
  local live=""
  local nextdir
  if [[ -n "$CANONICAL_DIR" ]]; then nextdir="$CANONICAL_DIR/.next/BUILD_ID"; else
    nextdir="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)/.next/BUILD_ID"
  fi
  [[ -f "$nextdir" ]] && live="$(head -c 4096 "$nextdir" 2>/dev/null | tr -d '[:space:]')"
  [[ -n "$live" ]] || return 0
  if [[ "$live" != "$dig" ]]; then
    # Receipt describes a build that is no longer deployed — it is stale by
    # definition; archive it so it cannot cause perpetual RED.
    mv "$receipt" "${receipt}.resolved" 2>/dev/null || true
    return 0
  fi
  local st; st="$(service_state_for_target)" || return 0
  local status="${st%%|*}"
  if [[ "$status" == "online" ]]; then
    mv "$receipt" "${receipt}.resolved" 2>/dev/null || true
  fi
  return 0
}
maybe_resolve_receipt || true

if [[ "$HTTP_CODE" == "0" || "$HTTP_CODE" == "000" ]]; then
  _RECEIPT="$(resolve_receipt_path)"
  _SVC="$(service_state_for_target || true)"
  _SVC_STATUS="${_SVC%%|*}"
  _RECEIPT_CURRENT="false"; _RECEIPT_PRESENT="false"
  _RECEIPT_AGE=""; _RECEIPT_REASON=""; _RECEIPT_EXIT=""
  if [[ -f "$_RECEIPT" ]]; then
    _RECEIPT_PRESENT="true"
    _RECEIPT_AGE="$(receipt_age_seconds "$_RECEIPT")"
    _RECEIPT_REASON="$(receipt_field "$_RECEIPT" reason)"
    _RECEIPT_EXIT="$(receipt_field "$_RECEIPT" exit)"
    # "Current" = same refused build still deployed (digest matches live
    # BUILD_ID) AND the target app is not online (online + matching digest is
    # the verified-recovery case handled in maybe_resolve_receipt above).
    # Digest field is `build_id` (cc-start.sh); legacy `build_digest` fallback.
    _DIG="$(receipt_field "$_RECEIPT" build_id)"
    [[ -n "$_DIG" ]] || _DIG="$(receipt_field "$_RECEIPT" build_digest)"
    _NEXTDIR="${CANONICAL_DIR:+$CANONICAL_DIR/.next/BUILD_ID}"
    [[ -z "$_NEXTDIR" ]] && _NEXTDIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)/.next/BUILD_ID"
    if [[ -n "$_DIG" && -f "$_NEXTDIR" ]]; then
      _LIVE="$(head -c 4096 "$_NEXTDIR" 2>/dev/null | tr -d '[:space:]')"
      [[ "$_LIVE" == "$_DIG" ]] && _RECEIPT_CURRENT="true"
    else
      # Cannot verify the build — a present receipt from the same tool that
      # exits 78 is evidence enough when the service is not running.
      [[ "$_SVC_STATUS" != "online" ]] && _RECEIPT_CURRENT="true"
    fi
  fi

  # 1) DEFINITIVE RED: stopped/errored service, no Command Center app in pm2
  #    at all (a recreated container that never resurrected), or a current
  #    refusal receipt.
  if [[ "$_SVC_STATUS" == "stopped" || "$_SVC_STATUS" == "errored" || "$_SVC_STATUS" == "absent" ]] || [[ "$_RECEIPT_CURRENT" == "true" ]]; then
    _RED_REASON="service ${_SVC_STATUS:-unknown}"
    [[ "$_SVC_STATUS" == "absent" ]] && _RED_REASON="no Command Center app in pm2"
    [[ "$_RECEIPT_CURRENT" == "true" ]] && _RED_REASON="current refusal receipt (reason=${_RECEIPT_REASON:-unknown}, exit=${_RECEIPT_EXIT:-78}, age=${_RECEIPT_AGE:-unknown}s) plus service ${_SVC_STATUS:-unknown}"
    log "RED: HTTP unreachable but classification is definitive — ${_RED_REASON}"
    printf '{"pass":false,"indeterminate":false,"timestamp":"%s","checks":{},"detail":"server unreachable: %s","refusal":{"receipt_present":%s,"receipt_current":%s,"reason":"%s","exit":"%s","age_seconds":"%s"},"service_status":"%s","cc_port":%s,"override_ack_set":%s}\n' \
      "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$_RED_REASON" "$_RECEIPT_PRESENT" "$_RECEIPT_CURRENT" "${_RECEIPT_REASON:-}" "${_RECEIPT_EXIT:-}" "${_RECEIPT_AGE:-}" "${_SVC_STATUS:-unknown}" "${PORT:-null}" "$PORT_OVERRIDE_ACK_SET"
    exit 1
  fi

  # 2) STARTUP GRACE: app freshly launched (uptime within grace), nothing
  #    refused yet — curl may have raced the bind. Bounded, documented UNKNOWN.
  _UPTIME=""
  [[ "$_SVC" == *"|"* ]] && _UPTIME="${_SVC##*|}"
  if [[ -n "$_UPTIME" ]] && [[ "$_UPTIME" =~ ^[0-9]+$ ]] && [[ "$_UPTIME" -lt "$STARTUP_GRACE" ]]; then
    log "UNKNOWN: HTTP unreachable but app launched ${_UPTIME}s ago (< --startup-grace ${STARTUP_GRACE}s) — documented startup grace"
    printf '{"pass":false,"indeterminate":true,"timestamp":"%s","checks":{},"detail":"startup grace: app up %ss of %ss grace, HTTP not yet answering","startup_grace":true,"service_status":"%s","cc_port":%s,"override_ack_set":%s}\n' \
      "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$_UPTIME" "$STARTUP_GRACE" "${_SVC_STATUS:-unknown}" "${PORT:-null}" "$PORT_OVERRIDE_ACK_SET"
    exit 3
  fi

  # 2b) WDG-028 LIVENESS FALLBACK (before escalating UNKNOWN to RED): the
  #     deep probe came back 000, but a 200 on the liveness endpoint
  #     /api/health — with {"status":"ok"} parsed from the body — proves the
  #     server is up and answering HTTP. Exit 3 (bounded UNKNOWN), NEVER 0:
  #     a transient miss must not pin the watchdog GREEN, and it must not
  #     escalate to an actionable RED either. Genuinely-dead boxes fail this
  #     probe too and keep their classification below, unchanged.
  if [[ "${HTTP_CODE:-0}" == "0" || "${HTTP_CODE:-0}" == "000" ]]; then
    _LIVE_CODE=$(curl -s --max-time 10 --max-redirs 0 --write-out '%{http_code}' \
      -o "${TMPDIR:-/tmp}/cc-health-liveness-$$.json" "${BASE_URL}/api/health" 2>/dev/null || echo 000)
    _LIVE_OK=false
    if [[ "$_LIVE_CODE" == "200" ]]; then
      _LIVE_OK=$(python3 -s -c "
import json, sys
try:
    with open(sys.argv[1]) as fh:
        d = json.load(fh)
    print('true' if d.get('status') == 'ok' else 'false')
except Exception:
    print('false')" "${TMPDIR:-/tmp}/cc-health-liveness-$$.json" 2>/dev/null || echo false)
    fi
    rm -f "${TMPDIR:-/tmp}/cc-health-liveness-$$.json" 2>/dev/null || true
    if [[ "$_LIVE_OK" == "true" ]]; then
      log "UNKNOWN: /api/health/deep unreachable (000) but /api/health is live (HTTP 200, status ok) — server up, deep probe missed; NOT escalating to RED"
      printf '{"pass":false,"indeterminate":true,"timestamp":"%s","checks":{},"detail":"deep probe unreachable (000) but liveness endpoint /api/health is live (HTTP 200, status ok) — server up, deep probe missed; non-gating","liveness_fallback":true,"service_status":"%s","cc_port":%s,"override_ack_set":%s}\n' \
        "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "${_SVC_STATUS:-unknown}" "${PORT:-null}" "$PORT_OVERRIDE_ACK_SET"
      exit 3
    fi
  fi

  # 3) PERSISTENT UNKNOWN: no definitive signal for >= deadline (measured by the
  #    caller from its first UNKNOWN sighting via --unknown-since, or from a
  #    refusal receipt age) → actionable incident, never infinite silence.
  _PERSISTENT="false"
  _PERSIST_REF=""
  if [[ -n "$UNKNOWN_SINCE" ]]; then
    _PERSIST_AGE=$(python3 -s -c "
import sys, datetime
def _parse_ts(ts):
    s = (ts or '').strip()
    if not s:
        raise ValueError('empty timestamp')
    if s.endswith('Z'):
        s = s[:-1] + '+00:00'
    dt = datetime.datetime.fromisoformat(s)
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=datetime.timezone.utc)
    return dt
try:
    dt = _parse_ts(sys.argv[1])
    print(int((datetime.datetime.now(datetime.timezone.utc) - dt).total_seconds()))
except Exception:
    print('0')
" "$UNKNOWN_SINCE" 2>/dev/null || echo 0)
    if [[ "$_PERSIST_AGE" -ge "$UNKNOWN_DEADLINE" ]]; then
      _PERSISTENT="true"; _PERSIST_REF="unknown since ${UNKNOWN_SINCE} (${_PERSIST_AGE}s >= deadline ${UNKNOWN_DEADLINE}s)"
    fi
  fi
  if [[ "$_PERSISTENT" != "true" && "$_RECEIPT_PRESENT" == "true" && -n "$_RECEIPT_AGE" && "$_RECEIPT_AGE" =~ ^[0-9]+$ ]]; then
    if [[ "$_RECEIPT_AGE" -ge "$UNKNOWN_DEADLINE" ]]; then
      _PERSISTENT="true"; _PERSIST_REF="unresolved refusal receipt aged ${_RECEIPT_AGE}s >= deadline ${UNKNOWN_DEADLINE}s"
    fi
  fi
  if [[ "$_PERSISTENT" == "true" ]]; then
    log "RED: persistent UNKNOWN is now an actionable incident — ${_PERSIST_REF}"
    printf '{"pass":false,"indeterminate":false,"timestamp":"%s","checks":{},"detail":"persistent_unknown: HTTP unreachable, %s — actionable incident, manual inspection required","persistent_unknown":true,"refusal":{"receipt_present":%s,"receipt_current":%s},"service_status":"%s","cc_port":%s,"override_ack_set":%s}\n' \
      "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$_PERSIST_REF" "$_RECEIPT_PRESENT" "$_RECEIPT_CURRENT" "${_SVC_STATUS:-unknown}" "${PORT:-null}" "$PORT_OVERRIDE_ACK_SET"
    exit 1
  fi

  # 4) Default: nothing definitive within bounds — bounded UNKNOWN.
  log "UNKNOWN: server unreachable, no refusal receipt, service status '${_SVC_STATUS:-unavailable}' — bounded UNKNOWN (persistent_unknown escalates once deadline passes)"
  printf '{"pass":false,"indeterminate":true,"timestamp":"%s","checks":{},"detail":"server unreachable","refusal":{"receipt_present":%s,"receipt_current":%s},"service_status":"%s","cc_port":%s,"override_ack_set":%s}\n' \
    "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$_RECEIPT_PRESENT" "$_RECEIPT_CURRENT" "${_SVC_STATUS:-unknown}" "${PORT:-null}" "$PORT_OVERRIDE_ACK_SET"
  exit 3
fi
# FIX (Issue 2): 5xx from /api/health/deep → exit 3 UNKNOWN, not exit 1.
# route.ts comment mandates: 500 = internal error, treat as indeterminate by caller.
if [[ "$HTTP_CODE" -ge 500 && "$HTTP_CODE" -le 599 ]] 2>/dev/null; then
  log "UNKNOWN: /api/health/deep returned HTTP ${HTTP_CODE} (server error — indeterminate)"
  printf '{"pass":false,"indeterminate":true,"timestamp":"%s","checks":{},"source":"cc-health-check.sh","detail":"HTTP %s (5xx indeterminate)","cc_port":%s,"override_ack_set":%s}\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$HTTP_CODE" "${PORT:-null}" "$PORT_OVERRIDE_ACK_SET"
  exit 3
fi
if [[ "$HTTP_CODE" != "200" ]]; then
  printf '{"pass":false,"indeterminate":false,"timestamp":"%s","checks":{},"detail":"HTTP %s","cc_port":%s,"override_ack_set":%s}\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$HTTP_CODE" "${PORT:-null}" "$PORT_OVERRIDE_ACK_SET"
  exit 1
fi

# P3 FIX: HTTP 200 + non-JSON body → exit 3 UNKNOWN (ambiguous, not definitively red).
# A proxy splash page or error page returned as 200 means we cannot determine health.
if ! python3 -s -c "import sys,json; json.loads(sys.stdin.read())" <<< "$DEEP_BODY" 2>/dev/null; then
  log "UNKNOWN: /api/health/deep returned HTTP 200 but body is not valid JSON (P3 fix)"
  printf '{"pass":false,"indeterminate":true,"timestamp":"%s","checks":{},"source":"cc-health-check.sh","detail":"HTTP 200 but non-JSON body — ambiguous (P3: exit 3 UNKNOWN)","cc_port":%s,"override_ack_set":%s}\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "${PORT:-null}" "$PORT_OVERRIDE_ACK_SET"
  exit 3
fi

if [[ "$DEPLOY_GATE" -eq 1 ]]; then
  DEEP_BODY=$(printf '%s' "$DEEP_BODY" | python3 -s -c "
import sys, json
d = json.load(sys.stdin); keep = sys.argv[1].split()
checks = d.get('checks', {})
d['deploy_warnings'] = {k: v for k, v in checks.items() if k not in keep and v.get('pass') is not True}
d['checks'] = {k: v for k, v in checks.items() if k in keep}
d['pass'] = all(v.get('pass') is True for v in d['checks'].values())
d['indeterminate'] = any(v.get('indeterminate') is True for v in d['checks'].values())
print(json.dumps(d))
" "$DEPLOY_GATE_ROWS" 2>/dev/null || printf '%s' "$DEEP_BODY")
  for w in $(printf '%s' "$DEEP_BODY" | py "' '.join(d.get('deploy_warnings', {}))" ""); do
    log "WARN (deploy gate, non-gating): ${w} is not passing"
  done
fi
DEEP_PASS=$(printf '%s' "$DEEP_BODY" | py "'true' if d.get('pass') else 'false'" "false")
DEEP_INDET=$(printf '%s' "$DEEP_BODY" | py "'true' if d.get('indeterminate') else 'false'" "false")

# FIX (exit-3 structural defect, U51 priority two): the previous form here was
#   [[ "$DEEP_INDET" == "true" ]] && { printf ...; exit 3; }
#   [[ "$DEEP_PASS"  != "true"  ]] && { printf ...; exit 1; }
# which had two bugs, both proved live against the healthy baseline box:
#   1. It exits the instant ANY gating check (e.g. html_title finding no
#      pre-rendered HTML — a routine, permanent condition on a middleware-
#      gated root route, not a transient one) is indeterminate — BEFORE the
#      pm2 topology, outside-in asset probe, and CF public-URL probe below
#      ever run. html_title's own detail string says "use cc-health-check.sh
#      outside-in probe for live-server title verification" — the very stage
#      this short-circuit skipped past. So a fully healthy box reported
#      exit 3 (UNKNOWN) forever, and a genuinely dead box ALSO reports exit 3
#      (line ~61 above) — the fleet's health verdict could not tell the two
#      apart.
#   2. Checking DEEP_INDET before DEEP_PASS meant a GENUINE, definitive
#      gating failure on one check (e.g. company_branding returning
#      pass:false, indeterminate:false) was masked as UNKNOWN whenever ANY
#      OTHER gating check (e.g. html_title) was merely indeterminate — a real
#      red was silently downgraded to a channel this script's own header
#      defines as transient and both standup-heartbeat.sh and
#      sunday-cron-sweep.sh are built to ignore.
# Fix: detect a genuine hard fail — a `checks.*` entry with pass:false and
# indeterminate NOT true — FIRST and independently of DEEP_INDET; that is
# always definitive RED. Only when no check is a genuine hard fail does an
# indeterminate verdict get DEFERRED (not exited on) to the verdict section
# below, after pm2/outside-in/CF have had a chance to run and contribute.
DEEP_HARD_FAIL=$(printf '%s' "$DEEP_BODY" | py \
  "'true' if any((v.get('pass') is False and v.get('indeterminate') is not True) for v in d.get('checks',{}).values()) else 'false'" \
  "false")
if [[ "$DEEP_HARD_FAIL" == "true" ]]; then
  log "RED: /api/health/deep reports a genuine gating check failure (not masked by a co-occurring indeterminate on a different check)"
  printf '%s' "$DEEP_BODY" | python3 -s -c "
import sys, json
try:
    d = json.load(sys.stdin)
except Exception:
    d = {}
try:
    d['cc_port'] = int(sys.argv[1])
except Exception:
    d['cc_port'] = None
d['override_ack_set'] = (sys.argv[2] == 'true')
print(json.dumps(d, indent=2))
" "$PORT" "$PORT_OVERRIDE_ACK_SET" 2>/dev/null || printf '%s\n' "$DEEP_BODY"
  exit 1
elif [[ "$DEEP_INDET" == "true" ]]; then
  log "UNKNOWN (deferred): /api/health/deep indeterminate on a non-hard-fail check — continuing to pm2/outside-in/CF probes before a final verdict"
elif [[ "$DEEP_PASS" != "true" ]]; then
  # Defensive fallback: should be unreachable given route.ts's aggregation
  # (pass=false with indeterminate=false implies a hard fail, caught above),
  # but never silently swallow an unexpected shape as a false PASS.
  printf '%s\n' "$DEEP_BODY"; exit 1
else
  log "/api/health/deep: PASS"
fi

# ── (b1) pm2 topology — CC-scoped ────────────────────────────────────────────
# FIX: write PM2_RAW and Python to temp files — heredoc binds stdin, pipe data
# is discarded; Python sys.stdin.read() returns '' when heredoc is present.
PM2_PASS="skip"; PM2_JSON='{"app_count":0,"crash_loopers":[],"db_path_set":false,"cwd_ok":false,"null_cwd_count":0,"other_cc_apps":[],"other_cc_count":0}'
if [[ "$SKIP_PM2" -eq 1 ]]; then
  log "pm2 topology: skipped"
elif ! command -v pm2 &>/dev/null || ! command -v python3 &>/dev/null; then
  log "WARN: pm2/python3 unavailable — pm2 check skipped"
else
  # Delegate to scripts/pm2-analyze-cc.py (extracted for testability —
  # vitest tests in tests/unit/cc-probe-pm2.test.ts exercise the logic
  # directly using fixture JSON; no real pm2 required in CI).
  # Write pm2 output to a temp file rather than piping it to Python's stdin
  # (a heredoc on the same process would bind stdin first, causing
  # sys.stdin.read() to return '' — the root cause fixed in REDO #2).
  # No suffix after the XXXXXX: BSD/macOS mktemp only randomizes a template that
  # ENDS in the Xs, so "XXXXXX.json" creates that literal name once and every
  # later run gets "File exists" (empty path, pm2 unreadable, verdict UNKNOWN,
  # watchdog never acts). Same template shape as atomic-deploy.sh.
  _J=$(mktemp "${TMPDIR:-/tmp}/pm2_raw_XXXXXX" 2>/dev/null) || _J=""
  _E=$(mktemp "${TMPDIR:-/tmp}/pm2_err_XXXXXX" 2>/dev/null) || _E=""
  PM2_READ_FAIL=""
  _PM2_RC=0
  if [[ -z "$_J" || -z "$_E" ]]; then
    # Could not stage the read: a measurement that could not be taken, not "no app".
    PM2_READ_FAIL="mktemp failed: cannot stage the pm2 read in ${TMPDIR:-/tmp}"
    PM2_JSON=""
  else
    # A pm2 that cannot answer (daemon mid-restart during the deploy's pm2
    # switch) is a measurement that could not be taken, NOT "no app": record it
    # as INDETERMINATE (exit 3, retried by atomic-deploy), never as app_count 0.
    pm2 jlist 2>"$_E" > "$_J" || { PM2_READ_FAIL="pm2 jlist failed: $(head -c 300 "$_E" | tr '\n"\\' '   ')"; echo "[]" > "$_J"; }
    SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
    PM2_JSON=$(python3 -s "$SCRIPT_DIR/pm2-analyze-cc.py" \
      --port "$PORT" --app-name "$PM2_APP_NAME" \
      ${CANONICAL_DIR:+--canonical-dir "$CANONICAL_DIR"} < "$_J" 2>"$_E") || _PM2_RC=$?
  fi
  # The analyzer prints {"error":...} (exit 0) when it cannot parse pm2's
  # output; a crash or empty stdout is the same class. All are indeterminate.
  if [[ -z "$PM2_READ_FAIL" && ( "$_PM2_RC" -ne 0 || -z "$PM2_JSON" ) ]]; then
    PM2_READ_FAIL="pm2-analyze-cc.py failed (rc=${_PM2_RC}): $(head -c 300 "$_E" | tr '\n"\\' '   ')"
  elif [[ -z "$PM2_READ_FAIL" && "$(printf '%s' "$PM2_JSON" | py "'y' if d.get('error') else 'n'" y)" == "y" ]]; then
    PM2_READ_FAIL="pm2-analyze-cc.py could not parse pm2 output: $(printf '%s' "$PM2_JSON" | py "str(d.get('error','unparseable output'))[:300].replace(chr(34),chr(39))" "unparseable output")"
  fi
  if [[ -n "$PM2_READ_FAIL" ]]; then
    PM2_JSON="{\"error\":\"${PM2_READ_FAIL//\"/\'}\",\"indeterminate\":true,\"app_count\":0,\"crash_loopers\":[],\"db_path_set\":false,\"cwd_ok\":false,\"null_cwd_count\":0,\"other_cc_apps\":[],\"other_cc_count\":0}"
  fi
  rm -f ${_J:+"$_J"} ${_E:+"$_E"}

  PM2_COUNT=$(printf '%s' "$PM2_JSON" | py "d.get('app_count',0)" 0)
  if [[ "$(printf '%s' "$PM2_JSON" | py "'true' if d.get('pm2_version_mismatch') else 'false'" false)" == "true" ]]; then
    log "WARN: pm2 CLI/daemon version mismatch (the CLI printed 'In-memory PM2 is out-of-date'); the app list was read past the banner. Run 'pm2 update' in a maintenance window (non-gating)"
  fi
  PM2_CRASH=$(printf '%s' "$PM2_JSON" | py "json.dumps(d['crash_loopers']) if d.get('crash_loopers') else '[]'" "[]")
  NULL_CWD=$(printf '%s'  "$PM2_JSON" | py "d.get('null_cwd_count',0)" 0)
  # FIX (Issue 1): also extract cwd_ok — null-cwd is caught above, but a
  # wrong-but-non-null cwd (app running from wrong dir with --canonical-dir
  # set) requires its own FAIL branch.  Without this, cwd_ok=false is
  # computed but never acted on → wrong-cwd exits 0 GREEN.
  CWD_OK=$(printf '%s'     "$PM2_JSON" | py "'true' if d.get('cwd_ok') else 'false'" "false")
  # Trap-4: OTHER CC-ish apps (demo/staging on other ports) are reported, never gated on.
  # Modelled on the embedding_health WARN below: operational information that the
  # operator must see, but which does NOT change the green/red verdict or EXIT_CODE.
  OTHER_CC=$(printf '%s'   "$PM2_JSON" | py "d.get('other_cc_count',0)" 0)
  OTHER_LINE=$(printf '%s' "$PM2_JSON" | py "', '.join('%s(port=%s,%s)' % (o.get('name'),o.get('port'),o.get('status')) for o in d.get('other_cc_apps',[])) or 'none'" "unparseable")
  if [[ "$OTHER_CC" -gt 0 ]]; then
    log "WARN: ${OTHER_CC} other CC app(s) present on this box — ${OTHER_LINE} (not the deploy target ${PM2_APP_NAME}:${PORT}; non-gating)"
  fi

  # ZOMBIE means: two or more apps claim THE TARGET (same port, or the target
  # name with no port pm2 can see) — a real duplicate that must still FAIL.
  # It does NOT mean "more than one CC app exists on the machine".
  if   [[ -n "$PM2_READ_FAIL" ]];    then log "UNKNOWN: pm2 reading could not be taken (${PM2_READ_FAIL}) — indeterminate, not a failure"; PM2_PASS="indeterminate"
  elif [[ "$PM2_COUNT" -eq 0 ]];     then log "FAIL: no pm2 app for target ${PM2_APP_NAME}:${PORT} (other CC apps seen: ${OTHER_LINE})"; PM2_PASS="fail"
  elif [[ "$PM2_COUNT" -gt 1 ]];     then log "FAIL: ${PM2_COUNT} pm2 apps claim target ${PM2_APP_NAME}:${PORT} (duplicate/zombie)"; PM2_PASS="fail"
  elif [[ "$PM2_CRASH" != "[]" ]];   then log "FAIL: crash-looping CC app"; PM2_PASS="fail"
  elif [[ "$NULL_CWD"  -gt 0 ]];     then log "FAIL: CC app null cwd (drift)"; PM2_PASS="fail"
  elif [[ "$CWD_OK"    != "true" ]]; then log "FAIL: CC app cwd mismatch (wrong dir)"; PM2_PASS="fail"
  else log "pm2: PASS"; PM2_PASS="pass"; fi
fi

# ── (b2) outside-in asset probe ───────────────────────────────────────────────
# Probe the page the browser actually renders. While the Wave-5 interview lock
# (src/middleware.ts) is engaged, GET / 302s to the in-app, lock-exempt /interview
# page (which carries the real /_next/static refs). Follow that SAME-ORIGIN in-app
# redirect ONE hop so the asset check probes the served page instead of an empty
# 302 body. --max-redirs 0 is retained so an off-origin CF login redirect is NOT
# followed (it stays visible as a redirect and the probe verifies nothing → UNKNOWN).
#
# LOOPBACK PROBE HOST (v7.6.81): once a box has its tunnel, the installer writes
# MC_TENANT_REGISTRY_JSON (its public host) + MC_TENANT_PUBLIC_URL, and a box
# WITH a registry does not treat a loopback Host as self (tenant-context.ts).
# The probe still connects to 127.0.0.1, but asks for the box's public host
# (CC_PUBLIC_URL / --public-url, else CC_PUBLIC_URL or MC_TENANT_PUBLIC_URL from
# the app's .env.local), the page a browser gets through the tunnel. Loopback
# was 403 unregistered_hostname, so every deploy rolled back. The app is not
# loosened: the tunnel's cloudflared also connects from loopback, so trusting
# a loopback peer would trust every remote request.
probe_host() {
  local url="$PUBLIC_URL" envf k
  envf="${CANONICAL_DIR:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}/.env.local"
  if [[ -z "$url" && -f "$envf" ]]; then
    for k in CC_PUBLIC_URL MC_TENANT_PUBLIC_URL; do
      url="$(grep -E "^[[:space:]]*(export[[:space:]]+)?${k}=" "$envf" 2>/dev/null | tail -1 | cut -d= -f2- | tr -d '"'"'"' ' || true)"
      [[ -n "$url" ]] && break
    done
  fi
  url="$(url_host "$url")"
  [[ "$url" =~ ^[a-z0-9.-]+$ ]] && printf '%s' "$url"
}
PROBE_HOST="$(probe_host)"
PROBE_HDR=(); PROBE_ORIGIN="$BASE_URL"
if [[ -n "$PROBE_HOST" ]]; then PROBE_HDR=(-H "Host: ${PROBE_HOST}"); PROBE_ORIGIN="http://${PROBE_HOST}"; fi
PROBE_PATH="/"
ROOT_WO=$(curl -s --max-time 10 --max-redirs 0 ${PROBE_HDR[@]+"${PROBE_HDR[@]}"} -o /dev/null -w '%{http_code} %{redirect_url}' "${BASE_URL}/" 2>/dev/null || echo "000 ")
ROOT_CODE="${ROOT_WO%% *}"; ROOT_LOC="${ROOT_WO#* }"
if [[ "$ROOT_CODE" =~ ^3 ]] && is_interview_gate_redirect "$ROOT_LOC" "$PROBE_ORIGIN"; then
  PROBE_PATH="$(url_path "$ROOT_LOC")"
  log "outside-in: / 302→${PROBE_PATH} (interview lock); probing gated page for asset refs"
elif [[ "$ROOT_CODE" == "401" || "$ROOT_CODE" == "403" ]]; then
  # TENANT-GATED ROOT (2026-09-18): on a box whose tenant registry carries
  # Cloudflare Access settings, an unauthenticated loopback GET / answers
  # 401/403 {"error":"A verified tenant identity is required"} instead of a
  # same-origin 302. The app is up and gating correctly; the page that carries
  # the /_next/static refs is the lock-exempt /interview shell, so probe that
  # (a VPS box sat UNKNOWN through 36 attempts with a healthy 7.6.17 build).
  PROBE_PATH="/interview"
  log "outside-in: / answered ${ROOT_CODE} (tenant-gated root); probing ${PROBE_PATH} for asset refs"
fi
ROOT_HTML=$(curl -s --max-time 10 --max-redirs 0 ${PROBE_HDR[@]+"${PROBE_HDR[@]}"} "${BASE_URL}${PROBE_PATH}" 2>/dev/null || echo "")
PROBE_CODE=$(curl -s --max-time 10 --max-redirs 0 ${PROBE_HDR[@]+"${PROBE_HDR[@]}"} -o /dev/null -w '%{http_code}' "${BASE_URL}${PROBE_PATH}" 2>/dev/null || echo "000")
ASSET_REF=$(printf '%s' "$ROOT_HTML" | grep -oE '/_next/static/[^"'"'"' >]+\.(js|css)' | head -1 || echo "")
ASSET_PASS="skip"; ASSET_INDET=false
# TENANT WALL (2026-09-18): the app itself refusing its own loopback probe with
# 403 {"error":"unregistered_hostname"} is not "verified nothing" — it is a
# definite, deterministic fault (no tenant registry / public URL configured for
# this installation) that every browser hits too. UNKNOWN here retried 36 times
# and left the wall live; RED makes the deploy roll back to the last build that
# served the client, and the watchdog can act on it.
if [[ "$PROBE_CODE" == "403" ]] && printf '%s' "$ROOT_HTML" | grep -q 'unregistered_hostname'; then
  log "FAIL: ${PROBE_PATH} → HTTP 403 unregistered_hostname — the tenant middleware has no registration for host ${PROBE_HOST:-127.0.0.1} (row 33: TENANT WALL). Remedy: set CC_PUBLIC_URL (implicit self registration) or MC_TENANT_REGISTRY_JSON in .env.local, then restart."
  ASSET_PASS="fail"
elif [[ -n "$ASSET_REF" ]]; then
  ASSET_CODE=$(curl -s --max-time 10 --max-redirs 0 -w '%{http_code}' -o /dev/null "${BASE_URL}${ASSET_REF}" 2>/dev/null || echo "000")
  ASSET_CT=$(curl -s --max-time 10 --max-redirs 0 -I "${BASE_URL}${ASSET_REF}" 2>/dev/null | grep -i 'content-type:' | head -1 || echo "")
  if [[ "$ASSET_CODE" == "200" ]] && printf '%s' "$ASSET_CT" | grep -qiE 'javascript|css|text'; then
    log "outside-in: PASS"; ASSET_PASS="pass"
  else log "FAIL: asset ${ASSET_REF} → HTTP ${ASSET_CODE}"; ASSET_PASS="fail"; fi
else
  # P2 FIX: a probe that verified nothing must not green.
  # 'skip' was leaking as pass=true; set ASSET_INDET=true → exit 3 UNKNOWN.
  log "UNKNOWN: no /_next/static ref in root HTML — outside-in probe verified nothing (P2 fix: exit 3)"
  ASSET_INDET=true
fi

# ── (c) CF public-URL probe (truth-table rows 25-27 + CF-Access-policy row) ──
# CC_PUBLIC_URL unset → row 27 UNKNOWN (never FAIL; tunnel may be off).
# 3xx → row 26 FAIL, UNLESS it is the in-app interview-lock gate OR a genuine
# Cloudflare Access login-challenge redirect (both see below).
# 000 → row 27 UNKNOWN.  200+CF-challenge → new row UNKNOWN.
# U51 regression fix: Cloudflare Access newly enabled on a box now correctly
# 302s every unauthenticated request to its own off-origin login page BEFORE
# this script's own interview-lock check could ever see it — the old code
# scored that as row-26 FAIL (indistinguishable from a dead origin). Reachable
# + correctly gated by Access is a real security improvement, not an outage.
# NOT CONFIGURED is a known state, not an indeterminate one (2026-09-18): with
# CC_PUBLIC_URL unset this probe used to force the whole verdict to UNKNOWN
# (exit 3), so on every box without a public URL — all nine Hostinger VPS
# containers — every atomic-deploy burned 36 health retries and ended UNKNOWN
# with its rollback material retained, and watchdog-cc.sh (which never acts on
# exit 3) could never repair anything. Unset → row 27 N/A (skip). A CONFIGURED
# URL that is unreachable is still UNKNOWN below.
CF_PASS="skip"; CF_INDET=false; CF_DETAIL="CC_PUBLIC_URL not set in the checker's environment — this row is a skip (row 27: N/A); makes no claim about the box's own configuration (set CC_PUBLIC_URL in the checker's env to probe the tunnel)"
if [[ -n "$PUBLIC_URL" ]]; then
  _CF=$(mktemp "${TMPDIR:-/tmp}/cf_probe_XXXXXX" 2>/dev/null) || _CF=""
  # Capture BOTH the status code and the redirect target (Location resolved to an
  # absolute URL) so an in-app interview-lock 302 can be told apart from a genuine
  # off-origin CF Access login redirect. --max-redirs 0 keeps CF login-redirects
  # visible as a 3xx rather than silently followed.
  CF_WO=$(curl -s --max-time 15 --max-redirs 0 -w '%{http_code} %{redirect_url}' -o "${_CF:-/dev/null}" "$PUBLIC_URL" 2>/dev/null || echo "000 ")
  CF_HTTP="${CF_WO%% *}"; CF_LOC="${CF_WO#* }"
  CF_BODY=$(cat "${_CF:-/dev/null}" 2>/dev/null || echo ""); rm -f ${_CF:+"$_CF"}
  if   [[ "$CF_HTTP" == "000" ]]; then CF_INDET=true; CF_DETAIL="CF tunnel unreachable (row 27: UNKNOWN)"
  # 2026-09-18: HTTP 530 is Cloudflare's own edge answer (error 1033) when NO
  # cloudflared connector is registered for the hostname — the tunnel process
  # on the box is down or its credentials are gone. That is a tunnel fault the
  # deploy cannot cause or cure; scoring it FAIL rolled a healthy build back on
  # a Mac and the rollback then refused its pre-inventory artifact (CC down).
  # Same class as 000: reachable-by-nobody → UNKNOWN, reported, never RED.
  elif [[ "$CF_HTTP" == "530" ]]; then CF_INDET=true; CF_DETAIL="CF public URL → HTTP 530: Cloudflare has no connector for this hostname — the box's cloudflared tunnel is down (row 27: UNKNOWN; fix the tunnel, not the build)"
  elif [[ "$CF_HTTP" =~ ^3 ]]; then
    # Wave-5 interview-lock reconciliation: a SAME-ORIGIN 302 to a middleware-exempt
    # in-app path (/interview, /onboarding) means the app is UP and correctly gating
    # the pre-closeout dashboard — PASS. Any OTHER 3xx (off-origin CF Access login
    # host, or an unexpected path) stays row-26 FAIL.
    if is_interview_gate_redirect "$CF_LOC" "$PUBLIC_URL"; then
      CF_PASS="pass"; CF_DETAIL="CF public URL → HTTP ${CF_HTTP} to $(url_path "$CF_LOC") (in-app interview-lock gate; app up: PASS)"
    elif is_cloudflare_access_login_redirect "$CF_LOC"; then
      # U51 fix: genuine off-origin Cloudflare Access login-challenge redirect.
      # The origin answered, Cloudflare routed the request, and Access
      # correctly intercepted it pre-origin — reachable + protected: PASS.
      CF_PASS="pass"; CF_DETAIL="CF public URL → HTTP ${CF_HTTP} to Cloudflare Access login (${CF_LOC}) — reachable, correctly gated by CF Access: PASS"
    else
      CF_PASS="fail"; CF_DETAIL="CF redirected HTTP ${CF_HTTP} → ${CF_LOC:-<no location>} (row 26: FAIL)"
    fi
  elif [[ "$CF_HTTP" == "200" ]] && printf '%s' "$CF_BODY" | grep -qi 'cloudflare access\|cf-access-login\|cf_chl'; then
    CF_INDET=true; CF_DETAIL="CF Access policy misconfigured: public URL returns CF challenge (UNKNOWN)"
  elif [[ "$CF_HTTP" == "200" ]]; then CF_PASS="pass"; CF_DETAIL="CF public URL → HTTP 200: PASS"
  # 2026-09-26: the app's OWN fail-closed tenant refusal. Since PR #420 the
  # middleware answers an unauthenticated GET / with 403 {"error":
  # "tenant_access_required"} (JSON for API/fetch/curl; friendly HTML only for a
  # document navigation) instead of the old same-origin 302 → /interview. The
  # tunnel resolved, Cloudflare routed, and the app answered and gated the
  # request — the same "reachable + correctly protected" class as the U51
  # CF-Access-login 302 above — so a 403 carrying the app's own refusal envelope
  # is PASS, not the generic row-26-style FAIL. Deliberately narrow: only the
  # app's `tenant_access_required` code qualifies; any OTHER 403 (edge WAF,
  # foreign proxy) still falls through to FAIL, and `unregistered_hostname`
  # (the row-33 TENANT WALL) is NOT excused here.
  elif [[ "$CF_HTTP" == "403" ]] && printf '%s' "$CF_BODY" | grep -q 'tenant_access_required'; then
    CF_PASS="pass"; CF_DETAIL="CF public URL → HTTP 403 with the app's own tenant-refusal envelope ({\"error\":\"tenant_access_required\"}) — reachable, correctly gated by the tenant middleware: PASS"
  else CF_PASS="fail"; CF_DETAIL="CF public URL → HTTP ${CF_HTTP}: FAIL"; fi
fi
[[ "$CF_INDET" == "true" ]] && log "UNKNOWN: ${CF_DETAIL}" || log "CF probe: ${CF_PASS} — ${CF_DETAIL}"

# ── (d) dual-store embedding health (F2.3 / DEP-11) — NON-GATING WARN ─────────
# Surfaces the persona index (Gemini-only) and the SOP/routing index side-by-side
# so an asymmetric degradation (e.g. an OpenAI-only box: semantic SOP routing but
# keyword-only persona Layer-5) is VISIBLE in the heartbeat. This is operational,
# not a correctness fault — keyword fallback still serves — so it NEVER changes the
# green/red verdict or EXIT_CODE. It only logs a WARN and is attached to the JSON.
_SDIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
EMB_SCRIPT="${EMBEDDING_HEALTH_SCRIPT:-$(cd "$_SDIR/.." && pwd)/shared-utils/embedding_health.py}"
EMB_JSON='{"check":"dual_store_embedding_health","degraded":true,"asymmetric":false,"asymmetric_detail":"embedding_health.py not found","source":"missing"}'
# Tell the probe the box's SOP provider, the same way /api/health does
# (route.ts probeEmbeddingHealthPy). Without it the probe assumes google, so a
# box on SOP_EMBEDDING_PROVIDER=ollama read every local row as foreign and the
# deploy reported the SOP index degraded while the app itself was semantic.
# Shell env wins over the app's .env.local, matching Next's precedence. Names
# only: these values are a provider, a model slug and a number, never a key.
emb_env() {
  local k="$1" v="${!1:-}" envf
  envf="${CANONICAL_DIR:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}/.env.local"
  if [[ -z "$v" && -f "$envf" ]]; then
    v="$(grep -E "^[[:space:]]*(export[[:space:]]+)?${k}=" "$envf" 2>/dev/null | tail -1 | cut -d= -f2- | tr -d '"'"'"' ' || true)"
  fi
  printf '%s' "$v"
}
EMB_ARGS=()
EMB_PROVIDER="$(emb_env SOP_EMBEDDING_PROVIDER | tr '[:upper:]' '[:lower:]')"
if [[ "$EMB_PROVIDER" =~ ^(google|openai|ollama|none)$ ]]; then
  EMB_ARGS+=(--sop-active-provider "$EMB_PROVIDER")
  if [[ "$EMB_PROVIDER" == "ollama" ]]; then
    EMB_MODEL="$(emb_env SOP_EMBEDDING_MODEL)"; EMB_DIMS="$(emb_env SOP_EMBEDDING_DIMS)"
    [[ -n "$EMB_MODEL" ]] && EMB_ARGS+=(--sop-active-model "$EMB_MODEL")
    [[ "$EMB_DIMS" =~ ^[0-9]+$ ]] && EMB_ARGS+=(--sop-active-dims "$EMB_DIMS")
  fi
fi
# D6/WS14-c: persona semantic search runs in the app's python3 (the selector
# spawn, no -s), so ask THAT interpreter whether it can import google.genai.
# The probe's own interpreter (python3 -s) cannot answer for the app.
EMB_PERSONA_ENGINE="no"
python3 -c 'import importlib.util as u; raise SystemExit(0 if u.find_spec("google.genai") else 1)' >/dev/null 2>&1 && EMB_PERSONA_ENGINE="yes"
EMB_ARGS+=(--persona-engine-available "$EMB_PERSONA_ENGINE")
if [[ -f "$EMB_SCRIPT" ]]; then
  EMB_JSON=$(python3 -s "$EMB_SCRIPT" --format json --sop-db "${DATABASE_PATH:-$(pwd)/mission-control.db}" ${EMB_ARGS[@]+"${EMB_ARGS[@]}"} 2>/dev/null \
    || echo '{"check":"dual_store_embedding_health","degraded":true,"asymmetric":false,"asymmetric_detail":"embedding_health.py probe failed","source":"error"}')
  EMB_LINE=$(printf '%s' "$EMB_JSON" | python3 -s -c "
import sys,json
d=json.load(sys.stdin)
def one(s):
    if not s: return 'unavailable'
    return '%s=%s/%s rows=%s stale=%s semantic=%s' % (s.get('store'), s.get('provider') or 'none', s.get('model') or '-', s.get('total_rows'), s.get('stale_rows'), 'yes' if s.get('semantic_ready') else 'NO')
print('%s | %s' % (one(d.get('persona_index')), one(d.get('sop_index'))))
" 2>/dev/null || echo "unparseable")
  EMB_ASYM=$(printf '%s' "$EMB_JSON" | py "'true' if d.get('asymmetric') else 'false'" "false")
  EMB_DEG=$(printf '%s' "$EMB_JSON" | py "'true' if d.get('degraded') else 'false'" "false")
  if [[ "$EMB_ASYM" == "true" ]]; then
    log "WARN: embedding stores ASYMMETRIC — $EMB_LINE (operational; keyword fallback active)"
  elif [[ "$EMB_DEG" == "true" ]]; then
    log "WARN: embedding stores degraded — $EMB_LINE"
  else
    log "embedding health: OK — $EMB_LINE"
  fi
else
  log "WARN: embedding_health.py not found at $EMB_SCRIPT — dual-store health not reported"
fi

# ── (e) reasoning-level guard verify (G1CC/G3) ───────────────────────────────
# READ-ONLY verify of the STORED openclaw.json: every chat model entry must
# carry reasoning ON, all five thinking levels, contextWindow and maxTokens.
# Absent file = skip (nothing to guard); unparseable = UNKNOWN, never green.
# A stripped stored config FAILS (exit 1) even when nothing else is wrong —
# never report a box green with stripped reasoning (ORDER-REASONING-GUARD G3).
_HC_DIR="${CANONICAL_DIR:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}"
_REASONING_PASS="skip"; _REASONING_DETAIL="no openclaw.json found"
for _cand in "${OPENCLAW_ROOT:+$OPENCLAW_ROOT/openclaw.json}" "$HOME/.openclaw/openclaw.json" "/data/.openclaw/openclaw.json"; do
  [[ -n "$_cand" && -f "$_cand" ]] || continue
  if [[ -f "$_HC_DIR/scripts/ensure-reasoning.ts" ]] && command -v npx >/dev/null 2>&1; then
    _ROUT="$(cd "$_HC_DIR" 2>/dev/null && npx tsx scripts/ensure-reasoning.ts --verify --config "$_cand" 2>&1)"; _RC=$?
    if [[ "$_RC" -eq 0 ]]; then
      _REASONING_PASS="pass"; _REASONING_DETAIL="every model carries reasoning + five levels + context + maxTokens"
    elif [[ "$_RC" -eq 1 ]]; then
      _REASONING_PASS="fail"; _REASONING_DETAIL="$(printf '%s' "$_ROUT" | grep 'VERIFY GAP' | head -c 400)"
    else
      _REASONING_PASS="indeterminate"; _REASONING_DETAIL="ensure-reasoning --verify failed to run (rc=${_RC})"
    fi
  else
    _REASONING_PASS="indeterminate"; _REASONING_DETAIL="ensure-reasoning.ts/npx unavailable"
  fi
  break
done
case "$_REASONING_PASS" in
  pass) log "reasoning guard: PASS — ${_REASONING_DETAIL}" ;;
  fail) log "FAIL: reasoning guard — stored openclaw.json has stripped reasoning (: ${_REASONING_DETAIL})" ;;
  indeterminate) log "UNKNOWN: reasoning guard could not verify (${_REASONING_DETAIL})" ;;
  *) log "reasoning guard: skip — ${_REASONING_DETAIL}" ;;
esac

# ── verdict ───────────────────────────────────────────────────────────────────
FINAL_PASS=true; EXIT_CODE=0; FINAL_INDET=false
[[ "$_REASONING_PASS" == "fail" ]] && FINAL_PASS=false && EXIT_CODE=1
[[ "$PM2_PASS"   == "fail" ]]  && FINAL_PASS=false && EXIT_CODE=1
[[ "$ASSET_PASS" == "fail" ]]  && FINAL_PASS=false && EXIT_CODE=1
if [[ "$DEPLOY_GATE" -eq 1 ]]; then
  [[ "$CF_PASS" == "fail" || "$CF_INDET" == "true" ]] && log "WARN (deploy gate, non-gating): CF public-URL probe — ${CF_DETAIL}"
else
  [[ "$CF_PASS"    == "fail" ]]  && FINAL_PASS=false && EXIT_CODE=1
  [[ "$CF_INDET"   == "true" ]]  && FINAL_INDET=true
fi
[[ "$PM2_PASS" == "indeterminate" ]] && FINAL_INDET=true  # pm2 reading not takeable mid-restart
[[ "$ASSET_INDET" == "true" ]] && FINAL_INDET=true  # P2 FIX: no-ref path → exit 3
# U51 fix: DEEP_INDET (deferred above, not exited on) now feeds the SAME
# verdict aggregation as CF_INDET/ASSET_INDET instead of forcing an early
# exit that skipped pm2/outside-in/CF entirely. A deep-check indeterminate
# still yields exit 3 UNKNOWN if nothing else resolves it — but the box now
# gets a real chance for its OTHER probes to confirm health first, and the
# emitted JSON always carries pm2_topology/outside_in_asset/cf_probe so a
# ledger consumer never sees a payload that stopped before those stages ran.
[[ "$DEEP_INDET"  == "true" ]] && FINAL_INDET=true
[[ "$_REASONING_PASS" == "indeterminate" ]] && FINAL_INDET=true
[[ "$FINAL_INDET" == "true" && "$EXIT_CODE" -eq 0 ]] && FINAL_PASS=false && EXIT_CODE=3
printf '%s\n' "$DEEP_BODY" | python3 -s -c "
import sys,json
d=json.load(sys.stdin)
d['pass']=(sys.argv[1]=='true'); d['source']='cc-health-check.sh'
d['pm2_topology']=json.loads(sys.argv[2])
d['outside_in_asset']={'pass':sys.argv[3]!='fail','asset_ref':sys.argv[4]}
d['cf_probe']={'pass':sys.argv[5]=='pass','indeterminate':sys.argv[6]=='true','detail':sys.argv[7]}
try:
    d['embedding_health']=json.loads(sys.argv[8])
except Exception:
    d['embedding_health']=None
try:
    d['cc_port']=int(sys.argv[9])
except Exception:
    d['cc_port']=None
d['override_ack_set']=(sys.argv[10]=='true')
d['reasoning_guard']={'pass':sys.argv[11]=='pass','indeterminate':sys.argv[11]=='indeterminate','skip':sys.argv[11]=='skip','detail':sys.argv[12]}
print(json.dumps(d,indent=2))
" "$FINAL_PASS" "$PM2_JSON" "$ASSET_PASS" "${ASSET_REF:-none}" "$CF_PASS" "$FINAL_INDET" "$CF_DETAIL" "${EMB_JSON:-null}" "$PORT" "$PORT_OVERRIDE_ACK_SET" "$_REASONING_PASS" "$_REASONING_DETAIL" 2>/dev/null || \
  printf '{"pass":%s,"indeterminate":%s,"timestamp":"%s","cc_port":%s,"override_ack_set":%s}\n' "$FINAL_PASS" "$FINAL_INDET" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "${PORT:-null}" "$PORT_OVERRIDE_ACK_SET"

exit "$EXIT_CODE"
