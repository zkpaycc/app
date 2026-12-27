# Generic Chain Adapter Architecture

This document defines the architectural boundary between **blockchain communication** and **zkpay business logic**. Apply this pattern to every new feature or service that reads from or writes to a blockchain.

## Core Principle

Every part of the backend is split into two strictly separated layers:

1. **Generic Blockchain Layer** (`libs/chain/`, leaf `families/` and `adapters/`):
   - Exposes pure, chain-agnostic blockchain primitives (reading a transaction, reading a block, simulating or broadcasting a signed transaction, querying account state or finality).
   - Knows **only blockchain mechanics** (JSON-RPC, gRPC, receipts, balance deltas, nonces, blockhashes, gas, checkpoints).
   - Knows **nothing** about zkpay business concepts (payments, merchants, webhooks, settlements, retries, queues, schedules, Postgres tables, or economics margins).
2. **Business & Orchestration Layer** (`apps/*/src/core/`, controllers, workers):
   - Owns all zkpay domain rules, database state, BullMQ scheduling, retries, economics, quarantine, and verification logic.
   - Calls the generic blockchain layer through narrow, typed contracts.
   - Imports **zero chain SDKs** (`viem`, `@solana/kit`, `@mysten/sui`, `@zkpay/sdk/<family>`) and contains **zero family conditionals or hardcoded network IDs**.

```mermaid
flowchart TB
  subgraph CORE["Business & Orchestration Layer (zero chain SDKs)"]
    API["apps/api"]
    MON["apps/monitor core"]
    SWP["apps/sweeper/src/core/"]
    REL["apps/relay/src/core/"]
  end

  subgraph CONTRACT["Pure Generic Contracts (zero business terms)"]
    TXREAD["@app/chain: getTransaction() / TransactionReader"]
    TXADAPT["@app/sweeper: TxAdapter / AdapterCapabilities"]
    MONADAPT["@app/monitor: FamilyAdapter"]
    FIN["@app/chain: finalityOf() + rpc-config.json"]
  end

  subgraph LEAF["Per-Family Leaf Adapters (SDKs isolated here)"]
    EVM["eip155 (viem / JSON-RPC)"]
    SOL["solana (@solana/kit / JSON-RPC & gRPC)"]
    SUI["sui (@mysten/sui / HTTP/2 gRPC)"]
  end

  CORE --> CONTRACT --> LEAF
```

## Non-Negotiable Standards

### 1. Zero Business Terms in Chain Interfaces
Adapter interfaces and `@app/chain` exports must remain pure generic blockchain primitives.

| Good (generic blockchain) | Avoid (business-coupled or stuttering) |
| --- | --- |
| `getTransaction(network, txHash, ctx)` | `getChainTransaction`, `verifyPaymentTx` |
| `Transaction`, `TransactionTransfer` | `ChainTransaction`, `PaymentTxSnapshot` |
| `TxAdapter`, `AdapterCapabilities` | `SweeperChainAdapter`, `PaymentSweepExecutor` |
| `AccountState`, `TransferItem`, `PreparedItem` | `SweeperWalletState`, `SweepablePayment` |
| `getSignerAddress()`, `getAccountState()` | `getOperatorAddress()`, `prepareSweepPass()` |
| `simulate()`, `buildAndSign()`, `broadcast()` | `simulateSweep()`, `broadcastSweepBatch()` |
| `getTransactionStatus()` | `pollSweepReceipt()` |

### 2. Clean, Non-Stuttering Naming
Name functions and types for what they represent inside their package or module — never repeat the package or layer name:
- Export `getTransaction`, `Transaction`, `TransactionReader` from `@app/chain` (not `getChainTransaction` or `ChainTransaction`).
- Export `TxAdapter`, `AdapterFactory`, `AdapterOptions` from `apps/sweeper/src/core/adapter.ts`.

### 3. Single Responsibility: Adapters Report Facts, Cores Decide Policy
Leaf adapters must:
- Perform **one** bounded RPC/gRPC call (or multi-provider pool read/broadcast) and return a typed outcome (`found | not_found | unavailable`, `ready | skip | failed | unavailable`, `accepted | finalized | refused | unclear`).
- Never retry in loops, never sleep, never query Postgres, never enqueue BullMQ jobs, and never decide when to give up.

