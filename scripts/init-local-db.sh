#!/bin/bash
# Bootstrap a fresh, private development cluster from the repository root.
set -euo pipefail
cd "$(dirname "$0")/.."
umask 077
commerce_port=${FLASH_NATIVE_DB_PORT:-55432}
base="$PWD/.local-postgres"
if [[ -e "$base" || -e .env ]]; then
  echo "Setup requires a new .local-postgres directory and an unused .env path." >&2
  exit 1
fi
mkdir -m 700 "$base"
initdb -D "$base/data" --encoding=UTF8 --locale=C --auth-local=peer --auth-host=scram-sha-256 >/dev/null
cat >> "$base/data/postgresql.conf" <<CONFIG
listen_addresses = '127.0.0.1'
port = $commerce_port
unix_socket_directories = '$base'
logging_collector = off
CONFIG
pg_ctl -D "$base/data" -l "$base/server.log" -w start
export PGHOST="$base" PGPORT="$commerce_port" PGUSER="$(id -un)" PGDATABASE=postgres
createuser --login fc_migrator
for role in fc_migrator fc_auth fc_product fc_inventory fc_checkout; do
  if [[ "$role" != fc_migrator ]]; then
    createuser --login "$role"
  fi
  password="$(openssl rand -hex 32)"
  psql -Xq -v ON_ERROR_STOP=1 <<< "ALTER ROLE $role PASSWORD '$password';"
  case "$role" in
    fc_migrator) key=MIGRATION_DATABASE_URL ;;
    fc_auth) key=DATABASE_URL ;;
    *) key="$(echo "${role#fc_}" | tr '[:lower:]' '[:upper:]')_DATABASE_URL" ;;
  esac
  name="flash_${role#fc_}"
  [[ "$role" != fc_migrator ]] || name=postgres
  printf '%s=postgresql://%s:%s@127.0.0.1:%s/%s\n' "$key" "$role" "$password" "$commerce_port" "$name" >> "$base/urls"
done
mv "$base/urls" "$base/roles.env"
sed -n '/^DATABASE_URL=/p' "$base/roles.env" > .env
echo 'Dedicated database ready. Runtime credential saved in .env.'

node scripts/init-auth-key.js
node scripts/init-product-env.js
node scripts/init-checkout-env.js
node scripts/init-payment-token.js

bash scripts/prepare-commerce-db.sh
