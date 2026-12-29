import { z } from 'zod';
import { DESTINATION_WALLET } from '../openapi/examples.dto.js';
import { signedBy } from './actions.js';
import { oneLine, uuid } from './text.js';

const MAX_ADDRESS_LENGTH = 200;

export const family = oneLine(32).meta({
  description: 'The network family, such as `eip155` for EVM networks, `solana` or `sui`.',
  example: 'eip155',
});

const wallet = oneLine(MAX_ADDRESS_LENGTH).meta({
  description: 'The address of your wallet. It takes payments on every network of its family.',
  example: DESTINATION_WALLET,
});

export const destinationSet = z.strictObject({
  family,
  destination: wallet,
});

export const destinationRetire = z.strictObject({
  destination_id: uuid,
});

export const setDestinationBody = signedBy(destinationSet).meta({ id: 'SetDestinationRequestDto' });
export const retireDestinationBody = signedBy(z.strictObject({})).meta({
  id: 'RetireDestinationRequestDto',
});

const destinationStatus = z.enum(['active', 'replaced', 'retired']);

export const listDestinationsQuery = z.strictObject({
  status: destinationStatus.optional().meta({
    description:
      'Only destinations with this status. New payments can go to an `active` one. Another wallet took the place of a `replaced` one, and you retired a `retired` one.',
    example: 'active',
  }),
});
