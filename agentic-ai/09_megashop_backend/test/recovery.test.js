// S4 to S7: the Worker when it, Redis, or Langfuse is interrupted. Each test has its own Redis and services,
// so they run at the same time.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { startFakeGemini } from './fake-gemini.js';
import {
  finalLine, notify, spawnWorker, startRedis, startServer, startWorker, waitFor, WORKER_SETTINGS,
} from './helpers.js';

const notificationWith = (status) => ({ transactionId: 'tx-1', status, amount: 12.5, currency: 'EUR' });

async function setUp(t) {
  const [redis, gemini] = await Promise.all([startRedis(), startFakeGemini()]);
  const server = await startServer(redis);
  t.after(() => {
    gemini.close();
    return server.stop();
  });
  return { redis, gemini, server };
}

describe('Interruptions', { concurrency: true }, () => {
  test('AC4.5, BR9: a job cut short by a kill is picked up within 60 seconds, and the lost call counts', async (t) => {
    const { redis, gemini, server } = await setUp(t);
    let worker = await startWorker(redis, gemini);
    const id = await notify(server, notificationWith('SIM TIMEOUT ONCE'));
    await waitFor(() => gemini.calls.length === 1, 'the first call');
    await worker.stop('SIGKILL');
    worker = await startWorker(redis, gemini);
    assert.match(await finalLine(worker, id, 60_000), / outcome=analysed .* modelCalls=2$/);
    // Even the longest BR9 wait has passed since the lost call.
    assert.ok(gemini.calls[1].at - gemini.calls[0].at >= 20_000);
    await worker.stop();
  });

  test('BR9: a job cut short every time still ends, after 4 calls', async (t) => {
    const { redis, gemini, server } = await setUp(t);
    let worker = await startWorker(redis, gemini);
    const id = await notify(server, notificationWith('SIM HANG'));
    for (let calls = 1; calls <= 4; calls += 1) {
      await waitFor(() => gemini.calls.length === calls, `call ${calls}`, 60_000);
      await worker.stop('SIGKILL');
      // The test above covers the real 30-second expiry of the lock; here it is only skipped.
      redis.cli('del', `bull:payment-notifications:${id}:lock`, 'bull:payment-notifications:stalled-check');
      worker = await startWorker(redis, gemini);
    }
    assert.match(await finalLine(worker, id, 60_000), / outcome="analysis failed" .* failure=interrupted modelCalls=4$/);
    assert.equal(gemini.calls.length, 4);
    await worker.stop();
  });

  test('AC7.2, AC7.3: starts before Redis, and works again after Redis was stopped, without a restart', async (t) => {
    const { redis, gemini, server } = await setUp(t);
    redis.stop();
    const worker = await startWorker(redis, gemini);
    for (let i = 0; i < 2; i += 1) {
      await sleep(3_000);
      await redis.start();
      const started = Date.now();
      const id = await waitFor(() => notify(server, notificationWith('PAID')).catch(() => null), 'the webhook', 30_000);
      assert.match(await finalLine(worker, id, 30_000), / outcome=analysed /);
      assert.ok(Date.now() - started < 30_000);
      if (i === 0) redis.stop();
    }
    await worker.stop();
  });

  test('AC6.3: with Langfuse unreachable or refusing, the result is the same and the console reports it', async (t) => {
    const { redis, gemini, server } = await setUp(t);
    for (const LANGFUSE_BASE_URL of ['http://127.0.0.1:1', `${gemini.url}/refuse`]) {
      const worker = await startWorker(redis, gemini, { LANGFUSE_BASE_URL });
      const id = await notify(server, notificationWith('PAID'));
      assert.match(await finalLine(worker, id), / outcome=analysed .* modelCalls=1$/);
      await waitFor(() => /event="Langfuse recording failed" records=1 error=\w+/.test(worker.output.stderr), 'the report', 30_000);
      await worker.stop();
      assert.doesNotMatch(worker.output.stderr, /test-.*-key|PAID/);
    }
  });

  test('AC7.4: a missing setting is named, no value is shown, and the job waits', async (t) => {
    const { redis, gemini, server } = await setUp(t);
    const id = await notify(server, notificationWith('PAID'));
    const complete = { ...WORKER_SETTINGS, LANGFUSE_BASE_URL: gemini.url };
    for (const name of Object.keys(complete)) {
      for (const value of [undefined, '']) {
        const { child, output, closed } = spawnWorker({ ...complete, REDIS_URL: redis.url, [name]: value });
        await closed;
        assert.equal(child.exitCode, 1);
        assert.equal(output.stderr, `Cannot start: missing setting ${name}.\n`);
      }
    }
    const worker = await startWorker(redis, gemini);
    await finalLine(worker, id);
    await worker.stop();
  });
});
