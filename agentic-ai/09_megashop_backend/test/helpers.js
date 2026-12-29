// Runs the real services as separate processes, against a real Redis in Docker, and captures their consoles
// as an operator would see them.
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { Queue } from 'bullmq';
import { QUEUE_NAME } from '../queue.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const REDIS_IMAGE = 'redis:8.12.2-alpine'; // these are the ones in docker-compose.yml
const POSTGRES_IMAGE = 'postgres:18.7-alpine';
export const PATH = '/webhooks/payments';

// With --test-force-exit, a failed test cannot leave its processes behind or hang the run.
const children = [];
const containers = [];
process.once('exit', () => {
  children.forEach((child) => child.kill('SIGKILL'));
  containers.forEach((name) => docker('rm', '-f', '-v', name));
});

const docker = (...args) => execFileSync('docker', args, { stdio: 'pipe', encoding: 'utf8' });

export async function waitFor(check, what, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const result = await check();
    if (result) return result;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(25);
  }
}

export async function freePort() {
  const probe = createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const { port } = probe.address();
  probe.close();
  await once(probe, 'close');
  return port;
}

// A Redis of its own for each test file, on a fixed port so that it can be stopped and started again.
export async function startRedis({ started = true } = {}) {
  const port = await freePort();
  const name = `megashop-test-redis-${port}`;
  containers.push(name);
  docker('create', '--name', name, '-p', `127.0.0.1:${port}:6379`, REDIS_IMAGE, 'redis-server', '--appendonly', 'yes');
  const cli = (...args) => docker('exec', name, 'redis-cli', ...args).trim();
  const ready = () =>
    waitFor(() => {
      try {
        return cli('ping') === 'PONG';
      } catch {
        return false;
      }
    }, 'Redis');
  const redis = {
    url: `redis://127.0.0.1:${port}`,
    cli,
    async start() {
      docker('start', name);
      await ready();
    },
    stop: () => docker('stop', name),
    pause: () => docker('pause', name),
    unpause: () => docker('unpause', name),
    // Everything stored in Redis, to check what it does and does not hold.
    dump: () => cli('--scan').split('\n').filter(Boolean).map((key) => {
      const read = { string: ['get'], hash: ['hgetall'], list: ['lrange', '0', '-1'], zset: ['zrange', '0', '-1'], stream: ['xrange', '-', '+'], set: ['smembers'] };
      const [command, ...args] = read[cli('type', key)];
      return `${key} ${cli(command, key, ...args)}`;
    }).join('\n'),
    queue: (name = QUEUE_NAME) => new Queue(name, { connection: { url: `redis://127.0.0.1:${port}` } }),
  };
  if (started) await redis.start();
  return redis;
}

// An order database of its own, created by the files in db/, also on a fixed port.
export async function startPostgres() {
  const port = await freePort();
  const name = `megashop-test-postgres-${port}`;
  containers.push(name);
  docker(
    'run', '-d', '--name', name, '-p', `127.0.0.1:${port}:5432`, '-v', `${ROOT}db:/docker-entrypoint-initdb.d:ro`,
    '-e', 'POSTGRES_USER=megashop', '-e', `POSTGRES_PASSWORD=${WORKER_SETTINGS.POSTGRES_PASSWORD}`, POSTGRES_IMAGE,
  );
  // Over TCP: while the files in db/ run, only the local socket answers.
  const sql = (query) => docker('exec', '-e', `PGPASSWORD=${WORKER_SETTINGS.POSTGRES_PASSWORD}`, name, 'psql', '-h', '127.0.0.1', '-U', 'megashop', '-qtAc', query).trim();
  const ready = () =>
    waitFor(() => {
      try {
        return sql('SELECT 1') === '1';
      } catch {
        return false;
      }
    }, 'PostgreSQL', 60_000);
  await ready();
  return {
    env: { POSTGRES_PORT: String(port) },
    sql,
    statusOf: (transactionId) => sql(`SELECT status FROM orders WHERE transaction_id = '${transactionId}'`),
    addOrder: (transactionId, status) =>
      sql(`INSERT INTO orders VALUES ('order-${transactionId}', '${transactionId}', '${status}')`),
    stop: () => docker('stop', name),
    async start() {
      docker('start', name);
      await ready();
    },
  };
}

