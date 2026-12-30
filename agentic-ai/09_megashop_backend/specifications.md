# MegaShop Backend: Bank Payment Webhook Specification

**Status:** ready for development, with assumptions A1 to A5 to be confirmed by the requester
**Last updated:** 2026-12-24

This release lets MegaShop receive payment notifications from a bank, record a trace of each one, and acknowledge it immediately. It does not act on them. The sender is not verified, so **this release must not be exposed to the public internet or connected to a live bank** (see BR2 and W1).

## Terms

- **Notification:** one request from the bank, carrying one JSON object about one payment event.
- **Trace:** the single console line the service writes for a request sent to the notification address.
- **Acknowledge:** answer the bank with HTTP status 200.
- **Refuse:** answer with an error status, so the bank knows the notification was not accepted.

## Outcome

- **Who benefits:** the MegaShop operations team, which can see which notifications arrived and when. The bank gets a prompt answer and has no reason to resend.
- **Business outcome:** no readable notification is lost without a trace, and none is resent because MegaShop answered slowly.
- **Success signal:** in the acceptance run, 100% of readable notifications are acknowledged and have exactly one trace each, within the response times in QR1.

## Stories

### S1: Receive, trace, and acknowledge a notification (Must)

As a member of the MegaShop operations team, I want every readable bank notification traced and acknowledged immediately, so that I can prove it arrived and the bank does not resend it.

**Priority rationale:** this is the requested capability.

- **AC1.1 Acknowledge.** Given the service is running, when the bank sends a JSON object by HTTP POST to the path `/webhooks/payments`, then the service answers with status 200 and the plain text `OK`.
- **AC1.2 Trace.** Given a notification containing all four fields in BR3, when it is acknowledged, then exactly one trace appears on the console with the outcome "received", the time of receipt, a receipt ID, and the values of those four fields.
- **AC1.3 Trace before answer.** Given a notification has just been acknowledged, when the service is stopped immediately afterwards, then its trace is already on the console.
- **AC1.4 Missing fields.** Given a JSON object in which any or all of the BR3 fields are absent or null (including an empty object), when it is sent, then it is acknowledged and the trace marks each of those fields "not provided". A value of zero counts as provided.
- **AC1.5 Unusable values.** Given a BR3 field whose value is neither text nor a number, when the notification is sent, then it is acknowledged and the trace marks that field "invalid" without showing its value.
- **AC1.6 Other fields stay private.** Given a notification that also contains fields not listed in BR3, such as a card number or customer name, when it is sent, then it is acknowledged and neither the names nor the values of those fields appear on the console.
- **AC1.7 Repeated notification.** Given a notification already acknowledged, when the bank sends the same one again, then it is acknowledged again and gets its own trace with a different receipt ID.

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

## Business Rules

- **BR1: 200 means received and traced.** The service never answers 200 for a notification it has not traced. If an unexpected fault prevents the trace, it answers with status 500 and a generic message.
- **BR2: Receipt is not proof of payment.** The sender is not verified in this release. No order, stock, refund, or customer message may depend on a notification or its trace.
- **BR3: Only four notification fields may be traced:** `transactionId`, `status`, `amount`, and `currency`, read from the top level of the JSON object. Values are recorded as received, without checking whether they make business sense.
- **BR4: One trace, one line.** Each trace occupies one console line, with every value labelled. Line breaks and control characters in a received value must not start a new line or alter the console display. Text values longer than 100 characters are cut to 100.
- **BR5: Size limit.** A notification may be at most 100 KB (102,400 bytes).
- **BR6: Receipt identity.** The service creates the receipt ID, which is unique per request and never taken from the sender. Times are recorded in UTC, to at least the second.

## Quality Requirements

- **QR1: Response time.** With 1,000 valid notifications of up to 2 KB sent 10 at a time from the same machine, at least 99% are answered within 200 milliseconds and all within 1 second.
- **QR2: No loss under that load.** In the QR1 run, all 1,000 are acknowledged and exactly 1,000 "received" traces appear.
- **QR3: Privacy.** Console output never contains notification content beyond the fields in BR3, including when an error occurs.

