import { createHash, createPublicKey, verify as cryptoVerify } from 'node:crypto';
import {
  API_ERROR_CODES,
  ApiDomainError,
  canonicalAccountAddress,
  canonicalizeJcs,
  formatAccountDisplay,
  formatUtcSeconds,
} from '@app/domain';
import { verifyPersonalMessageSignature } from '@mysten/sui/verify';
import { parseSolanaAddress } from '@zkpay/family-solana';
import { parseSuiAddress } from '@zkpay/family-sui';
import {
  createPublicClient,
  http,
  recoverMessageAddress,
  type Address,
  type Hex,
} from 'viem';
import { parseSiweMessage, validateSiweMessage } from 'viem/siwe';

// RFC 8410 SubjectPublicKeyInfo DER prefix for a 32-byte raw Ed25519 public key
const ED25519_SPKI_PREFIX = Uint8Array.from([
  0x30, 0x2a, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x03, 0x21, 0x00,
]);

export interface StoredSignInNonce {
  readonly family: string;
  readonly origin: string;
  readonly t: number; // issued ms
  readonly address?: string;
  readonly input?: SolanaSignInInput;
  readonly text?: string;
}

export interface SolanaSignInInput {
  readonly domain: string;
  readonly address: string;
  readonly statement: string;
  readonly uri: string;
  readonly version: string;
  readonly chainId: string;
  readonly nonce: string;
  readonly issuedAt: string;
}

export interface VerifiedSignInResult {
  readonly account: string; // CAIP-10 with stored canonical address form
  readonly family: string;
  readonly address: string; // stored canonical address form
  readonly chain: string; // CAIP-2
  readonly wallet: 'eoa' | 'contract';
  readonly expirationTime?: Date;
}

export function asText(value: unknown, fallback = ''): string {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return fallback;
}

