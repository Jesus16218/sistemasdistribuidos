// 12-factor configuration for the queue consumer (no hardcoded hosts).

const env = process.env;

export const required = (name) => {
  const value = env[name];
  if (value === undefined || value === "") {
    throw new Error(`Missing required environment variable: ${name}`);
  }
  return value;
};

const numberFromEnv = (name, fallback) => {
  const raw = env[name];
  if (raw === undefined || raw === "") return fallback;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) {
    throw new Error(`Environment variable ${name} must be a number`);
  }
  return parsed;
};

const parseHostPorts = (value, defaultPort) =>
  value
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map((entry) => {
      const separator = entry.lastIndexOf(":");
      if (separator === -1) return { host: entry, port: defaultPort };
      return {
        host: entry.slice(0, separator),
        port: Number(entry.slice(separator + 1)) || defaultPort,
      };
    });

const levels = { debug: 10, info: 20, warn: 30, error: 40 };
const logLevel = (env.LOG_LEVEL || "info").toLowerCase();
const activeLevel = levels[logLevel] ?? levels.info;

export const logger = {
  debug: (...args) => {
    if (activeLevel <= levels.debug) console.debug(...args);
  },
  info: (...args) => {
    if (activeLevel <= levels.info) console.log(...args);
  },
  warn: (...args) => {
    if (activeLevel <= levels.warn) console.warn(...args);
  },
  error: (...args) => {
    if (activeLevel <= levels.error) console.error(...args);
  },
};

export const DEFAULT_OTLP_ENDPOINT = "http://otel-collector.observability.svc.cluster.local:4317";

export const QUEUE_NAMES = Object.freeze({
  REVIEWS_CREATED: "reviews.created",
  CATALOG_CHANGED: "catalog.changed",
  CATALOG_REFRESH: "catalog.refresh",
});

export const DLQ_NAMES = Object.freeze({
  REVIEWS: "reviews.dlq",
  CATALOG: "catalog.dlq",
});

const mongoDb = required("MONGO_DB");

export const config = Object.freeze({
  logLevel,
  db: Object.freeze({
    host: required("DB_HOST"),
    port: numberFromEnv("DB_PORT", 3306),
    name: required("DB_NAME"),
    user: required("DB_USER"),
    password: required("DB_PASSWORD"),
    connectionLimit: numberFromEnv("DB_CONNECTION_LIMIT", 5),
  }),
  mongo: Object.freeze({
    db: mongoDb,
    replicaSet: required("MONGO_REPLICA_SET"),
    user: required("MONGO_USER"),
    password: required("MONGO_PASSWORD"),
    // Compose root user lives in admin; the K8s operator user lives in the
    // application database (set MONGO_AUTH_SOURCE in the ConfigMap).
    authSource: env.MONGO_AUTH_SOURCE || "admin",
    hosts: required("MONGO_HOSTS"),
    reviewsCollection: env.MONGO_REVIEWS_COLLECTION || "product_reviews",
    processedEventsCollection: env.MONGO_PROCESSED_EVENTS_COLLECTION || "processed_events",
    uri: `mongodb://${required("MONGO_HOSTS")}/${encodeURIComponent(mongoDb)}?replicaSet=${encodeURIComponent(required("MONGO_REPLICA_SET"))}`,
  }),
  redis: Object.freeze({
    sentinelName: required("REDIS_SENTINEL_NAME"),
    sentinelHosts: parseHostPorts(required("REDIS_SENTINEL_HOSTS"), 26379),
    // Optional: unset in Compose (no auth), required by the Kubernetes chart.
    password: env.REDIS_PASSWORD || "",
    cacheKey: env.CACHE_KEY || "store:products:cheapest",
    cacheTtlSeconds: numberFromEnv("CACHE_TTL_SECONDS", 60),
  }),
  rabbitmq: Object.freeze({
    url: required("RABBITMQ_URL"),
    exchange: env.RABBITMQ_EXCHANGE || "store.events",
  }),
  worker: Object.freeze({
    prefetch: numberFromEnv("WORKER_PREFETCH", 10),
    maxAttempts: numberFromEnv("WORKER_MAX_ATTEMPTS", 5),
    baseBackoffMs: numberFromEnv("WORKER_BACKOFF_BASE_MS", 250),
    maxBackoffMs: numberFromEnv("WORKER_BACKOFF_MAX_MS", 30_000),
    claimTimeoutMs: numberFromEnv("WORKER_CLAIM_TIMEOUT_MS", 60_000),
    refreshLockTtlSeconds: numberFromEnv("CACHE_REFRESH_LOCK_TTL_SECONDS", 30),
  }),
  telemetry: Object.freeze({
    serviceName: env.OTEL_SERVICE_NAME || "store-worker",
    exporterEndpoint: env.OTEL_EXPORTER_OTLP_ENDPOINT || "",
    enabled: (env.OTEL_ENABLED || "").toLowerCase() === "true",
  }),
});
