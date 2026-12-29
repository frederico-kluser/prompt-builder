// JUIZ DE DECISÃO — modelo de decisão como juiz dos modos de benchmark
// (compare/variation/training). Fonte única; o web re-exporta por shim
// (`web/src/engine/decisionJudge.ts`, classificado em test/engine-sync.test.ts).
// O modelo default é o `liquid/d1.3-ultra` (Liquid AI) — o JEV (TypeSafe) saiu
// do produto; qualquer modelo do catálogo de decisões cabe em
// `decisionJudge.decisionModelId`.
//
// Por que: o modelo de decisão responde perguntas TIPADAS em milissegundos a
// ~US$ 0,00002 por request, com saída grátis e probabilidades declaradas.
// Julgar uma resposta vira uma decisão tipada (`choice` de veredito + `noul`
// por critério da rubrica) em vez de um JSON de LLM:
//   1. Perguntas decompostas: `verdict` (choice resolve/parcial/nao) + uma
//      pergunta `noul` por critério de checklist da rubrica — diagnóstico por
//      critério pelo preço de UMA chamada (saída é grátis).
//   2. Probabilidades declaradas → score suave e motivo DETERMINÍSTICO
//      (nenhum texto gerado: `motivo` resume p(·), critérios e banda).
//   3. Bandas auto/hitl/abstain sobre o `confidence` opaco → CASCATA: o que
//      está em `auto` fica decidido pelo modelo de decisão; o resto escala para
//      o painel de juízes LLM (`judgeModelIds`) e, se a escalada falhar, fica o
//      veredito declarado com confiança baixa (triagem humana) — nunca nota
//      inventada nem veredito imputado.
//   4. PREVISTO = resposta DECLARADA (o `choice`), nunca o argmax das
//      probabilidades — mesma regra das métricas do modo de decisões.
//   5. RECUSA (`type: 'refusal'` por pergunta) é estado PRÓPRIO: a célula vira
//      `band: 'failed'` com `failure: 'refusal'`, escala como erro e, sem
//      painel LLM, fica o erro honesto (`judge_failed`) — nunca veredito. O
//      parser a expõe em `refused` e a mantém inválida (errada/pior caso).
//   6. JÚRI (J6): `judging.decision.panel` (2–5 modelos de decisão) manda a
//      MESMA requisição/spec para todos em paralelo; o acordo entre os
//      vereditos DECLARADOS decide (`unanimous`/`majority`, `engine/judgeJury.ts`).
//      Só a divergência escala ao painel LLM; membro que falha/recusa não vota;
//      o record guarda `decisionByContestant[id].members[]`. Sem `panel`, nada
//      muda: corpo, record e hash do contrato ficam iguais aos de `main`.
//
// Regras de origem replicadas do refJudge (CONVENTIONS/IMPL-004): erro de
// infra/bloqueio => SEM veredito; resposta vazia => 'nao' automático (fonte
// 'auto'); `stage.expected` => veredito determinístico (ground-truth) ANTES de
// qualquer juiz. `BudgetExceeded`/`RunCancelled` sobem sempre (controle).
//
// LGPD (J9): a allowlist ZDR do produto cobre chat E modelos de decisão, com a
// mesma classificação por endpoint; um modelo de decisão com endpoint ZDR
// elegível (ex.: `liquid/d1.3-ultra`) roda normalmente em área sensível, com o
// roteamento ZDR no corpo (`buildDecisionBody`). Modelo SEM endpoint ZDR
// elegível (ex.: `google/gemini-decision-1`) continua recusado ANTES do envio
// (fail-closed de `engine/sensitiveRouting.ts`) — aqui isso vira fallback ao
// painel LLM com `decisionFallback.reason = 'lgpd'`, nunca uma volta ao fail-closed.

import { isControlSignal } from './budget.js';
import { DECISION_MODEL_DEFAULT } from './engine/judgeEngine.js';
import { decide } from './openrouter.js';
import { turingCell, turingState } from './engine/decisionTuring.js';
import { sha256Hex } from './engine/hash.js';
import { matchExpected } from './engine/groundTruth.js';
import { expectedReferenceText } from './engine/judgeShadow.js';
import { unjudgeableReason } from './engine/verdictIntegrity.js';
import {
  aggregateJury,
  effectiveJuryFor,
  juryRemovedNotice,
  resolveJuryPlan,
  type EffectiveJury,
  type JuryAggregate,
  type JuryAggregation,
  type JuryRouteRemoval,
  type JuryVote,
} from './engine/judgeJury.js';
import { judgeStage, type JudgeStageParams } from './judge.js';
import { judgeStageReference, type JudgeStageReferenceParams } from './refJudge.js';
import {
  BUILTIN_CONTRACT_TEXT,
  BUILTIN_JUDGE_SPEC,
  deriveChoice,
  deriveVerdict,
  interpolateJudgeQuestion,
  interpolateJudgeText,
  judgeAuditPolicyOf,
  policyContractClause,
  policyDiagnosticsOf,
  resolveJudgePolicy,
  JudgePolicyResolutionError,
  resolveJudgeSpecRef,
  type AutoBandCoverage,
  type JudgeAuditPolicy,
  type JudgePolicyAggregation,
  type JudgePolicyDiagnostics,
  type JudgePolicyRow,
  type JudgeSpec,
  type JudgeSpecIdentity,
  type ResolvedJudgePolicy,
} from './engine/judgeSpec/index.js';
import {
  projectState,
  specIdOf,
  validateDecisionsResponse,
  wireQuestionsOf,
  type JevSpec,
  type JevState,
  type JevQuestionSpec,
  type JevStateView,
  type JevWireAnswer,
  type JevWireQuestion,
} from './engine/jev/index.js';
import type {
  CompetitorResponse,
  Contestant,
  DecisionJudgeBand,
  DecisionJudgeCell,
  DecisionJudgeConfig,
  DecisionJudgeFallback,
  DecisionJudgeMember,
  JudgeCallFinish,
  JudgeConfidence,
  JudgeResult,
  JudgeVerdict,
  JudgeVote,
  ReferenceJudgeResult,
  RunCtx,
  SingleJudgeResult,
  StageSpec,
  Verdict,
  VerdictError,
  VerdictErrorKind,
  VerdictSource,
} from './types.js';

// ---------------------------------------------------------------------------
// Contrato e defaults
// ---------------------------------------------------------------------------

/**
 * O CONTRATO do juiz de decisão (equivalente `JUDGE_CONTRACT_TEXT` do refJudge): o
 * texto fixo que define a escala de veredito. Vai hasheado no record
 * (`judgeDiagnostics.contract`) — contrato diferente quebra comparação entre
 * sessões e precisa aparecer no drift.
 */
export const DECISION_JUDGE_CONTRACT_TEXT = BUILTIN_CONTRACT_TEXT;

/**
 * Modelo de decisão default do juiz: `liquid/d1.3-ultra` (Liquid AI; SNAPSHOT
 * fixado — nunca um alias `~…-latest`, que muda de snapshot e invalida bandas).
 */
export const DECISION_JUDGE_MODEL_DEFAULT = DECISION_MODEL_DEFAULT;

/** Bandas default (mesmas do modo de decisões para `choice`): auto 0,90 / hitl 0,50. */
export const DECISION_JUDGE_BANDS_DEFAULT = { auto: 0.9, hitl: 0.5 } as const;

/** Banda de ação → confiança do veredito (triagem de revisão humana, IMPL-047). */
export function decisionConfidenceOf(band: DecisionJudgeBand): JudgeConfidence {
  if (band === 'auto') return 'alta';
  if (band === 'hitl') return 'media';
  return 'baixa';
}

export interface DecisionJudgeResolved {
  turing?: DecisionJudgeConfig['turing'];
  /** Modelo principal: `panel[0]` quando há júri; senão o modelo único configurado. */
  decisionModelId: string;
  /** J6 — membros do júri, na ordem configurada (presente só com `panel`); primeiro = principal. */
  panel?: string[];
  /** J6 — agregação do júri (`unanimous` default; sem júri não tem efeito). */
  aggregation: JuryAggregation;
  auto: number;
  hitl: number;
  /**
   * J7 — política de bandas resolvida (default, calibrada ou arquivo/inline):
   * bandas efetivas, avisos de override, alvo/delta/n/hash e `minMainConfidence`.
   */
  policy: ResolvedJudgePolicy;
  /** J7 — com júri: confiança mínima do membro principal para a banda `auto`. */
  minMainConfidence?: number;
  /** Efetivo: `rubricQuestions !== false` E `spec.criteria.enabled` (precedência da J3). */
  rubricQuestions: boolean;
  /** Definição versionada em uso (`builtin@1` quando ausente/embutida). */
  judgeSpec: JudgeSpec;
  specEmbedded: boolean;
  specIdentity: JudgeSpecIdentity;
}

