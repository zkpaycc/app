# Extending Chains and Families in `zkpay/app`

`zkpay/app` enforces a strict separation between **shared payment core** and **blockchain family adapters**.
Core business logic (HTTP API, CAIP-122 auth & action sessions, payment state machine, payer/webhook
projections, monitor block-following / 10M+ Bloom watch sets / reorg & poison-pill handling, sweeper
leases / selection / economics / backoff, and webhook relay) never hardcodes a chain ID, never switches
on a family name, and never assumes a specific wire protocol (JSON-RPC vs gRPC).

---

## High-Level Architecture

```mermaid
flowchart TB
  subgraph Core["100% Shared Core Business Logic (Zero Family Branches, Zero Chain IDs)"]
    API["apps/api\nControllers, AuthService, OpenAPI"]
    MON["apps/monitor\nBlockFollowerWorker, WatchSetManager (10M+ Bloom)"]
    SWP["apps/sweeper\nSweeperNetworkWorker, Selector, Economics"]
    REL["apps/relay\nWebhook Delivery Engine"]
    DB["@app/db + @app/domain\nState Machine, Projections, Transitions"]
  end

  subgraph Contracts["5 Security-Aligned Family Plugin Registries (PerFamily&lt;T&gt;)"]
    DOM["1. @app/domain\nBackendFamilySpec\n(pure rules, zero I/O)"]
    CHN["2. @app/chain\nChainFamilyDriver\n(read-only RPC/gRPC + auth)"]
    MNF["3. @app/monitor\nMonitorFamilyFactory\n(FamilyAdapter -> ScannedBlock)"]
    SGN["4. @app/signing (ISOLATED D-167)\nSigningFamilyDriver\n(KMS/local + allowlists)"]
    SWF["5. @app/sweeper\nSweeperFamilyFactory\n(FamilySweepExecutor)"]
  end

  subgraph Families["Family Implementations (Isolated Folders)"]
    EVM["eip155\nHTTP JSON-RPC batch"]
    SUI["sui\nHTTP/2 gRPC + GraphQL"]
    SOL["solana\nYellowstone gRPC + JSON-RPC backfill"]
    NEW["new family\n(e.g. tron, tvm, near...)"]
  end

  API --> DOM & CHN
  MON --> DOM & CHN & MNF
  SWP --> DOM & CHN & SGN & SWF
  REL --> SGN
  DB --> DOM

  Contracts -- "one entry per family" --> Families
```

> **Security boundary (`D-167`)**: `apps/api` and `apps/monitor` can **never** import `@app/signing`
> (enforced by ESLint + CI probe), which is why family contracts split cleanly into pure (`@app/domain`),
> read-only (`@app/chain`, `@app/monitor`), and signing/sweeping (`@app/signing`, `@app/sweeper`).

---

## How JSON-RPC and gRPC Families Share One Interface

Two clean abstractions eliminate wire-protocol coupling without forcing gRPC through JSON-RPC or
forcing pull-based chains through push hacks:

```mermaid
flowchart LR
  subgraph Pool["Generic Transport-Agnostic RpcProviderPool (@app/chain)"]
    CORE["pool.read(label, opts, fn)\n- Per-class timeouts (head/block/fullBlock/finality/transaction/trace)\n- Sliding-window circuit breakers\n- GCRA rate-limit pacing & 429 cooldown\n- Transport & capability filtering\n- Write-method blocking (MON-03)"]
  end

  subgraph Transports["Family Wire Codecs (Inside families/ Only)"]
    T_EVM["EVM: pool.jsonRpcBatch()\nHTTP JSON-RPC\n[getBlockByNumber + getBlockReceipts]"]
    T_SUI["Sui: SuiGrpcPoolClient over GrpcChannels\nGetCheckpoint + SubscribeCheckpoints"]
    T_SOL["Solana: YellowstoneClient over GrpcChannels\nSubscribe(block headers + watched accounts)\n+ HTTP getBlocks / getBlock(accounts)"]
  end

  subgraph Adapter["Uniform FamilyAdapter Output"]
    SB["ScannedBlock\n{ header, candidates[], sweepFacts[] }\n+ declarative traits:\n  streamBlocks?\n  sparseBlockHeights?\n  streamIsFinalized?\n  close?()"]
  end

  subgraph Worker["ONE Shared BlockFollowerWorker"]
    W["Fenced lease -> Initial catch-up (fetchWindow)\n-> Live push stream OR self-paced poll loop\n-> Automatic gap backfill & reorg unwind\n-> Poison-pill guard -> Finality promotion\n-> Postgres transfers / settlements / events"]
  end

  CORE --> T_EVM & T_SUI & T_SOL
  T_EVM & T_SUI & T_SOL --> SB --> W
```

