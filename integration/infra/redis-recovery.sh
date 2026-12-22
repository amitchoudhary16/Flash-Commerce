#!/bin/sh
set -eu
cd "$(dirname "$0")/../.."
umask 077
scratch=$(mktemp -d /tmp/flash-redis-recovery.XXXXXX)
src="$scratch/source"
dst="$scratch/restore"
mkdir "$src"
cleanup() {
  for socket in "$src/redis.sock" "$dst/redis.sock"; do
    if [ -S "$socket" ]; then redis-cli -s "$socket" SHUTDOWN NOSAVE || true; fi
  done
  rm -rf "$scratch"
}
trap cleanup EXIT
secret=$(openssl rand -hex 24)
printf '%s' "$secret" > "$scratch/password"
printf 'user default on nopass ~* +@all\nuser backup on >%s +sync +replconf\n' "$secret" > "$scratch/acl"
redis-server --port 0 --unixsocket "$src/redis.sock" --daemonize yes --dir "$src" --pidfile "$src/redis.pid" --logfile "$src/log" --aclfile "$scratch/acl" --appendonly yes --repl-diskless-sync-delay 0
redis-cli -s "$src/redis.sock" HSET cart:fixture version v1 item 3 >/dev/null
redis-cli -s "$src/redis.sock" MSET paid-order:fixture 1 checkout-event:fixture 1 >/dev/null
redis_backup() {
  REDIS_SOCKET="$src/redis.sock" REDIS_BACKUP_DIRECTORY="$scratch/backups" REDIS_BACKUP_PASSWORD_FILE="$scratch/password" sh infra/redis/backup.sh "$@"
}
export REDIS_BACKUP_KEEP=0
. integration/infra/backup-retention.sh
redis_backup
verify_retention "$scratch/backups" redis_backup
snapshot="$scratch/backups/$(cat "$scratch/backups/.latest-snapshot")"
sh infra/redis/restore.sh "$snapshot" "$dst"
if sh infra/redis/restore.sh "$snapshot" "$dst"; then exit 1; fi
redis-server --port 0 --unixsocket "$dst/redis.sock" --daemonize yes --dir "$dst" --pidfile "$dst/redis.pid" --logfile "$dst/log" --appendonly no
redis_restore() { redis-cli -s "$dst/redis.sock" "$@"; }
test "$(redis_restore HGET cart:fixture item)" = 3
test "$(redis_restore EXISTS paid-order:fixture checkout-event:fixture)" = 2
redis_restore CONFIG SET appendonly yes
n=0
until redis_restore INFO persistence | tr -d '\r' | grep -qx 'aof_rewrite_in_progress:0' && [ -s "$dst/appendonlydir/appendonly.aof.manifest" ]; do
  n=$((n+1)); test "$n" -lt 50; sleep 0.2
done
redis_restore SHUTDOWN
redis-server --port 0 --unixsocket "$dst/redis.sock" --daemonize yes --dir "$dst" --pidfile "$dst/redis.pid" --logfile "$dst/log" --appendonly yes
test "$(redis_restore HGET cart:fixture version)" = v1
test "$(redis_restore EXISTS paid-order:fixture checkout-event:fixture)" = 2
echo 'Verified Redis snapshot, isolated restore, overwrite refusal and AOF restart.'