## Constraints

- **C1:** The service is built with Node.js and Express. *Source: requester.*
- **C2:** Notifications arrive as JSON. *Source: requester.*
- **C3:** Traces go to the console. *Source: requester.*
- **C4:** Payment data must not be logged. *Source: project Developer standards.* D2 grants a limited exception for the fields in BR3.
- **C5:** The listening port must be configurable per environment, with a default documented in the README. *Source: needed to run the service in more than one environment.*
- **C6:** The service must start without the AI and Langfuse settings already present in the project's sample environment file. *Source: this release uses neither.*

## Assumptions

| ID | Assumption | If it is wrong |
| --- | --- | --- |
| A1 | The bank is not yet named and no message format was supplied. The BR3 field names are placeholders. | Notifications are still acknowledged, but traces show "not provided". Update BR3 to the bank's real names. |
| A2 | The bank accepts status 200 with the text `OK` as an acknowledgement. | The bank may resend or report failures. Update AC1.1. |
| A3 | Each request carries one notification, as a JSON object of at most 100 KB. | Lists or larger messages would be refused. Revisit AC2.2 and BR5. |
| A4 | This release runs only locally or in a closed test environment, with synthetic data. | Anyone could submit false notifications. W1 becomes a Must before release. |
| A5 | The bank waits at least 1 second for an answer. | The bank may resend notifications already received. Tighten QR1. |

## Won't (This Release)

- **W1: Verifying the sender** (signature, shared secret, or address allowlist). It depends on the bank's method, which is unknown. It is the first item for the next release and is **required before any live use**.
- **W2: Acting on notifications,** such as updating orders, stock, refunds, or customer messages. Not requested, and unsafe before W1.
- **W3: Storing notifications** in a database, file, or queue. The console is the only record, so history is lost if console output is not kept.
- **W4: Detecting duplicates.** Repeats have no effect while nothing acts on notifications. Required together with W2.
- **W5: Sending traces to Langfuse or another monitoring service.** The request is for the console only.
- **W6: Rate limiting.** Not needed in a closed environment (A4). Reconsider with W1.
- **W7: Dashboards, alerts, or a user interface.**

## Definition of Done

1. From a clean checkout, a person following only the README can install, configure, start, test, and stop the service.
2. Every acceptance criterion in S1 and S2 passes against the running service, with evidence recorded by ID.
3. The QR1 load run meets QR1 and QR2, and the results are recorded.
4. A notification containing a synthetic card number and customer name is sent, and neither appears on the console.
5. The README states that the sender is not verified and that the service must not be used with a live bank.
6. QA has no open Critical or High finding. Any open Medium finding is accepted in the decision log.

## Decision Log

All decisions were made on 2026-12-24 by the Product Owner and are subject to the requester's confirmation.

| ID | Decision | Reason | Alternatives rejected |
| --- | --- | --- | --- |
| D1 | Answer 200 only to readable notifications and refuse the rest. | A 200 tells the bank it need not resend. Giving it for unreadable content would hide lost notifications. | Always answer 200: simpler, but failures become invisible to the bank. |
| D2 | Trace four named fields instead of the whole notification. | It proves receipt and identifies the payment without copying card or personal data into the console. | Trace everything: easier to diagnose, but conflicts with C4. Trace everything except known sensitive fields: unsafe while the bank's format is unknown. |
| D3 | Write the trace before answering. | It guarantees that every acknowledged notification has a trace. | Answer first: marginally faster, but a stop in between loses the trace. |
| D4 | Defer sender verification and prohibit live use until it exists. | The bank's method is unknown, and nothing acts on notifications yet. | Invent a method now: likely to be discarded. Allow live use without it: false payment notifications could be trusted. |
| D5 | Acknowledge notifications with missing or invalid fields. | The bank's format is unconfirmed, and refusing could cause repeated resends of a genuine notification. | Require all four fields: stricter, but based on an unconfirmed format. |
