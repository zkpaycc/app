import { findOwnerDestination, type OwnerScope } from '@app/db';
import { API_ERROR_CODES, validateDestination } from '@app/domain';
import type { AnyFamilyAdapter, DecodedId } from '@zkpay/core';
import type { Network } from '@zkpay/registry';
import { unprocessable } from '../../common/refusals.js';
import { assertDestinationAccepted } from '../../destinations/wallet.js';
import type { ApiRuntimeService } from '../../runtime/api-runtime.service.js';
import type { Blame } from '../blame.js';
import type { PaymentWarning } from '../warnings.js';

interface CheckedDestination {
  readonly caip10: string;
  readonly warnings: readonly PaymentWarning[];
}

export async function checkDestination(
  { fields }: DecodedId,
  adapter: AnyFamilyAdapter,
  network: Network,
  blame: Blame,
  runtime: ApiRuntimeService,
): Promise<CheckedDestination> {
  const { destination, networkRef } = fields;
  const reader = runtime.getReader(network.caip2);
  const result = await validateDestination({ destination, network, adapter, reader });
  assertDestinationAccepted(result, blame('destination'));
  return {
    caip10: `${network.caip2}:${adapter.formatAddress(destination, networkRef)}`,
    warnings: result.warnings.map(({ code, message }) => ({ code, message })),
  };
}

/** An account is paid only where its owner signed for, so a leaked API key cannot redirect money. */
export async function assertOwnerSignedFor(
  { fields }: DecodedId,
  { family }: AnyFamilyAdapter,
  scope: OwnerScope,
  blame: Blame,
  { dataSource }: ApiRuntimeService,
): Promise<void> {
  const destination = Buffer.from(fields.destination);
  const wallet = await findOwnerDestination(dataSource.manager, scope, { family, destination });
  if (wallet?.status === 'active') return;
  throw unprocessable(
    API_ERROR_CODES.destinationNotPinned,
    'This payment goes to a wallet that you did not sign for in the dashboard.',
    blame('destination'),
  );
}
