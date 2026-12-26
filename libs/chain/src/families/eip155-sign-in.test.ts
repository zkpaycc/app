import { ApiDomainError } from '@app/domain';
import { privateKeyToAccount } from 'viem/accounts';
import { createSiweMessage } from 'viem/siwe';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { startJsonRpcServer, type JsonRpcTestServer } from '../../../../test/json-rpc-server.js';
import { RpcProviderPool } from '../provider-pool.js';
import { RegistryProvider } from '../registry.js';
import { parseRpcConfigJson } from '../rpc-config.js';
import { eip155ChainFamily } from './eip155.js';

const NETWORK = 'eip155:8453';
const ORIGIN = 'https://app.example.com';
const NONCE = 'abcdefgh12345678';
const ISSUED_AT = new Date('2026-01-01T00:00:00Z');
const OWNER = privateKeyToAccount(`0x${'11'.repeat(32)}`);
const CONTRACT_WALLET = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
const CONTRACT_SIGNATURE = `0x${'ab'.repeat(130)}`;
const REFUSED = {
  status: 401,
  code: 'siwe_invalid',
  message: 'Sign-in failed. Request a new sign-in message.',
};
const NOBODY_KNOWS = { status: 503, code: 'service_unavailable', retryAfterSeconds: 5 };

const { auth } = eip155ChainFamily;
const registry = new RegistryProvider().client;

