// S8, and S9 and S10 without a terminal: the Worker as a process, with a real PostgreSQL.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { REFUND_QUEUE_NAME, UPDATE_OPTIONS, UPDATE_QUEUE_NAME } from '../queue.js';
import { startTelemetry } from '../telemetry.js';
import { startFakeGemini } from './fake-gemini.js';
import {
  finalLine, linesFor, listFailedJobs, notify, startPostgres, startRedis, startServer, startWorker, waitFor,
} from './helpers.js';

const notification = (transactionId, status) => ({ transactionId, status, amount: 12.5, currency: 'EUR' });
const updateLine = (id, timeoutMs) =>
  waitFor(() => linesFor(worker, id).find((line) => /outcome="(order \w+|update failed)"/.test(line)), 'the update', timeoutMs);

let redis;
let gemini;
let postgres;
let server;
let worker;
before(async () => {
  [redis, gemini, postgres] = await Promise.all([startRedis(), startFakeGemini(), startPostgres()]);
  server = await startServer(redis);
  worker = await startWorker(redis, gemini, postgres.env);
});
after(async () => {
  gemini.close();
  await Promise.all([server.stop(), worker.stop()]);
});

test('AC8.1, AC8.4, BR12: PAID makes the order Paid once, and a repeat changes nothing', async () => {
  let id = await notify(server, notification('tx-1', ' paid '));
  assert.match(await updateLine(id), /^time=\S+Z outcome="order updated" receiptId=\S+ orderId="order-1001" transactionId="tx-1" status="Paid"$/);
  assert.equal(postgres.statusOf('tx-1'), 'Paid');
  id = await notify(server, notification('tx-1', 'PAID'));
  assert.match(await updateLine(id), / outcome="order unchanged" receiptId=\S+ orderId="order-1001" transactionId="tx-1" reason="order is Paid, not Awaiting payment"$/);
  assert.equal(postgres.statusOf('tx-1'), 'Paid');
});

test('AC8.2: without exactly one matching order, nothing changes and the reason is shown', async () => {
  const before = postgres.sql('SELECT * FROM orders ORDER BY order_id');
  // The longest ID an order can have. A longer one that the webhook cut must not match it (BR12).
  postgres.sql(`INSERT INTO orders VALUES ('order-x', '${'x'.repeat(99)}', 'Awaiting payment')`);
  for (const [transactionId, reason] of [
    ['unknown', 'no order has this transaction ID'],
    ["' OR 1=1 --", 'no order has this transaction ID'],
    ['x'.repeat(150), 'no order has this transaction ID'],
    [undefined, 'transaction ID not provided'],
    [{ a: 1 }, 'transaction ID invalid'],
  ]) {
    const line = await updateLine(await notify(server, notification(transactionId, 'PAID')));
    assert.ok(line.includes(' outcome="order unchanged" ') && line.endsWith(` reason="${reason}"`), line);
  }
  assert.equal(postgres.sql("SELECT * FROM orders WHERE order_id NOT LIKE 'order-x%' ORDER BY order_id"), before);
});

test('AC8.3, AC8.7, D21: other payment statuses and failed analyses lead to no update', async () => {
  const other = await notify(server, notification('tx-4', 'PENDING'));
  await finalLine(worker, other);
  const failing = await startFakeGemini({ mode: 'SIM INVALID KEY' });
  const [redis2, server2] = await (async () => {
    const own = await startRedis();
    return [own, await startServer(own)];
  })();
  const worker2 = await startWorker(redis2, failing, postgres.env);
  const ids = [await notify(server2, notification('tx-4', 'PAID')), await notify(server2, notification('tx-2', 'REFUNDED'))];
  for (const id of ids) assert.match(await finalLine(worker2, id), /outcome="analysis failed"/);
  await sleep(1_000);
  for (const id of ids) assert.equal(linesFor(worker2, id).length, 1);
  assert.equal(linesFor(worker, other).length, 1);
  assert.equal(postgres.statusOf('tx-4'), 'Awaiting payment');
  assert.equal(postgres.statusOf('tx-2'), 'Paid');
  failing.close();
  await Promise.all([worker2.stop(), server2.stop()]);
});