### Layer 1: Transport-Agnostic `RpcProviderPool` (`libs/chain/src/provider-pool.ts`)
- `RpcProviderPool` **does not assume JSON-RPC**. Its core primitive is:
  ```ts
  pool.read<T>(methodLabel, { methodClass, requireTransport?, requireArchive?, requireCapability? }, (provider, signal) => Promise<T>)
  ```
- Every provider entry in `rpc-config.json` optionally declares `transport: 'json-rpc' | 'grpc' | 'graphql' | 'rest'`. Without it, an entry serves the family's request/response calls but never a live stream. A provider that needs a key names an environment variable in `auth` (`<CHAIN>_RPC_AUTH` or `<CHAIN>_GRPC_AUTH`, with `_2` and up for further providers). The variable holds one header, `<header>: <key>`, and only the providers that name it get it.
- **EVM** uses `pool.jsonRpc` / `pool.jsonRpcBatch` (thin HTTP JSON-RPC helpers built *on top of* `pool.read`).
- **Sui** wraps the exact same pool in `SuiGrpcPoolClient` (`libs/chain/src/families/sui-grpc.ts`), passing `requireTransport: 'grpc'` and making its gRPC calls inside the `pool.read` and `pool.stream` callbacks — inheriting identical circuit breakers, archive failover, GCRA rate limiting, and timeouts with zero JSON-RPC assumptions. Meanwhile `createPoolSuiReader` routes seamlessly across `grpc` and `graphql` endpoints from the same `rpc-config.json`.
- **Solana** follows new blocks with `YellowstoneClient` (`libs/chain/src/families/yellowstone/`), whose provider sends every block header but only the transactions touching a watched account. It uses `pool.jsonRpc` (`getBlocks`/`getBlock(accounts)`) to fill gaps.
- **gRPC families** share `GrpcChannels` (`libs/chain/src/grpc/channels.ts`), which owns the HTTP/2 connections, framing, silence timeouts and status codes. A new gRPC family adds its own message types and nothing else at that level. `pool.stream('grpc', signal, open)` moves a live stream to the next provider when one breaks or ends it.

