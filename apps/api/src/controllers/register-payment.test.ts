import { PaymentEntity, WebhookEndpointEntity } from '@app/db';
import {
  CORE_TERM_TAGS,
  decodeId,
  digest as digestOf,
  encodeId,
  type IdFields,
} from '@zkpay/core';
import type { Snapshot } from '@zkpay/registry';
import { mintId, type MintedId } from '@zkpay/sdk/mint';
import type { Response } from 'supertest';
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import {
  SEPOLIA,
  SOLANA_DEVNET,
  WALLET,
  bodyOf,
  openRegistry,
  refusalOf,
  startApi,
  type Body,
  type Caller,
  type TestApi,
  type TestMerchant,
} from '../../../../test/api.js';
import { sendDuring } from '../../../../test/concurrent-writers.js';
import type { JsonRpcAnswer, JsonRpcTestServer } from '../../../../test/json-rpc-server.js';
import { insertPayment } from '../../../../test/payments.js';
import { startWebhookReceiver, type WebhookReceiver } from '../../../../test/webhook-receiver.js';

const OTHER_WALLET = `0x${'22'.repeat(20)}`;
const SOLANA_WALLET = 'GthHv5Dkk15SvJVU1uPhChJDwSEQKpqkqzkgNouJQC2m';
const DEAD_HOOK = 'http://127.0.0.1:45555/hook';

interface Registered {
  readonly id: string;
  readonly warnings: readonly { readonly code: string; readonly message: string }[];
  readonly owner?: { readonly reference_id: string | null; readonly registered_via: string };
}

