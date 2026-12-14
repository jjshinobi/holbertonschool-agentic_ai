# MegaShop-B2B — Cloud System Architecture

## Executive Summary

MegaShop-B2B adopts a **decoupled, multi-AZ, polyglot cloud architecture** designed to sustain **50,000 concurrent wholesale users** without cascading failures. We isolate the shopping cart hot path onto a dedicated in-memory **Redis/Valkey Cluster** paired with a pre-warmed catalog cache to guarantee **< 50ms p95 latency** and full cart continuity during primary database outages. Complete legal auditability is enforced via an **append-only Kafka event bus** fed by a **Transactional Outbox (CDC)** and service emitters, archived with cryptographic hash-chaining into **WORM Object Storage (Compliance Mode)**. Finally, the 4-second external banking API is strictly isolated behind an **asynchronous, idempotent Payment Worker bulkhead** (`HTTP 202 Accepted` + SSE/WebSocket updates) so slow bank I/O never exhausts API threads or database connections.

---

## 1. Context & Constraints

### Business Goals & Load Profile
- **Platform:** MegaShop-B2B, a wholesale purchasing platform for professional buyers (multi-line bulk orders, account-specific contract pricing, B2B credit/invoicing, strict legal traceability).
- **Peak Concurrency:** **50,000 concurrent users** during peak purchasing windows.

### Hard Technical Constraints
1. **Shopping Cart Speed & Resilience:** Cart operations must achieve **< 50ms latency** and **remain available when the primary database is temporarily unavailable**.
2. **Immutable Legal Audit Trail:** Complete history of **all actions** must be stored in **immutable, tamper-evident audit logs** for legal/regulatory purposes.
3. **Slow External Banking API:** Payment processing must integrate with an external banking API averaging **4 seconds response time** (with significantly higher tail latency and outage risk) without degrading platform stability or UX.

### Explicit Assumptions (To Confirm with Stakeholders)
Because the project brief omits cloud vendor, legal jurisdiction, and exact SLA bounds, this design makes the following explicit assumptions:
- **Cloud Vendor:** Cloud-agnostic architecture mapped primarily to **AWS** managed services, with **GCP / Azure / Open-Source** equivalents provided in Section 6.
- **Latency Definition (`< 50ms`):** Measured **server-side at the regional API Gateway (p95)** for cart read/write operations; end-to-end client WAN RTT depends on buyer geography (mitigated via regional edge PoPs and HTTP/2+HTTP/3 keep-alive).
- **Peak Traffic Math:** 50,000 concurrent B2B buyers with an average 6-second think/action interval yield **~8,300 aggregate RPS** (~4,500 catalog/pricing reads/s, ~3,000 cart operations/s, ~800 account/order/checkout operations/s, including **~200 payment initiations/s** at burst peak).
- **B2B Cart Size:** Average wholesale cart contains 50–200 line items (~25–50 KB serialized).
- **Legal Retention:** **7–10 years** (standard commercial/financial/tax audit retention in EU/US), requiring WORM (Write-Once-Read-Many) immutability.
- **Compliance & Privacy:** Payment instruments are tokenized / bank-mandated to minimize PCI-DSS scope; B2B user PII is subject to GDPR/privacy regulations (resolved alongside immutability via pseudonymization/crypto-shredding).
- **Availability & Recovery Targets:** Multi-AZ deployment in a single primary region (3 AZs); RPO ≈ 0 for committed orders/payments, RPO ≤ 1s for active carts, RTO < 5 minutes for primary RDBMS failover.

---

## 2. High-Level Architecture

### Infrastructure Diagram (Mermaid)

