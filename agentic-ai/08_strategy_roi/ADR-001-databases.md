# ADR-001: Polyglot Storage & Database Architecture for MegaShop-B2B

- **Status:** Proposed
- **Date:** 2026-12-14
- **Deciders:** Cloud Architecture, Platform Engineering, Security & Legal Compliance
- **Related Document:** [`architecture.md`](./architecture.md)

---

## 1. Context

**MegaShop-B2B** is a wholesale purchasing platform serving **50,000 concurrent professional buyers at peak** (~8,300 aggregate RPS; ~3,000 cart RPS; ~800 order/checkout RPS; ~200 peak payment initiations/sec).

No single database engine can simultaneously satisfy all three hard technical constraints without introducing unacceptable latency, single points of failure, or prohibitive storage costs:

1. **Constraint 1 (Cart Speed & Fault Isolation):** Shopping cart operations must respond in **< 50ms** and **remain available if the primary database is temporarily unavailable**.
2. **Constraint 2 (Immutable Legal Audit Trail):** Every action across the platform must be recorded in **complete, immutable, tamper-evident audit logs** retained for legal purposes (assumed **7–10 years**, yielding **~73 TB** compressed over 10 years at ~78M events/day).
3. **Constraint 3 (Slow External Banking Integration):** Payment processing interacts with an external banking API averaging **4 seconds response time** (800–2,000 concurrent in-flight I/O calls at peak), which must neither lock database rows nor exhaust database connection pools.

**Explicit Assumptions:**
- Managed cloud services are preferred over self-hosted database clusters for operational simplicity (mapped below to AWS as reference, with GCP/Azure/OSS equivalents).
- Legal retention is 7–10 years under commercial/financial audit mandates requiring WORM (Write-Once-Read-Many) immutability.
- B2B wholesale carts average 50–200 line items (~25–50 KB serialized), yielding ~2.5 GB active hot set and ~25 GB warm 14-day working set.

---

## 2. Decision

We adopt a **deliberately scoped polyglot persistence strategy** consisting of **three purpose-built managed storage tiers** (plus a durable message queue for payment decoupling), aligned strictly to workload access patterns, consistency models, and failure-isolation boundaries:

| Workload Domain | Chosen Storage Engine | Access Pattern | Consistency & Durability | Managed Equivalents (AWS / GCP / Azure / OSS) |
|---|---|---|---|---|
| **Core Transactional Data** (Orders, B2B Accounts, Contract Pricing, Inventory, Payment Ledger, Outbox) | **PostgreSQL (Multi-AZ)** + Read Replicas + Connection Pooler | Complex relational joins, multi-row ACID transactions, high integrity | **Strong (ACID)**; synchronous Multi-AZ replication (RPO ≈ 0) | Aurora/RDS PostgreSQL + RDS Proxy / Cloud SQL / Azure Postgres / Patroni + PgBouncer |
| **Shopping Cart State** *(Dedicated Cluster)* | **Redis / Valkey Cluster** (`noeviction`, Multi-AZ, AOF `everysec`) | Key-value / hash lookup & item mutation by `cart:{org_id}:{user_id}` | **Low-latency primary-replica**; Multi-AZ failover + AOF (RPO ≤ 1s) | ElastiCache for Valkey / Memorystore / Azure Managed Redis / Valkey Cluster |
| **Catalog & Pricing Read Cache** *(Isolated Cluster/Keyspace)* | **Redis / Valkey Cluster** (`allkeys-lru`, Stale-While-Revalidate) | High-read SKU metadata & tier-pricing lookups | **Eventual** (CDC-invalidated; re-validated at checkout) | ElastiCache for Valkey / Memorystore / Azure Managed Redis / Valkey Cluster |
| **Immutable Legal Audit Trail** | **Apache Kafka** (append-only ingest) → **WORM Object Storage** (Parquet + KMS-signed SHA-256 hash chains) + **SQL/Search Query Layer** | High-throughput sequential append (~4,000 peak events/s); rare legal/forensic range scans | **Strict Immutability (WORM Compliance Mode)**; RF=3 ingest + 11-nines object durability | MSK + S3 Object Lock + Athena (+ 90d OpenSearch) / Managed Kafka + GCS Bucket Lock + BigQuery / Event Hubs + Immutable Blob |
| **Async Payment Work Buffer** | **Durable FIFO Queue + DLQ** (backed by PostgreSQL Transactional Outbox) | Point-to-point job dispatch with bounded concurrency & deduplication | **At-least-once delivery** + **idempotent state transitions** in PostgreSQL | SQS FIFO / Cloud Tasks or Pub/Sub / Azure Service Bus / RabbitMQ Quorum |

---

## 3. Justification Against Project Constraints

