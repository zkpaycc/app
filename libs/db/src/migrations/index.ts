import { ProcessHeartbeats1766200000000 } from './1766200000000-ProcessHeartbeats.js';
import { CoreV2Schema1766200001000 } from './1766200001000-CoreV2Schema.js';
import { RelayAndAuthExtensions1766200002000 } from './1766200002000-RelayAndAuthExtensions.js';
import { MonitorScaleAndResilience1766200003000 } from './1766200003000-MonitorScaleAndResilience.js';
import { IdHardeningAndNumericAccumulators1766200004000 } from './1766200004000-IdHardeningAndNumericAccumulators.js';

export {
  ProcessHeartbeats1766200000000,
  CoreV2Schema1766200001000,
  RelayAndAuthExtensions1766200002000,
  MonitorScaleAndResilience1766200003000,
  IdHardeningAndNumericAccumulators1766200004000,
};

export const ALL_V2_MIGRATIONS = [
  ProcessHeartbeats1766200000000,
  CoreV2Schema1766200001000,
  RelayAndAuthExtensions1766200002000,
  MonitorScaleAndResilience1766200003000,
  IdHardeningAndNumericAccumulators1766200004000,
] as const;

export const LATEST_MIGRATION_NAME = 'IdHardeningAndNumericAccumulators1766200004000' as const;
