import {
  API_ERROR_CODES,
  ApiDomainError,
  networkRefOf,
  validateDestination,
  type DestinationValidation,
} from '@app/domain';
import { parseCaip10 } from '@zkpay/core';
import type { Network } from '@zkpay/registry';
import { SdkConfigError } from '@zkpay/sdk';
import { resolveNetwork } from '@zkpay/sdk/mint';
import { unavailable, unprocessable } from '../common/refusals.js';
import type { ApiRuntimeService } from '../runtime/api-runtime.service.js';

export interface DestinationWallet {
  readonly family: string;
  readonly network: string;
  readonly networkName: string;
  readonly livemode: boolean;
  readonly address: string;
  readonly destination: Buffer;
  readonly caip10: string;
}

export interface WalletFields {
  readonly network: string;
  readonly address: string;
}

const SINGLE_WALLET: WalletFields = { network: 'networks', address: 'destination' };

export function resolveDestinationNetwork(
  input: string,
  runtime: ApiRuntimeService,
  param: string,
): Network {
  try {
    return resolveNetwork(runtime.registry.client, input);
  } catch (error) {
    if (!(error instanceof SdkConfigError)) throw error;
    throw invalidWallet(error.message, param);
  }
}

export function parseWalletForNetwork(
  networkInput: string,
  input: string,
  runtime: ApiRuntimeService,
  fields = SINGLE_WALLET,
): DestinationWallet {
  const network = resolveDestinationNetwork(networkInput, runtime, fields.network);
  const adapter = runtime.registry.adapterSet.getByFamily(network.family);
  if (adapter === undefined) {
    throw new ApiDomainError(
      422,
      API_ERROR_CODES.unsupportedFamily,
      `"${network.family}" is not a kind of network zkpay supports.`,
      { param: fields.network },
    );
  }

  const { chain, address } = splitChain(input, network.family);
  if (chain !== null && chain !== network.caip2) {
    throw invalidWallet(
      `destination is on ${chain}, but network is ${network.caip2}.`,
      fields.address,
    );
  }

  let bytes: Uint8Array;
  try {
    bytes = adapter.parseAddress(address);
  } catch (error) {
    throw invalidWallet(
      error instanceof Error ? error.message : 'This is not an address.',
      fields.address,
    );
  }
  const display = adapter.formatAddress(bytes, networkRefOf(network));
  return {
    family: network.family,
    network: network.caip2,
    networkName: network.name,
    livemode: !network.testnet,
    address: display,
    destination: Buffer.from(bytes),
    caip10: `${network.caip2}:${display}`,
  };
}

export async function assertWalletAccepted(
  wallet: DestinationWallet,
  runtime: ApiRuntimeService,
  fields = SINGLE_WALLET,
): Promise<void> {
  const adapter = runtime.registry.adapterSet.getByFamily(wallet.family);
  const network = runtime.registry.client.getNetwork(wallet.network);
  const reader = runtime.getReader(wallet.network);
  if (adapter === undefined || network === undefined || reader === undefined) {
    throw new ApiDomainError(
      422,
      API_ERROR_CODES.networkNotActive,
      `${wallet.networkName} is not open for payments yet.`,
      { param: fields.address },
    );
  }

  const result = await validateDestination({
    destination: wallet.destination,
    network,
    adapter,
    reader,
  });
  assertDestinationAccepted(result, fields.address);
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
  const parsed = parseCaip10(input);
  return parsed !== null && parsed.family === family
    ? { chain: parsed.chain, address: parsed.address }
    : { chain: null, address: input };
}

function invalidWallet(message: string, param: string): ApiDomainError {
  return new ApiDomainError(422, API_ERROR_CODES.destinationInvalid, message, { param });
}
