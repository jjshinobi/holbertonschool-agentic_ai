// Simulates Gemini, and accepts Langfuse records and scores, so failures can be reproduced on demand (C12).
// The notification's "status" selects the behaviour; any other status gets a normal "low" answer.
// MODE applies one behaviour to every call. Run alone with `node test/fake-gemini.js` (port 8080).
import { once } from 'node:events';
import { createServer } from 'node:http';

const answer = (text) => ({
  candidates: [{ content: { parts: [{ text }] } }],
  usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 20, thoughtsTokenCount: 5 },
});
const assessment = (riskLevel, reason) => answer(JSON.stringify({ riskLevel, reason }));
const quotaError = (retryDelay) => ({
  error: {
    code: 429,
    message: 'simulated: SECRET-FROM-GEMINI',
    status: 'RESOURCE_EXHAUSTED',
    details: [{ '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay }],
  },
});

// Each entry answers one call. `previous` is the number of earlier calls with the same input.
const BEHAVIOURS = {
  'SIM 429': () => [429, quotaError('0s')],
  'SIM 429 ONCE': (previous) => (previous === 0 ? [429, quotaError('0s')] : [200, assessment('low', 'Recovered.')]),
  'SIM 429 WAIT 12': (previous) => (previous === 0 ? [429, quotaError('12s')] : [200, assessment('low', 'Recovered.')]),
  'SIM 429 WAIT 3600': () => [429, quotaError('3600s')],
  'SIM 503 ONCE': (previous) => (previous === 0 ? [503, {}] : [200, assessment('low', 'Recovered.')]),
  'SIM DISCONNECT ONCE': (previous) => (previous === 0 ? 'disconnect' : [200, assessment('low', 'Recovered.')]),
  'SIM TIMEOUT ONCE': (previous) => (previous === 0 ? 'hang' : [200, assessment('low', 'Recovered.')]),
  'SIM HANG': () => 'hang',
  'SIM SLOW': () => 'slow',
  'SIM INVALID KEY': () => [400, { error: { code: 400, status: 'INVALID_ARGUMENT', message: 'SECRET-FROM-GEMINI' } }],
  'SIM UNKNOWN MODEL': () => [404, { error: { code: 404, status: 'NOT_FOUND' } }],
  'SIM NOT JSON': (previous) => [200, [answer('riskLevel: low'), assessment('extreme', 'x'), assessment('low', '  '), {}][previous % 4]],
  'SIM HOSTILE ANSWER': () => [200, assessment('high', `line one\nline two\u001b[31m ${'x'.repeat(400)}`)],
};

export async function startFakeGemini({ port = 0, host = '127.0.0.1', mode } = {}) {
  const calls = []; // { at, input, key }
  const records = []; // Langfuse records, as { name: value } with the span's own fields
  const scores = []; // Langfuse scores, one entry for each time one was sent
  const seen = new Map();

  const server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req.setEncoding('utf8')) body += chunk;
    const reply = (status, json) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(json));

    if (req.url === '/api/public/otel/v1/traces') {
      records.push(...readSpans(JSON.parse(body)));
      return reply(200, {});
    }
    if (req.url === '/api/public/scores') {
      scores.push(...JSON.parse(body));
      return reply(202, { message: 'Accepted' });
    }
    if (req.url === '/records') return reply(200, records);
    if (req.url === '/scores') return reply(200, scores);
    if (req.url.startsWith('/refuse/')) return reply(401, {}); // Langfuse with wrong credentials
    const input = JSON.parse(body).contents[0].parts[0].text;
    calls.push({ at: Date.now(), input, body, key: req.headers['x-goog-api-key'], url: req.url });
    const previous = seen.get(input) ?? 0;
    seen.set(input, previous + 1);
    const behaviour = BEHAVIOURS[mode ?? JSON.parse(input).status.value];
    const result = behaviour ? behaviour(previous) : [200, assessment('low', 'All fields look ordinary.')];
    if (result === 'hang') return undefined;
    if (result === 'slow') return setTimeout(reply, 3_000, 200, assessment('low', 'Slow.'));
    if (result === 'disconnect') return req.socket.destroy();
    return reply(...result);
  });
  server.listen(port, host);
  await once(server, 'listening');
  return {
    calls,
    records,
    scores,
    url: `http://127.0.0.1:${server.address().port}`,
    close: () => {
      server.close();
      server.closeAllConnections();
    },
  };
}

function readSpans(payload) {
  const spans = payload.resourceSpans.flatMap((r) => r.scopeSpans).flatMap((s) => s.spans);
  return spans.map((span) => ({
    traceId: span.traceId,
    durationMs: (Number(span.endTimeUnixNano) - Number(span.startTimeUnixNano)) / 1e6,
    ...Object.fromEntries(span.attributes.map(({ key, value }) => [key, Object.values(value)[0]])),
  }));
}

if (import.meta.main) {
  const { url } = await startFakeGemini({ port: 8080, host: '0.0.0.0', mode: process.env.MODE || undefined });
  console.log(`Simulated Gemini listening on ${url}`);
  process.once('SIGTERM', () => process.exit(0));
}
