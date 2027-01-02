import { API_ERROR_CODES, ApiDomainError } from '@app/domain';
import { isEip7702Delegation, type Eip155Reader } from '@zkpay/chains/evm';
import { createPublicClient, custom, type Address, type Hex } from 'viem';
import type { RpcProviderPool } from '../provider-pool.js';
import { ContractCallError } from '../rpc-errors.js';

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
    return isEip7702Delegation(code);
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
