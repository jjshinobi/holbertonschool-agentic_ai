import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer, request } from 'node:http';
import { connect } from 'node:net';
import { test } from 'node:test';
import { gzipSync } from 'node:zlib';
import { PATH, post, spawnServer, startRedis, startServer } from './helpers.js';

const redis = await startRedis();

const VALID = { transactionId: 'tx-1', status: 'PAID', amount: 12.5, currency: 'EUR' };
const PREFIX = /^time=\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z outcome=(received|refused) receiptId=([0-9a-f-]{36}) /;

// Sends each body to a fresh server; returns the answers and the trace lines.
async function send(bodies, headers) {
  const server = await startServer(redis);
  const answers = [];
  let traces;
  try {
    for (const body of bodies) {
      const res = await post(server.url, body, headers);
      answers.push({ status: res.status, type: res.headers.get('content-type'), text: await res.text() });
    }
  } finally {
    traces = await server.stop();
  }
  return { answers, traces, output: server.output };
}

// The request without a client library, to control exactly which headers are sent.
async function rawPost(url, headers, body) {
  const req = request(url + PATH, { method: 'POST', headers });
  req.end(body);
  const [res] = await once(req, 'response');
  res.resume();
  await once(res, 'end');
  return res.statusCode;
}

test('AC1.1, AC1.2: acknowledges with 200 OK and writes exactly one labelled trace', async () => {
  const before = Date.now();
  const { answers, traces } = await send([JSON.stringify(VALID)]);
  assert.deepEqual(answers, [{ status: 200, type: 'text/plain; charset=utf-8', text: 'OK' }]);
  assert.equal(traces.length, 1);
  assert.equal(traces[0].match(PREFIX)[1], 'received');
  assert.match(traces[0], / transactionId="tx-1" status="PAID" amount=12\.5 currency="EUR"$/);
  const time = Date.parse(traces[0].match(/time=(\S+)/)[1]);
  assert.ok(time >= before && time <= Date.now());
});

test('AC1.3: the trace is already out when the server is killed right after answering', async () => {
  for (let i = 0; i < 5; i += 1) {
    const server = await startServer(redis);
    assert.equal((await post(server.url, JSON.stringify(VALID))).status, 200);
    assert.equal((await server.stop('SIGKILL')).length, 1);
  }
});

test('AC1.4: absent and null fields are "not provided"; zero and empty text are provided', async () => {
  const { answers, traces } = await send([
    '{}',
    '{"transactionId":null,"amount":0,"currency":""}',
  ]);
  assert.deepEqual(answers.map((a) => a.status), [200, 200]);
  assert.match(traces[0], / transactionId=\[not provided\] status=\[not provided\] amount=\[not provided\] currency=\[not provided\]$/);
  assert.match(traces[1], / transactionId=\[not provided\] status=\[not provided\] amount=0 currency=""$/);
});

test('AC1.5: values that are neither text nor number are "invalid" and not shown', async () => {
  const { answers, traces } = await send([
    '{"transactionId":{"pan":"SECRET"},"status":["SECRET"],"amount":true,"currency":false}',
  ]);
  assert.equal(answers[0].status, 200);
  assert.match(traces[0], / transactionId=\[invalid\] status=\[invalid\] amount=\[invalid\] currency=\[invalid\]$/);
});

test('AC1.6, QR3: names and values of other fields never reach the console', async () => {
  const { answers, output } = await send([
    JSON.stringify({ ...VALID, cardNumber: '4111111111111111', customerName: 'Jane Synthetic', nested: { status: 'HIDDEN' } }),
  ]);
  assert.equal(answers[0].status, 200);
  assert.doesNotMatch(output.stdout + output.stderr, /cardNumber|4111|customerName|Jane|nested|HIDDEN/);
});

test('AC1.7, BR6: a repeat gets its own trace and receipt ID, never one from the sender', async () => {
  const body = JSON.stringify({ ...VALID, receiptId: 'from-sender' });
  const { answers, traces } = await send([body, body]);
  assert.deepEqual(answers.map((a) => a.status), [200, 200]);
  const ids = traces.map((line) => line.match(PREFIX)[2]);
  assert.equal(new Set(ids).size, 2);
});

