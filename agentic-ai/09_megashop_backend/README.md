# MegaShop Backend: Bank Payment Webhook, AI Analysis, and Order Updates

Receives payment notifications from a bank, queues each one, writes one console line (a *trace*), and acknowledges it at
once. A separate Worker then has Gemini assess each notification, records every model call in Langfuse, and updates the
order. A refund is applied only after a person approves it at the Worker's terminal.
What it must do is defined in [specifications.md](specifications.md).

```text
bank ──POST──> webhook ──job──> redis ──job──> worker ──> Gemini
                  │                               ├─────> Langfuse (OpenTelemetry)
                  └─> trace on the console        ├─────> result line on the console
                                                  ├─────> operator: apply this refund? y/n
                                                  └─────> postgres (order status)
```

> **Do not use this release with a live bank or expose it to the public internet. Use synthetic data only.**
>
> - The sender is not verified, so anyone who can reach the webhook can submit a false notification.
> - The status, amount, and currency of each notification are sent to Google (Gemini) and to Langfuse.
> - Risk levels are advisory. Neither a trace nor a risk level proves that a payment was made, and the AI can be wrong.
> - Anyone who can reach the Worker's terminal can approve refunds. Who approved is not recorded.

## Start and stop

Requires Docker with Compose. Run every command from this folder.

```sh
cp .env.sample .env                 # first time only; then fill in the values, see "Configure"
docker compose up -d --build        # start the webhook, the Worker, Redis, and PostgreSQL
docker compose logs -f              # follow the consoles
docker compose attach worker        # approve refunds, see "Approve refunds"
docker compose down                 # stop; waiting jobs and orders are kept for the next start
```

`docker compose down -v` also deletes the orders and the queues, including waiting refunds and failed jobs.

## Configure

Compose reads these from `.env`.

| Variable | Needed by | Meaning |
| --- | --- | --- |
| `GOOGLE_GENERATIVE_AI_API_KEY` | Worker | Gemini API key |
| `GEMINI_MODEL` | Worker | Model name, such as `gemini-3.6-flash` |
| `LANGFUSE_PUBLIC_KEY`, `LANGFUSE_SECRET_KEY` | Worker | Langfuse project keys |
| `LANGFUSE_BASE_URL` | Worker | Langfuse address, such as `https://us.cloud.langfuse.com` |
| `POSTGRES_PASSWORD` | Worker, PostgreSQL | Password of the order database. Choose any before the first start; a later change does not reach an existing database. |
| `PORT` | webhook | Port on this machine, default `3000` |

If a Worker setting is missing, the Worker stops and names it, while the webhook goes on accepting notifications. After
correcting `.env`, run `docker compose up -d` again.

These are set by the Compose files or have a default, and are not needed in `.env`: `REDIS_URL` (default
`redis://127.0.0.1:6379`), `POSTGRES_HOST` (default `127.0.0.1`), `POSTGRES_PORT` (default `5432`), and
`GEMINI_BASE_URL` (tests only: the address of a simulated Gemini).

## Try it

```sh
curl -i http://localhost:3000/webhooks/payments \
  -H 'Content-Type: application/json' \
  -d '{"transactionId":"tx-1","status":"PAID","amount":12.50,"currency":"EUR","cardNumber":"4111111111111111","customerName":"Jane Synthetic"}'
```

The answer is `200` with the text `OK`. The webhook writes the first line below, and a few seconds later the Worker writes
the others, with the same receipt ID. None shows the card number or the name.

```text
time=… outcome=received receiptId=0b0e… transactionId="tx-1" status="PAID" amount=12.50 currency="EUR"
time=… outcome=analysed receiptId=0b0e… riskLevel=low reason="All fields are consistent with an ordinary payment." modelCalls=1
time=… outcome="order updated" receiptId=0b0e… orderId="order-1001" transactionId="tx-1" status="Paid"
```

To find the model call in Langfuse, open **Sessions** and look for the receipt ID. All calls for one notification are there.

## Approve refunds

The order database starts with four sample orders:

| Order | Transaction ID | Status |
| --- | --- | --- |
| `order-1001`, `order-1004` | `tx-1`, `tx-4` | Awaiting payment |
| `order-1002`, `order-1003` | `tx-2`, `tx-3` | Paid |

1. Send a refund notification for a paid order:

   ```sh
   curl -i http://localhost:3000/webhooks/payments -H 'Content-Type: application/json' \
     -d '{"transactionId":"tx-2","status":"REFUNDED","amount":30,"currency":"EUR"}'
   ```

