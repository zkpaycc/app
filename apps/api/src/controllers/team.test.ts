import { createHash } from 'node:crypto';
import { canonicalizeJcs } from '@app/domain';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  DASHBOARD_ORIGIN,
  bodyOf,
  inHeaders,
  refusalOf,
  startApi,
  type Body,
  type TestApi,
  type TestMerchant,
  type TestSession,
} from '../../../../test/api.js';

const UNKNOWN_ID = '00000000-0000-4000-8000-00000000dead';

interface TeamWallet {
  readonly id: string;
  readonly address: string;
  readonly role: string;
}

describe('the team of a merchant', () => {
  let api: TestApi;
  let merchant: TestMerchant;

  beforeAll(async () => {
    api = await startApi();
  });

  beforeEach(async () => {
    merchant = await api.openMerchant();
  });

  afterAll(async () => {
    await api.close();
  });

  const listTeam = async ({ owner } = merchant): Promise<TeamWallet[]> => {
    const { data } = await bodyOf<{ data: TeamWallet[] }>(
      owner.get('/v2/merchants/me/wallets'),
      200,
    );
    return data;
  };

  const askToInvite = (params: Body) =>
    merchant.owner.post('/v2/auth/actions', { action: 'wallet.link', params });

  const invite = async (address: string, { owner } = merchant) => {
    const params = { family: 'eip155', address };
    const { invite: created } = await bodyOf<{ invite: { id: string; accept_url: string } }>(
      owner.post('/v2/merchants/me/wallets', {
        ...params,
        ...(await owner.sign('wallet.link', params)),
      }),
      201,
    );
    return created;
  };

  const readInvite = (invited: TestSession, id: string) =>
    bodyOf<{ text: string }>(invited.get(`/v2/wallet-invites/${id}`), 200);

  const accept = async (invited: TestSession, id: string, signature?: string) => {
    const { text } = await readInvite(invited, id);
    return invited.post(`/v2/wallet-invites/${id}/accept`, {
      signature: signature ?? (await invited.account.signMessage({ message: text })),
    });
  };

  const remove = async (id: string, { owner } = merchant) => {
    const signed = await owner.sign('wallet.remove', { wallet_id: id });
    return owner.delete(`/v2/merchants/me/wallets/${id}`).set(inHeaders(signed));
  };

  const findStaff = async (team = merchant): Promise<TeamWallet> => {
    const staff = (await listTeam(team)).find(({ role }) => role === 'staff');
    if (staff === undefined) throw new Error('This merchant has no staff');
    return staff;
  };

  describe('an invite', () => {
    let invited: TestSession;

    beforeEach(async () => {
      invited = await api.signIn();
    });

    it('lets the wallet join as staff', async () => {
      const { id, accept_url: acceptUrl } = await invite(invited.account.address.toLowerCase());
      expect(acceptUrl).toBe(`${DASHBOARD_ORIGIN}/settings/team/accept?invite=${id}`);

      const joined = await accept(invited, id);

      expect(joined.status).toBe(201);
      expect(joined.body).toMatchObject({
        family: 'eip155',
        address: invited.account.address,
        verified_chain: null,
        role: 'staff',
      });
      expect(await listTeam()).toEqual([
        expect.objectContaining({ address: merchant.owner.account.address, role: 'owner' }),
        joined.body,
      ]);
      expect((await invited.get('/v2/merchants/me')).body).toMatchObject({
        id: merchant.id,
        role: 'staff',
      });
    });

    it('tells the invited wallet who invites it, and what it will sign', async () => {
      const { id } = await invite(invited.account.address);

      const received = await bodyOf<{ text: string }>(
        invited.get(`/v2/wallet-invites/${id}`),
        200,
      );

      expect(received).toMatchObject({
        id,
        merchant: { id: merchant.id, display_name: 'Acme Ltd' },
        role: 'staff',
      });
      expect(received.text.split('\n').slice(0, 7)).toEqual([
        'zkpay: join merchant',
        '',
        `Merchant: Acme Ltd (${merchant.id})`,
        `Origin: ${DASHBOARD_ORIGIN}`,
        `Wallet: ${invited.account.address} (eip155)`,
        'Role: staff',
        `Invited by: ${merchant.owner.account.address}`,
      ]);
    });

    it('is hidden from every other wallet, and stays good when one tries it', async () => {
      const { id } = await invite(invited.account.address);
      const stranger = await api.signIn();

      expect((await stranger.get(`/v2/wallet-invites/${id}`)).status).toBe(404);
      const answer = await stranger.post(`/v2/wallet-invites/${id}/accept`, { signature: '0x00' });
      expect(answer.status).toBe(404);

      expect((await accept(invited, id)).status).toBe(201);
    });

    it('stays good after a signature that is wrong', async () => {
      const { id } = await invite(invited.account.address);
      const wrong = await invited.account.signMessage({ message: 'something else' });

      expect((await accept(invited, id, wrong)).status).toBe(403);

      expect((await accept(invited, id)).status).toBe(201);
    });

    it('lets the wallet join once when it is accepted twice at the same time', async () => {
      const { id } = await invite(invited.account.address);

      const answers = await Promise.all([accept(invited, id), accept(invited, id)]);

      expect(answers.filter(({ status }) => status === 201)).toHaveLength(1);
      expect(await listTeam()).toHaveLength(2);
    });

    it('lets two wallets join that are invited at the same time', async () => {
      const second = await api.signIn();

      const invites = await Promise.all([
        invite(invited.account.address),
        invite(second.account.address),
      ]);
      await Promise.all([accept(invited, invites[0].id), accept(second, invites[1].id)]);

      expect((await listTeam()).map(({ role }) => role)).toEqual(['owner', 'staff', 'staff']);
    });

    it('does not let a wallet join two merchants', async () => {
      const other = await api.openMerchant();
      const [first, second] = [
        await invite(invited.account.address),
        await invite(invited.account.address, other),
      ];
      await accept(invited, first.id);

      const refusal = await refusalOf(
        invited.post(`/v2/wallet-invites/${second.id}/accept`, {
          signature: await invited.account.signMessage({
            message: (await readInvite(invited, second.id)).text,
          }),
        }),
        409,
      );

      expect(refusal.code).toBe('wallet_already_linked');
      expect(await listTeam(other)).toHaveLength(1);
    });

    it('is kept with what the wallet signed', async () => {
      const { id } = await invite(invited.account.address);
      await accept(invited, id);

      const [kept] = await api.dataSource.query<{ params: unknown; hash: string; text: string }[]>(
        `SELECT a.params, encode(a.params_hash, 'hex') AS hash, a.signed_text AS text
         FROM merchant_wallets w JOIN merchant_actions a ON a.id = w.joined_action_id
         WHERE w.address = $1`,
        [invited.account.address.toLowerCase()],
      );

      const params = { invite_id: id, role: 'staff' };
      expect(kept).toMatchObject({
        params,
        hash: createHash('sha256').update(canonicalizeJcs(params)).digest('hex'),
        text: expect.stringContaining('zkpay: join merchant') as string,
      });
    });

    it.each([
      ['a wallet that already works for a merchant', () => merchant.owner.account.address, 409, 'address'],
      ['something that is not an address', () => '0x1234', 400, 'address'],
    ])('is refused before the owner signs for %s', async (_case, address, status) => {
      const refusal = await refusalOf(
        askToInvite({ family: 'eip155', address: address() }),
        status,
      );

      expect(refusal.message).not.toBe('');
    });

    it.each([
      ['another owner', { role: 'owner' }, 'params.role'],
      ['a family that cannot sign in', { family: 'near' }, 'params.family'],
    ])('is refused for %s', async (_case, change, param) => {
      const params = { family: 'eip155', address: invited.account.address, ...change };

      expect(await refusalOf(askToInvite(params), 422)).toMatchObject({ param });
    });
  });

  describe('removing a wallet', () => {
    it('takes away its access at once', async () => {
      const staff = await api.addStaff(merchant);

      expect((await remove((await findStaff()).id)).status).toBe(204);

      expect((await refusalOf(staff.get('/v2/merchants/me'), 403)).code).toBe('no_merchant');
      expect(await listTeam()).toHaveLength(1);
    });

    it('lets it be invited again', async () => {
      const staff = await api.addStaff(merchant);
      await remove((await findStaff()).id);

      const { id } = await invite(staff.account.address);

      expect((await accept(staff, id)).status).toBe(201);
    });

    it('leaves it no way back with the invite it came with', async () => {
      const staff = await api.signIn();
      const { id } = await invite(staff.account.address);
      const { text } = await readInvite(staff, id);
      const signature = await staff.account.signMessage({ message: text });
      const join = () => staff.post(`/v2/wallet-invites/${id}/accept`, { signature });
      await bodyOf(join(), 201);
      await remove((await findStaff()).id);

      expect((await join()).status).toBe(404);
    });

    it('is refused for the owner', async () => {
      const [owner] = await listTeam();

      const refusal = await refusalOf(
        merchant.owner.post('/v2/auth/actions', {
          action: 'wallet.remove',
          params: { wallet_id: owner?.id },
        }),
        409,
      );

      expect(refusal.code).toBe('owner_not_removable');
    });

    it("is refused for another merchant's wallet, which keeps its access", async () => {
      const other = await api.openMerchant();
      const staff = await api.addStaff(other);
      const { id } = await findStaff(other);

      const asked = merchant.owner.post('/v2/auth/actions', {
        action: 'wallet.remove',
        params: { wallet_id: id },
      });
      await bodyOf(asked, 404);
      await bodyOf(merchant.owner.delete(`/v2/merchants/me/wallets/${id}`), 404);

      expect((await staff.get('/v2/merchants/me')).status).toBe(200);
    });

    it('happens once when it is sent twice at the same time', async () => {
      await api.addStaff(merchant);
      const { id } = await findStaff();

      const answers = await Promise.all([remove(id), remove(id)]);

      expect(answers.map(({ status }) => status).sort()).toEqual([204, 404]);
    });

    it('and removing another one at the same time both last', async () => {
      await api.addStaff(merchant);
      await api.addStaff(merchant);
      const staff = (await listTeam()).filter(({ role }) => role === 'staff');

      await Promise.all(staff.map(({ id }) => remove(id)));

      expect((await listTeam()).map(({ role }) => role)).toEqual(['owner']);
    });

    it.each([
      ['an unknown wallet', UNKNOWN_ID, 404],
      ['something that is not an id', 'me', 400],
    ])('is refused for %s', async (_case, id, status) => {
      expect((await merchant.owner.delete(`/v2/merchants/me/wallets/${id}`)).status).toBe(status);
    });
  });
});
