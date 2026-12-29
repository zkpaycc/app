import type { GetTransactionResult, TransactionReader } from '@app/chain';
import type { PaymentEventData } from '@app/domain';
import { describe, expect, it, vi } from 'vitest';
import type { SentEvent } from './delivery-store.js';
import { EventVerifier } from './event-verifier.js';

const ETH = 'eip155:1';
const ANCHOR = `0x${'aa'.repeat(20)}`;
const NATIVE_ETH = `${ETH}/slip44:60`;
const USDC = `${ETH}/erc20:0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48`;
const DEPOSIT = '0x3333333333333333333333333333333333333333';
const DEST = '0x1111111111111111111111111111111111111111';
const TX_HASH = `0x${'ab'.repeat(32)}`;

function paymentEvent(
  type: string,
  extra: Pick<PaymentEventData, 'transfer' | 'settlement'>,
  paymentOverrides: Partial<PaymentEventData['payment']> = {},
): SentEvent {
  return {
    id: 'evt_01KDSYWEJRNZNVM0JSY01JJQXD',
    type,
    createdAt: new Date('2026-01-01T00:00:00Z'),
    data: {
      payment: {
        id: 'zkpay1test',
        digest: 'aa'.repeat(32),
        ref: 'AAAAA-BBBBB',
        scheme: 'eip155/1',
        network: ETH,
        anchor: `${ETH}:${ANCHOR}`,
        destination: `${ETH}:${DEST}`,
        deposit_address: DEPOSIT,
        asset: USDC,
        amount: '100000000',
        quote_expiry: null,
        kind: 'single',
        livemode: true,
        status: 'paid',
        amount_status: 'paid',
        settlement_status: 'none',
        destination_retired_at: null,
        tolerance_bps: 0,
        received: { confirmed: '100000000', pending: '0' },
        transfers: [],
        settlements: [],
        exceptions: [],
        metadata: {},
        redirect_url: null,
        created_at: '2026-01-01T00:00:00Z',
        sequence: 1,
        ...paymentOverrides,
      },
      ...extra,
    },
  };
}

function transferEvent(status: 'detected' | 'confirmed' = 'confirmed', amount = '100000000'): SentEvent {
  return paymentEvent(status === 'detected' ? 'payment.seen' : 'payment.confirmed', {
    transfer: {
      network: ETH,
      tx_hash: TX_HASH,
      source: 'log:0',
      asset: USDC,
      amount,
      from: `${ETH}:0x2222222222222222222222222222222222222222`,
      status,
      block_number: '100',
      block_time: '2026-01-01T00:00:00Z',
      match: 'expected',
    },
  });
}

function settlementEvent(kind: 'swept' | 'deferred' = 'swept'): SentEvent {
  return paymentEvent(kind === 'swept' ? 'payment.forwarded' : 'payment.deferred', {
    settlement: {
      network: ETH,
      tx_hash: TX_HASH,
      asset: USDC,
      merchant_amount: '99500000',
      fee_amount: '500000',
      kind,
      swept_by: `${ETH}:0x4444444444444444444444444444444444444444`,
      block_time: '2026-01-01T00:00:00Z',
    },
  });
}

