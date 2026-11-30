# syntax=docker/dockerfile:1
ARG NGINX_IMAGE=nginx:1.27-alpine
FROM ${NGINX_IMAGE}

# gettext provides envsubst for the template entrypoint. The nginx.org OTel
# dynamic module is best-effort: when it cannot be installed the entrypoint
# renders a config without ngx_otel_module directives and nginx works normally.
ARG NGINX_OTEL_PACKAGE=nginx-module-otel
RUN set -eux; \
    apk add --no-cache gettext; \
    if [ -n "${NGINX_OTEL_PACKAGE}" ]; then \
      ( . /etc/os-release; \
        wget -q -O /etc/apk/keys/nginx_signing.rsa.pub https://nginx.org/keys/nginx_signing.rsa.pub; \
        echo "https://nginx.org/packages/alpine/v${VERSION_ID%.*}/main" >> /etc/apk/repositories; \
        apk add --no-cache "${NGINX_OTEL_PACKAGE}" ) \
      || echo "ngx_otel_module unavailable; nginx tracing disabled"; \
    fi

COPY nginx.conf.template /etc/nginx/templates/default.conf.template
COPY nginx-main.conf.template /etc/nginx/templates/nginx.conf.template
COPY docker-entrypoint.sh /docker-entrypoint.sh
RUN chmod +x /docker-entrypoint.sh && chmod 1777 /tmp

COPY catalog.js catalog.css telemetry.js /usr/share/nginx/
COPY site1 /usr/share/nginx/html/site1/
COPY site2 /usr/share/nginx/html/site2/
COPY site3 /usr/share/nginx/html/site3/
COPY site1/index.html /usr/share/nginx/html/index.html

ENV API_UPSTREAM=api:8080 \
    OTEL_COLLECTOR_HTTP=otel-collector.observability.svc.cluster.local:4318 \
    OTEL_EXPORTER_OTLP_ENDPOINT=otel-collector.observability.svc.cluster.local:4317 \
    OTEL_SERVICE_NAME=store-web

USER 101:101
EXPOSE 80

HEALTHCHECK --interval=10s --timeout=3s --retries=3 --start-period=10s \
  CMD wget -q -O - http://127.0.0.1/healthz >/dev/null || exit 1

ENTRYPOINT ["/docker-entrypoint.sh"]
