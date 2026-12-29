import { requestPersistentStorage, type StorageSubject } from './storageHealth';
// Shape do rotulo esperado e da validacao do gabarito: fonte unica no motor.
import type { ExpectedSpec, ReferenceValidation } from '../../src/engine/groundTruth.js';
import type { PromptContracts, ResponseSecurity, SecuritySummary } from '../../src/engine/contracts.js';
import type { PromptGroup } from '../../src/engine/promptGroup.js';
import type { DatagenReport, ItemSaturationReport } from '../../src/datagen.js';
import type { CascadeReport, JudgeCascadeConfig, JudgeCascadeSummary } from '../../src/judge.js';
import type { ScenarioDedupConfig } from '../../src/dedup.js';
import type {
  CallFinishSignals,
  CostEntry,
  CostLedgerSummary,
  CostRole,
  FinishSignalCounts,
  RunCtx,
  RunPhase,
  StageIncompleteReason,
  StoredSignificance,
  TruncationSignal,
} from '../../src/types.js';
export type { CostEntry, CostLedgerSummary, CostRole, RunPhase } from '../../src/types.js';
import {
  estimateLaunchCost,
  type LaunchCostEstimate,
} from '../../src/engine/costConfirmation.js';
export type {
  CostConfirmationReason,
  CostDriver,
  LaunchCostEstimate,
} from '../../src/engine/costConfirmation.js';
export { COST_CONFIRM_THRESHOLD_USD, costConfirmationReason } from '../../src/engine/costConfirmation.js';
// D2/W1 — teto absoluto de cenários (5.000): fonte única em stageCount.ts.
import { SCENARIO_COUNT_ABSOLUTE_MAX } from '../../src/engine/stageCount.js';
// Papéis separados (IMPL-048): a MESMA regra do runConfigSchema do Node — o
// formulário mostra a pendência e o createRun/createSession recusa (fail-closed).
import { assertRoleSeparation } from '../../src/engine/roleSeparation.js';
export {
  competingModelIds,
  roleConflictMessage,
  roleSeparationIssues,
  type RoleConflict,
} from '../../src/engine/roleSeparation.js';
// Significância pareada: fonte única em src/types.ts (IMPL-001), como os tipos de custo.
export type { PairedSignificance, SignificanceMethod, StoredSignificance } from '../../src/types.js';
// Pareamento honesto (IMPL-005): fonte única em src/types.ts, como a significância.
import type { HoldoutSkipReason, IterationGate, RunCompleteness, SessionPairing } from '../../src/types.js';
export type {
  BestOfKEntry,
  BestOfKTest,
  GateHoldReason,
  HoldoutSkipReason,
  IterationGate,
  MultiplicityMethod,
  ObservationCoverage,
  PairCoverage,
  PairSensitivity,
  PromotionReeval,
  RunCompleteness,
  SessionPairing,
} from '../../src/types.js';
// Sinais de fim / truncamento (IMPL-014): fonte única em src/types.ts.
export type {
  CallFinishSignals,
  FinishSignalCounts,
  StageIncompleteReason,
  TruncationSignal,
} from '../../src/types.js';
// Integridade do veredito (IMPL-004): fonte única em src/types.ts.
import type { DuelFailure, VerdictError, VerdictIntegrity, VerdictSource } from '../../src/types.js';
import { isTerminalRunStatus } from '../../src/types.js';
export type {
  DuelFailure,
  VerdictError,
  VerdictErrorKind,
  VerdictIntegrity,
  VerdictSource,
} from '../../src/types.js';
export { isTerminalRunStatus } from '../../src/types.js';
// Fila `needs-human-review` + voto de cada juiz + diagnóstico de verbosidade
// (IMPL-055/057/053): fonte única em src/types.ts, como acima.
import type { HumanReviewItem, JudgeCallFinish, JudgeVote, ResponsesSidecarRef } from '../../src/types.js';
export type {
  HumanReviewItem,
  HumanReviewReason,
  JudgeCallFinish,
  JudgeVote,
  ResponsesSidecarRef,
  SidecarOmittedPart,
  VerbosityDiag,
} from '../../src/types.js';
// Juiz de decisão (modelo de decisão como juiz — src/decisionJudge.ts): fonte única em src/types.ts.
import type {
  DecisionJudgeCell,
  DecisionJudgeConfig,
  DecisionJudgeFallback,
  JudgeAuditAggregate,
  JudgeAuditStage,
  JudgeEngine,
} from '../../src/types.js';
export type {
  JudgeEngine,
  JudgeShadowMode,
  JudgeShadowAuditMode,
  ShadowBand,
  DecisionJudgeBand,
  DecisionJudgeCell,
  DecisionJudgeConfig,
  DecisionJudgeFallback,
  DecisionJudgeMember,
  DecisionJudgeMemberFailure,
  JudgeAuditMember,
  JudgeAuditCell,
  JudgeAuditStage,
  JudgeAuditAggregate,
  JudgeAuditWilson,
  JudgeAuditBandPrecision,
  JudgeAuditMemberSummary,
  JudgeAuditModeSummary,
  JudgeAuditPolicy,
  JudgePolicy,
  JudgePolicyAggregation,
  JudgePolicyDiagnostics,
} from '../../src/types.js';
// F2 — contrato de configuração v2: campos reservados (fonte única em src/types.ts).
import type {
  HoldoutPlanConfig,
  LibraryGoldConfig,
  PpiBlock,
  RepeatsPlan,
  RigorPlan,
  RigorProfile,
  SamplingConfig,
  ScenarioSampleConfig,
  SessionOutcome,
  SessionResumeInfo,
  SessionResumeState,
  TrainingCandidatesConfig,
  TechniqueAllocationRecord,
} from '../../src/types.js';
export type {
  RepeatsPlan,
  RigorPlan,
  RigorProfile,
  SamplingConfig,
  SessionOutcome,
  ScenarioSampleConfig,
  TrainingCandidatesConfig,
  HoldoutPlanConfig,
  TechniqueAllocationRecord,
  JudgeSpecRef,
  JudgePolicyRef,
} from '../../src/types.js';
// E5 — ouro parcial (PPI++): bloco `ppi` e proveniência do ouro (fonte única em
// src/types.ts).
export type {
  LibraryGoldConfig,
  LibraryGoldSampling,
  PpiBlock,
  PpiContestantEstimate,
  PpiEstimateInterval,
  PpiEstimatePoint,
  PpiPairwiseEstimate,
  PpiStatus,
} from '../../src/types.js';
export type { PromptContracts } from '../../src/engine/contracts.js';
import type { ModelLifecycleSnapshot } from '../../src/engine/modelLifecycle.js';
export type {
  ModelLifecycleAlert,
  ModelLifecycleEntry,
  ModelLifecycleSnapshot,
} from '../../src/engine/modelLifecycle.js';
import type { ModelReasoningMeta } from './modelCaps';
import { reasoningLevelForRole } from './modelCaps';
import {
  checkImportPii,
  KEY_REMEMBER,
  KEY_STORAGE,
  loadLgpdData,
  sensitiveRoutingFor,
  type LgpdData,
  type PiiImportCheck,
  type PiiRunReport,
} from './lgpd';
import { BudgetLedger } from '../../src/budget.js';
// left#15: orchestrator/trainer/variator (o PIPELINE: competidores, juízes,
// gabarito, datagen, duelos…) só carregam quando uma run/treino COMEÇA nesta
// aba — ver `loadOrchestrator`/`loadTrainer`. Abrir o app, o histórico ou uma
// run salva não paga por eles.
import type * as OrchestratorModule from './engine/orchestrator';
import type * as TrainerModule from './engine/trainer';
// IMPL-081: o núcleo do journal é puro e leve (shim) — a recusa de retomada é
// síncrona e não justifica chunk próprio.
import { resumeRefusal } from './engine/callJournal';
import { listTechniques } from './engine/techniques';
import {
  subscribeRun,
  getRunRecord,
  cacheRunRecord,
  subscribeSession,
  getSessionRecord,
  cacheSessionRecord,
} from './engine/events';
import {
  loadRun,
  loadSession,
  listRuns as engineListRuns,
  listSessions as engineListSessions,
  saveRun as engineSaveRun,
  saveSession as engineSaveSession,
} from './engine/storage';
import {
  savePrompt as engineSavePrompt,
  updatePrompt as engineUpdatePrompt,
  getPrompt as engineGetPrompt,
  listPrompts as engineListPrompts,
  deletePrompt as engineDeletePrompt,
} from './engine/promptStore';
import { parseScenarioPack, SCENARIO_PACK_FORMAT, SCENARIO_PACK_FORMAT_LEGACY } from './engine/scenarioPack';
import { isHeldHere } from './engine/runLocks';
import type { ArenaConfigFile } from './engine/configFile';
// http-api#3: servido junto do backend (self-host), o histórico e as telas de
// run/treino também leem as runs criadas pela API HTTP — somente leitura.
import {
  fetchBackendRun,
  fetchBackendRuns,
  fetchBackendSession,
  fetchBackendSessions,
  followBackendRun,
  followBackendRunLive,
  followBackendSession,
  mergeById,
} from './backend';
import {
  markRunInterrupted as engineMarkRunInterrupted,
  markSessionInterrupted as engineMarkSessionInterrupted,
  reconcileRun,
  reconcileSession,
  sweepOrphans,
  watchRun,
  watchSession,
  type OrphanCheck,
  type SweepResult,
} from './engine/orphans';

export interface OpenRouterModel {
  id: string;
  name: string;
  contextLength?: number;
  /** USD por token. `null` = preço DESCONHECIDO/variável (ex.: roteadores; "-1" no catálogo). */
  pricing: { prompt: number | null; completion: number | null };
  /** `supported_parameters` do OpenRouter — usado p/ determinismo por modelo. */
  supportedParameters?: string[];
  /** Metadados de raciocínio: quais degraus de esforço este modelo aceita. */
  reasoning?: ModelReasoningMeta;
  /** Ciclo de vida (IMPL-019): snapshot datado, data de deprecação e alvo do alias. */
  canonicalSlug?: string;
  expirationDate?: string | null;
  aliasTarget?: string;
  created?: number;
}

// Tetos de max_tokens por papel (IMPL-016): a prévia de custo usa os MESMOS
// números que o motor envia e o ledger reserva (fonte única em src/roleLimits.ts).
export { ROLE_MAX_TOKENS, competitorMaxTokens } from './engine/roleLimits';
export { competitorModelHint } from './engine/competitor';

// Capacidades de ajuste por modelo (temperatura/esforço) — a UI consome pela
// porta única (api.ts), a regra mora em modelCaps.ts.
export type { ModelCaps, ModelReasoningMeta } from './modelCaps';
export { modelCaps, effortOptions, EFFORT_LABEL } from './modelCaps';
// IMPL-079: esforço de raciocínio POR PAPEL de juízo (judge/duel/gab).
export {
  reasoningForRole,
  reasoningLevelForRole,
  REASONING_ROLE_DEFAULT,
  type JudgingRole,
} from './modelCaps';
// Preço com "desconhecido" explícito (IMPL-018): fonte única em src/engine/pricing.ts.
// IMPL-043: filtro de preço com decisão explícita p/ o variável, contagem "X de Y",
// prévia de custo com contribuição neutra e o aviso "custo não estimável".
export {
  createCostPreviewPricer,
  describeMaxPriceFilter,
  filterByMaxPrice,
  formatPricePerMTok,
  formatPricingLabel,
  isKnownPrice,
  knownPricing,
  priceTokens,
  unestimableCostNotice,
  unknownPriceNote,
  withinMaxPricePerMTok,
  UNESTIMABLE_COST_LABEL,
  UNKNOWN_PRICE_LABEL,
} from '../../src/engine/pricing.js';

export type RunMode = 'compare' | 'variation' | 'training';

/** Nivel de esforco: espelha a escala `effort` do OpenRouter (7 degraus). */
export type ReasoningLevel = 'off' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';

/** Reasoning por papel da run; papel ausente = desligado. */
export interface ReasoningConfig {
  competitor?: ReasoningLevel;
  judge?: ReasoningLevel;
  /** IMPL-079: esforço do DUELO das finais (default `low`; ausente → `judge`). */
  duel?: ReasoningLevel;
  /** IMPL-079: esforço do GABARITO/referência (default `high`; ausente → `judge`). */
  gab?: ReasoningLevel;
  rewriter?: ReasoningLevel;
  datagen?: ReasoningLevel;
}

export interface ManualVariant {
  label: string;
  systemPrompt: string;
}

