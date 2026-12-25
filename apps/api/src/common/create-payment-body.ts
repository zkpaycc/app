import { API_ERROR_CODES, ApiDomainError } from '@app/domain';

const MAX_ID_LENGTH = 832;
const MAX_METADATA_KEYS = 50;
const MAX_METADATA_BYTES = 4_096;
const MAX_REFERENCE_ID_LENGTH = 128;
const MAX_REDIRECT_URL_LENGTH = 2_048;

type RequestBody = Readonly<Record<string, unknown>>;

/** What a caller sends when zkpay creates the payment id. */
export interface PaymentTermsInput {
  readonly network: string;
  readonly asset: string;
  readonly amount: string | undefined;
  readonly destination: string | undefined;
  readonly quoteExpiry: string | undefined;
}

export interface CreatePaymentBody {
  readonly source: { readonly id: string } | { readonly terms: PaymentTermsInput };
  readonly metadata: Record<string, string>;
  readonly referenceId: string | null;
  readonly redirectUrl: string | null;
  readonly webhookUrl: string | null;
}

const TERM_FIELDS = ['network', 'asset', 'amount', 'destination', 'quote_expiry'] as const;

export type TermField = (typeof TERM_FIELDS)[number];

function invalid(param: string, message: string): ApiDomainError {
  return new ApiDomainError(400, API_ERROR_CODES.invalidRequest, message, { param });
}

function isPresent(value: unknown): boolean {
  return value !== undefined && value !== null;
}

function parseOptionalText(body: RequestBody, field: TermField): string | undefined {
  const value = body[field];
  if (!isPresent(value)) return undefined;
  if (typeof value !== 'string' || value.length === 0) {
    throw invalid(field, `${field} must be a non-empty string.`);
  }
  return value;
}

function parseRequiredText(body: RequestBody, field: TermField, example: string): string {
  const value = parseOptionalText(body, field);
  if (value === undefined) {
    throw invalid(field, `${field} is required, for example "${example}".`);
  }
  return value;
}

function parseAmount(body: RequestBody): string | undefined {
  const amount = body['amount'];
  if (!isPresent(amount)) return undefined;
  if (typeof amount !== 'string' || !/^[1-9][0-9]*$/.test(amount)) {
    throw invalid(
      'amount',
      'amount must be a string of digits in the asset\'s smallest unit, with no decimal point. 25 USDC on Base is "25000000", because USDC has 6 decimals there.',
    );
  }
  return amount;
}

function parseSource(body: RequestBody): CreatePaymentBody['source'] {
  const id = body['id'];
  if (!isPresent(id)) {
    return {
      terms: {
        network: parseRequiredText(body, 'network', 'base-sepolia'),
        asset: parseRequiredText(body, 'asset', 'USDC'),
        amount: parseAmount(body),
        destination: parseOptionalText(body, 'destination'),
        quoteExpiry: parseOptionalText(body, 'quote_expiry'),
      },
    };
  }
  const extra = TERM_FIELDS.find((field) => isPresent(body[field]));
  if (extra !== undefined) {
    throw invalid(extra, `Send either id or ${extra}, not both. The id already contains it.`);
  }
  if (typeof id !== 'string' || id.length === 0 || id.length > MAX_ID_LENGTH) {
    throw invalid('id', `id must be a payment ID of at most ${String(MAX_ID_LENGTH)} characters.`);
  }
  return { id };
}

function parseMetadata(value: unknown): Record<string, string> {
  if (value === undefined) return {};
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw invalid('metadata', 'metadata must be a flat JSON object with string values.');
  }
  const entries = Object.entries(value as Record<string, unknown>);
  if (entries.length > MAX_METADATA_KEYS) {
    throw invalid('metadata', `metadata may have at most ${String(MAX_METADATA_KEYS)} keys.`);
  }
  const metadata: Record<string, string> = {};
  for (const [key, text] of entries) {
    if (typeof text !== 'string') {
      throw invalid('metadata', `metadata["${key}"] must be a string value.`);
    }
    metadata[key] = text;
  }
  if (Buffer.byteLength(JSON.stringify(metadata), 'utf8') > MAX_METADATA_BYTES) {
    throw invalid('metadata', 'Serialized metadata must be at most 4,096 UTF-8 bytes.');
  }
  return metadata;
}

function parseReferenceId(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string' || value.length > MAX_REFERENCE_ID_LENGTH) {
    throw invalid('reference_id', 'reference_id must be a string of at most 128 characters.');
  }
  return value;
}

function parseRedirectUrl(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  const url =
    typeof value === 'string' && value.length <= MAX_REDIRECT_URL_LENGTH ? URL.parse(value) : null;
  if (typeof value !== 'string' || url?.protocol !== 'https:') {
    throw invalid(
      'redirect_url',
      'redirect_url must be a valid https URL of at most 2,048 characters.',
    );
  }
  return value;
}

function parseWebhookUrl(value: unknown, isAuthenticated: boolean): string | null {
  if (value === undefined || value === null) return null;
  if (isAuthenticated) {
    throw new ApiDomainError(
      422,
      API_ERROR_CODES.webhookUrlRequiresEndpoint,
      'Authenticated accounts must register webhook endpoints instead of passing inline webhook_url.',
      { param: 'webhook_url' },
    );
  }
  if (typeof value !== 'string') throw invalid('webhook_url', 'webhook_url must be a string.');
  return value.trim();
}

export function parseCreatePaymentBody(
  body: RequestBody,
  { isAuthenticated }: { readonly isAuthenticated: boolean },
): CreatePaymentBody {
  return {
    source: parseSource(body),
    metadata: parseMetadata(body['metadata']),
    referenceId: parseReferenceId(body['reference_id']),
    redirectUrl: parseRedirectUrl(body['redirect_url']),
    webhookUrl: parseWebhookUrl(body['webhook_url'], isAuthenticated),
  };
}
