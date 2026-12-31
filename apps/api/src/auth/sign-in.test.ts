import { generateKeyPairSync, sign } from 'node:crypto';
import { buildSolanaSignInText, type SolanaSignInInput } from '@app/chain';
import { Ed25519Keypair } from '@mysten/sui/keypairs/ed25519';
import { formatSolanaAddress } from '@zkpay/sdk/solana';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { createSiweMessage } from 'viem/siwe';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DASHBOARD_ORIGIN,
  SOLANA_DEVNET,
  SUI_TESTNET,
  bodyOf,
  refusalOf,
  startApi,
  type Body,
  type Caller,
  type TestApi,
} from '../../../../test/api.js';

describe('signing in', () => {
  let api: TestApi;
  let browser: Caller;

  beforeAll(async () => {
    api = await startApi();
    browser = api.withHeaders({ Origin: DASHBOARD_ORIGIN });
  });

  beforeEach(async () => {
    await api.clearRateLimits();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    await api.close();
  });

  const askForNonce = <T extends { nonce: string }>(query = '') =>
    bodyOf<T>(browser.get(`/v2/auth/nonce${query}`), 200);

  const signInWith = async (body: Body): Promise<string> => {
    const { account } = await bodyOf<{ account: string }>(
      browser.post('/v2/auth/session', body),
      200,
    );
    return account;
  };

  const signEvmMessage = async ({
    account = privateKeyToAccount(generatePrivateKey()),
    askedFor = '',
    chainId = 8453,
  } = {}) => {
    const { nonce } = await askForNonce(askedFor);
    const message = createSiweMessage({
      address: account.address,
      chainId,
      domain: new URL(DASHBOARD_ORIGIN).host,
      nonce,
      uri: DASHBOARD_ORIGIN,
      version: '1',
      issuedAt: new Date(),
    });
    return { family: 'eip155', message, signature: await account.signMessage({ message }) };
  };

  it('works with an Ethereum wallet', async () => {
    const account = privateKeyToAccount(generatePrivateKey());

    expect(await signInWith(await signEvmMessage({ account }))).toBe(
      `eip155:8453:${account.address.toLowerCase()}`,
    );
  });

  it('works with a Solana wallet', async () => {
    const { publicKey, privateKey } = generateKeyPairSync('ed25519');
    const address = formatSolanaAddress(
      Uint8Array.from(publicKey.export({ type: 'spki', format: 'der' }).subarray(-32)),
    );
    const { nonce, input } = await askForNonce<{ nonce: string; input: SolanaSignInInput }>(
      `?family=solana&address=${address}`,
    );
    const text = Buffer.from(buildSolanaSignInText(input), 'utf8');

    const account = await signInWith({
      family: 'solana',
      nonce,
      signed_message: text.toString('base64'),
      signature: sign(null, text, privateKey).toString('base64'),
    });

    expect(account).toBe(`${SOLANA_DEVNET}:${address}`);
  });

  it('works with a Sui wallet', async () => {
    const wallet = Ed25519Keypair.generate();
    const address = wallet.getPublicKey().toSuiAddress();
    const { nonce, text } = await askForNonce<{ nonce: string; text: string }>(
      `?family=sui&address=${address}`,
    );
    const { signature } = await wallet.signPersonalMessage(new TextEncoder().encode(text));

    expect(await signInWith({ family: 'sui', nonce, signature })).toBe(`${SUI_TESTNET}:${address}`);
  });

  it('does not work on a network that the registry has not opened', async () => {
    const signed = await signEvmMessage({ chainId: 11155111 });

    const refusal = await refusalOf(browser.post('/v2/auth/session', signed), 401);

    expect(refusal.code).toBe('siwe_chain_unsupported');
  });

  it('works once for each nonce, also when it is sent twice at the same time', async () => {
    const signed = await signEvmMessage();

    const answers = await Promise.all([
      browser.post('/v2/auth/session', signed),
      browser.post('/v2/auth/session', signed),
    ]);

    expect(answers.map(({ status }) => status).sort()).toEqual([200, 401]);
  });

  it('does not work with a nonce that was asked for another kind of wallet', async () => {
    const signed = await signEvmMessage({ askedFor: `?family=sui&address=0x${'11'.repeat(32)}` });

    const refusal = await refusalOf(browser.post('/v2/auth/session', signed), 401);

    expect(refusal.code).toBe('siwe_invalid');
  });

  it.each([
    ['a family that cannot sign in', '?family=near', 422, 'family'],
    ['a parameter it does not know', '?chain=8453', 400, 'chain'],
  ])('gives no nonce for %s', async (_case, query, status, param) => {
    expect(await refusalOf(browser.get(`/v2/auth/nonce${query}`), status)).toMatchObject({ param });
  });

  it.each([
    ['none', {}],
    ['plain http', { Origin: 'http://app.zkpay.cc' }],
    ['something else', { Origin: 'null' }],
  ])('gives no nonce to a site whose origin is %s', async (_case, headers) => {
    const refusal = await refusalOf(api.withHeaders(headers).get('/v2/auth/nonce'), 400);

    expect(refusal).toMatchObject({ code: 'invalid_request', param: 'origin' });
  });

  it('names what is missing', async () => {
    const refusal = await refusalOf(browser.post('/v2/auth/session', { family: 'eip155' }), 400);

    expect(refusal).toMatchObject({ code: 'invalid_request', param: 'signature' });
  });

  it('limits nonces to 10 in 10 seconds per IP', async () => {
    const caller = api.withHeaders({
      Origin: DASHBOARD_ORIGIN,
      'CF-Connecting-IP': '198.51.100.51',
    });
    const otherIp = api.withHeaders({
      Origin: DASHBOARD_ORIGIN,
      'CF-Connecting-IP': '198.51.100.52',
    });
    for (let sent = 0; sent < 10; sent += 1) {
      await bodyOf(caller.get('/v2/auth/nonce'), 200);
    }

    const limited = await caller.get('/v2/auth/nonce');
    expect(limited.status).toBe(429);
    expect((limited.body as { error: { code: string } }).error.code).toBe('rate_limited');
    const retryAfter = Number(limited.headers['retry-after']);
    expect(retryAfter).toBeGreaterThanOrEqual(1);
    expect(retryAfter).toBeLessThanOrEqual(10);

    await bodyOf(otherIp.get('/v2/auth/nonce'), 200);
  });

  it('refuses nonce requests with 503 when Valkey cannot count them', async () => {
    vi.spyOn(api.redis, 'eval').mockRejectedValue(new Error('Connection is closed.'));

    expect((await refusalOf(browser.get('/v2/auth/nonce'), 503)).code).toBe('service_unavailable');
  });

  describe('a session', () => {
    it('ends when its owner signs out, and no other one does', async () => {
      const first = await api.signIn();
      const second = await api.signIn(first.account);

      expect((await first.delete('/v2/auth/session')).status).toBe(204);

      expect((await first.get('/v2/merchants/me')).status).toBe(401);
      expect((await refusalOf(second.get('/v2/merchants/me'), 403)).code).toBe('no_merchant');
    });

    it('works only on the site it was made for', async () => {
      const { token } = await api.signIn();
      const elsewhere = api.withHeaders({
        Origin: 'https://evil.example',
        Authorization: `Bearer ${token}`,
      });

      expect((await elsewhere.get('/v2/merchants/me')).status).toBe(401);
    });
  });
});
