# Chain code and business logic

Code that talks to a blockchain sits in `families/` and `adapters/` folders. Everything else decides what the answers mean, and works the same for every chain. It imports no chain SDK, compares no family name and holds no network id. That is why a new chain needs no change to payments, queues or retries.

| Package | Chain code | Interface | Who uses it |
| --- | --- | --- | --- |
| `libs/domain` | `src/families/` | `BackendFamilySpec` | Everything that reads or shows an address or a hash |
| `libs/chain` | `src/families/` | `ChainFamilyDriver` | The wallet sign-in and the destination checks of the API |
| `apps/monitor` | `src/adapters/` | `BlockAdapter` in `src/core/adapter.ts` | `src/core/`, which matches transfers with payments and stores them |
| `apps/sweeper` | `src/adapters/` | `TxAdapter` in `src/core/adapter.ts` | `src/core/`, which picks, batches and retries |
| `libs/signing` | `src/families/` | `SigningFamilyDriver` | `SigningService` |

The relay has no adapter, because it reads no chain. It sends the events that the monitor wrote, which checked every transaction with a second provider first.

How to add a chain or a family is in [extending-chains-and-families.md](extending-chains-and-families.md).

## Where new code goes

- An adapter says what is on the chain, and the core decides what follows from it. `TxAdapter.simulate()` answers `ready`, `skip` or `failed`. How often to try again, what counts as a failure and when to give up is for `src/core/`.
- An adapter reads no database and adds no job. The monitor's adapters do not even know what a payment is: they return the transfers of a block, and `BlockProcessor` finds the ones that went to a deposit address.
- An adapter that has no full answer has to say so, by throwing or with an outcome such as `unclear`. An empty answer reads as "nothing is there".
- Where chains differ, the interface gets a method or a capability. The sweeper asks `capabilities.accountModel` whether transactions have to go one after the other, not whether the chain is an EVM chain.
- Networks, assets and contracts come from `@zkpay/registry`, and the RPC providers from the RPC config. `finalityOf()` in `libs/chain` tells when a block is final. It takes the rule from the registry.

Signing is a package of its own, because only the worker may use a key. `webhook.ts` there imports `viem` for every chain, as webhooks are signed as EIP-712 data. A signing driver is also the one place where chain code holds a rule of ours: it refuses to sign anything but a sweep, and where the family has them, the cancelling of one and the emptying of the wallet to the address in `SIGNER_EVACUATE_TO`.

## What ESLint refuses

The rules are in `eslint.config.mjs`, and `src/lint-rules.test.ts` checks that each one catches a breach. A new boundary needs both.

| Rule | Refuses |
| --- | --- |
| `family-sdk-in-its-adapter` | The SDK of one family, such as `@zkpay/chains/evm`, outside `families/` and `adapters/` |
| `no-hand-rolled-chain-primitives` | Hand-rolled chain ABIs, event decoders, EIP-7702 byte checks, or system program constants instead of importing from `@zkpay/chains` |
| `family-names-in-adapters` | A comparison with a family name, or with a prefix such as `eip155:` or `/erc20:`, outside those folders |
| `networks-from-the-registry` | A network id in production code. The examples of the API reference may have one |
| `api-no-chain-sdks`, `relay-no-chain-sdks` | `viem`, `@solana/kit` and `@mysten/sui` in the API and the relay |
| `monitor-core-no-chain-sdks`, `sweeper-core-no-chain-sdks`, `signing-core-no-chain-sdks` | The same SDKs, and a direct import of an adapter, in the core of each |
| `monitor-adapters-no-business-logic`, `sweeper-adapters-no-business-logic` | The database, BullMQ and the logic of the core in an adapter |
| `keys-only-in-the-worker` | `@app/signing` in the API and the monitor |

`src/unknown-chains.test.ts` checks the same from the outside. It runs the whole backend on two networks that the code has never seen, an EVM chain and one of an invented family, and has a payment forwarded on each.