2. Connect to the Worker's terminal, and press Enter to see the open question:

   ```sh
   docker compose attach worker
   ```

   ```text
   time=… outcome="approval requested" receiptId=5c1f… orderId="order-1002" transactionId="tx-2" amount=30 currency="EUR" riskLevel=low reason="…"
   Apply this refund? Type y or n, then press Enter:
   ```

3. Answer `y` to apply the refund or `n` to cancel it. After any other answer the question is asked again.
4. Disconnect with **Ctrl+P, Ctrl+Q**. Docker then prints `read escape sequence`, and the Worker goes on. Ctrl+C stops the Worker, and Ctrl+D closes its terminal, so no more questions are
   asked until it is restarted. Either way, nothing is approved, and `docker compose restart worker` continues.

See the orders:

```sh
docker compose exec postgres psql -U megashop -c 'SELECT * FROM orders ORDER BY order_id'
```

In Langfuse, the decision is the score `human-approval`, with the value `success` or `failure`, on the trace of the model
call that assessed the notification.

- A refund that waits holds up nothing else: other notifications are analysed and their orders updated.
- If the analysis of a refund fails, nobody is asked and the order does not change. Send the notification again.
- There is no time limit. A waiting refund survives restarts, and only a `y` approves it.
- Without an interactive terminal, for example if the Worker's output is piped, refunds wait until it is started with one.

## What the consoles show

| Webhook receives | Status | Trace |
| --- | --- | --- |
| JSON object, even with missing or unusable fields | 200 | `outcome=received` |
| The same, while Redis is not available | 503 | `outcome="not queued"` |
| Empty, malformed, or not a JSON object | 400 | `outcome=refused` |
| Not declared as `application/json` | 415 | `outcome=refused` |
| Larger than 102,400 bytes | 413 | `outcome=refused` |
| Any other path or method | 404 | nothing |
| Trace could not be written | 500 | `outcome=failed` on standard error, if possible |

In a trace, received text is in quotes. `[not provided]` and `[invalid]` without quotes are the service's own markers.

| Worker line | Meaning |
| --- | --- |
| `outcome=analysed` | Final. Gives the risk level (`low`, `medium`, `high`) and the reason. |
| `outcome="will retry"` | A model call failed; the job waits in Redis until `nextCall`. |
| `outcome="analysis failed"` | Final. No further call is made. |
| `outcome="order updated"` | Final. The order has the status shown. |
| `outcome="order unchanged"` | Final. The order does not exist or does not allow the change; `reason` says which. |
| `outcome="refund awaiting approval"` | The refund is in the queue for the operator. |
| `outcome="approval requested"` | The question is open on the Worker's terminal. |
| `outcome="refund approved"`, `outcome="refund rejected"` | The operator's decision. A rejection is final. |
| `outcome="update delayed"` | The order database failed. The Worker tries again every 10 seconds for up to 1 hour. |
| `outcome="update failed"` | Final. The database did not return in time, and the order is not changed. |
| `event="Langfuse recording failed"` | The result is not affected, but these records, or this score, are lost. |

Only two payment statuses update an order: `PAID` changes "Awaiting payment" to "Paid", and `REFUNDED` changes "Paid" to
"Refunded". Any other is analysed only.

| `failure=` | Cause | Retried |
| --- | --- | --- |
| `quota-exceeded-429` | Gemini quota or rate limit | yes |
| `gemini-error-5xx` | Gemini is failing or overloaded | yes |
| `timeout`, `connection-error` | No answer within 30 seconds, or no connection | yes |
| `unusable-answer` | The answer was not one risk level with a reason | yes |
| `rejected-4xx` | Repeating cannot help. 400, 401, 403: check the API key. 404: check `GEMINI_MODEL`. | no |
| `interrupted` | The Worker was stopped abruptly during each of the 4 calls | no |

A job makes at most 4 model calls, with waits of at least 5, 10, and 20 seconds.

**List failed analyses and updates** of the last 7 days, with receipt ID and kind of failure:

```sh
docker compose exec webhook node failed-jobs.js
```

## Test

Requires Node.js 26 or later and Docker. Only `test:quality` uses real services and the keys in `.env`.

```sh
npm ci
npm test                 # acceptance criteria, about 70 seconds because the retry waits are the real ones
npm run test:system      # the containers of docker-compose.yml, including refund approval, about 75 seconds
npm run test:load        # the two QR1/QR2 load runs; run it alone, it measures response times
npm run test:quality     # QR4 and QR6: 20 paid Gemini calls, recorded in Langfuse
```

### Reproduce Gemini failures

This starts the system with a simulated Gemini, so no quota is used:

```sh
docker compose -f docker-compose.yml -f test/docker-compose.simulated-gemini.yml up -d --build
```

The notification's `status` then selects the failure, for example `"status":"SIM 429"`:

