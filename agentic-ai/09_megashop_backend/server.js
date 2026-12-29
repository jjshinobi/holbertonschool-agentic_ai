// MegaShop bank payment webhook: queue each notification for the Worker, trace it to the console, then
// acknowledge it.
// The sender is NOT verified (spec W1): do not expose publicly or connect to a live bank.
import { randomUUID } from 'node:crypto';
import { Queue } from 'bullmq';
import express from 'express';
import { cutText, quote, writeEvent } from './console.js';
import { connectRedis, JOB_OPTIONS, QUEUE_NAME } from './queue.js';

const WEBHOOK_PATH = '/webhooks/payments';
const DEFAULT_PORT = '3000';
const MAX_BODY_BYTES = 102_400; // BR5
const MAX_TEXT_LENGTH = 100; // BR4
const QUEUE_TIMEOUT_MS = 500; // AC3.3: the 503 must be sent within 1 second
const STOP_GRACE_MS = 5_000; // below the 10 seconds Docker allows before killing the process
const KEPT_FIELDS = ['transactionId', 'status', 'amount', 'currency']; // BR3

// Fixed texts only: parser error messages can quote the request's content (AC2.5, AC2.6).
const REFUSALS = {
  400: 'content is not a readable JSON object',
  413: 'content is too large',
  415: 'content type is not supported',
};

class Refusal extends Error {
  constructor(status) {
    super(REFUSALS[status]);
    this.status = status;
  }
}

// --- Fields ------------------------------------------------------------------

// The form in which a BR3 field is queued: its state and, only if it is usable, its value.
function describeField(value) {
  if (value === undefined || value === null) return { state: 'not provided' };
  if (JSON.isRawJSON(value)) return { state: 'number', value: value.rawJSON };
  if (typeof value === 'number') return { state: 'number', value: String(value) };
  if (typeof value !== 'string') return { state: 'invalid' };
  return { state: 'text', value: cutText(value, MAX_TEXT_LENGTH) };
}

// Received text is always quoted, so it cannot be confused with the [bracketed] markers.
function formatField({ state, value }) {
  if (state === 'number') return value;
  return state === 'text' ? quote(value) : `[${state}]`;
}

// --- Queue -------------------------------------------------------------------

// Commands fail at once while Redis is away. Otherwise they would run when it returns, although the bank
// was already told 503 and will send the notification again.
const redis = connectRedis({
  enableOfflineQueue: false,
  autoResendUnfulfilledCommands: false,
  maxRetriesPerRequest: 0,
});
let queue;

// Resolves to true only once Redis has accepted the job.
async function enqueue(receiptId, fields) {
  if (redis.status !== 'ready') return false;
  queue ??= new Queue(QUEUE_NAME, { connection: redis }).on('error', () => {});
  const used = queue;
  let timer;
  const timeout = new Promise((resolve, reject) => {
    timer = setTimeout(() => reject(new Error('queue timeout')), QUEUE_TIMEOUT_MS);
  });
  try {
    const receivedAt = new Date().toISOString();
    await Promise.race([
      used.add('analyse', { receivedAt, fields }, { ...JOB_OPTIONS, jobId: receiptId }),
      timeout,
    ]);
    return true;
  } catch {
    // Start afresh: a Queue whose first contact with Redis failed never recovers, and a connection that
    // does not respond must not keep collecting jobs.
    if (queue === used) {
      queue = undefined;
      redis.disconnect(true);
    }
    return false;
  } finally {
    clearTimeout(timer);
  }
}

// --- Webhook -----------------------------------------------------------------

function requireJson(req, res, next) {
  const mediaType = req.headers['content-type']?.split(';')[0].trim().toLowerCase();
  next(mediaType === 'application/json' ? undefined : new Refusal(415));
}

function parseNotification(text) {
  let notification;
  try {
    notification = JSON.parse(text);
  } catch {
    throw new Refusal(400);
  }
  if (typeof notification !== 'object' || notification === null || Array.isArray(notification)) {
    throw new Refusal(400);
  }
  return keepNumbersAsSent(text, notification);
}

// A long numeric ID loses digits as a JavaScript number, so parse again keeping each number's source.
function keepNumbersAsSent(text, notification) {
  try {
    return JSON.parse(text, (key, value, { source }) =>
      typeof value === 'number' ? JSON.rawJSON(source) : value,
    );
  } catch {
    // Valid JSON nested too deeply for a reviver. It must still be acknowledged (AC1.1).
    return notification;
  }
}

async function receiveNotification(req, res) {
  const notification = parseNotification(req.body);
  const fields = Object.fromEntries(KEPT_FIELDS.map((name) => [name, describeField(notification[name])]));
  const details = KEPT_FIELDS.map((name) => `${name}=${formatField(fields[name])}`).join(' ');

  // Queue, then trace, then answer (D3, D8).
  const queued = await enqueue(req.receiptId, fields);
  await writeEvent(queued ? 'received' : '"not queued"', req.receiptId, details);
  if (queued) res.type('text/plain').send('OK');
  else res.status(503).type('text/plain').send('temporarily unavailable');
}

async function refuse(err, req, res, next) {
  const reason = REFUSALS[err.status];
  if (!reason) throw err;
  await writeEvent('refused', req.receiptId, `reason="${reason}"`);
  res.status(err.status).type('text/plain').send(reason);
}

// Unexpected fault. Only the error's code or name is logged: its message could hold content (QR3).
function fail(err, req, res, next) {
  console.error(
    `time=${new Date().toISOString()} outcome=failed receiptId=${req.receiptId} error=${err.code ?? err.name}`,
  );
  res.status(500).type('text/plain').send('internal error');
}

const app = express();
app.disable('x-powered-by');
app.enable('case sensitive routing'); // AC2.8: any other path is a 404
app.enable('strict routing');

app.post(
  WEBHOOK_PATH,
  (req, res, next) => {
    req.receiptId = randomUUID(); // BR6
    next();
  },
  requireJson,
  // Read as text, not express.json(), which turns an empty body into {} (AC2.1).
  express.text({ type: () => true, limit: MAX_BODY_BYTES }),
  receiveNotification,
);
app.use((req, res) => {
  res.status(404).type('text/plain').send('not found');
});
app.use(refuse);
app.use(fail);

// --- Process -----------------------------------------------------------------

function readPort() {
  const value = process.env.PORT ?? DEFAULT_PORT;
  if (!/^\d{1,5}$/.test(value) || Number(value) > 65_535) {
    console.error('Cannot start: PORT must be a whole number from 0 to 65535.');
    process.exit(1);
  }
  return Number(value);
}

const server = app.listen(readPort(), (err) => {
  if (err) {
    console.error(`Cannot start: ${err.message}`);
    process.exit(1);
  }
  console.log(`Listening on port ${server.address().port}`);
});

// Stop accepting connections, finish the requests in progress, then exit. Connections left open by the
// sender must not delay the exit: idle ones are closed at once, unfinished ones after the grace period.
function stop() {
  server.close(() => redis.disconnect());
  setInterval(() => server.closeIdleConnections(), 50).unref();
  setTimeout(() => server.closeAllConnections(), STOP_GRACE_MS).unref();
}
process.once('SIGTERM', stop);
process.once('SIGINT', stop);