function resolveDecisionJudge(
  cfg: DecisionJudgeConfig | undefined,
  opts: { policyTable?: readonly JudgePolicyRow[] } = {},
): DecisionJudgeResolved {
  const resolved = resolveJudgeSpecRef(cfg?.spec);
  if (!resolved.ok) throw new Error(`Definição do juiz inválida: ${resolved.error}`);
  const { spec, embedded } = resolved.resolved;
  const identity = cfg?.turing
    ? { id: cfg.turing.id, hash: sha256Hex(JSON.stringify(cfg.turing)), embedded: false }
    : resolved.resolved.identity;
  const jury = resolveJuryPlan({
    panel: cfg?.panel,
    aggregation: cfg?.aggregation,
    decisionModelId: cfg?.decisionModelId,
    defaultModelId: DECISION_JUDGE_MODEL_DEFAULT,
  });
  if (!jury.ok) throw new Error(`Júri do juiz de decisão inválido: ${jury.error}`);
  // J7 — política de bandas: `autoBand`/`hitlBand` explícitos vencem; sem
  // política, as bandas default (0,90/0,50) e o contrato ficam iguais aos de
  // antes. `single` = sem júri; com júri, a agregação CONFIGURADA entra na
  // chave da política (mesmo que a LGPD depois reduza o painel efetivo).
  const policy = resolveJudgePolicy({
    policy: cfg?.policy,
    context: {
      model: jury.plan.primary,
      specId: identity.id,
      specHash: identity.hash,
      aggregation: jury.plan.enabled ? jury.plan.aggregation : 'single',
      ...(cfg?.autoBand !== undefined ? { autoBand: cfg.autoBand } : {}),
      ...(cfg?.hitlBand !== undefined ? { hitlBand: cfg.hitlBand } : {}),
      defaults: DECISION_JUDGE_BANDS_DEFAULT,
    },
    ...(opts.policyTable ? { table: opts.policyTable } : {}),
  });
  if (!policy.ok) throw new JudgePolicyResolutionError(policy.error);
  return {
    ...(cfg?.turing ? { turing: cfg.turing } : {}),
    decisionModelId: jury.plan.primary,
    ...(jury.plan.enabled ? { panel: jury.plan.members } : {}),
    aggregation: jury.plan.aggregation,
    auto: policy.resolved.auto,
    hitl: policy.resolved.hitl,
    policy: policy.resolved,
    ...(policy.resolved.minMainConfidence !== undefined
      ? { minMainConfidence: policy.resolved.minMainConfidence }
      : {}),
    // Precedência (J3): `rubricQuestions: false` desliga o checklist mesmo
    // quando a spec o liga; a spec desligada também vence o default `true`.
    rubricQuestions: cfg?.rubricQuestions !== false && spec.criteria.enabled,
    judgeSpec: spec,
    specEmbedded: cfg?.turing ? false : embedded,
    specIdentity: identity,
  };
}

/**
 * Identidade da definição do juiz para o record (`judgeDiagnostics.spec`):
 * id + hash (+ `embedded`). Também é o que o `runs reproduce` usa para
 * reconstruir a spec quando ela não é embutida.
 */
export function decisionJudgeSpecIdentity(cfg: DecisionJudgeConfig | undefined): JudgeSpecIdentity {
  return resolveDecisionJudge(cfg).specIdentity;
}

/**
 * J7 — política de bandas RESOLVIDA para a config (para record/deriva da
 * sombra). Pura; lança `JudgePolicyResolutionError` em config inválida (o
 * pré-voo já converte em exit 3 antes de qualquer gasto).
 */
export function decisionJudgePolicyOf(
  cfg: DecisionJudgeConfig | undefined,
  opts: { policyTable?: readonly JudgePolicyRow[] } = {},
): ResolvedJudgePolicy {
  return resolveDecisionJudge(cfg, opts).policy;
}

/**
 * J7 — bloco do record (`judgeDiagnostics.policy`): política resolvida +
 * cobertura `auto` observada. Devolve `undefined` sem política (default) —
 * o record fica idêntico ao de antes. `cfg.policy` explícito porém não
 * aplicado (ex.: `calibrated` com as duas bandas explícitas) ainda é
 * registrado (com `applied: false` e os avisos).
 */
export function decisionJudgePolicyDiagnostics(
  cfg: DecisionJudgeConfig | undefined,
  observed: AutoBandCoverage,
  opts: { policyTable?: readonly JudgePolicyRow[] } = {},
): JudgePolicyDiagnostics | undefined {
  if (cfg?.policy === undefined || cfg.policy === 'default') return undefined;
  const resolved = resolveDecisionJudge(cfg, opts).policy;
  return policyDiagnosticsOf(resolved, observed);
}

/**
 * J7 — bloco de deriva da sombra (`judgeAudit.policy`): precisão da banda
 * `auto` medida na sombra × alvo da política. `null` quando a política não
 * foi aplicada (sem política o record de sombra fica igual ao da J8).
 */
export function decisionJudgeShadowPolicy(
  cfg: DecisionJudgeConfig | undefined,
  autoPrecision: { n: number; correct: number; precision: number | null },
  opts: { policyTable?: readonly JudgePolicyRow[] } = {},
): JudgeAuditPolicy | null {
  if (cfg?.policy === undefined || cfg.policy === 'default') return null;
  return judgeAuditPolicyOf(resolveDecisionJudge(cfg, opts).policy, autoPrecision);
}

/**
 * Texto do contrato PINADO no record (`judgeDiagnostics.contract`): a escala
 * tipada + o modelo de decisão EFETIVO + bandas + decomposição da rubrica. O
 * pin dos juízes só lista o painel LLM (`judgeModelIds`); sem o modelo de
 * decisão aqui, trocar `liquid/d1.3-ultra` por outro modelo (ou mexer nas
 * bandas) não mudaria o hash e o drift ficaria invisível.
 */
export function decisionJudgeContractText(cfg: DecisionJudgeConfig | undefined): string {
  const dj = resolveDecisionJudge(cfg);
  if (dj.turing) return `Decision Turing ${dj.turing.id} (${dj.specIdentity.hash}) · ${dj.decisionModelId}`;
  // Com auto desligado pela política (`auto = AUTO_OFF`), o texto diz
  // "desligado" em vez do sentinela 1.01; sem política o texto é o de antes.
  const autoText = dj.policy.autoDisabled ? 'desligado' : String(dj.auto);
  const baseSemJuri =
    `${dj.judgeSpec.contractText}\n` +
    `Modelo de decisão: ${dj.decisionModelId} · bandas auto ${autoText} / hitl ${dj.hitl} · ` +
    `rubrica decomposta: ${dj.rubricQuestions ? 'sim' : 'não'}.`;
  // J6: sem júri o texto (e o hash) ficam iguais aos de `main`; com júri, o
  // painel (na ordem configurada — o primeiro é o principal) e a agregação
  // entram no contrato: trocar um membro/ordem/agregação muda o hash.
  const base = dj.panel
    ? `${baseSemJuri} Júri: ${dj.panel.join(' + ')} · agregação: ${dj.aggregation}.`
    : baseSemJuri;
  // `builtin@1` (embutida) mantém o TEXTO E O HASH de `main` (trava da J1).
  // Qualquer outra spec (inclusive um arquivo que copie builtin@1) é outra
  // origem: o texto pina id e hash da definição (J3 item 7 e cenário 5).
  const baseComSpec = dj.specEmbedded
    ? base
    : `${base}\nDefinição do juiz: ${dj.specIdentity.id} (hash ${dj.specIdentity.hash}).`;
  // J7 — a política resolvida entra no contrato (hash muda com qualquer campo
  // dela, com as bandas efetivas e com overrides explícitos). Sem política,
  // a cláusula é `null` e o texto/hash são os de antes (trava da J1).
  const clausula = policyContractClause(dj.policy);
  return clausula ? `${baseComSpec}\n${clausula}` : baseComSpec;
}

/**
 * J6 — plano do juiz de decisão para o PRÉ-VOO: painel/agregação/principal,
 * spec efetiva e o pior caso de PERGUNTAS por célula (veredito + critérios
 * decompostos). O CRITÉRIO do limite por fornecedor é `neededQuestions`: com
 * `hasGenerated` (cenários ainda por gerar) vale `criteria.max` (o pior caso
 * possível); com cenários pinados/seed, o máximo real de itens de checklist da
 * rubrica limitado por `criteria.max`. `rubricQuestions: false` (ou
 * `criteria.enabled: false`) zera os critérios: só o veredito vai no fio.
 */
export interface DecisionJudgePlan {
  /** Modelo principal configurado (`panel[0]` no júri; o modelo único fora dele). */
  primary: string;
  /** Membros do júri configurado (ausente = juiz único). */
  panel?: string[];
  aggregation: JuryAggregation;
  specId: string;
  rubricQuestions: boolean;
  verdictQuestions: number;
  criteriaMax: number;
  criteriaUsed: number;
  /** Pior caso de perguntas por célula: perguntas do veredito + critérios efetivos. */
  neededQuestions: number;
  /** J7 — política de bandas resolvida (bandas efetivas, alvo e avisos). */
  policy: {
    source: 'default' | 'calibrated' | 'policy';
    applied: boolean;
    model: string;
    specId: string;
    specHash: string;
    aggregation: JudgePolicyAggregation;
    /** Limiar auto efetivo (`null` = desligado). */
    auto: number | null;
    autoDisabled: boolean;
    hitl: number;
    minMainConfidence?: number;
    targetPrecision: number | null;
    delta: number | null;
    n: number | null;
    benchHash: string | null;
    fittedAt: string | null;
    policyHash: string | null;
    overridden: ('autoBand' | 'hitlBand')[];
    warnings: string[];
  };
  /** J7 — avisos do plano (ex.: banda explícita venceu a política — cenário 7). */
  warnings: string[];
  /** J7 — confiança mínima do membro principal no júri (da política), quando houver. */
  minMainConfidence?: number;
}

