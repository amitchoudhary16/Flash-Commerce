#!/bin/sh
set -eu
umask 077
snapshot=$1
target=$2
redis-check-rdb "$snapshot" >/dev/null
mkdir "$target"
cp "$snapshot" "$target/dump.rdb"
redis-check-rdb "$target/dump.rdb" >/dev/null
