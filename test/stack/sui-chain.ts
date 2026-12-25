import { randomBytes } from 'node:crypto';
import { Secp256k1Keypair } from '@mysten/sui/keypairs/secp256k1';
import type { Snapshot } from '@zkpay/registry';
import {
  SUI_NATIVE_COIN_TYPE,
  chainIdentifierToNetworkRef,
  formatSuiAddress,
} from '@zkpay/sdk/sui';
import { toHex } from 'viem';
import { NETWORK, SuiNetwork } from '../sui/sui-network.js';
import { TestCoin } from '../sui/test-coin.js';
import { inBatches } from './in-batches.js';
import type { Coin, LocalChain, Transfer } from './local-chain.js';

const SUI = 1_000_000_000n;

export class SuiChain implements LocalChain {
  readonly network = NETWORK;
  readonly family = 'sui';
  readonly nativeSymbol = 'SUI';
  readonly nativePrice = 2n * SUI;
  readonly node: { readonly url: string; readonly transport: 'grpc' };
  /** Transactions that spend the same coins have to wait for each other. */
  readonly pay = inBatches<Transfer>((transfers) =>
    this.sui.pay(
      ...transfers.map(({ to, coin, amount }) => ({
        to,
        coins: [amount],
        coin: coin === 'native' ? undefined : this.usdc,
      })),
    ),
  );

  private constructor(
    private readonly chainIdentifier: string,
    private readonly sui: SuiNetwork,
    private readonly usdc: TestCoin,
    readonly operatorKey: { readonly LOCAL_SUI_PRIVATE_KEY: string },
  ) {
    this.node = { url: sui.url, transport: 'grpc' };
  }

  static async start(resources: AsyncDisposableStack): Promise<SuiChain> {
    const sui = await SuiNetwork.start(resources);
    const usdc = await TestCoin.issueOn(sui);
    const secret = randomBytes(32);
    await sui.pay({
      to: Secp256k1Keypair.fromSecretKey(secret).toSuiAddress(),
      coins: [1_000n * SUI],
    });
    const { chainIdentifier } = await sui.client.core.getChainIdentifier();
    return new SuiChain(chainIdentifier, sui, usdc, { LOCAL_SUI_PRIVATE_KEY: toHex(secret) });
  }

  describeIn(registry: Snapshot): Snapshot {
    const networkRef = toHex(chainIdentifierToNetworkRef(this.chainIdentifier));
    return {
      ...registry,
      networks: registry.networks.map((network) =>
        network.caip2 === NETWORK ? { ...network, networkRef } : network,
      ),
      schemeDeployments: registry.schemeDeployments.map((deployment) =>
        deployment.caip2 === NETWORK ? this.sui.deployment : deployment,
      ),
      assets: registry.assets.map((asset) =>
        asset.network === NETWORK && asset.symbol === 'USDC'
          ? { ...this.usdc.asset, symbol: 'USDC' }
          : asset,
      ),
    };
  }

  createWallet(): Promise<string> {
    return Promise.resolve(formatSuiAddress(randomBytes(32)));
  }

  async balanceOf(holder: string, coin: Coin): Promise<bigint> {
    const type = coin === 'native' ? SUI_NATIVE_COIN_TYPE : this.usdc.type;
    const { inCoins, inBalance } = await this.sui.readBalance(holder, type);
    return inCoins + inBalance;
  }

  readFeesSinceStart(coin: Coin): Promise<bigint> {
    return this.balanceOf(this.sui.deployment.treasury, coin);
  }
}
