// S4, S5, and S6: the Worker with a simulated Gemini and Langfuse. The waits are the real ones.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { startFakeGemini } from './fake-gemini.js';
import {
  finalLine, isFinal, linesFor, listFailedJobs, notify, startPostgres, startRedis, startServer, startWorker, waitFor,
} from './helpers.js';

const VALID = { transactionId: 'tx-secret-1', status: 'PAID', amount: 12.5, currency: 'EUR' };
let amount = 1000; // the simulated Gemini recognises repeated calls by their input
const simulate = (status) => ({ ...VALID, status, amount: (amount += 1) });

let redis;
let gemini;
let postgres;
let server;
let worker;
before(async () => {
  [redis, gemini, postgres] = await Promise.all([startRedis(), startFakeGemini(), startPostgres()]);
  server = await startServer(redis);
  worker = await startWorker(redis, gemini, postgres.env); // no order matches, so updates end at once
});
after(async () => {
  gemini.close();
  await server.stop();
});

const callsFor = (notification) =>
  gemini.calls.filter((call) => call.input.includes(`"value":"${notification.amount}"`));
const recordsFor = (receiptId, count) =>
  waitFor(() => {
    const found = gemini.records.filter((r) => r['langfuse.session.id'] === receiptId);
    return found.length >= count && found;
  }, 'the Langfuse records', 60_000);
const gaps = (calls) => calls.slice(1).map((call, i) => call.at - calls[i].at);

