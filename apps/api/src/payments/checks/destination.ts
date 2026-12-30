import { findOwnerDestination, type OwnerScope } from '@app/db';
import { API_ERROR_CODES, validateDestination } from '@app/domain';
import type { AnyFamilyAdapter, DecodedId } from '@zkpay/core';
import type { Network } from '@zkpay/registry';
import { unprocessable } from '../../common/refusals.js';
import { assertDestinationAccepted } from '../../destinations/wallet.js';
import type { ApiRuntimeService } from '../../runtime/api-runtime.service.js';
import type { Blame } from '../blame.js';
import type { PaymentWarning } from '../warnings.js';

export async function checkDestination(
  { fields }: DecodedId,
  adapter: AnyFamilyAdapter,
  network: Network,
  blame: Blame,
  runtime: ApiRuntimeService,
): Promise<readonly PaymentWarning[]> {
  const { destination } = fields;
  const reader = runtime.getReader(network.caip2);
  const result = await validateDestination({ destination, network, adapter, reader });
  assertDestinationAccepted(result, blame('destination'));
  return result.warnings.map(({ code, message }) => ({ code, message }));
}

/** So that a stolen API key cannot redirect money. */
export async function assertOwnerSignedFor(
  { fields }: DecodedId,
  network: Network,
  scope: OwnerScope,
  blame: Blame,
  { dataSource }: ApiRuntimeService,
): Promise<void> {
  const destination = Buffer.from(fields.destination);
  const wallet = await findOwnerDestination(dataSource.manager, scope, {
    network: network.caip2,
    destination,
  });
  if (wallet?.status === 'active') return;
  throw unprocessable(
    API_ERROR_CODES.destinationNotPinned,
    `This payment goes to a wallet that you did not sign for on ${network.name} in the dashboard.`,
    blame('destination'),
  );
}
