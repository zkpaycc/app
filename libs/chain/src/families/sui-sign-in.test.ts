import { Ed25519Keypair } from '@mysten/sui/keypairs/ed25519';
import { describe, expect, it } from 'vitest';
import { RegistryProvider } from '../registry.js';
import { suiChainFamily } from './sui.js';

const NONCE = 'abcdefgh12345678';
const REFUSED = { status: 401, code: 'siwe_invalid' };

const { auth } = suiChainFamily;
const registry = new RegistryProvider().client;

const signWith = async (key: Ed25519Keypair, text: string): Promise<string> =>
  (await key.signPersonalMessage(new TextEncoder().encode(text))).signature;

describe('signing in with a Sui wallet', () => {
  const wallet = Ed25519Keypair.generate();
  const address = wallet.toSuiAddress();
  const { stored, responseExtra } = auth.issueSignInChallenge({
    nonce: NONCE,
    origin: 'https://app.example.com',
    domain: 'app.example.com',
    issuedAtIso: '2026-01-01T00:00:00Z',
    nowMs: 0,
    address,
    nodeEnv: 'production',
    registry,
  });
  const text = responseExtra?.text ?? expect.unreachable();

  function signIn(body: Record<string, unknown>, nodeEnv = 'production') {
    return auth.verifySignIn({
      stored,
      nonce: NONCE,
      body,
      nodeEnv,
      enabledNetworks: ['sui:mainnet', 'sui:testnet'],
      registry,
      getPool: () => undefined,
    });
  }

  it('shows the wallet what it signs', () => {
    expect(text).toBe(
      [
        'app.example.com wants you to sign in with your Sui account:',
        address,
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
    expect(await signIn({ signature: await signWith(wallet, text) })).toEqual({
      account: `sui:mainnet:${address}`,
      family: 'sui',
      address,
      chain: 'sui:mainnet',
      wallet: 'eoa',
    });
  });

  it('is on a testnet outside of production', async () => {
    const signature = await signWith(wallet, text);

    expect(await signIn({ signature }, 'development')).toMatchObject({ chain: 'sui:testnet' });
  });

  it('refuses any other signature', async () => {
    const byAnother = await signWith(Ed25519Keypair.generate(), text);
    const ofAnotherText = await signWith(wallet, `${text}!`);

    await expect(signIn({ signature: byAnother })).rejects.toMatchObject(REFUSED);
    await expect(signIn({ signature: ofAnotherText })).rejects.toMatchObject(REFUSED);
    await expect(signIn({ signature: 'nonsense' })).rejects.toMatchObject(REFUSED);
    await expect(signIn({})).rejects.toMatchObject(REFUSED);
  });

  it('needs the address before it makes a message', () => {
    expect(() =>
      auth.issueSignInChallenge({
        nonce: NONCE,
        origin: '',
        domain: '',
        issuedAtIso: '',
        nowMs: 0,
        address: ' ',
        nodeEnv: 'production',
        registry,
      }),
    ).toThrow('Query parameter "address" is required for sui sign-in.');
  });

  it('checks a signed text against the key', async () => {
    const check = async (of: string, signed: string): Promise<boolean> =>
      auth.verifyTextSignature({
        address: of,
        text: 'remove a wallet',
        signature: await signWith(wallet, signed),
      });

    expect(await check(address, 'remove a wallet')).toBe(true);
    expect(await check(address, 'add a wallet')).toBe(false);
    expect(await check('no address', 'remove a wallet')).toBe(false);
  });
});
