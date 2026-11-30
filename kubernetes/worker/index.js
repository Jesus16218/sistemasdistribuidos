// RabbitMQ consumer for reviews.created, catalog.changed and catalog.refresh.
// Durable quorum queues, bounded retries with backoff, DLQs and Mongo-based
// idempotency. OTel context is extracted from message headers so API spans link
// to worker spans.

import { randomUUID } from "node:crypto";
import amqp from "amqplib";
import { MongoClient } from "mongodb";
import mysql from "mysql2/promise";
import { createSentinel } from "redis";
import { context, propagation, SpanStatusCode, trace } from "@opentelemetry/api";
import { config, DLQ_NAMES, logger, QUEUE_NAMES } from "./config.js";

const sleep = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));
const pendingTimers = new Set();
const consumerTags = [];
const tracer = trace.getTracer(config.telemetry.serviceName);

const pool = mysql.createPool({
  host: config.db.host,
  port: config.db.port,
  database: config.db.name,
  user: config.db.user,
  password: config.db.password,
  waitForConnections: true,
  connectionLimit: config.db.connectionLimit,
});

const mongo = new MongoClient(
  `mongodb://${config.mongo.hosts}/${encodeURIComponent(config.mongo.db)}?replicaSet=${encodeURIComponent(config.mongo.replicaSet)}`,
  {
    auth: { username: config.mongo.user, password: config.mongo.password },
    authSource: config.mongo.authSource,
  },
);

const redis = createSentinel({
  name: config.redis.sentinelName,
  sentinelRootNodes: config.redis.sentinelHosts,
  // Credentials for the discovered master/replicas go in nodeClientOptions;
  // Compose is unauthenticated, so the option is only set when present.
  ...(config.redis.password ? { nodeClientOptions: { password: config.redis.password } } : {}),
});
redis.on("error", (error) => logger.error("Redis client error:", error));

const RELEASE_LOCK_SCRIPT = `
  if redis.call("get", KEYS[1]) == ARGV[1] then
    return redis.call("del", KEYS[1])
  end
  return 0
`;

let connection = null;
let channel = null;
let reviews = null;
let processedEvents = null;
let shuttingDown = false;
const workerId = randomUUID();

const dlqFor = (queueName) =>
  queueName === QUEUE_NAMES.REVIEWS_CREATED ? DLQ_NAMES.REVIEWS : DLQ_NAMES.CATALOG;

const setupTopology = async () => {
  channel = await connection.createChannel();
  await channel.assertExchange(config.rabbitmq.exchange, "topic", { durable: true });

  for (const dlq of Object.values(DLQ_NAMES)) {
    await channel.assertQueue(dlq, { durable: true, arguments: { "x-queue-type": "quorum" } });
  }

  for (const queueName of Object.values(QUEUE_NAMES)) {
    await channel.assertQueue(queueName, {
      durable: true,
      arguments: {
        "x-queue-type": "quorum",
        // Must match deploy/platform/rabbitmq/definitions.yaml: changing
        // these immutable args on an existing queue causes PRECONDITION_FAILED.
        "x-dead-letter-exchange": config.rabbitmq.exchange,
        "x-dead-letter-routing-key": dlqFor(queueName),
      },
    });
    await channel.bindQueue(queueName, config.rabbitmq.exchange, queueName);
  }

  await channel.prefetch(config.worker.prefetch);
};

// Claim an event before handling it. A duplicate key means another instance is
// (or was) processing it: wait for it to finish, take over a stale claim, or
// ask for a later retry. Returns true only for a claim owned by this worker.
const claimEvent = async (idempotencyKey, queueName) => {
  const claim = () => ({
    _id: idempotencyKey,
    routingKey: queueName,
    status: "processing",
    owner: workerId,
    startedAt: new Date(),
  });

  try {
    await processedEvents.insertOne(claim());
    return true;
  } catch (error) {
    if (error.code !== 11000 && error.code !== 11001) throw error;
  }

  const staleBefore = new Date(Date.now() - config.worker.claimTimeoutMs);
  for (let attempt = 0; attempt < 50; attempt += 1) {
    const marker = await processedEvents.findOne(
      { _id: idempotencyKey },
      { projection: { status: 1, startedAt: 1 } },
    );
    // Missing marker: the first worker failed and requeued the event.
    // Done marker: it was already processed by another worker.
    if (!marker || marker.status === "done") return false;

    if (marker.status === "processing") {
      const takeover = await processedEvents.updateOne(
        { _id: idempotencyKey, status: "processing", startedAt: { $lte: staleBefore } },
        { $set: { owner: workerId, startedAt: new Date(), routingKey: queueName } },
      );
      if (takeover.modifiedCount === 1) return true;
    }
    await sleep(100);
  }

  // Still in progress elsewhere: retry later instead of acking the event.
  throw new Error(`Event ${idempotencyKey} is still being processed by another worker`);
};