Business cores (`apps/relay/src/core/`, `apps/sweeper/src/core/`, `apps/monitor/src/`) own:
- All database transactions, state machines, and outbox/delivery tracking.
- Concurrency, lane isolation, batch packing, bisection, quarantine, retry schedules, backoff, and give-up thresholds.
- Business interpretation of generic on-chain data (for example, `EventVerifier` checks whether a generic `Transaction` confirms a payment's `deposit_address`, `asset`, and `amount`).

### 4. Configuration Over Hardcoding
- RPC endpoints (`networks`) and per-network confirmation depths (`confirmations`) are declared in `terraform/live/rpc-config.json` (or `RPC_CONFIG_JSON` / `RPC_CONFIG_PATH`), with registry defaults as fallback.
- Every service (`monitor`, `sweeper`, `relay`) resolves finality identically via `finalityOf(registry, network, confirmations)` from `@app/chain`.
- Never hardcode CAIP-2 IDs or chain-specific confirmation constants in production TypeScript code.

## Reference Map Across the App

| Layer / App | Generic Interface | Business Consumer | Boundary Enforcement |
| --- | --- | --- | --- |
| `@app/chain` | `getTransaction()`, `createTransactionReader()`, `finalityOf()`, `RpcProviderPool` | `api`, `monitor`, `sweeper`, `relay` | `zkpay/family-sdk-in-its-adapter`, `zkpay/sui-over-grpc` |
| `@app/relay` | Consumes `TransactionReader` from `@app/chain` | `core/event-verifier.ts`, `core/courier.ts` | `zkpay/relay-no-chain-sdks` |
| `@app/sweeper` | `core/adapter.ts` (`TxAdapter`, `AdapterCapabilities`) implemented in `adapters/{evm,solana,sui}/` | `core/{sweep-engine,submitter,reconciler,inspection,batch-planner}.ts` | `zkpay/sweeper-core-no-chain-sdks`, `zkpay/sweeper-adapters-no-business-logic` |
| `@app/monitor` | `families/adapter.ts` (`FamilyAdapter`) implemented in `families/{evm,solana,sui}.ts` | `ChainMonitor` (`monitor.ts`, `block-queue.ts`, `confirm.ts`) | `zkpay/family-sdk-in-its-adapter`, `zkpay/family-names-in-adapters` |
| `@app/signing` | `families/contract.ts` (`SigningFamilyDriver`) | `SigningService` | `apps/api` and `apps/monitor` forbidden from importing `@app/signing` |

## Worked Examples

### Read Path: Pre-Delivery Webhook Verification (`@app/chain` → `@app/relay`)
1. `@app/chain` exposes `getTransaction(network, txHash, ctx)` returning `{ status: 'found', transaction }` (with `status`, `finalized`, `blockNumber`, and `transfers[]`), `{ status: 'not_found', headBlock }`, or `{ status: 'unavailable', reason }`.
2. Each family implements its driver in `libs/chain/src/families/*-transaction.ts`:
   - `eip155-transaction.ts`: `eth_getTransactionReceipt` + `eth_getTransactionByHash` + `eth_blockNumber` / finality tag.
   - `solana-transaction.ts`: `getTransaction` (including v0 `loadedAddresses` and SPL/Token-2022 balances) + `getSignatureStatuses`.
   - `sui-transaction.ts`: gRPC `GetTransaction` (with multi-provider failover on `NOT_FOUND`) + `GetServiceInfo`.
3. `@app/relay`'s `EventVerifier` (`apps/relay/src/core/event-verifier.ts`) has **zero chain SDK imports**. It calls `transactionReader.getTransaction()`, caches finalized transactions for 60s, verifies that the payment's transfer/settlement facts match on-chain truth, and maps results to relay actions (`verified`, `onchain_invalid:*` via `recordUnsendable`, or `onchain_unavailable:*` via `recordVerificationDeferred`).

### Write Path: Transaction Execution (`@app/sweeper`)
1. `apps/sweeper/src/core/adapter.ts` declares `TxAdapter` and capability flags (`maxBatchSize`, `workerConcurrency`, `accountModel`, `supportsReplacement`, `supportsCancel`, `synchronousFinality`).
2. `apps/sweeper/src/adapters/{evm,solana,sui}/` implement only chain-specific mechanics (nonce vs. blockhash/epoch, fee market, simulation, broadcast, status inspection).
3. `apps/sweeper/src/core/` drives fair 80/20 selection, parallel inspection, weight-aware batch packing, bisection on poison items, BullMQ parent/child orchestration, economics checks, and reconciliation identically for every chain family.

## Checklist for Future Corners of the App

Before adding any new code that touches a blockchain, verify all five points:

1. **Can this be a pure generic primitive in `@app/chain`?** (e.g., reading a transaction, block, balance, nonce, or fee estimate) — if yes, add it to `ChainFamilyDriver` in `libs/chain/src/families/contract.ts` with a clean non-stuttering name.
2. **Does the interface contain any zkpay domain term?** If a method or type mentions `payment`, `merchant`, `webhook`, `sweep`, or `invoice`, strip the business meaning out into the caller.
3. **Does any core file import a chain SDK or branch on a family/network name?** Move the chain-specific detail behind a generic method or capability flag on the adapter.
4. **Is there an ESLint rule protecting the boundary?** Confirm `eslint.config.mjs` and `src/lint-rules.test.ts` prevent regressions, and prove chain-agnosticism with `test/invented-family.ts` and `src/unknown-chains.test.ts`.
5. **Are network parameters data-driven?** Confirm providers and confirmation depths come from `rpc-config.json` and `@zkpay/registry`, never constants in code.

See [docs/extending-chains-and-families.md](extending-chains-and-families.md) for the step-by-step guide to adding a new chain or blockchain family.