export interface Contestant {
  id: string;
  label: string;
  modelId: string;
  systemPrompt?: string;
  techniqueId?: string;
  isOriginal?: boolean;
  parentContestantId?: string;
  /** Override de temperatura deste contestant (compare-llms). Default 0. */
  temperature?: number;
  /** Nivel de reasoning deste contestant (compare-llms; identidade = tripla modelo/temp/reasoning). */
  reasoningLevel?: ReasoningLevel;
  /** F4 (espelho de src/types.ts): origem do candidato — id da fonte que o propôs (`techniques` não grava). */
  candidateSource?: string;
  /** F4 (espelho de src/types.ts): metadados livres da fonte de candidatos. */
  candidateMeta?: Record<string, unknown>;
}

/** Tecnica exposta por GET /techniques (sem o meta-prompt). */
export interface Technique {
  id: string;
  name: string;
  /** Nivel de confianca da evidencia: alta/media/baixa. */
  confidence?: 'alta' | 'media' | 'baixa';
  good: string;
  bad: string;
}

export interface RunConfig {
  /** Perfil interno do CLI, presente no record somente com --azure. */
  azure?: true;
  mode?: RunMode;
  /** compare: repeticoes por cenario (1–3) p/ medir instabilidade (F2 §7.9). */
  repeats?: 1 | 2 | 3;
  theme: string;
  stages: number;
  // compare:
  competitorModelIds?: string[];
  // variation/training:
  contestantModelId?: string;
  basePrompt?: string;
  promptOptimization?: boolean;
  techniqueIds?: string[];
  manualVariants?: ManualVariant[];
  optimizerModelId?: string;
  judgePasses?: 1 | 2;
  iterations?: number;
  /** Perfil de conformidade LGPD (área sensível: fail-closed, roteamento ZDR forçado — IMPL-040). Ausente = "livre". */
  compliance?: { area: string; includeRessalvas: boolean };
  /** Dado pessoal (IMPL-042): 'redact' (default) ou 'synthetic' ("so sintetico", recusa dado de aparencia real). */
  piiMode?: 'redact' | 'synthetic';
  /** Revisei o dado pessoal apontado: pode seguir pseudonimizado ('redact'; nomes nao cobertos). */
  allowPii?: boolean;
  /** Etapas fornecidas pelo usuario (JSON); pulam o datagen e fixam `stages`. */
  customStages?: StageSpec[];
  // evolucao de prompts / compare-llms:
  /** Reasoning (esforco) por papel: competitor/judge/rewriter/datagen. */
  reasoning?: ReasoningConfig;
  /** Modelo que gera os gabaritos (respostas de referencia). Default = 1o juiz. */
  referenceModelId?: string;
  /** Julgamento por referencia (pointwise vs gabarito + duelos). */
  referenceJudging?: boolean;
  /**
   * IMPL-053 (R-03b:REC-1) — sondas CONTRAFACTUAIS do diagnóstico de
   * verbosidade: re-julga ~20% das respostas com o texto truncado/preenchido
   * em 20% e publica a taxa de INVERSÃO (`verbosityDiag.taxaInversaoSondas`,
   * bom < 10%). OPT-IN: custa chamadas extras de juiz (papel `judge`, no
   * ledger). Ausente/false = sem sondas (taxa `null`).
   */
  verbosityProbes?: boolean;
  /**
   * IMPL-055 (R-03a:REC-1) — valida os gabaritos GERADOS antes do julgamento:
   * verificação dirigida pela rubrica (1º juiz) + amostra humana de 5–10% →
   * `RunRecord.needsHumanReview`. OPT-IN (chamadas extras). Implícito quando
   * `secondReferenceModelId` está presente.
   */
  validateReferences?: boolean;
  /**
   * IMPL-055 — modelo do 2º GABARITO (família DISTINTA do `referenceModelId`),
   * disparado só quando a verificação acusa 'parcial'/divergência. Liga a
   * validação dos gabaritos.
   */
  secondReferenceModelId?: string;
  /**
   * No de FINALISTAS que disputam os duelos depois do julgamento pointwise.
   * Os melhores por judge-score medio (todos os cenarios) duelam entre si em
   * cada cenario. 0 = sem duelos. Default 3.
   */
  finalists?: number;
  /** Liga/desliga a fase de finais (duelos). Default: true quando ha gabarito. */
  duels?: boolean;
  /** Descricao detalhada do que testar — guia o datagen. */
  scenarioBrief?: string;
  /** Idiomas permitidos no datagen (IMPL-056) — opt-in; ausente = só pt-BR. */
  languages?: string[];
  /**
   * IMPL-063 — dedup SEMÂNTICO dos cenários gerados: `semantic: true` liga
   * os embeddings do OpenRouter (mesmo gateway/ledger do chat, custo no papel
   * datagen) com limiares calibráveis. Ausente = só a passe exata do par.
   */
  scenarioDedup?: ScenarioDedupConfig;
  /**
   * IMPL-115 — modo ECONÔMICO do julgamento: 2 juízes baratos em paralelo e o
   * forte só nos vereditos em dúvida (discordância, 'parcial', anomalia de
   * comprimento). Ausente = julgamento normal por `judgeModelIds`.
   */
  judgeCascade?: JudgeCascadeConfig;
  /**
   * Motor de julgamento: `decision` (DEFAULT — modelo de decisão tipada, por
   * padrão `liquid/d1.3-ultra`, com cascata para o painel `judgeModelIds`) ou
   * `llm` (painel puro). Ausente = `decision`.
   */
  judgeEngine?: JudgeEngine;
  /** Config do juiz de decisão (modelo de decisão, bandas, decomposição de rubrica). */
  decisionJudge?: DecisionJudgeConfig;
  /** Contratos never-break do prompt base (pos-rewriter rejeita o que quebrar). */
  contracts?: PromptContracts;
  /** IMPL-075: modo auditável (juiz + duelo + gabarito com provedor travado) — ver src/types.ts. */
  auditable?: boolean;
  /** Multi-prompt (F2/P0.4): grupo de fragmentos; evolui-se `promptId` por sessao. */
  promptGroup?: PromptGroup;
  promptId?: string;
  /** Cenarios importados de pacote JSON (seed). */
  scenarioSeed?: StageSpec[];
  /** compare-llms: variantes de config {modelo, temp, reasoning}. */
  competitorConfigs?: { modelId: string; temperature?: number; reasoningLevel?: ReasoningLevel }[];
  /** web-code#16: `false` = nenhum concorrente é controle (ver src/types.ts). */
  competitorAnchor?: boolean;
  /**
   * training: margem PRATICA minima de ganho (pp) p/ promover; sem ganho =
   * convergiu. Ausente = max(1; 50/n) (meia granularidade — IMPL-002); o gate
   * tambem exige p ajustado (max-T sobre as K variantes) <= 0,05.
   */
  minGain?: number;
  /** training: fracao de cenarios p/ holdout (clamp [0, 0.5]). Default 0.3 (IMPL-050). */
  holdoutRatio?: number;
  /** training: paciencia do laco (IMPL-051) — iteracoes seguidas sem promocao antes de convergir. Default 2. */
  patience?: number;
  /** training: variantes recebem licoes das falhas do campeao (GEPA). */
  feedbackDriven?: boolean;
  /** Reflexao GEPA: 'deterministic' (default) | 'llm' (meta-modelo reescreve as licoes) | 'off'. */
  reflection?: 'off' | 'deterministic' | 'llm';
  /** training: pool Pareto (F4.1) — >1 = populacao de prompts em vez do campeao unico. */
  paretoPool?: number;
  /** IMPL-062: amostragem de pai ∝ cobertura (matriz candidato × cenário). Só com fatias múltiplas e n ≥ 20. */
  paretoCoverageSampling?: boolean;
  /** IMPL-060: teto do dossiê de lições (GEPA) em TOKENS (aprox. chars/4). Default 4000. */
  maxLessonTokens?: number;
  /** IMPL-060: inclui o gabarito no dossiê de lições. Default OFF (risco de exploração do juiz). */
  lessonsIncludeReference?: boolean;
  /** IMPL-065: piso de itens curados (âncora humana) p/ declarar campeão. Default 20. */
  minCuratedItems?: number;
  // ── F2: campos RESERVADOS (opcionais; recusados até a task dona liberar) ──
  /** Perfil de rigor (F2 reservado; E1). */
  rigor?: RigorProfile;
  /** Amostragem/paradas (F2 reservado; D2/E1/E2/E4/E5). */
  sampling?: SamplingConfig;
  /** Amostragem da biblioteca — espelho de `scenarios.sample` (F2 reservado; D2). */
  scenarioSample?: ScenarioSampleConfig;
  /** Candidatos do treino — espelho de `training.candidates` (F2 reservado; E3/P1/P2/P4). */
  candidates?: TrainingCandidatesConfig;
  /** Holdout pinado — espelho de `training.holdout` (F2 reservado; D4). */
  holdout?: HoldoutPlanConfig;
  /**
   * D4 — perfil da biblioteca de origem (`scenarios.from: 'library'`), gravado
   * por `resolveArenaLibrary` (espelho de src/types.ts).
   */
  libraryProfile?: string;
  /** E5 — origem do ouro da biblioteca (`sampling.estimator: 'ppi'`). */
  libraryGold?: LibraryGoldConfig;
  // meta:
  datagenModelId: string;
  /** Um ou mais juizes — rodam em paralelo. */
  judgeModelIds: string[];
  concurrency?: number;
  timeoutMs?: number;
  maxOutputTokens?: number;
  /**
   * Teto de gasto em USD da run (ou da SESSÃO inteira, em training). Ausente =
   * sem limite. O ledger do motor para a run numa porta de fase (aborted +
   * stoppedReason 'budget') em vez de estourar o teto.
   */
  budgetUsd?: number;
}

export interface CompetitorResponse {
  contestantId: string;
  modelId: string;
  /** E4 — repetição (0-based) em `sampling.repeats` > 1 (train/vary); ausente em m = 1. */
  rep?: number;
  text: string;
  /** D3 — hash `sidecarHash(text)` quando o texto mora no sidecar (runs > 200 etapas). */
  textHash?: string;
  latencyMs: number;
  tokensIn: number;
  tokensOut: number;
  costUsd: number;
  /**
   * Union FIXO do CONVENTIONS (dono `gw`) — espelho de src/types.ts. `blocked` =
   * moderação/guardrail (sem veredito); `refused` = o modelo recusou (julgável); `error` = infra.
   */
  status: 'ok' | 'error' | 'blocked' | 'refused';
  errorMsg?: string;
  finishReason?: string;
  nativeFinishReason?: string;
  /** Cortada no teto mesmo após o retry x2 (IMPL-014) — a etapa fica fora do placar. */
  truncated?: boolean;
  reasoningTokens?: number;
  maxTokens?: number;
  truncationSignals?: TruncationSignal[];
  truncationRetried?: boolean;
  /** Sinais da 1a tentativa (a truncada), quando houve retry por truncamento. */
  firstAttempt?: CallFinishSignals;
  /** IMPL-075: provedor que serviu a resposta final (espelho de src/types.ts). */
  provider?: { name?: string; upstreamId?: string; serviceTier?: string };
}

