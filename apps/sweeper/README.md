# `@app/sweeper`

Chain-agnostic sweep orchestrator paired with pure per-family blockchain adapters.

## Architecture

```
apps/sweeper/src/
  core/                    # 100% chain-agnostic business logic (zero chain SDKs)
    adapter.ts             # Leaf contract: TxAdapter + AdapterCapabilities (zero business terms)
    sweep-store.ts         # Postgres source of truth: fair 80/20 due selection, claims, bisection
    inspection.ts          # Bounded parallel simulation (SWP-18: 15s pass limit, 10s/item)
    batch-planner.ts       # Weight/size batch packing + bisection isolation
    spend-budget.ts        # Microsecond parallel gas-float reservation for expiry chains
    submitter.ts           # Single-batch inspect -> sign -> persist -> controlled resend pipeline
    reconciler.ts          # In-flight tracking, bounded watch, stuck-tx fee bump & 21k self-cancel
    sweep-engine.ts        # High-level orchestrator composing Store + Submitter + Reconciler
    sweep-flow.ts          # BullMQ FlowProducer parent/child scheduler + per-network workers
    sweep-lease.ts         # Valkey distributed network lease
    economics.ts           # Fee vs. gas margin rules & threshold resolution
    error-policy.ts        # Three-tier error classification (systemic / policy / item)

  adapters/                # Pure chain adapters (zero Postgres, BullMQ, economics, retry logic)
    registry.ts            # Family factory registry (eip155, solana, sui)
    broadcast.ts           # Parallel multi-provider broadcast helper
    evm/                   # eip155/1: batches of 20 (<=10M gas), concurrency 1, bump + 21k cancel
    solana/                # solana/1: batch 1, concurrency 16, singleflight blockhash/mint cache
    sui/                   # sui/1: batch 1, concurrency 16, SIP-58 address balance + single-flight coin consolidation
```

Boundaries are enforced by ESLint (`zkpay/sweeper-core-no-chain-sdks` and `zkpay/sweeper-adapters-no-business-logic`). See [docs/generic-chain-adapters.md](../../docs/generic-chain-adapters.md) for the overarching Generic Chain Adapter standard.

## Generic vs. Family-Specific Responsibilities

| Concern | Owner |
| --- | --- |
| Fair 80/20 fresh-vs-retry scheduling, Postgres claims, bisection, quarantine, BullMQ retries & give-up | `core/` |
| Bounded parallel inspection (`SWP-18`), economics margin checks, persist-before-broadcast, controlled resend | `core/` |
| Spendable gas-float budget reservation across parallel workers (`SpendBudget`) | `core/` |
| Nonce ordering, EIP-1559 fee bumps, 21k self-cancel, Geth/Erigon refusal classification | `adapters/evm/` |
| Blockhash lifetime caching, Token-2022 mint checks, CU & priority-fee escalation, 0.01 SOL reserve | `adapters/solana/` |
| SIP-58 address-balance gas, single-flight `Coin<SUI>` consolidation, spent-coin guard, epoch expiry | `adapters/sui/` |

## Adding a New Chain Family (e.g., TON, NEAR, TRON)

Adding a new chain requires **zero changes to `core/`**:

1. Create `apps/sweeper/src/adapters/<family>/` implementing `TxAdapter` from `../../core/adapter.js` and declare its `AdapterCapabilities`:
   - `maxBatchSize` (e.g., `20` for EVM/TRON/TON, `1` for Solana/Sui/NEAR)
   - `workerConcurrency` (`1` for sequential-nonce accounts; `16` for parallel expiry/address-balance chains)
   - `accountModel` (`'nonce'` or `'expiry'`)
   - `supportsReplacement`, `supportsCancel`, `synchronousFinality`
2. Register the factory in `apps/sweeper/src/adapters/registry.ts` (one line).