### Layer 2: Uniform `FamilyAdapter` → `BlockFollowerWorker` (`apps/monitor/src/families/adapter.ts`)
- Every family normalizes raw chain data into one identical shape: **`ScannedBlock = { header, candidates, sweepFacts }`**.
- Chain model differences are expressed **declaratively** on `FamilyAdapter` rather than via `if (family === ...)`:
  - **Pull vs Push+Pull**: EVM implements `fetchWindow` only (`BlockFollowerWorker` runs its self-paced GCRA catch-up loop). Sui and Solana also implement `streamBlocks({ signal, watch, resumeAfter, onBlock })` (`BlockFollowerWorker` opens the stream right away, and `resumeAfter()` tells the adapter which height it has, for providers that can replay. It fills short gaps via `fetchWindow`. For long gaps, reorgs and failures it leaves the stream, polls, and then opens the stream again).
  - **Who filters**: Sui sends every transaction and the adapter matches them against `watch`. Solana's provider does the matching, so the adapter keeps its account list current from `watch.addressPages()` and `watch.onAddressAdded()`, and checks each match against `watch` again. It sets `mayMissPayments` on a block the provider matched before it knew the whole list, and the worker polls that block instead.
  - **Sparse heights**: Solana sets `sparseBlockHeights: true` so `BlockFollowerWorker` verifies skipped slots cryptographically via `frame.parentHash === cursorHash` with 0 HTTP calls.
  - **Stream finality**: Sui checkpoints are irreversibly final (`streamIsFinalized: true` default → 0 finality calls); Solana `confirmed` frames set `streamIsFinalized: false` so `BlockFollowerWorker` promotes `detected → confirmed` as throttled `finalHead()` advances.
  - **Proof of finality**: every adapter declares `finalBlockHash`. The worker confirms a transfer only after this answer, or a chain of parent hashes from one, names the transfer's block. An adapter that only ever delivers final blocks (Sui) sets it to `null`; one that cannot tell must throw, never guess. The worker halts (`monitor_halted`) when the final chain shows another block at the height it had proven last, since the node is wrong or lies. A restart halts again. To go on, follow the deep reorg steps in `operations/runbooks/rpc-outage-and-reorg.md` of the `docs` repo. When `finalHead()` returns a hash, that hash is the proof for its own height and saves the extra read.
  - **Lagging nodes**: `tip(expected)` and `finalHead(knownTip, expected)` get the height the worker already knows of, or one more when the head has not moved for a minute (the tip) or ten minutes (the final head). An adapter with several nodes asks the next one when an answer is below it, and returns the lower answer when none knows better.
  - **What is missed stays missed**: the worker never comes back to a block it moved past, so the logs are the only record. `monitor_block_skipped` names blocks that stayed unreadable while later ones could be read, `monitor_jumped_ahead` the blocks left out because the worker was too far behind the tip (more than 1,000 blocks), and `monitor_trace_unread` an EVM block stored without the payments that only its trace shows. `BlockFollowerWorker.rescanRange(from, to)` reads such a range once it is final.
  - **Resource teardown**: `close?()` closes gRPC connections on worker stop.

---

## 1. Adding a New Chain to an Existing Family (Config Only — Zero Code Edits)

Adding e.g. **World Chain (`eip155:480`)**, **Unichain (`eip155:130`)**, **Sui Devnet (`sui:devnet`)**,
or a new **Solana cluster** requires **zero code changes in `zkpay/app`**:

1. **Registry (`@zkpay/registry` or local `REGISTRY_OVERRIDE_PATH`)**:
   Add the network entry, active scheme deployment (`eip155/1`, `sui/1`, `solana/1`), and official
   assets (`native`, `USDC`, `USDT`) in `spec/registry` and bump `@zkpay/registry` (or point
   `REGISTRY_OVERRIDE_PATH` at a custom snapshot JSON in dev/test).
2. **Runtime RPC config (`terraform/live/rpc-config.json`, or the file at `RPC_CONFIG_PATH`)**:
   Add the provider list under `networks["<caip2>"]`. Terraform creates a secret for every variable named in `auth`:
   ```json
   {
     "networks": {
       "eip155:480": [
         {
           "name": "worldchain-primary",
           "url": "https://worldchain-mainnet.g.alchemy.com/public",
           "transport": "json-rpc",
           "capabilities": { "rateLimitRps": 14, "maxBatchSize": 20 }
         },
         {
           "name": "worldchain-paid",
           "url": "https://worldchain.paid-provider.example",
           "transport": "json-rpc",
           "auth": "WORLDCHAIN_RPC_AUTH"
         }
       ],
       "sui:mainnet": [
         {
           "name": "sui-mysten",
           "url": "https://fullnode.mainnet.sui.io:443",
           "transport": "grpc",
           "capabilities": { "archive": false }
         },
         {
           "name": "sui-publicnode",
           "url": "https://sui-grpc.publicnode.com:443",
           "transport": "grpc",
           "capabilities": { "archive": false }
         },
         {
           "name": "sui-archive",
           "url": "https://archive.mainnet.sui.io:443",
           "transport": "grpc",
           "capabilities": { "archive": true }
         }
       ],
       "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp": [
         {
           "name": "solana-stream",
           "url": "https://solana-yellowstone-grpc.publicnode.com:443",
           "transport": "grpc",
           "auth": "SOLANA_GRPC_AUTH",
           "capabilities": {}
         },
         {
           "name": "solana-http",
           "url": "https://solana-rpc.publicnode.com",
           "transport": "json-rpc",
           "capabilities": {}
         }
       ]
     }
   }
   ```
