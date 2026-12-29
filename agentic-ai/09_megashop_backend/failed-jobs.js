// Lists the jobs that ended as "analysis failed" or "update failed" in the last 7 days (AC5.7, AC8.6).
import { Queue } from 'bullmq';
import { connectRedis, QUEUE_NAME, REFUND_QUEUE_NAME, UPDATE_QUEUE_NAME } from './queue.js';

const redis = connectRedis({ retryStrategy: () => null, maxRetriesPerRequest: 0 });
const queues = [QUEUE_NAME, UPDATE_QUEUE_NAME, REFUND_QUEUE_NAME].map((name) =>
  new Queue(name, { connection: redis }).on('error', () => {}),
);
try {
  const jobs = (await Promise.all(queues.map((queue) => queue.getFailed()))).flat();
  for (const job of jobs) {
    console.log(`time=${new Date(job.finishedOn).toISOString()} receiptId=${job.id} failure=${job.failedReason}`);
  }
  console.log(`${jobs.length} failed job(s).`);
} catch {
  console.error('Cannot list failed jobs: Redis is not available.');
  process.exitCode = 1;
}
redis.disconnect();
