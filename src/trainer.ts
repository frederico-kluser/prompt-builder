import { randomUUID } from 'node:crypto';
// P4 — estado opcional entre sessões (`--technique-stats`): leitura/escrita do
// arquivo `technique-stats@1` (o módulo de alocação em si é puro).
import { mkdir as mkdirFs, readFile as readFsFile, writeFile as writeFsFile } from 'node:fs/promises';
import { dirname as dirnamePath, isAbsolute as isAbsolutePath, resolve as resolvePath } from 'node:path';
import { resumeToCompletion, runToCompletion } from './orchestrator.js';
import { lessonsEnabled, llmReflectLessons } from './variator.js';
import { composePrompt } from './engine/promptGroup.js';
import {
  addToPool,
  coverageWins,
  paretoDiagnostics,
  pickParent,
  pickParentByCoverage,
  sliceScores,
  PARETO_MIN_N,
  type ParetoEntry,
} from './engine/pareto.js';
import {
  judgeIdentity,
  judgeIdentityChanged,
  mergeJudgeIdentity,
  type JudgeIdentity,
} from './engine/modelLifecycle.js';
import { seedFromId } from './engine/duelCore.js';
import {
  allocationModeOf,
  allocationRecordEnabled,
  championDeclarationFor,
  demoQuestionsOf,
  humanReferenceIndex,
  pickReevalMinibatch,
  plannedTrainingStages,
  questionKey,
  reevalDecision,
  selectIterationTechniques,
  shouldStopForPatience,
  techniqueStatsPathOf,
  trainingLabeledPool,
  trainingPromotionPower,
  TRAINING_PATIENCE,
  variantsCapFor,
} from './engine/trainingPolicy.js';
import {
  TECHNIQUES_SOURCE_ID,
  allocationArmKey,
  allocateSourceSlots,
  applyAllocationOutcomes,
  buildTechniqueStatsEntry,
  contestantsFromDrafts,
  defaultAllocationNoise,
  emptyAllocationState,
  markAllocationSelection,
  parseTechniqueStatsFile,
  priorSessionsOf,
  resolveTechniqueStats,
  resolveCandidateSources,
  resolveSelectionPolicy,
  selectionEvidenceFinal,
  selectionEvidenceFromBlock,
  selectionSplitView,
  serializeTechniqueStatsFile,
  slotsForSources,
  sourceArmKey,
  techniqueStatsKey,
  techniqueStatsPartsForConfig,
  upsertTechniqueStatsEntry,
  withAllocationStats,
  type CandidateChampion,
  type CandidateSource,
  type CandidateSourceInput,
  type RawAllocationOutcome,
  type SelectionDecision,
  type SelectionEvidenceContext,
  type SelectionPlan,
  type SelectionPolicy,
  type TechniqueAllocationNoise,
  type TechniqueAllocationRecord,
  type TechniqueAllocationStatsInfo,
  type TechniqueStatsArm,
  type TechniqueStatsFile,
} from './engine/training/index.js';
import type { BlockDecision, BlockEvidence, BlockPolicy } from './engine/blockPolicy.js';
import { VerdictCache } from './engine/verdictCache.js';
import { assertRoleSeparation } from './engine/roleSeparation.js';
import { stageCountMessage, withStageCountInRange } from './engine/stageCount.js';
// E1 — perfil de rigor/plano: resolve, aplica no config da sessão, grava no
// record e decide o texto de sessão sem promoção (`sessionOutcomeText`).
import {
  applyRigorPlan,
  formatRigorPlan,
  resolveRigor,
  rigorActive,
  type RigorNoiseInput,
  type RigorPlan,
} from './engine/rigor.js';
import { SESSION_OUTCOME_POWER, sessionOutcomeText } from './engine/sessionDecision.js';
import { targetModelFor, type LabeledScenario } from './techniques.js';
import { emitSessionEvent } from './events.js';
import { loadCallJournal, loadRun, resolveNoiseCalibration, saveSession } from './storage.js';
import { computeMedals } from './medals.js';
import { promotionEventFields } from './rank.js';
import {
  holdoutConfirmationText,
  holdoutSkipLeavesUnvalidated,
  MIN_HOLDOUT_SCENARIOS,
} from './holdout.js';
import { sha256Hex } from './engine/hash.js';
import {
  HOLDOUT_LEDGER_FORMAT,
  exactHoldoutSpecs,
  holdoutLookResult,
  holdoutPolicy,
  holdoutPRequired,
  nextHoldoutLook,
  resolveHoldoutPlan,
  type HoldoutLookEntry,
  type HoldoutRoles,
  type HoldoutSplitFile,
  type ResolvedHoldoutPlan,
} from './engine/holdoutPlan.js';
import {
  appendHoldoutLedger,
  persistHoldoutPlan,
  readHoldoutLedger,
  readHoldoutSplit,
} from './library.js';
import { meanCiSummary, pairCoverage, pairDiffs, pairedStageScores, stageScoresByContestant, type PairScore } from './stats.js';
import { formatIterationGate, pairedSignificance, VERDICT_SCORE } from './stats.js';
import { BudgetLedger, isControlSignal } from './budget.js';
import { mergeFailureCounts } from './engine/verdictIntegrity.js';
import { estimateInputFromConfig, estimateRunCost, makeCallEstimator } from './estimate.js';
import { AUDITABLE_ROLES, getGateway, listModels, reconcileAtRunEnd, type OpenRouterGateway } from './openrouter.js';
import { enforceRunCompliance } from './lgpd.js';
// D6 — estado de retomada (`session-resume@1`) e política pura compartilhada
// com o espelho web, o CLI (`sessions resume`), o MCP e a SPA.
import {
  SESSION_RESUME_FORMAT,
  judgeContractFingerprint,
  sessionResumeInfoFor,
  sessionResumeRefusal,
  sessionResumeStateValid,
} from './engine/sessionResume.js';
import { COST_ROLES } from './types.js';
import type {
  Contestant,
  CostEntry,
  CostLedgerSummary,
  CostRole,
  HoldoutSkipReason,
  IterationGate,
  IterationLookRecord,
  PromotionReeval,
  RunCtx,
  RunRecord,
  SessionRecord,
  SessionResumeHoldoutState,
  SessionResumeIterationState,
  SessionResumePoolMember,
  SessionResumeReevalState,
  SessionResumeState,
  StageRecord,
  StageSpec,
  TrainingConfig,
  VariationConfig,
  Verdict,
} from './types.js';

function nowIso(): string {
  return new Date().toISOString();
}

function log(sessionId: string, msg: string): void {
  // stderr: ver a nota em orchestrator.ts — stdout e payload.
  console.error(`[train ${sessionId}] ${msg}`);
}

/** Campeao corrente do treino (prompt + rotulo + o id que tinha na run em que venceu). */
interface Champion {
  contestantId: string;
  systemPrompt: string;
  label: string;
}

// F4: `buildRankEntries` (e o judge-score/placement que ele lê) mudou para a
// fonte única `src/engine/training/selection.ts` — o trainer e a política
// `fixed-n` usam a MESMA função. Re-exportado para os testes de contrato
// (`test/trainer-size-floor.test.ts`).
export { buildRankEntries } from './engine/training/index.js';

// IMPL-065 (R-05:REC-4): a régua de item CURADO e a declaração de campeão são
// FONTE ÚNICA em `engine/trainingPolicy.ts` (os dois trainers re-exportam) — a
// cópia por motor já tinha divergido uma vez; aqui ela ganhou o índice de
// gabaritos HUMANOS (gabarito gerado por IA na run não é âncora).
export {
  DEFAULT_MIN_CURATED_ITEMS,
  championDeclarationFor,
  isCuratedItem,
} from './engine/trainingPolicy.js';

/** Fatias (tier/dimensionTags) dos cenarios — 'geral' quando o cenario nao traz curriculo. */
function sliceKeysOf(specs: readonly (StageSpec | undefined)[]): string[] {
  const fatias = new Set<string>();
  for (const s of specs) {
    if (!s) continue;
    if (s.dimensionTags?.length) for (const t of s.dimensionTags) fatias.add(t);
    else fatias.add(s.tier ?? 'geral');
  }
  return [...fatias];
}

/**
 * IMPL-062 — matriz candidato × cenário: score (VERDICT_SCORE) do contestant em
 * cada etapa da SUA run. Ausente = sem observação (nunca pontua).
 */
function scenarioScoresOf(run: RunRecord | undefined, contestantId: string): (number | null | undefined)[] {
  return (run?.stages ?? []).map((s) => {
    const v =
      s.referenceJudge?.verdictByContestant?.[contestantId] ??
      s.judge?.verdictByContestant?.[contestantId];
    return v === undefined ? undefined : VERDICT_SCORE[v];
  });
}

/**
 * Paciência do laço (IMPL-051): `config.patience` (1–5, schema) ou o default
 * {@link TRAINING_PATIENCE} = 2. Paciência 1 com veredito ruidoso é anti-padrão
 * (sob H0 25,8–35,8% das sessões param cedo por azar — R-04:REC-4).
 */
function resolvePatience(cfg: TrainingConfig): number {
  const raw = cfg.patience;
  const n = typeof raw === 'number' && Number.isFinite(raw) ? Math.floor(raw) : TRAINING_PATIENCE;
  return Math.max(1, n);
}

/**
 * IC95% do ganho pareado (candidato − régua) em p.p. — o que a parada por
 * platão lê (IMPL-051): se o limite SUPERIOR do IC fica abaixo de minGain,
 * nenhum ganho plausível alcança a margem. `undefined` sem par completo.
 */
function pairedGainCi(
  scoresById: Readonly<Record<string, readonly (number | null | undefined)[]>>,
  controlId: string,
  bestId: string | undefined,
): [number, number] | undefined {
  if (!bestId) return undefined;
  const control = scoresById[controlId];
  const best = scoresById[bestId];
  if (!control || !best) return undefined;
  const { diffs } = pairDiffs(control, best);
  if (diffs.length === 0) return undefined;
  return meanCiSummary(diffs).ci95Pp;
}

/**
 * IMPL-065 (R-05:REC-4): IC95 do SCORE do campeão (p.p.) sobre os pares
 * COMPLETOS (pareado — mesmos pares do ganho; ausente nunca vira nota). É o
 * intervalo que o resultado reporta ao lado do score. `null` sem par completo.
 */
function scoreCiOf(controlScores: readonly PairScore[], championScores: readonly PairScore[]): [number, number] | null {
  const valores: number[] = [];
  for (let i = 0; i < championScores.length; i++) {
    const c = controlScores[i];
    const v = championScores[i];
    if (typeof c === 'number' && typeof v === 'number') valores.push(v);
  }
  if (!valores.length) return null;
  return meanCiSummary(valores).ci95Pp ?? null;
}

const LESSONS_PREFIX =
  'Fraquezas observadas ao benchmarkar o prompt base ATUAL. Enderece-as SEM quebrar o contrato de saida:\n';
const LESSONS_SUCCESSES_HEADER =
  '\nAcertos representativos (preserve este comportamento — nao o reescreva para pior):\n';

/** IMPL-060: teto DEFAULT do dossiê de lições em TOKENS (configurável, ≤ 4000). */
export const DEFAULT_LESSON_TOKENS = 4000;
/** Conversão aproximada tokens → chars usada no teto do dossiê. */
const CHARS_PER_TOKEN = 4;
/** Piso de um campo do dossiê antes de qualquer truncagem (chars). */
const MIN_LESSON_FIELD_CHARS = 80;
/** Acertos representativos no dossiê (2–3, GEPA). */
const MAX_LESSON_SUCCESSES = 3;

/** Entrada do dossiê de lições (payload versionado — R-02a:REC-2). */
export interface LessonEntry {
  /** Pergunta COMPLETA do cenário (IMPL-060: sem recorte de 60 chars). */
  pergunta: string;
  /** Resposta do candidato sob avaliação — a trajetória completa (GEPA/ProTeGi). */
  resposta: string;
  /** Gabarito do cenário — só com `includeReference` (default OFF, R-03b). */
  gabarito?: string;
  veredito: Verdict;
  /** Explicação INTEGRAL do juiz (IMPL-060: sem recorte de 200 chars). */
  explicacao: string;
}

/** Relato de truncagem do dossiê (teto `maxLessonTokens`). */
export interface LessonTruncation {
  limitTokens: number;
  /** Campos encurtados — nenhuma falha é descartada (cobertura é 100%). */
  truncatedFields: number;
  /** Quais entradas encurtaram ("falha 2", "acerto 1", …). */
  entries: string[];
}

/**
 * IMPL-060 (R-02b:REC-1) — dossiê POR VARIANTE da reflexão GEPA: pergunta
 * completa, resposta do candidato, explicação integral do juiz, veredito e
 * acertos representativos. O dono é SEMPRE o contestant da SUA run (nunca as
 * falhas do campeão injetadas em todas as variantes). Campos versionados:
 * `pergunta`/`resposta`/`gabarito`/`veredito`/`explicacao`.
 */
export interface LessonDossier {
  version: 2;
  kind: 'licoes-gepa';
  /** Dono do dossiê — cada variante lê as falhas da SUA run. */
  contestantId: string;
  runId: string;
  /** 100% das falhas com resposta + explicação integral. */
  falhas: LessonEntry[];
  /** Acertos representativos (até 3) — mostram o que a reescrita deve preservar. */
  acertos: LessonEntry[];
  /** Presente só se algo encurtou para caber no teto (reportado em log). */
  truncation?: LessonTruncation;
}

export interface LessonDossierOpts {
  /** Teto em TOKENS (default {@link DEFAULT_LESSON_TOKENS}). */
  maxLessonTokens?: number;
  /** Inclui o gabarito do cenário. Default OFF (risco de exploração do juiz — R-03b). */
  includeReference?: boolean;
}

function resolveLessonTokens(raw: number | undefined): number {
  const t = typeof raw === 'number' && Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : DEFAULT_LESSON_TOKENS;
  return t;
}

/** Resposta do candidato na etapa (trajetória completa — sem recorte). */
function lessonResponseOf(s: StageRecord, contestantId: string): string {
  return (s.responses ?? []).find((r) => r.contestantId === contestantId)?.text ?? '';
}

/** Explicação integral do juiz (referência primeiro; listwise cai no `motivo`). */
function lessonExplanationOf(s: StageRecord, contestantId: string): string {
  return (
    s.referenceJudge?.explanationByContestant?.[contestantId] ??
    (s.judge?.judges ?? [])
      .map((j) => j.verdicts.find((v) => v.contestantId === contestantId)?.motivo)
      .find((m) => m && m.trim()) ??
    ''
  )
    .replace(/\s+/g, ' ')
    .trim();
}

function lessonEntryOf(
  s: StageRecord,
  contestantId: string,
  veredito: Verdict,
  includeReference: boolean,
): LessonEntry {
  const ref = s.spec?.reference;
  return {
    pergunta: (s.spec?.question ?? '?').replace(/\s+/g, ' ').trim(),
    resposta: lessonResponseOf(s, contestantId),
    ...(includeReference && ref ? { gabarito: ref } : {}),
    veredito,
    explicacao: lessonExplanationOf(s, contestantId),
  };
}

function lessonRenderEntry(e: LessonEntry): string {
  const linhas = [`- [${e.pergunta}] veredito=${e.veredito}`, `  resposta: ${e.resposta}`];
  if (e.gabarito) linhas.push(`  gabarito: ${e.gabarito}`);
  linhas.push(`  explicacao: ${e.explicacao}`);
  return linhas.join('\n');
}

function lessonRenderLength(falhas: LessonEntry[], acertos: LessonEntry[]): number {
  let n = LESSONS_PREFIX.length + falhas.map(lessonRenderEntry).join('\n').length;
  if (acertos.length) n += LESSONS_SUCCESSES_HEADER.length + acertos.map(lessonRenderEntry).join('\n').length;
  return n;
}

/**
 * Truncagem EXPLÍCITA (IMPL-060): encurta os campos mais longos até o payload
 * caber em `maxLessonTokens` — nenhuma falha é descartada (a cobertura do
 * dossiê é 100% das falhas), só os campos encolhem, nunca abaixo do piso.
 */
function truncateToFit(
  falhas: LessonEntry[],
  acertos: LessonEntry[],
  limitChars: number,
): LessonTruncation | undefined {
  let over = lessonRenderLength(falhas, acertos) - limitChars;
  if (over <= 0) return undefined;
  const alvos: { rotulo: string; entry: LessonEntry; campo: 'pergunta' | 'resposta' | 'explicacao' | 'gabarito' }[] =
    [];
  falhas.forEach((entry, i) => {
    for (const campo of ['pergunta', 'resposta', 'explicacao', 'gabarito'] as const) {
      const v = entry[campo];
      if (typeof v === 'string' && v.length > MIN_LESSON_FIELD_CHARS) {
        alvos.push({ rotulo: `falha ${i + 1}`, entry, campo });
      }
    }
  });
  acertos.forEach((entry, i) => {
    for (const campo of ['pergunta', 'resposta', 'explicacao', 'gabarito'] as const) {
      const v = entry[campo];
      if (typeof v === 'string' && v.length > MIN_LESSON_FIELD_CHARS) {
        alvos.push({ rotulo: `acerto ${i + 1}`, entry, campo });
      }
    }
  });
  let truncatedFields = 0;
  const tocadas = new Set<string>();
  const camposTocados = new Set<string>();
  while (over > 0 && alvos.length) {
    let maior = alvos[0];
    for (const a of alvos) {
      if ((a.entry[a.campo] ?? '').length > (maior.entry[maior.campo] ?? '').length) maior = a;
    }
    const atual = (maior.entry[maior.campo] ?? '') as string;
    const corte = Math.min(over + 1, atual.length - MIN_LESSON_FIELD_CHARS);
    // corte <= 1 = o campo só tem 1 char de folga acima do piso: recortá-lo não
    // encolhe nada (o "…" repõe o char cortado) e prenderia o laço para sempre —
    // sai dos alvos e o próximo campo mais longo assume.
    if (corte <= 1) {
      alvos.splice(alvos.indexOf(maior), 1);
      continue;
    }
    maior.entry[maior.campo] = `${atual.slice(0, atual.length - corte).trimEnd()}…`;
    over -= corte - 1;
    if (!camposTocados.has(`${maior.rotulo}:${maior.campo}`)) {
      camposTocados.add(`${maior.rotulo}:${maior.campo}`);
      truncatedFields += 1;
    }
    tocadas.add(maior.rotulo);
    if ((maior.entry[maior.campo] ?? '').length <= MIN_LESSON_FIELD_CHARS + 1) {
      alvos.splice(alvos.indexOf(maior), 1);
    }
  }
  if (!truncatedFields) return undefined;
  return { limitTokens: Math.ceil(limitChars / CHARS_PER_TOKEN), truncatedFields, entries: [...tocadas] };
}

/**
 * Monta o dossiê de lições (GEPA) do contestant `contestantId` na SUA run.
 * Determinístico: zero custo LLM. Ver {@link LessonDossier}.
 */
