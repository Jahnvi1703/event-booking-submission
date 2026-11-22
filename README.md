 # Flash-Sale Event Booking System

A  role-based event ticketing backend engineered to prevent overselling, eliminate database row-lock deadlocks, and absorb flash-sale traffic spikes on constrained compute (`0.1 vCPU` / `512 MB RAM`).

---

## System Overview & Functional Requirements

### 1. Role-Based Access Control (RBAC)
* **Event Organizers (`ORGANIZER`):** Create events (`POST /api/events`) and update event details or seat capacity (`PATCH /api/events/:id`) with strict ownership checks (`organizerId === req.user.id`).
* **Customers (`CUSTOMER`):** Browse events (`GET /api/events`, `GET /api/events/:id`) and book tickets (`POST /api/memoryTickets`, `POST /api/leanTickets`).
* **Enforcement:** Stateless JWT authentication (`requireAuth`) paired with role-gating middleware (`restrictTo("ORGANIZER")` / `restrictTo("CUSTOMER")`).

### 2. Asynchronous Background Tasks (BullMQ + Resend)
* **Background Task 1 — Booking Confirmation:** Triggered immediately upon seat reservation. Dispatches a real confirmation email via Resend through a dedicated `email-notifications` BullMQ worker with exponential backoff (`3` retries).
* **Background Task 2 — Event Update Notification:** Triggered when an Organizer updates an event (`PATCH /api/events/:id`). Queries all distinct booked customers for that event and fans out real update notifications via Resend asynchronously without blocking the HTTP response.

---

## Architecture & Optimization Delta

Traditional booking APIs execute synchronous database transactions and third-party email requests inside the HTTP lifecycle, causing connection pool exhaustion and HTTP `500` errors under load. The optimized pipeline decouples **inventory gating** from **relational persistence** and **notifications**:

```text
Client (k6 / User)
       │
       ▼
Express API (/api/memoryTickets)  ──► [L1 In-Memory Sold-Out Guard] ──► 409 Conflict 
       │
       ▼
Redis Cloud (ap-southeast-1)      ──► [Atomic Lua Seat Decrement]   ──► 409 Conflict (if seats == 0)
       │
       ▼ (Seat Reserved)
BullMQ (ticket-persistence)       ──► Immediate 202 Accepted
       │
       ▼
Background Ticket Worker          ──► Atomic Prisma $transaction (Aiven MySQL)
       │
       ▼
BullMQ (email-notifications)      ──► Rate-Limited Resend API Dispatch
```
## *Key Architectural Decisions*
* **Atomic Redis Lua Gatekeeper (`EVALSHA`):** Registers a custom `ioredis` command (`defineCommand`) executed via `EVALSHA` to evaluate and decrement seat inventory in a single non-interruptible Redis operation before touching MySQL, eliminating check-then-act race conditions and script-transfer overhead.

* **L1 Process-Local Short-Circuit (soldOutEvents):** Once Redis signals 0 remaining seats, subsequent requests fail fast in Node.js memory (409 Conflict) without network round-trips.

* **Dedicated Blocking & Non-Blocking Redis Sockets:** Isolates Express producer commands from BullMQ worker polling sockets (maxRetriesPerRequest: null) so background queue polling never stalls live HTTP traffic.

* **Sequential Transactional Persistence (concurrency: 1):** Serializes InnoDB row updates on hot event records to eliminate row-lock deadlocks across remote Singapore-to-Bengaluru TLS hops, guaranteeing exact 1:1 parity between Redis reservations and MySQL Ticket rows. (A/B testing concurrency: 2 confirmed that parallel updates on the same hot Event row increase InnoDB lock contention and 0.1 vCPU event-loop overhead).

* **Reverse Proxy Keep-Alive Tuning:** Configured server.keepAliveTimeout = 65000 and server.headersTimeout = 66000 to prevent premature EOF resets behind Render's reverse proxy.

## *Infrastructure Topology*

* **Compute:** Render Web Service (Singapore, 0.1 vCPU, 512 MB RAM)

