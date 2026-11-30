# API del catálogo

Esta es la API HTTP en Node.js (ESM) de la arquitectura de tres capas. Toda la
configuración sale de variables de entorno (`config.js`): no hay nombres de
servidores escritos a mano en el código.

## Configuración

Estas variables son obligatorias (Compose ya las aporta):

| Variable | Para qué sirve |
|----------|----------------|
| `DB_HOST`, `DB_NAME`, `DB_USER`, `DB_PASSWORD` | MariaDB/Galera a través del proxy |
| `MONGO_HOSTS`, `MONGO_REPLICA_SET`, `MONGO_DB`, `MONGO_USER`, `MONGO_PASSWORD` | Réplica de MongoDB |
| `REDIS_SENTINEL_HOSTS`, `REDIS_SENTINEL_NAME` | Redis Sentinel |

Estas son opcionales:

| Variable | Valor por defecto |
|----------|-------------------|
| `PORT` | `8080` |
| `LOG_LEVEL` | `info` |
| `DB_PORT` / `DB_CONNECTION_LIMIT` | `3306` / `10` |
| `APPLICATION_NODE` | `app-node-unknown` (Compose pone `app1`..`app3`) |
| `MONGO_AUTH_SOURCE` | `admin` (usuario root de Compose); usa `store_reviews` con el usuario del operador de Kubernetes |
| `REDIS_PASSWORD` | sin definir (Compose no tiene autenticación); en Kubernetes se rellena desde `store-app-secret` |
| `MONGO_REVIEWS_COLLECTION` | `product_reviews` |
| `CACHE_KEY` | `store:products:cheapest` |
| `CACHE_TTL_SECONDS` | `60` |
| `RABBITMQ_URL` | sin definir: publicar no hace nada (comportamiento de Compose) |
| `RABBITMQ_EXCHANGE` | `store.events` (exchange topic duradero) |
| `OTEL_SERVICE_NAME` | `store-api` |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | sin definir: no hay exportador (seguro en Compose); en Kubernetes, p. ej. `http://otel-collector.observability.svc.cluster.local:4317` |
| `OTEL_ENABLED` | `false`; si lo pones en `true` y no hay endpoint, usa la URL del collector de Kubernetes de arriba |

## Endpoints de salud

- `GET /healthz` — liveness; no comprueba dependencias.
- `GET /readyz` — readiness; comprueba MariaDB, MongoDB y Redis y devuelve `503` si algo no está listo.
- `GET /health` — la comprobación profunda original, mantenida por compatibilidad con Compose.

## Cómo se comporta con la cola

La API funciona en dos modos según tenga o no RabbitMQ:

- `POST /products/:sku/reviews` sigue validando el cuerpo y comprobando que el
  producto exista. Si `RABBITMQ_URL` está definida, publica un mensaje duradero
  `reviews.created` y responde `202 {"id": "...", "status": "queued"}`. Si la
  petición trae la cabecera `x-idempotency-key`, la reutiliza; si no, genera un
  UUID. Sin RabbitMQ, inserta directamente en MongoDB y responde `201`, como antes.
- `POST /cache/clear` borra la clave local de Redis y, si RabbitMQ está
  configurada, publica también `catalog.changed`.
- `GET /products/cheapest` mantiene la lectura de la BD y el `SET` en Redis para
  que Compose siga funcionando igual, y publica `catalog.refresh` solo en un
  cache miss cuando RabbitMQ está configurada. El worker usa un lock en Redis
  para que solo un consumidor repueble la caché.
- Los mensajes llevan las cabeceras `x-idempotency-key` y
  `traceparent`/`tracestate` (W3C) tomadas de la petición entrante. Para publicar
  se usan confirm channels, entrega persistente y hasta 3 intentos con backoff
  exponencial.

## OpenTelemetry

La imagen precarga `telemetry.js` (`node --import ./telemetry.js ./index.js`), lo
que activa la instrumentación automática de HTTP, Redis, MySQL, MongoDB y AMQP.
Si no hay endpoint OTLP, no se registra ningún exportador: un collector
inaccesible nunca impide que la API arranque.

## Construir y ejecutar

`package-lock.json` está incluido en este workspace de Kubernetes. Si cambias
dependencias, regenera el archivo:

```sh
npm install --package-lock-only
```

Después (el `.env` de Compose está en el repositorio hermano):

```sh
docker build -t store-api:dev .
docker run --env-file ../distributedsystems-main/.env -p 8080:8080 store-api:dev
```

El Dockerfile usa `npm ci --omit=dev`, un usuario numérico no root (`10001`), no
lleva herramientas de compilación en la etapa final y usa `/healthz` como
healthcheck. No escribe nada bajo `/app`, así que funciona con
`readOnlyRootFilesystem: true` siempre que `/tmp` sea escribible.

## Imágenes y tags

Las imágenes se publican en GHCR como:

- `ghcr.io/jesus16218/sistemasdistribuidos/api:sha-<commit>`
- `ghcr.io/jesus16218/sistemasdistribuidos/api:<semver>` (y `latest`)

`web` y `worker` siguen el mismo esquema. CI construye una sola vez y sube ambos
tags; GitOps promociona el tag inmutable `sha-` entre entornos.