describe('EventVerifier', () => {
  function makeVerifier(result: GetTransactionResult) {
    const getTransaction = vi.fn<TransactionReader['getTransaction']>().mockResolvedValue(result);
    return { verifier: new EventVerifier({ transactionReader: { getTransaction } }), getTransaction };
  }

  it('skips RPC lookup for non-payment events (webhook.ping, destination.changed)', async () => {
    const { verifier, getTransaction } = makeVerifier({ status: 'unavailable', reason: 'down' });
    const ping: SentEvent = {
      id: 'evt_01KDSYWEJRNZNVM0JSY01JJQXD',
      type: 'webhook.ping',
      createdAt: new Date(),
      data: { merchant_id: 'm1', endpoint_id: 'e1' },
    };

    expect(await verifier.verify(ping)).toEqual({ status: 'verified' });
    expect(getTransaction).not.toHaveBeenCalled();
  });

  it('verifies a confirmed transfer and caches finalized transactions across fan-out', async () => {
    const { verifier, getTransaction } = makeVerifier({
      status: 'found',
      transaction: {
        network: ETH,
        txHash: TX_HASH,
        status: 'succeeded',
        finalized: true,
        blockNumber: 100n,
        transfers: [{ asset: USDC, to: DEPOSIT, from: null, amount: 100_000_000n, source: 'log:0' }],
      },
    });

    expect(await verifier.verify(transferEvent('confirmed'))).toEqual({ status: 'verified' });
    expect(await verifier.verify(transferEvent('confirmed'))).toEqual({ status: 'verified' });
    expect(getTransaction).toHaveBeenCalledTimes(1);
  });

  it('always re-queries unfinalized payment.seen events (never caches)', async () => {
    const { verifier, getTransaction } = makeVerifier({
      status: 'found',
      transaction: {
        network: ETH,
        txHash: TX_HASH,
        status: 'succeeded',
        finalized: false,
        blockNumber: 100n,
        transfers: [{ asset: USDC, to: DEPOSIT, from: null, amount: 100_000_000n, source: 'log:0' }],
      },
    });

    expect(await verifier.verify(transferEvent('detected'))).toEqual({ status: 'verified' });
    expect(await verifier.verify(transferEvent('detected'))).toEqual({ status: 'verified' });
    expect(getTransaction).toHaveBeenCalledTimes(2);
  });

  it('marks reorged/missing tx invalid when RPC head >= event blockNumber', async () => {
    const { verifier } = makeVerifier({ status: 'not_found', headBlock: 105n });

    expect(await verifier.verify(transferEvent('detected'))).toEqual({
      status: 'invalid',
      reason: 'tx_not_found',
    });
  });

  it('marks missing tx unavailable (rpc_behind) when RPC head < event blockNumber', async () => {
    const { verifier } = makeVerifier({ status: 'not_found', headBlock: 99n });

    expect(await verifier.verify(transferEvent('detected'))).toEqual({
      status: 'unavailable',
      reason: 'rpc_behind',
    });
  });

  it('rejects reverted transactions and mismatched transfer amounts', async () => {
    const reverted = makeVerifier({
      status: 'found',
      transaction: {
        network: ETH,
        txHash: TX_HASH,
        status: 'failed',
        finalized: true,
        blockNumber: 100n,
        transfers: [],
      },
    });
    expect(await reverted.verifier.verify(transferEvent('confirmed'))).toEqual({
      status: 'invalid',
      reason: 'tx_failed',
    });

    const wrongAmount = makeVerifier({
      status: 'found',
      transaction: {
        network: ETH,
        txHash: TX_HASH,
        status: 'succeeded',
        finalized: true,
        blockNumber: 100n,
        transfers: [{ asset: USDC, to: DEPOSIT, from: null, amount: 50_000_000n, source: 'log:0' }],
      },
    });
    expect(await wrongAmount.verifier.verify(transferEvent('confirmed', '100000000'))).toEqual({
      status: 'invalid',
      reason: 'transfer_mismatch',
    });
  });

  it('treats unfinalized confirmed events as unavailable until RPC finalizes', async () => {
    const { verifier } = makeVerifier({
      status: 'found',
      transaction: {
        network: ETH,
        txHash: TX_HASH,
        status: 'succeeded',
        finalized: false,
        blockNumber: 100n,
        transfers: [{ asset: USDC, to: DEPOSIT, from: null, amount: 100_000_000n, source: 'log:0' }],
      },
    });

    expect(await verifier.verify(transferEvent('confirmed'))).toEqual({
      status: 'unavailable',
      reason: 'not_yet_finalized',
    });
  });

  it('verifies forwarded settlements and rejects mismatched merchant payouts', async () => {
    const ok = makeVerifier({
      status: 'found',
      transaction: {
        network: ETH,
        txHash: TX_HASH,
        status: 'succeeded',
        finalized: true,
        blockNumber: 105n,
        transfers: [{ asset: USDC, to: DEST, from: DEPOSIT, amount: 99_500_000n, source: 'log:0' }],
      },
    });
    expect(await ok.verifier.verify(settlementEvent('swept'))).toEqual({ status: 'verified' });

    const short = makeVerifier({
      status: 'found',
      transaction: {
        network: ETH,
        txHash: TX_HASH,
        status: 'succeeded',
        finalized: true,
        blockNumber: 105n,
        transfers: [{ asset: USDC, to: DEST, from: DEPOSIT, amount: 1_000n, source: 'log:0' }],
      },
    });
    expect(await short.verifier.verify(settlementEvent('swept'))).toEqual({
      status: 'invalid',
      reason: 'settlement_mismatch',
    });
  });

  it('rejects fabricated balance-delta events pointing to 0-transfer transactions', async () => {
    const emptyTx = makeVerifier({
      status: 'found',
      transaction: {
        network: ETH,
        txHash: TX_HASH,
        status: 'succeeded',
        finalized: true,
        blockNumber: 100n,
        transfers: [],
      },
    });
    const balanceEvent = paymentEvent('payment.confirmed', {
      transfer: {
        network: ETH,
        tx_hash: TX_HASH,
        source: 'delta:account',
        asset: USDC,
        amount: '100000000',
        from: null,
        status: 'confirmed',
        block_number: '100',
        block_time: '2026-01-01T00:00:00Z',
        match: 'expected',
      },
    });
    expect(await emptyTx.verifier.verify(balanceEvent)).toEqual({
      status: 'invalid',
      reason: 'transfer_mismatch',
    });
  });

  it('defers a freshly-settled tx missing from a lagging RPC node instead of discarding it', async () => {
    const missing = makeVerifier({ status: 'not_found', headBlock: 105n });
    const freshSettlement = paymentEvent('payment.forwarded', {
      settlement: {
        network: ETH,
        tx_hash: TX_HASH,
        asset: USDC,
        merchant_amount: '99500000',
        fee_amount: '500000',
        kind: 'swept',
        swept_by: `${ETH}:0x4444444444444444444444444444444444444444`,
        block_time: new Date().toISOString(),
      },
    });
    expect(await missing.verifier.verify(freshSettlement)).toEqual({
      status: 'unavailable',
      reason: 'rpc_behind',
    });
  });

  describe('atomic direct-settle verification', () => {
    it('verifies pending direct-settle payment.seen before settlements are populated', async () => {
      const { verifier } = makeVerifier({
        status: 'found',
        transaction: {
          network: ETH,
          txHash: TX_HASH,
          status: 'succeeded',
          finalized: false,
          blockNumber: 100n,
          transfers: [{ asset: USDC, to: DEST, from: null, amount: 99_500_000n, source: 'balance' }],
        },
      });
      const seen = paymentEvent(
        'payment.seen',
        {
          transfer: {
            network: ETH,
            tx_hash: TX_HASH,
            source: 'delta:account',
            asset: USDC,
            amount: '100000000',
            from: null,
            status: 'detected',
            block_number: '100',
            block_time: '2026-01-01T00:00:00Z',
            match: 'expected',
          },
        },
        { settlement_status: 'pending', settlements: [] },
      );

      expect(await verifier.verify(seen)).toEqual({ status: 'verified' });
    });

    it('rejects 10x corrupted amounts on direct-settle payment.seen and payment.confirmed', async () => {
      const { verifier } = makeVerifier({
        status: 'found',
        transaction: {
          network: ETH,
          txHash: TX_HASH,
          status: 'succeeded',
          finalized: true,
          blockNumber: 100n,
          transfers: [{ asset: USDC, to: DEST, from: null, amount: 99_500_000n, source: 'balance' }],
        },
      });
      const corruptedSeen = paymentEvent(
        'payment.seen',
        {
          transfer: {
            network: ETH,
            tx_hash: TX_HASH,
            source: 'delta:account',
            asset: USDC,
            amount: '1000000000',
            from: null,
            status: 'detected',
            block_number: '100',
            block_time: '2026-01-01T00:00:00Z',
            match: 'expected',
          },
        },
        { settlement_status: 'pending', settlements: [] },
      );
      const corruptedConfirmed = paymentEvent(
        'payment.confirmed',
        {
          transfer: {
            network: ETH,
            tx_hash: TX_HASH,
            source: 'delta:account',
            asset: USDC,
            amount: '1000000000',
            from: null,
            status: 'confirmed',
            block_number: '100',
            block_time: '2026-01-01T00:00:00Z',
            match: 'expected',
          },
        },
        {
          settlement_status: 'forwarded',
          settlements: [
            {
              network: ETH,
              tx_hash: TX_HASH,
              asset: USDC,
              merchant_amount: '99500000',
              fee_amount: '500000',
              kind: 'swept',
              swept_by: DEST,
              block_time: '2026-01-01T00:00:00Z',
            },
          ],
        },
      );

      expect(await verifier.verify(corruptedSeen)).toEqual({
        status: 'invalid',
        reason: 'transfer_mismatch',
      });
      expect(await verifier.verify(corruptedConfirmed)).toEqual({
        status: 'invalid',
        reason: 'transfer_mismatch',
      });
    });

    it('rejects plain transfer payment.seen crediting destination instead of deposit_address', async () => {
      const { verifier } = makeVerifier({
        status: 'found',
        transaction: {
          network: ETH,
          txHash: TX_HASH,
          status: 'succeeded',
          finalized: false,
          blockNumber: 100n,
          transfers: [{ asset: USDC, to: DEST, from: null, amount: 99_500_000n, source: 'balance' }],
        },
      });
      const plainSeen = paymentEvent(
        'payment.seen',
        {
          transfer: {
            network: ETH,
            tx_hash: TX_HASH,
            source: 'delta:account',
            asset: USDC,
            amount: '100000000',
            from: null,
            status: 'detected',
            block_number: '100',
            block_time: '2026-01-01T00:00:00Z',
            match: 'expected',
          },
        },
        { settlement_status: 'none', settlements: [] },
      );

      expect(await verifier.verify(plainSeen)).toEqual({
        status: 'invalid',
        reason: 'transfer_mismatch',
      });
    });

    it('verifies contract-routed native direct-settle via anchor tx value and rejects mismatches', async () => {
      const anchorTx = makeVerifier({
        status: 'found',
        transaction: {
          network: ETH,
          txHash: TX_HASH,
          status: 'succeeded',
          finalized: true,
          blockNumber: 100n,
          transfers: [
            { asset: NATIVE_ETH, to: ANCHOR, from: DEST, amount: 100_000_000n, source: 'tx' },
          ],
        },
      });
      const settlement = {
        network: ETH,
        tx_hash: TX_HASH,
        asset: NATIVE_ETH,
        merchant_amount: '99500000',
        fee_amount: '500000',
        kind: 'swept',
        swept_by: `${ETH}:${DEST}`,
        block_time: '2026-01-01T00:00:00Z',
      };
      const seen = paymentEvent(
        'payment.seen',
        {
          transfer: {
            network: ETH,
            tx_hash: TX_HASH,
            source: 'log:0',
            asset: NATIVE_ETH,
            amount: '100000000',
            from: `${ETH}:${DEST}`,
            status: 'detected',
            block_number: '100',
            block_time: '2026-01-01T00:00:00Z',
            match: 'expected',
          },
        },
        { asset: NATIVE_ETH, settlement_status: 'pending', settlements: [] },
      );
      const confirmed = paymentEvent(
        'payment.confirmed',
        {
          transfer: {
            network: ETH,
            tx_hash: TX_HASH,
            source: 'log:0',
            asset: NATIVE_ETH,
            amount: '100000000',
            from: `${ETH}:${DEST}`,
            status: 'confirmed',
            block_number: '100',
            block_time: '2026-01-01T00:00:00Z',
            match: 'expected',
          },
        },
        { asset: NATIVE_ETH, settlement_status: 'forwarded', settlements: [settlement] },
      );
      const forwarded = paymentEvent('payment.forwarded', { settlement }, { asset: NATIVE_ETH });

      expect(await anchorTx.verifier.verify(seen)).toEqual({ status: 'verified' });
      expect(await anchorTx.verifier.verify(confirmed)).toEqual({ status: 'verified' });
      expect(await anchorTx.verifier.verify(forwarded)).toEqual({ status: 'verified' });

      const droppedConfirmed = paymentEvent(
        'payment.dropped',
        {
          transfer: {
            network: ETH,
            tx_hash: TX_HASH,
            source: 'log:0',
            asset: NATIVE_ETH,
            amount: '100000000',
            from: `${ETH}:${DEST}`,
            status: 'dropped',
            block_number: '100',
            block_time: '2026-01-01T00:00:00Z',
            match: 'expected',
          },
        },
        { asset: NATIVE_ETH },
      );
      expect(await anchorTx.verifier.verify(droppedConfirmed)).toEqual({
        status: 'invalid',
        reason: 'tx_confirmed_on_chain',
      });
      const notFoundVerifier = makeVerifier({ status: 'not_found', headBlock: 120n }).verifier;
      expect(await notFoundVerifier.verify(droppedConfirmed)).toEqual({ status: 'verified' });

      const corruptedConfirmed = paymentEvent(
        'payment.confirmed',
        {
          transfer: {
            network: ETH,
            tx_hash: TX_HASH,
            source: 'log:0',
            asset: NATIVE_ETH,
            amount: '1000000000',
            from: `${ETH}:${DEST}`,
            status: 'confirmed',
            block_number: '100',
            block_time: '2026-01-01T00:00:00Z',
            match: 'expected',
          },
        },
        { asset: NATIVE_ETH, settlement_status: 'forwarded', settlements: [settlement] },
      );
      const corruptedForwarded = paymentEvent(
        'payment.forwarded',
        { settlement: { ...settlement, merchant_amount: '995000000', fee_amount: '5000000' } },
        { asset: NATIVE_ETH },
      );
      expect(await anchorTx.verifier.verify(corruptedConfirmed)).toEqual({
        status: 'invalid',
        reason: 'transfer_mismatch',
      });
      expect(await anchorTx.verifier.verify(corruptedForwarded)).toEqual({
        status: 'invalid',
        reason: 'settlement_mismatch',
      });

      const nonAnchorTx = makeVerifier({
        status: 'found',
        transaction: {
          network: ETH,
          txHash: TX_HASH,
          status: 'succeeded',
          finalized: true,
          blockNumber: 100n,
          transfers: [
            { asset: NATIVE_ETH, to: DEPOSIT, from: DEST, amount: 100_000_000n, source: 'tx' },
          ],
        },
      });
      expect(await nonAnchorTx.verifier.verify(forwarded)).toEqual({
        status: 'invalid',
        reason: 'settlement_mismatch',
      });
    });
  });
});
