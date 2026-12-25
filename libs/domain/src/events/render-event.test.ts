import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { GOLDEN_ARRIVAL, goldenPayment } from '../../../../test/golden-payment.js';
import { projectTransfer } from '../projection/index.js';
import type { EventData, PaymentEventData } from './event-types.js';
import { MAX_WEBHOOK_BODY_BYTES, WebhookBodyTooLargeError, renderEvent } from './render-event.js';

const VECTORS = new URL('../../../../spec-vectors/webhooks/conformance.json', import.meta.url);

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
  const golden: PaymentEventData = {
    payment: goldenPayment,
    transfer: projectTransfer(GOLDEN_ARRIVAL),
  };

  it('writes the documented example byte for byte', () => {
    const { cases } = JSON.parse(readFileSync(VECTORS, 'utf8')) as {
      readonly cases: readonly { readonly name: string; readonly rawBody: string }[];
    };
    const documented = cases.find(({ name }) => name === 'valid-payment-confirmed');

    expect(render(golden)).toBe(documented?.rawBody);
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

    expect(render(reversed(golden) as PaymentEventData)).toBe(render(golden));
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
