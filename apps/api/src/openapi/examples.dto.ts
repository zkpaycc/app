import { buildSolanaSignInText, type SolanaSignInInput } from '@app/chain';
import {
  renderEvent,
  type PayerPaymentProjection,
  type PayerSettlementProjection,
  type PayerTransferProjection,
} from '@app/domain';

const NETWORK = 'eip155:84532';
const USDC = `${NETWORK}/erc20:0x036CbD53842c5426634e7929541eC2318f3dCF7e`;
const ZKPAY_WALLET = '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266';

export const SITE = 'https://app.zkpay.cc';
export const OWNER_WALLET = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8';
export const STAFF_WALLET = '0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC';
export const DESTINATION_WALLET = '0x1111111111111111111111111111111111111111';
export const SIGNED_IN_ACCOUNT = `${NETWORK}:${OWNER_WALLET.toLowerCase()}`;

export const ACCOUNT = {
  id: '7f3c2a9e-1b4d-4c8a-9e2f-5d6b7a8c9d0e',
  display_name: 'Acme Ltd',
  owner_wallet: `eip155:${OWNER_WALLET}`,
  created_at: '2026-12-27T09:00:00Z',
} as const;

const SIGN_IN_NONCE = '4aacebedb258e2151e6e108f2b373e28';
const SIGN_IN_TIME = '2026-12-27T08:58:10Z';

export const SOLANA_SIGN_IN: SolanaSignInInput = {
  domain: 'app.zkpay.cc',
  address: 'E1nCh2yEu9rT6ynChtjUwxUuUWJBywec9NhYPAscDq7a',
  statement: 'Sign in to zkpay.',
  uri: SITE,
  version: '1',
  chainId: 'mainnet',
  nonce: SIGN_IN_NONCE,
  issuedAt: SIGN_IN_TIME,
};

export const SIGN_IN = {
  nonce: SIGN_IN_NONCE,
  nonce_expires_at: '2026-12-27T09:03:10Z',
  eip155_message: [
    'app.zkpay.cc wants you to sign in with your Ethereum account:',
    OWNER_WALLET,
    '',
    'Sign in to zkpay.',
    '',
    `URI: ${SITE}`,
    'Version: 1',
    'Chain ID: 84532',
    `Nonce: ${SIGN_IN_NONCE}`,
    'Issued At: 2026-12-27T08:58:10.000Z',
  ].join('\n'),
  eip155_signature:
    '0x6b16ee7160d31b5e699b640b9cdb468e9e450678904477b4547c617d3ea6449800e6974d819b7d80f93c2a81f68048a709072a66e8886fddd24c247dcb0d4d0c1b',
  solana_signed_message: Buffer.from(buildSolanaSignInText(SOLANA_SIGN_IN)).toString('base64'),
  sui_text: [
    'app.zkpay.cc wants you to sign in with your Sui account:',
    '0xe081e53c95f7abfa69658c9812a93883b2207a81de27cb069669efd6b7f05d7d',
    '',
    'Sign in to zkpay.',
    '',
    `URI: ${SITE}`,
    'Version: 1',
    'Chain ID: mainnet',
    `Nonce: ${SIGN_IN_NONCE}`,
    `Issued At: ${SIGN_IN_TIME}`,
  ].join('\n'),
  token: 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9...',
  token_expires_at: '2026-12-27T20:58:30Z',
} as const;

const CHANGE_NONCE = 'a38caa2e82d26142e6ec0f4bda813be4';

export const SIGNED_CHANGE = {
  nonce: CHANGE_NONCE,
  text: [
    'zkpay: add a destination',
    '',
    `Merchant: ${ACCOUNT.display_name} (${ACCOUNT.id})`,
    `Origin: ${SITE}`,
    'Mode: test',
    'Network: Base Sepolia (eip155:84532)',
    `New destination: ${DESTINATION_WALLET}`,
    'Applies to: new ids only; issued ids keep paying their own destination',
    `Nonce: ${CHANGE_NONCE}`,
    'Issued At: 2026-12-27T09:04:30Z',
  ].join('\n'),
  signature:
    '0x93771c34bda03d756cfd52e231311136c24f3795e50ba595214164330ccab56654b4999a545be2c670190a2207055e2028caff5743a6a7bfa5e3349fb9a0379b1b',
  expires_at: '2026-12-27T09:09:30Z',
} as const;

