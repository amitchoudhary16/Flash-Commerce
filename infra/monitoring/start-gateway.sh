#!/bin/sh
set -eu
# Keep the same routing and security configuration, including the HTTPS overlay.
awk '
  /log_format gateway_json/ { sub(/"method":/, "\"traceId\":\"$otel_trace_id\",\"method\":") }
  { print }
  /location ~ \^\/\(api\/\|webhooks\/\)/ {
    print "        otel_trace on;"
    print "        otel_trace_context inject;"
    print "        otel_span_name gateway;"
  }
' /etc/nginx/conf.d/default.conf > /tmp/gateway-otel.conf
exec nginx -g 'daemon off;'
