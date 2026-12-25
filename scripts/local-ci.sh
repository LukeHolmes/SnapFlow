#!/usr/bin/env bash
# SnapFlow local CI — free replacement for GitHub Actions (billing-locked).
# Mirrors .github/workflows/ci.yml (desktop + backend jobs) on Linux.
# Windows (NSIS installer) and macOS verify jobs are reported as SKIPPED.
# The backend Postgres service container is replaced by a temporary local
# PostgreSQL cluster (apt postgresql-17), started and torn down by this script.
#
# Usage: bash scripts/local-ci.sh
# Env:
#   LOCAL_CI_INSTALL=0   skip npm ci (reuse existing node_modules)
#   LOCAL_CI_LOG=path    result log (default /workspace/bot-lab/ci-results/SnapFlow.jsonl)
#   LOCAL_CI_BRANCH=name branch name to record (default: current branch)
# Exit 0 only if every non-skipped step passed. Appends one JSON line per run.

set -uo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

LOG="${LOCAL_CI_LOG:-/workspace/bot-lab/ci-results/SnapFlow.jsonl}"
START=$(date +%s)
WORK="$(mktemp -d /tmp/snapflow-local-ci.XXXXXX)"
PGDATA_DIR=""
PGBIN=""

declare -a STEP_NAMES=()
declare -A STEP_STATUS=()
declare -A STEP_NOTE=()
FAILED=0

record() { # name status [note]
  STEP_NAMES+=("$1")
  STEP_STATUS["$1"]="$2"
  STEP_NOTE["$1"]="${3:-}"
  printf '\n>>> %-28s %s %s\n' "$1" "$2" "${3:-}"
}

# Summarise node --test output: "tests N, pass N, fail N, skipped N"
test_counts() {
  local f="$1" t p fl s
  t=$(grep -E '^(# |ℹ )tests ' "$f" | tail -1 | awk '{print $3}')
  p=$(grep -E '^(# |ℹ )pass ' "$f" | tail -1 | awk '{print $3}')
  fl=$(grep -E '^(# |ℹ )fail ' "$f" | tail -1 | awk '{print $3}')
  s=$(grep -E '^(# |ℹ )skipped ' "$f" | tail -1 | awk '{print $3}')
  echo "tests ${t:-?}, pass ${p:-?}, fail ${fl:-?}, skipped ${s:-?}"
}

run_step() { # name dir command...
  local name="$1" dir="$2"; shift 2
  local out="$WORK/$name.log"
  echo; echo "=== $name: (cd $dir && $*)"
  if (cd "$dir" && "$@") >"$out" 2>&1; then
    tail -n 15 "$out"
    record "$name" pass
    return 0
  else
    local rc=$?
    tail -n 40 "$out"
    record "$name" fail "exit $rc"
    FAILED=1
    return 1
  fi
}

cleanup() {
  if [[ -n "$PGDATA_DIR" && -n "$PGBIN" ]]; then
    "$PGBIN/pg_ctl" -D "$PGDATA_DIR/data" -m fast -w stop >/dev/null 2>&1 || true
  fi
  [[ -n "$PGDATA_DIR" ]] && rm -rf "$PGDATA_DIR"
  rm -rf "$WORK"
}
trap cleanup EXIT