const publishToQueue = async (target, content, headers) => {
  // The default exchange routes by queue name.
  await channel.publish("", target, content, { persistent: true, headers });
};

const scheduleRetry = async (message, queueName, headers, error, idempotencyKey) => {
  const attempts = Number(headers["x-retry-count"] ?? 0) + 1;
  const retryHeaders = {
    ...headers,
    "x-idempotency-key": idempotencyKey,
    "x-retry-count": attempts,
    "x-retry-error": String(error?.message ?? error),
    "x-first-queue": queueName,
  };

  if (attempts >= config.worker.maxAttempts) {
    try {
      await publishToQueue(dlqFor(queueName), message.content, {
        ...retryHeaders,
        "x-dead-letter-reason": "max-attempts",
      });
      channel.ack(message);
      logger.warn(`${queueName} moved to ${dlqFor(queueName)} after ${attempts} attempts (key ${idempotencyKey})`);
    } catch (publishError) {
      logger.error("Could not publish to DLQ; requeuing:", publishError);
      channel.nack(message, false, true);
    }
    return;
  }

  const delay = Math.min(config.worker.maxBackoffMs, config.worker.baseBackoffMs * 2 ** (attempts - 1));
  logger.warn(`${queueName} failed (attempt ${attempts}/${config.worker.maxAttempts}); retrying in ${delay}ms`);
  const timer = setTimeout(() => {
    pendingTimers.delete(timer);
    void (async () => {
      try {
        await publishToQueue(queueName, message.content, retryHeaders);
        // The retry copy is durable; discard the original (updated headers live
        // on the copy) once it is safely on the queue.
        channel.nack(message, false, false);
      } catch (publishError) {
        logger.error("Retry publish failed; letting the broker requeue:", publishError);
        channel.nack(message, false, true);
      }
    })();
  }, delay);
  pendingTimers.add(timer);
};

const handleReviewsCreated = async (payload, { key }) => {
  if (!payload || typeof payload !== "object") throw new Error("reviews.created payload must be an object");
  const sku = typeof payload.sku === "string" ? payload.sku.trim() : "";
  const reviewer = typeof payload.reviewer === "string" ? payload.reviewer.trim() : "";
  const comment = typeof payload.comment === "string" ? payload.comment.trim() : "";
  if (
    !sku ||
    !reviewer ||
    reviewer.length > 80 ||
    !Number.isInteger(payload.rating) ||
    payload.rating < 1 ||
    payload.rating > 5 ||
    !comment ||
    comment.length > 1000
  ) {
    throw new Error("Invalid review payload");
  }
  const createdAt = payload.createdAt ? new Date(payload.createdAt) : new Date();
  if (Number.isNaN(createdAt.getTime())) throw new Error("Invalid review createdAt");

  const reviewId = typeof payload.id === "string" && payload.id ? payload.id : key;
  // Preserve the published payload; upsert makes a retried insert harmless.
  await reviews.updateOne(
    { _id: reviewId },
    { $setOnInsert: { ...payload, _id: reviewId, sku, reviewer, comment, createdAt } },
    { upsert: true },
  );
};

const handleCatalogChanged = async () => {
  await redis.del(config.redis.cacheKey);
};

const handleCatalogRefresh = async () => {
  const lockKey = `${config.redis.cacheKey}:refresh:lock`;
  const token = randomUUID();
  const acquired = await redis.set(lockKey, token, {
    NX: true,
    EX: config.worker.refreshLockTtlSeconds,
  });
  if (!acquired) {
    logger.debug("Cache refresh already in progress; skipping");
    return;
  }

  try {
    const [products] = await pool.execute(
      "SELECT id, sku, name, description, price FROM products ORDER BY price ASC, id ASC LIMIT 10",
    );
    await redis.set(config.redis.cacheKey, JSON.stringify(products), { EX: config.redis.cacheTtlSeconds });
  } finally {
    await redis.eval(RELEASE_LOCK_SCRIPT, { keys: [lockKey], arguments: [token] });
  }
};