### 3.1 Constraint 1: Cart `< 50ms` Latency & Resilience to Main DB Outage
**Choice:** Dedicated **Redis / Valkey Cluster** for Cart state (`noeviction`) + separate **Catalog/Pricing Cache** (`allkeys-lru`).

- **Latency suitability:** In-memory `HSET`/`HGETALL` or Redis JSON operations execute in **< 2ms p99** within the same AZ, easily fitting inside our **< 50ms server-side p95 latency budget** (estimated ~34ms total p95 including API Gateway, JWT verification, serialization, and async audit enqueue).
- **Primary DB outage immunity:** The Cart Service has **zero synchronous dependency** (and no network path) to PostgreSQL. Product display data and contract tier prices are read from the pre-warmed Catalog Cache with Stale-While-Revalidate semantics. If PostgreSQL primary fails or is taken offline for maintenance, all 50,000 concurrent buyers can still browse cached items and mutate their carts seamlessly.
- **Bulkhead via separate eviction policies:** Isolating Cart state (`noeviction` + explicit 14–30 day cart TTLs) from the Catalog Cache (`allkeys-lru`) prevents a catalog browsing spike from evicting active wholesale carts.
- **Sizing feasibility:** 50,000 active carts (~2.5 GB) + 500,000 warm carts (~25 GB) fits comfortably in a 3–6 shard cluster (~64–128 GB usable RAM) with Multi-AZ replicas.

### 3.2 Constraint 2: Complete, Immutable Legal Audit Logs
**Choice:** **Transactional Outbox (PostgreSQL WAL/CDC)** + **Apache Kafka** → **Audit Archiver** → **WORM Object Storage (S3 Object Lock in Compliance Mode)** with **SHA-256 hash chaining & KMS signatures**, queried via **Athena/Trino** (plus an optional 90-day OpenSearch hot index).

- **True legal immutability:** Relational tables—even with `REVOKE UPDATE, DELETE`—can still be altered or truncated by DBAs, compromised superusers, or backup restores. **S3 Object Lock in Compliance Mode** enforces WORM immutability at the cloud storage control plane: **not even the root account can delete or overwrite objects** before the 7–10 year legal retention date expires.
- **Tamper-evidence:** Grouping events into compressed Parquet batches with per-partition **SHA-256 hash chains** and **KMS/HSM-signed Merkle roots** gives legal auditors cryptographic proof of sequence integrity and completeness.
- **Complete capture without dual-write gaps:**
  - Committed business state changes (Orders, Payments, Credit, Admin) use the **Transactional Outbox pattern** inside PostgreSQL, guaranteeing an audit record exists for every committed transaction without distributed 2PC locks.
  - High-frequency non-DB actions (Cart edits, Auth, API access) stream directly to multi-AZ Kafka (`acks=all`, `min.insync.replicas=2`), so audit logging continues uninterrupted even if PostgreSQL is down.
- **FinOps & OLTP protection:** Offloading ~4,000 peak events/sec (~78M events/day, ~73 TB compressed over 10 years) keeps massive append-only write amplification and multi-terabyte bloat completely off PostgreSQL. Moving Parquet files to Glacier Deep Archive after 90 days reduces 10-year archival cost to ~$75/month versus tens of thousands/month in RDBMS SSD storage.

### 3.3 Constraint 3: Slow 4-Second External Banking API & Core Transactional Integrity
**Choice:** **Multi-AZ PostgreSQL** (behind **PgBouncer / RDS Proxy**) for the Order & Payment Ledger + **Transactional Outbox** + **Durable FIFO Queue (SQS FIFO)**.

- **ACID guarantees where B2B money moves:** Wholesale orders involve multi-row consistency across order line items, contract-tier pricing, B2B credit limits, inventory soft-reservations, invoices, and payment states. PostgreSQL provides mature ACID transactions, foreign keys, `UNIQUE` idempotency constraints, and rich SQL reporting for ERP/accounting reconciliation.
- **Protecting PostgreSQL from 4-second bank I/O:** At 200 payments/sec × 4s average (10s p95), synchronous bank calls would hold **800–2,000 database connections/transactions open** simultaneously, causing lock contention and connection exhaustion. Instead:
  1. Checkout commits `Order(PENDING_PAYMENT)` + `PaymentIntent(INITIATED)` + `Outbox(PaymentRequested)` in **< 80ms**, releases the DB connection immediately, and returns `HTTP 202 Accepted`.
  2. CDC relays the Outbox record to the **Payment Queue**.
  3. Isolated **Payment Workers** invoke the slow 4s Banking API completely outside any database transaction, then open a brief (< 20ms) PostgreSQL transaction to commit `SETTLED` or `FAILED` using optimistic locking (`WHERE status IN ('INITIATED', 'RETRYING')`).
- **Connection pooling:** PgBouncer / RDS Proxy multiplexes thousands of stateless app connections onto a bounded pool (~200–300 active PostgreSQL connections) so traffic spikes from 50,000 users never overwhelm DB memory.

