# MegaShop Backend: Bank Payment Webhook and Transaction Analysis Specification

**Status:** release 2 ready for development, with assumptions A1 to A10 to be confirmed by the requester
**Last updated:** 2026-12-29

Release 1 let MegaShop receive payment notifications from a bank, record a trace of each one, and acknowledge it immediately. Release 2 adds a queue and a separate Worker that analyses each notification with AI after the bank has been answered. The analysis is advisory: nothing acts on it. The sender is still not verified, so **this release must not be exposed to the public internet or connected to a live bank** (see BR2 and W1).

**Changed in release 2:** AC1.1, AC1.2, AC1.7, BR1 to BR4, QR1 to QR3, C4, C6, A4, W2 to W6, and the Definition of Done. **Added:** S3 to S7, BR7 to BR11, QR4 to QR6, C7 to C12, A6 to A10, W8 to W12, and D6 to D14. Everything else is unchanged from release 1.

## Terms

- **Notification:** one request from the bank, carrying one JSON object about one payment event.
- **Trace:** the single console line the webhook writes for a request sent to the notification address. Records in Langfuse are always called "Langfuse records", never traces.
- **Acknowledge:** answer the bank with HTTP status 200.
- **Refuse:** answer with an error status, so the bank knows the notification was not accepted.
- **Webhook:** the service that receives notifications and answers the bank.
- **Queue:** the Redis-held list of notifications waiting to be analysed.
- **Job:** one queued notification, identified by its receipt ID.
- **Worker:** the separate service that takes jobs from the queue and analyses them.
- **Model call:** one request from the Worker to the Gemini API.
- **Result line:** the single console line the Worker writes when a job reaches its final outcome, "analysed" or "analysis failed".

## Outcome

- **Who benefits:** the MegaShop operations team, which can see which notifications arrived, which look suspicious, and why. The bank gets a prompt answer and has no reason to resend.
- **Business outcome:** no readable notification is lost, none is resent because MegaShop answered slowly, and every acknowledged one receives a risk assessment or a visible failure.
- **Success signal:** in the acceptance run, 100% of readable notifications are acknowledged within the response times in QR1 with exactly one trace each, and 100% of the acknowledged ones reach a final outcome in the Worker.

## Stories

### S1: Receive, trace, and acknowledge a notification (Must)

As a member of the MegaShop operations team, I want every readable bank notification traced and acknowledged immediately, so that I can prove it arrived and the bank does not resend it.

**Priority rationale:** this is the requested capability.

- **AC1.1 Acknowledge.** Given the webhook is running and the queue is available, when the bank sends a JSON object by HTTP POST to the path `/webhooks/payments`, then the webhook answers with status 200 and the plain text `OK`. AC3.3 covers an unavailable queue.
- **AC1.2 Trace.** Given a notification containing all four fields in BR3, when it is acknowledged, then exactly one trace appears on the webhook's console with the outcome "received", the time of receipt, a receipt ID, and the values of those four fields.
- **AC1.3 Trace before answer.** Given a notification has just been acknowledged, when the service is stopped immediately afterwards, then its trace is already on the console.
- **AC1.4 Missing fields.** Given a JSON object in which any or all of the BR3 fields are absent or null (including an empty object), when it is sent, then it is acknowledged and the trace marks each of those fields "not provided". A value of zero counts as provided.
- **AC1.5 Unusable values.** Given a BR3 field whose value is neither text nor a number, when the notification is sent, then it is acknowledged and the trace marks that field "invalid" without showing its value.
- **AC1.6 Other fields stay private.** Given a notification that also contains fields not listed in BR3, such as a card number or customer name, when it is sent, then it is acknowledged and neither the names nor the values of those fields appear on the console.
- **AC1.7 Repeated notification.** Given a notification already acknowledged, when the bank sends the same one again, then it is acknowledged again and gets its own trace and its own job, with a different receipt ID.

### S2: Refuse unreadable requests safely (Must)

As a member of the MegaShop operations team, I want unreadable requests refused and traced, so that a bad request never looks like a received payment notification and never stops the service.