export function buildLessonDossier(
  run: RunRecord,
  contestantId: string,
  opts: LessonDossierOpts = {},
): LessonDossier {
  // Gabarito atrás de flag com default OFF (IMPL-060): risco de exploração do
  // juiz pelo reescritor — aguarda R-03b.
  const includeReference = opts.includeReference === true;
  const falhas: LessonEntry[] = [];
  const acertos: LessonEntry[] = [];
  for (const s of run.stages ?? []) {
    const veredito =
      s.referenceJudge?.verdictByContestant?.[contestantId] ??
      s.judge?.verdictByContestant?.[contestantId];
    // Veredito AUSENTE (juiz que falhou, competidor com erro de infra/bloqueado
    // — IMPL-004) NUNCA vira lição: o motivo dele descreve o PIPELINE, nao uma
    // fraqueza do candidato, e a lição falsa empurraria o reescritor para
    // "consertar" o que nao estava quebrado (R-03b:REC-4).
    if (veredito === undefined) continue;
    const entrada = lessonEntryOf(s, contestantId, veredito, includeReference);
    if (veredito === 'resolve') {
      if (acertos.length < MAX_LESSON_SUCCESSES) acertos.push(entrada);
    } else {
      falhas.push(entrada);
    }
  }
  const base: LessonDossier = {
    version: 2,
    kind: 'licoes-gepa',
    contestantId,
    runId: run.id ?? '',
    falhas,
    acertos,
  };
  if (!falhas.length) return base;
  const limitChars = resolveLessonTokens(opts.maxLessonTokens) * CHARS_PER_TOKEN;
  const truncation = truncateToFit(falhas, acertos, limitChars);
  return truncation ? { ...base, truncation } : base;
}

/** Renderiza o dossiê no texto que o reescritor recebe. Sem falhas = '' (como antes). */
export function renderLessonDossier(d: LessonDossier): string {
  if (!d.falhas.length) return '';
  let out = LESSONS_PREFIX + d.falhas.map(lessonRenderEntry).join('\n');
  if (d.acertos.length) out += LESSONS_SUCCESSES_HEADER + d.acertos.map(lessonRenderEntry).join('\n');
  return out;
}

/**
 * Aviso de truncagem para o LOG (IMPL-060, critério 3): a truncagem nunca é
 * silenciosa — o chamador regista este texto em stderr. `undefined` = cabe tudo.
 */
export function lessonTruncationNotice(d: LessonDossier): string | undefined {
  if (!d.truncation) return undefined;
  const t = d.truncation;
  return (
    `dossie de licoes truncado para ${t.limitTokens} tokens: ${t.truncatedFields} campos encurtados ` +
    `(${t.entries.join(', ')}) — nenhuma falha foi descartada`
  );
}

/**
 * Reflection estilo GEPA (port do evolve.mjs): SUBSTITUI a antiga analise por
 * LLM (`analyzeIteration`, removida — a analise deixou de ser uma etapa do
 * pipeline, e o evento `iteration.analyzing` nao e mais emitido; o tipo
 * permanece em types.ts apenas para sessoes antigas). IMPL-060: o material é o
 * DOSSIÊ POR VARIANTE (pergunta/resposta/gabarito/explicacao integrais, com
 * acertos representativos) da run do PRÓPRIO candidato — não mais um resumo
 * truncado em 60+200 chars das falhas do campeão. O variator injeta o resultado
 * em `<licoes_da_iteracao_anterior>`.
 */
export function buildLessons(
  run: RunRecord,
  contestantId: string,
  opts: LessonDossierOpts = {},
): string {
  return renderLessonDossier(buildLessonDossier(run, contestantId, opts));
}


/**
 * F4.1 — judge-score (escala 0–1) por FATIA (tier/dimensionTags do cenário) de
 * um contestant. É o vetor que a dominância de Pareto compara: prompts
 * diferentes são especialistas em fatias diferentes, e o campeão único não vê
 * isso.
 */
function sliceScoresOf(run: RunRecord, contestantId: string): Record<string, number> {
  const obs: { slice: string; score: number }[] = [];
  for (const st of run.stages) {
    const v =
      st.referenceJudge?.verdictByContestant?.[contestantId] ??
      st.judge?.verdictByContestant?.[contestantId];
    if (!v) continue;
    const fatias = st.spec?.dimensionTags?.length
      ? st.spec.dimensionTags
      : [st.spec?.tier ?? 'geral'];
    for (const f of fatias) obs.push({ slice: f, score: VERDICT_SCORE[v] });
  }
  return sliceScores(obs);
}

interface PoolMember extends ParetoEntry {
  text: string;
  /** IMPL-060/IMPL-062: run em que este membro foi avaliado — o dossiê de lições vem DELA. */
  runId: string;
  /** Id que o membro tinha na run dele (cada variante lê as falhas da SUA run). */
  contestantId: string;
}

export interface StartTrainingResult {
  sessionId: string;
  record: SessionRecord;
}

export interface StartTrainingOpts {
  /** Sinal de abort (Ctrl-C). */
  signal?: AbortSignal;
  /**
   * Chamado com o id ANTES do laco comecar. E onde um consumidor assina o bus
   * de eventos sem corrida — `session.started` e emitido dentro do laco.
   */
  onSession?: (sessionId: string, record: SessionRecord) => void;
  /**
   * Ledger EXTERNO (IMPL-031): a sessao vira FILHA dele e o teto segue na raiz
   * (que o chamador cria com o `budgetUsd` da sessao). O CLI passa aqui a raiz
   * que tambem reserva no ledger EM ARQUIVO da maquina (teto diario somando
   * processos). Ausente => raiz propria a partir de cfg.budgetUsd, como antes.
   * Seam so do Node: o mirror web nao tem ledger de maquina.
   */
  parentLedger?: BudgetLedger;
  /**
   * IMPL-080: cache de vereditos da sessão. Ausente = um novo por sessão
   * (default); `false` = desligado; instância = injetada (testes/diagnóstico).
   */
  verdictCache?: VerdictCache | false;
  /**
   * F4 — costuras injetadas (ausente = registro/`resolve*` + gateway padrão):
   * fontes de candidatos e política de seleção. O caso normal usa o registro
   * (`training.candidates.sources`/selectores); a injeção é para testes e para
   * quem chama o motor direto.
   */
  candidateSources?: CandidateSource[];
  selectionPolicy?: SelectionPolicy;
  /** F4 — gateway entregue às fontes/políticas por injeção (default: `getGateway()`). */
  gateway?: OpenRouterGateway;
  /**
   * E1 — plano de rigor JÁ resolvido pelo chamador (CLI resolveu com o ruído
   * medido/custo/teto diário). Ausente: o laço resolve com o ruído padrão ou
   * `rigorNoise`; a config é patchada com o plano (idempotente).
   */
  rigorPlan?: RigorPlan;
  /** E1 — ruído medido (F3/piloto) para resolver o plano quando não veio pronto. */
  rigorNoise?: RigorNoiseInput;
  /** E1 — cenários ancorados disponíveis (biblioteca/lista) quando não derivam do config. */
  rigorDatasetSize?: number;
}

/**
 * Registra POR QUE a sessão fica sem holdout (web-code#8/cli#9) — o texto de
 * CLI/UI/handoff sai daqui, nunca é adivinhado. O 1º motivo vence (a fatia que
 * nunca se formou explica mais que uma parada posterior) e `holdoutSkipped`
 * liga só para os motivos que deixam o campeão NÃO validado.
 */
function markHoldoutSkip(record: SessionRecord, reason: HoldoutSkipReason): void {
  record.holdoutSkipReason ??= reason;
  if (holdoutSkipLeavesUnvalidated(record.holdoutSkipReason)) record.holdoutSkipped = true;
}

// ---------------------------------------------------------------------------
// D6 — estado de retomada: helpers puros de snapshot/custo.
// ---------------------------------------------------------------------------

/** Estado inicial de retomada (toda sessão nova nasce retomável). */
function initialSessionResumeState(cfg: TrainingConfig, sessionId: string): SessionResumeState {
  return {
    format: SESSION_RESUME_FORMAT,
    savedAt: nowIso(),
    judgeContract: judgeContractFingerprint(cfg as never),
    seed: seedFromId(`techniques:${sessionId}`),
    phase: 'loop',
    iteration: 0,
    iterations: cfg.iterations,
    promovidas: 0,
    semPromocao: 0,
    championIdInLastRun: '',
    pool: [],
    usoPai: {},
    holdoutStages: [],
    runIds: [],
  };
}

/** Soma dos custos MEDIDOS das entradas do journal (chamadas já pagas). */
function journalPaidUsd(entries: readonly unknown[]): number {
  let total = 0;
  for (const raw of entries) {
    const e = raw as { result?: { cost?: { usd?: unknown } } };
    const usd = e?.result?.cost?.usd;
    if (typeof usd === 'number' && Number.isFinite(usd) && usd > 0) total += usd;
  }
  return total;
}

/** `byRole` completo (todos os papéis) semeador com o gasto anterior. */
function seedByRole(prior: Partial<Record<string, CostEntry>> | undefined): Record<CostRole, CostEntry> {
  const out = {} as Record<CostRole, CostEntry>;
  for (const role of COST_ROLES) {
    out[role] = { calls: 0, usd: 0, tokensIn: 0, tokensOut: 0, ...(prior?.[role] ?? {}) };
  }
  return out;
}

/**
 * Semeia o ledger da tentativa com o gasto/pendente das anteriores: assim
 * `snapshot().spentUsd` é o total CUMULATIVO (nunca recobra o passado) e a
 * porta dura continua medindo só a continuação (no caso de ledger pai, a raiz
 * tem o teto da continuação; no caso de raiz própria, o teto é
 * `gastoAnterior + pendenteAnterior + continuação`).
 */
function seedLedgerFromPrior(
  ledger: BudgetLedger,
  prior: {
    spentUsd: number;
    pendingUsd: number;
    byRole?: Partial<Record<string, CostEntry>>;
    accuracy?: { exact: number; estimated: number; unknown: number };
    summary?: CostLedgerSummary;
  },
): void {
  ledger.spentUsd = prior.spentUsd;
  ledger.pendingUsd = prior.pendingUsd;
  ledger.committedUsd = prior.spentUsd + prior.pendingUsd;
  if (prior.byRole) ledger.byRole = seedByRole(prior.byRole);
  if (prior.accuracy) ledger.accuracy = { ...prior.accuracy };
  const s = prior.summary;
  if (s) {
    ledger.conservativeUsd = s.conservativeUsd ?? 0;
    ledger.conservativeCalls = s.conservativeCalls ?? 0;
    if (s.byok) {
      ledger.byokCalls = s.byok.calls ?? 0;
      ledger.byokUpstreamUsd = s.byok.upstreamUsd ?? 0;
      ledger.byokUpstreamUnknownCalls = s.byok.upstreamUnknownCalls ?? 0;
    }
  }
}

/** Pool em memória → forma persistida (com o texto do prompt). */
function serializePool(pool: readonly PoolMember[]): SessionResumePoolMember[] {
  return pool.map((m) => ({
    id: m.id,
    ...(m.label !== undefined ? { label: m.label } : {}),
    bySlice: { ...m.bySlice },
    text: m.text,
    runId: m.runId,
    contestantId: m.contestantId,
  }));
}

function newSessionRecord(config: TrainingConfig, plan?: RigorPlan): SessionRecord {
  const sessionId = randomUUID();
  return {
    id: sessionId,
    status: 'running',
    config,
    runIds: [],
    bestPromptByIteration: [],
    totalCostUsd: 0,
    startedAt: nowIso(),
    ...(plan ? { plan } : {}),
    resumeState: initialSessionResumeState(config, sessionId),
  };
}

/**
 * E1 — resolve/aplica o plano de rigor na config da sessão (direto no motor;
 * o CLI já fez o mesmo com o ruído medido/custo). Sem `rigor`/alvo não toca em
 * nada. Recusa do teto sintético (perfil confirmatório sem âncora) vira Error
 * claro — o CLI já barra antes com CliError/exit 3.
 */
function prepareTrainingRigor(
  config: TrainingConfig,
  opts: StartTrainingOpts,
): { config: TrainingConfig; plan?: RigorPlan } {
  if (!rigorActive(config)) {
    return opts.rigorPlan ? { config, plan: opts.rigorPlan } : { config };
  }
  const plan = opts.rigorPlan ?? resolveRigor(config, opts.rigorNoise, opts.rigorDatasetSize);
  if (plan.issues.length > 0) throw new Error(stageCountMessage(plan.issues));
  return { config: applyRigorPlan(config, plan), plan };
}

export async function startTraining(
  config: TrainingConfig,
  apiKey: string,
  opts: StartTrainingOpts = {},
): Promise<StartTrainingResult> {
  // IMPL-048: papéis separados (referência/2º gabarito × juiz × modelo sob
  // teste) — defesa em profundidade para quem chama o motor sem o schema.
  assertRoleSeparation(config);
  // E1 — plano de rigor (perfil/alvo): aplica o patch na config e grava o plano
  // no record. Sem `rigor`, config/record idênticos aos de `main`.
  const comRigor = prepareTrainingRigor(config, opts);
  // left#13: nº de cenários na faixa documentada (inteiro 1–50) — o schema
  // barra na entrada; isto cobre quem chama o motor direto.
  const record = newSessionRecord(withStageCountInRange(comRigor.config), comRigor.plan);
  const sessionId = record.id;
  // Persiste ANTES de responder ao cliente, para a TrainingView nunca pegar 404.
  await saveSession(record);
  opts.onSession?.(sessionId, record);
  void trainingLoop(record, apiKey, opts).catch(async (err) => {
    record.status = 'error';
    record.error = err instanceof Error ? err.message : String(err);
    record.finishedAt = nowIso();
    await saveSession(record).catch(() => undefined);
    emitSessionEvent({ type: 'session.error', sessionId, error: record.error });
  });
  return { sessionId, record };
}

/**
 * Roda o treino ate o fim e resolve com o record final — a simetrica de
 * `runToCompletion` do lado da sessao, que faltava. `trainingLoop` ja tem o
 * proprio try/catch terminal, entao herda o contrato "nunca rejeita".
 */
export async function trainToCompletion(
  config: TrainingConfig,
  apiKey: string,
  opts: StartTrainingOpts = {},
): Promise<SessionRecord> {
  assertRoleSeparation(config); // IMPL-048 (ver startTraining)
  const comRigor = prepareTrainingRigor(config, opts);
  const record = newSessionRecord(withStageCountInRange(comRigor.config), comRigor.plan); // left#13 (ver startTraining)
  await saveSession(record);
  opts.onSession?.(record.id, record);
  await trainingLoop(record, apiKey, opts);
  return record;
}

/** Opções da retomada de sessão (`sessions resume`/MCP/SPA). */
export interface ResumeTrainingOpts extends StartTrainingOpts {
  /**
   * Teto da CONTINUAÇÃO (o que falta), já resolvido pelo chamador
   * (`--budget`/`sessionResumeBudgetUsd`). Ausente = o que sobrou do teto
   * original (ou sem teto, se a sessão nasceu sem teto).
   */
  budgetUsd?: number;
}

/**
 * D6 — retoma uma sessão interrompida/cancelada/sem orçamento/com erro a
 * partir do `resumeState` gravado no record: re-carrega o estado, retoma a run
 * filha incompleta com a lógica de `runs resume` (journal a US$ 0) e segue o
 * laço do ponto exato. O record é o MESMO (mesmo id); `totalCostUsd` é a soma
 * das tentativas e o teto novo vale só para o que falta.
 */
export async function resumeTraining(
  record: SessionRecord,
  apiKey: string,
  opts: ResumeTrainingOpts = {},
): Promise<SessionRecord> {
  assertRoleSeparation(record.config);
  const refusal = sessionResumeRefusal(record);
  if (refusal) throw new Error(refusal.message);
  if (!sessionResumeStateValid(record.resumeState)) {
    throw new Error('Sessão sem estado de retomada válido — rode o treino de novo.');
  }
  // D6 — o carimbo da retomada precisa do status/motivo da tentativa ANTERIOR;
  // a tentativa nova já nasce 'running' antes do laço.
  const previousStatus = String(record.status);
  const previousStoppedReason = record.stoppedReason;
  // A tentativa nova começa limpa dos campos de parada da anterior; o gasto
  // anterior fica preservado em `resume.priorSpentUsd` (calculado no laço).
  record.status = 'running';
  delete record.error;
  delete record.finishedAt;
  delete record.stoppedReason;
  delete record.budgetExhausted;
  delete record.stoppedAtPhase;
  delete record.stoppedAtIteration;
  delete record.outcome;
  await saveSession(record);
  opts.onSession?.(record.id, record);
  await trainingLoop(record, apiKey, opts, {
    budgetUsd: opts.budgetUsd,
    previousStatus,
    ...(previousStoppedReason ? { previousStoppedReason } : {}),
  });
  return record;
}

/**
 * Monta a VariationConfig de cada iteração a partir do TrainingConfig da sessão.
 * ⚠️ WHITELIST campo a campo (ver AGENTS.md): o que faltar aqui é descartado em
 * silêncio em TODA iteração e no holdout. O teste `test/runtime-guards.test.ts`
 * falha quando um campo novo de RunConfigBase não aparece nem aqui nem na lista
 * de exclusões documentadas.
 */
