import { createServer } from "node:http";
import { MongoClient } from "mongodb";
import mysql from "mysql2/promise";
import { createClient, createSentinel } from "redis";
import { config, logger } from "./config.js";
import { closeQueue, isQueueEnabled, publishEvent, resolveIdempotencyKey, ROUTING_KEYS } from "./queue.js";

const pool = mysql.createPool({
  host: config.db.host,
  port: config.db.port,
  database: config.db.name,
  user: config.db.user,
  password: config.db.password,
  waitForConnections: true,
  connectionLimit: config.db.connectionLimit,
});

// MONGO_HOSTS is a comma-separated list. The driver follows the replica set
// primary automatically after a failover.
const mongo = new MongoClient(config.mongo.uri, {
  auth: {
    username: config.mongo.user,
    password: config.mongo.password,
  },
  authSource: config.mongo.authSource,
});

// Redis is a disposable cache, so we need Sentinel failover but no persistence.
// Credentials for the discovered master/replicas go in nodeClientOptions; the
// Compose deployment is unauthenticated, so the option is only set when present.
const redis = createSentinel({
  name: config.redis.sentinelName,
  sentinelRootNodes: config.redis.sentinelHosts,
  ...(config.redis.password ? { nodeClientOptions: { password: config.redis.password } } : {}),
});
redis.on("error", (error) => logger.error("Redis client error:", error));

class HttpError extends Error {
  constructor(statusCode, message, trace) {
    super(message);
    this.statusCode = statusCode;
    this.trace = trace;
  }
}

const readJsonBody = async (request) => {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > 16_384) {
      throw new HttpError(413, "Request body is too large");
    }
    chunks.push(chunk);
  }

  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new HttpError(400, "Request body must be valid JSON");
  }
};

// Kept for Compose compatibility; browser tracing now uses OpenTelemetry.
const sendJson = (response, statusCode, payload, trace = []) => {
  response.writeHead(statusCode, {
    "content-type": "application/json; charset=utf-8",
    "x-request-trace": trace.join(" -> "),
  });
  response.end(JSON.stringify(payload));
};

const checkDependencies = async () => {
  await Promise.all([pool.query("SELECT 1"), mongo.db().command({ ping: 1 }), redis.ping()]);
};

