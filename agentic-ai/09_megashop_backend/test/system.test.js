// S7 and DoD 4: the real containers from docker-compose.yml, with the simulated Gemini and Langfuse.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { composeProject } from './compose.js';
import { waitFor } from './helpers.js';

const { port, compose, logs, send, accepted, receiptIdOf, inspect } = await composeProject('megashop-system-test');
const PAID = { transactionId: 'tx-1', status: 'PAID', amount: 12.5, currency: 'EUR' };

const resultOf = (receiptId) =>
  waitFor(async () => (await logs('worker')).split('\n').find((l) => l.includes(receiptId) && /outcome=(analysed|"analysis failed")/.test(l)), 'the result', 60_000);

before(() => compose(['up', '-d', '--build']));
after(() => compose(['down', '-v', '-t', '5'])); // only this test's own project and volume

test('AC7.1, DoD 4: four containers analyse a notification, and private fields appear nowhere', async () => {
  await accepted({ ...PAID, transactionId: 'first', cardNumber: '4111111111111111', customerName: 'Jane Synthetic' });
  assert.match(await resultOf(await receiptIdOf('first')), / outcome=analysed .* modelCalls=1/);
  const services = (await compose(['ps', '--services', '--status', 'running'])).split('\n');
  for (const service of ['webhook', 'worker', 'redis', 'postgres']) assert.ok(services.includes(service), service);
  assert.doesNotMatch(await compose(['logs']), /4111|Jane|cardNumber|customerName|test-.*-key/);
});

test('AC7.5, C6: only the webhook is published, on this machine only, and it has no AI, Langfuse, or database settings', async () => {
  assert.deepEqual(await inspect('webhook', '.NetworkSettings.Ports'), { '3000/tcp': [{ HostIp: '127.0.0.1', HostPort: String(port) }] });
  for (const service of ['worker', 'redis', 'postgres']) {
    const published = Object.values(await inspect(service, '.NetworkSettings.Ports')).filter(Boolean);
    assert.deepEqual(published, [], service);
  }
  assert.doesNotMatch(JSON.stringify(await inspect('webhook', '.Config.Env')), /GOOGLE|GEMINI|LANGFUSE|POSTGRES/);
  assert.equal(await inspect('webhook', '.Config.User'), 'node');
});

test('AC3.5, AC3.2, QR5: waiting jobs survive an abrupt Redis stop and a stop and start of everything', async () => {
  await compose(['stop', 'worker']);
  const names = ['waiting-1', 'waiting-2', 'waiting-3'];
  for (const transactionId of names) assert.equal(await send({ ...PAID, transactionId }), 200);
  const ids = await Promise.all(names.map(receiptIdOf));
  await sleep(1_500); // QR5 allows the last second to be lost
  await compose(['kill', 'redis']);
  await compose(['down']); // removes the containers, keeps the volume
  await compose(['up', '-d']);
  for (const id of ids) assert.match(await resultOf(id), / outcome=analysed /);
});

test('AC7.3, AC3.3: both services recover when Redis stops and returns, without being restarted', async () => {
  const startedAt = await Promise.all(['webhook', 'worker'].map((s) => inspect(s, '.State.StartedAt')));
  await compose(['stop', 'redis']);
  const start = Date.now();
  assert.equal(await send(PAID), 503);
  assert.ok(Date.now() - start < 1_000);
  await sleep(5_000);
  await compose(['start', 'redis']);
  const returned = Date.now();
  await accepted({ ...PAID, transactionId: 'after-outage' });
  await resultOf(await receiptIdOf('after-outage'));
  assert.ok(Date.now() - returned < 30_000);
  assert.deepEqual(await Promise.all(['webhook', 'worker'].map((s) => inspect(s, '.State.StartedAt'))), startedAt);
});

test('AC7.2: the webhook and the Worker start before Redis and work once it is there', async () => {
  await compose(['stop']);
  await compose(['up', '-d', '--no-deps', 'webhook', 'worker', 'fake-gemini']);
  await waitFor(async () => (await send(PAID)) === 503, '503', 15_000);
  await sleep(5_000);
  await compose(['start', 'redis']);
  const available = Date.now();
  await accepted({ ...PAID, transactionId: 'late-redis' });
  await resultOf(await receiptIdOf('late-redis'));
  assert.ok(Date.now() - available < 30_000);
});

test('AC7.4: without a required setting the Worker stops and names it, and the webhook goes on', async () => {
  await compose(['up', '-d', '--no-deps', 'worker'], { GEMINI_MODEL: '', POSTGRES_PASSWORD: '' });
  await waitFor(async () => (await inspect('worker', '.State.Status')) === 'exited', 'the Worker to stop', 30_000);
  assert.match(await logs('worker'), /Cannot start: missing setting GEMINI_MODEL, POSTGRES_PASSWORD\./);
  assert.equal(await send({ ...PAID, transactionId: 'worker-down' }), 200);
  await compose(['up', '-d', 'worker']);
  await resultOf(await receiptIdOf('worker-down'));
});

test('A normal stop ends the webhook and the Worker with exit code 0', async () => {
  await compose(['stop']);
  assert.equal(await inspect('webhook', '.State.ExitCode'), 0);
  assert.equal(await inspect('worker', '.State.ExitCode'), 0);
});
