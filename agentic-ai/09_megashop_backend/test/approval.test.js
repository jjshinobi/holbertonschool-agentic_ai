// S9 and S10: refunds approved and rejected on the terminal of the real Worker container.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { composeProject } from './compose.js';
import { waitFor } from './helpers.js';

const { compose, logs, send, accepted, receiptIdOf, inspect, sql, langfuse, attach } = await composeProject('megashop-approval-test');
const refund = (transactionId) => ({ transactionId, status: 'REFUNDED', amount: 12.5, currency: 'EUR', customerName: 'Jane Synthetic' });
const statusOf = (transactionId) => sql(`SELECT status FROM orders WHERE transaction_id = '${transactionId}'`);
const addOrder = (transactionId, status) => sql(`INSERT INTO orders VALUES ('o-${transactionId}', '${transactionId}', '${status}')`);
const QUESTION = 'Apply this refund? Type y or n, then press Enter:';

let terminal;
async function requestRefund(transactionId) {
  await addOrder(transactionId, 'Paid');
  await accepted(refund(transactionId));
  return receiptIdOf(transactionId);
}
// Waits for text the terminal shows after `from`, the length of the output at an earlier moment.
const shown = (pattern, from = 0, timeoutMs = 20_000) =>
  waitFor(() => terminal.output.slice(from).match(pattern), pattern, timeoutMs);
const asked = (transactionId, from, timeoutMs) =>
  shown(new RegExp(`outcome="approval requested"[^\\n]*transactionId="${transactionId}"[^\\n]*\\r?\\n${QUESTION.replace('?', '\\?')}`), from, timeoutMs);
async function scoreFor(receiptId) {
  const found = await waitFor(async () => {
    const scores = (await langfuse('scores')).filter((score) => score.metadata.receiptId === receiptId);
    return scores.length > 0 && scores;
  }, 'the score');
  const record = await waitFor(async () => (await langfuse('records')).find((r) => r['langfuse.session.id'] === receiptId), 'the trace', 20_000);
  assert.equal(found.length, 1);
  assert.equal(found[0].traceId, record.traceId, 'on the trace of the analysis');
  assert.match(found[0].traceId, /^[0-9a-f]{32}$/);
  assert.equal(found[0].name, 'human-approval');
  assert.equal(found[0].dataType, 'CATEGORICAL');
  return found[0].value;
}

before(async () => {
  await compose(['up', '-d', '--build']);
  await waitFor(() => sql('SELECT count(*) FROM orders').catch(() => false), 'the order database', 60_000);
  await waitFor(async () => (await send({ transactionId: 'ready', status: 'OTHER' })) === 200, 'the webhook', 30_000);
  terminal = await attach('worker');
});
after(() => compose(['down', '-v', '-t', '5'])); // only this test's own project and volumes

test('AC9.1, AC9.2, AC9.4, AC9.5, AC10.1: asks, holds up nothing else, and applies the refund on y', async () => {
  await addOrder('meanwhile', 'Awaiting payment');
  const id = await requestRefund('yes');
  await asked('yes');
  assert.match(terminal.output, new RegExp(`outcome="approval requested" receiptId=${id} orderId="o-yes" transactionId="yes" amount=12\\.5 currency="EUR" riskLevel=low reason="All fields look ordinary\\."`));

  await accepted({ ...refund('meanwhile'), status: 'PAID' });
  await shown(/outcome="order updated"[^\n]*transactionId="meanwhile"/);
  for (const other of ['', 'yes', 'x', 'yy']) {
    const from = terminal.output.length;
    terminal.type(`${other}\n`);
    await asked('yes', from);
  }
  assert.equal(await statusOf('yes'), 'Paid', 'unchanged while the question is open');
  assert.doesNotMatch(terminal.output, /refund approved/);

  terminal.type(' Y \n');
  await shown(/outcome="refund approved"[^\n]*orderId="o-yes"/);
  await shown(/outcome="order updated"[^\n]*orderId="o-yes" transactionId="yes" status="Refunded"/);
  assert.equal(await statusOf('yes'), 'Refunded');
  assert.equal(await scoreFor(id), 'success');
});

test('AC9.3, AC10.2: n cancels the refund, and it is not asked about again', async () => {
  const id = await requestRefund('no');
  await asked('no');
  const from = terminal.output.length;
  terminal.type('n\n');
  await shown(/outcome="refund rejected"[^\n]*orderId="o-no"/);
  assert.equal(await scoreFor(id), 'failure');
  await sleep(1_000);
  assert.equal(await statusOf('no'), 'Paid');
  assert.doesNotMatch(terminal.output.slice(from), /approval requested|order updated/);
});

