// S3 and S7: how the webhook hands notifications to Redis, and what it does when Redis is away.
import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { listFailedJobs, post, spawnServer, startRedis, startServer, waitFor } from './helpers.js';

const redis = await startRedis();
const queue = redis.queue();
queue.on('error', () => {});
const VALID = { transactionId: 'tx-1', status: 'PAID', amount: 12.5, currency: 'EUR' };
afterEach(() => queue.obliterate({ force: true }));

const waiting = () => queue.getWaitingCount();
const receiptIds = (lines) => lines.map((line) => line.match(/receiptId=(\S+)/)[1]);

async function timedPost(server, body = JSON.stringify(VALID)) {
  const start = performance.now();
  const res = await post(server.url, body);
  return { status: res.status, text: await res.text(), ms: performance.now() - start };
}

test('AC3.1, AC1.7, BR7: each 200 has its own waiting job, holding only the allowed content', async () => {
  const server = await startServer(redis);
  const long = 'y'.repeat(101);
  for (const body of [VALID, VALID, { amount: [1], status: long, cardNumber: '4111111111111111', customerName: 'Jane Synthetic' }]) {
    assert.equal((await timedPost(server, JSON.stringify(body))).status, 200);
  }
  assert.equal(await waiting(), 3); // no Worker is running: AC3.2
  const jobs = (await queue.getWaiting()).reverse();
  const lines = await server.stop();
  assert.deepEqual(new Set(jobs.map((job) => job.id)), new Set(receiptIds(lines)));
  const byId = new Map(jobs.map((job) => [job.id, job.data]));
  const data = receiptIds(lines).map((id) => byId.get(id));
  assert.ok(Date.parse(data[0].receivedAt) <= Date.now());
  assert.deepEqual(Object.keys(data[0]), ['receivedAt', 'fields']);
  assert.deepEqual(data[0].fields, {
    transactionId: { state: 'text', value: 'tx-1' },
    status: { state: 'text', value: 'PAID' },
    amount: { state: 'number', value: '12.5' },
    currency: { state: 'text', value: 'EUR' },
  });
  assert.deepEqual(data[2].fields, {
    transactionId: { state: 'not provided' },
    status: { state: 'text', value: 'y'.repeat(100) },
    amount: { state: 'invalid' },
    currency: { state: 'not provided' },
  });
  assert.doesNotMatch(redis.dump(), /4111|Jane|cardNumber|customerName/);
});

test('AC3.4: refusals create no job', async () => {
  const server = await startServer(redis);
  for (const body of ['', '[]', '{"a"', JSON.stringify({ a: 'x'.repeat(102_400) })]) await timedPost(server, body);
  await post(server.url, '{}', { 'content-type': 'text/plain' });
  await server.stop();
  assert.equal(await waiting(), 0);
});

test('AC1.3, AC3.1: the job exists when the webhook is killed right after answering', async () => {
  const server = await startServer(redis);
  assert.equal((await timedPost(server)).status, 200);
  await server.stop('SIGKILL');
  assert.equal(await waiting(), 1);
});

function assertUnavailable(answers, lines) {
  for (const { status, text, ms } of answers) {
    assert.equal(status, 503);
    assert.equal(text, 'temporarily unavailable');
    assert.ok(ms < 1000, `answered in ${ms} ms`);
  }
  assert.equal(lines.length, answers.length);
  for (const line of lines) assert.match(line, / outcome="not queued" receiptId=\S+ transactionId="tx-1" status="PAID" /);
}

test('AC3.3, AC3.4, AC7.3: 503 while Redis is stopped, refusals keep their status, and it recovers', async () => {
  const server = await startServer(redis);
  assert.equal((await timedPost(server)).status, 200);
  redis.stop();
  const answers = [];
  for (let i = 0; i < 5; i += 1) answers.push(await timedPost(server));
  assertUnavailable(answers, server.events().slice(1));
  assert.equal((await timedPost(server, '[]')).status, 400);
  assert.equal((await post(server.url, '{}', { 'content-type': 'text/plain' })).status, 415);

  await redis.start();
  await waitFor(async () => (await timedPost(server)).status === 200, 'recovery', 30_000);
  await server.stop();
  assert.doesNotMatch(server.output.stderr, /redis:\/\/|Error|at /);
  // Only what was acknowledged is queued: nothing answered 503 is queued late.
  const acknowledged = server.events().filter((line) => line.includes('outcome=received'));
  assert.deepEqual(new Set((await queue.getWaiting()).map((job) => job.id)), new Set(receiptIds(acknowledged)));
});

test('AC3.3, BR10: 503 within 1 second while Redis does not respond, with few late jobs', async () => {
  const server = await startServer(redis);
  assert.equal((await timedPost(server)).status, 200);
  redis.pause();
  const answers = await Promise.all(Array.from({ length: 5 }, () => timedPost(server)));
  for (let i = 0; i < 20; i += 1) answers.push(await timedPost(server));
  assertUnavailable(answers, server.events().slice(1));
  redis.unpause();
  await waitFor(async () => (await timedPost(server)).status === 200, 'recovery', 30_000);
  await server.stop();
  const acknowledged = server.events().filter((line) => line.includes('outcome=received')).length;
  const late = (await waiting()) - acknowledged;
  assert.ok(late <= 5, `${late} jobs answered 503 were queued anyway`); // only the first, simultaneous ones
});

test('AC7.2: started before Redis, it answers 503 and works once Redis is there', async (t) => {
  const lateRedis = await startRedis({ started: false });
  const server = await startServer(lateRedis, { waitForRedis: false });
  t.after(() => server.stop());
  assertUnavailable([await timedPost(server), await timedPost(server)], server.events());
  await lateRedis.start();
  await waitFor(async () => (await timedPost(server)).status === 200, 'recovery', 30_000);
});

test('Start: refuses an invalid REDIS_URL without showing it', async () => {
  const { child, output, closed } = spawnServer({ REDIS_URL: 'http://user:secret@redis' });
  await closed;
  assert.equal(child.exitCode, 1);
  assert.match(output.stderr, /^Cannot start: REDIS_URL must be/);
  assert.doesNotMatch(output.stderr, /secret/);
});

test('AC5.7: the listing says so when Redis is not available', async () => {
  const listing = listFailedJobs({ url: 'redis://127.0.0.1:1' });
  await listing.closed;
  assert.equal(listing.child.exitCode, 1);
  assert.match(listing.output.stderr, /Cannot list failed jobs/);
});
