import { trace, type Tracer } from '@opentelemetry/api';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-http';
import { resourceFromAttributes } from '@opentelemetry/resources';
import { BatchSpanProcessor, NodeTracerProvider, SimpleSpanProcessor, type SpanExporter } from '@opentelemetry/sdk-trace-node';

export interface Telemetry {
  tracer: Tracer;
  shutdown(): Promise<void>;
}

const TRACER_NAME = 'mcp-gateway';

/**
 * Start tracing. With no explicit exporter, spans go to an OTLP/HTTP collector
 * configured by the standard environment variables (`OTEL_EXPORTER_OTLP_ENDPOINT`
 * or `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT`, `OTEL_EXPORTER_OTLP_HEADERS`,
 * `OTEL_SERVICE_NAME`). With neither set, tracing is off and the tracer is a no-op.
 */
export function startTelemetry(options: { exporter?: SpanExporter; env?: Record<string, string | undefined> } = {}): Telemetry {
  const env = options.env ?? process.env;
  const configured = Boolean(env.OTEL_EXPORTER_OTLP_ENDPOINT || env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT);
  if (!options.exporter && (!configured || env.OTEL_SDK_DISABLED === 'true')) {
    return { tracer: trace.getTracer(TRACER_NAME), shutdown: async () => {} };
  }

  const provider = new NodeTracerProvider({
    resource: resourceFromAttributes({ 'service.name': env.OTEL_SERVICE_NAME ?? 'mcp-gateway', 'service.version': '0.1.0' }),
    spanProcessors: [
      options.exporter ? new SimpleSpanProcessor(options.exporter) : new BatchSpanProcessor(new OTLPTraceExporter()),
    ],
  });
  // Registers the W3C trace-context propagator and an async context manager.
  provider.register();
  return { tracer: provider.getTracer(TRACER_NAME), shutdown: () => provider.shutdown() };
}
