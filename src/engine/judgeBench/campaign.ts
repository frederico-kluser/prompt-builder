// CAMPANHA DO JUIZ (J5) — pré-registro e plano de custo, PUROS.
//
// A campanha responde às cinco perguntas da J5 no banco do juiz (J2):
//   1. qual o acerto do juiz default (`liquid/d1.3-ultra`, `builtin@1`);
//   2. quais hipóteses de definição (H1–H9) melhoram o acerto;
//   3. o júri proposto supera o juiz único;
//   4. a cascata para o painel LLM compensa o custo;
//   5. em que limiar de `confidence` cada modelo atinge a precisão-alvo.
//
// O `plan.json` é gravado ANTES de qualquer chamada paga (pré-registro): traz
// os modelos, as specs, as métricas, a regra de decisão, as comparações
// planejadas (Holm) e a estimativa de custo. Mudar o plano depois de consultar
// o holdout invalida o teste; por isso o hash do plano cobre todas as escolhas.
//
// Este módulo é PURO (sem fs/rede/Node): o plano só depende do banco, das
// specs, dos modelos e dos catálogos (opcionais) que o chamador entrega. A
// execução (rede, key, ledger) mora em `scripts/judge-campaign.ts`.

import { DECISION_JUDGE_MODEL_DEFAULT } from '../../decisionJudge.js';
import type { OpenRouterModel } from '../../types.js';
import type { JudgeSpec } from '../judgeSpec/index.js';
import { contentHash } from '../hash.js';
import { benchWarnings, composeBench } from './build.js';
import { estimateJudgeBench } from './estimate.js';
import { judgeSpecIdentity } from './spec.js';
import type {
  JudgeBenchCase,
  JudgeBenchComposition,
  JudgeBenchInjectionCase,
  JudgeBenchLayer,
  JudgeBenchManifest,
  JudgeBenchSplit,
} from './types.js';

export const JUDGE_CAMPAIGN_PLAN_FORMAT = 'judge-bench-campaign-plan@1';
export const JUDGE_CAMPAIGN_REPORT_FORMAT = 'judge-bench-campaign-report@1';

/** Piso de itens da camada `human` para conclusões sobre tarefa aberta (protocolo `calibration.md`). */
export const HUMAN_MIN_ITEMS = 150;
/** Alvo de precisão dos limiares de banda (J7). */
export const DEFAULT_TARGET_PRECISION = 0.95;
/** Margem de erro do limite estatístico dos limiares (J7: Clopper-Pearson). */
export const DEFAULT_THRESHOLD_DELTA = 0.1;
/** Ganho mínimo pré-registrado para recomendar troca (p.p. de acerto). */
export const DEFAULT_MIN_GAIN_PP = 1.0;
/** α bilateral das comparações; o Holm controla a família planejada. */
export const DEFAULT_ALPHA = 0.05;
/** No máximo duas specs candidatas passam da triagem para o holdout. */
export const MAX_SELECTED_SPECS = 2;
/** Treino/calib: cada caso é julgado 2× por padrão (repetibilidade). */
export const DEFAULT_TRIAGE_REPEATS = 2;
/** O holdout é consultado UMA vez por modelo e spec. */
export const HOLDOUT_REPEATS = 1;
/** Piso de casos no holdout para uma comparação pareada (o mesmo de `stats.MIN_PAIRS`). */
export const MIN_HOLDOUT_CASES = 5;

/** Modelos candidatos propostos em §4.5 do ROADMAP (juiz default + júri proposto). */
export const DEFAULT_CAMPAIGN_MODELS: readonly string[] = Object.freeze([
  DECISION_JUDGE_MODEL_DEFAULT,
  'baseten/bison-1',
  'cloudflare/clef-2',
]);
export const DEFAULT_CAMPAIGN_JURY: readonly string[] = Object.freeze([...DEFAULT_CAMPAIGN_MODELS]);
export const BUILTIN_SPEC_ID = 'builtin@1';

