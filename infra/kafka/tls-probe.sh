#!/bin/sh
set -eu
umask 077
config=$(mktemp)
trap 'rm -f "$config"' EXIT
sed 's/^security.protocol=.*/security.protocol=SASL_SSL/' /run/private/client.properties > "$config"
cat >> "$config" <<'PROPERTIES'

ssl.truststore.type=PEM
ssl.truststore.location=/run/kafka-ca/ca.pem
request.timeout.ms=5000
default.api.timeout.ms=8000
PROPERTIES
/opt/kafka/bin/kafka-topics.sh --bootstrap-server "$1:9092" --command-config "$config" --list >/dev/null
