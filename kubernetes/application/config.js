// Central 12-factor configuration for the API and the init job.
// All service locations and credentials come from the environment; there are
// no hardcoded hostnames here. Compose keeps working with its existing names.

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

const mongoHosts = required("MONGO_HOSTS");
const mongoDb = required("MONGO_DB");
const mongoReplicaSet = required("MONGO_REPLICA_SET");
const mongoUri = `mongodb://${mongoHosts}/${encodeURIComponent(mongoDb)}?replicaSet=${encodeURIComponent(mongoReplicaSet)}`;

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

export const config = Object.freeze({
  port: numberFromEnv("PORT", 8080),
  logLevel,
  nodeName: env.APPLICATION_NODE || "app-node-unknown",
  db: Object.freeze({
    host: required("DB_HOST"),
    port: numberFromEnv("DB_PORT", 3306),
    name: required("DB_NAME"),
    user: required("DB_USER"),
    password: required("DB_PASSWORD"),
    connectionLimit: numberFromEnv("DB_CONNECTION_LIMIT", 10),
  }),
  mongo: Object.freeze({
    hosts: mongoHosts,
    db: mongoDb,
    replicaSet: mongoReplicaSet,
    user: required("MONGO_USER"),
    password: required("MONGO_PASSWORD"),
    // Compose root user lives in admin; the K8s operator user lives in the
    // application database (set MONGO_AUTH_SOURCE in the ConfigMap).
    authSource: env.MONGO_AUTH_SOURCE || "admin",
    reviewsCollection: env.MONGO_REVIEWS_COLLECTION || "product_reviews",
    uri: mongoUri,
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
    // Optional: when unset, all publishing is a no-op and Compose behaves as before.
    url: env.RABBITMQ_URL || "",
    exchange: env.RABBITMQ_EXCHANGE || "store.events",
  }),
  telemetry: Object.freeze({
    serviceName: env.OTEL_SERVICE_NAME || "store-api",
    // Empty means "do not export"; Kubernetes sets this explicitly (or OTEL_ENABLED=true).
    exporterEndpoint: env.OTEL_EXPORTER_OTLP_ENDPOINT || "",
    enabled: (env.OTEL_ENABLED || "").toLowerCase() === "true",
  }),
});
