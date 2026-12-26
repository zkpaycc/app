import { z } from 'zod';
import { signedBy } from './actions.js';
import { oneLine, uuid } from './text.js';

const MAX_ADDRESS_LENGTH = 200;

export const family = oneLine(32).meta({
  description: 'The kind of network, such as `eip155` for Ethereum, Base and BNB Chain',
  example: 'eip155',
});

const wallet = oneLine(MAX_ADDRESS_LENGTH).meta({
  description: 'The address of your wallet. One address works on every network of its family',
  example: '0x52908400098527886E0F7030069857D2E4169EE7',
});

export const destinationSet = z.strictObject({
  family,
  destination: wallet,
  replaces: oneLine(MAX_ADDRESS_LENGTH).nullish().meta({
    description:
      'An active wallet that new payments should no longer go to: its address, or the `id` of the destination. Leave it out to add a wallet next to the others',
  }),
});

export const destinationRetire = z.strictObject({
  destination_id: uuid,
});

export const setDestinationBody = signedBy(destinationSet).meta({ id: 'SetDestinationRequestDto' });
export const retireDestinationBody = signedBy(z.strictObject({})).meta({
  id: 'RetireDestinationRequestDto',
});

export const destinationStatus = z.enum(['active', 'replaced', 'retired']);

export const listDestinationsQuery = z.strictObject({
  status: destinationStatus.optional().meta({
    description:
      '`active` ones take new payments. A `replaced` one does not, because another wallet took over. Payers of a `retired` one are warned',
  }),
});
