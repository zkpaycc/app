import { z } from 'zod';

const signature = {
  action_nonce: z.string().optional().meta({
    description: 'The nonce from `POST /v2/auth/actions`. The X-Zkpay-Action-Nonce header works too',
  }),
  action_signature: z.string().optional().meta({
    description: 'The owner wallet\'s signature of the text that came with the nonce. The X-Zkpay-Action-Signature header works too',
  }),
};

export function signedBy<Shape extends z.ZodRawShape>(action: z.ZodObject<Shape, z.core.$strict>) {
  return z.strictObject({ ...action.shape, ...signature });
}
