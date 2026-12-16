/**
 * OpenTelemetry: one span per tool call (gdm.<tool>), with the principal, decision,
 * reason codes, row count and audit sequence number as attributes. The audit entry
 * stores the trace id, so a log line and a trace point at each other.
 *
 * GDM_TRACE_EXPORTER = none (default) | console | otlp (OTEL_EXPORTER_OTLP_ENDPOINT).
 * Console output goes to stderr: stdout belongs to the stdio MCP transport.
 */
import { trace } from "@opentelemetry/api";
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-http";
import { BatchSpanProcessor, SimpleSpanProcessor, TracerProvider, type ReadableSpan, type SpanExporter } from "@opentelemetry/sdk-trace";

class StderrExporter implements SpanExporter {
  export(spans: ReadableSpan[], done: (r: { code: number }) => void) {
    for (const s of spans) {
      process.stderr.write(
        `${JSON.stringify({ name: s.name, traceId: s.spanContext().traceId, attributes: s.attributes, durationMs: s.duration[0] * 1e3 + s.duration[1] / 1e6 })}\n`,
      );
    }
    done({ code: 0 });
  }
  shutdown() {
    return Promise.resolve();
  }
}

let provider: TracerProvider | undefined;

export function setupTelemetry(serviceName = "governed-data-mcp") {
  const mode = process.env.GDM_TRACE_EXPORTER ?? "none";
  if (mode === "none") return;
  const processor =
    mode === "otlp"
      ? new BatchSpanProcessor({ exporter: new OTLPTraceExporter() })
      : new SimpleSpanProcessor({ exporter: new StderrExporter() });
  provider = new TracerProvider({ spanProcessors: [processor] });
  trace.setGlobalTracerProvider(provider);
  void serviceName;
}

export async function shutdownTelemetry() {
  await provider?.shutdown();
}
