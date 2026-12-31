import { createLogger } from '@app/domain';
import { describe, expect, it } from 'vitest';
import { lookupOf, watchedPayment } from '../../../../test/payment-lookup.js';
import type { BlockData } from './adapter.js';
import { BlockProcessor } from './block-processor.js';

const NETWORK = 'solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1';
const DEPOSIT = 'Deposit1111111111111111111111111111111111111';
const STRANGER = 'Stranger111111111111111111111111111111111111';
const ATA = 'Ata11111111111111111111111111111111111111111';
const OTHER_ACCOUNT = 'Other111111111111111111111111111111111111111';
const MINT = 'Mint1111111111111111111111111111111111111111';
const ASSET = `${NETWORK}/token:${MINT}`;

const HEADER = {
  number: 100n,
  hash: 'hash-100',
  parentHash: 'hash-99',
  parentNumber: 99n,
  time: new Date(1_766_200_000_000),
};

describe('BlockProcessor', () => {
  const payment = watchedPayment(NETWORK, DEPOSIT, { asset: ASSET });

  it('matches watched transfers and settlements and ignores unwatched addresses', async () => {
    const processor = new BlockProcessor({
      payments: lookupOf(payment),
      logger: createLogger('test', { sink: () => undefined }),
    });
    const raw: BlockData = {
      header: HEADER,
      transfers: [
        { txHash: 'tx1', source: 'delta:1', to: STRANGER, asset: ASSET, amount: 10n, method: 'delta' },
        { txHash: 'tx2', source: 'delta:2', to: DEPOSIT, from: `${NETWORK}:payer`, asset: ASSET, amount: 500n, method: 'delta' },
      ],
      settlements: [
        {
          txHash: 'tx3',
          source: 'delta:s1',
          address: STRANGER,
          asset: ASSET,
          kind: 'settled',
          payoutAmount: 99n,
          feeAmount: 1n,
        },
        {
          txHash: 'tx4',
          source: 'delta:s2',
          address: DEPOSIT,
          asset: ASSET,
          kind: 'settled',
          payoutAmount: 495n,
          feeAmount: 5n,
          feeTo: 'treasury',
          executor: 'sweeper',
        },
        {
          txHash: 'tx5',
          source: 'deferred:s3',
          address: DEPOSIT,
          asset: ASSET,
          kind: 'deferred',
          payoutAmount: 500n,
          feeAmount: 0n,
        },
      ],
    };

    const matched = await processor.match(raw);

    expect(matched.header).toEqual(HEADER);
    expect(matched.candidates).toEqual([
      {
        txHash: 'tx2',
        source: 'delta:2',
        payment,
        from: `${NETWORK}:payer`,
        asset: ASSET,
        amount: 500n,
        method: 'delta',
      },
    ]);
    expect(matched.sweepFacts).toEqual([
      {
        txHash: 'tx4',
        source: 'delta:s2',
        payment,
        asset: ASSET,
        kind: 'swept',
        merchantAmount: 495n,
        feeAmount: 5n,
        feeTo: 'treasury',
        sweptBy: 'sweeper',
      },
      {
        txHash: 'tx5',
        source: 'deferred:s3',
        payment,
        asset: ASSET,
        kind: 'deferred',
        merchantAmount: 500n,
        feeAmount: 0n,
      },
    ]);
  });

  it('checks the receiving account of watched addresses only, and logs a transfer to any other account', async () => {
    const warnings: object[] = [];
    const checked: string[] = [];
    const logger = createLogger('test', {
      sink: (line) => warnings.push(JSON.parse(line) as object),
    }).child({ network: NETWORK });
    const processor = new BlockProcessor({
      payments: lookupOf(payment),
      logger,
      isCanonicalReceivingAccount(transfer) {
        checked.push(transfer.txHash);
        return transfer.accountRef?.account === ATA;
      },
    });

    const matched = await processor.match({
      header: HEADER,
      transfers: [
        {
          txHash: 'tx-stranger',
          source: `delta:${OTHER_ACCOUNT}`,
          to: STRANGER,
          asset: ASSET,
          amount: 100n,
          method: 'delta',
          accountRef: { account: OTHER_ACCOUNT, assetRef: MINT, qualifier: 'Tokenkeg' },
        },
        {
          txHash: 'tx-non-ata',
          source: `delta:${OTHER_ACCOUNT}`,
          to: DEPOSIT,
          asset: ASSET,
          amount: 200n,
          method: 'delta',
          accountRef: { account: OTHER_ACCOUNT, assetRef: MINT, qualifier: 'Tokenkeg' },
        },
        {
          txHash: 'tx-ata',
          source: `delta:${ATA}`,
          to: DEPOSIT,
          asset: ASSET,
          amount: 300n,
          method: 'delta',
          accountRef: { account: ATA, assetRef: MINT, qualifier: 'Tokenkeg' },
        },
      ],
      settlements: [],
    });

    expect(checked).toEqual(['tx-non-ata', 'tx-ata']);
    expect(matched.candidates).toMatchObject([{ txHash: 'tx-ata', amount: 300n }]);
    expect(warnings).toMatchObject([
      {
        level: 'warn',
        message: 'monitor_other_token_account_paid',
        network: NETWORK,
        deposit: DEPOSIT,
        mint: MINT,
        account: OTHER_ACCOUNT,
        tx_hash: 'tx-non-ata',
      },
    ]);
  });

  it('reports every collection of the fees', async () => {
    const warnings: object[] = [];
    const processor = new BlockProcessor({
      payments: lookupOf(),
      logger: createLogger('test', { sink: (line) => warnings.push(JSON.parse(line) as object) }),
    });
    const asset = 'sui:testnet/slip44:784';

    await processor.match({
      header: HEADER,
      transfers: [],
      settlements: [],
      feeCollections: [{ txHash: 'tx', asset, amount: 7n, collectedBy: STRANGER }],
    });

    expect(warnings).toMatchObject([
      {
        level: 'warn',
        message: 'monitor_fees_collected',
        tx_hash: 'tx',
        asset,
        amount: '7',
        collected_by: STRANGER,
      },
    ]);
  });
});
