# MegaShop Backend: Bank Payment Webhook and AI Analysis

Receives payment notifications from a bank, queues each one, writes one console line (a *trace*), and acknowledges it at
once. A separate Worker then has Gemini assess each notification and records every model call in Langfuse.
What it must do is defined in [specifications.md](specifications.md).

```text
bank ──POST──> webhook ──job──> redis ──job──> worker ──> Gemini
                  │                               ├─────> Langfuse (OpenTelemetry)
                  └─> trace on the console        └─> result line on the console
```

> **Do not use this release with a live bank or expose it to the public internet. Use synthetic data only.**
>
> - The sender is not verified, so anyone who can reach the webhook can submit a false notification.
> - The status, amount, and currency of each notification are sent to Google (Gemini) and to Langfuse.
> - Risk levels are advisory. Neither a trace nor a risk level proves that a payment was made, and the AI can be wrong.

## Start and stop

Requires Docker with Compose. Run every command from this folder.

```sh
cp .env.sample .env                 # first time only; then fill in the values, see "Configure"
docker compose up -d --build        # start the webhook, the Worker, and Redis
docker compose logs -f              # follow the consoles
docker compose down                 # stop; waiting jobs are kept for the next start
```

`docker compose down -v` also deletes the queue, including waiting and failed jobs.

## Configure

Compose reads these from `.env`.

| Variable | Needed by | Meaning |
| --- | --- | --- |
| `GOOGLE_GENERATIVE_AI_API_KEY` | Worker | Gemini API key |
| `GEMINI_MODEL` | Worker | Model name, such as `gemini-3.6-flash` |
| `LANGFUSE_PUBLIC_KEY`, `LANGFUSE_SECRET_KEY` | Worker | Langfuse project keys |
| `LANGFUSE_BASE_URL` | Worker | Langfuse address, such as `https://us.cloud.langfuse.com` |
| `PORT` | webhook | Port on this machine, default `3000` |

If a Worker setting is missing, the Worker stops and names it, while the webhook goes on accepting notifications. After
correcting `.env`, run `docker compose up -d` again.

Two more variables are set by the Compose files and are not needed in `.env`: `REDIS_URL` (default
`redis://127.0.0.1:6379`) and `GEMINI_BASE_URL` (tests only: the address of a simulated Gemini).

## Try it

```sh
curl -i http://localhost:3000/webhooks/payments \
  -H 'Content-Type: application/json' \
  -d '{"transactionId":"tx-1","status":"PAID","amount":12.50,"currency":"EUR","cardNumber":"4111111111111111","customerName":"Jane Synthetic"}'
```

The answer is `200` with the text `OK`. The webhook writes the first line below, and a few seconds later the Worker writes
the second, with the same receipt ID. Neither shows the card number or the name.

```text
time=… outcome=received receiptId=0b0e… transactionId="tx-1" status="PAID" amount=12.50 currency="EUR"
time=… outcome=analysed receiptId=0b0e… riskLevel=low reason="All fields are consistent with an ordinary payment." modelCalls=1
```

To find the model call in Langfuse, open **Sessions** and look for the receipt ID. All calls for one notification are there.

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
| `event="Langfuse recording failed"` | The result is not affected, but these records are lost. |

| `failure=` | Cause | Retried |
| --- | --- | --- |
| `quota-exceeded-429` | Gemini quota or rate limit | yes |
| `gemini-error-5xx` | Gemini is failing or overloaded | yes |
| `timeout`, `connection-error` | No answer within 30 seconds, or no connection | yes |
| `unusable-answer` | The answer was not one risk level with a reason | yes |
| `rejected-4xx` | Repeating cannot help. 400, 401, 403: check the API key. 404: check `GEMINI_MODEL`. | no |
| `interrupted` | The Worker was stopped abruptly during each of the 4 calls | no |

A job makes at most 4 model calls, with waits of at least 5, 10, and 20 seconds.

**List failed jobs** of the last 7 days, with receipt ID and kind of failure:

```sh
docker compose exec webhook node failed-jobs.js
```

## Test

Requires Node.js 26 or later and Docker. Only `test:quality` uses real services and the keys in `.env`.

```sh
npm ci
npm test                 # acceptance criteria, about 70 seconds because the retry waits are the real ones
npm run test:system      # the containers of docker-compose.yml, about 45 seconds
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
| anything else | `low` |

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
| [telemetry.js](telemetry.js) | OpenTelemetry records sent to Langfuse |
| [queue.js](queue.js) | Redis connection and job settings |
| [console.js](console.js) | One event, one safe console line |
| [failed-jobs.js](failed-jobs.js) | Lists failed jobs |

## Traceability

Tests carry the IDs in their names. Files are in [test/](test/).

| ID | Code | Test file |
| --- | --- | --- |
| AC1.1 to AC1.6, BR1, BR3, BR4 | `receiveNotification`, `describeField`, `formatField` in server.js; console.js | server |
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
| BR10 | result line before the job leaves the queue; `enqueue` timeout | queue, recovery |
| QR3 | fixed failure texts everywhere; `KEPT_FIELDS` | server, queue, worker, system |
| QR4 | whole system | quality |

### Recorded results (2026-12-29)

Node.js 26.13.1, Redis 8.12.2, macOS, from a clean copy. These are the Developer's results; QA has not reviewed them yet.

| Check | Result |
| --- | --- |
| `npm test` | 63 of 63 pass |
| `npm run test:system` | 7 of 7 pass |
| `npm run test:load`, Worker stopped | 1,000 acknowledged, traced, and queued; 99% within 9.1 ms, slowest 34.6 ms |
| `npm run test:load`, every model call answered 429 | the same counts; 99% within 13.1 ms, slowest 16.0 ms |
| `npm run test:quality` with `gemini-3.5-flash-lite` | QR6: 10 of 10 levels as expected. QR4: 20 of 20 analysed, slowest 23.3 seconds. All 20 calls in Langfuse. |
| The same with `gemini-3.6-flash` | **Not verified:** Google answered every call with 503 "high demand". The Worker retried, and Langfuse shows the failed calls as errors. |
| "Try it" with Compose, `gemini-3.5-flash-lite` | receipt ID `91215df2-19b6-4493-a8af-cd6fc8b804e1` in the trace, the result line, and Langfuse, without the card number or name |
| `npm audit` | 0 known vulnerabilities |

Not tested: removal of failed jobs after 7 days, and AC7.5 from a second machine (the published ports were inspected instead).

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
- **The Worker processes up to 5 jobs at a time.**
- **A normal stop** lets the Worker finish its calls in progress and send their records, for up to 60 seconds. The webhook
  finishes its requests and drops unfinished ones after 5 seconds.
- **Numbers are traced and queued exactly as sent.** The one exception is content nested thousands of levels deep, where
  numbers beyond JavaScript's precision may be rounded.
