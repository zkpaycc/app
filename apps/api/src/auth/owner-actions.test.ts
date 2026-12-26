import type { SignedAction } from '@app/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  DASHBOARD_ORIGIN,
  WALLET,
  bodyOf,
  inHeaders,
  refusalOf,
  startApi,
  type Body,
  type TestApi,
  type TestMerchant,
} from '../../../../test/api.js';

const NEW_WALLET = '0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed';
const KEY = { name: 'Shop server', scopes: ['payments:write', 'payments:read'], test_mode: true };

describe('owner actions', () => {
  let api: TestApi;
  let merchant: TestMerchant;
  let endpointId: string;

  beforeAll(async () => {
    api = await startApi();
    merchant = await api.openMerchant([WALLET]);
    const endpoint = { url: 'http://127.0.0.1:9/hook' };
    const created = await merchant.owner.post('/v2/webhook-endpoints', {
      ...endpoint,
      ...(await merchant.owner.sign('webhook_endpoint.create', endpoint)),
    });
    endpointId = (created.body as { id: string }).id;
  });

  afterAll(async () => {
    await api.close();
  });

  describe('the text to sign', () => {
    let staffWallet: { id: string; address: string };

    const readText = async (action: string, params: Body): Promise<string[]> => {
      const { nonce, text } = await bodyOf<{ nonce: string; text: string }>(
        merchant.owner.post('/v2/auth/actions', { action, params }),
        200,
      );
      return text
        .replace(`Nonce: ${nonce}`, 'Nonce: <nonce>')
        .replace(/Issued At: \d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ/, 'Issued At: <time>')
        .split('\n');
    };

    beforeAll(async () => {
      await api.addStaff(merchant);
      const { data: team } = await bodyOf<{ data: { id: string; address: string; role: string }[] }>(
        merchant.owner.get('/v2/merchants/me/wallets'),
        200,
      );
      staffWallet = team.find(({ role }) => role === 'staff') ?? { id: '', address: '' };
    });

    it.each<[action: string, params: () => Body, title: string, lines: () => string[]]>([
      [
        'wallet.link',
        () => ({ family: 'eip155', address: NEW_WALLET.toLowerCase() }),
        'invite a wallet',
        () => [`Wallet: ${NEW_WALLET} (eip155)`, 'Role: staff'],
      ],
      [
        'wallet.remove',
        () => ({ wallet_id: staffWallet.id }),
        'remove a wallet',
        () => [
          `Wallet: ${staffWallet.address} (eip155)`,
          'Role: staff',
          `Wallet id: ${staffWallet.id}`,
        ],
      ],
      [
        'api_key.create',
        () => KEY,
        'create an API key',
        () => ['Key name: Shop server', 'Scopes: payments:read, payments:write', 'Mode: test'],
      ],
      [
        'webhook_endpoint.create',
        () => ({ url: 'https://shop.example/hook' }),
        'add a webhook endpoint',
        () => ['URL: https://shop.example/hook', 'Event types: all', 'Envelope version: current'],
      ],
      [
        'webhook_endpoint.update',
        () => ({ endpoint_id: endpointId, types: ['payment.seen', 'payment.confirmed'] }),
        'change a webhook endpoint',
        () => [`Endpoint id: ${endpointId}`, 'New event types: payment.seen, payment.confirmed'],
      ],
      [
        'webhook_endpoint.delete',
        () => ({ endpoint_id: endpointId }),
        'delete a webhook endpoint',
        () => [`Endpoint id: ${endpointId}`, 'URL: http://127.0.0.1:9/hook'],
      ],
      [
        'destination.set',
        () => ({ family: 'eip155', destination: NEW_WALLET }),
        'add a destination',
        () => [
          'Network family: eip155',
          `New destination: ${NEW_WALLET}`,
          'Applies to: new ids only; issued ids keep paying their own destination',
        ],
      ],
      [
        'destination.set',
        () => ({ family: 'eip155', destination: NEW_WALLET, replaces: WALLET }),
        'change your destination',
        () => [
          'Network family: eip155',
          `New destination: ${NEW_WALLET}`,
          `Replaces: ${WALLET}`,
          'Applies to: new ids only; issued ids keep paying their own destination',
        ],
      ],
      [
        'destination.retire',
        () => ({ destination_id: merchant.destinationIds[0] }),
        'retire a destination',
        () => ['Network family: eip155', `Destination: ${WALLET}`],
      ],
      [
        'onboarding.setup',
        () => ({
          destinations: [{ family: 'eip155', destination: NEW_WALLET }],
          create_starter_keys: true,
        }),
        'add your destinations',
        () => [
          `Destination (eip155): ${NEW_WALLET}`,
          'Starter API keys: test + live (payments:read, payments:write)',
        ],
      ],
    ])('of %s names what changes', async (action, params, title, lines) => {
      expect(await readText(action, params())).toEqual([
        `zkpay: ${title}`,
        '',
        `Merchant: Acme Ltd (${merchant.id})`,
        `Origin: ${DASHBOARD_ORIGIN}`,
        ...lines(),
        'Nonce: <nonce>',
        'Issued At: <time>',
      ]);
    });

    it('is refused when a value would add a line of its own', async () => {
      const name = 'Shop\nMode: test';

      const refusal = await refusalOf(
        merchant.owner.post('/v2/auth/actions', {
          action: 'api_key.create',
          params: { ...KEY, name },
        }),
        400,
      );

      expect(refusal).toMatchObject({ code: 'invalid_request', param: 'params.name' });
    });

    it('is refused for a change that does not exist', async () => {
      const refusal = await refusalOf(
        merchant.owner.post('/v2/auth/actions', { action: 'merchant.close', params: {} }),
        400,
      );

      expect(refusal).toMatchObject({ code: 'invalid_request', param: 'action' });
    });
  });

  describe('a signature', () => {
    const createKey = (key: Body) => merchant.owner.post('/v2/api-keys', key);

    it('works once', async () => {
      const signed = await merchant.owner.sign('api_key.create', KEY);
      await bodyOf(createKey({ ...KEY, ...signed }), 201);

      const refusal = await refusalOf(createKey({ ...KEY, ...signed }), 403);

      expect(refusal.code).toBe('action_signature_invalid');
    });

    it('works for the same scopes in another order', async () => {
      const signed = await merchant.owner.sign('api_key.create', KEY);

      const answer = await createKey({ ...KEY, scopes: KEY.scopes.toReversed(), ...signed });

      expect(answer.status).toBe(201);
    });

    it.each([
      ['another field', { ...KEY, test_mode: false }],
      ['fewer scopes', { ...KEY, scopes: ['payments:read'] }],
    ])('does not work for a request with %s', async (_case, key) => {
      const signed = await merchant.owner.sign('api_key.create', KEY);

      const refusal = await refusalOf(createKey({ ...key, ...signed }), 403);

      expect(refusal.code).toBe('action_signature_invalid');
    });

    it('does not work for another change to the same thing', async () => {
      const signed = await merchant.owner.sign('webhook_endpoint.update', { endpoint_id: endpointId });
      const deleted = merchant.owner
        .delete(`/v2/webhook-endpoints/${endpointId}`)
        .set(inHeaders(signed));

      expect((await refusalOf(deleted, 403)).code).toBe('action_signature_invalid');
    });

    it.each([
      ['another site', { origin: 'https://shop.example' }],
      ['another chain', { chainId: 1 }],
    ])('does not work when the same wallet asked for it on %s', async (_case, place) => {
      const elsewhere = await api.signIn(merchant.owner.account, place);
      const signed = await elsewhere.sign('api_key.create', KEY);

      const refusal = await refusalOf(createKey({ ...KEY, ...signed }), 403);

      expect(refusal.code).toBe('action_signature_invalid');
    });

    it('is still good after a request that was refused for its input', async () => {
      const signed = await merchant.owner.sign('api_key.create', KEY);
      await bodyOf(createKey({ ...KEY, name: '', ...signed }), 400);

      expect((await createKey({ ...KEY, ...signed })).status).toBe(201);
    });

    it('has to be from the owner wallet', async () => {
      const { action_nonce } = await merchant.owner.sign('api_key.create', KEY);
      const stranger = await api.signIn();
      const action_signature = await stranger.account.signMessage({ message: 'anything' });

      const refusal = await refusalOf(createKey({ ...KEY, action_nonce, action_signature }), 403);

      expect(refusal.code).toBe('action_signature_invalid');
    });

    it('belongs to the merchant it was asked for', async () => {
      const other = await api.openMerchant([NEW_WALLET]);
      const signed = await other.owner.sign('api_key.create', KEY);

      const refusal = await refusalOf(createKey({ ...KEY, ...signed }), 403);

      expect(refusal.code).toBe('action_signature_invalid');
    });

    it('has to be sent', async () => {
      const refusal = await refusalOf(createKey(KEY), 403);

      expect(refusal.code).toBe('action_signature_required');
    });

    it('is kept with exactly what it was for', async () => {
      const signed = await merchant.owner.sign('api_key.create', KEY);
      const { id } = await bodyOf<{ id: string }>(createKey({ ...KEY, ...signed }), 201);

      const [kept] = await api.dataSource.query<SignedAction[]>(
        `SELECT a.action, a.account, a.params, a.signature, a.signed_text AS "signedText"
         FROM merchant_actions a JOIN api_keys k ON k.created_action_id = a.id WHERE k.id = $1`,
        [id],
      );

      expect(kept).toMatchObject({
        action: 'api_key.create',
        account: `eip155:8453:${merchant.owner.account.address.toLowerCase()}`,
        params: { name: 'Shop server', scopes: ['payments:read', 'payments:write'], test_mode: true },
        signature: signed.action_signature,
      });
      expect(kept?.signedText).toContain(`Nonce: ${signed.action_nonce}`);
    });
  });
});