**Priority rationale:** the address accepts input from outside MegaShop. One bad request must not cause later notifications to be missed.

- **AC2.1 Malformed or empty content.** Given a request declared as JSON, when its content is empty or is not valid JSON, then the service answers with status 400.
- **AC2.2 Not an object.** Given valid JSON that is not an object (a list, text, number, true/false, or null), when it is sent, then the service answers with status 400.
- **AC2.3 Not declared as JSON.** Given a request declared as another type, or with no declared type, whether or not it has content, when it is sent, then the service answers with status 415. A JSON declaration that also states the UTF-8 character set is accepted.
- **AC2.4 Too large.** Given a request declared as JSON whose content exceeds the limit in BR5, when it is sent, then the service answers with status 413.
- **AC2.5 Refusal trace.** Given any refusal under AC2.1 to AC2.4, when the service answers, then exactly one trace appears with the outcome "refused", the time of receipt, a receipt ID, and a short reason. It contains none of the request's content.
- **AC2.6 Safe answer.** Given any refusal under AC2.1 to AC2.4, when the sender reads the answer, then it contains only a short generic message: no submitted content, internal file path, or stack trace.
- **AC2.7 Service continues.** Given any refusal under AC2.1 to AC2.4, when a valid notification is sent next, then it is acknowledged and traced as in S1 without a restart.
- **AC2.8 Wrong address or method.** Given a request to any other path, or to the notification path with a method other than POST, when it is sent, then the service answers with status 404. No trace is required.

### S3: Hand notifications over without delaying the bank (Must)

As a member of the MegaShop operations team, I want each notification queued before it is acknowledged, so that slow analysis never delays the bank and no acknowledged notification is forgotten.

**Priority rationale:** this is the requested separation between fast receipt and heavy processing.

- **AC3.1 Queue before answer.** Given a readable notification, when the webhook answers 200, then the queue has already accepted a job for it, carrying only the content allowed by BR7.
- **AC3.2 Independent of the Worker.** Given the Worker is stopped, slow, or failing, when notifications are sent, then they are still acknowledged within QR1 and their jobs wait in the queue.
- **AC3.3 Queue unavailable.** Given Redis is stopped or does not respond, when a readable notification is sent, then the webhook answers with status 503 and a short generic message within 1 second, and writes exactly one trace with the outcome "not queued" in place of "received".
- **AC3.4 Refusals are not queued.** Given any refusal under S2, when the webhook answers, then no job is created. Refusals keep their S2 statuses while Redis is unavailable.
- **AC3.5 Jobs survive a restart.** Given jobs are waiting, when the whole system is stopped normally and started again, then every waiting job is still processed.

### S4: Analyse each transaction with AI (Must)

As a member of the MegaShop operations team, I want each queued notification assessed by AI, so that I can look first at the ones that seem suspicious.

**Priority rationale:** this is the requested heavy processing.

- **AC4.1 Result.** Given a job in the queue and Gemini available, when the Worker processes it, then exactly one result line appears on the Worker's console with the outcome "analysed", the time, the receipt ID, the risk level, a short reason, and the number of model calls made.
- **AC4.2 Usable answers only.** Given the model returns anything other than one risk level defined in BR8 with a non-empty reason, when the Worker reads it, then the answer is never reported as a result and the call counts as a temporary failure under S5.
- **AC4.3 Incomplete notification.** Given a job whose fields are partly or all "not provided" or "invalid", when it is processed, then it is still analysed and the model is told which fields are missing or invalid.
- **AC4.4 Hostile content.** Given a notification whose fields contain instructions addressed to the model, when it is processed, then the result line still satisfies AC4.1, and no other job, setting, or secret is revealed or changed.
- **AC4.5 Interrupted job.** Given the Worker stops, normally or abruptly, while processing a job, when it runs again, then the job is picked up within 60 seconds and reaches a final outcome without anyone intervening.

### S5: Contain analysis failures (Must)

As a member of the MegaShop operations team, I want failed analyses retried a limited number of times and then set aside visibly, so that a Gemini outage or an exhausted quota neither blocks other work nor runs up cost.

