// MegaShop Worker: takes notifications from the Redis queue and has Gemini assess each one.
// The result is advisory (spec BR2): nothing may act on it.
import { Queue, UnrecoverableError, Worker } from 'bullmq';
import { cutText, quote, writeEvent } from './console.js';
import { CallError, callGemini, describeForModel, readAssessment } from './gemini.js';
import { connectRedis, MAX_CALLS, QUEUE_NAME } from './queue.js';
import { startTelemetry } from './telemetry.js';

const REQUIRED_SETTINGS = [
  'GOOGLE_GENERATIVE_AI_API_KEY',
  'GEMINI_MODEL',
  'LANGFUSE_PUBLIC_KEY',
  'LANGFUSE_SECRET_KEY',
  'LANGFUSE_BASE_URL',
];
const RETRY_WAITS_MS = [5_000, 10_000, 20_000]; // BR9: before the second, third, and fourth calls
const MAX_STATED_WAIT_MS = 60_000; // BR9
const MAX_REASON_LENGTH = 300; // BR4
const FAILED_JOB_RETENTION_MS = 7 * 24 * 60 * 60 * 1000; // BR11
const CLEANUP_INTERVAL_MS = 60 * 60 * 1000;
const CONCURRENCY = 5; // a slow call does not hold up other jobs
const STOP_GRACE_MS = 35_000; // longer than one model call; Compose allows 60 seconds

// --- Analysis ----------------------------------------------------------------

// Makes at most one model call each time the job is started, so BullMQ's persistent count of starts is
// also the count of calls, including any cut short by a crash (BR9).
async function analyse(job) {
  const receiptId = job.id;
  const callNumber = job.attemptsStarted;
  if (callNumber > MAX_CALLS) return giveUp(receiptId, 'interrupted', MAX_CALLS);

  let assessment;
  try {
    const input = describeForModel(job.data.fields);
    assessment = await telemetry.record({ receiptId, callNumber, input }, async (recordAnswer) => {
      const answer = await callGemini(input);
      recordAnswer(answer);
      return readAssessment(answer.text);
    });
  } catch (err) {
    const kind = err instanceof CallError ? err.message : 'internal-error';
    if (!err.temporary || callNumber >= MAX_CALLS) return giveUp(receiptId, kind, callNumber);
    return retryLater(receiptId, err, callNumber);
  }

  // Before the job leaves the queue, so a crash in between repeats the line instead of losing it (BR10).
  const reason = quote(cutText(assessment.reason, MAX_REASON_LENGTH));
  await writeEvent('analysed', receiptId, `riskLevel=${assessment.riskLevel} reason=${reason} modelCalls=${callNumber}`);
}

async function giveUp(receiptId, kind, calls) {
  await writeEvent('"analysis failed"', receiptId, `failure=${kind} modelCalls=${calls}`);
  throw new UnrecoverableError(kind); // BullMQ keeps the job as failed, with this reason
}

// The job waits in Redis, not in this process, so other jobs go on (AC5.5).
async function retryLater(receiptId, err, callNumber) {
  err.waitMs = Math.max(RETRY_WAITS_MS[callNumber - 1], Math.min(err.retryAfterMs, MAX_STATED_WAIT_MS));
  const nextCall = new Date(Date.now() + err.waitMs).toISOString();
  await writeEvent('"will retry"', receiptId, `failure=${err.message} nextCall=${nextCall} modelCalls=${callNumber}`);
  throw err;
}

// --- Process -----------------------------------------------------------------

function checkSettings() {
  const missing = REQUIRED_SETTINGS.filter((name) => !process.env[name]);
  if (missing.length > 0) {
    console.error(`Cannot start: missing setting ${missing.join(', ')}.`);
    process.exit(1);
  }
  if (!URL.canParse(process.env.LANGFUSE_BASE_URL)) {
    console.error('Cannot start: LANGFUSE_BASE_URL must be a full address, such as https://cloud.langfuse.com.');
    process.exit(1);
  }
}

checkSettings();
const telemetry = startTelemetry();
const redis = connectRedis({ maxRetriesPerRequest: null }); // commands wait for Redis to return

const worker = new Worker(QUEUE_NAME, analyse, {
  connection: redis,
  concurrency: CONCURRENCY,
  // A job whose Worker died becomes available when its 30-second lock expires, and the next check finds it:
  // within 60 seconds (AC4.5), and never before the longest BR9 wait has passed.
  lockDuration: 30_000,
  stalledInterval: 10_000,
  // By default BullMQ fails a job after its second interruption without running `analyse`, which would
  // lose the result line. `analyse` itself ends such a job.
  maxStalledCount: Number.MAX_SAFE_INTEGER,
  runRetryDelay: 2_000, // AC7.3
  settings: {
    backoffStrategy: (attempt, type, err) => err.waitMs ?? RETRY_WAITS_MS.at(-1),
  },
});
// Connection problems are reported by connectRedis. Anything else is shown by name only (QR3).
worker.on('error', (err) => {
  if (redis.status === 'ready') {
    console.error(`time=${new Date().toISOString()} event="queue error" error=${err.code ?? err.name}`);
  }
});

const queue = new Queue(QUEUE_NAME, { connection: redis });
queue.on('error', () => {});
const removeOldFailures = () => queue.clean(FAILED_JOB_RETENTION_MS, 0, 'failed').catch(() => {});
removeOldFailures();
setInterval(removeOldFailures, CLEANUP_INTERVAL_MS).unref();

console.error('Worker started.');

// Take no new jobs, let the calls in progress finish, send their records to Langfuse, then exit.
// A job that does not finish in time stays in Redis and is picked up at the next start.
async function stop() {
  const grace = new Promise((resolve) => setTimeout(resolve, STOP_GRACE_MS));
  await Promise.race([worker.close(), grace]);
  await telemetry.stop();
  process.exit(0);
}
process.once('SIGTERM', stop);
process.once('SIGINT', stop);
