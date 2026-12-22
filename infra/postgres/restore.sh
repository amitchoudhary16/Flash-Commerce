#!/bin/sh
# Offline restore ONLY into a fresh directory; never replace a running database.
set -eu
umask 077
source=${1:?Usage: restore.sh SNAPSHOT EMPTY_DESTINATION}
target=${2:?Usage: restore.sh SNAPSHOT EMPTY_DESTINATION}
if [ -e "$target" ]; then echo 'Restore destination already exists; refusing to overwrite.' >&2; exit 1; fi
pg_verifybackup "$source"
mkdir -p "$(dirname "$target")"
mkdir "$target"
cp -R "$source/." "$target/"
chmod 700 "$target"
pg_verifybackup "$target"
# Backups deliberately contain no standby configuration. Refuse foreign snapshots.
if [ -f "$target/standby.signal" ] || [ -f "$target/recovery.signal" ]; then
  echo 'Unexpected standby/recovery configuration; inspect this snapshot offline.' >&2; exit 1
fi
echo '{"event":"database_restore_prepared","next":"start isolated postgres and verify application records"}'
