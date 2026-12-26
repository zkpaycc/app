import type { RpcProviderPool } from '@app/chain';
import type { StructuredLogger } from '@app/domain';
import type { SigningService } from '@app/signing';
import type { RegistryClient } from '@zkpay/registry';
import type { SweepEconomics } from '../economics.js';
import type { DueBalance, SweepStore } from '../sweep-store.js';

/** Has to be asked right before every signature, as the lease can end during a pass. */
export type CanSign = () => boolean;

export interface SweepExecutor {
  /** Returns how many more balances it can take on. */
  trackInFlight(canSign: CanSign): Promise<number>;
  /** Sweeps what it can, and records in the store why the rest has to wait. */
  sweep(balances: readonly DueBalance[], canSign: CanSign): Promise<void>;
}

export interface SweepExecutorOptions {
  readonly network: string;
  readonly pool: RpcProviderPool;
  readonly registry: RegistryClient;
  readonly signing: SigningService;
  readonly store: SweepStore;
  readonly economics: SweepEconomics;
  readonly logger: StructuredLogger;
}