---

## 4. Alternatives Considered

### Alternative A: Single Monolithic PostgreSQL Database (Orders + Cart + Audit Logs)
- **Pros:** Minimal operational footprint; single backup/monitoring stack; strong consistency everywhere.
- **Why Rejected:**
  - **Directly violates Constraint 1:** Any primary DB failover, lock spike, or maintenance immediately breaks all shopping carts. Achieving `< 50ms` p95 across 3,000 cart write RPS + 4,000 audit write RPS + 800 order RPS on one primary instance creates severe WAL/IOPS contention.
  - **Fails Constraint 2:** Mutable by DBAs/superusers (not legally WORM-immutable), fails to capture cart/auth events during DB downtime, and storing 73 TB of 10-year audit logs on primary SSD RDBMS storage + replicas is financially indefensible.

### Alternative B: Pure NoSQL (DynamoDB or MongoDB) for All Operational Workloads
- **Pros:** Horizontal write scalability; managed availability; DynamoDB offers strong multi-AZ durability out of the box.
- **Why Rejected:**
  - **Poor fit for B2B relational commerce:** B2B wholesale requires ad-hoc relational queries (org hierarchies, multi-tier contract pricing, VAT/tax breakdown, invoice reconciliation, credit limit checks across open orders) that become brittle and denormalization-heavy in NoSQL.
  - **Still does not solve Constraint 2:** Neither DynamoDB nor MongoDB provides native 10-year WORM Compliance Mode storage or low-cost archival tiers—an external Kafka + WORM object store pipeline is still required.

### Alternative C: DynamoDB (instead of Redis/Valkey) Specifically for the Shopping Cart
- **Pros:** Fully serverless, zero memory-capacity planning, stronger multi-AZ write durability (synchronous disk quorum across 3 AZs vs. Redis AOF `everysec`).
- **Why Rejected (with explicit revisit trigger):**
  - **Latency & payload cost:** B2B carts average 25–50 KB (50–200 SKUs). DynamoDB charges 1 WCU per **1 KB** (25–50 WCUs per single item update unless decomposed into complex multi-item partitions with transactional updates), inflating write cost at 3,000 cart RPS and pushing p99 tail latency closer to 15–30ms (tightening our `< 50ms` total server-side budget).
  - **Revisit Trigger:** If stakeholders later mandate **RPO = 0 for active carts** (zero tolerance for a ≤ 1s AOF loss window during simultaneous multi-AZ shard failure) and accept higher write spend, a **Redis write-through / async checkpoint to DynamoDB** or direct DynamoDB (with DAX) is a clean localized swap behind the Cart Service boundary.

### Alternative D: Dedicated Ledger Database (AWS QLDB or immudb) for Audit Logs
- **Pros:** Built-in cryptographic journal verification out of the box.
- **Why Rejected:**
  - **Lifecycle & lock-in risk:** AWS QLDB reached **End of Support in July 2025** and is no longer a viable production choice.
  - **Operational & FinOps overhead:** Self-managing `immudb` at 4,000 peak writes/sec and 73 TB over 10 years introduces significant SRE burden and lacks the mature cloud-native legal Compliance Mode WORM certifications (SEC 17a-4 / FINRA / CFTC) and ~$1/TB/mo Glacier archival economics of S3 Object Lock.

### Alternative E: Full Event Sourcing (EventStoreDB / Kafka) as the Sole Operational Database
- **Pros:** Unified audit log and state history by construction.
- **Why Rejected:**
  - Violates operational simplicity and day-one pragmatism. Managing schema evolution, projections, snapshot rebuilds, and eventual-consistency UX across B2B accounting, inventory, and ERP integrations adds disproportionate engineering risk compared to PostgreSQL + Transactional Outbox.

---

## 5. Trade-Offs & Consequences

### Positive Consequences
- **Guaranteed Constraint Compliance:** Each hard constraint (`< 50ms` DB-resilient cart, legally WORM-immutable audit trail, non-blocking 4s banking integration) is enforced architecturally rather than hoped for.
- **Blast-Radius Containment:** Primary DB downtime does not break cart or audit capture; banking API slowness does not impact cart, catalog, or checkout API responsiveness; audit bursts do not impact OLTP latency.
- **Predictable 10-Year FinOps:** Hot data lives in memory/SSD; cold 10-year legal data lives in compressed WORM archival storage at pennies per GB.

### Accepted Costs & Mitigations
1. **Operational Surface Area (3 Data Tiers):** Engineering must monitor PostgreSQL, Redis/Valkey, and Kafka + S3.
   - *Mitigation:* Use cloud-managed services exclusively (RDS/Aurora, ElastiCache, MSK, S3, SQS) with Infrastructure-as-Code and unified OpenTelemetry observability.