describe('signing in with an EVM wallet', () => {
  let first: JsonRpcTestServer;
  let second: JsonRpcTestServer;
  let pool: RpcProviderPool;

  beforeEach(async () => {
    [first, second] = await Promise.all([startJsonRpcServer(), startJsonRpcServer()]);
    const { networks } = parseRpcConfigJson(
      JSON.stringify({
        networks: {
          [NETWORK]: [
            { name: 'first', url: first.url },
            { name: 'second', url: second.url },
          ],
        },
      }),
    );
    pool = new RpcProviderPool({ network: NETWORK, providers: networks[NETWORK] ?? [] });
    vi.useFakeTimers({ toFake: ['Date'], now: ISSUED_AT });
  });

  afterEach(() => {
    vi.useRealTimers();
    first.close();
    second.close();
  });

  function newMessage(changes: Partial<Parameters<typeof createSiweMessage>[0]> = {}): string {
    return createSiweMessage({
      address: OWNER.address,
      chainId: 8453,
      domain: 'app.example.com',
      nonce: NONCE,
      uri: ORIGIN,
      version: '1',
      issuedAt: ISSUED_AT,
      ...changes,
    });
  }

  function signIn(message: string, signature: string): ReturnType<typeof auth.verifySignIn> {
    return auth.verifySignIn({
      stored: { family: 'eip155', origin: ORIGIN, t: ISSUED_AT.getTime() },
      nonce: NONCE,
      body: { message, signature },
      nodeEnv: 'production',
      enabledNetworks: [NETWORK, 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp'],
      registry,
      getPool: (network) => (network === NETWORK ? pool : undefined),
    });
  }

  const signInWithKey = async (message: string): ReturnType<typeof signIn> =>
    signIn(message, await OWNER.signMessage({ message }));

  it('takes the signature of a key without asking the chain', async () => {
    const address = OWNER.address.toLowerCase();

    expect(await signInWithKey(newMessage())).toEqual({
      account: `${NETWORK}:${address}`,
      family: 'eip155',
      address,
      chain: NETWORK,
      wallet: 'eoa',
    });
    expect([...first.requests, ...second.requests]).toEqual([]);
  });

  it('tells when the wallet wants the session to end', async () => {
    const expirationTime = new Date('2026-01-01T01:00:00Z');

    expect(await signInWithKey(newMessage({ expirationTime }))).toMatchObject({ expirationTime });
  });

  it.each([
    ['another nonce', newMessage({ nonce: 'ijklmnop12345678' })],
    ['another domain', newMessage({ domain: 'evil.example.com' })],
    ['a URI of another site', newMessage({ uri: 'https://evil.example.com' })],
    ['a URI that is none', newMessage().replace(`URI: ${ORIGIN}`, 'URI: nonsense')],
    ['another scheme', newMessage({ scheme: 'http' })],
    ['another version', newMessage().replace('Version: 1', 'Version: 2')],
    ['no time', newMessage().replace(/\nIssued At: .*/, '')],
    ['an end that has passed', newMessage({ expirationTime: ISSUED_AT })],
    ['a start that is still to come', newMessage({ notBefore: new Date('2026-01-01T00:00:01Z') })],
    ['a time before the nonce', newMessage({ issuedAt: new Date('2025-12-31T23:58:59Z') })],
    ['a time that is still to come', newMessage({ issuedAt: new Date('2026-01-01T00:01:01Z') })],
    ['no structure at all', 'let me in'],
  ])('refuses a message with %s', async (_, message) => {
    await expect(signInWithKey(message)).rejects.toMatchObject(REFUSED);
  });

  it('allows a minute between the clock of the wallet and ours', async () => {
    const early = newMessage({ issuedAt: new Date('2025-12-31T23:59:00Z') });
    const late = newMessage({ issuedAt: new Date('2026-01-01T00:01:00Z') });

    await expect(signInWithKey(early)).resolves.toMatchObject({ wallet: 'eoa' });
    await expect(signInWithKey(late)).resolves.toMatchObject({ wallet: 'eoa' });
  });

  it('refuses a chain that is not enabled', async () => {
    await expect(signInWithKey(newMessage({ chainId: 1 }))).rejects.toMatchObject({
      status: 401,
      code: 'siwe_chain_unsupported',
      message: 'Chain 1 is not enabled for sign-in.',
    });
  });

  describe('that is a contract', () => {
    const message = newMessage({ address: CONTRACT_WALLET });
    const answerWith = (server: JsonRpcTestServer, result: string): void => {
      server.answers = { eth_call: { result } };
    };

    it('asks the contract', async () => {
      answerWith(first, '0x01');

      expect(await signIn(message, CONTRACT_SIGNATURE)).toMatchObject({
        address: CONTRACT_WALLET.toLowerCase(),
        wallet: 'contract',
      });
    });

    it('refuses what the contract refuses', async () => {
      answerWith(first, '0x00');

      await expect(signIn(message, CONTRACT_SIGNATURE)).rejects.toMatchObject(REFUSED);
    });

    it('refuses a signature that makes the contract fail', async () => {
      first.answers = { eth_call: { error: { code: 3, message: 'execution reverted' } } };

      await expect(signIn(message, CONTRACT_SIGNATURE)).rejects.toMatchObject(REFUSED);
      expect(second.requests).toEqual([]);
    });

    it('asks the next provider when the first one is down', async () => {
      first.refuse = () => ({ status: 503 });
      answerWith(second, '0x01');

      expect(await signIn(message, CONTRACT_SIGNATURE)).toMatchObject({ wallet: 'contract' });
    });

    it('does not call the signature wrong while nobody can check it', async () => {
      first.refuse = () => ({ status: 503 });
      second.refuse = () => ({ status: 503 });

      await expect(signIn(message, CONTRACT_SIGNATURE)).rejects.toMatchObject(NOBODY_KNOWS);
    });
  });

  describe('a signed text', () => {
    const text = 'zkpay: remove a wallet';

    it('is checked against the key', async () => {
      const signature = await OWNER.signMessage({ message: text });
      const check = (signedText: string): Promise<boolean> =>
        auth.verifyTextSignature({ address: OWNER.address, text: signedText, signature });

      expect(await check(text)).toBe(true);
      expect(await check('zkpay: add a wallet')).toBe(false);
    });

    it('is checked by the contract when the wallet is one', async () => {
      first.refuse = () => ({ status: 503 });
      const check = (): Promise<boolean> =>
        auth.verifyTextSignature({
          address: CONTRACT_WALLET,
          text,
          signature: CONTRACT_SIGNATURE,
          pool,
        });

      answerWithAll('0x01');
      expect(await check()).toBe(true);
      answerWithAll('0x00');
      expect(await check()).toBe(false);
      second.refuse = () => ({ status: 503 });
      await expect(check()).rejects.toMatchObject(NOBODY_KNOWS);
    });

    const answerWithAll = (result: string): void => {
      second.answers = { eth_call: { result } };
    };
  });

  describe('a contract wallet that also has a key', () => {
    const isDelegated = (): Promise<boolean> | undefined =>
      auth.canContractWalletMatchEoa?.({
        chain: NETWORK,
        address: OWNER.address,
        reader: eip155ChainFamily.createReader(pool),
      });

    it.each([
      ['0xef0100833589fcd6edb6e08f4c7c32d4f71b54bda02913', true],
      ['0x6080604052', false],
      ['0x', false],
    ])('is known by its code %s: %s', async (result, expected) => {
      first.answers = { eth_getCode: { result } };

      expect(await isDelegated()).toBe(expected);
    });

    it('is not refused while nobody can read its code', async () => {
      first.refuse = () => ({ status: 503 });
      second.refuse = () => ({ status: 503 });

      await expect(isDelegated()).rejects.toMatchObject(NOBODY_KNOWS);
    });
  });

  describe('extractSignInNonce', () => {
    it('finds the nonce of the message', () => {
      expect(auth.extractSignInNonce({ message: newMessage(), signature: '0x' })).toBe(NONCE);
    });

    it.each([
      { message: newMessage() },
      { signature: '0x' },
      { message: 'let me in', signature: '0x' },
      { message: newMessage({ statement: 'a'.repeat(2_048) }), signature: '0x' },
    ])('refuses a request without a proper message and signature', (body) => {
      expect(() => auth.extractSignInNonce(body)).toThrow(ApiDomainError);
    });
  });
});
