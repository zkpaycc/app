import { createHash } from 'node:crypto';
import {
  buildSolanaSignInText,
  buildSuiSignInText,
  getChainFamily,
  verifyEd25519Signature,
  verifyEip155SignIn,
  verifySolanaSignIn,
  verifySuiSignIn,
  type SolanaSignInInput,
  type StoredSignInNonce,
  type VerifiedSignInResult,
} from '@app/chain';
import {
  API_ERROR_CODES,
  ApiDomainError,
  canonicalizeJcs,
  formatAccountDisplay,
  formatUtcSeconds,
} from '@app/domain';

export {
  buildSolanaSignInText,
  buildSuiSignInText,
  verifyEd25519Signature,
  verifyEip155SignIn,
  verifySolanaSignIn,
  verifySuiSignIn,
  type SolanaSignInInput,
  type StoredSignInNonce,
  type VerifiedSignInResult,
};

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

/**
 * Verifies an owner action signature or wallet-join link statement by delegating to the
 * family's registered `ChainFamilyDriver.auth.verifyTextSignature`.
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
  const driver = getChainFamily(params.family);
  if (driver === undefined) {
    return false;
  }
  return driver.auth.verifyTextSignature({
    address: params.address,
    text: params.text,
    signature: params.signature,
    ...(params.rpcUrl !== undefined ? { rpcUrl: params.rpcUrl } : {}),
  });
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
