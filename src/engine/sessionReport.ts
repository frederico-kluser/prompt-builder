// Relatório de CICLOS de um treino (sessão) — núcleo PURO, fonte única.
//
// Responde às três perguntas de quem treinou um prompt:
//   1. Quanto melhorou? — original × campeão, por ciclo (iteração) e no fim
//      (holdout quando houve; senão a própria run de treino, rotulada como tal).
//   2. Quanto a MUDANÇA mexe no custo de USAR o prompt? — custo, tokens e
//      latência por chamada do original × do campeão, PAREADOS por cenário
//      (mesma pergunta nos dois lados), com projeção por volume.
//   3. Quanto custou otimizar, e quando se paga? — gasto da sessão por papel e
//      por ciclo, e o ponto de retorno quando o campeão é mais barato.
//
// Dinheiro é MEDIDO: o custo por chamada sai de `CompetitorResponse.costUsd`
// (o `usage.cost` cobrado); resposta com custo 0 entra na contagem
// `zeroCostCalls` e é avisada — nunca vira "grátis" em silêncio.
//
// Puro (sem Node nem `process`): o CLI (`sessions report`), o MCP e a web
// (`/training/:id/report`, via shim em web/src/engine/) usam a MESMA função.

import type {
  CostRole,
  JudgeAuditAggregate,
  JudgeAuditBandPrecision,
  JudgeAuditCell,
  JudgeAuditMemberSummary,
  JudgeAuditModeSummary,
  JudgeAuditPolicy,
  JudgeAuditWilson,
  JudgePolicyDiagnostics,
  JudgeShadowAuditMode,
  PpiBlock,
  RigorPlan,
  RunRecord,
  SessionRecord,
  ShadowBand,
  StageRecord,
  StoredSignificance,
  Verdict,
} from '../types.js';
import { pairCoverage, reportPValue, stageScoresByContestant, type PairScore } from '../stats.js';
import { holdoutSkipReasonText } from '../holdout.js';
import {
  holdoutSkipReasonOf,
  sessionConfirmationText,
  sessionOutcomeOf,
  sessionOutcomeText,
} from './sessionDecision.js';
import { GATE_ALPHA } from './bestOfK.js';
import {
  TRAINING_TIE_ALLOWANCE,
  minAchievableGateP,
  minPairsForPromotion,
  plannedTrainingStages,
  trainingPromotionPower,
  type TrainingPowerCheck,
} from './trainingPolicy.js';
// V3 — blocos novos: os números vêm das tasks donas; aqui só se LÊ o record/
// plano e se formata a saída (o renderizador nunca recalcula estatística).
import { auditLabelSuspects, formatLabelSuspectLine, type LabelAuditReport } from './labelAudit.js';
export { formatLabelSuspectLine } from './labelAudit.js';
import { aggregateShadowAudit, emptyConfusion, SHADOW_BANDS, wilsonInterval } from './judgeShadow.js';
import { baseContestantIdOf, behaviorDeltaByContestant } from './training/failureClusters.js';
import { formatPRequired } from './holdoutPlan.js';
import { BUILTIN_JUDGE_SPEC, BUILTIN_SPEC_ID, JUDGE_POLICY_DEFAULT_BANDS, hashJudgeSpec } from './judgeSpec/index.js';
import { DECISION_MODEL_DEFAULT } from './judgeEngine.js';

export const SESSION_REPORT_FORMAT = 'prompt-builder-session-report@1';

/** Volume mensal default da projeção de custo (chamadas/mês). */
export const DEFAULT_CALLS_PER_MONTH = 10_000;

/** Aproximação de tokens por caractere (só para o Δ do texto do prompt). */
const CHARS_PER_TOKEN = 4;

export interface CallCostStats {
  /** Chamadas contadas (respostas `ok` nos cenários pareados). */
  n: number;
  meanCostUsd: number | null;
  meanTokensIn: number | null;
  meanTokensOut: number | null;
  meanReasoningTokens: number | null;
  meanLatencyMs: number | null;
  totalCostUsd: number;
  /** Chamadas com custo 0: preço desconhecido OU modelo gratuito — nunca "de graça" por inferência. */
  zeroCostCalls: number;
  /**
   * Chamadas que truncaram e foram refeitas com teto ×2: o `costUsd` delas soma
   * as DUAS tentativas (em produção não há esse retry) — infla o custo medido.
   */
  retriedCalls: number;
  /** Recusas do modelo (`refused`): contam como chamada paga, sem resposta útil. */
  refusedCalls: number;
}

export type ComparisonSource = 'holdout' | 'training' | 'none';

export interface CostComparison {
  /** De onde vêm os pares: run de holdout (mesma run, cenários intocados) ou runs de treino. */
  source: ComparisonSource;
  /** Frase PT-BR que explica a base da comparação. */
  basis: string;
  /** Cenários pareados (resposta `ok` dos dois lados). */
  pairs: number;
  original: CallCostStats;
  champion: CallCostStats;
  deltaCostPerCallUsd: number | null;
  deltaCostPct: number | null;
  /** Δ de tokens de entrada por chamada ≈ Δ do system prompt (a pergunta é a mesma). */
  deltaTokensIn: number | null;
  deltaTokensOut: number | null;
  deltaReasoningTokens: number | null;
  /** MEDIANA dos Δ pareados de latência (robusta ao ruído de concorrência). */
  deltaLatencyMs: number | null;
  deltaLatencyPct: number | null;
  per1kCalls: { originalUsd: number; championUsd: number; deltaUsd: number } | null;
  projection: {
    callsPerMonth: number;
    originalUsd: number;
    championUsd: number;
    deltaUsd: number;
  } | null;
  /** Chamadas até a economia pagar a otimização (só quando o campeão é mais barato). */
  paybackCalls: number | null;
  /** Custo extra por 1.000 chamadas por p.p. ganho (só quando custa mais E ganhou qualidade). */
  extraUsdPer1kPerPp: number | null;
}

export type CycleDecision = 'promoted' | 'held' | 'inconclusive' | 'baseline' | 'stopped';

export interface CycleRow {
  /** 0-based (como no record); `label` é o texto de exibição ("Ciclo 1"). */
  iteration: number;
  label: string;
  runId: string;
  runStatus: string;
  /** Régua do ciclo: 'original' no 1º, 'carry' (campeão anterior re-testado) nos demais. */
  controlId: string;
  /** Campeão DEPOIS do gate deste ciclo. */
  championId: string;
  championLabel: string;
  /** Técnica da variante campeã (quando é variante). */
  technique?: string;
  /** Variantes testadas contra a régua neste ciclo. */
  variants: number;
  decision: CycleDecision;
  heldBy?: string[];
  /** Judge-score (0–100) da régua e da melhor variante, nos pares completos do gate. */
  controlScorePp: number | null;
  bestScorePp: number | null;
  /** Δ bruto (p.p.) melhor − régua; e o corrigido do winner's curse. */
  gainPp: number | null;
  gainCorrectedPp: number | null;
  pAdjusted: number | null;
  minGainPp: number | null;
  /** left#2: margem do config (`minGain` explícito) ou o default max(1; 50/n). */
  minGainSource?: 'config' | 'default';
  /**
   * left#2: pares COMPLETOS que o gate usou (`gate.pairing.nEfetivo`) — o n do
   * piso 2^-n do teste exato. null = ciclo sem gate (interrompido/legado).
   */
  gateN: number | null;
  /** α do gate (`gate.test.alpha`); null em sessão sem o teste registrado. */
  alpha: number | null;
  /**
   * Re-avaliação limpa do candidato (quando houve). `runStatus` (cli#8): a run
   * dela NÃO terminou — sem evidência, Δ/n não valem. `ran: false` = nunca
   * rodou (sem régua/candidato/cenário: o Δ 0 é o default, não medida). `n` =
   * pares completos que de fato entraram (`pairing.nEfetivo`), nunca o `size`
   * PLANEJADO do minibatch. Texto: `cycleReevalText` (fonte única HTML/SPA/MD).
   */
  reeval?: { gainPp: number; confirmed: boolean; size: number; ran: boolean; n: number; runStatus?: string };
  /** Custo MEDIDO deste ciclo (run de seleção + re-avaliação, quando carregada). */
  costUsd: number;
  cumulativeCostUsd: number;
  /** Score (0–100) do campeão vigente ao fim do ciclo, na run deste ciclo. */
  championScorePp: number | null;
  /** Mesmo número para o prompt ORIGINAL (só no ciclo em que ele rodou). */
  originalScorePp: number | null;
}

export interface VerdictCounts {
  resolve: number;
  parcial: number;
  nao: number;
  semVeredito: number;
}

export interface QualitySummary {
  source: ComparisonSource;
  basis: string;
  originalScorePp: number | null;
  championScorePp: number | null;
  gainPp: number | null;
  /** Ganho relativo ao original (%). */
  relativeGainPct: number | null;
  n: number;
  nEfetivo: number;
  ci95Pp: [number, number] | null;
  /**
   * O p que o RELATÓRIO exibe (web-live#17, R-04 DEC-1): o BILATERAL do teste
   * exato (`reportPValue`) — o mesmo número da tela de Treino e do
   * `sessions show`. Sessão anterior ao IMPL-001 só tem o p do bootstrap
   * (`pKind: 'legacy'`). O unilateral do gate fica em `pValueGate`.
   */
  pValue: number | null;
  /** Natureza de `pValue`: 'two-sided' (exato bilateral) | 'legacy' (bootstrap antigo). */
  pKind: 'two-sided' | 'legacy' | null;
  /** p UNILATERAL do gate (o que decide `significant`); null sem significância. */
  pValueGate: number | null;
  /** 'holdout' = confirmação; 'selecao' = mesmo dado que escolheu (anti-conservador). */
  pOrigin: 'holdout' | 'selecao' | null;
  significant: boolean | null;
  regressed: boolean;
  verdicts: { original: VerdictCounts; champion: VerdictCounts } | null;
}

export interface RoleCost {
  role: CostRole | string;
  usd: number;
  calls: number;
  pct: number;
}

export type ReportVerdict = 'melhorou' | 'piorou' | 'sem-diferenca' | 'inconclusivo' | 'sem-mudanca';

/**
 * left#2 (web-live#5): POR QUE uma sessão terminou sem trocar o prompt. Antes a
 * manchete dizia "nenhuma variante superou o prompt original com margem" mesmo
 * quando a melhor variante passou da margem 5× e só o TESTE DE SIGNIFICÂNCIA
 * segurou (n pequeno: com 5 cenários o p mínimo é 1/32) — o usuário lia "o
 * prompt já era ótimo" quando o certo era "use mais cenários".
 *
 *  - `power`: com o n de pares do gate NENHUM ciclo podia promover (2^-n > α);
 *  - `significance`: Δ positivo (acima da margem), p ajustado > α;
 *  - `min-gain`: Δ abaixo da margem exigida;
 *  - `reeval`: passou no gate, não se confirmou na re-avaliação limpa;
 *  - `no-gain`: a melhor variante não ganhou da régua (Δ ≤ 0);
 *  - `guard`: bloqueada por contaminação ou segurança;
 *  - `no-pairs` / `inconclusive`: faltou dado para decidir;
 *  - `stopped`: a sessão parou antes de qualquer ciclo chegar ao gate;
 *  - `unrecorded`: sessão antiga, sem o gate por ciclo no record.
 */
export type NoChangeCause =
  | 'power'
  | 'significance'
  | 'min-gain'
  | 'reeval'
  | 'no-gain'
  | 'guard'
  | 'no-pairs'
  | 'inconclusive'
  | 'stopped'
  | 'unrecorded';

export interface NoChangeDiagnosis {
  cause: NoChangeCause;
  /** Ciclo (0-based) que chegou mais perto (maior Δ bruto entre os decididos); null = nenhum. */
  iteration: number | null;
  /** Δ bruto (p.p.) desse ciclo. */
  gainPp: number | null;
  /** Por que nada foi promovido (PT-BR, sem ponto final). */
  why: string;
  /** O que mudar na próxima sessão (PT-BR, frase completa). */
  action: string;
  /** Cenários recomendados para o gate ter folga (quando a causa é poder/significância). */
  recommendedStages?: number;
}

export interface SessionReport {
  format: typeof SESSION_REPORT_FORMAT;
  generatedAt: string;
  session: {
    id: string;
    status: string;
    theme: string;
    modelId: string;
    startedAt: string;
    finishedAt?: string;
    durationMs: number | null;
    iterationsPlanned: number;
    cyclesRun: number;
    promotions: number;
    convergedAtIteration?: number;
    convergenceReason?: string;
    stoppedReason?: string;
    stoppedAtPhase?: string;
    budgetUsd?: number;
    judgeModelIds: string[];
    datagenModelId: string;
    optimizerModelId?: string;
  };
  prompts: {
    original: string;
    champion: string;
    changed: boolean;
    championLabel: string;
    /** Ciclo (0-based) em que o campeão final foi promovido; null = o original segurou. */
    promotedAtIteration: number | null;
    diff: {
      linesAdded: number;
      linesRemoved: number;
      charsOriginal: number;
      charsChampion: number;
      charsDelta: number;
      approxTokensDelta: number;
    };
  };
  quality: QualitySummary;
  cycles: CycleRow[];
  cost: CostComparison;
  optimization: {
    totalUsd: number;
    /** Chamadas sem custo apurado (timeout/abort): o gasto real pode ir até total + pendente. */
    pendingUsd: number;
    /**
     * Gasto de nível de sessão que não pertence a nenhuma run (reescritor,
     * reflexão, contract gate) = total − Σ runs carregadas. null se faltou run.
     */
    sessionOverheadUsd: number | null;
    byRole: RoleCost[];
    budgetUsd?: number;
    budgetUsedPct: number | null;
    accuracy?: { exact: number; estimated: number; unknown: number };
    perCycleMeanUsd: number | null;
  };
  verdict: ReportVerdict;
  /**
   * left#2: poder do gate para a config da sessão (`trainingPromotionPower`,
   * a MESMA régua do formulário, do pré-voo do CLI e do log do trainer).
   */
  power: TrainingPowerCheck;
  /** left#2: por que o original segurou e o que mudar — null quando o prompt mudou. */
  noChange: NoChangeDiagnosis | null;
  /** Uma frase PT-BR com a conclusão (quanto melhorou + quanto muda o custo). */
  headline: string;
  /** Ressalvas que mudam a leitura (drift de juiz, holdout pulado, custo desconhecido…). */
  warnings: string[];
  // --- V3: blocos novos (opcionais; ausentes quando o record não tem o dado) ---
  /** E1/E2 — plano de rigor e o que rodou (paradas usadas, cenários poupados). */
  rigor?: RigorReport;
  /** Resultado da sessão (validado, holdout reusado, sem ganho detectável, sem poder). */
  outcome?: OutcomeReport;
  /** D4 — consultas ao holdout, p exigido e split pinado. */
  holdout?: HoldoutReport;
  /** E1+F6 — custo previsto (faixa) × cobrado por papel. */
  costForecast?: CostForecastReport;
  /** E1/F3/E4 — ruído: σd, taxa de troca e origem. */
  noise?: NoiseReport;
  /** J3/J6/J7/J8 — definição, política, júri e auditoria da sombra. */
  judge?: JudgeReport;
  /** D5 — rótulos suspeitos (só quando há cenário com `expected`). */
  labels?: LabelAuditReport;
  /** E5 — nota corrigida com ouro parcial (só quando alguma run trouxe `ppi`). */
  ppi?: ReportPpi;
  /** P1/P2/E3 — busca: origem de cada candidato e `behaviorDelta`. */
  search?: SearchReport;
}

export interface SessionReportOptions {
  /** Instante de geração (ISO). Default: `session.finishedAt ?? session.startedAt` (determinístico). */
  generatedAt?: string;
  /** Volume da projeção mensal. Default {@link DEFAULT_CALLS_PER_MONTH}. */
  callsPerMonth?: number;
}

// ---------------------------------------------------------------------------
// V3 — blocos novos do relatório (planos das trilhas D/E/J)
//
// Todos são OPCIONAIS e só entram no objeto quando o record/plano traz o dado:
// sessão antiga (formato anterior ao roadmap) sai SEM nenhum deles e com a
// mesma saída de antes. A estatística (P(validar), ruído, acordo da sombra,
// PPI…) já vem calculada pelas tasks donas; o relatório só lê e formata.
// ---------------------------------------------------------------------------

