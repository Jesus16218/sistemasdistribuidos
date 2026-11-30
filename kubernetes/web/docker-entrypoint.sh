#!/bin/sh
# Render nginx config from the templates. The OTel module is optional: if the
# package is unavailable or rejects the config, nginx still serves static files
# and proxies /api/ and /otlp/.
set -eu

: "${API_UPSTREAM:=api:8080}"
# '-' (no ':-') respeta el valor vacío del perfil ultra-lite: ':-' sustituye
# también cuando la variable existe pero está vacía.
: "${OTEL_COLLECTOR_HTTP-otel-collector.observability.svc.cluster.local:4318}"
: "${OTEL_EXPORTER_OTLP_ENDPOINT-otel-collector.observability.svc.cluster.local:4317}"

# ngx_otel_module expects host:port rather than a full URL.
OTLP_HOSTPORT=$(printf '%s' "$OTEL_EXPORTER_OTLP_ENDPOINT" | sed -E 's#^https?://##; s#/$##')

MODULE_AVAILABLE=no
if [ -f /usr/lib/nginx/modules/ngx_otel_module.so ]; then
  MODULE_AVAILABLE=yes
fi

render_main() {
  if [ "$1" = yes ]; then
    sed -e 's|__OTEL_LOAD__|load_module modules/ngx_otel_module.so;|' \
        -e "s|__OTEL_EXPORTER__|otel_exporter { endpoint ${OTLP_HOSTPORT}; }|" \
        /etc/nginx/templates/nginx.conf.template > /tmp/nginx.conf
  else
    sed -e 's|__OTEL_LOAD__||' -e 's|__OTEL_EXPORTER__||' \
        /etc/nginx/templates/nginx.conf.template > /tmp/nginx.conf
  fi
}

render_server() {
  # Only these two variables are substituted: nginx variables such as $host
  # must survive envsubst.
  envsubst '${API_UPSTREAM} ${OTEL_COLLECTOR_HTTP}' \
    < /etc/nginx/templates/default.conf.template > /tmp/default.conf
  if [ "$1" != yes ]; then
    sed -i '/^[[:space:]]*otel_/d' /tmp/default.conf
  fi
  if [ -z "$OTEL_COLLECTOR_HTTP" ]; then
    # Sin collector no tiene sentido el location /otlp/; nginx exige que el
    # upstream resuelva aunque la petición nunca se use.
    sed -i '/location \/otlp\//,/^[[:space:]]*}/d' /tmp/default.conf
  fi
}

render_main "$MODULE_AVAILABLE"
render_server "$MODULE_AVAILABLE"

if ! nginx -t -c /tmp/nginx.conf -p /tmp -q 2>/tmp/nginx-test.log; then
  cat /tmp/nginx-test.log >&2
  echo "nginx config with ngx_otel_module failed; continuing without nginx tracing" >&2
  MODULE_AVAILABLE=no
  render_main no
  render_server no
  nginx -t -c /tmp/nginx.conf -p /tmp -q
fi

exec nginx -c /tmp/nginx.conf -p /tmp -g 'daemon off;'