```mermaid
flowchart TB
    subgraph Clients["B2B Clients"]
        Web["Web / Mobile Portal<br/>(HTTP/3 + SSE/WebSocket)"]
        ERP["Customer ERP / EDI<br/>(REST API)"]
    end

    subgraph Edge["Edge & Ingress Layer (Multi-AZ)"]
        CDN["CDN + WAF + DDoS Protection"]
        APIGW["API Gateway & L7 Load Balancer<br/>(TLS Termination, Rate Limits, JWT AuthZ)"]
    end

    subgraph AppTier["Stateless Compute Tier (Kubernetes / ECS — Auto-Scaled Multi-AZ)"]
        direction LR
        CartSvc["Cart Service<br/>(Hot Path, Zero Primary DB Calls)"]
        CommerceSvc["Core Commerce & Order Service<br/>(Catalog, Pricing, Checkout, Accounts)"]
        RealtimeSvc["Realtime Notification Gateway<br/>(SSE / WebSockets)"]
        PayWorkers["Payment Worker Pool<br/>(Bounded Bulkhead, Circuit Breaker)"]
        Reconciler["Payment Reconciliation Cron<br/>(Timeout & Drift Sweeper)"]
        AuditSink["Audit Archiver & Signer<br/>(Hash-Chaining + Parquet Batching)"]
    end

    subgraph HotData["Low-Latency In-Memory Tier (Multi-AZ)"]
        CartRedis[("Cart Store<br/>Redis/Valkey Cluster<br/>Sharded + AOF + noeviction")]
        CacheRedis[("Catalog & Pricing Cache<br/>Redis/Valkey Cluster<br/>allkeys-lru + Stale-While-Revalidate")]
    end

    subgraph CoreData["Transactional ACID Tier (Multi-AZ)"]
        Pooler["Connection Pooler<br/>(PgBouncer / RDS Proxy)"]
        PGPrimary[("Primary RDBMS<br/>PostgreSQL Multi-AZ<br/>Orders, Payments, Catalog, Outbox")]
        PGReplica[("PostgreSQL Read Replicas<br/>Catalog & Reporting Reads")]
        CDC["CDC / Outbox Relay<br/>(Debezium / Managed Pipe)"]
    end

    subgraph AsyncBus["Messaging & Event Streaming (Multi-AZ, RF=3)"]
        PayQueue[["Durable Payment Queue<br/>(SQS FIFO / RabbitMQ)"]]
        PayDLQ[["Payment Dead-Letter Queue<br/>(DLQ + Alerting)"]]
        Kafka[["Immutable Audit & Event Bus<br/>(Apache Kafka / MSK, acks=all)"]]
    end

    subgraph AuditTier["Legal Immutable Storage & Query Tier"]
        WORM[("WORM Object Storage<br/>S3 Object Lock — Compliance Mode<br/>7–10 Yr Retention + KMS Signed")]
        AuditQuery["Audit Query Engine<br/>(Athena / Trino + 90-Day Hot Index)"]
    end

    subgraph External["External Dependencies"]
        BankAPI["External Banking API<br/>(~4s avg latency, rate-limited)"]
        IdP["Identity Provider (OIDC / SSO)<br/>(Cached JWKS)"]
    end

    subgraph CrossCutting["Security & Observability Plane"]
        KMS["KMS / HSM & Secrets Manager"]
        Obs["OTel Tracing, Metrics & Alerts<br/>(Prometheus / Datadog)"]
    end

    %% Client & Edge flows
    Web --> CDN --> APIGW
    ERP --> CDN
    APIGW -.->|"JWKS Cache"| IdP

    %% Synchronous hot paths
    APIGW -->|"<50ms Cart API"| CartSvc
    APIGW -->|"Catalog / Checkout (202 Accepted)"| CommerceSvc
    APIGW <-->|"Async Order/Payment Status"| RealtimeSvc

    %% Cart isolation (NEVER touches PGPrimary)
    CartSvc <-->|"Sub-2ms R/W"| CartRedis
    CartSvc -->|"SKU & Contract Price Snapshot"| CacheRedis
    CartSvc -.->|"Async Signed Audit Event"| Kafka

    %% Core commerce & Outbox
    CommerceSvc --> Pooler --> PGPrimary
    CommerceSvc -->|"Cached Reads"| CacheRedis
    CommerceSvc -->|"Fallback Reads"| PGReplica
    PGPrimary -->|"Sync/Async Repl"| PGReplica
    PGPrimary -->|"WAL / Outbox Table"| CDC
    CDC -->|"Catalog Cache Invalidation"| CacheRedis
    CDC -->|"Guaranteed Tx Audit Events"| Kafka
    CDC -->|"PaymentRequested"| PayQueue

    %% Async Payment flow
    PayQueue -->|"Bounded Concurrency"| PayWorkers
    PayWorkers -->|"Idempotent HTTP + Timeout + CB"| BankAPI
    BankAPI -.->|"Optional Webhook"| APIGW
    PayWorkers -->|"Commit Status + Outbox"| Pooler
    PayWorkers -.->|"Poison / Exhausted Retries"| PayDLQ
    Reconciler -->|"Poll Stuck PENDING_PAYMENT"| Pooler
    Reconciler -->|"Status Inquiry"| BankAPI
    CDC -->|"PaymentSettled / Failed"| RealtimeSvc

    %% Audit pipeline
    Kafka -->|"Consume & Verify"| AuditSink
    AuditSink -->|"Sign Merkle Root / Hash Chain"| KMS
    AuditSink -->|"Immutable Parquet Write"| WORM
    WORM --> AuditQuery

    %% Cross-cutting
    AppTier -.->|"Traces / Metrics / Logs"| Obs
    AppTier -.->|"Secrets / TLS / Token Keys"| KMS
```

