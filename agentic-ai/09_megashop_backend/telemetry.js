// Records every model call in Langfuse through OpenTelemetry (S6, C11), and every decision as a score (S10).
import { setTimeout as sleep } from 'node:timers/promises';
import { SpanKind, SpanStatusCode } from '@opentelemetry/api';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-http';
import { resourceFromAttributes } from '@opentelemetry/resources';
import { BatchSpanProcessor, TracerProvider } from '@opentelemetry/sdk-trace';
import { INSTRUCTIONS } from './gemini.js';

const SCORE_NAME = 'human-approval';
const SCORE_ATTEMPTS = 3; // AC10.3
const SCORE_TIMEOUT_MS = 5_000;

export function startTelemetry() {
  const { LANGFUSE_BASE_URL, LANGFUSE_PUBLIC_KEY, LANGFUSE_SECRET_KEY, GEMINI_MODEL } = process.env;
  const baseUrl = LANGFUSE_BASE_URL.replace(/\/+$/, '');
  const authorization = `Basic ${Buffer.from(`${LANGFUSE_PUBLIC_KEY}:${LANGFUSE_SECRET_KEY}`).toString('base64')}`;
  const exporter = new OTLPTraceExporter({
    url: `${baseUrl}/api/public/otel/v1/traces`,
    headers: { authorization, 'x-langfuse-ingestion-version': '4' },
  });
  // Batches are sent in the background every 5 seconds, so Langfuse never delays a job (AC6.3).
  const provider = new TracerProvider({
    resource: resourceFromAttributes({ 'service.name': 'megashop-worker' }), // the default names a local path
    spanProcessors: [new BatchSpanProcessor({ exporter: reportingFailures(exporter) })],
  });
  const tracer = provider.getTracer('megashop-worker');

  return {
    // Runs one model call and records its input, answer, tokens, duration, and any failure. `call` also gets
    // the ID of the Langfuse trace.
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
        return await call(recordAnswer, span.spanContext().traceId);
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
    // Attaches the operator's decision to the trace of the model call. OpenTelemetry has no scores, so this
    // uses Langfuse's own API. Never rejects: the decision counts even if it cannot be recorded (D22).
    async recordDecision({ receiptId, traceId, value, decidedAt }) {
      const score = {
        id: `${SCORE_NAME}-${traceId}`, // with the name and date, makes a repeated score replace itself (AC10.4)
        timestamp: decidedAt,
        traceId,
        name: SCORE_NAME,
        value,
        dataType: 'CATEGORICAL',
        metadata: { receiptId },
      };
      for (let attempt = 1; ; attempt += 1) {
        const { error, temporary } = await sendScore(`${baseUrl}/api/public/scores`, authorization, score);
        if (!error) return;
        if (!temporary || attempt >= SCORE_ATTEMPTS) {
          reportFailure(`score=${SCORE_NAME} receiptId=${receiptId} error=${error}`);
          return;
        }
        await sleep(attempt * 1_000);
      }
    },
    // Sends what is still waiting (AC6.4). Failures are already reported by the exporter.
    stop: () => provider.shutdown().catch(() => {}),
  };
}

async function sendScore(url, authorization, score) {
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { authorization, 'content-type': 'application/json' },
      body: JSON.stringify([score]),
      signal: AbortSignal.timeout(SCORE_TIMEOUT_MS),
    });
    await res.body?.cancel();
    // 207 means that Langfuse read the request but refused the score.
    if (res.ok && res.status !== 207) return {};
    return { error: res.status, temporary: res.status === 429 || res.status >= 500 };
  } catch (err) {
    return { error: err.cause?.code ?? err.name, temporary: true };
  }
}

const reportFailure = (details) =>
  console.error(`time=${new Date().toISOString()} event="Langfuse recording failed" ${details}`);

// OpenTelemetry drops failed exports silently by default. Only the error's code is shown: its text could
// contain the server's answer.
function reportingFailures(exporter) {
  return {
    export(spans, done) {
      exporter.export(spans, (result) => {
        if (result.error) {
          reportFailure(`records=${spans.length} error=${result.error.code ?? result.error.name}`);
        }
        done(result);
      });
    },
    forceFlush: () => exporter.forceFlush(),
    shutdown: () => exporter.shutdown(),
  };
}
