#!/bin/sh
set -eu
cd "$(dirname "$0")/.."
umask 077
dir="$PWD/.local-redis"
mkdir -p "$dir"
if redis-cli -s "$dir/cart.sock" ping 2>/dev/null | grep -qx PONG; then exit 0; fi
redis-server --port 0 --unixsocket "$dir/cart.sock" --unixsocketperm 700 \
  --dir "$dir" --appendonly yes --appendfsync everysec --daemonize yes \
  --logfile "$dir/redis.log" --pidfile "$dir/redis.pid"
