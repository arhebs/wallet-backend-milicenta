#!/usr/bin/env bash
#
# Runs the database-backed tests against a DISPOSABLE PostgreSQL server.
#
# WHY ITS OWN SERVER
#   The migration tests create databases, apply every historical migration,
#   insert rows and drop databases. Those operations are correct only if they
#   can never reach the seeded development database. The previous version of
#   this script attached a throwaway container to the WORKING stack's Compose
#   network and pointed it at the working PostgreSQL server (`db:5432`). The
#   tests only ever created `wallet_test_*` databases, so the baseline was not
#   actually modified — but the isolation depended on that naming convention
#   holding forever, and the script refused to run at all unless the working
#   stack was already up.
#
#   This version starts a PostgreSQL container that belongs to the test run:
#   its own container name, its own network namespace, its own tmpfs storage,
#   no published port, and a name derived from $$ so two runs cannot collide.
#   It is removed in a trap on every exit path. Nothing it does can reach
#   `wallet_db-data`, and the working stack does not have to be running.
#
# PREREQUISITES
#   Docker, and a repository with node_modules installed (`npm ci`). That is all:
#   no running stack, no published database port, no pre-created database.
#
# USAGE
#   npm run test:db                 # the default files
#   npm run test:db -- tests/x.mjs  # explicit files
#
set -euo pipefail

REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$REPO_DIR"

# `git`-free on purpose: the packet and a clean checkout both run this.
if [ ! -d "$REPO_DIR/node_modules" ]; then
  echo "node_modules is missing; run 'npm ci' first" >&2
  exit 1
fi

IMAGE="${TEST_DB_IMAGE:-postgres:18.7-alpine}"
NODE_IMAGE="${TEST_IMAGE:-node:24.23.0-alpine3.24}"
CONTAINER="wallet-testdb-$$-$(date +%s)"
NETWORK="wallet-testnet-$$-$(date +%s)"
DB_USER=wallet
DB_PASS=wallet
DB_NAME=postgres

cleanup() {
  docker rm -f "$CONTAINER" >/dev/null 2>&1 || true
  docker network rm "$NETWORK" >/dev/null 2>&1 || true
}
trap cleanup EXIT INT TERM

docker network create "$NETWORK" >/dev/null

# tmpfs: the whole server is memory-backed and disappears with the container.
docker run -d --name "$CONTAINER" \
  --network "$NETWORK" \
  -e POSTGRES_USER="$DB_USER" \
  -e POSTGRES_PASSWORD="$DB_PASS" \
  -e POSTGRES_DB="$DB_NAME" \
  --tmpfs /var/lib/postgresql \
  "$IMAGE" >/dev/null

echo "isolated test database: $CONTAINER on $NETWORK"

for _ in $(seq 1 120); do
  if docker exec "$CONTAINER" pg_isready -U "$DB_USER" -d "$DB_NAME" >/dev/null 2>&1; then
    break
  fi
  sleep 0.5
done
if ! docker exec "$CONTAINER" pg_isready -U "$DB_USER" -d "$DB_NAME" >/dev/null 2>&1; then
  echo "the test database never became ready" >&2
  docker logs "$CONTAINER" >&2 || true
  exit 1
fi

FILES=("$@")
if [ ${#FILES[@]} -eq 0 ]; then
  FILES=(tests/wallet/semantics.test.mjs tests/migration/migration.test.mjs)
fi

# The tests connect from a sibling container on the same network, and create
# their own `wallet_test_*` databases on this server. `prisma migrate deploy`
# runs inside that container against the same node_modules the host uses.
docker run --rm \
  --network "$NETWORK" \
  -v "$REPO_DIR":/app \
  -w /app \
  -e TEST_DATABASE_URL="postgresql://${DB_USER}:${DB_PASS}@${CONTAINER}:5432/${DB_NAME}" \
  -e npm_config_update_notifier=false \
  -e PRISMA_HIDE_UPDATE_MESSAGE=1 \
  "$NODE_IMAGE" \
  node --test --test-concurrency=1 "${FILES[@]}"