3. **Enable & restart**:
   Append the CAIP-2 ID to `ENABLED_NETWORKS` and restart `api`, `monitor`, and `worker`.

Everything else — API registration, destination checks, CAIP-122 auth allowlists, monitor watch sets &
block/checkpoint workers, sweeper leases & executors, and webhook relay — works automatically.

---

## 2. Adding a Brand-New Blockchain Family

1. Publish/link `@zkpay/family-<name>` implementing `@zkpay/core`'s `FamilyAdapter`.
2. Add `'<name>'` to `BACKEND_FAMILIES` in `libs/domain/src/families/contract.ts`.
3. Run `pnpm typecheck` — TypeScript's `PerFamily<T>` exhaustiveness guard immediately pinpoints
   the exact 5 registries to populate:
   - `libs/domain/src/families/<name>.ts` → register in `BUILTIN_FAMILY_SPECS` (`BackendFamilySpec`)
   - `libs/chain/src/families/<name>.ts` → register in `BUILTIN_CHAIN_FAMILIES` (`ChainFamilyDriver`)
   - `apps/monitor/src/families/<name>.ts` → register in `BUILTIN_MONITOR_FAMILIES` (`MonitorFamilyFactory`)
   - `libs/signing/src/families/<name>.ts` → register in `BUILTIN_SIGNING_FAMILIES` (`SigningFamilyDriver`)
   - `apps/sweeper/src/executors/<name>.ts` → register in `BUILTIN_SWEEPER_FAMILIES` (`SweeperFamilyFactory`)

   The monitor adapter needs `tip`, `finalHead` and `block`, plus either `fetchWindow` or both `scan`
   and `sweepFacts`. To follow the chain live, add `streamBlocks` as well as `fetchWindow`, which
   reads any block the stream missed. Set `streamIsFinalized: false` unless a streamed block can
   never be replaced, because the default confirms payments on sight.
4. Add family unit tests and regenerate `apps/api/openapi.json` (`pnpm openapi:generate`).

**Zero core files need edits** (`apps/api/src/controllers/**`, `apps/api/src/auth/auth.service.ts`,
`apps/monitor/src/worker.ts`, `apps/monitor/src/store.ts`, `apps/sweeper/src/worker.ts`,
`apps/sweeper/src/selector.ts`, `libs/domain/src/state/**`, `libs/domain/src/projection/**`,
`libs/db/**`, `apps/relay/**`).

Each registry also exposes a runtime `register*Family(...)` helper for plugins and conformance tests.

---

## 3. Automated Architectural Enforcement

`eslint.config.mjs` enforces four structural invariants across all production code:

- `families/no-family-sdk-import`: Core code outside `families/` and `executors/` cannot import `@zkpay/family-*`.
- `families/no-family-branching`: Core code outside `families/` and `executors/` cannot compare/switch on family names or check family/token prefixes (`eip155:`, `/erc20:`, `/slip44:501`, etc.).
- `families/no-hardcoded-network`: Production code (except OpenAPI Swagger examples in `apps/api/src/openapi/dto.ts`) cannot import `NETWORKS` from `@zkpay/registry` or hardcode CAIP-2 network IDs.
- `D-167` (`@app/signing` isolation): `apps/api` and `apps/monitor` can never import `@app/signing`.

`src/extensibility.test.ts` continuously verifies registry parity, config-only onboarding of an unlisted
live Foundry Anvil chain (`eip155:777777`), full end-to-end execution of a synthetic 4th family plugin
(`mockchain`) through every core subsystem, and ESLint rejection of synthetic boundary leaks.
