import {
  API_ERROR_CODES,
  ApiDomainError,
  validateDestination,
  type DestinationValidationResult,
} from '@app/domain';
import type { ApiRuntimeService } from '../runtime/api-runtime.service.js';

export interface ParsedDestination {
  readonly network: string;
  readonly rawBytes: Buffer;
  readonly caip10: string;
}

/** Takes a bare address or a CAIP-10 one. A bare address belongs to the family's first network. */
export function parseDestinationInput(
  family: string,
  input: string,
  runtime: ApiRuntimeService,
): ParsedDestination {
  const adapter = runtime.registry.adapterSet.getByFamily(family);
  if (adapter === undefined) {
    throw new ApiDomainError(
      422,
      API_ERROR_CODES.unsupportedFamily,
      `Unsupported destination family "${family}".`,
      { param: 'family' },
    );
  }

  let address = input.trim();
  let explicitNetwork: string | undefined;
  const parts = address.split(':');
  if (parts.length === 3 && parts[0] === family) {
    explicitNetwork = `${parts[0]}:${parts[1] ?? ''}`;
    address = parts[2] ?? '';
  }

  let raw: Uint8Array;
  try {
    raw = adapter.parseAddress(address);
  } catch (err) {
    throw new ApiDomainError(
      422,
      API_ERROR_CODES.destinationInvalid,
      err instanceof Error ? err.message : 'Invalid destination address.',
      { param: 'destination' },
    );
  }

  const defaultNet = runtime.registry.client.listNetworks({ family })[0];
  const network = explicitNetwork ?? defaultNet?.caip2 ?? `${family}:mainnet`;
  const networkRef = (defaultNet?.networkRef ?? '0x01').replace(/^0x/i, '');
  const display = adapter.formatAddress(raw, Uint8Array.from(Buffer.from(networkRef, 'hex')));
  return { network, rawBytes: Buffer.from(raw), caip10: `${network}:${display}` };
}

export function assertDestinationAccepted(
  result: DestinationValidationResult,
  param: string,
): void {
  if (result.readerFailed) {
    throw new ApiDomainError(
      503,
      API_ERROR_CODES.serviceUnavailable,
      'Unable to verify destination against chain RPC; please retry.',
      { retryAfterSeconds: 5 },
    );
  }
  if (result.valid) return;

  const refusal = result.errors[0];
  throw new ApiDomainError(
    422,
    refusal?.code ?? API_ERROR_CODES.destinationInvalid,
    refusal?.message ?? 'Destination validation failed.',
    {
      param,
      ...(refusal?.reason !== undefined ? { details: { reason: refusal.reason } } : {}),
    },
  );
}

/**
 * Refuses a payout destination that cannot take the native coin on a network this deployment runs.
 * A destination is pinned for its whole family, so the network in the input does not decide where
 * it is checked.
 */
export async function assertDestinationInputAccepted(
  family: string,
  input: string,
  runtime: ApiRuntimeService,
): Promise<void> {
  const { network, caip10 } = parseDestinationInput(family, input, runtime);
  const address = caip10.slice(network.length + 1);
  const readable = runtime.registry.client
    .listNetworks({ family })
    .map(({ caip2 }) => ({ network: caip2, reader: runtime.getReader(caip2) }))
    .filter(({ reader }) => reader !== undefined);
  if (readable.length === 0) {
    throw new ApiDomainError(
      422,
      API_ERROR_CODES.networkNotActive,
      `No ${family} network is open for payments yet.`,
      { param: 'destination' },
    );
  }

  const results = await Promise.all(
    readable.map((target) =>
      validateDestination({
        ...target,
        destination: address,
        assets: [],
        registry: runtime.registry.client,
      }),
    ),
  );
  const refused = results.find(({ errors }) => errors.length > 0);
  const unread = results.find(({ readerFailed }) => readerFailed);
  const worst = refused ?? unread;
  if (worst !== undefined) assertDestinationAccepted(worst, 'destination');
}