### Component Responsibilities

| Component | Responsibility | Scaling & Isolation Pattern |
|---|---|---|
| **CDN / WAF / API Gateway** | TLS termination, DDoS/WAF protection, per-tenant rate limiting, stateless JWT signature verification via cached JWKS, routing. | Managed multi-AZ edge; zero database calls on auth check. |
| **Cart Service** | Handles all shopping cart CRUD (`GET/PUT/PATCH/DELETE /cart`). Reads SKU display metadata/prices exclusively from Catalog Cache; writes cart state exclusively to Cart Redis/Valkey. | Stateless horizontal pods; **hard bulkhead** — zero network route or credentials to PostgreSQL. |
| **Core Commerce & Order Service** | Modular monolith (clear internal seams for Catalog, B2B Accounts/Pricing, Inventory, Orders/Checkout). Authoritatively validates prices, credit limits, and stock at checkout; commits Order + PaymentIntent + Outbox atomically. | Stateless pods scaled on CPU/RPS; accesses PostgreSQL solely through connection pooler. |
| **Payment Worker Pool** | Consumes `PaymentRequested` jobs, enforces bank rate-limit concurrency cap, forwards idempotency keys to External Banking API, handles circuit breaking and retries, writes settled state back to PostgreSQL. | Isolated worker deployment scaled on queue depth up to bank concurrency ceiling. |
| **Payment Reconciliation Cron** | Periodically scans `PENDING_PAYMENT` orders exceeding SLA (e.g., > 60s), queries bank status endpoint to resolve ambiguous timeouts, and triggers inventory release on confirmed failure/expiry. | Leader-elected scheduled worker; prevents orphaned orders or silent double-charges. |
| **Realtime Notification Gateway** | Pushes asynchronous `ORDER_CONFIRMED` / `PAYMENT_FAILED` transitions to connected clients over SSE/WebSockets (backed by Redis Pub/Sub or Kafka fan-out), with REST status polling fallback. | Stateless gateway pods with sticky connections; independent of checkout API threads. |
| **CDC / Outbox Relay** | Streams committed rows from PostgreSQL's `outbox_events` table (via logical replication WAL) to Kafka and the Payment Queue, guaranteeing at-least-once delivery without dual-write bugs. | Multi-AZ Debezium / managed CDC connectors. |
| **Audit Archiver & Signer** | Consumes all action events from Kafka, verifies schema, builds per-partition SHA-256 hash chains signed via KMS, and writes compressed Parquet batches to WORM Object Storage. | Partition-scaled stateless consumer group; idempotent deterministic object keys. |

*Note on Service Boundaries (Rule 6 — Day-One Pragmatism):* Rather than proliferating 15+ microservices on day one, core business domains (Catalog, Accounts, Contract Pricing, Orders) remain a **well-modularized service** sharing PostgreSQL schemas with clear extraction seams. Only **Cart Service**, **Payment Workers**, **Realtime Gateway**, and **Audit Archiver** are physically separated because the business constraints explicitly demand independent fault isolation and scaling profiles for those four boundaries.

