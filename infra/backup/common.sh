# Shared storage management for the PostgreSQL and Redis snapshot workers.
configure_storage() {
  for number in "$keep" "$warn" "$stop"; do
    case "$number" in ''|*[!0-9]*|0[0-9]*|?????????*) echo 'Invalid backup storage setting' >&2; return 1;; esac
  done
  if [ "$warn" -lt 1 ] || [ "$stop" -gt 100 ] || [ "$warn" -gt "$stop" ]; then
    echo 'Expected 1 <= warning percent <= stop percent <= 100' >&2
    return 1
  fi
}

capacity() {
  usage=$(LC_ALL=C df -P "$root" | awk 'END { sub(/%$/, "", $5); print $5 }')
  case "$usage" in ''|*[!0-9]*) echo '{"event":"backup_capacity_unknown"}' >&2; return 1;; esac
  if [ "$usage" -ge "$warn" ]; then
    printf '{"event":"backup_capacity_warning","kind":"%s","usedPercent":%s,"warnPercent":%s,"stopPercent":%s}\n' \
      "$kind" "$usage" "$warn" "$stop" >&2
  fi
  [ "$usage" -lt "$stop" ]
}

backup_health() {
  capacity || return 1
  [ ! -e "$root/.last-failure" ] || return 1
  IFS= read -r stamp < "$root/.last-success" || return 1
  case "$stamp" in ''|*[!0-9]*|?????????????*) return 1;; esac
  now=$(date +%s)
  [ "$stamp" -le "$now" ] && [ "$((now - stamp))" -lt "$((interval * 2))" ]
}

# Serialize publication and cleanup. A stale lock after SIGKILL requires operator review.
with_storage_lock() (
  stage=
  if ! mkdir "$root/.backup-lock"; then
    echo '{"event":"backup_lock_unavailable"}' >&2
    return 1
  fi
  trap 'if [ -n "$stage" ]; then rm -rf "$stage"; fi; rm -f "$root/.backup-lock/latest" "$root/.backup-lock/success"; rmdir "$root/.backup-lock"' EXIT
  trap 'exit 1' HUP INT TERM
  "$@"
)

snapshot_name() {
  case "$1" in *[!0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ.-]*) return 1;; esac
  case "$kind" in
    postgres) pattern='^[0-9]{8}T[0-9]{6}Z-[A-Za-z0-9]{6}$' ;;
    redis) pattern='^redis-[0-9]{8}T[0-9]{6}Z-[A-Za-z0-9]{6}\.rdb$' ;;
  esac
  printf '%s\n' "$1" | LC_ALL=C grep -Eq "$pattern"
}

list_snapshots() {
  # Sort by UTC timestamp and prefer the latest publication for a timestamp tie.
  for path in "$root"/*; do
    name=${path##*/}
    if snapshot_name "$name" && snapshot_type "$path"; then
      timestamp=${name#redis-}
      timestamp=${timestamp%%-*}
      priority=0
      if [ "$name" = "$latest" ]; then priority=1; fi
      printf '%s %s %s\n' "$timestamp" "$priority" "$name"
    fi
  done | LC_ALL=C sort -r | cut -d ' ' -f 3
}

prune_snapshots() {
  [ "$keep" -gt 0 ] || return 0
  latest=
  if [ -f "$root/.latest-snapshot" ]; then
    IFS= read -r latest < "$root/.latest-snapshot" || return 1
    snapshot_name "$latest" && snapshot_type "$root/$latest" || latest=
  fi
  list_snapshots | (
    retained=0
    while IFS= read -r name; do
      path="$root/$name"
      if ! verify_snapshot "$path" >/dev/null 2>&1; then
        printf '{"event":"backup_integrity_failed","kind":"%s","snapshot":"%s"}\n' "$kind" "$name" >&2
        continue
      fi
      retained=$((retained + 1))
      if [ "$retained" -gt "$keep" ]; then
        if [ "$1" = dry-run ]; then
          printf '{"event":"backup_would_prune","kind":"%s","snapshot":"%s"}\n' "$kind" "$name"
        else
          rm -r "$path" || return 1
          printf '{"event":"backup_pruned","kind":"%s","snapshot":"%s"}\n' "$kind" "$name"
        fi
      fi
    done
  )
}

warn_partials() {
  for path in "$root"/.partial-*; do
    if [ -e "$path" ] || [ -L "$path" ]; then
      printf '{"event":"backup_incomplete_found","kind":"%s"}\n' "$kind" >&2
      return
    fi
  done
}

publish_snapshot() {
  name=$1
  # Same filesystem, under the storage lock, with an explicit collision check.
  [ ! -e "$root/$name" ] && [ ! -L "$root/$name" ] || return 1
  mv "$stage" "$root/$name" || return 1
  stage=
  printf '%s\n' "$name" > "$root/.backup-lock/latest" &&
    mv "$root/.backup-lock/latest" "$root/.latest-snapshot" &&
    date +%s > "$root/.backup-lock/success" &&
    mv "$root/.backup-lock/success" "$root/.last-success"
}

run_backup() {
  warn_partials
  if capacity && create_snapshot && prune_snapshots apply && rm -f "$root/.last-failure"; then
    return 0
  fi
  date +%s > "$root/.last-failure"
  printf '{"event":"backup_failed","kind":"%s"}\n' "$kind" >&2
  return 1
}

storage_main() {
  configure_storage
  case "$interval" in ''|*[!0-9]*|0[0-9]*|?????????*) echo 'Invalid backup interval' >&2; return 1;; esac
  [ "$interval" -ge 60 ] || return 1
  case "${1:-once}" in
    health) backup_health ;;
    capacity) capacity ;;
    prune|dry-run)
      [ -d "$root" ] || return 1
      warn_partials
      with_storage_lock prune_snapshots "$1"
      ;;
    once|loop)
      mkdir -p "$root"
      if [ "${1:-once}" = once ]; then with_storage_lock run_backup; return; fi
      trap 'exit 0' TERM INT
      while :; do
        with_storage_lock run_backup || true
        sleep "$interval" & wait $! || true
      done ;;
    *) echo 'Expected once, loop, health, capacity, prune, or dry-run' >&2; return 2 ;;
  esac
}
