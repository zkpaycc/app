import { monotonicFactory } from 'ulid';

const nextUlid = monotonicFactory();

/** Generates a `req_<ULID>` request identifier (`05-backend/README.md`). */
export function generateRequestId(): string {
  return `req_${nextUlid()}`;
}

/** Generates an `evt_<ULID>` event identifier (`API-03`, `WH-01`). */
export function generateEventId(): string {
  return `evt_${nextUlid()}`;
}

export const API_ERROR_CODES = Object.freeze({
  invalidRequest: 'invalid_request',
  invalidId: 'invalid_id',
  invalidKey: 'invalid_key',
  requestTooLarge: 'request_too_large',
  unsupportedFamily: 'unsupported_family',
  unsupportedScheme: 'unsupported_scheme',
  unsupportedAnchor: 'unsupported_anchor',
  schemeIssuanceClosed: 'scheme_issuance_closed',
  networkNotActive: 'network_not_active',
  assetNotSupported: 'asset_not_supported',
  quoteExpired: 'quote_expired',
  unknownTerm: 'unknown_term',
  destinationInvalid: 'destination_invalid',
  destinationRejectsNative: 'destination_rejects_native',
  destinationNotPinned: 'destination_not_pinned',
  destinationAlreadyActive: 'destination_already_active',
  destinationAlreadyRetired: 'destination_already_retired',
  kindNotSupported: 'kind_not_supported',
  webhookUrlNotAllowed: 'webhook_url_not_allowed',
  webhookUrlRequiresEndpoint: 'webhook_url_requires_endpoint',
  endpointUnreachable: 'endpoint_unreachable',
  depositMismatch: 'deposit_mismatch',
  paymentAlreadyRegistered: 'payment_already_registered',
  idempotencyConflict: 'idempotency_conflict',
  unauthorized: 'unauthorized',
  siweInvalid: 'siwe_invalid',
  siweChainUnsupported: 'siwe_chain_unsupported',
  forbidden: 'forbidden',
  noMerchant: 'no_merchant',
  actionSignatureRequired: 'action_signature_required',
  actionSignatureInvalid: 'action_signature_invalid',
  walletAlreadyLinked: 'wallet_already_linked',
  ownerNotRemovable: 'owner_not_removable',
  roleNotAllowed: 'role_not_allowed',
  invalidEnvelopeVersion: 'invalid_envelope_version',
  deliveryInProgress: 'delivery_in_progress',
  endpointInactive: 'endpoint_inactive',
  notFound: 'not_found',
  rateLimited: 'rate_limited',
  serviceUnavailable: 'service_unavailable',
  internalError: 'internal_error',
} as const);

export interface ApiErrorEnvelope {
  readonly error: {
    readonly code: string;
    readonly message: string;
    readonly param?: string;
    readonly request_id: string;
    readonly details?: Readonly<Record<string, unknown>>;
  };
}

export class ApiDomainError extends Error {
  readonly status: number;
  readonly code: string;
  readonly param: string | undefined;
  readonly details: Readonly<Record<string, unknown>> | undefined;
  readonly retryAfterSeconds: number | undefined;

  constructor(
    status: number,
    code: string,
    message: string,
    opts?: {
      readonly param?: string;
      readonly details?: Readonly<Record<string, unknown>>;
      readonly retryAfterSeconds?: number;
      /** For our own log. No answer holds it. */
      readonly cause?: unknown;
    },
  ) {
    super(message, opts);
    this.name = 'ApiDomainError';
    this.status = status;
    this.code = code;
    this.param = opts?.param;
    this.details = opts?.details;
    this.retryAfterSeconds = opts?.retryAfterSeconds;
  }

  toEnvelope(requestId: string): ApiErrorEnvelope {
    return {
      error: {
        code: this.code,
        message: this.message,
        ...(this.param !== undefined ? { param: this.param } : {}),
        request_id: requestId,
        ...(this.details !== undefined ? { details: this.details } : {}),
      },
    };
  }
}