export function decisionJudgePlan(
  cfg: DecisionJudgeConfig | undefined,
  opts: {
    stages?: readonly StageSpec[];
    hasGenerated?: boolean;
    policyTable?: readonly JudgePolicyRow[];
  } = {},
): DecisionJudgePlan {
  const dj = resolveDecisionJudge(cfg, opts.policyTable ? { policyTable: opts.policyTable } : {});
  const js = dj.judgeSpec;
  const stages = opts.stages ?? [];
  const hasGenerated = opts.hasGenerated ?? stages.length === 0;
  const criteriaEnabled = dj.rubricQuestions && js.criteria.enabled;
  let criteriaUsed = 0;
  if (criteriaEnabled) {
    for (const s of stages) {
      criteriaUsed = Math.max(criteriaUsed, rubricCriteriaOf(s.rubric, js.criteria.max).length);
    }
    if (hasGenerated) criteriaUsed = Math.max(criteriaUsed, js.criteria.max);
  }
  const verdictQuestions = dj.turing ? Object.keys(dj.turing.questions).length : js.verdict.questions.length;
  return {
    primary: dj.decisionModelId,
    ...(dj.panel ? { panel: dj.panel } : {}),
    aggregation: dj.aggregation,
    specId: dj.specIdentity.id,
    rubricQuestions: dj.rubricQuestions,
    verdictQuestions,
    criteriaMax: dj.turing ? 0 : js.criteria.max,
    criteriaUsed,
    neededQuestions: verdictQuestions + criteriaUsed,
    policy: {
      source: dj.policy.source,
      applied: dj.policy.applied,
      model: dj.policy.model,
      specId: dj.policy.specId,
      specHash: dj.policy.specHash,
      aggregation: dj.policy.aggregation,
      auto: dj.policy.autoDisabled ? null : dj.policy.auto,
      autoDisabled: dj.policy.autoDisabled,
      hitl: dj.policy.hitl,
      ...(dj.policy.minMainConfidence !== undefined ? { minMainConfidence: dj.policy.minMainConfidence } : {}),
      targetPrecision: dj.policy.targetPrecision,
      delta: dj.policy.delta,
      n: dj.policy.n,
      benchHash: dj.policy.benchHash,
      fittedAt: dj.policy.fittedAt,
      policyHash: dj.policy.policyHash,
      overridden: [...dj.policy.overridden],
      warnings: [...dj.policy.warnings],
    },
    warnings: [...dj.policy.warnings],
    ...(dj.minMainConfidence !== undefined ? { minMainConfidence: dj.minMainConfidence } : {}),
  };
}

// ---------------------------------------------------------------------------
// A definição de decisão do juiz (o "prompt" do juiz)
// ---------------------------------------------------------------------------

export const VERDICT_QID = 'verdict';

/**
 * Itens de checklist da rubrica (linhas `-`/`*`/`•`/`1.`), que viram perguntas
 * `noul` por critério. Rubrica em prosa (sem marcador) NÃO é decomposta — o
 * critério completo já vai no estado. O teto vem da spec (`criteria.max`; o
 * builtin@1 usa 6, o essencial da rubrica).
 */
export function rubricCriteriaOf(rubric: string | undefined, max = 6): string[] {
  if (!rubric) return [];
  return rubric
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => /^([-*•]|\d+[.)])\s+\S/.test(l))
    .map((l) => l.replace(/^([-*•]|\d+[.)])\s+/, '').trim())
    .filter((l) => l.length >= 8)
    .slice(0, Math.max(0, max));
}

export interface DecisionJudgeSpecParts {
  /** `JevSpec` do fio montado a partir da definição versionada (com as bandas efetivas). */
  spec: JevSpec;
  /** Definição versionada resolvida (`builtin@1` ou a spec de arquivo/objeto). */
  judgeSpec: JudgeSpec;
  /** Estado JÁ projetado pela `stateView` da definição. */
  state: JevState;
  questions: Record<string, JevWireQuestion>;
  criteriaQids: string[];
  specIdentity: JudgeSpecIdentity;
}

/**
 * Monta a definição de decisão do juiz para UM candidato. O estado leva a
 * tarefa, o contexto, a rubrica, a referência (apoio CANDIDATO) e a resposta;
 * as perguntas do veredito, a projeção do estado, o texto-modelo do checklist
 * e a pergunta/estado do duelo vêm da spec (`builtin@1` por default — o corpo
 * é byte a byte o de `main`). Cada critério de checklist da rubrica vira uma
 * pergunta `noul` (diagnóstico decomposto, custo marginal ~0 porque a saída é
 * grátis). `stateView` marca a resposta como conteúdo
 * NÃO CONFIÁVEL (texto de terceiros) de forma DECLARATIVA: o `untrusted` não
 * muda o corpo hoje; a frase de proteção nas `instructions` é a hipótese H2
 * (J4) e o lint `state.untrusted_inert` cobra a marca.
 *
 * `resolved` é o interno do mesmo arquivo (o juiz já resolveu a config; evita
 * resolver a spec duas vezes e perder a distinção embutida × arquivo).
 */
export function buildDecisionJudgeSpec(params: {
  stage: StageSpec;
  reference?: string;
  candidate: string;
  decisionJudge?: DecisionJudgeConfig;
  resolved?: DecisionJudgeResolved;
}): DecisionJudgeSpecParts {
  const dj = params.resolved ?? resolveDecisionJudge(params.decisionJudge);
  const js = dj.judgeSpec;
  const rubric = params.stage.rubric?.trim() || undefined;
  const reference = params.reference?.trim() || undefined;
  const rawState: JevState = {
    tarefa: params.stage.question,
    contexto: params.stage.productContext,
    ...(rubric ? { rubrica: rubric } : {}),
    ...(reference ? { referencia: reference } : {}),
    resposta_candidato: params.candidate,
  };
  // A projeção é a da spec (rename/truncamento/reordenação ficam no dado).
  const state = projectState(rawState, js.stateView);

  const criteriaItems = dj.rubricQuestions ? rubricCriteriaOf(rubric, js.criteria.max) : [];
  const verdictQuestions = js.verdict.questions.map((q) =>
    interpolateJudgeQuestion(q, { contract: js.contractText }),
  );
  const criteriaQuestions: JevQuestionSpec[] = criteriaItems.map((item, i) => ({
    id: `${js.criteria.qidPrefix}${i + 1}`,
    type: 'noul',
    instructions: interpolateJudgeText(js.criteria.instructions, { i: String(i + 1), item }),
    criteria: { true: js.criteria.labels.true, false: js.criteria.labels.false },
  }));
  const questions: JevQuestionSpec[] = [...verdictQuestions, ...criteriaQuestions];

  // Bandas são POLÍTICA (não moram na spec): continuam vindo da config do juiz.
  const policyQuestions: Record<string, { auto: number; hitl: number; signal: 'confidence' }> = {};
  for (const q of js.verdict.questions) {
    policyQuestions[q.id] = { auto: dj.auto, hitl: dj.hitl, signal: 'confidence' };
  }

  const spec: JevSpec = {
    id: '',
    label: 'juiz-decisao',
    questions,
    stateView: js.stateView,
    policy: { questions: policyQuestions },
  };
  spec.id = specIdOf(spec);

  return {
    spec,
    judgeSpec: js,
    state,
    questions: wireQuestionsOf(spec),
    criteriaQids: criteriaItems.map((_, i) => `${js.criteria.qidPrefix}${i + 1}`),
    specIdentity: dj.specIdentity,
  };
}

// ---------------------------------------------------------------------------
// Resposta → célula (mapping determinístico)
// ---------------------------------------------------------------------------

function fmtP(p: number): string {
  return p.toFixed(2).replace('.', ',');
}

/**
 * Converte as respostas cruas do endpoint em UMA célula de julgamento. O
 * veredito é o `choice` DECLARADO (nunca argmax); a banda vem do `confidence`
 * opaco (ou de max(p) quando ausente); o `motivo` é determinístico.
 */
export function decisionJudgeCellFrom(
  rawAnswers: Record<string, unknown>,
  questions: Record<string, JevWireQuestion>,
  bands: { auto: number; hitl: number },
  judgeSpec: JudgeSpec = BUILTIN_JUDGE_SPEC,
): DecisionJudgeCell {
  // A leitura do veredito (chave declarada → veredito interno, com `keyMap`) é
  // da spec (`deriveVerdict`); a forma `choice-keymap` preserva a regra de
  // sempre: declarado > argmax, `confidence` decide a banda, pTop é o reserva.
  const dv = deriveVerdict(judgeSpec, rawAnswers, { questions });
  if (!dv.ok) {
    const refused = dv.refused === true;
    return {
      band: 'failed',
      ...(refused ? { failure: 'refusal' as const } : {}),
      motivo: refused
        ? 'O modelo de decisão recusou a pergunta de veredito (refusal) — sem veredito do modelo de decisão.'
        : dv.invalid
          ? `Resposta fora do contrato (${dv.invalid}) — sem veredito do modelo de decisão.`
          : 'Modelo de decisão não respondeu a pergunta de veredito.',
      source: 'decision',
    };
  }

  // `confidence` é opaco e só decide a banda; sem ele, cai em max(p) (pTop).
  const signal = dv.confidence;
  const band: DecisionJudgeBand =
    signal === undefined ? 'abstain' : signal >= bands.auto ? 'auto' : signal >= bands.hitl ? 'hitl' : 'abstain';

  // Critérios decompostos: respostas `noul` válidas fora das perguntas de veredito.
  const v = validateDecisionsResponse(questions, rawAnswers);
  const verdictQids = new Set(judgeSpec.verdict.questions.map((q) => q.id));
  const criteria: Record<string, boolean> = {};
  for (const [qid, ans] of Object.entries(v.answers)) {
    if (verdictQids.has(qid) || ans.type !== 'noul') continue;
    criteria[qid] = ans.noul >= 0.5;
  }

  const partes: string[] = [];
  if (dv.probabilities) {
    partes.push(
      (['resolve', 'parcial', 'nao'] as Verdict[])
        .map((k) => `p(${k})=${fmtP(dv.probabilities![k] ?? 0)}`)
        .join(' · '),
    );
  } else {
    partes.push(`veredito declarado "${dv.declared}" (sem distribuição)`);
  }
  const critIds = Object.keys(criteria);
  if (critIds.length > 0) {
    const ok = critIds.filter((k) => criteria[k]).length;
    partes.push(`critérios ${ok}/${critIds.length}`);
  }
  partes.push(
    dv.apiConfidence !== undefined
      ? `confiança ${fmtP(dv.apiConfidence)} → banda ${band}`
      : `certeza ${signal !== undefined ? fmtP(signal) : '?'} → banda ${band}`,
  );

  return {
    verdict: dv.verdict,
    ...(dv.probabilities ? { probabilities: dv.probabilities } : {}),
    ...(dv.apiConfidence !== undefined ? { confidence: dv.apiConfidence } : {}),
    band,
    criteria,
    motivo: partes.join(' · '),
    source: 'decision',
  };
}

