// The Redis queues: from the webhook to the Worker, and between the steps of the Worker.
import { Redis } from 'ioredis';

export const QUEUE_NAME = 'payment-notifications';
// Refunds have a queue of their own, so one that waits for a decision holds up nothing else (AC9.5).
export const UPDATE_QUEUE_NAME = 'order-updates';
export const REFUND_QUEUE_NAME = 'refund-approvals';
export const MAX_CALLS = 4; // BR9

const DEFAULT_REDIS_URL = 'redis://127.0.0.1:6379';

// BullMQ's settings for each job. The Worker decides the waits and when to give up.
export const JOB_OPTIONS = {
  attempts: MAX_CALLS,
  backoff: { type: 'custom' },
  removeOnComplete: true, // BR11
  removeOnFail: false, // kept for the operator (AC5.7); the Worker removes them after 7 days
};

// For both update queues. BR13: every 10 seconds for up to 1 hour.
export const UPDATE_OPTIONS = {
  attempts: 360,
  backoff: { type: 'fixed', delay: 10_000 },
  removeOnComplete: true,
  removeOnFail: false,
};

export function readRedisUrl() {
  const url = process.env.REDIS_URL ?? DEFAULT_REDIS_URL;
  if (!/^rediss?:\/\//.test(url) || !URL.canParse(url)) {
    console.error('Cannot start: REDIS_URL must be a redis:// or rediss:// address.');
    process.exit(1);
  }
  return url;
}

// Reconnects for as long as it takes, at most 2 seconds apart (AC7.2, AC7.3).
export function connectRedis(options) {
  const redis = new Redis(readRedisUrl(), {
    connectTimeout: 5_000,
    retryStrategy: (attempt) => Math.min(attempt * 200, 2_000),
    ...options,
  });
  // One line per change of state, not one per failed attempt.
  let available;
  const report = (now) => {
    if (now === available) return;
    available = now;
    console.error(now ? 'Redis is available.' : 'Redis is not available. Reconnecting until it is.');
  };
  redis.on('ready', () => report(true));
  redis.on('reconnecting', () => report(false));
  redis.on('error', () => {}); // always followed by a reconnection
  return redis;
}