export function variationConfigFrom(cfg: TrainingConfig): VariationConfig {
  return {
    mode: 'variation',
    theme: cfg.theme,
    stages: cfg.stages,
    datagenModelId: cfg.datagenModelId,
    judgeModelIds: cfg.judgeModelIds,
    concurrency: cfg.concurrency,
    timeoutMs: cfg.timeoutMs,
    maxOutputTokens: cfg.maxOutputTokens,
    promptOptimization: cfg.promptOptimization,
    optimizerModelId: cfg.optimizerModelId,
    judgePasses: cfg.judgePasses,
    customStages: cfg.customStages,
    // Campos declarativos repassados verbatim p/ a run nao perder o intent do
    // usuario (datagen guiado, julgamento por referencia, reasoning por papel).
    compliance: cfg.compliance,
    // IMPL-042: o modo de dado pessoal vale para toda iteracao e o holdout.
    piiMode: cfg.piiMode,
    // ...e a revisao do usuario (`allowPii`) vale para a sessao inteira.
    allowPii: cfg.allowPii,
    reasoning: cfg.reasoning,
    referenceModelId: cfg.referenceModelId,
    referenceJudging: cfg.referenceJudging,
    // IMPL-053/IMPL-055: sondas de verbosidade e validação dos gabaritos são
    // escolhas da SESSÃO — valem em toda iteração e no holdout.
    verbosityProbes: cfg.verbosityProbes,
    validateReferences: cfg.validateReferences,
    secondReferenceModelId: cfg.secondReferenceModelId,
    scenarioBrief: cfg.scenarioBrief,
    // IMPL-056: sem repassar, TODA iteracao (e o holdout) voltaria ao pt-BR
    // exclusivo e os avisos de idioma usariam a politica errada.
    languages: cfg.languages,
    // IMPL-063/IMPL-115: dedup semântico e modo econômico do juiz são escolhas
    // da SESSÃO — sem repassar, a iteração 0 (que gera os cenários) e todas as
    // outras voltariam ao exato/ao juiz normal em silêncio.
    scenarioDedup: cfg.scenarioDedup,
    judgeCascade: cfg.judgeCascade,
    // Juiz de decisão (motor + config): escolha da SESSÃO — sem repassar, cada
    // iteração e o holdout cairiam no juiz default em silêncio.
    ...(cfg.azure ? { azure: true } : {}),
    judgeEngine: cfg.judgeEngine,
    decisionJudge: cfg.decisionJudge,
    scenarioSeed: cfg.scenarioSeed,
    // Fase de finais: sem repassar, TODA iteracao (e o holdout) cairia no
    // default de 3 finalistas — a escolha do usuario era descartada em silencio.
    duels: cfg.duels,
    finalists: cfg.finalists,
    contestantModelId: cfg.contestantModelId,
    basePrompt: cfg.basePrompt,
    techniqueIds: cfg.techniqueIds,
    manualVariants: cfg.manualVariants,
    // Sem repassar, a temperatura do modelo sob teste sumiria em toda iteracao.
    temperature: cfg.temperature,
    // Teto por requisicao vale para toda chamada da sessao.
    maxPricePerMTok: cfg.maxPricePerMTok,
    // Contratos never-break (F2/P0.3): valem para toda reescrita da sessao.
    contracts: cfg.contracts,
    // Multi-prompt (F2/P0.4): o grupo e o fragmento-alvo atravessam as iteracoes.
    promptGroup: cfg.promptGroup,
    promptId: cfg.promptId,
    // ⚠️ `budgetUsd` NAO entra aqui DE PROPOSITO. Este whitelist normalmente
    // engole campo novo em silencio (ver AGENTS.md) e a reacao natural e
    // "corrigir" a ausencia — mas copiar o orcamento daria a CADA uma das N
    // iteracoes o teto inteiro da sessao, e o gasto total seria N x o teto.
    // Quem controla o dinheiro e o ledger da sessao, repassado por parentLedger.
    //
    // `agent` (Fase 4, §29.2): copiado por REQUERIDO. Sem isso o treino com
    // agente rodaria todas as iteracoes (e o holdout) como CHAT em silencio —
    // o bug mais caro e mais silencioso do plano. O runner='agent' dos
    // contestants e marcado pelo variator/trainer quando `agent` presente.
    agent: cfg.agent,
    // IMPL-075: o modo AUDITÁVEL (juiz + duelo + gabarito com provedor travado) vale
    // para toda iteração, a re-avaliação e o holdout — sem esta linha a flag da
    // sessão sumia na run e o artefato dizia "auditável" sem ter sido.
    auditable: cfg.auditable,
    // F2: campos RESERVADOS (rigor, sampling, scenarioSample, candidates,
    // holdout) repassados para que a iteração e o holdout não os percam quando
    // a task dona liberar o campo. Enquanto pendentes, o gate recusa antes do
    // zod; a cópia é só contrato/tipo. `decisionJudge` já vai inteiro acima.
    ...(cfg.rigor !== undefined ? { rigor: cfg.rigor } : {}),
    ...(cfg.sampling !== undefined ? { sampling: cfg.sampling } : {}),
    ...(cfg.scenarioSample !== undefined ? { scenarioSample: cfg.scenarioSample } : {}),
    ...(cfg.candidates !== undefined ? { candidates: cfg.candidates } : {}),
    ...(cfg.holdout !== undefined ? { holdout: cfg.holdout } : {}),
    // D4 — perfil da biblioteca de origem segue nas runs filhas (reprodução/ledger).
    ...(cfg.libraryProfile !== undefined ? { libraryProfile: cfg.libraryProfile } : {}),
  };
}

/**
 * IMPL-013 — re-avaliação LIMPA do candidato antes de confirmar a promoção
 * (aceitação estilo GEPA). O gate da melhor de K escolheu E testou o candidato
 * nas MESMAS avaliações (winner's curse); aqui candidato e régua rodam de novo —
 * respostas e vereditos NOVOS, nada reaproveitado — num minibatch de
 * max(5, ceil(0,3·n)) cenários de TREINO (o holdout nunca entra), sem finais.
 * Confirma só com melhora ESTRITA. O custo entra no ledger da sessão
 * (`parentLedger`) e na estimativa pré-iteração (`estimateInputFromConfig`).
 * A run é paga e persistida: o id entra em `record.reevalRunIds` ANTES de ela
 * começar (web-code#18) — fora de `runIds`, que é "uma run por iteração".
 */
async function reevaluateCandidate(args: {
  cfg: TrainingConfig;
  apiKey: string;
  record: SessionRecord;
  iteration: number;
  selectionRun: RunRecord;
  controlId: string;
  candidateId: string;
  trainStages: StageSpec[];
  ledger: BudgetLedger;
  signal?: AbortSignal;
  /** D6 — reeval já iniciada numa tentativa anterior (run paga + minibatch). */
  resume?: SessionResumeReevalState;
}): Promise<{ reeval: PromotionReeval; run?: RunRecord }> {
  const { cfg, selectionRun, controlId, candidateId, trainStages, record } = args;
  const sessionId = record.id;
  const state = record.resumeState;
  const minibatchSorteado = pickReevalMinibatch(trainStages, seedFromId(`reeval:${sessionId}:${args.iteration}`));
  // D6: retomada de reeval já iniciada (mesma iteração/candidato/régua) —
  // reaproveita id e minibatch; a run volta do journal a US$ 0 ou é reusada
  // se já terminou.
  const podeRetomar = Boolean(
    args.resume &&
      args.resume.iteration === args.iteration &&
      args.resume.controlId === controlId &&
      args.resume.candidateId === candidateId &&
      args.resume.selectionRunId === selectionRun.id,
  );
  const minibatch = podeRetomar && args.resume ? args.resume.stages : minibatchSorteado;
  const base = { candidateId, controlId, size: minibatch.length, poolSize: trainStages.length };
  const control = selectionRun.contestants.find((c) => c.id === controlId);
  const candidate = selectionRun.contestants.find((c) => c.id === candidateId);
  // Sem régua/candidato/cenário não há evidência limpa: não confirma.
  if (!control || !candidate || minibatch.length === 0) {
    return { reeval: { ...base, gainPp: 0, confirmed: false } };
  }
  const runId = podeRetomar && args.resume ? args.resume.runId : randomUUID();
  const existing = podeRetomar ? await loadRun(runId).catch(() => null) : null;
  const journalEntries = podeRetomar ? await loadCallJournal(runId).catch(() => []) : [];
  if (!record.reevalRunIds?.includes(runId)) (record.reevalRunIds ??= []).push(runId);
  if (state) {
    state.phase = 'iteration';
    state.iteration = args.iteration;
    state.reeval = {
      iteration: args.iteration,
      runId,
      controlId,
      candidateId,
      selectionRunId: selectionRun.id,
      stages: minibatch,
      spentBeforeUsd: record.totalCostUsd ?? 0,
      journalPaidBeforeUsd: podeRetomar ? journalPaidUsd(journalEntries) : 0,
    };
    state.runIds = [...record.runIds];
    state.reevalRunIds = [...(record.reevalRunIds ?? [])];
    state.savedAt = nowIso();
  }
  await saveSession(record);
  const runConfig = {
    ...variationConfigFrom(cfg),
    stages: minibatch.length,
    customStages: undefined,
    scenarioSeed: undefined,
    // Só o veredito por referência decide; finais seriam custo sem uso aqui.
    duels: false,
  };
  const runOpts = {
    runId,
    contestants: [{ ...control }, { ...candidate }],
    pinnedStages: minibatch,
    sessionId,
    iteration: args.iteration,
    parentRunId: selectionRun.id,
    parentLedger: args.ledger,
    signal: args.signal,
  };
  // D6: run de reeval já terminou (finish/inconclusive/error) ⇒ reusa sem
  // re-executar; abortada/interrompida ⇒ retoma pelo journal.
  const run =
    existing && (existing.status === 'finished' || existing.status === 'inconclusive' || existing.status === 'error')
      ? existing
      : existing
        ? await resumeToCompletion({ previous: existing, entries: journalEntries }, args.apiKey, runOpts)
        : await runToCompletion(runConfig, args.apiKey, runOpts);
  if (run.status !== 'finished') {
    return { reeval: { ...base, runId, gainPp: 0, confirmed: false, runStatus: run.status }, run };
  }
  const { controlScores, championScores } = pairedStageScores(run.stages, controlId, candidateId);
  const d = reevalDecision(controlScores, championScores);
  return { reeval: { ...base, runId, pairing: d.pairing, gainPp: d.gainPp, confirmed: d.confirmed }, run };
}