| `status` | Simulated behaviour |
| --- | --- |
| `SIM 429` / `SIM 429 ONCE` | Quota error on every call / on the first call only |
| `SIM 429 WAIT 12` / `SIM 429 WAIT 3600` | Quota error stating a wait of 12 seconds, once / of 1 hour, always |
| `SIM 503 ONCE`, `SIM DISCONNECT ONCE`, `SIM TIMEOUT ONCE` | The first call fails that way |
| `SIM NOT JSON` | Unusable answers |
| `SIM INVALID KEY`, `SIM UNKNOWN MODEL` | Permanent failure |
| `SIM SLOW`, `SIM HANG` | Answers after 3 seconds, or never: for stopping the Worker during a call |
| anything else, including `PAID` and `REFUNDED` | `low` |

- "Once" is counted per combination of status, amount, and currency, so change the amount to repeat a case.
- Put `MODE="SIM 429"` before the command to apply one behaviour to every notification.
- These calls are still recorded in the Langfuse project from `.env`. To avoid that, put
  `LANGFUSE_BASE_URL=http://fake-gemini:8080` before the command.
- To return to the real Gemini, run `docker compose up -d --remove-orphans`.

## Files

| File | Purpose |
| --- | --- |
| [server.js](server.js) | The webhook |
| [worker.js](worker.js) | The Worker: takes jobs, decides on retries, writes results |
| [gemini.js](gemini.js) | One model call: prompt, request, check of the answer, kinds of failure |
| [updates.js](updates.js) | Applies a notification to its order: allowed changes, approval, retries |
| [approval.js](approval.js) | Asks y/n at the terminal with `readline/promises` |
| [orders.js](orders.js) | The order database |
| [db/](db/) | Creates the orders table and the sample orders; each file says how to undo it |
| [telemetry.js](telemetry.js) | OpenTelemetry records and decision scores sent to Langfuse |
| [queue.js](queue.js) | Redis connection, queues, and job settings |
| [console.js](console.js) | One event, one safe console line |
| [failed-jobs.js](failed-jobs.js) | Lists failed analyses and updates |

## Traceability

Tests carry the IDs in their names. Files are in [test/](test/).

| ID | Code | Test file |
| --- | --- | --- |
| AC1.1 to AC1.6, BR1, BR3, BR4 | `receiveNotification`, `describeField` in server.js; console.js | server |
| AC1.7, BR6 | `receiptId` in server.js | server, queue |
| AC2.1 to AC2.8, BR5 | `requireJson`, `parseNotification`, `refuse`, routing in server.js | server |
| AC3.1, AC3.3, AC3.4 | `enqueue`, `receiveNotification` in server.js | queue |
| AC3.2 | separate Worker | queue, load, system |
| AC3.5, QR5 | `redis` in docker-compose.yml | system |
| AC4.1 | `analyse` in worker.js | worker, quality |
| AC4.2 | `readAssessment` in gemini.js | worker |
| AC4.3, BR7 | `describeForModel` in gemini.js | worker |
| AC4.4, BR8, QR6 | `INSTRUCTIONS`, `ANSWER_SCHEMA` in gemini.js | quality |
| AC4.5 | lock and stall settings, `stop` in worker.js | recovery, worker |
| AC5.1 to AC5.4, BR9 | `retryLater`, `giveUp` in worker.js; `classify` in gemini.js | worker, recovery |
| AC5.5 | waiting jobs are kept in Redis | worker |
| AC5.6, QR1, QR2 | whole system | load |
| AC5.7, BR11 | failed-jobs.js; `JOB_OPTIONS`; `removeOldFailures` in worker.js | worker (removal after 7 days is not tested) |
| AC6.1, AC6.2 | `record` in telemetry.js | worker, quality |
| AC6.3 | `reportingFailures` in telemetry.js | recovery |
| AC6.4 | `stop` in worker.js and telemetry.js | worker |
| AC7.1, AC7.5 | docker-compose.yml | system |
| AC7.2, AC7.3 | `connectRedis` in queue.js; `enqueue` in server.js | queue, recovery, system |
| AC7.4 | `checkSettings` in worker.js | recovery, system |
| AC8.1, AC8.3, AC8.4, BR12 | `UPDATES`, `processUpdate` in updates.js; `changeStatus` in orders.js | orders |
| AC8.2, AC9.9 | `checkOrder` in updates.js; `changeStatus` in orders.js | orders, approval |
| AC8.5, AC8.6, BR13 | `retryLater` in updates.js; `UPDATE_OPTIONS` in queue.js; failed-jobs.js | orders, approval |
| AC8.7 | `queueUpdate` in worker.js, reached only after a result | orders |
| AC8.8, AC9.8 | separate update queues; the decision stored with the job in updates.js | orders, approval |
| AC9.1 to AC9.4, C13 | approval.js; `decide` in updates.js | approval |
| AC9.5, AC9.6 | refund queue with one job at a time in worker.js; one `readline` interface in approval.js | approval |
| AC9.7, BR14 | `openTerminal` in approval.js | orders |
| AC9.10 | `stdin_open`, `tty` in docker-compose.yml | approval |
| AC10.1, AC10.2, AC10.4, C15 | `recordDecision` in telemetry.js | approval (AC10.4: only that each decision sends one score) |
| AC10.3 | `recordDecision`, `sendScore` in telemetry.js | orders, approval |
| BR10 | result line before the job leaves the queue; `enqueue` timeout | queue, recovery |
| QR3 | fixed failure texts everywhere; `KEPT_FIELDS` | server, queue, worker, system |
| QR4 | whole system | quality |