2. **Eventual Consistency in Shopping Cart:** Cached SKU prices and stock availability in the cart may lag PostgreSQL by seconds (or longer during a DB outage).
   - *Mitigation:* Cart is explicitly modeled as a non-binding draft; Checkout atomically re-validates authoritative prices, credit limits, and stock against PostgreSQL and surfaces any price/stock delta to the buyer before charging.
3. **Cart Durability Window (RPO ≤ 1s):** Redis/Valkey with AOF `everysec` + Multi-AZ replication could lose up to 1 second of cart edits on a single shard during a simultaneous primary+replica crash.
   - *Mitigation:* Acceptable for pre-checkout carts; optionally add asynchronous background cart checkpoints to object storage/PostgreSQL every 5 minutes for long-lived multi-day B2B quote carts.
4. **Audit Query Freshness Lag:** WORM Parquet files in S3/Athena lag live events by ~2–5 minutes due to batching.
   - *Mitigation:* Legal/forensic audits tolerate minute-level lag; if near-real-time security search is needed, stream a parallel consumer into a 90-day OpenSearch hot index (~1.8 TB) while WORM S3 remains the legal source of truth.
5. **GDPR Erasure vs. Legal Immutability Tension:** Immutable logs cannot be edited to remove a user's personal data.
   - *Mitigation:* Pseudonymize actors in immutable audit records using opaque `actor_id` UUIDs; store the PII-to-`actor_id` mapping in an encrypted, erasable lookup store (crypto-shredding) so lawful deletion removes PII without invalidating cryptographic hash chains.

---

## 6. Storage Failure Mode Matrix

| Failure Scenario | Immediate System Behavior | Data Loss / Consistency Impact | Automated Recovery |
|---|---|---|---|
| **PostgreSQL Primary Fails** | Cart & Catalog Cache unaffected (`< 50ms`); Audit stream unaffected; Checkout returns `503 Retry-After`. | RPO ≈ 0 for committed orders/payments (sync Multi-AZ standby). | Managed Multi-AZ failover promotes standby in ~30–60s; PgBouncer reconnects automatically. |
| **Cart Redis Shard Primary Fails** | Brief errors (< 20s) limited to ~1/N users on that shard; Catalog, Orders, Payments unaffected. | RPO ≤ 1s (AOF `everysec`) for in-flight cart writes on affected shard. | Multi-AZ replica promoted automatically; clients retry idempotent cart mutations. |
| **Catalog Cache Eviction / Cold Miss** | Read-through from PostgreSQL Read Replica; if DB also down, Cart accepts SKU as `PENDING_VALIDATION`. | Slight latency bump on cache miss only; authoritative check enforced at checkout. | Background CDC + read-through re-warms hot keys. |
| **Kafka Broker / AZ Outage** | Transparent to producers/consumers (RF=3, `min.insync.replicas=2`). | Zero data loss. | ISR leader election across remaining 2 AZs. |
| **Full Kafka Cluster Outage** | Transactional audit records accumulate safely in PostgreSQL `outbox_events`; non-DB critical actions fail closed or spill to encrypted local WAL + P1 alert. | Zero loss for transactional events; bounded buffer for edge/cart telemetry. | CDC & local WAL drain automatically upon Kafka recovery. |
| **External Bank Hangs / 5xx** | Payment Workers trip Circuit Breaker; `PaymentRequested` jobs buffer in durable SQS FIFO; Checkout still returns `202 Accepted`. | Zero lost payment intents; zero DB connection exhaustion. | Half-open circuit probe resumes draining queue; Reconciliation Cron resolves ambiguous timeouts. |

---

## 7. Validation & Verification Criteria (Pre-Launch Gates)

Before General Availability, engineering must prove this ADR under load and chaos testing:
1. **Cart Latency Benchmark:** Sustained 50,000 simulated concurrent users (~3,000 cart RPS with 50 KB carts) achieving **p95 < 40ms** and **p99 < 50ms** server-side.
2. **Primary DB Blackhole Chaos Test:** Sever network access to PostgreSQL Primary for 10 minutes during peak load; verify Cart API maintains **> 99.95% success rate and < 50ms p95** while Audit logs continue landing in WORM S3.
3. **Immutability & Hash-Chain Verification Test:** Attempt `s3:DeleteObject` and overwrite via privileged admin/root role on WORM bucket (must fail with `AccessDenied`); run independent verifier script confirming 100% intact KMS-signed SHA-256 chain.
4. **Slow/Failing Bank Chaos Test:** Inject 4s mean / 15s p99 latency and 30% timeout failures on mock Banking API at 200 payments/sec; verify PostgreSQL active connections stay below 50% capacity, Checkout `202` stays `< 250ms` p95, and **zero duplicate charges** occur across retries and redeliveries.