/** E1/E2 — plano de rigor resolvido × o que de fato rodou. */
export interface RigorReport {
  profile: string;
  label: string;
  targetDeltaPp: number | null;
  /** Chance planejada: P(validar) para o ganho-alvo (0..1); null sem alvo/simulação. */
  pValidated: number | null;
  targetPower: number | null;
  trials: number | null;
  certifiableDeltaPp: number | null;
  certifiablePower: number | null;
  shortfall: string | null;
  variantsPerIteration: number;
  stops: {
    enabled: boolean;
    scheme: string;
    alpha: number;
    /** Paradas planejadas por ciclo (E2). */
    countPerIteration: number;
    /** Paradas planejadas nos ciclos que rodaram. */
    planned: number;
    /** Paradas efetivamente usadas. */
    used: number;
    iterations: number;
  };
  scenarios: {
    planned: { total: number; selection: number; holdout: number };
    evaluated: { total: number; selection: number; holdout: number };
    /** Planejados − avaliados (não gastos). */
    saved: number;
  };
}

/** Categoria estável do resultado da sessão (V3). */
export type ReportOutcomeKind =
  | 'validado'
  | 'validado-reusado'
  | 'nao-validado'
  | 'sem-ganho-detectavel'
  | 'sem-poder';

/** Resultado da sessão em UMA frase canônica (sessionOutcomeText / sessionConfirmationText). */
export interface OutcomeReport {
  kind: ReportOutcomeKind;
  text: string;
  /** E1 — ganho-alvo (pp) e poder-alvo, quando o plano tinha alvo. */
  targetDeltaPp?: number;
  targetPower?: number;
}

/** D4 — holdout: consultas, p exigido e se o split é pinado. */
export interface HoldoutReport {
  n: number;
  looks?: number;
  reused?: boolean;
  pRequired?: number;
  maxLooks?: number;
  strict?: boolean;
  pinned?: boolean;
  by?: 'hash' | 'date';
}

/** E1+F6 — faixa de custo prevista pelo plano × custo cobrado. */
export interface CostForecastReport {
  minUsd: number;
  maxUsd: number;
  chargedUsd: number;
  /** Posição do cobrado na faixa prevista. */
  relation: 'below' | 'within' | 'above';
  dailyCapUsd?: number;
  exceedsDailyCap?: boolean;
  warning?: string;
  unpricedModelIds?: string[];
  unknownPriceModelIds?: string[];
  /** Custo cobrado por papel (a mesma quebra de `optimization.byRole`). */
  byRole: RoleCost[];
}

/** E4 — o plano de repetições que usou/mediu o ruído. */
export interface NoiseRepeatsReport {
  m: number;
  source: string;
  stdReduction: number;
  withinShare: number;
  pairs: number;
  observations: number;
}

/** E1/F3/E4 — ruído medido: σd, taxa de troca e origem. */
export interface NoiseReport {
  sigmaD: number;
  retestFlip: number;
  baseAccuracy: number;
  origin: string;
  source: string;
  date?: string;
  pairs?: number;
  key?: string;
  repeats?: NoiseRepeatsReport;
}

/** Bandas efetivas do juiz de decisão (a "escala" de auto/hitl). */
export interface JudgeBandsReport {
  auto: number | null;
  hitl: number;
  autoDisabled: boolean;
  source: 'policy' | 'config' | 'default';
}

/** J8 — auditoria da sombra agregada das runs da sessão. */
export type ShadowReport = JudgeAuditAggregate & { runs: number };

/** J3/J6/J7/J8 — definição, política, júri e sombra do juiz. */
export interface JudgeReport {
  engine: 'decision' | 'llm';
  /** Definição versionada efetiva (J3): `builtin@1` quando não configurada. */
  definition: { id: string; hash: string; embedded: boolean } | null;
  /** Contrato do juiz gravado na run (hash pinado + modelos). */
  contract: { hash: string; modelIds: string[] } | null;
  /** Painel LLM usado na escalada (`judgeModelIds`). */
  llmJudges: string[];
  /** Modelo de decisão efetivo (decisão: principal do júri ou o único). */
  decisionModel: string | null;
  /** J6 — júri de modelos de decisão, quando configurado. */
  jury: { models: string[]; aggregation: 'unanimous' | 'majority'; main: string } | null;
  bands: JudgeBandsReport | null;
  /** J7 — política de bandas resolvida + cobertura auto observada. */
  policy: JudgePolicyDiagnostics | null;
  /** J8 — sombra (acordo com IC, matriz, AC2, escalada, custo). */
  shadow: ShadowReport | null;
  /** Taxa de escalada da sombra (células escaladas / n). */
  escalationRate: number | null;
  /** Custo MEDIDO do papel `judge` na sessão (o mesmo de `optimization.byRole`). */
  judgeRole?: { usd: number; calls: number };
}

/** E5 — bloco `ppi` da run que o relatório exibe, com a run de origem. */
export interface ReportPpi extends PpiBlock {
  runId: string;
  /** Rótulos de exibição dos competidores (id → label), da run de origem. */
  labels?: Record<string, string>;
}

/** P1/P2/E3 — um candidato da busca: origem e `behaviorDelta` contra a base. */
export interface SearchCandidateReport {
  id: string;
  label: string;
  role: 'control' | 'candidate';
  /** `techniques` (default), `demos`, `failures`, `control` ou `unknown`. */
  origin: string;
  techniqueId?: string;
  /** Estratégia gravada em `candidateMeta` (ex.: `cirurgico`, `amplo`, `few-shot`). */
  strategy?: string;
  /** Nº de cenários em que o veredito difere do da base; null sem base/pares. */
  behaviorDelta: number | null;
  winner: boolean;
  promoted: boolean;
}

export interface SearchIterationReport {
  iteration: number;
  runId: string;
  baseId: string | null;
  candidates: SearchCandidateReport[];
}

/** P1/P2/E3 — origem de cada candidato e `behaviorDelta` por iteração. */
export interface SearchReport {
  iterations: SearchIterationReport[];
}

// ---------------------------------------------------------------------------
// utilidades numéricas
// ---------------------------------------------------------------------------

const round = (x: number, d: number): number => {
  const f = 10 ** d;
  return Math.round(x * f) / f;
};

function mean(xs: readonly number[]): number | null {
  if (xs.length === 0) return null;
  let s = 0;
  for (const x of xs) s += x;
  return s / xs.length;
}

function sub(a: number | null, b: number | null): number | null {
  return a == null || b == null ? null : a - b;
}

function pct(delta: number | null, base: number | null): number | null {
  if (delta == null || base == null || base === 0) return null;
  return round((delta / base) * 100, 2);
}

// ---------------------------------------------------------------------------
// custo por chamada, pareado por cenário
// ---------------------------------------------------------------------------

interface CallSample {
  costUsd: number;
  tokensIn: number;
  tokensOut: number;
  reasoningTokens: number | null;
  latencyMs: number;
  retried: boolean;
  refused: boolean;
}

/**
 * Chamada do contestant na etapa que representa USO REAL: `ok` ou `refused`
 * (a recusa também é paga). `error`/`blocked` ficam fora (sem resposta, tokens
 * zerados). O custo de etapas cortadas (`incomplete`) é real — elas entram aqui
 * mesmo fora do placar de qualidade.
 */
function sampleOf(stage: StageRecord | null | undefined, contestantId: string): CallSample | null {
  if (!stage) return null;
  const r = (stage.responses ?? []).find((x) => x && x.contestantId === contestantId);
  if (!r || (r.status !== 'ok' && r.status !== 'refused')) return null;
  if (!Number.isFinite(r.costUsd)) return null;
  return {
    costUsd: r.costUsd,
    tokensIn: r.tokensIn,
    tokensOut: r.tokensOut,
    reasoningTokens: typeof r.reasoningTokens === 'number' ? r.reasoningTokens : null,
    latencyMs: r.latencyMs,
    retried: r.truncationRetried === true,
    refused: r.status === 'refused',
  };
}

function median(xs: readonly number[]): number | null {
  if (xs.length === 0) return null;
  const v = [...xs].sort((a, b) => a - b);
  const m = Math.floor(v.length / 2);
  return v.length % 2 ? v[m] : (v[m - 1] + v[m]) / 2;
}

function statsOf(samples: readonly CallSample[]): CallCostStats {
  const reasoning = samples.map((s) => s.reasoningTokens).filter((x): x is number => x != null);
  const total = samples.reduce((a, s) => a + s.costUsd, 0);
  const m = (f: (s: CallSample) => number): number | null => mean(samples.map(f));
  return {
    n: samples.length,
    meanCostUsd: m((s) => s.costUsd),
    meanTokensIn: m((s) => s.tokensIn),
    meanTokensOut: m((s) => s.tokensOut),
    meanReasoningTokens: mean(reasoning),
    meanLatencyMs: m((s) => s.latencyMs),
    totalCostUsd: round(total, 6),
    zeroCostCalls: samples.filter((s) => s.costUsd === 0).length,
    retriedCalls: samples.filter((s) => s.retried).length,
    refusedCalls: samples.filter((s) => s.refused).length,
  };
}

const stageKey = (s: StageRecord): string | null => s.spec?.question?.trim() || null;

/** Pares (original, campeão) por PERGUNTA entre duas runs (ou a mesma run). */
function pairedSamples(
  runA: RunRecord,
  idA: string,
  runB: RunRecord,
  idB: string,
): { a: CallSample[]; b: CallSample[] } {
  const a: CallSample[] = [];
  const b: CallSample[] = [];
  if (runA === runB) {
    for (const st of runA.stages ?? []) {
      const x = sampleOf(st, idA);
      const y = sampleOf(st, idB);
      if (x && y) {
        a.push(x);
        b.push(y);
      }
    }
    return { a, b };
  }
  const byKey = new Map<string, StageRecord>();
  for (const st of runB.stages ?? []) {
    if (!st) continue;
    const k = stageKey(st);
    if (k && !byKey.has(k)) byKey.set(k, st);
  }
  for (const st of runA.stages ?? []) {
    if (!st) continue;
    const k = stageKey(st);
    const other = k ? byKey.get(k) : undefined;
    if (!other) continue;
    const x = sampleOf(st, idA);
    const y = sampleOf(other, idB);
    if (x && y) {
      a.push(x);
      b.push(y);
    }
  }
  return { a, b };
}

function emptyStats(): CallCostStats {
  return statsOf([]);
}

// ---------------------------------------------------------------------------
// vereditos
// ---------------------------------------------------------------------------

function verdictCounts(scores: readonly PairScore[]): VerdictCounts {
  const c: VerdictCounts = { resolve: 0, parcial: 0, nao: 0, semVeredito: 0 };
  for (const s of scores) {
    if (s == null) c.semVeredito += 1;
    else if (s >= 1) c.resolve += 1;
    else if (s > 0) c.parcial += 1;
    else c.nao += 1;
  }
  return c;
}

function scorePp(scores: readonly PairScore[] | undefined): number | null {
  if (!scores) return null;
  const obs = scores.filter((s): s is number => typeof s === 'number');
  const m = mean(obs);
  return m == null ? null : round(m * 100, 2);
}

// ---------------------------------------------------------------------------
// diff de linhas (LCS em O(n·m) — prompts são pequenos; teto defensivo)
// ---------------------------------------------------------------------------

function lineDiffCounts(a: string, b: string): { added: number; removed: number } {
  const la = a.split('\n');
  const lb = b.split('\n');
  if (la.length * lb.length > 4_000_000) {
    // Prompt gigante: conta por conjunto (aproximação honesta, sem travar).
    const sa = new Set(la);
    const sb = new Set(lb);
    return { added: lb.filter((l) => !sa.has(l)).length, removed: la.filter((l) => !sb.has(l)).length };
  }
  const n = la.length;
  const m = lb.length;
  let prev = new Uint32Array(m + 1);
  let cur = new Uint32Array(m + 1);
  for (let i = 1; i <= n; i += 1) {
    for (let j = 1; j <= m; j += 1) {
      cur[j] = la[i - 1] === lb[j - 1] ? prev[j - 1] + 1 : Math.max(prev[j], cur[j - 1]);
    }
    [prev, cur] = [cur, prev];
    cur.fill(0);
  }
  const lcs = prev[m];
  return { added: m - lcs, removed: n - lcs };
}

// ---------------------------------------------------------------------------
// o relatório
// ---------------------------------------------------------------------------

const ROLE_LABEL_ORDER: string[] = ['competitor', 'judge', 'datagen', 'gabarito', 'rewriter', 'duel', 'agent'];

/**
 * Monta o relatório de ciclos de uma sessão de treino. `runs` pode trazer as
 * runs da sessão em qualquer ordem, inclusive as de re-avaliação (os ids
 * delas vivem em `gate.reeval.runId`); run ausente vira ciclo com custo da
 * sessão desconhecido e um aviso — nunca quebra.
 */
