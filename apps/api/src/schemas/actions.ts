import { z } from 'zod';
import { SIGNED_CHANGE } from '../openapi/examples.dto.js';

const signature = {
  action_nonce: z.string().optional().meta({
    description:
      'The `nonce` from `POST /v2/auth/actions`. You can send it in the `X-Zkpay-Action-Nonce` header instead.',
    example: SIGNED_CHANGE.nonce,
  }),
  action_signature: z.string().optional().meta({
    description:
      "The owner wallet's signature of the `text` from `POST /v2/auth/actions`. You can send it in the `X-Zkpay-Action-Signature` header instead.",
    example: SIGNED_CHANGE.signature,
  }),
};

export function signedBy<Shape extends z.ZodRawShape>(action: z.ZodObject<Shape, z.core.$strict>) {
  return z.strictObject({ ...action.shape, ...signature });
}
