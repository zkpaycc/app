# Solana test programs

The tests load these two programs into a local Solana VM (`test/solana/solana-vm.ts`).

| File | What it is | Where it comes from |
| --- | --- | --- |
| `zkpay.so` | The program that forwards payments | `artifacts/solana-1/` in the `contracts` repo. `apps/monitor/src/adapters/solana/solana-sweeps.test.ts` checks that it is the one `@zkpay/chains/solana` verifies |
| `cpi_proxy.so` | Calls another program with the accounts and data that it was given | `cpi-proxy/` in this folder |

Rebuild the proxy from this folder with:

```sh
docker run --rm --platform linux/amd64 -v "$PWD:/src" -w /src/cpi-proxy \
  solanafoundation/solana-verifiable-build:4.3.0 \
  sh -c 'cargo-build-sbf --arch v3 -- --locked && cp target/deploy/cpi_proxy.so .. && rm -rf target'
```