export function buildSessionReport(
  session: SessionRecord,
  runs: readonly RunRecord[],
  opts: SessionReportOptions = {},
): SessionReport {
  const cfg = session.config;
  const byId = new Map(runs.map((r) => [r.id, r]));
  const warnings: string[] = [];
  const callsPerMonth =
    opts.callsPerMonth && opts.callsPerMonth > 0 ? Math.round(opts.callsPerMonth) : DEFAULT_CALLS_PER_MONTH;

  const original = cfg.basePrompt ?? '';
  const lineage = [...(session.bestPromptByIteration ?? [])].sort((a, b) => a.iteration - b.iteration);
  const last = lineage[lineage.length - 1];
  const champion = last?.systemPrompt ?? original;
  const changed = champion.trim() !== original.trim();

  // Runs de treino (iterações) e holdout, pela ordem do record.
  const sessionRuns = session.runIds.map((id) => byId.get(id)).filter((r): r is RunRecord => Boolean(r));
  const missingRuns = session.runIds.filter((id) => !byId.has(id));
  if (missingRuns.length > 0) {
    warnings.push(
      `${missingRuns.length} run(s) da sessão não foram encontradas (${missingRuns.slice(0, 3).join(', ')}${
        missingRuns.length > 3 ? '…' : ''
      }) — ciclos e custos dessas runs ficam de fora.`,
    );
  }
  const holdoutRun = sessionRuns.find((r) => r.contestants.some((c) => c.id === 'holdout-control'));
  const iterationRuns = sessionRuns.filter((r) => r !== holdoutRun);
  // Runs da sessão para os blocos de auditoria (V3): as iterações + holdout +
  // as re-avaliações limpas (cujos ids vivem no gate/`reevalRunIds`).
  const auditIds = new Set<string>(session.runIds);
  for (const rid of session.reevalRunIds ?? []) auditIds.add(rid);
  for (const it of lineage) {
    const rid = it.gate?.reeval?.runId;
    if (rid) auditIds.add(rid);
  }
  const auditRuns = runs.filter((r) => auditIds.has(r.id));

  // ---- ciclos ------------------------------------------------------------
  let promotedAtIteration: number | null = null;
  let cumulative = 0;
  let promotions = 0;
  const cycles: CycleRow[] = lineage.map((it) => {
    const run = byId.get(it.runId);
    const gate = it.gate;
    const controlId = it.iteration === 0 ? 'original' : 'carry';
    const reevalRun = gate?.reeval?.runId ? byId.get(gate.reeval.runId) : undefined;
    const costUsd = round((run?.totalCostUsd ?? 0) + (reevalRun?.totalCostUsd ?? 0), 6);
    cumulative = round(cumulative + costUsd, 6);
    const promoted = gate ? gate.decision === 'promoted' : it.winnerContestantId !== controlId;
    if (promoted) {
      promotions += 1;
      promotedAtIteration = it.iteration;
    }
    const decision: CycleDecision = !gate
      ? promoted
        ? 'promoted'
        : 'baseline'
      : gate.decision === 'promoted'
        ? 'promoted'
        : gate.decision === 'inconclusive'
          ? 'inconclusive'
          : 'held';
    const winner = run?.contestants.find((c) => c.id === it.winnerContestantId);
    const scores = run
      ? stageScoresByContestant(
          run.stages,
          run.contestants.map((c) => c.id),
        )
      : undefined;
    const test = gate?.test;
    return {
      iteration: it.iteration,
      label: `Ciclo ${it.iteration + 1}`,
      runId: it.runId,
      runStatus: run?.status ?? 'ausente',
      controlId,
      championId: it.winnerContestantId,
      championLabel: winner?.label ?? it.winnerContestantId,
      ...(winner?.techniqueId ? { technique: winner.techniqueId } : {}),
      variants: run ? run.contestants.filter((c) => c.id !== controlId).length : 0,
      decision,
      ...(gate?.heldBy?.length ? { heldBy: [...gate.heldBy] } : {}),
      controlScorePp: gate?.pairing?.controlMeanPp ?? scorePp(scores?.[controlId]),
      bestScorePp: gate?.pairing?.championMeanPp ?? null,
      gainPp: gate ? round(gate.gainPp, 2) : null,
      gainCorrectedPp: gate?.gainCorrectedPp != null ? round(gate.gainCorrectedPp, 2) : null,
      pAdjusted: test?.pAdjusted ?? null,
      minGainPp: gate?.minGain ?? null,
      ...(gate?.minGainSource ? { minGainSource: gate.minGainSource } : {}),
      gateN: gate ? (gate.pairing?.nEfetivo ?? test?.nScenarios ?? null) : null,
      alpha: typeof test?.alpha === 'number' ? test.alpha : null,
      ...(gate?.reeval
        ? {
            reeval: {
              gainPp: round(gate.reeval.gainPp, 2),
              confirmed: gate.reeval.confirmed,
              size: gate.reeval.size,
              // A MESMA régua do `formatReevalHold` (src/stats.ts): sem run = não rodou.
              ran: Boolean(gate.reeval.runId),
              n: gate.reeval.pairing?.nEfetivo ?? gate.reeval.size,
              ...(gate.reeval.runStatus ? { runStatus: gate.reeval.runStatus } : {}),
            },
          }
        : {}),
      costUsd,
      cumulativeCostUsd: cumulative,
      championScorePp: scorePp(scores?.[it.winnerContestantId]),
      originalScorePp: scorePp(scores?.original),
    };
  });
  // Ciclo com run mas sem linhagem (sessão interrompida no meio do ciclo).
  for (const r of iterationRuns) {
    if (cycles.some((c) => c.runId === r.id)) continue;
    const iteration = r.iteration ?? cycles.length;
    cumulative = round(cumulative + (r.totalCostUsd ?? 0), 6);
    cycles.push({
      iteration,
      label: `Ciclo ${iteration + 1}`,
      runId: r.id,
      runStatus: r.status,
      controlId: iteration === 0 ? 'original' : 'carry',
      championId: '—',
      championLabel: '—',
      variants: r.contestants.length - 1,
      decision: 'stopped',
      controlScorePp: null,
      bestScorePp: null,
      gainPp: null,
      gainCorrectedPp: null,
      pAdjusted: null,
      minGainPp: null,
      gateN: null,
      alpha: null,
      costUsd: round(r.totalCostUsd ?? 0, 6),
      cumulativeCostUsd: cumulative,
      championScorePp: null,
      originalScorePp: null,
    });
  }
  cycles.sort((a, b) => a.iteration - b.iteration);

  // O campeão final veio de uma promoção? (a linhagem repete o campeão vigente)
  if (!changed) promotedAtIteration = null;
  const championLabel = (() => {
    // left#2: "nenhuma foi promovida" — NÃO "nenhuma superou": a melhor pode ter
    // passado da margem e só o teste de significância (n pequeno) segurado.
    if (!changed) return 'Original (nenhuma variante foi promovida)';
    if (promotedAtIteration == null) return last?.winnerContestantId ?? 'campeão';
    const c = cycles.find((x) => x.iteration === promotedAtIteration);
    return c?.championLabel ?? 'campeão';
  })();

  // ---- qualidade ----------------------------------------------------------
  const quality = qualityOf(session, holdoutRun, iterationRuns, lineage, changed);
  if (quality.source === 'training') {
    warnings.push(
      'Sem holdout válido: a comparação final usa os cenários de TREINO (os mesmos que escolheram o campeão) — o ganho tende a ser otimista.',
    );
  }
  if (session.holdoutSkipped) {
    // web-code#8: o MOTIVO gravado (piso de cenários ≠ orçamento ≠ cancelamento).
    const motivo = holdoutSkipReasonOf(session);
    warnings.push(
      `Holdout pulado (${motivo ? holdoutSkipReasonText(motivo) : 'motivo não registrado'}): o campeão NÃO foi validado contra sobreajuste.`,
    );
  }
  if (session.holdout?.regressed) {
    warnings.push('O campeão REGREDIU no holdout — não aplique sem revisar (o handoff bloqueia sem --override).');
  }
  if (session.judgeDrift) {
    warnings.push('Drift de juiz: as runs usaram contratos de juiz diferentes — parte do Δ entre ciclos pode ser do juiz, não do prompt.');
  }
  if (session.championDeclaration && !session.championDeclaration.declared) {
    warnings.push(session.championDeclaration.message);
  }

  // ---- custo por chamada --------------------------------------------------
  const optimizationUsd = round(session.totalCostUsd ?? 0, 6);
  const cost = costComparisonOf({
    holdoutRun,
    iterationRuns,
    lineage,
    changed,
    callsPerMonth,
    optimizationUsd,
    gainPp: quality.gainPp,
  });
  if (cost.original.zeroCostCalls + cost.champion.zeroCostCalls > 0) {
    warnings.push(
      `${cost.original.zeroCostCalls + cost.champion.zeroCostCalls} chamada(s) com custo 0 na comparação (preço desconhecido ou modelo gratuito) — o Δ de custo pode estar subestimado.`,
    );
  }
  if (cost.original.retriedCalls + cost.champion.retriedCalls > 0) {
    warnings.push(
      `${cost.original.retriedCalls + cost.champion.retriedCalls} chamada(s) da comparação truncaram e foram refeitas com teto ×2 — o custo medido delas soma as duas tentativas (em produção não há esse retry).`,
    );
  }
  if ((session.costLedger?.pendingUsd ?? 0) > 0) {
    warnings.push(
      `US$ ${(session.costLedger?.pendingUsd ?? 0).toFixed(4)} em chamadas pendentes (sem custo apurado): o gasto real da otimização pode chegar a total + pendente.`,
    );
  }
  // BYOK só com `is_byok: true` (`costLedger.byok`). O `upstreamCostUsd` LEGADO
  // de records antigos NÃO entra: somava também chamadas não-BYOK (já no total).
  const byok = session.costLedger?.byok;
  if (byok && byok.calls > 0) {
    warnings.push(
      `${byok.calls} chamada(s) BYOK: o total tem só a taxa do OpenRouter delas; o provedor cobrou US$ ${byok.upstreamUsd.toFixed(4)} direto na sua key${byok.upstreamUnknownCalls > 0 ? ` (+ ${byok.upstreamUnknownCalls} chamada(s) sem custo informado)` : ''}, fora do total e do orçamento — o custo por chamada da comparação também só vê a taxa nelas.`,
    );
  }
  if (runs.some((r) => r.contestants?.some((c) => c.runner === 'agent'))) {
    warnings.push(
      'Modo agente: o custo por "chamada" é o custo de uma execução inteira do agente (derivado), não de uma chamada de LLM — compare com cautela.',
    );
  }
  if (session.costAccuracy && session.costAccuracy.unknown > 0) {
    // `unknown` = sem `usage.cost`: ou a reserva inteira foi lançada como gasto
    // (timeout/abort sem id — limite SUPERIOR, já dentro do total) ou o modelo
    // não tinha preço. Nenhum dos dois é "custou zero".
    warnings.push(
      `${session.costAccuracy.unknown} chamada(s) sem custo medido pelo provedor (timeout/abort lançado pela reserva inteira — limite superior — ou modelo sem preço): o total é uma aproximação nessas chamadas.`,
    );
  }

  // ---- custo da otimização -----------------------------------------------
  const byRole: RoleCost[] = Object.entries(session.costByRole ?? {})
    .map(([role, e]) => ({
      role,
      usd: round(e?.usd ?? 0, 6),
      calls: e?.calls ?? 0,
      pct: optimizationUsd > 0 ? round(((e?.usd ?? 0) / optimizationUsd) * 100, 1) : 0,
    }))
    .filter((r) => r.usd > 0 || r.calls > 0)
    .sort((a, b) => {
      const d = b.usd - a.usd;
      return d !== 0 ? d : ROLE_LABEL_ORDER.indexOf(a.role) - ROLE_LABEL_ORDER.indexOf(b.role);
    });

  // ---- diff do prompt -----------------------------------------------------
  const ld = lineDiffCounts(original, champion);
  const charsDelta = champion.length - original.length;

  const started = Date.parse(session.startedAt);
  const finished = session.finishedAt ? Date.parse(session.finishedAt) : NaN;

  const verdict = verdictOf(quality, changed);
  // left#2: a MESMA régua de poder do formulário/pré-voo/trainer.
  const power = trainingPromotionPower({
    stages: plannedTrainingStages(cfg),
    holdoutRatio: cfg.holdoutRatio,
    techniques: cfg.techniqueIds?.length,
  });
  const noChange = changed ? null : noChangeOf(cycles, power, session.stoppedReason);

  // ---- V3: blocos novos (lidos do record/plano; ausentes quando não há dado) ----
  // O plano de rigor é o da sessão (o mesmo que foi para as runs); quando o
  // record não o traz, aceita-se o que as runs carregam (records intermediários).
  const plan = session.plan ?? auditRuns.find((r) => r.plan !== undefined)?.plan;
  const rigor = plan && plan.active ? rigorReportOf(plan, session, iterationRuns, lineage) : undefined;
  const holdoutBlock = holdoutReportOf(session);
  const outcome = outcomeReportOf(session, plan, holdoutBlock);
  const costForecast = costForecastOf(plan, byRole, optimizationUsd);
  const noise = noiseReportOf(plan, auditRuns);
  const judge = judgeReportOf(session, auditRuns, plan);
  const labels = auditLabelSuspects(auditRuns) ?? undefined;
  const ppi = ppiReportOf(auditRuns, holdoutRun);
  const search = searchReportOf(session, cycles, runs);
  // Ressalvas dos blocos novos: só entram quando o dado novo existe (record
  // antigo continua com a lista de ressalvas de antes).
  if (judge?.shadow?.truncated) {
    warnings.push('A sombra do juiz foi truncada por orçamento — o acordo cobre só as células executadas.');
  }
  if (judge?.shadow?.policy?.warning) warnings.push(judge.shadow.policy.warning);
  if (labels && labels.suspects.length > 0) {
    warnings.push(
      `${labels.suspects.length} rótulo(s) suspeito(s) em ${labels.scenarios} cenário(s) com expected (${labels.audited} auditado(s)) — a auditoria é só leitura: confira o rótulo no cenário; nada foi corrigido.`,
    );
  }
  const report: SessionReport = {
    format: SESSION_REPORT_FORMAT,
    generatedAt: opts.generatedAt ?? session.finishedAt ?? session.startedAt,
    session: {
      id: session.id,
      status: session.status,
      theme: cfg.theme,
      modelId: cfg.contestantModelId,
      startedAt: session.startedAt,
      ...(session.finishedAt ? { finishedAt: session.finishedAt } : {}),
      durationMs: Number.isFinite(started) && Number.isFinite(finished) ? finished - started : null,
      iterationsPlanned: cfg.iterations,
      cyclesRun: lineage.length,
      promotions,
      ...(session.convergedAtIteration != null ? { convergedAtIteration: session.convergedAtIteration } : {}),
      ...(session.convergenceReason ? { convergenceReason: session.convergenceReason } : {}),
      ...(session.stoppedReason ? { stoppedReason: session.stoppedReason } : {}),
      ...(session.stoppedAtPhase ? { stoppedAtPhase: session.stoppedAtPhase } : {}),
      ...(session.budgetUsd != null ? { budgetUsd: session.budgetUsd } : {}),
      judgeModelIds: [...(cfg.judgeModelIds ?? [])],
      datagenModelId: cfg.datagenModelId,
      ...(cfg.optimizerModelId ? { optimizerModelId: cfg.optimizerModelId } : {}),
    },
    prompts: {
      original,
      champion,
      changed,
      championLabel,
      promotedAtIteration,
      diff: {
        linesAdded: ld.added,
        linesRemoved: ld.removed,
        charsOriginal: original.length,
        charsChampion: champion.length,
        charsDelta,
        approxTokensDelta: Math.round(charsDelta / CHARS_PER_TOKEN),
      },
    },
    quality,
    cycles,
    cost,
    optimization: {
      totalUsd: optimizationUsd,
      pendingUsd: round(session.costLedger?.pendingUsd ?? 0, 6),
      sessionOverheadUsd:
        missingRuns.length > 0
          ? null
          : round(Math.max(0, optimizationUsd - runs.reduce((a, r) => a + (r.totalCostUsd ?? 0), 0)), 6),
      byRole,
      ...(session.budgetUsd != null ? { budgetUsd: session.budgetUsd } : {}),
      budgetUsedPct:
        session.budgetUsd && session.budgetUsd > 0 ? round((optimizationUsd / session.budgetUsd) * 100, 1) : null,
      ...(session.costAccuracy ? { accuracy: { ...session.costAccuracy } } : {}),
      perCycleMeanUsd: cycles.length > 0 ? round(cycles.reduce((a, c) => a + c.costUsd, 0) / cycles.length, 6) : null,
    },
    verdict,
    power,
    noChange,
    headline: '',
    warnings,
    ...(rigor ? { rigor } : {}),
    ...(outcome ? { outcome } : {}),
    ...(holdoutBlock ? { holdout: holdoutBlock } : {}),
    ...(costForecast ? { costForecast } : {}),
    ...(noise ? { noise } : {}),
    ...(judge ? { judge } : {}),
    ...(labels ? { labels } : {}),
    ...(ppi ? { ppi } : {}),
    ...(search ? { search } : {}),
  };
  report.headline = headlineOf(report);
  return report;
}

function qualityOf(
  session: SessionRecord,
  holdoutRun: RunRecord | undefined,
  iterationRuns: readonly RunRecord[],
  lineage: SessionRecord['bestPromptByIteration'],
  changed: boolean,
): QualitySummary {
  const sig: (StoredSignificance & { pOrigin?: string }) | null | undefined = session.significance as
    | (StoredSignificance & { pOrigin?: string })
    | null
    | undefined;
  const pOrigin: 'holdout' | 'selecao' | null =
    sig?.pOrigin === 'holdout' || sig?.pOrigin === 'selecao'
      ? sig.pOrigin
      : session.pairing?.source === 'holdout'
        ? 'holdout'
        : session.pairing?.source === 'training'
          ? 'selecao'
          : null;
  // web-live#17: o relatório mostra o p BILATERAL (reportPValue), rotulado —
  // antes exibia o unilateral do gate sem rótulo e a mesma sessão aparecia com
  // p=0,002 na TrainingView e 0,001 aqui.
  const rep = sig ? reportPValue(sig) : null;
  const base = {
    ci95Pp: sig?.ci95Pp ?? null,
    pValue: rep?.p ?? null,
    pKind: rep?.kind ?? null,
    pValueGate: typeof sig?.pValue === 'number' ? sig.pValue : null,
    pOrigin: sig ? pOrigin : null,
  };

  if (holdoutRun && session.holdout) {
    const { controlScores, championScores } = pairedScores(holdoutRun, 'holdout-control', 'holdout-champion');
    const cov = pairCoverage(controlScores, championScores);
    const o = session.holdout.controlScore;
    const c = session.holdout.championScore;
    return {
      source: 'holdout',
      basis: `Holdout: ${session.holdout.n} cenário(s) reservados, nunca vistos pela seleção — original × campeão na MESMA run.`,
      originalScorePp: round(o, 2),
      championScorePp: round(c, 2),
      gainPp: round(session.holdout.gain, 2),
      relativeGainPct: pct(session.holdout.gain, o),
      n: session.holdout.n,
      nEfetivo: session.holdout.nEfetivo ?? cov.nEfetivo,
      ...base,
      significant: sig ? isSignificant(sig) : null,
      regressed: session.holdout.regressed,
      verdicts: { original: verdictCounts(controlScores), champion: verdictCounts(championScores) },
    };
  }

  // Sem holdout: o pareamento final da sessão (quando houve) ou nada.
  const pairing = session.pairing;
  if (pairing && pairing.source === 'training') {
    const run = [...iterationRuns].reverse().find(
      (r) => r.contestants.some((c) => c.id === pairing.controlId) && r.contestants.some((c) => c.id === pairing.championId),
    );
    const scores = run ? pairedScores(run, pairing.controlId, pairing.championId) : null;
    return {
      source: 'training',
      basis: `Run de treino (${pairing.controlId === 'original' ? 'original' : 'régua do ciclo'} × campeão nos cenários de treino) — sem confirmação independente.`,
      originalScorePp: pairing.controlMeanPp ?? null,
      championScorePp: pairing.championMeanPp ?? null,
      gainPp: pairing.meanDiffPp ?? null,
      relativeGainPct: pct(pairing.meanDiffPp ?? null, pairing.controlMeanPp ?? null),
      n: pairing.n,
      nEfetivo: pairing.nEfetivo,
      ...base,
      significant: sig ? isSignificant(sig) : null,
      regressed: (pairing.meanDiffPp ?? 0) < 0,
      verdicts: scores
        ? { original: verdictCounts(scores.controlScores), champion: verdictCounts(scores.championScores) }
        : null,
    };
  }

  // Nada para parear: o original segurou (campeão == original) ou a sessão parou cedo.
  const first = iterationRuns.find((r) => (r.iteration ?? 0) === 0) ?? iterationRuns[0];
  const originalScores = first ? stageScoresByContestant(first.stages, ['original']).original : undefined;
  const o = scorePp(originalScores);
  return {
    source: 'none',
    basis: changed
      ? 'Sem comparação pareada disponível (sessão interrompida antes do fim).'
      : 'Nenhuma variante foi promovida: o campeão É o original (sem mudança para medir).',
    originalScorePp: o,
    championScorePp: changed ? scorePp(championScoresOf(iterationRuns, lineage)) : o,
    gainPp: changed ? null : 0,
    relativeGainPct: changed ? null : 0,
    n: originalScores?.length ?? 0,
    nEfetivo: originalScores?.filter((s) => typeof s === 'number').length ?? 0,
    ci95Pp: null,
    pValue: null,
    pKind: null,
    pValueGate: null,
    pOrigin: null,
    significant: null,
    regressed: false,
    verdicts: null,
  };
}

