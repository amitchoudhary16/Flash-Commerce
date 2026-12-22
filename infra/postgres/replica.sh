#!/bin/sh
set -eu
export PGPASSFILE=${PGPASSFILE:-/tmp/replication.pgpass}
primary=${PRIMARY_HOST:-postgres}
port=${PRIMARY_PORT:-5432}
private=${PRIVATE_DIR:-/run/private}
umask 077
printf '%s:%s:*:fc_replica:%s\n' "$primary" "$port" "$(cat "$private/replication")"  > "$PGPASSFILE"
if [ ! -s "$PGDATA/PG_VERSION" ]; then
  # Stage in the same volume. An interrupted initial copy can be retried.
  mkdir -p "$(dirname "$PGDATA")"
  stage=$(mktemp -d "$(dirname "$PGDATA")/bootstrap.XXXXXX")
  pg_basebackup --checkpoint=fast -h "$primary" -p "$port" -U fc_replica -D "$stage" -R -X stream
  mkdir -p "$(dirname "$PGDATA")"
  mv "$stage" "$PGDATA"
fi
exec postgres -D "$PGDATA" -c hot_standby=on "$@"
