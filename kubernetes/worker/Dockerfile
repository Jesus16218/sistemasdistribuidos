# syntax=docker/dockerfile:1
ARG NODE_IMAGE=node:22-alpine

FROM ${NODE_IMAGE} AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

FROM ${NODE_IMAGE} AS runtime
ENV NODE_ENV=production \
    HOME=/tmp
WORKDIR /app
COPY --from=deps --chown=10001:10001 /app/node_modules ./node_modules
COPY --chown=10001:10001 package.json index.js config.js telemetry.js ./

# Numeric non-root user, no build tools, no writes under /app: suitable for
# readOnlyRootFilesystem (provide a writable /tmp). The worker exposes no HTTP
# port, so liveness is process-based rather than an HTTP HEALTHCHECK.
USER 10001:10001

CMD ["node", "--import", "./telemetry.js", "./index.js"]