test('S4 to S6 with one running Worker', { concurrency: true }, async (t) => {
  // Started together, so every failing job waits while the others are processed (AC5.5).
  t.test('AC4.1, AC6.1, BR7: result line, model input, and Langfuse record', async () => {
    const id = await notify(server, { ...VALID, amount: 77.5, cardNumber: '4111111111111111', customerName: 'Jane Synthetic' });
    const line = await finalLine(worker, id);
    assert.match(line, /^time=\S+Z outcome=analysed receiptId=\S+ riskLevel=low reason="All fields look ordinary\." modelCalls=1$/);
    const [call] = callsFor({ amount: 77.5 });
    assert.deepEqual(JSON.parse(call.input), {
      transactionId: 'provided',
      status: { state: 'text', value: 'PAID' },
      amount: { state: 'number', value: '77.5' },
      currency: { state: 'text', value: 'EUR' },
    });
    assert.equal(call.url, '/v1beta/models/test-model:generateContent');
    assert.doesNotMatch(call.body, /tx-secret|4111|Jane|test-.*-key/);

    const [record] = await recordsFor(id, 1);
    assert.equal(record['langfuse.observation.type'], 'generation');
    assert.equal(record['langfuse.observation.model.name'], 'test-model');
    assert.equal(record['langfuse.observation.metadata.receiptId'], id);
    assert.equal(JSON.parse(record['langfuse.observation.input'])[1].content, call.input);
    assert.match(record['langfuse.observation.output'], /All fields look ordinary/);
    assert.deepEqual(JSON.parse(record['langfuse.observation.usage_details']), { input: 100, output: 25 });
    assert.ok(record.durationMs > 0);
    assert.doesNotMatch(JSON.stringify(record), /tx-secret|4111|Jane|test-.*-key/);
  });

  t.test('AC4.3: an incomplete notification is analysed and the model is told what is missing', async () => {
    const id = await notify(server, { status: { a: 'HIDDEN' }, amount: 78.5 });
    assert.match(await finalLine(worker, id), /outcome=analysed/);
    assert.deepEqual(JSON.parse(callsFor({ amount: 78.5 })[0].input), {
      transactionId: 'not provided',
      status: { state: 'invalid' },
      amount: { state: 'number', value: '78.5' },
      currency: { state: 'not provided' },
    });
  });

  t.test('BR4: a hostile answer stays on one line and is cut to 300 characters', async () => {
    const id = await notify(server, simulate('SIM HOSTILE ANSWER'));
    const line = await finalLine(worker, id);
    assert.match(line, / riskLevel=high reason="line one\\nline two\\u001b\[31m x+" modelCalls=1$/);
    assert.equal(JSON.parse(line.match(/reason=(".*") modelCalls/)[1]).length, 300);
    assert.equal(linesFor(worker, id).length, 1);
  });

  t.test('AC5.1, AC5.3, AC6.2, BR9: 429 every time ends after 4 calls with growing waits', async () => {
    const notification = simulate('SIM 429');
    const id = await notify(server, notification);
    assert.match(await finalLine(worker, id, 60_000), / outcome="analysis failed" receiptId=\S+ failure=quota-exceeded-429 modelCalls=4$/);
    const [first, second, third] = gaps(callsFor(notification));
    assert.ok(first >= 5_000 && second >= 10_000 && third >= 20_000, `waits: ${first}, ${second}, ${third}`);
    const retries = linesFor(worker, id).filter((line) => !isFinal(line));
    assert.equal(retries.length, 3);
    for (const line of retries) assert.match(line, / outcome="will retry" receiptId=\S+ failure=quota-exceeded-429 nextCall=\S+Z modelCalls=\d$/);

    const records = await recordsFor(id, 4);
    for (const record of records) {
      assert.equal(record['langfuse.observation.level'], 'ERROR');
      assert.equal(record['langfuse.observation.status_message'], 'quota-exceeded-429');
    }
    await sleep(25_000);
    assert.equal(callsFor(notification).length, 4, 'no further call');
    assert.equal(linesFor(worker, id).filter(isFinal).length, 1);

    const listing = listFailedJobs(redis); // AC5.7
    await listing.closed;
    assert.match(listing.output.stdout, new RegExp(`receiptId=${id} failure=quota-exceeded-429`));
  });

  for (const [status, kind] of [
    ['SIM 429 ONCE', 'quota-exceeded-429'],
    ['SIM 503 ONCE', 'gemini-error-503'],
    ['SIM DISCONNECT ONCE', 'connection-error'],
    ['SIM TIMEOUT ONCE', 'timeout'],
  ]) {
    t.test(`AC5.1, AC5.2: ${status} is retried and then analysed`, async () => {
      const id = await notify(server, simulate(status));
      assert.match(await finalLine(worker, id, 60_000), / outcome=analysed .* modelCalls=2$/);
      const lines = linesFor(worker, id);
      assert.equal(lines.length, 2);
      assert.match(lines[0], new RegExp(` outcome="will retry" .* failure=${kind} `));
    });
  }

  t.test('BR9: a longer wait stated by Gemini is used', async () => {
    const notification = simulate('SIM 429 WAIT 12');
    await finalLine(worker, await notify(server, notification), 60_000);
    assert.ok(gaps(callsFor(notification))[0] >= 12_000);
  });

  t.test('BR9: a stated wait is limited to 60 seconds', async () => {
    const id = await notify(server, simulate('SIM 429 WAIT 3600'));
    const line = await waitFor(() => linesFor(worker, id)[0], 'the retry line');
    const wait = Date.parse(line.match(/nextCall=(\S+)/)[1]) - Date.parse(line.match(/time=(\S+)/)[1]);
    assert.ok(wait > 59_000 && wait <= 60_000, `${wait} ms`);
  });

  t.test('AC4.2: unusable answers are never results and count as temporary failures', async () => {
    const id = await notify(server, simulate('SIM NOT JSON'));
    assert.match(await finalLine(worker, id, 60_000), / outcome="analysis failed" .* failure=unusable-answer modelCalls=4$/);
  });

  for (const [status, kind] of [['SIM INVALID KEY', 'rejected-400'], ['SIM UNKNOWN MODEL', 'rejected-404']]) {
    t.test(`AC5.4: ${status} ends after one call`, async () => {
      const notification = simulate(status);
      const id = await notify(server, notification);
      assert.match(await finalLine(worker, id), new RegExp(` outcome="analysis failed" .* failure=${kind} modelCalls=1$`));
      await sleep(6_000);
      assert.equal(callsFor(notification).length, 1);
    });
  }

  t.test('AC5.5: other jobs are processed while failed ones wait', async () => {
    const waiting = await Promise.all(Array.from({ length: 8 }, () => notify(server, simulate('SIM 429'))));
    await waitFor(() => waiting.every((id) => linesFor(worker, id).length > 0), 'the first failures', 60_000);
    const start = Date.now();
    await finalLine(worker, await notify(server, { ...VALID, amount: 79.5 }));
    assert.ok(Date.now() - start < 3_000);
  });
});

test('BR11, QR3: analysed jobs and finished updates leave Redis, and nothing private is on a console', () => {
  assert.doesNotMatch(redis.dump(), /All fields look ordinary|"value":"77\.5"/);
  // Only the update lines show the transaction ID (AC8.1).
  const output = (worker.output.stdout + worker.output.stderr).replace(/(outcome="order unchanged" .*transactionId=)"tx-secret-1"/g, '$1');
  assert.doesNotMatch(output, /tx-secret|4111|Jane|test-.*-key|SECRET/);
});

test('AC4.5, AC6.4: a normal stop finishes the call in progress and sends its record', async () => {
  const notification = simulate('SIM SLOW');
  const id = await notify(server, notification);
  await waitFor(() => callsFor(notification).length === 1, 'the call');
  await worker.stop();
  assert.equal(worker.child.exitCode, 0);
  assert.match(linesFor(worker, id)[0], / outcome=analysed .* modelCalls=1$/);
  assert.equal(gemini.records.filter((r) => r['langfuse.session.id'] === id).length, 1);
});
