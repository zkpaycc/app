import { randomBytes } from 'node:crypto';
import { MerchantWalletEntity } from '@app/db';
import { concatHex, getAddress, toHex, type Address, type Hex } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { startAnvil, type Anvil } from '../anvil.js';
import {
  WALLET,
  bodyOf,
  openRegistry,
  refusalOf,
  startApi,
  type TestApi,
  type TestMerchant,
  type TestWallet,
} from '../api.js';
import { providerAt, rpcConfigOf } from '../provider-at.js';
import { shouldRunDefaultForkSuite } from './config.js';

const BASE = 'eip155:8453';
const BASE_CHAIN_ID = 8453;

/** ERC-1271: gives the magic value if `ecrecover(hash, v, r, s)` is the owner, and 0 if not. */
function walletCodeOf(owner: Address): Hex {
  return concatHex([
    '0x600435600052',
    '0x60a43560001a602052',
    '0x606435604052',
    '0x608435606052',
    '0x602060806080600060015afa50',
    '0x60805173',
    owner,
    '0x14',
    '0x631626ba7e60e01b02',
    '0x60005260206000f3',
  ]);
}

describe.skipIf(!shouldRunDefaultForkSuite())('a contract wallet', () => {
  const resources = new AsyncDisposableStack();
  let anvil: Anvil;
  let api: TestApi;
  let merchant: TestMerchant;

  beforeAll(async () => {
    anvil = await startAnvil(resources, '--chain-id', String(BASE_CHAIN_ID));
    api = await startApi(
      { RPC_CONFIG_JSON: rpcConfigOf({ [BASE]: [providerAt(anvil.url)] }) },
      openRegistry([BASE]),
    );
    resources.defer(() => api.close());
  });

  beforeEach(async () => {
    merchant = await api.openMerchant([{ network: BASE, destination: WALLET }]);
  });

  afterAll(() => resources.disposeAsync());

  const deployWallet = async (): Promise<TestWallet> => {
    const owner = privateKeyToAccount(generatePrivateKey());
    const address = getAddress(toHex(randomBytes(20)));
    await anvil.client.setCode({ address, bytecode: walletCodeOf(owner.address) });
    return { address, signMessage: owner.signMessage };
  };

  it('signs in, and joins the team of a merchant', async () => {
    const staff = await api.addStaff(merchant, await deployWallet());

    const { data: team } = await bodyOf<{ data: object[] }>(
      staff.get('/v2/merchants/me/wallets'),
      200,
    );
    expect(team).toMatchObject([
      { role: 'owner', verified_chain: null },
      { role: 'staff', verified_chain: BASE },
    ]);
  });

  it.each([
    ['joined on another chain', 'eip155:1'],
    ['joined as a key wallet', null],
  ])('is not the wallet with the same address that %s', async (_case, verifiedChain) => {
    const staff = await api.addStaff(merchant, await deployWallet());
    await api.dataSource
      .getRepository(MerchantWalletEntity)
      .update({ address: staff.account.address.toLowerCase() }, { verifiedChain });

    expect((await refusalOf(staff.get('/v2/merchants/me'), 403)).code).toBe('no_merchant');
  });

  it('joins only with a signature that its contract accepts', async () => {
    const wallet = await deployWallet();
    const invited = { family: 'eip155', address: wallet.address, role: 'staff' };
    const { invite } = await bodyOf<{ invite: { id: string } }>(
      merchant.owner.post('/v2/merchants/me/wallets', {
        ...invited,
        ...(await merchant.owner.sign('wallet.link', invited)),
      }),
      201,
    );
    const session = await api.signIn(wallet);
    const path = `/v2/wallet-invites/${invite.id}`;
    const { text } = await bodyOf<{ text: string }>(session.get(path), 200);
    const accept = async (signer: TestWallet) =>
      session.post(`${path}/accept`, { signature: await signer.signMessage({ message: text }) });

    const stranger = privateKeyToAccount(generatePrivateKey());
    expect((await refusalOf(accept(stranger), 403)).code).toBe('action_signature_invalid');
    await bodyOf(accept(wallet), 201);
  });
});