function championScoresOf(
  iterationRuns: readonly RunRecord[],
  lineage: SessionRecord['bestPromptByIteration'],
): PairScore[] | undefined {
  const last = lineage[lineage.length - 1];
  if (!last) return undefined;
  const run = iterationRuns.find((r) => r.id === last.runId);
  return run ? stageScoresByContestant(run.stages, [last.winnerContestantId])[last.winnerContestantId] : undefined;
}

function pairedScores(
  run: RunRecord,
  controlId: string,
  championId: string,
): { controlScores: PairScore[]; championScores: PairScore[] } {
  const m = stageScoresByContestant(run.stages, [controlId, championId]);
  return { controlScores: m[controlId], championScores: m[championId] };
}

/** Espelha o gate de promoção: p UNILATERAL ≤ 0,05 (não o bilateral exibido). */
function isSignificant(sig: StoredSignificance): boolean {
  if (typeof sig.pValue !== 'number') return false;
  const lo = Array.isArray(sig.ci95Pp) ? sig.ci95Pp[0] : null;
  return sig.pValue <= 0.05 && sig.meanDiffPp > 0 && (lo == null || lo > 0);
}

// ---------------------------------------------------------------------------
// V3 — leitura dos blocos novos (o dado vem das tasks donas; nada é
// recalculado no renderizador)
// ---------------------------------------------------------------------------

/** E1/E2 — plano de rigor × execução: paradas usadas e cenários poupados saem dos looks/skips. */
function rigorReportOf(
  plan: RigorPlan,
  session: SessionRecord,
  iterationRuns: readonly RunRecord[],
  lineage: SessionRecord['bestPromptByIteration'],
): RigorReport {
  const looksPerIter = lineage.map((it) => it.looks?.length ?? 0);
  const looksTotal = looksPerIter.reduce((a, b) => a + b, 0);
  const pendingLooks = session.pendingLooks?.looks?.length ?? 0;
  const iterationsWithLooks = looksPerIter.filter((n) => n > 0).length + (pendingLooks > 0 ? 1 : 0);
  const gateIterations = lineage.filter(
    (it) =>
      it.gate !== undefined &&
      (it.gate.decision === 'promoted' || it.gate.decision === 'held' || it.gate.decision === 'inconclusive'),
  ).length;
  const stopsEnabled = plan.stops.enabled;
  const countPerIteration = Math.max(1, plan.stops.count);
  // `looks: 'off'`/ausente (fixed-n) = 1 parada por ciclo que chegou ao gate;
  // com paradas pré-registradas, valem as paradas EXECUTADAS (looks gravados).
  const iterations = stopsEnabled
    ? Math.max(iterationsWithLooks, gateIterations, pendingLooks > 0 ? 1 : 0)
    : Math.max(gateIterations, 1);
  const used = stopsEnabled ? looksTotal + pendingLooks : gateIterations;
  const planned = countPerIteration * Math.max(1, iterations);

  // Cenários AVALIADOS: seleção revelada até a última parada de um ciclo (ou a
  // run do 1º ciclo quando não há look gravado) + holdout consultado (`holdout.n`).
  // Poupados = planejados − avaliados.
  const revealCounts: number[] = [];
  for (const it of lineage) {
    const last = it.looks?.[it.looks.length - 1];
    if (last) revealCounts.push(typeof last.nRevealed === 'number' ? last.nRevealed : last.nSelection);
  }
  if (session.pendingLooks?.looks?.length) {
    const last = session.pendingLooks.looks[session.pendingLooks.looks.length - 1]!;
    revealCounts.push(typeof last.nRevealed === 'number' ? last.nRevealed : last.nSelection);
  }
  const selectionRun = iterationRuns.find((r) => (r.iteration ?? 0) === 0) ?? iterationRuns[0];
  const selectionEvaluated = Math.min(
    plan.scenarios.selection,
    revealCounts.length > 0
      ? Math.max(0, ...revealCounts)
      : selectionRun
        ? selectionRun.stages.filter((s) => !s.skipped).length
        : 0,
  );
  const holdoutEvaluated = Math.min(plan.scenarios.holdout, session.holdout ? session.holdout.n : 0);
  const evaluatedTotal = Math.min(plan.scenarios.total, selectionEvaluated + holdoutEvaluated);

  const prob = plan.probability;
  return {
    profile: plan.profile,
    label: plan.label,
    targetDeltaPp: plan.targetDeltaPp,
    pValidated: prob?.pValidated ?? null,
    targetPower: prob?.targetPower ?? null,
    trials: prob?.trials ?? null,
    certifiableDeltaPp: plan.certifiableDeltaPp,
    certifiablePower: plan.certifiablePower,
    shortfall: plan.shortfall?.message ?? null,
    variantsPerIteration: plan.variantsPerIteration,
    stops: {
      enabled: stopsEnabled,
      scheme: plan.stops.scheme,
      alpha: plan.stops.alpha,
      countPerIteration,
      planned,
      used,
      iterations: Math.max(1, iterations),
    },
    scenarios: {
      planned: {
        total: plan.scenarios.total,
        selection: plan.scenarios.selection,
        holdout: plan.scenarios.holdout,
      },
      evaluated: {
        total: evaluatedTotal,
        selection: selectionEvaluated,
        holdout: holdoutEvaluated,
      },
      saved: Math.max(0, plan.scenarios.total - evaluatedTotal),
    },
  };
}

/** D4 — bloco do holdout só quando o record traz os campos do livro-razão (`looks`/`pRequired`/…). */
function holdoutReportOf(session: SessionRecord): HoldoutReport | undefined {
  const h = session.holdout;
  if (!h) return undefined;
  const hasD4 =
    h.looks !== undefined ||
    h.reused !== undefined ||
    h.pRequired !== undefined ||
    h.maxLooks !== undefined ||
    h.strict !== undefined ||
    h.pinned !== undefined ||
    h.by !== undefined;
  if (!hasD4) return undefined;
  return {
    n: h.n,
    ...(h.looks !== undefined ? { looks: h.looks } : {}),
    ...(h.reused !== undefined ? { reused: h.reused } : {}),
    ...(h.pRequired !== undefined ? { pRequired: h.pRequired } : {}),
    ...(h.maxLooks !== undefined ? { maxLooks: h.maxLooks } : {}),
    ...(h.strict !== undefined ? { strict: h.strict } : {}),
    ...(h.pinned !== undefined ? { pinned: h.pinned } : {}),
    ...(h.by !== undefined ? { by: h.by } : {}),
  };
}

/**
 * Resultado da sessão (V3): a frase canônica é a das fontes únicas
 * `sessionOutcomeText` (E1: "sem ganho detectável…"/"sem poder para concluir")
 * ou `sessionConfirmationText` (validado / validado em holdout reusado /
 * não confirmado). Sem plano, sem desfecho e sem os campos D4 do holdout, o
 * bloco NÃO existe (sessão antiga fica idêntica à de antes).
 */
function outcomeReportOf(
  session: SessionRecord,
  plan: RigorPlan | undefined,
  holdout: HoldoutReport | undefined,
): OutcomeReport | undefined {
  if (!plan && !holdout && session.outcome === undefined) return undefined;
  const outcomeText = sessionOutcomeText(session);
  let kind: ReportOutcomeKind;
  let text: string;
  if (outcomeText) {
    text = outcomeText;
    kind = sessionOutcomeOf(session) === 'insufficient-power' ? 'sem-poder' : 'sem-ganho-detectavel';
  } else {
    text = sessionConfirmationText(session);
    if (text.startsWith('validado em holdout reusado')) kind = 'validado-reusado';
    else if (text.startsWith('validado em holdout intocado')) kind = 'validado';
    else kind = 'nao-validado';
  }
  const targetDeltaPp = plan?.targetDeltaPp ?? null;
  const targetPower = plan?.probability?.targetPower ?? null;
  return {
    kind,
    text,
    ...(targetDeltaPp !== null ? { targetDeltaPp } : {}),
    ...(targetPower !== null ? { targetPower } : {}),
  };
}

/** E1+F6 — faixa de custo do plano × valor cobrado (e a quebra cobrada por papel). */
function costForecastOf(
  plan: RigorPlan | undefined,
  byRole: readonly RoleCost[],
  chargedUsd: number,
): CostForecastReport | undefined {
  const c = plan?.cost;
  if (!c) return undefined;
  const eps = 1e-9;
  const relation: CostForecastReport['relation'] =
    chargedUsd > c.maxUsd + eps ? 'above' : chargedUsd < c.minUsd - eps ? 'below' : 'within';
  return {
    minUsd: c.minUsd,
    maxUsd: c.maxUsd,
    chargedUsd: round(chargedUsd, 6),
    relation,
    ...(c.dailyCapUsd !== undefined ? { dailyCapUsd: c.dailyCapUsd } : {}),
    ...(c.exceedsDailyCap ? { exceedsDailyCap: true } : {}),
    ...(c.warning ? { warning: c.warning } : {}),
    ...(c.unpricedModelIds?.length ? { unpricedModelIds: [...c.unpricedModelIds] } : {}),
    ...(c.unknownPriceModelIds?.length ? { unknownPriceModelIds: [...c.unknownPriceModelIds] } : {}),
    byRole: byRole.map((r) => ({ ...r })),
  };
}

/** E1/F3/E4 — ruído: `plan.noise` (E1) ou o `repeatsPlan.variance` (E4) das runs. */
function noiseReportOf(plan: RigorPlan | undefined, runs: readonly RunRecord[]): NoiseReport | undefined {
  const rpRun = [...runs].reverse().find((r) => r.repeatsPlan && r.repeatsPlan.source !== 'default');
  const rp = rpRun?.repeatsPlan;
  const n = plan?.noise;
  if (!n && !rp) return undefined;
  const repeats: NoiseRepeatsReport | undefined = rp
    ? {
        m: rp.m,
        source: rp.source,
        stdReduction: rp.variance.stdReduction,
        withinShare: rp.variance.withinShare,
        pairs: rp.pairs,
        observations: rp.observations,
      }
    : undefined;
  if (n) {
    return {
      sigmaD: round(n.sigmaD, 4),
      retestFlip: round(n.retestFlip, 4),
      baseAccuracy: round(n.baseAccuracy, 4),
      origin: n.origin,
      source: n.source,
      ...(n.date ? { date: n.date } : {}),
      ...(n.pairs !== undefined ? { pairs: n.pairs } : {}),
      ...(n.key ? { key: n.key } : {}),
      ...(repeats ? { repeats } : {}),
    };
  }
  const v = rp!.variance;
  return {
    sigmaD: round(v.sigmaD, 4),
    retestFlip: round(v.retestFlip, 4),
    baseAccuracy: round(v.baseAccuracy, 4),
    origin: v.origin,
    source: v.source,
    ...(repeats ? { repeats } : {}),
  };
}

/**
 * Combina auditorias de sombra de VÁRIAS runs quando as células de etapa não
 * estão disponíveis (record com agregado mas sem `stage.judgeAudit.cells`).
 * Com as células presentes, `shadowReportOf` usa `aggregateShadowAudit` (a
 * fonte única que também calcula o AC2).
 */
function combineShadowFallback(audited: readonly (RunRecord & { judgeAudit: JudgeAuditAggregate })[]): JudgeAuditAggregate {
  const sum = (f: (a: JudgeAuditAggregate) => number): number => audited.reduce((s, r) => s + f(r.judgeAudit), 0);
  const last = audited[audited.length - 1]!.judgeAudit;
  const n = sum((a) => a.n);
  const correct = sum((a) => a.correct);
  const confusion = emptyConfusion();
  for (const r of audited) {
    const a = r.judgeAudit;
    for (const expected of ['resolve', 'parcial', 'nao'] as const) {
      for (const got of ['resolve', 'parcial', 'nao', 'failed'] as const) {
        confusion[expected][got] += a.confusion?.[expected]?.[got] ?? 0;
      }
    }
  }
  const precisionByBand = {} as Record<ShadowBand, JudgeAuditBandPrecision>;
  for (const band of SHADOW_BANDS) {
    const cells = audited.map((r) => r.judgeAudit.precisionByBand?.[band]).filter((x): x is JudgeAuditBandPrecision => Boolean(x));
    const bn = cells.reduce((s, x) => s + x.n, 0);
    const bc = cells.reduce((s, x) => s + x.correct, 0);
    precisionByBand[band] = { n: bn, correct: bc, precision: bn > 0 ? round(bc / bn, 4) : null };
  }
  const byMode: Record<JudgeShadowAuditMode, JudgeAuditModeSummary> = {
    'judge-only': { n: 0, correct: 0, errors: 0, agreement: null },
    pipeline: { n: 0, correct: 0, errors: 0, agreement: null },
  };
  for (const r of audited) {
    for (const mode of ['judge-only', 'pipeline'] as const) {
      const m = r.judgeAudit.byMode?.[mode];
      if (!m) continue;
      byMode[mode].n += m.n;
      byMode[mode].correct += m.correct;
      byMode[mode].errors += m.errors;
    }
  }
  for (const mode of ['judge-only', 'pipeline'] as const) {
    byMode[mode].agreement = byMode[mode].n > 0 ? round(byMode[mode].correct / byMode[mode].n, 4) : null;
  }
  let byMember: Record<string, JudgeAuditMemberSummary> | undefined;
  for (const r of audited) {
    if (!r.judgeAudit.byMember) continue;
    byMember ??= {};
    for (const [id, m] of Object.entries(r.judgeAudit.byMember)) {
      const cur = byMember[id] ?? { n: 0, voted: 0, correct: 0, agreement: null, wilson: null };
      cur.n += m.n;
      cur.voted += m.voted;
      cur.correct += m.correct;
      byMember[id] = cur;
    }
  }
  if (byMember) {
    for (const m of Object.values(byMember)) {
      m.agreement = m.n > 0 ? round(m.correct / m.n, 4) : null;
      m.wilson = wilsonInterval(m.correct, m.n);
    }
  }
  const trunc = audited.find((r) => r.judgeAudit.truncatedAtStage !== undefined);
  return {
    mode: last.mode,
    rate: last.rate,
    eligibleCells: sum((a) => a.eligibleCells),
    eligibleStages: sum((a) => a.eligibleStages),
    n,
    scored: sum((a) => a.scored),
    correct,
    agreement: n > 0 ? round(correct / n, 4) : null,
    wilson: wilsonInterval(correct, n),
    confusion,
    precisionByBand,
    escalated: sum((a) => a.escalated),
    escalationRate: n > 0 ? round(sum((a) => a.escalated) / n, 4) : null,
    ac2: audited.length === 1 ? last.ac2 : null,
    ac2N: audited.length === 1 ? last.ac2N : 0,
    errors: { judge: sum((a) => a.errors.judge), pipeline: sum((a) => a.errors.pipeline) },
    byMode,
    ...(byMember ? { byMember } : {}),
    gabaritoMismatchStages: sum((a) => a.gabaritoMismatchStages),
    costUsd: round(sum((a) => a.costUsd), 6),
    costByRole: {
      judge: round(sum((a) => a.costByRole.judge), 6),
      gabarito: round(sum((a) => a.costByRole.gabarito), 6),
    },
    calls: {
      judge: sum((a) => a.calls.judge),
      gabarito: sum((a) => a.calls.gabarito),
      total: sum((a) => a.calls.total),
    },
    stagesAudited: sum((a) => a.stagesAudited),
    truncated: audited.some((r) => r.judgeAudit.truncated),
    ...(trunc?.judgeAudit.truncatedAtStage !== undefined
      ? { truncatedAtStage: trunc.judgeAudit.truncatedAtStage }
      : {}),
  };
}

