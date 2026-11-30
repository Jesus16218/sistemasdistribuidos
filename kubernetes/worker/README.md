# Worker de la tienda

Es el consumidor de RabbitMQ que escribe los reviews de forma asíncrona,
invalida la caché y la repuebla con un solo worker a la vez. Tiene el mismo
endurecimiento que la API: `node:22-alpine` fijado, `npm ci --omit=dev`, usuario
numérico no root `10001` y ninguna escritura bajo `/app`.

## Configuración

Obligatorias:

| Variable | Para qué sirve |
|----------|----------------|
| `RABBITMQ_URL` | URL de conexión AMQP (p. ej. `amqp://user:pass@rabbitmq:5672`) |
| `DB_HOST`, `DB_NAME`, `DB_USER`, `DB_PASSWORD` | MariaDB/Galera (para repoblar la caché) |
| `MONGO_HOSTS`, `MONGO_REPLICA_SET`, `MONGO_DB`, `MONGO_USER`, `MONGO_PASSWORD` | Réplica de MongoDB (reviews e idempotencia) |
| `REDIS_SENTINEL_HOSTS`, `REDIS_SENTINEL_NAME` | Redis Sentinel (caché y lock de refresco) |

Opcionales: `DB_PORT` (3306), `DB_CONNECTION_LIMIT` (5), `LOG_LEVEL` (info),
`MONGO_AUTH_SOURCE` (`admin`; usa `store_reviews` con el usuario del operador de
Kubernetes), `REDIS_PASSWORD` (sin definir en Compose; desde `store-app-secret`
en Kubernetes), `MONGO_REVIEWS_COLLECTION` (`product_reviews`),
`MONGO_PROCESSED_EVENTS_COLLECTION` (`processed_events`), `CACHE_KEY`
(`store:products:cheapest`), `CACHE_TTL_SECONDS` (60), `RABBITMQ_EXCHANGE`
(`store.events`), `WORKER_PREFETCH` (10), `WORKER_MAX_ATTEMPTS` (5),
`WORKER_BACKOFF_BASE_MS` (250), `WORKER_BACKOFF_MAX_MS` (30000),
`WORKER_CLAIM_TIMEOUT_MS` (60000, para recuperar claims abandonados),
`CACHE_REFRESH_LOCK_TTL_SECONDS` (30), `OTEL_SERVICE_NAME` (`store-worker`),
`OTEL_EXPORTER_OTLP_ENDPOINT` (sin definir = no exporta) y `OTEL_ENABLED` (false).

## Colas y topología

El exchange duradero `store.events` (tipo topic) reparte por routing key a estas
colas quorum, también duraderas:

| Cola | Qué hace |
|------|----------|
| `reviews.created` | Inserta el review en `product_reviews` con `createdAt` (upsert por `id` del evento, para ir seguro) |
| `catalog.changed` | Hace `DEL` de la clave de caché configurada en Redis |
| `catalog.refresh` | Toma un lock `SET NX EX` en Redis, consulta los diez productos más baratos en MariaDB y hace `SET` de la caché con su TTL; si otro worker tiene el lock, no hace nada |

Las colas de dead-letter son `reviews.dlq` (desde `reviews.created`) y
`catalog.dlq` (desde `catalog.changed` y `catalog.refresh`). El `prefetch` es 10.

## Reintentos y DLQ

- `x-idempotency-key` se guarda como `_id` en `processed_events`. Los duplicados
  se confirman sin volver a procesarlos. Si un handler falla, libera su claim
  para que pueda intentarse de nuevo.
- Cuando falla, el mensaje se republica en la misma cola al cabo de
  `base * 2^(attempt-1)` ms (con tope), incrementando `x-retry-count` y rellenando
  `x-retry-error`; el original se hace nack sin requeue.
- Después de 5 intentos, el mensaje (con todas sus cabeceras) va a la DLQ
  correspondiente y el original se confirma. Revisa las DLQ a mano y vuelve a
  publicar cuando hayas arreglado la causa.
- El worker lee `traceparent`/`tracestate` (W3C) de las cabeceras, así que sus
  spans continúan el trace que empezó la API.

## Construir y ejecutar

Aquí **no** se versiona el lock file. Genéralo cuando cambien las dependencias:

```sh
npm install --package-lock-only
docker build -t store-worker:dev .
```

Para ejecutarlo en local (necesita RabbitMQ, MariaDB, MongoDB y Redis
alcanzables):

```sh
RABBITMQ_URL='amqp://guest:guest@localhost:5672' \
DB_HOST=localhost DB_NAME=store DB_USER=store DB_PASSWORD=secret \
MONGO_HOSTS=localhost:27017 MONGO_REPLICA_SET=rs0 MONGO_DB=store \
MONGO_USER=root MONGO_PASSWORD=secret \
REDIS_SENTINEL_HOSTS=localhost:26379 REDIS_SENTINEL_NAME=mymaster \
node --import ./telemetry.js ./index.js
```

La imagen publicada es
`ghcr.io/jesus16218/sistemasdistribuidos/worker:sha-<commit>` y `:semver` (p. ej.
`:1.0.0`).