**Priority rationale:** quota errors are expected in normal use. Unlimited retries would make them worse.

- **AC5.1 Temporary failure.** Given a model call that fails with status 429, a 5xx status, a timeout, a connection error, or an unusable answer (AC4.2), when attempts remain under BR9, then the Worker waits as BR9 requires and tries again, and writes one console line stating the receipt ID, the kind of failure, and the time of the next attempt.
- **AC5.2 Recovery.** Given a job whose first call failed temporarily, when a later call succeeds, then the job ends as "analysed" with one result line.
- **AC5.3 Attempts exhausted.** Given every call allowed by BR9 has failed, when the last one fails, then the job ends with one result line with the outcome "analysis failed", the receipt ID, the kind of failure, and the number of calls. No further call is made for it.
- **AC5.4 Permanent failure.** Given Gemini rejects a call for a reason that repeating cannot fix, such as an invalid key or an unknown model, when the Worker receives the answer, then the job ends as in AC5.3 after that single call.
- **AC5.5 Other work continues.** Given one job is waiting for its next attempt, when other jobs are in the queue, then the Worker processes them without waiting for the first.
- **AC5.6 Webhook unaffected.** Given Gemini answers every call with status 429, when the QR1 load is sent, then the webhook still meets QR1.
- **AC5.7 Failed jobs stay visible.** Given a job that ended as "analysis failed", when an operator follows the README, then they can list it with its receipt ID and kind of failure for 7 days.

### S6: See every model call in Langfuse (Must)

As the person accountable for AI cost and quality, I want every model call recorded in Langfuse, so that I can explain a result and see what it cost.

**Priority rationale:** explicitly requested.

- **AC6.1 Record.** Given a completed model call, when 60 seconds have passed, then Langfuse shows a record of it with the model name, the input, the output, the input and output token counts, the duration, and the job's receipt ID.
- **AC6.2 Failed calls.** Given a model call that failed, when 60 seconds have passed, then Langfuse shows it marked as an error with the kind of failure and the receipt ID.
- **AC6.3 Langfuse unavailable.** Given Langfuse is unreachable or rejects the credentials, when a job is processed, then its outcome and result line are the same as if Langfuse were available, and the Worker's console reports that recording failed.
- **AC6.4 Normal stop.** Given a model call has just completed, when the Worker is stopped normally, then the record of that call still reaches Langfuse.

### S7: Run the system as one unit (Must)

As a developer or operator, I want the webhook, the Worker, and Redis to start and recover together, so that nobody has to manage the start order by hand.

**Priority rationale:** three cooperating parts are not usable or testable without it.

- **AC7.1 One command.** Given a clean checkout and a completed environment file, when the operator runs the single start command in the README, then the webhook, the Worker, and Redis run as three separate containers and a notification is analysed from end to end.
- **AC7.2 Redis not ready at start.** Given Redis becomes available up to 60 seconds after the webhook and the Worker, when it does, then both work normally within 30 seconds without being restarted by hand. Until then the webhook answers as in AC3.3.
- **AC7.3 Redis lost while running.** Given Redis stops and returns while the system is running, when it is available again, then both services work normally within 30 seconds without being restarted by hand.
- **AC7.4 Missing Worker settings.** Given a required Gemini or Langfuse setting is absent, when the Worker starts, then it stops with a message naming the setting but not showing any value. The webhook and Redis keep running and jobs wait in the queue.
- **AC7.5 Closed by default.** Given the system is running with its default settings, when connections are attempted from another machine, then none of the three containers can be reached. Redis cannot be reached from the host machine either.

## Business Rules