async function trainingLoop(
  record: SessionRecord,
  apiKey: string,
  opts: StartTrainingOpts = {},
  resume?: { budgetUsd?: number; previousStatus?: string; previousStoppedReason?: string },
): Promise<void> {
  const cfg = record.config;
  const sessionId = record.id;
  // ── D6: estado de retomada (toda sessão nasce com `session-resume@1`) ──────
  const resuming = Boolean(resume);
  let state: SessionResumeState;
  if (resuming) {
    if (!sessionResumeStateValid(record.resumeState)) {
      throw new Error('Sessão sem estado de retomada válido — rode o treino de novo.');
    }
    state = record.resumeState;
  } else {
    state =
      record.resumeState && sessionResumeStateValid(record.resumeState)
        ? record.resumeState
        : (record.resumeState = initialSessionResumeState(cfg, sessionId));
  }
  // E1 — plano de rigor no log (o mesmo objeto vai no record/`--dry-run`).
  if (record.plan) {
    for (const linha of formatRigorPlan(record.plan)) log(sessionId, `rigor: ${linha}`);
  }
  const optimizerModelId = cfg.optimizerModelId ?? cfg.datagenModelId;
  const hasBase = Boolean(cfg.basePrompt && cfg.basePrompt.trim());
  // IMPL-002: ausente = margem pratica default max(1; 50/n), resolvida NO GATE
  // (depende do n de pares da iteracao). O gate tambem exige p ajustado <= 0,05.
  const minGain = cfg.minGain;
  // IMPL-051: paciencia configuravel (default 2, IMPL-013) — iteracoes seguidas
  // sem promocao antes de convergir.
  const patience = resolvePatience(cfg);

  // ── D4: holdout pinado/por data + livro-razão ─────────────────────────────
  // O split file vive em `library/<profile>/holdout-split.json`; o trainer lê os
  // papéis uma vez, o `selectionSplitView` (fonte única `resolveHoldoutPlan`) os
  // usa, e o plano resolvido grava papéis novos (itens novos mantêm a
  // proporção; antigos nunca mudam). Sem `training.holdout`, nada muda.
  const libraryProfile = cfg.libraryProfile;
  const holdoutByAtual = holdoutPolicy(cfg).by;
  let holdoutSplitAnterior: HoldoutSplitFile | undefined;
  let holdoutRolesPersistidos: HoldoutRoles | undefined;
  // D6 — os papéis D4 persistidos no estado vencem o arquivo da biblioteca
  // (se o split file mudou entre a queda e a retomada, a sessão continua com
  // os MESMOS papéis do início).
  if (resuming && state.holdoutPlan?.roles) holdoutRolesPersistidos = state.holdoutPlan.roles;
  if (cfg.holdout?.pinned === true && libraryProfile) {
    const lido = await readHoldoutSplit(libraryProfile);
    if (lido.error) {
      log(sessionId, `AVISO (holdout pinado): ${lido.error} — papéis recalculados e arquivo regravado`);
    } else if (lido.split) {
      holdoutSplitAnterior = lido.split;
      holdoutRolesPersistidos = lido.split.roles;
    }
  }
  // Plano PRÉVIO (i=0) quando as specs exatas já existem (biblioteca/customStages):
  // dá os índices de seleção ao plano de blocos (E2/E3) e o aviso de
  // quase-duplicata antes de gastar. O split EFETIVO segue sendo aplicado
  // depois da run 0, quando os cenários congelam (as specs são as mesmas).
  let holdoutPlanoPrevio: ResolvedHoldoutPlan<StageSpec> | undefined;
  const specsExatas = exactHoldoutSpecs(cfg);
  if (cfg.holdout !== undefined && specsExatas) {
    holdoutPlanoPrevio = resolveHoldoutPlan(specsExatas, cfg, holdoutRolesPersistidos);
  }
  let holdoutPinnedEfetivo = Boolean(holdoutPlanoPrevio?.pinned);
  let holdoutByEfetivo = holdoutPlanoPrevio?.by ?? holdoutByAtual;
  if (resuming && state.holdoutPlan) {
    holdoutPinnedEfetivo = state.holdoutPlan.pinned;
    holdoutByEfetivo = state.holdoutPlan.by;
  }

  // Catalogo quente antes do primeiro gasto (senao o custo sai 0 e a porta de
  // orcamento acha que tudo e de graca).
  const catalogo = await listModels(apiKey).catch(() => []);

  // ── D6: gasto anterior nunca recobrado; teto novo vale para o que falta ───
  // O record guarda o total CUMULATIVO. Se a tentativa anterior morreu com uma
  // run filha em voo ANTES de o trainer sincronizar o ledger, as chamadas
  // concluídas estão no journal da run (e não no record): somamos esse delta
  // uma única vez ao gasto anterior — o replay seguinte sai a US$ 0.
  const priorSpentGravado =
    typeof record.totalCostUsd === 'number' && Number.isFinite(record.totalCostUsd) ? record.totalCostUsd : 0;
  const priorPendingUsd =
    typeof record.costLedger?.pendingUsd === 'number' && Number.isFinite(record.costLedger.pendingUsd)
      ? record.costLedger.pendingUsd
      : 0;
  let priorSpentUsd = priorSpentGravado;
  if (resuming) {
    const reconciliarPendente = async (
      pendente: { runId: string; spentBeforeUsd?: number; journalPaidBeforeUsd?: number } | undefined,
    ): Promise<void> => {
      if (!pendente) return;
      const before = typeof pendente.spentBeforeUsd === 'number' ? pendente.spentBeforeUsd : priorSpentGravado;
      if (priorSpentUsd > before + 1e-9) return; // já sincronizado no último save do record
      const prev = await loadRun(pendente.runId).catch(() => null);
      if (prev && (prev.status === 'finished' || prev.status === 'inconclusive' || prev.status === 'error')) {
        // run terminou e o custo dela não chegou ao record
        priorSpentUsd += typeof prev.totalCostUsd === 'number' && Number.isFinite(prev.totalCostUsd) ? prev.totalCostUsd : 0;
      } else {
        let j = 0;
        try {
          j = journalPaidUsd(await loadCallJournal(pendente.runId));
        } catch {
          j = 0;
        }
        priorSpentUsd += Math.max(0, j - (pendente.journalPaidBeforeUsd ?? 0));
      }
    };
    await reconciliarPendente(state.current);
    await reconciliarPendente(state.reeval);
    if (!record.holdout) await reconciliarPendente(state.holdout);
  }
  const continuationCap = resuming
    ? typeof resume?.budgetUsd === 'number'
      ? resume.budgetUsd
      : typeof cfg.budgetUsd === 'number'
        ? Math.max(0, cfg.budgetUsd - priorSpentUsd - priorPendingUsd)
        : undefined
    : undefined;
  const totalBudgetUsd = resuming
    ? continuationCap !== undefined
      ? priorSpentUsd + priorPendingUsd + continuationCap
      : undefined
    : cfg.budgetUsd;
  // UM ledger raiz para a sessao inteira: o teto e da sessao, nao da iteracao.
  // Com `parentLedger` (CLI, IMPL-031) a sessao e filha dele — o teto continua
  // UM so, na raiz, e a reserva passa tambem pelo ledger da maquina.
  const ledgerBudget = resuming
    ? opts.parentLedger
      ? continuationCap
      : continuationCap !== undefined
        ? priorSpentUsd + priorPendingUsd + continuationCap
        : undefined
    : cfg.budgetUsd;
  const ledger =
    opts.parentLedger?.fork() ??
    new BudgetLedger({
      budgetUsd: ledgerBudget,
      signal: opts.signal,
      estimateCall: makeCallEstimator(catalogo, { maxPricePerMTok: cfg.maxPricePerMTok }),
    });
  if (resuming && (priorSpentUsd > 0 || priorPendingUsd > 0 || record.costByRole || record.costLedger)) {
    seedLedgerFromPrior(ledger, {
      spentUsd: priorSpentUsd,
      pendingUsd: priorPendingUsd,
      ...(record.costByRole ? { byRole: record.costByRole } : {}),
      ...(record.costAccuracy ? { accuracy: record.costAccuracy } : {}),
      ...(record.costLedger ? { summary: record.costLedger } : {}),
    });
  }
  const resumedPendingEntries =
    resuming && record.costLedger?.pendingEntries ? [...record.costLedger.pendingEntries] : [];
  const ctx: RunCtx = { signal: opts.signal, sink: ledger };
  record.budgetUsd = totalBudgetUsd;
  if (resuming) {
    record.resume = sessionResumeInfoFor(
      {
        ...record,
        status: resume?.previousStatus ?? record.status,
        ...(resume?.previousStoppedReason ? { stoppedReason: resume.previousStoppedReason } : {}),
      },
      {
      priorSpentUsd,
      priorPendingUsd,
      ...(continuationCap !== undefined ? { budgetUsd: continuationCap } : {}),
      ...(totalBudgetUsd !== undefined ? { totalBudgetUsd } : {}),
      },
    );
    state.priorSpentUsd = priorSpentUsd;
    state.priorPendingUsd = priorPendingUsd;
    state.attempts = record.resume.attempt;
    state.savedAt = nowIso();
  }
  // IMPL-075: modo AUDITÁVEL da sessão — juiz, duelo e gabarito com provedor travado
  // (só liga; as runs das iterações são forks e herdam, além de lerem
  // `config.auditable` repassado por variationConfigFrom).
  if (cfg.auditable) ledger.setAuditableRoles(AUDITABLE_ROLES);
  // IMPL-080 (R-08:REC-3): cache EXATO de vereditos com escopo da SESSÃO — a
  // régua (carry/original) re-julgada a cada iteração com a MESMA pergunta, o
  // MESMO gabarito e a MESMA resposta não paga o juiz de novo. Re-teste
  // amostral (~10%) obrigatório dentro do cache; área sensível desliga no
  // gateway (fail-closed). A re-avaliação limpa e o holdout rodam SEM ele
  // (`semCache`): reusar veredito ali reintroduziria a correlação com a
  // seleção que eles existem para quebrar.
  // D6 — reidrata o cache de vereditos do retrato gravado no estado: as
  // iterações seguintes continuam acertando os vereditos já pagos (o cache
  // nasce das runs filhas gravadas, nunca de uma chamada nova).
  const verdictCache =
    opts.verdictCache === false
      ? undefined
      : resuming && state.verdictCache
        ? (() => {
            const c = opts.verdictCache ?? new VerdictCache();
            c.importState(state.verdictCache);
            return c;
          })()
        : (opts.verdictCache ?? new VerdictCache());
  if (verdictCache) ledger.setVerdictCache(verdictCache);
  const semCache = (): BudgetLedger => {
    const f = ledger.fork();
    f.setVerdictCache(null);
    return f;
  };
  // IMPL-065/IMPL-061: gabaritos HUMANOS (os que o usuário trouxe na config).
  // O orchestrator preenche `reference` por IA onde falta — só o índice separa.
  const humanRefs = humanReferenceIndex(cfg.customStages, cfg.scenarioSeed);
  // IMPL-066 (R-20:REC-2): capacidades do modelo sob teste DIRETO do catálogo
  // (reasoning.mandatory, degraus aceitos) — antes nenhum chamador as passava
  // e cot/fewshot eram propostas a modelos que sempre raciocinam.
  const targetModel = targetModelFor(catalogo, cfg.contestantModelId);

  // Porta de orcamento: preco desconhecido pelo pior caso (IMPL-018).
  const estimateIteration = (stages?: StageSpec[]) => estimateRunCost(
    estimateInputFromConfig(stages?.length ? { ...cfg, customStages: stages, stages: stages.length } : cfg),
    catalogo,
    { unknownPrice: 'worst-case' },
  ).perIteration;
  const estIter = estimateIteration();

  const syncLedger = (): void => {
    const snap = ledger.snapshot();
    record.totalCostUsd = snap.spentUsd;
    record.costByRole = snap.byRole;
    record.costAccuracy = snap.accuracy;
    const sum = ledger.summary(); // IMPL-017: spent/committed/pending
    // Pendentes anteriores não estão no `pendingSet` deste ledger: preserva as
    // entradas e a contagem delas no resumo cumulativo (o `pendingUsd` já foi
    // semeado e soma o das duas partes).
    record.costLedger =
      resumedPendingEntries.length > 0
        ? {
            ...sum,
            pendingCalls: sum.pendingCalls + resumedPendingEntries.length,
            pendingEntries: [...resumedPendingEntries, ...(sum.pendingEntries ?? [])],
          }
        : sum;
  };

  if (resuming) syncLedger();
  await saveSession(record);
  emitSessionEvent({ type: 'session.started', sessionId, record });
  log(
    sessionId,
    resuming
      ? `retomando: ${state.phase === 'iteration' ? `iteração ${(state.current?.iteration ?? state.iteration) + 1}` : `fase ${state.phase}`}, ` +
          `gasto anterior US$ ${priorSpentUsd.toFixed(4)}, teto da continuação ${continuationCap === undefined ? 'nenhum' : `US$ ${continuationCap.toFixed(2)}`}`
      : `started: ${cfg.iterations} iteracoes (minGain=${minGain ?? 'auto max(1; 50/n)'}, gate max-T a 5%, paciencia ${patience})`,
  );
  // web-live#5: o gate da melhor de K é exato — com poucos cenários de SELEÇÃO
  // ele matematicamente não promove (ou promove só sem nenhum empate). Avisa
  // ALTO no início, antes de gastar: a sessão roda (o usuário pode querer só
  // o diagnóstico), mas ninguém lê "0 promoções" como "o prompt já era ótimo".
  const poder = trainingPromotionPower({
    stages: plannedTrainingStages(cfg),
    holdoutRatio: cfg.holdoutRatio,
    techniques: cfg.techniqueIds?.length,
  });
  if (poder.message) log(sessionId, `AVISO (poder do gate): ${poder.message}`);

  // D6 — cenários pinados e fatia de holdout vêm do estado persistido; a
  // partir daqui não ficam mais "só em memória" (o checkpoint os grava).
  let pinnedStages: StageSpec[] | undefined = resuming ? state.pinnedStages : undefined;
  let holdoutStages: StageSpec[] = resuming ? [...(state.holdoutStages ?? [])] : [];
  // Holdout ainda devido: há fatia reservada sem resultado, ou a sessão parou
  // antes de os cenários congelarem (fatia não decidida, holdout ligado).
  const holdoutPendente = (): boolean =>
    !record.holdout && (holdoutStages.length > 0 || (!record.pinnedStages && cfg.holdoutRatio !== 0));
  let prevRun: RunRecord | undefined;
  // F4.1: pool Pareto (populacao diversa). maxSize 1 = elitismo classico.
  const poolSize = Math.max(1, Math.round(cfg.paretoPool ?? 1));
  let pool: PoolMember[] = [];
  const usoPai: Record<string, number> = {};
  // IMPL-060: runs por id — o dossiê de lições de cada membro do pool vem da
  // run DELE (não da última run, nem do campeão).
  const runsById = new Map<string, RunRecord>();
  // IMPL-062 (R-02b:REC-4): com FATIA ÚNICA a dominância de Pareto vira
  // comparação de média — o treino roda como elitismo EXPLÍCITO (sem estado de
  // pool/paretoFront). O pool só se forma com poolSize > 1 E fatias múltiplas
  // (só conhecidas depois da iteração 0, quando os cenários congelam).
  let fatiasMultiplas = false;
  let todasSpecs: StageSpec[] = [];
  let nInstancias = 0;
  // F4.2: 1o hash do contrato do juiz visto na sessao (detecta drift).
  let primeiroIdJuiz: JudgeIdentity | undefined;
  let champion: Champion | undefined;
  // Id que o campeao teve na run MAIS RECENTE (promovido: o id da variante;
  // convergido: a regua, que segurou o titulo). Usado na linhagem e no
  // pareamento da significancia.
  let championIdInLastRun = '';
  // IMPL-013: paciência — iterações SEGUIDAS sem promoção (encerra em 2).
  let semPromocao = 0;
  // Enquanto nada foi promovido o campeão É a base: o carry já a re-testa, e
  // repetir o 'original' seria um candidato nulo pago (e mais um no max-T).
  let promovidas = 0;
  // F4 — costuras do treinador: fontes de candidatos e política de seleção.
  // O registro é resolvido UMA vez por sessão (config `candidates.sources` ou
  // seletores registrados); `opts.*` injeta direto (testes/chamador direto).
  const candidateSources = opts.candidateSources ?? resolveCandidateSources(cfg);
  const selectionPolicy = opts.selectionPolicy ?? resolveSelectionPolicy(cfg);
  const gateway = opts.gateway ?? getGateway();
  // IMPL-013: K ≤ 6 técnicas por iteração; acima disso elas rodam na sessão.
  // A semente é a MESMA de antes (`techniques:<sessionId>`) e agora também é a
  // `seed` entregue às fontes (o rodízio da fonte `techniques` a usa igual).
  const techSeed =
    resuming && typeof state.seed === 'number' && Number.isFinite(state.seed)
      ? state.seed
      : seedFromId(`techniques:${sessionId}`);
  const candidateSeed = techSeed;
  const totalSlots = variantsCapFor(cfg);
  const sourceSlots = slotsForSources(totalSlots, candidateSources.length);

  // ── D6: restaura o laço do checkpoint (pool, campeão, paciência, split) ────
  // As runs filhas continuam sendo a fonte de verdade dos textos/vereditos;
  // o estado é o mínimo para reconstruir o laço EXATAMENTE como se nada tivesse
  // parado (mesmo pool/pai, mesma semente, mesmas paradas, mesmo split).
  let startI = 0;
  let resumeCurrent: SessionResumeIterationState | undefined;
  // D6 — lições renderizadas da última proposta (auditoria/retomada).
  let ultimasLicoes: string | undefined;
  if (resuming) {
    todasSpecs = state.todasSpecs ? [...state.todasSpecs] : [];
    champion = state.champion ? { ...state.champion } : undefined;
    championIdInLastRun = state.championIdInLastRun ?? '';
    semPromocao = state.semPromocao ?? 0;
    promovidas = state.promovidas ?? 0;
    ultimasLicoes = state.lessons;
    pool = (state.pool ?? []).map((m) => ({
      id: m.id,
      ...(m.label !== undefined ? { label: m.label } : {}),
      bySlice: { ...m.bySlice },
      text: m.text,
      runId: m.runId,
      contestantId: m.contestantId,
    }));
    Object.assign(usoPai, state.usoPai ?? {});
    primeiroIdJuiz = state.firstJudgeIdentity ? { ...state.firstJudgeIdentity } : undefined;
    record.judgeDrift = state.judgeDrift;
    nInstancias = pinnedStages?.length ?? 0;
    fatiasMultiplas = pinnedStages ? sliceKeysOf(pinnedStages).length > 1 : false;
    if (pinnedStages) record.pinnedStages = pinnedStages;
    record.pool = pool.length > 0 ? pool.map((m) => ({ id: m.id, label: m.label ?? m.id, bySlice: m.bySlice })) : undefined;
    if (state.paretoMetrics) record.paretoMetrics = state.paretoMetrics;
    record.runIds = [...(state.runIds ?? [])];
    record.reevalRunIds = state.reevalRunIds ? [...state.reevalRunIds] : undefined;
    record.failureCountByRole = state.failureCountByRole ? { ...state.failureCountByRole } : undefined;
    record.convergedAtIteration = state.convergedAtIteration;
    record.convergenceReason = state.convergenceReason;
    // Só os motivos da iteração 0 (`disabled`/`min-scenarios`) sobrevivem à
    // retomada; `budget`/`cancelled`/`no-change`/`no-base`/`run-failed` são
    // reavaliados no gate final com o orçamento novo.
    const skipDaIt0 =
      state.holdoutSkipReason === 'disabled' || state.holdoutSkipReason === 'min-scenarios'
        ? state.holdoutSkipReason
        : undefined;
    record.holdoutSkipReason = skipDaIt0;
    record.holdoutSkipped = skipDaIt0 ? holdoutSkipLeavesUnvalidated(skipDaIt0) : undefined;
    const fechadas =
      state.phase === 'loop' || state.phase === 'holdout' || state.phase === 'finalizing'
        ? state.iteration
        : (state.current?.iteration ?? state.iteration);
    record.bestPromptByIteration = record.bestPromptByIteration.filter((it) => it.iteration < fechadas);
    // `prevRun` = visão de seleção da última iteração fechada; runs do pool
    // carregadas para o dossiê de lições (as MESMAS regras do laço).
    const selRunDe = async (rid: string): Promise<RunRecord | undefined> => {
      const raw = await loadRun(rid).catch(() => null);
      if (!raw) return undefined;
      const it = raw.iteration ?? 0;
      return selectionSplitView(raw, {
        iteration: it,
        pinnedStages,
        holdoutStages,
        holdoutRatio: cfg.holdoutRatio,
        ...(cfg.holdout !== undefined ? { holdout: cfg.holdout } : {}),
        ...(it === 0 && state.holdoutPlan?.roles ? { holdoutRoles: state.holdoutPlan.roles } : {}),
      }).view as RunRecord;
    };
    if (state.prevRunId) {
      const view = await selRunDe(state.prevRunId);
      if (view) {
        prevRun = view;
        runsById.set(view.id, view);
      }
    }
    for (const m of pool) {
      if (runsById.has(m.runId)) continue;
      const view = await selRunDe(m.runId);
      if (view) runsById.set(view.id, view);
    }
    startI = state.loopDone || state.phase === 'holdout' || state.phase === 'finalizing'
      ? cfg.iterations
      : (state.current?.iteration ?? state.iteration);
    resumeCurrent = state.current;
    log(
      sessionId,
      `retomada: fase ${state.phase}, próxima iteração ${startI + 1}/${cfg.iterations}, ` +
        `${record.bestPromptByIteration.length} fechada(s), ${resumeCurrent ? `run ${resumeCurrent.runId} pendente` : 'sem run pendente'}`,
    );
  }

  // ── P4 — ALOCAÇÃO ADAPTATIVA DE TÉCNICAS ────────────────────────────────────
  // `allocation: 'rotation'` (default) mantém o rodízio de `main`; `adaptive`
  // sorteia por Thompson com exploração mínima (`src/engine/training/allocation.ts`).
  // O estado só existe quando `candidates.allocation` ou `candidates.techniqueStats`
  // foi configurado: sem o campo novo, record e laço são os de `main` (dourado
  // F4/V1). O estado da sessão vai para `record.techniqueAllocation`; o arquivo
  // opcional `technique-stats@1` (por chave modelo+perfil) é lido aqui e gravado
  // no fim. A alocação NÃO decide promoção — o gate e a reavaliação seguem iguais.
  const allocationTracked = allocationRecordEnabled(cfg);
  const allocationMode = allocationModeOf(cfg);
  let allocationState: TechniqueAllocationRecord | undefined;
  const statsPathRaw = techniqueStatsPathOf(cfg);
  const statsPath = statsPathRaw
    ? isAbsolutePath(statsPathRaw)
      ? statsPathRaw
      : resolvePath(statsPathRaw)
    : undefined;
  let statsPriorFile: TechniqueStatsFile | undefined;
  let statsWritable = true;
  let statsSessions = 0;
  let statsPersisted = false;
  // Grava o estado da sessão no arquivo `technique-stats@1` (opcional): o
  // registro da chave modelo+perfil é atualizado e os demais preservados.
  // Falha nunca derruba a sessão; fica registrada em `stats.error`.
  const persistAllocationStats = async (): Promise<void> => {
    if (!allocationState || !statsPath || statsPersisted) return;
    statsPersisted = true;
    if (!statsWritable) {
      allocationState = withAllocationStats(allocationState, {
        saved: false,
        ...(allocationState.stats?.error
          ? {}
          : { error: 'arquivo inválido/ilegível — não sobrescrito (corrija ou apague o arquivo)' }),
      });
      record.techniqueAllocation = allocationState;
      return;
    }
    try {
      const parts = techniqueStatsPartsForConfig(cfg);
      const entry = buildTechniqueStatsEntry(allocationState, parts, {
        updatedAt: nowIso(),
        sessions: statsSessions + 1,
      });
      const arquivo = upsertTechniqueStatsEntry(statsPriorFile, entry);
      await mkdirFs(dirnamePath(statsPath), { recursive: true });
      await writeFsFile(statsPath, serializeTechniqueStatsFile(arquivo), 'utf-8');
      statsPriorFile = arquivo;
      statsSessions += 1;
      allocationState = withAllocationStats(allocationState, { saved: true });
      log(
        sessionId,
        `estatísticas de técnicas gravadas em ${statsPath} (${Object.keys(entry.byTechnique).length} técnica(s); ` +
          `${entry.modelId}${entry.profile ? `/${entry.profile}` : ''})`,
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      allocationState = withAllocationStats(allocationState, { saved: false, error: msg });
      log(
        sessionId,
        `AVISO (estatísticas de técnicas): não consegui gravar "${statsPath}" (${msg}) — estado fica só no record`,
      );
    }
    record.techniqueAllocation = allocationState;
  };
  // D6 — retomada: o estado da alocação vive no record (`techniqueAllocation`);
  // preserva-o em vez de recriar do zero (a seleção já feita não é repetida).
  const allocationAnterior = resuming ? record.techniqueAllocation : undefined;
  if (allocationTracked) {
    // 1) Ruído medido (F3): perfil `noise` da chave → histórico → tabela. É a
    //    MESMA precedência do `estimate`/`--dry-run`; sem perfil/histórico, a
    //    tabela (σd = 0,5). Falha vira aviso e cai na tabela.
    let noise: TechniqueAllocationNoise = defaultAllocationNoise();
    try {
      const res = await resolveNoiseCalibration(cfg);
      for (const w of res.warnings) log(sessionId, `AVISO (ruído F3): ${w}`);
      if (res.error) {
        log(
          sessionId,
          `AVISO (ruído F3): perfil de ruído inutilizável (${res.error.message}) — usando a tabela (σd=0,5)`,
        );
      }
      if (res.calibration) {
        noise = {
          sigmaD: res.calibration.sigmaD,
          source: res.calibration.source,
          ...(res.calibration.date ? { date: res.calibration.date } : {}),
          ...(res.calibration.n !== undefined ? { pairs: res.calibration.n } : {}),
          ...(res.calibration.key ? { key: res.calibration.key } : {}),
        };
      }
    } catch (err) {
      log(
        sessionId,
        `AVISO (ruído F3): não consegui resolver o σd medido (${err instanceof Error ? err.message : String(err)}) — usando a tabela (σd=0,5)`,
      );
    }
    // 2) Arquivo opcional entre sessões (`technique-stats@1`): carrega só o
    //    registro da chave modelo+perfil desta sessão; outro modelo/perfil (ou
    //    arquivo inválido) é IGNORADO com aviso. Ausente = primeira sessão.
    const parts = techniqueStatsPartsForConfig(cfg);
    let statsInfo: TechniqueAllocationStatsInfo = statsPath
      ? { path: statsPath, key: techniqueStatsKey(parts) }
      : {};
    let prior: Record<string, TechniqueStatsArm> | null = null;
    if (statsPath) {
      try {
        const raw = await readFsFile(statsPath, 'utf-8');
        let json: unknown;
        try {
          json = JSON.parse(raw) as unknown;
        } catch {
          throw new Error('JSON inválido');
        }
        const parsed = parseTechniqueStatsFile(json);
        if (parsed) statsPriorFile = parsed;
        const res = resolveTechniqueStats(json, parts);
        if (res.entry) {
          prior = res.entry.byTechnique;
          statsSessions = priorSessionsOf(res.entry);
          statsInfo = { ...statsInfo, loaded: true };
          log(
            sessionId,
            `estatísticas de técnicas carregadas de ${statsPath} (${Object.keys(res.entry.byTechnique).length} técnica(s); ` +
              `${res.entry.modelId}${res.entry.profile ? `/${res.entry.profile}` : ''})`,
          );
        } else {
          statsWritable = res.ignored !== 'invalid';
          statsInfo = {
            ...statsInfo,
            ignored: res.ignored ?? 'invalid',
            ...(res.warning ? { warning: res.warning } : {}),
          };
          if (res.warning) log(sessionId, `AVISO (estatísticas de técnicas): ${res.warning}`);
        }
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code;
        if (code === 'ENOENT') {
          statsSessions = 0; // primeira sessão: o arquivo nasce no fim
        } else {
          const msg = err instanceof Error ? err.message : String(err);
          statsWritable = false;
          statsInfo = {
            ...statsInfo,
            ignored: 'invalid',
            warning:
              `estatísticas de técnicas ignoradas: não consegui ler "${statsPath}" (${msg}) — ` +
              'seguindo só com o estado desta sessão.',
          };
          log(sessionId, `AVISO (estatísticas de técnicas): ${statsInfo.warning}`);
        }
      }
    }
    allocationState = emptyAllocationState({
      allocation: allocationMode,
      noise,
      ...(prior ? { prior } : {}),
      stats: statsInfo,
    });
    record.techniqueAllocation = allocationState;
    log(
      sessionId,
      `alocação de técnicas: ${allocationMode}${statsPath ? ` (arquivo ${statsPath})` : ''}; ` +
        `ruído σd=${noise.sigmaD.toFixed(2)} (${noise.source})`,
    );
  }
  if (allocationAnterior) {
    allocationState = allocationAnterior;
    record.techniqueAllocation = allocationAnterior;
    if (allocationAnterior.stats?.saved === true) statsPersisted = true;
  }
  // IMPL-061: conjunto rotulado (demos few-shot REAIS) da iteração 0. Os
  // cenários só congelam DEPOIS da run 0 — então aqui só entra lista EXATA da
  // config (customStages, ou seed que já cobre `stages`) e só quando NENHUMA
  // fatia de holdout vai sair dela: demo tirada de um futuro cenário de holdout
  // tornaria o teste cego visível. Da iteração 1 em diante: o treino pinado.
  const labeledIt0 = ((): LabeledScenario[] => {
    const exata = cfg.customStages?.length
      ? cfg.customStages
      : (cfg.scenarioSeed?.length ?? 0) >= cfg.stages
        ? cfg.scenarioSeed
        : undefined;
    if (!exata) return [];
    const reservaria =
      cfg.holdoutRatio === 0
        ? 0
        : (holdoutPlanoPrevio ?? resolveHoldoutPlan(exata, cfg, holdoutRolesPersistidos)).holdout.length;
    return reservaria > 0 ? [] : trainingLabeledPool(exata, humanRefs);
  })();

  // IMPL-062: escolha do PAI da próxima derivação. Elitismo explícito (fatia
  // única) não tem pai — o campeão é a base. Com pool, o pai sai do pool:
  // amostragem ∝ COBERTURA (quantas instâncias o candidato vence) quando a
  // feature-flag está ligada E n ≥ 20; senão, o rodízio pelo menos usado.
  const selecionarPai = (): PoolMember | undefined => {
    if (!(poolSize > 1 && fatiasMultiplas && pool.length)) return undefined;
    const coberturaAtiva = cfg.paretoCoverageSampling === true && nInstancias >= PARETO_MIN_N;
    const pai = coberturaAtiva
      ? pickParentByCoverage(
          pool,
          coverageWins(Object.fromEntries(pool.map((m) => [m.id, scenarioScoresOf(runsById.get(m.runId), m.contestantId)]))),
        )
      : pickParent(pool, usoPai);
    if (pai) usoPai[pai.id] = (usoPai[pai.id] ?? 0) + 1;
    return pai;
  };

  // IMPL-080: o cache de vereditos da sessão no log (hits/total e re-testes).
  const logVerdictCache = (): void => {
    const st = verdictCache?.stats();
    if (!st) return;
    if (st.cacheTotal === 0) return;
    log(
      sessionId,
      `cache de vereditos: ${st.cacheHits}/${st.cacheTotal} reusados, ${st.retests} re-teste(s) amostral(is), ` +
        `${st.disagreements} discordancia(s)${st.invalidations ? `, ${st.invalidations} invalidacao(oes)` : ''}`,
    );
  };

  // IMPL-062: métricas do pool reportadas (fração de pares não dominados +
  // tamanho do front) com alerta de RUÍDO (fração > 0,6 com n < 20).
  const registrarDiagnostico = (): void => {
    const ativo = poolSize > 1 && fatiasMultiplas;
    const diag = paretoDiagnostics(pool, nInstancias);
    record.paretoMetrics = ativo
      ? { mode: 'pareto', ...diag }
      : { mode: 'elitismo', n: nInstancias, frontSize: champion ? 1 : 0, nonDominatedPairFraction: 0 };
    if (!ativo) return;
    log(
      sessionId,
      `pool Pareto: front ${diag.frontSize}/${pool.length}, pares nao dominados ${(diag.nonDominatedPairFraction * 100).toFixed(0)}%` +
        (diag.noiseAlert
          ? ` — ALERTA: front = RUIDO (fração de pares não dominados > 60% com n=${diag.n} < ${PARETO_MIN_N})`
          : ''),
    );
  };

  // D6 — grava o estado do laço no record e persiste. Chamado no início, no
  // fim de cada iteração e depois de cada parada/bloco (via `recordLook`).
  const salvarEstado = async (extra: Partial<SessionResumeState> = {}): Promise<void> => {
    state.savedAt = nowIso();
    state.promovidas = promovidas;
    state.semPromocao = semPromocao;
    state.patience = patience;
    state.lessons = ultimasLicoes;
    state.selectionPolicyId = selectionPolicy.id;
    state.candidateSourceIds = candidateSources.map((s) => s.id);
    state.champion = champion ? { ...champion } : undefined;
    state.championIdInLastRun = championIdInLastRun;
    state.pool = serializePool(pool);
    state.usoPai = { ...usoPai };
    state.prevRunId = prevRun?.id;
    state.todasSpecs = todasSpecs.length ? [...todasSpecs] : undefined;
    state.pinnedStages = pinnedStages;
    state.holdoutStages = [...holdoutStages];
    state.holdoutPlan = {
      ...(holdoutRolesPersistidos ? { roles: holdoutRolesPersistidos } : {}),
      pinned: holdoutPinnedEfetivo,
      by: holdoutByEfetivo,
    };
    state.firstJudgeIdentity = primeiroIdJuiz;
    state.judgeDrift = record.judgeDrift;
    state.convergedAtIteration = record.convergedAtIteration;
    state.convergenceReason = record.convergenceReason;
    state.holdoutSkipped = record.holdoutSkipped;
    state.holdoutSkipReason = record.holdoutSkipReason;
    state.paretoMetrics = record.paretoMetrics;
    state.runIds = [...record.runIds];
    state.reevalRunIds = record.reevalRunIds ? [...record.reevalRunIds] : undefined;
    state.failureCountByRole = record.failureCountByRole ? { ...record.failureCountByRole } : undefined;
    state.verdictCache = verdictCache?.exportState();
    state.iterations = cfg.iterations;
    Object.assign(state, extra);
    await saveSession(record);
  };

  let loopCompletou = true;
  try {
    // LGPD (IMPL-041): recusa a sessão sensível fora da allowlist ANTES do
    // reescritor da iteração 0 (que roda antes da 1ª run e do pré-voo dela).
    // IMPL-040: + liga o roteamento ZDR forçado no ledger da SESSÃO (o
    // reescritor e todas as runs aninhadas, que são forks dele, herdam).
    ledger.setSensitiveRouting((await enforceRunCompliance(cfg)).sensitiveRouting);
    for (let i = startI; i < cfg.iterations; i++) {
      const inProgress = Boolean(resumeCurrent && resumeCurrent.iteration === i);
      // Porta suave por ITERACAO: uma iteracao inteira e descartavel, e parar
      // aqui deixa o campeao da anterior intacto. Compara contra `high`, nao
      // `low` — comecar uma iteracao que provavelmente nao termina e o
      // desperdicio que este gate existe para evitar.
      ledger.throwIfCancelled();
      // D6: iteração em andamento na retomada já teve parte paga no journal —
      // a porta dura do ledger (teto da continuação) decide o resto; não a
      // barramos aqui com a estimativa cheia.
      // No perfil com teto de raciocínio integrado, projetar os casos que
      // realmente rodam após o split. O holdout já tem porta própria.
      const estimateNext = i > 0 && cfg.azure && pinnedStages?.length
        ? estimateIteration(pinnedStages)
        : estIter;
      if (i > 0 && !inProgress && !ledger.canAfford(estimateNext)) {
        record.budgetExhausted = true;
        record.stoppedAtPhase = 'competitors';
        record.stoppedReason = 'budget';
        record.stoppedAtIteration = i;
        log(sessionId, `orcamento esgotado antes da iteracao ${i + 1}; encerrando com o campeao atual`);
        loopCompletou = false;
        await salvarEstado({ loopDone: false, phase: 'loop', iteration: i });
        break;
      }

      // D6 — iteração já iniciada (retomada): reaproveita os candidatos
      // gravados; NÃO re-propõe (o reescritor não é chamado de novo).
      const championInfo: CandidateChampion | undefined = champion
        ? { contestantId: champion.contestantId, systemPrompt: champion.systemPrompt, label: champion.label }
        : undefined;
      let contestants: Contestant[];
      if (inProgress && resumeCurrent) {
        contestants = resumeCurrent.contestants;
        log(
          sessionId,
          `iteracao ${i + 1}/${cfg.iterations} retomada -> run ${resumeCurrent.runId} (${contestants.length} variantes)`,
        );
      } else {
      // 1) Resolve as variantes desta iteracao (F4: fontes de candidatos).
      // A fonte default `techniques` embrulha o rodízio + o reescritor atuais;
      // fontes novas (P1/P2/testes) entram pelo registro sem tocar aqui. O
      // trainer segue dono do contexto (pai/pool, lições, reflexão LLM, demos).
      let basePromptFonte: string | undefined;
      let licoesFonte: string | undefined;
      let rotuladosFonte: LabeledScenario[];
      if (i === 0) {
        basePromptFonte = cfg.basePrompt;
        rotuladosFonte = labeledIt0;
      } else {
        // IMPL-060/IMPL-062: a base de derivação é o PAI (pool Pareto com
        // fatias múltiplas) ou o campeão (elitismo explícito). O dossiê de
        // lições vem da run do PRÓPRIO pai — antes eram sempre as falhas do
        // campeão, o mesmo bloco injetado em todas as K variantes.
        const pai = selecionarPai();
        const dossieRun = pai ? runsById.get(pai.runId) : prevRun;
        const dossieDono = pai ? pai.contestantId : championIdInLastRun;
        // IMPL-013: com paciência a iteração anterior pode não ter promovido —
        // o campeão rodou nela como 'carry'; `v<k>` de lá é OUTRA variante. O
        // dono do dossiê é o que vale (o id da SUA run).
        const dossie =
          lessonsEnabled(cfg) && dossieRun && dossieDono
            ? buildLessonDossier(dossieRun, dossieDono, {
                maxLessonTokens: cfg.maxLessonTokens,
                includeReference: cfg.lessonsIncludeReference,
              })
            : undefined;
        // IMPL-060, critério 3: truncagem NUNCA é silensiosa — vai para o log.
        const avisoTruncagem = dossie ? lessonTruncationNotice(dossie) : undefined;
        if (avisoTruncagem) log(sessionId, avisoTruncagem);
        const hint0 = dossie ? renderLessonDossier(dossie) : '';
        // Reflexao GEPA POR LLM (opt-in, §7.5): o meta-modelo reescreve as
        // licoes deterministicas num bloco acionavel. Custo extra contado no
        // ledger; falha DEGRADA para o deterministico — nunca derruba a iteracao.
        let hint = hint0;
        if (hint0 && cfg.reflection === 'llm') {
          try {
            hint = await llmReflectLessons({
              apiKey,
              modelId: optimizerModelId,
              baseLessons: hint0,
              theme: cfg.theme,
              reasoningLevel: cfg.reasoning?.rewriter,
              timeoutMs: cfg.timeoutMs,
              ctx,
              maxPricePerMTok: cfg.maxPricePerMTok,
            });
            log(sessionId, `reflexao LLM aplicada (${hint.length} chars de licoes)`);
          } catch (err) {
            if (isControlSignal(err)) throw err;
            log(
              sessionId,
              `reflexao LLM falhou; licoes deterministicas seguem: ${err instanceof Error ? err.message : String(err)}`,
            );
            hint = hint0;
          }
        }
        // F4.1: com pool >1 a base de DERIVACAO vem do pai amostrado (pais
        // diversos — o GEPA mostra que colapsar num unico campeao e preso a
        // otimo local). A REGUA ('carry') continua sendo o campeao: o gate por
        // margem nao muda de significado.
        basePromptFonte = pai?.text ?? champion!.systemPrompt;
        licoesFonte = hint;
        ultimasLicoes = hint;
        // IMPL-061: demos do TREINO pinado (holdout fora; só âncora humana).
        rotuladosFonte = trainingLabeledPool(pinnedStages ?? [], humanRefs);
      }
      // P4 — escolha das técnicas/fontes da iteração. Só roda com o estado de
      // alocação ativo (`allocation` ou `techniqueStats` configurados): em
      // `rotation` a config passada à fonte é a MESMA de `main` (rodízio byte a
      // byte); em `adaptive` a fonte `techniques` recebe as técnicas sorteadas
      // por um clone da config (`techniqueIds` já cabe nas vagas, então
      // `techniquesForIteration` devolve a lista como está — sem tocar na fonte).
      let iterationTechniques: string[] | undefined;
      const sourceConfigs: TrainingConfig[] = candidateSources.map(() => cfg);
      let slotsPerSource: number[] = sourceSlots;
      let iterationSourceSlots: Record<string, number> | undefined;
      if (allocationState) {
        const adaptiveSlots =
          allocationMode === 'adaptive' && candidateSources.length > 1
            ? allocateSourceSlots({
                sourceIds: candidateSources.map((s) => s.id),
                totalSlots,
                iteration: i,
                seed: candidateSeed,
                state: allocationState,
              })
            : undefined;
        if (adaptiveSlots) {
          slotsPerSource = candidateSources.map((s) => adaptiveSlots[s.id] ?? 0);
          iterationSourceSlots = adaptiveSlots;
        } else if (candidateSources.length > 1) {
          iterationSourceSlots = Object.fromEntries(
            candidateSources.map((s, idx) => [s.id, slotsPerSource[idx] ?? 0]),
          );
        }
        const techIdx = candidateSources.findIndex((s) => s.id === TECHNIQUES_SOURCE_ID);
        if (techIdx >= 0) {
          const techSlots = slotsPerSource[techIdx] ?? totalSlots;
          const sel = selectIterationTechniques({
            techniqueIds: cfg.techniqueIds,
            iteration: i,
            seed: candidateSeed,
            max: techSlots,
            allocation: allocationMode,
            state: allocationState,
          });
          iterationTechniques = sel.techniques;
          // Só há decisão de alocação quando as habilitadas NÃO cabem nas vagas:
          // com todas dentro, o adaptativo devolve a mesma lista do rodízio e a
          // config não é clonada (paridade com `main`).
          if (sel.adaptive && sel.techniques && cfg.techniqueIds && cfg.techniqueIds.length > techSlots) {
            sourceConfigs[techIdx] = { ...cfg, techniqueIds: sel.techniques };
          }
        }
        allocationState = markAllocationSelection(allocationState, {
          iteration: i,
          techniques: iterationTechniques ?? [],
          ...(iterationSourceSlots ? { sourceSlots: iterationSourceSlots } : {}),
        });
        record.techniqueAllocation = allocationState;
      }
      const sourceInputs: CandidateSourceInput[] = candidateSources.map((_source, idx) => ({
        iteration: i,
        iterations: cfg.iterations,
        slots: slotsPerSource[idx] ?? totalSlots,
        seed: candidateSeed,
        ...(championInfo ? { champion: championInfo } : {}),
        ...(basePromptFonte !== undefined ? { basePrompt: basePromptFonte } : {}),
        // i=0: controle original só com base; i>0: carry sempre, original só
        // depois da primeira promoção (evita candidato nulo pago).
        includeOriginal: i === 0 ? hasBase : hasBase && promovidas > 0,
        ...(licoesFonte !== undefined ? { lessons: licoesFonte } : {}),
        labeledScenarios: rotuladosFonte,
        trainScenarios: i === 0 ? [] : (pinnedStages ?? []),
        ...(prevRun ? { previousRun: prevRun } : {}),
        config: sourceConfigs[idx] ?? cfg,
        apiKey,
        gateway,
        ctx,
        catalog: catalogo,
        ...(targetModel ? { targetModel } : {}),
      }));
      const draftGroups = await Promise.all(
        candidateSources.map((source, idx) => source.propose(sourceInputs[idx])),
      );
      // Ordem/ids/origem: fonte única em `engine/training/candidates.ts`.
      contestants = contestantsFromDrafts(draftGroups, candidateSources, {
        modelId: cfg.contestantModelId,
        ...(cfg.agent ? { runner: 'agent' as const } : {}),
      });
      }

      if (contestants.length < 2) {
        throw new Error(`Iteracao ${i + 1}: variantes insuficientes (${contestants.length}).`);
      }

      // 2) Roda a iteracao (benchmark pinado a partir da iteracao 1).
      // IMPL-012 (R-02b:REC-3): o sequential halving (F4.3, `training.halving`)
      // foi REMOVIDO daqui. A triagem rodava uma run completa (competidores +
      // juiz + finais), a rodada 1 mantinha keep = V (0 eliminadas sempre) e o
      // rascunho era descartado: custo puro. As simulacoes da pesquisa vetam
      // religar como estava: H4 — P(eliminar a verdadeira melhor) 21,7–24,3% com
      // c <= 3 cenarios por rodada; H5 — nenhuma configuracao economiza >= 20%
      // com P(melhor sobreviver) >= 0,9; H6 — reusar as avaliacoes da triagem
      // infla o ganho reportado do vencedor em 4,9–8,7 p.p. So reimplementar do
      // zero se K >= 8 e n >= 20 virarem rotina: corte real (keepCount < V desde
      // a rodada 1), re-avaliacao limpa e as simulacoes como teste de regressao.

      // F4 — o laço orquestra a POLÍTICA de seleção: o plano de blocos da
      // política vira o `blockPolicy` da costura do orquestrador (F5). Entre
      // blocos, o adaptador chama `policy.decide` (fase `block`, com `drop`);
      // a decisão de promoção fica para o fim da run (fase `final`, com as
      // finais/duelos e os agregados) — é o que reproduz o `pickWinner` de hoje
      // byte a byte, inclusive no desempate por placement de duelo.
      let runId: string;
      let controlId: string;
      let iterationPlan: SelectionPlan | undefined;
      const blockDecisions: SelectionDecision[] = [];
      const decisionBlocks: number[] = [];
      // E2 — estado das paradas desta iteração: cada `meta.look` da política
      // vira um `iteration.look`, entra no record da iteração e (via
      // `pendingLooks`) é gravado já ao fim de cada parada — interrupção/queda
      // entre paradas guarda o que foi concluído. Com `fixed-n` fica vazio: o
      // record e os eventos são os de sempre.
      const looksState: IterationLookRecord[] = [];
      if (inProgress && resumeCurrent) {
        // D6 — restaura a iteração em andamento: run/candidatos/plano/decisões
        // e paradas já concluídas vêm do checkpoint (a 1ª parada não é
        // reavaliada e o look já emitido não duplica).
        runId = resumeCurrent.runId;
        controlId = resumeCurrent.controlId;
        iterationPlan = resumeCurrent.plan;
        for (const d of resumeCurrent.decisions ?? []) {
          blockDecisions.push(d.decision);
          decisionBlocks.push(d.blockIndex);
        }
        looksState.push(...(resumeCurrent.looks ?? []).map((l) => ({ ...l })));
        if (looksState.length > 0) {
          record.pendingLooks = { iteration: i, runId, looks: looksState.map((l) => ({ ...l })) };
        }
      } else {
        runId = randomUUID();
        controlId = i === 0 ? 'original' : 'carry';
        record.runIds.push(runId);
        // Hot checkpoint ANTES de qualquer chamada da run: reescritor/reflexão
        // já pagos entram no gasto anterior; o id da run e os candidatos ficam
        // gravados para a retomada não re-propô-los.
        syncLedger();
        state.current = {
          iteration: i,
          runId,
          controlId,
          contestants: contestants.map((c) => ({ ...c })),
          decisions: [],
          looks: [],
          spentBeforeUsd: record.totalCostUsd ?? 0,
          journalPaidBeforeUsd: 0,
        };
        state.phase = 'iteration';
        state.iteration = i;
        await salvarEstado();
      }
      if (inProgress) {
        // Retomada: o checkpoint de gasto/journal desta tentativa é o gasto já
        // sincronizado + o journal atual (para a próxima queda não contar 2×).
        const journalUsdAtual = journalPaidUsd(await loadCallJournal(runId).catch(() => []));
        state.current = {
          ...(state.current ?? {
            iteration: i,
            runId,
            controlId,
            contestants: contestants.map((c) => ({ ...c })),
            decisions: blockDecisions.map((d, ix) => ({ blockIndex: decisionBlocks[ix]!, decision: d })),
            looks: looksState.map((l) => ({ ...l })),
          }),
          spentBeforeUsd: record.totalCostUsd ?? 0,
          journalPaidBeforeUsd: journalUsdAtual,
        };
        state.phase = 'iteration';
        state.iteration = i;
        await salvarEstado();
      }
      emitSessionEvent({ type: 'iteration.started', sessionId, iteration: i, runId });
      log(sessionId, `iteracao ${i + 1}/${cfg.iterations} -> run ${runId} (${contestants.length} variantes)`);
      const recordLook = (look: IterationLookRecord | undefined): void => {
        if (!look) return;
        if (looksState.some((l) => l.look === look.look)) return;
        looksState.push(look);
        record.pendingLooks = {
          iteration: i,
          runId,
          looks: looksState.map((l) => ({ ...l })),
        };
        if (state.current) {
          state.current.looks = looksState.map((l) => ({ ...l }));
          state.current.decisions = blockDecisions.map((d, ix) => ({ blockIndex: decisionBlocks[ix]!, decision: d }));
        }
        emitSessionEvent({ type: 'iteration.look', sessionId, iteration: i, runId, look });
        // O storage serializa as gravações da sessão; agendar aqui não bloqueia
        // o laço de blocos (o callback do orquestrador é síncrono).
        void saveSession(record).catch(() => undefined);
      };
      const planInput = (stageCount: number) => ({
        iteration: i,
        iterations: cfg.iterations,
        stageCount,
        candidateIds: contestants.map((c) => c.id),
        controlId,
        config: cfg,
        ...(championInfo ? { champion: championInfo } : {}),
        ...(i === 0 && holdoutPlanoPrevio
          ? { selectionIndices: holdoutPlanoPrevio.selectionIndices }
          : {}),
      });
      const evidenceContext = (): SelectionEvidenceContext => ({
        iteration: i,
        controlId,
        config: cfg,
        minGain,
        contractsActive: Boolean(cfg.contracts),
        contestants,
        plan: iterationPlan ?? { blocks: [] },
        decisions: blockDecisions,
        ...(pinnedStages !== undefined ? { pinnedStages, holdoutStages } : {}),
        ...(i === 0 && holdoutPlanoPrevio
          ? { selectionIndices: holdoutPlanoPrevio.selectionIndices }
          : {}),
        ...(i === 0 && (holdoutPlanoPrevio?.roles ?? holdoutRolesPersistidos)
          ? { holdoutRoles: holdoutPlanoPrevio?.roles ?? holdoutRolesPersistidos }
          : {}),
      });
      const selectionBlockPolicy: BlockPolicy = {
        id: `selection:${selectionPolicy.id}`,
        plan: (stageCount: number): number[][] => {
          if (!iterationPlan) {
            iterationPlan = selectionPolicy.plan(planInput(stageCount));
            if (state.current) state.current.plan = iterationPlan;
          }
          return iterationPlan.blocks;
        },
        afterBlock: (blockEvidence: BlockEvidence): BlockDecision => {
          const isLastBlock = blockEvidence.blockIndex >= blockEvidence.blocksTotal - 1;
          // A decisão do ÚLTIMO bloco espera a run terminar (finais/duelos e
          // agregados): o trainer chama `decide` uma vez com a evidência final.
          if (isLastBlock) return { action: 'continue' };
          // D6/E2/E3 — parada/bloco já decidido numa tentativa anterior: devolve
          // a MESMA decisão (com drop/stop) sem reavaliar a parada e sem emitir
          // look duplicado. Vale mesmo se o bloco precisou ser reexecutado do
          // journal (o run anterior não tinha o bloco salvo).
          const existingIx = decisionBlocks.indexOf(blockEvidence.blockIndex);
          if (existingIx >= 0) {
            const existing = blockDecisions[existingIx]!;
            const drop = existing.drop && existing.drop.length > 0 ? { drop: existing.drop } : {};
            return { action: existing.action === 'continue' ? 'continue' : 'stop', ...drop };
          }
          const decision = selectionPolicy.decide(
            selectionEvidenceFromBlock(blockEvidence, evidenceContext()),
          );
          blockDecisions.push(decision);
          decisionBlocks.push(blockEvidence.blockIndex);
          if (state.current) {
            state.current.decisions = blockDecisions.map((d, ix) => ({ blockIndex: decisionBlocks[ix]!, decision: d }));
          }
          recordLook(decision.meta?.look as IterationLookRecord | undefined);
          const drop = decision.drop && decision.drop.length > 0 ? { drop: decision.drop } : {};
          return { action: decision.action === 'continue' ? 'continue' : 'stop', ...drop };
        },
      };

      // web-code#11: a rodada pinada roda SÓ a fatia de treino — `stages` diz
      // isso (como o holdout e a re-avaliação já faziam). Com `cfg.stages` a
      // tela mostrava "10/20" para sempre e a estimativa das portas de
      // orçamento contava cenários que não rodam. Espelho do web.
      const runConfigCur = { ...variationConfigFrom(cfg), stages: pinnedStages?.length ?? cfg.stages };
      const runOptsCur = {
        runId,
        contestants,
        pinnedStages,
        sessionId,
        iteration: i,
        parentRunId: prevRun?.id,
        parentLedger: ledger,
        signal: opts.signal,
        blockPolicy: selectionBlockPolicy,
        ...(record.plan ? { plan: record.plan } : {}),
      };
      let runRec: RunRecord;
      if (inProgress) {
        // D6 — run filha incompleta: mesma id e mesma config; as chamadas já
        // pagas voltam do journal a US$ 0 (lógica de `runs resume`) e os blocos
        // completos são restaurados pelo orquestrador (F5).
        const prevChild = await loadRun(runId).catch(() => null);
        if (prevChild && (prevChild.status === 'finished' || prevChild.status === 'inconclusive')) {
          runRec = prevChild;
          log(sessionId, `iteracao ${i + 1}: run ${runId} já ${prevChild.status} — reaproveitada sem nova chamada`);
        } else if (prevChild) {
          const entries = await loadCallJournal(runId).catch(() => []);
          log(
            sessionId,
            `iteracao ${i + 1}: retomando run ${runId} (${entries.length} chamada(s) no journal voltam a US$ 0)`,
          );
          runRec = await resumeToCompletion({ previous: prevChild, entries }, apiKey, runOptsCur);
        } else {
          log(sessionId, `iteracao ${i + 1}: run ${runId} não foi gravada — iniciando com o mesmo id`);
          runRec = await runToCompletion(runConfigCur, apiKey, runOptsCur);
        }
      } else {
        runRec = await runToCompletion(runConfigCur, apiKey, runOptsCur);
      }

      // IMPL-004: vereditos perdidos da sessao = soma das runs (iteracoes,
      // triagem e holdout) — a mesma conta que cada run carrega.
      record.failureCountByRole = mergeFailureCounts(record.failureCountByRole, runRec.failureCountByRole);

      // F4.2: calibration drift — contrato do juiz diferente no meio da sessao
      // significa que o delta entre iteracoes pode ser do JUIZ, nao do prompt.
      // IMPL-019: a identidade inclui o snapshot (canonicalSlug/aliasTarget) do
      // juiz e do gabarito — alias `~…-latest` movido no meio da sessao e outro
      // modelo com o MESMO id, e o hash sozinho nao veria.
      const idJuiz = judgeIdentity(runRec);
      if (idJuiz) {
        if (primeiroIdJuiz && judgeIdentityChanged(primeiroIdJuiz, idJuiz)) record.judgeDrift = true;
        primeiroIdJuiz = primeiroIdJuiz ? mergeJudgeIdentity(primeiroIdJuiz, idJuiz) : idJuiz;
      }
      // O ledger e a fonte de verdade do gasto (soma todos os papeis de todas
      // as runs); somar `runRec.totalCostUsd` aqui contaria duas vezes.
      // IMPL-060: guarda a run por id — o dossiê de lições de cada membro do
      // pool vem da run DELE (lições da própria run da variante).
      runsById.set(runRec.id, runRec);
      syncLedger();

      // A run filha parou por orcamento/cancelamento => a sessao para tambem.
      if (runRec.status === 'aborted' && runRec.stoppedReason) {
        record.budgetExhausted = runRec.stoppedReason === 'budget';
        record.stoppedReason = runRec.stoppedReason;
        record.stoppedAtPhase = runRec.stoppedAtPhase;
        record.stoppedAtIteration = i;
        loopCompletou = false;
        // D6 — a iteração fica NO checkpoint (run pendente/decisões/paradas):
        // retomar continua desta run pelo journal.
        if (state.current) {
          state.current.spentBeforeUsd = record.totalCostUsd ?? 0;
          state.current.journalPaidBeforeUsd = journalPaidUsd(await loadCallJournal(runId).catch(() => []));
        }
        await salvarEstado({ loopDone: false, phase: 'iteration', iteration: i });
        break;
      }
      // D6 — erro FATAL da run filha (ex.: 402 sem crédito): a sessão para como
      // erro, não segue com dados parciais; o estado e o journal da run ficam
      // para `sessions resume` retomar exatamente esta iteração.
      if (runRec.status === 'error') {
        loopCompletou = false;
        if (state.current) {
          state.current.spentBeforeUsd = record.totalCostUsd ?? 0;
          state.current.journalPaidBeforeUsd = journalPaidUsd(await loadCallJournal(runId).catch(() => []));
        }
        await salvarEstado({ loopDone: false, phase: 'iteration', iteration: i });
        throw new Error(runRec.error ?? `Run da iteração ${i + 1} falhou.`);
      }

      // 3) Pina o benchmark depois da iteracao 0 (mesmas perguntas em todas),
      //    com split anti-overfit: a fatia de holdout fica FORA da selecao e so
      //    entra no gate final (ver finalizeHoldout).
      // F4: a MESMA visão de seleção que a política usa no gate (fonte única
      // em `engine/training/selection.ts`): split da iteração 0, holdout fora
      // da seleção (web-code#1) e leave-demos-out (IMPL-061) — a pergunta que
      // algum prompt da run carrega como demo sai da SELEÇÃO para todos; o
      // holdout nunca é fonte de demo, e se uma demo coincidir com ele, a
      // pergunta sai também do teste cego.
      const splitView = selectionSplitView(runRec, {
        iteration: i,
        pinnedStages,
        holdoutStages,
        holdoutRatio: cfg.holdoutRatio,
        ...(cfg.holdout !== undefined ? { holdout: cfg.holdout } : {}),
        ...(i === 0 && (holdoutPlanoPrevio?.roles ?? holdoutRolesPersistidos)
          ? { holdoutRoles: holdoutPlanoPrevio?.roles ?? holdoutRolesPersistidos }
          : {}),
      });
      if (i === 0) {
        const specs = runRec.stages
          .map((s) => s.spec)
          .filter((s): s is StageSpec => Boolean(s));
        // IMPL-065: os cenários da sessão congelam aqui — é deles que vem a
        // contagem de itens curados (âncora humana) da declaração de campeão.
        // As fatias do pool (IMPL-062) saem só do TREINO, logo abaixo.
        todasSpecs = specs;
        pinnedStages = splitView.pinnedStages ?? specs;
        holdoutStages = splitView.holdoutStages;
        // D4 — plano de holdout (papéis, avisos de quase-duplicata, persistência).
        const hPlan = splitView.holdoutPlan;
        if (hPlan) {
          for (const w of hPlan.warnings) log(sessionId, `holdout: ${w}`);
          holdoutPinnedEfetivo = hPlan.pinned;
          holdoutByEfetivo = hPlan.by;
          if (hPlan.pinned) {
            holdoutRolesPersistidos = hPlan.roles;
            const precisaGravar = hPlan.rolesChanged || Boolean(holdoutPlanoPrevio?.rolesChanged);
            if (precisaGravar && libraryProfile) {
              try {
                holdoutSplitAnterior = await persistHoldoutPlan(libraryProfile, hPlan, {
                  previous: holdoutSplitAnterior,
                });
                log(
                  sessionId,
                  `holdout pinado: papéis gravados em library/${libraryProfile}/holdout-split.json ` +
                    `(${Object.keys(hPlan.roles).length} item(ns); ${hPlan.holdout.length} holdout)`,
                );
              } catch (err) {
                log(
                  sessionId,
                  `AVISO (holdout pinado): não consegui gravar o split (${err instanceof Error ? err.message : String(err)}) — papéis seguem em memória`,
                );
              }
            } else if (precisaGravar && !libraryProfile) {
              log(
                sessionId,
                `AVISO (holdout pinado): sem biblioteca (libraryProfile) os papéis não persistem entre sessões — ${hPlan.holdout.length} holdout`,
              );
            } else if (libraryProfile) {
              log(
                sessionId,
                `holdout pinado: papéis lidos de library/${libraryProfile}/holdout-split.json (${hPlan.holdout.length} holdout)`,
              );
            }
          } else {
            // `by:'date'` sem pinned: papéis recalculados por sessão.
            holdoutRolesPersistidos = hPlan.roles;
          }
        }
        if (cfg.holdoutRatio === 0) {
          markHoldoutSkip(record, 'disabled');
        } else if (splitView.split?.strength === 'confirmacao-fraca') {
          // IMPL-050: piso ABSOLUTO de 10 cenários + ratio default 0,3. Fatia
          // curta não é holdout: é "confirmação fraca" (`strength`), o campeão
          // sai com `holdoutSkipped` e a palavra "validado" fica bloqueada
          // (ver `holdoutConfirmationText`).
          // web-code#8/cli#9: o MOTIVO fica gravado — sessão pequena não é
          // "pulada por orçamento".
          markHoldoutSkip(record, 'min-scenarios');
          log(sessionId, holdoutConfirmationText(splitView.split.reserved.length, { strength: splitView.split.strength }));
        }
        record.pinnedStages = pinnedStages;
        // O pool/diagnóstico Pareto medem a SELEÇÃO: instâncias e fatias do
        // TREINO (a fatia de holdout não entra na matriz candidato × cenário).
        nInstancias = pinnedStages.length;
        fatiasMultiplas = sliceKeysOf(pinnedStages).length > 1;
      } else {
        holdoutStages = splitView.holdoutStages;
      }
      if (splitView.holdoutDemoRemoved > 0) {
        log(sessionId, `holdout: pergunta(s) usada(s) como demo removida(s) do teste cego (${holdoutStages.length} restam)`);
      }
      if (splitView.demoQuestions.size) {
        log(sessionId, `few-shot: ${splitView.demoQuestions.size} cenario(s) usados como demo fora da selecao desta iteracao (leave-demos-out)`);
      }
      const demoQs = splitView.demoQuestions;
      const selRun = splitView.view;
      runsById.set(selRun.id, selRun);

      // 4) Gate de promocao (port do evolve.mjs + IMPL-002): a POLÍTICA de
      //    seleção decide na evidência final da run (com finais/duelos e
      //    agregados). `fixed-n` roda o MESMO `pickWinner` de hoje: a melhor
      //    variante só vira campeã se superar a REGUA desta iteracao por >=
      //    minGain pontos de judge-score E passar no max-T sobre as K variantes
      //    (p ajustado <= 0,05). A regua e o 'original' (base) na iteracao 0 e
      //    o 'carry' (campeao anterior re-testado verbatim) nas demais.
      const finalPlan = iterationPlan ?? selectionPolicy.plan(planInput(runRec.stages.length));
      iterationPlan = finalPlan;
      const finalDecision = selectionPolicy.decide(
        selectionEvidenceFinal(runRec, {
          iteration: i,
          controlId,
          config: cfg,
          minGain,
          contractsActive: Boolean(cfg.contracts),
          contestants: runRec.contestants,
          plan: finalPlan,
          decisions: blockDecisions,
          ...(pinnedStages !== undefined ? { pinnedStages } : {}),
          holdoutStages,
          spentUsd: ledger.snapshot().spentUsd,
          eliminatedContestantIds: runRec.eliminatedContestants ?? [],
        }),
      );
      // E2: a última parada (ou a promoção/futilidade que a antecedeu) fecha o
      // `look`; numa parada antecipada a decisão final reusa a terminal, então
      // isto é no-op (o `look` já foi emitido no bloco).
      recordLook(finalDecision.meta?.look as IterationLookRecord | undefined);
      // IMPL-005: o ganho e o Δ PAREADO (so etapas com veredito nos DOIS
      // lados; ausente nunca vira 'nao') e, com >10% de pares excluidos, a
      // promocao so vale se sobreviver ao pior/melhor caso (ver pickWinner).
      const scoresById = stageScoresByContestant(
        selRun.stages,
        selRun.contestants.map((c) => c.id),
      );
      let gain = finalDecision.gain ?? 0;
      const bestId = finalDecision.bestId;
      let gate: IterationGate | undefined = finalDecision.gate;
      let reevalRun: RunRecord | undefined;
      const candidateId =
        finalDecision.action === 'promote' && finalDecision.candidateId
          ? finalDecision.candidateId
          : undefined;
      const candidate = candidateId ? selRun.contestants.find((c) => c.id === candidateId) : undefined;
      const controlC = selRun.contestants.find((c) => c.id === controlId);
      // IMPL-013: passou no gate da melhor de K → re-avaliação LIMPA num
      // minibatch antes de confirmar (as avaliações da seleção não confirmam a
      // própria seleção). Sem régua (treino sem prompt base, iteração 0) não há
      // contra quem re-avaliar: a melhor vence por definição, como antes.
      let confirmed = Boolean(candidateId && candidate);
      if (confirmed && candidate && controlC && candidateId) {
        // E2 — reavaliação limpa prefere cenários de SELEÇÃO AINDA NÃO
        // revelados (a parada antecipada deixou cenários de treino sem rodar):
        // o minibatch sai do pool não revelado com a MESMA regra de tamanho de
        // hoje; sem sobra, cai no minibatch de sempre sobre o treino pinado.
        // Com `fixed-n` não há bloco pulado: o caminho é byte a byte o de antes.
        let reevalStages = (pinnedStages ?? []).filter((s) => !demoQs.has(questionKey(s.question)));
        if (runRec.stoppedAfterBlock !== undefined) {
          const revealedSpecs = new Set<unknown>(
            selRun.stages.filter((s) => !s.skipped && Boolean(s.judge)).map((s) => s.spec),
          );
          const fresh = (pinnedStages ?? []).filter(
            (s) => !revealedSpecs.has(s) && !demoQs.has(questionKey(s.question)),
          );
          if (fresh.length > 0) reevalStages = fresh;
        }
        const r = await reevaluateCandidate({
          cfg,
          apiKey,
          record,
          iteration: i,
          selectionRun: selRun,
          controlId,
          candidateId,
          // IMPL-061: cenário usado como demo não re-avalia (seria acerto de graça).
          trainStages: reevalStages,
          // IMPL-080: re-avaliação LIMPA = vereditos novos (sem o cache da sessão).
          ledger: semCache(),
          signal: opts.signal,
          // D6 — reeval já iniciada nesta iteração (run/minibatch do checkpoint).
          resume: state.reeval?.iteration === i ? state.reeval : undefined,
        });
        reevalRun = r.run;
        syncLedger();
        confirmed = r.reeval.confirmed;
        // E2 — com parada antecipada o ganho EXIBIDO vem da reavaliação limpa
        // (e do holdout no gate final), nunca da parada que disparou; o
        // `gate.gainPp` da parada continua no record como auditoria rotulada.
        if (finalDecision.meta?.gainFromReeval === true) gain = r.reeval.gainPp;
        if (gate) {
          gate = confirmed
            ? { ...gate, reeval: r.reeval }
            : { ...gate, reeval: r.reeval, decision: 'held', heldBy: [...(gate.heldBy ?? []), 'reeval'] };
        }
        log(
          sessionId,
          `re-avaliacao limpa de ${candidateId} em ${r.reeval.size} cenarios: Δ ${r.reeval.gainPp.toFixed(1)}pp — ${
            confirmed ? 'confirmada' : `NAO confirmada${r.reeval.runStatus ? ` (run ${r.reeval.runStatus})` : ''}`
          }`,
        );
      }
      let promoted = false;
      if (confirmed && candidateId && candidate) {
        const wc = runRec.contestants.find((c) => c.id === candidateId);
        champion = {
          contestantId: candidateId,
          // Multi-prompt: o campeao e o FRAGMENTO evoluido (nunca o composto).
          systemPrompt: wc?.promptFragment ?? wc?.systemPrompt ?? champion?.systemPrompt ?? cfg.basePrompt ?? '',
          label: wc?.label ?? candidateId,
        };
        championIdInLastRun = candidateId;
        promoted = true;
        promovidas += 1;
      } else if (!champion) {
        // A regua segurou o titulo logo na 1a rodada.
        champion = {
          contestantId: controlId,
          // Multi-prompt: o FRAGMENTO (com paciência o laço segue e o carry
          // compõe de novo — o composto seria composto duas vezes).
          systemPrompt: controlC?.promptFragment ?? controlC?.systemPrompt ?? cfg.basePrompt ?? '',
          label: controlC?.label ?? controlId,
        };
        championIdInLastRun = controlId;
      } else {
        // Convergencia em i>0: o campeao anterior rodou como 'carry' e se manteve.
        championIdInLastRun = controlId;
      }

      // 5) Linhagem: registra o CAMPEAO POS-GATE de cada iteracao (score e
      //    medalhas seguem de computeMedals apenas para a UI — a decisao de
      //    promocao e do gate por margem, nao do quadro de medalhas).
      const medalRow = computeMedals(selRun).find((r) => r.contestantId === championIdInLastRun);
      record.bestPromptByIteration.push({
        iteration: i,
        runId: runRec.id,
        winnerContestantId: championIdInLastRun,
        systemPrompt: champion.systemPrompt,
        score: medalRow?.golds ?? 0,
        medals: medalRow?.medals ?? [],
        golds: medalRow?.golds ?? 0,
        silvers: medalRow?.silvers ?? 0,
        bronzes: medalRow?.bronzes ?? 0,
        ...(gate ? { gate } : {}),
        ...(looksState.length > 0 ? { looks: looksState.map((l) => ({ ...l })) } : {}),
      });
      // A iteração fechou: as paradas dela já vivem na linhagem; o estado
      // parcial deixa de existir (numa interrupção ele fica no record).
      if (record.pendingLooks?.iteration === i) delete record.pendingLooks;

      // F4.1: promocao entra no POOL (nunca derruba o campeao unico — o pool
      // e aditivo e o champion segue sendo o melhor absoluto p/ holdout).
      // IMPL-062 (R-02b:REC-4): o pool SÓ existe com fatias múltiplas — com
      // fatia única a dominância de Pareto vira comparação de média e o treino
      // roda como elitismo EXPLÍCITO (sem estado de pool/paretoFront; o record
      // não traz `pool` e nenhum teste/consumidor deve esperar paretoFront).
      const paretoAtivo = poolSize > 1 && fatiasMultiplas;
      if (promoted) {
        if (paretoAtivo) {
          pool = addToPool(
            pool,
            {
              id: `it-${i}`,
              label: champion.label,
              bySlice: sliceScoresOf(selRun, championIdInLastRun),
              text: champion.systemPrompt,
              // Proveniência: o dossiê de lições do membro vem DESTE run/id.
              runId: runRec.id,
              contestantId: championIdInLastRun,
            },
            { maxSize: poolSize },
          );
          // F4.1: o front (sem o texto — grande demais p/ o record) mostra a
          // POPULACAO que sobreviveu, nao so o campeao.
          record.pool = pool.map((e) => ({ id: e.id, label: e.label ?? e.id, bySlice: e.bySlice }));
        }
        // ...com elitismo explícito o campeão É o estado: `record.pool` não existe.
      }
      registrarDiagnostico();

      // P4 — recompensa da alocação (só com o estado ativo): para cada candidato
      // com par efetivo contra a régua na avaliação de SELEÇÃO, o ganho pontual
      // (p.p.) ACIMA do ruído medido (F3) é sucesso; caso contrário, fracasso.
      // Não altera o gate já decidido nem a promoção — só orienta o sorteio da
      // PRÓXIMA iteração. Candidato sem técnica (controle) fica fora.
      if (allocationState) {
        const rawOutcomes: RawAllocationOutcome[] = [];
        const multiSource = candidateSources.length > 1;
        for (const c of selRun.contestants) {
          if (c.id === controlId || c.id === 'original' || c.id === 'carry' || c.isOriginal) continue;
          const arm = allocationArmKey(c);
          if (!arm) continue;
          const { controlScores, championScores } = pairedStageScores(selRun.stages, controlId, c.id);
          const cov = pairCoverage(controlScores, championScores);
          if (cov.nEfetivo > 0 && cov.meanDiffPp !== null) {
            rawOutcomes.push({ arm, gainPp: cov.meanDiffPp, pairs: cov.nEfetivo });
            // Multi-fonte: o braço da FONTE também aprende (a divisão de vagas
            // entre fontes é Thompson por `source:<id>`). Candidato sem técnica
            // já está no braço da própria fonte.
            const src = c.candidateSource ?? (c.techniqueId ? TECHNIQUES_SOURCE_ID : undefined);
            if (multiSource && src) {
              const srcArm = sourceArmKey(src);
              if (srcArm !== arm) {
                rawOutcomes.push({ arm: srcArm, gainPp: cov.meanDiffPp, pairs: cov.nEfetivo });
              }
            }
          }
        }
        allocationState = applyAllocationOutcomes(allocationState, i, rawOutcomes);
        record.techniqueAllocation = allocationState;
      }

      // web-code#1: as lições da próxima iteração (e a significância de
      // fallback) leem a visão de SELEÇÃO — sem as perguntas do holdout.
      prevRun = selRun;
      emitSessionEvent({
        type: 'iteration.finished',
        sessionId,
        iteration: i,
        runId: runRec.id,
        winnerContestantId: championIdInLastRun,
      });
      if (promoted) {
        emitSessionEvent({
          type: 'iteration.promoted',
          sessionId,
          iteration: i,
          championId: champion.contestantId,
          gain,
          // IMPL-002: bruto (gain) e corrigido lado a lado, com o p ajustado.
          ...promotionEventFields(gate),
        });
        log(
          sessionId,
          `iteracao ${i + 1}: promovido ${champion.contestantId} (${
            gate ? formatIterationGate(gate) : `ganho +${gain.toFixed(1)}pp`
          })`,
        );
      }
      await saveSession(record);

      // IMPL-013: a re-avaliação parou por orçamento/cancelamento → a sessão
      // para também (o candidato NÃO foi promovido: faltou a evidência limpa).
      if (reevalRun?.status === 'aborted' && reevalRun.stoppedReason) {
        record.budgetExhausted = reevalRun.stoppedReason === 'budget';
        record.stoppedReason = reevalRun.stoppedReason;
        record.stoppedAtPhase = reevalRun.stoppedAtPhase;
        record.stoppedAtIteration = i;
        loopCompletou = false;
        if (state.reeval) {
          state.reeval.spentBeforeUsd = record.totalCostUsd ?? 0;
          state.reeval.journalPaidBeforeUsd = journalPaidUsd(
            await loadCallJournal(state.reeval.runId).catch(() => []),
          );
        }
        await salvarEstado({ loopDone: false, phase: 'iteration', iteration: i });
        break;
      }

      // IMPL-013/IMPL-051 — paciência configurável (default 2): uma iteração
      // sem promoção NÃO encerra a sessão (antes encerrava: paciência implícita
      // 1). A próxima deriva de novo do campeão atual, com lições novas; só
      // `patience` SEGUIDAS sem promoção = convergiu.
      semPromocao = promoted ? 0 : semPromocao + 1;
      // IMPL-051 — parada por PLATÃO: o IC95 do ganho termina ABAIXO de minGain
      // (nenhum valor plausível do ganho alcança a margem: a curva platôou).
      // Só depois de 2 seguidas sem promoção — a 1ª nunca mata a busca
      // (IMPL-013: sob H0 25,8–35,8% das sessões param cedo por azar) — e
      // antecipa a paciência quando ela é configurada acima de 2.
      const ciGanho = pairedGainCi(scoresById, controlId, bestId);
      const minGainPp = gate?.minGain ?? minGain ?? 1;
      const plateau =
        !promoted &&
        semPromocao >= Math.min(2, patience) &&
        ciGanho !== undefined &&
        ciGanho[1] < minGainPp;
      if (!promoted && (plateau || shouldStopForPatience(semPromocao, patience))) {
        // IMPL-051: a convergência reporta iteração E motivo (platão vs paciência).
        const reason: 'patience' | 'plateau' = plateau ? 'plateau' : 'patience';
        record.convergedAtIteration = i;
        record.convergenceReason = reason;
        emitSessionEvent({ type: 'session.converged', sessionId, iteration: i, reason });
        const detalheIc = ciGanho
          ? `; IC95 do ganho [${ciGanho[0].toFixed(1)}; ${ciGanho[1].toFixed(1)}]pp vs minGain ${minGainPp.toFixed(1)}pp`
          : '';
        log(
          sessionId,
          gate?.decision === 'inconclusive'
            ? `parou sem promocao na iteracao ${i + 1} (${semPromocao} seguidas, motivo ${reason}): gate INCONCLUSIVO (${gate.pairing.excludedPairs} de ${gate.pairing.n} pares sem veredito; a decisao muda no pior/melhor caso)`
            : `convergiu na iteracao ${i + 1} por ${reason === 'plateau' ? 'platao' : 'paciencia'} (${semPromocao} seguidas sem promocao${detalheIc}; ${
                gate ? formatIterationGate(gate) : `ganho ${gain.toFixed(1)}pp < minGain ${minGainPp}`
              })`,
        );
        // D6 — convergiu: o laço terminou; a retomada (se a queda for agora)
        // segue direto para o holdout/finalização sem repetir iteração.
        state.current = undefined;
        state.reeval = undefined;
        state.loopDone = true;
        state.phase = 'holdout';
        state.iteration = cfg.iterations;
        await salvarEstado();
        break;
      }
      if (!promoted) {
        log(
          sessionId,
          `iteracao ${i + 1} sem promocao (${semPromocao}/${patience} da paciencia): segue com o campeao atual`,
        );
      }
      // D6 — checkpoint de fim de iteração: a próxima tentativa retoma da
      // iteração seguinte (ou vai ao holdout); decisões/paradas/reeval somem.
      state.current = undefined;
      state.reeval = undefined;
      state.loopDone = false;
      state.phase = 'loop';
      state.iteration = i + 1;
      await salvarEstado();
    }

    // P4 — grava o estado de técnicas no arquivo opcional antes do gate final
    // (holdout e significância não alteram a alocação de técnicas).
    if (allocationTracked) await persistAllocationStats();

    // D6 — o laço fechou (natural ou por convergência): guarda no estado antes
    // de qualquer gasto de holdout. Parada por orçamento/cancelamento DENTRO do
    // laço não marca `loopDone` (a retomada continua da iteração parada).
    if (loopCompletou && !state.loopDone) {
      state.loopDone = true;
      state.phase = 'holdout';
      state.iteration = cfg.iterations;
      await salvarEstado();
    }

    // 6) Gate final: holdout + significancia. NUNCA derruba a sessao — falha
    //    aqui vira warn e o treino termina com o que se tem.
    let scoreCi95Pp: [number, number] | null = null;
    const scoreCiDoHoldoutGravado = async (): Promise<[number, number] | null> => {
      if (state.holdout?.scoreCi95Pp !== undefined) return state.holdout.scoreCi95Pp ?? null;
      const rid = state.holdout?.runId;
      if (!rid) return null;
      const r = await loadRun(rid).catch(() => null);
      if (!r) return null;
      const { controlScores, championScores } = pairedStageScores(r.stages, 'holdout-control', 'holdout-champion');
      return scoreCiOf(controlScores, championScores);
    };
    if (record.holdout) {
      // D6 — interrupção DEPOIS da consulta: reaproveita o resultado gravado;
      // nenhuma nova consulta e nenhuma linha nova no livro-razão.
      scoreCi95Pp = await scoreCiDoHoldoutGravado();
      if (state.holdout) {
        state.holdout.done = true;
        state.holdout.scoreCi95Pp = scoreCi95Pp;
      }
      log(sessionId, 'holdout: resultado já gravado — reaproveitado sem nova consulta');
    } else {
      try {
        // O holdout e uma run extra. Sem orcamento para ela o campeao fica sem
        // CONFIRMACAO contra sobreajuste — e isso precisa aparecer no resultado,
        // nao sumir. Ver `holdoutSkipped` (IMPL-050: a palavra "validado" so
        // aparece com holdout forte e rodado — ver `holdoutConfirmationText`).
        const estHoldout =
          holdoutStages.length > 0 ? estIter * (holdoutStages.length / Math.max(1, cfg.stages)) : 0;
        // D6 — holdout já iniciado numa tentativa anterior: retoma a run pelo
        // journal mesmo que a estimativa cheia não caiba no teto novo (a porta
        // dura do ledger decide o que falta).
        const holdoutEmAndamento = Boolean(state.holdout && !state.holdout.done);
        if (record.stoppedReason || (!holdoutEmAndamento && estHoldout > 0 && !ledger.canAfford(estHoldout))) {
          // Só há o que "pular" se havia fatia de holdout reservada — ou se a
          // sessão parou antes de os cenários congelarem (sem fatia decidida, o
          // motivo já foi gravado na iteração 0: piso de cenários ou desligado).
          if (holdoutPendente()) {
            markHoldoutSkip(record, record.stoppedReason === 'cancelled' ? 'cancelled' : 'budget');
          }
          log(
            sessionId,
            holdoutConfirmationText(holdoutStages.length, {
              skipped: true,
              skipReason: record.holdoutSkipReason,
            }),
          );
        } else {
          const gateFinal = await finalizeHoldout(record, apiKey, champion, championIdInLastRun, holdoutStages, prevRun, {
            ledger,
            // IMPL-080: o teste cego mede de novo — sem o cache de vereditos.
            runLedger: semCache(),
            signal: opts.signal,
            pinned: holdoutPinnedEfetivo,
            by: holdoutByEfetivo,
            ...(libraryProfile ? { profile: libraryProfile } : {}),
          });
          scoreCi95Pp = gateFinal.scoreCi95Pp ?? null;
          if (state.holdout && record.holdout) {
            state.holdout.done = true;
            state.holdout.scoreCi95Pp = scoreCi95Pp;
          }
        }
      } catch (err) {
        if (isControlSignal(err)) {
          record.stoppedReason =
            record.stoppedReason ?? (err.benchControl === 'budget' ? 'budget' : 'cancelled');
          if (err.benchControl === 'budget') record.budgetExhausted = true;
          if (holdoutPendente()) markHoldoutSkip(record, err.benchControl === 'budget' ? 'budget' : 'cancelled');
        } else {
          console.warn(
            `[train ${sessionId}] gate de holdout/significancia falhou (sessao segue): ${
              err instanceof Error ? err.message : String(err)
            }`,
          );
          if (holdoutStages.length > 0 && !record.holdout) markHoldoutSkip(record, 'run-failed');
        }
      }
    }

    // D6 — finalização no estado: se o laço terminou, a retomada daqui em
    // diante pula iterações e holdout já consultado; se parou no laço, o estado
    // continua apontando para a iteração pendente (resumível).
    if (loopCompletou || state.loopDone) {
      state.loopDone = true;
      state.phase = 'finalizing';
      state.iteration = cfg.iterations;
      if (state.holdout && record.holdout) {
        state.holdout.done = true;
        state.holdout.scoreCi95Pp = scoreCi95Pp;
      }
      await salvarEstado();
    }

    // IMPL-065 (R-05:REC-4): declaração de campeão sob âncora HUMANA. Com
    // curatedItems < minCuratedItems o treino NÃO declara campeão — o dataset
    // sintético é bootstrap/treino, não evidência — e a recusa entra no
    // resultado citando o número de itens curados e o piso.
    const specsDeclaracao = todasSpecs.length
      ? todasSpecs
      : (record.pinnedStages ?? cfg.customStages ?? cfg.scenarioSeed ?? []);
    record.championDeclaration = championDeclarationFor(specsDeclaracao, {
      minCuratedItems: cfg.minCuratedItems,
      scoreCi95Pp,
      // Gabarito gerado por IA na run não é âncora: só os da config contam.
      humanReferences: humanRefs,
    });
    log(sessionId, record.championDeclaration.message);

    // E1 — sessão SEM promoção com plano e ganho-alvo: fecha com
    // `no-detectable-gain` (P(validar) planejada ≥ 80%) ou `insufficient-power`
    // (abaixo de 80%, com o n que faltaria). O texto sai do MESMO helper de
    // `sessions show`/UI (`sessionOutcomeText`). Sessão interrompida por
    // orçamento/cancelamento NÃO é conclusão: não grava desfecho.
    if (record.plan && promovidas === 0 && !record.stoppedReason && record.plan.targetDeltaPp !== null) {
      const pPlanejada = record.plan.probability?.pValidated;
      if (typeof pPlanejada === 'number') {
        record.outcome = pPlanejada >= SESSION_OUTCOME_POWER ? 'no-detectable-gain' : 'insufficient-power';
        log(sessionId, `resultado: ${sessionOutcomeText(record) ?? record.outcome}`);
      }
    }

    // IMPL-074: pendentes lançadas DIRETO no ledger da sessão (reescritor,
    // reflexão LLM, gate de contrato) — e as das runs que seguiram pendentes —
    // conciliadas pela fatura antes da escrita terminal. Nunca lança; o
    // Cancelar pula (sair rápido é o pedido; as pendentes ficam no record).
    if (record.stoppedReason !== 'cancelled') await reconcileAtRunEnd(ledger, apiKey);
    logVerdictCache();
    syncLedger();
    record.status = record.stoppedReason ? 'aborted' : 'finished';
    record.finishedAt = nowIso();
    if (state.holdout && record.holdout) {
      state.holdout.done = true;
      state.holdout.scoreCi95Pp = scoreCi95Pp;
    }
    await salvarEstado();
    emitSessionEvent({ type: 'session.finished', sessionId, record });
    log(sessionId, `finished: custo ${record.totalCostUsd}`);
  } catch (err) {
    // IMPL-074: a conciliação da sessão vale em todo desfecho, menos o Cancelar.
    const cancelou = isControlSignal(err) && err.benchControl !== 'budget';
    if (!cancelou) await reconcileAtRunEnd(ledger, apiKey);
    syncLedger();
    // P4 — interrupção/erro no meio do laço: o estado das iterações já
    // concluídas (quando o campo novo está configurado) ainda é útil; grava-o
    // no arquivo opcional antes de fechar o record.
    if (allocationTracked) await persistAllocationStats();
    if (isControlSignal(err)) {
      // Orcamento/cancelamento: sessao interrompida COM resultado parcial.
      record.status = 'aborted';
      record.stoppedReason = err.benchControl === 'budget' ? 'budget' : 'cancelled';
      if (err.benchControl === 'budget') record.budgetExhausted = true;
      // A fatia reservada nunca chegou ao teste final: o motivo é a parada.
      if (holdoutPendente()) markHoldoutSkip(record, record.stoppedReason);
      record.finishedAt = nowIso();
      await salvarEstado();
      emitSessionEvent({ type: 'session.finished', sessionId, record });
      log(sessionId, `sessao interrompida (${record.stoppedReason})`);
      return;
    }
    record.status = 'error';
    record.error = err instanceof Error ? err.message : String(err);
    record.finishedAt = nowIso();
    await salvarEstado();
    emitSessionEvent({ type: 'session.error', sessionId, error: record.error });
    log(sessionId, `error: ${record.error}`);
  }
}

/**
 * Gate final do treino (port do evolve.mjs): re-score do campeao contra o
 * controle (base) nos cenarios de HOLDOUT — que ficaram fora da selecao — mais
 * significancia estatistica (teste pareado exato por troca de sinais + IC por
 * inversao, IMPL-001). E SUPORTE A DECISAO (a UI mostra ganho/regressao/
 * p-valor); nao bloqueia a promocao nem derruba a sessao (o chamador envolve
 * em try/catch).
 */
async function finalizeHoldout(
  record: SessionRecord,
  apiKey: string,
  champion: Champion | undefined,
  championIdInLastRun: string,
  holdoutStages: StageSpec[],
  lastRun: RunRecord | undefined,
  ctxOpts: {
    ledger?: BudgetLedger;
    /** Ledger PAI da run de holdout (default `ledger`) — o trainer passa um fork sem cache de vereditos. */
    runLedger?: BudgetLedger;
    signal?: AbortSignal;
    /** D4 — split pinado efetivo, critério e perfil (para record + livro-razão). */
    pinned?: boolean;
    by?: 'hash' | 'date';
    profile?: string;
  } = {},
): Promise<{ scoreCi95Pp?: [number, number] | null }> {
  const cfg = record.config;
  const sessionId = record.id;
  const basePrompt = cfg.basePrompt ?? '';
  // IMPL-065: IC95 do score do campeão (pareado) — reportado na declaração.
  let scoreCi95Pp: [number, number] | null = null;

  let holdoutRun: RunRecord | undefined;
  // Fase 4, treino com agente e reps>1 (IMPL-054): repetição NÃO é observação
  // independente — o pareamento do holdout (e da significancia) usa o veredito
  // AGREGADO por cenário (a maioria das reps, `verdictByContestant`), nunca o
  // vetor plano (cenário × rep): reps não dobram o n do teste pareado.
  if (cfg.agent && (cfg.agent.repetitions ?? 1) > 1) {
    console.warn(
      `[train ${sessionId}] holdout pareado por cenário (reps agregadas dentro do cenário) — agent.repetitions=${cfg.agent.repetitions}`,
    );
  }
  // So ha o que re-testar se a fatia de holdout e confiavel, existe um prompt
  // base p/ servir de controle e o campeao final e uma VARIANTE (se o treino
  // convergiu sem ganho, campeao == base e a run compararia ele consigo mesmo).
  // web-code#8: quando não roda, o MOTIVO fica gravado.
  if (champion && holdoutStages.length >= MIN_HOLDOUT_SCENARIOS) {
    if (!basePrompt.trim()) markHoldoutSkip(record, 'no-base');
    else if (champion.systemPrompt === basePrompt) markHoldoutSkip(record, 'no-change');
  }
  if (
    champion &&
    holdoutStages.length >= MIN_HOLDOUT_SCENARIOS &&
    basePrompt.trim() &&
    champion.systemPrompt !== basePrompt
  ) {
    // D6 — holdout retomável: reusa o runId/estado de uma tentativa anterior;
    // a run volta do journal (US$ 0) ou é reaproveitada se já terminou. O
    // estado é gravado ANTES de qualquer chamada para o crash não perder o id.
    const stateH = record.resumeState;
    const existenteH = stateH?.holdout;
    const runId = existenteH?.runId ?? randomUUID();
    if (!record.runIds.includes(runId)) record.runIds.push(runId);
    const prevH = existenteH ? await loadRun(runId).catch(() => null) : null;
    const entriesH = existenteH ? await loadCallJournal(runId).catch(() => []) : [];
    if (stateH) {
      stateH.holdout = {
        runId,
        spentBeforeUsd: record.totalCostUsd ?? 0,
        journalPaidBeforeUsd: existenteH ? journalPaidUsd(entriesH) : 0,
      };
      stateH.phase = 'holdout';
      stateH.loopDone = true;
      stateH.iteration = cfg.iterations;
      stateH.runIds = [...record.runIds];
      stateH.savedAt = nowIso();
    }
    await saveSession(record);
    log(
      sessionId,
      `holdout: run ${runId} (${holdoutStages.length} cenarios reservados)` +
        (prevH ? ` — tentativa anterior ${prevH.status}; retomando/reaproveitando` : ''),
    );

    // Multi-prompt: no holdout o systemPrompt efetivo e a composicao do grupo
    // (controle = base do fragmento + irmaos; campeao = fragmento vencedor).
    const comporHoldout = (fragmento: string): string =>
      cfg.promptGroup ? composePrompt(cfg.promptGroup, cfg.promptId, fragmento) : fragmento;
    const contestants: Contestant[] = [
      {
        id: 'holdout-control',
        label: 'Controle (base)',
        modelId: cfg.contestantModelId,
        systemPrompt: comporHoldout(basePrompt),
        // Fase 4: holdout com agente precisa do runner para nao medir chat (§29.2).
        ...(cfg.agent ? { runner: 'agent' as const } : {}),
      },
      {
        id: 'holdout-champion',
        label: 'Campeao (final)',
        modelId: cfg.contestantModelId,
        systemPrompt: comporHoldout(champion.systemPrompt),
        // Fase 4: mesmo runner no campeao do holdout.
        ...(cfg.agent ? { runner: 'agent' as const } : {}),
      },
    ];
    const runConfigH = { ...variationConfigFrom(cfg), stages: holdoutStages.length, customStages: undefined };
    const runOptsH = {
      runId,
      contestants,
      pinnedStages: holdoutStages,
      sessionId,
      // Marcador "rodada H": a iteracao logo apos a ultima do treino — na UI
      // a run de holdout aparece como uma iteracao extra (N+1).
      iteration: cfg.iterations,
      parentRunId: lastRun?.id,
      parentLedger: ctxOpts.runLedger ?? ctxOpts.ledger,
      signal: ctxOpts.signal,
      ...(record.plan ? { plan: record.plan } : {}),
    };
    if (prevH && (prevH.status === 'finished' || prevH.status === 'inconclusive' || prevH.status === 'error')) {
      holdoutRun = prevH;
      log(sessionId, `holdout: run ${runId} já ${prevH.status} — reaproveitada sem nova consulta`);
    } else if (prevH) {
      holdoutRun = await resumeToCompletion({ previous: prevH, entries: entriesH }, apiKey, runOptsH);
    } else {
      holdoutRun = await runToCompletion(runConfigH, apiKey, runOptsH);
    }
    if (ctxOpts.ledger) {
      const snap = ctxOpts.ledger.snapshot();
      const pendingAnteriores = record.costLedger?.pendingEntries ? [...record.costLedger.pendingEntries] : [];
      record.totalCostUsd = snap.spentUsd;
      record.costByRole = snap.byRole;
      record.costAccuracy = snap.accuracy;
      const sumH = ctxOpts.ledger.summary(); // IMPL-017
      record.costLedger =
        pendingAnteriores.length > 0
          ? {
              ...sumH,
              pendingCalls: sumH.pendingCalls + pendingAnteriores.length,
              pendingEntries: [...pendingAnteriores, ...(sumH.pendingEntries ?? [])],
            }
          : sumH;
    } else {
      record.totalCostUsd += holdoutRun.totalCostUsd;
    }
    record.failureCountByRole = mergeFailureCounts(record.failureCountByRole, holdoutRun.failureCountByRole);
    // `inconclusive` (IMPL-004) tambem descarta o gate: holdout com vereditos
    // perdidos demais ou n efetivo < 5 nao valida campeao nenhum.
    if (holdoutRun.status !== 'finished') {
      console.warn(
        `[train ${sessionId}] run de holdout terminou com status ${holdoutRun.status}; gate descartado`,
      );
      // Holdout cortado por orçamento/cancelamento: o gate não aconteceu — o
      // campeão fica sem confirmação e o motivo sobe para a sessão (resultado
      // PARCIAL, como no espelho web); erro/inconclusiva = run sem veredito.
      if (holdoutRun.stoppedReason) {
        record.stoppedReason ??= holdoutRun.stoppedReason;
        if (holdoutRun.stoppedReason === 'budget') {
          record.budgetExhausted = true;
          record.stoppedAtPhase ??= 'holdout';
        }
        markHoldoutSkip(record, holdoutRun.stoppedReason === 'budget' ? 'budget' : 'cancelled');
      } else {
        markHoldoutSkip(record, 'run-failed');
      }
      holdoutRun = undefined; // cai no fallback de significancia abaixo
    }
  }

  if (holdoutRun) {
    // IMPL-005: medias, ganho e teste sobre OS MESMOS pares — so etapas com
    // veredito nos DOIS lados (ausente sai dos dois, nunca vira 'nao').
    const { controlScores, championScores } = pairedStageScores(
      holdoutRun.stages,
      'holdout-control',
      'holdout-champion',
    );
    scoreCi95Pp = scoreCiOf(controlScores, championScores);
    const coverage = pairCoverage(controlScores, championScores);
    const controlScore = coverage.controlMeanPp ?? 0;
    const championScore = coverage.championMeanPp ?? 0;
    // D4 — livro-razão: a k-ésima consulta ao holdout (desde a última rotação)
    // e o p exigido (0,05; 0,01 com strict). `reused` = acima de `maxLooks`.
    // Sem perfil (run fora da biblioteca) não há arquivo: esta é a 1ª consulta.
    const holdoutLedger = ctxOpts.profile
      ? await readHoldoutLedger(ctxOpts.profile)
      : { entries: [], errors: [] };
    if (holdoutLedger.errors.length > 0) {
      log(sessionId, `AVISO (holdout ledger): ${holdoutLedger.errors.length} linha(s) malformada(s) ignorada(s)`);
    }
    // D6 — idempotência do livro-razão: se a sessão JÁ tem uma linha (crash
    // depois da consulta e antes de gravar o record), reusa os mesmos números
    // e NÃO acrescenta outra linha.
    const linhaExistente = holdoutLedger.entries.find(
      (e): e is HoldoutLookEntry => e.type === 'look' && e.sessionId === sessionId,
    );
    const pulo = holdoutPolicy(cfg);
    const lookInfo = linhaExistente
      ? {
          look: linhaExistente.looks,
          reused: linhaExistente.reused,
          maxLooks: pulo.maxLooks,
          strict: pulo.strict,
        }
      : nextHoldoutLook(holdoutLedger.entries, cfg);
    const pReq =
      linhaExistente && typeof linhaExistente.pRequired === 'number'
        ? linhaExistente.pRequired
        : holdoutPRequired(cfg);
    record.holdout = {
      n: holdoutStages.length,
      controlScore,
      championScore,
      gain: coverage.meanDiffPp ?? 0,
      regressed: championScore < controlScore,
      nEfetivo: coverage.nEfetivo,
      excludedPairs: coverage.excludedPairs,
      completeness: coverage.completeness,
      looks: lookInfo.look,
      reused: lookInfo.reused,
      pRequired: pReq,
      maxLooks: lookInfo.maxLooks,
      strict: lookInfo.strict,
      pinned: ctxOpts.pinned === true,
      by: ctxOpts.by ?? 'hash',
    };
    record.pairing = {
      source: 'holdout',
      controlId: 'holdout-control',
      championId: 'holdout-champion',
      ...coverage,
    };
    emitSessionEvent({ type: 'session.holdout', sessionId, holdout: record.holdout });
    // IMPL-051/IMPL-050: UM teste final em holdout intocado (α=0,05 unilateral)
    // é o ÚNICO p de confirmação da sessão — e ele vem ROTULADO com a origem
    // ('holdout'); a UI e o CLI exibem o rótulo em todo relatório.
    record.significance = pairedSignificance(controlScores, championScores, { pOrigin: 'holdout' });
    // D4 — resultado da consulta (para o livro-razão) e registro append-only.
    const pValue = record.significance?.pValue ?? null;
    const resultado = holdoutLookResult({
      regressed: record.holdout.regressed,
      gainPp: record.holdout.gain,
      pValue,
      pOrigin: 'holdout',
      pRequired: pReq,
    });
    if (ctxOpts.profile && !linhaExistente) {
      const promptCampeao = cfg.promptGroup
        ? composePrompt(cfg.promptGroup, cfg.promptId, champion?.systemPrompt ?? '')
        : (champion?.systemPrompt ?? '');
      try {
        await appendHoldoutLedger(ctxOpts.profile, {
          type: 'look',
          format: HOLDOUT_LEDGER_FORMAT,
          at: nowIso(),
          sessionId,
          championHash: sha256Hex(promptCampeao),
          n: holdoutStages.length,
          p: pValue,
          result: resultado,
          looks: lookInfo.look,
          pRequired: pReq,
          reused: lookInfo.reused,
          pinned: ctxOpts.pinned === true,
          by: ctxOpts.by ?? 'hash',
        });
      } catch (err) {
        log(
          sessionId,
          `AVISO (holdout ledger): não consegui registrar a consulta (${err instanceof Error ? err.message : String(err)})`,
        );
      }
    } else if (ctxOpts.profile && linhaExistente) {
      log(sessionId, `holdout: livro-razão já tem a consulta desta sessão (looks=${linhaExistente.looks}) — não duplica`);
    }
    if (record.resumeState?.holdout) {
      record.resumeState.holdout.done = true;
      record.resumeState.holdout.scoreCi95Pp = scoreCi95Pp;
      record.resumeState.runIds = [...record.runIds];
    }
    if (lookInfo.reused) {
      log(
        sessionId,
        `holdout: consulta ${lookInfo.look} acima de maxLooks=${lookInfo.maxLooks} — holdout reusado (confirmação mais fraca)`,
      );
    }
    // IMPL-050: "validado" só se o holdout CONFIRMOU (sem regressão, p ≤ α).
    log(
      sessionId,
      holdoutConfirmationText(holdoutStages.length, {
        pRequired: pReq,
        reused: lookInfo.reused,
        looks: lookInfo.look,
        maxLooks: lookInfo.maxLooks,
        outcome: {
          regressed: record.holdout.regressed,
          gainPp: record.holdout.gain,
          pValue,
          pOrigin: 'holdout',
        },
      }),
    );
  } else if (lastRun && champion) {
    // Sem run de holdout (split invalido, campeao == base ou run falhou): a
    // significancia vem da ultima run de treino, pareando a BASE ('original',
    // quando presente — mesma comparacao que o holdout faria) com o campeao;
    // sem base na run, cai na regua da iteracao ('carry'). null se n<5 — a
    // funcao ja trata.
    const lastControlId = (lastRun.iteration ?? 0) === 0 ? 'original' : 'carry';
    const pairingControl = lastRun.contestants.some((c) => c.id === 'original')
      ? 'original'
      : lastControlId;
    const pairable =
      pairingControl !== championIdInLastRun &&
      lastRun.contestants.some((c) => c.id === pairingControl) &&
      lastRun.contestants.some((c) => c.id === championIdInLastRun);
    if (pairable) {
      const { controlScores, championScores } = pairedStageScores(
        lastRun.stages,
        pairingControl,
        championIdInLastRun,
      );
      scoreCi95Pp = scoreCiOf(controlScores, championScores);
      record.pairing = {
        source: 'training',
        controlId: pairingControl,
        championId: championIdInLastRun,
        ...pairCoverage(controlScores, championScores),
      };
      // IMPL-050 (R-04 DEC-7): este p veio da PRÓPRIA run de seleção —
      // anti-conservador (mede o mesmo dado que escolheu o melhor) e vem
      // rotulado como tal em todo relatório. O p de confirmação da sessão é o
      // do holdout; sem holdout não há confirmação.
      record.significance = pairedSignificance(controlScores, championScores, { pOrigin: 'selecao' });
    } else {
      // Campeao == controle (convergiu sem ganho) ou ids ausentes na run:
      // nao ha comparacao a testar.
      record.significance = null;
    }
  }
  await saveSession(record);
  return { scoreCi95Pp };
}
