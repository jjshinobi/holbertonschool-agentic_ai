# MegaShop Backend: Bank Payment Webhook

Receives payment notifications from a bank, writes one console line (a *trace*) for each, and acknowledges it at once.
What it must do is defined in [specifications.md](specifications.md).

> **Do not use this release with a live bank or expose it to the public internet.**
> The sender is not verified, so anyone who can reach the service can submit a false notification.
> A trace proves that a message arrived, **not** that a payment was made. Use synthetic data only.

## Run with Node.js

Requires Node.js 26 or later. Run every command from this folder.

```sh
npm ci
npm start        # prints "Listening on port 3000"; stop with Ctrl+C
```

## Run with Docker

```sh
docker build -t megashop-backend .
docker run --rm --name megashop-backend -p 127.0.0.1:3000:3000 megashop-backend
docker stop megashop-backend        # from another terminal
```

Publishing on `127.0.0.1` keeps the service reachable from this machine only. When run directly with Node.js, it
listens on all network interfaces, so rely on a firewall or a closed network.

## Configure

| Variable | Default | Meaning |
| --- | --- | --- |
| `PORT` | `3000` | Listening port, 0 to 65535 (0 picks a free one). An invalid value stops the start with a message. |

`npm start` also reads `PORT` from an optional `.env` file (see `.env.sample`). The AI and Langfuse variables in that
file are not used by this service. With Docker, keep the container's port and change the published one, for example
`-p 127.0.0.1:8080:3000`.

## Try it

```sh
curl -i http://localhost:3000/webhooks/payments \
  -H 'Content-Type: application/json' \
  -d '{"transactionId":"tx-1","status":"PAID","amount":12.50,"currency":"EUR","cardNumber":"4111111111111111","customerName":"Jane Synthetic"}'
```

The answer is `200` with the text `OK`. The console shows one line, without the card number or the name:

```text
time=2026-12-24T10:00:00.000Z outcome=received receiptId=0b0e… transactionId="tx-1" status="PAID" amount=12.50 currency="EUR"
```

| Request | Status | Console |
| --- | --- | --- |
| JSON object, even with missing or unusable fields | 200 | `outcome=received` |
| Empty, malformed, or not a JSON object | 400 | `outcome=refused` |
| Not declared as `application/json` | 415 | `outcome=refused` |
| Larger than 102,400 bytes | 413 | `outcome=refused` |
| Any other path or method | 404 | nothing |
| Trace could not be written | 500 | `outcome=failed` on standard error, if possible |

In a trace, received text is in quotes. `[not provided]` and `[invalid]` without quotes are the service's own markers.

## Test

```sh
npm test            # acceptance criteria, against the real server process
npm run test:load   # the QR1/QR2 load run
```

## Traceability

All code is in [server.js](server.js). Tests are in [test/server.test.js](test/server.test.js) and carry the IDs in their names.

| ID | Code | Test |
| --- | --- | --- |
| AC1.1 | `receiveNotification` | "AC1.1, AC1.2", "AC1.1: deeply nested" |
| AC1.2, BR3 | `TRACED_FIELDS`, `writeTrace` | "AC1.1, AC1.2", "BR3" |
| AC1.3, BR1 | `writeTrace` awaited before the answer; `fail` | "AC1.3", "BR1" |
| AC1.4, AC1.5 | `formatField` | "AC1.4", "AC1.5" |
| AC1.6, QR3 | `TRACED_FIELDS`, `REFUSALS`, `fail` | "AC1.6, QR3", "AC2.1-AC2.7", "BR1" |
| AC1.7, BR6 | `receiptId` | "AC1.7, BR6" |
| AC2.1, AC2.2 | `parseNotification` | "AC2.1-AC2.7", "AC2.1" |
| AC2.3 | `requireJson` | "AC2.1-AC2.7", "AC2.3" |
| AC2.4, BR5 | `MAX_BODY_BYTES` | "AC2.1-AC2.7", "BR5" |
| AC2.5, AC2.6, AC2.7 | `refuse`, `REFUSALS` | "AC2.1-AC2.7", "AC2.7" |
| AC2.8 | routing settings and the 404 handler | "AC2.8" |
| BR4 | `formatField` | "BR4" (two tests) |
| QR1, QR2 | whole service | [test/load.test.js](test/load.test.js) |
| C5, C6 | `readPort` | "C5"; every test runs without AI or Langfuse settings |

### Recorded results (2026-12-24)

Node.js 26.13.1 and Express 5.3.0. These are the Developer's results; QA has not reviewed them yet.

| Check | Result |
| --- | --- |
| `npm test` on macOS, from a clean copy | 33 of 33 pass |
| The same tests inside the Docker image | 33 of 33 pass |
| `npm run test:load` on macOS | 1,000 of 1,000 acknowledged, 1,000 traces, 99% within 8.8 ms, slowest 36.7 ms |
| "Try it" request against the container | 200 `OK`; card number and name absent from the console |
| `docker stop` | exit code 0 in under 1 second |
| `npm audit` | 0 known vulnerabilities |

## Implementation notes

- **The trace is written before the answer** (D3), and the answer waits only for that write. There is no business
  processing in this release (W2).
- **Content is read as text and parsed here** because `express.json()` turns an empty body into `{}`, which would be
  acknowledged instead of refused.
- **Numbers are traced exactly as sent.** Long numeric IDs would otherwise lose digits. The one exception is content
  nested thousands of levels deep, where numbers beyond JavaScript's precision may be rounded.
- **On a stop signal** the service finishes requests in progress and drops unfinished ones after 5 seconds.