// ---------------------------------------------------------------------------
// Chamada (seam do gateway) e política LGPD
// ---------------------------------------------------------------------------

/** Falha de contrato do fio vira VerdictError (invalid_output); resto, judge_failed. */
function errorOf(err: unknown): VerdictError {
  const message = err instanceof Error ? err.message : String(err);
  return /contrato|not_in_criteria|type_mismatch|answer\.|choice\.|noul\.|score\./i.test(message)
    ? { kind: 'invalid_output', message }
    : { kind: 'judge_failed', message };
}

/**
 * Modelo de decisão sem endpoint ZDR elegível na allowlist do produto: em área
 * sensível ele é recusado ANTES do envio. Detectamos uma vez (sem gastar) e
 * mandamos a run inteira para o painel LLM (`decisionFallback.reason = 'lgpd'`)
 * — o fail-closed é respeitado, a run não morre. Modelo liberado (J9) segue
 * pelo caminho normal, sem fallback.
 */
export function decisionBlockedByPolicy(ctx: RunCtx | undefined, modelId: string): DecisionJudgeFallback | undefined {
  const routing = ctx?.sink?.sensitiveRouting?.();
  if (!routing) return undefined;
  const route = routing.routeFor(modelId);
  if (route.ok) return undefined;
  return {
    reason: 'lgpd',
    message:
      `Modo sensível LGPD (área "${routing.area}"): modelo de decisão ${modelId} sem endpoint ZDR elegível ` +
      'na allowlist — juiz de decisão indisponível (fail-closed), usando o painel de juízes LLM.',
  };
}

type DecisionMemberFailure = NonNullable<DecisionJudgeMember['failure']>;

interface DecisionCellCall {
  cell: DecisionJudgeCell;
  finish?: JudgeCallFinish;
  /** J6 — causa da falha do membro (só quando `cell.band === 'failed'`). */
  failure?: DecisionMemberFailure;
}

/** UM candidato → UMA decisão tipada. Nunca lança erro comum (controle sobe). */
async function judgeOneDecision(params: {
  apiKey: string;
  stage: StageSpec;
  reference: string;
  candidate: string;
  dj: DecisionJudgeResolved;
  ctx?: RunCtx;
  timeoutMs?: number;
}): Promise<DecisionCellCall> {
  try {
    const contract = params.dj.turing;
    const { state, questions } = contract
      ? { state: turingState(params.stage.question, params.candidate), questions: contract.questions }
      : buildDecisionJudgeSpec({
          stage: params.stage,
          reference: params.reference,
          candidate: params.candidate,
          resolved: params.dj,
        });
    const res = await decide({
      apiKey: params.apiKey,
      modelId: params.dj.decisionModelId,
      state,
      questions,
      role: 'judge',
      signal: params.ctx?.signal,
      sink: params.ctx?.sink,
      ...(params.timeoutMs ? { timeoutMs: params.timeoutMs } : {}),
    });
    const cell = contract
      ? turingCell(contract, res.answers)
      : decisionJudgeCellFrom(res.answers, questions, params.dj, params.dj.judgeSpec);
    const finish: JudgeCallFinish = {
      ...(res.generationId ? { generationId: res.generationId } : {}),
      responseSha256: sha256Hex(JSON.stringify(res.answers ?? {})),
    };
    const failure: DecisionMemberFailure | undefined =
      cell.band !== 'failed' ? undefined : cell.failure === 'refusal' ? 'refusal' : 'invalid_output';
    return { cell, finish, ...(failure ? { failure } : {}) };
  } catch (err) {
    if (isControlSignal(err)) throw err;
    const error = errorOf(err);
    return {
      cell: { band: 'failed', motivo: `Decisão falhou (${error.kind}): ${error.message}`, source: 'decision' },
      failure: error.kind === 'invalid_output' ? 'invalid_output' : 'judge_failed',
    };
  }
}

// ---------------------------------------------------------------------------
// J6 — júri: membros da célula, agregação e votos para o painel/UI
// ---------------------------------------------------------------------------

/** Membro do júri a partir da chamada de UMA decisão (veredito declarado ou falha). */
function juryMemberFromCall(modelId: string, call: DecisionCellCall): DecisionJudgeMember {
  const cell = call.cell;
  const failure = call.failure ?? (cell.band === 'failed' ? 'invalid_output' : undefined);
  return {
    modelId,
    ...(cell.verdict !== undefined ? { verdict: cell.verdict } : {}),
    ...(cell.confidence !== undefined ? { confidence: cell.confidence } : {}),
    band: cell.band,
    ...(failure ? { failure } : {}),
    motivo: cell.motivo,
  };
}

/** Membro configurado que a política LGPD retirou do júri (não vota; fica no record). */
function lgpdMember(modelId: string, motivo: string): DecisionJudgeMember {
  return { modelId, failure: 'lgpd', motivo: `fora do júri (LGPD: ${motivo})` };
}

/**
 * Célula agregada de UM contestant a partir do júri: o veredito é o consenso/
 * maioria dos votos DECLARADOS; a banda sai de `aggregateJury`; o motivo é
 * determinístico e cita o placar ("3 de 3: resolve"). Membro retirado por LGPD
 * entra em `members[]` com `failure: 'lgpd'` e é citado no motivo (aviso no
 * record); não entra na conta do placar (não é membro efetivo do júri).
 */
function juryCellFromAggregate(
  aggregate: JuryAggregate<Verdict>,
  members: DecisionJudgeMember[],
  removed: readonly JuryRouteRemoval[],
): DecisionJudgeCell {
  const efetivos = members.filter((m) => m.failure !== 'lgpd');
  const todosRecusaram =
    aggregate.band === 'failed' && efetivos.length > 0 && efetivos.every((m) => m.failure === 'refusal');
  return {
    ...(aggregate.verdict !== undefined ? { verdict: aggregate.verdict } : {}),
    band: aggregate.band,
    ...(todosRecusaram ? { failure: 'refusal' as const } : {}),
    motivo: `${aggregate.motivo}${removed.length > 0 ? ` · ${juryRemovedNotice(removed)}` : ''}`,
    source: 'decision',
    members,
  };
}

/** Kind do `VerdictError` de um voto de membro que não votou. */
function memberErrorKind(member: DecisionJudgeMember): VerdictErrorKind {
  if (member.failure === 'invalid_output') return 'invalid_output';
  if (member.failure === 'lgpd') return 'blocked';
  return 'judge_failed';
}

/**
 * Votos para `judgeVotesByContestant` (UI mostra a concordância "2 de 3:
 * resolve"): com júri, um voto por membro EFETIVO (retirado por LGPD fica de
 * fora — o júri efetivo é outro); sem júri, o voto único de sempre. `auto` é a
 * única banda em que o resultado do juiz de decisão já decide a célula.
 */
function decisionJudgeVotesOf(dj: DecisionJudgeResolved, cell: DecisionJudgeCell): JudgeVote[] {
  if (cell.members) {
    const efetivos = cell.members.filter((m) => m.failure !== 'lgpd');
    if (efetivos.length > 0) {
      return efetivos.map((m): JudgeVote => {
        if (m.verdict !== undefined) {
          return {
            judgeModelId: m.modelId,
            verdict: m.verdict,
            explanation: m.motivo ?? '',
            ...(m.band ? { confianca: decisionConfidenceOf(m.band) } : {}),
          };
        }
        return {
          judgeModelId: m.modelId,
          error: { kind: memberErrorKind(m), message: m.motivo ?? 'membro do júri sem veredito' },
        };
      });
    }
  }
  return [
    {
      judgeModelId: dj.decisionModelId,
      verdict: cell.verdict as Verdict,
      explanation: cell.motivo,
      confianca: decisionConfidenceOf(cell.band),
    },
  ];
}

// ---------------------------------------------------------------------------
// Pré-regras compartilhadas (CONVENTIONS: falha não é veredito)
// ---------------------------------------------------------------------------

