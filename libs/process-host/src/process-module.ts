import type { StructuredLogger, WorkerRole } from '@app/domain';
import type { ProcessResources } from './resources.js';

export interface ModuleContext extends ProcessResources {
  readonly instanceId: string;
  readonly logger: StructuredLogger;
}

/** One worker role. The host owns the shared connections; a module only owns what it starts. */
export interface ProcessModule {
  readonly role: WorkerRole;
  start(context: ModuleContext): Promise<void>;
  isReady(): boolean;
  /** Called once, also after a start that failed part-way, so it must release whatever exists. */
  stop(): Promise<void>;
}