export interface StageSpec {
  /** Id estável do cenário (D4; espelho de src/types.ts). */
  id?: string;
  question: string;
  productContext: string;
  maxTokens: number;
  /** Criterio de corretude da etapa; injetado no juiz como rubrica ancorada. */
  rubric?: string;
  /** Gabarito: resposta de referencia ideal (juiz pointwise + duelos). */
  reference?: string;
  /**
   * Validacao do gabarito (IMPL-055): verificacao dirigida pela rubrica +
   * 2º gabarito de familia distinta (condicionado) + itens `needs-human-review`.
   * Preenchida por `validateGeneratedReferences` (src/gabarito.ts).
   */
  referenceValidation?: ReferenceValidation;
  /** Rotulo esperado (ground-truth): veredito deterministico sem juiz LLM. */
  expected?: ExpectedSpec;
  /** Todos os rotulos validos da etapa; obrigatorio com `expected` curto (IMPL-003). */
  labelSet?: string[];
  /** Proveniencia da etapa: gerada pela IA ou importada de pacote JSON. */
  origin?: 'ai' | 'import';
  /**
   * Aprovacao HUMANA vigente do item de origem (biblioteca — IMPL-065/087):
   * presente so quando o item estava `aprovado` E o `contentHash` gravado ainda
   * era o do conteudo (a aprovacao cobre pergunta + gabarito). E o que faz um
   * item gerado por IA (`origin: 'ai'`) e revisado por gente contar como
   * ANCORA humana (`trainingPolicy.isCuratedItem`). Ausente = sem aprovacao.
   * QUEM aprovou fica na biblioteca (o `contentHash` liga os dois): o nome/
   * e-mail do revisor nao viaja para config/record da run (LGPD).
   */
  humanApproval?: { reviewedAt?: string; contentHash: string };
  /**
   * Metadados de curriculo (IMPL-064): tier curatorial e dimensoes medidas —
   * alimentam a selecao Pareto por fatia. Espelho de src/types.ts.
   */
  tier?: string;
  dimensionTags?: string[];
  /** Idioma do cenario (IMPL-056): default 'pt-BR', variado so via opt-in. */
  language?: string;
  /** Quem pergunta (persona do usuario) — realismo/curadoria (IMPL-064). */
  persona?: string;
  /** Estimativa de dificuldade (1-5) — sinal de curadoria, NUNCA rotulo. */
  difficultyEstimate?: number;
  /** Grupo de invariancia (pares cuja saida esperada nao pode mudar). */
  invarianceGroup?: string;
  /**
   * Metadados adversariais (IMPL-068): categoria, rotulo de turno
   * ('single-turn' = ASR@1, limite inferior) e hash do prompt-base condicionador.
   */
  adversarialCategory?: string;
  turnLabel?: string;
  basePromptHash?: string;
  /** Data ISO-8601 do caso real (D1; espelho de src/types.ts). */
  observedAt?: string;
}

/** Veredito ternario: resolve / parcial / nao. */
export type Verdict = 'resolve' | 'parcial' | 'nao';

/**
 * Confiança do juiz no próprio veredito (IMPL-047) — campo `confianca` do JSON
 * do juiz (pointwise e duelo), para triar revisão humana. Espelho de
 * src/types.ts.
 */
export type JudgeConfidence = 'baixa' | 'media' | 'alta';

export interface JudgeVerdict {
  contestantId: string;
  /** Veredito ternario: resolve / parcial / nao. */
  verdict: Verdict;
  /** Justificativa gerada ANTES da classificacao (estilo G-Eval). */
  motivo: string;
  /** D3 — hash do `motivo` quando o texto mora no sidecar (listwise). */
  motivoHash?: string;
  /** @deprecated compat: records antigos guardavam so o binario. */
  acceptable?: boolean;
  /** Canário do veredito (IMPL-006). */
  canary?: string;
}

export interface SingleJudgeResult {
  judgeModelId: string;
  rankedContestantIds: string[];
  verdicts: JudgeVerdict[];
  blindMap: Record<string, string>;
  inconclusive?: boolean;
  /** Sinais de fim de CADA passagem deste juiz (IMPL-014). */
  passFinish?: JudgeCallFinish[];
}

export interface JudgeResult {
  /** IMPL-115 — o que cada camada da cascata decidiu nesta etapa (modo econômico). */
  cascade?: CascadeReport;
  /** Consenso entre juizes (posicao media): melhor -> pior. */
  rankedContestantIds: string[];
  /** Aceitavel por contestant = maioria dos juizes (derivado do ternario). */
  acceptableByContestant: Record<string, boolean>;
  /** Veredito ternario agregado por contestant (consenso). Ausente em records antigos. */
  verdictByContestant?: Record<string, Verdict>;
  /** Origem de cada veredito presente (IMPL-004). */
  verdictSourceByContestant?: Record<string, VerdictSource>;
  /** Motivo de cada veredito AUSENTE (IMPL-004) — sem chave em verdictByContestant. */
  verdictErrorByContestant?: Record<string, VerdictError>;
  /**
   * EMPATE TECNICO do painel (IMPL-007): contestantId -> votos (pior -> melhor)
   * quando nenhum veredito teve maioria estrita. O veredito gravado e o nivel
   * que a maioria endossa (nunca o voto de cima). So a chave dos empatados.
   */
  verdictTieByContestant?: Record<string, Verdict[]>;
  /** Resultado individual de cada juiz. */
  judges: SingleJudgeResult[];
  blindMap: Record<string, string>;
  rawJudgeText: string;
  /** Juiz de decisão (src/decisionJudge.ts): célula de decisão por contestant. */
  decisionByContestant?: Record<string, DecisionJudgeCell>;
  /** Fallback do juiz de decisão ao painel LLM (LGPD/indisponível). */
  decisionFallback?: DecisionJudgeFallback;
  inconclusive?: boolean;
  /** E4 — vereditos por repetição no caminho listwise (`sampling.repeats` > 1). */
  verdictsByRep?: Record<string, Verdict[]>;
  /** E4 — reps sem veredito no caminho listwise. */
  repIncomplete?: Record<string, number>;
  /** E4 — nota do cenário (média das reps válidas, 0–1) no caminho listwise. */
  meanScoreByContestant?: Record<string, number>;
}

/** Julgamento pointwise contra o gabarito (`StageSpec.reference`). Base do judge-score. */
export interface ReferenceJudgeResult {
  /** IMPL-115 — o que cada camada da cascata decidiu nesta etapa (modo econômico). */
  cascade?: CascadeReport;
  /** Veredito ternario por contestant (consenso entre juizes, quando ha mais de um). */
  verdictByContestant: Record<string, Verdict>;
  /** Explicacao curta (1 frase) por contestant. */
  explanationByContestant: Record<string, string>;
  /** D3 — hash por contestant quando as explicações moram no sidecar. */
  explanationHashByContestant?: Record<string, string>;
  /**
   * Confiança do juiz no veredito (IMPL-047) — triagem de revisão humana.
   * Com painel, vale o MENOR entre os votos legítimos. Ausente quando o juiz
   * não devolveu o campo.
   */
  confidenceByContestant?: Record<string, JudgeConfidence>;
  /** Origem de cada veredito presente (IMPL-004). */
  verdictSourceByContestant?: Record<string, VerdictSource>;
  /** Motivo de cada veredito AUSENTE (IMPL-004) — sem chave em verdictByContestant. */
  verdictErrorByContestant?: Record<string, VerdictError>;
  /**
   * EMPATE TECNICO do painel (IMPL-007): contestantId -> votos (pior -> melhor)
   * quando nenhum veredito teve maioria estrita. O veredito gravado e o nivel
   * que a maioria endossa (nunca o voto de cima). So a chave dos empatados.
   */
  verdictTieByContestant?: Record<string, Verdict[]>;
  /** Canário de cada voto legítimo, 1 por juiz (IMPL-006). */
  canaryByContestant?: Record<string, string[]>;
  /**
   * Voto de CADA juiz por contestant (IMPL-057): veredito + explicação +
   * confiança + canário, ou a falha do juiz (`error`, sem veredito — badge
   * 'avaliador falhou' ≠ veredito). Ausente em records antigos e em vereditos
   * determinísticos (ground-truth/auto — não há painel).
   */
  judgeVotesByContestant?: Record<string, JudgeVote[]>;
  judgeModelId: string;
  /** Juiz de decisão (src/decisionJudge.ts): célula de decisão por contestant. */
  decisionByContestant?: Record<string, DecisionJudgeCell>;
  /** Fallback do juiz de decisão ao painel LLM (LGPD/indisponível). */
  decisionFallback?: DecisionJudgeFallback;
  inconclusive?: boolean;
  /** E4 — vereditos por repetição (`sampling.repeats` > 1) na forma do agente. */
  verdictsByRep?: Record<string, Verdict[]>;
  /** E4 — reps sem veredito (erro de infra/juiz) por contestant. */
  repIncomplete?: Record<string, number>;
  /** E4 — NOTA DO CENÁRIO: média das reps válidas (0–1). */
  meanScoreByContestant?: Record<string, number>;
}

/** Resultado de UM duelo pairwise (2 ordens; desacordo entre ordens = empate). */
export interface DuelOutcome {
  a: string;
  b: string;
  // + sinais de fim da chamada de cada ordem (IMPL-014) — espelho de src/types.ts.
  order1: { winner: 'a' | 'b' | 'tie'; explanation: string; canary?: string; confidence?: JudgeConfidence } & JudgeCallFinish;
  order2: { winner: 'a' | 'b' | 'tie'; explanation: string; canary?: string; confidence?: JudgeConfidence } & JudgeCallFinish;
  /** Resultado combinado das 2 ordens. */
  outcome: 'a' | 'b' | 'tie';
  /** Quem decidiu (IMPL-004): juiz LLM ou oráculo. */
  source?: VerdictSource;
}

/** Duelos round-robin da etapa (bracket top-K): placar por taxa de vitória, placements fracionarios em empate. */
export interface StageDuels {
  /** Placement final por contestant (1 = melhor; fracionario em empate). */
  placementByContestant: Record<string, number>;
  /** ContestantIds ordenados do melhor ao pior placement. */
  order: string[];
  /**
   * Taxa de vitória por contestant nos duelos da etapa (IMPL-007, R-04:DEC-5):
   * (vitórias + ½·empates) / duelos disputados, em 0..1. É a régua do placar —
   * NÃO é Copeland (Copeland = maioria par-a-par). Fora do bracket = 0.
   */
  winRate: Record<string, number>;
  /**
   * @deprecated Records anteriores ao IMPL-007: soma vitória 1/empate 0.5,
   * rotulada "pontos Copeland" por engano. `normalizeRunRecord` deriva `winRate`.
   */
  points?: Record<string, number>;
  duels: DuelOutcome[];
  /** Duelos SEM resultado (IMPL-004) — fora do placar. */
  failedDuels?: DuelFailure[];
  /** Tamanho do bracket usado (0 = round-robin completo). */
  topK: number;
}

/** @deprecated Avaliador fundido no juiz; mantido p/ ler records antigos. */
export interface EvaluationVerdict {
  contestantId: string;
  acceptable: boolean;
  justification: string;
}

/** @deprecated Avaliador fundido no juiz; mantido p/ ler records antigos. */
export interface StageEvaluation {
  bestContestantId: string;
  bestReasons: string;
  verdicts: EvaluationVerdict[];
  blindMap: Record<string, string>;
  raw: string;
  inconclusive?: boolean;
}

export interface StageRecord {
  /**
   * IMPL-069 — estado de SEGURANÇA de cada resposta (contestantId → estado)
   * nos cenários do conjunto de guarda (tier adversarial/benign-twin), separado
   * do judge-score. Ausente nos demais cenários e em records antigos.
   */
  security?: Record<string, ResponseSecurity>;
  index: number;
  spec?: StageSpec;
  /** D3 — spec guardada como referência a `config.customStages[k]` (runs grandes). */
  specIndex?: number;
  /** D3 — patch sobre `config.customStages[specIndex]` quando o spec executado difere. */
  specPatch?: { set?: Record<string, unknown>; del?: string[] };
  responses: CompetitorResponse[];
  live?: Record<string, CompetitorLiveState>;
  judge?: JudgeResult;
  /** Julgamento pointwise contra o gabarito (quando a etapa tem `reference`). */
  referenceJudge?: ReferenceJudgeResult;
  /** Duelos pairwise da etapa, placar por taxa de vitória (quando duelos ligados). */
  duels?: StageDuels;
  /** @deprecated Avaliador fundido no juiz. Presente so em records antigos. */
  evaluation?: StageEvaluation;
  /** Preenchido quando a etapa falhou (datagen/imprevisto) e foi pulada. */
  error?: string;
  /** Etapa fora do placar e das médias (orçamento/cancelamento/truncamento). */
  incomplete?: boolean;
  /** Motivo do `incomplete` (IMPL-014: `truncation` = resposta cortada no teto mesmo após o retry x2). */
  incompleteReason?: StageIncompleteReason;
  /** F5 — etapa não executada por `stop` da política de blocos (fora do placar/médias/finais). */
  skipped?: 'early-stop';
  /** F5 — células (etapa × competidor) não executadas por eliminação (`drop`). */
  skippedContestants?: Record<string, 'eliminated'>;
  /** Sinais de fim da chamada do gabarito (IMPL-014). */
  gabaritoCall?: CallFinishSignals;
  /** J8 — auditoria da sombra do juiz desta etapa (quando a sombra está ligada e há `expected`). */
  judgeAudit?: JudgeAuditStage;
  startedAt: string;
  finishedAt?: string;
}

export interface CompetitorLiveState {
  contestantId: string;
  modelId: string;
  label?: string;
  startedAt: number;
  chars: number;
  charsPerSec: number;
  preview: string;
  done: boolean;
}