describe('registering a payment id', () => {
  let api: TestApi;
  let merchant: TestMerchant;
  let minted: MintedId;

  beforeAll(async () => {
    api = await startApi();
  });

  beforeEach(async () => {
    await api.clearRateLimits();
    merchant = await api.openMerchant();
    minted = await mint();
  });

  afterAll(async () => {
    await api.close();
  });

  const mint = (network = 'base-sepolia', destination = WALLET): Promise<MintedId> =>
    mintId(
      { network, asset: 'USDC', amount: '25000000' },
      { destination, snapshot: api.runtime.registry.client.getSnapshot() },
    );

  const idWith = (change: Partial<IdFields>): string =>
    encodeId({ ...decodeId(minted.id).fields, ...change });

  const idWithTerm = (tag: number, value: string): string => {
    const terms = decodeId(minted.id).fields.terms.filter((term) => term.tag !== tag);
    return idWith({
      terms: [...terms, { tag, value: Buffer.from(value, 'hex') }].sort((a, b) => a.tag - b.tag),
    });
  };

  const send = (body: Body = {}, caller: Caller = api.anonymous) =>
    caller.post('/v2/payments', { id: minted.id, ...body });

  const register = (body?: Body, caller?: Caller): Promise<Registered> =>
    bodyOf<Registered>(send(body, caller), 201);

  const repeat = (body?: Body, caller?: Caller): Promise<Registered> =>
    bodyOf<Registered>(send(body, caller), 200);

  const retire = async ({ owner, destinationIds: [id = ''] }: TestMerchant): Promise<void> => {
    const signature = await owner.sign('destination.retire', { destination_id: id });
    await bodyOf(owner.post(`/v2/destinations/${id}/retire`, signature), 200);
  };

  const stored = (): Promise<PaymentEntity | null> =>
    api.dataSource
      .getRepository(PaymentEntity)
      .findOneBy({ digest: Buffer.from(minted.digest, 'hex') });

  it('answers with the payment that the id describes', async () => {
    const payment = await register({ deposit_address: minted.deposit.address.toLowerCase() });

    expect(payment).toMatchObject({
      id: minted.id,
      digest: minted.digest,
      ref: minted.ref,
      deposit_address: minted.deposit.address,
      amount: '25000000',
      checkout_url: `https://pay.zkpay.cc/p/${minted.id}`,
      warnings: [],
    });
    expect(payment).not.toHaveProperty('owner');
  });

  it('takes the upper case text of a QR code, and answers in lower case', async () => {
    expect((await register({ id: minted.id.toUpperCase() })).id).toBe(minted.id);
  });

  it.each<[string, () => Caller, string]>([
    ['an API key', () => merchant.testKey, 'api_key:'],
    ['a sign-in', () => merchant.owner, 'session:eip155:8453:'],
  ])('belongs to the account behind %s', async (_name, caller, registeredVia) => {
    const { owner } = await register({ reference_id: 'ORD-1' }, caller());

    expect(owner).toMatchObject({
      reference_id: 'ORD-1',
      registered_via: expect.stringContaining(registeredVia) as string,
    });
    expect(await stored()).toMatchObject({ merchantId: merchant.id, referenceId: 'ORD-1' });
  });

  it('keeps nothing of a signed-in wallet that has no account yet', async () => {
    const wallet = await api.signIn();

    expect((await refusalOf(send({}, wallet), 403)).code).toBe('no_merchant');
    expect(await stored()).toBeNull();
  });

  it.each<[string, () => Body, number, string, string]>([
    ['text that is not an id', () => ({ id: 'zkpay1abc' }), 400, 'invalid_id', 'id'],
    ['an id that is too long', () => ({ id: 'z'.repeat(833) }), 400, 'invalid_request', 'id'],
    ['a contract that is not ours', () => ({ id: idWith({ anchor: Buffer.alloc(20, 0x99) }) }), 422, 'unsupported_anchor', 'id'],
    ['a kind of network that zkpay does not know', () => ({ id: idWith({ family: 9 }) }), 422, 'unsupported_family', 'id'],
    ['a scheme that zkpay does not know', () => ({ id: idWith({ scheme: 9 }) }), 422, 'unsupported_scheme', 'id'],
    ['a network that zkpay does not know', () => ({ id: idWith({ networkRef: Buffer.from('7a69', 'hex') }) }), 422, 'network_not_active', 'id'],
    ['a token that zkpay does not list', () => ({ id: idWithTerm(CORE_TERM_TAGS.asset, 'ab'.repeat(20)) }), 422, 'asset_not_supported', 'id'],
    ['a term that has to be understood', () => ({ id: idWithTerm(0x80, '01') }), 422, 'unknown_term', 'id'],
    ['a price that has ended', () => ({ id: idWithTerm(CORE_TERM_TAGS.quoteExpiry, '65000000') }), 422, 'quote_expired', 'id'],
    ['a price that ends after the year 9999', () => ({ id: idWithTerm(CORE_TERM_TAGS.quoteExpiry, 'ff'.repeat(8)) }), 422, 'invalid_request', 'id'],
    ['a payment address that is not one', () => ({ deposit_address: '0x12' }), 400, 'invalid_request', 'deposit_address'],
    ['the payment address of another id', () => ({ deposit_address: WALLET }), 409, 'deposit_mismatch', 'deposit_address'],
    ['an unknown kind', () => ({ kind: 'monthly' }), 422, 'kind_not_supported', 'kind'],
    ['a kind that is not text', () => ({ kind: 123 }), 400, 'invalid_request', 'kind'],
    ['notes that are not text', () => ({ metadata: { cart: 5 } }), 400, 'invalid_request', 'metadata.cart'],
    ['a list of notes', () => ({ metadata: ['a'] }), 400, 'invalid_request', 'metadata'],
    ['too many notes', () => ({ metadata: Object.fromEntries(Array.from({ length: 51 }, (_, i) => [`k${String(i)}`, ''])) }), 400, 'invalid_request', 'metadata'],
    ['notes that are too long', () => ({ metadata: { note: 'x'.repeat(4_096) } }), 400, 'invalid_request', 'metadata'],
    ['a note that Postgres cannot store', () => ({ metadata: { note: 'a\0b' } }), 400, 'invalid_request', 'metadata.note'],
    ['a label that Postgres cannot store', () => ({ reference_id: 'a\0b' }), 400, 'invalid_request', 'reference_id'],
    ['a label that is too long', () => ({ reference_id: 'x'.repeat(129) }), 400, 'invalid_request', 'reference_id'],
    ['a webhook address that is too long', () => ({ webhook_url: `https://shop.example/${'x'.repeat(2_048)}` }), 400, 'invalid_request', 'webhook_url'],
    ['a webhook address inside our network', () => ({ webhook_url: 'https://10.0.0.1/hook' }), 422, 'webhook_url_not_allowed', 'webhook_url'],
  ])('refuses %s, and names the field', async (_name, change, status, code, param) => {
    expect(await refusalOf(send(change()), status)).toMatchObject({ code, param });
    expect(await stored()).toBeNull();
  });

  it('names the contract that zkpay uses when an id has another one', async () => {
    const id = idWith({ anchor: Buffer.alloc(20, 0x99) });

    const refusal = await refusalOf(send({ id }), 422);

    expect(refusal.message).toContain('Update @zkpay/sdk to the latest version.');
    expect(refusal.details).toEqual({
      scheme: 'eip155/1',
      network: SEPOLIA,
      expected_anchor: api.runtime.registry.client.getSchemeDeployment(SEPOLIA, 'eip155/1')?.anchor,
      action: 'upgrade_sdk',
      package: '@zkpay/sdk',
    });
  });

  it('says which rule an id breaks', async () => {
    const damagedId = `${minted.id.slice(0, -1)}${minted.id.endsWith('q') ? 'p' : 'q'}`;

    const refusal = await refusalOf(send({ id: damagedId }), 400);

    expect(refusal).toMatchObject({
      code: 'invalid_id',
      details: { reason: 'ID_TEXT_CHECKSUM' },
    });
  });

  it('needs an amount for a payment that is paid once', async () => {
    const { id } = await mintId(
      { network: 'base-sepolia', asset: 'ETH' },
      { destination: WALLET, snapshot: api.runtime.registry.client.getSnapshot() },
    );

    expect(await refusalOf(send({ id, kind: 'single' }), 422)).toMatchObject({
      code: 'kind_not_supported',
      param: 'kind',
    });
    expect(await register({ id, kind: 'per_customer' })).toMatchObject({ kind: 'per_customer' });
  });

  it('refuses an id that pays a wallet the owner did not sign for', async () => {
    minted = await mint('base-sepolia', OTHER_WALLET);

    expect(await refusalOf(send({}, merchant.testKey), 422)).toMatchObject({
      code: 'destination_not_pinned',
      param: 'id',
    });
    await register();
  });

  it('refuses an id that pays a wallet the owner has retired', async () => {
    await retire(merchant);

    expect((await refusalOf(send({}, merchant.testKey), 422)).code).toBe('destination_not_pinned');
  });

  it('stores the payment address in the form that the monitor looks up', async () => {
    await register();

    const { address } = minted.deposit;
    expect(address).not.toBe(address.toLowerCase());
    expect(await stored()).toMatchObject({
      depositAddress: address,
      watchAddress: address.toLowerCase(),
    });
  });

  it('refuses a Solana token that is under another token program than the listed one', async () => {
    const usdc = await mint('solana-devnet', SOLANA_WALLET);
    const [, ...account] = decodeId(usdc.id).terms.asset ?? [];
    minted = usdc;

    const underToken2022 = idWithTerm(CORE_TERM_TAGS.asset, Buffer.from([1, ...account]).toString('hex'));

    expect((await refusalOf(send({ id: underToken2022 }), 422)).code).toBe('asset_not_supported');
    await register();
  });

  it('keeps a key on its own networks', async () => {
    const refusal = await refusalOf(send({}, merchant.liveKey), 403);

    expect(refusal).toMatchObject({ code: 'forbidden', details: { reason: 'key_mode_mismatch' } });
    expect(await stored()).toBeNull();
  });

  describe('redirect_url', () => {
    it.each([
      ['https://shop.example/thanks?order=42', 'https://shop.example/thanks?order=42'],
      [' https://shop.example:8443/ok ', 'https://shop.example:8443/ok'],
      ['https://münchen.example/ok', 'https://münchen.example/ok'],
      ['https://shop.example/@acme', 'https://shop.example/@acme'],
    ])('takes %j, which the pay page links to', async (url, kept) => {
      expect(await register({ redirect_url: url })).toMatchObject({ redirect_url: kept });
    });

    it.each([
      'http://shop.example/ok',
      'shop.example/ok',
      '//shop.example/ok',
      'javascript:alert(1)',
      'https://1.2.3.4/ok',
      'https://2130706433/ok',
      'https://127.0.0.1/ok',
      'https://[2001:db8::1]/ok',
      'https://localhost/ok',
      'https://shop.localhost./ok',
      'https://user@shop.example/ok',
      'https://user:pass@shop.example/ok',
      'https://@shop.example/ok',
      `https://shop.example/${'x'.repeat(2_048)}`,
    ])('refuses %j, which the pay page never links to', async (url) => {
      expect(await refusalOf(send({ redirect_url: url }), 400)).toMatchObject({
        code: 'invalid_request',
        param: 'redirect_url',
      });
    });
  });

  describe('webhook_url', () => {
    let receiver: WebhookReceiver;

    beforeEach(async () => {
      receiver = await startWebhookReceiver();
    });

    afterEach(async () => {
      await receiver.close();
    });

    const endpoints = (): Promise<WebhookEndpointEntity[]> =>
      api.dataSource
        .getRepository(WebhookEndpointEntity)
        .findBy({ paymentDigest: Buffer.from(minted.digest, 'hex') });

    it('takes the events of a payment without an account once the URL responds', async () => {
      await register({ webhook_url: receiver.url });

      expect(await endpoints()).toMatchObject([
        { url: receiver.url, merchantId: null, status: 'active' },
      ]);
      expect(receiver.received[0]?.headers['x-zkpay-probe']).toBe('1');
    });

    it('accepts a signature-verifying receiver that answers 401 to the unsigned probe', async () => {
      receiver.answerWith(401);

      await register({ webhook_url: receiver.url });

      expect(await endpoints()).toMatchObject([
        { url: receiver.url, merchantId: null, status: 'active' },
      ]);
    });

    it.each([
      ['500', 500],
      ['404', 404],
      ['405', 405],
      ['302 redirect', 302],
    ])('refuses an inline URL that answers %s on registration', async (_label, status) => {
      receiver.answerWith(status);

      expect(await refusalOf(send({ webhook_url: receiver.url }), 422)).toMatchObject({
        code: 'endpoint_unreachable',
        param: 'webhook_url',
      });
      expect(await stored()).toBeNull();
    });

    it('refuses an inline URL whose port is closed or unreachable', async () => {
      expect(await refusalOf(send({ webhook_url: DEAD_HOOK }), 422)).toMatchObject({
        code: 'endpoint_unreachable',
        param: 'webhook_url',
      });
      expect(await stored()).toBeNull();
    });

    it('refuses an inline URL that hangs past 5 seconds', async () => {
      receiver.answerWith(null);
      const startedAt = performance.now();

      expect(await refusalOf(send({ webhook_url: receiver.url }), 422)).toMatchObject({
        code: 'endpoint_unreachable',
        param: 'webhook_url',
      });
      expect(performance.now() - startedAt).toBeGreaterThanOrEqual(4_800);
      expect(performance.now() - startedAt).toBeLessThan(7_000);
      expect(await stored()).toBeNull();
    }, 15_000);

    it.each<[string, () => Caller]>([
      ['a key', () => merchant.testKey],
      ['a sign-in', () => merchant.owner],
    ])('overrides dashboard endpoints for that payment when set with %s', async (_name, caller) => {
      await register({ webhook_url: receiver.url }, caller());

      expect(await endpoints()).toMatchObject([
        { url: receiver.url, merchantId: null, status: 'active' },
      ]);
      expect(receiver.received[0]?.headers['x-zkpay-probe']).toBe('1');
    });

    it('counts only for the request that creates the payment', async () => {
      await register();

      const { warnings } = await repeat({ webhook_url: receiver.url });

      expect(warnings).toMatchObject([{ code: 'fields_ignored' }]);
      expect(warnings[0]?.message).toContain('webhook_url');
      expect(await endpoints()).toEqual([]);
    });
  });

  describe('an id that is registered already', () => {
    const FIRST = { kind: 'single', metadata: { cart: '1' }, redirect_url: 'https://shop.example/a' };

    it.each<[string, () => Caller]>([
      ['nobody', () => api.anonymous],
      ['an account', () => merchant.testKey],
    ])('gives its payment to %s again', async (_name, caller) => {
      const first = await register(FIRST, caller());

      const again = await repeat(FIRST, caller());

      expect(again).toEqual(first);
    });

    it('is shown to anyone who has it, without what only its owner may see', async () => {
      await register({ ...FIRST, reference_id: 'ORD-1' }, merchant.testKey);

      const shown = await repeat();

      expect(shown).toMatchObject({ id: minted.id, metadata: FIRST.metadata });
      expect(shown).not.toHaveProperty('owner');
    });

    it.each<[string, () => Caller]>([
      ['another account', () => merchant.testKey],
      ['nobody', () => api.anonymous],
    ])('cannot be claimed when it belongs to %s', async (_name, first) => {
      const claimer = await api.openMerchant();
      await register({}, first());

      const refusal = await refusalOf(send({}, claimer.testKey), 409);

      expect(refusal.code).toBe('payment_already_registered');
      expect((await stored())?.merchantId).not.toBe(claimer.id);
    });

    it('is found before the checks that only a new payment needs', async () => {
      await register({}, merchant.testKey);
      await retire(merchant);

      expect(await repeat({}, merchant.testKey)).toMatchObject({
        id: minted.id,
        destination_retired_at: expect.any(String) as string,
      });
    });

    it('still answers for its own mode only', async () => {
      await register({}, merchant.testKey);

      expect(await refusalOf(send({}, merchant.liveKey), 403)).toMatchObject({
        details: { reason: 'key_mode_mismatch' },
      });
    });

    it('still compares the payment address', async () => {
      await register();

      expect((await refusalOf(send({ deposit_address: WALLET }), 409)).code).toBe('deposit_mismatch');
      await repeat({ deposit_address: minted.deposit.address });
    });

    it.each<[string, Body, readonly string[]]>([
      ['kind', { kind: 'per_customer' }, ['kind']],
      ['metadata', { metadata: { cart: '2' } }, ['metadata']],
      ['redirect_url', { redirect_url: 'https://shop.example/b' }, ['redirect_url']],
      ['reference_id', { reference_id: 'ORD-2' }, ['reference_id']],
      ['two fields', { metadata: {}, reference_id: 'ORD-2' }, ['metadata', 'reference_id']],
    ])('keeps what it has, and says so when another %s is sent', async (_name, change, ignored) => {
      const first = { ...FIRST, reference_id: 'ORD-1' };
      await register(first, merchant.testKey);

      const again = await repeat({ ...first, ...change }, merchant.testKey);

      expect(again).toMatchObject({ ...FIRST, owner: { reference_id: 'ORD-1' } });
      expect(again.warnings).toMatchObject([{ code: 'fields_ignored' }]);
      expect(again.warnings[0]?.message).toContain(`: ${ignored.join(', ')}.`);
    });

    it('does not tell a stranger whether they guessed its label', async () => {
      await register({ reference_id: 'ORD-1' }, merchant.testKey);

      const guesses = await Promise.all(
        ['ORD-1', 'ORD-2'].map((guess) => repeat({ reference_id: guess })),
      );

      expect(guesses[0]).toEqual(guesses[1]);
      expect(guesses[0]?.warnings).toMatchObject([{ code: 'reference_id_not_stored' }]);
    });
  });

  describe('two requests at once', () => {
    const statuses = (answers: readonly Response[]): number[] =>
      answers.map(({ status }) => status).sort();

    it('create one payment', async () => {
      const answers = await Promise.all([send({}, merchant.testKey), send({}, merchant.testKey)]);

      expect(statuses(answers)).toEqual([200, 201]);
    });

    it('never take over a payment that someone else registers in between', async () => {
      await register();
      const digest = Buffer.from(minted.digest, 'hex');
      const row = await api.dataSource.manager.findOneByOrFail(PaymentEntity, { digest });
      await api.dataSource.manager.delete(PaymentEntity, { digest });

      const [late] = await sendDuring(
        api.dataSource,
        (manager) => manager.insert(PaymentEntity, row),
        [() => send({}, merchant.testKey)],
      );

      expect(late?.status).toBe(409);
      expect(await stored()).toMatchObject({ merchantId: null, registeredVia: 'anonymous' });
    });
  });
});

