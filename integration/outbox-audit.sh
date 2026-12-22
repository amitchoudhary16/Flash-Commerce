#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/.."
umask 077
export COMPOSE_PROJECT_NAME="flash-outbox-audit-$(openssl rand -hex 5)"
export COMPOSE_FILE=compose.yaml:integration/outbox-audit.compose.yaml
export COMMERCE_SUBNET="${OUTBOX_AUDIT_SUBNET:-172.30.106.0/24}" GATEWAY_IP="${OUTBOX_AUDIT_GATEWAY_IP:-172.30.106.10}"
export COMMERCE_DYNAMIC_RANGE="${OUTBOX_AUDIT_DYNAMIC_RANGE:-172.30.106.128/25}"
results=$(mktemp -d "${TMPDIR:-/tmp}/flash-outbox-audit.XXXXXX")
printf 'Disposable project %s. Results in %s\n' "$COMPOSE_PROJECT_NAME" "$results"
cleanup() {
  docker compose down --timeout 30 >"$results/stop.log" 2>&1
}
trap cleanup EXIT
docker compose config -q
docker compose build checkout migrate topics >"$results/build.log" 2>&1
docker compose up -d --wait --wait-timeout 240 postgres kafka >"$results/start.log" 2>&1
docker compose run --rm --no-deps -T migrate >>"$results/start.log" 2>&1
docker compose run --rm --no-deps -T topics >>"$results/start.log" 2>&1
# The ordinary migrated databases have no service connections. Clone them for
# the pre-existing suites, which require the _test suffix.
for service in auth product checkout inventory; do
  docker compose exec -T postgres psql -X -v ON_ERROR_STOP=1 -U postgres -d postgres \
    -c "CREATE DATABASE flash_${service}_test WITH TEMPLATE flash_${service} OWNER fc_migrator" \
    -c "REVOKE CONNECT ON DATABASE flash_${service}_test FROM PUBLIC" \
    -c "GRANT CONNECT ON DATABASE flash_${service}_test TO fc_${service}" >>"$results/start.log" 2>&1
done
docker compose run --rm --no-deps -T --user root --entrypoint /bin/sh \
  -e "OUTBOX_AUDIT_PROJECT=$COMPOSE_PROJECT_NAME" checkout -euc '
  apt-get update >/tmp/fixture-apt.log 2>&1 || { tail -30 /tmp/fixture-apt.log; exit 1; }
  apt-get install -y --no-install-recommends redis-server >>/tmp/fixture-apt.log 2>&1 || { tail -30 /tmp/fixture-apt.log; exit 1; }
  status=0
  runuser -u node -- node --test backend/test/*.test.js || status=1
  runuser -u node -- node --env-file=/run/test-auth/env --env-file=/run/test-product/env \
    --env-file=/run/test-checkout/env --test integration/checkout.check.js || status=1
  runuser -u node -- node --env-file=/run/test-checkout/env --env-file=/run/test-inventory/env \
    --env-file=/run/test-kafka/env --test integration/outbox-network.check.js || status=1
  export INVENTORY_DATABASE_URL=$(runuser -u node -- node --env-file=/run/test-inventory/env -e "
    const url = new URL(process.env.INVENTORY_DATABASE_URL);
    url.pathname = \"/flash_inventory_test\";
    process.stdout.write(url.href);
  ")
  runuser -u node -- env NODE_ENV=test ENABLE_TEST_PAYMENTS=1 node \
    --env-file=/run/test-auth/env --env-file=/run/test-product/env --env-file=/run/test-checkout/env \
    --env-file=/run/test-kafka/env --test integration/events.check.js || status=1
  exit "$status"
' 2>&1 | tee "$results/tests.log"
