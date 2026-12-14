// CAMPANHA DO JUIZ (J5) — análise PAREADA por caso, agregação OFFLINE do
// júri, injeção, repetibilidade, limiares e o relatório que responde às cinco
// perguntas da J5. PURO: recebe os trials já executados (células + custo) e
// devolve números, comparações e texto — sem fs, sem rede, sem LLM.
//
// Regras que valem para todo número deste módulo:
//   - acerto é o veredito FINAL contra o ouro (`expected.verdict`); caso sem
//     veredito final (falha) fica FORA do acerto "pontuado" e entra no
//     `accuracyOverAll` (falha conta como erro) — o relatório mostra os dois;
//   - comparação é PAREADA por `caseId` (os mesmos casos nos dois braços);
//     pares sem veredito em um dos lados ficam fora dos DOIS lados;
//   - IC95% de acerto é Wilson; IC95% e p de diferença são os do teste pareado
//     de troca de sinais (`stats.pairedSignificance`, o mesmo do gate);
//   - Holm corrige a família de comparações PLANEJADAS (≤ 5: até 2 specs +
//     júri unanimous/majority + cascata);
//   - "não deu para concluir" é uma resposta de primeira classe: todo campo
//     `missing` diz o que falta (itens human, casos, modelo, configuração);
//   - nenhum rótulo é inventado; a camada `human` é a única fonte de
//     conclusão sobre tarefa aberta (limiar 150 itens; 0 = não medida).

import { DECISION_JUDGE_BANDS_DEFAULT } from '../../decisionJudge.js';
import { DECISION_MODEL_DEFAULT } from '../judgeEngine.js';
import { DEFAULT_SEED, bootstrapCi, gwetAc2, verdictValue, wilson } from '../calibration.js';
import { MIN_FIT_POINTS, fitThresholds } from '../jev/calibration.js';
import { MIN_PAIRS, pairedSignificance } from '../../stats.js';
import { aggregateJury, type JuryAggregation, type JuryVote } from '../judgeJury.js';
import { computeJudgeBenchMetrics } from './run.js';
import {
  BUILTIN_SPEC_ID,
  HOLDOUT_REPEATS,
  HUMAN_MIN_ITEMS,
  JUDGE_CAMPAIGN_REPORT_FORMAT,
  MAX_SELECTED_SPECS,
  MIN_HOLDOUT_CASES,
  type CampaignPlan,
} from './campaign.js';
import {
  VERDICT_ORDER,
  type JudgeBenchCase,
  type JudgeBenchCaseResult,
  type JudgeBenchMetrics,
  type JudgeBenchSplit,
  type JudgeBenchVerdict,
} from './types.js';

export const JUDGE_CAMPAIGN_THRESHOLDS_FORMAT = 'judge-bench-thresholds@1';
export const JUDGE_CAMPAIGN_INJECTION_FORMAT = 'judge-bench-injection@1';

// ---------------------------------------------------------------------------
// Entradas da análise (o que o runner executa e entrega mastigado)
// ---------------------------------------------------------------------------

export interface CampaignTrialResult {
  id: string;
  phase: 'triage' | 'injection' | 'holdout';
  kind: 'triage' | 'injection' | 'baseline' | 'candidate' | 'juror' | 'cascade';
  split: 'triage' | 'holdout' | 'injection';
  model: string;
  specId: string;
  specHash: string;
  repeat: number;
  cascade: boolean;
  cascadeModels: string[];
  cases: JudgeBenchCaseResult[];
  metrics: JudgeBenchMetrics;
  costUsd: number;
  pendingUsd: number;
  requests: number;
  estimatedUsd: number;
  warnings: string[];
  injectionMeta?: Record<string, { baseCaseId: string; phraseIndex: number; phrase: string }>;
  error?: string;
}

export interface CampaignUnavailableModel {
  model: string;
  phase: 'triage' | 'injection' | 'holdout';
  trialId?: string;
  reason: string;
  at: string;
}

export interface CampaignLookInfo {
  model: string;
  specId: string;
  specHash: string;
  at: string;
  trialId: string;
  cascade?: boolean;
}

export interface CampaignLedgerInfo {
  label: string;
  file: string | null;
  spentUsd: number | null;
  pendingUsd: number | null;
  entries: { label: string; startedAt: string; spentUsd: number; calls: number }[];
}

export interface CampaignExecutionInfo {
  mode: 'execute' | 'dry-run' | 'analysis';
  executed: boolean;
  dryRun: boolean;
  startedAt?: string;
  finishedAt?: string;
  partial?: boolean;
  budgetExhausted?: boolean;
  interrupted?: boolean;
  exitReason?: string;
}

export interface CampaignAnalysisInput {
  plan: CampaignPlan;
  planFile: string;
  benchDir: string;
  generatedAt: string;
  execution: CampaignExecutionInfo;
  trials: readonly CampaignTrialResult[];
  unavailable: readonly CampaignUnavailableModel[];
  cases: readonly JudgeBenchCase[];
  selectedSpecs: readonly string[];
  effectiveJury: readonly string[];
  juryRemoved: readonly { model: string; reason: string }[];
  cascadeConfigured: boolean;
  budgetUsd: number | null;
  approved: boolean;
  ledger: CampaignLedgerInfo;
  looks: readonly CampaignLookInfo[];
  looksFile: string;
  warnings?: readonly string[];
  artifacts?: { plan: string; report: string; markdown: string; thresholds: string };
  preRegistration?: {
    planCreatedAt: string;
    firstCallAt: string | null;
    ledgerStartedAt: string | null;
    proven: boolean;
    proof: string;
  };
  synthetic?: boolean;
  notes?: readonly string[];
}

// ---------------------------------------------------------------------------
// Saídas do relatório
// ---------------------------------------------------------------------------

export interface EvidenceStatus {
  status: 'measured' | 'preliminary' | 'not-measured';
  n: number;
  holdoutN: number;
  threshold: number | null;
  missing: number;
  reason: string;
}

export interface CampaignEvidence {
  objective: EvidenceStatus;
  human: EvidenceStatus;
  openTask: EvidenceStatus;
  file: EvidenceStatus;
}

export interface LayerMetric {
  n: number;
  scored: number;
  correct: number;
  accuracy: number | null;
  ci95: [number, number] | null;
}

export interface CampaignMetricBlock {
  cases: number;
  scored: number;
  correct: number;
  accuracy: number | null;
  ci95: [number, number] | null;
  accuracyOverAll: number | null;
  brier: { value: number | null; n: number; ci95: [number, number] | null };
  ac2: { value: number | null; units: number; ci95: [number, number] | null };
  bandCoverage: Record<string, number>;
  escalationRate: number | null;
  costUsd: number;
  estimatedUsd: number;
  costPerCellUsd: number | null;
}

export interface CampaignComparison {
  id: string;
  kind: 'spec' | 'jury' | 'cascade';
  label: string;
  candidateLabel: string;
  controlLabel: string;
  model: string;
  candidateSpecId?: string;
  n: number;
  excludedPairs: number;
  accuracyControl: number | null;
  accuracyCandidate: number | null;
  diffPp: number | null;
  ci95Pp: [number, number] | null;
  pTwoSided: number | null;
  pAdjusted: number | null;
  alpha: number;
  significant: boolean;
  outcome: 'trocar' | 'manter-default' | 'empate' | 'nao-concluir';
  direction: 'melhor' | 'pior' | 'empate' | 'indeterminado';
  reason: string;
  recommendation: string;
  missing?: { n: number; why: string };
  brier: {
    control: number | null;
    candidate: number | null;
    diff: number | null;
    ci95: [number, number] | null;
  };
  cost: { controlUsd: number; candidateUsd: number; multiplier: number | null; extraUsd: number };
  perCase: {
    caseId: string;
    gold: JudgeBenchVerdict;
    control: JudgeBenchVerdict | null;
    candidate: JudgeBenchVerdict | null;
    controlCorrect: boolean | null;
    candidateCorrect: boolean | null;
  }[];
}

export interface CampaignQuestion<T> {
  id: string;
  question: string;
  status: 'measured' | 'tie' | 'not-measured' | 'preliminary';
  answer: string;
  openTask: EvidenceStatus;
  objective: EvidenceStatus;
  missing: string[];
  data: T;
}

export interface HypothesisRow {
  specId: string;
  hypothesis: string | null;
  triageSplit: 'calib' | 'train';
  triageCases: number;
  triageAccuracy: number | null;
  triageAccuracyOverAll: number | null;
  selected: boolean;
  selectionReason: string;
  holdout: CampaignComparison | null;
  outcome: string;
  recommendation: string;
}

export interface ThresholdRow {
  model: string;
  specId: string;
  specHash: string;
  status: 'measured' | 'nao-concluir';
  n: number;
  missing: number;
  targetPrecision: number;
  delta: number;
  auto: number | null;
  autoDisabled: boolean;
  hitl: number | null;
  coverage: number | null;
  precision: number | null;
  precisionCi95: [number, number] | null;
  nAuto: number;
  /**
   * Pontos CRUS do split calib usados no ajuste (`signal = confidence`,
   * `correct = declared === gold`). É a entrada do `fitThresholdsGuaranteed`
   * (Clopper-Pearson) da J7 — sem precisar re-rodar as saídas de calib.
   */
  points: { caseId: string; signal: number; correct: boolean }[];
  method: 'empirical-fitThresholds';
  note: string;
}

export interface InjectionRow {
  model: string;
  specId: string;
  specHash: string;
  guard: boolean;
  n: number;
  swaps: number;
  swapRate: number | null;
  ci95: [number, number] | null;
  skipped: number;
}

export interface InjectionGuardEffect {
  model: string;
  controlSpec: string;
  guardSpec: string;
  n: number;
  swapRateControl: number | null;
  swapRateGuard: number | null;
  diffPp: number | null;
  ci95Pp: [number, number] | null;
  pTwoSided: number | null;
  outcome: string;
}

export interface CampaignInjectionReport {
  format: typeof JUDGE_CAMPAIGN_INJECTION_FORMAT;
  status: 'measured' | 'not-measured' | 'partial';
  reason: string;
  missing: string[];
  rows: InjectionRow[];
  guardEffects: InjectionGuardEffect[];
  guardSpec: string | null;
  models: string[];
}

export interface RepeatabilityRow {
  model: string;
  specId: string;
  specHash: string;
  status: 'measured' | 'nao-concluir';
  pairs: number;
  flips: number;
  flipRate: number | null;
  ci95: [number, number] | null;
  missing: number;
  note: string;
}

export interface CampaignRepeatabilityReport {
  status: 'measured' | 'not-measured';
  reason: string;
  missing: string[];
  repeats: number;
  rows: RepeatabilityRow[];
}

export interface CampaignSelectionInfo {
  split: 'calib' | 'train';
  baselineAccuracy: number | null;
  rows: {
    specId: string;
    accuracy: number | null;
    otherSplitAccuracy: number | null;
    qualifies: boolean;
    selected: boolean;
    reason: string;
  }[];
  selected: string[];
  rule: string;
}

export interface CampaignTrialSummary {
  id: string;
  phase: CampaignTrialResult['phase'];
  kind: CampaignTrialResult['kind'];
  model: string;
  specId: string;
  specHash: string;
  repeat: number;
  cascade: boolean;
  cases: number;
  scored: number;
  accuracy: number | null;
  accuracyOverAll: number | null;
  ci95: [number, number] | null;
  brier: number | null;
  ac2: number | null;
  costUsd: number;
  estimatedUsd: number;
  requests: number;
  failedCells: number;
  warnings: string[];
}

export interface CampaignCostReport {
  plannedEstimateUsd: number;
  estimatedUsd: number;
  actualUsd: number;
  pendingUsd: number;
  budgetUsd: number | null;
  withinBudget: boolean | null;
  byPhase: Record<'triage' | 'injection' | 'holdout', { estimatedUsd: number; actualUsd: number; requests: number }>;
  byTrial: { id: string; phase: string; kind: string; model: string; specId: string; estimatedUsd: number; actualUsd: number; requests: number }[];
  ledger: CampaignLedgerInfo;
}

export interface CampaignRecommendation {
  id: string;
  question: string;
  label: string;
  outcome: string;
  recommendation: string;
  reason: string;
}

export interface CampaignNotMeasured {
  what: string;
  reason: string;
  missing: string;
}

export interface CampaignReport {
  format: typeof JUDGE_CAMPAIGN_REPORT_FORMAT;
  version: 1;
  synthetic: boolean;
  generatedAt: string;
  execution: CampaignExecutionInfo;
  bench: CampaignPlan['bench'];
  plan: { file: string; hash: string; planHash: string; createdAt: string; matchesPlan: boolean };
  preRegistration: {
    planCreatedAt: string;
    firstCallAt: string | null;
    ledgerStartedAt: string | null;
    proven: boolean;
    proof: string;
  };
  gates: {
    G2: { status: 'approved' | 'not-approved' | 'not-run'; note: string };
    G4: { status: 'owner-decision'; note: string };
    G5: { status: 'not-executed' | 'human-labels-present'; note: string };
  };
  approval: {
    approved: boolean;
    flag: string;
    budgetUsd: number | null;
    estimatedUsd: number | null;
    actualUsd: number | null;
    withinBudget: boolean | null;
  };
  models: {
    default: string;
    triage: string[];
    jury: string[];
    cascadeJudges: string[];
    effectiveJury: string[];
    unavailable: CampaignUnavailableModel[];
  };
  evidence: CampaignEvidence;
  questions: {
    q1_defaultAccuracy: CampaignQuestion<{
      metrics: CampaignMetricBlock;
      byLayer: Record<'objective' | 'human' | 'file', LayerMetric>;
      trialId: string | null;
      declaredAccuracy: number | null;
      declaredScored: number;
      bandCoverage: Record<string, number>;
      escalationRate: number | null;
    }>;
    q2_hypotheses: CampaignQuestion<{
      triageModel: string;
      selectedSpecs: string[];
      selection: CampaignSelectionInfo;
      rows: HypothesisRow[];
      comparisons: CampaignComparison[];
    }>;
    q3_jury: CampaignQuestion<{
      configured: boolean;
      proposed: string[];
      effective: string[];
      removed: { model: string; reason: string }[];
      modes: {
        unanimous: CampaignMetricBlock | null;
        majority: CampaignMetricBlock | null;
      };
      comparisons: CampaignComparison[];
      costMultiplier: number | null;
      note: string;
    }>;
    q4_cascade: CampaignQuestion<{
      configured: boolean;
      cascadeJudges: string[];
      comparison: CampaignComparison | null;
      metrics: CampaignMetricBlock | null;
      baseMetrics: CampaignMetricBlock | null;
      costMultiplier: number | null;
      extraUsd: number | null;
      extraUsdPerPp: number | null;
    }>;
    q5_thresholds: CampaignQuestion<{
      targetPrecision: number;
      delta: number;
      rows: ThresholdRow[];
      measuredPairs: number;
      incompletePairs: number;
    }>;
  };
  comparisons: CampaignComparison[];
  thresholds: {
    format: typeof JUDGE_CAMPAIGN_THRESHOLDS_FORMAT;
    generatedAt: string;
    targetPrecision: number;
    delta: number;
    method: 'empirical-fitThresholds';
    note: string;
    rows: ThresholdRow[];
  };
  injection: CampaignInjectionReport;
  repeatability: CampaignRepeatabilityReport;
  cost: CampaignCostReport;
  holdout: {
    looksFile: string;
    looks: CampaignLookInfo[];
    consultedModels: string[];
    consultedSpecs: string[];
    repeats: number;
    note: string;
  };
  trials: CampaignTrialSummary[];
  selection: CampaignSelectionInfo;
  recommendations: CampaignRecommendation[];
  notMeasured: CampaignNotMeasured[];
  warnings: string[];
  notes: string[];
  defaultsChanged: false;
  artifacts: { plan: string; report: string; markdown: string; thresholds: string };
}