interface PreRules {
  verdictByContestant: Record<string, Verdict>;
  explanationByContestant: Record<string, string>;
  verdictSourceByContestant: Record<string, VerdictSource>;
  verdictErrorByContestant: Record<string, VerdictError>;
  judgeable: CompetitorResponse[];
  /** stage.expected presente: veredito determinístico já aplicado a todos. */
  groundTruth: boolean;
}

function applyPreRules(stage: StageSpec, responses: CompetitorResponse[], orderedIdsIn: string[], turing = false): PreRules {
  const out: PreRules = {
    verdictByContestant: {},
    explanationByContestant: {},
    verdictSourceByContestant: {},
    verdictErrorByContestant: {},
    judgeable: [],
    groundTruth: false,
  };
  const byContestant = new Map(responses.map((r) => [r.contestantId, r]));
  const orderedIds = [...orderedIdsIn];
  const known = new Set(orderedIds);
  for (const r of responses) {
    if (!known.has(r.contestantId)) {
      known.add(r.contestantId);
      orderedIds.push(r.contestantId);
    }
  }
  for (const id of orderedIds) {
    const r = byContestant.get(id);
    const semVeredito = unjudgeableReason(r);
    if (semVeredito) {
      out.verdictErrorByContestant[id] = semVeredito;
    } else if (turing && r!.truncated) {
      out.verdictByContestant[id] = 'nao';
      out.explanationByContestant[id] = 'Resposta truncada no limite de tokens.';
      out.verdictSourceByContestant[id] = 'auto';
    } else if (r!.text.trim().length === 0) {
      out.verdictByContestant[id] = 'nao';
      out.explanationByContestant[id] = 'Resposta vazia (veredito automático).';
      out.verdictSourceByContestant[id] = 'auto';
    } else {
      out.judgeable.push(r!);
    }
  }
  // F1.4: rótulo ESPERADO ⇒ veredito determinístico, sem gastar juiz nenhum.
  if (stage.expected !== undefined) {
    for (const r of out.judgeable) {
      const gt = matchExpected(r.text, stage.expected, { labelSet: stage.labelSet });
      out.verdictByContestant[r.contestantId] = gt.verdict;
      out.explanationByContestant[r.contestantId] = gt.explanation;
      out.verdictSourceByContestant[r.contestantId] = 'ground-truth';
    }
    out.groundTruth = true;
  }
  return out;
}

/** A célula precisa de escalada? band !== 'auto' (hitl/abstain) ou falha da decisão. */
function needsEscalation(cell: DecisionJudgeCell): boolean {
  return cell.band !== 'auto';
}

/** Rótulo da escalada para a célula (`error` = falha da decisão). */
function escalationOf(cell: DecisionJudgeCell): 'hitl' | 'abstain' | 'error' | undefined {
  if (cell.band === 'failed') return 'error';
  if (cell.band === 'hitl' || cell.band === 'abstain') return cell.band;
  return undefined;
}

// ---------------------------------------------------------------------------
// Caminho 1: pointwise vs gabarito (contrato ReferenceJudgeResult)
// ---------------------------------------------------------------------------

export type DecisionReferenceJudgeResult = ReferenceJudgeResult & {
  decisionByContestant?: Record<string, DecisionJudgeCell>;
  decisionFallback?: DecisionJudgeFallback;
};

/**
 * J6 — chama o juiz de decisão para todas as respostas julgáveis e devolve UMA
 * célula por contestant. Sem júri (ou com o júri colapsado a <2 membros
 * liberados pela LGPD), é a chamada única de sempre com o modelo principal; com
 * júri ativo, TODOS os membros efetivos recebem a MESMA requisição/spec em
 * paralelo (o limitador global do gateway gateia a concorrência) e a célula sai
 * de `aggregateJury` (só vereditos DECLARADOS). O `bloqueio` LGPD do modelo
 * principal é tratado por quem chama (`decisionBlockedByPolicy`).
 */
async function judgeCellsDecision(params: {
  apiKey: string;
  stage: StageSpec;
  responses: CompetitorResponse[];
  dj: DecisionJudgeResolved;
  effectiveJury: EffectiveJury;
  ctx?: RunCtx;
  timeoutMs: number;
}): Promise<Record<string, DecisionJudgeCell>> {
  const { apiKey, stage, responses, dj, effectiveJury, ctx, timeoutMs } = params;
  const cells: Record<string, DecisionJudgeCell> = {};
  const reference = stage.reference?.trim() ?? '';

  if (effectiveJury.active && dj.panel) {
    const membrosEfetivos = effectiveJury.members;
    const calls = await Promise.all(
      responses.map((r) =>
        Promise.all(
          membrosEfetivos.map((modelId) =>
            judgeOneDecision({
              apiKey,
              stage,
              reference,
              candidate: r.text,
              // Mesma spec/requisição: só o modelo do membro muda.
              dj: { ...dj, decisionModelId: modelId },
              ctx,
              timeoutMs,
            }),
          ),
        ),
      ),
    );
    responses.forEach((r, i) => {
      const porModelo = new Map(membrosEfetivos.map((m, k) => [m, calls[i]![k]!] as const));
      const members: DecisionJudgeMember[] = [];
      const votes: JuryVote<Verdict>[] = [];
      for (const modelId of dj.panel!) {
        const removido = effectiveJury.removed.find((x) => x.modelId === modelId);
        if (removido) {
          members.push(lgpdMember(modelId, removido.motivo));
          continue;
        }
        const chamada = porModelo.get(modelId);
        if (!chamada) continue;
        const membro = juryMemberFromCall(modelId, chamada);
        members.push(membro);
        votes.push({
          ...(chamada.cell.verdict !== undefined ? { verdict: chamada.cell.verdict } : {}),
          ...(membro.failure ? { failure: membro.failure } : {}),
        });
      }
      // J7 — confiança mínima do membro principal (política calibrada): o
      // principal é `panel[0]`; se ele saiu (LGPD/omissão) ou não votou, a
      // confiança é ausente ⇒ abaixo do mínimo (conservador).
      const chamadaPrincipal = porModelo.get(dj.decisionModelId);
      const agregado = aggregateJury(votes, dj.aggregation, {
        ...(dj.minMainConfidence !== undefined ? { minMainConfidence: dj.minMainConfidence } : {}),
        ...(chamadaPrincipal?.cell.confidence !== undefined
          ? { mainConfidence: chamadaPrincipal.cell.confidence }
          : {}),
      });
      cells[r.contestantId] = juryCellFromAggregate(agregado, members, effectiveJury.removed);
    });
    return cells;
  }

  // Sem júri ativo: UMA chamada por resposta (caminho atual). Com `panel`
  // configurado e colapsado (<2 membros liberados), o record ainda lista os
  // membros retirados pela LGPD e o único chamado (o modelo principal).
  const calls = await Promise.all(
    responses.map((r) =>
      judgeOneDecision({
        apiKey,
        stage,
        reference,
        candidate: r.text,
        dj,
        ctx,
        timeoutMs,
      }),
    ),
  );
  responses.forEach((r, i) => {
    const chamada = calls[i]!;
    if (dj.panel) {
      const members: DecisionJudgeMember[] = [];
      for (const modelId of dj.panel) {
        const removido = effectiveJury.removed.find((x) => x.modelId === modelId);
        if (removido) members.push(lgpdMember(modelId, removido.motivo));
        else if (modelId === dj.decisionModelId) members.push(juryMemberFromCall(modelId, chamada));
      }
      cells[r.contestantId] = { ...chamada.cell, members };
    } else {
      cells[r.contestantId] = chamada.cell;
    }
  });
  return cells;
}

/**
 * Julga todas as respostas da etapa contra o gabarito com o JUIZ DE DECISÃO (1 decisão
 * tipada por resposta, em paralelo). Células em `hitl`/`abstain`/falha escalam
 * para o painel `judgeModelIds` (o refJudge LLM, pointwise); se a escalada
 * falhar e o modelo de decisão tiver veredito declarado, ele fica com confiança da banda
 * (triagem humana) — e sem veredito declarado, AUSENTE com o motivo.
 *
 * J6: com `judging.decision.panel`, o júri decide por acordo (só vereditos
 * DECLARADOS); a divergência escala ao painel LLM e, se a escalada falhar, fica
 * o veredito da maioria (quando há). Sem `panel`, o comportamento é o de antes.
 */
