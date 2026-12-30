// Lists the jobs that ended as "analysis failed" in the last 7 days (AC5.7).
import { Queue } from 'bullmq';
import { connectRedis, QUEUE_NAME } from './queue.js';

const redis = connectRedis({ retryStrategy: () => null, maxRetriesPerRequest: 0 });
const queue = new Queue(QUEUE_NAME, { connection: redis });
queue.on('error', () => {});
try {
  const jobs = await queue.getFailed();
  for (const job of jobs) {
    console.log(`time=${new Date(job.finishedOn).toISOString()} receiptId=${job.id} failure=${job.failedReason}`);
  }
  console.log(`${jobs.length} failed job(s).`);
} catch {
  console.error('Cannot list failed jobs: Redis is not available.');
  process.exitCode = 1;
}
redis.disconnect();
