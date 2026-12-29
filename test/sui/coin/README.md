# Test coin

A Sui coin with 6 decimals whose issuer can freeze addresses and pause all transfers. The tests publish it on a local Sui network (`test/sui/test-coin.ts`).

`test_coin.json` is `sources/test_coin.move`, built with the Sui CLI `mainnet-v1.86.1`. After a change to the source, rebuild it from this folder with:

```sh
sui move build --dump-bytecode-as-base64 | jq '{modules, dependencies}' > test_coin.json
```
