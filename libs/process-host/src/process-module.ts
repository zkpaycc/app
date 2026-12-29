import type { StructuredLogger, WorkerRole } from '@app/domain';
import type { ProcessResources } from './resources.js';

export interface ModuleContext extends ProcessResources {
  readonly instanceId: string;
  readonly logger: StructuredLogger;
}

export interface ProcessModule {
  readonly role: WorkerRole;
  start(context: ModuleContext): Promise<void>;
  isReady(): boolean;
  /** Also called after a start that failed part-way. */
  stop(): Promise<void>;
}