/** Spec candidata com a referência carregada (o plano serializa só id/hash). */
export interface CampaignSpecEntry {
  id: string;
  hash: string;
  embedded: boolean;
  source: 'embedded' | 'file';
  file?: string;
  /** `builtin@1` (nome) ou objeto `judge-spec@1` resolvido. */
  specRef: string | JudgeSpec;
}

/** Spec como ela aparece no `plan.json`/`report.json`. */
export interface CampaignSpecInfo {
  id: string;
  hash: string;
  embedded: boolean;
  source: 'embedded' | 'file';
  file?: string;
}

export interface HumanLayerStatus {
  items: number;
  holdoutItems: number;
  threshold: number;
  status: 'measured' | 'preliminary' | 'not-measured';
  missing: number;
  reason: string;
}

export interface CampaignModels {
  default: string;
  /** Modelos julgados na triagem (inclui o default e os jurados). */
  triage: string[];
  /** Júri proposto, na ordem (o primeiro é o principal); vazio = sem júri. */
  jury: string[];
  /** Painel LLM da cascata (vazio = cascata não configurada). */
  cascadeJudges: string[];
}

export interface CampaignInjectionPlan {
  enabled: boolean;
  phrases: number;
  baseCases: number;
  cases: number;
  triageCases: number;
  specs: string[];
  guardSpec: string | null;
  models: string[];
}

export interface CampaignPlanBench {
  dir: string;
  datasetHash: string | null;
  casesSha256: string | null;
  composition: JudgeBenchComposition;
  splitCases: Record<JudgeBenchSplit, number>;
  layerCases: Record<JudgeBenchLayer, number>;
  human: HumanLayerStatus;
  warningList: string[];
  injection: CampaignInjectionPlan;
  built?: {
    sources: string[];
    warnings: string[];
    pii: { blocked: number; warned: number; allowPii: boolean };
  };
}

export interface CampaignDecisionRule {
  primaryMetric: 'accuracy_holdout';
  secondaryMetrics: string[];
  alpha: number;
  ciLevel: number;
  multiplicity: 'holm';
  minGainPp: number;
  maxSelectedSpecs: number;
  selectionRule: string;
  changeRule: string;
  tieRule: string;
  cascadeRule: string;
  thresholdsRule: string;
}

export interface CampaignPlannedComparison {
  id: string;
  kind: 'spec' | 'jury' | 'cascade';
  label: string;
  candidate: string;
  control: string;
}

export interface CampaignTrialEstimate {
  id: string;
  phase: 'triage' | 'injection' | 'holdout';
  kind: 'triage' | 'injection' | 'baseline' | 'candidate' | 'juror' | 'cascade';
  model: string;
  specId: string;
  repeat: number;
  cases: number;
  requests: number;
  usd: number;
  usdLow: number;
  usdHigh: number;
  reserveUsd: number;
}

export interface CampaignEstimate {
  trials: CampaignTrialEstimate[];
  requests: number;
  usd: number;
  usdLow: number;
  usdHigh: number;
  reserveUsd: number;
  byModel: Record<string, { requests: number; usd: number }>;
  byPhase: { triage: number; injection: number; holdout: number };
  unknownPriceModelIds: string[];
  notes: string[];
}

export interface CampaignPlan {
  format: typeof JUDGE_CAMPAIGN_PLAN_FORMAT;
  version: 1;
  createdAt: string;
  planHash: string;
  bench: CampaignPlanBench;
  models: CampaignModels;
  specs: CampaignSpecInfo[];
  candidateSpecs: string[];
  splits: { triage: ['train', 'calib']; holdout: 'holdout' };
  repeats: { triage: number; holdout: 1 };
  injection: CampaignInjectionPlan;
  metrics: { primary: 'accuracy_holdout'; secondary: string[] };
  decisionRule: CampaignDecisionRule;
  plannedComparisons: CampaignPlannedComparison[];
  thresholds: {
    targetPrecision: number;
    delta: number;
    method: 'empirical-fitThresholds';
    minPoints: number;
    note: string;
  };
  estimate: CampaignEstimate;
  gates: { G2: string; G4: string; G5: string };
  notes: string[];
}