export const DESTINATION = {
  id: '0b6f7c1e-3a2d-4e5f-8a9b-1c2d3e4f5a6b',
  network: NETWORK,
  livemode: false,
  destination: `${NETWORK}:${DESTINATION_WALLET}`,
  change_id: 'd41a6f83-2b7c-4e95-b8d0-3c9e5f1a7b62',
  event_id: 'evt_01MAVBXZSCBT9T1NXZ1XN5YJV0',
  created_at: '2026-12-27T09:05:00Z',
  retired_at: '2026-12-31T16:00:00Z',
  retire_change_id: '5bfe64eb-6900-42db-ae75-3a121ac00a2b',
} as const;

export const NEW_DESTINATION = { networks: [NETWORK], destination: DESTINATION_WALLET } as const;

export const API_KEY = {
  id: '2c5e8a17-6d4f-4b3a-9c1e-8f7a6b5c4d3e',
  name: 'Shop server',
  key: 'zk_test_Ab3dE6gH_...',
  prefix: 'Ab3dE6gH',
  scopes: ['payments:read', 'payments:write'],
  created_at: '2026-12-27T09:10:00Z',
  last_used_at: '2026-12-30T15:20:00Z',
} as const;

export const WEBHOOK_ENDPOINT = {
  id: '9e7d4a52-1c3b-4f0e-8d2a-5b6c7d8e9f01',
  url: 'https://shop.example/webhooks/zkpay',
  types: ['payment.confirmed', 'payment.forwarded'],
  created_at: '2026-12-27T09:15:00Z',
} as const;

export const PING = {
  id: 'evt_01MAVCJ4DXDBH6JSH15EQVGR3A',
  created_at: '2026-12-27T09:16:00Z',
} as const;

const INVITE_ID = 'w7r4xn_3qpP9-BmTGcaE9A';

export const INVITE = {
  id: INVITE_ID,
  accept_url: `${SITE}/settings/team/accept?invite=${INVITE_ID}`,
  text: [
    'zkpay: join merchant',
    '',
    `Merchant: ${ACCOUNT.display_name} (${ACCOUNT.id})`,
    `Origin: ${SITE}`,
    `Wallet: ${STAFF_WALLET} (eip155)`,
    'Role: staff',
    `Invited by: ${OWNER_WALLET}`,
    'Nonce: bbddacd901173c61686624665d3d0d5f',
    'Issued At: 2026-12-27T09:55:00Z',
  ].join('\n'),
  signature:
    '0x874772d43ef1f8050ddf48dd51a31ebabd2c7701f20ac4acbf9f182b0042e26c5b3f044d46d69e64ec119c76edd6f065ab079b9bdf05d903f369da0fef27e5491b',
  expires_at: '2026-12-28T09:55:00.000Z',
} as const;

export const TEAM_WALLET = {
  id: '5b9f0d26-8e31-47ac-a6f4-1d2c3b4a5968',
  added_at: '2026-12-27T10:00:00Z',
} as const;

export const TRANSFER = {
  network: NETWORK,
  tx_hash: '0x5e1d3a76fbf824220eafc8c79ad578ad2b67d01b0c2425e2ac88d8e1ab5e6e2c',
  source: 'log:12',
  asset: USDC,
  amount: '10000000',
  from: `${NETWORK}:0x2222222222222222222222222222222222222222`,
  status: 'confirmed',
  block_number: '78611127',
  block_time: '2026-12-30T15:21:34Z',
  match: 'expected',
} as const satisfies PayerTransferProjection;

export const FORWARD = {
  network: NETWORK,
  tx_hash: '0x91c7d2f04b8e6a35c1d9e07f2a4b6c8d0e1f3a5b7c9d1e2f4a6b8c0d2e4f6a81',
  asset: USDC,
  merchant_amount: '9950000',
  fee_amount: '50000',
  kind: 'swept',
  swept_by: ZKPAY_WALLET,
  block_time: '2026-12-30T15:23:30Z',
} as const satisfies PayerSettlementProjection;

