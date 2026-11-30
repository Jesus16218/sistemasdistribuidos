// Preloaded with `node --import ./telemetry.js ./index.js`.
// Auto-instrumentation covers HTTP, redis, mysql, mongodb and amqplib (when the
// corresponding packages are installed). Exporting is opt-in: without an OTLP
// endpoint (the Compose default) no exporter is started, so an unreachable
// collector can never break the API.

const DEFAULT_OTLP_ENDPOINT = "http://otel-collector.observability.svc.cluster.local:4317";
const rawEndpoint = process.env.OTEL_EXPORTER_OTLP_ENDPOINT || "";
const enabled = (process.env.OTEL_ENABLED || "").toLowerCase() === "true";
const serviceName = process.env.OTEL_SERVICE_NAME || "store-api";

const normalizeEndpoint = (endpoint) => {
  if (!endpoint) return "";
  return /^https?:\/\//i.test(endpoint) ? endpoint : `http://${endpoint}`;
};

const endpoint = normalizeEndpoint(rawEndpoint) || (enabled ? DEFAULT_OTLP_ENDPOINT : "");

if (!endpoint) {
  console.log("OpenTelemetry: no OTLP endpoint configured, tracing export disabled");
} else {
  try {
    // Load the SDK only when tracing is actually enabled. In the 2 GB profile
    // OTEL_ENABLED=false, so these packages never enter the Node heap.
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
    // Instrumentation must never prevent the service from starting.
    console.warn("OpenTelemetry initialization failed, continuing without tracing:", error);
  }
}
