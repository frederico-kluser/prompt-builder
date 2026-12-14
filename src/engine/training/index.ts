// F4 — COSTURAS DO TREINADOR (barrel). Fonte única em `src/engine/training/`:
// tipos, registro, visão de seleção/gate, fonte `techniques` e política
// `fixed-n`. O web re-exporta por shim (`web/src/engine/training.ts`).

export type {
  CandidateChampion,
  CandidateDraft,
  CandidateSource,
  CandidateSourceInput,
  CandidateSourceRegistration,
  SelectionDecision,
  SelectionEvidence,
  SelectionPlan,
  SelectionPlanInput,
  SelectionPolicy,
  SelectionPolicyRegistration,
  TrainingSeamConfig,
} from './types.js';

export {
  DEFAULT_CANDIDATE_SOURCE_ID,
  DEFAULT_SELECTION_POLICY_ID,
  registerCandidateSource,
  registerSelectionPolicy,
  registeredCandidateSourceIds,
  registeredSelectionPolicyIds,
  resetTrainingRegistry,
  resolveCandidateSources,
  resolveSelectionPolicy,
  unregisterCandidateSource,
  unregisterSelectionPolicy,
} from './registry.js';

export {
  FIXED_N_POLICY_ID,
  decideFixedN,
  decidePromotionFromGate,
  fixedNPolicy,
  planFixedN,
  runFixedNGate,
} from './policies/fixedN.js';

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
} from './sequentialPolicy.js';

export { TECHNIQUES_SOURCE_ID, techniquesSource } from './sources/techniques.js';

export {
  NO_ORIGIN_SOURCE_ID,
  contestantsFromDrafts,
  slotsForSources,
  type DraftBuildOptions,
} from './candidates.js';

export {
  buildRankEntries,
  evaluateSelectionLookGate,
  evaluateSelectionGate,
  judgeScoreOf,
  revealedSelectionStages,
  selectionEvidenceFinal,
  selectionEvidenceFromBlock,
  selectionSplitView,
  visibleSelectionStages,
  type SelectionEvidenceContext,
  type SelectionGateInput,
  type SelectionGateResult,
  type SelectionLookOptions,
  type RevealedSelectionView,
  type SelectionRunLike,
  type SelectionSplitOptions,
  type SelectionSplitResult,
} from './selection.js';
