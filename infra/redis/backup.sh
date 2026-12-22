#!/bin/sh
set -eu
umask 077
. "${BACKUP_COMMON_SH:-$(dirname "$0")/../backup/common.sh}"
kind=redis
root=${REDIS_BACKUP_DIRECTORY:-/backups}
interval=${REDIS_BACKUP_INTERVAL_SECONDS:-3600}
keep=${REDIS_BACKUP_KEEP:-0}
warn=${BACKUP_WARN_PERCENT:-80}
stop=${BACKUP_STOP_PERCENT:-95}

snapshot_type() { [ -f "$1" ] && [ ! -L "$1" ]; }
verify_snapshot() { redis-check-rdb "$1"; }

create_snapshot() {
  REDISCLI_AUTH=$(cat "${REDIS_BACKUP_PASSWORD_FILE:-/run/private/password}") || return 1
  export REDISCLI_AUTH
  stage=$(mktemp "$root/.partial-XXXXXX") || return 1
  if [ -n "${REDIS_SOCKET:-}" ]; then
    set -- -s "$REDIS_SOCKET"
  else
    set -- -h "${REDIS_HOST:-redis}" -p "${REDIS_PORT:-6379}"
  fi
  redis-cli "$@" --user backup --rdb "$stage" &&
    verify_snapshot "$stage" >/dev/null &&
    publish_snapshot "redis-$(date -u +%Y%m%dT%H%M%SZ)-${stage##*-}.rdb" || return 1
  echo '{"event":"redis_backup_completed"}'
}

storage_main "$@"