describe('an id for a contract that the chain has to confirm first', () => {
  const program = openRegistry().schemeDeployments.find(
    ({ caip2 }) => caip2 === SOLANA_DEVNET,
  )?.anchor;

  let api: TestApi;
  let healthy: JsonRpcTestServer['answers'];

  beforeEach(async () => {
    api = await startApi();
    healthy = api.nodes.solana.answers;
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await api.close();
  });

  const send = async () => {
    const { id } = await mintId(
      { network: SOLANA_DEVNET, asset: 'USDC' },
      { destination: SOLANA_WALLET },
    );
    return api.anonymous.post('/v2/payments', { id });
  };

  const countStored = (): Promise<number> => api.dataSource.getRepository(PaymentEntity).count();

  const answerAboutProgram = (answer: JsonRpcAnswer): void => {
    const answerAbout = healthy['getAccountInfo'] as (address: string) => JsonRpcAnswer;
    api.nodes.solana.answers = {
      ...healthy,
      getAccountInfo: (address: string) => (address === program ? answer : answerAbout(address)),
    };
  };

  it('is refused while nothing is deployed there', async () => {
    answerAboutProgram({ result: { context: { slot: 1 }, value: null } });

    expect(await refusalOf(send(), 422)).toMatchObject({
      code: 'unsupported_anchor',
      param: 'id',
      details: { reason: 'not-deployed' },
    });
    expect(await countStored()).toBe(0);

    api.nodes.solana.answers = healthy;
    await bodyOf(send(), 201);
  });

  it('can be sent again when the chain cannot be asked', async () => {
    answerAboutProgram({ error: { code: -32005, message: 'Node is behind' } });
    const log = vi.spyOn(process.stdout, 'write').mockReturnValue(true);

    expect((await refusalOf(send(), 503)).code).toBe('service_unavailable');
    expect(await countStored()).toBe(0);
    expect(log.mock.calls.join()).toContain(`Could not read ${SOLANA_DEVNET}`);

    api.nodes.solana.answers = healthy;
    await bodyOf(send(), 201);
  });

  it('is asked about once, because it cannot change', async () => {
    await bodyOf(send(), 201);
    await bodyOf(send(), 201);

    const asked = api.nodes.solana.requests.filter(({ params }) => params[0] === program);
    expect(asked).toHaveLength(1);
  });
});