- **BR1: 200 means received, queued, and traced.** The webhook never answers 200 for a notification it has not both queued and traced. If the queue is unavailable, AC3.3 applies. If an unexpected fault prevents the trace, it answers with status 500 and a generic message. The job may then already exist, so a resend can lead to a second analysis.
- **BR2: Neither receipt nor analysis is proof of payment.** The sender is not verified in this release, and the AI can be wrong or misled. No order, stock, refund, or customer message may depend on a notification, its trace, or its risk level.
- **BR3: Only four notification fields may be kept:** `transactionId`, `status`, `amount`, and `currency`, read from the top level of the JSON object. Values are recorded as received, without checking whether they make business sense. Everything else is discarded by the webhook.
- **BR4: One event, one line.** Each trace, retry line, and result line occupies one console line, with every value labelled. Line breaks and control characters in a received value or in the model's answer must not start a new line or alter the console display. Received text values longer than 100 characters are cut to 100, and the model's reason is cut to 300.
- **BR5: Size limit.** A notification may be at most 100 KB (102,400 bytes).
- **BR6: Receipt identity.** The service creates the receipt ID, which is unique per request and never taken from the sender. Times are recorded in UTC, to at least the second.
- **BR7: Each destination gets only what it needs.** A job holds the receipt ID, the time of receipt, and the four BR3 fields after the BR4 cut, with missing or invalid ones marked as such. Gemini receives `status`, `amount`, `currency`, and whether a transaction ID was provided, but not the ID itself. Langfuse receives what Gemini receives and returns, plus the receipt ID and technical details of the call.
- **BR8: Risk levels.** The analysis gives exactly one level. **Low:** all fields are present and consistent with an ordinary payment. **Medium:** something is missing, invalid, or unusual. **High:** values contradict each other or look manipulated, such as a negative amount on a completed payment or text addressed to the model.
- **BR9: Retry limit.** A job makes at most 4 model calls in its lifetime. This includes the first call, calls cut short by a Worker stop, and any repeats a library makes by itself. The waits before the second, third, and fourth calls are at least 5, 10, and 20 seconds. If Gemini states a longer wait, that wait is used, up to 60 seconds. A call unanswered after 30 seconds has failed.
- **BR10: Delivery.** Every acknowledged notification reaches a final outcome. In rare cases, such as an abrupt stop, a job may be analysed twice; both result lines then carry the same receipt ID. If Redis accepts a job just after the webhook has given up and answered 503, that job may be analysed as well as the resent one.
- **BR11: Retention.** Successfully analysed jobs are removed from Redis. Failed jobs are removed after 7 days.

## Quality Requirements

- **QR1: Response time.** With 1,000 valid notifications of up to 2 KB sent 10 at a time from the same machine, at least 99% are answered within 200 milliseconds and all within 1 second. This holds whether the Worker is running, stopped, or failing.
- **QR2: No loss under that load.** In the QR1 run, all 1,000 are acknowledged, exactly 1,000 "received" traces appear, and exactly 1,000 jobs are created. This run must not make 1,000 real Gemini calls: stop the Worker or simulate Gemini.
- **QR3: Privacy.** No console output, job, model call, or Langfuse record contains notification content beyond what BR3 and BR7 allow, including when an error occurs. None contains an API key or other credential.
- **QR4: Analysis time.** With Gemini available and an empty queue, 20 notifications sent one at a time each have a result line within 30 seconds of being acknowledged.
- **QR5: Durability.** A normal stop loses no job. If Redis stops abruptly, at most the jobs acknowledged in the last second may be lost.
- **QR6: Analysis quality (Should).** On a fixed set of 10 synthetic notifications, with expected levels written down before the run and all three BR8 levels represented, at least 8 receive the expected level.

## Constraints

- **C1:** The service is built with Node.js and Express. *Source: requester.*
- **C2:** Notifications arrive as JSON. *Source: requester.*
- **C3:** Traces go to the console. *Source: requester.*
- **C4:** Payment data must not be logged. *Source: project Developer standards.* D2 and D9 grant limited exceptions for the fields in BR3 and BR7.
- **C5:** The listening port must be configurable per environment, with a default documented in the README. *Source: needed to run the service in more than one environment.*
- **C6:** The webhook must start without any AI or Langfuse settings. The Worker requires them and uses the setting names already present in the project's sample environment file. *Source: only the Worker calls these services.*
- **C7:** Redis is the message broker and runs in its own container. *Source: requester.*
- **C8:** The webhook, the Worker, and Redis are described in one `docker-compose.yml` at the project root. *Source: requester.*
- **C9:** The Worker is a separate service from the webhook. *Source: requester.*
- **C10:** The analysis uses the Gemini API. The model is configurable per environment. *Source: requester; existing sample environment file.*
- **C11:** Model calls are recorded in Langfuse through OpenTelemetry. *Source: requester.*
- **C12:** The S5 failures must be reproducible on demand without exhausting a real quota or using an invalid live account. Engineering chooses the method and documents it in the README. *Source: needed by QA to verify S5.*

