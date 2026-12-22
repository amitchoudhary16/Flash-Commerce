#!/bin/bash
# Dedicated local Inventory PostgreSQL cluster. Never connect to the commerce database.
set -euo pipefail
cd "$(dirname "$0")/.."
umask 077
base="$PWD/.local-inventory"
mkdir -p "$base"
export PGHOST="$base" PGPORT=55433 PGUSER="$(id -un)" PGDATABASE=postgres
if [[ ! -f "$base/data/PG_VERSION" ]]; then
  initdb -D "$base/data" --encoding=UTF8 --locale=C --auth-local=peer --auth-host=scram-sha-256 >/dev/null
  cat >> "$base/data/postgresql.conf" <<CONFIG
listen_addresses = '127.0.0.1'
port = 55433
unix_socket_directories = '$base'
CONFIG
fi
if ! pg_ctl -D "$base/data" status >/dev/null; then
  pg_ctl -D "$base/data" -l "$base/server.log" -w start
fi

for db in flash_inventory flash_inventory_test; do
  owner="${db}_owner"
  runtime="${db}_runtime"
  for role in "$owner" "$runtime"; do
    if [[ ! -f "$base/$role.secret" ]]; then openssl rand -hex 32 > "$base/$role.secret"; fi
    if [[ -z "$(psql -XAtc "SELECT 1 FROM pg_roles WHERE rolname='$role'")" ]]; then
      createuser --login "$role"
      psql -Xq -v ON_ERROR_STOP=1 <<< "ALTER ROLE $role PASSWORD '$(cat "$base/$role.secret")';"
    fi
  done
  if [[ -z "$(psql -XAtc "SELECT 1 FROM pg_database WHERE datname='$db'")" ]]; then
    createdb --owner="$owner" "$db"
  fi
  psql -Xq -d "$db" -v ON_ERROR_STOP=1 <<SQL
REVOKE ALL ON DATABASE $db FROM PUBLIC;
GRANT CONNECT ON DATABASE $db TO $runtime;
SQL
  migration="postgresql://$owner:$(cat "$base/$owner.secret")@127.0.0.1:55433/$db"
  INVENTORY_MIGRATION_URL="$migration" node_modules/.bin/prisma migrate deploy --config backend/inventory/prisma.config.js
  psql -Xq -d "$db" -v ON_ERROR_STOP=1 <<SQL
GRANT SELECT, INSERT, UPDATE ON "Stock","Reservation",outbox_events,processed_events TO $runtime;
GRANT SELECT, INSERT ON "ReservationLine" TO $runtime;
SQL
  file=.env.inventory
  if [[ "$db" == flash_inventory_test ]]; then file=.env.inventory.test; fi
  if [[ ! -e "$file" ]]; then
    {
      echo "INVENTORY_DATABASE_URL=postgresql://$runtime:$(cat "$base/$runtime.secret")@127.0.0.1:55433/$db"
      echo "INVENTORY_SERVICE_TOKEN=$(openssl rand -hex 32)"
    } > "$file"
  fi
  if [[ "$db" == flash_inventory && ! -e .env.inventory.migrate ]]; then
    echo "INVENTORY_MIGRATION_URL=$migration" > .env.inventory.migrate
  fi
done
npm run inventory:generate