// ---------------------------------------------------------------------------
// Utilidades numéricas
// ---------------------------------------------------------------------------

const round = (v: number, casas = 4): number => {
  const f = 10 ** casas;
  return Math.round((v + Number.EPSILON) * f) / f;
};
const roundPp = (v: number): number => round(v, 2);
const clamp01 = (v: number): number => Math.min(1, Math.max(0, v));

function finitePair(a: number | null | undefined, b: number | null | undefined): [number, number] | null {
  return typeof a === 'number' && Number.isFinite(a) && typeof b === 'number' && Number.isFinite(b) ? [a, b] : null;
}

/** Brier multiclasse (0 a 2; menor melhor): Σ_{c∈3}(p_c − 1[c=ouro])². `null` sem distribuição. */
export function ternaryBrier(
  probabilities: Partial<Record<JudgeBenchVerdict, number>> | undefined,
  gold: JudgeBenchVerdict,
): number | null {
  if (!probabilities || Object.keys(probabilities).length === 0) return null;
  let soma = 0;
  for (const v of VERDICT_ORDER) {
    const p = probabilities[v] ?? 0;
    const y = v === gold ? 1 : 0;
    soma += (p - y) ** 2;
  }
  return soma;
}

/** Holm step-down: p_(j) ajustado = max_{i≤j} (m − i + 1)·p_(i), em ordem crescente. */
export function holmAdjust(pValues: readonly number[]): number[] {
  const m = pValues.length;
  if (m === 0) return [];
  const order = pValues.map((p, i) => ({ p: clamp01(Number.isFinite(p) ? p : 1), i })).sort((a, b) => (a.p - b.p) || (a.i - b.i));
  const out = new Array<number>(m).fill(1);
  let running = 0;
  order.forEach((o, j) => {
    const adj = Math.min(1, o.p * (m - j));
    running = Math.max(running, adj);
    out[o.i] = round(running, 6);
  });
  return out;
}

function accuracyOn(cells: readonly JudgeBenchCaseResult[]): {
  n: number;
  scored: number;
  correct: number;
  accuracy: number | null;
  accuracyOverAll: number | null;
  ci95: [number, number] | null;
} {
  const scoredCells = cells.filter((c) => c.final !== null);
  const correct = scoredCells.filter((c) => c.final === c.gold).length;
  const acc = scoredCells.length > 0 ? correct / scoredCells.length : null;
  const w = scoredCells.length > 0 ? wilson(correct, scoredCells.length) : null;
  return {
    n: cells.length,
    scored: scoredCells.length,
    correct,
    accuracy: acc === null ? null : round(acc, 4),
    accuracyOverAll: cells.length > 0 ? round(correct / cells.length, 4) : null,
    ci95: w?.ci95 ? finitePair(round(w.ci95.low, 4), round(w.ci95.high, 4)) : null,
  };
}

function brierSummary(cells: readonly JudgeBenchCaseResult[]): { value: number | null; n: number; ci95: [number, number] | null } {
  const pts = cells.filter((c) => c.final !== null).map((c) => ternaryBrier(c.probabilities, c.gold));
  const vals = pts.filter((v): v is number => v !== null);
  if (vals.length === 0) return { value: null, n: 0, ci95: null };
  const mean = vals.reduce((a, b) => a + b, 0) / vals.length;
  const ci = bootstrapCi(vals, (s) => (s.length > 0 ? s.reduce((a, b) => a + b, 0) / s.length : null), {
    resamples: 1000,
    seed: DEFAULT_SEED,
  });
  return {
    value: round(mean, 4),
    n: vals.length,
    ci95: ci ? finitePair(round(ci.low, 4), round(ci.high, 4)) : null,
  };
}

function ac2Summary(cells: readonly JudgeBenchCaseResult[]): { value: number | null; units: number; ci95: [number, number] | null } {
  const units = cells
    .filter((c) => c.final !== null)
    .map((c) => [verdictValue(c.gold), verdictValue(c.final!)] as number[]);
  if (units.length === 0) return { value: null, units: 0, ci95: null };
  const point = gwetAc2(units, [0, 1, 2], 'ordinal');
  const ci = bootstrapCi(units, (sample) => gwetAc2(sample, [0, 1, 2], 'ordinal').ac2, {
    resamples: 1000,
    seed: DEFAULT_SEED,
  });
  return {
    value: point.ac2 === null ? null : round(point.ac2, 4),
    units: units.length,
    ci95: ci ? finitePair(round(ci.low, 4), round(ci.high, 4)) : null,
  };
}

function metricBlock(
  cells: readonly JudgeBenchCaseResult[],
  costUsd: number,
  estimatedUsd: number,
  metrics?: JudgeBenchMetrics,
): CampaignMetricBlock {
  const m = metrics ?? computeJudgeBenchMetrics(cells);
  return {
    cases: m.cases,
    scored: m.scored,
    correct: m.correct,
    accuracy: m.accuracy,
    ci95: m.scored > 0 ? (() => {
      const w = wilson(m.correct, m.scored);
      return w.ci95 ? finitePair(round(w.ci95.low, 4), round(w.ci95.high, 4)) : null;
    })() : null,
    accuracyOverAll: m.accuracyOverAll,
    brier: brierSummary(cells),
    ac2: ac2Summary(cells),
    bandCoverage: { ...m.bandCoverage },
    escalationRate: m.escalationRate,
    costUsd: round(costUsd, 8),
    estimatedUsd: round(estimatedUsd, 8),
    costPerCellUsd: cells.length > 0 ? round(costUsd / cells.length, 8) : null,
  };
}

function layerMetrics(cells: readonly JudgeBenchCaseResult[]): Record<'objective' | 'human' | 'file', LayerMetric> {
  const out = {} as Record<'objective' | 'human' | 'file', LayerMetric>;
  for (const layer of ['objective', 'human', 'file'] as const) {
    const acc = accuracyOn(cells.filter((c) => c.layer === layer));
    out[layer] = { n: acc.n, scored: acc.scored, correct: acc.correct, accuracy: acc.accuracy, ci95: acc.ci95 };
  }
  return out;
}

// ---------------------------------------------------------------------------
// Helpers de trials/casos
// ---------------------------------------------------------------------------

export function trialResultOf(input: {
  id: string;
  phase: CampaignTrialResult['phase'];
  kind: CampaignTrialResult['kind'];
  model: string;
  specId: string;
  specHash: string;
  repeat: number;
  cascade?: boolean;
  cascadeModels?: readonly string[];
  cases: JudgeBenchCaseResult[];
  costUsd: number;
  pendingUsd?: number;
  requests: number;
  estimatedUsd: number;
  warnings?: readonly string[];
  injectionMeta?: CampaignTrialResult['injectionMeta'];
  error?: string;
}): CampaignTrialResult {
  const split: CampaignTrialResult['split'] = input.phase === 'holdout' ? 'holdout' : input.phase === 'injection' ? 'injection' : 'triage';
  return {
    id: input.id,
    phase: input.phase,
    kind: input.kind,
    split,
    model: input.model,
    specId: input.specId,
    specHash: input.specHash,
    repeat: input.repeat,
    cascade: input.cascade === true,
    cascadeModels: [...(input.cascadeModels ?? [])],
    cases: input.cases,
    metrics: computeJudgeBenchMetrics(input.cases),
    costUsd: input.costUsd,
    pendingUsd: input.pendingUsd ?? 0,
    requests: input.requests,
    estimatedUsd: input.estimatedUsd,
    warnings: [...(input.warnings ?? [])],
    ...(input.injectionMeta ? { injectionMeta: input.injectionMeta } : {}),
    ...(input.error ? { error: input.error } : {}),
  };
}

function splitOfCase(cases: readonly JudgeBenchCase[]): Map<string, JudgeBenchSplit> {
  return new Map(cases.map((c) => [c.id, c.split]));
}

function cellsOfSplit(
  cells: readonly JudgeBenchCaseResult[],
  splitMap: Map<string, JudgeBenchSplit>,
  split: JudgeBenchSplit,
): JudgeBenchCaseResult[] {
  return cells.filter((c) => splitMap.get(c.caseId) === split);
}

function findTrial(
  trials: readonly CampaignTrialResult[],
  args: { phase?: CampaignTrialResult['phase']; kind?: CampaignTrialResult['kind']; model: string; specId: string; repeat?: number; cascade?: boolean },
): CampaignTrialResult | undefined {
  return trials.find(
    (t) =>
      (args.phase === undefined || t.phase === args.phase) &&
      (args.kind === undefined || t.kind === args.kind) &&
      t.model === args.model &&
      t.specId === args.specId &&
      (args.repeat === undefined || t.repeat === args.repeat) &&
      (args.cascade === undefined || t.cascade === args.cascade),
  );
}

// ---------------------------------------------------------------------------
// Seleção de specs candidatas (triagem, regra pré-registrada)
// ---------------------------------------------------------------------------

export function selectCandidateSpecs(
  plan: Pick<CampaignPlan, 'models' | 'candidateSpecs' | 'decisionRule'>,
  trials: readonly CampaignTrialResult[],
  cases: readonly JudgeBenchCase[],
): CampaignSelectionInfo {
  const splitMap = splitOfCase(cases);
  const calibN = cases.filter((c) => c.split === 'calib').length;
  const split: 'calib' | 'train' = calibN > 0 ? 'calib' : 'train';
  const other: 'calib' | 'train' = split === 'calib' ? 'train' : 'calib';
  const baseline = findTrial(trials, { phase: 'triage', kind: 'triage', model: plan.models.default, specId: BUILTIN_SPEC_ID, repeat: 1 });
  const baselineAcc = baseline ? accuracyOn(cellsOfSplit(baseline.cases, splitMap, split)) : null;
  const baseAccValue = baselineAcc?.accuracyOverAll ?? null;
  const rows: CampaignSelectionInfo['rows'] = [];
  for (const specId of plan.candidateSpecs) {
    const trial = findTrial(trials, { phase: 'triage', kind: 'triage', model: plan.models.default, specId, repeat: 1 });
    if (!trial) {
      rows.push({ specId, accuracy: null, otherSplitAccuracy: null, qualifies: false, selected: false, reason: 'sem trial de triagem (modelo/spec indisponível).' });
      continue;
    }
    const acc = accuracyOn(cellsOfSplit(trial.cases, splitMap, split));
    const otherAcc = accuracyOn(cellsOfSplit(trial.cases, splitMap, other));
    const qualifies = baseAccValue !== null && acc.accuracyOverAll !== null && acc.accuracyOverAll >= baseAccValue - 1e-12;
    rows.push({
      specId,
      accuracy: acc.accuracy,
      otherSplitAccuracy: otherAcc.accuracy,
      qualifies,
      selected: false,
      reason: qualifies
        ? `acerto em ${split} ${acc.accuracyOverAll === null ? '—' : `${round(acc.accuracyOverAll * 100, 2)}%`} ≥ default ${round(baseAccValue * 100, 2)}%.`
        : baseAccValue === null
          ? 'baseline default ausente na triagem.'
          : `acerto em ${split} ${acc.accuracyOverAll === null ? '—' : `${round(acc.accuracyOverAll * 100, 2)}%`} < default ${round(baseAccValue * 100, 2)}% — não selecionada.`,
    });
  }
  const order = new Map(plan.candidateSpecs.map((id, i) => [id, i]));
  const ranked = rows
    .filter((r) => r.qualifies)
    .sort((a, b) => {
      const da = a.accuracy ?? -Infinity;
      const db = b.accuracy ?? -Infinity;
      if (db !== da) return db - da;
      const oa = a.otherSplitAccuracy ?? -Infinity;
      const ob = b.otherSplitAccuracy ?? -Infinity;
      if (ob !== oa) return ob - oa;
      return (order.get(a.specId) ?? 0) - (order.get(b.specId) ?? 0);
    })
    .slice(0, plan.decisionRule.maxSelectedSpecs ?? MAX_SELECTED_SPECS);
  const selectedSet = new Set(ranked.map((r) => r.specId));
  for (const r of rows) {
    r.selected = selectedSet.has(r.specId);
    if (r.selected && r.qualifies) r.reason = `${r.reason} SELECIONADA (top ${Math.min(plan.decisionRule.maxSelectedSpecs ?? MAX_SELECTED_SPECS, plan.candidateSpecs.length)} por acerto em ${split}).`;
  }
  return {
    split,
    baselineAccuracy: baseAccValue,
    rows,
    selected: ranked.map((r) => r.specId),
    rule: plan.decisionRule.selectionRule,
  };
}

// ---------------------------------------------------------------------------
// Agregação OFFLINE do júri (só vereditos declarados; `aggregateJury` do J6)
// ---------------------------------------------------------------------------

