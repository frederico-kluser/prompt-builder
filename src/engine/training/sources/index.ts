// F4 — fontes de candidatos REGISTRADAS de fábrica.
//
// P1 (`demos`) e P2 (`failures`) acrescentam suas fontes AQUI (import + entrada
// no array, ou `registerCandidateSource` em `registry.ts`): o trainer não muda.
// O registro resolve por id (`training.candidates.sources`) ou por `select`.

import type { CandidateSource } from '../types.js';
import { demosSource } from './demos.js';
import { failuresSource } from './failures.js';
import { techniquesSource } from './techniques.js';

export {
  DEMOS_CONTROL_STRATEGY,
  DEMOS_RESERVOIR_MAX_FRACTION,
  DEMOS_RESERVOIR_MIN,
  DEMOS_SOURCE_ID,
  DEMOS_STRATEGY_IDS,
  demosReservoirSize,
  demosSource,
  demosSourceGate,
  planDemosSource,
  type DemosCandidatePlan,
  type DemosPlanReason,
  type DemosReservoirStratum,
  type DemosSourceGate,
  type DemosSourcePlan,
  type DemosStrategy,
} from './demos.js';
export {
  FAILURES_BROAD_CASES_PER_GROUP,
  FAILURES_BROAD_TOP_PAIRS,
  FAILURES_SOURCE_ID,
  FAILURES_SURGICAL_CASES,
  failureLessonMemoryOf,
  failuresOwnsControl,
  failuresSource,
  installFailureLessonMemory,
  resetFailureLessonMemory,
} from './failures.js';
export { TECHNIQUES_SOURCE_ID, techniquesSource } from './techniques.js';

/** Fontes registradas por default na ordem de resolução (`techniques` + `demos` + `failures`). */
export const BUILTIN_CANDIDATE_SOURCES: readonly CandidateSource[] = [techniquesSource, demosSource, failuresSource];
