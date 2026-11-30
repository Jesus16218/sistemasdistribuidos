# Capa web (nginx + catálogo estático)

## Dos entornos

La capa web original de Compose se queda en `../distributedsystems-main/` con
su propio `nginx.conf`, `catalog.js` y `site1`-`site3`, sin cambios. Esta carpeta
es la **variante para la imagen de Kubernetes**: genera su configuración desde
plantillas al arrancar, añade `/healthz` y `/otlp/`, puede cargar
`ngx_otel_module` y sirve `telemetry.js` para el tracing del navegador.

`catalog.css` es una **copia** del original de Compose (la necesita el contexto
de construcción de la imagen); el original sigue en
`../distributedsystems-main/web/`. Si cambias los estilos, acuerdate de los dos.

## Imagen del contenedor

El Dockerfile parte de `nginx:1.27-alpine` con versión fijada, corre con el
usuario numérico `101`, instala solo `gettext` (para `envsubst`) y, si está
disponible, `nginx-module-otel`. Escribe la configuración generada en `/tmp`
para que `readOnlyRootFilesystem: true` funcione (monta un `emptyDir` en `/tmp`).
Sirve:

- `/` → `site1/index.html` (también `/site1/`, `/site2/` y `/site3/`)
- `/catalog.js`, `/catalog.css`, `/telemetry.js`
- `/healthz` → JSON de liveness
- `/api/` → `${API_UPSTREAM}` (por defecto `api:8080`)
- `/otlp/` → `${OTEL_COLLECTOR_HTTP}` (por defecto
  `otel-collector.observability.svc.cluster.local:4318`); así el navegador
  envía sus trazas con POST a `/otlp/v1/traces`

`docker-entrypoint.sh` renderiza `nginx.conf.template` y
`nginx-main.conf.template`. Intenta cargar `ngx_otel_module` y exportar OTLP a
`${OTEL_EXPORTER_OTLP_ENDPOINT}` (por defecto
`otel-collector.observability.svc.cluster.local:4317`; a nginx hay que quitarle
el prefijo `http://`). Si el módulo no está instalado o `nginx -t` falla,
elimina las directivas `otel_*` automáticamente y nginx sigue sirviendo el sitio
y haciendo de proxy. Es el plan B cuando `nginx-module-otel` no está disponible.
`OTEL_SERVICE_NAME` vale `store-web` por defecto.

Para construir y probar:

```sh
docker build -t store-web:dev .
docker run --rm -p 8080:80 -e API_UPSTREAM=api:8080 store-web:dev
```

Las imágenes siguen el mismo esquema de GHCR que la API:
`ghcr.io/jesus16218/sistemasdistribuidos/web:sha-<commit>` y `:semver`.

## Trazas desde el navegador

`telemetry.js` carga desde un CDN, usando ESM, `@opentelemetry/sdk-trace-web`,
`@opentelemetry/exporter-trace-otlp-http`, los recursos y las convenciones
semánticas. Parchea `fetch` para todas las peticiones de la página, crea spans
de cliente e inyecta `traceparent` (W3C), que nginx reenvía a la API. Si el CDN
o el collector no responden, el módulo escribe una advertencia y `catalog.js`
sigue dibujando la página normalmente.
