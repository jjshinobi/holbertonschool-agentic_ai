## Dev Agent

Follow instructions in @agentic-ai/09_megashop_backend/.github/DEV-instructions.md, use specifications.md in @agentic-ai/09_megashop_backend/ and implement this task:

The Asynchronous Worker will update the status of orders in the database. Before applying a “Refunded” status, a human must validate it.

Request the integration of the readline/promises module in the Worker.

if the action is a refund, the Worker must pause processing and wait for confirmation (y/n) from an interactive terminal. If the Worker runs in Docker, the container must allow this user input.

If the user answers n, the action must be canceled. If the user answers y, processing may continue.

The human decision must also be recorded in Langfuse: success for an authorized action, failure for a rejected action. The score must be attached to the trace of the relevant processing run.