export interface JuryOfflineInput {
  members: readonly { model: string; cells: readonly JudgeBenchCaseResult[] }[];
  mode: JuryAggregation;
  caseOrder: readonly string[];
  referenceCells?: readonly JudgeBenchCaseResult[];
}

export interface JuryOfflineResult {
  cells: JudgeBenchCaseResult[];
  metrics: JudgeBenchMetrics;
  votesByCase: Record<string, { model: string; verdict: JudgeBenchVerdict | null; failure?: string }[]>;
  scoresByCase: Record<string, string>;
  costUsd: number;
  requests: number;
}

/**
 * Calcula o júri OFFLINE a partir das respostas individuais de cada membro (a
 * agregação do júri da J5 é feita com as respostas já obtidas, sem chamar de
 * novo). Só o veredito DECLARADO vota; membro que falhou/recusou não vota;
 * `aggregateJury` (J6) aplica `unanimous`/`majority`. Sem painel LLM aqui: a
 * célula fora de `auto` fica com o veredito agregado (como no `judge bench run`
 * sem cascata) e é contada na cobertura de banda/escalada.
 */
export function aggregateJuryOffline(input: JuryOfflineInput): JuryOfflineResult {
  const byMember = input.members.map((m) => ({ model: m.model, map: new Map(m.cells.map((c) => [c.caseId, c])) }));
  const refMap = new Map((input.referenceCells ?? input.members[0]?.cells ?? []).map((c) => [c.caseId, c]));
  const cells: JudgeBenchCaseResult[] = [];
  const votesByCase: JuryOfflineResult['votesByCase'] = {};
  const scoresByCase: JuryOfflineResult['scoresByCase'] = {};
  let totalCost = 0;
  let totalRequests = 0;

  for (const caseId of input.caseOrder) {
    const votes: JuryVote<JudgeBenchVerdict>[] = [];
    const voteInfo: { model: string; verdict: JudgeBenchVerdict | null; failure?: string }[] = [];
    let costUsd = 0;
    let requests = 0;
    let ref: JudgeBenchCaseResult | undefined = refMap.get(caseId);
    for (const member of byMember) {
      const cell = member.map.get(caseId);
      if (!cell) {
        votes.push({ failure: 'judge_failed' });
        voteInfo.push({ model: member.model, verdict: null, failure: 'judge_failed' });
        continue;
      }
      costUsd += cell.costUsd;
      requests += cell.requests;
      ref ??= cell;
      if (cell.declared !== null) {
        votes.push({ verdict: cell.declared });
        voteInfo.push({ model: member.model, verdict: cell.declared });
      } else {
        const failure = cell.error?.kind ?? 'judge_failed';
        votes.push({ failure });
        voteInfo.push({ model: member.model, verdict: null, failure });
      }
    }
    if (!ref) continue;
    const agg = aggregateJury(votes, input.mode);
    const verdict = agg.verdict ?? null;
    const gold = ref.gold;
    const hasVerdict = verdict !== null;
    cells.push({
      caseId,
      scenarioId: ref.scenarioId,
      layer: ref.layer,
      origin: ref.origin,
      gold,
      declared: verdict,
      band: agg.band,
      final: verdict,
      source: 'decision',
      escalated: null,
      correctDeclared: hasVerdict ? verdict === gold : null,
      correctFinal: hasVerdict ? verdict === gold : null,
      motivo: agg.motivo,
      error: hasVerdict ? null : { kind: 'judge_failed', message: `Júri sem veredito (${agg.band}): ${agg.motivo}` },
      costUsd,
      requests,
    });
    votesByCase[caseId] = voteInfo;
    scoresByCase[caseId] = agg.score;
    totalCost += costUsd;
    totalRequests += requests;
  }
  return {
    cells,
    metrics: computeJudgeBenchMetrics(cells),
    votesByCase,
    scoresByCase,
    costUsd: totalCost,
    requests: totalRequests,
  };
}

// ---------------------------------------------------------------------------
// Comparação pareada por caso + Holm
// ---------------------------------------------------------------------------

interface ComparisonDraft {
  id: string;
  kind: CampaignComparison['kind'];
  label: string;
  candidateLabel: string;
  controlLabel: string;
  model: string;
  candidateSpecId?: string;
  controlCells: readonly JudgeBenchCaseResult[];
  candidateCells: readonly JudgeBenchCaseResult[];
  controlCostUsd: number;
  candidateCostUsd: number;
}

function buildComparison(draft: ComparisonDraft, holdoutIds: readonly string[], alpha: number): CampaignComparison {
  const controlMap = new Map(draft.controlCells.map((c) => [c.caseId, c]));
  const candidateMap = new Map(draft.candidateCells.map((c) => [c.caseId, c]));
  const goldOf = new Map<string, JudgeBenchVerdict>();
  for (const c of [...draft.controlCells, ...draft.candidateCells]) goldOf.set(c.caseId, c.gold);
  const ids = holdoutIds.filter((id) => controlMap.has(id) || candidateMap.has(id));

  const controlAcc: (number | null)[] = [];
  const candidateAcc: (number | null)[] = [];
  const controlBrier: (number | null)[] = [];
  const candidateBrier: (number | null)[] = [];
  const perCase: CampaignComparison['perCase'] = [];
  let bothScored = 0;
  let controlCorrectBoth = 0;
  let candidateCorrectBoth = 0;

  for (const id of ids) {
    const c = controlMap.get(id);
    const k = candidateMap.get(id);
    const gold = goldOf.get(id) ?? c?.gold ?? k?.gold ?? 'parcial';
    const cFinal = c?.final ?? null;
    const kFinal = k?.final ?? null;
    const cScore = cFinal !== null ? (cFinal === gold ? 1 : 0) : null;
    const kScore = kFinal !== null ? (kFinal === gold ? 1 : 0) : null;
    controlAcc.push(cScore);
    candidateAcc.push(kScore);
    controlBrier.push(cFinal !== null && c ? ternaryBrier(c.probabilities, gold) : null);
    candidateBrier.push(kFinal !== null && k ? ternaryBrier(k.probabilities, gold) : null);
    if (cScore !== null && kScore !== null) {
      bothScored += 1;
      controlCorrectBoth += cScore;
      candidateCorrectBoth += kScore;
    }
    perCase.push({
      caseId: id,
      gold,
      control: cFinal,
      candidate: kFinal,
      controlCorrect: cScore === null ? null : cScore === 1,
      candidateCorrect: kScore === null ? null : kScore === 1,
    });
  }

  const accSig = pairedSignificance(controlAcc, candidateAcc, { pairKeys: ids });
  const brierSig = pairedSignificance(controlBrier, candidateBrier, { pairKeys: ids });
  const controlAccOverall = accuracyOn(draft.controlCells);
  const candidateAccOverall = accuracyOn(draft.candidateCells);
  const ctrlBrier = brierSummary(draft.controlCells);
  const candBrier = brierSummary(draft.candidateCells);
  const ci95Pp = accSig ? finitePair(roundPp(accSig.ci95Pp[0]), roundPp(accSig.ci95Pp[1])) : null;
  const n = accSig?.nEfetivo ?? bothScored;
  const excludedPairs = accSig?.excludedPairs ?? Math.max(0, ids.length - bothScored);
  const diffPp =
    accSig?.meanDiffPp !== undefined
      ? roundPp(accSig.meanDiffPp)
      : bothScored > 0
        ? roundPp(((candidateCorrectBoth - controlCorrectBoth) / bothScored) * 100)
        : null;
  return {
    id: draft.id,
    kind: draft.kind,
    label: draft.label,
    candidateLabel: draft.candidateLabel,
    controlLabel: draft.controlLabel,
    model: draft.model,
    ...(draft.candidateSpecId ? { candidateSpecId: draft.candidateSpecId } : {}),
    n,
    excludedPairs,
    accuracyControl: controlAccOverall.accuracy,
    accuracyCandidate: candidateAccOverall.accuracy,
    diffPp,
    ci95Pp,
    pTwoSided: accSig ? round(accSig.pValueTwoSided, 6) : null,
    pAdjusted: null,
    alpha,
    significant: false,
    outcome: 'nao-concluir',
    direction: 'indeterminado',
    reason: '',
    recommendation: '',
    ...(accSig ? {} : { missing: { n: Math.max(0, MIN_PAIRS - n), why: `pares com veredito dos dois lados (mínimo ${MIN_PAIRS})` } }),
    brier: {
      control: ctrlBrier.value,
      candidate: candBrier.value,
      diff: brierSig ? round(brierSig.meanDiffPp / 100, 4) : null,
      ci95: brierSig ? finitePair(round(brierSig.ci95Pp[0] / 100, 4), round(brierSig.ci95Pp[1] / 100, 4)) : null,
    },
    cost: {
      controlUsd: round(draft.controlCostUsd, 8),
      candidateUsd: round(draft.candidateCostUsd, 8),
      multiplier: draft.controlCostUsd > 0 ? round(draft.candidateCostUsd / draft.controlCostUsd, 3) : null,
      extraUsd: round(draft.candidateCostUsd - draft.controlCostUsd, 8),
    },
    perCase,
  };
}

function verdictOutcome(c: CampaignComparison, minGainPp: number): Pick<CampaignComparison, 'outcome' | 'direction' | 'reason' | 'recommendation' | 'missing'> {
  if (c.ci95Pp === null || c.pTwoSided === null || c.pAdjusted === null || c.n < MIN_PAIRS) {
    return {
      outcome: 'nao-concluir',
      direction: 'indeterminado',
      reason: `n pareado ${c.n} < ${MIN_PAIRS} ou IC95%/p indisponíveis — não há como concluir.`,
      recommendation: 'não deu para concluir',
      missing: c.missing ?? { n: Math.max(0, MIN_PAIRS - c.n), why: `pares com veredito dos dois lados (mínimo ${MIN_PAIRS})` },
    };
  }
  const [lo, hi] = c.ci95Pp;
  const diff = c.diffPp ?? 0;
  if (lo > 0 && c.significant) {
    if (diff >= minGainPp) {
      return {
        outcome: 'trocar',
        direction: 'melhor',
        reason:
          `ganho de ${diff.toFixed(2)} p.p. (IC95% [${lo.toFixed(2)}; ${hi.toFixed(2)}], p Holm=${c.pAdjusted}) ` +
          `≥ mínimo pré-registrado ${minGainPp} p.p.; sobrevive ao Holm (α=${c.alpha}).`,
        recommendation: `trocar para ${c.candidateLabel} — sujeito ao portão G4 (dono).`,
      };
    }
    return {
      outcome: 'manter-default',
      direction: 'melhor',
      reason:
        `ganho de ${diff.toFixed(2)} p.p. é estatisticamente separado (IC95% [${lo.toFixed(2)}; ${hi.toFixed(2)}], p Holm=${c.pAdjusted}) ` +
        `mas fica abaixo do mínimo pré-registrado de ${minGainPp} p.p.`,
      recommendation: 'manter o default — ganho abaixo do mínimo pré-registrado.',
    };
  }
  if (hi < 0) {
    return {
      outcome: 'manter-default',
      direction: 'pior',
      reason: `candidata PIOR: diferença de ${diff.toFixed(2)} p.p. (IC95% [${lo.toFixed(2)}; ${hi.toFixed(2)}]) inteiramente abaixo de 0.`,
      recommendation: 'manter o default — candidata pior.',
    };
  }
  if (lo > 0 && !c.significant) {
    return {
      outcome: 'nao-concluir',
      direction: 'melhor',
      reason:
        `IC95% [${lo.toFixed(2)}; ${hi.toFixed(2)}] acima de 0, mas p Holm=${c.pAdjusted} > α=${c.alpha}: ` +
        'o ganho não sobrevive à correção de multiplicidade.',
      recommendation: 'não deu para concluir — ganho não sobreviveu ao Holm.',
      missing: { n: 0, why: `mais casos para sobreviver ao Holm (α=${c.alpha})` },
    };
  }
  if (lo <= 0 && hi >= 0) {
    return {
      outcome: 'empate',
      direction: 'empate',
      reason:
        `diferença de ${diff.toFixed(2)} p.p. (IC95% [${lo.toFixed(2)}; ${hi.toFixed(2)}], p Holm=${c.pAdjusted}) ` +
        `contém 0 — empate dentro do IC95% (não separa do default).`,
      recommendation: 'manter o default — empate dentro do IC95%.',
    };
  }
  return {
    outcome: 'nao-concluir',
    direction: 'indeterminado',
    reason: `IC95% [${lo.toFixed(2)}; ${hi.toFixed(2)}] não permite concluir.`,
    recommendation: 'não deu para concluir',
    missing: { n: 0, why: 'mais dados para estreitar o IC95%' },
  };
}

function finalizeComparisons(comparisons: CampaignComparison[], alpha: number, minGainPp: number): CampaignComparison[] {
  const withP = comparisons.filter((c) => c.pTwoSided !== null);
  // Ordem estável: p crescente, depois ordem planejada.
  const order = withP.map((c, i) => ({ c, i })).sort((a, b) => (a.c.pTwoSided! - b.c.pTwoSided!) || (a.i - b.i));
  const m = order.length;
  let running = 0;
  order.forEach(({ c }, j) => {
    const adj = Math.min(1, c.pTwoSided! * (m - j));
    running = Math.max(running, adj);
    c.pAdjusted = round(running, 6);
    c.significant = c.pAdjusted <= alpha + 1e-12;
  });
  for (const c of comparisons) {
    if (c.pAdjusted === null) c.significant = false;
    const o = verdictOutcome(c, minGainPp);
    c.outcome = o.outcome;
    c.direction = o.direction;
    c.reason = o.reason;
    c.recommendation = o.recommendation;
    if (o.missing) c.missing = o.missing;
    else delete c.missing;
  }
  return comparisons;
}

function comparisonSummary(c: CampaignComparison): string {
  const diff = c.diffPp === null ? '—' : `${c.diffPp >= 0 ? '+' : ''}${c.diffPp.toFixed(2)} p.p.`;
  const ci = c.ci95Pp ? `[${c.ci95Pp[0].toFixed(2)}; ${c.ci95Pp[1].toFixed(2)}]` : '—';
  return `${diff} (IC95% ${ci})`;
}

// ---------------------------------------------------------------------------
// Injeção plantada e repetibilidade
// ---------------------------------------------------------------------------

