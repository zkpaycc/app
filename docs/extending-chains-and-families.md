# Adding a chain or a blockchain family

A new chain of a family we already have is data: a registry entry and its RPC providers. A new family is one adapter in each of five packages. The code outside those adapters names no chain, checks no family name and does not know whether a chain is read over JSON-RPC or gRPC.

For the architectural rules behind this separation — pure generic blockchain contracts, non-stuttering naming, and keeping business logic free of chain SDKs across every service — see [docs/generic-chain-adapters.md](generic-chain-adapters.md).

## Where a family plugs in

| Package | Interface | List to add it to | What it covers |
| --- | --- | --- | --- |
| `libs/domain` | `BackendFamilySpec` | `FAMILY_SPECS` | Address and hash formats, destination checks. No network or database access. |
| `libs/chain` | `ChainFamilyDriver` | `CHAIN_FAMILIES` | Generic transaction reader (`getTransaction`), API reader, wallet sign-in, and whether a provider serves the right chain |
| `apps/monitor` | `BlockAdapterFactory` (`BlockAdapter`) | `MONITOR_FAMILIES` | Pure generic block/slot/checkpoint reading, finality proofs, optional trace & live stream |
| `libs/signing` | `SigningFamilyDriver` | `SIGNING_FAMILIES` | Signs sweeps (and optional cancel/evacuate), with policy limits on what it signs |
| `apps/sweeper` | `AdapterFactory` (`TxAdapter`) | `ADAPTER_FACTORIES` | Pure generic transaction simulation, building/signing, broadcast, and status checks |

`apps/relay` needs **no** family adapter: it verifies outgoing payment webhooks purely through `@app/chain`'s generic `getTransaction()` interface (enforced by `zkpay/relay-no-chain-sdks`). Signing is a package of its own because `apps/api` and `apps/monitor` must never hold a key. ESLint refuses the import there.

## RPC providers

`RpcProviderPool` (`libs/chain/src/provider-pool.ts`) asks the providers of one network. It does not assume a protocol:

```ts
pool.read(method, { methodClass, requireTransport }, (provider, signal) => ...)
pool.jsonRpc(method, params, { methodClass }, parse)
pool.jsonRpcBatch(calls, { methodClass }, parse)
pool.stream('grpc', signal, open)
```

- `read` asks one provider after the other until one answers. The other two are built on it.
- `parse` turns an answer into a value and throws when the answer is wrong, for example a block without its receipts. The next provider is asked then, so an adapter never has to work with half an answer.
- `isInconclusive` is for an answer that may only be old, such as a head below one we have seen. The next provider is asked, and `best` picks one when none knows better.
- `stream` keeps a live stream open and moves to the next provider when it breaks or ends.
- The order is the one in the configuration. A provider that answers slowly comes after the others, one that fails most calls is paused, and one that limits us is left alone for a while.
- A provider that serves another chain is left out, and `rpc_provider_on_other_network` is logged.
- Calls that send a transaction are refused, as only the sweeper sends any.

A gRPC family uses `GrpcChannels` (`libs/chain/src/grpc/channels.ts`), which owns the HTTP/2 connections, the framing, the silence timeouts and the status codes. The family adds its message types.

## The monitor adapter

`apps/monitor/src/core/adapter.ts` holds the pure generic `BlockAdapter` interfaces. An adapter reads and returns `BlockData` with zero knowledge of payments or Postgres. Queues, retries, payment matching (`BlockProcessor`), and storing live in `apps/monitor/src/core/`.

| Part | Needed | What it does |
| --- | --- | --- |
| `scanner` | always | Reads the chain by height, returning pure `BlockData` |
| `finality` | always | Tells which blocks can no longer be replaced (resolving `finalityOf(registry, network, confirmations)`) |
| `tracer` | when a transfer can hide in a trace and a provider can trace | Finds internal native transfers that a block does not show |
| `streamer` | when a provider can push blocks | Delivers new blocks as they are made |
| `isCanonicalReceivingAccount` | when one owner can hold multiple token accounts (e.g. Solana ATA) | Lazily validates whether a matched transfer landed in the canonical sub-account |

```mermaid
flowchart LR
  scanner -- "tip" --> feed["feed: one job for each new height"]
  streamer -- "BlockData" --> processor["processor: match watched addresses"]
  feed --> readers["readers: six blocks at a time"]
  scanner -- "readBlock" --> readers
  readers --> processor
  processor --> store["store: payments as detected"]
  store --> confirm["confirm: compare with the final chain"]
  finality -- "readFinalChain" --> confirm
```

