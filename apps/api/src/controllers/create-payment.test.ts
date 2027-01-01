import { DestinationEntity, MerchantActionEntity, PaymentEntity } from '@app/db';
import { decodeId } from '@zkpay/core';
import { parseSolanaAddress } from '@zkpay/sdk/solana';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  REFUSING_WALLET,
  SEPOLIA,
  SOLANA_DEVNET,
  TOKEN_CONTRACT,
  UNREADABLE_WALLET,
  WALLET,
  bodyOf,
  refusalOf,
  startApi,
  type Body,
  type Caller,
  type TestApi,
  type TestMerchant,
} from '../../../../test/api.js';
import { buildOpenApiDocument } from '../openapi/generate.js';

const OTHER_WALLET = `0x${'22'.repeat(20)}`;
const SOLANA_WALLET = 'GthHv5Dkk15SvJVU1uPhChJDwSEQKpqkqzkgNouJQC2m';
const SUI_WALLET = `0x${'5c'.repeat(32)}`;
const USDC_ON_SEPOLIA = '0x036cbd53842c5426634e7929541ec2318f3dcf7e';

const PRICE = { network: 'base-sepolia', asset: 'USDC', amount: '25000000' };
const TERMS = { ...PRICE, destination: WALLET };

interface Created {
  readonly id: string;
  readonly digest: string;
  readonly network: string;
  readonly asset: string;
  readonly amount: string | null;
  readonly destination: string;
  readonly warnings: readonly { readonly code: string; readonly message: string }[];
}

