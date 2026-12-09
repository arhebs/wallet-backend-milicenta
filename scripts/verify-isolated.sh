#!/usr/bin/env bash
#
# Isolated infrastructure verification.
#
# Guarantees, by construction:
#   * runs in its OWN Compose project (`wallet-verify-<unique>`), so it can never
#     create, stop or delete a container belonging to the working stack;
#   * uses its OWN named volume, created by that project. `docker compose down -v`
#     is scoped to that project name, so the working `wallet_db-data` volume is
#     unreachable from here;
#   * publishes on its OWN host port, chosen free, so it never fights the dev
#     stack on 3000/3100;
#   * never removes images. It builds them under the same names the working stack
#     uses ONLY if missing is the wrong trade, so it builds to project-specific
#     tags instead: `wallet-backend-app:verify-<id>`;
#   * writes logs to a fresh mktemp directory, never to a fixed /tmp path;
#   * removes only the resources it created, on every exit path (trap).
#
# Usage:
#   scripts/verify-isolated.sh              # full cold run
#   scripts/verify-isolated.sh --keep       # leave the stack up for inspection
#
set -euo pipefail

REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$REPO_DIR"

KEEP=0
[ "${1:-}" = "--keep" ] && KEEP=1

STAMP="$(date +%s)-$$"
PROJECT="wallet-verify-${STAMP}"
APP_IMAGE="wallet-backend-app:verify-${STAMP}"
MIGRATE_IMAGE="wallet-backend-migrate:verify-${STAMP}"
LOG_DIR="$(mktemp -d -t wallet-verify-XXXXXX)"
PORT="$(python3 -c 'import socket;s=socket.socket();s.bind(("",0));print(s.getsockname()[1]);s.close()')"
BASE_URL="http://localhost:${PORT}"

PASS=0
FAIL=0

cleanup() {
  if [ "$KEEP" -eq 1 ]; then
    echo
    echo "kept for inspection:"
    echo "  project $PROJECT on $BASE_URL"
    echo "  logs    $LOG_DIR"
    echo "  remove: docker compose -p $PROJECT down -v; docker rmi $APP_IMAGE $MIGRATE_IMAGE"
    return
  fi
  docker compose -p "$PROJECT" down --volumes --remove-orphans >/dev/null 2>&1 || true
  docker rmi "$APP_IMAGE" "$MIGRATE_IMAGE" >/dev/null 2>&1 || true
  rm -rf "$LOG_DIR"
}
trap cleanup EXIT

pass() { printf '  \033[32mPASS\033[0m %s\n' "$1"; PASS=$((PASS + 1)); }
fail() { printf '  \033[31mFAIL\033[0m %s\n' "$1"; FAIL=$((FAIL + 1)); }
expect_eq() { [ "$2" = "$3" ] && pass "$1 ($3)" || fail "$1 (expected $2, got $3)"; }

# Fail fast: any setup step that cannot complete terminates the run rather than
# being reported as a test failure further down.
die() { echo "SETUP FAILED: $*" >&2; exit 2; }

echo "project:  $PROJECT"
echo "port:     $PORT"
echo "logs:     $LOG_DIR"
echo "isolation: this script cannot see the working stack's volume"
echo

# ---------------------------------------------------------------- build+start
echo "== build (project-specific image tags) =="
if docker build --target runtime -t "$APP_IMAGE" . >"$LOG_DIR/build-app.log" 2>&1; then
  pass "application image built"
else
  die "application image build failed, see $LOG_DIR/build-app.log"
fi
if docker build --target migrate -t "$MIGRATE_IMAGE" . >"$LOG_DIR/build-migrate.log" 2>&1; then
  pass "migration image built"
else
  die "migration image build failed, see $LOG_DIR/build-migrate.log"
fi

cat >"$LOG_DIR/override.yml" <<YAML
services:
  app:
    image: ${APP_IMAGE}
    build: null
  migrate:
    image: ${MIGRATE_IMAGE}
    build: null
  nginx:
    ports: ['${PORT}:80']
