import { CHAIN_FAMILIES, RegistryProvider } from '@app/chain';
import { PaymentEntity, idColumnsOf } from '@app/db';
import { formatPaymentRefWithHyphen } from '@app/domain';
import { decodeId } from '@zkpay/core';
import { recoverMessageAddress } from 'viem';
import { mnemonicToAccount } from 'viem/accounts';
import { parseSiweMessage } from 'viem/siwe';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  bodyOf,
  refusalOf,
  startApi,
  type TestApi,
  type TestSession,
} from '../../../../test/api.js';
import { arrivalAt, paymentOf, recordTransfers, sweepOf } from '../../../../test/payments.js';
import { warningsAbout } from '../payments/warnings.js';
import type { PaymentRequest } from '../schemas/create-payment.js';
import * as examples from './examples.dto.js';

const { ACCOUNT, CHECKOUT, DESTINATION, EVENT, FORWARD, INVITE, PAYMENT, SIGN_IN, TRANSFER } =
  examples;

const PUBLIC_TEST_WORDS = 'test test test test test test test test test test test junk';
const SOMETHING = expect.any(String) as unknown;
const NEW_DESTINATION = { networks: [PAYMENT.network], destination: examples.DESTINATION_WALLET };
const NEW_STAFF = { family: 'eip155', address: examples.STAFF_WALLET, role: 'staff' };

