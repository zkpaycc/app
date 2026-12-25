import { generateKeyPairSync, sign, type KeyObject } from 'node:crypto';
import { formatSolanaAddress } from '@zkpay/sdk/solana';
import { describe, expect, it } from 'vitest';
import { RegistryProvider } from '../registry.js';
import { buildSolanaSignInText } from './solana-sign-in.js';
import { solanaChainFamily } from './solana.js';

const MAINNET = 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp';
const DEVNET = 'solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1';
const NONCE = 'abcdefgh12345678';
const REFUSED = { status: 401, code: 'siwe_invalid' };

const { auth } = solanaChainFamily;
const registry = new RegistryProvider().client;

function newWallet(): { readonly address: string; readonly key: KeyObject } {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const spki = publicKey.export({ type: 'spki', format: 'der' });
  return { address: formatSolanaAddress(spki.subarray(-32)), key: privateKey };
}

const base64 = (text: string): string => Buffer.from(text).toString('base64');
const signWith = (key: KeyObject, text: string): string =>
  sign(null, Buffer.from(text), key).toString('base64');

describe('signing in with a Solana wallet', () => {
  const wallet = newWallet();
  const { stored, responseExtra } = auth.issueSignInChallenge({
    nonce: NONCE,
    origin: 'https://app.example.com',
    domain: 'app.example.com',
    issuedAtIso: '2026-01-01T00:00:00Z',
    nowMs: 0,
    address: wallet.address,
    nodeEnv: 'production',
    registry,
  });

  function signIn(
    body: Record<string, unknown>,
    nodeEnv = 'production',
    enabledNetworks = [MAINNET],
  ) {
    return auth.verifySignIn({
      stored,
      nonce: NONCE,
      body,
      nodeEnv,
      enabledNetworks,
      registry,
      getPool: () => undefined,
    });
  }

  const text = buildSolanaSignInText(responseExtra?.input ?? expect.unreachable());
  const signedBy = (key: KeyObject, signed = text): Record<string, unknown> => ({
    signed_message: base64(signed),
    signature: signWith(key, signed),
  });

  it('shows the wallet what it signs', () => {
    expect(text).toBe(
      [
        'app.example.com wants you to sign in with your Solana account:',
        wallet.address,
        '',
        'Sign in to zkpay.',
        '',
        'URI: https://app.example.com',
        'Version: 1',
        'Chain ID: mainnet',
        `Nonce: ${NONCE}`,
        'Issued At: 2026-01-01T00:00:00Z',
      ].join('\n'),
    );
  });

  it('takes the signature of the wallet', async () => {
    expect(await signIn(signedBy(wallet.key))).toEqual({
      account: `${MAINNET}:${wallet.address}`,
      family: 'solana',
      address: wallet.address,
      chain: MAINNET,
      wallet: 'eoa',
    });
  });

  it('is on a testnet outside of production', async () => {
    const networks = [MAINNET, DEVNET];

    expect(await signIn(signedBy(wallet.key), 'development', networks)).toMatchObject({
      chain: DEVNET,
    });
  });

  it.each([
    ['of another wallet', signedBy(newWallet().key)],
    ['of another text', signedBy(wallet.key, `${text}!`)],
    ['that is too short', { ...signedBy(wallet.key), signature: base64('short') }],
    ['that is missing', { signed_message: base64(text) }],
    ['next to another text', { ...signedBy(wallet.key), signed_message: base64(`${text}!`) }],
  ])('refuses a signature %s', async (_, body) => {
    await expect(async () => signIn(body)).rejects.toMatchObject(REFUSED);
  });

  it('needs the address before it makes a message', () => {
    expect(() =>
      auth.issueSignInChallenge({
        nonce: NONCE,
        origin: '',
        domain: '',
        issuedAtIso: '',
        nowMs: 0,
        nodeEnv: 'production',
        registry,
      }),
    ).toThrow('Query parameter "address" is required for solana sign-in.');
  });

  it('finds the nonce in the request', () => {
    expect(auth.extractSignInNonce({ nonce: NONCE })).toBe(NONCE);
    expect(() => auth.extractSignInNonce({ nonce: '' })).toThrow('Sign-in failed');
    expect(() => auth.extractSignInNonce({})).toThrow('Sign-in failed');
  });

  it('checks a signed text against the key', async () => {
    const check = (address: string, signature: string): Promise<boolean> =>
      auth.verifyTextSignature({ address, text: 'remove a wallet', signature });

    expect(await check(wallet.address, signWith(wallet.key, 'remove a wallet'))).toBe(true);
    expect(await check(wallet.address, signWith(wallet.key, 'add a wallet'))).toBe(false);
    expect(await check('no address', signWith(wallet.key, 'remove a wallet'))).toBe(false);
  });
});