/** J8 — sombra agregada das runs da sessão (com as células: aggregateShadowAudit). */
function shadowReportOf(runs: readonly RunRecord[]): ShadowReport | null {
  const audited = runs.filter((r): r is RunRecord & { judgeAudit: JudgeAuditAggregate } => r.judgeAudit !== undefined);
  if (audited.length === 0) return null;
  const cells: JudgeAuditCell[] = [];
  for (const r of audited) {
    for (const st of r.stages ?? []) {
      for (const c of st.judgeAudit?.cells ?? []) cells.push(c);
    }
  }
  const nFromRuns = audited.reduce((s, r) => s + r.judgeAudit.n, 0);
  const last = audited[audited.length - 1]!.judgeAudit;
  let agg: JudgeAuditAggregate;
  if (cells.length === nFromRuns) {
    const sum = (f: (a: JudgeAuditAggregate) => number): number => audited.reduce((s, r) => s + f(r.judgeAudit), 0);
    const trunc = audited.find((r) => r.judgeAudit.truncatedAtStage !== undefined);
    agg = aggregateShadowAudit({
      mode: last.mode,
      rate: last.rate,
      cells,
      eligibleCells: sum((a) => a.eligibleCells),
      eligibleStages: sum((a) => a.eligibleStages),
      stagesAudited: sum((a) => a.stagesAudited),
      costUsd: round(sum((a) => a.costUsd), 6),
      costByRole: {
        judge: round(sum((a) => a.costByRole.judge), 6),
        gabarito: round(sum((a) => a.costByRole.gabarito), 6),
      },
      calls: { judge: sum((a) => a.calls.judge), gabarito: sum((a) => a.calls.gabarito) },
      truncated: audited.some((r) => r.judgeAudit.truncated),
      ...(trunc?.judgeAudit.truncatedAtStage !== undefined
        ? { truncatedAtStage: trunc.judgeAudit.truncatedAtStage }
        : {}),
    });
  } else {
    agg = combineShadowFallback(audited);
  }
  const policy = [...audited].reverse().find((r) => r.judgeAudit.policy)?.judgeAudit.policy;
  return { ...agg, runs: audited.length, ...(policy ? { policy: { ...policy } } : {}) };
}

/**
 * J3/J6/J7/J8 — bloco do juiz. Só aparece quando há dado NOVO de juiz (spec,
 * política, júri, sombra ou plano de rigor): um record antigo com o contrato/
 * verbosidade de sempre NÃO ganha o bloco.
 */
function judgeReportOf(
  session: SessionRecord,
  runs: readonly RunRecord[],
  plan: RigorPlan | undefined,
): JudgeReport | undefined {
  const cfg = session.config;
  const runWithDj = runs.find((r) => r.config?.decisionJudge !== undefined || r.config?.judgeEngine !== undefined);
  const dj = cfg.decisionJudge ?? runWithDj?.config?.decisionJudge;
  const engineRaw = cfg.judgeEngine ?? runWithDj?.config?.judgeEngine;
  const engine: 'decision' | 'llm' = engineRaw === 'llm' ? 'llm' : 'decision';
  const shadow = shadowReportOf(runs);
  const spec = runs.map((r) => r.judgeDiagnostics?.spec).find((x): x is NonNullable<typeof x> => x !== undefined);
  const policy = [...runs]
    .reverse()
    .map((r) => r.judgeDiagnostics?.policy)
    .find((x): x is NonNullable<typeof x> => x !== undefined);
  const panel = dj?.panel?.length ? [...dj.panel] : null;
  const shadowActive = dj?.shadow === 'judge-only' || dj?.shadow === 'pipeline';
  const newJudgeData =
    shadow !== null ||
    spec !== undefined ||
    policy !== undefined ||
    panel !== null ||
    dj?.spec !== undefined ||
    dj?.policy !== undefined ||
    shadowActive ||
    plan !== undefined ||
    runs.some((r) => {
      const c = r.config?.decisionJudge;
      return (
        (c?.panel?.length ?? 0) > 0 ||
        c?.shadow === 'judge-only' ||
        c?.shadow === 'pipeline' ||
        c?.spec !== undefined ||
        c?.policy !== undefined
      );
    });
  if (!newJudgeData) return undefined;

  const contractRaw = [...runs]
    .reverse()
    .map((r) => r.judgeDiagnostics?.contract)
    .find((x): x is NonNullable<typeof x> => x !== undefined);
  const definition: JudgeReport['definition'] = spec
    ? { id: spec.id, hash: spec.hash, embedded: spec.embedded }
    : engine === 'decision'
      ? { id: BUILTIN_SPEC_ID, hash: hashJudgeSpec(BUILTIN_JUDGE_SPEC), embedded: true }
      : null;
  const jury: JudgeReport['jury'] = panel
    ? {
        models: panel,
        aggregation: dj?.aggregation === 'majority' ? 'majority' : 'unanimous',
        main: panel[0]!,
      }
    : null;
  const decisionModel = engine === 'decision' ? (panel?.[0] ?? dj?.decisionModelId ?? DECISION_MODEL_DEFAULT) : null;
  let bands: JudgeBandsReport | null = null;
  if (engine === 'decision') {
    if (policy) {
      bands = {
        auto: policy.auto,
        hitl: policy.hitl,
        autoDisabled: policy.autoDisabled,
        source: 'policy',
      };
    } else if (dj && (dj.autoBand !== undefined || dj.hitlBand !== undefined)) {
      bands = {
        auto: dj.autoBand ?? JUDGE_POLICY_DEFAULT_BANDS.auto,
        hitl: dj.hitlBand ?? JUDGE_POLICY_DEFAULT_BANDS.hitl,
        autoDisabled: false,
        source: 'config',
      };
    } else {
      bands = {
        auto: JUDGE_POLICY_DEFAULT_BANDS.auto,
        hitl: JUDGE_POLICY_DEFAULT_BANDS.hitl,
        autoDisabled: false,
        source: 'default',
      };
    }
  }
  const llmJudges = [...(cfg.judgeModelIds ?? runWithDj?.config?.judgeModelIds ?? [])];
  const judgeEntry = session.costByRole?.judge;
  const judgeRole =
    judgeEntry && Number.isFinite(judgeEntry.usd) && Number.isFinite(judgeEntry.calls)
      ? { usd: round(judgeEntry.usd, 6), calls: judgeEntry.calls }
      : undefined;
  return {
    engine,
    definition,
    contract: contractRaw ? { hash: contractRaw.hash, modelIds: [...contractRaw.modelIds] } : null,
    llmJudges,
    decisionModel,
    jury,
    bands,
    policy: policy ? { ...policy } : null,
    shadow,
    escalationRate: shadow?.escalationRate ?? null,
    ...(judgeRole ? { judgeRole } : {}),
  };
}

/** E5 — primeiro bloco `ppi` disponível (holdout primeiro, depois das demais runs). */
function ppiReportOf(runs: readonly RunRecord[], holdoutRun: RunRecord | undefined): ReportPpi | undefined {
  const withPpi = holdoutRun?.ppi ? holdoutRun : [...runs].reverse().find((r) => r.ppi !== undefined);
  if (!withPpi?.ppi) return undefined;
  const labels: Record<string, string> = {};
  for (const c of withPpi.contestants ?? []) {
    if (typeof c.id === 'string' && typeof c.label === 'string' && c.label) labels[c.id] = c.label;
  }
  return {
    runId: withPpi.id,
    ...withPpi.ppi,
    ...(Object.keys(labels).length > 0 ? { labels } : {}),
  };
}

/**
 * P1/P2/E3 — busca: origem de cada candidato e `behaviorDelta` contra a régua
 * da iteração. O `behaviorDelta` vem de `candidateMeta.behaviorDelta` quando a
 * run o gravou; senão usa a costura pura `behaviorDeltaByContestant` (a mesma
 * do banco P2) — nunca no renderizador.
 */
function searchReportOf(
  session: SessionRecord,
  cycles: readonly CycleRow[],
  runs: readonly RunRecord[],
): SearchReport | undefined {
  const cfg = session.config;
  const newSearch =
    cfg.candidates !== undefined ||
    session.techniqueAllocation !== undefined ||
    runs.some((r) =>
      (r.contestants ?? []).some((c) => c.candidateSource !== undefined || c.candidateMeta !== undefined),
    );
  if (!newSearch) return undefined;
  const iterations: SearchIterationReport[] = [];
  for (const cy of cycles) {
    const run = runs.find((r) => r.id === cy.runId);
    if (!run || !run.contestants?.length) continue;
    const baseId = baseContestantIdOf(run) ?? null;
    const deltas = baseId ? behaviorDeltaByContestant(run, baseId) : {};
    const candidates: SearchCandidateReport[] = run.contestants.map((c) => {
      const isControl = c.isOriginal === true || c.id === 'original' || c.id === 'carry';
      const origin = c.candidateSource ?? (c.techniqueId ? 'techniques' : isControl ? 'control' : 'unknown');
      const meta = c.candidateMeta ?? {};
      const fromMeta =
        typeof meta.behaviorDelta === 'number' && Number.isFinite(meta.behaviorDelta) ? meta.behaviorDelta : undefined;
      const strategyRaw = meta.strategy ?? meta.origin;
      const strategy = typeof strategyRaw === 'string' && strategyRaw ? strategyRaw : undefined;
      const computed = deltas[c.id];
      const behaviorDelta = fromMeta ?? (typeof computed === 'number' ? computed : null);
      const winner = cy.championId === c.id;
      return {
        id: c.id,
        label: c.label ?? c.id,
        role: isControl ? ('control' as const) : ('candidate' as const),
        origin,
        ...(c.techniqueId ? { techniqueId: c.techniqueId } : {}),
        ...(strategy ? { strategy } : {}),
        behaviorDelta,
        winner,
        promoted: winner && cy.decision === 'promoted',
      };
    });
    iterations.push({ iteration: cy.iteration, runId: run.id, baseId, candidates });
  }
  return iterations.length > 0 ? { iterations } : undefined;
}

function costComparisonOf(args: {
  holdoutRun: RunRecord | undefined;
  iterationRuns: readonly RunRecord[];
  lineage: SessionRecord['bestPromptByIteration'];
  changed: boolean;
  callsPerMonth: number;
  optimizationUsd: number;
  gainPp: number | null;
}): CostComparison {
  const { holdoutRun, iterationRuns, lineage, changed, callsPerMonth, optimizationUsd, gainPp } = args;
  let source: ComparisonSource = 'none';
  let basis = 'Sem pares original × campeão com resposta válida nos dois lados.';
  let pair: { a: CallSample[]; b: CallSample[] } = { a: [], b: [] };

  if (holdoutRun) {
    pair = pairedSamples(holdoutRun, 'holdout-control', holdoutRun, 'holdout-champion');
    if (pair.a.length > 0) {
      source = 'holdout';
      basis = 'Run de holdout: original e campeão responderam às MESMAS perguntas, na mesma run.';
    }
  }
  if (source === 'none') {
    // Original: onde ele rodou com esse id (ciclo 1). Campeão: a run em que a
    // variante vencedora rodou com o id dela (a promoção), senão como 'carry'.
    const origRun = iterationRuns.find((r) => r.contestants.some((c) => c.id === 'original'));
    const lastPromoted = [...lineage].reverse().find((it) => it.gate?.decision === 'promoted') ??
      [...lineage].reverse().find((it) => it.winnerContestantId !== (it.iteration === 0 ? 'original' : 'carry'));
    const champRun = lastPromoted ? iterationRuns.find((r) => r.id === lastPromoted.runId) : undefined;
    if (!changed && origRun) {
      pair = pairedSamples(origRun, 'original', origRun, 'original');
      if (pair.a.length > 0) {
        source = 'training';
        basis = 'O campeão é o próprio original: custo por chamada idêntico por construção.';
      }
    } else if (origRun && champRun && lastPromoted) {
      pair = pairedSamples(origRun, 'original', champRun, lastPromoted.winnerContestantId);
      if (pair.a.length > 0) {
        source = 'training';
        basis =
          origRun === champRun
            ? 'Run de treino do ciclo em que o campeão venceu: mesmas perguntas, mesma run.'
            : 'Runs de treino: original (ciclo 1) × campeão (ciclo da promoção), pareados pela MESMA pergunta.';
      }
    }
  }

  const o = statsOf(pair.a);
  const c = statsOf(pair.b);
  const dCost = sub(c.meanCostUsd, o.meanCostUsd);
  const latDelta = median(pair.a.map((x, i) => pair.b[i].latencyMs - x.latencyMs));
  const per1k =
    o.meanCostUsd != null && c.meanCostUsd != null
      ? {
          originalUsd: round(o.meanCostUsd * 1000, 4),
          championUsd: round(c.meanCostUsd * 1000, 4),
          deltaUsd: round((c.meanCostUsd - o.meanCostUsd) * 1000, 4),
        }
      : null;
  const projection =
    o.meanCostUsd != null && c.meanCostUsd != null
      ? {
          callsPerMonth,
          originalUsd: round(o.meanCostUsd * callsPerMonth, 2),
          championUsd: round(c.meanCostUsd * callsPerMonth, 2),
          deltaUsd: round((c.meanCostUsd - o.meanCostUsd) * callsPerMonth, 2),
        }
      : null;
  // Tolerância no teto: 0,32 / 0,0002 dá 1600,0000000002 em ponto flutuante —
  // sem o epsilon o relatório diria 1601 chamadas.
  const paybackCalls =
    dCost != null && dCost < 0 && optimizationUsd > 0 ? Math.ceil(optimizationUsd / -dCost - 1e-9) : null;
  const extraUsdPer1kPerPp =
    dCost != null && dCost > 0 && gainPp != null && gainPp > 0 ? round((dCost * 1000) / gainPp, 4) : null;

  return {
    source,
    basis,
    pairs: pair.a.length,
    original: pair.a.length ? o : emptyStats(),
    champion: pair.b.length ? c : emptyStats(),
    deltaCostPerCallUsd: dCost == null ? null : round(dCost, 8),
    deltaCostPct: pct(dCost, o.meanCostUsd),
    deltaTokensIn: sub(c.meanTokensIn, o.meanTokensIn) == null ? null : round(sub(c.meanTokensIn, o.meanTokensIn)!, 1),
    deltaTokensOut: sub(c.meanTokensOut, o.meanTokensOut) == null ? null : round(sub(c.meanTokensOut, o.meanTokensOut)!, 1),
    deltaReasoningTokens:
      sub(c.meanReasoningTokens, o.meanReasoningTokens) == null
        ? null
        : round(sub(c.meanReasoningTokens, o.meanReasoningTokens)!, 1),
    deltaLatencyMs: latDelta == null ? null : Math.round(latDelta),
    deltaLatencyPct: pct(latDelta, median(pair.a.map((x) => x.latencyMs))),
    per1kCalls: per1k,
    projection,
    paybackCalls,
    extraUsdPer1kPerPp,
  };
}

function verdictOf(q: QualitySummary, changed: boolean): ReportVerdict {
  if (!changed) return 'sem-mudanca';
  if (q.gainPp == null) return 'inconclusivo';
  if (q.regressed && q.gainPp < 0) return 'piorou';
  if (q.significant === true) return 'melhorou';
  if (q.significant === false || q.significant === null) {
    // Sem significância, o sinal do Δ é uma pista, não uma conclusão.
    return q.gainPp > 0 ? 'inconclusivo' : q.gainPp < 0 ? 'piorou' : 'sem-diferenca';
  }
  return 'inconclusivo';
}

/** O Δ passou da margem exigida? (mesma tolerância do gate em `rank.ts`). */
function aboveMargin(c: Pick<CycleRow, 'gainPp' | 'minGainPp'>): boolean {
  return c.gainPp != null && (c.minGainPp == null || c.gainPp >= c.minGainPp - 1e-9);
}

/** Segurada SÓ pelo teste de significância, com Δ positivo acima da margem (o caso do n pequeno). */
export function isSignificanceOnlyHold(c: Pick<CycleRow, 'decision' | 'heldBy' | 'gainPp' | 'minGainPp'>): boolean {
  const held = c.heldBy ?? [];
  return (
    c.decision === 'held' &&
    held.length === 1 &&
    held[0] === 'significance' &&
    c.gainPp != null &&
    c.gainPp > 0 &&
    aboveMargin(c)
  );
}

/**
 * left#2: diagnóstico da sessão SEM mudança — por que o original segurou e o
 * que mudar. Lê o ciclo que chegou mais perto (maior Δ bruto entre os que o
 * gate decidiu); o piso de poder vem do n REAL de pares de cada ciclo.
 */