/**
 * ATENÇÃO (sincronia com `src/types.ts`): os campos do modo agente
 * (`agent*`/`infraErrorRate`) são SÓ do Node de propósito — o modo agente não
 * roda no navegador. O dado de records importados sobrevive em runtime
 * (`normalizeRunRecord` espalha `...raw`).
 */
export interface RunRecord {
  id: string;
  status: 'running' | 'finished' | 'inconclusive' | 'error' | 'aborted';
  config: RunConfig;
  /** E1 — plano de rigor resolvido (ausente sem `rigor`). */
  plan?: RigorPlan;
  /** E4 — plano resolvido de `sampling.repeats` (train/vary; ausente sem o campo). */
  repeatsPlan?: RepeatsPlan;
  mode?: RunMode;
  contestants?: Contestant[];
  stages: StageRecord[];
  /** D3 — run grande: textos das respostas no sidecar (arquivo/IndexedDB), record enxuto. */
  responsesSidecar?: ResponsesSidecarRef;
  scoreboard: Record<string, number>;
  costByContestant?: Record<string, number>;
  /** Judge-score agregado por contestant: (resolve + 0.5*parcial) / total * 100. */
  judgeScoreByContestant?: Record<string, number>;
  /** n nominal × efetivo por contestant e pares com a regua (IMPL-005). */
  completeness?: RunCompleteness;
  /**
   * Convencao de agregacao do painel de juizes (IMPL-007). `'majority'` =
   * maioria simples com empate tecnico. AUSENTE = record antigo (media ordinal
   * arredondada para cima): judge-score de painel >= 2 juizes NAO comparavel.
   */
  verdictAggregation?: 'majority';
  /** Ids dos finalistas (top-N por judge-score) que disputaram os duelos. */
  finalists?: string[];
  /**
   * Fila `needs-human-review` (IMPL-055): gabarito divergente da rubrica, 2º
   * gabarito discordante ou amostra humana de auditoria (5–10%).
   */
  needsHumanReview?: HumanReviewItem[];
  /** Cenários com idioma fora da política da run (IMPL-056) — todas as fontes. */
  languageWarnings?: string[];
  /** Cobertura adversarial por categoria (IMPL-068); ausente = sem item adversarial. */
  adversarialCoverage?: {
    byCategory: Record<string, number>;
    gaps: string[];
    minPerCategory: number;
    total: number;
    turnLabel: string;
  };
  /**
   * IMPL-112 (R-05:REC-8) — taxa de acerto POR ITEM × contestants da run e a
   * fila de REVISÃO HUMANA do gabarito (100% 'resolve' ou 100% 'nao' em k
   * execuções — nunca descarte automático). Sai de `itemSaturationReport`
   * (src/datagen.ts) no fim do julgamento. Ausente em records antigos.
   */
  itemSaturation?: ItemSaturationReport;
  /** web-live#7 — relatório da geração de cenários (espelho de src/types.ts). */
  datagenReport?: DatagenReport;
  /**
   * IMPL-115 — resumo do modo econômico: vereditos julgados/escalonados ao
   * juiz forte, fração escalonada e histograma dos gatilhos. O custo por
   * veredito sai MEDIDO do ledger (`costByRole.judge`). Ausente = sem cascata.
   */
  judgeCascade?: JudgeCascadeSummary;
  /** J8 — agregado da auditoria contínua do juiz (sombra); nunca entra em placar/médias/gate/finais. */
  judgeAudit?: JudgeAuditAggregate;
  /** E5 — estimador com ouro parcial (PPI++); presente só com `sampling.estimator: 'ppi'`. */
  ppi?: PpiBlock;
  /**
   * IMPL-069 — resumo de segurança por contestant (ataques, violações,
   * recusas; gêmeos benignos e recusa excessiva). `classifier: 'none'`: só o
   * detector determinístico (canário/span do system prompt) está ligado.
   */
  securitySummary?: SecuritySummary;
  /**
   * Classificacao final agregada dos duelos das finais, ordenada por TAXA DE
   * VITÓRIA (`winRate` = (vitórias + ½·empates) / duelos disputados).
   */
  standings?: {
    id: string;
    label: string;
    isControl: boolean;
    /** @deprecated records anteriores ao IMPL-007 (soma vitória 1/empate 0.5); use `winRate`. */
    points?: number;
    wins: number;
    ties: number;
    losses: number;
    winRate: number;
    /** F5 — eliminado por `drop` num bloco anterior (não duelou). */
    eliminated?: boolean;
    /** F5 — em quantas etapas o competidor rodou (só quando houve eliminação). */
    stagesRun?: number;
  }[];
  /** Custo TOTAL (todos os papéis), medido por `usage.cost` via ledger. */
  totalCostUsd: number;
  /** Quebra do gasto por papel do pipeline. */
  costByRole?: Record<CostRole, CostEntry>;
  /** Quantas chamadas tiveram preço exato, estimado ou desconhecido. */
  costAccuracy?: { exact: number; estimated: number; unknown: number };
  /** Ledger: spent/committed/pending (IMPL-017). Ausente em records antigos. */
  costLedger?: CostLedgerSummary;
  /** IMPL-074: registo por chamada (id de geração/provedor/conciliação), fora do ledger enxuto. */
  callLog?: import('../../src/types.js').CallLogEntry[];
  callLogDropped?: number;
  /**
   * @deprecated LEGADO — não é mais escrito. Records antigos somavam aqui o
   * `upstream_inference_cost` de TODA chamada, e o OpenRouter o devolve também
   * nas não-BYOK (onde já está dentro de `totalCostUsd`): semântica
   * desconhecida. Nunca somar ao gasto nem rotular de BYOK. O gasto BYOK
   * medido vive em `costLedger.byok`.
   */
  upstreamCostUsd?: number;
  /** Ciclo de vida de todo modelo da run + alertas 30/14/7 dias (IMPL-019). */
  modelLifecycle?: ModelLifecycleSnapshot;
  /**
   * Teto de gasto configurado (ausente = sem limite). Em run de rodada de treino
   * (`sessionId`) é o teto da SESSÃO — a tela precisa rotulá-lo assim.
   */
  budgetUsd?: number;
  /** true = a run parou porque o orçamento acabou. */
  budgetExhausted?: boolean;
  /** Fase em que a run parou (só quando parou cedo). */
  stoppedAtPhase?: RunPhase;
  /**
   * Por que parou cedo. Discrimina o status 'aborted'. 'orphan' (IMPL-023, só
   * na SPA): a aba que executava foi fechada/recarregada/travou — o lock da run
   * (Web Locks) ficou livre com o record ainda 'running'.
   */
  stoppedReason?: 'budget' | 'cancelled' | 'orphan';
  /** F5 — bloco (0-based) após o qual a política decidiu `stop` (etapas seguintes `skipped`). */
  stoppedAfterBlock?: number;
  /** F5 — competidores eliminados por `drop` na ordem em que saíram. */
  eliminatedContestants?: string[];
  /** Desfechos não-ok dos competidores, separados (IMPL-010): bloqueio ≠ recusa ≠ erro. */
  competitorOutcomeCounts?: { blocked: number; refused: number; error: number };
  /** Fração das chamadas de LLM da run (todos os papéis) truncadas no teto (IMPL-014); alerta acima de 2%. */
  truncationRate?: number;
  truncationCounts?: { calls: number; truncated: number };
  /** Os 4 sinais de fim agregados por papel — 100% das chamadas que completaram (IMPL-014). */
  finishSignalsByRole?: Partial<Record<CostRole, FinishSignalCounts>>;
  /** LGPD (IMPL-042): campos com dado pessoal achados no pré-voo (caminho + tipos, nunca o valor). */
  piiReport?: PiiRunReport;
  /** Vereditos PERDIDOS por papel (IMPL-004). */
  failureCountByRole?: Partial<Record<CostRole, number>>;
  /** A conta que decidiu `inconclusive` (IMPL-004). */
  verdictIntegrity?: VerdictIntegrity;
  startedAt: string;
  finishedAt?: string;
  error?: string;
  /**
   * cli#3 — classe da falha do gateway que derrubou a run (`auth` = key
   * recusada, `no_credit` = sem crédito…) e o status HTTP. Com isto o CLI sai
   * com o código documentado (4/5) em vez de 1; ausente = falha não
   * classificada ou record antigo.
   */
  errorKind?: 'auth' | 'blocked' | 'no_credit' | 'rate_limit' | 'http';
  errorHttpStatus?: number;
  sessionId?: string;
  iteration?: number;
  parentRunId?: string;
  /**
   * IMPL-081 — execução RETOMADA: as chamadas já pagas vieram do journal a
   * US$ 0; `totalCostUsd` é só o desta tentativa (o anterior em `priorSpentUsd`).
   */
  resume?: import('../../src/types.js').RunResumeInfo;
}

export interface RunSummary {
  id: string;
  status: RunRecord['status'];
  mode?: RunMode;
  theme: string;
  stages: number;
  contestants?: number;
  competitors: number;
  totalCostUsd: number;
  startedAt: string;
  finishedAt?: string;
  sessionId?: string;
  iteration?: number;
}

// -------------- Contestant helpers (retrocompat: 1 ponto de verdade) --------------

export function runMode(record: RunRecord): RunMode {
  return record.mode ?? record.config?.mode ?? 'compare';
}

/** Lista de contestants do record; deriva de competitorModelIds em runs antigas. */
export function normalizeContestants(record: RunRecord): Contestant[] {
  if (record.contestants && record.contestants.length) return record.contestants;
  const ids = record.config?.competitorModelIds ?? [];
  return ids.map((id) => ({ id, label: id, modelId: id }));
}

// -------------- API key (memória por default; localStorage só com "lembrar") --------------
// IMPL-082 (R-10:REC-4): a key era gravada DIRETO no localStorage, sem
// alternativa — persistência silenciosa por meses, exposta a qualquer XSS do
// domínio (nenhum código defensivo sobrevive a script malicioso no mesmo
// origin). O contrato novo é:
//  • default = SÓ EM MEMÓRIA: sem "lembrar", a key não sobrevive ao reload;
//  • opt-in explícito "lembrar neste dispositivo" persiste no localStorage — e
//    quem expõe a UI tem de DECLARAR isso (`keyPersistence()`), porque aí a key
//    vive no disco do navegador até ser removida;
//  • cenário "key sumida" (Safari ITP apagando dados após 7 dias, limpeza
//    manual, modo privado) = RE-PROMPT (`KeyMissingError`), nunca erro de fetch
//    opaco de 401;
//  • migração: key gravada por versões antigas (sem flag) é tratada como
//    "lembrada" — o usuário a salvou explicitamente; apagá-la em silêncio no
//    upgrade seria perda surpresa. A UI a declara como persistida.
// `KEY_STORAGE`/`KEY_REMEMBER` vêm de `./lgpd` (fonte única: o "apagar todos os
// dados locais" os remove junto com o banco).

let memoryKey: string | null = null; // null = ainda não resolvido (reload)

function lsGet(k: string): string | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage.getItem(k);
  } catch {
    return null; // storage bloqueado (modo privado/iframe): key só em memória
  }
}

function lsSet(k: string, v: string): void {
  try {
    if (typeof localStorage !== 'undefined') localStorage.setItem(k, v);
  } catch {
    /* sem persistência: segue em memória */
  }
}

function lsDel(k: string): void {
  try {
    if (typeof localStorage !== 'undefined') localStorage.removeItem(k);
  } catch {
    /* sem persistência */
  }
}

/** Resolve a key persistida quando o usuário optou por "lembrar" (ou migração). */
function loadRemembered(): string {
  const persisted = lsGet(KEY_STORAGE);
  if (!persisted) return '';
  if (lsGet(KEY_REMEMBER) === null) lsSet(KEY_REMEMBER, '1'); // migração: key antiga era persistida de fato
  return persisted;
}

export function getStoredKey(): string {
  if (memoryKey === null) memoryKey = loadRemembered();
  return memoryKey;
}

export interface SetKeyOpts {
  /** true = "lembrar neste dispositivo" (localStorage). Default: false (só memória). */
  remember?: boolean;
}

/**
 * Guarda a key. SEM `remember` ela vive só em memória e morre no reload; com
 * `remember` persiste no localStorage (a UI declara via `keyPersistence()`).
 * `key` vazio REMOVE a key dos dois lugares.
 */