YAML

COMPOSE=(docker compose -p "$PROJECT" -f docker-compose.yml -f "$LOG_DIR/override.yml")

echo
echo "== start (own project, own volume) =="
if "${COMPOSE[@]}" up -d >"$LOG_DIR/up.log" 2>&1; then
  pass "stack started"
else
  die "stack failed to start, see $LOG_DIR/up.log"
fi

for _ in $(seq 1 60); do
  healthy=$(docker ps --filter "label=com.docker.compose.project=$PROJECT" \
    --filter health=healthy --format '{{.Names}}' | wc -l | tr -d ' ')
  [ "$healthy" -ge 3 ] && break
  sleep 3
done

# -------------------------------------------------------------------- state
echo
echo "== container state =="
expect_eq "healthy containers" "3" \
  "$(docker ps --filter "label=com.docker.compose.project=$PROJECT" --filter health=healthy --format '{{.Names}}' | wc -l | tr -d ' ')"
expect_eq "migrate exit code" "0" \
  "$(docker ps -aq --filter "label=com.docker.compose.project=$PROJECT" --filter "label=com.docker.compose.service=migrate" | xargs -r docker inspect -f '{{.State.ExitCode}}')"

# ------------------------------------------------------------------ behaviour
echo
echo "== endpoints =="
code=$(curl -sS -o "$LOG_DIR/health.json" -w '%{http_code}' "$BASE_URL/health")
expect_eq "GET /health" "200" "$code"
grep -q '"reachable":true' "$LOG_DIR/health.json" && pass "database reachable" || fail "database unreachable"

ping=$(curl -sS -X POST "$BASE_URL/graphql" -H 'Content-Type: application/json' -d '{"query":"{ ping }"}')
expect_eq "{ ping }" '{"data":{"ping":"pong"}}' "$ping"

: >"$LOG_DIR/lb.txt"
for _ in $(seq 1 20); do
  curl -sS -D - -o /dev/null "$BASE_URL/health" | grep -i '^X-Instance-Id' | tr -d '\r' >>"$LOG_DIR/lb.txt"
done
expect_eq "distinct replicas over 20 requests" "2" "$(sort -u "$LOG_DIR/lb.txt" | wc -l | tr -d ' ')"

# ------------------------------------------------------------------- database
echo
echo "== database =="
DB="$(docker ps -q --filter "label=com.docker.compose.project=$PROJECT" --filter "label=com.docker.compose.service=db")"
q() { docker exec "$DB" psql -U wallet -d wallet -tAc "$1" | tr -d ' '; }
# Counts come from the seed, not from a hardcoded migration total: the number of
# applied migrations grows with every migration, so asserting on it here would rot.
expect_eq "seeded users" "10" "$(q 'select count(*) from users')"
expect_eq "seeded accounts" "19" "$(q 'select count(*) from accounts')"
expect_eq "seeded transactions" "70" "$(q 'select count(*) from transactions')"
expect_eq "sequence users ahead of max" "t" "$(q "select (select last_value from users_id_seq) >= (select max(id) from users)")"
expect_eq "sequence accounts ahead of max" "t" "$(q "select (select last_value from accounts_id_seq) >= (select max(id) from accounts)")"
expect_eq "sequence transactions ahead of max" "t" "$(q "select (select last_value from transactions_id_seq) >= (select max(id) from transactions)")"

# ------------------------------------------------------------------ git
echo
echo "== git =="
expect_eq "object format" "sha256" "$(git rev-parse --show-object-format)"
git diff --check >/dev/null 2>&1 && pass "no whitespace errors" || fail "whitespace errors"

echo
echo "-----------------------------------------"
printf 'PASS %d   FAIL %d\n' "$PASS" "$FAIL"
[ "$FAIL" -eq 0 ]
