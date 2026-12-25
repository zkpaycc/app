import type { PaymentSource } from '../schemas/create-payment.js';

type Term = 'network' | 'asset' | 'destination' | 'quote_expiry';

/** Names the field that holds a wrong term. The caller sent it by itself, or inside of an id. */
export type Blame = (term: Term) => string;

export const blameFor =
  (source: PaymentSource): Blame =>
  (term) =>
    'id' in source ? 'id' : term;