---

## 3. Constraint-by-Constraint Walkthrough & Failure Modeling

### Constraint 1: Cart `< 50ms` Latency & Primary DB Outage Resilience

**Normal Flow:**
1. Client sends `PATCH /v1/cart/items` over a reused HTTP/2 or HTTP/3 connection.
2. API Gateway validates the B2B buyer's JWT locally using cached JWKS (`~1–2 ms`).
3. Cart Service reads/mutates the cart hash/JSON (`cart:{org_id}:{user_id}`) in the dedicated **Cart Redis/Valkey Cluster** (`~2–4 ms`), pulling SKU names, MOQs, and contract tier prices from the **Catalog/Pricing Cache** (`~1–2 ms`).
4. Cart Service emits an `AuditEvent(CART_ITEM_UPDATED)` into a non-blocking local Kafka producer buffer (`~1–2 ms`) and returns the updated cart.

**Server-Side Latency Budget (p95 Target: `< 50ms`):**

| Stage | p50 | p95 Budget |
|---|---|---|
| Edge / API Gateway + TLS Keep-Alive + WAF | 3 ms | 8 ms |
| Stateless JWT Verification (cached JWKS) | 1 ms | 2 ms |
| Cart Service Compute & Serialization (50 KB cart) | 2 ms | 5 ms |
| Cart Redis/Valkey R/W + Catalog Cache Read (same-AZ) | 2 ms | 6 ms |
| Non-blocking Audit Event Enqueue | 1 ms | 3 ms |
| Intra-VPC Network & Safety Buffer | 4 ms | 10 ms |
| **Total Server-Side Latency** | **13 ms** | **34 ms (< 50 ms)** |

**Explicit Failure & Degraded-Mode Behavior:**
- **Primary PostgreSQL goes down:** Cart Service has **no runtime dependency** on PostgreSQL. Catalog Cache serves SKU/pricing metadata with **Stale-While-Revalidate** (e.g., 15-minute fresh TTL, 24-hour stale fallback). Buyers continue adding, editing, and reviewing wholesale carts at `< 50ms`. Only *final Checkout submission* returns a graceful `503 Service Unavailable (Retry-After)` or enters a queued checkout draft mode until PostgreSQL failover completes (`< 60s` Multi-AZ automated failover).
- **Catalog Cache miss or eviction:** If a cold SKU misses Catalog Cache while PostgreSQL is healthy, Commerce/Read-Replica hydrates the cache. If PostgreSQL is *also* down, Cart Service accepts the SKU addition flagged `pricing_status: PENDING_VALIDATION` so the buyer's workflow is not blocked; authoritative pricing is enforced at checkout.
- **Cart Redis/Valkey shard primary fails:** Multi-AZ replica promotes automatically (~10–20s). With AOF (`appendfsync everysec`), maximum data loss window is ≤ 1 second of uncommitted cart edits on that single shard (~1/N of users, where N = shard count). Separate `noeviction` policy on the Cart Cluster prevents catalog cache spikes from ever evicting active carts.

---

### Constraint 2: Complete, Immutable Legal Audit Logs

**Dual-Path Capture (Zero Gaps, Zero OLTP Contention):**
1. **Transactional Business Actions (Orders, Payments, Credit Changes, Account Admin):** Written atomically to PostgreSQL's `outbox_events` table in the **same ACID transaction** as the state change. CDC tails the WAL into Kafka. **Guarantee:** It is impossible to commit an order or payment without producing its legal audit record.
2. **Non-RDBMS & Edge Actions (Cart Mutations, Login/Logout, Permission Checks, API Access):** Emitted asynchronously by services/gateway to dedicated Kafka topics (`audit.cart`, `audit.auth`, `audit.access`) with `acks=all`, `min.insync.replicas=2`, replication factor 3 across 3 AZs.

