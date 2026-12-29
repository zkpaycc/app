import { API_ERROR_CODES, ApiDomainError } from '@app/domain';
import type { Eip155Reader } from '@zkpay/core';
import { createPublicClient, custom, type Address, type Hex } from 'viem';
import type { RpcProviderPool } from '../provider-pool.js';
import { ContractCallError } from '../rpc-errors.js';

/** EIP-7702: the code of an account that delegates to a contract starts with this. */
const DELEGATION_PREFIX = [0xef, 0x01, 0x00];

export interface SignedText {
  readonly address: Address;
  readonly message: string;
  readonly signature: Hex;
}

export async function isSignedByContract(
  pool: RpcProviderPool,
  signed: SignedText,
): Promise<boolean> {
  /** Kept here because viem takes any failed call for a wrong signature. */
  const outages: unknown[] = [];
  const request = async ({
    method,
    params = [],
  }: {
    readonly method: string;
    readonly params?: readonly unknown[];
  }): Promise<unknown> => {
    try {
      return await pool.jsonRpc(method, params, { methodClass: 'block' });
    } catch (error) {
      if (!(error instanceof ContractCallError)) outages.push(error);
      throw error;
    }
  };
  const client = createPublicClient({ transport: custom({ request }, { retryCount: 0 }) });
  const isSigned = await client.verifyMessage(signed).catch(() => false);
  if (!isSigned && outages.length > 0) throw walletUnknown();
  return isSigned;
}

export async function actsThroughContract(reader: Eip155Reader, address: string): Promise<boolean> {
  try {
    const code = await reader.getCode(address);
    return DELEGATION_PREFIX.every((byte, index) => code[index] === byte);
  } catch {
    throw walletUnknown();
  }
}

function walletUnknown(): ApiDomainError {
  return new ApiDomainError(
    503,
    API_ERROR_CODES.serviceUnavailable,
    'The wallet cannot be checked on its chain right now.',
    { retryAfterSeconds: 5 },
  );
}