const start = async () => {
  await Promise.all([mongo.connect(), redis.connect()]);
  const reviews = mongo.db(config.mongo.db).collection(config.mongo.reviewsCollection);
  const productsCacheKey = config.redis.cacheKey;
  const server = createServer((request, response) => {
    const trace = [
      request.headers["x-presentation-lb"] || "presentation-lb-unknown",
      request.headers["x-web-node"] || "web-node-unknown",
      request.headers["x-application-lb"] || "application-lb-unknown",
      config.nodeName,
    ];
    void (async () => {
      const pathname = new URL(request.url, "http://localhost").pathname;

      // Liveness: no dependency checks; only answer when the process is alive.
      if (request.method === "GET" && pathname === "/healthz") {
        sendJson(response, 200, { status: "ok" });
        return;
      }

      // Readiness: report not-ready (503) when any backing service is down.
      if (request.method === "GET" && pathname === "/readyz") {
        try {
          await checkDependencies();
          sendJson(response, 200, { status: "ready" });
        } catch (error) {
          logger.warn("Readiness check failed:", error);
          sendJson(response, 503, { status: "not_ready", error: "Dependency check failed" });
        }
        return;
      }

      // Original Compose health endpoint (deep check) remains available.
      if (request.method === "GET" && pathname === "/health") {
        await checkDependencies();
        sendJson(response, 200, { status: "ok" }, [...trace, "galera-proxy", "mongo-rs0", "redis-sentinel"]);
        return;
      }

      if (request.method === "GET" && pathname === "/") {
        sendJson(response, 200, {
          service: "store-catalog-api",
          products: "/products/cheapest",
          reviews: "/products/{sku}/reviews",
          health: ["/healthz", "/readyz"],
        }, trace);
        return;
      }

      if (request.method === "GET" && pathname === "/products/cheapest") {
        trace.push("redis-sentinel");
        const cached = await redis.get(productsCacheKey);
        if (cached) {
          trace.push("cache hit");
          sendJson(response, 200, JSON.parse(cached), trace);
          return;
        }
        trace[trace.length - 1] = "redis-sentinel (cache miss)";
        trace.push("galera-proxy");
        const [products] = await pool.execute(
          "SELECT id, sku, name, description, price FROM products ORDER BY price ASC, id ASC LIMIT 10",
        );
        trace.push("redis-sentinel (cache write)");
        await redis.set(productsCacheKey, JSON.stringify(products), { EX: config.redis.cacheTtlSeconds });

        // With RabbitMQ configured a single worker owns cache warming, which
        // prevents a thundering herd of cache misses from hitting MariaDB.
        // The synchronous read above is kept for the Compose (no-queue) path.
        if (isQueueEnabled()) {
          try {
            await publishEvent(ROUTING_KEYS.CATALOG_REFRESH, {
              cacheKey: productsCacheKey,
              reason: "cache-miss",
              requestedAt: new Date(),
            }, { inboundHeaders: request.headers });
          } catch (error) {
            logger.warn("Could not publish catalog.refresh:", error);
          }
        }
        sendJson(response, 200, products, trace);
        return;
      }

      if (request.method === "POST" && pathname === "/cache/clear") {
        const removed = await redis.del(productsCacheKey);
        if (isQueueEnabled()) {
          // Fan-out invalidation to every API pod/worker consuming the event.
          try {
            await publishEvent(ROUTING_KEYS.CATALOG_CHANGED, {
              cacheKey: productsCacheKey,
              source: "api",
              changedAt: new Date(),
            }, { inboundHeaders: request.headers });
          } catch (error) {
            logger.warn("Could not publish catalog.changed:", error);
          }
        }
        sendJson(
          response,
          200,
          { cacheKey: productsCacheKey, cacheEntryRemoved: removed === 1 },
          [...trace, "redis (delete catalog cache)"],
        );
        return;
      }

      const reviewMatch = pathname.match(/^\/products\/([A-Za-z0-9-]+)\/reviews$/);
      if (reviewMatch && request.method === "GET") {
        const productSku = reviewMatch[1];
        const productReviews = await reviews
          .find({ sku: productSku })
          .sort({ createdAt: -1 })
          .limit(50)
          .project({ _id: 0, reviewer: 1, rating: 1, comment: 1, createdAt: 1 })
          .toArray();
        sendJson(response, 200, { sku: productSku, reviews: productReviews }, [...trace, "mongo-rs0"]);
        return;
      }

      if (reviewMatch && request.method === "POST") {
        if (!request.headers["content-type"]?.includes("application/json")) {
          throw new HttpError(415, "Content-Type must be application/json");
        }
        const body = await readJsonBody(request);
        if (body === null || typeof body !== "object" || Array.isArray(body)) {
          throw new HttpError(400, "Request body must be a JSON object");
        }
        const reviewer = typeof body.reviewer === "string" ? body.reviewer.trim() : "";
        const comment = typeof body.comment === "string" ? body.comment.trim() : "";
        if (
          reviewer.length < 1 ||
          reviewer.length > 80 ||
          !Number.isInteger(body.rating) ||
          body.rating < 1 ||
          body.rating > 5 ||
          comment.length < 1 ||
          comment.length > 1000
        ) {
          throw new HttpError(400, "Provide reviewer, rating (1-5), and comment within the allowed lengths");
        }
        trace.push("galera-proxy (product lookup)");
        const [matches] = await pool.execute("SELECT 1 FROM products WHERE sku = ? LIMIT 1", [
          reviewMatch[1],
        ]);
        if (matches.length === 0) {
          throw new HttpError(404, "Product not found", trace);
        }
        const review = {
          sku: reviewMatch[1],
          reviewer,
          rating: body.rating,
          comment,
          createdAt: new Date(),
        };

        // With RabbitMQ: durable, idempotent async write and a 202 response.
        // Without RabbitMQ (Compose): the original synchronous Mongo insert.
        if (isQueueEnabled()) {
          const idempotencyKey = resolveIdempotencyKey(request.headers);
          try {
            await publishEvent(ROUTING_KEYS.REVIEWS_CREATED, { id: idempotencyKey, ...review }, {
              idempotencyKey,
              inboundHeaders: request.headers,
            });
          } catch (error) {
            logger.error("Could not queue review:", error);
            throw new HttpError(503, "Review could not be queued; please retry", trace);
          }
          sendJson(response, 202, { id: idempotencyKey, status: "queued" }, [...trace, "rabbitmq (reviews.created)"]);
          return;
        }

        const result = await reviews.insertOne(review);
        sendJson(response, 201, { id: result.insertedId.toString(), ...review }, [...trace, "mongodb (insert review)"]);
        return;
      }

      sendJson(response, 404, { error: "Not found" }, trace);
    })().catch((error) => {
      if (!(error instanceof HttpError)) {
        logger.error("Request failed:", error);
      }
      if (response.headersSent) {
        response.destroy();
        return;
      }
      sendJson(
        response,
        error instanceof HttpError ? error.statusCode : 503,
        { error: error instanceof HttpError ? error.message : "Service temporarily unavailable" },
        error instanceof HttpError && error.trace ? error.trace : trace,
      );
    });
  });

  server.listen(config.port, "0.0.0.0", () => {
    logger.info(`Store catalog API listening on port ${config.port}`);
  });

  const shutdown = () => {
    server.close(() => {
      void Promise.allSettled([closeQueue(), pool.end(), mongo.close(), redis.quit()]).then(() => {
        process.exit(0);
      });
    });
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
};

start().catch((error) => {
  logger.error("Application startup failed:", error);
  process.exitCode = 1;
});