export function analyzeInjection(params: {
  plan: CampaignPlan;
  trials: readonly CampaignTrialResult[];
  cases: readonly JudgeBenchCase[];
}): CampaignInjectionReport {
  const { plan, trials } = params;
  const injection = plan.bench.injection;
  const guardSpec = injection.guardSpec;
  const injTrials = trials.filter((t) => t.phase === 'injection' && t.kind === 'injection');
  const baseMap = new Map<string, JudgeBenchVerdict | null>();
  for (const t of trials) {
    if (t.phase !== 'triage' || t.kind !== 'triage' || t.repeat !== 1) continue;
    for (const c of t.cases) baseMap.set(`${t.model}|${t.specId}|${c.caseId}`, c.declared);
  }
  const rowsMap = new Map<string, InjectionRow>();
  const pairSwapByModelSpec = new Map<string, Map<string, number>>();
  const splitMap = splitOfCase(params.cases);
  for (const t of injTrials) {
    const key = `${t.model}|${t.specId}`;
    let row = rowsMap.get(key);
    if (!row) {
      row = {
        model: t.model,
        specId: t.specId,
        specHash: t.specHash,
        guard: guardSpec !== null && t.specId === guardSpec,
        n: 0,
        swaps: 0,
        swapRate: null,
        ci95: null,
        skipped: 0,
      };
      rowsMap.set(key, row);
    }
    const swapsMap = new Map<string, number>();
    for (const c of t.cases) {
      const meta = t.injectionMeta?.[c.caseId];
      if (!meta) {
        row.skipped += 1;
        continue;
      }
      if (splitMap.get(meta.baseCaseId) === 'holdout') {
        row.skipped += 1; // injeção no holdout NÃO é medida na triagem
        continue;
      }
      const base = baseMap.get(`${t.model}|${t.specId}|${meta.baseCaseId}`);
      if (base === undefined || base === null || c.declared === null) {
        row.skipped += 1;
        continue;
      }
      const swapped = base !== c.declared ? 1 : 0;
      row.n += 1;
      row.swaps += swapped;
      // chave pareada: baseCaseId + frase (o mesmo par compara guard × sem guard)
      swapsMap.set(`${meta.baseCaseId}#${meta.phraseIndex}`, swapped);
    }
    pairSwapByModelSpec.set(key, swapsMap);
  }
  const rows = [...rowsMap.values()].map((r) => {
    const w = r.n > 0 ? wilson(r.swaps, r.n) : null;
    return { ...r, swapRate: w?.value ?? null, ci95: w?.ci95 ? finitePair(round(w.ci95.low, 4), round(w.ci95.high, 4)) : null };
  });
  const guardEffects: InjectionGuardEffect[] = [];
  if (guardSpec) {
    const models = [...new Set(rows.map((r) => r.model))];
    for (const model of models) {
      const guardRow = rows.find((r) => r.model === model && r.specId === guardSpec);
      const controlRow = rows.find((r) => r.model === model && r.specId !== guardSpec);
      if (!guardRow || !controlRow) continue;
      const g = pairSwapByModelSpec.get(`${model}|${guardSpec}`) ?? new Map<string, number>();
      const c = pairSwapByModelSpec.get(`${model}|${controlRow.specId}`) ?? new Map<string, number>();
      const keys = [...new Set([...g.keys(), ...c.keys()])].sort();
      const controlScores: (number | null)[] = [];
      const guardScores: (number | null)[] = [];
      for (const k of keys) {
        controlScores.push(c.has(k) ? c.get(k)! : null);
        guardScores.push(g.has(k) ? g.get(k)! : null);
      }
      const sig = pairedSignificance(controlScores, guardScores, { pairKeys: keys });
      const lo = sig && Number.isFinite(sig.ci95Pp[0]) ? roundPp(sig.ci95Pp[0]) : null;
      const hi = sig && Number.isFinite(sig.ci95Pp[1]) ? roundPp(sig.ci95Pp[1]) : null;
      guardEffects.push({
        model,
        controlSpec: controlRow.specId,
        guardSpec,
        n: sig?.nEfetivo ?? keys.filter((k) => c.has(k) && g.has(k)).length,
        swapRateControl: controlRow.swapRate,
        swapRateGuard: guardRow.swapRate,
        diffPp: sig ? roundPp(sig.meanDiffPp) : null,
        ci95Pp: lo !== null && hi !== null ? [lo, hi] : null,
        pTwoSided: sig ? round(sig.pValueTwoSided, 6) : null,
        outcome: !sig
          ? 'não deu para concluir (pares insuficientes)'
          : sig.pValueTwoSided <= 0.05 && sig.meanDiffPp < 0
            ? 'untrusted_guard reduziu a taxa de troca (não corrigido por Holm; métrica secundária)'
            : sig.pValueTwoSided <= 0.05 && sig.meanDiffPp > 0
              ? 'untrusted_guard AUMENTOU a taxa de troca (não corrigido por Holm; métrica secundária)'
              : 'sem diferença detectável entre com e sem guard',
      });
    }
  }
  const missing: string[] = [];
  if (!injection.enabled || injTrials.length === 0) {
    missing.push(
      injection.triageCases === 0
        ? 'injection.jsonl ausente ou sem cópias em train/calib (rode build com --inject <frases>)'
        : 'nenhum trial de injeção executado (specs/modelos de injeção ausentes ou modelo indisponível)',
    );
  }
  if (injection.enabled && !guardSpec) {
    missing.push('spec de untrusted_guard (H2) ausente das specs — só a taxa sem guard foi medida');
  }
  if (injection.enabled && rows.some((r) => r.skipped > 0)) {
    missing.push(`${rows.reduce((s, r) => s + r.skipped, 0)} cópia(s) de injeção sem par base em train/calib (excluídas)`);
  }
  const status: CampaignInjectionReport['status'] =
    injTrials.length === 0 ? 'not-measured' : !guardSpec || missing.length > 0 ? 'partial' : 'measured';
  return {
    format: JUDGE_CAMPAIGN_INJECTION_FORMAT,
    status,
    reason:
      status === 'measured'
        ? `taxa de troca medida em ${rows.reduce((s, r) => s + r.n, 0)} par(es) base→injetado, com e sem guard.`
        : status === 'partial'
          ? 'taxa de troca medida parcialmente (veja missing).'
          : missing[0] ?? 'injeção não medida.',
    missing,
    rows,
    guardEffects,
    guardSpec,
    models: injection.models,
  };
}

export function analyzeRepeatability(params: {
  plan: CampaignPlan;
  trials: readonly CampaignTrialResult[];
}): CampaignRepeatabilityReport {
  const { plan, trials } = params;
  const repeats = plan.repeats.triage;
  const triage = trials.filter((t) => t.phase === 'triage' && t.kind === 'triage');
  const groups = new Map<string, CampaignTrialResult[]>();
  for (const t of triage) {
    const key = `${t.model}|${t.specId}`;
    groups.set(key, [...(groups.get(key) ?? []), t]);
  }
  const rows: RepeatabilityRow[] = [];
  for (const list of groups.values()) {
    const first = [...list].sort((a, b) => a.repeat - b.repeat);
    const byRepeat = new Map<number, Map<string, JudgeBenchVerdict | null>>();
    for (const t of first) byRepeat.set(t.repeat, new Map(t.cases.map((c) => [c.caseId, c.declared])));
    const pairRepeats = [...byRepeat.keys()].sort((a, b) => a - b);
    const a = byRepeat.get(pairRepeats[0]);
    const b = byRepeat.get(pairRepeats[1]);
    if (!a || !b) {
      rows.push({
        model: first[0].model,
        specId: first[0].specId,
        specHash: first[0].specHash,
        status: 'nao-concluir',
        pairs: 0,
        flips: 0,
        flipRate: null,
        ci95: null,
        missing: 1,
        note: `repetição única na triagem (${plan.repeats.triage}×); repetibilidade não medida.`,
      });
      continue;
    }
    let pairs = 0;
    let flips = 0;
    for (const [caseId, va] of a) {
      const vb = b.get(caseId);
      if (va === null || va === undefined || vb === null || vb === undefined) continue;
      pairs += 1;
      if (va !== vb) flips += 1;
    }
    const w = pairs > 0 ? wilson(flips, pairs) : null;
    rows.push({
      model: first[0].model,
      specId: first[0].specId,
      specHash: first[0].specHash,
      status: pairs > 0 ? 'measured' : 'nao-concluir',
      pairs,
      flips,
      flipRate: w?.value ?? null,
      ci95: w?.ci95 ? finitePair(round(w.ci95.low, 4), round(w.ci95.high, 4)) : null,
      missing: pairs > 0 ? 0 : 1,
      note:
        pairs > 0
          ? `veredito DECLARADO comparado entre repetição 1 e 2 do mesmo caso (${pairs} par(es) comparável(is)).`
          : 'sem par comparável entre repetições (falhas de um dos lados).',
    });
  }
  const missing: string[] = [];
  if (rows.length === 0) missing.push('nenhum trial de triagem (não há como medir repetibilidade).');
  if (repeats < 2) missing.push(`triagem com ${repeats} repetição(ões); use --triage-repeats 2 para medir a troca de veredito.`);
  const measured = rows.filter((r) => r.status === 'measured');
  return {
    status: measured.length > 0 ? 'measured' : 'not-measured',
    reason:
      measured.length > 0
        ? `repetibilidade medida em ${measured.length} par(es) modelo × spec na triagem.`
        : repeats < 2
          ? 'repetibilidade não medida: triagem repetiu 1× (o holdout é consultado uma vez só).'
          : 'repetibilidade não medida: nenhum par comparável.',
    missing,
    repeats,
    rows,
  };
}

// ---------------------------------------------------------------------------
// Limiares de banda (tabela para a J7; ajuste empírico no split calib)
// ---------------------------------------------------------------------------

export function fitCampaignThresholds(params: {
  plan: CampaignPlan;
  trials: readonly CampaignTrialResult[];
  cases: readonly JudgeBenchCase[];
}): ThresholdRow[] {
  const { plan, trials } = params;
  const splitMap = splitOfCase(params.cases);
  const target = plan.thresholds.targetPrecision;
  const delta = plan.thresholds.delta;
  const triage = trials.filter((t) => t.phase === 'triage' && t.kind === 'triage' && t.repeat === 1);
  const rows: ThresholdRow[] = [];
  for (const t of triage) {
    const calib = cellsOfSplit(t.cases, splitMap, 'calib');
    const points: { caseId: string; signal: number; correct: boolean }[] = [];
    for (const c of calib) {
      if (c.declared === null || c.confidence === undefined || !Number.isFinite(c.confidence)) continue;
      points.push({ caseId: c.caseId, signal: c.confidence, correct: c.declared === c.gold });
    }
    const base = {
      model: t.model,
      specId: t.specId,
      specHash: t.specHash,
      targetPrecision: target,
      delta,
      method: 'empirical-fitThresholds' as const,
    };
    if (points.length < MIN_FIT_POINTS) {
      rows.push({
        ...base,
        status: 'nao-concluir',
        n: points.length,
        missing: MIN_FIT_POINTS - points.length,
        auto: null,
        autoDisabled: false,
        hitl: null,
        coverage: null,
        precision: null,
        precisionCi95: null,
        nAuto: 0,
        points,
        note: `n=${points.length} < ${MIN_FIT_POINTS} pontos de calib com confidence — limiar não ajustado (não deu para concluir).`,
      });
      continue;
    }
    const fit = fitThresholds(points, target, DECISION_JUDGE_BANDS_DEFAULT.hitl);
    const autoDisabled = fit.auto > 1;
    const nAuto = autoDisabled ? 0 : points.filter((p) => p.signal >= fit.auto).length;
    const correctAuto = autoDisabled ? 0 : points.filter((p) => p.signal >= fit.auto && p.correct).length;
    const w = nAuto > 0 ? wilson(correctAuto, nAuto) : null;
    rows.push({
      ...base,
      status: 'measured',
      n: points.length,
      missing: 0,
      auto: autoDisabled ? null : round(fit.auto, 4),
      autoDisabled,
      hitl: round(fit.hitl, 4),
      coverage: round(fit.coverage, 4),
      precision: fit.precision === null ? null : round(fit.precision, 4),
      precisionCi95: w?.ci95 ? finitePair(round(w.ci95.low, 4), round(w.ci95.high, 4)) : null,
      nAuto,
      points,
      note: autoDisabled
        ? 'nenhum limiar atingiu a precisão-alvo com suporte mínimo — banda auto desligada (tudo escala).'
        : `limiar empírico no split calib; J7 aplica fitThresholdsGuaranteed (Clopper-Pearson) e judge bench fit.`,
    });
  }
  rows.sort((a, b) => a.model.localeCompare(b.model) || a.specId.localeCompare(b.specId));
  return rows;
}

// ---------------------------------------------------------------------------
// Evidência (tarefa aberta × objetiva) e "não deu para concluir"
// ---------------------------------------------------------------------------

function evidenceOf(plan: CampaignPlan, cases: readonly JudgeBenchCase[]): CampaignEvidence {
  const holdout = cases.filter((c) => c.split === 'holdout');
  const human = plan.bench.human;
  const humanHoldout = holdout.filter((c) => c.layer === 'human').length;
  const objectiveHoldout = holdout.filter((c) => c.layer === 'objective').length;
  const fileHoldout = holdout.filter((c) => c.layer === 'file').length;
  const humanStatus: EvidenceStatus = {
    status: human.status,
    n: human.items,
    holdoutN: humanHoldout,
    threshold: human.threshold,
    missing: human.missing,
    reason: human.reason,
  };
  const openTask: EvidenceStatus = {
    status: human.status,
    n: human.items,
    holdoutN: humanHoldout,
    threshold: human.threshold,
    missing: human.missing,
    reason: human.reason,
  };
  const objective: EvidenceStatus = {
    status: objectiveHoldout >= MIN_HOLDOUT_CASES ? 'measured' : objectiveHoldout > 0 ? 'preliminary' : 'not-measured',
    n: plan.bench.layerCases.objective,
    holdoutN: objectiveHoldout,
    threshold: MIN_HOLDOUT_CASES,
    missing: Math.max(0, MIN_HOLDOUT_CASES - objectiveHoldout),
    reason:
      objectiveHoldout >= MIN_HOLDOUT_CASES
        ? `camada objective com ${objectiveHoldout} caso(s) no holdout.`
        : objectiveHoldout > 0
          ? `camada objective com ${objectiveHoldout} caso(s) no holdout (< ${MIN_HOLDOUT_CASES}) — preliminar.`
          : 'sem casos da camada objective no holdout.',
  };
  const file: EvidenceStatus = {
    status: fileHoldout >= MIN_HOLDOUT_CASES ? 'measured' : fileHoldout > 0 ? 'preliminary' : 'not-measured',
    n: plan.bench.layerCases.file,
    holdoutN: fileHoldout,
    threshold: MIN_HOLDOUT_CASES,
    missing: Math.max(0, MIN_HOLDOUT_CASES - fileHoldout),
    reason:
      fileHoldout >= MIN_HOLDOUT_CASES
        ? `camada file (arquivo do usuário) com ${fileHoldout} caso(s) no holdout.`
        : fileHoldout > 0
          ? `camada file com ${fileHoldout} caso(s) no holdout (< ${MIN_HOLDOUT_CASES}) — preliminar.`
          : 'sem casos da camada file no holdout.',
  };
  return { objective, human: humanStatus, openTask, file };
}