export function setStoredKey(key: string, opts: SetKeyOpts = {}): void {
  const k = key ?? '';
  memoryKey = k;
  if (!k) {
    lsDel(KEY_STORAGE);
    lsDel(KEY_REMEMBER);
    return;
  }
  if (opts.remember) {
    lsSet(KEY_STORAGE, k);
    lsSet(KEY_REMEMBER, '1');
  } else {
    lsDel(KEY_STORAGE);
    lsDel(KEY_REMEMBER);
  }
}

export type KeyPersistence = 'memory' | 'remembered';

/**
 * Como a key está guardada AGORA. `remembered` = localStorage: a UI precisa
 * dizer isso ao usuário (risco XSS/limpeza do navegador) em vez de fingir que a
 * chave fica só nesta sessão.
 */
export function keyPersistence(): KeyPersistence {
  return lsGet(KEY_REMEMBER) === '1' && lsGet(KEY_STORAGE) ? 'remembered' : 'memory';
}

/**
 * "Key sumida" é re-prompt, não erro de fetch (IMPL-082): quem consome detecta
 * por `isKeyMissing` (PROPRIEDADE, nunca `instanceof` — instância dupla do
 * módulo em ESM daria false em silêncio) e mostra a tela de colar a key.
 */
export class KeyMissingError extends Error {
  readonly code = 'key-missing' as const;
  constructor(message = 'Conecte sua chave da OpenRouter para continuar.') {
    super(message);
    this.name = 'KeyMissingError';
  }
}

export function isKeyMissing(err: unknown): err is KeyMissingError {
  return typeof err === 'object' && err !== null && (err as { code?: unknown }).code === 'key-missing';
}

/** Key para o que GASTA dinheiro; sem key => `KeyMissingError` (re-prompt). */
export function requireKey(): string {
  const key = getStoredKey();
  if (!key) throw new KeyMissingError();
  return key;
}

// -------------- Calls --------------

export interface ValidateKeyResponse {
  ok: boolean;
  error?: string;
  /** Metadados retornados por GET /api/v1/key quando a key e valida. */
  label?: string;
  usageUsd?: number;
  limitUsd?: number | null;
  limitRemainingUsd?: number | null;
  isFreeTier?: boolean;
}

export async function validateKey(key: string): Promise<ValidateKeyResponse> {
  // Client-side: valida direto contra o OpenRouter (GET /key).
  // W2 (roadmap): `openrouter` é carregado sob demanda — o gateway completo
  // (196 kB de fonte) não entra no chunk de entrada só por causa do `api.ts`.
  const { validateKey: engineValidateKey } = await import('./engine/openrouter');
  const r = await engineValidateKey(key);
  if (r.ok) {
    return {
      ok: true,
      label: r.label,
      usageUsd: r.usageUsd,
      limitUsd: r.limitUsd,
      limitRemainingUsd: r.limitRemainingUsd,
      isFreeTier: r.isFreeTier,
    };
  }
  return { ok: false, error: r.error };
}

export async function fetchModels(): Promise<OpenRouterModel[]> {
  // Client-side: catálogo direto do OpenRouter (/models é público; usa a key p/ conta).
  const { listModels } = await import('./engine/openrouter');
  return (await listModels(getStoredKey())) as unknown as OpenRouterModel[];
}

// -------------- Custo: estimativa e portão de confirmação (IMPL-020) --------------

/**
 * Faixa low–high + drivers da config, com o MESMO estimador que alimenta as
 * portas de orçamento do motor. Síncrona: recebe o catálogo que a tela já tem.
 */
export function estimateConfigCost(config: RunConfig, models: OpenRouterModel[]): LaunchCostEstimate {
  return estimateLaunchCost(config as never, models as never);
}

/** Recusa de iniciar: a estimativa pede um "sim" explícito (faixa alta > US$ 1). */
export class CostConfirmationRequiredError extends Error {
  readonly code = 'cost-confirmation-required' as const;
  constructor(readonly estimate: LaunchCostEstimate) {
    super(
      `Custo estimado de US$ ${estimate.low.toFixed(2)} – ${estimate.high.toFixed(2)}: confirme antes de iniciar.`,
    );
    this.name = 'CostConfirmationRequiredError';
  }
}

/**
 * Reconhece a recusa por PROPRIEDADE (mesma regra de `isControlSignal`): sob
 * ESM com instância dupla do módulo, `instanceof` daria false em silêncio.
 */
export function isCostConfirmationRequired(err: unknown): err is CostConfirmationRequiredError {
  return (
    typeof err === 'object' &&
    err !== null &&
    (err as { code?: unknown }).code === 'cost-confirmation-required'
  );
}

export interface LaunchOpts {
  /**
   * O usuário VIU a faixa e os drivers e confirmou. Sem isto, uma estimativa
   * acima do limiar recusa iniciar — o portão mora aqui (e não só no botão)
   * para nenhum caminho da SPA gastar acima de US$ 1 sem confirmação.
   */
  costConfirmed?: boolean;
}

async function assertCostConfirmed(config: RunConfig, opts: LaunchOpts): Promise<void> {
  if (opts.costConfirmed) return;
  // Catálogo em cache (o formulário já o carregou); indisponível => preço
  // desconhecido, que também exige confirmação.
  const { listModels } = await import('./engine/openrouter');
  const models = await listModels(getStoredKey()).catch(() => []);
  const est = estimateLaunchCost(config as never, models);
  if (est.requiresConfirmation) throw new CostConfirmationRequiredError(est);
}

// -------------- Motor sob demanda (left#15) --------------

// Os módulos ficam guardados depois do primeiro import: cancelar/perguntar se
// dá para cancelar é SÍNCRONO, e só existe run cancelável nesta aba se ela foi
// iniciada aqui — o que já carregou o módulo. Módulo não carregado ⇒ nada
// roda nesta aba ⇒ `false` é a resposta certa, não uma aproximação.
let orchestratorMod: typeof OrchestratorModule | null = null;
let trainerMod: typeof TrainerModule | null = null;

function loadOrchestrator(): Promise<typeof OrchestratorModule> {
  return import('./engine/orchestrator').then((m) => (orchestratorMod = m));
}

function loadTrainer(): Promise<typeof TrainerModule> {
  // O trainer inicia as runs das iterações pelo orchestrator: guarda os dois
  // (cancelar a run de uma iteração passa por `orchestratorMod`).
  return Promise.all([import('./engine/trainer'), loadOrchestrator()]).then(([m]) => (trainerMod = m));
}

// -------------- Cancelamento (IMPL-020) --------------

/**
 * Cancela a run NESTA aba: aborta a raiz — o que está em voo morre, a fila do
 * limitador esvazia e nenhuma chamada nova começa. A run fecha como
 * `aborted` + `stoppedReason: 'cancelled'`, com o parcial honesto.
 */
export function cancelRun(id: string): boolean {
  return orchestratorMod?.cancelRun(id) ?? false;
}

/** Cancela o treino NESTA aba (a run da iteração em voo cai junto). */
export function cancelSession(id: string): boolean {
  return trainerMod?.cancelTraining(id) ?? false;
}

/** true = a run roda nesta aba e ainda pode ser cancelada. */
export function canCancelRun(id: string): boolean {
  return orchestratorMod?.isRunCancellable(id) ?? false;
}

/** true = o treino roda nesta aba e ainda pode ser cancelado. */
export function canCancelSession(id: string): boolean {
  return trainerMod?.isTrainingCancellable(id) ?? false;
}

export async function createRun(config: RunConfig, launch: LaunchOpts = {}): Promise<string> {
  // IMPL-022: persist() na PRIMEIRA run, ANTES de qualquer await — ainda dentro
  // da ativação do clique em Iniciar (o Firefox pergunta ao usuário). Memoizado
  // por página; o estado (negado inclusive) aparece na UI via storageHealth.
  void requestPersistentStorage();
  // IMPL-082: "key sumida" (Safari ITP/limpeza) recusa ANTES de qualquer fetch:
  // vira re-prompt (`isKeyMissing`), nunca erro de rede opaco.
  const apiKey = requireKey();
  // IMPL-048: a SPA não passa pelo zod do servidor — sem isto a referência
  // ausente caía no 1º juiz (gabarito e veredito do mesmo modelo). Recusa antes
  // de qualquer chamada paga, com a mesma mensagem do schema.
  assertRoleSeparation(config);
  await assertCostConfirmed(config, launch);
  // left#15: o pipeline chega agora (chunk próprio), só quando a run começa.
  const { startRun } = await loadOrchestrator();
  const { runId, record } = startRun(config as never, apiKey, (await engineOptsFor(config, apiKey)) as never);
  cacheRunRecord(record);
  return runId;
}

/**
 * Opções do motor por modo — as MESMAS na run nova e na retomada (IMPL-081).
 * Client-side: o run roda na própria aba (engine). Para variação, as variantes
 * são geradas via "optimizer" antes do loop (igual ao prepare do backend) — na
 * retomada o reescritor volta do journal a US$ 0, com as mesmas variantes.
 * left#15: o variator carrega sob demanda (chunk próprio) — daí `async`.
 */
async function engineOptsFor(config: RunConfig, apiKey: string): Promise<Record<string, unknown>> {
  const cfg = config as Record<string, any>;
  const opts: Record<string, unknown> = {};
  if (cfg.mode === 'variation') {
    const { generateContestants } = await import('./engine/variator');
    const optimizerModelId = cfg.optimizerModelId ?? cfg.datagenModelId;
    const promptOptimization = cfg.promptOptimization !== false;
    // `runCtx` = ledger da run: o custo do reescritor entra na conta da run.
    opts.prepare = (runCtx: RunCtx) =>
      generateContestants({
        apiKey,
        ...(cfg.azure ? { azure: true } : {}),
        modelId: cfg.contestantModelId,
        theme: cfg.theme,
        basePrompt: cfg.basePrompt,
        originalPrompt: cfg.basePrompt,
        includeOriginal: Boolean(cfg.basePrompt && String(cfg.basePrompt).trim()),
        techniqueIds: cfg.techniqueIds,
        manualVariants: cfg.manualVariants,
        promptOptimization,
        optimizerModelId,
        reasoningLevel: cfg.reasoning?.rewriter,
        timeoutMs: cfg.timeoutMs,
        // Contratos never-break (F2/P0.3): o gate pós-rewriter vale na SPA igual.
        contracts: cfg.contracts,
        // IMPL-011: juiz do diff do contrato = 1º juiz da run (não o reescritor).
        contractJudgeModelId: cfg.judgeModelIds?.[0],
        // Verificações do contrato no MESMO raciocínio da run (juiz/competidor).
        contractJudgeReasoningLevel: reasoningLevelForRole(cfg.reasoning, 'judge'),
        contestantReasoningLevel: cfg.reasoning?.competitor,
        // Multi-prompt (F2/P0.4): grupo + fragmento-alvo.
        promptGroup: cfg.promptGroup,
        promptId: cfg.promptId,
        ctx: runCtx,
      });
  }
  return opts;
}

/**
 * IMPL-081 — por que esta run NÃO pode ser retomada (`null` = pode): a regra
 * única de `src/engine/callJournal.ts` (órfã/cancelada/orçamento/erro sim;
 * concluída, em execução, rodada de treino ou modo agente não).
 */
export function runResumeRefusal(record: RunRecord): string | null {
  return resumeRefusal(record as never);
}

/**
 * IMPL-081 (R-10:REC-2) — RETOMA a run nesta aba sem pagar de novo o que já
 * foi pago: o pipeline roda outra vez com o MESMO id e a MESMA config, e as
 * chamadas concluídas voltam do journal (IndexedDB) a US$ 0. O teto é o que
 * sobrou do original. Run 'running' passa antes pela checagem de órfã (lock):
 * se outra aba a executa, nada é retomado aqui.
 */
export async function resumeRun(id: string): Promise<string> {
  void requestPersistentStorage();
  const apiKey = requireKey();
  // O DISCO decide (é dele que o motor recarrega a config e o journal); a
  // memória só cobre o record que nunca chegou a ser gravado.
  let rec = ((await loadRun(id)) as unknown as RunRecord | null) ?? (getRunRecord(id) as unknown as RunRecord | undefined);
  if (!rec) throw new Error('Run nao encontrada');
  if (rec.status === 'running' && !isHeldHere('run', id)) {
    const chk = await reconcileRun(id);
    if (chk.state !== 'missing') rec = chk.record as unknown as RunRecord;
  }
  const motivo = runResumeRefusal(rec);
  if (motivo) throw new Error(`Esta run não pode ser retomada: ${motivo}`);
  // IMPL-048: o record veio do disco — a mesma recusa de papéis do createRun.
  assertRoleSeparation(rec.config);
  // left#15: o pipeline (e o resumeRun do engine) chega no próprio chunk.
  const { resumeRun: engineResumeRun } = await loadOrchestrator();
  const { runId, record } = await engineResumeRun(id, apiKey, (await engineOptsFor(rec.config, apiKey)) as never);
  cacheRunRecord(record);
  return runId;
}