const REFUSED = [
  ['AC2.1 empty', '', { 'content-type': 'application/json' }, 400],
  ['AC2.1 malformed', '{"cardNumber":"SECRET"', { 'content-type': 'application/json' }, 400],
  ['AC2.2 list', '["SECRET"]', { 'content-type': 'application/json' }, 400],
  ['AC2.2 text', '"SECRET"', { 'content-type': 'application/json' }, 400],
  ['AC2.2 number', '42', { 'content-type': 'application/json' }, 400],
  ['AC2.2 boolean', 'true', { 'content-type': 'application/json' }, 400],
  ['AC2.2 null', 'null', { 'content-type': 'application/json' }, 400],
  ['AC2.3 other type', '{"a":"SECRET"}', { 'content-type': 'text/plain' }, 415],
  ['AC2.3 similar type', '{"a":"SECRET"}', { 'content-type': 'application/jsonp' }, 415],
  ['AC2.3 no type', '{"a":"SECRET"}', {}, 415],
  ['AC2.3 no type, no content', undefined, {}, 415],
  ['AC2.3 other type, too large', 'S'.repeat(200_000), { 'content-type': 'text/plain' }, 415],
  ['AC2.4 too large', JSON.stringify({ a: 'SECRET'.repeat(20_000) }), { 'content-type': 'application/json' }, 413],
];

test('AC2.1-AC2.7: each refusal has its status, one safe trace, a safe answer, and the service goes on', async (t) => {
  const server = await startServer(redis);
  t.after(() => server.stop());
  for (const [name, body, headers, status] of REFUSED) {
    await t.test(name, async () => {
      const start = server.output.stdout.length;
      // A Buffer keeps fetch from adding a content type of its own.
      const res = await post(server.url, body === undefined ? undefined : Buffer.from(body), headers);
      const text = await res.text();
      assert.equal(res.status, status);
      assert.ok(text.length < 60);
      assert.doesNotMatch(text, /SECRET|\/|\bat\b|Error/);

      assert.equal((await post(server.url, JSON.stringify(VALID))).status, 200); // AC2.7
      while (!server.output.stdout.slice(start).includes('outcome=received')) {
        await once(server.child.stdout, 'data');
      }
      const lines = server.output.stdout.slice(start).trimEnd().split('\n');
      assert.equal(lines.length, 2);
      assert.equal(lines[0].match(PREFIX)[1], 'refused');
      assert.match(lines[0], / reason="[a-zA-Z ]+"$/);
      assert.doesNotMatch(lines[0], /SECRET|cardNumber/);
    });
  }
});

test('AC2.1: a JSON request with no body at all is refused with 400', async (t) => {
  const server = await startServer(redis);
  t.after(() => server.stop());
  assert.equal(await rawPost(server.url, { 'content-type': 'application/json', 'content-length': 0 }), 400);
  assert.equal(await rawPost(server.url, { 'content-type': 'application/json', 'transfer-encoding': 'chunked' }), 400);
});

test('AC2.3: JSON declared with the UTF-8 character set is accepted', async () => {
  for (const type of ['application/json; charset=utf-8', 'Application/JSON;charset="UTF-8"']) {
    const { answers, traces } = await send(['{"status":"payé"}'], { 'content-type': type });
    assert.equal(answers[0].status, 200);
    assert.match(traces[0], / status="payé" /);
  }
});

test('BR5: exactly 102,400 bytes is accepted, one more is refused, also when compressed', async () => {
  const bodyOf = (size) => `{"a":"${'x'.repeat(size - 8)}"}`;
  const plain = await send([bodyOf(102_400), bodyOf(102_401)]);
  assert.deepEqual(plain.answers.map((a) => a.status), [200, 413]);
  const gzip = { 'content-type': 'application/json', 'content-encoding': 'gzip' };
  const packed = await send([gzipSync(bodyOf(102_400)), gzipSync(bodyOf(5_000_000)), 'not gzip'], gzip);
  assert.deepEqual(packed.answers.map((a) => a.status), [200, 413, 400]);
  assert.equal(packed.traces.length, 3);
});

