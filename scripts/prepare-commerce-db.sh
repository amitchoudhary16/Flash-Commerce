#!/bin/bash
# Run with native application processes stopped. The legacy database stays intact.
set -euo pipefail
cd "$(dirname "$0")/.."
umask 077
commerce_port=${FLASH_NATIVE_DB_PORT:-55432}
export PGHOST="$PWD/.local-postgres" PGPORT="$commerce_port" PGUSER="$(id -un)" PGDATABASE=postgres
legacy=$(psql -XAtc "SELECT 1 FROM pg_database WHERE datname='flash_commerce'")
for suffix in "" _test; do
  source=flash_commerce
  [[ -z "$suffix" ]] || source=flash_commerce_auth_test
  for owner in auth product checkout; do
    db="flash_$owner$suffix"
    if [[ $(psql -XAtc "SELECT 1 FROM pg_database WHERE datname='$db'") != 1 ]]; then
      createdb --owner=fc_migrator "$db"
    fi
    psql -Xq -v ON_ERROR_STOP=1 -c "REVOKE CONNECT ON DATABASE $db FROM PUBLIC; GRANT CONNECT ON DATABASE $db TO fc_$owner"
    if [[ "$legacy" == 1 && $(psql -XAtc "SELECT 1 FROM pg_database WHERE datname='$source'") == 1 &&
          $(psql -XAt -d "$db" -c "SELECT to_regnamespace('$owner') IS NULL") == t ]]; then
      # Upgrade the source additively before copying its schema, data and ACLs.
      LEGACY_SOURCE="$source" node --env-file=.local-postgres/roles.env scripts/native-baseline.mjs deploy "$owner"
      dump=$(mktemp "${TMPDIR:-/tmp}/flash-native-migration.XXXXXX")
      trap 'rm -f "$dump"' EXIT
      pg_dump -Fp -n "$owner" -f "$dump" "$source"
      psql -Xq --single-transaction -v ON_ERROR_STOP=1 -d "$db" -f "$dump" \
        -c "CREATE TABLE public.flash_native_import (completed boolean); REVOKE ALL ON public.flash_native_import FROM PUBLIC"
      rm -f "$dump"
      trap - EXIT
    fi
    if [[ $(psql -XAt -d "$db" -c "SELECT to_regclass('public.flash_native_import') IS NOT NULL") == t ]]; then
      if [[ $(psql -XAt -d "$db" -c "SELECT to_regclass('$owner._prisma_migrations') IS NULL") == t ]]; then
        LEGACY_SOURCE="$db" node --env-file=.local-postgres/roles.env scripts/native-baseline.mjs resolve "$owner"
      fi
      psql -Xq -v ON_ERROR_STOP=1 -d "$db" -c 'DROP TABLE public.flash_native_import'
    fi
  done
done
NATIVE_COMMERCE_ONLY=1 node --env-file=.local-postgres/roles.env infra/migrate.mjs
NATIVE_COMMERCE_ONLY=1 MIGRATE_TEST_DATABASES=1 node --env-file=.local-postgres/roles.env infra/migrate.mjs

# Update only the native database endpoints after the migrations succeed.
node --input-type=module <<'JS'
import fs from 'node:fs';
for (const path of ['.local-postgres/roles.env', '.env', '.env.product', '.env.checkout']) {
  if (!fs.existsSync(path)) continue;
  let contents = fs.readFileSync(path, 'utf8');
  for (const [key, name] of Object.entries({
    DATABASE_URL: 'auth', PRODUCT_DATABASE_URL: 'product', CHECKOUT_DATABASE_URL: 'checkout'
  })) {
    contents = contents.replace(new RegExp('^(' + key + '=.*)/flash_commerce$', 'm'), '$1/flash_' + name);
  }
  fs.writeFileSync(path + '.migration-new', contents, { mode: 0o600 });
  fs.renameSync(path + '.migration-new', path);
}
JS