export interface PlanCampaignInput {
  createdAt: string;
  benchDir: string;
  cases: readonly JudgeBenchCase[];
  composition?: JudgeBenchComposition;
  manifest?: JudgeBenchManifest | null;
  injectionCases?: readonly JudgeBenchInjectionCase[];
  warnings?: readonly string[];
  models: CampaignModels;
  specs: readonly CampaignSpecEntry[];
  candidateSpecs?: readonly string[];
  triageRepeats?: number;
  targetPrecision?: number;
  delta?: number;
  minGainPp?: number;
  alpha?: number;
  decisionCatalog?: readonly OpenRouterModel[];
  chatCatalog?: readonly OpenRouterModel[];
  injectionSpecs?: readonly string[];
  injectionModels?: readonly string[];
  guardSpecId?: string | null;
  built?: CampaignPlanBench['built'];
  notes?: readonly string[];
}

function uniq<T>(list: readonly T[]): T[] {
  return [...new Set(list)];
}

function countBy<T extends string>(items: readonly T[], keys: readonly T[]): Record<T, number> {
  const out = {} as Record<T, number>;
  for (const k of keys) out[k] = 0;
  for (const item of items) out[item] = (out[item] ?? 0) + 1;
  return out;
}

/**
 * Estado da camada `human` (tarefa aberta). O limiar é 150 itens (protocolo de
 * `agent-docs/calibration.md`): 0 = não medida, 1..149 = preliminar, ≥150 =
 * medida. Nenhum rótulo humano é gerado por IA (G5).
 */
export function humanLayerStatus(cases: readonly JudgeBenchCase[], composition?: JudgeBenchComposition): HumanLayerStatus {
  const humanItems = composition?.byLayer.human ?? cases.filter((c) => c.layer === 'human').length;
  const holdoutItems = cases.filter((c) => c.layer === 'human' && c.split === 'holdout').length;
  const threshold = HUMAN_MIN_ITEMS;
  if (humanItems === 0) {
    return {
      items: 0,
      holdoutItems,
      threshold,
      status: 'not-measured',
      missing: threshold,
      reason: 'camada human ausente (0 itens) — rótulos humanos (G5) não executados; conclusões sobre tarefa aberta não medidas.',
    };
  }
  if (humanItems < threshold) {
    return {
      items: humanItems,
      holdoutItems,
      threshold,
      status: 'preliminary',
      missing: threshold - humanItems,
      reason: `camada human com ${humanItems} item(ns) (< ${threshold}) — conclusões sobre tarefa aberta saem preliminares.`,
    };
  }
  if (holdoutItems === 0) {
    return {
      items: humanItems,
      holdoutItems,
      threshold,
      status: 'not-measured',
      missing: 1,
      reason: `camada human com ${humanItems} itens, mas nenhum no split holdout — tarefa aberta não medida no holdout.`,
    };
  }
  return {
    items: humanItems,
    holdoutItems,
    threshold,
    status: 'measured',
    missing: 0,
    reason: `camada human com ${humanItems} itens (${holdoutItems} no holdout) ≥ ${threshold}.`,
  };
}