function hasControlChar(s: string): boolean {
  for (let i = 0; i < s.length; i += 1) {
    const code = s.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

export function assertNoControlChars(value: unknown, fieldPath = 'params'): void {
  if (typeof value === 'string') {
    if (hasControlChar(value)) {
      throw new ApiDomainError(
        400,
        API_ERROR_CODES.invalidRequest,
        `Field "${fieldPath}" must not contain line breaks or control characters.`,
        { param: fieldPath },
      );
    }
    return;
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      assertNoControlChars(value[i], `${fieldPath}[${String(i)}]`);
    }
    return;
  }
  if (typeof value === 'object' && value !== null) {
    for (const [k, v] of Object.entries(value)) {
      assertNoControlChars(v, `${fieldPath}.${k}`);
    }
  }
}

export function buildSolanaSignInText(input: SolanaSignInInput): string {
  return [
    `${input.domain} wants you to sign in with your Solana account:`,
    input.address,
    '',
    input.statement,
    '',
    `URI: ${input.uri}`,
    `Version: ${input.version}`,
    `Chain ID: ${input.chainId}`,
    `Nonce: ${input.nonce}`,
    `Issued At: ${input.issuedAt}`,
  ].join('\n');
}

export function buildSuiSignInText(params: {
  readonly domain: string;
  readonly address: string;
  readonly uri: string;
  readonly chainId: string;
  readonly nonce: string;
  readonly issuedAt: string;
}): string {
  return [
    `${params.domain} wants you to sign in with your Sui account:`,
    params.address,
    '',
    'Sign in to zkpay.',
    '',
    `URI: ${params.uri}`,
    'Version: 1',
    `Chain ID: ${params.chainId}`,
    `Nonce: ${params.nonce}`,
    `Issued At: ${params.issuedAt}`,
  ].join('\n');
}

export function verifyEd25519Signature(
  publicKey32: Uint8Array,
  message: Uint8Array,
  signature64: Uint8Array,
): boolean {
  if (publicKey32.length !== 32 || signature64.length !== 64) {
    return false;
  }
  const spki = new Uint8Array(ED25519_SPKI_PREFIX.length + 32);
  spki.set(ED25519_SPKI_PREFIX, 0);
  spki.set(publicKey32, ED25519_SPKI_PREFIX.length);
  const keyObj = createPublicKey({
    key: Buffer.from(spki),
    format: 'der',
    type: 'spki',
  });
  return cryptoVerify(null, message, keyObj, signature64);
}

/**
 * Verifies an EIP-4361 SIWE sign-in strictly per `AUTH-01` & `AUTH-04`:
 * - Rejects empty expected values before calling viem.
 * - Verifies domain, uri origin, scheme, chainId, version, issuedAt, notBefore, expirationTime.
 * - Distinguishes EOA (including 7702 EOA key) vs ERC-1271/ERC-6492 contract wallet via `recoverMessageAddress`.
 */
export async function verifyEip155SignIn(params: {
  readonly stored: StoredSignInNonce;
  readonly nonce: string;
  readonly message: string;
  readonly signature: string;
  readonly allowedChainIds: ReadonlySet<number>;
  readonly rpcUrlByChainId: ReadonlyMap<number, string>;
  readonly now?: Date;
}): Promise<VerifiedSignInResult> {
  if (
    params.stored.origin.length === 0 ||
    params.nonce.length === 0 ||
    params.message.length === 0 ||
    params.message.length > 2_048
  ) {
    throw new ApiDomainError(
      401,
      API_ERROR_CODES.siweInvalid,
      'Sign-in failed. Request a new sign-in message.',
    );
  }

  let parsed: ReturnType<typeof parseSiweMessage>;
  try {
    parsed = parseSiweMessage(params.message);
  } catch {
    throw new ApiDomainError(
      401,
      API_ERROR_CODES.siweInvalid,
      'Sign-in failed. Request a new sign-in message.',
    );
  }

  const originUrl = new URL(params.stored.origin);
  const expectedDomain = originUrl.host;
  const expectedScheme = originUrl.protocol.replace(/:$/, '');
  const now = params.now ?? new Date();

  if (
    expectedDomain.length === 0 ||
    parsed.address === undefined ||
    parsed.chainId === undefined ||
    parsed.nonce !== params.nonce ||
    parsed.domain !== expectedDomain ||
    parsed.version !== '1' ||
    parsed.uri === undefined ||
    parsed.issuedAt === undefined
  ) {
    throw new ApiDomainError(
      401,
      API_ERROR_CODES.siweInvalid,
      'Sign-in failed. Request a new sign-in message.',
    );
  }

  let parsedUriOrigin: string;
  try {
    parsedUriOrigin = new URL(parsed.uri).origin;
  } catch {
    throw new ApiDomainError(
      401,
      API_ERROR_CODES.siweInvalid,
      'Sign-in failed. Request a new sign-in message.',
    );
  }
  if (parsedUriOrigin !== params.stored.origin) {
    throw new ApiDomainError(
      401,
      API_ERROR_CODES.siweInvalid,
      'Sign-in failed. Request a new sign-in message.',
    );
  }

  const messageScheme = parsed.scheme ?? 'https';
  if (messageScheme !== expectedScheme) {
    throw new ApiDomainError(
      401,
      API_ERROR_CODES.siweInvalid,
      'Sign-in failed. Request a new sign-in message.',
    );
  }

  if (params.allowedChainIds.size > 0 && !params.allowedChainIds.has(parsed.chainId)) {
    throw new ApiDomainError(
      401,
      API_ERROR_CODES.siweChainUnsupported,
      `Chain ${String(parsed.chainId)} is not enabled for sign-in.`,
    );
  }

  const issuedMs = parsed.issuedAt.getTime();
  if (issuedMs < params.stored.t - 60_000 || issuedMs > now.getTime() + 60_000) {
    throw new ApiDomainError(
      401,
      API_ERROR_CODES.siweInvalid,
      'Sign-in failed. Request a new sign-in message.',
    );
  }
  if (parsed.expirationTime !== undefined && parsed.expirationTime.getTime() <= now.getTime()) {
    throw new ApiDomainError(
      401,
      API_ERROR_CODES.siweInvalid,
      'Sign-in failed. Request a new sign-in message.',
    );
  }
  if (parsed.notBefore !== undefined && parsed.notBefore.getTime() > now.getTime() + 60_000) {
    throw new ApiDomainError(
      401,
      API_ERROR_CODES.siweInvalid,
      'Sign-in failed. Request a new sign-in message.',
    );
  }

  // Duplicate check via viem's validator with pinned expected fields
  const validFields = validateSiweMessage({
    message: parsed,
    address: parsed.address,
    domain: expectedDomain,
    nonce: params.nonce,
    scheme: expectedScheme,
    time: now,
  });
  if (!validFields) {
    throw new ApiDomainError(
      401,
      API_ERROR_CODES.siweInvalid,
      'Sign-in failed. Request a new sign-in message.',
    );
  }

  const sigHex = params.signature as Hex;
  const storedAddr = canonicalAccountAddress('eip155', parsed.address);

  // First try direct ECDSA recovery -> proves EOA (or EIP-7702 EOA key) with zero RPC latency
  let walletKind: 'eoa' | 'contract' | null = null;
  try {
    const recovered = await recoverMessageAddress({
      message: params.message,
      signature: sigHex,
    });
    if (recovered.toLowerCase() === storedAddr) {
      walletKind = 'eoa';
    }
  } catch {
    // Non-65-byte ERC-6492 or contract signature falls through to chain verify
  }

  if (walletKind === null) {
    const rpcUrl = params.rpcUrlByChainId.get(parsed.chainId);
    if (rpcUrl === undefined) {
      throw new ApiDomainError(
        401,
        API_ERROR_CODES.siweInvalid,
        'Sign-in failed. Request a new sign-in message.',
      );
    }
    const client = createPublicClient({ transport: http(rpcUrl) });
    const ok = await client
      .verifySiweMessage({
        message: params.message,
        signature: sigHex,
        address: parsed.address,
        domain: expectedDomain,
        nonce: params.nonce,
        scheme: expectedScheme,
        time: now,
      })
      .catch(() => false);
    if (!ok) {
      throw new ApiDomainError(
        401,
        API_ERROR_CODES.siweInvalid,
        'Sign-in failed. Request a new sign-in message.',
      );
    }
    walletKind = 'contract';
  }

  const chain = `eip155:${String(parsed.chainId)}`;
  return {
    account: `${chain}:${storedAddr}`,
    family: 'eip155',
    address: storedAddr,
    chain,
    wallet: walletKind,
    ...(parsed.expirationTime !== undefined ? { expirationTime: parsed.expirationTime } : {}),
  };
}

/**
 * Verifies a Solana CAIP-122 / SIWS sign-in (`AUTH-05`).
 */
export function verifySolanaSignIn(params: {
  readonly stored: StoredSignInNonce;
  readonly signedMessageBase64: string;
  readonly signatureBase64: string;
  readonly solanaCaip2: string;
}): VerifiedSignInResult {
  const input = params.stored.input;
  if (
    input === undefined ||
    input.domain.length === 0 ||
    input.address.length === 0 ||
    input.nonce.length === 0
  ) {
    throw new ApiDomainError(
      401,
      API_ERROR_CODES.siweInvalid,
      'Sign-in failed. Request a new sign-in message.',
    );
  }

  const expectedText = buildSolanaSignInText(input);
  const signedBytes = Uint8Array.from(Buffer.from(params.signedMessageBase64, 'base64'));
  const sigBytes = Uint8Array.from(Buffer.from(params.signatureBase64, 'base64'));
  const signedText = new TextDecoder('utf-8', { fatal: false }).decode(signedBytes);
  if (signedText !== expectedText) {
    throw new ApiDomainError(
      401,
      API_ERROR_CODES.siweInvalid,
      'Sign-in failed. Request a new sign-in message.',
    );
  }

  let pubBytes: Uint8Array;
  try {
    pubBytes = parseSolanaAddress(input.address);
  } catch {
    throw new ApiDomainError(
      401,
      API_ERROR_CODES.siweInvalid,
      'Sign-in failed. Request a new sign-in message.',
    );
  }

  if (!verifyEd25519Signature(pubBytes, signedBytes, sigBytes)) {
    throw new ApiDomainError(
      401,
      API_ERROR_CODES.siweInvalid,
      'Sign-in failed. Request a new sign-in message.',
    );
  }

  const storedAddr = canonicalAccountAddress('solana', input.address);
  return {
    account: `${params.solanaCaip2}:${storedAddr}`,
    family: 'solana',
    address: storedAddr,
    chain: params.solanaCaip2,
    wallet: 'eoa',
  };
}

/**
 * Verifies a Sui personal-message CAIP-122 sign-in (`AUTH-05`).
 * Always passes mandatory `address` so signatures from any other key are refused.
 */
export async function verifySuiSignIn(params: {
  readonly stored: StoredSignInNonce;
  readonly signatureBase64: string;
  readonly suiCaip2: string;
}): Promise<VerifiedSignInResult> {
  if (
    params.stored.text === undefined ||
    params.stored.text.length === 0 ||
    params.stored.address === undefined ||
    params.stored.address.length === 0
  ) {
    throw new ApiDomainError(
      401,
      API_ERROR_CODES.siweInvalid,
      'Sign-in failed. Request a new sign-in message.',
    );
  }

  const storedAddr = canonicalAccountAddress('sui', params.stored.address);
  // Validate 32-byte Sui address format
  parseSuiAddress(storedAddr);

  try {
    await verifyPersonalMessageSignature(
      new TextEncoder().encode(params.stored.text),
      params.signatureBase64,
      { offline: true, address: storedAddr },
    );
  } catch {
    throw new ApiDomainError(
      401,
      API_ERROR_CODES.siweInvalid,
      'Sign-in failed. Request a new sign-in message.',
    );
  }

  return {
    account: `${params.suiCaip2}:${storedAddr}`,
    family: 'sui',
    address: storedAddr,
    chain: params.suiCaip2,
    wallet: 'eoa',
  };
}

/**
 * Verifies an owner action signature or wallet-join link statement across launch families.
 */
export async function verifyFamilyTextSignature(params: {
  readonly family: string;
  readonly address: string;
  readonly text: string;
  readonly signature: string;
  readonly rpcUrl?: string;
}): Promise<boolean> {
  if (params.text.length === 0 || params.address.length === 0 || params.signature.length === 0) {
    return false;
  }

  if (params.family === 'eip155') {
    const storedAddr = canonicalAccountAddress('eip155', params.address);
    const sigHex = params.signature as Hex;
    try {
      const recovered = await recoverMessageAddress({
        message: params.text,
        signature: sigHex,
      });
      if (recovered.toLowerCase() === storedAddr) return true;
    } catch {
      // Fall through to ERC-1271/6492 RPC verification
    }
    if (params.rpcUrl !== undefined) {
      const client = createPublicClient({ transport: http(params.rpcUrl) });
      return client
        .verifyMessage({
          address: storedAddr as Address,
          message: params.text,
          signature: sigHex,
        })
        .catch(() => false);
    }
    return false;
  }

  if (params.family === 'solana') {
    try {
      const pubBytes = parseSolanaAddress(params.address);
      const sigBytes = Uint8Array.from(Buffer.from(params.signature, 'base64'));
      return verifyEd25519Signature(pubBytes, new TextEncoder().encode(params.text), sigBytes);
    } catch {
      return false;
    }
  }

  if (params.family === 'sui') {
    try {
      const storedAddr = canonicalAccountAddress('sui', params.address);
      await verifyPersonalMessageSignature(
        new TextEncoder().encode(params.text),
        params.signature,
        { offline: true, address: storedAddr },
      );
      return true;
    } catch {
      return false;
    }
  }

  return false;
}

export const KNOWN_ACTIONS = new Set([
  'wallet.link',
  'wallet.remove',
  'api_key.create',
  'merchant.alert_email',
  'webhook_endpoint.create',
  'webhook_endpoint.update',
  'webhook_endpoint.enable',
  'webhook_endpoint.delete',
  'destination.set',
  'destination.retire',
  'onboarding.setup',
]);

export function hashCanonicalActionParams(params: Record<string, unknown>): {
  readonly canonicalJson: string;
  readonly hashBuffer: Buffer;
  readonly hashHex: string;
} {
  const canonicalJson = canonicalizeJcs(params);
  const hashBuffer = createHash('sha256').update(canonicalJson, 'utf8').digest();
  return { canonicalJson, hashBuffer, hashHex: hashBuffer.toString('hex') };
}

/**
 * Builds the exact human-readable owner action text (`05-backend/auth.md` "Action signatures").
 */
export function buildActionSigningText(input: {
  readonly action: string;
  readonly merchantDisplayName: string;
  readonly merchantId: string;
  readonly origin: string;
  readonly params: Record<string, unknown>;
  readonly nonce: string;
  readonly issuedAt: Date;
}): string {
  assertNoControlChars(input.merchantDisplayName, 'display_name');
  assertNoControlChars(input.origin, 'origin');
  assertNoControlChars(input.params, 'params');

  let title: string;
  const actionLines: string[] = [];
  const p = input.params;

  switch (input.action) {
    case 'wallet.link': {
      title = 'invite a wallet';
      const fam = asText(p['family']);
      const addr = formatAccountDisplay(fam, asText(p['address']));
      actionLines.push(`Wallet: ${addr} (${fam})`, `Role: ${asText(p['role'], 'staff')}`);
      break;
    }
    case 'wallet.remove': {
      title = 'remove a wallet';
      actionLines.push(`Wallet id: ${asText(p['wallet_id'])}`);
      break;
    }
    case 'api_key.create': {
      title = 'create an API key';
      const scopes = Array.isArray(p['scopes']) ? (p['scopes'] as string[]).join(', ') : '';
      actionLines.push(
        `Key name: ${asText(p['name'])}`,
        `Scopes: ${scopes}`,
        `Mode: ${p['test_mode'] === true ? 'test' : 'live'}`,
      );
      break;
    }
    case 'merchant.alert_email': {
      title = 'change the alert email';
      const email = p['alert_email'];
      actionLines.push(`New alert email: ${typeof email === 'string' && email.length > 0 ? email : 'none'}`);
      break;
    }
    case 'webhook_endpoint.create': {
      title = 'add a webhook endpoint';
      const types = Array.isArray(p['types']) ? (p['types'] as string[]).join(', ') : 'all';
      const ver = p['envelope_version'] !== undefined ? asText(p['envelope_version'], 'current') : 'current';
      actionLines.push(
        `URL: ${asText(p['url'])}`,
        `Event types: ${types}`,
        `Envelope version: ${ver}`,
      );
      break;
    }
    case 'webhook_endpoint.update': {
      title = 'change a webhook endpoint';
      actionLines.push(`Endpoint id: ${asText(p['endpoint_id'])}`);
      if (p['url'] !== undefined) actionLines.push(`New URL: ${asText(p['url'])}`);
      if (p['types'] !== undefined) {
        const types = Array.isArray(p['types']) ? (p['types'] as string[]).join(', ') : 'all';
        actionLines.push(`New event types: ${types}`);
      }
      if (p['envelope_version'] !== undefined) {
        actionLines.push(`New envelope version: ${asText(p['envelope_version'])}`);
      }
      break;
    }
    case 'webhook_endpoint.enable': {
      title = 're-enable a webhook endpoint';
      actionLines.push(`Endpoint id: ${asText(p['endpoint_id'])}`);
      break;
    }
    case 'webhook_endpoint.delete': {
      title = 'delete a webhook endpoint';
      actionLines.push(`Endpoint id: ${asText(p['endpoint_id'])}`);
      break;
    }
    case 'destination.set': {
      const replaces = p['replaces'];
      title = replaces === null || replaces === undefined ? 'add payout destination' : 'change payout destination';
      actionLines.push(
        `Network family: ${asText(p['family'])}`,
        `New destination: ${asText(p['destination'])}`,
      );
      if (typeof replaces === 'string' && replaces.length > 0) {
        actionLines.push(`Replaces: ${replaces}`);
      }
      actionLines.push('Applies to: new ids only; issued ids keep paying their own destination');
      break;
    }
    case 'destination.retire': {
      title = 'retire a payout destination';
      actionLines.push(`Destination id: ${asText(p['destination_id'])}`);
      break;
    }
    case 'onboarding.setup': {
      title = 'set initial payout destinations';
      const dests = Array.isArray(p['destinations'])
        ? (p['destinations'] as Array<{ family?: string; destination?: string }>)
        : [];
      for (const d of dests) {
        actionLines.push(`Destination (${d.family ?? ''}): ${d.destination ?? ''}`);
      }
      if (p['create_starter_keys'] === true) {
        actionLines.push('Starter API keys: test + live (payments:read, payments:write)');
      }
      break;
    }
    default:
      throw new ApiDomainError(400, API_ERROR_CODES.invalidRequest, `Unknown action "${input.action}"`, {
        param: 'action',
      });
  }

  return [
    `zkpay: ${title}`,
    '',
    `Merchant: ${input.merchantDisplayName} (${input.merchantId})`,
    `Origin: ${input.origin}`,
    ...actionLines,
    `Nonce: ${input.nonce}`,
    `Issued At: ${formatUtcSeconds(input.issuedAt)}`,
  ].join('\n');
}
