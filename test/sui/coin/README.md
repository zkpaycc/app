# Test coin

`test_coin.json` is `sources/test_coin.move`, built with the Sui CLI `mainnet-v1.86.1`. Rebuild it from this folder with:

```sh
sui move build --dump-bytecode-as-base64 | jq '{modules, dependencies}' > test_coin.json
```