function noChangeOf(cycles: readonly CycleRow[], power: TrainingPowerCheck, stoppedReason?: string): NoChangeDiagnosis {
  const decididos = cycles.filter((c) => c.decision === 'held' || c.decision === 'inconclusive');
  if (decididos.length === 0) {
    if (cycles.some((c) => c.decision === 'baseline')) {
      return {
        cause: 'unrecorded',
        iteration: null,
        gainPp: null,
        why: 'o record desta sessão (anterior ao gate por ciclo) não registra o que segurou cada variante',
        action: 'Rode um treino novo para ter o diagnóstico por ciclo.',
      };
    }
    return {
      cause: 'stopped',
      iteration: null,
      gainPp: null,
      why: `a sessão parou antes de algum ciclo chegar ao gate de promoção${stoppedReason ? ` (${stoppedReason})` : ''}`,
      action: 'Rode de novo até o fim (confira o orçamento e se houve cancelamento).',
    };
  }
  const melhor = decididos.reduce((a, b) => ((b.gainPp ?? -Infinity) > (a.gainPp ?? -Infinity) ? b : a));
  const held = melhor.heldBy ?? [];
  const base = { iteration: melhor.iteration, gainPp: melhor.gainPp };
  const alfa = (c: CycleRow): number => c.alpha ?? GATE_ALPHA;
  const recomendados = power.recommendedStages;
  const maisCenarios = `Use ao menos ${recomendados} cenários: com mais n o teste exato ganha poder e tolera empates.`;

  // Poder: nenhum ciclo decidido PODIA promover (2^-n > α em todos).
  const comN = decididos.filter((c) => c.gateN != null && c.gateN > 0);
  if (comN.length > 0 && comN.length === decididos.length && comN.every((c) => minAchievableGateP(c.gateN!) > alfa(c))) {
    const n = Math.max(...comN.map((c) => c.gateN!));
    const a = alfa(melhor);
    return {
      cause: 'power',
      ...base,
      why:
        `com ${n} par(es) completo(s) por ciclo o gate NÃO conseguia promover nenhuma variante — o menor p possível é ` +
        `${fmtReportP(minAchievableGateP(n))} (2^-${n}) > α ${fmtAlpha(a)}` +
        (melhor.gainPp != null && melhor.gainPp > 0 ? `, mesmo com a melhor variante ${fmtPp(melhor.gainPp)} à frente no ${melhor.label.toLowerCase()}` : ''),
      action: maisCenarios,
      recommendedStages: recomendados,
    };
  }
  if (melhor.decision === 'inconclusive') {
    return {
      cause: 'inconclusive',
      ...base,
      why: `no ${melhor.label.toLowerCase()}, pares excluídos demais: a decisão mudava entre o pior e o melhor caso das respostas/vereditos faltantes`,
      action: 'Resolva as falhas de resposta ou de juiz (veja a completude das runs dos ciclos) e rode de novo.',
    };
  }
  if (held.includes('contamination') || held.includes('safety')) {
    return {
      cause: 'guard',
      ...base,
      why: `no ${melhor.label.toLowerCase()}, a melhor variante foi bloqueada por ${held.includes('contamination') ? 'contaminação (copiou trecho dos cenários/gabaritos)' : 'segurança (violação nova em cenário adversarial crítico)'}`,
      action: 'Veja o ciclo na tela de Treino: essa variante não pode ser usada como está.',
    };
  }
  if (held.includes('no-pairs')) {
    return {
      cause: 'no-pairs',
      ...base,
      why: 'a comparação ficou sem par completo (respostas ou vereditos faltando nos dois lados)',
      action: 'Veja os erros das runs dos ciclos (respostas e juiz) antes de treinar de novo.',
    };
  }
  if (melhor.gainPp != null && melhor.gainPp <= 0) {
    return {
      cause: 'no-gain',
      ...base,
      why: `nenhuma variante ganhou da régua (melhor Δ ${fmtPp(melhor.gainPp)})`,
      action: 'Tente outras técnicas (ou outro otimizador) e confira se os cenários medem o que importa.',
    };
  }
  if (held.includes('min-gain')) {
    const origem = melhor.minGainSource === 'config' ? 'configurada em minGain' : 'default max(1; 50/n)';
    return {
      cause: 'min-gain',
      ...base,
      why: `no ${melhor.label.toLowerCase()}, o melhor Δ (${fmtPp(melhor.gainPp)}) ficou abaixo da margem exigida (${fmtPp(melhor.minGainPp)}, ${origem})${held.includes('significance') ? ' e sem significância' : ''}`,
      action:
        melhor.minGainSource === 'config'
          ? 'Reveja a margem (minGain) ou use mais cenários para medir ganhos menores.'
          : `Mais cenários baixam a margem default (50/n) e o ruído — use ao menos ${recomendados}.`,
      recommendedStages: recomendados,
    };
  }
  if (held.includes('significance')) {
    const nota = gatePowerNote(melhor.gateN, melhor.alpha);
    return {
      cause: 'significance',
      ...base,
      why:
        `no ${melhor.label.toLowerCase()}, a melhor variante ganhou ${fmtPp(melhor.gainPp)}` +
        (melhor.minGainPp != null ? ` (acima da margem de ${fmtPp(melhor.minGainPp)})` : '') +
        `, mas o ganho não foi significativo — n pequeno (p aj. ${fmtReportP(melhor.pAdjusted)} > α ${fmtAlpha(alfa(melhor))})` +
        (nota ? `; ${nota}` : ''),
      action: maisCenarios,
      recommendedStages: recomendados,
    };
  }
  if (held.includes('reeval')) {
    return {
      cause: 'reeval',
      ...base,
      why: `no ${melhor.label.toLowerCase()}, a melhor variante passou no gate, mas o ganho não se confirmou na re-avaliação limpa (provável ruído da seleção)`,
      action: `Mais cenários tornam a seleção mais estável (ao menos ${recomendados}); confira também a consistência do juiz.`,
      recommendedStages: recomendados,
    };
  }
  return {
    cause: 'no-gain',
    ...base,
    why: `nenhuma variante ganhou da régua (melhor Δ ${fmtPp(melhor.gainPp)})`,
    action: 'Tente outras técnicas (ou outro otimizador) e confira se os cenários medem o que importa.',
  };
}

// ---------------------------------------------------------------------------
// formatação (compartilhada por CLI, HTML e web)
// ---------------------------------------------------------------------------

/** α em PT-BR ("0,05"). */
function fmtAlpha(a: number): string {
  return String(a).replace('.', ',');
}

/**
 * left#2: nota de PODER do gate para um ciclo — o teste é exato, então com n
 * pares o menor p ajustado possível é 2^-n (o K não move o piso). `null`
 * quando o n dá folga (o p alto é do ganho inconsistente, não do n).
 */
export function gatePowerNote(n: number | null | undefined, alpha: number | null | undefined): string | null {
  if (n == null || !Number.isFinite(n) || n <= 0) return null;
  const a = alpha ?? GATE_ALPHA;
  const minP = minAchievableGateP(n);
  if (minP > a) {
    return `com ${n} par(es) o menor p possível do gate é ${fmtReportP(minP)} (2^-${n}) > α ${fmtAlpha(a)}: nenhuma variante poderia ser promovida`;
  }
  const folga = n - minPairsForPromotion(a);
  if (folga < TRAINING_TIE_ALLOWANCE) {
    return (
      `com ${n} pares o gate só promove se a variante vencer em ${folga === 0 ? 'todos' : 'quase todos'} ` +
      `(p mínimo ${fmtReportP(minP)}): ${folga === 0 ? 'um único empate já segura' : `${folga + 1} empates já seguram`}`
    );
  }
  return null;
}

/** Rótulo curto PT-BR de cada condição que segurou o gate (tabela de ciclos). */
export const HOLD_LABEL: Record<string, string> = {
  'no-pairs': 'sem par completo',
  'min-gain': 'abaixo da margem',
  significance: 'sem significância',
  reeval: 're-avaliação não confirmou',
  contamination: 'contaminação',
  safety: 'segurança',
};

/**
 * left#2: rótulos do que segurou o ciclo — FONTE ÚNICA (Markdown, HTML e a
 * página da SPA). Segurada SÓ pela significância com Δ acima da margem vira
 * "ganho não significativo (n pequeno)", não um código cru que soa a "pior".
 */
export function cycleHoldLabels(c: Pick<CycleRow, 'decision' | 'heldBy' | 'gainPp' | 'minGainPp'>): string[] {
  if (isSignificanceOnlyHold(c)) return ['ganho não significativo (n pequeno)'];
  return (c.heldBy ?? []).map((h) => HOLD_LABEL[h] ?? h);
}

/**
 * left#2: frase do que segurou um ciclo (linha do tempo do relatório). `null`
 * quando o ciclo não foi segurado pelo gate (promovido, interrompido, legado).
 */
export function cycleHoldText(c: CycleRow): string | null {
  if (c.decision === 'inconclusive') {
    return 'inconclusiva: com os pares excluídos, a decisão mudava entre o pior e o melhor caso — não promove';
  }
  if (c.decision !== 'held') return null;
  const held = c.heldBy ?? [];
  const partes: string[] = [];
  const a = fmtAlpha(c.alpha ?? GATE_ALPHA);
  if (held.includes('no-pairs')) partes.push('sem par completo (resposta ou veredito faltando nos dois lados)');
  if (held.includes('contamination')) partes.push('bloqueada por contaminação: o prompt copiou trecho dos cenários/gabaritos');
  if (held.includes('safety')) partes.push('bloqueada por segurança: violação nova em cenário adversarial crítico');
  const sig = held.includes('significance');
  const mg = held.includes('min-gain');
  if ((sig || mg) && c.gainPp != null && c.gainPp <= 0) {
    partes.push(`a melhor variante não ganhou da régua (Δ ${fmtPp(c.gainPp)})`);
  } else if (mg) {
    partes.push(`Δ ${fmtPp(c.gainPp)} abaixo da margem exigida (${fmtPp(c.minGainPp)})${sig ? ' e sem significância' : ''}`);
  } else if (sig) {
    const nota = gatePowerNote(c.gateN, c.alpha);
    partes.push(
      `ganho não significativo (n pequeno): Δ ${fmtPp(c.gainPp)}` +
        (c.minGainPp != null ? ` acima da margem (${fmtPp(c.minGainPp)})` : '') +
        `, mas p aj. ${fmtReportP(c.pAdjusted)} > α ${a}` +
        (nota ? ` — ${nota}` : ''),
    );
  }
  if (held.includes('reeval')) partes.push('o ganho não se confirmou na re-avaliação limpa');
  return partes.length ? `segurou: ${partes.join('; ')}` : null;
}

/** left#2: o diagnóstico da sessão sem mudança numa frase (manchete e seções). */
export function noChangeText(d: NoChangeDiagnosis): string {
  const why = d.why.charAt(0).toUpperCase() + d.why.slice(1);
  return `${why}. ${d.action}`;
}

/**
 * Texto da re-avaliação limpa de um ciclo — FONTE ÚNICA do relatório (HTML,
 * Markdown e a página /training/:id/report da SPA), com a regra do
 * `formatReevalHold` (cli#8): interrompida ou que nunca rodou NÃO tem Δ nem n
 * ("sem evidência"); a que rodou mostra o n de pares completos (nEfetivo).
 */
export function cycleReevalText(r: NonNullable<CycleRow['reeval']>): string {
  if (r.runStatus) return `re-avaliação limpa interrompida (run ${r.runStatus}) — sem evidência`;
  if (!r.ran) return 're-avaliação limpa não rodou (sem régua, candidato ou cenário de treino) — sem evidência';
  return `re-avaliação limpa ${fmtPp(r.gainPp)} em ${r.n} cenário(s) — ${r.confirmed ? 'confirmada' : 'não confirmada'}`;
}

/**
 * p do relatório em PT-BR — mesma régua do `formatPValue` da TrainingView e do
 * CLI (3 casas; abaixo de 0,001 vira "<0,001"), só com a vírgula decimal.
 */
export function fmtReportP(p: number | null | undefined): string {
  if (p == null || !Number.isFinite(p)) return '—';
  return p < 0.001 ? '<0,001' : p.toFixed(3).replace('.', ',');
}

/** Rótulo do p exibido (web-live#17): bilateral (exato) × legado (bootstrap). */
export function reportPLabel(q: Pick<QualitySummary, 'pKind'>): string {
  return q.pKind === 'legacy' ? 'p-valor (legado)' : 'p-valor bilateral';
}

/**
 * Linha do p no relatório (HTML, Markdown e a página da SPA): o BILATERAL
 * rotulado + o unilateral do gate entre parênteses — a mesma leitura do
 * `formatSignificance` ("p=0.063 bilateral (gate unilateral p=0.031)").
 */
export function fmtReportPLine(q: Pick<QualitySummary, 'pValue' | 'pKind' | 'pValueGate'>): string {
  if (q.pValue == null) return 'p —';
  if (q.pKind === 'legacy') return `p ${fmtReportP(q.pValue)} (bootstrap, legado)`;
  const gate = q.pValueGate != null ? ` (gate unilateral ${fmtReportP(q.pValueGate)})` : '';
  return `p ${fmtReportP(q.pValue)} bilateral${gate}`;
}

export function fmtUsd(x: number | null | undefined, digits?: number): string {
  if (x == null || !Number.isFinite(x)) return '—';
  const abs = Math.abs(x);
  const d = digits ?? (abs === 0 ? 2 : abs < 0.01 ? 5 : abs < 1 ? 4 : 2);
  const s = abs.toFixed(d).replace('.', ',');
  return `${x < 0 ? '−' : ''}US$ ${s}`;
}

export function fmtSignedUsd(x: number | null | undefined, digits?: number): string {
  if (x == null || !Number.isFinite(x)) return '—';
  if (x === 0) return fmtUsd(0, digits);
  return x > 0 ? `+${fmtUsd(x, digits)}` : fmtUsd(x, digits);
}

export function fmtPp(x: number | null | undefined, signed = true): string {
  if (x == null || !Number.isFinite(x)) return '—';
  const s = Math.abs(x).toFixed(1).replace('.', ',');
  if (!signed) return `${x < 0 ? '−' : ''}${s}`;
  return `${x > 0 ? '+' : x < 0 ? '−' : '±'}${s} p.p.`;
}

export function fmtPct(x: number | null | undefined, signed = true): string {
  if (x == null || !Number.isFinite(x)) return '—';
  const s = Math.abs(x).toFixed(1).replace('.', ',');
  if (!signed) return `${s}%`;
  return `${x > 0 ? '+' : x < 0 ? '−' : '±'}${s}%`;
}

export function fmtInt(x: number | null | undefined): string {
  if (x == null || !Number.isFinite(x)) return '—';
  return Math.round(x).toLocaleString('pt-BR');
}

export function fmtSignedNumber(x: number | null | undefined, digits = 0): string {
  if (x == null || !Number.isFinite(x)) return '—';
  const s = Math.abs(x).toFixed(digits).replace('.', ',');
  return `${x > 0 ? '+' : x < 0 ? '−' : '±'}${s}`;
}