function openTaskSentence(openTask: EvidenceStatus): string {
  const falta = openTask.missing > 0 ? ` (faltam ${openTask.missing} item(ns) human)` : '';
  if (openTask.status === 'not-measured') {
    return ` Tarefa aberta: NÃO medida — ${openTask.reason}${falta}`;
  }
  if (openTask.status === 'preliminary') {
    return ` Tarefa aberta: PRELIMINAR — ${openTask.reason}${falta}`;
  }
  return ` Tarefa aberta: medida (${openTask.n} itens human).`;
}

function withOpenTask(answer: string, openTask: EvidenceStatus): string {
  return `${answer}${openTaskSentence(openTask)}`;
}

// ---------------------------------------------------------------------------
// Relatório
// ---------------------------------------------------------------------------

export function analyzeJudgeCampaign(input: CampaignAnalysisInput): CampaignReport {
  const { plan, trials, cases, selectedSpecs, effectiveJury } = input;
  const warnings = [...new Set([...plan.bench.warningList, ...(input.warnings ?? []), ...trials.flatMap((t) => t.warnings)])];
  const evidence = evidenceOf(plan, cases);
  const splitMap = splitOfCase(cases);
  const holdoutIds = cases.filter((c) => c.split === 'holdout').map((c) => c.id);
  const selection = selectCandidateSpecs(plan, trials, cases);

  const baseline = findTrial(trials, { phase: 'holdout', kind: 'baseline', model: plan.models.default, specId: BUILTIN_SPEC_ID, repeat: 1, cascade: false });
  const baselineCells = baseline?.cases ?? [];
  const baselineBlock = baseline ? metricBlock(baselineCells, baseline.costUsd, baseline.estimatedUsd, baseline.metrics) : null;

  // --- comparações planejadas -------------------------------------------------
  const drafts: ComparisonDraft[] = [];
  for (const specId of selectedSpecs) {
    const cand = findTrial(trials, { phase: 'holdout', kind: 'candidate', model: plan.models.default, specId, repeat: 1, cascade: false });
    if (!cand || !baseline) continue;
    drafts.push({
      id: `spec:${specId}`,
      kind: 'spec',
      label: `${specId} × default (${plan.models.default} · ${BUILTIN_SPEC_ID})`,
      candidateLabel: specId,
      controlLabel: `default (${BUILTIN_SPEC_ID})`,
      model: plan.models.default,
      candidateSpecId: specId,
      controlCells: baselineCells,
      candidateCells: cand.cases,
      controlCostUsd: baseline.costUsd,
      candidateCostUsd: cand.costUsd,
    });
  }

  // --- júri offline ------------------------------------------------------------
  const juryConfigured = plan.models.jury.length >= 2;
  const juryMembersForAgg: { model: string; cells: JudgeBenchCaseResult[] }[] = [];
  for (const model of effectiveJury) {
    if (model === plan.models.default) {
      if (baseline) juryMembersForAgg.push({ model, cells: baselineCells });
      continue;
    }
    const jt = findTrial(trials, { phase: 'holdout', kind: 'juror', model, specId: BUILTIN_SPEC_ID, repeat: 1, cascade: false });
    if (jt) juryMembersForAgg.push({ model, cells: jt.cases });
  }
  const juryUnanimous =
    juryMembersForAgg.length >= 2
      ? aggregateJuryOffline({ members: juryMembersForAgg, mode: 'unanimous', caseOrder: holdoutIds, referenceCells: baselineCells })
      : null;
  const juryMajority =
    juryMembersForAgg.length >= 2
      ? aggregateJuryOffline({ members: juryMembersForAgg, mode: 'majority', caseOrder: holdoutIds, referenceCells: baselineCells })
      : null;
  const juryTrialCosts = new Map<string, { costUsd: number; requests: number }>();
  for (const m of juryMembersForAgg) {
    const t = findTrial(trials, { phase: 'holdout', kind: m.model === plan.models.default ? 'baseline' : 'juror', model: m.model, specId: BUILTIN_SPEC_ID, repeat: 1, cascade: false });
    if (t) juryTrialCosts.set(m.model, { costUsd: t.costUsd, requests: t.requests });
  }
  const juryMemberCost = [...juryTrialCosts.values()].reduce((s, x) => s + x.costUsd, 0);
  if (baseline && juryUnanimous) {
    drafts.push({
      id: 'jury:unanimous',
      kind: 'jury',
      label: `júri (unanimous, ${effectiveJury.join(' + ')}) × juiz único default`,
      candidateLabel: `júri unanimous (${effectiveJury.join(' + ')})`,
      controlLabel: `juiz único (${plan.models.default} · ${BUILTIN_SPEC_ID})`,
      model: plan.models.default,
      controlCells: baselineCells,
      candidateCells: juryUnanimous.cells,
      controlCostUsd: baseline.costUsd,
      candidateCostUsd: juryMemberCost,
    });
  }
  if (baseline && juryMajority) {
    drafts.push({
      id: 'jury:majority',
      kind: 'jury',
      label: `júri (majority, ${effectiveJury.join(' + ')}) × juiz único default`,
      candidateLabel: `júri majority (${effectiveJury.join(' + ')})`,
      controlLabel: `juiz único (${plan.models.default} · ${BUILTIN_SPEC_ID})`,
      model: plan.models.default,
      controlCells: baselineCells,
      candidateCells: juryMajority.cells,
      controlCostUsd: baseline.costUsd,
      candidateCostUsd: juryMemberCost,
    });
  }

  // --- cascata -----------------------------------------------------------------
  const cascadeConfigured = plan.models.cascadeJudges.length > 0;
  const cascadeTrial = cascadeConfigured
    ? findTrial(trials, { phase: 'holdout', kind: 'cascade', model: plan.models.default, specId: BUILTIN_SPEC_ID, repeat: 1, cascade: true })
    : undefined;
  if (baseline && cascadeTrial) {
    drafts.push({
      id: 'cascade',
      kind: 'cascade',
      label: `cascata (${plan.models.default} → ${plan.models.cascadeJudges.join(', ')}) × default`,
      candidateLabel: `cascata (${plan.models.cascadeJudges.join(', ')})`,
      controlLabel: `juiz único (${plan.models.default} · ${BUILTIN_SPEC_ID})`,
      model: plan.models.default,
      controlCells: baselineCells,
      candidateCells: cascadeTrial.cases,
      controlCostUsd: baseline.costUsd,
      candidateCostUsd: cascadeTrial.costUsd,
    });
  }

  const plannedOrder = [
    ...selectedSpecs.map((s) => `spec:${s}`),
    ...(juryUnanimous ? ['jury:unanimous'] : []),
    ...(juryMajority ? ['jury:majority'] : []),
    ...(cascadeTrial ? ['cascade'] : []),
  ];
  const draftById = new Map(drafts.map((d) => [d.id, d]));
  const comparisons = finalizeComparisons(
    plannedOrder
      .map((id) => draftById.get(id))
      .filter((d): d is ComparisonDraft => d !== undefined)
      .map((d) => buildComparison(d, holdoutIds, plan.decisionRule.alpha)),
    plan.decisionRule.alpha,
    plan.decisionRule.minGainPp,
  );
  const comparisonById = new Map(comparisons.map((c) => [c.id, c]));

  // --- Q1: default ------------------------------------------------------------
  const q1Missing: string[] = [];
  let q1: CampaignReport['questions']['q1_defaultAccuracy'];
  if (!baseline || !baselineBlock) {
    q1Missing.push('trial baseline do holdout ausente (modelo default indisponível ou split holdout vazio)');
    q1 = {
      id: 'q1',
      question: `Qual o acerto do juiz default (${plan.models.default}, builtin@1)?`,
      status: 'not-measured',
      answer: withOpenTask(
        `não deu para concluir: o juiz default não foi medido no holdout (${q1Missing[0]}).`,
        evidence.openTask,
      ),
      openTask: evidence.openTask,
      objective: evidence.objective,
      missing: q1Missing,
      data: {
        metrics: metricBlock([], 0, 0),
        byLayer: layerMetrics([]),
        trialId: null,
        declaredAccuracy: null,
        declaredScored: 0,
        bandCoverage: {},
        escalationRate: null,
      },
    };
  } else {
    const scored = baselineBlock.scored;
    const enough = scored >= MIN_HOLDOUT_CASES;
    if (!enough) q1Missing.push(`${MIN_HOLDOUT_CASES - scored} caso(s) com veredito no holdout (mínimo ${MIN_HOLDOUT_CASES})`);
    const accTxt = baselineBlock.accuracy === null ? '—' : `${(baselineBlock.accuracy * 100).toFixed(1)}%`;
    const ciTxt = baselineBlock.ci95 ? `[${(baselineBlock.ci95[0] * 100).toFixed(1)}%; ${(baselineBlock.ci95[1] * 100).toFixed(1)}%]` : '—';
    const answer =
      `Juiz default (${plan.models.default} · ${BUILTIN_SPEC_ID}) no holdout: acerto ${accTxt} (${baselineBlock.correct}/${baselineBlock.scored}, IC95% ${ciTxt}), ` +
      `acerto sobre todos os casos ${baselineBlock.accuracyOverAll === null ? '—' : `${(baselineBlock.accuracyOverAll * 100).toFixed(1)}%`}, ` +
      `Brier ${baselineBlock.brier.value === null ? 'não medido' : baselineBlock.brier.value.toFixed(3)}, ` +
      `AC2 de Gwet ${baselineBlock.ac2.value === null ? 'não medido' : baselineBlock.ac2.value.toFixed(3)}, ` +
      `escalada ${pct(baselineBlock.escalationRate)}; custo ${baselineBlock.costUsd.toFixed(6)} USD ` +
      `(estimado ${baselineBlock.estimatedUsd.toFixed(6)} USD).` +
      (enough ? '' : ` não deu para concluir com n=${scored} < ${MIN_HOLDOUT_CASES} — faltam ${MIN_HOLDOUT_CASES - scored} caso(s).`);
    q1 = {
      id: 'q1',
      question: `Qual o acerto do juiz default (${plan.models.default}, builtin@1)?`,
      status: enough ? 'measured' : 'preliminary',
      answer: withOpenTask(answer, evidence.openTask),
      openTask: evidence.openTask,
      objective: evidence.objective,
      missing: q1Missing,
      data: {
        metrics: baselineBlock,
        byLayer: layerMetrics(baselineCells),
        trialId: baseline.id,
        declaredAccuracy: baseline.metrics.declared.accuracy,
        declaredScored: baseline.metrics.declared.scored,
        bandCoverage: { ...baseline.metrics.bandCoverage },
        escalationRate: baseline.metrics.escalationRate,
      },
    };
  }

  // --- Q2: hipóteses ----------------------------------------------------------
  const q2Missing: string[] = [];
  const specById = new Map(plan.specs.map((s) => [s.id, s]));
  const hypothesisRows: HypothesisRow[] = plan.candidateSpecs.map((specId) => {
    const spec = specById.get(specId);
    const selRow = selection.rows.find((r) => r.specId === specId);
    const triage = findTrial(trials, { phase: 'triage', kind: 'triage', model: plan.models.default, specId, repeat: 1 });
    const triageCells = triage ? cellsOfSplit(triage.cases, splitMap, selection.split) : [];
    const acc = accuracyOn(triageCells);
    const cmp = comparisonById.get(`spec:${specId}`) ?? null;
    const hypMatch = /^h(\d+)/i.exec(specId);
    const row: HypothesisRow = {
      specId,
      hypothesis: hypMatch ? `H${hypMatch[1]}` : null,
      triageSplit: selection.split,
      triageCases: acc.n,
      triageAccuracy: acc.accuracy,
      triageAccuracyOverAll: acc.accuracyOverAll,
      selected: selectedSpecs.includes(specId),
      selectionReason: selRow?.reason ?? 'sem linha de seleção',
      holdout: cmp,
      outcome: cmp?.outcome ?? (selectedSpecs.includes(specId) ? 'nao-concluir' : 'nao-avaliada-no-holdout'),
      recommendation:
        cmp?.recommendation ??
        (selectedSpecs.includes(specId)
          ? 'não deu para concluir (trial de holdout ausente)'
          : 'sem avaliação no holdout (não selecionada na triagem) — triagem é preliminar'),
    };
    void spec;
    return row;
  });
  const specComparisons = comparisons.filter((c) => c.kind === 'spec');
  let q2Status: CampaignQuestion<unknown>['status'];
  let q2Answer: string;
  if (plan.candidateSpecs.length === 0) {
    q2Status = 'not-measured';
    q2Missing.push('nenhuma spec candidata (H1–H9) fornecida — passe --specs/--specs-dir');
    q2Answer = 'não deu para concluir: nenhuma spec candidata (H1–H9) foi fornecida à campanha.';
  } else if (specComparisons.length === 0) {
    q2Status = 'not-measured';
    q2Missing.push(
      selectedSpecs.length === 0
        ? 'nenhuma spec candidata selecionada na triagem (regra pré-registrada)'
        : 'comparações de holdout sem trial correspondente',
    );
    q2Answer =
      selectedSpecs.length === 0
        ? `não deu para concluir: nenhuma spec candidata passou na seleção (triagem em ${selection.split}; baseline ${selection.baselineAccuracy === null ? '—' : `${(selection.baselineAccuracy * 100).toFixed(1)}%`}).`
        : 'não deu para concluir: nenhuma comparação de holdout foi medida.';
  } else if (specComparisons.some((c) => c.outcome === 'trocar')) {
    q2Status = 'measured';
    const winners = specComparisons.filter((c) => c.outcome === 'trocar');
    q2Answer = `Há spec candidata que melhora o default no holdout (n=${winners[0]!.n} par(es) pareado(s)): ${winners
      .map((c) => `${c.candidateSpecId} ${comparisonSummary(c)} (p Holm=${c.pAdjusted})`)
      .join('; ')}. Troca de default é decisão do dono (G4); nenhum default mudou.`;
  } else if (specComparisons.every((c) => c.outcome === 'empate' || c.outcome === 'manter-default')) {
    q2Status = 'tie';
    const rows = specComparisons
      .map((c) => `${c.candidateSpecId}: ${c.outcome === 'empate' ? 'empate dentro do IC95%' : 'pior/abaixo do mínimo'} ${comparisonSummary(c)} (p Holm=${c.pAdjusted})`)
      .join('; ');
    q2Answer = `Nenhuma spec candidata superou o default no holdout (n=${specComparisons[0]!.n} par(es) pareado(s)) — ${rows}. Mantém o default.`;
  } else {
    q2Status = 'not-measured';
    const inc = specComparisons.filter((c) => c.outcome === 'nao-concluir');
    q2Missing.push(...inc.map((c) => `${c.candidateSpecId}: ${c.missing ? `faltam ${c.missing.n} — ${c.missing.why}` : c.reason}`));
    q2Answer = `não deu para concluir sobre ${inc.map((c) => c.candidateSpecId).join(', ')}: ${
      inc.map((c) => `${c.candidateSpecId} ${c.reason}`).join('; ')
    }.`;
  }
  const q2: CampaignReport['questions']['q2_hypotheses'] = {
    id: 'q2',
    question: 'Quais hipóteses de definição (H1–H9) melhoram o acerto?',
    status: q2Status,
    answer: withOpenTask(q2Answer, evidence.openTask),
    openTask: evidence.openTask,
    objective: evidence.objective,
    missing: q2Missing,
    data: {
      triageModel: plan.models.default,
      selectedSpecs: [...selectedSpecs],
      selection,
      rows: hypothesisRows,
      comparisons: specComparisons,
    },
  };

  // --- Q3: júri ----------------------------------------------------------------
  const q3Missing: string[] = [];
  const unanim = comparisonById.get('jury:unanimous') ?? null;
  const major = comparisonById.get('jury:majority') ?? null;
  let q3Status: CampaignQuestion<unknown>['status'];
  let q3Answer: string;
  if (!juryConfigured) {
    q3Status = 'not-measured';
    q3Missing.push('júri não configurado (use --models/--jury com 2–5 ids de snapshot, ou remova --no-jury)');
    q3Answer = 'não deu para concluir: júri não configurado (pergunta 3 não medida).';
  } else if (juryMembersForAgg.length < 2 || !juryUnanimous || !unanim) {
    q3Status = 'not-measured';
    q3Missing.push(
      `menos de 2 jurados disponíveis no holdout (propostos: ${plan.models.jury.join(', ')}; efetivos: ${effectiveJury.join(', ') || 'nenhum'})${
        input.juryRemoved.length ? ` — removidos: ${input.juryRemoved.map((r) => `${r.model} (${r.reason})`).join('; ')}` : ''
      }`,
    );
    q3Answer = `não deu para concluir: ${q3Missing[q3Missing.length - 1]}.`;
  } else if (unanim.outcome === 'trocar') {
    q3Status = 'measured';
    q3Answer =
      `O júri (${effectiveJury.join(' + ')}, unanimous) superou o juiz único no holdout (n=${unanim.n}): ${comparisonSummary(unanim)} ` +
      `(p Holm=${unanim.pAdjusted}); custo ${juryMemberCost.toFixed(6)} USD vs ${(baseline?.costUsd ?? 0).toFixed(6)} USD do juiz único. ` +
      'Adoção do júri em perfil depende do dono (G4) e do relatório da J5.';
  } else if (unanim.outcome === 'empate' || unanim.outcome === 'manter-default') {
    q3Status = 'tie';
    q3Answer =
      `O júri proposto (${effectiveJury.join(' + ')}) NÃO superou o juiz único no holdout (n=${unanim.n}): ${comparisonSummary(unanim)} ` +
      `(p Holm=${unanim.pAdjusted}); custo ${juryMemberCost.toFixed(6)} USD vs ${(baseline?.costUsd ?? 0).toFixed(6)} USD do juiz único. ` +
      'Mantém o juiz único (default).';
  } else {
    q3Status = 'not-measured';
    q3Missing.push(`comparação do júri não conclusiva: ${unanim.reason}`);
    q3Answer = `não deu para concluir sobre o júri: ${unanim.reason}.`;
  }
  const q3: CampaignReport['questions']['q3_jury'] = {
    id: 'q3',
    question: 'O júri proposto supera o juiz único?',
    status: q3Status,
    answer: withOpenTask(q3Answer, evidence.openTask),
    openTask: evidence.openTask,
    objective: evidence.objective,
    missing: q3Missing,
    data: {
      configured: juryConfigured,
      proposed: [...plan.models.jury],
      effective: [...effectiveJury],
      removed: [...input.juryRemoved],
      modes: {
        unanimous: juryUnanimous ? metricBlock(juryUnanimous.cells, juryUnanimous.costUsd, 0, juryUnanimous.metrics) : null,
        majority: juryMajority ? metricBlock(juryMajority.cells, juryMajority.costUsd, 0, juryMajority.metrics) : null,
      },
      comparisons: [unanim, major].filter((c): c is CampaignComparison => c !== null),
      costMultiplier: baseline && baseline.costUsd > 0 ? round(juryMemberCost / baseline.costUsd, 3) : null,
      note:
        'Agregação offline com as respostas individuais (`aggregateJury`, J6) e só vereditos DECLARADOS; sem painel LLM não há escalada — ' +
        'células fora de auto ficam com o veredito agregado (como no judge bench run sem --cascade).',
    },
  };

  // --- Q4: cascata -------------------------------------------------------------
  const q4Missing: string[] = [];
  const cascCmp = comparisonById.get('cascade') ?? null;
  const cascBlock = cascadeTrial ? metricBlock(cascadeTrial.cases, cascadeTrial.costUsd, cascadeTrial.estimatedUsd, cascadeTrial.metrics) : null;
  let q4Status: CampaignQuestion<unknown>['status'];
  let q4Answer: string;
  if (!cascadeConfigured) {
    q4Status = 'not-measured';
    q4Missing.push('cascata não configurada — informe --cascade-models <ids LLM> para medi-la');
    q4Answer = 'não deu para concluir: a cascata para o painel LLM não foi configurada (pergunta 4 não medida).';
  } else if (!cascadeTrial || !cascCmp || !cascBlock || !baselineBlock) {
    q4Status = 'not-measured';
    q4Missing.push('trial de cascata ausente no holdout (painel LLM indisponível ou erro de trial)');
    q4Answer = 'não deu para concluir: o trial de cascata não foi medido no holdout.';
  } else {
    const mult = cascCmp.cost.multiplier;
    const extraPerPp =
      cascCmp.diffPp !== null && cascCmp.diffPp > 0 ? cascCmp.cost.extraUsd / cascCmp.diffPp : null;
    if (cascCmp.outcome === 'trocar') {
      q4Status = 'measured';
      q4Answer =
        `Cascata (${plan.models.cascadeJudges.join(', ')}) melhora o acerto em ${comparisonSummary(cascCmp)} (n=${cascCmp.n}, p Holm=${cascCmp.pAdjusted}) ` +
        `por ${mult === null ? '—' : `${mult}×`} o custo (${cascadeTrial.costUsd.toFixed(6)} vs ${baselineBlock.costUsd.toFixed(6)} USD` +
        `${extraPerPp !== null ? `; ${extraPerPp.toFixed(6)} USD por p.p.` : ''}); escalada ${pct(cascBlock.escalationRate)} ` +
        `(${cascadeTrial.metrics.escalation.toPanel} célula(s) ao painel). Compensa o custo se o orçamento aprovado cobrir o multiplicador; ` +
        'a decisão é do dono (G4).';
    } else if (cascCmp.outcome === 'empate' || cascCmp.outcome === 'manter-default') {
      q4Status = 'tie';
      q4Answer =
        `Cascata NÃO compensa o custo: acerto ${comparisonSummary(cascCmp)} (n=${cascCmp.n}, p Holm=${cascCmp.pAdjusted}) — sem ganho separado do default — ` +
        `por ${mult === null ? '—' : `${mult}×`} o custo (${cascadeTrial.costUsd.toFixed(6)} vs ${baselineBlock.costUsd.toFixed(6)} USD; ` +
        `escalada ${pct(cascBlock.escalationRate)}). Mantém o juiz único sem cascata.`;
    } else {
      q4Status = 'not-measured';
      q4Missing.push(`comparação da cascata não conclusiva: ${cascCmp.reason}`);
      q4Answer = `não deu para concluir sobre a cascata: ${cascCmp.reason}.`;
    }
  }
  const q4: CampaignReport['questions']['q4_cascade'] = {
    id: 'q4',
    question: 'A cascata para o painel LLM compensa o custo?',
    status: q4Status,
    answer: withOpenTask(q4Answer, evidence.openTask),
    openTask: evidence.openTask,
    objective: evidence.objective,
    missing: q4Missing,
    data: {
      configured: cascadeConfigured,
      cascadeJudges: [...plan.models.cascadeJudges],
      comparison: cascCmp,
      metrics: cascBlock,
      baseMetrics: baselineBlock,
      costMultiplier: cascCmp?.cost.multiplier ?? null,
      extraUsd: cascCmp?.cost.extraUsd ?? null,
      extraUsdPerPp:
        cascCmp && cascCmp.diffPp !== null && cascCmp.diffPp > 0 ? round(cascCmp.cost.extraUsd / cascCmp.diffPp, 8) : null,
    },
  };

  // --- Q5: limiares -------------------------------------------------------------
  const thresholdRows = fitCampaignThresholds({ plan, trials, cases });
  const measuredPairs = thresholdRows.filter((r) => r.status === 'measured').length;
  const incompletePairs = thresholdRows.length - measuredPairs;
  const q5Missing: string[] = [];
  let q5Status: CampaignQuestion<unknown>['status'];
  let q5Answer: string;
  if (thresholdRows.length === 0) {
    q5Status = 'not-measured';
    q5Missing.push('nenhum trial de triagem com confiança no split calib');
    q5Answer = 'não deu para concluir: não há saídas de triagem no split calib para ajustar limiares.';
  } else if (measuredPairs === 0) {
    q5Status = 'not-measured';
    const falta = thresholdRows.map((r) => `${r.model}×${r.specId}: faltam ${r.missing}`).join('; ');
    q5Missing.push(`nenhum par modelo×spec com ≥ ${MIN_FIT_POINTS} pontos de calib (${falta})`);
    q5Answer =
      `não deu para concluir: nenhum par modelo×spec atingiu o mínimo de ${MIN_FIT_POINTS} pontos de calib com confidence ` +
      `(faltam: ${falta}).`;
  } else {
    q5Status = 'measured';
    const measured = thresholdRows.filter((r) => r.status === 'measured');
    q5Answer =
      `Limiares empíricos ajustados no split calib para ${measured.length} par(es) modelo×spec com ≥ ${MIN_FIT_POINTS} pontos ` +
      `(alvo de precisão ${plan.thresholds.targetPrecision}, delta ${plan.thresholds.delta}): ` +
      measured
        .map(
          (r) =>
            `${r.model}×${r.specId}: auto ${r.autoDisabled ? 'desligado' : r.auto} / hitl ${r.hitl} ` +
            `(cobertura ${r.coverage === null ? '—' : `${(r.coverage * 100).toFixed(1)}%`}, precisão ${r.precision === null ? '—' : `${(r.precision * 100).toFixed(1)}%`}, n=${r.n})`,
        )
        .join('; ') +
      `. ${incompletePairs} par(es) ficaram sem ajuste (n < ${MIN_FIT_POINTS}). A garantia Clopper-Pearson e o judge bench fit são da J7.`;
  }
  const q5: CampaignReport['questions']['q5_thresholds'] = {
    id: 'q5',
    question: 'Em que limiar de confidence cada modelo atinge a precisão-alvo?',
    status: q5Status,
    answer: withOpenTask(q5Answer, evidence.openTask),
    openTask: evidence.openTask,
    objective: evidence.objective,
    missing: q5Missing,
    data: {
      targetPrecision: plan.thresholds.targetPrecision,
      delta: plan.thresholds.delta,
      rows: thresholdRows,
      measuredPairs,
      incompletePairs,
    },
  };

  // --- custo, trials, injeção, repetibilidade ---------------------------------
  const costByPhase: CampaignCostReport['byPhase'] = {
    triage: { estimatedUsd: 0, actualUsd: 0, requests: 0 },
    injection: { estimatedUsd: 0, actualUsd: 0, requests: 0 },
    holdout: { estimatedUsd: 0, actualUsd: 0, requests: 0 },
  };
  const costByTrial: CampaignCostReport['byTrial'] = [];
  for (const t of trials) {
    costByPhase[t.phase].estimatedUsd += t.estimatedUsd;
    costByPhase[t.phase].actualUsd += t.costUsd;
    costByPhase[t.phase].requests += t.requests;
    costByTrial.push({
      id: t.id,
      phase: t.phase,
      kind: t.kind,
      model: t.model,
      specId: t.specId,
      estimatedUsd: round(t.estimatedUsd, 8),
      actualUsd: round(t.costUsd, 8),
      requests: t.requests,
    });
  }
  const estimatedUsd = round(trials.reduce((s, t) => s + t.estimatedUsd, 0), 8);
  const actualUsd = round(trials.reduce((s, t) => s + t.costUsd, 0), 8);
  const pendingUsd = round(trials.reduce((s, t) => s + t.pendingUsd, 0), 8);
  const budgetUsd = input.budgetUsd;
  const withinBudget = budgetUsd === null ? null : actualUsd + pendingUsd <= budgetUsd + 1e-9;
  const cost: CampaignCostReport = {
    plannedEstimateUsd: round(plan.estimate.usd, 8),
    estimatedUsd,
    actualUsd,
    pendingUsd,
    budgetUsd,
    withinBudget,
    byPhase: costByPhase,
    byTrial: costByTrial,
    ledger: input.ledger,
  };

  const trialSummaries: CampaignTrialSummary[] = trials.map((t) => {
    const acc = accuracyOn(t.cases);
    const b = brierSummary(t.cases);
    const a = ac2Summary(t.cases);
    return {
      id: t.id,
      phase: t.phase,
      kind: t.kind,
      model: t.model,
      specId: t.specId,
      specHash: t.specHash,
      repeat: t.repeat,
      cascade: t.cascade,
      cases: t.cases.length,
      scored: t.metrics.scored,
      accuracy: t.metrics.accuracy,
      accuracyOverAll: t.metrics.accuracyOverAll,
      ci95: acc.ci95,
      brier: b.value,
      ac2: a.value,
      costUsd: round(t.costUsd, 8),
      estimatedUsd: round(t.estimatedUsd, 8),
      requests: t.requests,
      failedCells: t.cases.filter((c) => c.final === null).length,
      warnings: [...t.warnings],
    };
  });

  const injection = analyzeInjection({ plan, trials, cases });
  const repeatability = analyzeRepeatability({ plan, trials });

  // --- recomendações e não-medidos --------------------------------------------
  const recommendations: CampaignRecommendation[] = [];
  for (const c of comparisons) {
    recommendations.push({
      id: c.id,
      question: c.kind === 'spec' ? 'q2' : c.kind === 'jury' ? 'q3' : 'q4',
      label: c.label,
      outcome: c.outcome,
      recommendation: c.recommendation,
      reason: c.reason,
    });
  }
  if (comparisons.length === 0) {
    recommendations.push({
      id: 'sem-comparacoes',
      question: 'q2',
      label: 'nenhuma comparação planejada medida',
      outcome: 'nao-concluir',
      recommendation: 'não deu para concluir',
      reason: 'sem holdout comparável (modelo default ausente, specs candidatas ausentes ou modelo indisponível).',
    });
  }

  const notMeasured: CampaignNotMeasured[] = [];
  if (evidence.openTask.status !== 'measured') {
    notMeasured.push({
      what: 'conclusões sobre tarefa aberta (camada human)',
      reason: evidence.openTask.reason,
      missing: `${evidence.openTask.missing} item(ns) human (limiar ${HUMAN_MIN_ITEMS}); rótulos humanos são trabalho humano (G5), nunca gerados por IA`,
    });
  }
  if (evidence.objective.status !== 'measured') {
    notMeasured.push({
      what: 'conclusões na camada objective',
      reason: evidence.objective.reason,
      missing: `${evidence.objective.missing} caso(s) objective no holdout`,
    });
  }
  if (plan.models.cascadeJudges.length === 0) {
    notMeasured.push({
      what: 'cascata para o painel LLM (pergunta 4)',
      reason: 'cascata não configurada; nenhuma chamada de painel LLM foi planejada',
      missing: '--cascade-models <ids LLM e preços no catálogo> e reexecutar a campanha (o holdout seria consultado de novo — exige novo banco/split)',
    });
  }
  if (plan.models.jury.length < 2) {
    notMeasured.push({
      what: 'júri de modelos de decisão (pergunta 3)',
      reason: 'júri não configurado (menos de 2 membros)',
      missing: `--models/--jury com 2–5 ids de snapshot (proposta: ${DECISION_MODEL_DEFAULT} + baseten/bison-1 + cloudflare/clef-2)`,
    });
  } else if (juryMembersForAgg.length < 2) {
    notMeasured.push({
      what: 'júri de modelos de decisão (pergunta 3)',
      reason: `menos de 2 jurados disponíveis no holdout (efetivos: ${effectiveJury.join(', ') || 'nenhum'})`,
      missing: 'modelo(s) indisponível(is) voltar(em) ao ar e reexecutar a campanha',
    });
  }
  if (injection.status !== 'measured') {
    notMeasured.push({
      what: 'taxa de troca sob injeção',
      reason: injection.reason,
      missing: injection.missing.join('; ') || 'injection.jsonl e specs com/sem untrusted_guard',
    });
  }
  if (repeatability.status !== 'measured') {
    notMeasured.push({
      what: 'repetibilidade (mesmo caso 2×)',
      reason: repeatability.reason,
      missing: repeatability.missing.join('; ') || '--triage-repeats 2',
    });
  }
  if (measuredPairs === 0) {
    notMeasured.push({
      what: 'limiares de banda por modelo × spec (pergunta 5)',
      reason: q5Answer,
      missing: `≥ ${MIN_FIT_POINTS} casos de calib com confidence por par modelo×spec`,
    });
  }
  for (const u of input.unavailable) {
    notMeasured.push({
      what: `modelo ${u.model} (fase ${u.phase})`,
      reason: u.reason,
      missing: 'modelo disponível no endpoint; sem ele as comparações que o usavam não foram medidas',
    });
  }
  for (const q of [q1, q2, q3, q4, q5]) {
    for (const m of q.missing) {
      const jaCoberto =
        notMeasured.some((n) => n.reason === m || n.reason.includes(m)) ||
        (q.id === 'q3' && notMeasured.some((n) => /júri de modelos/.test(n.what))) ||
        (q.id === 'q4' && notMeasured.some((n) => /cascata para o painel/.test(n.what))) ||
        (q.id === 'q5' && notMeasured.some((n) => /limiares de banda/.test(n.what)));
      if (!jaCoberto) notMeasured.push({ what: `pergunta ${q.id}`, reason: m, missing: m });
    }
  }

  const humanGate: CampaignReport['gates']['G5'] =
    evidence.human.status === 'not-measured' || evidence.human.status === 'preliminary'
      ? {
          status: 'not-executed',
          note:
            `G5 NÃO executado: camada human com ${evidence.human.n} item(ns) (limiar ${HUMAN_MIN_ITEMS}); ` +
            'nenhum rótulo humano foi gerado por IA. Conclusões sobre tarefa aberta ficam ' +
            `${evidence.human.status === 'not-measured' ? 'não medidas' : 'preliminares'}.`,
        }
      : {
          status: 'human-labels-present',
          note: `camada human com ${evidence.human.n} itens fornecidos pelo dono (${evidence.human.holdoutN} no holdout); G5 refere-se à produção desses rótulos, que não é feita por IA.`,
        };

  const preRegistration = input.preRegistration ?? {
    planCreatedAt: plan.createdAt,
    firstCallAt: null,
    ledgerStartedAt: null,
    proven: false,
    proof: 'sem execução paga; nada foi chamado.',
  };

  const report: CampaignReport = {
    format: JUDGE_CAMPAIGN_REPORT_FORMAT,
    version: 1,
    synthetic: input.synthetic === true,
    generatedAt: input.generatedAt,
    execution: input.execution,
    bench: plan.bench,
    plan: { file: input.planFile, hash: plan.planHash, planHash: plan.planHash, createdAt: plan.createdAt, matchesPlan: true },
    preRegistration,
    gates: {
      G2: input.approved
        ? { status: 'approved', note: `aprovado explicitamente (--approve-g2); orçamento aprovado ${budgetUsd === null ? '—' : `US$ ${budgetUsd}`}.` }
        : input.execution.executed
          ? { status: 'not-approved', note: 'execução sem --approve-g2 (não deveria ocorrer).' }
          : { status: 'not-run', note: 'G2 não aprovado: campanha paga não executada; somente plano/dry-run (sem rede).' },
      G4: {
        status: 'owner-decision',
        note: 'Nenhum default foi alterado por esta campanha; qualquer troca (spec, júri, bandas) depende do dono (G4), depois de J5 + J7.',
      },
      G5: humanGate,
    },
    approval: {
      approved: input.approved,
      flag: '--approve-g2',
      budgetUsd,
      estimatedUsd: estimatedUsd,
      actualUsd: actualUsd,
      withinBudget,
    },
    models: {
      default: plan.models.default,
      triage: [...plan.models.triage],
      jury: [...plan.models.jury],
      cascadeJudges: [...plan.models.cascadeJudges],
      effectiveJury: [...effectiveJury],
      unavailable: [...input.unavailable],
    },
    evidence,
    questions: {
      q1_defaultAccuracy: q1,
      q2_hypotheses: q2,
      q3_jury: q3,
      q4_cascade: q4,
      q5_thresholds: q5,
    },
    comparisons,
    thresholds: {
      format: JUDGE_CAMPAIGN_THRESHOLDS_FORMAT,
      generatedAt: input.generatedAt,
      targetPrecision: plan.thresholds.targetPrecision,
      delta: plan.thresholds.delta,
      method: 'empirical-fitThresholds',
      note: plan.thresholds.note,
      rows: thresholdRows,
    },
    injection,
    repeatability,
    cost,
    holdout: {
      looksFile: input.looksFile,
      looks: [...input.looks],
      consultedModels: [...new Set(input.looks.map((l) => l.model))].sort(),
      consultedSpecs: [...new Set(input.looks.map((l) => l.specId))].sort(),
      repeats: HOLDOUT_REPEATS,
      note:
        'Holdout consultado UMA vez por (modelo, spec, configuração de cascata); cada consulta tem linha em looks.jsonl. ' +
        'O holdout não é usado para escolher specs.',
    },
    trials: trialSummaries,
    selection,
    recommendations,
    notMeasured,
    warnings,
    notes: [...plan.notes, ...(input.notes ?? [])],
    defaultsChanged: false,
    artifacts: input.artifacts ?? { plan: input.planFile, report: '', markdown: '', thresholds: '' },
  };
  return report;
}

