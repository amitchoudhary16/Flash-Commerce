#!/bin/sh
set -eu
private=${PRIVATE_DIR:-/run/private}
role() {
  psql -X -v ON_ERROR_STOP=1 --username postgres --dbname postgres <<SQL
CREATE ROLE fc_$1 LOGIN $2 PASSWORD '$(cat "$private/$3")';
SQL
}
role migrator '' migration
role replica REPLICATION replication
for name in auth product checkout inventory; do
  role "$name" '' "$name"
  createdb --username postgres --owner fc_migrator "flash_$name"
  psql -X -v ON_ERROR_STOP=1 --username postgres --dbname postgres <<SQL
REVOKE CONNECT ON DATABASE flash_$name FROM PUBLIC;
GRANT CONNECT ON DATABASE flash_$name TO fc_$name;
SQL
done
printf '\nhost replication fc_replica all scram-sha-256\n' >> "$PGDATA/pg_hba.conf"