test('AC9.6: one question at a time, and text typed early or twice answers nothing', async () => {
  terminal.type('y\ny\n'); // no question is open
  await sleep(500);
  await requestRefund('first');
  await asked('first');
  await requestRefund('second');
  await shown(/outcome="refund awaiting approval"[^\n]*transactionId="second"/);
  assert.doesNotMatch(terminal.output, /approval requested"[^\n]*transactionId="second"/);
  terminal.type('y\ny\n');
  await asked('second');
  await sleep(1_000);
  assert.deepEqual([await statusOf('first'), await statusOf('second')], ['Refunded', 'Paid']);
  terminal.type('n\n');
  await shown(/outcome="refund rejected"[^\n]*orderId="o-second"/);
});

test('AC9.9, AC8.2: an order that changed meanwhile, or is not Paid, is left as it is', async () => {
  await requestRefund('changed');
  await asked('changed');
  await sql("UPDATE orders SET status = 'Awaiting payment' WHERE transaction_id = 'changed'");
  terminal.type('y\n');
  await shown(/outcome="order unchanged"[^\n]*orderId="o-changed"[^\n]*reason="order is Awaiting payment, not Paid"/);
  assert.equal(await statusOf('changed'), 'Awaiting payment');

  await accepted(refund('changed')); // not possible from the start: nobody is asked
  await waitFor(() => terminal.output.match(/outcome="order unchanged"[^\n]*orderId="o-changed"/g)?.length === 2, 'the second line');
  assert.equal(terminal.output.match(/approval requested"[^\n]*transactionId="changed"/g).length, 1);
});

test('AC9.8, AC9.10: an open question survives disconnecting, a stop, and a kill, without another model call', async () => {
  const id = await requestRefund('restart');
  await asked('restart');
  terminal.disconnect();
  await sleep(500);
  assert.equal(await inspect('worker', '.State.Status'), 'running');

  const stopping = Date.now();
  await compose(['stop', 'worker']);
  assert.equal(await inspect('worker', '.State.ExitCode'), 0);
  assert.ok(Date.now() - stopping < 10_000, 'an open question does not delay a stop');
  for (const interrupt of [['stop', 'worker'], ['kill', 'worker']]) {
    await compose(interrupt);
    const started = Date.now();
    await compose(['start', 'worker']);
    terminal = await attach('worker');
    terminal.type('\n'); // the question may have been shown before we connected
    await asked('restart', 0, 60_000);
    assert.ok(Date.now() - started < 60_000);
  }
  assert.equal(await statusOf('restart'), 'Paid');
  terminal.type('y\n');
  await shown(/outcome="order updated"[^\n]*orderId="o-restart"/);
  assert.equal(await scoreFor(id), 'success');
  const records = (await langfuse('records')).filter((r) => r['langfuse.session.id'] === id);
  assert.equal(records.length, 1, 'one model call');
});

test('AC8.5, AC9.8: a database outage after the answer delays the refund without asking again', async () => {
  const id = await requestRefund('outage');
  await asked('outage');
  await compose(['stop', 'postgres']);
  const from = terminal.output.length;
  terminal.type('y\n');
  await shown(/outcome="update delayed"[^\n]*failure=database-error/, from);
  await compose(['start', 'postgres']);
  await shown(/outcome="order updated"[^\n]*orderId="o-outage"/, from, 30_000);
  assert.doesNotMatch(terminal.output.slice(from), /approval requested/);
  assert.equal(await scoreFor(id), 'success');
});

test('AC10.3, D22: with Langfuse refusing, the decision takes effect and the console reports it', async () => {
  await compose(['up', '-d', '--no-deps', 'worker'], { LANGFUSE_BASE_URL: 'http://fake-gemini:8080/refuse' });
  terminal = await attach('worker');
  const id = await requestRefund('unrecorded');
  await asked('unrecorded');
  terminal.type('y\n');
  await shown(new RegExp(`event="Langfuse recording failed" score=human-approval receiptId=${id} error=401`));
  await shown(/outcome="order updated"[^\n]*orderId="o-unrecorded"/);
});

test('QR3: neither private fields nor keys are on any console', async () => {
  assert.doesNotMatch(await logs('worker') + (await logs('webhook')), /Jane|customerName|test-.*-key/);
});