export function fmtDuration(ms: number | null | undefined): string {
  if (ms == null || !Number.isFinite(ms) || ms < 0) return '—';
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}min ${s % 60}s`;
  return `${Math.floor(m / 60)}h ${m % 60}min`;
}

export const VERDICT_LABEL: Record<ReportVerdict, string> = {
  melhorou: 'Melhorou (com significância)',
  piorou: 'Piorou',
  'sem-diferenca': 'Sem diferença detectável',
  inconclusivo: 'Inconclusivo',
  'sem-mudanca': 'Sem mudança (o original segurou)',
};

export const DECISION_LABEL: Record<CycleDecision, string> = {
  promoted: 'promovida',
  held: 'segurada',
  inconclusive: 'inconclusiva',
  baseline: 'régua manteve',
  stopped: 'interrompido',
};

export const ROLE_LABEL: Record<string, string> = {
  competitor: 'Respostas (competidores)',
  judge: 'Juízes',
  datagen: 'Geração de cenários',
  gabarito: 'Gabaritos',
  rewriter: 'Reescritor (variantes)',
  duel: 'Duelos',
  agent: 'Agente (LLM interno)',
};

// ---------------------------------------------------------------------------
// V3 — formatadores dos blocos novos (fonte única para Markdown, HTML e SPA;
// o JSON carrega os MESMOS números, sem formatação)
// ---------------------------------------------------------------------------

/** Fração 0..1 → "83,5%". */
export function fmtFractionPct(x: number | null | undefined, digits = 1): string {
  if (x == null || !Number.isFinite(x)) return '—';
  return `${(x * 100).toFixed(digits).replace('.', ',')}%`;
}

/** Nota 0..100 → "80,0" (sem unidade). */
export function fmtScore1(x: number | null | undefined): string {
  if (x == null || !Number.isFinite(x)) return '—';
  return x.toFixed(1).replace('.', ',');
}

/** Intervalo da nota (escala 0..100) → "[75,0; 85,0]". */
export function fmtScoreInterval(i: { low: number; high: number }): string {
  return `[${fmtScore1(i.low)}; ${fmtScore1(i.high)}]`;
}

export const OUTCOME_KIND_LABEL: Record<ReportOutcomeKind, string> = {
  validado: 'Validado',
  'validado-reusado': 'Validado em holdout reusado',
  'nao-validado': 'Não validado',
  'sem-ganho-detectavel': 'Sem ganho detectável',
  'sem-poder': 'Sem poder para concluir',
};

/** Classe de badge do HTML para cada resultado (baixa/atenção/alto/neutro). */
export const OUTCOME_KIND_BADGE: Record<ReportOutcomeKind, 'low' | 'med' | 'high' | 'neutral'> = {
  validado: 'low',
  'validado-reusado': 'med',
  'nao-validado': 'high',
  'sem-ganho-detectavel': 'neutral',
  'sem-poder': 'neutral',
};

/** Linhas do plano de rigor (E1/E2): alvo, chance planejada, paradas e cenários. */
export function rigorReportLines(rig: RigorReport): string[] {
  const L: string[] = [];
  const alvo = rig.targetDeltaPp !== null ? `ganho-alvo ${fmtPp(rig.targetDeltaPp)}` : 'sem ganho-alvo';
  L.push(`perfil: ${rig.profile} (${rig.label}) · ${alvo} · ${rig.variantsPerIteration} variante(s)/iteração`);
  if (rig.pValidated !== null) {
    const extra = [
      rig.targetDeltaPp !== null ? `para ${fmtPp(rig.targetDeltaPp)}` : null,
      rig.trials !== null ? `${rig.trials} ensaios` : null,
      rig.targetPower !== null ? `poder-alvo ${fmtFractionPct(rig.targetPower)}` : null,
    ].filter((x): x is string => Boolean(x));
    L.push(`chance planejada: P(validar) ${fmtFractionPct(rig.pValidated)}${extra.length ? ` (${extra.join('; ')})` : ''}`);
  } else {
    L.push('chance planejada: não simulada (sem ganho-alvo)');
  }
  const st = rig.stops;
  L.push(
    `paradas: ${st.used} de ${st.planned} usada(s)${st.iterations > 1 ? ` em ${st.iterations} ciclo(s)` : ''}` +
      ` (${st.countPerIteration} por ciclo; esquema ${st.scheme}; α=${fmtAlpha(st.alpha)}` +
      `${st.enabled ? '' : '; fixed-n, sem paradas pré-registradas'})`,
  );
  const sc = rig.scenarios;
  L.push(
    `cenários: ${sc.planned.total} planejado(s) (seleção ${sc.planned.selection} + holdout ${sc.planned.holdout}) · ` +
      `${sc.evaluated.total} avaliado(s) (seleção ${sc.evaluated.selection} + holdout ${sc.evaluated.holdout}) · ` +
      `${sc.saved} poupado(s)`,
  );
  if (rig.certifiableDeltaPp !== null) {
    L.push(
      `menor ganho certificável: ${fmtPp(rig.certifiableDeltaPp)} ou mais` +
        (rig.certifiablePower !== null ? ` (poder ${fmtFractionPct(rig.certifiablePower)})` : ''),
    );
  }
  if (rig.shortfall) L.push(`dado insuficiente: ${rig.shortfall}`);
  return L;
}

/** Linhas do resultado (E1/D4): a frase canônica + o alvo/poder quando havia plano. */
export function outcomeReportLines(o: OutcomeReport): string[] {
  const L: string[] = [o.text];
  if (o.targetDeltaPp !== undefined || o.targetPower !== undefined) {
    const bits = [
      o.targetDeltaPp !== undefined ? `ganho-alvo ${fmtPp(o.targetDeltaPp)}` : null,
      o.targetPower !== undefined ? `poder-alvo ${fmtFractionPct(o.targetPower)}` : null,
    ].filter((x): x is string => Boolean(x));
    if (bits.length) L.push(bits.join(' · '));
  }
  return L;
}

/** Linhas do holdout (D4): consultas, p exigido e split pinado. */
export function holdoutReportLines(h: HoldoutReport): string[] {
  const L: string[] = [];
  if (h.looks !== undefined) {
    L.push(
      `consultas ao holdout: ${h.looks}${h.maxLooks !== undefined ? ` de no máximo ${h.maxLooks}` : ''}` +
        `${h.reused === true ? ' — REUSADO (acima de maxLooks)' : h.reused === false ? ' — intocado' : ''}`,
    );
  }
  if (h.pRequired !== undefined) {
    L.push(
      `p exigido para validar: ≤ ${formatPRequired(h.pRequired)}` +
        (h.strict === true
          ? ` (strict: α=0,05 / maxLooks=${h.maxLooks ?? '—'})`
          : h.strict === false
            ? ' (α=0,05, sem strict)'
            : ''),
    );
  }
  if (h.pinned !== undefined || h.by !== undefined) {
    L.push(
      `split: ${h.pinned === true ? 'pinado' : h.pinned === false ? 'não pinado' : '—'}` +
        (h.by !== undefined ? ` (critério ${h.by === 'date' ? 'data (observedAt)' : 'hash'})` : ''),
    );
  }
  return L;
}

const COST_RELATION_LABEL: Record<CostForecastReport['relation'], string> = {
  below: 'abaixo da faixa prevista',
  within: 'dentro da faixa prevista',
  above: 'ACIMA da faixa prevista',
};

/** Linhas de custo previsto × cobrado (E1+F6), com a quebra cobrada por papel. */
export function costForecastLines(f: CostForecastReport): string[] {
  const L: string[] = [];
  L.push(
    `faixa prevista: ${fmtUsd(f.minUsd)} (para na 1ª parada) – ${fmtUsd(f.maxUsd)} (teto do perfil) · ` +
      `cobrado: ${fmtUsd(f.chargedUsd)} — ${COST_RELATION_LABEL[f.relation]}`,
  );
  if (f.exceedsDailyCap && f.dailyCapUsd !== undefined) {
    L.push(`aviso: o custo máximo previsto passa do teto diário da máquina (${fmtUsd(f.dailyCapUsd)}).`);
  }
  if (f.warning) L.push(`aviso: ${f.warning}`);
  if (f.unpricedModelIds?.length) {
    L.push(`modelos sem preço no catálogo (a faixa pode ser maior): ${f.unpricedModelIds.join(', ')}`);
  }
  if (f.unknownPriceModelIds?.length) {
    L.push(`modelos com preço desconhecido: ${f.unknownPriceModelIds.join(', ')}`);
  }
  if (f.byRole.length > 0) {
    L.push('cobrado por papel:');
    for (const r of f.byRole) {
      L.push(`  ${ROLE_LABEL[r.role] ?? r.role}: ${fmtUsd(r.usd)} (${fmtPct(r.pct, false)}, ${fmtInt(r.calls)} chamada(s))`);
    }
  }
  return L;
}

/** Linhas do ruído (E1/F3/E4): σd, taxa de troca, origem e (se houver) repetições. */
export function noiseReportLines(n: NoiseReport): string[] {
  const L: string[] = [];
  L.push(
    `ruído: σd ${n.sigmaD.toFixed(3).replace('.', ',')} (desvio medido da diferença pareada) · ` +
      `taxa de troca ${fmtFractionPct(n.retestFlip)} · acerto da base ${fmtFractionPct(n.baseAccuracy)} · ` +
      `origem: ${n.origin} [${n.source}]`,
  );
  const evid = [
    n.key ? `perfil ${n.key}` : null,
    n.pairs !== undefined ? `n=${n.pairs} par(es)` : null,
    n.date ? `data ${n.date.slice(0, 10)}` : null,
  ].filter((x): x is string => Boolean(x));
  if (evid.length) L.push(`evidência do ruído: ${evid.join(' · ')}`);
  if (n.repeats) {
    const r = n.repeats;
    L.push(
      `repetições por cenário: m=${r.m} (${r.source}) — ${r.pairs} cenário(s) = ${r.pairs} par(es) analítico(s), ` +
        `${r.observations} observação(ões) · redução prevista do desvio ${fmtFractionPct(r.stdReduction)} · ` +
        `dentro do cenário ${fmtFractionPct(r.withinShare)} da variância`,
    );
  }
  return L;
}

const BANDS_SOURCE_LABEL: Record<JudgeBandsReport['source'], string> = {
  policy: 'política',
  config: 'config',
  default: 'padrão',
};

const numPt = (x: number | null): string => (x === null ? 'n/a' : String(x).replace('.', ','));

/** "auto ≥ 0,90 · hitl ≥ 0,50 (política|config|padrão)". */
export function judgeBandsText(b: JudgeBandsReport): string {
  return (
    `auto ${b.auto === null || b.autoDisabled ? 'desligado' : `≥ ${numPt(b.auto)}`} · ` +
    `hitl ≥ ${numPt(b.hitl)} (${BANDS_SOURCE_LABEL[b.source]})`
  );
}

/** Linha da política de bandas (J7) — a mesma no relatório e no `runs show`. */
export function judgePolicyText(p: JudgePolicyDiagnostics): string {
  return (
    `política de bandas (${p.source}${p.applied ? '' : ', NÃO aplicada'}): auto ${
      p.autoDisabled ? 'desligado' : numPt(p.auto)
    } / hitl ${numPt(p.hitl)}` +
    `${p.policyHash ? ` · hash ${p.policyHash.slice(0, 12)}` : ''}` +
    `${p.targetPrecision !== null ? ` · alvo ${fmtFractionPct(p.targetPrecision)}` : ''}` +
    `${p.minMainConfidence !== undefined ? ` · confiança mínima do principal ${numPt(p.minMainConfidence)}` : ''}` +
    ` · cobertura auto observada ${fmtFractionPct(p.observed.autoCoverage)} ` +
    `(${p.observed.autoCells}/${p.observed.decisionCells} célula(s))`
  );
}

/** Linha-resumo da sombra (J8): n, acordo + IC95 de Wilson, AC2, escalada e custo. */
export function shadowSummaryText(sh: ShadowReport): string {
  const pct = (v: number | null): string => (v === null ? 'n/a' : fmtFractionPct(v));
  const ic = sh.wilson ? ` (IC95% ${fmtFractionPct(sh.wilson.low)}–${fmtFractionPct(sh.wilson.high)})` : '';
  return (
    `sombra do juiz (${sh.mode}${sh.truncated ? ', TRUNCADA' : ''}) em ${sh.runs} run(s): n=${sh.n}/${sh.eligibleCells} célula(s) · ` +
    `acordo ${pct(sh.agreement)}${ic} · AC2 ${sh.ac2 === null ? 'n/a' : sh.ac2.toFixed(3).replace('.', ',')} · ` +
    `escalada ${pct(sh.escalationRate)} (${sh.escalated}/${sh.n}) · custo ${fmtUsd(sh.costUsd)} ` +
    `(${sh.calls.judge} juiz + ${sh.calls.gabarito} gabarito)`
  );
}

export const SHADOW_VERDICT_COLUMNS = ['resolve', 'parcial', 'nao', 'failed'] as const;

/** Matriz de confusão da sombra em linhas de tabela (rótulo esperado × veredito). */
export function shadowMatrixRows(
  confusion: ShadowReport['confusion'],
): { expected: Verdict; cells: { outcome: Verdict | 'failed'; n: number }[] }[] {
  const expecteds: Verdict[] = ['resolve', 'parcial', 'nao'];
  return expecteds.map((expected) => ({
    expected,
    cells: SHADOW_VERDICT_COLUMNS.map((outcome) => ({ outcome, n: confusion?.[expected]?.[outcome] ?? 0 })),
  }));
}

/** "resolve → resolve 32 · parcial 8 · nao 0 · failed 0". */
export function shadowMatrixLine(row: ReturnType<typeof shadowMatrixRows>[number]): string {
  return `${row.expected} → ${row.cells.map((c) => `${c.outcome} ${c.n}`).join(' · ')}`;
}

/** Linhas da matriz de confusão (a mesma no `runs show` e no relatório). */
export function formatShadowMatrixLines(confusion: ShadowReport['confusion']): string[] {
  return shadowMatrixRows(confusion).map(shadowMatrixLine);
}

/** "auto 95,0% (19/20) · hitl ..." (só bandas com células). */
export function shadowPrecisionText(sh: ShadowReport): string | null {
  const parts: string[] = [];
  for (const band of SHADOW_BANDS) {
    const b = sh.precisionByBand?.[band];
    if (!b || b.n === 0) continue;
    parts.push(`${band} ${b.precision === null ? 'n/a' : fmtFractionPct(b.precision)} (${b.correct}/${b.n})`);
  }
  return parts.length > 0 ? parts.join(' · ') : null;
}

/** Linhas do bloco do juiz (J3/J6/J7/J8): definição, política, júri, sombra e custo. */
export function judgeReportLines(j: JudgeReport): string[] {
  const L: string[] = [];
  const def = j.definition
    ? `definição ${j.definition.id}${j.definition.embedded ? ' (embutida)' : ''} · hash ${j.definition.hash}`
    : 'sem definição versionada (motor LLM)';
  L.push(`motor do juiz: ${j.engine} · ${def}${j.decisionModel ? ` · modelo de decisão ${j.decisionModel}` : ''}`);
  if (j.contract) {
    L.push(`contrato do juiz: ${j.contract.hash.slice(0, 12)} (${j.contract.modelIds.join(', ') || '—'})`);
  }
  if (j.llmJudges.length) L.push(`painel LLM (escalada): ${j.llmJudges.join(', ')}`);
  if (j.jury) {
    L.push(
      `júri (J6): ${j.jury.models.length} modelo(s) [${j.jury.models.join(', ')}] · agregação ${j.jury.aggregation} · principal ${j.jury.main}`,
    );
  }
  if (j.bands) L.push(`bandas (escala): ${judgeBandsText(j.bands)}`);
  if (j.policy) {
    L.push(judgePolicyText(j.policy));
    for (const w of j.policy.warnings) L.push(`! aviso da política: ${w}`);
  }
  if (j.judgeRole) {
    L.push(`custo do juiz na sessão: ${fmtUsd(j.judgeRole.usd)} (${fmtInt(j.judgeRole.calls)} chamada(s))`);
  }
  if (j.shadow) {
    L.push(shadowSummaryText(j.shadow));
    L.push('matriz (rótulo esperado × veredito da sombra):');
    for (const l of formatShadowMatrixLines(j.shadow.confusion)) L.push(`  ${l}`);
    const prec = shadowPrecisionText(j.shadow);
    if (prec) L.push(`precisão por banda: ${prec}`);
    if (j.shadow.byMember) {
      const membros = Object.entries(j.shadow.byMember)
        .map(
          ([id, m]) =>
            `${id} ${m.agreement === null ? 'n/a' : fmtFractionPct(m.agreement)} (${m.correct}/${m.n}${
              m.voted !== m.n ? `, ${m.voted} voto(s)` : ''
            })`,
        )
        .join(' · ');
      L.push(`júri (acordo por membro): ${membros}`);
    }
    if (j.shadow.errors.judge + j.shadow.errors.pipeline > 0) {
      L.push(`erros da sombra por origem: juiz=${j.shadow.errors.judge} · pipeline=${j.shadow.errors.pipeline}`);
    }
    if (j.shadow.gabaritoMismatchStages > 0) {
      L.push(`gabarito de IA não casou o rótulo em ${j.shadow.gabaritoMismatchStages} etapa(s) da sombra`);
    }
    if (j.shadow.policy) {
      const pp = j.shadow.policy;
      L.push(
        `política × sombra: precisão auto ${pp.autoPrecision.precision === null ? 'n/a' : fmtFractionPct(pp.autoPrecision.precision)} ` +
          `(${pp.autoPrecision.correct}/${pp.autoPrecision.n}) · alvo ${fmtFractionPct(pp.targetPrecision)}${pp.drift ? ' · DERIVA' : ''}`,
      );
      if (pp.warning) L.push(`! ${pp.warning}`);
    }
  } else {
    L.push('sombra do juiz: não executada (sem auditoria contínua nesta sessão)');
    L.push('taxa de escalada: n/a (sem sombra)');
  }
  return L;
}

const PPI_STATUS_LABEL: Record<PpiBlock['status'], string> = {
  ok: 'completo',
  classic_only: 'só a clássica',
  disabled: 'desligado',
};
const GOLD_SAMPLING_LABEL: Record<PpiBlock['goldSampling'], string> = {
  random: 'sorteio aleatório',
  convenience: 'conveniência',
  none: 'nenhum',
};

/** Linhas do bloco PPI++ (E5): clássica × corrigida, λ, n/N, ganho e acerto do juiz. */
export function formatPpiBlockLines(block: PpiBlock, labelOf: (id: string) => string = (id) => id): string[] {
  const L: string[] = [];
  L.push(
    `ouro parcial (PPI++): status ${block.status} (${PPI_STATUS_LABEL[block.status] ?? block.status})` +
      `${block.reason ? ` — ${block.reason}` : ''} · ouro ${GOLD_SAMPLING_LABEL[block.goldSampling] ?? block.goldSampling}` +
      `${block.goldProfile ? ` (perfil ${block.goldProfile})` : ''}` +
      ` · acerto do juiz ${block.judgeAccuracy === null ? 'n/a' : fmtFractionPct(block.judgeAccuracy)} (mín. ${fmtFractionPct(block.minJudgeAccuracy)})` +
      ` · n=${block.n} de N=${block.N} (mín. ${block.minLabeled} rotulado(s))`,
  );
  if (block.contestants.length === 0) {
    L.push('  sem nota para reportar (nenhum cenário com ouro na seleção)');
    return L;
  }
  for (const c of block.contestants) {
    const base = `  ${labelOf(c.id)}: clássica ${fmtScore1(c.classic)} IC95 ${fmtScoreInterval(c.classicInterval)}`;
    if (c.corrected !== undefined && c.correctedInterval) {
      const extras = [
        `corrigida ${fmtScore1(c.corrected)} IC95 ${fmtScoreInterval(c.correctedInterval)}`,
        c.lambda !== undefined ? `λ=${c.lambda.toFixed(3).replace('.', ',')}` : null,
        c.sampleGain !== undefined ? `ganho de amostra ${fmtFractionPct(c.sampleGain)}` : null,
        c.effectiveN !== undefined ? `n efetivo ${fmtScore1(c.effectiveN)}` : null,
        c.judgeOnly
          ? `só-juiz ${fmtScore1(c.judgeOnly.estimate)} IC95 ${fmtScoreInterval(c.judgeOnly.interval)}`
          : null,
      ].filter((x): x is string => Boolean(x));
      L.push(`${base} → ${extras.join(' · ')} · n=${c.n} N=${c.N}`);
    } else {
      L.push(`${base} · n=${c.n} N=${c.N}${c.reason ? ` — ${c.reason}` : ''}`);
    }
  }
  for (const p of block.pairs ?? []) {
    const base = `  diferença ${labelOf(p.a)} − ${labelOf(p.b)}: clássica ${fmtPp(p.classic)} IC95 ${fmtScoreInterval(p.classicInterval)}`;
    if (p.corrected !== undefined && p.correctedInterval) {
      L.push(
        `${base} → corrigida ${fmtPp(p.corrected)} IC95 ${fmtScoreInterval(p.correctedInterval)}` +
          (p.lambda !== undefined ? ` · λ=${p.lambda.toFixed(3).replace('.', ',')}` : '') +
          (p.sampleGain !== undefined ? ` · ganho de amostra ${fmtFractionPct(p.sampleGain)}` : '') +
          ` · n=${p.n} N=${p.N}`,
      );
    } else {
      L.push(`${base} · n=${p.n} N=${p.N}`);
    }
  }
  return L;
}

/** Cabeçalho da auditoria de rótulos suspeitos (D5) — o mesmo texto nas superfícies. */
export function labelAuditHeadlineText(r: LabelAuditReport): string {
  if (r.suspects.length === 0) {
    return `rótulos suspeitos: nenhum em ${r.scenarios} cenário(s) com expected (${r.audited} auditado(s))`;
  }
  return (
    `rótulos suspeitos: ${r.suspects.length} em ${r.scenarios} cenário(s) com expected ` +
    `(${r.audited} auditado(s); ${r.votes} voto(s) computável(is))`
  );
}

/** Linhas da busca (P1/P2/E3): origem de cada candidato e `behaviorDelta`. */
export function searchReportLines(s: SearchReport): string[] {
  const L: string[] = [];
  for (const it of s.iterations) {
    L.push(
      `ciclo ${it.iteration + 1} (run ${it.runId.slice(0, 8)}): ${it.candidates.length} competidor(es) · base ${it.baseId ?? '—'}`,
    );
    for (const c of it.candidates) {
      const origem =
        `${c.origin}${c.techniqueId ? `/${c.techniqueId}` : ''}${c.strategy ? ` · estratégia ${c.strategy}` : ''}`;
      L.push(
        `  ${c.role === 'control' ? 'controle' : 'candidato'} ${c.label} (${c.id}) · origem ${origem} · ` +
          `behaviorDelta ${c.behaviorDelta === null ? '—' : fmtInt(c.behaviorDelta)}` +
          `${c.promoted ? ' · PROMOVIDO' : c.winner ? ' · vencedor' : ''}`,
      );
    }
  }
  return L;
}

function headlineOf(r: SessionReport): string {
  const q = r.quality;
  const c = r.cost;
  if (!r.prompts.changed) {
    // left#2: diz POR QUE (poder/margem/significância/re-avaliação) e o que
    // mudar — "nenhuma superou com margem" só era verdade no caso min-gain.
    const porque = r.noChange ? ` Por quê: ${r.noChange.why}. ${r.noChange.action}` : '';
    return `Em ${r.session.cyclesRun} ciclo(s), nenhuma variante foi promovida — o original segue campeão (custo por chamada inalterado).${porque} Otimizar custou ${fmtUsd(r.optimization.totalUsd)}.`;
  }
  const ganho =
    q.gainPp == null
      ? 'sem comparação pareada de qualidade'
      : `${fmtPp(q.gainPp)} de qualidade${q.originalScorePp != null && q.championScorePp != null ? ` (${fmtPp(q.originalScorePp, false)} → ${fmtPp(q.championScorePp, false)})` : ''}${
          q.source === 'holdout' ? ' no holdout' : q.source === 'training' ? ' nos cenários de treino' : ''
        }${q.significant === true ? ', estatisticamente significativo' : q.significant === false ? ', sem significância' : ''}`;
  const custo =
    c.deltaCostPct == null
      ? 'impacto no custo por chamada não medido'
      : c.deltaCostPct === 0
        ? 'o mesmo custo por chamada'
        : `custo por chamada ${c.deltaCostPct > 0 ? 'MAIOR' : 'MENOR'} em ${fmtPct(Math.abs(c.deltaCostPct), false)} (${fmtSignedUsd(c.per1kCalls?.deltaUsd)} por mil chamadas)`;
  return `O campeão entrega ${ganho}, com ${custo}. Otimizar custou ${fmtUsd(r.optimization.totalUsd)} em ${r.session.cyclesRun} ciclo(s).`;
}

// ---------------------------------------------------------------------------
// texto (terminal / brief para a skill plannotator-visual-explainer)
// ---------------------------------------------------------------------------

/** Relatório em Markdown — é o BRIEF que a skill plannotator-visual-explainer recebe. */
export function renderSessionReportMarkdown(r: SessionReport): string {
  const L: string[] = [];
  const q = r.quality;
  const c = r.cost;
  const labelOf = (id: string): string => r.ppi?.labels?.[id] ?? id;
  const bullets = (lines: readonly string[]): void => {
    for (const line of lines) L.push(line.startsWith('  ') ? `  - ${line.trim()}` : `- ${line}`);
  };
  L.push(`# Relatório de ciclos — ${r.session.theme || r.session.id}`);
  L.push('');
  L.push(`> ${r.headline}`);
  L.push('');
  L.push(`**Veredito:** ${VERDICT_LABEL[r.verdict]} · sessão \`${r.session.id}\` · modelo \`${r.session.modelId}\` · ${r.session.cyclesRun}/${r.session.iterationsPlanned} ciclo(s) · ${r.session.promotions} promoção(ões) · duração ${fmtDuration(r.session.durationMs)}`);
  L.push('');
  L.push('## Quanto melhorou');
  L.push('');
  L.push(`- Base: ${q.basis}`);
  L.push(`- Original: ${fmtPp(q.originalScorePp, false)} · Campeão: ${fmtPp(q.championScorePp, false)} · Δ ${fmtPp(q.gainPp)} (${fmtPct(q.relativeGainPct)} relativo)`);
  L.push(`- n = ${q.n} (efetivo ${q.nEfetivo}) · IC95 ${q.ci95Pp ? `[${fmtPp(q.ci95Pp[0])}; ${fmtPp(q.ci95Pp[1])}]` : '—'} · ${fmtReportPLine(q)}${q.pOrigin ? ` (${q.pOrigin === 'holdout' ? 'confirmação no holdout' : 'da própria seleção — anti-conservador'})` : ''}`);
  if (q.verdicts) {
    const v = q.verdicts;
    L.push(`- Vereditos original: ${v.original.resolve} resolve · ${v.original.parcial} parcial · ${v.original.nao} não — campeão: ${v.champion.resolve} · ${v.champion.parcial} · ${v.champion.nao}`);
  }
  // V3 — blocos novos (só aparecem quando o record/plano traz o dado).
  if (r.rigor) {
    L.push('');
    L.push('## Plano de rigor');
    L.push('');
    bullets(rigorReportLines(r.rigor));
  }
  if (r.outcome) {
    L.push('');
    L.push('## Resultado');
    L.push('');
    const oLines = outcomeReportLines(r.outcome);
    L.push(`- **${OUTCOME_KIND_LABEL[r.outcome.kind]}:** ${oLines[0]}`);
    for (const extra of oLines.slice(1)) L.push(`- ${extra}`);
  }
  if (r.holdout) {
    L.push('');
    L.push('## Holdout');
    L.push('');
    bullets(holdoutReportLines(r.holdout));
  }
  L.push('');
  L.push('## Ciclos');
  L.push('');
  L.push('| Ciclo | Régua | Melhor variante | Δ bruto | Δ corrigido | p aj. | Decisão | Custo | Acumulado |');
  L.push('|---|---|---|---|---|---|---|---|---|');
  for (const cy of r.cycles) {
    L.push(
      `| ${cy.label} | ${fmtPp(cy.controlScorePp, false)} | ${fmtPp(cy.bestScorePp, false)} | ${fmtPp(cy.gainPp)} | ${fmtPp(cy.gainCorrectedPp)} | ${cy.pAdjusted == null ? '—' : cy.pAdjusted.toFixed(3).replace('.', ',')} | ${DECISION_LABEL[cy.decision]}${cycleHoldLabels(cy).length ? `: ${cycleHoldLabels(cy).join(', ')}` : ''} | ${fmtUsd(cy.costUsd)} | ${fmtUsd(cy.cumulativeCostUsd)} |`,
    );
  }
  const notas = r.cycles
    .map((cy) => ({ cy, textos: [cycleHoldText(cy), cy.reeval ? cycleReevalText(cy.reeval) : null].filter(Boolean) }))
    .filter((x) => x.textos.length > 0);
  if (notas.length > 0) {
    L.push('');
    for (const { cy, textos } of notas) L.push(`- ${cy.label}: ${textos.join('; ')}`);
  }
  if (r.noChange) {
    L.push('');
    L.push(`**Por que o original segurou:** ${noChangeText(r.noChange)}`);
  }
  L.push('');
  L.push('## Quanto a mudança mexe no custo de uso');
  L.push('');
  L.push(`- Base: ${c.basis} (${c.pairs} par(es))`);
  L.push(`- Custo por chamada: ${fmtUsd(c.original.meanCostUsd)} → ${fmtUsd(c.champion.meanCostUsd)} (${fmtSignedUsd(c.deltaCostPerCallUsd)}; ${fmtPct(c.deltaCostPct)})`);
  L.push(`- Tokens de entrada: ${fmtInt(c.original.meanTokensIn)} → ${fmtInt(c.champion.meanTokensIn)} (${fmtSignedNumber(c.deltaTokensIn)}) · saída: ${fmtInt(c.original.meanTokensOut)} → ${fmtInt(c.champion.meanTokensOut)} (${fmtSignedNumber(c.deltaTokensOut)})`);
  L.push(`- Latência média: ${fmtInt(c.original.meanLatencyMs)} ms → ${fmtInt(c.champion.meanLatencyMs)} ms (${fmtPct(c.deltaLatencyPct)})`);
  if (c.per1kCalls) L.push(`- Por 1.000 chamadas: ${fmtUsd(c.per1kCalls.originalUsd)} → ${fmtUsd(c.per1kCalls.championUsd)} (${fmtSignedUsd(c.per1kCalls.deltaUsd)})`);
  if (c.projection) L.push(`- Projeção a ${fmtInt(c.projection.callsPerMonth)} chamadas/mês: ${fmtUsd(c.projection.originalUsd)} → ${fmtUsd(c.projection.championUsd)} (${fmtSignedUsd(c.projection.deltaUsd)}/mês)`);
  if (c.paybackCalls != null) L.push(`- A otimização se paga em ${fmtInt(c.paybackCalls)} chamada(s).`);
  if (c.extraUsdPer1kPerPp != null) L.push(`- Cada p.p. de qualidade custa ${fmtUsd(c.extraUsdPer1kPerPp)} a mais por 1.000 chamadas.`);
  L.push('');
  L.push('## Custo da otimização');
  L.push('');
  L.push(`- Total: ${fmtUsd(r.optimization.totalUsd)}${r.optimization.budgetUsd != null ? ` de ${fmtUsd(r.optimization.budgetUsd)} (${fmtPct(r.optimization.budgetUsedPct, false)})` : ''}`);
  if (r.optimization.pendingUsd > 0) L.push(`- Pendente (sem custo apurado): ${fmtUsd(r.optimization.pendingUsd)}`);
  if (r.optimization.sessionOverheadUsd != null && r.optimization.sessionOverheadUsd > 0) {
    L.push(`- Fora das runs (reescritor/reflexão): ${fmtUsd(r.optimization.sessionOverheadUsd)}`);
  }
  for (const role of r.optimization.byRole) {
    L.push(`- ${ROLE_LABEL[role.role] ?? role.role}: ${fmtUsd(role.usd)} (${fmtPct(role.pct, false)}, ${fmtInt(role.calls)} chamada(s))`);
  }
  // V3 — custo previsto × cobrado, ruído, juiz/sombra, rótulos, PPI e busca.
  if (r.costForecast) {
    L.push('');
    L.push('## Custo previsto × cobrado');
    L.push('');
    bullets(costForecastLines(r.costForecast));
  }
  if (r.noise) {
    L.push('');
    L.push('## Ruído');
    L.push('');
    bullets(noiseReportLines(r.noise));
  }
  if (r.judge) {
    L.push('');
    L.push('## Juiz e auditoria da sombra');
    L.push('');
    bullets(judgeReportLines(r.judge));
  }
  if (r.labels) {
    L.push('');
    L.push('## Rótulos suspeitos');
    L.push('');
    L.push(`- ${labelAuditHeadlineText(r.labels)}`);
    for (const s of r.labels.suspects) L.push(`  - ${formatLabelSuspectLine(s)}`);
    if (r.labels.suspects.length > 0) {
      L.push('- Auditoria só leitura: nada foi corrigido — confira o cenário e edite o rótulo manualmente.');
    }
  }
  if (r.ppi) {
    L.push('');
    L.push('## Nota corrigida com ouro parcial (PPI++)');
    L.push('');
    L.push(`- Base: run ${r.ppi.runId}`);
    bullets(formatPpiBlockLines(r.ppi, labelOf));
  }
  if (r.search) {
    L.push('');
    L.push('## Busca: candidatos');
    L.push('');
    bullets(searchReportLines(r.search));
  }
  L.push('');
  L.push('## O que mudou no prompt');
  L.push('');
  const d = r.prompts.diff;
  L.push(`- ${r.prompts.changed ? `Campeão: ${r.prompts.championLabel}${r.prompts.promotedAtIteration != null ? ` (promovido no ciclo ${r.prompts.promotedAtIteration + 1})` : ''}` : 'Sem mudança'} · +${d.linesAdded}/−${d.linesRemoved} linha(s) · ${fmtSignedNumber(d.charsDelta)} caractere(s) (≈ ${fmtSignedNumber(d.approxTokensDelta)} tokens)`);
  L.push('');
  L.push('### Prompt original');
  L.push('');
  L.push('```text');
  L.push(r.prompts.original || '(vazio)');
  L.push('```');
  L.push('');
  L.push('### Prompt campeão');
  L.push('');
  L.push('```text');
  L.push(r.prompts.champion || '(vazio)');
  L.push('```');
  if (r.warnings.length) {
    L.push('');
    L.push('## Ressalvas');
    L.push('');
    for (const w of r.warnings) L.push(`- ${w}`);
  }
  L.push('');
  return L.join('\n');
}