export const PAYMENT = {
  id: 'zkpay1qgqszqcpfg6pfnsqyu0sgwy7dgsty28mws8wn4w8730tq9q3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyd3627ehlpggldhwt28aa04udl8qy2qxm9a2wzzc4pxvd88j225rmprrreaealqyqucj6qqfgn0wj',
  digest: 'b8d6c3bb180f42e1772477b47138a70d129d118b8bd04759ffce22bf494dd85e',
  ref: 'Q3BC7-ERR1X',
  scheme: 'eip155/1',
  network: NETWORK,
  anchor: `${NETWORK}:0xcE00271F04389E6A20b228Fb740EE9d5c7f45EB0`,
  destination: `${NETWORK}:${DESTINATION_WALLET}`,
  deposit_address: '0x3D48e63483705D78F8D5bbe44bEb35757bc19aBB',
  asset: USDC,
  amount: '10000000',
  quote_expiry: null,
  kind: 'single',
  livemode: false,
  status: 'paid',
  amount_status: 'paid',
  settlement_status: 'forwarded',
  destination_retired_at: null,
  tolerance_bps: 100,
  received: { confirmed: '10000000', pending: '0' },
  transfers: [TRANSFER],
  settlements: [FORWARD],
  exceptions: [],
  metadata: { order: '4411' },
  redirect_url: 'https://shop.example/thanks',
  created_at: '2026-12-30T15:20:00Z',
  sequence: 4,
} as const satisfies PayerPaymentProjection;

export const CHECKOUT = {
  checkout_url: `https://pay.zkpay.cc/p/${PAYMENT.id}`,
  cancel_url: 'https://shop.example/cart',
  return_on: 'detected',
  auto_redirect_seconds: 5,
} as const;

export const PAYMENT_OWNER = {
  reference_id: 'order-4411',
  registered_via: `api_key:${API_KEY.prefix}`,
  resolution: null,
  deliveries_url: `/v2/events?payment=${PAYMENT.id}`,
} as const;

export const CHANNEL = {
  id: 'zkpay1qgqszqcpfg6pfnsqyu0sgwy7dgsty28mws8wn4w8730tq9q3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyv0ckkg3u8vd7w38hg2nzympkxxqy2qxm9a2wzzc4pxvd88j225rmprrreaealq6ypgdn',
  ref: 'MR7D8-7H883',
  reference_id: 'Counter 1',
  created_at: '2026-12-30T16:00:00Z',
} as const;

const EVENT_ID = 'evt_01MB3RVWJDD65SPFN87PB3KPRC';
const EVENT_TYPE = 'payment.forwarded';
const EVENT_TIME = '2026-12-30T15:24:58Z';

export const EVENT = {
  id: EVENT_ID,
  type: EVENT_TYPE,
  created_at: EVENT_TIME,
  delivery_id: `${EVENT_ID}:${WEBHOOK_ENDPOINT.id}`,
  attempted_at: '2026-12-30T15:24:59Z',
  signer_address: ZKPAY_WALLET,
  body: new TextDecoder().decode(
    renderEvent({
      id: EVENT_ID,
      type: EVENT_TYPE,
      createdAt: new Date(EVENT_TIME),
      data: { payment: PAYMENT, settlement: FORWARD },
    }),
  ),
} as const;

export const PAYMENT_WARNING = {
  code: 'below_sweep_threshold',
  message:
    "amount 500000 is below 1000000, the least that is forwarded automatically. Amounts are in the asset's smallest unit. A payment this small waits at its address until more arrives or you forward it yourself.",
} as const;

export const REFUSAL = {
  code: 'invalid_id',
  message: 'Payment ID must not mix upper and lower case',
  param: 'id',
  request_id: 'req_01MB3RHANXDPDPND84JG3C0TGB',
  details: { reason: 'ID_TEXT_CASE' },
} as const;