### Recorded results (release 3, 2026-12-29)

Node.js 26.13.1, Redis 8.12.2, PostgreSQL 18.7, macOS. These are the Developer's results; QA has not reviewed them yet.

| Check | Result |
| --- | --- |
| `npm test` | 70 of 70 pass |
| `npm run test:system` | 15 of 15 pass |
| `npm run test:load`, Worker stopped | 1,000 acknowledged, traced, and queued; 99% within 6.5 ms, slowest 26.7 ms |
| `npm run test:load`, every model call answered 429 | the same counts; 99% within 10.0 ms, slowest 17.8 ms |
| `npm run test:quality` with `gemini-3.5-flash-lite` | QR6: 10 of 10 levels as expected. QR4: 20 of 20 analysed, slowest 7.0 seconds. |
| The same, one run earlier | QR6: 10 of 10. QR4 missed, slowest 35.1 seconds: Gemini answered one call with 429, and the Worker waited as Gemini asked. |
| Refund approved with `docker compose attach worker`, real services | receipt ID `88658f1f-f639-406b-8c34-cf158285ac2a`: `order-1002` became Refunded; score `success` on trace `2bcfbacf46b896442fba125d425df5b8` |
| Refund rejected in the same way | receipt ID `5329ea47-437d-4389-9c5c-09ab3f8dbeb3`: `order-1003` stayed Paid; score `failure` on trace `3ce45a8e0e8c2ac35b7466e24a5fc33a` |
| The same with `gemini-3.6-flash` | **Not verified:** Google answered with 503 and 429, so the refunds ended as "analysis failed" and nobody was asked. |
| `npm audit` | 0 known vulnerabilities |

Not tested: removal of failed jobs after 7 days, AC7.5 from a second machine (the published ports were inspected instead),
the full hour of BR13 (its settings and its last attempt were tested), and an installation from a clean checkout.

## Implementation notes

- **BullMQ** provides what the spec needs from a queue on Redis: waiting jobs kept in Redis, delayed retries, and recovery
  of jobs whose Worker died. Its count of starts is stored with the job, and each start makes at most one model call, so
  the limit of 4 also covers calls cut short by a crash.
- **Gemini is called with the built-in `fetch`**, not an SDK, because SDKs may repeat calls by themselves (BR9).
- **Both services reconnect to Redis by themselves**, so there is no health check to wait for. That also covers a Redis
  restart while the system is running (D12). `depends_on` only sets the order for starting and stopping.
- **While Redis is away the webhook does not hold commands back** to send later. Otherwise a notification answered with 503
  would be analysed anyway, and again when the bank resends it.
- **The queue is given 500 ms to accept a job.** After that the webhook answers 503 and opens a new connection.
- **The Worker processes up to 5 jobs at a time**, and asks about refunds one at a time.
- **Updates have their own two queues,** one for refunds. A database failure or an open question therefore never repeats a
  model call or uses up its limit of 4.
- **Scores use Langfuse's own API,** because OpenTelemetry has no scores. The trace ID is stored with the waiting refund.
- **`pg`** is the only new dependency: Node.js has no PostgreSQL client.
- **The Worker connects to PostgreSQL as its owner.** Before live use, give it a role that can only read orders and change
  their status.
- **If PostgreSQL applies a change but its answer is lost,** the next attempt reports `order unchanged`, because the order
  already has the new status.
- **A normal stop** lets the Worker finish its calls in progress and send their records, for up to 60 seconds. The webhook
  finishes its requests and drops unfinished ones after 5 seconds.
- **Numbers are traced and queued exactly as sent.** The one exception is content nested thousands of levels deep, where
  numbers beyond JavaScript's precision may be rounded.