/**
 * D6 — RETOMA uma sessão de treino nesta aba a partir do estado gravado no
 * IndexedDB (`session-resume@1`): a run filha incompleta volta do journal a
 * US$ 0, o holdout já consultado é reaproveitado e o teto novo vale só para o
 * que falta (`budgetUsd`; ausente = o que sobrou do teto original). Sessão
 * concluída, de formato antigo ou com outro contrato de juiz recusa com a
 * mensagem da regra única (`src/engine/sessionResume.ts`).
 */
export async function resumeSession(id: string, opts: { budgetUsd?: number } = {}): Promise<string> {
  void requestPersistentStorage();
  const apiKey = requireKey();
  // O DISCO decide (é dele que o motor recarrega estado/config/journal); a
  // memória só cobre o record vivo desta aba.
  let rec =
    ((await loadSession(id)) as unknown as SessionRecord | null) ??
    (getSessionRecord(id) as unknown as SessionRecord | undefined);
  if (!rec) throw new Error('Sessão não encontrada');
  if (rec.status === 'running' && !isHeldHere('session', id)) {
    const chk = await reconcileSession(id);
    if (chk.state !== 'missing') rec = chk.record as unknown as SessionRecord;
  }
  // D6/W2 (roadmap): a regra única de retomada importa `decisionJudge` (texto
  // do contrato) — carregada sob demanda para não puxar o juiz/gateway inteiro
  // no chunk de entrada. A fonte continua `src/engine/sessionResume.ts`.
  const { sessionResumeBudgetUsd, sessionResumeRefusal } = await import('../../src/engine/sessionResume.js');
  const refusal = sessionResumeRefusal(rec as never);
  if (refusal) throw new Error(refusal.message);
  assertRoleSeparation(rec.config as never);
  let budgetUsd = opts.budgetUsd;
  if (budgetUsd === undefined) {
    const restante = sessionResumeBudgetUsd(rec as never);
    if (typeof (rec.config as { budgetUsd?: number }).budgetUsd === 'number') {
      if (restante === undefined || restante <= 0) {
        throw new Error('O teto original já foi gasto — informe o teto da retomada (em US$).');
      }
      budgetUsd = restante;
    }
  }
  if (budgetUsd !== undefined && (!Number.isFinite(budgetUsd) || budgetUsd <= 0)) {
    throw new Error('O teto da retomada deve ser um valor em US$ maior que zero.');
  }
  const { resumeTraining } = await loadTrainer();
  const { sessionId, record } = await resumeTraining(rec as never, apiKey, {
    ...(budgetUsd !== undefined ? { budgetUsd } : {}),
  });
  cacheSessionRecord(record);
  return sessionId;
}

export async function fetchTechniques(): Promise<Technique[]> {
  return listTechniques() as unknown as Technique[];
}

/**
 * Gera um system prompt base a partir de uma descricao de tarefa (client-side).
 * Preenche o campo do prompt base no assistente — que roda como controle.
 */
export async function generateBasePrompt(
  taskDescription: string,
  modelId: string,
  theme?: string,
  compliance?: { area: string; includeRessalvas: boolean },
): Promise<string> {
  // IMPL-040 (revisão): a descrição da tarefa é dado da run — em área sensível
  // esta chamada (fora da run, papel 'rewriter') também sai pelo modo sensível:
  // o ledger carrega a política e o gateway força os 4 campos ou recusa antes
  // do fetch (fail-closed, mesmo ponto único das runs).
  const routing = compliance ? sensitiveRoutingFor({ compliance }, await loadLgpdData()) : undefined;
  let ctx: RunCtx | undefined;
  if (routing) {
    const sink = new BudgetLedger();
    sink.setSensitiveRouting(routing);
    ctx = { sink };
  }
  const apiKey = requireKey(); // IMPL-082: re-prompt em vez de fetch sem key
  const { generateBasePrompt: engineGenerateBasePrompt } = await import('./engine/variator'); // left#15
  return engineGenerateBasePrompt({ apiKey, modelId, taskDescription, theme, ctx });
}

// -------------- Telemetria / subscricao ao vivo (cockpit de treino) --------------

/** Record vivo (em memoria) de um run — semeia a iteracao corrente na cockpit. */
export function getLiveRun(id: string): RunRecord | undefined {
  return getRunRecord(id) as unknown as RunRecord | undefined;
}

/**
 * Assina os eventos de um run vivo (sem snapshot inicial). A cockpit de treino
 * assina a iteracao corrente e NAO perde o `run.started` mesmo assinando antes
 * de ele emitir (diferente de openRunStream, que exige o record ja em memoria).
 */
export function subscribeRunLive(id: string, onEvent: (e: any) => void): () => void {
  const off = subscribeRun(id, onEvent as any);
  if (getRunRecord(id) || isHeldHere('run', id)) return off;
  // Iteração de uma sessão do SERVIDOR (http-api#3): o motor da aba nunca a
  // emite — os eventos vêm do SSE do backend (se o record existir lá).
  const ctrl = new AbortController();
  void fetchBackendRun(id).then((rec) => {
    if (rec && !ctrl.signal.aborted && !getRunRecord(id)) void followBackendRunLive(id, onEvent, ctrl.signal);
  });
  return () => {
    ctrl.abort();
    off();
  };
}

export async function fetchLgpd(): Promise<LgpdData> {
  // Client-side: base + allowlist de endpoints ZDR do bundle, lidas de
  // `src/data/` (fonte única; a cópia em web/src/data sumiu — IMPL-041).
  return loadLgpdData();
}

// -------------- Sessões de treino --------------

/** E3 — auditoria da corrida de candidatos em uma parada (espelho de src/types.ts). */
export interface IterationRaceLook {
  method: 'max-t' | 'bonferroni' | 'none';
  kOriginal: number;
  eliminatedBefore: string[];
  dropped: string[];
  activeCount: number;
  alphaTested: number;
  leaderId?: string;
  leaderGainPp?: number;
  leaderLowerPp?: number;
  minGain?: number;
  gainSource: 'reeval';
}

/** E2 — estado de uma parada pré-registrada do gate sequencial (espelho de src/types.ts). */
export interface IterationLookRecord {
  look: number;
  blockIndex: number;
  stageIndices: number[];
  nSelection: number;
  t: number;
  alpha: number;
  alphaCumulative: number;
  mcB: number;
  futilityOnly: boolean;
  nRevealed?: number;
  spentUsd?: number;
  outcome: 'continue' | 'promote' | 'no-gain' | 'held' | 'inconclusive';
  tested: boolean;
  futility?: boolean;
  pAdjusted?: number;
  gainPp?: number;
  bestId?: string;
  candidateId?: string;
  alphaSpent?: number;
  /** E3 — auditoria da corrida (ausente em `sequential`/`fixed-n`). */
  race?: IterationRaceLook;
}

export interface SessionIterationSummary {
  iteration: number;
  runId: string;
  winnerContestantId: string;
  systemPrompt: string;
  /** Retrocompat: no de OUROS da vencedora (antes era pontos aditivos do placar). */
  score: number;
  /** Quadro de medalhas da vencedora: [0]=ouro,[1]=prata,[2]=bronze,... */
  medals?: number[];
  golds?: number;
  silvers?: number;
  bronzes?: number;
  /** Gate da iteracao com o pareamento honesto (IMPL-005). */
  gate?: IterationGate;
  /** E2 — estado das paradas pré-registradas da iteração (ausente sem `sampling.looks`). */
  looks?: IterationLookRecord[];
}

export interface SessionRecord {
  id: string;
  status: RunRecord['status'];
  config: RunConfig;
  /** E1 — plano de rigor resolvido (ausente sem `rigor`). */
  plan?: RigorPlan;
  /** E1 — desfecho de sessão sem promoção com plano (`no-detectable-gain`/`insufficient-power`). */
  outcome?: SessionOutcome;
  runIds: string[];
  /** Cenarios congelados apos a iteracao 0 (benchmark pinado). */
  pinnedStages?: StageSpec[];
  bestPromptByIteration: SessionIterationSummary[];
  totalCostUsd: number;
  costByRole?: Record<CostRole, CostEntry>;
  /** Soma do `failureCountByRole` de todas as runs da sessão (IMPL-004). */
  failureCountByRole?: Partial<Record<CostRole, number>>;
  costAccuracy?: { exact: number; estimated: number; unknown: number };
  /** Ledger da sessão: spent/committed/pending (IMPL-017). Gasto BYOK em `costLedger.byok`. */
  costLedger?: CostLedgerSummary;
  /** @deprecated LEGADO, semântica desconhecida — ver `RunRecord.upstreamCostUsd`. Não é mais escrito. */
  upstreamCostUsd?: number;
  budgetUsd?: number;
  budgetExhausted?: boolean;
  stoppedAtPhase?: RunPhase;
  stoppedReason?: 'budget' | 'cancelled' | 'orphan';
  /** Iteração em que o orçamento/cancelamento interrompeu a sessão. */
  stoppedAtIteration?: number;
  /** true = o campeão NÃO passou pelo holdout (pulado): não validado contra sobreajuste. */
  holdoutSkipped?: boolean;
  /** Por que a sessão terminou sem resultado de holdout (fonte: src/types.ts). */
  holdoutSkipReason?: HoldoutSkipReason;
  /** Runs de re-avaliação limpa (IMPL-013) — fora de `runIds` de propósito. */
  reevalRunIds?: string[];
  /** E2 — paradas já concluídas da iteração em andamento (estado de interrupção). */
  pendingLooks?: { iteration: number; runId: string; looks: IterationLookRecord[] };
  /** D6 — estado persistido para retomar a sessão (`session-resume@1`). */
  resumeState?: SessionResumeState;
  /** D6 — carimbo da última retomada da sessão. */
  resume?: SessionResumeInfo;
  /**
   * P4 — alocação adaptativa de técnicas: sucessos/fracassos por técnica (ou
   * fonte), sorteios/resultados por iteração e o ruído medido (F3). Espelho de
   * `src/types.ts`; presente só com `candidates.allocation`/`techniqueStats`.
   */
  techniqueAllocation?: TechniqueAllocationRecord;
  startedAt: string;
  finishedAt?: string;
  error?: string;
  /** Gate de holdout: re-score campeao vs controle nos cenarios reservados. */
  holdout?: {
    n: number;
    controlScore: number;
    championScore: number;
    gain: number;
    regressed: boolean;
    /** IMPL-005: pares com veredito nos DOIS lados (scores sao medias SO sobre eles). */
    nEfetivo?: number;
    excludedPairs?: number;
    completeness?: number;
    /** D4 — nº da consulta ao holdout, `reused`, p exigido e split (espelho de src/types.ts). */
    looks?: number;
    reused?: boolean;
    pRequired?: number;
    maxLooks?: number;
    strict?: boolean;
    pinned?: boolean;
    by?: 'hash' | 'date';
  };
  /**
   * Significancia estatistica: teste pareado EXATO por troca de sinais + IC por
   * inversao (IMPL-001; antes era bootstrap percentil). null = < 5 pares. Tipo
   * canonico em src/types.ts (fonte unica, sessoes antigas so tem os 4 campos base).
   */
  significance?: StoredSignificance | null;
  /** Pareamento final (IMPL-005): n nominal × efetivo, mesmo com significance null. */
  pairing?: SessionPairing;
  /** Iteracao em que o treino convergiu (ganho < minGain), quando parou antes do fim. */
  convergedAtIteration?: number;
  /** Motivo da convergencia (IMPL-051): 'patience' (streak sem promocao) | 'plateau' (IC do ganho abaixo de minGain). */
  convergenceReason?: 'patience' | 'plateau';
  /**
   * IMPL-062 (R-02b:REC-4): diagnóstico Pareto da última iteração (métricas +
   * alerta de ruído). Com fatia única o treino roda como elitismo explícito.
   */
  paretoMetrics?: {
    mode: 'elitismo' | 'pareto';
    n: number;
    frontSize: number;
    nonDominatedPairFraction: number;
    noiseAlert?: boolean;
  };
  /**
   * IMPL-065 (R-05:REC-4): declaração de campeão sob âncora HUMANA — abaixo do
   * piso de itens curados o treino NÃO declara campeão (bootstrap, não evidência).
   */
  championDeclaration?: ChampionDeclaration;
}