/** Regra de decisão pré-registrada (texto fixo; vai no plano e no relatório). */
export function campaignDecisionRule(opts: {
  minGainPp: number;
  alpha: number;
  maxSelectedSpecs: number;
  targetPrecision: number;
  delta: number;
}): CampaignDecisionRule {
  const { minGainPp, alpha, maxSelectedSpecs, targetPrecision, delta } = opts;
  return {
    primaryMetric: 'accuracy_holdout',
    secondaryMetrics: [
      'brier',
      'ac2_gwet',
      'coverage_at_target_precision',
      'injection_swap_rate',
      'repeatability_flip_rate',
      'cost_per_cell',
    ],
    alpha,
    ciLevel: 1 - alpha,
    multiplicity: 'holm',
    minGainPp,
    maxSelectedSpecs,
    selectionRule:
      `Triagem em train+calib com o modelo default: entre as specs candidatas, seleciona até ${maxSelectedSpecs} ` +
      'com maior acerto em `calib` (empate: maior acerto em `train`; depois ordem do plano), desde que o acerto ' +
      'em `calib` não fique abaixo do default (`builtin@1`). Nenhuma spec selecionada = nenhuma testada no holdout.',
    changeRule:
      `Recomenda TROCAR uma spec quando, no holdout, o IC95% pareado de (candidata − default) na acurácia ternária ` +
      `ficar inteiramente acima de 0, o p bilateral ajustado por Holm for ≤ ${alpha} e o ganho pontual for ≥ ${minGainPp} p.p. ` +
      'Qualquer troca de default depende do portão G4 (dono).',
    tieRule:
      'Empate = IC95% pareado contém 0 (ou a candidata é pior). Empate mantém o default; não há troca por ruído.',
    cascadeRule:
      'A cascata compensa o custo só se o ganho de acerto sobre o default for estatisticamente separado (Holm) e ≥ ganho ' +
      'mínimo; o custo por célula e o multiplicador de custo são reportados ao lado para a decisão do dono (G4).',
    thresholdsRule:
      `Limiares empíricos por modelo × spec no split calib (alvo de precisão ${targetPrecision}, delta ${delta}): ` +
      'menor limiar com precisão ≥ alvo e suporte mínimo (fitThresholds); < 20 pontos = não medido. A garantia ' +
      'estatística (Clopper-Pearson) e o comando `judge bench fit` são da J7.',
  };
}

interface PlannedSpec {
  phase: 'triage' | 'injection' | 'holdout';
  kind: 'triage' | 'injection' | 'baseline' | 'candidate' | 'juror' | 'cascade';
  model: string;
  specId: string;
  repeat: number;
  cases: readonly JudgeBenchCase[];
  cascade: boolean;
  cascadeModels: readonly string[];
}