function spawnService(file, env) {
  // Only these variables are set: in particular, the webhook gets no AI or Langfuse settings (C6).
  const child = spawn(process.execPath, [ROOT + file], { env });
  children.push(child);
  const output = { stdout: '', stderr: '' };
  child.stdout.setEncoding('utf8').on('data', (chunk) => (output.stdout += chunk));
  child.stderr.setEncoding('utf8').on('data', (chunk) => (output.stderr += chunk));
  const service = {
    child,
    output,
    closed: once(child, 'close'),
    events: () => output.stdout.split('\n').filter((line) => line.startsWith('time=')),
    // Stops the service and returns every event line it wrote.
    async stop(signal = 'SIGTERM') {
      child.kill(signal);
      await service.closed;
      return service.events();
    },
  };
  return service;
}

async function untilOutput(service, pattern) {
  await waitFor(() => {
    if (service.child.exitCode !== null) throw new Error(`service did not start: ${service.output.stderr}`);
    return pattern.test(service.output.stdout + service.output.stderr);
  }, pattern);
}

export const spawnServer = (env = {}) => spawnService('server.js', { PORT: '0', ...env });

export async function startServer(redis, { waitForRedis = true } = {}) {
  const server = spawnServer({ REDIS_URL: redis.url });
  await untilOutput(server, /Listening on port \d+\n/);
  if (waitForRedis) await untilOutput(server, /Redis is available/);
  const port = Number(server.output.stdout.match(/Listening on port (\d+)/)[1]);
  return Object.assign(server, { port, url: `http://127.0.0.1:${port}` });
}

export const WORKER_SETTINGS = {
  GOOGLE_GENERATIVE_AI_API_KEY: 'test-gemini-key',
  GEMINI_MODEL: 'test-model',
  LANGFUSE_PUBLIC_KEY: 'test-public-key',
  LANGFUSE_SECRET_KEY: 'test-secret-key',
  POSTGRES_PASSWORD: 'test-postgres-key',
};

export const spawnWorker = (env = {}) => spawnService('worker.js', env);

export async function startWorker(redis, gemini, env = {}) {
  const worker = spawnWorker({
    ...WORKER_SETTINGS,
    REDIS_URL: redis.url,
    GEMINI_BASE_URL: gemini.url,
    LANGFUSE_BASE_URL: gemini.url,
    POSTGRES_PORT: '1', // no database, unless the test provides one
    ...env,
  });
  await untilOutput(worker, /Worker started/);
  return worker;
}

export const listFailedJobs = (redis) => spawnService('failed-jobs.js', { REDIS_URL: redis.url });

export function post(url, body, headers = { 'content-type': 'application/json' }) {
  return fetch(url + PATH, { method: 'POST', headers, body });
}

// Sends one notification and returns its receipt ID, read from the trace. One at a time, so that the new
// trace is certainly the one for this notification.
let previousNotify = Promise.resolve();
export function notify(server, notification) {
  const result = previousNotify.then(async () => {
    const before = server.events().length;
    const res = await post(server.url, JSON.stringify(notification));
    if (res.status !== 200) throw new Error(`webhook answered ${res.status}`);
    await waitFor(() => server.events().length > before, 'the trace');
    return server.events()[before].match(/receiptId=(\S+)/)[1];
  });
  previousNotify = result.catch(() => {});
  return result;
}

export const linesFor = (worker, receiptId) => worker.events().filter((line) => line.includes(`receiptId=${receiptId}`));

export const isFinal = (line) => /outcome=(analysed|"analysis failed") /.test(line);

export const finalLine = (worker, receiptId, timeoutMs) =>
  waitFor(() => linesFor(worker, receiptId).find(isFinal), `the result of ${receiptId}`, timeoutMs);
