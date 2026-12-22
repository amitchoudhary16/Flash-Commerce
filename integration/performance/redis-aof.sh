#!/bin/sh
# Runs inside a disposable, network-disabled Redis container with a tmpfs.
set -eu
umask 077
dir=$(mktemp -d)
socket="$dir/redis.sock"
password=$(od -An -N24 -tx1 /dev/urandom | tr -d ' \n')
printf 'user default off\nuser fixture on >%s ~fixture:* +eval +hset +hget +incr +get +pexpire +shutdown\n' "$password" > "$dir/acl"
redis() { REDISCLI_AUTH=$password redis-cli -s "$socket" --user fixture --raw "$@"; }
start() {
  redis-server --port 0 --unixsocket "$socket" --dir "$dir" --appendonly yes \
    --aclfile "$dir/acl" --daemonize yes --pidfile "$dir/redis.pid" --logfile "$dir/log"
  for attempt in 1 2 3 4 5 6 7 8 9 10; do
    if [ -S "$socket" ]; then return; fi
    sleep 1
  done
  return 1
}
trap 'redis SHUTDOWN NOSAVE >/dev/null 2>&1 || true' EXIT
start
test "$(redis-cli -s "$socket" --raw PING)" = 'NOAUTH Authentication required.'
redis EVAL 'redis.call("HSET",KEYS[1],"version", "saved"); redis.call("PEXPIRE",KEYS[1],60000); return 1' 1 fixture:cart >/dev/null
redis EVAL 'redis.call("INCR",KEYS[1]); redis.call("PEXPIRE",KEYS[1],60000); return 1' 1 fixture:auth-limit >/dev/null
redis SHUTDOWN NOSAVE
start
test "$(redis HGET fixture:cart version)" = saved
test "$(redis GET fixture:auth-limit)" = 1
test "$(redis-cli -s "$socket" --raw PING)" = 'NOAUTH Authentication required.'
printf 'Verified transactional AOF replay with the default user disabled.\n'