**Immutability & Legal Tamper-Evidence:**
- **WORM Storage:** Audit Archiver writes compressed Parquet batches (every 2 minutes or 64 MB) to **S3 Object Lock in Compliance Mode** (7–10 year retention). Neither administrators nor the cloud root account can overwrite, shorten retention, or delete objects before expiration.
- **Cryptographic Proof:** Each batch file includes a **SHA-256 hash chain** linking `event[n]` to `event[n-1]` plus a batch Merkle root signed by an asymmetric key in **KMS/HSM**. Any hypothetical bit-rot or unauthorized tampering breaks cryptographic verification.
- **GDPR vs. Immutability:** Immutable audit logs store opaque `actor_id` / `org_id` identifiers rather than raw personal data; PII mapping lives in an encrypted lookup table supporting crypto-shredding if a lawful erasure request applies without breaking audit chain integrity.

**Explicit Failure & Degraded-Mode Behavior:**
- **Kafka broker unavailable:** 3-AZ cluster with RF=3 and `min.insync.replicas=2` tolerates a full AZ outage transparently. If the entire Kafka cluster is unreachable:
  - Transactional actions still commit safely into PostgreSQL `outbox_events` and replay automatically once Kafka recovers.
  - High-sensitivity non-DB actions (e.g., Auth/Admin) **fail closed** (or spill to encrypted local node WAL with alert); cart actions spill to bounded local disk ring buffer with immediate P1 paging so auditability is never silently dropped.
- **Duplicate event delivery:** Every audit event carries a deterministic UUID (`event_id`). WORM retains raw immutable delivery history, while the Audit Query layer deduplicates views on `event_id` without altering underlying WORM files.

---

### Constraint 3: Slow External Banking API (4s Average Response Time)