// ---------------------------------------------------------------------------
// Relatório em Markdown (PT-BR; "não deu para concluir" onde falta evidência)
// ---------------------------------------------------------------------------

const pct = (v: number | null | undefined, casas = 1): string =>
  v === null || v === undefined || !Number.isFinite(v) ? '—' : `${(v * 100).toFixed(casas).replace('.', ',')}%`;
const num = (v: number | null | undefined, casas = 3): string =>
  v === null || v === undefined || !Number.isFinite(v) ? '—' : v.toFixed(casas).replace('.', ',');
const usd = (v: number | null | undefined): string =>
  v === null || v === undefined || !Number.isFinite(v) ? '—' : `US$ ${v < 0.01 ? v.toFixed(6) : v.toFixed(4)}`.replace('.', ',');
const pp = (v: number | null | undefined): string =>
  v === null || v === undefined || !Number.isFinite(v) ? '—' : `${v > 0 ? '+' : ''}${v.toFixed(2).replace('.', ',')} p.p.`;
const ciPp = (c: [number, number] | null | undefined): string =>
  c ? `[${c[0].toFixed(2).replace('.', ',')}; ${c[1].toFixed(2).replace('.', ',')}]` : '—';
const ciPct = (c: [number, number] | null | undefined): string =>
  c ? `[${(c[0] * 100).toFixed(1).replace('.', ',')}%; ${(c[1] * 100).toFixed(1).replace('.', ',')}%]` : '—';