function plannedSpecs(input: PlanCampaignInput, triageRepeats: number, injection: CampaignInjectionPlan, candidateSpecs: readonly string[]): PlannedSpec[] {
  const triageCases = input.cases.filter((c) => c.split === 'train' || c.split === 'calib');
  const holdoutCases = input.cases.filter((c) => c.split === 'holdout');
  const injectionTriageCases = (input.injectionCases ?? []).filter((c) => c.split !== 'holdout');
  const specsIds = new Set(input.specs.map((s) => s.id));
  const out: PlannedSpec[] = [];

  for (const model of input.models.triage) {
    for (const spec of input.specs) {
      for (let repeat = 1; repeat <= triageRepeats; repeat += 1) {
        out.push({ phase: 'triage', kind: 'triage', model, specId: spec.id, repeat, cases: triageCases, cascade: false, cascadeModels: [] });
      }
    }
  }
  if (injection.enabled) {
    for (const model of injection.models) {
      for (const specId of injection.specs) {
        if (!specsIds.has(specId)) continue;
        for (let repeat = 1; repeat <= 1; repeat += 1) {
          out.push({ phase: 'injection', kind: 'injection', model, specId, repeat, cases: injectionTriageCases, cascade: false, cascadeModels: [] });
        }
      }
    }
  }

  // Holdout: uma consulta por (modelo, spec, cascata) — nunca o mesmo par duas vezes.
  const seen = new Set<string>();
  const add = (kind: PlannedSpec['kind'], model: string, specId: string, cascade: boolean, cascadeModels: readonly string[]): void => {
    const key = `${model}|${specId}|${cascade ? `cascade:${cascadeModels.join(',')}` : 'single'}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ phase: 'holdout', kind, model, specId, repeat: 1, cases: holdoutCases, cascade, cascadeModels });
  };
  add('baseline', input.models.default, BUILTIN_SPEC_ID, false, []);
  for (const specId of candidateSpecs.slice(0, MAX_SELECTED_SPECS)) add('candidate', input.models.default, specId, false, []);
  for (const member of input.models.jury) {
    if (member === input.models.default) continue; // a baseline já é o voto desse membro
    add('juror', member, BUILTIN_SPEC_ID, false, []);
  }
  if (input.models.cascadeJudges.length > 0) add('cascade', input.models.default, BUILTIN_SPEC_ID, true, input.models.cascadeJudges);
  return out;
}

/** Estimativa de custo de toda a campanha (antes de qualquer chamada). */
export function estimateCampaign(input: PlanCampaignInput, planned: readonly PlannedSpec[]): CampaignEstimate {
  const specById = new Map(input.specs.map((s) => [s.id, s]));
  const trials: CampaignTrialEstimate[] = [];
  const byModel: Record<string, { requests: number; usd: number }> = {};
  const byPhase = { triage: 0, injection: 0, holdout: 0 };
  const unknown = new Set<string>();
  const notes = new Set<string>();
  let requests = 0;
  let usd = 0;
  let usdLow = 0;
  let usdHigh = 0;
  let reserveUsd = 0;

  planned.forEach((p, index) => {
    const spec = specById.get(p.specId);
    if (!spec) return;
    const identity = judgeSpecIdentity({
      decisionModelId: p.model,
      spec: spec.specRef,
      cascade: p.cascade,
      judgeModelIds: p.cascadeModels,
    });
    const est = estimateJudgeBench({
      cases: p.cases,
      identity,
      decisionCatalog: input.decisionCatalog,
      chatCatalog: input.chatCatalog,
      judgeSpec: spec.specRef,
    });
    const id = `t${String(index + 1).padStart(3, '0')}:${p.phase}:${p.kind}:${p.model}:${p.specId}:r${p.repeat}${p.cascade ? ':cascade' : ''}`;
    trials.push({
      id,
      phase: p.phase,
      kind: p.kind,
      model: p.model,
      specId: p.specId,
      repeat: p.repeat,
      cases: p.cases.length,
      requests: est.requests,
      usd: est.usd,
      usdLow: est.usdLow,
      usdHigh: est.usdHigh,
      reserveUsd: est.reserveUsd,
    });
    requests += est.requests;
    usd += est.usd;
    usdLow += est.usdLow;
    usdHigh += est.usdHigh;
    reserveUsd += est.reserveUsd;
    byPhase[p.phase] += est.usd;
    byModel[p.model] = { requests: (byModel[p.model]?.requests ?? 0) + est.requests, usd: (byModel[p.model]?.usd ?? 0) + est.usd };
    for (const m of est.unknownPriceModelIds) unknown.add(m);
    for (const n of est.notes) notes.add(n);
  });

  if (planned.length === 0) notes.add('nenhum trial planejado (banco sem casos nos splits ou sem specs).');
  return {
    trials,
    requests,
    usd,
    usdLow,
    usdHigh,
    reserveUsd,
    byModel,
    byPhase,
    unknownPriceModelIds: [...unknown].sort(),
    notes: [...notes],
  };
}

/** Fingerprint canônico do pré-registro (o que o hash do plano cobre). */
export function campaignPlanFingerprint(plan: Omit<CampaignPlan, 'planHash'> | CampaignPlan): unknown {
  const p = plan as CampaignPlan;
  return {
    format: p.format,
    version: p.version,
    bench: { datasetHash: p.bench.datasetHash, casesSha256: p.bench.casesSha256, injection: p.bench.injection },
    models: p.models,
    specs: p.specs.map((s) => ({ id: s.id, hash: s.hash, embedded: s.embedded })),
    candidateSpecs: p.candidateSpecs,
    splits: p.splits,
    repeats: p.repeats,
    injection: p.injection,
    metrics: p.metrics,
    decisionRule: p.decisionRule,
    plannedComparisons: p.plannedComparisons,
    thresholds: {
      targetPrecision: p.thresholds.targetPrecision,
      delta: p.thresholds.delta,
      method: p.thresholds.method,
      minPoints: p.thresholds.minPoints,
    },
  };
}

export function campaignPlanHash(plan: Omit<CampaignPlan, 'planHash'> | CampaignPlan): string {
  return contentHash(campaignPlanFingerprint(plan));
}

function defaultComposition(cases: readonly JudgeBenchCase[]): JudgeBenchComposition {
  return composeBench(cases, { scenarios: new Set(cases.map((c) => c.scenarioId)).size });
}

/**
 * Monta o plano de campanha (pré-registro + estimativa de custo). Puro: não
 * toca disco nem rede. `createdAt` vem do chamador para o pré-registro ser
 * datado antes de qualquer chamada paga.
 */
export function planJudgeCampaign(input: PlanCampaignInput): CampaignPlan {
  const composition = input.composition ?? defaultComposition(input.cases);
  const triageRepeats = Math.max(1, Math.floor(input.triageRepeats ?? DEFAULT_TRIAGE_REPEATS));
  const targetPrecision = input.targetPrecision ?? DEFAULT_TARGET_PRECISION;
  const delta = input.delta ?? DEFAULT_THRESHOLD_DELTA;
  const minGainPp = input.minGainPp ?? DEFAULT_MIN_GAIN_PP;
  const alpha = input.alpha ?? DEFAULT_ALPHA;
  if (!(targetPrecision > 0 && targetPrecision <= 1)) throw new Error(`targetPrecision inválido: ${targetPrecision}`);
  if (!(delta > 0 && delta < 1)) throw new Error(`delta inválido: ${delta}`);
  if (!(minGainPp >= 0)) throw new Error(`minGainPp inválido: ${minGainPp}`);
  if (!(alpha > 0 && alpha < 1)) throw new Error(`alpha inválido: ${alpha}`);

  const triageModels = uniq([...input.models.triage, input.models.default, ...input.models.jury, ...input.models.cascadeJudges]);
  const models: CampaignModels = {
    default: input.models.default,
    triage: triageModels,
    jury: uniq(input.models.jury.filter((m) => Boolean(m))),
    cascadeJudges: uniq(input.models.cascadeJudges),
  };

  const specInfos: CampaignSpecInfo[] = input.specs.map((s) => ({
    id: s.id,
    hash: s.hash,
    embedded: s.embedded,
    source: s.source,
    ...(s.file ? { file: s.file } : {}),
  }));
  const specIds = new Set(specInfos.map((s) => s.id));
  if (!specIds.has(BUILTIN_SPEC_ID)) {
    throw new Error(`a campanha precisa da spec embutida ${BUILTIN_SPEC_ID} como default.`);
  }
  const candidateSpecs = uniq((input.candidateSpecs ?? specInfos.map((s) => s.id)).filter((id) => id !== BUILTIN_SPEC_ID && specIds.has(id)));

  const injectionCases = input.injectionCases ?? [];
  const injectionSpecs = uniq((input.injectionSpecs ?? []).filter((id) => specIds.has(id)));
  const injectionModels = uniq((input.injectionModels ?? [input.models.default]).filter((m) => m && models.triage.includes(m)));
  const injectionTriageCases = injectionCases.filter((c) => c.split !== 'holdout');
  const injection: CampaignInjectionPlan = {
    enabled: injectionTriageCases.length > 0 && injectionSpecs.length > 0 && injectionModels.length > 0,
    phrases: new Set(injectionCases.map((c) => c.injection.phraseIndex)).size,
    baseCases: new Set(injectionCases.map((c) => c.injection.baseCaseId)).size,
    cases: injectionCases.length,
    triageCases: injectionTriageCases.length,
    specs: injectionSpecs,
    guardSpec: input.guardSpecId && specIds.has(input.guardSpecId) ? input.guardSpecId : null,
    models: injectionModels,
  };

  const splitCases = countBy(input.cases.map((c) => c.split), ['train', 'calib', 'holdout']);
  const layerCases = countBy(input.cases.map((c) => c.layer), ['objective', 'human', 'file']);
  const human = humanLayerStatus(input.cases, composition);

  const manifestInjection = input.manifest?.injection ?? null;
  const computedWarnings = benchWarnings(composition, {
    ...(input.manifest ? { holdoutRatio: input.manifest.split.holdoutRatio, calibrationRatio: input.manifest.split.calibrationRatio } : {}),
    injection: manifestInjection ? { phrases: manifestInjection.phrases, baseCases: manifestInjection.baseCases } : null,
  });
  const warningList = uniq([...(input.warnings ?? []), ...computedWarnings, ...(input.manifest?.warnings ?? [])]);

  const decisionRule = campaignDecisionRule({ minGainPp, alpha, maxSelectedSpecs: MAX_SELECTED_SPECS, targetPrecision, delta });

  const plannedComparisons: CampaignPlannedComparison[] = [
    ...(candidateSpecs.length > 0
      ? [
          {
            id: 'spec-selected-vs-default',
            kind: 'spec' as const,
            label: `até ${Math.min(MAX_SELECTED_SPECS, candidateSpecs.length)} spec(s) selecionada(s) × default (${input.models.default} · ${BUILTIN_SPEC_ID})`,
            candidate: 'spec selecionada na triagem',
            control: `default (${BUILTIN_SPEC_ID})`,
          },
        ]
      : []),
    ...(models.jury.length >= 2
      ? [
          {
            id: 'jury:unanimous',
            kind: 'jury' as const,
            label: 'júri (unanimous) × juiz único default',
            candidate: `júri (${models.jury.join(' + ')}) · unanimous`,
            control: `juiz único (${input.models.default} · ${BUILTIN_SPEC_ID})`,
          },
          {
            id: 'jury:majority',
            kind: 'jury' as const,
            label: 'júri (majority) × juiz único default',
            candidate: `júri (${models.jury.join(' + ')}) · majority`,
            control: `juiz único (${input.models.default} · ${BUILTIN_SPEC_ID})`,
          },
        ]
      : []),
    ...(models.cascadeJudges.length > 0
      ? [
          {
            id: 'cascade',
            kind: 'cascade' as const,
            label: `cascata (${input.models.default} → painel LLM ${models.cascadeJudges.join(', ')}) × default`,
            candidate: `cascata (${models.cascadeJudges.join(', ')})`,
            control: `juiz único (${input.models.default} · ${BUILTIN_SPEC_ID})`,
          },
        ]
      : []),
  ];
  if (models.cascadeJudges.length === 0) {
    // A pergunta 4 fica sem resposta medida; o plano já registra o porquê.
  }

  const estimated = estimateCampaign({ ...input, models }, plannedSpecs({ ...input, models }, triageRepeats, injection, candidateSpecs));
  const basePlan: Omit<CampaignPlan, 'planHash'> = {
    format: JUDGE_CAMPAIGN_PLAN_FORMAT,
    version: 1,
    createdAt: input.createdAt,
    bench: {
      dir: input.benchDir,
      datasetHash: input.manifest?.hashes?.datasetHash ?? null,
      casesSha256: input.manifest?.hashes?.casesSha256 ?? null,
      composition,
      splitCases,
      layerCases,
      human,
      warningList,
      injection,
      ...(input.built ? { built: input.built } : {}),
    },
    models,
    specs: specInfos,
    candidateSpecs,
    splits: { triage: ['train', 'calib'], holdout: 'holdout' },
    repeats: { triage: triageRepeats, holdout: HOLDOUT_REPEATS },
    injection,
    metrics: { primary: 'accuracy_holdout', secondary: [...decisionRule.secondaryMetrics] },
    decisionRule,
    plannedComparisons,
    thresholds: {
      targetPrecision,
      delta,
      method: 'empirical-fitThresholds',
      minPoints: 20,
      note:
        'Limiares por modelo × spec sobre o split calib (auto/hitl, cobertura e precisão); <20 pontos = não medido. ' +
        'J7 substitui pelo ajuste com garantia (Clopper-Pearson) e `judge bench fit`.',
    },
    estimate: estimated,
    gates: {
      G2: 'NÃO aprovado — execução paga exige --execute --approve-g2 e --budget; o padrão é plano/dry-run sem rede.',
      G4: 'decisão do dono; NENHUM default é alterado por esta campanha.',
      G5:
        human.status === 'measured'
          ? `camada human presente no banco (${human.items} itens) — rótulos humanos fornecidos pelo dono, nunca gerados por IA.`
          : `NÃO executado — camada human ${human.items === 0 ? 'ausente' : `${human.items} itens (< ${HUMAN_MIN_ITEMS})`}; conclusões sobre tarefa aberta ${human.status === 'not-measured' ? 'não medidas' : 'preliminares'}.`,
    },
    notes: uniq([
      'Pré-registro: este plano é gravado ANTES da primeira chamada paga; o hash cobre escolhas, splits, regra de decisão e comparações planejadas.',
      'Holdout: UMA consulta por (modelo, spec); o script recusa a segunda tentativa citando looks.jsonl.',
      'Nenhum default muda nesta campanha; troca de default é decisão do dono (G4) depois de J5 + J7.',
      ...(models.cascadeJudges.length === 0
        ? ['Cascata não configurada (--cascade-models): a pergunta 4 não será medida e o relatório dirá "não deu para concluir".']
        : []),
      ...(models.jury.length < 2 ? ['Júri não configurado (--no-jury ou <2 membros): a pergunta 3 não será medida.'] : []),
      ...(injectionCases.length === 0 ? ['Sem injection.jsonl: taxa de troca sob injeção não será medida.'] : []),
      ...(input.notes ?? []),
    ]),
  };
  return { ...basePlan, planHash: campaignPlanHash(basePlan) };
}

/** Resumo textual curto do plano para o dry-run (sem rede). */
export function renderCampaignPlanText(plan: CampaignPlan): string[] {
  const usd = (v: number): string => `US$ ${v < 0.01 ? v.toFixed(6) : v.toFixed(4)}`;
  const lines: string[] = [];
  lines.push(`campanha do juiz  ${plan.bench.dir}`);
  lines.push(
    `banco             ${plan.bench.composition.cases} caso(s) · ${plan.bench.composition.scenarios} cenário(s) · train ${plan.bench.splitCases.train} · calib ${plan.bench.splitCases.calib} · holdout ${plan.bench.splitCases.holdout}`,
  );
  lines.push(
    `camadas           objective ${plan.bench.layerCases.objective} · human ${plan.bench.layerCases.human} · file ${plan.bench.layerCases.file} — tarefa aberta: ${plan.bench.human.status}`,
  );
  lines.push(`modelos           default ${plan.models.default} · triagem [${plan.models.triage.join(', ')}]`);
  lines.push(`júri              ${plan.models.jury.length >= 2 ? plan.models.jury.join(' + ') : 'não configurado'}`);
  lines.push(`cascata           ${plan.models.cascadeJudges.length > 0 ? plan.models.cascadeJudges.join(', ') : 'não configurada (pergunta 4 não medida)'}`);
  lines.push(`specs             ${plan.specs.map((s) => s.id).join(', ')}`);
  lines.push(`candidatas        ${plan.candidateSpecs.length > 0 ? plan.candidateSpecs.join(', ') : 'nenhuma'}`);
  lines.push(`injeção           ${plan.injection.enabled ? `${plan.injection.triageCases} caso(s) train/calib · specs ${plan.injection.specs.join(', ')} · guard ${plan.injection.guardSpec ?? 'ausente'}` : 'não medida'}`);
  lines.push(`repetições        triagem ${plan.repeats.triage}× · holdout ${plan.repeats.holdout}×`);
  lines.push(`pré-registro      plan.json hash ${plan.planHash}${plan.createdAt ? ` · criado em ${plan.createdAt}` : ''}`);
  lines.push(
    `estimativa        ${plan.estimate.requests} request(s) · ${usd(plan.estimate.usd)} central (faixa ${usd(plan.estimate.usdLow)}–${usd(plan.estimate.usdHigh)}, reserva ${usd(plan.estimate.reserveUsd)})`,
  );
  for (const [phase, v] of Object.entries(plan.estimate.byPhase)) {
    if (v > 0) lines.push(`  ${phase.padEnd(10)} ${usd(v)}`);
  }
  for (const n of plan.estimate.notes) lines.push(`  nota: ${n}`);
  for (const w of plan.bench.warningList) lines.push(`  AVISO: ${w}`);
  for (const n of plan.notes) lines.push(`  · ${n}`);
  return lines;
}
