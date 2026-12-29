// S7 and DoD 4: the real containers from docker-compose.yml, with the simulated Gemini and Langfuse.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { after, before, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { freePort, post, waitFor, WORKER_SETTINGS } from './helpers.js';

const run = promisify(execFile);
const ROOT = fileURLToPath(new URL('..', import.meta.url));
const port = await freePort();
const url = `http://127.0.0.1:${port}`;
// These take precedence over the values in .env, so no real key is used.
const env = { ...process.env, ...WORKER_SETTINGS, LANGFUSE_BASE_URL: 'http://fake-gemini:8080', MODE: '', PORT: String(port) };

const FILES = ['-f', 'docker-compose.yml', '-f', 'test/docker-compose.simulated-gemini.yml'];
async function compose(args, extraEnv) {
  const { stdout } = await run('docker', ['compose', '-p', 'megashop-system-test', ...FILES, ...args], {
    cwd: ROOT, env: { ...env, ...extraEnv }, maxBuffer: 50_000_000,
  });
  return stdout;
}
const logs = (service) => compose(['logs', '--no-log-prefix', service]);
const send = (notification) => post(url, JSON.stringify(notification)).then((res) => res.status, () => 0);
const accepted = (notification) => waitFor(async () => (await send(notification)) === 200, '200 OK', 30_000);
const PAID = { transactionId: 'tx-1', status: 'PAID', amount: 12.5, currency: 'EUR' };

async function receiptIdOf(transactionId) {
  const line = (await logs('webhook')).split('\n').findLast((l) => l.includes('outcome=received') && l.includes(`"${transactionId}"`));
  return line.match(/receiptId=(\S+)/)[1];
}
const resultOf = (receiptId) =>
  waitFor(async () => (await logs('worker')).split('\n').find((l) => l.includes(receiptId) && /outcome=(analysed|"analysis failed")/.test(l)), 'the result', 60_000);
async function inspect(service, format) {
  const id = (await compose(['ps', '-aq', service])).trim();
  return JSON.parse((await run('docker', ['inspect', '-f', `{{json ${format}}}`, id])).stdout);
}

before(() => compose(['up', '-d', '--build']));
after(() => compose(['down', '-v', '-t', '5'])); // only this test's own project and volume

test('AC7.1, DoD 4: three containers analyse a notification, and private fields appear nowhere', async () => {
  await accepted({ ...PAID, transactionId: 'first', cardNumber: '4111111111111111', customerName: 'Jane Synthetic' });
  assert.match(await resultOf(await receiptIdOf('first')), / outcome=analysed .* modelCalls=1/);
  const services = (await compose(['ps', '--services', '--status', 'running'])).split('\n');
  for (const service of ['webhook', 'worker', 'redis']) assert.ok(services.includes(service), service);
  assert.doesNotMatch(await compose(['logs']), /4111|Jane|cardNumber|customerName|test-.*-key/);
});

test('AC7.5, C6: only the webhook is published, on this machine only, and it has no AI or Langfuse settings', async () => {
  assert.deepEqual(await inspect('webhook', '.NetworkSettings.Ports'), { '3000/tcp': [{ HostIp: '127.0.0.1', HostPort: String(port) }] });
  for (const service of ['worker', 'redis']) {
    const published = Object.values(await inspect(service, '.NetworkSettings.Ports')).filter(Boolean);
    assert.deepEqual(published, [], service);
  }
  assert.doesNotMatch(JSON.stringify(await inspect('webhook', '.Config.Env')), /GOOGLE|GEMINI|LANGFUSE/);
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
  await compose(['up', '-d', 'worker'], { GEMINI_MODEL: '' });
  await waitFor(async () => (await inspect('worker', '.State.Status')) === 'exited', 'the Worker to stop', 30_000);
  assert.match(await logs('worker'), /Cannot start: missing setting GEMINI_MODEL\./);
  assert.equal(await send({ ...PAID, transactionId: 'worker-down' }), 200);
  await compose(['up', '-d', 'worker']);
  await resultOf(await receiptIdOf('worker-down'));
});

test('A normal stop ends the webhook and the Worker with exit code 0', async () => {
  await compose(['stop']);
  assert.equal(await inspect('webhook', '.State.ExitCode'), 0);
  assert.equal(await inspect('worker', '.State.ExitCode'), 0);
});
