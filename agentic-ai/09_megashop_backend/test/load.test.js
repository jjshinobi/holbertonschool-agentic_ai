// The acceptance load run. Separate from the other tests so nothing else competes for the machine.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { post, startServer } from './helpers.js';

const TOTAL = 1000;
const CONCURRENCY = 10;
const BODY_BYTES = 2048;

test('QR1, QR2: 1,000 notifications of 2 KB, 10 at a time', async (t) => {
  const server = await startServer();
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
});
