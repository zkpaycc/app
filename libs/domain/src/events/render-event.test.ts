import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { GOLDEN_ARRIVAL, goldenPayment } from '../../../../test/golden-payment.js';
import { projectTransfer, type PayerSettlementProjection } from '../projection/index.js';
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
  const settlement: PayerSettlementProjection = {
    network: 'eip155:8453',
    tx_hash: '0x01',
    asset: 'usdc',
    merchant_amount: '995',
    fee_amount: '5',
    kind: 'swept',
    swept_by: null,
    block_time: '2025-12-31T10:23:00Z',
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
    expect(render({ payment: goldenPayment, settlement })).toMatch(
      /"settlement":\{"network":"eip155:8453","tx_hash":"0x01","asset":"usdc","merchant_amount":"995","fee_amount":"5","kind":"swept","swept_by":null,"block_time":"2025-12-31T10:23:00Z"\}\}\}$/,
    );
  });

  it.each<[string[], PaymentEventData]>([
    [['payment'], { payment: goldenPayment }],
    [['payment', 'transfer'], golden],
    [['payment', 'settlement'], { payment: goldenPayment, settlement }],
  ])('writes the fields %j, and none for what the event does not have', (fields, event) => {
    const { data } = JSON.parse(render(event)) as { readonly data: object };

    expect(Object.keys(data)).toEqual(fields);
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
          livemode: true,
          network: 'eip155:8453',
          family: 'eip155',
          action: 'add',
          id: 'c1',
        },
        merchant_id: 'm1',
      },
      '{"merchant_id":"m1","change":{"id":"c1","action":"add","family":"eip155","network":"eip155:8453","livemode":true,"old":null,"new":"to","signed_by":"owner","applied_at":"2025-12-31T10:00:00Z"}}',
    ],
    ['webhook.ping', { endpoint_id: 'e1', merchant_id: 'm1' }, '{"merchant_id":"m1","endpoint_id":"e1"}'],
  ])('writes a %s event', (type, data, expected) => {
    expect(render(data, type)).toContain(`"type":"${type}","version":2`);
    expect(render(data, type)).toContain(`"data":${expected}}`);
  });

  it('writes a body of 65,536 bytes, and refuses a larger one', () => {
    const renderNote = (length: number): string =>
      render({ payment: { ...goldenPayment, metadata: { note: 'a'.repeat(length) } } });
    const free = MAX_WEBHOOK_BODY_BYTES - Buffer.byteLength(renderNote(0));

    expect(Buffer.byteLength(renderNote(free))).toBe(65_536);
    expect(() => renderNote(free + 1)).toThrow(WebhookBodyTooLargeError);
  });
});