* **In-Memory Cache & Broker:** Redis Cloud (ap-southeast-1, Singapore)

* **Relational Database:** Aiven Managed MySQL (DigitalOcean BLR, Bengaluru, India)

* **Transactional Email:** Resend API

## Load Testing & Benchmark Results (k6)
Benchmarks were executed externally from Windows PowerShell using k6 against the live deployed Render URL.

| Scenario | Endpoint | Concurrency / Total Reqs | HTTP Error Rate | Throughput | Latency (`avg` / `p95`) | MySQL Integrity & Outcome |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **1. Initial Baseline Breaking Point** | `POST /api/leanTickets` | `100 VUs` / `1,000` | `39.80%`–`83.50%` (`500`s) | Collapsed | High lock contention | `165 / 200` persisted (`35` stranded seats) |
| **2. Optimized Clean Peak** | `POST /api/memoryTickets` | **`500 VUs` / `5,000`** | **`0.00%`** (`0 / 5,000`) | **`215.29 req/s`** | **`1.84s` / `2.80s`** | **`100.00%` clean (`202`/`409`)**, `0` oversold |
| **3. Optimized Breaking Point** | `POST /api/memoryTickets` | `300 VUs` / `5,000` (`1,000` seats) | `12.83%` (`642` resets) | `169.09 req/s` | `1.31s` / `2.80s` | Shared `0.1 vCPU` limit; **`1,000 / 1,000`** persisted |

## Breaking-Point & Trade-Off Analysis
* **Why /api/memoryTickets Scales to 500 VUs (0.00% Errors):** Atomic Redis Lua gating and immediate 202 Accepted queue handoff absorb 5,000 concurrent requests in 23.2s while ticketWorker drains all winning tickets into MySQL with zero overselling.

* **Where /api/memoryTickets Breaks (1,000+ Winning Seats):** Because Express and ticketWorker share a single 0.1 vCPU container, serializing 1,000 continuous remote MySQL transactions saturates the shared event loop past ~28s, causing Render's edge proxy to drop 12.83% of excess incoming connections—while 100% of accepted seats (1,000 / 1,000) still drain safely into MySQL.

* **Email Quota & Rate-Limiter Notes:** High-volume k6 load runs were executed with SKIP_EMAILS=true (and global IP rate limiting disabled) to preserve Resend's 100 emails/day free-tier quota while exercising the BullMQ email queue pipeline; live delivery was verified with SKIP_EMAILS=false.

## API Endpoints

| Method | Endpoint | Access Role | Description |
| :--- | :--- | :--- | :--- |
| `POST` | `/api/auth/register` | Public | Register a new `ORGANIZER` or `CUSTOMER` |
| `POST` | `/api/auth/login` | Public | Authenticate and receive a signed JWT |
| `POST` | `/api/events` | `ORGANIZER` | Create an event and seed inventory in MySQL + Redis |
| `GET` | `/api/events` | Authenticated | List all events |
| `GET` | `/api/events/:id` | Authenticated | Fetch single event details |
| `PATCH` | `/api/events/:id` | `ORGANIZER` | Update event details/capacity and queue customer notifications |
| `POST` | `/api/leanTickets` | `CUSTOMER` | Baseline synchronous booking endpoint |
| `POST` | `/api/memoryTickets` | `CUSTOMER` | Optimized L1 + Redis `EVALSHA` + BullMQ booking endpoint |


## Production Scaling Roadmap
* **Dedicated Worker Process:** Isolate ticketWorker onto an independent background worker instance so database persistence never competes with incoming HTTP traffic on the same 0.1 vCPU slice.

* **Micro-Batched Persistence:** Group queued bookings into batched createMany + aggregated seat decrements to reduce cross-region MySQL round-trips by ~10×.

* **Dead-Letter Seat Reconciliation:** Add an on("failed") compensating handler on exhausted BullMQ persistence jobs to restore the Redis seat count (INCR) during prolonged database outages.