const handlers = {
  [QUEUE_NAMES.REVIEWS_CREATED]: handleReviewsCreated,
  [QUEUE_NAMES.CATALOG_CHANGED]: handleCatalogChanged,
  [QUEUE_NAMES.CATALOG_REFRESH]: handleCatalogRefresh,
};

const dispatch = async (queueName, handler, message) => {
  if (!message) return;
  const headers = message.properties?.headers ?? {};
  const suppliedKey = headers["x-idempotency-key"];
  const idempotencyKey =
    (typeof suppliedKey === "string" && suppliedKey ? suppliedKey : null) ||
    message.properties?.messageId ||
    randomUUID();
  const parentContext = propagation.extract(context.active(), headers);

  await context.with(parentContext, () =>
    tracer.startActiveSpan(`worker ${queueName}`, async (span) => {
      span.setAttributes({
        "messaging.system": "rabbitmq",
        "messaging.destination.name": queueName,
        "messaging.message.id": idempotencyKey,
      });
      let ownsClaim = false;
      try {
        ownsClaim = await claimEvent(idempotencyKey, queueName);
        if (!ownsClaim) {
          logger.debug(`Duplicate ${queueName} event ${idempotencyKey}; acknowledging without reprocessing`);
          channel.ack(message);
          return;
        }

        const payload = JSON.parse(message.content.toString("utf8"));
        await handler(payload, { key: idempotencyKey, headers });
        await processedEvents.updateOne(
          { _id: idempotencyKey, owner: workerId },
          { $set: { status: "done", processedAt: new Date() } },
        );
        channel.ack(message);
      } catch (error) {
        span.recordException(error);
        span.setStatus({ code: SpanStatusCode.ERROR, message: String(error?.message ?? error) });
        logger.warn(`Handler for ${queueName} failed:`, error);
        // Release only our own claim so the retry can process the event again.
        if (ownsClaim) {
          await processedEvents.deleteOne({ _id: idempotencyKey, owner: workerId }).catch(() => {});
        }
        await scheduleRetry(message, queueName, headers, error, idempotencyKey);
      } finally {
        span.end();
      }
    }),
  );
};

const start = async () => {
  await mongo.connect();
  // createSentinel() (redis v5) no conecta solo, a diferencia de createClient().
  // Sin esto, cada comando falla con "Cannot read properties of undefined (reading 'isReady')".
  await redis.connect();
  const database = mongo.db(config.mongo.db);
  reviews = database.collection(config.mongo.reviewsCollection);
  processedEvents = database.collection(config.mongo.processedEventsCollection);
  await processedEvents.createIndex({ status: 1 });

  connection = await amqp.connect(config.rabbitmq.url);
  await setupTopology();

  for (const queueName of Object.values(QUEUE_NAMES)) {
    const consumer = await channel.consume(queueName, (message) => {
      void dispatch(queueName, handlers[queueName], message).catch((error) => {
        logger.error("Unhandled consumer error:", error);
        if (message && channel && !shuttingDown) channel.nack(message, false, true);
      });
    });
    consumerTags.push(consumer.consumerTag);
  }

  logger.info(
    `Worker listening on ${Object.values(QUEUE_NAMES).join(", ")} (prefetch ${config.worker.prefetch}, max attempts ${config.worker.maxAttempts})`,
  );
};

const shutdown = async (signal) => {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info(`Received ${signal}; shutting down worker`);

  for (const tag of consumerTags) {
    try {
      await channel.cancel(tag);
    } catch (error) {
      logger.warn(`Could not cancel consumer ${tag}:`, error);
    }
  }
  for (const timer of pendingTimers) clearTimeout(timer);
  pendingTimers.clear();

  const watchdog = setTimeout(() => {
    logger.error("Shutdown timed out; forcing exit");
    process.exit(1);
  }, 10_000);
  watchdog.unref();

  await Promise.allSettled([
    channel?.close(),
    connection?.close(),
    mongo.close(),
    redis.quit(),
    pool.end(),
  ]);
  clearTimeout(watchdog);
  process.exit(0);
};

process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));

start().catch(async (error) => {
  logger.error("Worker startup failed:", error);
  await Promise.allSettled([channel?.close(), connection?.close(), mongo.close(), redis.quit(), pool.end()]);
  process.exit(1);
});
