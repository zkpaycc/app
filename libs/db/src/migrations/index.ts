import { CoreV2Schema1766200001000 } from './1766200001000-CoreV2Schema.js';
import { GrantRuntimeAppRole1766200002000 } from './1766200002000-GrantRuntimeAppRole.js';

export { CoreV2Schema1766200001000, GrantRuntimeAppRole1766200002000 };

export const ALL_V2_MIGRATIONS = [
  CoreV2Schema1766200001000,
  GrantRuntimeAppRole1766200002000,
] as const;

export const LATEST_MIGRATION_NAME = 'GrantRuntimeAppRole1766200002000' as const;
