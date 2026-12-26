import { keccak_256 } from '@noble/hashes/sha3.js';
import { describe, expect, it } from 'vitest';
import { goldenPayment } from '../../../../test/golden-payment.js';
import type { EventData, PaymentEventData } from './event-types.js';
import { MAX_WEBHOOK_BODY_BYTES, WebhookBodyTooLargeError, renderEvent } from './render-event.js';

const GOLDEN_BODY =
  '{"object":"event","id":"evt_01KDSYWEJRNZNVM0JSY01JJQXD","type":"payment.confirmed","version":2,"created_at":"2025-12-31T10:22:31Z","data":{"payment":{"id":"zkpay1qgqszq3pq522rgdp5xs6rgdp5xs6rgdp5xs6rgdp5xs3gyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3r8e6ds09klfqfz4xrslsnexhkyspzjpntz0u6mkmdcy0f37r948hrd2tmgpfzvpqgp04uyqqxprf2kusquua06c","digest":"3f0600fcc50ceefd8f341971433bba95c028b157c678c103e8af2fc4e8466437","ref":"7W301-Z651K","scheme":"eip155/1","network":"eip155:8453","anchor":"eip155:8453:0xA1A1a1a1A1A1A1A1A1a1a1a1a1a1A1A1a1A1a1a1","destination":"eip155:8453:0x1111111111111111111111111111111111111111","deposit_address":"0x3333333333333333333333333333333333333333","asset":"eip155:8453/erc20:0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913","amount":"100000000","quote_expiry":"2026-01-01T00:00:00Z","kind":"single","livemode":true,"status":"paid","amount_status":"paid","settlement_status":"none","destination_retired_at":null,"tolerance_bps":100,"received":{"confirmed":"100000000","pending":"0"},"transfers":[{"network":"eip155:8453","tx_hash":"0x5e1d3a76fbf824220eafc8c79ad578ad2b67d01b0c2425e2ac88d8e1ab5e6e2c","source":"log:12","asset":"eip155:8453/erc20:0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913","amount":"100000000","from":"eip155:8453:0x2222222222222222222222222222222222222222","status":"confirmed","block_number":"40211455","block_time":"2025-12-31T10:22:07Z","match":"expected"}],"settlements":[],"exceptions":[],"metadata":{"cart":"4411"},"redirect_url":"https://shop.example/thanks/4411","created_at":"2025-12-31T10:00:00Z","sequence":3},"transfer":{"network":"eip155:8453","tx_hash":"0x5e1d3a76fbf824220eafc8c79ad578ad2b67d01b0c2425e2ac88d8e1ab5e6e2c","source":"log:12","asset":"eip155:8453/erc20:0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913","amount":"100000000","from":"eip155:8453:0x2222222222222222222222222222222222222222","status":"confirmed","block_number":"40211455","block_time":"2025-12-31T10:22:07Z","match":"expected"}}}';
const GOLDEN_BODY_KECCAK256 =
  '0xd8e041a018d84df241c382f83d958b02cadc5695c824b65f4af37ec22a23a08c';

describe('renderEvent', () => {
  const render = (data: EventData, type = 'payment.confirmed'): string =>
    new TextDecoder().decode(
      renderEvent({
        id: 'evt_01KDSYWEJRNZNVM0JSY01JJQXD',
        type,
        createdAt: new Date('2025-12-31T10:22:31.123Z'),
        data,
      }),
    );
  const [transfer] = goldenPayment.transfers;
  const golden: PaymentEventData = {
    payment: goldenPayment,
    ...(transfer === undefined ? {} : { transfer }),
  };

  it('writes the documented example byte for byte', () => {
    const body = render(golden);

    expect(body).toBe(GOLDEN_BODY);
    expect(`0x${Buffer.from(keccak_256(Buffer.from(body))).toString('hex')}`).toBe(
      GOLDEN_BODY_KECCAK256,
    );
  });

  it('writes the same bytes when the keys come back in another order', () => {
    const reversed = (value: unknown): unknown => {
      if (Array.isArray(value)) return value.map(reversed);
      if (value === null || typeof value !== 'object') return value;
      return Object.fromEntries(
        Object.entries(value)
          .reverse()
          .map(([key, member]) => [key, reversed(member)]),
      );
    };

    expect(render(reversed(golden) as PaymentEventData)).toBe(GOLDEN_BODY);
  });

  it('sorts metadata by the bytes of its keys, also when they look like numbers', () => {
    const metadata = { '2': 'y', b: 'z', '10': 'x', a: 'w' };

    expect(render({ payment: { ...goldenPayment, metadata } })).toContain(
      '"metadata":{"10":"x","2":"y","a":"w","b":"z"}',
    );
  });

  it('writes the settlement that caused the event', () => {
    const settlement = {
      network: 'eip155:8453',
      tx_hash: '0x01',
      asset: 'usdc',
      merchant_amount: '995',
      fee_amount: '5',
      kind: 'swept',
      swept_by: null,
      block_time: '2025-12-31T10:23:00Z',
    };

    expect(render({ payment: goldenPayment, settlement })).toMatch(
      /"settlement":\{"network":"eip155:8453","tx_hash":"0x01","asset":"usdc","merchant_amount":"995","fee_amount":"5","kind":"swept","swept_by":null,"block_time":"2025-12-31T10:23:00Z"\}\}\}$/,
    );
  });

  it.each<[string, EventData, string]>([
    [
      'destination.changed',
      {
        change: {
          applied_at: '2025-12-31T10:00:00Z',
          signed_by: 'owner',
          new: 'to',
          old: null,
          family: 'eip155',
          action: 'add',
          id: 'c1',
        },
        merchant_id: 'm1',
      },
      '{"merchant_id":"m1","change":{"id":"c1","action":"add","family":"eip155","old":null,"new":"to","signed_by":"owner","applied_at":"2025-12-31T10:00:00Z"}}',
    ],
    ['webhook.ping', { endpoint_id: 'e1', merchant_id: 'm1' }, '{"merchant_id":"m1","endpoint_id":"e1"}'],
  ])('writes a %s event', (type, data, expected) => {
    expect(render(data, type)).toContain(`"type":"${type}","version":2`);
    expect(render(data, type)).toContain(`"data":${expected}}`);
  });

  it('refuses a body that is too large to send', () => {
    const metadata = { note: 'a'.repeat(MAX_WEBHOOK_BODY_BYTES) };

    expect(() => render({ payment: { ...goldenPayment, metadata } })).toThrow(
      WebhookBodyTooLargeError,
    );
  });
});