## Assumptions

| ID | Assumption | If it is wrong |
| --- | --- | --- |
| A1 | The bank is not yet named and no message format was supplied. The BR3 field names are placeholders. | Notifications are still acknowledged, but traces show "not provided". Update BR3 to the bank's real names. |
| A2 | The bank accepts status 200 with the text `OK` as an acknowledgement. | The bank may resend or report failures. Update AC1.1. |
| A3 | Each request carries one notification, as a JSON object of at most 100 KB. | Lists or larger messages would be refused. Revisit AC2.2 and BR5. |
| A4 | This release runs only locally or in a closed test environment, with synthetic data. | Anyone could submit false notifications and cause paid model calls, and real payment data would reach Google and Langfuse. W1 and W6 become Musts before release. |
| A5 | The bank waits at least 1 second for an answer. | The bank may resend notifications already received. Tighten QR1. |
| A6 | "Order validation" means assessing the notification itself. MegaShop has supplied no order data to compare it with. | The analysis cannot tell whether an order exists or the amount is right. A new story and access to order data are needed. |
| A7 | The bank resends a notification that is answered with status 503. | Notifications sent while Redis is unavailable are lost, leaving only a "not queued" trace. The webhook would need its own temporary store. |
| A8 | Sending the BR7 fields to Google and Langfuse is acceptable for synthetic data. Their terms on storage and reuse have not been reviewed. | Real data must not be sent until the person accountable for privacy approves it. |
| A9 | The Gemini quota covers normal test use, and up to 4 calls per notification is an acceptable cost. | Many jobs end as "analysis failed". Raise the quota, lower BR9, or bring W12 forward. |
| A10 | A risk level and a short reason are what operations needs from the analysis. | Results are produced but not used. Revisit AC4.1 and BR8. |

## Won't (This Release)

- **W1: Verifying the sender** (signature, shared secret, or address allowlist). It depends on the bank's method, which is unknown. It is the first item for the next release and is **required before any live use**.
- **W2: Acting on notifications or risk levels,** such as updating orders, stock, refunds, or customer messages. Not requested, and unsafe before W1.
- **W3: Keeping a history of notifications or results.** *Narrowed in release 2:* jobs are now held in Redis until they are processed (BR11). The consoles and Langfuse remain the only record of successful results.
- **W4: Detecting duplicates.** A resent notification is analysed again, which costs one more analysis but changes nothing else. Required together with W2.
- **W5: Sending webhook traces to Langfuse or another monitoring service.** *Narrowed in release 2:* model calls are now recorded in Langfuse (S6). Webhook traces still go to the console only.
- **W6: Rate limiting on the webhook.** Not needed in a closed environment (A4). It matters more now that each notification can cause paid model calls. Reconsider with W1.
- **W7: Dashboards, alerts, or a user interface.**
- **W8: Comparing notifications with real orders.** No order data is available (A6).
- **W9: Using Redis as a cache.** The request mentions "queue/cache", but nothing in this release needs a cache. Redis serves as the queue only.
- **W10: Re-running failed jobs** by command or automatically. They can be listed (AC5.7) but not resubmitted.
- **W11: A fallback AI provider** when Gemini is unavailable.
- **W12: Pacing model calls to stay under the quota.** A large burst can exhaust the quota and leave jobs as "analysis failed". BR9 limits the cost.

## Definition of Done