# ---------- dependency install ----------
ensure_native() { # dir — npm >= 11 may block install scripts; make sure binaries exist
  local dir="$1"
  if [[ -f "$dir/node_modules/electron/install.js" && ! -f "$dir/node_modules/electron/path.txt" ]]; then
    (cd "$dir" && node node_modules/electron/install.js) || return 1
  fi
  for esb in "$dir"/node_modules/esbuild "$dir"/node_modules/*/node_modules/esbuild; do
    [[ -f "$esb/install.js" ]] && (cd "$dir" && node "$esb/install.js" >/dev/null 2>&1) || true
  done
  (cd "$dir" && npm rebuild better-sqlite3 >/dev/null 2>&1) || true
}

if [[ "${LOCAL_CI_INSTALL:-1}" == "1" ]]; then
  run_step desktop-install . npm ci --no-audit --no-fund && ensure_native . || { record desktop-native fail "native deps missing"; FAILED=1; }
else
  record desktop-install skipped "LOCAL_CI_INSTALL=0"
fi

# ---------- desktop job (ci.yml: desktop) ----------
run_step desktop-typecheck . npm run typecheck
run_step desktop-build . npm run build
run_step web-preview-build . npm run web:build:pages
run_step web-preview-check . npm run web:check
run_step preload-bundle-regression . node --test --import tsx tests/preload-build.test.ts

# npm test
echo; echo "=== desktop-test: npm test"
if npm test >"$WORK/desktop-test.log" 2>&1; then
  tail -n 12 "$WORK/desktop-test.log"
  record desktop-test pass "$(test_counts "$WORK/desktop-test.log")"
else
  tail -n 40 "$WORK/desktop-test.log"
  record desktop-test fail "$(test_counts "$WORK/desktop-test.log")"
  FAILED=1
fi

# Electron preload smoke under xvfb (retry once on the known ETXTBSY flake)
if command -v xvfb-run >/dev/null 2>&1; then
  smoke_ok=0
  for attempt in 1 2; do
    echo; echo "=== electron-smoke (attempt $attempt)"
    if xvfb-run -a env ELECTRON_SMOKE_XVFB=1 ELECTRON_SMOKE_NO_CHROME_SANDBOX=1 \
        node --test --import tsx tests/electron-smoke.test.ts >"$WORK/smoke.log" 2>&1; then
      if grep -qE '^(# |ℹ )skipped 0' "$WORK/smoke.log" && grep -qE '^(# |ℹ )pass 1' "$WORK/smoke.log"; then
        smoke_ok=1; break
      fi
      echo "smoke test did not run (skipped)"; tail -n 20 "$WORK/smoke.log"; break
    fi
    tail -n 20 "$WORK/smoke.log"
    if grep -q ETXTBSY "$WORK/smoke.log" && [[ $attempt == 1 ]]; then
      echo "ETXTBSY flake, retrying once"; sleep 2; continue
    fi
    break
  done
  if [[ $smoke_ok == 1 ]]; then
    record electron-smoke pass "$(test_counts "$WORK/smoke.log")${attempt:+, attempt $attempt}"
  else
    record electron-smoke fail "$(test_counts "$WORK/smoke.log")"
    FAILED=1
  fi
else
  record electron-smoke fail "xvfb-run not installed (apt-get install xvfb)"
  FAILED=1
fi

# ---------- backend job (ci.yml: backend) ----------
if [[ "${LOCAL_CI_INSTALL:-1}" == "1" ]]; then
  run_step backend-install backend npm ci --no-audit --no-fund && ensure_native backend || true
else
  record backend-install skipped "LOCAL_CI_INSTALL=0"
fi
run_step backend-rebuild-sqlite backend npm rebuild better-sqlite3
run_step backend-typecheck backend npm run typecheck

# Postgres: temporary local cluster instead of the CI service container (no Docker on this box)
PG_URL=""
for v in 17 16 15; do
  [[ -x "/usr/lib/postgresql/$v/bin/initdb" ]] && { PGBIN="/usr/lib/postgresql/$v/bin"; break; }
done
if [[ -z "$PGBIN" ]] && command -v sudo >/dev/null 2>&1 && sudo -n true 2>/dev/null; then
  echo "PostgreSQL server not found; installing postgresql (apt)"
  sudo -n apt-get update -qq >/dev/null 2>&1 || true
  sudo -n apt-get install -y -qq postgresql >/dev/null 2>&1 || true
  for v in 17 16 15; do
    [[ -x "/usr/lib/postgresql/$v/bin/initdb" ]] && { PGBIN="/usr/lib/postgresql/$v/bin"; break; }
  done
fi

if [[ -n "$PGBIN" ]]; then
  PGDATA_DIR="$(mktemp -d /tmp/snapflow-local-ci-pg.XXXXXX)"
  PGPORT_LOCAL="$(python3 -c 'import socket;s=socket.socket();s.bind(("127.0.0.1",0));print(s.getsockname()[1]);s.close()' 2>/dev/null || echo 55432)"
  if "$PGBIN/initdb" -D "$PGDATA_DIR/data" -U snapflow --auth=trust >"$PGDATA_DIR/initdb.log" 2>&1 \
     && "$PGBIN/pg_ctl" -D "$PGDATA_DIR/data" -o "-p $PGPORT_LOCAL -k $PGDATA_DIR -c listen_addresses=127.0.0.1" -l "$PGDATA_DIR/pg.log" -w start >/dev/null 2>&1 \
     && "$PGBIN/createdb" -h 127.0.0.1 -p "$PGPORT_LOCAL" -U snapflow snapflow_evidence_test; then
    PG_URL="postgres://snapflow@127.0.0.1:$PGPORT_LOCAL/snapflow_evidence_test"
    record postgres-local pass "temporary PostgreSQL $("$PGBIN/postgres" --version | awk '{print $3}') cluster on port $PGPORT_LOCAL (substitute for postgres:16 service)"
  else
    record postgres-local fail "could not start temporary PostgreSQL cluster"
    FAILED=1
  fi
fi

if [[ -n "$PG_URL" ]]; then
  echo; echo "=== backend-test: npm test (EVIDENCE_DATABASE_URL -> temporary local Postgres)"
  if (cd backend && EVIDENCE_DATABASE_URL="$PG_URL" CI=true npm test) >"$WORK/backend-test.log" 2>&1; then
    tail -n 12 "$WORK/backend-test.log"
    counts="$(test_counts "$WORK/backend-test.log")"
    skipped_n=$(grep -E '^(# |ℹ )skipped ' "$WORK/backend-test.log" | tail -1 | awk '{print $3}')
    if [[ "${skipped_n:-0}" != "0" ]] || grep -q "database not available" "$WORK/backend-test.log"; then
      record backend-test fail "$counts (database tests skipped)"
      FAILED=1
    else
      record backend-test pass "$counts"
    fi
  else
    tail -n 40 "$WORK/backend-test.log"
    record backend-test fail "$(test_counts "$WORK/backend-test.log")"
    FAILED=1
  fi
elif [[ -z "$PGBIN" ]]; then
  record backend-test skipped "no Postgres: CI uses a postgres:16 service container, Docker unavailable and no local PostgreSQL install"
  record postgres-service skipped "no Docker and no local PostgreSQL substitute"
else
  record backend-test fail "temporary PostgreSQL cluster failed to start"
  FAILED=1
fi

# ---------- jobs that cannot run on this Linux box ----------
record windows-installer skipped "needs windows-latest runner (NSIS packaging)"
record macos-verify skipped "needs macos-latest runner"
record package-macos-dmg skipped "needs macos-latest runner (manual packaging workflow)"

# ---------- summary + result line ----------
SHA="$(git rev-parse HEAD)"
BRANCH="${LOCAL_CI_BRANCH:-$(git branch --show-current)}"
[[ -z "$BRANCH" ]] && BRANCH="detached"
DIRTY=""
if [[ -n "$(git status --porcelain --untracked-files=no)" ]]; then DIRTY=" (tracked files modified)"; fi
END=$(date +%s)
DUR=$((END - START))
RESULT=pass; [[ $FAILED == 1 ]] && RESULT=fail

echo; echo "===== SnapFlow local CI summary ($BRANCH @ $SHA) ====="
for n in "${STEP_NAMES[@]}"; do
  printf '%-28s %-8s %s\n' "$n" "${STEP_STATUS[$n]}" "${STEP_NOTE[$n]}"
done
echo "result: $RESULT  duration: ${DUR}s"

if command -v python3 >/dev/null 2>&1 && mkdir -p "$(dirname "$LOG")" 2>/dev/null; then
  STEPS_JSON=""
  for n in "${STEP_NAMES[@]}"; do
    STEPS_JSON+="$n"$'	'"${STEP_STATUS[$n]}"$'	'"${STEP_NOTE[$n]}"$'
'
  done
  TS="$(TZ=America/Sao_Paulo date +%Y-%m-%dT%H:%M:%S%:z)" \
  REPO="LukeHolmes/SnapFlow" BRANCH="$BRANCH" SHA="$SHA" RESULT="$RESULT" DUR="$DUR" DIRTY="$DIRTY" \
  STEPS="$STEPS_JSON" python3 - >>"$LOG" <<'PY'
import json, os
steps = {}
notes = []
for line in os.environ["STEPS"].splitlines():
    if not line.strip():
        continue
    name, status, note = (line.split("\t") + ["", ""])[:3]
    if status == "skipped":
        steps[name] = "skipped: " + (note or "not run")
    elif note:
        steps[name] = status + " (" + note + ")"
    else:
        steps[name] = status
node = os.popen("node -v").read().strip()
note = "local CI on Linux box, node " + node + os.environ.get("DIRTY", "")
print(json.dumps({
    "ts": os.environ["TS"],
    "repo": os.environ["REPO"],
    "branch": os.environ["BRANCH"],
    "sha": os.environ["SHA"],
    "bot": "SnapFlow Dev",
    "result": os.environ["RESULT"],
    "steps": steps,
    "duration_s": int(os.environ["DUR"]),
    "note": note,
}, separators=(",", ":")))
PY
  echo "result line appended to $LOG"
else
  echo "WARNING: could not append result line to $LOG"
fi

exit $FAILED