describe('creating a payment from its terms', () => {
  let api: TestApi;
  let merchant: TestMerchant;

  beforeAll(async () => {
    api = await startApi();
  });

  beforeEach(async () => {
    await api.clearRateLimits();
    merchant = await api.openMerchant();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    await api.close();
  });

  const callers = {
    'no token': () => api.anonymous,
    'a test key': () => merchant.testKey,
    'a sign-in': () => merchant.owner,
  };
  const everyone = Object.entries(callers);
  const members = everyone.slice(1);

  const send = (body: Body, caller: Caller = api.anonymous) => caller.post('/v2/payments', body);

  const create = (body: Body, caller?: Caller): Promise<Created> =>
    bodyOf<Created>(send(body, caller), 201);

  const countPayments = (): Promise<number> => api.dataSource.getRepository(PaymentEntity).count();

  const sign = async (wallet: Partial<DestinationEntity>): Promise<DestinationEntity> => {
    const action = await api.dataSource.getRepository(MerchantActionEntity).save({
      merchantId: merchant.id,
      account: `eip155:1:0x${'11'.repeat(20)}`,
      action: 'destination.set',
      params: {},
      origin: 'https://dashboard.example.com',
      signedText: 'test',
      signature: '0x',
    });
    return api.dataSource.getRepository(DestinationEntity).save({
      merchantId: merchant.id,
      status: 'active',
      activatedActionId: action.id,
      ...wallet,
    });
  };

  it.each(everyone)('puts the wallet, the asset and the exact amount in the id: %s', async (name, caller) => {
    const body = name === 'no token' ? TERMS : PRICE;
    const payment = await create(body, caller());

    const { fields, terms } = decodeId(payment.id);
    expect(Buffer.from(fields.destination).toString('hex')).toBe(WALLET.slice(2));
    expect(Buffer.from(terms.asset ?? []).toString('hex')).toBe(USDC_ON_SEPOLIA.slice(2));
    expect(terms.amount).toBe(25_000_000n);
    expect(payment).toMatchObject({
      network: SEPOLIA,
      destination: `${SEPOLIA}:${WALLET}`,
      kind: 'single',
      amount: '25000000',
      livemode: false,
      status: 'waiting',
      checkout_url: `https://pay.zkpay.cc/p/${payment.id}`,
      warnings: [],
    });
  });

  it.each(members)('pays the signed wallet when none is named: %s', async (_name, caller) => {
    const payment = await create({ ...PRICE, reference_id: 'ORD-4411' }, caller());

    expect(payment).toMatchObject({
      destination: `${SEPOLIA}:${WALLET}`,
      owner: { reference_id: 'ORD-4411' },
      warnings: [],
    });
  });

  it('takes the example body of the API reference, without a token as it says', async () => {
    const { paths } = await buildOpenApiDocument();
    const { content } = paths['/v2/payments']?.post?.requestBody as {
      content: Record<string, { examples: Record<string, { description: string; value: Body }> }>;
    };
    const examples = Object.values(content['application/json']?.examples ?? {});

    expect(examples).toHaveLength(1);
    expect(examples[0]?.description).toContain('without a token');
    await create(examples[0]?.value ?? {});
  });

  it('takes the ids that payments return, and makes another payment', async () => {
    const { id, network, asset, amount, destination } = await create(TERMS);

    const again = await create({ network, asset, amount, destination });

    expect(again).toMatchObject({ network, asset, amount, destination });
    expect(again.id).not.toBe(id);
  });

  it.each([
    ['Base', { network: 'base', amount: '25000000' }],
    ['BNB Chain', { network: 'bnb', amount: '25000000000000000000' }],
  ])('keeps 25 USDC exact on %s', async (_name, terms) => {
    const payment = await create({ ...terms, asset: 'USDC', destination: WALLET });

    expect(payment.amount).toBe(terms.amount);
    expect(decodeId(payment.id).terms.amount).toBe(BigInt(terms.amount));
  });

  it.each([
    ['Solana', { network: 'solana-devnet', asset: 'USDC', destination: SOLANA_WALLET }],
    ['Sui', { network: 'sui-testnet', asset: 'USDC', destination: SUI_WALLET }],
    ['Solana, SOL', { network: 'solana-devnet', asset: 'SOL', destination: SOLANA_WALLET }],
    ['Sui, SUI', { network: 'sui-testnet', asset: 'SUI', destination: SUI_WALLET }],
  ])('works on %s', async (_name, terms) => {
    const payment = await create({ ...terms, amount: '25000000' });

    expect(payment.destination.endsWith(`:${terms.destination}`)).toBe(true);
    expect(decodeId(payment.id).terms.amount).toBe(25_000_000n);
  });

  it.each([
    ['USDC', 'base-sepolia'],
    ['ETH', 'base-sepolia'],
    ['BNB', 'bnb'],
  ])('takes any amount of %s when amount is left out', async (asset, network) => {
    const payment = await create({ network, asset, destination: WALLET });

    expect(payment).toMatchObject({ kind: 'per_customer', amount: null, warnings: [] });
  });

  it('takes null for a field that is left out', async () => {
    const payment = await create({
      ...TERMS,
      id: null,
      amount: null,
      quote_expiry: null,
      deposit_address: null,
      kind: null,
      metadata: null,
      reference_id: null,
      redirect_url: null,
      webhook_url: null,
    });

    expect(payment).toMatchObject({ kind: 'per_customer', amount: null, metadata: {}, warnings: [] });
  });

  it('keeps quote_expiry as it was sent', async () => {
    const quoteExpiry = '2099-01-31T12:00:00Z';

    expect(await create({ ...TERMS, quote_expiry: quoteExpiry })).toMatchObject({
      quote_expiry: quoteExpiry,
    });
  });

  it('needs a quote_expiry that leaves the payer a minute', async () => {
    const secondsAhead = (seconds: number): string =>
      `${new Date(Date.now() + seconds * 1_000).toISOString().slice(0, 19)}Z`;

    const tooSoon = send({ ...TERMS, quote_expiry: secondsAhead(50) });
    expect((await refusalOf(tooSoon, 422)).code).toBe('quote_expired');

    await create({ ...TERMS, quote_expiry: secondsAhead(70) });
  });

  it.each([
    '25.00', 25_000_000, '0', '-1', '1e6', '', ' 25', '025', '0x19', (2n ** 256n).toString(),
  ])('refuses the amount %j for every caller', async (amount) => {
    for (const [name, caller] of everyone) {
      const base = name === 'no token' ? TERMS : PRICE;
      const refusal = await refusalOf(send({ ...base, amount }, caller()), 400);

      expect(refusal).toMatchObject({ code: 'invalid_request', param: 'amount' });
    }
  });

  it.each<[string, Body, number, string, string]>([
    ['no network', { network: undefined }, 400, 'invalid_request', 'network'],
    ['a network zkpay does not know', { network: 'dogechain' }, 400, 'invalid_request', 'network'],
    ['a network that is not open', { network: 'sepolia' }, 422, 'network_not_active', 'network'],
    ['no asset', { asset: undefined }, 400, 'invalid_request', 'asset'],
    ['an unknown asset', { asset: 'DOGE' }, 422, 'asset_not_supported', 'asset'],
    ['an unlisted token', { asset: `${SEPOLIA}/erc20:0x${'ab'.repeat(20)}` }, 422, 'asset_not_supported', 'asset'],
    ['the native coin of another chain', { asset: `${SEPOLIA}/slip44:501` }, 422, 'asset_not_supported', 'asset'],
    ['a listed asset of another network', { asset: 'eip155:8453/slip44:60' }, 422, 'asset_not_supported', 'asset'],
    ['a token under the wrong standard', { asset: `${SEPOLIA}/erc721:${USDC_ON_SEPOLIA}` }, 422, 'asset_not_supported', 'asset'],
    ['a malformed Sui coin', { network: 'sui-testnet', asset: 'sui:testnet/coin:abc', destination: SUI_WALLET }, 422, 'asset_not_supported', 'asset'],
    ['a broken wallet', { destination: '0x1234' }, 422, 'destination_invalid', 'destination'],
    ['a wallet on another network', { destination: `eip155:1:${WALLET}` }, 422, 'destination_invalid', 'destination'],
    ['a wallet that refuses ETH', { destination: REFUSING_WALLET }, 422, 'destination_rejects_native', 'destination'],
    ['a token contract as the wallet', { destination: TOKEN_CONTRACT }, 422, 'destination_is_token', 'destination'],
    ['a time without a zone', { quote_expiry: '2099-01-31T12:00:00' }, 400, 'invalid_request', 'quote_expiry'],
    ['a day that does not exist', { quote_expiry: '2099-02-30T12:00:00Z' }, 400, 'invalid_request', 'quote_expiry'],
    ['a time before 1970', { quote_expiry: '1969-01-31T12:00:00Z' }, 400, 'invalid_request', 'quote_expiry'],
    ['a time in the past', { quote_expiry: '2020-01-31T12:00:00Z' }, 422, 'quote_expired', 'quote_expiry'],
    ['a payment address, which only an id has', { deposit_address: WALLET }, 400, 'invalid_request', 'deposit_address'],
    ['a field it does not know', { orderId: '1' }, 400, 'invalid_request', 'orderId'],
  ])('refuses %s, and names the field', async (_name, change, status, code, param) => {
    expect(await refusalOf(send({ ...TERMS, ...change }), status)).toMatchObject({ code, param });
  });

  it('asks to try again when the network cannot say whether the wallet takes ETH', async () => {
    const log = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    const sent = send({ ...TERMS, destination: UNREADABLE_WALLET });

    expect((await refusalOf(sent, 503)).code).toBe('service_unavailable');
    expect((await sent).headers['retry-after']).toBe('5');
    expect(log.mock.calls.join()).toContain(`Could not read ${SEPOLIA}`);
  });

  it.each(['network', 'asset', 'amount', 'destination', 'quote_expiry'])(
    'refuses %s next to an id, which already has it',
    async (field) => {
      const { id } = await create(TERMS);
      const value = { ...TERMS, quote_expiry: '2099-01-31T12:00:00Z' }[field];

      expect(await refusalOf(send({ id, [field]: value }), 400)).toMatchObject({
        code: 'invalid_request',
        param: field,
      });
    },
  );

  it('needs a wallet when there is no token', async () => {
    expect(await refusalOf(send(PRICE), 400)).toMatchObject({
      code: 'invalid_request',
      param: 'destination',
    });
  });

  it.each(members)('refuses destination when authenticated: %s', async (_name, caller) => {
    await sign({
      network: 'eip155:1',
      livemode: true,
      destination: Buffer.from('33'.repeat(20), 'hex'),
      caip10: `eip155:1:0x${'33'.repeat(20)}`,
      status: 'retired',
    });
    const before = await countPayments();

    for (const destination of [WALLET, OTHER_WALLET, `0x${'33'.repeat(20)}`]) {
      expect(await refusalOf(send({ ...PRICE, destination }, caller()), 409)).toMatchObject({
        code: 'destination_managed_by_account',
        param: 'destination',
      });
    }
    expect(await countPayments()).toBe(before);
  });

  it('says to add a wallet when the account has none on that network', async () => {
    const sent = send({ network: 'solana-devnet', asset: 'USDC' }, merchant.testKey);

    const refusal = await refusalOf(sent, 422);

    expect(refusal).toMatchObject({ code: 'destination_not_pinned', param: 'destination' });
    expect(refusal.message).toContain('Add one in the dashboard');
  });

  it('replaces the previous active destination when setting a new one', async () => {
    const params = { networks: [SEPOLIA], destination: OTHER_WALLET };
    await bodyOf(
      merchant.owner.post('/v2/destinations', {
        ...params,
        ...(await merchant.owner.sign('destination.set', params)),
      }),
      201,
    );

    const payment = await create(PRICE, merchant.testKey);
    expect(payment.destination).toBe(`${SEPOLIA}:${OTHER_WALLET}`);
  });

  it('refuses a signed-in wallet that has no account yet', async () => {
    const wallet = await api.signIn();

    expect((await refusalOf(send(TERMS, wallet), 403)).code).toBe('no_merchant');
  });

  it.each<[string, () => Caller, () => Caller, string]>([
    ['test', () => merchant.testKey, () => merchant.liveKey, 'base'],
    ['live', () => merchant.liveKey, () => merchant.testKey, 'base-sepolia'],
  ])('keeps a %s key on its own networks', async (_mode, wrong, right, network) => {
    const refusal = await refusalOf(send({ ...PRICE, network }, wrong()), 403);

    expect(refusal).toMatchObject({ code: 'forbidden', details: { reason: 'key_mode_mismatch' } });
    await create({ ...PRICE, network }, right());
  });

  describe('warnings', () => {
    const codesOf = ({ warnings }: Created): string[] => warnings.map(({ code }) => code);

    const readLabel = async ({ digest }: Created): Promise<string | null> => {
      const { referenceId } = await api.dataSource
        .getRepository(PaymentEntity)
        .findOneByOrFail({ digest: Buffer.from(digest, 'hex') });
      return referenceId;
    };

    it('say when the amount is too small to be forwarded', async () => {
      expect(codesOf(await create({ ...TERMS, amount: '99999' }))).toEqual(['below_sweep_threshold']);
      expect(codesOf(await create({ ...TERMS, amount: '100000' }))).toEqual([]);
    });

    it('say when reference_id is dropped because there is no account', async () => {
      const kept = await create({ ...PRICE, reference_id: 'ORD-1' }, merchant.testKey);
      const dropped = await create({ ...TERMS, reference_id: 'ORD-1' });

      expect(codesOf(kept)).toEqual([]);
      expect(codesOf(dropped)).toEqual(['reference_id_not_stored']);
      expect(await readLabel(kept)).toBe('ORD-1');
      expect(await readLabel(dropped)).toBeNull();
    });

    it('say how much a Solana wallet without SOL needs at first', async () => {
      const [warning] = (
        await create({ network: 'solana-devnet', asset: 'SOL', destination: SOLANA_WALLET })
      ).warnings;

      expect(warning).toMatchObject({
        code: 'solana_unfunded_destination',
        message: expect.stringContaining('at least 331257 lamports') as string,
      });
    });
  });

  it('takes a wallet as soon as the owner signed for it', async () => {
    const onSolana = { network: 'solana-devnet', asset: 'USDC' };
    await refusalOf(send(onSolana, merchant.testKey), 422);

    await sign({
      network: SOLANA_DEVNET,
      livemode: false,
      destination: Buffer.from(parseSolanaAddress(SOLANA_WALLET)),
      caip10: `${SOLANA_DEVNET}:${SOLANA_WALLET}`,
    });

    expect((await create(onSolana, merchant.testKey)).destination).toBe(
      `${SOLANA_DEVNET}:${SOLANA_WALLET}`,
    );
  });

  it('takes 600 requests a minute from one merchant, whatever comes of them', async () => {
    const refused = { ...PRICE, destination: OTHER_WALLET };
    const sendMany = (count: number) =>
      Promise.all(Array.from({ length: count }, () => refusalOf(send(refused, merchant.testKey), 409)));
    for (let sent = 0; sent < 600; sent += 50) await sendMany(50);

    expect((await refusalOf(send(PRICE, merchant.testKey), 429)).code).toBe('rate_limited');
    await create(PRICE, (await api.openMerchant()).testKey);
  });

  it('limits anonymous creates to 10 in 10 seconds per IP without blocking authenticated merchants on the same IP', async () => {
    const sharedIp = '198.51.100.42';
    const otherIp = '198.51.100.43';
    const anon = api.withHeaders({ 'CF-Connecting-IP': sharedIp });
    const merchantOnSharedIp = api.withHeaders({
      Authorization: `Bearer ${merchant.testApiKey}`,
      'CF-Connecting-IP': sharedIp,
    });
    const refusedAnon = { ...TERMS, destination: REFUSING_WALLET };
    for (let sent = 0; sent < 10; sent += 1) {
      expect((await refusalOf(send(refusedAnon, anon), 422)).code).toBe('destination_rejects_native');
    }

    const limited = await send(TERMS, anon);
    expect(limited.status).toBe(429);
    expect((limited.body as { error: { code: string } }).error.code).toBe('rate_limited');
    const retryAfter = Number(limited.headers['retry-after']);
    expect(retryAfter).toBeGreaterThanOrEqual(1);
    expect(retryAfter).toBeLessThanOrEqual(10);

    await create(TERMS, api.withHeaders({ 'CF-Connecting-IP': otherIp }));
    await create(PRICE, merchantOnSharedIp);
  });

  it('counts anonymous IPv6 callers by their /64 network', async () => {
    const first = api.withHeaders({ 'CF-Connecting-IP': '2001:db8:10:20::1' });
    const sameSubnet = api.withHeaders({ 'CF-Connecting-IP': '2001:db8:10:20:ffff::9' });
    const otherSubnet = api.withHeaders({ 'CF-Connecting-IP': '2001:db8:10:21::1' });
    const refusedAnon = { ...TERMS, destination: REFUSING_WALLET };
    for (let sent = 0; sent < 10; sent += 1) {
      expect((await refusalOf(send(refusedAnon, first), 422)).code).toBe('destination_rejects_native');
    }

    expect((await refusalOf(send(TERMS, sameSubnet), 429)).code).toBe('rate_limited');
    await create(TERMS, otherSubnet);
  });

  it('lets anonymous creates through when Valkey cannot count them', async () => {
    vi.spyOn(api.redis, 'eval').mockRejectedValue(new Error('Connection is closed.'));

    await create(TERMS, api.withHeaders({ 'CF-Connecting-IP': '198.51.100.77' }));
  });

  it('gives a merchant the tolerance that the account has now', async () => {
    await bodyOf(merchant.owner.patch('/v2/merchant/settings', { tolerance_bps: 150 }), 200);

    expect(await create(PRICE, merchant.testKey)).toMatchObject({ tolerance_bps: 150 });
    expect(await create(TERMS)).toMatchObject({ tolerance_bps: 0 });
  });
});
