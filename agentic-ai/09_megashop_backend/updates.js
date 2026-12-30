// Applies analysed notifications to their orders, refunds only after a person agreed (S8, S9).
import { UnrecoverableError, WaitingError } from 'bullmq';
import { formatField, quote, writeEvent } from './console.js';

// BR12. The risk level plays no part (BR2, D18).
const UPDATES = {
  PAID: { from: 'Awaiting payment', to: 'Paid' },
  REFUNDED: { from: 'Paid', to: 'Refunded', needsApproval: true },
};

export function findUpdate({ status }) {
  return status.state === 'text' ? UPDATES[status.value.trim().toUpperCase()] : undefined;
}

// Returns the function that processes one queued update. It may run several times for the same job, so each
// finished step is stored with the job and not repeated.
// `stopping` is the AbortSignal that ends an open question when the Worker stops.
export function createUpdater({ orders, telemetry, terminal, stopping }) {
  return async function processUpdate(job, token) {
    const update = findUpdate(job.data.fields);
    const { transactionId } = job.data.fields;
    try {
      if (update.needsApproval) {
        if (!job.data.decision && !(await decide(job, token, update))) return;
        if (!job.data.recorded) {
          await telemetry.recordDecision({ receiptId: job.id, traceId: job.data.traceId, ...job.data.decision });
          await job.updateData({ ...job.data, recorded: true });
        }
        if (job.data.decision.value !== 'success') return;
      }
      const orderId = isUsable(transactionId) && (await orders.changeStatus(transactionId.value, update.from, update.to));
      if (orderId) await writeEvent('"order updated"', job.id, `${describeOrder(orderId, transactionId)} status=${quote(update.to)}`);
      else await checkOrder(job, update);
    } catch (err) {
      if (err instanceof WaitingError) throw err;
      await retryLater(job, err);
    }
  };

  // Asks the operator and stores the answer. Returns false if there is nothing to decide.
  async function decide(job, token, update) {
    const order = await checkOrder(job, update);
    if (!order) return false;
    const { fields, riskLevel, reason } = job.data;
    const describe = () =>
      writeEvent(
        '"approval requested"',
        job.id,
        `${describeOrder(order.orderId, fields.transactionId)} amount=${formatField(fields.amount)} ` +
          `currency=${formatField(fields.currency)} riskLevel=${riskLevel} reason=${quote(reason)}`,
      );
    let approved;
    try {
      approved = await terminal.ask(describe, stopping);
    } catch (err) {
      if (!stopping.aborted) throw err;
      await job.moveToWait(token); // asked again at the next start (AC9.8)
      throw new WaitingError();
    }
    // Stored before anything else happens, so the answer is never asked for twice.
    const decision = { value: approved ? 'success' : 'failure', decidedAt: new Date().toISOString() };
    await job.updateData({ ...job.data, decision });
    await writeEvent(approved ? '"refund approved"' : '"refund rejected"', job.id, describeOrder(order.orderId, fields.transactionId));
    return true;
  }

  // Returns the order if the update is possible. Otherwise writes why not (AC8.2).
  async function checkOrder(job, update) {
    const { transactionId } = job.data.fields;
    const order = isUsable(transactionId) ? await orders.find(transactionId.value) : undefined;
    if (order?.status === update.from) return order;
    let reason = `transaction ID ${transactionId.state}`;
    if (order) reason = `order is ${order.status}, not ${update.from}`;
    else if (isUsable(transactionId)) reason = 'no order has this transaction ID';
    const orderId = order ? `orderId=${quote(order.orderId)} ` : '';
    await writeEvent('"order unchanged"', job.id, `${orderId}transactionId=${formatField(transactionId)} reason=${quote(reason)}`);
    return undefined;
  }
}

const isUsable = ({ state }) => state === 'text' || state === 'number';

const describeOrder = (orderId, transactionId) => `orderId=${quote(orderId)} transactionId=${formatField(transactionId)}`;

// BullMQ repeats the job as UPDATE_OPTIONS says (BR13). Only the error's code or name is shown (QR3).
async function retryLater(job, err) {
  const failure = `failure=database-error error=${err.code ?? err.name}`;
  if (job.attemptsMade + 1 >= job.opts.attempts) {
    await writeEvent('"update failed"', job.id, failure);
    throw new UnrecoverableError('database-error');
  }
  if (job.attemptsMade === 0) await writeEvent('"update delayed"', job.id, failure);
  throw new Error('database-error');
}
