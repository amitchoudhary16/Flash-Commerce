#!/bin/sh
# Physical PostgreSQL backup, including roles and all service databases.
set -eu
umask 077
. "${BACKUP_COMMON_SH:-$(dirname "$0")/../backup/common.sh}"
kind=postgres
root=${BACKUP_DIRECTORY:-/backups}
interval=${BACKUP_INTERVAL_SECONDS:-3600}
keep=${POSTGRES_BACKUP_KEEP:-0}
warn=${BACKUP_WARN_PERCENT:-80}
stop=${BACKUP_STOP_PERCENT:-95}

snapshot_type() { [ -d "$1" ] && [ ! -L "$1" ]; }
verify_snapshot() { pg_verifybackup "$1"; }

create_snapshot() {
  export PGHOST="${PRIMARY_HOST:-postgres}" PGPORT="${PRIMARY_PORT:-5432}" PGUSER=fc_replica
  PGPASSWORD=$(cat "${PRIVATE_DIR:-/run/private}/replication") || return 1
  export PGPASSWORD
  stamp=$(date -u +%Y%m%dT%H%M%SZ) || return 1
  stage=$(mktemp -d "$root/.partial-$stamp-XXXXXX") || return 1
  pg_basebackup -D "$stage" -Fp -X stream --checkpoint=fast --manifest-checksums=SHA256 &&
    verify_snapshot "$stage" && publish_snapshot "${stage##*/.partial-}" || return 1
  echo '{"event":"database_backup_completed"}'
}

storage_main "$@"
