// F4 — políticas de seleção REGISTRADAS de fábrica.
//
// A E2 registra `sequential` aqui com `select` por `sampling.looks`
// (`off`/ausente => `fixed-n`); a E3 registra `race`. O trainer não muda.
// A varredura do registro é da MAIS RECENTE para a mais antiga; `fixed-n` é o
// fallback (sem `select`, casa sempre por último).

import type { SelectionPolicyRegistration } from '../types.js';
import { selectsSequential, sequentialPolicy } from '../sequentialPolicy.js';
import { racePolicy, selectsRace } from '../racePolicy.js';
import { fixedNPolicy } from './fixedN.js';

export {
  FIXED_N_POLICY_ID,
  decideFixedN,
  decidePromotionFromGate,
  fixedNPolicy,
  planFixedN,
  runFixedNGate,
} from './fixedN.js';

export {
  BOUNDARY_KINDS,
  DEFAULT_BOUNDARY,
  DEFAULT_SPENDING,
  LOOKS_AUTO_3,
  LOOKS_AUTO_4,
  LOOKS_FIRST_MIN,
  LOOKS_MC_B_FACTOR,
  LOOKS_MC_B_MAX,
  LOOKS_MC_B_MIN,
  SEQUENTIAL_POLICY_ID,
  SPENDING_SCHEMES,
  assessStopFutility,
  autoLookCounts,
  autoLookFractions,
  booleBoundaryAlphas,
  buildSequentialLayout,
  decideSequential,
  eligibleCandidateIds,
  isSpendingScheme,
  jointBoundaryAlphas,
  lookConfigFor,
  looksListIssue,
  normalCdf,
  normalInv,
  obfCumulativeAlpha,
  pairedGainUpperPp,
  planLooks,
  planSequential,
  sequentialPolicy,
  selectsSequential,
  type FutilityAssessment,
  type FutilityCandidate,
  type BoundaryKind,
  type LookPlan,
  type LookStop,
  type LooksPlanConfig,
  type SequentialConfig,
  type SequentialLayout,
  type SpendingScheme,
} from '../sequentialPolicy.js';

export {
  RACE_BOUNDARY,
  RACE_MIN_PER_ITERATION,
  RACE_POLICY_ID,
  RACE_Z,
  assessRaceElimination,
  decideRace,
  pairedGainBoundsPp,
  planRace,
  planRaceLooks,
  raceAlphaForTest,
  raceLooksConfig,
  racePolicy,
  raceTestMethod,
  selectsRace,
  type GainBounds,
  type RaceCandidateBound,
  type RaceEliminationAssessment,
  type RaceLookInfo,
  type RaceLookRecord,
  type RaceSelectConfig,
  type RaceTestMethod,
} from '../racePolicy.js';

/** Políticas de fábrica (ordem: fallback primeiro; novas entram depois). */
export const BUILTIN_SELECTION_POLICIES: readonly SelectionPolicyRegistration[] = [
  { policy: fixedNPolicy },
  // E2: `sequential` só entra quando `sampling.looks` está ligado; `'off'` e
  // ausente caem no `fixed-n` (registro varre do mais recente para o mais antigo).
  { policy: sequentialPolicy, select: selectsSequential },
  // E3: `race` vence quando `candidates.perIteration > 6` e `sampling.looks`
  // não é `'off'`. Com K ≤ 6 a corrida fica desligada (vale a E2).
  { policy: racePolicy, select: selectsRace },
];
