// Browser OpenTelemetry bootstrap (ESM from CDN, no bundling step).
// If any CDN import or the exporter fails, the page keeps working: catalog.js
// is a separate script and plain fetch is left untouched.

const SERVICE_NAME = "store-web";
const OTLP_URL = "/otlp/v1/traces"; // nginx proxies this to the collector.

// Patch window.fetch so every request made by the page (including catalog.js)
// automatically gets a client span and a W3C traceparent header. This is a
// lightweight alternative to @opentelemetry/instrumentation-fetch, which needs
// Zone.js patches; the server continues the trace from the injected header.
const installFetchInstrumentation = (tracer) => {
  const originalFetch = window.fetch.bind(window);

  window.fetch = async (input, init) => {
    const request = input instanceof Request ? input : new Request(input, init);
    const url = new URL(request.url, window.location.href);
    const span = tracer.startSpan(`HTTP ${request.method}`, {
      attributes: {
        "http.method": request.method,
        "http.url": url.href,
        "http.target": `${url.pathname}${url.search}`,
      },
    });

    const spanContext = span.spanContext();
    const flags = spanContext.traceFlags & 0x01 ? "01" : "00";
    const headers = new Headers(request.headers);
    if (!headers.has("traceparent")) {
      headers.set("traceparent", `00-${spanContext.traceId}-${spanContext.spanId}-${flags}`);
    }
    const tracedRequest = new Request(request, { headers });

    try {
      const response = await originalFetch(tracedRequest);
      span.setAttribute("http.status_code", response.status);
      if (response.status >= 400) {
        span.setStatus({ code: 2, message: `HTTP ${response.status}` });
      }
      return response;
    } catch (error) {
      span.recordException(error);
      span.setStatus({ code: 2, message: String(error?.message ?? error) });
      throw error;
    } finally {
      span.end();
    }
  };
};

const start = async () => {
  const [
    { WebTracerProvider, BatchSpanProcessor },
    { OTLPTraceExporter },
    { Resource },
    { SEMRESATTRS_SERVICE_NAME },
  ] = await Promise.all([
    import("https://esm.sh/@opentelemetry/sdk-trace-web@1.30.1"),
    import("https://esm.sh/@opentelemetry/exporter-trace-otlp-http@0.57.0"),
    import("https://esm.sh/@opentelemetry/resources@1.30.1"),
    import("https://esm.sh/@opentelemetry/semantic-conventions@1.30.1"),
  ]);

  const provider = new WebTracerProvider({
    resource: new Resource({ [SEMRESATTRS_SERVICE_NAME]: SERVICE_NAME }),
  });
  provider.addSpanProcessor(new BatchSpanProcessor(new OTLPTraceExporter({ url: OTLP_URL })));
  provider.register();
  installFetchInstrumentation(provider.getTracer(SERVICE_NAME));
};

void start().catch((error) => {
  console.warn("Browser tracing unavailable; continuing without spans:", error);
});