describe('the examples of the API reference', () => {
  let api: TestApi;
  let owner: TestSession;
  let accountId: string;

  beforeAll(async () => {
    api = await startApi();
    const wallet = mnemonicToAccount(PUBLIC_TEST_WORDS, { addressIndex: 1 });
    owner = await api.signIn(wallet, { chainId: 84532 });
    const account = await bodyOf<{ id: string }>(
      owner.post('/v2/merchants', { display_name: ACCOUNT.display_name }),
      201,
    );
    accountId = account.id;
  });

  afterAll(async () => {
    await api.close();
  });

  const askToSign = async (action: string, params: object): Promise<string> => {
    const { text } = await bodyOf<{ text: string }>(
      owner.post('/v2/auth/actions', { action, params }),
      200,
    );
    return text;
  };

  const withoutVariables = (text: string): string =>
    text
      .replace(accountId, ACCOUNT.id)
      .replace(/Nonce: .+/, 'Nonce: <nonce>')
      .replace(/Issued At: .+/, 'Issued At: <time>');

  it('show an account as its owner reads it', async () => {
    expect(await bodyOf(owner.get('/v2/merchants/me'), 200)).toEqual({
      ...ACCOUNT,
      id: accountId,
      role: 'owner',
      account: examples.SIGNED_IN_ACCOUNT,
      created_at: SOMETHING,
    });
  });

  it('show the texts that the wallets of an account sign', async () => {
    const change = await askToSign('destination.set', NEW_DESTINATION);
    const invited = await bodyOf<{ invite: { id: string } }>(
      owner.post('/v2/merchants/me/wallets', {
        ...NEW_STAFF,
        ...(await owner.sign('wallet.link', NEW_STAFF)),
      }),
      201,
    );
    const staff = await api.signIn(mnemonicToAccount(PUBLIC_TEST_WORDS, { addressIndex: 2 }));
    const invite = await bodyOf<{ text: string }>(
      staff.get(`/v2/wallet-invites/${invited.invite.id}`),
      200,
    );

    expect(withoutVariables(examples.SIGNED_CHANGE.text)).toBe(withoutVariables(change));
    expect(withoutVariables(INVITE.text)).toBe(withoutVariables(invite.text));
  });

  it.each([
    ['sign-in', SIGN_IN.eip155_message, SIGN_IN.eip155_signature, examples.OWNER_WALLET],
    [
      'change',
      examples.SIGNED_CHANGE.text,
      examples.SIGNED_CHANGE.signature,
      examples.OWNER_WALLET,
    ],
    ['invite', INVITE.text, INVITE.signature, examples.STAFF_WALLET],
  ] as const)('show the %s with the signature of its wallet', async (_name, message, signature, wallet) => {
    expect(await recoverMessageAddress({ message, signature })).toBe(wallet);
  });

  it('show a sign-in as each network family asks for it', () => {
    const issue = (family: string, address: string) =>
      CHAIN_FAMILIES.get(family)?.auth.issueSignInChallenge({
        nonce: SIGN_IN.nonce,
        origin: examples.SITE,
        domain: new URL(examples.SITE).host,
        issuedAtIso: examples.SOLANA_SIGN_IN.issuedAt,
        nowMs: Date.parse(examples.SOLANA_SIGN_IN.issuedAt),
        address,
        nodeEnv: 'production',
        registry: new RegistryProvider().client,
      }).responseExtra;
    const [, suiWallet = ''] = SIGN_IN.sui_text.split('\n');

    expect(parseSiweMessage(SIGN_IN.eip155_message)).toMatchObject({
      address: examples.OWNER_WALLET,
      nonce: SIGN_IN.nonce,
      uri: examples.SITE,
    });
    expect(issue('solana', examples.SOLANA_SIGN_IN.address)).toEqual({
      input: examples.SOLANA_SIGN_IN,
    });
    expect(issue('sui', suiWallet)).toEqual({ text: SIGN_IN.sui_text });
  });

  it('show what the api answers for the payment, once it is paid and forwarded', async () => {
    const { data } = await bodyOf<{ data: { destination: string }[] }>(
      owner.post('/v2/destinations', {
        ...NEW_DESTINATION,
        ...(await owner.sign('destination.set', NEW_DESTINATION)),
      }),
      201,
    );
    const destination = data[0];
    await bodyOf(
      owner.patch('/v2/merchant/settings', { tolerance_bps: PAYMENT.tolerance_bps }),
      200,
    );
    await bodyOf(
      owner.post('/v2/payments', {
        id: PAYMENT.id,
        deposit_address: PAYMENT.deposit_address,
        reference_id: examples.PAYMENT_OWNER.reference_id,
        metadata: PAYMENT.metadata,
        redirect_url: PAYMENT.redirect_url,
        cancel_url: CHECKOUT.cancel_url,
      }),
      201,
    );
    const payment = await api.dataSource
      .getRepository(PaymentEntity)
      .findOneByOrFail({ digest: Buffer.from(PAYMENT.digest, 'hex') });
    await recordTransfers(
      api.dataSource,
      payment,
      arrivalAt(payment, {
        txHash: TRANSFER.tx_hash,
        source: TRANSFER.source,
        amount: TRANSFER.amount,
        fromAddress: TRANSFER.from,
        blockNumber: TRANSFER.block_number,
        blockTime: new Date(TRANSFER.block_time),
      }),
    );
    await recordTransfers(
      api.dataSource,
      payment,
      sweepOf(payment, {
        txHash: FORWARD.tx_hash,
        amount: FORWARD.merchant_amount,
        feeAmount: FORWARD.fee_amount,
        fromAddress: FORWARD.swept_by,
        blockNumber: String(Number(TRANSFER.block_number) + 1),
        blockTime: new Date(FORWARD.block_time),
      }),
    );

    expect(destination).toMatchObject({ destination: DESTINATION.destination });
    expect(await bodyOf(owner.get(`/v2/payments/${PAYMENT.id}`), 200)).toEqual({
      ...PAYMENT,
      ...CHECKOUT,
      owner: { ...examples.PAYMENT_OWNER, registered_via: SOMETHING },
      created_at: SOMETHING,
      sequence: expect.any(Number) as unknown,
    });
  });

  it('show a payment channel with the short code of its id', () => {
    const channel = decodeId(examples.CHANNEL.id);

    expect(formatPaymentRefWithHyphen(idColumnsOf(channel).ref)).toBe(examples.CHANNEL.ref);
    expect(channel.terms.amount).toBeUndefined();
  });

  it('show an error and a warning in the words of the api', async () => {
    const { code, message, param, details } = examples.REFUSAL;
    const mixedCase = PAYMENT.id.replace('zkpay1q', 'zkpay1Q');
    const small = paymentOf({ amount: '500000', sweepThreshold: '1000000' }) as PaymentEntity;

    expect(await refusalOf(owner.post('/v2/payments', { id: mixedCase }), 400)).toEqual({
      code,
      message,
      param,
      details,
      request_id: expect.stringMatching(/^req_\w{26}$/) as unknown,
    });
    expect(warningsAbout(small, {} as PaymentRequest, null)).toEqual([examples.PAYMENT_WARNING]);
  });

  it('tell one story, in which everything happens in order', () => {
    const times = [
      examples.SOLANA_SIGN_IN.issuedAt,
      ACCOUNT.created_at,
      SIGN_IN.nonce_expires_at,
      DESTINATION.created_at,
      examples.SIGNED_CHANGE.expires_at,
      examples.API_KEY.created_at,
      examples.WEBHOOK_ENDPOINT.created_at,
      examples.PING.created_at,
      examples.TEAM_WALLET.added_at,
      SIGN_IN.token_expires_at,
      INVITE.expires_at,
      PAYMENT.created_at,
      TRANSFER.block_time,
      FORWARD.block_time,
      EVENT.created_at,
      EVENT.attempted_at,
      examples.CHANNEL.created_at,
      DESTINATION.retired_at,
    ].map((time) => Date.parse(time));

    expect(times).toEqual(times.toSorted((a, b) => a - b));
  });
});