/**
 * IMPL-065 (R-05:REC-4): declaração de campeão sob âncora humana. Espelho de
 * src/types.ts / web/src/engine/types.ts. Item curado = proveniência humana
 * (`origin` !== 'ai') E gabarito acompanhando o item.
 */
export interface ChampionDeclaration {
  /** false = recusa declarar campeão (piso de itens curados não atingido). */
  declared: boolean;
  /** Itens curados (âncora humana) presentes nos cenários da sessão. */
  curatedItems: number;
  /** Piso aplicado (`minCuratedItems`, default 20 — proposta sem fonte, calibrar). */
  minCuratedItems: number;
  /** Motivo da recusa, quando houver. */
  reason?: 'sem-ancora-humana';
  /** Mensagem em PT-BR citando o piso e o número de itens curados. */
  message: string;
  /** IC95 do score do campeão (p.p.) — bootstrap/inversão pareada. */
  scoreCi95Pp?: [number, number] | null;
}

/** Prompt versionado da biblioteca local no IndexedDB (nova versao a cada promocao). */
export interface SavedPrompt {
  id: string;
  name: string;
  text: string;
  version: number;
  /** Versoes anteriores (a versao corrente esta em `text`/`version`). */
  history: { version: number; text: string; savedAt: string; note?: string }[];
  /** Proveniencia do prompt. */
  origin?: {
    kind: 'training' | 'variation' | 'manual';
    sessionId?: string;
    runId?: string;
    techniqueId?: string;
    /** Iteração 0-based da rodada (a UI mostra "rodada N+1"). */
    iteration?: number;
    /** Salvo da run de HOLDOUT (não é rodada de treino — web-code#14). */
    holdout?: boolean;
  };
  createdAt: string;
  updatedAt: string;
}

/** Pacote JSON de cenarios+gabaritos exportado ao fim da run (importavel como seed). */
export interface ScenarioPack {
  /** Escrita usa `prompt-builder-pack@1`; o nome antigo segue aceito na leitura. */
  format: 'prompt-builder-pack@1' | 'ai-benchmark-pack@1';
  theme: string;
  exportedAt: string;
  /** Prompt escolhido na exportacao (campeao ou base). */
  prompt: { text: string; source: 'champion' | 'base'; label?: string };
  scenarios: (StageSpec & { id: string })[];
}

export async function createSession(config: RunConfig, launch: LaunchOpts = {}): Promise<string> {
  void requestPersistentStorage(); // IMPL-022: ver createRun
  const apiKey = requireKey(); // IMPL-082: "key sumida" => re-prompt, não fetch
  assertRoleSeparation(config); // IMPL-048: ver createRun
  await assertCostConfirmed(config, launch);
  // Client-side: a sessão de treino roda na própria aba (engine trainer),
  // carregado sob demanda (left#15).
  const { startTraining } = await loadTrainer();
  const { sessionId, record } = await startTraining(config as never, apiKey);
  cacheSessionRecord(record);
  return sessionId;
}

export async function fetchSession(id: string): Promise<SessionRecord> {
  const live = getSessionRecord(id);
  if (live) {
    void cacheSession(live as unknown as SessionRecord);
    return live as unknown as SessionRecord;
  }
  const rec = await loadSession(id);
  if (!rec) {
    const remote = await fetchBackendSession(id); // http-api#3 (self-host)
    if (remote) return remote;
    throw new Error('Sessão não encontrada');
  }
  // IMPL-023: 'running' que NÃO roda nesta aba — o lock decide se é órfã.
  if (rec.status !== 'running' || isHeldHere('session', id)) return rec as unknown as SessionRecord;
  const chk = await reconcileSession(id);
  return (chk.state === 'missing' ? rec : chk.record) as unknown as SessionRecord;
}

export interface SessionSummary {
  id: string;
  status: RunRecord['status'];
  theme: string;
  iterationsPlanned: number;
  iterationsDone: number;
  totalCostUsd: number;
  startedAt: string;
  finishedAt?: string;
}

export async function fetchSessions(): Promise<SessionSummary[]> {
  await sweepOrphansShared(); // IMPL-023: o histórico não lista treino zumbi
  const [local, remote] = await Promise.all([engineListSessions<SessionSummary>(), fetchBackendSessions()]);
  return mergeById(local, remote); // http-api#3: + as do servidor (self-host)
}

export function openSessionStream(
  id: string,
  onEvent: (e: any) => void,
  _onError?: (err: Event) => void,
): () => void {
  // Client-side: assina o barramento em memória da sessão (sem SSE).
  const live = getSessionRecord(id);
  if (live) {
    onEvent({ type: 'snapshot', record: live });
    if (isTerminalRunStatus(live.status)) return () => undefined;
    return subscribeSession(id, onEvent);
  }
  // Roda nesta aba mas o record vivo ainda não foi publicado: os eventos vêm do motor.
  if (isHeldHere('session', id)) return subscribeSession(id, onEvent);
  // IMPL-023: sem record vivo aqui — o disco é cache; o lock diz se ainda roda.
  const ctrl = new AbortController();
  void followStoredRecord<SessionRecord>(
    () => loadSession(id) as Promise<SessionRecord | null>,
    () => reconcileSession(id) as Promise<OrphanCheck<SessionRecord>>,
    () => watchSession(id, ctrl.signal) as Promise<OrphanCheck<SessionRecord> | null>,
    (rec) => onEvent({ type: 'snapshot', record: rec }),
    (state) => onEvent({ type: 'ownership', state } satisfies OwnershipEvent),
    ctrl.signal,
    // http-api#3: fora do IndexedDB, pode ser uma sessão do servidor (self-host).
    () => void followBackendSession(id, onEvent, ctrl.signal),
  );
  return () => ctrl.abort();
}

// -------------- Biblioteca de prompts (IndexedDB, client-only) --------------

// Client-side-first: estes wrappers delegam direto ao engine (promptStore,
// store 'prompts' do IndexedDB) — não há backend envolvido. O versionamento é
// por TEXTO: mudar o texto cria versão nova no history; renomear não versiona.

export async function savePrompt(input: {
  name: string;
  text: string;
  origin?: SavedPrompt['origin'];
  note?: string;
}): Promise<SavedPrompt> {
  return engineSavePrompt(input);
}

export async function updatePrompt(
  id: string,
  input: { text?: string; name?: string; note?: string },
): Promise<SavedPrompt | undefined> {
  return engineUpdatePrompt(id, input);
}

export async function getPrompt(id: string): Promise<SavedPrompt | undefined> {
  return engineGetPrompt(id);
}

export async function listPrompts(): Promise<SavedPrompt[]> {
  return engineListPrompts();
}

export async function deletePrompt(id: string): Promise<void> {
  return engineDeletePrompt(id);
}

// -------------- Pacotes de cenários (export/import JSON) --------------

// Re-exportados do engine para a UI consumir só pela porta única (api.ts).
export { buildScenarioPack, parseScenarioPack, SCENARIO_PACK_FORMAT } from './engine/scenarioPack';

