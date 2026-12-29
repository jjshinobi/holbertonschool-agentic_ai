// The acceptance load runs (Definition of Done 3). Separate from the other tests so nothing else competes for the machine.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { startFakeGemini } from './fake-gemini.js';
import { post, startRedis, startServer, startWorker } from './helpers.js';

const TOTAL = 1000;
const CONCURRENCY = 10;
const BODY_BYTES = 2048;

async function loadRun(t, redis) {
  const server = await startServer(redis);
  const durations = [];
  let next = 0;

  async function sender() {
    while (next < TOTAL) {
      const notification = { transactionId: `load-${next++}`, status: 'PAID', amount: 1, currency: 'EUR', pad: '' };
      notification.pad = 'x'.repeat(BODY_BYTES - JSON.stringify(notification).length);
      const start = performance.now();
      const res = await post(server.url, JSON.stringify(notification));
      const text = await res.text();
      durations.push(performance.now() - start);
      assert.equal(res.status, 200);
      assert.equal(text, 'OK');
    }
  }
  let traces;
  try {
    await Promise.all(Array.from({ length: CONCURRENCY }, sender));
  } finally {
    traces = await server.stop();
  }

  durations.sort((a, b) => a - b);
  const p99 = durations[Math.ceil(TOTAL * 0.99) - 1];
  const max = durations.at(-1);
  t.diagnostic(`answered=${durations.length} p99=${p99.toFixed(1)}ms max=${max.toFixed(1)}ms traces=${traces.length}`);

  assert.equal(durations.length, TOTAL);
  assert.ok(p99 <= 200, 'at least 99% within 200 ms');
  assert.ok(max <= 1000, 'all within 1 second');
  assert.equal(traces.length, TOTAL);
  assert.ok(traces.every((line) => line.includes(' outcome=received ')));
  assert.equal(new Set(traces.map((line) => line.match(/transactionId="(load-\d+)"/)[1])).size, TOTAL);
  const queue = redis.queue();
  assert.equal(await queue.getJobCountByTypes('waiting', 'active', 'delayed', 'failed'), TOTAL);
  await queue.close();
}

test('QR1, QR2, AC3.2: 1,000 notifications of 2 KB, 10 at a time, with the Worker stopped', async (t) => {
  await loadRun(t, await startRedis());
});

test('QR1, QR2, AC5.6: the same while Gemini answers every call with 429', async (t) => {
  const [redis, gemini] = await Promise.all([startRedis(), startFakeGemini({ mode: 'SIM 429' })]);
  const worker = await startWorker(redis, gemini);
  await loadRun(t, redis);
  t.diagnostic(`simulated 429 answers during the run: ${gemini.calls.length}`);
  assert.ok(gemini.calls.length > 0);
  await worker.stop('SIGKILL');
  gemini.close();
});
