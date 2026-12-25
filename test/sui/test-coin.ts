import { Transaction } from '@mysten/sui/transactions';
import type { Asset } from '@zkpay/registry';
import { schemeConstants } from '@zkpay/sdk/sui';
import compiled from './coin/test_coin.json' with { type: 'json' };
import { NETWORK, type SuiNetwork } from './sui-network.js';

export class TestCoin {
  readonly asset: Asset;

  private constructor(
    private readonly network: SuiNetwork,
    readonly type: string,
    /** The coin object with all that exists of it. */
    readonly supply: string,
    private readonly cap: string,
  ) {
    this.asset = {
      id: `${NETWORK}/coin:${encodeURIComponent(type)}`,
      network: NETWORK,
      symbol: 'TEST',
      name: 'Test coin',
      decimals: 6,
      standard: 'sui-coin',
      contract: type,
      sweepThreshold: '1000000',
      minAmount: '1000000',
    };
  }

  static async issueOn(network: SuiNetwork): Promise<TestCoin> {
    const transaction = new Transaction();
    transaction.transferObjects([transaction.publish(compiled)], network.bank.toSuiAddress());
    const { packageId, listChanged } = await network.run(transaction);
    const [supply = ''] = listChanged(/::coin::Coin<.*::TEST_COIN>$/);
    const [cap = ''] = listChanged(/::ComplianceCap</);
    const coin = new TestCoin(network, `${packageId}::test_coin::TEST_COIN`, supply, cap);
    network.listAsset(coin.asset);
    return coin;
  }

  async freeze(address: string): Promise<void> {
    const transaction = new Transaction();
    this.regulate(transaction, 'freeze_address', [transaction.pure.address(address)]);
    await this.network.run(transaction);
  }

  async pause(): Promise<void> {
    const transaction = new Transaction();
    this.regulate(transaction, 'enable_global_pause');
    await this.network.run(transaction);
  }

  private regulate(
    transaction: Transaction,
    name: string,
    values: ReturnType<Transaction['pure']>[] = [],
  ): void {
    transaction.moveCall({
      target: `0x2::coin_regulation::${name}`,
      typeArguments: [this.type],
      arguments: [
        transaction.object(schemeConstants().freezeListObjectId),
        transaction.object(this.cap),
        ...values,
      ],
    });
  }
}