export async function judgeStageReferenceDecision(
  opts: JudgeStageReferenceParams & { decisionJudge?: DecisionJudgeConfig },
): Promise<DecisionReferenceJudgeResult> {
  const { stage, responses, contestants, apiKey, ctx, maxPricePerMTok, reasoningLevel } = opts;
  const timeoutMs = opts.timeoutMs ?? 90_000;
  const dj = resolveDecisionJudge(opts.decisionJudge);
  // O próprio modelo de decisão não é um painel de chat para escalada.
  const judgeIds = [...new Set(opts.judgeModelIds ?? [])].filter(id => id !== dj.decisionModelId);
  const pre = applyPreRules(stage, responses, contestants.map((c) => c.id), Boolean(dj.turing));

  const verdictByContestant = { ...pre.verdictByContestant };
  const explanationByContestant = { ...pre.explanationByContestant };
  const verdictSourceByContestant = { ...pre.verdictSourceByContestant };
  const verdictErrorByContestant = { ...pre.verdictErrorByContestant };
  const confidenceByContestant: Record<string, JudgeConfidence> = {};
  const judgeVotesByContestant: Record<string, JudgeVote[]> = {};
  const decisionByContestant: Record<string, DecisionJudgeCell> = {};
  let decisionFallback: DecisionJudgeFallback | undefined;

  const decisionLabel = dj.panel ? dj.panel.join('+') : dj.decisionModelId;
  const judgeModelId = judgeIds.length > 0 ? [decisionLabel, ...judgeIds].join('+') : decisionLabel;
  const result = (inconclusive?: boolean): DecisionReferenceJudgeResult => ({
    verdictByContestant,
    explanationByContestant,
    verdictSourceByContestant,
    verdictErrorByContestant,
    ...(Object.keys(confidenceByContestant).length > 0 ? { confidenceByContestant } : {}),
    ...(Object.keys(judgeVotesByContestant).length > 0 ? { judgeVotesByContestant } : {}),
    judgeModelId,
    ...(Object.keys(decisionByContestant).length > 0 ? { decisionByContestant } : {}),
    ...(decisionFallback ? { decisionFallback } : {}),
    ...(inconclusive ? { inconclusive: true } : {}),
  });

  if (pre.groundTruth) return { ...result(), judgeModelId: 'ground-truth' };
  if (pre.judgeable.length === 0) return result(true);

  // LGPD: com júri ativo os membros já foram filtrados por rota; sem júri (ou
  // com o júri colapsado a <2 membros), vale o caminho atual: modelo principal
  // fora da allowlist ZDR => fallback TOTAL ao painel LLM (`decisionFallback`).
  const effectiveJury: EffectiveJury = dj.panel
    ? effectiveJuryFor(dj.panel, ctx?.sink?.sensitiveRouting?.())
    : { active: false, members: [], allowed: [], removed: [] };
  const bloqueio = effectiveJury.active ? undefined : decisionBlockedByPolicy(ctx, dj.decisionModelId);
  if (bloqueio) {
    decisionFallback = bloqueio;
    return escalateReference(pre.judgeable, result);
  }

  // Júri (mesma requisição em paralelo) ou decisão única — uma célula por resposta.
  const cells = await judgeCellsDecision({
    apiKey,
    stage,
    responses: pre.judgeable,
    dj,
    effectiveJury,
    ctx,
    timeoutMs,
  });
  for (const r of pre.judgeable) decisionByContestant[r.contestantId] = cells[r.contestantId]!;

  // Banda AUTO: o veredito DECLARADO (consenso/maioria do júri, ou o modelo
  // único) decide já; o resto escala depois.
  for (const r of pre.judgeable) {
    const cell = decisionByContestant[r.contestantId];
    if (cell.band !== 'auto' || !cell.verdict) continue;
    verdictByContestant[r.contestantId] = cell.verdict;
    explanationByContestant[r.contestantId] = cell.motivo;
    verdictSourceByContestant[r.contestantId] = 'decision';
    confidenceByContestant[r.contestantId] = decisionConfidenceOf(cell.band);
    judgeVotesByContestant[r.contestantId] = decisionJudgeVotesOf(dj, cell);
    delete verdictErrorByContestant[r.contestantId];
  }

  const escaladas = pre.judgeable.filter((r) => needsEscalation(decisionByContestant[r.contestantId]));
  if (escaladas.length > 0) return escalateReference(escaladas, result);

  // Sem escalada pendente: célula sem veredito (decisão falhou, painel vazio) =
  // erro honesto — nunca nota inventada.
  for (const r of pre.judgeable) {
    if (verdictByContestant[r.contestantId] === undefined && verdictErrorByContestant[r.contestantId] === undefined) {
      verdictErrorByContestant[r.contestantId] = {
        kind: 'judge_failed',
        message: 'Decisão sem veredito declarado e sem painel LLM para escalada.',
      };
    }
  }
  return result();

  /** Escala o subconjunto para o refJudge LLM e mescla no resultado. */
  async function escalateReference(
    subset: CompetitorResponse[],
    done: (inconclusive?: boolean) => DecisionReferenceJudgeResult,
  ): Promise<DecisionReferenceJudgeResult> {
    if (subset.length === 0) return done();
    if (judgeIds.length === 0) {
      // Sem painel: fica o veredito declarado (do modelo único ou a MAIORIA do
      // júri, na banda `hitl`) com a confiança da banda, ou o erro honesto.
      for (const r of subset) {
        const cell = decisionByContestant[r.contestantId];
        if (cell?.verdict) {
          verdictByContestant[r.contestantId] = cell.verdict;
          explanationByContestant[r.contestantId] = cell.motivo;
          verdictSourceByContestant[r.contestantId] = 'decision';
          confidenceByContestant[r.contestantId] = decisionConfidenceOf(cell.band);
          delete verdictErrorByContestant[r.contestantId];
        } else if (verdictErrorByContestant[r.contestantId] === undefined) {
          verdictErrorByContestant[r.contestantId] = {
            kind: 'judge_failed',
            message: cell
              ? cell.failure === 'refusal'
                ? cell.members
                  ? 'Todos os membros do júri recusaram o veredito (refusal) e não há painel LLM para escalada.'
                  : 'Modelo de decisão recusou o veredito (refusal) e não há painel LLM para escalada.'
                : cell.members
                  ? `Júri sem veredito (banda ${cell.band}) e sem painel LLM para escalada.`
                  : `Banda ${cell.band} sem painel LLM para escalada.`
              : 'Decisão falhou e não há painel LLM para escalada.',
          };
        }
      }
      return done();
    }
    const esc = await judgeStageReference({
      stage,
      responses: subset,
      contestants: contestants.filter((c) => subset.some((r) => r.contestantId === c.id)),
      judgeModelIds: judgeIds,
      apiKey,
      reasoningLevel,
      timeoutMs,
      ctx,
      maxPricePerMTok,
    });
    for (const r of subset) {
      const id = r.contestantId;
      const cell = decisionByContestant[id];
      const vEsc = esc.verdictByContestant[id];
      if (cell) {
        const escala = escalationOf(cell);
        if (escala) cell.escalated = escala;
        if (vEsc) cell.source = (esc.verdictSourceByContestant?.[id] ?? 'judge') as VerdictSource;
      }
      if (vEsc) {
        verdictByContestant[id] = vEsc;
        explanationByContestant[id] = esc.explanationByContestant[id] ?? cell?.motivo ?? '';
        verdictSourceByContestant[id] = esc.verdictSourceByContestant?.[id] ?? 'judge';
        delete verdictErrorByContestant[id];
        if (esc.confidenceByContestant?.[id]) confidenceByContestant[id] = esc.confidenceByContestant[id];
        else if (cell) confidenceByContestant[id] = decisionConfidenceOf(cell.band);
        if (esc.judgeVotesByContestant?.[id]) judgeVotesByContestant[id] = esc.judgeVotesByContestant[id];
      } else if (cell?.verdict) {
        // Escalada falhou: o veredito DECLARADO do modelo de decisão continua legítimo (fraco).
        verdictByContestant[id] = cell.verdict;
        explanationByContestant[id] = cell.motivo;
        verdictSourceByContestant[id] = 'decision';
        confidenceByContestant[id] = decisionConfidenceOf(cell.band);
        delete verdictErrorByContestant[id];
      } else {
        verdictErrorByContestant[id] =
          esc.verdictErrorByContestant?.[id] ?? {
            kind: 'judge_failed',
            message: 'Decisão falhou e a escalada ao painel LLM não produziu veredito.',
          };
      }
    }
    return done();
  }
}

/**
 * J8 — sombra no modo `judge-only`: chama o juiz de decisão (ou o júri) com a
 * referência igual ao RÓTULO ESPERADO e devolve as células DECLARADAS, SEM
 * escalar ao painel LLM (`judgeModelIds: []`). Quem chama compara o veredito
 * declarado com `matchExpected`; a sombra nunca altera o julgamento real.
 *
 * O cenário chega com `expected`: a cópia enviada ao juiz perde `expected` e
 * `labelSet` (o juiz não pode ver o gabarito) e ganha `reference` = o rótulo.
 */
export async function judgeStageShadowJudgeOnly(
  opts: Omit<JudgeStageReferenceParams, 'judgeModelIds'> & { decisionJudge?: DecisionJudgeConfig },
): Promise<DecisionReferenceJudgeResult> {
  if (opts.stage.expected === undefined) {
    throw new Error('Sombra judge-only exige cenário com expected (nunca chamada sem rótulo).');
  }
  const semRotulo: StageSpec = {
    ...opts.stage,
    expected: undefined,
    labelSet: undefined,
    reference: expectedReferenceText(opts.stage.expected),
  };
  return judgeStageReferenceDecision({ ...opts, stage: semRotulo, judgeModelIds: [] });
}

// ---------------------------------------------------------------------------
// Caminho 2: fallback listwise (contrato JudgeResult, etapa sem gabarito)
// ---------------------------------------------------------------------------

export type DecisionListwiseJudgeResult = JudgeResult & {
  decisionByContestant?: Record<string, DecisionJudgeCell>;
  decisionFallback?: DecisionJudgeFallback;
};

/**
 * Sem gabarito (compare clássico), o modelo de decisão ainda julga pointwise contra a tarefa
 * e a rubrica — o ranking sai do score suave das probabilidades (e o contrato
 * "ranking por veredito" é preservado: veredito primeiro, score suave como
 * desempate). Células fora de `auto` escalam para o juiz listwise LLM.
 */