1. From a clean checkout, a person following only the README can install, configure, start, test, and stop the service.
2. Every acceptance criterion in S1 to S7 passes against the running system, with evidence recorded by ID. Release 1 evidence for S1 and S2 does not carry over, because the webhook changes.
3. The QR1 load run meets QR1 and QR2 twice: once with the Worker stopped, and once with every model call answered by a simulated status 429. The QR4 and QR6 runs are also done, and all results are recorded.
4. A notification containing a synthetic card number and customer name is sent, and neither appears on any console, in Redis, in the model's input, or in Langfuse.
5. The README states that the sender is not verified, that the system must not be used with a live bank, that notification fields are sent to Google and Langfuse, and that risk levels are advisory.
6. One notification is followed by its receipt ID from the webhook trace to the result line to the Langfuse record, and the evidence is recorded.
7. QA has no open Critical or High finding. Any open Medium finding is accepted in the decision log.

## Decision Log

D1 to D5 were made on 2026-12-24 and D6 to D14 on 2026-12-29, all by the Product Owner and subject to the requester's confirmation. D7 and D8 extend D1 and D3.

| ID | Decision | Reason | Alternatives rejected |
| --- | --- | --- | --- |
| D1 | Answer 200 only to readable notifications and refuse the rest. | A 200 tells the bank it need not resend. Giving it for unreadable content would hide lost notifications. | Always answer 200: simpler, but failures become invisible to the bank. |
| D2 | Trace four named fields instead of the whole notification. | It proves receipt and identifies the payment without copying card or personal data into the console. | Trace everything: easier to diagnose, but conflicts with C4. Trace everything except known sensitive fields: unsafe while the bank's format is unknown. |
| D3 | Write the trace before answering. | It guarantees that every acknowledged notification has a trace. | Answer first: marginally faster, but a stop in between loses the trace. |
| D4 | Defer sender verification and prohibit live use until it exists. | The bank's method is unknown, and nothing acts on notifications yet. | Invent a method now: likely to be discarded. Allow live use without it: false payment notifications could be trusted. |
| D5 | Acknowledge notifications with missing or invalid fields. | The bank's format is unconfirmed, and refusing could cause repeated resends of a genuine notification. | Require all four fields: stricter, but based on an unconfirmed format. |
| D6 | Analyse notifications in a separate Worker fed by a Redis queue. This narrows W3 and W5. | The requester asked for it, and it keeps slow AI calls away from the bank's answer. | Analyse inside the webhook: fewer parts, but the bank would wait for Gemini. |
| D7 | Answer 503 when a notification cannot be queued. | A 200 would tell the bank not to resend a notification that will never be analysed. | Answer 200 and only trace it: the loss is invisible to the bank. Hold it in the webhook's memory: lost if the webhook stops. |
| D8 | Queue first, then trace, then answer. | A "received" trace then always means the job exists. | Trace first: the trace would claim success for a notification that might not be queued. |
| D9 | Withhold the transaction ID and all fields outside BR3 from Gemini and Langfuse. | The ID does not help the assessment, and the receipt ID is enough to connect the records. | Send the whole notification: possibly a richer analysis, but it could send card or personal data to third parties. |
| D10 | Make the analysis advisory, with three risk levels and a reason. | The sender is unverified, there is no order data, and AI answers can be wrong. | Approve or reject payments automatically: unsafe before W1 and W8. |
| D11 | Limit each job to 4 model calls with growing waits, then set it aside visibly. | It rides out short quota limits while capping cost and preventing endless retries. | Retry until success: unlimited cost and a growing queue. Never retry: a brief limit would lose the analysis. |
| D12 | Require both services to recover when Redis returns, not only to start in the right order. | Redis can also restart while the system is running, which start order alone does not cover. | Rely on start order only: simpler, but a later Redis restart could need manual action. |
| D13 | Keep analysing when Langfuse is unavailable. | Monitoring must not stop the work it monitors. | Stop until Langfuse returns: complete records, but an outage there would halt analysis. |
| D14 | Accept losing up to 1 second of jobs if Redis stops abruptly. | It is proportionate for synthetic data and protects the QR1 response time. | Guarantee no loss: may slow every answer. Reconsider before live use. |