- `scanner.tip(atLeast)` gives the newest height. It asks the next node when one is below `atLeast`.
- `scanner.readBlock(height, hash?)` gives the block's header, all observed transfers (`BlockTransfer[]`), and all observed contract settlements (`BlockSettlement[]`). With a `hash`, only that block will do.
- `scanner.listHeights(from, to)` is only for a chain that skips heights, as Solana does.
- `finality.readFinalChain(atLeast, known)` gives the newest final height and `hashAt(height)`. Payments are confirmed on this and nothing else, so it needs proof: on EVM the parent hashes from the final block down to the payment's block, on Solana an answer at `finalized` (or `confirmed` with depth override), on Sui the checkpoint itself. `known` has the headers the monitor read, which saves most of the calls.
- `tracer.traceBlock(block)` gives the internal transfers that only a trace shows. Set `needsTrace` on a block that can hold one.
- `streamer.stream(session)` gives blocks in the form `readBlock` does. When the provider filters on its side, take the addresses from `session.addresses.addressPages(createdSince)` and set `incomplete: true` on a block it picked before it knew all of them. The scanner then reads that block in full. A stream always leaves some blocks out, which is why its chain needs a scanner too.
- `close()` closes connections. Leave it out when there are none.

Throw whenever an answer is not complete and certain. The block is read again up to six times over about four minutes and then given up. A payment can be missed that way, but none is confirmed without proof.

A family can also list facts that the registry states and the chain can change (`listFacts`), such as the name in a token's signing domain. The monitor checks them once a day.

## Adding a chain to a family

1. Add the network, its scheme deployment and its assets to `spec/registry`, and install the new `@zkpay/registry`. To try it first, point `REGISTRY_OVERRIDE_PATH` at a snapshot file. Production refuses that variable.
2. Add its providers (and optional confirmation depth override) to `terraform/live/rpc-config.json`, or to the file at `RPC_CONFIG_PATH`:

   ```json
   {
     "confirmations": {
       "eip155:480": 15
     },
     "networks": {
       "eip155:480": [
         {
           "name": "alchemy",
           "url": "https://worldchain-mainnet.g.alchemy.com/v2",
           "transport": "json-rpc",
           "auth": "WORLDCHAIN_RPC_AUTH",
           "capabilities": { "trace": true, "rateLimitRps": 25 }
         },
         {
           "name": "public",
           "url": "https://worldchain-mainnet.g.alchemy.com/public",
           "transport": "json-rpc"
         }
       ]
     }
   }
   ```

   `confirmations` is optional per network; when present, `finalityOf(registry, network, confirmations)` applies that exact numeric confirmation depth consistently across `monitor`, `sweeper`, and `relay` (otherwise it uses the finality policy from `@zkpay/registry`). `transport` is `json-rpc`, `grpc`, `graphql` or `rest`. A live stream only uses a provider that names its transport. `auth` names the environment variable that holds the key as `<header>: <key>`, and Terraform creates a secret for each one. All `capabilities` are optional: `trace` when the provider can trace blocks, `"blockReceipts": false` when an EVM provider cannot give all receipts of a block at once, `maxBatchSize` and `rateLimitRps` for its limits, and any flag of the family's own.
3. Restart `api`, `monitor` and `worker`. They serve every network with a scheme deployment that is `active` or `issuance-closed`, and do not start while one of those has no provider.

## Adding a family

1. Publish the family's adapter in `@zkpay/sdk` as `@zkpay/sdk/<name>` and install that version.
2. Add `<name>` to `BACKEND_FAMILIES` in `libs/domain/src/families/contract.ts`. `pnpm typecheck` now fails at each of the five lists until it has an entry for the family.
3. Write the five adapters in `families/<name>.ts` of `libs/{domain,chain,signing}` and `adapters/<name>/` of `apps/{monitor,sweeper}`.
4. Test them, and run `pnpm openapi:generate`.

`test/invented-family.ts` is the smallest complete example. It invents a chain that lives in memory and writes all five adapters for it.

## What keeps the core free of chains

ESLint refuses these outside `families/` and `adapters/`:

- an import from a chain's own entry, such as `@zkpay/sdk/evm` (`zkpay/family-sdk-in-its-adapter`)
- a comparison with a family name, or with a prefix such as `eip155:` or `/erc20:` (`zkpay/family-names-in-adapters`)
- any chain SDK import in `apps/api/src/` (`zkpay/api-no-chain-sdks`), `apps/relay/src/` (`zkpay/relay-no-chain-sdks`), `apps/monitor/src/core/` (`zkpay/monitor-core-no-chain-sdks`), `apps/sweeper/src/core/` (`zkpay/sweeper-core-no-chain-sdks`), or `libs/signing` core (`zkpay/signing-core-no-chain-sdks`)
- any database, BullMQ, or core business import inside `apps/monitor/src/adapters/` (`zkpay/monitor-adapters-no-business-logic`) or `apps/sweeper/src/adapters/` (`zkpay/sweeper-adapters-no-business-logic`)

A CAIP-2 id written into production code is refused everywhere but in the examples of the API reference (`zkpay/networks-from-the-registry`).

`src/lint-rules.test.ts` checks that ESLint catches each breach. `src/unknown-chains.test.ts` starts the API, the monitor and the sweeper with two networks this code has never seen, an EVM chain that is only data and the invented one, and has a payment forwarded on each.
