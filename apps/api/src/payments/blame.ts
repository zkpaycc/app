import type { PaymentSource } from '../schemas/create-payment.js';

type Term = 'network' | 'asset' | 'destination' | 'quote_expiry';

export type Blame = (term: Term) => string;

export const blameFor =
  (source: PaymentSource): Blame =>
  (term) =>
    'id' in source ? 'id' : term;
