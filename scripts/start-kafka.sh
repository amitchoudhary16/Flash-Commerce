#!/bin/sh
set -eu
cd "$(dirname "$0")/.."
umask 077
config=config/kafka-local.properties
if [ ! -f .local-kafka/data/meta.properties ]; then
  kafka-storage format --standalone -t "$(kafka-storage random-uuid)" -c "$config"
fi
exec kafka-server-start "$config"
