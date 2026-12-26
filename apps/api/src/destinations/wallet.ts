import {
  API_ERROR_CODES,
  ApiDomainError,
  networkRefOf,
  validateDestination,
  type DestinationValidation,
} from '@app/domain';
import { unavailable, unprocessable } from '../common/refusals.js';
import type { ApiRuntimeService } from '../runtime/api-runtime.service.js';

/** The same wallet on every network of its family. */
export interface DestinationWallet {
  readonly family: string;
  readonly network: string;
  readonly address: string;
  readonly destination: Buffer;
  readonly caip10: string;
}

export interface WalletFields {
  readonly family: string;
  readonly address: string;
}

const SINGLE_WALLET: WalletFields = { family: 'family', address: 'destination' };

/** Takes a bare address or a CAIP-10 one. A bare address belongs to the family's first network. */
export function parseWallet(
  family: string,
  input: string,
  runtime: ApiRuntimeService,
  fields = SINGLE_WALLET,
): DestinationWallet {
  const adapter = runtime.registry.adapterSet.getByFamily(family);
  const [firstNetwork] = runtime.registry.client.listNetworks({ family });
  if (adapter === undefined || firstNetwork === undefined) {
    throw new ApiDomainError(
      422,
      API_ERROR_CODES.unsupportedFamily,
      `"${family}" is not a kind of network zkpay supports.`,
      { param: fields.family },
    );
  }

  const { chain, address } = splitChain(input, family);
  const network = chain === null ? firstNetwork : runtime.registry.client.getNetwork(chain);
  if (network === undefined) {
    throw invalidWallet(`zkpay does not know the network ${String(chain)}.`, fields);
  }

  let bytes: Uint8Array;
  try {
    bytes = adapter.parseAddress(address);
  } catch (error) {
    throw invalidWallet(error instanceof Error ? error.message : 'This is not an address.', fields);
  }
  const display = adapter.formatAddress(bytes, networkRefOf(network));
  return {
    family,
    network: network.caip2,
    address: display,
    destination: Buffer.from(bytes),
    caip10: `${network.caip2}:${display}`,
  };
}

export async function assertWalletAccepted(
  { family, destination }: DestinationWallet,
  runtime: ApiRuntimeService,
  fields = SINGLE_WALLET,
): Promise<void> {
  const adapter = runtime.registry.adapterSet.getByFamily(family);
  const open = runtime.registry.client
    .listNetworks({ family })
    .map((network) => ({ network, reader: runtime.getReader(network.caip2) }))
    .filter(({ reader }) => reader !== undefined);
  if (adapter === undefined || open.length === 0) {
    throw new ApiDomainError(
      422,
      API_ERROR_CODES.networkNotActive,
      `No ${family} network is open for payments yet.`,
      { param: fields.address },
    );
  }

  const results = await Promise.all(
    open.map((target) => validateDestination({ ...target, adapter, destination })),
  );
  const refused = results.find(({ status }) => status === 'refused');
  for (const result of refused === undefined ? results : [refused]) {
    assertDestinationAccepted(result, fields.address);
  }
}

export function assertDestinationAccepted(
  result: DestinationValidation,
  param: string,
): asserts result is Extract<DestinationValidation, { status: 'accepted' }> {
  if (result.status === 'accepted') return;
  if (result.status === 'unread') throw unavailable(new Error(`Could not read ${result.network}`));
  const { code, message, reason } = result.refusal;
  throw unprocessable(code, message, param, reason === undefined ? undefined : { reason });
}

function splitChain(
  input: string,
  family: string,
): { readonly chain: string | null; readonly address: string } {
  const parts = input.split(':');
  return parts.length === 3 && parts[0] === family
    ? { chain: `${family}:${parts[1] ?? ''}`, address: parts[2] ?? '' }
    : { chain: null, address: input };
}

function invalidWallet(message: string, { address }: WalletFields): ApiDomainError {
  return new ApiDomainError(422, API_ERROR_CODES.destinationInvalid, message, { param: address });
}