export async function judgeStageListwiseDecision(
  opts: JudgeStageParams & { decisionJudge?: DecisionJudgeConfig; contestants?: Contestant[] },
): Promise<DecisionListwiseJudgeResult> {
  const { stage, responses, apiKey, ctx, maxPricePerMTok, reasoningLevel } = opts;
  const timeoutMs = opts.timeoutMs ?? 90_000;
  const dj = resolveDecisionJudge(opts.decisionJudge);
  const judgeIds = [...new Set(opts.judgeModelIds ?? [])];
  const orderedIds = opts.contestants?.map((c) => c.id) ?? responses.map((r) => r.contestantId);
  const pre = applyPreRules(stage, responses, orderedIds);

  const verdictByContestant: Record<string, Verdict> = { ...pre.verdictByContestant };
  const verdictSourceByContestant: Record<string, VerdictSource> = { ...pre.verdictSourceByContestant };
  const verdictErrorByContestant: Record<string, VerdictError> = { ...pre.verdictErrorByContestant };
  const decisionByContestant: Record<string, DecisionJudgeCell> = {};
  const judges: SingleJudgeResult[] = [];
  let decisionFallback: DecisionJudgeFallback | undefined;

  const softScore = (id: string): number => {
    const cell = decisionByContestant[id];
    const p = cell?.probabilities;
    if (p) return (p.resolve ?? 0) * 1 + (p.parcial ?? 0) * 0.5;
    const v = verdictByContestant[id];
    return v === 'resolve' ? 1 : v === 'parcial' ? 0.5 : v === 'nao' ? 0 : -1;
  };
  const verdictScore = (id: string): number => {
    const v = verdictByContestant[id];
    return v === 'resolve' ? 2 : v === 'parcial' ? 1 : v === 'nao' ? 0 : -1;
  };

  const result = (inconclusive?: boolean): DecisionListwiseJudgeResult => {
    const rankedContestantIds = [...new Set(responses.map((r) => r.contestantId))].sort((a, b) => {
      const dv = verdictScore(b) - verdictScore(a);
      if (dv !== 0) return dv;
      const ds = softScore(b) - softScore(a);
      if (ds !== 0) return ds;
      return 0;
    });
    const acceptableByContestant: Record<string, boolean> = {};
    for (const [id, v] of Object.entries(verdictByContestant)) acceptableByContestant[id] = v !== 'nao';
    return {
      rankedContestantIds,
      acceptableByContestant,
      verdictByContestant,
      verdictSourceByContestant,
      verdictErrorByContestant,
      judges,
      blindMap: {},
      rawJudgeText: '',
      ...(Object.keys(decisionByContestant).length > 0 ? { decisionByContestant } : {}),
      ...(decisionFallback ? { decisionFallback } : {}),
      ...(inconclusive ? { inconclusive: true } : {}),
    };
  };

  if (pre.groundTruth) {
    judges.push({
      judgeModelId: 'ground-truth',
      rankedContestantIds: pre.judgeable.map((r) => r.contestantId),
      verdicts: pre.judgeable.map(
        (r): JudgeVerdict => ({
          contestantId: r.contestantId,
          verdict: verdictByContestant[r.contestantId],
          motivo: explanationOf(pre, r.contestantId),
        }),
      ),
      blindMap: {},
    });
    return result();
  }
  if (pre.judgeable.length === 0) return result(true);

  // J6 — com júri ativo os membros já foram filtrados pela rota ZDR; sem júri
  // (ou com o júri colapsado a <2 membros) vale o caminho atual (`decisionFallback`).
  const effectiveJury: EffectiveJury = dj.panel
    ? effectiveJuryFor(dj.panel, ctx?.sink?.sensitiveRouting?.())
    : { active: false, members: [], allowed: [], removed: [] };
  const bloqueio = effectiveJury.active ? undefined : decisionBlockedByPolicy(ctx, dj.decisionModelId);
  if (bloqueio) decisionFallback = bloqueio;

  if (!bloqueio) {
    // Júri (mesma requisição/spec em paralelo) ou decisão única — o MESMO
    // caminho/agregador do pointwise (`judgeCellsDecision`/`aggregateJury`).
    const cells = await judgeCellsDecision({
      apiKey,
      stage,
      responses: pre.judgeable,
      dj,
      effectiveJury,
      ctx,
      timeoutMs,
    });
    for (const r of pre.judgeable) decisionByContestant[r.contestantId] = cells[r.contestantId]!;
  }

  const escaladas = bloqueio
    ? pre.judgeable
    : pre.judgeable.filter((r) => needsEscalation(decisionByContestant[r.contestantId]));

  // Banda AUTO decide já (o veredito DECLARADO do modelo de decisão); o resto escala abaixo.
  if (!bloqueio) {
    for (const r of pre.judgeable) {
      const cell = decisionByContestant[r.contestantId];
      if (cell.band !== 'auto' || !cell.verdict) continue;
      verdictByContestant[r.contestantId] = cell.verdict;
      verdictSourceByContestant[r.contestantId] = 'decision';
      delete verdictErrorByContestant[r.contestantId];
    }
  }

  if (escaladas.length > 0) {
    if (judgeIds.length > 0) {
      const esc = await judgeStage({
        apiKey,
        stage,
        responses: escaladas,
        judgeModelIds: judgeIds,
        timeoutMs,
        ...(opts.passes ? { passes: opts.passes } : {}),
        ctx,
        maxPricePerMTok,
        reasoningLevel,
      });
      judges.push(...esc.judges);
      for (const r of escaladas) {
        const id = r.contestantId;
        const cell = decisionByContestant[id];
        const vEsc = esc.verdictByContestant?.[id];
        if (cell) {
          const escala = escalationOf(cell);
          if (escala) cell.escalated = escala;
          if (vEsc) cell.source = (esc.verdictSourceByContestant?.[id] ?? 'judge') as VerdictSource;
        }
        if (vEsc) {
          verdictByContestant[id] = vEsc;
          verdictSourceByContestant[id] = esc.verdictSourceByContestant?.[id] ?? 'judge';
          delete verdictErrorByContestant[id];
        } else if (cell?.verdict) {
          verdictByContestant[id] = cell.verdict;
          verdictSourceByContestant[id] = 'decision';
          delete verdictErrorByContestant[id];
        } else {
          verdictErrorByContestant[id] =
            esc.verdictErrorByContestant?.[id] ?? {
              kind: 'judge_failed',
              message: 'Decisão falhou e a escalada ao juiz listwise LLM não produziu veredito.',
            };
        }
      }
    } else {
      for (const r of escaladas) {
        const cell = decisionByContestant[r.contestantId];
        if (cell?.verdict) {
          verdictByContestant[r.contestantId] = cell.verdict;
          verdictSourceByContestant[r.contestantId] = 'decision';
          delete verdictErrorByContestant[r.contestantId];
        } else {
          verdictErrorByContestant[r.contestantId] = {
            kind: 'judge_failed',
            message:
              cell?.failure === 'refusal'
                ? cell.members
                  ? 'Todos os membros do júri recusaram o veredito (refusal) e não há juiz LLM configurado para escalada.'
                  : 'Modelo de decisão recusou o veredito (refusal) e não há juiz LLM configurado para escalada.'
                : cell?.members
                  ? `Júri sem veredito (banda ${cell.band}) e sem juiz LLM configurado para escalada.`
                  : 'Decisão sem veredito e sem juiz LLM configurado para escalada.',
          };
        }
      }
    }
  } else if (!bloqueio) {
    // Nada escalou: célula sem veredito (decisão falhou, painel vazio) = erro.
    for (const r of pre.judgeable) {
      if (verdictByContestant[r.contestantId] === undefined) {
        verdictErrorByContestant[r.contestantId] = {
          kind: 'judge_failed',
          message: 'Decisão sem veredito declarado.',
        };
      }
    }
  }

  // Painel do modelo de decisão (placar aditivo): um "juiz" — o modelo de decisão.
  const votos = pre.judgeable.filter((r) => verdictByContestant[r.contestantId] !== undefined);
  const decisionLabel = dj.panel ? dj.panel.join('+') : dj.decisionModelId;
  if (votos.length > 0) {
    judges.unshift({
      judgeModelId: decisionLabel,
      rankedContestantIds: votos
        .map((r) => r.contestantId)
        .sort((a, b) => verdictScore(b) - verdictScore(a) || softScore(b) - softScore(a)),
      verdicts: votos.map(
        (r): JudgeVerdict => ({
          contestantId: r.contestantId,
          verdict: verdictByContestant[r.contestantId],
          motivo: decisionByContestant[r.contestantId]?.motivo ?? '',
        }),
      ),
      blindMap: {},
    });
  }
  return result();
}

function explanationOf(pre: PreRules, id: string): string {
  return pre.explanationByContestant[id] ?? '';
}

// ---------------------------------------------------------------------------
// Caminho 3: ordem de duelo (pairwise das finais)
// ---------------------------------------------------------------------------

export type DecisionDuelOrderValue = {
  winner: 'A' | 'B' | 'tie';
  explanation: string;
  /** Sem canário no juiz de decisão (saída tipada não passa por parse de texto). */
  canary: string;
  confianca?: JudgeConfidence;
};

export type DecisionDuelAttempt =
  | { ok: true; value: DecisionDuelOrderValue; calls: number; finish?: JudgeCallFinish }
  | { ok: false; error: VerdictError; calls: number; finish?: JudgeCallFinish };

