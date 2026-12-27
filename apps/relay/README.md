# `@app/relay`

Chain-agnostic webhook delivery engine with BullMQ per-lane isolation, stability-first exponential
retries, self-healing degraded endpoints, and mandatory pre-delivery on-chain verification.

## Architecture

```text
apps/relay/src/
  core/                    # 100% chain-agnostic business logic (zero chain SDKs)
    retry-policy.ts        # 20-attempt schedule: 10s, 30s, 2m, 5m, 30m x 15 (±20% jitter)
    lanes.ts               # KMS budget & per-receiver concurrency across 4 lanes
    delivery-store.ts      # Postgres source of truth: fair due-receiver listing & atomic claims
    endpoint-health.ts     # Immediate failing-lane isolation, degraded 1-try mode, auto-heal on 2xx
    record-attempt.ts      # Atomic health + attempt recording, unsendable & RPC deferral handling
    hand-out.ts            # Transactional outbox fan-out (`FOR UPDATE SKIP LOCKED`)
    event-verifier.ts      # Business verification over generic `@app/chain` `getTransaction()` + 60s finalized cache
    courier.ts             # Render -> Verify On-Chain -> Sign (`@app/signing`) -> 5s SSRF-safe POST -> Record
    lane-queue.ts          # BullMQ per-lane turn queue & worker (12s turn budget, 15s lock)
    live-updates.ts        # Isolated checkout realtime push
    relay.ts               # High-level orchestrator (`hand_out`, `dispatch`, `live_updates`)
  identity-token.ts        # GCP OIDC token source for realtime push
  signing-service.ts       # Webhook signing service wiring
  relay-module.ts          # ProcessModule wiring `RpcProviderPool`s + `@app/chain` `createTransactionReader`
```

Boundaries are enforced by ESLint (`zkpay/relay-no-chain-sdks` and `zkpay/sweeper-and-relay-apart`). See [docs/generic-chain-adapters.md](../../docs/generic-chain-adapters.md) for the overarching Generic Chain Adapter standard.

## Reliability & Correctness Guarantees

1. **No head-of-line blocking**: Failing registered endpoints AND failing inline URLs move into the
   isolated `failing` lane (`10%` KMS budget, `atOncePerReceiver: 1`) on their very first failure.
2. **Hard 5-second timeout**: Every HTTP delivery and registration probe shares a unified `5,000 ms`
   budget across DNS, TCP connect, TLS, headers, and response body, with bounded socket pools.
3. **Stability-first retries & self-healing**:
   - Healthy endpoints get up to **20 attempts**: `immediate → 10s → 30s → 2m → 5m → 30m × 15` (±20% jitter).
   - Once an endpoint enters degraded `status = 'failing'` (≥ 1h continuous failure or a delivery gave up),
     new events still receive **1 immediate attempt with 0 retries** and automatically heal back to `'active'`
     on the first `2xx`.
4. **On-chain truth before delivery**: Every payment event is verified via `@app/chain`'s pure generic
   `getTransaction()` before signing or sending. Reorged, reverted, or mismatched events are aborted without
   blaming endpoint health; transient RPC lag retries cleanly without sending unverified data.
