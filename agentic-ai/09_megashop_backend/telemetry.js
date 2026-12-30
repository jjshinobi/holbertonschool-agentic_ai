// Records every model call in Langfuse through OpenTelemetry (S6, C11).
import { SpanKind, SpanStatusCode } from '@opentelemetry/api';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-http';
import { resourceFromAttributes } from '@opentelemetry/resources';
import { BatchSpanProcessor, TracerProvider } from '@opentelemetry/sdk-trace';
import { INSTRUCTIONS } from './gemini.js';

export function startTelemetry() {
  const { LANGFUSE_BASE_URL, LANGFUSE_PUBLIC_KEY, LANGFUSE_SECRET_KEY, GEMINI_MODEL } = process.env;
  const credentials = Buffer.from(`${LANGFUSE_PUBLIC_KEY}:${LANGFUSE_SECRET_KEY}`).toString('base64');
  const exporter = new OTLPTraceExporter({
    url: `${LANGFUSE_BASE_URL.replace(/\/+$/, '')}/api/public/otel/v1/traces`,
    headers: { authorization: `Basic ${credentials}`, 'x-langfuse-ingestion-version': '4' },
  });
  // Batches are sent in the background every 5 seconds, so Langfuse never delays a job (AC6.3).
  const provider = new TracerProvider({
    resource: resourceFromAttributes({ 'service.name': 'megashop-worker' }), // the default names a local path
    spanProcessors: [new BatchSpanProcessor({ exporter: reportingFailures(exporter) })],
  });
  const tracer = provider.getTracer('megashop-worker');

  return {
    // Runs one model call and records its input, answer, tokens, duration, and any failure.
    async record({ receiptId, callNumber, input }, call) {
      const span = tracer.startSpan('analyse-notification', {
        kind: SpanKind.CLIENT,
        attributes: {
          'langfuse.trace.name': 'analyse-notification',
          'langfuse.session.id': receiptId, // groups the calls made for one job
          'langfuse.observation.type': 'generation',
          'langfuse.observation.model.name': GEMINI_MODEL,
          'langfuse.observation.metadata.receiptId': receiptId,
          'langfuse.observation.metadata.callNumber': callNumber,
          'langfuse.observation.input': JSON.stringify([
            { role: 'system', content: INSTRUCTIONS },
            { role: 'user', content: input },
          ]),
        },
      });
      const recordAnswer = ({ text, inputTokens, outputTokens }) =>
        span.setAttributes({
          'langfuse.observation.output': text,
          'langfuse.observation.usage_details': JSON.stringify({ input: inputTokens, output: outputTokens }),
        });
      try {
        return await call(recordAnswer);
      } catch (err) {
        span.setStatus({ code: SpanStatusCode.ERROR, message: err.message });
        span.setAttributes({
          'langfuse.observation.level': 'ERROR',
          'langfuse.observation.status_message': err.message,
        });
        throw err;
      } finally {
        span.end();
      }
    },
    // Sends what is still waiting (AC6.4). Failures are already reported by the exporter.
    stop: () => provider.shutdown().catch(() => {}),
  };
}

// OpenTelemetry drops failed exports silently by default. Only the error's code is shown: its text could
// contain the server's answer.
function reportingFailures(exporter) {
  return {
    export(spans, done) {
      exporter.export(spans, (result) => {
        if (result.error) {
          const reason = result.error.code ?? result.error.name;
          console.error(
            `time=${new Date().toISOString()} event="Langfuse recording failed" records=${spans.length} error=${reason}`,
          );
        }
        done(result);
      });
    },
    forceFlush: () => exporter.forceFlush(),
    shutdown: () => exporter.shutdown(),
  };
}
