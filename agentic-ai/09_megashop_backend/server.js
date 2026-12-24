// MegaShop bank payment webhook: trace each notification to the console, then acknowledge it.
// The sender is NOT verified (spec W1): do not expose publicly or connect to a live bank.
import { randomUUID } from 'node:crypto';
import express from 'express';

const WEBHOOK_PATH = '/webhooks/payments';
const DEFAULT_PORT = '3000';
const MAX_BODY_BYTES = 102_400; // BR5
const MAX_TEXT_LENGTH = 100; // BR4
const STOP_GRACE_MS = 5_000; // below the 10 seconds Docker allows before killing the process
const TRACED_FIELDS = ['transactionId', 'status', 'amount', 'currency']; // BR3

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

// --- Trace -------------------------------------------------------------------

// Resolves once the line is written and rejects if it cannot be. console.log would hide the failure,
// and BR1 forbids answering 200 without a trace.
function writeTrace(req, outcome, details) {
  const line = `time=${new Date().toISOString()} outcome=${outcome} receiptId=${req.receiptId} ${details}\n`;
  return new Promise((resolve, reject) => {
    process.stdout.write(line, (err) => (err ? reject(err) : resolve()));
  });
}

// Received text is always quoted, so it cannot be confused with the [bracketed] markers.
function formatField(value) {
  if (value === undefined || value === null) return '[not provided]';
  if (JSON.isRawJSON(value)) return value.rawJSON;
  if (typeof value === 'number') return String(value);
  if (typeof value !== 'string') return '[invalid]';
  const text = [...value].slice(0, MAX_TEXT_LENGTH).join('');
  // JSON.stringify leaves some control, invisible, and line-separator characters unescaped.
  return JSON.stringify(text).replace(
    /[\p{C}\p{Zl}\p{Zp}]/gu,
    (char) => `\\u{${char.codePointAt(0).toString(16)}}`,
  );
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
  const fields = TRACED_FIELDS.map((name) => `${name}=${formatField(notification[name])}`);
  await writeTrace(req, 'received', fields.join(' ')); // before answering: AC1.3, D3
  res.type('text/plain').send('OK');
}

async function refuse(err, req, res, next) {
  const reason = REFUSALS[err.status];
  if (!reason) throw err;
  await writeTrace(req, 'refused', `reason="${reason}"`);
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

// writeTrace reports a failed write to its caller; without a listener the same failure would also
// stop the process.
process.stdout.on('error', () => {});
process.stderr.on('error', () => {});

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
  server.close();
  setInterval(() => server.closeIdleConnections(), 50).unref();
  setTimeout(() => server.closeAllConnections(), STOP_GRACE_MS).unref();
}
process.once('SIGTERM', stop);
process.once('SIGINT', stop);
