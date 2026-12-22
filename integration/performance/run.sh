#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/../.."
umask 077
if [[ -n "${DOCKER_CONTEXT:-}" || -z "${DOCKER_HOST:-}" ]]; then
  docker_endpoint=$(docker context inspect "${DOCKER_CONTEXT:-$(docker context show)}" --format '{{(index .Endpoints "docker").Host}}')
else
  docker_endpoint=$DOCKER_HOST
fi
if [[ "$docker_endpoint" != unix:///* ]]; then
  echo 'A local Docker Unix socket is required for performance fixtures.' >&2
  exit 1
fi
result=$(mktemp -d "${TMPDIR:-/tmp}/flash-perf-results.XXXXXX")
# The engine must be local and able to bind repository paths (including Colima).
export COMPOSE_PROJECT_NAME="flash-perf-$(openssl rand -hex 5)"
export PERF_FIXTURE_ID="$(openssl rand -hex 16)" PERF_PAYMENT_TOKEN="$(openssl rand -hex 32)"
export GATEWAY_PORT="${PERF_GATEWAY_PORT:-18092}" PROMETHEUS_PORT="${PERF_PROMETHEUS_PORT:-19092}"
export GRAFANA_PORT="${PERF_GRAFANA_PORT:-13006}" PUBLIC_ORIGIN="http://localhost:$GATEWAY_PORT"
export COMMERCE_SUBNET="${PERF_SUBNET:-172.30.92.0/24}" COMMERCE_DYNAMIC_RANGE="${PERF_DYNAMIC_RANGE:-172.30.92.128/25}" GATEWAY_IP="${PERF_GATEWAY_IP:-172.30.92.10}"
export COMPOSE_FILE=compose.yaml:compose.kafka-ha.yaml:compose.monitoring.yaml:compose.monitoring.kafka-ha.yaml:integration/performance/compose.yaml
export PERF_RESULTS="$result"
# Keep the test password in a host directory shared with the engine, outside git.
mkdir -p "$PWD/.local-kafka"
secret_dir=$(mktemp -d "$PWD/.local-kafka/perf-secret.XXXXXX")
export GRAFANA_ADMIN_PASSWORD_FILE="$secret_dir/grafana"
openssl rand -hex 24 > "$GRAFANA_ADMIN_PASSWORD_FILE"
chmod 644 "$GRAFANA_ADMIN_PASSWORD_FILE"
cleanup() {
  if docker compose down --timeout 40 > "$result/stop.log" 2>&1; then
    printf 'Cleaned up %s containers and network. Volumes retained. Results in %s\n' "$COMPOSE_PROJECT_NAME" "$result"
  else
    printf 'Cleanup of %s failed. Check %s/stop.log. Volumes retained.\n' "$COMPOSE_PROJECT_NAME" "$result" >&2
    return 1
  fi
}
trap cleanup EXIT
printf 'Project %s. Results in %s\n' "$COMPOSE_PROJECT_NAME" "$result"
docker compose config -q
COMPOSE_PARALLEL_LIMIT=2 docker compose build > "$result/build.log" 2>&1
docker compose up -d --wait --wait-timeout 240 > "$result/start.log" 2>&1
docker compose exec -T checkout cat /app/backend/telemetry.js > "$result/checkout-telemetry.js"
cmp backend/telemetry.js "$result/checkout-telemetry.js"
for file in backend/checkout/service.js backend/checkout/server.js backend/database.js; do
  docker compose exec -T checkout cat "/app/$file" | cmp "$file" -
done
docker compose images --format json > "$result/images.json"
status=0
node integration/performance/suite.mjs 2>&1 | tee "$result/progress.log" || status=$?
if [[ -f "$result/results.json" ]]; then
  if ! node integration/performance/diagnostics.mjs; then
    echo "HTTP diagnostics or final reliability checks failed; see results" >&2
    status=1
  fi
  node integration/performance/report.mjs "$result/results.json" > "$result/report.md"
fi
exit "$status"