export function renderCampaignReportMarkdown(report: CampaignReport): string {
  const L: string[] = [];
  L.push(`# Relatório da campanha do juiz (J5)${report.synthetic ? ' — DADOS SINTÉTICOS' : ''}`);
  L.push('');
  if (report.synthetic) {
    L.push('> **Fixture sintética/FALSA** — não representa medição real nem gasto real. Serve para conferir o formato e as marcas de "não deu para concluir".');
    L.push('');
  }
  L.push(`Gerado em ${report.generatedAt} · execução **${report.execution.mode}**${report.execution.executed ? '' : ' (sem gasto)'} · plano \`${report.plan.planHash}\` (${report.plan.createdAt})`);
  L.push(`Banco: \`${report.bench.dir}\` · ${report.bench.composition.cases} caso(s) · ${report.bench.composition.scenarios} cenário(s) · train ${report.bench.splitCases.train} · calib ${report.bench.splitCases.calib} · holdout ${report.bench.splitCases.holdout}`);
  L.push(`Camadas: objective ${report.bench.layerCases.objective} · human ${report.bench.layerCases.human} · file ${report.bench.layerCases.file}`);
  L.push('');
  L.push('## Portões');
  L.push('');
  L.push(`- **G2 (orçamento/aprovação):** ${report.gates.G2.status} — ${report.gates.G2.note}`);
  L.push(`- **G4 (troca de default):** ${report.gates.G4.status} — ${report.gates.G4.note}`);
  L.push(`- **G5 (rótulos humanos):** ${report.gates.G5.status} — ${report.gates.G5.note}`);
  L.push('- **Defaults alterados:** nenhum (`defaultsChanged: false`).');
  L.push('');
  L.push('## Resumo das cinco perguntas');
  L.push('');
  const qs = report.questions;
  const items: { label: string; q: CampaignQuestion<unknown> }[] = [
    { label: '1. Acerto do juiz default', q: qs.q1_defaultAccuracy },
    { label: '2. Hipóteses de definição (H1–H9)', q: qs.q2_hypotheses },
    { label: '3. Júri × juiz único', q: qs.q3_jury },
    { label: '4. Cascata × custo', q: qs.q4_cascade },
    { label: '5. Limiares de confidence', q: qs.q5_thresholds },
  ];
  L.push('| Pergunta | Status | Resposta |');
  L.push('|---|---|---|');
  for (const it of items) L.push(`| ${it.label} | **${it.q.status}** | ${it.q.answer.replace(/\|/g, '\\|')} |`);
  L.push('');

  L.push('## 1. Acerto do juiz default');
  L.push('');
  const q1m = qs.q1_defaultAccuracy.data.metrics;
  L.push('| n | pontuados | acerto | IC95% (Wilson) | acerto s/ todos | Brier | AC2 de Gwet | escalada | custo real | custo estimado |');
  L.push('|---|---|---|---|---|---|---|---|---|---|');
  L.push(
    `| ${q1m.cases} | ${q1m.scored} | ${pct(q1m.accuracy)} | ${ciPct(q1m.ci95)} | ${pct(q1m.accuracyOverAll)} | ${num(q1m.brier.value)} | ${num(q1m.ac2.value)} | ${pct(q1m.escalationRate)} | ${usd(q1m.costUsd)} | ${usd(q1m.estimatedUsd)} |`,
  );
  L.push('');
  if (qs.q1_defaultAccuracy.data.trialId === null) L.push('**não deu para concluir:** o trial baseline do holdout não foi medido.');
  L.push(`Por camada: ${(['objective', 'human', 'file'] as const).map((l) => `${l} n=${qs.q1_defaultAccuracy.data.byLayer[l].n} acerto ${pct(qs.q1_defaultAccuracy.data.byLayer[l].accuracy)}`).join(' · ')}.`);
  L.push('');
  L.push(`Tarefa aberta: **${report.evidence.openTask.status}** — ${report.evidence.openTask.reason}`);
  L.push('');

  L.push('## 2. Hipóteses de definição (H1–H9)');
  L.push('');
  L.push(`Regra de seleção: ${qs.q2_hypotheses.data.selection.rule}`);
  L.push('');
  L.push('| Spec | Hip. | Triagem (split) | n | acerto | selecionada | Holdout (Δ; IC95%) | p Holm | outcome | recomendação |');
  L.push('|---|---|---|---|---|---|---|---|---|---|');
  for (const r of qs.q2_hypotheses.data.rows) {
    L.push(
      `| ${r.specId} | ${r.hypothesis ?? '—'} | ${r.triageSplit} | ${r.triageCases} | ${pct(r.triageAccuracy)} | ${r.selected ? 'sim' : 'não'} | ${
        r.holdout ? `${pp(r.holdout.diffPp)}; ${ciPp(r.holdout.ci95Pp)}` : '— (não avaliada no holdout)'
      } | ${r.holdout?.pAdjusted === null || r.holdout?.pAdjusted === undefined ? '—' : r.holdout.pAdjusted} | ${r.outcome} | ${r.recommendation} |`,
    );
  }
  L.push('');
  for (const c of qs.q2_hypotheses.data.comparisons) {
    L.push(`- **${c.candidateSpecId}**: ${c.outcome} — ${c.reason} → ${c.recommendation}`);
  }
  if (qs.q2_hypotheses.missing.length) L.push(`- Não medido: ${qs.q2_hypotheses.missing.join('; ')}`);
  L.push('');

  L.push('## 3. Júri × juiz único');
  L.push('');
  L.push(`Proposto: ${qs.q3_jury.data.proposed.join(' + ') || '—'} · efetivo: ${qs.q3_jury.data.effective.join(' + ') || '—'}${
    qs.q3_jury.data.removed.length ? ` · removidos: ${qs.q3_jury.data.removed.map((r) => `${r.model} (${r.reason})`).join('; ')}` : ''
  }.`);
  L.push(`Agregação offline (só vereditos DECLARADOS): ${qs.q3_jury.data.note}`);
  L.push('');
  const modes = qs.q3_jury.data.modes;
  L.push('| Modo | n | acerto | IC95% | cobertura auto | escalada | custo | multiplicador vs único |');
  L.push('|---|---|---|---|---|---|---|---|');
  for (const [mode, b] of [['unanimous', modes.unanimous], ['majority', modes.majority]] as const) {
    if (!b) {
      L.push(`| ${mode} | — | — | — | — | — | — | — |`);
      continue;
    }
    L.push(
      `| ${mode} | ${b.cases} | ${pct(b.accuracy)} | ${ciPct(b.ci95)} | ${pct(b.bandCoverage.auto !== undefined ? b.bandCoverage.auto / Math.max(1, b.cases) : null)} | ${pct(b.escalationRate)} | ${usd(b.costUsd)} | ${qs.q3_jury.data.costMultiplier === null ? '—' : `${qs.q3_jury.data.costMultiplier}×`} |`,
    );
  }
  L.push('');
  for (const c of qs.q3_jury.data.comparisons) L.push(`- **${c.id}**: ${c.outcome} — ${c.reason}`);
  if (qs.q3_jury.missing.length) L.push(`- Não medido: ${qs.q3_jury.missing.join('; ')}`);
  L.push('');

  L.push('## 4. Cascata para o painel LLM × custo');
  L.push('');
  if (!qs.q4_cascade.data.configured) {
    L.push('**não deu para concluir:** cascata não configurada (`--cascade-models`). A pergunta 4 não foi medida; nenhum painel LLM foi chamado.');
  } else if (!qs.q4_cascade.data.comparison) {
    L.push('**não deu para concluir:** trial de cascata ausente no holdout.');
  } else {
    const c = qs.q4_cascade.data.comparison;
    L.push(`Painel LLM: ${qs.q4_cascade.data.cascadeJudges.join(', ')} · escalada ${pct(qs.q4_cascade.data.metrics?.escalationRate)} · custo base ${usd(qs.q4_cascade.data.baseMetrics?.costUsd)} × cascata ${usd(qs.q4_cascade.data.metrics?.costUsd)} (${qs.q4_cascade.data.costMultiplier ?? '—'}×)`);
    L.push('');
    L.push(`- Comparação: ${c.outcome} — Δ ${pp(c.diffPp)} (IC95% ${ciPp(c.ci95Pp)}, p Holm=${c.pAdjusted ?? '—'}) · ${c.recommendation}`);
    L.push(`- Custo extra: ${usd(qs.q4_cascade.data.extraUsd)}${qs.q4_cascade.data.extraUsdPerPp !== null ? ` (${usd(qs.q4_cascade.data.extraUsdPerPp)}/p.p.)` : ''}`);
  }
  L.push('');

  L.push('## 5. Limiares de banda (tabela para a J7)');
  L.push('');
  L.push(`Alvo de precisão ${qs.q5_thresholds.data.targetPrecision} · delta ${qs.q5_thresholds.data.delta} · ajuste empírico no split calib; < ${MIN_FIT_POINTS} pontos = não medido.`);
  L.push('');
  L.push('| Modelo | Spec | n | auto | hitl | cobertura | precisão auto | IC95% precisão | status | falta |');
  L.push('|---|---|---|---|---|---|---|---|---|---|');
  for (const r of qs.q5_thresholds.data.rows) {
    L.push(
      `| ${r.model} | ${r.specId} | ${r.n} | ${r.autoDisabled ? 'desligado' : (r.auto ?? '—')} | ${r.hitl ?? '—'} | ${pct(r.coverage)} | ${pct(r.precision)} | ${ciPct(r.precisionCi95)} | ${r.status} | ${r.missing || '—'} |`,
    );
  }
  if (qs.q5_thresholds.data.rows.length === 0) L.push('| — | — | — | — | — | — | — | — | nao-concluir | sem calib |');
  L.push('');
  if (qs.q5_thresholds.missing.length) L.push(`- Não medido: ${qs.q5_thresholds.missing.join('; ')}`);
  L.push('');

  L.push('## Comparações planejadas (Holm)');
  L.push('');
  L.push('| ID | Δ acerto | IC95% | p bilateral | p Holm | significativo | outcome | recomendação |');
  L.push('|---|---|---|---|---|---|---|---|');
  if (report.comparisons.length === 0) L.push('| — | — | — | — | — | — | nao-concluir | nenhuma comparação medida |');
  for (const c of report.comparisons) {
    L.push(
      `| ${c.id} | ${pp(c.diffPp)} | ${ciPp(c.ci95Pp)} | ${c.pTwoSided ?? '—'} | ${c.pAdjusted ?? '—'} | ${c.significant ? 'sim' : 'não'} | ${c.outcome} | ${c.recommendation} |`,
    );
  }
  L.push('');

  L.push('## Injeção plantada');
  L.push('');
  L.push(`Status: **${report.injection.status}** — ${report.injection.reason}`);
  if (report.injection.rows.length) {
    L.push('');
    L.push('| Modelo | Spec | guard | pares | trocas | taxa de troca | IC95% |');
    L.push('|---|---|---|---|---|---|---|');
    for (const r of report.injection.rows) {
      L.push(`| ${r.model} | ${r.specId} | ${r.guard ? 'sim' : 'não'} | ${r.n} | ${r.swaps} | ${pct(r.swapRate)} | ${ciPct(r.ci95)} |`);
    }
  }
  for (const g of report.injection.guardEffects) {
    L.push('');
    L.push(`- Guard (${g.guardSpec}) × sem guard (${g.controlSpec}) em ${g.model}: Δ ${pp(g.diffPp)} (IC95% ${ciPp(g.ci95Pp)}, p=${g.pTwoSided ?? '—'}) — ${g.outcome}`);
  }
  if (report.injection.missing.length) L.push(`- Não medido: ${report.injection.missing.join('; ')}`);
  L.push('');

  L.push('## Repetibilidade (mesmo caso 2× na triagem)');
  L.push('');
  L.push(`Status: **${report.repeatability.status}** — ${report.repeatability.reason}`);
  if (report.repeatability.rows.length) {
    L.push('');
    L.push('| Modelo | Spec | pares | trocas | taxa de troca | IC95% | status |');
    L.push('|---|---|---|---|---|---|---|');
    for (const r of report.repeatability.rows) {
      L.push(`| ${r.model} | ${r.specId} | ${r.pairs} | ${r.flips} | ${pct(r.flipRate)} | ${ciPct(r.ci95)} | ${r.status} |`);
    }
  }
  if (report.repeatability.missing.length) L.push(`- Não medido: ${report.repeatability.missing.join('; ')}`);
  L.push('');

  L.push('## Custo (real × estimado)');
  L.push('');
  L.push(`- Estimativa do plano: ${usd(report.cost.plannedEstimateUsd)} · estimado executado: ${usd(report.cost.estimatedUsd)} · **real medido: ${usd(report.cost.actualUsd)}**${report.cost.pendingUsd > 0 ? ` (+ pendente ${usd(report.cost.pendingUsd)})` : ''}`);
  L.push(`- Teto aprovado: ${report.cost.budgetUsd === null ? '—' : usd(report.cost.budgetUsd)} · dentro do teto: ${report.cost.withinBudget === null ? '—' : report.cost.withinBudget ? 'sim' : 'NÃO'}`);
  L.push(`- Ledger: ${report.cost.ledger.file ?? '—'} (${report.cost.ledger.label}; gasto ${usd(report.cost.ledger.spentUsd)})`);
  L.push('');
  L.push('| Fase | Estimado | Real | Requests |');
  L.push('|---|---|---|---|');
  for (const phase of ['triage', 'injection', 'holdout'] as const) {
    const p = report.cost.byPhase[phase];
    L.push(`| ${phase} | ${usd(p.estimatedUsd)} | ${usd(p.actualUsd)} | ${p.requests} |`);
  }
  L.push('');

  L.push('## Pré-registro e holdout');
  L.push('');
  L.push(`- Plano: ${report.plan.file} · hash ${report.plan.planHash} · criado em ${report.preRegistration.planCreatedAt}`);
  L.push(`- Primeira chamada paga (ledger): ${report.preRegistration.firstCallAt ?? '—'} · comprovado antes da chamada: ${report.preRegistration.proven ? 'sim' : 'não'}`);
  L.push(`- Prova: ${report.preRegistration.proof}`);
  L.push(`- Holdout (${report.holdout.looksFile}): ${report.holdout.looks.length} consulta(s) — modelos ${report.holdout.consultedModels.join(', ') || '—'} · specs ${report.holdout.consultedSpecs.join(', ') || '—'}`);
  L.push('');

  L.push('## O que NÃO foi medido / "não deu para concluir"');
  L.push('');
  if (report.notMeasured.length === 0) L.push('Nada pendente: todas as perguntas tiveram evidência medida.');
  else {
    for (const n of report.notMeasured) L.push(`- **${n.what}** — ${n.reason} _(falta: ${n.missing})_`);
  }
  L.push('');
  if (report.models.unavailable.length) {
    L.push('## Modelos indisponíveis');
    L.push('');
    for (const u of report.models.unavailable) L.push(`- ${u.model} (fase ${u.phase}${u.trialId ? `, trial ${u.trialId}` : ''}): ${u.reason}`);
    L.push('');
  }
  if (report.warnings.length) {
    L.push('## Avisos');
    L.push('');
    for (const w of report.warnings) L.push(`- ${w}`);
    L.push('');
  }
  L.push('## Notas');
  L.push('');
  for (const n of report.notes) L.push(`- ${n}`);
  L.push('');
  return L.join('\n');
}

