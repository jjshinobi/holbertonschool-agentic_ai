## PO Agent

Follow instructions in @agentic-ai/09_megashop_backend/.github/PO-instructions.md and update specifications.md in @agentic-ai/09_megashop_backend/ for this task:

The webhook is fast, but the heavy processing (order validation) must be done asynchronously. The application needs a separate "Worker" service and a queue system (Message Broker). 

Update the requirements specification. The architecture must now include a Redis container (which will serve as the queue/cache) in a docker-compose.yml. 

Generate the complete Compose file (Express App + Worker + Redis) and the Worker code that listens to Redis. The Worker must perform AI-based transaction analysis using the Gemini API. This LLM call must be traced in Langfuse using OpenTelemetry.

## Dev Agent

Follow instructions in @agentic-ai/09_megashop_backend/.github/DEV-instructions.md, use specifications.md in @agentic-ai/09_megashop_backend/ and implement this task:

The webhook is fast, but the heavy processing (order validation) must be done asynchronously. The application needs a separate "Worker" service and a queue system (Message Broker).

Generate the complete Compose file (Express App + Worker + Redis) and the Worker code that listens to Redis. The Worker must perform AI-based transaction analysis using the Gemini API. This LLM call must be traced in Langfuse using OpenTelemetry.

## QA Agent

Follow instructions in @agentic-ai/09_megashop_backend/.github/QA-instructions.md and work and this task:

Identify asynchronous connection errors. What happens if Redis is not yet available at startup? The project must handle this case using an application-side retry mechanism or a Redis healthcheck combined with depends_on and condition: service_healthy. Also verify that the Worker handles a potential 429 error (Gemini quota exceeded) gracefully, without blocking the webhook or entering an infinite retry loop.
