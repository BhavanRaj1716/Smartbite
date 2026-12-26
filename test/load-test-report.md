# SmartBite Load Test Report

- Date: 2026-12-26
- Emulators only: Firestore `127.0.0.1:18080`, Auth `127.0.0.1:19099`, WS `19150` (project `demo-smartbite-loadtest`, separate from default ports)
- Changes tested:
  1. **Sharded pickup slot counters** (`16` shards per slot, strict per-shard quota summing to `orderLimit`, lightweight `isFull` flag updated only on fill/release, migration-safe for existing unsharded orders)
  2. **Time-bounded contention retries** (`~8 s` total budget with jittered backoff, keeping `innerMaxAttempts: 5` to preserve Firestore's `retryTransaction` lock queue; returns `"Busy, try again."` when exhausted; `markPaid` writes a durable `paymentRetries` record for `retryPendingPayments`)
  3. **Active-status order listeners** (`status in ["Awaiting Payment", "Confirmed", "Ready", "Refund Pending"]` in `seller.js` and `admin.js`, composite index `shopId ASC, status ASC`)
- Repeat commands: `node scripts/run-load-test.mjs` (or per-scenario via `LOADTEST_SCENARIO=paced|burst2|burst5 node scripts/run-load-test.mjs` on low-memory hosts)

> **Burst verdict — STILL FAILS on popular items**:
> - **2-shop Simultaneous Burst**: improved from **2/100 (2.0%)** to **42/100 (42.0%)** successes (non-popular failures dropped from **48/50** to **9/50**), with **58/100** returning `"Busy, try again."` (**49** on the single `Hot Drop Burger` item, **9** non-popular). E2E p95: **26,673.3 ms** (was **27,863.1 ms**).
> - **5-shop Multi-Item Burst**: **34/100 (34.0%)** successes, **66/100** returning `"Busy, try again."` — **66/66 (100%)** involved a popular item (**0** non-popular errors). E2E p95: **31,208.6 ms**.
> - **Slot bottleneck is resolved; single-document popular item stock (`items/{itemId}`) is now the remaining bottleneck.** Item stock was **not** sharded pending your approval (Step 5).

## Before vs After (2-Shop Scenarios)

| Scenario | Version | Successes (Rate) | Sold-out | Errors | Error Causes | E2E p50 | E2E p95 | Est. Reads / Writes |
| --- | --- | ---: | ---: | ---: | --- | ---: | ---: | ---: |
| Paced Wave (conc. 5) | Before (`62791e89`) | 65/100 (65.0%) | 35 | 0 | None | 706.4 ms | 6,697.0 ms | 1,736 / 975 |
| Paced Wave (conc. 5) | After (`c6a2799a`) | 65/100 (65.0%) | 35 | 0 | None | 826.0 ms | 6,705.2 ms | 2,005 / 975 |
| Simultaneous Burst (conc. 100) | Before (`8cb965d5`) | 2/100 (2.0%) | 0 | 98 | 98 raw `10 ABORTED: Transaction lock timeout.` | 25,773.2 ms | 27,863.1 ms | 738 / 30 |
| Simultaneous Burst (conc. 100) | After (`c3a0054b`) | 42/100 (42.0%) | 0 | 58 | 58 `"Busy, try again."` (49 popular, 9 non-popular) | 20,360.1 ms | 26,673.3 ms | 1,600 / 630 |

_Note on `innerMaxAttempts`: an intermediate run using `maxAttempts: 1` lost Firestore's internal `retryTransaction` lock-queue priority, dropping Paced Wave to `53/100` (87.5 s) and Burst to `8/100` (10.3 s). Restoring `innerMaxAttempts: 5` inside the 8 s jittered outer budget recovered Paced Wave to `65/100` (22.8 s) and jumped Burst to `42/100`._

## Scenario Details (After Fixes)

### 1. Paced Wave (`c6a2799a`, 2 shops × 9 items, 100 users, concurrency 5)
- Outcomes: **65/100 (65.0%)** succeeded, **35** sold-out, **0** errors
- Duration: **22,767.4 ms** | E2E p50: **826.0 ms**, p95: **6,705.2 ms**
- Listener update delay (`Confirmed`): seller p50 **0.0 ms** / p95 **6.1 ms**; admin p50 **0.0 ms** / p95 **6.2 ms**
- Estimated usage: **2,005** reads (`1,326` server + `679` listeners), **975** writes
- Integrity: Oversold `0` | Slot/shard drift `0` | Lost (DB/seller/admin) `0/0/0` | Duplicates `0`

### 2. Simultaneous Burst (`c3a0054b`, 2 shops × 9 items, 100 users, concurrency 100)
- Outcomes: **42/100 (42.0%)** succeeded, **0** sold-out, **58** errors — all `"Busy, try again."` (**49** popular, **9** non-popular)
- Duration: **28,001.4 ms** | E2E p50: **20,360.1 ms**, p95: **26,673.3 ms**
- Listener update delay (`Confirmed`): seller p50 **0.2 ms** / p95 **14.2 ms**; admin p50 **0.4 ms** / p95 **14.5 ms**
- Estimated usage: **1,600** reads (`1,151` server + `449` listeners), **630** writes
- Integrity: Oversold `0` | Slot/shard drift `0` | Lost (DB/seller/admin) `0/0/0` | Duplicates `0`

### 3. 5-Shop Multi-Item Burst (`94600555`, 5 shops × 30 items, carts 1–5, 100 users, concurrency 100)
- Outcomes: **34/100 (34.0%)** succeeded, **0** sold-out, **66** errors — all `"Busy, try again."` (**66** popular, **0** non-popular)
- Duration: **32,140.2 ms** | E2E p50: **23,756.9 ms**, p95: **31,208.6 ms**
- Listener update delay (`Confirmed`): seller p50 **0.0 ms** / p95 **20.3 ms**; admin p50 **0.3 ms** / p95 **84.5 ms**
- Estimated usage: **2,181** reads (`1,343` server + `838` listeners), **596** writes
- Active-status listener filter: all **40** seeded historical terminal orders (`Collected`/`Cancelled`/`Rejected`) were excluded (`0` returned to seller or admin listeners)
- Integrity: Oversold `0` | Slot/shard drift `0` | Lost (DB/seller/admin) `0/0/0` | Duplicates `0`

## Test Suite Summary
- Unit tests (`test/payments.unit.test.mjs`): **4/4 passed**
- Rules + Integration tests (`test/firestore.rules.test.mjs`, `test/orders.integration.test.mjs`, separate ports `18180`/`19151`): **35/35 passed** — includes sharded slot quota enforcement, `isFull` flip/clear, late-payment shard spillover/refund, legacy `reservedCount` → sharded migration safety, retry budget returning `"Busy, try again."`, and `markPaid` durable `paymentRetries` queue + `retryPendingPayments`.
- Load tests: all 3 scenarios ran cleanly individually (`c6a2799a`, `c3a0054b`, `94600555`) with **0** overselling, **0** slot/shard drift, **0** lost orders, and **0** duplicates.

## What Could Not Be Tested
- Running all 3 100-user scenarios back-to-back inside a single emulator process reliably hits container memory/signal limits in this ~1.6 GB-free environment (`SIGTERM`/exit 143 or event-loop termination mid-burst); running them per scenario (`LOADTEST_SCENARIO=...`) succeeded cleanly.
- Real Cashfree sandbox/production API latency, rate limits, and webhook delivery retries (stubbed in-process because `functions/modules/cashfree.js` hardcodes `https://sandbox.cashfree.com/pg` and `functions/index.js` requires secrets).
- Cloud Functions cold starts, instance concurrency, and scheduled execution of `reconcileExpiredCashfreeOrders` (`retryPendingPayments` was tested directly in integration tests).
- Production Firestore multi-region transaction contention, network RTT, composite index deployment, and exact internal SDK retry billing (local emulator locks differ from production Firestore).
- Customer browser UI rendering and the `script.js` `isFull` one-line update (left untouched per your instruction because another agent is redesigning the UI).