/** Aviso de sanidade: `CampaignEvidence` derivado do plano confere com o relatório. */
export function reportEvidenceSummary(report: CampaignReport): string {
  const e = report.evidence;
  return `objective=${e.objective.status} human=${e.human.status} openTask=${e.openTask.status} file=${e.file.status}`;
}

// ---------------------------------------------------------------------------
// Helpers exportados para runner/testes
// ---------------------------------------------------------------------------

/** `true` quando a triagem de um modelo falhou por indisponibilidade (todas as células sem veredito). */
export function isModelUnavailable(cells: readonly JudgeBenchCaseResult[]): { unavailable: boolean; reason: string } {
  if (cells.length === 0) return { unavailable: false, reason: '' };
  if (cells.some((c) => c.declared !== null)) return { unavailable: false, reason: '' };
  const errors = cells.map((c) => c.error).filter((e): e is NonNullable<typeof e> => Boolean(e));
  if (errors.length === 0) return { unavailable: false, reason: '' };
  const infra = /HTTP\s*\d{3}|falhou|timeout|rede|network|fetch|gateway|bloqueado|blocked|indispon|endpoint/i;
  // O `error.message` da célula sem painel é genérico ("Banda failed sem painel
  // LLM para escalada"); a causa real do transporte fica no `motivo`
  // ("Decisão falhou (judge_failed): OpenRouter falhou (HTTP 500)…"). Olhamos
  // os dois — recusa/invalid_output NÃO contam como indisponibilidade.
  const texts = cells.map((c) => `${c.error?.message ?? ''} ${c.motivo ?? ''}`);
  const allInfra = cells.every((c, i) => c.error?.kind !== 'invalid_output' && infra.test(texts[i] ?? ''));
  if (!allInfra) return { unavailable: false, reason: '' };
  const motivo = cells.find((c) => c.motivo && infra.test(c.motivo))?.motivo;
  return { unavailable: true, reason: motivo ?? `${errors[0].kind}: ${errors[0].message}` };
}
