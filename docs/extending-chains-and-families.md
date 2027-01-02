# Adding a chain or a family

A new chain of a family we already have is data: an entry in the registry and its RPC providers. A new family is one adapter in each of five packages. The rest of the code names no chain, see [generic-chain-adapters.md](generic-chain-adapters.md).

## Adding a chain

1. Add the network, the deployment of its contract and its assets to `registry` in the `spec` repo, and install the new `@zkpay/registry`. To try it first, point `REGISTRY_OVERRIDE_PATH` at a snapshot file. Production refuses that variable.
2. Add its providers to `terraform/live/rpc-config.json`, and its daily gas cap to `sweeper_daily_gas_caps` in `terraform/live/variables.tf`. A provider with a key also needs a secret, see [terraform/README.md](../terraform/README.md#rpc-providers-and-their-keys). On your own machine, `RPC_CONFIG_PATH` names the file.
3. Run `pnpm tf:apply`, and deploy after that. `api`, `monitor` and `worker` serve every network whose deployment is `active` or `issuance-closed`, and do not start while one of those has no provider.

Without an RPC config the processes use the public nodes in `@zkpay/registry`, and only on testnets. Production does not start without one.

### The RPC config

```json
{
  "networks": {
    "eip155:480": [
      {
        "name": "main",
        "url": "https://rpc.example.com",
        "transport": "json-rpc",
        "auth": "WORLDCHAIN_RPC_AUTH",
        "capabilities": { "rateLimitRps": 25 }
      },
      { "name": "spare", "url": "https://rpc.example.org", "transport": "json-rpc" }
    ]
  }
}
```

- `transport` is `json-rpc`, `grpc`, `graphql` or `rest`. A provider without one is asked over any of them, but never for a live stream.
- `auth` names the environment variable that holds the key, as `<header>: <key>`. The name has to end in `RPC_AUTH` or `GRPC_AUTH`, and a number may follow, as in `SOLANA_GRPC_AUTH_2`.
- `capabilities` are all optional. `"blockReceipts": false` says that an EVM provider cannot give all receipts of a block at once. `maxBatchSize` and `rateLimitRps` are its limits. An adapter can read flags of its own here.

## Adding a family

1. Publish the family's adapter as an entry of `@zkpay/chains`, such as `@zkpay/chains/solana`, and install that version.
2. Add its name to `BACKEND_FAMILIES` in `libs/domain/src/families/contract.ts`. `pnpm typecheck` now fails at each of the five lists below until it has an entry for the family.
3. Write the five adapters, in `src/families/` of the libraries and `src/adapters/` of the apps.
4. Give it a wallet for gas. Its signing driver names the two variables that can hold the key (`keyEnv`). For production, add the key to `terraform/modules/gcp/kms-operator` and its variable to `terraform/modules/gcp/compute`.

| Package | Interface | List | What it covers |
| --- | --- | --- | --- |
| `libs/domain` | `BackendFamilySpec` | `FAMILY_SPECS` | The formats of addresses and hashes, and warnings about a destination |
| `libs/chain` | `ChainFamilyDriver` | `CHAIN_FAMILIES` | Wallet sign-in, and whether a provider serves the right chain |
| `apps/monitor` | `BlockAdapterFactory` | `MONITOR_FAMILIES` | Reading blocks and transactions, and telling what is final |
| `libs/signing` | `SigningFamilyDriver` | `SIGNING_FAMILIES` | Signing sweeps, and refusing everything else |
| `apps/sweeper` | `AdapterFactory` | `SWEEPER_FAMILIES` | Simulating, building, sending and following a sweep |

The relay needs none. `test/invented-family.ts` is the smallest complete example: all five adapters, for a chain that lives in memory.

### Asking the providers

`RpcProviderPool` in `libs/chain/src/provider-pool.ts` holds the providers of one network. `read` asks one after the other until one answers, `jsonRpc` and `jsonRpcBatch` do the same for JSON-RPC, and `stream` keeps a live stream open. `readEach` and `jsonRpcBatchEach` ask one provider of every company instead, and tell one that failed from one that has been down for a minute.

- The order is the one in the config. A provider that is slow comes later, one that fails too often is paused, and one that limits us is left alone for a while. One that serves another chain is never asked again, and `rpc_provider_on_other_network` is logged.
- Throw in `parse` when an answer is wrong, such as a block without its receipts. The next provider is asked then.
- Use `isInconclusive` for an answer that may only be old, such as a head below one we have seen. The next provider is asked, and if none knows better, `best` picks one of the answers.
- The pool refuses calls that send a transaction. The sweeper's adapters hand theirs to all providers at once, with `apps/sweeper/src/adapters/broadcast.ts`.

A family that uses gRPC gets its connections from `GrpcChannels` in `libs/chain/src/grpc/channels.ts` and adds its message types.

### The monitor adapter

The interfaces are in `apps/monitor/src/core/adapter.ts`.

| Part | Needed | What it does |
| --- | --- | --- |
| `scanner` | Always | Reads blocks and single transactions, and tells what is final |
| `streamer` | When a provider can push blocks | Delivers new blocks as they are made |
| `isCanonicalReceivingAccount` | When an owner can have several accounts for one token, as on Solana | Tells whether a transfer went to the account that the contract sweeps |

```mermaid
flowchart LR
  scanner -- "tip" --> feed["feed: a job for each new height"]
  feed --> readers["readers: six blocks at a time"]
  scanner -- "readBlock" --> readers
  readers --> processor["processor: finds the deposits we watch"]
  streamer -- "blocks" --> processor
  processor --> check["check: does another provider show it too?"]
  scanner -- "viewTransaction" --> check
  check --> store["store: payments as detected"]
  store --> confirm["confirm: do two providers show it as final?"]
  scanner -- "finalHeight, viewTransaction" --> confirm
```

- Throw when an answer is not complete and certain. The block is tried again six times over about four minutes and then skipped. A payment can be missed that way, but none is confirmed too early.
- `scanner.tip(atLeast)` gives the newest height, and has to ask another node when one is below `atLeast`. With a `hash`, `readBlock` may only return that block. `listHeights` is for chains that skip heights, as Solana does.
- `scanner.finalHeight` is the highest that any node names, and only tells which payments to look up. Whether one is final is decided by the nodes that show it.
- `scanner.viewTransaction` is how a payment is checked before it is stored and again before it is confirmed. Pass `besides` to `readEach` of the pool, which asks one node of each company in turn. Each has to answer for the transaction and for what it calls final itself, so read both from the same node. Take the transfers through the code that reads a block, so that the two can be compared. Call `assertKeepsUp`, because a node that stands still lacks every new transaction. The adapters we have pass it the time of the block that they read for the final height. A chain that needs more than about a minute to make a block final has to pass the time of its newest block instead, or no answer counts and nothing is confirmed.
- A stream can leave blocks out, so its chain needs a scanner too. When the provider filters by address, take the addresses from `session.addresses`, and set `incomplete` on a block that it picked before it knew all of them. The scanner then reads that block in full.
- `feeCollections` of a block is for a contract that keeps its fees, as the one on Sui does. The monitor logs each of them as `monitor_fees_collected`, which raises an alert.
- `listFacts` is for what the registry states and the chain can change, such as the block from which an EVM chain logs transfers of its own coin. The monitor compares the two at the start and once a day, and logs `chain_watch_mismatch` when they differ.

### The sweeper adapter

The interface is `TxAdapter` in `apps/sweeper/src/core/adapter.ts`, and its `capabilities` tell the core how to use it.

- `accountModel` is `nonce` when the transactions of a wallet have to go one after the other, and `expiry` when they are independent and each runs out by itself.
- `workerConcurrency` is how many batches run at once. Keep it at 1 with `nonce`, or two batches can take the same one.
- `maxBatchSize` and `maxBatchWeight` limit what goes into one transaction. The weight is in the unit of `PreparedItem.batchWeight`, on EVM chains gas.
- `supportsReplacement` and `supportsCancel` need `buildReplacement` and `buildCancel`.
- `synchronousFinality` is for chains whose answer to a transaction is already its final outcome, as on Sui.
- `prepareTx(items, state)` builds the transaction and computes its exact `feeCap` before `SpendBudget` reserves funds or anything is signed.
- `batchGroupKey(item)` optionally tells core which due items benefit from sharing a batch (grouped oldest-first within each isolation tier).

`simulate` answers `failed` only for what the payment itself causes, because that counts as a failed attempt. When no provider answers, it throws. A mined transaction that failed for another reason says which one in `revertCategory`, and then it doesn't count either.

### Testing it

`src/unknown-chains.test.ts` shows a family from the payment to the webhook. Add tests for the adapters next to them, against a real node where there is one to run: `test/sui/` starts a local network, `test/solana/` runs the program in a VM, and `test/fork/` uses Anvil.
