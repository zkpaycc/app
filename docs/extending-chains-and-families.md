# Extending Chains and Families in `zkpay/app`

`zkpay/app` enforces a strict separation between **shared payment core** and **blockchain family adapters**.
Core business logic (HTTP API, CAIP-122 auth & action sessions, payment state machine, payer/webhook
projections, monitor block following / matching / confirmation, sweeper
leases / selection / economics / backoff, and webhook relay) never hardcodes a chain ID, never switches
on a family name, and never assumes a specific wire protocol (JSON-RPC vs gRPC).

---

## High-Level Architecture

```mermaid
flowchart TB
  subgraph Core["100% Shared Core Business Logic (Zero Family Branches, Zero Chain IDs)"]
    API["apps/api\nControllers, AuthService, OpenAPI"]
    MON["apps/monitor\nChainMonitor: BlockFeed -> BlockReader, confirmFinalBlocks"]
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
    SB["scanner: read a block by height\nfinality: prove a block final\nstreamer (optional): get new blocks pushed\n\nall give ScannedBlock\n{ header, candidates[], sweepFacts[] }"]
  end

  subgraph Worker["ONE Shared ChainMonitor"]
    W["feed: queue every new height, or follow the stream\nworkers: read queued blocks, store transfers as detected\nconfirm: prove their blocks final, then confirm or drop"]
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

### Layer 2: `FamilyAdapter` and `ChainMonitor` (`apps/monitor/src/families/adapter.ts`)

An adapter only reads and returns data. It is made of three parts, and `families/evm.ts`, `solana.ts` and `sui.ts` show how they are put together:

| Part | Needed | What it does |
| --- | --- | --- |
| `scanner` (`BlockScanner`) | always | Reads the chain by height |
| `finality` (`FinalityProver`) | always | Tells which block the final chain has |
| `streamer` (`BlockStreamer`) | when a configured provider can push blocks | Delivers new blocks as they are made |

A chain with a stream still needs a scanner, because every stream leaves blocks out: before it opens, when it breaks, and while a provider does not know a new address yet.

- `scanner.tip(atLeast)` and `finality.finalHeight(atLeast)`: the newest height, and the newest final one. With several nodes, ask the next one when an answer is below `atLeast`, and return the lower answer when none knows better.
- `scanner.readBlock(height, payments)`: the block as `ScannedBlock = { header, candidates, sweepFacts }`. Collect the credited addresses of the block and look them up with one `payments.byAddress` call. Throw when any part of the block is missing.
- `scanner.listHeights(from, to)`: only for chains that skip heights, as Solana does. Without it every height is read.
- `finality.finalBlockHash(height)`: the hash the final chain has at a height, or `null` when that height has no block. This is the only proof the monitor confirms payments on, so throw when it cannot be told, never guess.
- `streamer.stream({ signal, payments, resumeAfter, onBlock })`: gives every block to `onBlock` as a `ScannedBlock`, the same as `readBlock` does. A provider that filters transactions itself gets its address list from `payments.addressPages(createdSince)`. Set `mayMissPayments` on a block that was filtered before the provider knew the whole list, and the scanner reads it in full.
- `close()` on the adapter: closes connections when the monitor stops. Optional.

`ChainMonitor` does the rest, the same for every chain. The feed puts new heights on a BullMQ queue per network and never waits for a block. Six workers read the queued blocks. One that fails is tried six more times over about four minutes and then left out (`monitor_block_skipped`). More than 1,000 blocks behind the tip, the feed leaves out the oldest (`monitor_jumped`). A loop of its own compares the hash of every block with unconfirmed transfers with `finalBlockHash`, and confirms or drops them. What is missed stays missed, but nothing is confirmed without proof.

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

1. Add the adapter to `@zkpay/sdk` as `@zkpay/sdk/<name>`, implementing `@zkpay/core`'s `FamilyAdapter`, and
   install that release.
2. Add `'<name>'` to `BACKEND_FAMILIES` in `libs/domain/src/families/contract.ts`.
3. Run `pnpm typecheck` — TypeScript's `PerFamily<T>` exhaustiveness guard immediately pinpoints
   the exact 5 registries to populate:
   - `libs/domain/src/families/<name>.ts` → register in `BUILTIN_FAMILY_SPECS` (`BackendFamilySpec`)
   - `libs/chain/src/families/<name>.ts` → register in `BUILTIN_CHAIN_FAMILIES` (`ChainFamilyDriver`)
   - `apps/monitor/src/families/<name>.ts` → register in `BUILTIN_MONITOR_FAMILIES` (`MonitorFamilyFactory`)
   - `libs/signing/src/families/<name>.ts` → register in `BUILTIN_SIGNING_FAMILIES` (`SigningFamilyDriver`)
   - `apps/sweeper/src/executors/<name>.ts` → register in `BUILTIN_SWEEPER_FAMILIES` (`SweeperFamilyFactory`)

   The monitor adapter needs a `scanner` and a `finality`. Give the scanner `listHeights` when the
   chain skips heights, and add a `streamer` only when a provider can push blocks.
4. Add family unit tests and regenerate `apps/api/openapi.json` (`pnpm openapi:generate`).

**Zero core files need edits** (`apps/api/src/controllers/**`, `apps/api/src/auth/auth.service.ts`,
`apps/monitor/src/chain-monitor.ts`, `apps/monitor/src/block-*.ts`, `apps/sweeper/src/worker.ts`,
`apps/sweeper/src/selector.ts`, `libs/domain/src/state/**`, `libs/domain/src/projection/**`,
`libs/db/**`, `apps/relay/**`).

Each registry also exposes a runtime `register*Family(...)` helper for plugins and conformance tests.

---

## 3. Automated Architectural Enforcement

`eslint.config.mjs` enforces four structural invariants across all production code:

- `families/no-family-sdk-import`: Core code outside `families/` and `executors/` cannot import a chain-specific entry such as `@zkpay/sdk/evm`. The root and `@zkpay/sdk/mint` work for every chain and are allowed.
- `families/no-family-branching`: Core code outside `families/` and `executors/` cannot compare/switch on family names or check family/token prefixes (`eip155:`, `/erc20:`, `/slip44:501`, etc.).
- `families/no-hardcoded-network`: Production code (except OpenAPI Swagger examples in `apps/api/src/openapi/dto.ts`) cannot import `NETWORKS` from `@zkpay/registry` or hardcode CAIP-2 network IDs.
- `D-167` (`@app/signing` isolation): `apps/api` and `apps/monitor` can never import `@app/signing`.

`src/extensibility.test.ts` continuously verifies registry parity, config-only onboarding of an unlisted
live Foundry Anvil chain (`eip155:777777`), full end-to-end execution of a synthetic 4th family plugin
(`mockchain`) through every core subsystem, and ESLint rejection of synthetic boundary leaks.
