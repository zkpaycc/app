# `@app/sweeper`

The sweeper forwards what has arrived at deposit addresses. It sends the transaction that calls the zkpay contract and pays the gas for it, and the contract pays the merchant. Anyone may send that transaction, and the sweeper does it so that nobody has to.

`src/core/` decides what to sweep, when, and what to do after a failure. `src/adapters/<family>/` knows how a transaction is built, sent and looked up on one kind of chain. ESLint keeps the two apart, see [docs/generic-chain-adapters.md](../../docs/generic-chain-adapters.md).

## Running it

It is a module of the backend's image: `node dist/main.js sweeper` runs it alone, and the `worker` process runs it together with the relay. Several can run at once, but only the one that holds the lease of a network in Valkey signs there.

| Setting | Default | What it does |
| --- | --- | --- |
| `SIGNER_BACKEND` | `local-dev` | Production accepts only `kms` |
| `LOCAL_EVM_PRIVATE_KEY`, `LOCAL_SOLANA_KEYPAIR_JSON`, `LOCAL_SUI_PRIVATE_KEY` | none | The wallets that pay the gas, with `local-dev` |
| `KMS_EVM_KEY_NAME`, `KMS_SOLANA_KEY_NAME`, `KMS_SUI_KEY_NAME` | none | The same, with `kms` |
| `SWEEPER_DAILY_GAS_FEE_CAPS_JSON` | none | The most that the wallet may spend on gas in a UTC day, by network and in the smallest unit: `{"eip155:84532":"10000000000000000"}` |
| `SWEEPER_POLL_MS` | 300000 | How often it looks for due balances. If a run leaves some, the next one starts at once |
| `SWEEPER_BATCH_SIZE` | 20 | The most deposits in one transaction. The adapter can allow fewer |
| `SWEEPER_BATCH_MAX_ATTEMPTS` | 5 | Attempts of one batch job, the first retry after 10 seconds and each later one after twice as long |
| `SWEEPER_MARGIN` | 1.5 | How many times its gas the fee of a sweep has to be worth. Only counts where there are prices |

The RPC providers are configured as for the other processes, see [libs/chain/src/rpc-config.ts](../../libs/chain/src/rpc-config.ts).

A network without a key is logged as `sweeper_without_key` and keeps the process from reporting ready. A mainnet needs a daily cap and a source of prices, or the process does not start. The root [src/main.ts](../../src/main.ts) passes no source of prices yet, so for now only testnets can be swept.

## From a deposit to a sweep

1. A `tick` job (`sweep-flow.ts`) follows up on transactions that are still open, reads up to 200 due balances from Postgres and adds one job per batch. A balance is due when it has reached the threshold of its asset and its `next_attempt_at` has passed.
2. The batch job (`submitter.ts`) simulates every balance, leaves out what fails or is not worth its gas, and signs as many of the rest as fit in one transaction.
3. It stores the signed transaction and only then sends it. A crash in between loses nothing, because the next run finds the transaction and takes it from there.
4. `reconciler.ts` watches the transaction until it is mined or can no longer be. How much was forwarded is recorded by the monitor, once the block is final.

## When something fails

- What hits every balance of a network, such as an empty wallet, no RPC provider or no database, counts against none of them. The job is tried again.
- A sweep that is mined but fails is tried again after an hour. Once the balance has failed three times in all it is given up, and logged as `sweep_given_up`.
- Two failures on Sui are no fault of the payment and don't count. When a coin of the deposit has changed, the sweep is tried again at once, without the smallest coins, which a stranger can send and take away again at no cost. Every deposit of that batch can keep up to 1% of its money that way, until this is worth a sweep. When it happens twice in a row, the next try comes after as long as the balance has waited. When the chain was too busy, the whole batch is tried again after as long as its newest balance has waited, at least a minute and at most an hour.
- A balance that fails its simulation is looked at again after as long as it has waited so far, at least a minute and at most a day.
- A balance that the signer refuses for its payment ID is given up at once, and logged as `sweep_quarantined`.
- When a batch fails and nobody knows which balance is at fault, its balances go into batches of half the size. None of them counts as failed until it is alone.

## What differs between the chains

| | EVM | Solana | Sui |
| --- | --- | --- | --- |
| Deposits in a transaction | 20, and 10 million gas | 1 | 20, and 480 coins. `SWEEPER_BATCH_SIZE` can raise it to 30, or to 22 with address balances |
| Transactions at a time | 1, because of the nonce | 16 | 16 |
| A transaction that is not mined | Gets a higher fee after 30 to 90 seconds, and is cancelled after 5 minutes | Expires with its blockhash | Expires after the next epoch |

- The Solana wallet always keeps 0.01 SOL, for the rent of token accounts that a sweep opens.
- On Sui the gas comes from the address balance of the wallet. Coins that are sent to the wallet are moved there by one sweep, while the others wait.

## Tests

`pnpm vitest run apps/sweeper` needs Docker for Postgres and Valkey. Whole sweeps on EVM chains are in `pnpm test:fork`, and those on Sui in `pnpm test:sui`.

To add a family, see [docs/extending-chains-and-families.md](../../docs/extending-chains-and-families.md).