test('AC2.8: other paths and methods answer 404 without a trace', async () => {
  const server = await startServer(redis);
  const json = { 'content-type': 'application/json' };
  try {
    for (const path of ['/', '/webhooks', `${PATH}/`, `${PATH}/x`, '/Webhooks/Payments', '/%zz']) {
      const res = await fetch(server.url + path, { method: 'POST', headers: json, body: '{}' });
      assert.equal(res.status, 404, path);
    }
    for (const method of ['GET', 'HEAD', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']) {
      assert.equal((await fetch(server.url + PATH, { method })).status, 404, method);
    }
  } finally {
    assert.deepEqual(await server.stop(), []);
  }
});

test('BR1: answers 500, not 200, and keeps running when the trace cannot be written', async () => {
  const server = await startServer(redis);
  server.child.stdout.destroy(); // the console goes away
  for (let i = 0; i < 3; i += 1) {
    const res = await post(server.url, JSON.stringify(VALID));
    assert.equal(res.status, 500);
    assert.equal(await res.text(), 'internal error');
  }
  assert.equal((await post(server.url, 'broken')).status, 500);
  await server.stop();
  assert.match(server.output.stderr, /outcome=failed receiptId=\S+ error=EPIPE/);
  assert.doesNotMatch(server.output.stderr, /tx-1|PAID|broken/);
});

test('BR3: numbers are recorded as sent, whatever their size or notation', async () => {
  const { traces } = await send(['{"transactionId":12345678901234567890,"amount":10.50,"status":1e999}']);
  assert.match(traces[0], / transactionId=12345678901234567890 status=1e999 amount=10\.50 /);
});

test('BR4: control characters cannot start a line, alter the display, or fake a marker', async () => {
  const { traces, output } = await send([
    JSON.stringify({
      transactionId: 'a\r\nb\u001b[31m',
      status: '\u009b2J\u007f\u2028\u202e',
      amount: '1" currency="USD',
      currency: '[not provided]',
    }),
  ]);
  assert.equal(traces.length, 1);
  assert.equal(output.stdout.trimEnd().split('\n').length, 2); // startup line and the trace
  assert.doesNotMatch(output.stdout, /[\r\u001b\u007f-\u009f\u2028\u202e]/);
  assert.match(traces[0], / amount="1\\" currency=\\"USD" currency="\[not provided\]"$/);
});

test('BR4: text is cut to 100 characters without splitting one', async () => {
  const { traces } = await send([
    JSON.stringify({ transactionId: 'x'.repeat(100), status: 'y'.repeat(101), currency: '😀'.repeat(101) }),
  ]);
  assert.match(traces[0], new RegExp(` transactionId="x{100}" status="y{100}" .* currency="(😀){100}"$`, 'u'));
});

test('AC1.1: deeply nested but valid content is acknowledged', async () => {
  const depth = 50_000;
  const { answers, traces } = await send([`{"amount":5,"x":${'['.repeat(depth)}${']'.repeat(depth)}}`]);
  assert.equal(answers[0].status, 200);
  assert.match(traces[0], / amount=5 /);
});

test('AC2.7: a sender that disconnects halfway does not stop the service', async (t) => {
  const server = await startServer(redis);
  t.after(() => server.stop());
  const socket = connect(server.port, '127.0.0.1');
  await once(socket, 'connect');
  socket.write(`POST ${PATH} HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\nContent-Length: 50\r\n\r\n{"a`);
  socket.destroy();
  assert.equal((await post(server.url, JSON.stringify(VALID))).status, 200);
});

test('Stop: a request in progress is finished, then the process exits with code 0', async () => {
  const server = await startServer(redis);
  const req = request(server.url + PATH, { method: 'POST', headers: { 'content-type': 'application/json' } });
  const response = once(req, 'response');
  req.write('{"status":');
  await once(req, 'socket');
  await new Promise((resolve) => setTimeout(resolve, 200)); // the server has started reading
  const stopped = server.stop();
  await new Promise((resolve) => setTimeout(resolve, 200));
  req.end('"PAID"}');
  const answeredBy = Date.now();
  const [res] = await response;
  res.resume();
  assert.equal(res.statusCode, 200);
  assert.equal((await stopped).length, 1);
  assert.equal(server.child.exitCode, 0);
  assert.ok(Date.now() - answeredBy < 2000, 'the idle connection does not delay the exit');
});

test('Stop: a request that never completes cannot keep the process running', async () => {
  const server = await startServer(redis);
  const socket = connect(server.port, '127.0.0.1').on('error', () => {});
  await once(socket, 'connect');
  socket.write(`POST ${PATH} HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\nContent-Length: 50\r\n\r\n{"a`);
  await new Promise((resolve) => setTimeout(resolve, 200));
  const start = Date.now();
  await server.stop('SIGINT');
  assert.equal(server.child.exitCode, 0);
  assert.ok(Date.now() - start < 8000);
});

test('C5: refuses to start with an invalid or occupied port, and says why', async () => {
  for (const PORT of ['abc', '', '70000', '-1', '3000.5']) {
    const { child, output, closed } = spawnServer({ PORT });
    await closed;
    assert.equal(child.exitCode, 1, `PORT=${PORT}`);
    assert.match(output.stderr, /^Cannot start: PORT must be/);
  }
  const blocker = createServer().listen(0);
  await once(blocker, 'listening');
  const { child, output, closed } = spawnServer({ PORT: String(blocker.address().port) });
  await closed;
  blocker.close();
  assert.equal(child.exitCode, 1);
  assert.match(output.stderr, /^Cannot start: .*EADDRINUSE/);
});