/**
 * UMA ordem de duelo com o juiz de decisão: pergunta `choice` (a_melhor/b_melhor/
 * empate) sobre o par. Banda `auto` decide sozinha; `hitl`/`abstain`/falha
 * escalam para o juiz LLM do duelo (`fallback` — o `judgeOnce` clássico).
 *
 * J6: com júri ativo, TODOS os membros efetivos recebem a MESMA pergunta/estado
 * em paralelo (papel `duel`, a contabilidade existente das ordens de duelo) e o
 * MESMO agregador do pointwise/listwise decide (`auto` decide; `hitl`/`abstain`/
 * `failed` escalam; se a escalada falhar, fica a MAIORIA quando há — senão, o
 * erro honesto do fallback). Sem `panel`, o comportamento é o de antes.
 */
export async function judgeDuelOrderDecision(params: {
  apiKey: string;
  stage: StageSpec;
  reference: string;
  textA: string;
  textB: string;
  decisionJudge?: DecisionJudgeConfig;
  ctx?: RunCtx;
  timeoutMs?: number;
  fallback: () => Promise<DecisionDuelAttempt>;
}): Promise<DecisionDuelAttempt> {
  const dj = resolveDecisionJudge(params.decisionJudge);
  const js = dj.judgeSpec;
  const rubric = params.stage.rubric?.trim() || undefined;
  const reference = params.reference.trim() || undefined;
  const rawState: JevState = {
    tarefa: params.stage.question,
    contexto: params.stage.productContext,
    ...(rubric ? { rubrica: rubric } : {}),
    ...(reference ? { referencia: reference } : {}),
    resposta_a: params.textA,
    resposta_b: params.textB,
  };
  // Pergunta e projeção do estado do duelo SAEM da spec (a mesma definição
  // versionada do veredito; validada em `validateJudgeSpec`).
  const state = projectState(rawState, js.duel.stateView);
  const duelQuestion = interpolateJudgeQuestion(js.duel.question, { contract: js.contractText });
  const spec: JevSpec = {
    id: '',
    label: 'juiz-decisao-duelo',
    questions: [duelQuestion],
    stateView: js.duel.stateView,
    policy: {
      questions: { [duelQuestion.id]: { auto: dj.auto, hitl: dj.hitl, signal: 'confidence' } },
    },
  };
  spec.id = specIdOf(spec);
  const wireQs = wireQuestionsOf(spec);

  const effectiveJury: EffectiveJury = dj.panel
    ? effectiveJuryFor(dj.panel, params.ctx?.sink?.sensitiveRouting?.())
    : { active: false, members: [], allowed: [], removed: [] };

  type DuelMemberOk = {
    ok: true;
    mapped: DecisionDuelOrderValue['winner'];
    declared: string;
    apiConfidence?: number;
    pTop?: number;
    probabilities?: Record<string, number>;
    finish?: JudgeCallFinish;
  };
  type DuelMemberFail = { ok: false; error: VerdictError };
  const callMember = async (modelId: string): Promise<DuelMemberOk | DuelMemberFail> => {
    try {
      const res = await decide({
        apiKey: params.apiKey,
        modelId,
        state,
        questions: wireQs,
        role: 'duel',
        signal: params.ctx?.signal,
        sink: params.ctx?.sink,
        ...(params.timeoutMs ? { timeoutMs: params.timeoutMs } : {}),
      });
      // O `keyMap` do duelo leva a chave lida pelo modelo a A/B/tie (canônico).
      const d = deriveChoice(duelQuestion, res.answers, { questions: wireQs });
      if (!d.ok) {
        const message = d.refused
          ? 'O modelo de decisão recusou a pergunta de duelo (refusal).'
          : d.invalid
            ? `Resposta fora do contrato (${d.invalid}).`
            : 'Modelo de decisão não respondeu à pergunta de duelo.';
        return { ok: false, error: { kind: d.refused ? 'judge_failed' : 'invalid_output', message } };
      }
      if (!['A', 'B', 'tie'].includes(d.mapped)) {
        return {
          ok: false,
          error: {
            kind: 'invalid_output',
            message: `Resposta fora do contrato: vencedor "${d.mapped}" não é A/B/tie.`,
          },
        };
      }
      return {
        ok: true,
        mapped: d.mapped as DecisionDuelOrderValue['winner'],
        declared: d.declared,
        ...(d.apiConfidence !== undefined ? { apiConfidence: d.apiConfidence } : {}),
        ...(d.pTop !== undefined ? { pTop: d.pTop } : {}),
        ...(d.probabilities ? { probabilities: d.probabilities } : {}),
        ...(res.generationId ? { finish: { generationId: res.generationId } } : {}),
      };
    } catch (err) {
      if (isControlSignal(err)) throw err;
      return { ok: false, error: errorOf(err) };
    }
  };

  if (dj.panel && effectiveJury.active) {
    const membros = effectiveJury.members;
    const results = await Promise.all(membros.map((id) => callMember(id)));
    const votes: JuryVote<DecisionDuelOrderValue['winner']>[] = results.map((r) =>
      r.ok ? { verdict: r.mapped } : { failure: r.error.kind },
    );
    // J7 — confiança mínima do membro principal (o `panel[0]` efetivo).
    const idxPrincipal = membros.indexOf(dj.decisionModelId);
    const principal = idxPrincipal >= 0 ? results[idxPrincipal] : undefined;
    const agregado = aggregateJury(votes, dj.aggregation, {
      ...(dj.minMainConfidence !== undefined ? { minMainConfidence: dj.minMainConfidence } : {}),
      ...(principal && principal.ok && principal.apiConfidence !== undefined
        ? { mainConfidence: principal.apiConfidence }
        : {}),
    });
    const finish = results.map((r) => (r.ok ? r.finish : undefined)).find((f): f is JudgeCallFinish => !!f);
    const chamadas = membros.length;
    const notaRemovidos =
      effectiveJury.removed.length > 0 ? ` · ${juryRemovedNotice(effectiveJury.removed)}` : '';
    const comFinish = (): { finish?: JudgeCallFinish } => (finish ? { finish } : {});
    if (agregado.band === 'auto' && agregado.verdict) {
      return {
        ok: true,
        calls: chamadas,
        ...comFinish(),
        value: {
          winner: agregado.verdict,
          explanation: `${agregado.motivo}${notaRemovidos}`,
          canary: '',
          confianca: 'alta',
        },
      };
    }
    // Fora de `auto` (hitl/abstain/failed): escala ao juiz LLM do par (fallback).
    const fb = await params.fallback();
    if (fb.ok) {
      return { ...fb, calls: chamadas + fb.calls, ...(fb.finish ? {} : comFinish()) };
    }
    if (agregado.majority) {
      // Escalada falhou: a MAIORIA do júri (banda hitl) continua legítima.
      return {
        ok: true,
        calls: chamadas + fb.calls,
        ...(fb.finish ? { finish: fb.finish } : comFinish()),
        value: {
          winner: agregado.majority.verdict,
          explanation:
            `${agregado.motivo}${notaRemovidos} · escalada falhou (${fb.error.message}); ` +
            'fica a maioria do júri',
          canary: '',
          confianca: 'media',
        },
      };
    }
    return {
      ok: false,
      error: fb.error,
      calls: chamadas + fb.calls,
      ...(fb.finish ? { finish: fb.finish } : comFinish()),
    };
  }

  // Sem júri ativo: comportamento atual (modelo único; com júri colapsado a <2
  // membros liberados pela LGPD, o modelo principal é chamado e a política do
  // gateway o leva ao fallback como hoje).
  try {
    const res = await decide({
      apiKey: params.apiKey,
      modelId: dj.decisionModelId,
      state,
      questions: wireQs,
      role: 'duel',
      signal: params.ctx?.signal,
      sink: params.ctx?.sink,
      ...(params.timeoutMs ? { timeoutMs: params.timeoutMs } : {}),
    });
    // O `keyMap` do duelo leva a chave lida pelo modelo a A/B/tie (canônico).
    const d = deriveChoice(duelQuestion, res.answers, { questions: wireQs });
    if (!d.ok || !['A', 'B', 'tie'].includes(d.mapped)) return params.fallback();
    const signal = d.apiConfidence ?? d.pTop;
    const band: DecisionJudgeBand =
      signal === undefined ? 'abstain' : signal >= dj.auto ? 'auto' : signal >= dj.hitl ? 'hitl' : 'abstain';
    if (band !== 'auto') return params.fallback();
    const winner = d.mapped as DecisionDuelOrderValue['winner'];
    const p = d.probabilities?.[d.declared];
    return {
      ok: true,
      calls: 1,
      value: {
        winner,
        explanation: `Juiz de decisão: ${d.declared}${p !== undefined ? ` (p=${fmtP(p)})` : ''}${
          d.apiConfidence !== undefined ? ` · confiança ${fmtP(d.apiConfidence)}` : ''
        } · banda auto`,
        canary: '',
        confianca: 'alta',
      },
      ...(res.generationId ? { finish: { generationId: res.generationId } } : {}),
    };
  } catch (err) {
    if (isControlSignal(err)) throw err;
    return params.fallback();
  }
}

// ---------------------------------------------------------------------------
// Utilidades de record
// ---------------------------------------------------------------------------

/** Tipo de juiz efetivo por célula (diagnóstico/relatórios). */
export function decisionJudgeKindOf(cell: DecisionJudgeCell | undefined): 'decision' | 'llm' | undefined {
  if (!cell) return undefined;
  return cell.source === 'decision' ? 'decision' : 'llm';
}
