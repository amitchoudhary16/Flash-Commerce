# Sourced by the disposable PostgreSQL and Redis recovery drills.
verify_retention() {
  directory=$1
  shift
  first=$(cat "$directory/.latest-snapshot")
  "$@"
  second=$(cat "$directory/.latest-snapshot")
  "$@"
  newest=$(cat "$directory/.latest-snapshot")
  test "$first" != "$second"
  test "$second" != "$newest"
  touch "$directory/unrelated.txt" "$directory/.partial-interrupted"
  case "$newest" in
    *.rdb) corrupt=redis-20991231T235959Z-broken.rdb ;;
    *) corrupt=20991231T235959Z-broken; mkdir "$directory/$corrupt" ;;
  esac
  case "$corrupt" in *.rdb) printf 'corrupt' > "$directory/$corrupt" ;;
    *) printf 'corrupt' > "$directory/$corrupt/backup_manifest" ;;
  esac
  "$@" prune
  test -e "$directory/$first"
  POSTGRES_BACKUP_KEEP=1 REDIS_BACKUP_KEEP=1 "$@" dry-run > "$directory/preview.log" 2>&1
  grep -q 'backup_would_prune' "$directory/preview.log"
  grep -q 'backup_integrity_failed' "$directory/preview.log"
  grep -q 'backup_incomplete_found' "$directory/preview.log"
  test -e "$directory/$first"
  test -e "$directory/$second"
  POSTGRES_BACKUP_KEEP=1 REDIS_BACKUP_KEEP=1 "$@" prune
  test ! -e "$directory/$first"
  test ! -e "$directory/$second"
  test -e "$directory/$newest"
  test -e "$directory/$corrupt"
  test -e "$directory/unrelated.txt"
  test -e "$directory/.partial-interrupted"
  POSTGRES_BACKUP_KEEP=1 REDIS_BACKUP_KEEP=1 "$@"
  test ! -e "$directory/$newest"
  newest=$(cat "$directory/.latest-snapshot")
  test -e "$directory/$newest"
  "$@" health
  saved=$(cat "$directory/.last-success")
  if BACKUP_WARN_PERCENT=1 BACKUP_STOP_PERCENT=1 "$@" > "$directory/capacity.log" 2>&1; then
    echo 'Backup unexpectedly ran above the configured capacity limit' >&2
    return 1
  fi
  grep -q 'backup_capacity_warning' "$directory/capacity.log"
  grep -q 'backup_failed' "$directory/capacity.log"
  test "$(cat "$directory/.last-success")" = "$saved"
  test -e "$directory/.last-failure"
  if "$@" health; then return 1; fi
  # A transfer can report success while leaving an invalid stage. The real
  # integrity checker must reject it before the success marker is updated.
  mkdir "$directory/test-bin"
  for tool in pg_basebackup redis-cli; do
    printf '#!/bin/sh\nexit 0\n' > "$directory/test-bin/$tool"
    chmod 700 "$directory/test-bin/$tool"
  done
  if PATH="$directory/test-bin:$PATH" "$@" > "$directory/integrity.log" 2>&1; then
    echo 'An invalid staged snapshot was accepted' >&2
    return 1
  fi
  test "$(cat "$directory/.last-success")" = "$saved"
  test "$(cat "$directory/.latest-snapshot")" = "$newest"
  test "$(find "$directory" -maxdepth 1 -name '.partial-*' | wc -l | tr -d ' ')" = 1
  echo 'Verified opt-in retention, dry run, newest valid snapshot, unrelated files, capacity failure and staged integrity rejection.'
}
