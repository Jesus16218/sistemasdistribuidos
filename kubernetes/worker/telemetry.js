// Preloaded with `node --import ./telemetry.js ./index.js`.
// Auto-instrumentation covers HTTP, Redis, MySQL, MongoDB and AMQP. Exporting is
// opt-in; with no OTLP endpoint the worker runs without a span exporter.

const DEFAULT_OTLP_ENDPOINT = "http://otel-collector.observability.svc.cluster.local:4317";
const rawEndpoint = process.env.OTEL_EXPORTER_OTLP_ENDPOINT || "";
const enabled = (process.env.OTEL_ENABLED || "").toLowerCase() === "true";
const serviceName = process.env.OTEL_SERVICE_NAME || "store-worker";

const normalizeEndpoint = (endpoint) => {
  if (!endpoint) return "";
  return /^https?:\/\//i.test(endpoint) ? endpoint : `http://${endpoint}`;
};

const endpoint = normalizeEndpoint(rawEndpoint) || (enabled ? DEFAULT_OTLP_ENDPOINT : "");

if (!endpoint) {
  console.log("OpenTelemetry: no OTLP endpoint configured, tracing export disabled");
} else {
  try {
    // Lazy import keeps the worker small when OTEL_ENABLED=false (2 GB profile).
    const [{ NodeSDK }, { getNodeAutoInstrumentations }, { OTLPTraceExporter }, { Resource }] =
      await Promise.all([
        import("@opentelemetry/sdk-node"),
        import("@opentelemetry/auto-instrumentations-node"),
        import("@opentelemetry/exporter-trace-otlp-grpc"),
        import("@opentelemetry/resources"),
      ]);
    const sdk = new NodeSDK({
      resource: new Resource({ "service.name": serviceName }),
      traceExporter: new OTLPTraceExporter({ url: endpoint }),
      instrumentations: [getNodeAutoInstrumentations()],
    });
    sdk.start();
    console.log(`OpenTelemetry: exporting traces to ${endpoint}`);

    const shutdown = () => {
      void sdk.shutdown().catch((error) => {
        console.warn("OpenTelemetry shutdown failed:", error);
      });
    };
    process.once("SIGINT", shutdown);
    process.once("SIGTERM", shutdown);
  } catch (error) {
    console.warn("OpenTelemetry initialization failed, continuing without tracing:", error);
  }
}