describe('an id for a contract that takes no new payments', () => {
  const ETHEREUM = 'eip155:1';
  const BNB = 'eip155:56';
  const BASE = 'eip155:8453';
  const SDK_UPDATE = { action: 'upgrade_sdk', package: '@zkpay/sdk' };

  let api: TestApi;

  beforeAll(async () => {
    api = await startApi({ ISSUANCE_CLOSED_NETWORKS: SEPOLIA }, registryAfterRotation());
  });

  afterAll(async () => {
    await api.close();
  });

  const registryAfterRotation = (): Snapshot => {
    const snapshot = openRegistry();
    const statuses = new Map([
      [BASE, 'issuance-closed'],
      [BNB, 'recovery-only'],
      [SOLANA_DEVNET, 'a-later-status'],
      [ETHEREUM, 'planned'],
    ]);
    const rotated = snapshot.schemeDeployments.map((deployment) => ({
      ...deployment,
      status: statuses.get(deployment.caip2) ?? deployment.status,
    }));
    const successors = rotated
      .filter(({ caip2 }) => caip2 === BASE)
      .map((deployment) => ({ ...deployment, scheme: 'eip155/2', status: 'active' }));
    return { ...snapshot, schemeDeployments: [...rotated, ...successors] };
  };

  const mintBeforeOn = async (network: string, coin = 'ETH', destination = WALLET) => {
    const { id } = await mintId({ network, asset: coin }, { destination, snapshot: openRegistry() });
    return id;
  };

  const refuse = (id: string) => refusalOf(api.anonymous.post('/v2/payments', { id }), 422);

  it('is refused with the name of the contract that replaced it', async () => {
    const refusal = await refuse(await mintBeforeOn(BASE));

    expect(refusal.message).toContain('superseded by "eip155/2"');
    expect(refusal.message).toContain('Update @zkpay/sdk to the latest version.');
    expect(refusal).toMatchObject({ code: 'scheme_issuance_closed', param: 'id' });
    expect(refusal.details).toEqual({
      scheme: 'eip155/1',
      network: BASE,
      status: 'issuance-closed',
      replacement_scheme: 'eip155/2',
      ...SDK_UPDATE,
    });
  });

  it('is refused when nothing replaced it, too', async () => {
    const refusal = await refuse(await mintBeforeOn(BNB, 'BNB'));

    expect(refusal.code).toBe('scheme_issuance_closed');
    expect(refusal.details).toEqual({
      scheme: 'eip155/1',
      network: BNB,
      status: 'recovery-only',
    });
  });

  it('is refused when its status is newer than this version', async () => {
    const refusal = await refuse(await mintBeforeOn(SOLANA_DEVNET, 'SOL', SOLANA_WALLET));

    expect(refusal.code).toBe('scheme_issuance_closed');
    expect(refusal.details).toEqual({
      scheme: 'solana/1',
      network: SOLANA_DEVNET,
      status: 'a-later-status',
    });
  });

  it('is refused on a network where the contract is not in use yet', async () => {
    const refusal = await refuse(await mintBeforeOn(ETHEREUM));

    expect(refusal).toMatchObject({ code: 'network_not_active', param: 'id' });
  });

  it('is refused on a network that this server has closed', async () => {
    const refusal = await refuse(await mintBeforeOn(SEPOLIA));

    expect(refusal.code).toBe('network_not_active');
    expect(refusal.details).toEqual({ network: SEPOLIA, reason: 'issuance_closed' });
  });

  it('is still answered when it was registered before', async () => {
    const id = await mintBeforeOn(BASE);
    const digest = Buffer.from(digestOf(decodeId(id).payload));
    await insertPayment(api.dataSource, { digest, idBytes: Buffer.from(decodeId(id).payload) });

    await bodyOf(api.anonymous.post('/v2/payments', { id }), 200);
  });
});
