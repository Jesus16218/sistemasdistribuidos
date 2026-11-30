// Publisher to RabbitMQ (topic exchange `store.events`).
// RABBITMQ_URL is optional: when it is unset every publish is a no-op so the
// existing Compose stack keeps its synchronous behaviour.

import { randomUUID } from "node:crypto";
import { context, propagation, trace } from "@opentelemetry/api";
import { config, logger } from "./config.js";

export const ROUTING_KEYS = Object.freeze({
  REVIEWS_CREATED: "reviews.created",
  CATALOG_CHANGED: "catalog.changed",
  CATALOG_REFRESH: "catalog.refresh",
});

const MAX_PUBLISH_ATTEMPTS = 3;
const BASE_BACKOFF_MS = 100;
const sleep = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));

let connectionPromise = null;

export const isQueueEnabled = () => Boolean(config.rabbitmq.url);

const getConnection = async () => {
  if (!isQueueEnabled()) return null;
  if (!connectionPromise) {
    const { default: amqp } = await import("amqplib");
    connectionPromise = amqp.connect(config.rabbitmq.url).catch((error) => {
      connectionPromise = null;
      throw error;
    });
  }
  return connectionPromise;
};

// Accepts the caller's idempotency key when present, otherwise creates one.
export const resolveIdempotencyKey = (inboundHeaders) => {
  const supplied = inboundHeaders?.["x-idempotency-key"];
  if (typeof supplied === "string" && supplied.trim() && supplied.trim().length <= 200) {
    return supplied.trim();
  }
  return randomUUID();
};

const buildHeaders = (idempotencyKey, inboundHeaders) => {
  const headers = {
    "content-type": "application/json",
    "x-idempotency-key": idempotencyKey,
  };
  // Prefer the active API server span (which is already a child of the inbound
  // browser trace). Fall back to extracting the inbound headers directly when
  // tracing instrumentation is not active.
  const activeContext = context.active();
  const parent = trace.getSpan(activeContext)
    ? activeContext
    : inboundHeaders
      ? propagation.extract(activeContext, inboundHeaders)
      : activeContext;
  propagation.inject(parent, headers);
  return headers;
};

const publishWithConfirm = (channel, exchange, routingKey, content, options) =>
  new Promise((resolve, reject) => {
    channel.publish(exchange, routingKey, content, options, (error, confirmed) => {
      if (error) {
        reject(error);
      } else if (confirmed === false) {
        reject(new Error(`RabbitMQ did not confirm ${routingKey}`));
      } else {
        resolve();
      }
    });
  });

/**
 * Publish a durable message with publisher confirms and bounded retries.
 * Returns null when the queue is not configured.
 */
export const publishEvent = async (
  routingKey,
  payload,
  { idempotencyKey, inboundHeaders = null } = {},
) => {
  if (!isQueueEnabled()) return null;

  const effectiveKey = idempotencyKey || resolveIdempotencyKey(inboundHeaders);
  const exchange = config.rabbitmq.exchange;
  const content = Buffer.from(JSON.stringify(payload), "utf8");
  const options = {
    persistent: true,
    messageId: effectiveKey,
    contentType: "application/json",
    headers: buildHeaders(effectiveKey, inboundHeaders),
  };
  let lastError;

  for (let attempt = 1; attempt <= MAX_PUBLISH_ATTEMPTS; attempt += 1) {
    let connection = null;
    let channel = null;
    try {
      connection = await getConnection();
      channel = await connection.createConfirmChannel();
      await channel.assertExchange(exchange, "topic", { durable: true });
      await publishWithConfirm(channel, exchange, routingKey, content, options);
      logger.debug(`Published ${routingKey} (idempotency key ${effectiveKey})`);
      return { routingKey, idempotencyKey: effectiveKey, queued: true };
    } catch (error) {
      lastError = error;
      // Force a fresh connection/channel on the next attempt.
      connectionPromise = null;
      if (connection) await connection.close().catch(() => {});
      if (attempt < MAX_PUBLISH_ATTEMPTS) {
        const delay = BASE_BACKOFF_MS * 2 ** (attempt - 1);
        logger.warn(`Publish of ${routingKey} failed (${attempt}/${MAX_PUBLISH_ATTEMPTS}); retrying in ${delay}ms`);
        await sleep(delay);
      }
    } finally {
      if (channel) await channel.close().catch(() => {});
    }
  }

  throw lastError ?? new Error(`Could not publish ${routingKey}`);
};

export const closeQueue = async () => {
  if (!connectionPromise) return;
  const connection = await connectionPromise.catch(() => null);
  connectionPromise = null;
  if (connection) await connection.close().catch(() => {});
};