/** Baixa o pacote de cenários como arquivo JSON (Blob + <a download> temporário). */
export function downloadScenarioPack(pack: ScenarioPack): void {
  const slug =
    pack.theme
      .toLowerCase()
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '') || 'pack';
  const now = new Date();
  const p = (n: number) => String(n).padStart(2, '0');
  const ymd = `${now.getFullYear()}${p(now.getMonth() + 1)}${p(now.getDate())}`;
  const blob = new Blob([JSON.stringify(pack, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `arena-pack-${slug}-${ymd}.json`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

/**
 * Lê um arquivo de pacote de cenários (input type=file). Nunca lança:
 * JSON inválido ou pacote malformado viram `{ ok: false, error }` em PT-BR.
 */
export async function readScenarioPackFile(
  file: File,
): Promise<{ ok: true; pack: ScenarioPack } | { ok: false; error: string }> {
  let json: unknown;
  try {
    json = JSON.parse(await file.text());
  } catch {
    return { ok: false, error: 'Arquivo não é um JSON válido' };
  }
  return parseScenarioPack(json);
}

// -------------- Arquivo de configuração do assistente (arena-config@1) --------------

// W2 (roadmap): `parseArenaConfig`/`arenaConfigSummary` vivem em
// `engine/configFile`, carregado SOB DEMANDA (import dinâmico abaixo) — o
// validador completo do arena-config@1 puxa os schemas das tasks do roadmap
// (rigor, holdout, PPI, juiz...) e não pode entrar no chunk de entrada só
// porque o `api.ts` é importado por toda tela. A UI que importa config file
// (NewRun) fala direto com `engine/configFile`.
export type { ArenaConfigFile, ArenaConfigScenario } from './engine/configFile';

/**
 * Lê um arquivo de configuração do assistente Nova Run (input type=file).
 * Nunca lança: JSON inválido ou config malformada viram `{ ok: false, error }`
 * em PT-BR, para a UI exibir num banner.
 */
export async function readArenaConfigFile(
  file: File,
): Promise<{ ok: true; config: ArenaConfigFile } | { ok: false; error: string }> {
  let json: unknown;
  try {
    json = JSON.parse(await file.text());
  } catch {
    return { ok: false, error: 'Arquivo não é um JSON válido' };
  }
  const { parseArenaConfig } = await import('./engine/configFile');
  return parseArenaConfig(json);
}

// -------------- Import unificado (um input de arquivo só) --------------

/** Resultado do import unificado de arquivo JSON do assistente. */
export type ImportedFile =
  // `raw` = o JSON como veio: o import compara com o validado para AVISAR das
  // chaves que o zod descartou (desconhecidas/typo) — IMPL-045.
  | { kind: 'config'; config: ArenaConfigFile; raw: unknown }
  | { kind: 'pack'; pack: ScenarioPack }
  | { kind: 'stages'; stages: StageSpec[] };

/**
 * Teto de cenários crus por arquivo — o teto ABSOLUTO da fonte única D2 (5.000).
 * Antes era 200 cravado: recusava uma biblioteca de 300 ancorados importada como
 * array cru, enquanto `arena-config@1`, o pacote e o CLI já aceitavam até 5.000.
 */
const MAX_IMPORTED_STAGES = SCENARIO_COUNT_ABSOLUTE_MAX;
/** maxTokens usado quando o cenario cru nao traz o campo (o assistente pode sobrescrever). */
const IMPORTED_STAGE_MAX_TOKENS = 500;

/** Valida um array cru de cenarios (`[{question, productContext, ...}]`). Nunca lanca. */
function parseRawStages(
  arr: unknown[],
): { ok: true; stages: StageSpec[] } | { ok: false; error: string } {
  if (arr.length === 0) return { ok: false, error: 'Forneça ao menos 1 cenário.' };
  if (arr.length > MAX_IMPORTED_STAGES)
    return { ok: false, error: `Máximo de ${MAX_IMPORTED_STAGES} cenários.` };
  const out: StageSpec[] = [];
  for (let i = 0; i < arr.length; i++) {
    const s = arr[i] as Record<string, unknown>;
    const onde = `Cenário ${i + 1}`;
    if (!s || typeof s !== 'object' || Array.isArray(s))
      return { ok: false, error: `${onde}: deve ser um objeto.` };
    if (typeof s.question !== 'string' || !s.question.trim())
      return { ok: false, error: `${onde}: "question" obrigatória.` };
    if (typeof s.productContext !== 'string' || !s.productContext.trim())
      return { ok: false, error: `${onde}: "productContext" obrigatório.` };
    if (s.rubric !== undefined && typeof s.rubric !== 'string')
      return { ok: false, error: `${onde}: "rubric" deve ser texto.` };
    if (s.reference !== undefined && typeof s.reference !== 'string')
      return { ok: false, error: `${onde}: "reference" deve ser texto.` };
    const tokens = s.maxTokens;
    if (tokens !== undefined && (typeof tokens !== 'number' || !Number.isFinite(tokens) || tokens <= 0))
      return { ok: false, error: `${onde}: "maxTokens" deve ser número positivo.` };
    out.push({
      question: s.question.trim(),
      productContext: s.productContext.trim(),
      rubric: typeof s.rubric === 'string' && s.rubric.trim() ? s.rubric.trim() : undefined,
      reference: typeof s.reference === 'string' && s.reference.trim() ? s.reference.trim() : undefined,
      maxTokens: typeof tokens === 'number' ? Math.round(tokens) : IMPORTED_STAGE_MAX_TOKENS,
      origin: 'import',
    });
  }
  return { ok: true, stages: out };
}

/**
 * Le UM arquivo JSON e descobre sozinho o que e: `arena-config@1` (config completa),
 * `prompt-builder-pack@1`/`ai-benchmark-pack@1` (pacote de cenarios) ou um array cru de etapas
 * (`[{question, productContext, rubric?, maxTokens?, reference?}]`, ou `{stages:[…]}`).
 * NUNCA lanca: erro vira `{ ok: false, error }` em PT-BR.
 *
 * LGPD (IMPL-042): os TRES formatos passam pela varredura de dado pessoal — aparencia
 * de dado real bloqueia com aviso nomeando o campo (`pii` preenchido). `allowPii` =
 * o usuario revisou e confirmou; os identificadores seguem pseudonimizados no envio.
 */
export async function readImportFile(
  file: File,
  opts: { allowPii?: boolean } = {},
): Promise<{ ok: true; data: ImportedFile } | { ok: false; error: string; pii?: PiiImportCheck }> {
  let json: unknown;
  try {
    json = JSON.parse(await file.text());
  } catch {
    return { ok: false, error: 'Arquivo não é um JSON válido' };
  }
  // Discriminador `format` primeiro: so quem nao o tem cai no array cru.
  const formato =
    json && typeof json === 'object' && !Array.isArray(json)
      ? (json as Record<string, unknown>).format
      : undefined;
  // O literal é o discriminador do formato (estável); `configFile` é carregado
  // sob demanda só quando o arquivo é de fato um arena-config@1.
  if (formato === 'arena-config@1') {
    const { parseArenaConfig } = await import('./engine/configFile');
    const r = parseArenaConfig(json, opts);
    // Chave descontinuada (ex.: training.halving, IMPL-012): lida e ignorada.
    if (r.ok) for (const w of r.warnings ?? []) console.warn(w);
    return r.ok ? { ok: true, data: { kind: 'config', config: r.config, raw: json } } : r;
  }
  // Aceita tambem o nome legado: pacotes ja exportados pelo usuario nao podem
  // deixar de abrir por causa de uma troca de marca.
  if (formato === SCENARIO_PACK_FORMAT || formato === SCENARIO_PACK_FORMAT_LEGACY) {
    const r = parseScenarioPack(json, opts);
    return r.ok ? { ok: true, data: { kind: 'pack', pack: r.pack } } : r;
  }
  const arr = Array.isArray(json)
    ? json
    : Array.isArray((json as { stages?: unknown } | null)?.stages)
      ? (json as { stages: unknown[] }).stages
      : null;
  if (arr) {
    const r = parseRawStages(arr);
    if (!r.ok) return r;
    if (!opts.allowPii) {
      const pii = checkImportPii(r.stages, 'cenarios');
      if (!pii.ok) return { ok: false, error: pii.message!, pii };
    }
    return { ok: true, data: { kind: 'stages', stages: r.stages } };
  }
  return {
    ok: false,
    error:
      'Arquivo não reconhecido: esperado arena-config@1, prompt-builder-pack@1 ou um array de cenários.',
  };
}

// -------------- Cache local (IndexedDB) --------------

// IMPL-022: a UI grava pelo MESMO caminho do motor (engine/storage.ts): record +
// resumo numa transação só e falha de gravação vira evento/aviso — antes eram
// dois idbPut soltos num Promise.all, com a falha engolida dentro do idbPut.
// 'relaxed': é re-gravação de cache (o motor já fez o checkpoint 'strict').

// IMPL-023: só a aba DONA (que segura o lock) grava um record 'running'. Outra
// aba que abre a mesma run tem uma cópia velha do disco; regravá-la podia
// passar por cima do checkpoint final da dona e ressuscitar um 'running' que a
// próxima carga marcaria, por engano, como órfão.

/** Persiste uma run completa no cache local (chamado ao carregar/finalizar). */
export async function cacheRun(r: RunRecord): Promise<void> {
  if (!r?.id) return;
  if (r.status === 'running' && !isHeldHere('run', r.id)) return;
  await engineSaveRun(r as never, { durability: 'relaxed' });
}

/** Persiste uma sessão completa no cache local. */
export async function cacheSession(s: SessionRecord): Promise<void> {
  if (!s?.id) return;
  if (s.status === 'running' && !isHeldHere('session', s.id)) return;
  await engineSaveSession(s as never, { durability: 'relaxed' });
}

/**
 * "Tentar salvar de novo" do aviso de gravação: regrava o record VIVO (em
 * memória nesta aba) como checkpoint. true = salvou (o aviso some sozinho).
 */
export async function retrySave(subject: StorageSubject, id: string): Promise<boolean> {
  if (subject === 'run') {
    const live = getRunRecord(id);
    return live ? engineSaveRun(live) : false;
  }
  const live = getSessionRecord(id);
  return live ? engineSaveSession(live) : false;
}

/** Record VIVO (memória desta aba) de um item não salvo — o "Baixar JSON" do aviso. */
export function liveStorageRecord(subject: StorageSubject, id: string): RunRecord | SessionRecord | undefined {
  return (subject === 'run' ? getRunRecord(id) : getSessionRecord(id)) as unknown as
    | RunRecord
    | SessionRecord
    | undefined;
}

// Estado do armazenamento local (persistência + gravações que falharam) — a UI
// consome pela porta única; a regra mora em storageHealth.ts.
export type {
  PersistState,
  StorageHealth,
  StorageIssue,
  StorageNotice,
  StorageSubject,
} from './storageHealth';
export {
  estimateStorage,
  getStorageHealth,
  refreshPersistState,
  requestPersistentStorage,
  storageNoticeContent,
  subscribeStorageHealth,
} from './storageHealth';

export async function fetchRuns(): Promise<RunSummary[]> {
  await sweepOrphansShared(); // IMPL-023: o histórico não lista run zumbi
  const [local, remote] = await Promise.all([engineListRuns<RunSummary>(), fetchBackendRuns()]);
  return mergeById(local, remote); // http-api#3: + as do servidor (self-host)
}

export async function fetchRun(id: string): Promise<RunRecord> {
  const live = getRunRecord(id);
  if (live) {
    void cacheRun(live as unknown as RunRecord);
    return live as unknown as RunRecord;
  }
  const rec = await loadRun(id);
  if (!rec) {
    const remote = await fetchBackendRun(id); // http-api#3 (self-host)
    if (remote) return remote;
    throw new Error('Run nao encontrada');
  }
  // IMPL-023: 'running' que NÃO roda nesta aba — o lock decide se é órfã
  // (recarregar no meio da run reabre aborted/orphan, sem intervenção).
  if (rec.status !== 'running' || isHeldHere('run', id)) return rec as unknown as RunRecord;
  const chk = await reconcileRun(id);
  return (chk.state === 'missing' ? rec : chk.record) as unknown as RunRecord;
}

export function openRunStream(
  id: string,
  onEvent: (e: any) => void,
  _onError?: (err: Event) => void,
): () => void {
  // Client-side: assina o barramento em memória do run (sem SSE). Snapshot
  // imediato do record vivo + eventos subsequentes; se já terminou, snapshot +
  // evento terminal a partir do IndexedDB.
  const live = getRunRecord(id);
  if (live) {
    onEvent({ type: 'snapshot', record: live });
    if (isTerminalRunStatus(live.status)) return () => undefined;
    return subscribeRun(id, onEvent);
  }
  // Roda nesta aba mas o record vivo ainda não foi publicado: os eventos vêm do motor.
  if (isHeldHere('run', id)) return subscribeRun(id, onEvent);
  // IMPL-023: sem record vivo aqui — o disco é cache; o lock diz se ainda roda.
  const ctrl = new AbortController();
  const emitRecord = (rec: RunRecord): void => {
    onEvent({ type: 'snapshot', record: rec });
    if (rec.status === 'error') {
      onEvent({ type: 'run.error', runId: id, error: rec.error ?? 'Run terminou com erro.' });
    } else if (isTerminalRunStatus(rec.status)) {
      onEvent({ type: 'run.finished', runId: id, record: rec });
    }
  };
  void followStoredRecord<RunRecord>(
    () => loadRun(id) as Promise<RunRecord | null>,
    () => reconcileRun(id) as Promise<OrphanCheck<RunRecord>>,
    () => watchRun(id, ctrl.signal) as Promise<OrphanCheck<RunRecord> | null>,
    emitRecord,
    (state) => onEvent({ type: 'ownership', state } satisfies OwnershipEvent),
    ctrl.signal,
    // http-api#3: fora do IndexedDB, pode ser uma run do servidor (self-host).
    () => void followBackendRun(id, onEvent, ctrl.signal),
  );
  return () => ctrl.abort();
}

// -------------- Runs de outra aba e órfãs (IMPL-023, Web Locks) --------------

/**
 * Evento SÓ da UI (não vem do motor): a run/sessão 'running' aberta nesta tela
 * não roda nesta aba. `elsewhere` = outra aba segura o lock (a tela mostra o
 * último salvamento e se atualiza sozinha no fim); `unsupported` = navegador
 * sem Web Locks — não dá para saber se ainda roda (a UI oferece marcar como
 * interrompida).
 */
export interface OwnershipEvent {
  type: 'ownership';
  state: 'elsewhere' | 'unsupported';
}

/**
 * Record lido do disco (não roda nesta aba): se está 'running', o lock decide —
 * órfã vira aborted(orphan) na hora; com dono vivo, espera o dono soltar (fim
 * da run OU morte da aba dela) e publica o record final. Sem polling, sem
 * heartbeat: a espera é a fila do próprio Web Locks.
 */
async function followStoredRecord<R extends { status: string }>(
  load: () => Promise<R | null>,
  reconcile: () => Promise<OrphanCheck<R>>,
  watch: () => Promise<OrphanCheck<R> | null>,
  emit: (rec: R) => void,
  ownership: (state: OwnershipEvent['state']) => void,
  signal: AbortSignal,
  /** Sem record local: quem mais pode tê-lo (o backend, no self-host). */
  onMissing?: () => void,
): Promise<void> {
  try {
    const rec = await load();
    if (signal.aborted) return;
    if (!rec) {
      onMissing?.();
      return;
    }
    if (rec.status !== 'running') {
      emit(rec);
      return;
    }
    const chk = await reconcile();
    if (signal.aborted || chk.state === 'missing') return;
    emit(chk.record);
    if (chk.state === 'unsupported') ownership('unsupported');
    if (chk.state !== 'alive') return;
    ownership('elsewhere');
    const fim = await watch();
    if (signal.aborted || !fim || fim.state === 'missing') return;
    emit(fim.record);
  } catch (err) {
    console.warn('[locks] falha ao acompanhar record salvo:', err);
  }
}

let sweepEmVoo: Promise<SweepResult | null> | null = null;

/** Uma varredura por vez nesta aba (a lista de runs e a de sessões pedem juntas). */
function sweepOrphansShared(): Promise<SweepResult | null> {
  sweepEmVoo ??= sweepOrphans()
    .catch((err: unknown) => {
      console.warn('[locks] varredura de órfãs falhou:', err);
      return null;
    })
    .finally(() => {
      sweepEmVoo = null;
    });
  return sweepEmVoo;
}

let orphanWatchStarted = false;

/**
 * Chamado UMA vez na carga da página (main.tsx): marca as órfãs sem ninguém
 * precisar abrir a run e deixa esta aba esperando na fila do lock das runs que
 * rodam em OUTRAS abas — se uma delas for fechada, a run vira órfã na hora.
 */
export function startOrphanWatch(): void {
  if (orphanWatchStarted) return;
  orphanWatchStarted = true;
  void sweepOrphansShared().then((r) => {
    if (!r) return;
    for (const id of r.aliveRuns) void watchRun(id).catch(() => undefined);
    for (const id of r.aliveSessions) void watchSession(id).catch(() => undefined);
  });
}

/**
 * Sem Web Locks não há detecção automática: o usuário marca a run como
 * interrompida (a aba que a executava já foi fechada). Com Web Locks só marca
 * se o lock estiver livre — nunca derruba uma run viva.
 */
export async function markRunInterrupted(id: string): Promise<RunRecord | null> {
  const chk = await engineMarkRunInterrupted(id);
  return chk.state === 'missing' ? null : (chk.record as unknown as RunRecord);
}

/** Idem para uma sessão de treino. */
export async function markSessionInterrupted(id: string): Promise<SessionRecord | null> {
  const chk = await engineMarkSessionInterrupted(id);
  return chk.state === 'missing' ? null : (chk.record as unknown as SessionRecord);
}