**Why Synchronous Calls Fail (Little's Law Math):**
At **200 payment initiations/sec** and **4s average** banking latency (p95 easily **10–12s**):
- Average in-flight bank calls: $L = 200 \times 4 = \mathbf{800}$ concurrent open connections/threads.
- Tail/degraded spike (10s latency): $L = 200 \times 10 = \mathbf{2,000}$ concurrent open connections/threads.
Blocking checkout API threads or holding PostgreSQL transactions open across a 4–12s external call would exhaust connection pools and trigger cascading 504 timeouts across all 50,000 users.

**Asynchronous Payment Sequence Flow:**

```mermaid
sequenceDiagram
    autonumber
    actor Buyer as B2B Buyer
    participant GW as API Gateway
    participant Order as Core Commerce / Order Svc
    participant PG as PostgreSQL (Primary + Outbox)
    participant Q as Payment Queue (SQS FIFO)
    participant PW as Payment Worker (Bulkhead)
    participant Bank as External Banking API (~4s)
    participant RT as Realtime Gateway (SSE/WS)

    Buyer->>GW: POST /v1/checkout (Idempotency-Key: K1)
    GW->>Order: Forward validated request
    Order->>PG: BEGIN TX: Validate stock/credit, Insert Order (PENDING_PAYMENT), PaymentIntent, Outbox(PaymentRequested) -> COMMIT
    PG-->>Order: Committed (<80ms)
    Order-->>Buyer: 202 Accepted {order_id, status: PENDING_PAYMENT}

    Note over PG,Q: CDC / Outbox Relay publishes asynchronously
    PG--)Q: Enqueue PaymentRequested (key: K1)
    Q->>PW: Deliver job (bounded concurrency bulkhead)
    PW->>Bank: POST /bank/charge (Idempotency-Key: K1, timeout: 15s)

    Note over PW,Bank: Slow external I/O (~4s avg) isolated from user threads

    alt Bank returns 200 Approved
        Bank-->>PW: 200 OK {bank_tx_id, status: SETTLED}
        PW->>PG: TX: Update PaymentIntent=SETTLED, Order=CONFIRMED + Outbox(OrderConfirmed)
        PG--)RT: Push OrderConfirmed event
        RT-->>Buyer: SSE/WS Event: Order Confirmed
    else Bank returns 4xx Declined (Terminal)
        Bank-->>PW: 422 Insufficient Funds
        PW->>PG: TX: PaymentIntent=FAILED, Order=PAYMENT_FAILED, Release Inventory + Outbox
        PG--)RT: Push PaymentFailed event
        RT-->>Buyer: SSE/WS Event: Payment Declined (Action Required)
    else Bank times out (Ambiguous) or 5xx
        Bank--xPW: Timeout after 15s (Circuit Breaker tracks error rate)
        PW-->>Q: Retry with exponential backoff + jitter (same Idempotency-Key: K1)
        Note over PW,Bank: If retries exhausted -> Move to Payment DLQ + Reconciliation Poller queries Bank status before cancelling
    end
```

**Explicit Failure & Degraded-Mode Behavior:**
- **External Banking API hangs (30s+) or returns 5xx storm:**
  - Payment Workers enforce strict timeouts (`connect: 2s`, `read: 15s`).
  - A **Circuit Breaker** opens once error/timeout rate exceeds threshold (e.g., > 50% over 30s), pausing worker dispatch with half-open probes so requests queue safely in the **Durable Payment Queue** instead of hammering a dying bank.
  - Buyers still complete checkout (`202 Accepted`) with clear UI feedback: *"Order received — awaiting bank confirmation; you will be notified automatically."*
- **Ambiguous Timeout (bank charged customer, response lost):**
  - Every bank request carries a deterministic `Idempotency-Key` tied to `payment_intent_id`. Retries with the same key return the original bank result rather than double-charging.
  - If the bank does not natively support idempotency keys, the **Payment Reconciliation Cron** *must* call the bank's `GET /transactions?reference={payment_intent_id}` status endpoint before issuing any retry or cancellation.
- **Duplicate queue delivery:** Payment Worker checks/transitions `PaymentIntent` state using optimistic locking (`WHERE status IN ('INITIATED', 'RETRYING')`) inside PostgreSQL so duplicate messages become safe no-ops.
- **Inventory starvation during slow payment:** Checkout places a time-bounded **soft reservation** (e.g., 15–30 minutes). If payment fails or expires after reconciliation confirms no charge, a compensating event releases the reserved stock.

---

## 4. Architecture Decision Records (ADRs)

- **ADR-001 (Storage & Database Architecture):** Saved in full in [`ADR-001-databases.md`](./ADR-001-databases.md). Justifies our polyglot storage split (**PostgreSQL Multi-AZ** for ACID orders/catalog/ledger, **Redis/Valkey Cluster** for `< 50ms` DB-resilient carts and catalog cache, **Kafka + WORM S3 Object Lock** for immutable legal audit logs) and documents rejected alternatives (monolithic RDBMS, pure NoSQL, deprecated ledger DBs, pure event sourcing).
- **ADR-002 (Recommended Next ADR — Asynchronous Payment Saga & Bank Idempotency):** Establishes `HTTP 202` asynchronous checkout UX, Transactional Outbox -> SQS FIFO, bounded Payment Worker concurrency, circuit breaker thresholds, and bank reconciliation contract.
- **ADR-003 (Recommended Next ADR — Modular Monolith vs. Microservices):** Keeps Core Commerce modular inside one deployable unit while isolating only Cart, Payment Workers, Realtime Gateway, and Audit Archiver for fault and latency isolation.

---

## 5. Security, Compliance & Observability

### Security & Trust Boundaries
- **Network Segmentation:** Public subnets hold only Load Balancers/API Gateway. Stateless compute runs in private app subnets. Databases, Redis/Valkey, and Kafka run in isolated data subnets with strict security groups (notably, **Cart Service has no network route or IAM credentials to PostgreSQL**).
- **Encryption:** TLS 1.3 in transit (mTLS between internal services); KMS-managed AES-256 encryption at rest across PostgreSQL, Redis, Kafka, SQS, and S3.
- **Least Privilege & WORM Controls:** Audit Archiver has `s3:PutObject` (append-only) permission only on the WORM bucket; no service or human role holds delete permissions; S3 Object Lock Compliance Mode blocks even root deletion.
- **Payment Data Minimization (PCI-DSS / B2B Banking):** Never store raw card PANs or bank credentials. Use tokenized payment mandates / B2B bank transfer references stored via Secrets Manager / vaulted tokens.
- **Secrets Management:** All DB credentials, bank API mTLS certificates, and signing keys reside in managed Secrets Manager / HSM with automated rotation.

### Observability & SLOs

| Service / Journey | Key SLI | Target SLO | Primary Alert Trigger |
|---|---|---|---|
| **Cart API** | Server-side p95 / p99 latency & availability | p95 `< 40ms`, p99 `< 50ms`; 99.99% availability | p95 > 40ms for 2m; Redis shard memory > 75% |
| **Core Checkout API** | `202 Accepted` latency & error rate | p95 `< 250ms`; 99.95% availability | 5xx > 0.5%; PgBouncer wait queue > 50ms |
| **Payment Pipeline** | Queue age & bank settlement success rate | Queue lag `< 30s` (normal); DLQ count = 0 | DLQ depth > 0 (P1); Circuit breaker OPEN > 2m |
| **Audit Pipeline** | Outbox-to-WORM end-to-end lag & hash verification | Lag `< 5 min`; 0% unverified batches | Kafka consumer lag > 100k msgs; Archiver failure |

- **Distributed Tracing:** OpenTelemetry (`traceparent`) propagated across HTTP, Kafka headers, SQS attributes, and Outbox records so an auditor or SRE can trace a single order from cart mutation -> checkout -> bank settlement -> WORM Parquet file.

---

## 6. Capacity, Scaling & FinOps

### Back-of-the-Envelope Sizing (50,000 Peak Concurrent Users)

| Workload | Estimation Math | Day-1 Provisioned Capacity |
|---|---|---|
| **Aggregate API Traffic** | 50k users / ~6s think time ≈ **~8,300 RPS peak** (~3,000 cart RPS, ~4,500 catalog RPS, ~800 order/checkout RPS) | Stateless pods (HPA on CPU + RPS), e.g., 20–40 Cart pods + 30–60 Commerce pods across 3 AZs |
| **Cart Memory (Redis/Valkey)** | 50k active carts × 50 KB = 2.5 GB; + 500k warm 14-day B2B carts ≈ 25 GB; × 2.5× overhead/AOF headroom ≈ **~64 GB usable** | 3–6 shards × 16–32 GB RAM each (Primary + 1–2 replicas across 3 AZs) |
| **Payment Concurrency** | 200 payments/s × 4s avg (10s p95) = **800–2,000 in-flight I/O calls** | Async I/O workers (e.g., Go/Node/async Java) capped to bank's max concurrent connection SLA |
| **Primary PostgreSQL** | ~800 OLTP writes/s peak + Outbox rows; ~100–200 GB/yr order/invoice data | Multi-AZ Primary (16–32 vCPU, 64–128 GB RAM) + 2 Read Replicas + PgBouncer (max ~300 active DB conns) |
| **Immutable Audit Storage** | ~4,000 peak / ~900 avg events/s ≈ 78M events/day × 1 KB raw (~250 B Parquet Zstd) ≈ **~20 GB/day ≈ ~7.3 TB/yr ≈ ~73 TB / 10 yrs** | Kafka 3–6 brokers (7-day retention ≈ ~600 GB × RF3 ≈ 2 TB); S3 Standard (90d) -> Glacier Instant/Deep Archive (10y) |

### Cloud-Agnostic Service Mapping

| Logical Component | AWS (Reference) | GCP | Azure | Open-Source / Self-Hosted |
|---|---|---|---|---|
| **Primary RDBMS** | Aurora / RDS PostgreSQL Multi-AZ + RDS Proxy | Cloud SQL / AlloyDB PostgreSQL | Azure Database for PostgreSQL Flexible | PostgreSQL + Patroni + PgBouncer |
| **Cart & Cache Store** | ElastiCache for Valkey / Redis (Cluster Mode) | Memorystore for Valkey / Redis Cluster | Azure Managed Redis | Valkey / Redis Cluster |
| **Event Bus** | Amazon MSK (Kafka) | Managed Service for Apache Kafka | Azure Event Hubs (Kafka API) | Apache Kafka (KRaft) |
| **Payment Queue** | Amazon SQS FIFO + DLQ | Cloud Tasks / Pub/Sub | Azure Service Bus | RabbitMQ (Quorum Queues) |
| **WORM Audit Store** | S3 Object Lock (Compliance Mode) + Glacier | GCS Bucket Lock (Retention Policy) | Azure Immutable Blob Storage | MinIO with Object Lock (WORM) |
| **Audit Query** | Amazon Athena + OpenSearch (90d hot) | BigQuery External Tables | Azure Synapse / Data Explorer | Trino + OpenSearch / ClickHouse |

### Major FinOps Cost Drivers & Controls
1. **Cross-AZ Data Transfer:** High-frequency Cart/Cache and Kafka replication across AZs can quietly dominate cloud bills. *Control:* Enable AZ-aware routing (topology-aware Kubernetes hints + local AZ Redis read replicas where staleness is acceptable; Kafka rack-aware fetch).
2. **Audit Log Retention (73 TB over 10 years):** Keeping 73 TB in PostgreSQL or OpenSearch would cost tens of thousands of dollars/month. *Control:* Keep only 90 days in hot query index (~1.8 TB), compress into Parquet/Zstd, and apply S3 Lifecycle policies to Glacier Deep Archive (~$1/TB/month -> ~$75/month at year 10!).
3. **Redis/Valkey RAM Over-Provisioning:** Set explicit TTLs on abandoned carts (e.g., 14–30 days for B2B quote-like carts) and archive older drafts asynchronously to cold storage rather than growing RAM indefinitely.
4. **Right-Sized Compute:** Use managed services to minimize SRE headcount; autoscale compute pods and Payment Workers down during off-peak B2B hours (nights/weekends typically drop 70–85% in wholesale commerce).

---

## 7. Risks, Mitigations & Open Questions

### Top Architectural Risks & Mitigations

| Risk | Impact | Concrete Mitigation |
|---|---|---|
| **Price/Stock Drift in Cart during DB Outage** | Buyer sees stale contract price or out-of-stock SKU in cart | Treat cart as non-binding draft; re-validate authoritative prices, MOQs, credit limits, and stock atomically inside PostgreSQL at checkout with clear diff UI if changed. |
| **External Bank Lacks Native Idempotency** | Retries after 15s timeout could cause duplicate B2B charges | Enforce mandatory `GET` status reconciliation against bank transaction reference before any retry; isolate bank integration behind an anti-corruption adapter. |
| **Simultaneous Multi-AZ Redis Shard Failure** | Loss of active carts on affected shard (up to 1s AOF window or full shard) | Enable Multi-AZ replication + AOF `everysec`; optionally add async background cart snapshot to durable object/DB storage every N minutes for long-lived B2B carts. |
| **Silent Audit Gaps on Non-DB Services** | Legal non-compliance if a service skips emitting audit events | Centralize API/auth audit capture at the API Gateway + mandatory shared telemetry middleware + continuous completeness reconciliation alerts comparing gateway request counts vs. archived audit counts. |

### Open Questions Requiring Stakeholder Decisions Before Implementation
1. **Cloud Provider & Data Residency:** Which cloud vendor (AWS/GCP/Azure) and geographic regions (e.g., EU-only for GDPR/sovereignty) are mandated?
2. **Exact Legal Retention & Audit Scope:** What exact retention period (5, 7, or 10 years?) and legal standard (e.g., SOC2, ISO 27001, NF525, SOX) govern "all actions" — specifically, do read-only catalog views require WORM archival or only state-changing/auth/pricing actions?
3. **Banking API Contract:** Does the external banking API support client-supplied `Idempotency-Key`, async webhook callbacks, status-inquiry endpoints, and what is its maximum allowed requests/second (rate limit)?
4. **Checkout Behavior During Primary DB Outage:** Is failing checkout gracefully (`503` during <60s Multi-AZ failover) acceptable, or does the business require accepting offline/queued checkout intents during extended primary DB outages (which increases overselling risk)?
5. **B2B Payment Mix:** What percentage of wholesale volume uses the 4s real-time banking API vs. Net-30/Net-60 trade credit invoicing? (This directly tunes Payment Worker sizing.)