test('AC9.7, BR14: without a terminal a refund waits, whatever arrives on standard input', async () => {
  const id = await notify(server, notification('tx-2', 'REFUNDED'));
  await waitFor(() => linesFor(worker, id).some((l) => / outcome="refund awaiting approval" .* transactionId="tx-2"$/.test(l)), 'the line');
  worker.child.stdin.write('y\ny\n');
  await sleep(1_000);
  assert.equal(postgres.statusOf('tx-2'), 'Paid');
  assert.match(worker.output.stderr, /No interactive terminal/);
  const queue = redis.queue(REFUND_QUEUE_NAME);
  assert.equal(await queue.getWaitingCount(), 1);
  await queue.close();
  assert.equal(gemini.scores.length, 0);
});

test('AC8.5, AC8.8, BR13: updates wait for the database, also across a kill, without another model call', async () => {
  for (const name of ['late-1', 'late-2']) postgres.addOrder(name, 'Awaiting payment');
  postgres.stop();
  const first = await notify(server, notification('late-1', 'PAID'));
  await waitFor(() => linesFor(worker, first).some((l) => / outcome="update delayed" .* failure=database-error error=\w+$/.test(l)), 'the delay', 15_000);
  await worker.stop('SIGKILL');
  worker = await startWorker(redis, gemini, postgres.env);
  const second = await notify(server, notification('late-2', 'PAID'));
  await finalLine(worker, second);
  const calls = gemini.calls.length;
  await sleep(12_000); // long enough for a second failed attempt
  await postgres.start();
  const returned = Date.now();
  for (const id of [first, second]) assert.match(await updateLine(id, 30_000), /outcome="order updated"/);
  assert.ok(Date.now() - returned < 30_000);
  assert.equal(gemini.calls.length, calls);
  assert.ok(linesFor(worker, second).filter((l) => l.includes('update delayed')).length === 1);
});

test('AC8.6: after the last attempt the update is reported and listed as failed', async () => {
  assert.equal((UPDATE_OPTIONS.attempts * UPDATE_OPTIONS.backoff.delay) / 60_000, 60); // BR13: 1 hour
  postgres.stop();
  const queue = redis.queue(UPDATE_QUEUE_NAME);
  const field = (value) => ({ state: 'text', value });
  const fields = { transactionId: field('tx-4'), status: field('PAID'), amount: field('1'), currency: field('EUR') };
  await queue.add('update', { fields }, { ...UPDATE_OPTIONS, attempts: 1, jobId: 'last-attempt' });
  await queue.close();
  assert.match(await updateLine('last-attempt'), / outcome="update failed" receiptId=last-attempt failure=database-error error=\w+$/);
  const listing = listFailedJobs(redis);
  await listing.closed;
  assert.match(listing.output.stdout, /receiptId=last-attempt failure=database-error/);
});

test('AC10.3: a score is tried 3 times, or once if refused, then reported without an error', async (t) => {
  let answers = [];
  let sent = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    sent += 1;
    const status = answers.shift();
    if (!status) throw new TypeError('fetch failed', { cause: { code: 'ECONNREFUSED' } });
    return new Response(null, { status });
  });
  const reports = t.mock.method(console, 'error', () => {});
  Object.assign(process.env, { LANGFUSE_BASE_URL: 'http://langfuse.invalid', LANGFUSE_PUBLIC_KEY: 'p', LANGFUSE_SECRET_KEY: 'hidden' });
  const telemetry = startTelemetry();
  for (const [given, attempts, error] of [
    [[503, 429, 202], 3], [[], 3, 'ECONNREFUSED'], [[500, 500, 500], 3, '500'], [[401], 1, '401'], [[207], 1, '207'],
  ]) {
    [answers, sent] = [given, 0];
    reports.mock.resetCalls();
    await telemetry.recordDecision({ receiptId: 'r-1', traceId: 'a'.repeat(32), value: 'success', decidedAt: new Date().toISOString() });
    assert.equal(sent, attempts);
    const lines = reports.mock.calls.map((call) => call.arguments[0]);
    assert.equal(lines.length, error ? 1 : 0);
    if (error) assert.match(lines[0], new RegExp(`event="Langfuse recording failed" score=human-approval receiptId=r-1 error=${error}$`));
  }
  await telemetry.stop();
});
