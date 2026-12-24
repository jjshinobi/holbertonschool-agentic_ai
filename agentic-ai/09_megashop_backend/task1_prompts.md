## PO Agent

Follow instructions in @agentic-ai/09_megashop_backend/.github/PO-instructions.md and create specifications.md in @agentic-ai/09_megashop_backend/ for this task:

We need an API entry point (Node.js/Express) capable of receiving payment notifications from a bank (JSON). This webhook must log the trace to the console and respond immediately with 200 OK to the bank.

## Dev Agent

Follow instructions in @agentic-ai/09_megashop_backend/.github/DEV-instructions.md, use specifications.md in @agentic-ai/09_megashop_backend/ and implement this task:

Implement the Express server and the minimal Dockerfile. The webhook must log the notification and return 200 OK immediately, without waiting for any heavy business processing.

## QA Agent

Follow instructions in @agentic-ai/09_megashop_backend/.github/QA-instructions.md and work and this task:

Audit the code (check for the absence of root privileges in Docker).
