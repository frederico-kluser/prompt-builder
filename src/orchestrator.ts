import { randomUUID } from 'node:crypto';
import { cpus } from 'node:os';
import {
  batchCountFor,
  describeDatagenShortfall,
  generateStages,
  itemSaturationReport,
  scenarioPolicyReport,
  type DatagenReport,
} from './datagen.js';
import { countCompetitorOutcomes, runCompetitor } from './competitor.js';
import {
  judgeStage,
  judgeStageCascade,
  JUDGE_LISTWISE_CONTRACT_TEXT,
  summarizeJudgeCascade,
  type JudgeStageParams,
} from './judge.js';
import { generateReferences, validateGeneratedReferences } from './gabarito.js';
import {
  judgeStageReference,
  judgeStageReferenceCascade,
  type JudgeStageReferenceParams,
} from './refJudge.js';
import {
  judgeStageListwiseDecision,
  judgeStageReferenceDecision,
  judgeStageShadowJudgeOnly,
  decisionJudgeContractText,
  decisionJudgePolicyDiagnostics,
  decisionJudgeShadowPolicy,
  decisionJudgeSpecIdentity,
  type DecisionReferenceJudgeResult,
} from './decisionJudge.js';
import { autoBandCoverageOf } from './engine/judgeSpec/index.js';
import {
  aggregateShadowAudit,
  buildShadowCell,
  expectedReferenceText,
  expectedVerdictOf,
  planShadowStage,
  shadowConfigOf,
  shadowStageAudit,
  type ShadowStagePlan,
} from './engine/judgeShadow.js';
// E5 — bloco `ppi` (ouro parcial, PPI++): cálculo puro no fim da run.
import { ppiBlockFromRecord } from './engine/ppi.js';
import {
  blindRankMap,
  DUEL_AGENT_TRUST,
  DUEL_HEAD,
  pickFinalists,
  runStageDuels,
  seedFromId,
  VERDICT_SCORE,
} from './duels.js';
import { buildFinalStandings, oracleScoresFromVerdicts } from './engine/duelCore.js';
import { decisionOnly } from './engine/judgeEngine.js';
import { assessVerdictIntegrity } from './engine/verdictIntegrity.js';
import { lowConfidenceReviewItems, stageCountsInJudgeScore, VERDICT_AGGREGATION } from './engine/verdictAggregate.js';
import { humanReviewQueueFromStages } from './engine/groundTruth.js';
import { fairnessWarningsForModels } from './llmVariants.js';
import { JUDGE_CONTRACT_TEXT } from './refJudge.js';
import {
  contractDrift,
  judgeContractAudit,
  noteJudgeContract,
  pinJudgeContract,
  pipelineContractComponents,
  previousContractPin,
  runCounterfactualProbes,
  verbosityReport,
  verbositySamples,
  type CounterfactualProbePair,
  type VerbositySampleRow,
} from './engine/judgeCalibration.js';
import type { JudgeContractComponents } from './types.js';
import { modelRolesForRun, snapshotModelLifecycle } from './engine/modelLifecycle.js';
import { mergeScenariosReport } from './scenarioPack.js';
import { sanitizeLlmVariants, variantsToContestants } from './llmVariants.js';
import { judgeScoreFromVerdicts } from './rank.js';
import { runCompleteness } from './stats.js';
import { emitEvent } from './events.js';
import {
  callJournalStore,
  clearCallJournal,
  getDataDir,
  listRuns,
  loadCallJournal,
  loadRun,
  saveRun,
} from './storage.js';
import {
  CallJournal,
  discountByRole,
  journalEnabledFor,
  resumeBudgetUsd,
  resumeInfoFor,
  resumeRefusal,
  type JournalEntry,
} from './engine/callJournal.js';
import {
  SCENARIO_COUNT_ABSOLUTE_MAX,
  resolveStageCount,
} from './engine/stageCount.js';
import {
  blockResumeState,
  buildBlockEvidence,
  normalizeBlockDrop,
  resolveBlockPlan,
  resolveBlockPolicy,
  type BlockPolicy,
} from './engine/blockPolicy.js';
// E4 — repetições por cenário em train/vary: agregação das m respostas (média
// por cenário + verdictsByRep na forma do agente) e separação por repetição.
import {
  aggregateStageDuels,
  aggregateJudgeResults,
  aggregateReferenceJudgeReps,
  responseRep,
  responsesOfRep,
} from './engine/repeats.js';
import { contestantsFromConfig } from './normalize.js';
import { BudgetLedger, desligarCacheExato, isControlSignal } from './budget.js';
import { estimateInputFromConfig, estimateRunCost, makeCallEstimator } from './estimate.js';
import { reasoningLevelForRole } from './modelCaps.js';
import { roleTimeoutMs } from './roleLimits.js';
import { pipelineMetaPromptsFingerprint } from './metaPrompts.js';
import { stageSecurity, summarizeSecurity } from './engine/contracts.js';
import { assertRoleSeparation, judgingModelIds } from './engine/roleSeparation.js';
import { AUDITABLE_ROLES, gatewayErrorFields, isFatalGatewayError, listModels, reconcileAtRunEnd } from './openrouter.js';
import {
  cutDuels,
  cutVerdicts,
  describeJudgeCut,
  describeTruncatedReference,
  describeTruncatedStage,
  truncatedResponses,
  truncationAlert,
  truncationByRoleEffort,
  truncationCellAlert,
  truncationRecordFields,
} from './engine/truncation.js';
import { enforceRunCompliance } from './lgpd.js';
import { runAgentStage, aggregateAgentVerdict } from './agent/runAgentStage.js';
import { AGENT_JUDGE_SYSTEM_PROMPT } from './agent/agentJudge.js';
import {
  AGENT_VERDICT_TREE_VERSION,
  agentOracleDuelScores,
  agentRateMetrics,
  agentStageProvenance,
  needsTextReference,
  oracleCellDefect,
  stageHasVerify,
  stageObservations,
  tallyReps,
  type RepCounts,
} from './agent/verdictTree.js';
import type { AgentRepResult } from './agent/runAgentStage.js';
import {
  assessInfraErrorRate,
  emptyInfraCounts,
  mergeInfraCounts,
  stageInfraDefect,
  tallyInfra,
} from './agent/infraError.js';
import type {
  CallFinishSignals,
  Contestant,
  JudgeAuditCell,
  JudgeShadowAuditMode,
  JudgeResult,
  ReferenceJudgeResult,
  RunConfig,
  RunCtx,
  RunPhase,
  RigorPlan,
  RunRecord,
  StageIncompleteReason,
  StageRecord,
  StageSpec,
  StageDuels,
  ShadowBand,
  Verdict,
  VerdictError,
  VerdictSource,
  ReasoningLevel,
} from './types.js';

function nowIso(): string {
  return new Date().toISOString();
}

/**
 * cli#3 — o que NUNCA degrada numa etapa: sinal de CONTROLE (orçamento/
 * cancelamento) e falha FATAL do gateway (401 key recusada / 402 sem crédito).
 * Nenhum retry nem outro modelo conserta estas; degradar deixava a run
 * "concluir" com etapas vazias e sair com exit 1 em vez do 4/5 documentado.
 */
function mustPropagate(err: unknown): boolean {
  return isControlSignal(err) || isFatalGatewayError(err);
}

function log(runId: string, msg: string, extra?: Record<string, unknown>): void {
  const payload = extra ? ` ${JSON.stringify(extra)}` : '';
  // stderr, nao stdout: num CLI o stdout e PAYLOAD (NDJSON/JSON) e uma
  // linha de log no meio corrompe o stream de quem esta consumindo.
  console.error(`[bench ${runId}] ${msg}${payload}`);
}

function applyScoreboard(
  scoreboard: Record<string, number>,
  rankedContestantIds: string[],
): void {
  // pontos: melhor recebe N-1, proximo N-2, ... pior 0
  const n = rankedContestantIds.length;
  rankedContestantIds.forEach((contestantId, idx) => {
    const points = n - 1 - idx;
    scoreboard[contestantId] = (scoreboard[contestantId] ?? 0) + points;
  });
}

/**
 * F5 — aplica ao placar o julgamento de UMA etapa (listwise: por juiz;
 * referência/oráculo: ranking sintetizado). Fonte única do critério aditivo
 * usado tanto na execução quanto ao restaurar blocos completos na retomada.
 */
function applyStageScoreboard(
  scoreboard: Record<string, number>,
  judge: StageRecord['judge'],
): void {
  if (!judge || judge.inconclusive) return;
  if (judge.judges.length > 0) {
    for (const j of judge.judges) {
      if (j.rankedContestantIds.length > 0) applyScoreboard(scoreboard, j.rankedContestantIds);
    }
  } else if (judge.rankedContestantIds.length > 0) {
    applyScoreboard(scoreboard, judge.rankedContestantIds);
  }
}

/**
 * Semáforo assíncrono local de processos de AGENTE.
 *
 * ⚠️ Isto NÃO viola a regra do AGENTS.md "não ponha cap de concorrência local".
 * Aquela regra fala do limitador global de `openrouter.ts`, que existe para
 * respeitar o RATE LIMIT DO PROVEDOR (as nossas chamadas HTTP). Aqui o recurso
 * escasso é a MÁQUINA: cada execução de agente é um processo Node + shells filhos
 * + I/O de disco — e as chamadas do agente saem de DENTRO do executor, então o
 * limitador global nem as enxerga (plano §20.5). São dois problemas distintos.
 */
class AgentSemaphore {
  private running = 0;
  private readonly queue: (() => void)[] = [];
  constructor(private readonly max: number) {}
  async run<T>(fn: () => Promise<T>): Promise<T> {
    if (this.max > 0) {
      while (this.running >= this.max) {
        await new Promise<void>((res) => this.queue.push(res));
      }
      this.running++;
      try {
        return await fn();
      } finally {
        this.running--;
        this.queue.shift()?.();
      }
    }
    return fn();
  }
}

export interface StartRunResult {
  runId: string;
  record: RunRecord;
  /**
   * A 1ª gravação do record ('running') — http-api#0. Quem responde `202
   * {runId}` aguarda ISTO antes: sem ele o cliente que seguia o README ("acompanhe
   * em /runs/:id/events") recebia 404 enquanto o catálogo esquentava, e o
   * EventSource do navegador desiste de vez num 404. Nunca rejeita.
   */
  persisted: Promise<void>;
}

// ---------------------------------------------------------------------------
// Registro VIVO das runs deste processo (http-api#1). O disco é uma cópia
// THROTTLED (SAVE_INTERVAL_MS + marcos): o snapshot do SSE lido de lá perdia
// tudo o que aconteceu desde a última gravação, e o que era emitido durante o
// `await loadRun` (antes do subscribe) sumia do stream — o cliente só via as
// respostas/vereditos no `run.finished`. Com o record VIVO, a rota lê o
// snapshot e assina o barramento no MESMO tick (espelho do `getRunRecord` do
// motor do navegador). A entrada sai depois da gravação terminal (o disco já
// tem o record final).
// ---------------------------------------------------------------------------
const liveRuns = new Map<string, RunRecord>();

/** Record VIVO (em memória) de uma run em execução neste processo; `undefined` fora dele. */
export function getLiveRun(runId: string): RunRecord | undefined {
  return liveRuns.get(runId);
}

export interface StartRunOpts {
  /** Id pre-gerado da run (treino emite iteration.started antes de rodar). */
  runId?: string;
  /** Contestants resolvidos (variation/training). Em compare derivam da config. */
  contestants?: Contestant[];
  /** Especificacoes de etapa pre-geradas — pula o datagen (benchmark pinado do treino). */
  pinnedStages?: StageSpec[];
  /**
   * Resolve os contestants no inicio da run (ex.: gerar variantes via optimizer),
   * emitindo variants.generating/generated. Usado pelo modo variacao.
   * Recebe o `ctx` DA RUN (sinal + ledger): sem ele o reescritor chamava o
   * gateway sem `sink` e o custo das variantes escapava do ledger e das
   * portas de orcamento (IMPL-021 — soma(papeis) == fatura).
   */
  prepare?: (ctx: RunCtx) => Promise<Contestant[]>;
  sessionId?: string;
  iteration?: number;
  parentRunId?: string;
  /** Sinal de abort (Ctrl-C, timeout global) — chega ao fetch de cada chamada. */
  signal?: AbortSignal;
  /**
   * Ledger EXTERNO (sessao de treino): a run reporta o proprio total e escreve
   * no pai. Ausente => a run cria o proprio ledger a partir de config.budgetUsd.
   */
  parentLedger?: BudgetLedger;
  /** Contexto pronto (usado por prepareOptsFor). Tem precedencia sobre signal. */
  ctx?: RunCtx;
  /**
   * IMPL-081 — journal de chamadas PRONTO (a retomada o passa carregado com as
   * respostas das tentativas anteriores). Ausente => a run avulsa de chat cria
   * o seu, vazio (ver `journalEnabledFor`); rodada de treino não grava.
   */
  callJournal?: CallJournal;
  /**
   * Teto EFETIVO desta execução quando a run cria o próprio ledger (sem
   * `parentLedger`). A retomada passa o que SOBROU do teto original
   * (`resumeBudgetUsd`) — nunca o teto inteiro de novo. Ausente =
   * `config.budgetUsd`.
   */
  budgetUsd?: number;
  /**
   * F5 — política de blocos injetada (testes/costura do treinador). Ausente =
   * `resolveBlockPolicy(config)` (hoje sempre `single-block`).
   */
  blockPolicy?: BlockPolicy;
  /**
   * F5 — record da tentativa anterior, passado pela RETOMADA: restaura os
   * blocos já completos sem reexecutá-los e respeita `stoppedAfterBlock` já
   * gravado. Uso interno de `resumeToCompletion`.
   */
  resumeFrom?: RunRecord;
  /**
   * E1 — plano de rigor resolvido (`src/engine/rigor.ts`): vai para o record
   * (`RunRecord.plan`) e para o `runs reproduce`. Ausente sem `rigor`.
   */
  plan?: RigorPlan;
}

/**
 * Contestants do modo compare. compare-llms (competitorConfigs): as variantes
 * de config {modelo, temperatura, reasoning} viram os contestants (identidade =
 * tripla) e a PRIMEIRA e marcada isOriginal — ancora dos duelos/standings —
 * sem mudar o label. Saneamento invalido NAO lanca aqui (buildRecord e
 * sincrono): cai no fallback classico e o runLoop revalida para falhar a run
 * cedo com a mensagem PT-BR do sanitize.
 */
function compareContestants(config: RunConfig): Contestant[] {
  let contestants: Contestant[];
  if (config.mode !== 'compare' || !config.competitorConfigs?.length) {
    contestants = contestantsFromConfig(config);
  } else {
    const sane = sanitizeLlmVariants(config.competitorConfigs);
    if (sane.error) contestants = contestantsFromConfig(config);
    else {
      for (const w of sane.warnings) console.warn(`[compare-llms] ${w}`);
      contestants = variantsToContestants(sane.variants);
      // web-code#16: só o eixo compare-llms tem âncora; lista de MODELOS
      // (competitorAnchor: false) não tem controle.
      if (contestants[0] && config.competitorAnchor !== false) {
        contestants[0] = { ...contestants[0], isOriginal: true };
      }
    }
  }
  // F5: em modo agente (config.agent presente), TODO contestant do compare roda
  // como agente. Estampa `runner: 'agent'` AQUI — o único ponto por onde passam
  // AMBOS os caminhos do eixo compare (competitorModelIds via
  // `contestantsFromConfig` E competitorConfigs via `variantsToContestants`,
  // inclusive o fallback de config inválida). Sem isto o orquestrador (que
  // ramifica por `contestant.runner === 'agent'`) rodaria os candidatos como
  // CHAT. (O variator/trainer já estampam no modo variation/training; o compare
  // não tinha nenhum stamp.)
  if (config.agent) {
    contestants = contestants.map((c) => ({ ...c, runner: 'agent' }));
  }
  return contestants;
}

/**
 * J8 — `shadow: 'off'` (ou `shadowRate` sem modo ativo) é o default: o record
 * fica IDÊNTICO ao de `main`, sem carregar campo inativo. A sombra só existe
 * quando o modo é `judge-only` ou `pipeline`.
 */
function configSemSombraInativa(config: RunConfig): RunConfig {
  const dj = config.decisionJudge;
  if (!dj) return config;
  const ativa = dj.shadow === 'judge-only' || dj.shadow === 'pipeline';
  if (ativa) return config;
  return configSemSombra(config);
}

/**
 * J8 — cópia do config SEM a sombra (qualquer modo): base das estimativas de
 * GATE do trabalho real. A sombra é grupo próprio, executado por último e o
 * primeiro cortado; incluí-la na projeção faria o teto apertado cortar etapa
 * real. A estimativa pública (`estimate`/`--dry-run`) segue com a sombra.
 */
function configSemSombra(config: RunConfig): RunConfig {
  const dj = config.decisionJudge;
  if (!dj) return config;
  if (dj.shadow === undefined && dj.shadowRate === undefined) return config;
  const { shadow: _shadow, shadowRate: _shadowRate, ...resto } = dj;
  if (Object.keys(resto).length === 0) {
    const { decisionJudge: _dj, ...semDj } = config;
    return semDj as RunConfig;
  }
  return { ...config, decisionJudge: resto };
}

function buildRecord(config: RunConfig, opts: StartRunOpts): RunRecord {
  const runId = opts.runId ?? randomUUID();
  const concurrency = Math.max(1, config.concurrency ?? 8);
  const timeoutMs = config.timeoutMs ?? 60_000;
  const contestants = opts.contestants ?? compareContestants(config);
  // D2 — coerência de `stages` com o que a run EXECUTA: lista pinada
  // (`customStages`/`opts.pinnedStages`) e seed que cobre o alvo ditam o
  // tamanho da lista — SEM corte de 50 e sem aviso enganoso. O clamp 1–50
  // (com aviso) fica só para o sintético (datagen), que o schema já barra na
  // entrada; quem chama o motor direto (teste/import) ainda recebe a defesa.
  const coerente = resolveStageCount(config, { pinnedStages: opts.pinnedStages });
  const noIntervalo = coerente.stages === config.stages ? config : { ...config, stages: coerente.stages };
  if (coerente.warning) {
    console.error(`[bench ${runId}] ${coerente.warning}`);
  }

  return {
    id: runId,
    status: 'running',
    config: { ...configSemSombraInativa(noIntervalo), concurrency, timeoutMs },
    mode: config.mode,
    contestants,
    stages: [],
    scoreboard: Object.fromEntries(contestants.map((c) => [c.id, 0])),
    costByContestant: Object.fromEntries(contestants.map((c) => [c.id, 0])),
    totalCostUsd: 0,
    // IMPL-010: sempre presente numa run nova — "0 bloqueios" e informacao.
    competitorOutcomeCounts: { blocked: 0, refused: 0, error: 0 },
    // IMPL-014: idem — "0% truncado" tambem e informacao.
    truncationRate: 0,
    truncationCounts: { calls: 0, truncated: 0 },
    // IMPL-007: vereditos de painel por MAIORIA SIMPLES (empate tecnico) — marca a
    // escala do judge-score; record sem isto = media ordinal antiga (inflada).
    verdictAggregation: VERDICT_AGGREGATION,
    startedAt: nowIso(),
    sessionId: opts.sessionId,
    iteration: opts.iteration,
    parentRunId: opts.parentRunId,
    ...(opts.plan ? { plan: opts.plan } : {}),
  };
}

/**
 * Persistencia com THROTTLE: as etapas paralelas geram MUITAS escritas, entao
 * coalescemos em no max. 1x/SAVE_INTERVAL_MS (trailing) e damos flush nos
 * marcos. `dispose` existe porque o timer armado mantinha o event loop vivo por
 * ate 800ms depois do fim — imperceptivel num servidor, mas num CLI parece
 * travamento.
 */
const SAVE_INTERVAL_MS = 800;

interface Saver {
  schedule(): void;
  flush(): Promise<void>;
  /**
   * Liga o ledger da run: `flush` copia o custo para o record ANTES de gravar.
   * Sem isto uma run cortada por cancelamento/orçamento no meio de uma fase
   * era gravada com o gasto do ÚLTIMO marco (ou zero, antes das respostas) —
   * o parcial mentia sobre o dinheiro já cobrado (IMPL-025).
   */
  bindLedger(sync: () => void, settle?: () => Promise<void>): void;
  /**
   * IMPL-074 / IMPL-017 (iv): concilia as pendentes do ledger pela fatura
   * (GET /generation) ANTES da escrita terminal. Nunca lança. IDEMPOTENTE: a
   * conciliação roda UMA vez por run (o runLoop e o `executeRun` a pedem nos
   * seus desfechos) — uma 2ª rodada depois do `run.finished` re-tentaria as
   * pendentes de falha de rede e o record gravado divergiria do emitido.
   */
  settle(): Promise<void>;
}

function createSaver(record: RunRecord): Saver {
  let saveTimer: ReturnType<typeof setTimeout> | null = null;
  let lastSave = 0;
  let syncLedger: (() => void) | undefined;
  let settleLedger: (() => Promise<void>) | undefined;
  let settled: Promise<void> | undefined;
  return {
    bindLedger(sync: () => void, settle?: () => Promise<void>): void {
      syncLedger = sync;
      settleLedger = settle;
    },
    settle(): Promise<void> {
      // Sem ledger ligado (run que falhou antes dele) não há o que conciliar —
      // e não memoriza: o ledger ainda pode ser ligado depois.
      if (!settleLedger) return Promise.resolve();
      settled ??= settleLedger().catch(() => undefined);
      return settled;
    },
    schedule(): void {
      if (saveTimer) return;
      const delay = Math.max(0, SAVE_INTERVAL_MS - (Date.now() - lastSave));
      saveTimer = setTimeout(() => {
        saveTimer = null;
        lastSave = Date.now();
        void saveRun(record).catch(() => undefined);
      }, delay);
      saveTimer.unref?.();
    },
    async flush(): Promise<void> {
      if (saveTimer) {
        clearTimeout(saveTimer);
        saveTimer = null;
      }
      syncLedger?.();
      lastSave = Date.now();
      await saveRun(record).catch(() => undefined);
    },
  };
}

/** Executa o loop e SEMPRE resolve com o record final (status finished/error). */
async function executeRun(
  record: RunRecord,
  apiKey: string,
  opts: StartRunOpts,
): Promise<RunRecord> {
  const saver = createSaver(record);
  try {
    await runLoop(record, apiKey, opts, saver);
    // As portas suaves de orcamento saem do runLoop com `return`, sem lancar —
    // e o que preserva o resultado parcial. Mas o record ficaria eternamente
    // 'running' (e um agente que faz polling esperaria para sempre), entao o
    // fechamento terminal acontece aqui.
    if (record.status === 'running') {
      record.status = record.stoppedReason ? 'aborted' : 'finished';
      record.finishedAt = nowIso();
      // IMPL-074 (espelho do web): concilia e grava ANTES de emitir — o
      // `run.finished` (NDJSON, SSE, registro do httpRunControl) carrega os
      // MESMOS totais que o disco e o `--json` do CLI.
      await closeTerminal(record, saver);
      emitEvent({ type: 'run.finished', runId: record.id, record });
      log(record.id, `run encerrada cedo (${record.stoppedReason ?? 'sem fase executavel'})`, {
        totalCostUsd: record.totalCostUsd,
      });
    }
  } catch (err) {
    if (isControlSignal(err)) {
      // Orcamento/cancelamento NAO sao erro: a run tem resultado parcial valido.
      // Reusa o status 'aborted' que ja existe (SSE, listagem e
      // markOrphansAsAborted ja o tratam) e discrimina em `stoppedReason`.
      record.status = 'aborted';
      record.stoppedReason = err.benchControl === 'budget' ? 'budget' : 'cancelled';
      if (err.benchControl === 'budget') record.budgetExhausted = true;
      record.finishedAt = nowIso();
      // Depois do `stoppedReason` (o Cancelar não concilia) e ANTES do evento.
      await closeTerminal(record, saver);
      log(record.id, `run interrompida (${record.stoppedReason})`, {
        totalCostUsd: record.totalCostUsd,
      });
      emitEvent({ type: 'run.finished', runId: record.id, record });
    } else {
      console.error(`[bench ${record.id}] run.error:`, err);
      record.status = 'error';
      record.error = err instanceof Error ? err.message : String(err);
      // cli#3: a CLASSE da falha do gateway (auth/no_credit…) vai estruturada
      // no record — o CLI sai com 4/5 em vez de 1 (`internal`).
      Object.assign(record, gatewayErrorFields(err));
      record.finishedAt = nowIso();
      await closeTerminal(record, saver);
      emitEvent({ type: 'run.error', runId: record.id, error: record.error });
    }
  } finally {
    // Rede de segurança (a escrita terminal já saiu antes do evento em todo
    // desfecho): sem timer órfão e com o record final no disco. A conciliação
    // é idempotente — não roda de novo aqui.
    await saver.flush();
    // IMPL-081: run CONCLUÍDA não tem o que retomar — o journal some. Abortada
    // (órfã, cancelada, orçamento) ou com erro mantém o dela para `runs resume`.
    if ((record.status === 'finished' || record.status === 'inconclusive') && journalEnabledFor(record)) {
      await clearCallJournal(record.id).catch(() => undefined);
    }
    // So DEPOIS da escrita terminal: quem chega agora le o record final do disco.
    if (liveRuns.get(record.id) === record) liveRuns.delete(record.id);
  }
  return record;
}

/**
 * Fechamento terminal comum aos desfechos do `executeRun`: pendentes
 * conciliadas pela fatura (IMPL-074) — menos no Cancelar (o usuário pediu para
 * parar: sai na hora; as pendentes ficam no record, conciliáveis depois) — e a
 * escrita terminal (com o ledger sincronizado no record). Roda ANTES do evento
 * terminal: quem reage a ele (NDJSON, SSE, `cancel` HTTP) vê o disco final.
 */
async function closeTerminal(record: RunRecord, saver: Saver): Promise<void> {
  if (record.stoppedReason !== 'cancelled') await saver.settle();
  await saver.flush();
}

/**
 * Dispara a run em background e retorna imediatamente. O record fica VIVO no
 * registro do processo desde ja e a 1a gravacao SAI JA (`persisted`): a fila de
 * `saveRun` e por ordem de chamada, e o executeRun ainda esta suspenso no
 * catalogo — a gravacao dele entra depois desta.
 */
export function startRun(config: RunConfig, apiKey: string, opts: StartRunOpts = {}): StartRunResult {
  const record = buildRecord(config, opts);
  liveRuns.set(record.id, record);
  const persisted = saveRun(record).catch(() => undefined);
  void executeRun(record, apiKey, opts);
  return { runId: record.id, record, persisted };
}

/** Roda ate o fim e resolve com o record final (usado pelo trainer). */
export function runToCompletion(
  config: RunConfig,
  apiKey: string,
  opts: StartRunOpts = {},
): Promise<RunRecord> {
  const record = buildRecord(config, opts);
  liveRuns.set(record.id, record);
  return executeRun(record, apiKey, opts);
}

// ---------------------------------------------------------------------------
// IMPL-081 — RETOMADA (`runs resume <id>`): o pipeline roda de novo, com o
// MESMO id e a MESMA config, e as chamadas já pagas voltam do journal a US$ 0.
// ---------------------------------------------------------------------------

/** O que a retomada precisa: o record da tentativa anterior e o journal dela. */
export interface ResumePlan {
  previous: RunRecord;
  entries: JournalEntry[];
}

export type ResumePlanResult =
  | { ok: true; plan: ResumePlan }
  | { ok: false; reason: string; record: RunRecord | null };

/**
 * Carrega e valida a retomada de uma run — só leitura, nada é gasto. A
 * varredura de órfãs (dono morto => 'aborted') é de quem chama (o CLI a faz
 * antes, como em `runs status`).
 */
export async function planResume(runId: string): Promise<ResumePlanResult> {
  const previous = await loadRun(runId);
  if (!previous) return { ok: false, reason: 'run não encontrada.', record: null };
  const motivo = resumeRefusal(previous);
  if (motivo) return { ok: false, reason: motivo, record: previous };
  return { ok: true, plan: { previous, entries: await loadCallJournal(runId) } };
}

/**
 * Executa a retomada até o fim. O record é RECONSTRUÍDO do zero (nenhuma etapa
 * é carregada pela metade — o grupo competidores+julgamento é refeito inteiro,
 * pagando só as chamadas que não estão no journal) e carimbado com `resume`
 * (tentativa, gasto das anteriores, replays). O teto desta execução é o que
 * sobrou do original (`resumeBudgetUsd`) — com `parentLedger` (CLI) é o do pai.
 */
export function resumeToCompletion(plan: ResumePlan, apiKey: string, opts: StartRunOpts = {}): Promise<RunRecord> {
  const prev = plan.previous;
  const record = buildRecord(prev.config, { ...opts, runId: prev.id, ...(opts.plan ?? prev.plan ? { plan: opts.plan ?? prev.plan } : {}) });
  record.startedAt = prev.startedAt;
  record.resume = resumeInfoFor(prev, plan.entries.length);
  const journal = new CallJournal({
    store: callJournalStore(prev.id),
    entries: plan.entries,
    onError: (err) =>
      log(prev.id, `journal de chamadas: falhou ao gravar (a retomada pagaria de novo): ${err instanceof Error ? err.message : String(err)}`),
  });
  liveRuns.set(record.id, record);
  return executeRun(record, apiKey, {
    ...opts,
    runId: prev.id,
    callJournal: journal,
    budgetUsd: opts.budgetUsd ?? resumeBudgetUsd(prev),
    resumeFrom: prev,
  });
}

async function runLoop(
  record: RunRecord,
  apiKey: string,
  opts: StartRunOpts,
  saver: Saver,
): Promise<void> {
  const { id: runId } = record;
  const scheduleSave = (): void => saver.schedule();

  // left#13 (IMPL-048): papéis separados — referência/2º gabarito × juiz ×
  // competidores — ANTES de qualquer chamada (a do catálogo inclusive). O
  // schema do servidor/CLI/MCP e o portão da SPA já barram; isto é a defesa
  // para quem chama o motor sem eles (a run sai 'error', nada gasto).
  assertRoleSeparation(record.config);

  // Catalogo QUENTE antes do primeiro gasto. Sem isto `computeCost` devolve 0 e
  // `fitEffort` ignora a allowlist de esforco (HTTP 400 em 83 modelos). Antes o
  // cache so esquentava dentro do competidor — depois de o datagen ja ter gasto.
  const catalogo = await listModels(apiKey).catch((err: unknown) => {
    console.warn(`[bench ${runId}] catalogo indisponivel: ${(err as Error).message}`);
    return [];
  });

  // Ledger: filho do da sessao (treino) ou proprio, a partir de config.budgetUsd.
  const ledger =
    opts.parentLedger?.fork() ??
    new BudgetLedger({
      budgetUsd: opts.budgetUsd ?? record.config.budgetUsd,
      signal: opts.ctx?.signal ?? opts.signal,
      estimateCall: makeCallEstimator(catalogo, { maxPricePerMTok: record.config.maxPricePerMTok }),
    });
  // IMPL-081 (R-10:REC-2): journal de chamadas PAGAS — o gateway consulta ANTES
  // de cada chamada (replay a US$ 0 na retomada) e grava DEPOIS de cada
  // resposta (arquivo append-only com fsync). Só a run AVULSA de chat.
  const journal =
    opts.callJournal ??
    (journalEnabledFor(record)
      ? new CallJournal({
          store: callJournalStore(runId),
          onError: (err) =>
            log(runId, `journal de chamadas: falhou ao gravar (a retomada pagaria de novo): ${err instanceof Error ? err.message : String(err)}`),
        })
      : undefined);
  if (journal) ledger.setCallJournal(journal);
  const ctx: RunCtx = { signal: opts.ctx?.signal ?? opts.signal ?? ledger.signal, sink: ledger };
  const maxPricePerMTok = record.config.maxPricePerMTok;
  record.budgetUsd = ledger.remainingUsd() !== undefined ? ledger.snapshot().budgetUsd : undefined;

  // Estimativa por papel — base das PORTAS SUAVES de orcamento. Preco
  // desconhecido (roteador, "-1") entra pelo PIOR CASO: projetar de menos
  // deixaria a fase comecar e a porta dura corta-la no meio (IMPL-018).
  // ⚠️ Em variation (`opts.prepare`) os contestants ainda NAO existem aqui:
  // `contestantIds: []` estimaria ZERO competidores e a porta atomica G2 nunca
  // dispararia (a run pagava as respostas e parava sem nota, passando do teto).
  // Lista vazia => o estimador conta tecnicas+base; a estimativa e refeita com
  // os contestants reais depois do `prepare` (espelho do web).
  // Degrau por contestant = o MESMO que o competidor recebe (IMPL-016): o teto
  // do competidor inclui a folga de raciocinio desse degrau.
  // `stagesReais` (web-live#7): depois do datagen, se faltou cenário, a porta
  // G2 projeta com o n REAL — não com o alvo que não foi entregue.
  // IMPL-081: numa RETOMADA, a projeção de cada porta desconta o que o journal
  // já cobre (as chamadas que voltam a US$ 0) — senão o teto que sobrou
  // recusaria o grupo que na verdade cabe.
  const jaPagoPorPapel = journal?.loadedUsdByRole() ?? {};
  const descontarJournal = <E extends { byRole: Record<string, number> }>(e: E): E =>
    Object.keys(jaPagoPorPapel).length > 0 ? { ...e, byRole: discountByRole(e.byRole, jaPagoPorPapel) } : e;
  // J8: as portas do trabalho REAL (variantes, datagen, G2, finais) projetam
  // SEM a sombra — ela é grupo próprio, executado por último e o primeiro a ser
  // cortado. Incluí-la aqui faria o teto apertado cortar etapa real por causa
  // da auditoria. A estimativa pública (`estimate`/`--dry-run`) segue com ela.
  let configParaEstimar = configSemSombra(record.config);
  const estimar = (
    contestants: ReadonlyArray<{ id: string; reasoningLevel?: ReasoningLevel }>,
    stagesReais?: number,
  ) =>
    descontarJournal(estimateRunCost(
      estimateInputFromConfig(
        stagesReais !== undefined ? { ...configParaEstimar, stages: Math.max(1, stagesReais) } : configParaEstimar,
        contestants.length > 0
          ? {
              contestantIds: contestants.map((c) => c.id),
              contestantReasoningLevels: contestants.map(
                (c) => c.reasoningLevel ?? configParaEstimar.reasoning?.competitor,
              ),
            }
          : {},
      ),
      catalogo,
      { unknownPrice: 'worst-case' },
    ));
  let est = estimar(record.contestants);

  // === E4 — REPETIÇÕES POR CENÁRIO (`sampling.repeats`, train/vary) ===
  // Resolve o m efetivo a partir do MESMO plano do estimador (ruído F3 + custo/
  // teto). `'auto'` vira número no config do record (reprodução/runs show);
  // o plano fica em `record.repeatsPlan`. Em m > 1 o cache EXATO de vereditos é
  // desligado daqui para baixo: as m respostas do cenário viram observações
  // independentes do juiz (nunca reutilizam veredito de irmã). m = 1 não toca
  // nada — record/comportamento idênticos ao de main.
  const e4Requested = record.config.mode !== 'compare' ? record.config.sampling?.repeats : undefined;
  let e4m = 1;
  if (e4Requested !== undefined) {
    e4m = Math.max(1, Math.floor(est.assumptions.repeats || 1));
    if (e4Requested === 'auto') {
      record.config = {
        ...record.config,
        sampling: { ...(record.config.sampling ?? {}), repeats: e4m },
      };
      configParaEstimar = configSemSombra(record.config);
      est = estimar(record.contestants);
      if (est.assumptions.repeatsPlan) record.repeatsPlan = est.assumptions.repeatsPlan;
    }
    if (e4m > 1) desligarCacheExato(ledger);
  }

  /**
   * Porta suave. A unidade NAO e "uma fase", e um GRUPO que produz resultado
   * coerente: competidores+julgamento sao atomicos, porque autorizar respostas
   * sem poder paga-las de volta produz etapas com resposta e sem nota — o
   * resultado-lixo-com-cara-de-sucesso que este design existe para evitar.
   * Devolver false NAO lanca: o controle cai na finalizacao normal.
   */
  const gate = (phase: RunPhase, projectedUsd: number): boolean => {
    ledger.throwIfCancelled();
    if (ledger.canAfford(projectedUsd)) return true;
    record.budgetExhausted = true;
    record.stoppedAtPhase = phase;
    record.stoppedReason = 'budget';
    emitEvent({
      type: 'run.budget',
      runId,
      phase,
      projectedUsd,
      remainingUsd: ledger.remainingUsd() ?? 0,
      decision: 'stop',
    });
    log(runId, `orcamento insuficiente para ${phase}`, {
      projectedUsd,
      remainingUsd: ledger.remainingUsd(),
    });
    return false;
  };

  /**
   * Copia o ledger para o record (chamado nos marcos e no fim). Inclui os
   * sinais de fim por papel e a taxa de truncamento da run (IMPL-014): o
   * gateway os entrega ao ledger no mesmo ponto unico do custo, entao cobrem
   * 100% das chamadas que completaram — juiz e duelo inclusive.
   */
  const syncLedger = (): void => {
    const snap = ledger.snapshot();
    record.totalCostUsd = snap.spentUsd;
    record.costByRole = snap.byRole;
    record.costAccuracy = snap.accuracy;
    record.costLedger = ledger.summary(); // IMPL-017: spent/committed/pending
    // IMPL-074: registo por chamada (id de geração/provedor/conciliação).
    record.callLog = ledger.callLog();
    if (ledger.callLogDropped > 0) record.callLogDropped = ledger.callLogDropped;
    Object.assign(record, truncationRecordFields(snap.finishByRole));
    // IMPL-081: quantas respostas desta tentativa vieram do journal (US$ 0).
    if (record.resume && journal) {
      const st = journal.stats();
      record.resume.replayedCalls = st.replayedCalls;
      record.resume.replayedUsd = st.replayedUsd;
    }
  };
  saver.bindLedger(syncLedger, () => reconcileAtRunEnd(ledger, apiKey));

  /**
   * IMPL-019 (R-07b:REC-8) — ciclo de vida de TODO modelo da run, do catálogo
   * já carregado (zero rede extra): canonicalSlug/expirationDate/aliasTarget por
   * papel + alertas 30/14/7 dias / expirado / ausente. NUNCA migra sozinho: só
   * grava e avisa — trocar o modelo em silêncio quebraria a comparação pareada.
   * Roda no início (cobre a run que para cedo) e de novo quando o `prepare`
   * troca os contestants; `avisados` evita repetir o mesmo aviso no log.
   */
  const avisados = new Set<string>();
  const captureLifecycle = (): void => {
    record.modelLifecycle = snapshotModelLifecycle(
      modelRolesForRun(record.config, record.contestants),
      catalogo,
      new Date(),
    );
    for (const a of record.modelLifecycle.alerts) {
      if (avisados.has(a.modelId)) continue;
      avisados.add(a.modelId);
      log(runId, `ciclo de vida: ${a.message}`);
    }
  };
  captureLifecycle();

  await saveRun(record);
  emitEvent({ type: 'run.started', runId, record });
  log(runId, 'started', {
    mode: record.mode,
    stages: record.config.stages,
    contestants: record.contestants.length,
  });

  // compare-llms: falha a run CEDO (antes de qualquer chamada de LLM) se as
  // variantes forem invalidas. buildRecord nao pode lancar (e sincrono e a
  // rota espera o record de volta); sanitize e puro/barato, rodar 2x e inocuo.
  if (
    !opts.contestants &&
    record.config.mode === 'compare' &&
    record.config.competitorConfigs?.length
  ) {
    const sane = sanitizeLlmVariants(record.config.competitorConfigs);
    if (sane.error) throw new Error(sane.error);
  }

  // LGPD (IMPL-041): área SENSÍVEL é fail-closed — todo papel que vê o dado
  // (competidor, juiz/duelo, gerador, gabarito, reescritor) precisa de endpoint
  // ZDR na allowlist fresca; senão a run é recusada AQUI, antes de qualquer LLM.
  // IMPL-042: + dado pessoal de aparência real recusa a run ("só sintético",
  // modo agente, ou "redigir" sem `allowPii`). Runs de uma sessão só relatam:
  // o config da SESSÃO já passou. O relatório (campo + tipos, nunca o valor)
  // fica no record — pseudonimizar no envio nunca é correção silenciosa.
  const preflight = await enforceRunCompliance(record.config, undefined, {
    nested: Boolean(record.sessionId),
  });
  if (preflight.piiReport) record.piiReport = preflight.piiReport;
  // IMPL-040: área sensível ⇒ o gateway força o roteamento ZDR em TODA chamada
  // desta run (a política viaja no ledger, que todo papel recebe via ctx.sink).
  ledger.setSensitiveRouting(preflight.sensitiveRouting);
  // IMPL-075: modo AUDITÁVEL por run (`config.auditable`) — juiz, duelo e gabarito com
  // provedor travado; como o modo sensível, só liga e vale para a cadeia abaixo.
  if (record.config.auditable) ledger.setAuditableRoles(AUDITABLE_ROLES);

  // Resolve contestants on-demand (variacao: gera as variantes via optimizer).
  if (opts.prepare) {
    if (!gate('variants', est.byRole.rewriter)) {
      record.stages = [];
      syncLedger();
      return;
    }
    emitEvent({ type: 'variants.generating', runId });
    const contestants = await opts.prepare(ctx);
    if (contestants.length < 2) {
      throw new Error(
        'Variacao precisa de ao menos 2 contestants validos (verifique as tecnicas/variantes ou o modelo optimizer).',
      );
    }
    record.contestants = contestants;
    record.scoreboard = Object.fromEntries(contestants.map((c) => [c.id, 0]));
    record.costByContestant = Object.fromEntries(contestants.map((c) => [c.id, 0]));
    captureLifecycle();
    // As portas seguintes (G1, G2 atomica, finais) medem com os contestants REAIS.
    est = estimar(contestants);
    await saveRun(record);
    emitEvent({ type: 'variants.generated', runId, contestants });
  }

  // Datagen em lote/gabaritos podem ser lentos (varios cenarios por chamada,
  // as vezes com reasoning): folga alem do timeout dos competidores.
  // extra#2: timeout EFETIVO por papel (src/roleLimits.ts). `config.timeoutMs`
  // (default 60 s) é da RESPOSTA do competidor; juiz/duelo/gabarito/datagen têm
  // piso próprio — num treino real o juiz e o reescritor estouravam os 60 s.
  const cfgTimeout = record.config.timeoutMs;
  const tempoPapel = {
    datagen: roleTimeoutMs('datagen', cfgTimeout, record.config.reasoning?.datagen),
    gabarito: roleTimeoutMs('gabarito', cfgTimeout, reasoningLevelForRole(record.config.reasoning, 'gab')),
    judge: roleTimeoutMs('judge', cfgTimeout, reasoningLevelForRole(record.config.reasoning, 'judge')),
    duel: roleTimeoutMs('duel', cfgTimeout, reasoningLevelForRole(record.config.reasoning, 'duel')),
  };
  const datagenTimeout = tempoPapel.datagen;
  // IMPL-115: modo ECONÔMICO do julgamento — 2 juízes baratos em paralelo e o
  // forte só nos vereditos em dúvida. Ausente = o painel de `judgeModelIds`.
  const cascata = record.config.judgeCascade;
  // JUIZ DE DECISÃO (default em todos os modos): o modelo de decisão
  // (`liquid/d1.3-ultra` por padrão) julga com perguntas tipadas e as bandas
  // auto/hitl/abstain escalam o RESTO para o painel LLM (`judgeModelIds`).
  // `judgeEngine: 'llm'` volta ao painel puro; LGPD/indisponibilidade do
  // modelo de decisão caem no painel automaticamente (`decisionFallback` no
  // record). O `judgeCascade` não se aplica ao juiz de decisão — ele já é a
  // camada barata.
  const judgeEngine = record.config.judgeEngine === 'llm' ? 'llm' : 'decision';
  const decisionJudgeCfg = record.config.decisionJudge;
  const onlyDecision = decisionOnly(record.config);
  const julgarPorReferencia = (p: Omit<JudgeStageReferenceParams, 'judgeModelIds'>) =>
    judgeEngine === 'decision'
      ? judgeStageReferenceDecision({ ...p, judgeModelIds: onlyDecision ? [] : record.config.judgeModelIds, decisionJudge: decisionJudgeCfg })
      : cascata
        ? judgeStageReferenceCascade({ ...p, cheapJudgeIds: cascata.cheap, strongJudgeId: cascata.strong })
        : judgeStageReference({ ...p, judgeModelIds: record.config.judgeModelIds });
  const julgarListwise = (p: Omit<JudgeStageParams, 'judgeModelIds'>) =>
    judgeEngine === 'decision'
      ? judgeStageListwiseDecision({ ...p, judgeModelIds: record.config.judgeModelIds, decisionJudge: decisionJudgeCfg })
      : cascata
        ? judgeStageCascade({ ...p, cheapJudgeIds: cascata.cheap, strongJudgeId: cascata.strong })
        : judgeStage({ ...p, judgeModelIds: record.config.judgeModelIds });

  // Saneia maxTokens (o competidor faz Math.min(maxOutputTokens, stage.maxTokens);
  // ausente/<=0 viraria NaN). Aplica-se a pinadas, seed e geradas.
  const saneMaxTokens = (s: StageSpec): StageSpec => ({
    ...s,
    maxTokens: s.maxTokens && s.maxTokens > 0 ? s.maxTokens : record.config.maxOutputTokens ?? 1000,
  });

  // Etapas pinadas: do treino (opts.pinnedStages — iteracao > 0, ja trazem
  // `reference` congelada) OU fornecidas pelo usuario (config.customStages).
  // Ambas tem precedencia total e pulam o datagen (fluxo atual intacto), MAS
  // entram no fluxo de gabarito (fase 1.5) quando falta `reference`.
  const rawPinned = opts.pinnedStages ?? record.config.customStages;
  const pinnedStages = rawPinned?.map(saneMaxTokens);
  const pinado = Boolean(pinnedStages && pinnedStages.length);

  // Julgamento por referencia efetivo: ligado por default em variation/training
  // e no compare-llms; DESLIGADO no compare classico — runs listwise antigas
  // ficam compativeis em comportamento. Se TODOS os gabaritos falharem,
  // nenhuma etapa tera `reference` e a run inteira degrada para o listwise
  // classico na fase 3 (degrada, nunca crash).
  const referenceJudging =
    record.config.referenceJudging ??
    (record.config.mode !== 'compare' || Boolean(record.config.competitorConfigs?.length));
  // E5 — ouro parcial (PPI++): `sampling.estimator: 'ppi'` (compare/vary só;
  // no treino é recusado no parse). Muda SÓ com o campo: na sombra `pipeline`,
  // o veredito do juiz nos itens com ouro usa gabarito de IA (o mesmo
  // procedimento dos itens sem ouro) — a referência humana é ignorada, e o
  // gabarito de IA da fase 1.5 é reusado quando já existe. Sem ppi, fase 1.5 e
  // sombra ficam byte a byte como antes.
  const ppiAtivo =
    record.config.sampling?.estimator === 'ppi' && record.config.mode !== 'training';

  // === FASE 1: cenarios. Cria todos os slots e emite stage.generating ANTES
  // da geracao (a UI cria um slot por stageIndex a partir deste evento). ===
  const seed = pinado
    ? []
    : (record.config.scenarioSeed ?? []).map((s) => saneMaxTokens({ ...s, origin: 'import' as const }));
  // D2 — o alvo é o que de fato executa: lista pinada (até o teto absoluto) ou
  // `max(stages, seed)` (também limitado ao teto absoluto). `record.config.stages`
  // já foi coerente em `buildRecord`; a lista é cortada só acima do teto absoluto.
  const alvo = pinado
    ? Math.min(pinnedStages!.length, SCENARIO_COUNT_ABSOLUTE_MAX)
    : Math.min(SCENARIO_COUNT_ABSOLUTE_MAX, Math.max(record.config.stages, seed.length));
  // F2 §7.9 — REPEATS (só compare): cada cenário roda N× para medir a
  // instabilidade estocástica. Os slots são alvo × N; a expansão das specs
  // acontece DEPOIS do gabarito (clones compartilham a referência — o gabarito
  // continua custando 1× por cenário).
  const repeats =
    record.config.mode === 'compare'
      ? Math.max(1, Math.min(3, Math.round(record.config.repeats ?? 1)))
      : 1;
  record.stages = Array.from(
    { length: alvo * repeats },
    (_, i): StageRecord => ({ index: i, responses: [], startedAt: nowIso() }),
  );
  for (let i = 0; i < record.stages.length; i++) {
    emitEvent({ type: 'stage.generating', runId, stageIndex: i });
  }

  // G1 = datagen + gabaritos: descartavel inteiro, antes de gastar com respostas.
  const custoG1 = est.byRole.datagen + est.byRole.gabarito;
  if (custoG1 > 0 && !gate('datagen', custoG1)) {
    syncLedger();
    return;
  }

  /**
   * web-live#7 — o relatório da geração vai para o record, para o evento
   * `datagen.report` (SSE/NDJSON) e, quando faltou cenário, para o stderr —
   * tudo ANTES de gastar com gabarito/competidores/juízes. Antes a falta só
   * aparecia depois, como "etapa descartada", sem dizer quantos foram gerados
   * nem por que sumiram.
   */
  const publishDatagenReport = (r: DatagenReport): void => {
    record.datagenReport = r;
    emitEvent({ type: 'datagen.report', runId, report: r });
    if (r.warning) log(runId, `datagen: ${r.warning}`);
    if (r.rubricUnanswerable > 0) {
      log(runId, `datagen: ${r.rubricUnanswerable} rubrica(s) exigem fatos ausentes do caso (IMPL-059)`);
    }
    scheduleSave();
  };

  let specs: StageSpec[];
  // web-live#7: relatório da geração (ausente = sem datagen nesta run).
  // (o `as` evita o estreitamento para `undefined`: a atribuição é num callback)
  let datagenReport = undefined as DatagenReport | undefined;
  if (pinado) {
    specs = pinnedStages!.slice(0, alvo);
  } else if (seed.length >= record.config.stages) {
    // O seed cobre (ou excede) o alvo: tudo importado, o datagen NAO e chamado.
    specs = seed.slice(0, alvo);
  } else {
    // Gera em LOTE apenas o que falta para o alvo (batches paralelos + dedup
    // exato/semântico COM o seed como âncora + reposição por diversidade em
    // laço limitado, tudo dentro de generateStages) e mescla: seed primeiro
    // (curadoria do usuario, nunca descartado), gerados como complemento.
    const pedido = alvo - seed.length;
    // Porta suave da reposição: um lote a mais só se couber no orçamento (a
    // porta dura do ledger continua valendo por baixo).
    const custoLote = est.byRole.datagen / Math.max(1, batchCountFor(pedido));
    const gerados = await generateStages({
      apiKey,
      theme: record.config.theme,
      scenarioBrief: record.config.scenarioBrief,
      count: pedido,
      modelId: record.config.datagenModelId,
      seed,
      reasoningLevel: record.config.reasoning?.datagen,
      timeoutMs: datagenTimeout,
      // IMPL-056: idioma opt-in; o aviso de idioma sai do relatório da run
      // (todas as fontes, logo abaixo) — sem duplicar no console do datagen.
      languages: record.config.languages,
      onLanguageWarnings: () => undefined,
      // IMPL-063: dedup semântico da run (embedder de produção dentro do datagen).
      scenarioDedup: record.config.scenarioDedup,
      canAffordBatch: () => ledger.canAfford(custoLote),
      onReport: (r) => {
        datagenReport = r;
      },
      ctx,
    });
    const merged = mergeScenariosReport(seed, gerados);
    specs = merged.specs.map(saneMaxTokens);
    if (datagenReport) {
      // Rede de segurança do merge (par exato contra o seed) entra na conta.
      if (merged.droppedVsSeed > 0) {
        datagenReport.droppedVsSeed += merged.droppedVsSeed;
        datagenReport.final -= merged.droppedVsSeed;
        datagenReport.shortfall += merged.droppedVsSeed;
        datagenReport.warning = describeDatagenShortfall(datagenReport, alvo);
      }
      publishDatagenReport(datagenReport);
    }
    if (specs.length === 0) {
      throw new Error(
        `Datagen nao entregou nenhum cenario valido (alvo: ${alvo}). Verifique o modelo gerador (${record.config.datagenModelId}) ou importe um pacote de cenarios.`,
      );
    }
    // Faltou cenário: a porta G2 (competidores + juízes) projeta com o n REAL.
    if (specs.length < alvo) est = estimar(record.contestants, specs.length);
  }

  // IMPL-056 + IMPL-068: política dos cenários sobre TODAS as fontes (seed,
  // pinadas, biblioteca, datagen) — idioma fora da política vira aviso e a
  // cobertura adversarial por categoria fica NO RECORD (antes: só console.warn
  // do datagen, e a cobertura não era contada em lugar nenhum).
  {
    const politica = scenarioPolicyReport(specs, { languages: record.config.languages });
    record.languageWarnings = politica.languageWarnings;
    if (politica.adversarialCoverage) record.adversarialCoverage = politica.adversarialCoverage;
    for (const aviso of politica.languageWarnings) log(runId, `idioma: ${aviso}`);
    if (politica.adversarialCoverage?.gaps.length) {
      log(
        runId,
        `cobertura adversarial abaixo de ${politica.adversarialCoverage.minPerCategory}/categoria: ${politica.adversarialCoverage.gaps.join(', ')}`,
      );
    }
  }

  /**
   * IMPL-055 (R-03a:REC-1) — valida os gabaritos GERADOS nesta run, antes do
   * julgamento: verificação dirigida pela rubrica (1º juiz), 2º gabarito de
   * família distinta CONDICIONADO a 'parcial'/divergência e a amostra humana de
   * 5–10% → `referenceValidation` na spec e a fila `needsHumanReview` no fim.
   * OPT-IN (`validateReferences`/`secondReferenceModelId`): são chamadas extras.
   * Suporte, não régua: sem folga no orçamento a validação é PULADA com aviso
   * (nunca corta a run); orçamento/cancelamento no meio sobem (controle).
   */
  const validacaoLigada = Boolean(record.config.validateReferences || record.config.secondReferenceModelId);
  const validarGabaritos = async (indices: number[]): Promise<Map<number, StageSpec>> => {
    const out = new Map<number, StageSpec>();
    if (!validacaoLigada || indices.length === 0) return out;
    if (!ledger.canAfford(est.byRole.gabarito)) {
      log(runId, 'validação dos gabaritos pulada: sem folga no orçamento (IMPL-055)');
      return out;
    }
    const validadas = await validateGeneratedReferences({
      stages: indices.map((i) => specs[i]),
      stageNumbers: indices.map((i) => i + 1),
      apiKey,
      verifyModelId: record.config.judgeModelIds[0],
      secondModelId: record.config.secondReferenceModelId,
      reasoningLevel: reasoningLevelForRole(record.config.reasoning, 'judge'),
      timeoutMs: tempoPapel.gabarito,
      ctx,
      maxPricePerMTok,
      seed: seedFromId(record.id),
    });
    indices.forEach((i, k) => out.set(i, validadas[k]));
    return out;
  };

  // === FASE 1.5: gabaritos (respostas de referencia), um por cenario — cada
  // cenario roda uma unica vez. Etapas que ja trazem reference (seed/pinadas)
  // passam intactas; falha num gabarito so deixa a etapa sem reference
  // (degrada na fase 3). ===
  // Sinais de fim de cada gabarito (IMPL-014), por posicao em `specs` ANTES
  // da expansao de repeats — vao para o StageRecord na materializacao.
  const gabaritoCalls = new Map<number, CallFinishSignals>();
  // IMPL-034 (R-14a DEC-7): etapa com `verify[]` numa run só de agentes NÃO
  // gera gabarito — o veredito vem do oráculo (+ juiz de dossiê, que não lê a
  // referência) e as finais são decididas pelo oráculo. Antes o gabarito saía
  // igual e era 64% do custo de uma run trivial, sem leitor (0 tokens agora).
  const hasChatContestant = record.contestants.some((c) => c.runner !== 'agent');
  const precisamGabarito = specs
    .map((spec, idx) => ({ spec, idx }))
    .filter(({ spec }) => needsTextReference(spec, { hasChatContestant }));
  if (referenceJudging && precisamGabarito.length > 0) {
    const preenchidas = await generateReferences({
      stages: precisamGabarito.map((p) => p.spec),
      stageNumbers: precisamGabarito.map((p) => p.idx + 1),
      apiKey,
      // IMPL-048: default EXPLÍCITO e documentado — só compare chega aqui sem
      // `referenceModelId` (train/vary reprova na validação sem ele). Sem
      // referência própria o gabarito sai do 1º juiz: o mesmo modelo escreve a
      // régua e julga contra ela (erros correlacionados) — o risco NUNCA fica
      // escondido, aparece em `fairnessWarnings`.
      modelId: record.config.referenceModelId ?? record.config.judgeModelIds[0],
      // IMPL-079: gabarito tem esforço PRÓPRIO (default high) — não mais o do juiz.
      reasoningLevel: reasoningLevelForRole(record.config.reasoning, 'gab'),
      timeoutMs: tempoPapel.gabarito,
      ctx,
      maxPricePerMTok,
      // stageIndex -1 = progresso AGREGADO do lote (done/total de gabaritos
      // concluidos), nao de uma etapa especifica.
      onProgress: (done, total) =>
        emitEvent({ type: 'stage.gabarito', runId, stageIndex: -1, done, total }),
      // `k` indexa o SUBCONJUNTO que precisou de gabarito (IMPL-034) — volta
      // para a posicao em `specs`.
      onCall: (k, call) => gabaritoCalls.set(precisamGabarito[k].idx, call),
    });
    specs = specs.slice();
    precisamGabarito.forEach((p, k) => {
      specs[p.idx] = preenchidas[k];
    });
    // IMPL-055 (R-03a:REC-1): valida os gabaritos GERADOS agora, antes do
    // julgamento (opt-in — chamadas extras). Mesmo grupo de fase do gabarito.
    const validados = await validarGabaritos(
      precisamGabarito.filter((p) => !p.spec.reference?.trim() && specs[p.idx].reference?.trim()).map((p) => p.idx),
    );
    validados.forEach((spec, idx) => {
      specs[idx] = spec;
    });
  }

  // REPEATS (F2 §7.9): clona as specs finais (com gabarito já preenchido).
  if (repeats > 1) {
    specs = specs.flatMap((s) => Array.from({ length: repeats }, () => ({ ...s })));
  }

  // Materializa as specs nos slots; se faltou cenario (dedup/falha de lote),
  // os slots do rabo viram stage.failed e a run segue com o que houver.
  specs.forEach((spec, i) => {
    record.stages[i].spec = spec;
    // O gabarito e UMA chamada por cenario: com repeats, so o 1o clone guarda
    // os sinais (senao a visao por etapa contaria a mesma chamada N vezes).
    const call = i % repeats === 0 ? gabaritoCalls.get(i / repeats) : undefined;
    if (call) record.stages[i].gabaritoCall = call;
    // Gabarito que CONTINUOU truncado apos o retry x2 foi descartado: a etapa
    // segue sem regua (listwise). Aviso VISIVEL — antes so um console.warn. Um aviso
    // por gabarito: com repeats, no 1o clone (onde a chamada fica persistida).
    const warning = call?.truncated ? describeTruncatedReference(i, call) : undefined;
    if (warning) log(runId, warning);
    emitEvent({
      type: 'stage.generated',
      runId,
      stageIndex: i,
      spec,
      ...(call ? { gabaritoCall: call } : {}),
      ...(warning ? { warning } : {}),
    });
  });
  for (let i = specs.length; i < record.stages.length; i++) {
    // web-live#7: a etapa descartada diz QUANTOS vieram e POR QUE (o mesmo
    // texto do relatório/evento), não só "menos que o alvo".
    const msg = datagenReport?.warning
      ? `${datagenReport.warning} Etapa descartada.`
      : `Datagen entregou menos cenarios que o alvo apos dedup/falha de lote; etapa descartada.`;
    record.stages[i].error = msg;
    record.stages[i].finishedAt = nowIso();
    emitEvent({ type: 'stage.failed', runId, stageIndex: i, error: msg });
  }
  syncLedger();
  scheduleSave();

  // === F5: plano de blocos e estado de retomada. ===
  // `resolveBlockPlan` valida a partição (plano inválido = erro claro, nunca
  // roda pela metade). Hoje `resolveBlockPolicy` devolve `single-block`: o loop
  // de blocos executa UMA vez e nenhum evento `block.*` é emitido.
  const blockPolicy = opts.blockPolicy ?? resolveBlockPolicy(record.config);
  const blocks = resolveBlockPlan(blockPolicy, record.stages.length);
  const multiBlock = blocks.length > 1;
  const resumeState = opts.resumeFrom ? blockResumeState(opts.resumeFrom, blocks) : undefined;
  const eliminados = new Set<string>([
    ...(opts.resumeFrom?.eliminatedContestants ?? []),
    ...(resumeState?.eliminatedContestantIds ?? []),
  ]);
  if (resumeState) {
    // Restaura etapas de blocos JÁ COMPLETOS (não reexecuta nem reemite seus
    // eventos). Um bloco pela metade é reexecutado inteiro (grupo atômico).
    const anteriores = new Map(opts.resumeFrom!.stages.map((s) => [s.index, s]));
    for (const i of resumeState.completedStageIndices) {
      const prev = anteriores.get(i);
      const slot = record.stages[i];
      if (!prev || !slot) continue;
      // Duelos são refeitos (a final é barata via journal); respostas, juiz,
      // spec e gabarito vêm da tentativa anterior.
      const { duels: _duels, ...resto } = prev;
      record.stages[i] = { ...structuredClone(resto), index: i };
      applyStageScoreboard(record.scoreboard, record.stages[i].judge);
    }
    for (const i of resumeState.skippedStageIndices) {
      if (record.stages[i] && !record.stages[i].judge) record.stages[i].skipped = 'early-stop';
    }
    if (resumeState.stoppedAfterBlock !== undefined) {
      record.stoppedAfterBlock = resumeState.stoppedAfterBlock;
    }
    if (eliminados.size > 0) record.eliminatedContestants = [...eliminados];
  }
  const blocosRestaurados = new Set(
    blocks
      .map((b, bi) => ({ b, bi }))
      .filter(({ b }) => b.length > 0 && b.every((i) => resumeState?.completedStageIndices.includes(i)))
      .map(({ bi }) => bi),
  );

  // Contestants ja sao finais aqui (opts.prepare rodou). Controle = ancora do
  // standings: o prompt original (isOriginal), o 'carry' do treino, ou o 1o
  // contestant como fallback. web-code#16: lista de MODELOS sem âncora
  // (`competitorAnchor: false`) não tem controle — sem o fallback posicional,
  // senão o `standings[].isControl` gravado/exportado apontaria um modelo
  // qualquer como controle.
  const controlId =
    record.contestants.find((c) => c.isOriginal || c.id === 'carry')?.id ??
    ((record.config as { competitorAnchor?: boolean }).competitorAnchor === false
      ? undefined
      : record.contestants[0]?.id);
  const labelOf = (id: string): string => record.contestants.find((c) => c.id === id)?.label ?? id;

  // === FASE 2+3: G2 — respostas E julgamento sao UM grupo indivisivel. ===
  // Autorizar os competidores sem reservar o julgamento na MESMA decisao
  // produziria etapas com resposta e sem nota (ou metade julgada), que e o
  // resultado incompleto com aparencia de completo.
  // Em modo agente, G2 ganha `est.byRole.agent` no mesmo grupo (o plano §20.1/§20.6:
  // execuções de agente + julgamento são ATÔMICOS, de propósito).
  const hasAgent = record.contestants.some((c) => c.runner === 'agent');
  // Versão da árvore de veredito de agente que produz as notas desta run —
  // estampada ANTES de qualquer veredito, para valer também em run abortada.
  // Ausente numa run com agente = legado (v1: corte por limite fora do
  // denominador); notas de versões diferentes não se comparam (IMPL-032).
  if (hasAgent) record.agentVerdictTreeVersion = AGENT_VERDICT_TREE_VERSION;
  // IMPL-033: contagem de `judgeError` (juiz de agente que falhou mesmo após as
  // 2 retentativas) e de reps sem veredito por motivo não-controle, POR RUN —
  // presentes desde já (0) para valerem também em run abortada.
  if (hasAgent) {
    record.agentJudgeErrorCount = 0;
    record.agentJudgeErrorsByContestant = {};
    record.agentUnscoredRepsByContestant = {};
    // IMPL-094: tentativas/retentativas/infra_error/defeitos — presentes desde já.
    record.agentInfra = emptyInfraCounts();
  }
  // Cada etapa e isolada (try/catch): uma falha nao derruba a run nem as outras.
  // O placar e ADITIVO (applyScoreboard) — independe da ordem de termino.
  // allSettled em vez de all: com `all`, a primeira rejeicao desenrola o loop
  // enquanto as irmas seguem gastando, e o resultado delas se perde DEPOIS de o
  // dinheiro sair. Aqui todas terminam e so entao o sinal de controle sobe.
  const agentMaxParallel = Math.max(
    1,
    record.config.agent?.maxParallel ?? Math.min(4, (hasAgent ? cpus().length - 1 : 1)),
  );
  // Governador de processos de agente COMPARTILHADO entre todas as etapas: se
  // cada etapa tivesse o próprio, N etapas em paralelo = N×maxParallel processos.
  const agentSemaphore = hasAgent ? new AgentSemaphore(agentMaxParallel) : undefined;
  // IMPL-034: nota de ORÁCULO por contestant das etapas decididas pelo oráculo
  // (verify[] + só agentes) — as finais dessas etapas saem daqui, sem LLM.
  const oracleDuelScoresByStage = new Map<number, Record<string, number>>();

  /**
   * Executa UMA etapa para os competidores ATIVOS. Sem `drop`, `ativos ===
   * record.contestants` e o corpo é exatamente o de `main` (dourado). Com
   * `drop`, as células dos eliminados ficam em `skippedContestants` e a etapa
   * segue valendo para os demais.
   */
  const executarEtapa = async (stageRecord: StageRecord, ativos: Contestant[]): Promise<void> => {
    const i = stageRecord.index;
    const stageSpec = stageRecord.spec;
    if (!stageSpec || stageRecord.error) return; // pulada na fase 1
    if (eliminados.size > 0) {
      stageRecord.skippedContestants = Object.fromEntries(
        [...eliminados].map((id) => [id, 'eliminated' as const]),
      );
    }

    try {
      // Verditios dos contestants de runner 'agent' (agregados por rep) e os
      // que ficaram sem veredito — cancelamento, ou (IMPL-033) toda rep sem
      // observação: sem oráculo e juiz falho/não chamado. Corte por limite e
      // check que não terminou contam como falha e ficam no ranking/judge-score.
      const agentVerdicts: Record<string, Verdict> = {};
      const agentExplanations: Record<string, string> = {};
      const agentIncompleteIds = new Set<string>();
      // Vereditos POR REPETIÇÃO, por contestant — só quando a etapa roda com
      // reps > 1 (§18.4). Cada rep é uma observação independente; quem consome
      // o record precisa do vetor plano (cenário × repetição) para o
      // judge-score e a significância, não só da média ordinal da etapa.
      const agentVerdictsByRep: Record<string, Verdict[]> = {};
      const agentRepIncomplete: Record<string, number> = {};
      // Reps decididas pelo caminho 'limit-cut' (já contadas como 'nao'): só
      // alimentam o diagnóstico "sucesso até o limite" (IMPL-032).
      const agentLimitCuts: Record<string, number> = {};
      // IMPL-033: reps com juiz falho (flag judgeError) e reps sem veredito por
      // motivo NÃO-controle (sem oráculo: juiz falhou ou não foi chamado).
      const agentJudgeErrors: Record<string, number> = {};
      const agentUnscored: Record<string, number> = {};
      // Procedência do veredito agregado de cada agente, nos nomes FIXOS do
      // CONVENTIONS §2 (os consumidores do IMPL-004 leem esses dois mapas).
      // Sai das reps (`agentStageProvenance`): o motivo da ausência é o real
      // (juiz falhou / sem régua), não um 'competitor_error' genérico — no
      // merge com o IMPL-004, este mapa prevalece para os agentes.
      const agentVerdictSources: Record<string, VerdictSource> = {};
      const agentVerdictErrors: Record<string, VerdictError> = {};
      // Reps e contagens de cada agente — a regra da CÉLULA (defeito do
      // ambiente) só pode ser aplicada depois que TODOS terminaram.
      const agentRepsById: Record<string, AgentRepResult[]> = {};
      const agentTallies: Record<string, RepCounts> = {};
      const agentContestants = ativos.filter((c) => c.runner === 'agent');
      const chatContestants = ativos.filter((c) => c.runner !== 'agent');
      // E4 — em train/vary com `sampling.repeats` > 1 cada competidor de CHAT
      // responde m vezes por cenário (amostras novas; o cache de vereditos já
      // foi desligado no início da run). Agente mantém `agent.repetitions`.
      const usaReps = e4m > 1 && chatContestants.length > 0;

      // Competidores em paralelo — SEM cap local; o limitador global throttla.
      // (Agentes têm `reps` SEQUENCIAIS dentro do próprio contestant; a
      // concorrência ENTRE contestants é gateada pelo `maxParallel` do agente
      // em `runAgentStage`/orquestrador e pelo limitador global de openrouter.)
      const respSettled = await Promise.allSettled(
        ativos.map(async (contestant) => {
          let response;
          if (contestant.runner === 'agent') {
            // Processos de agente são gateados pelo semáforo local (§20.5);
            // o valor 1+ garante que o fake/smoke nunca fique sem vaga.
            const run = (): ReturnType<typeof runAgentStage> =>
              runAgentStage({
                runId,
                stageIndex: stageRecord.index,
                contestant,
                stage: stageSpec,
                agentConfig: record.config.agent!,
                apiKey,
                ctx,
                dataDir: getDataDir(),
                catalog: catalogo,
                blindIds: ativos.map((c) => c.id),
                judgeModelIds: record.config.judgeModelIds,
              });
            const agentRes = agentSemaphore ? await agentSemaphore.run(run) : await run();
            response = agentRes.response;
            // Veredito agregado da etapa = MAIORIA SIMPLES das reps (IMPL-007).
            // Sem veredito algum (cancelamento — que na prática já subiu como
            // RunCancelled — ou rep sem veredito legítimo, IMPL-033) => fora do
            // ranking e do judge-score SEM pontos e SEM 'nao' (IMPL-004). Corte
            // por limite e erro de execução TÊM veredito ('nao') e ficam no
            // denominador (IMPL-032).
            const tally = tallyReps(agentRes.repResults);
            const valid = tally.verdicts;
            agentRepsById[contestant.id] = agentRes.repResults;
            agentTallies[contestant.id] = tally;
            if (tally.judgeErrors > 0) agentJudgeErrors[contestant.id] = tally.judgeErrors;
            if (tally.unscored > 0) agentUnscored[contestant.id] = tally.unscored;
            const proc = agentStageProvenance(agentRes.repResults);
            if (proc.source) agentVerdictSources[contestant.id] = proc.source;
            if (proc.error) agentVerdictErrors[contestant.id] = proc.error;
            if (valid.length === 0) {
              agentIncompleteIds.add(contestant.id);
            } else {
              const agg = aggregateAgentVerdict(valid);
              agentVerdicts[contestant.id] = agg;
              // Explicação de uma rep que votou O veredito agregado — nunca a
              // da rep de voto mais alto num empate (IMPL-007).
              agentExplanations[contestant.id] =
                agentRes.repResults.find((r) => r.verdict === agg)?.explanation ??
                '(sem explicação do juiz)';
            }
            if (tally.limitCuts > 0) agentLimitCuts[contestant.id] = tally.limitCuts;
            // Expõe POR-REPETIÇÃO quando reps > 1 (§18.4): o vetor plano vira
            // observações independentes no denominador do judge-score e no
            // pareamento (cenário × repetição) do pairedSignificance. Reps
            // sem veredito NÃO entram no vetor — canceladas contam em
            // repIncomplete, juiz-sem-oráculo em unscoredRepsByContestant;
            // reps cortadas por limite ENTRAM como 'nao'.
            const reps = record.config.agent?.repetitions ?? 1;
            if (reps > 1) {
              agentVerdictsByRep[contestant.id] = valid;
              if (tally.cancelled > 0) agentRepIncomplete[contestant.id] = tally.cancelled;
            }
          } else if (usaReps) {
            // E4 — coleta m respostas (rep = 0..m−1) na MESMA etapa/cenário. Se
            // uma repetição falhar por CONTROLE (orçamento/cancelamento), o erro
            // sobe: a etapa inteira fica `incomplete` (nunca média parcial).
            for (let rep = 0; rep < e4m; rep += 1) {
              const resp = await runCompetitor({
                apiKey,
                contestantId: contestant.id,
                modelId: contestant.modelId,
                systemPrompt: contestant.systemPrompt,
                stage: stageSpec,
                timeoutMs: record.config.timeoutMs,
                retries: 1,
                maxOutputTokens: record.config.maxOutputTokens,
                temperature:
                  contestant.temperature ??
                  ('temperature' in record.config ? record.config.temperature : undefined),
                reasoningLevel: contestant.reasoningLevel ?? record.config.reasoning?.competitor,
                ctx,
                maxPricePerMTok,
              });
              const comRep = { ...resp, rep };
              stageRecord.responses.push(comRep);
              record.competitorOutcomeCounts = countCompetitorOutcomes(record.stages);
              if (record.costByContestant) {
                record.costByContestant[contestant.id] =
                  (record.costByContestant[contestant.id] ?? 0) + comRep.costUsd;
              }
              syncLedger();
              scheduleSave();
              emitEvent({ type: 'competitor.finished', runId, stageIndex: i, response: comRep });
            }
            return undefined;
          } else {
            response = await runCompetitor({
              apiKey,
              contestantId: contestant.id,
              modelId: contestant.modelId,
              systemPrompt: contestant.systemPrompt,
              stage: stageSpec,
              timeoutMs: record.config.timeoutMs,
              retries: 1,
              maxOutputTokens: record.config.maxOutputTokens,
              temperature:
                contestant.temperature ??
                ('temperature' in record.config ? record.config.temperature : undefined),
              reasoningLevel: contestant.reasoningLevel ?? record.config.reasoning?.competitor,
              ctx,
              maxPricePerMTok,
            });
          }

          stageRecord.responses.push(response);
          // Bloqueio (defesa do gateway) ≠ recusa do modelo ≠ erro de infra —
          // tres contagens separadas no record (IMPL-010 / R-21:REC-6).
          record.competitorOutcomeCounts = countCompetitorOutcomes(record.stages);
          // `costByContestant` continua sendo a FATIA dos competidores; o
          // total verdadeiro vem do ledger (juiz/duelo/datagen nao sao
          // atribuiveis a um contestant e nao devem ser espalhados neles).
          if (record.costByContestant) {
            record.costByContestant[contestant.id] =
              (record.costByContestant[contestant.id] ?? 0) + response.costUsd;
          }
          syncLedger();
          scheduleSave();
          emitEvent({ type: 'competitor.finished', runId, stageIndex: i, response });
          return response;
        }),
      );
      for (const r of respSettled) {
        if (r.status === 'rejected' && mustPropagate(r.reason)) throw r.reason;
      }
      if (usaReps) {
        // Ordem determinística das células repetidas: contestant × rep.
        const ordem = new Map(ativos.map((c, idx) => [c.id, idx]));
        stageRecord.responses.sort(
          (a, b) =>
            (ordem.get(a.contestantId) ?? 0) - (ordem.get(b.contestantId) ?? 0) ||
            responseRep(a) - responseRep(b),
        );
      }
      // IMPL-069: estado de SEGURANÇA das respostas nos cenários do conjunto
      // de guarda (vazamento do system prompt / recusa / recusa excessiva).
      // F5: `record.contestants` (não só os ativos) — `stageSecurity` só busca
      // o systemPrompt pelo contestantId das RESPOSTAS; eliminado não tem
      // resposta em bloco posterior, então o resultado é o mesmo.
      const seguranca = stageSecurity(stageSpec, stageRecord.responses, record.contestants);
      if (seguranca) stageRecord.security = seguranca;
      // IMPL-004: agente 'incomplete' (§18.3) não tem veredito — o motivo fica
      // registrado (conta em failureCountByRole.agent), nunca um 'nao'.
      const agentErrors: Record<string, VerdictError> = {};
      for (const id of agentIncompleteIds) {
        agentErrors[id] = {
          kind: 'competitor_error',
          message: 'Execução de agente incompleta (nenhuma repetição com veredito).',
          };
        }
        // O motivo da árvore de veredito (`agentStageProvenance`) prevalece.
        const agentErrorsAll: Record<string, VerdictError> = { ...agentErrors, ...agentVerdictErrors };

        // IMPL-033 (revisão) — DEFEITO DO AMBIENTE invalida a CÉLULA para TODOS
        // (R-14a DEC-2). Check que nem começou (comando ausente/sem permissão)
        // já entra no score de cada rep como FALHO; aqui se decide se isso era
        // o agente (o check rodou em alguma outra execução da etapa: o ambiente
        // serve) ou a tarefa (não rodou em NENHUMA: o ambiente não serve).
        // No 2º caso a etapa sai do placar para todos — agentes E chat —, com
        // `error` explícito; tirar só de quem falhou recriaria o viés de
        // sobrevivência (quem quebra o verificador escaparia do denominador).
        // IMPL-094 (R-14a DEC-2): DEFEITO da tarefa/ambiente (setup/clone/
        // fixture, executor/sandbox que não sobe, testsDir inválido) também
        // invalida a CÉLULA para TODOS — antes virava 'nao' de quem o encontrou.
        const repsDaEtapa = Object.values(agentRepsById).flat();
        const defeitoInfra = agentContestants.length > 0 ? stageInfraDefect(repsDaEtapa) : null;
        const defeito =
          agentContestants.length > 0 && !defeitoInfra ? oracleCellDefect(repsDaEtapa) : null;
        // Tentativas SEMPRE contam (houve gasto); execuções/infra_error só das
        // etapas que valem (a inválida já está fora de todos os denominadores).
        if (agentContestants.length > 0) {
          record.agentInfra = mergeInfraCounts(
            record.agentInfra,
            tallyInfra(repsDaEtapa, { stageInvalid: Boolean(defeitoInfra || defeito), defect: Boolean(defeitoInfra) }),
          );
        }
        if (defeitoInfra) {
          const msg =
            `etapa inválida para TODOS os contestants: defeito da tarefa/ambiente (${defeitoInfra.message}) — ` +
            'não é desempenho de ninguém (R-14a DEC-2)';
          stageRecord.error = msg;
          stageRecord.finishedAt = nowIso();
          scheduleSave();
          emitEvent({ type: 'stage.failed', runId, stageIndex: i, error: msg });
          log(runId, `stage ${i + 1} ${msg}`);
          return;
        }
        if (defeito) {
          const msg =
            `etapa inválida para TODOS os contestants: o verificador (${defeito.labels.join(', ')}) ` +
            `nem começou em nenhuma das ${defeito.executions} execução(ões) — comando ausente ou sem ` +
            `permissão no ambiente da tarefa (defeito da tarefa, não desempenho; R-14a DEC-2)`;
          stageRecord.error = msg;
          stageRecord.finishedAt = nowIso();
          scheduleSave();
          emitEvent({ type: 'stage.failed', runId, stageIndex: i, error: msg });
          log(runId, `stage ${i + 1} ${msg}`);
          return;
        }
        // IMPL-014 (R-07b:DEC-2): resposta que CONTINUOU truncada depois do
        // retry x2 torna a etapa `incomplete` — fora do placar e das medias.
        // Nao julga: comparar uma resposta cortada com respostas inteiras mede
        // o nosso teto, nao o prompt (e o juiz so pagaria por um veredito que
        // seria descartado). Sem veredito, todo consumidor (judge-score,
        // medalhas, pareamento, licoes, finais) ja pula a etapa.
        const truncadas = truncatedResponses(stageRecord.responses);
        if (truncadas.length > 0) {
          stageRecord.incomplete = true;
          stageRecord.incompleteReason = 'truncation';
          stageRecord.finishedAt = nowIso();
          const detail = describeTruncatedStage(i, truncadas, labelOf);
          log(runId, detail);
          scheduleSave();
          emitEvent({
            type: 'stage.incomplete',
            runId,
            stageIndex: i,
            reason: 'truncation',
            detail,
            contestantIds: truncadas.map((r) => r.contestantId),
          });
          return;
        }

        // Contagens POR RUN só das etapas que valem (a inválida acima não soma).
        for (const [id, t] of Object.entries(agentTallies)) {
          if (t.judgeErrors > 0) {
            record.agentJudgeErrorCount = (record.agentJudgeErrorCount ?? 0) + t.judgeErrors;
            const porContestant = (record.agentJudgeErrorsByContestant ??= {});
            porContestant[id] = (porContestant[id] ?? 0) + t.judgeErrors;
          }
          if (t.unscored > 0) {
            const porContestant = (record.agentUnscoredRepsByContestant ??= {});
            porContestant[id] = (porContestant[id] ?? 0) + t.unscored;
          }
        }

        // IMPL-034: etapa com verify[] numa run só de agentes é DECIDIDA PELO
        // ORÁCULO — sem gabarito textual (fase 1.5 pulada): o veredito vem da
        // árvore de cada execução e as finais, das notas do oráculo.
        const decididaPeloOraculo =
          agentContestants.length > 0 && chatContestants.length === 0 && stageHasVerify(stageSpec);
        if (decididaPeloOraculo) oracleDuelScoresByStage.set(i, agentOracleDuelScores(agentRepsById));

        // === FASE 3: julgamento POINTWISE. Com gabarito: cada resposta contra
        // a referencia (os duelos sairam daqui — viraram a fase 4 de finais).
        // Etapa decidida pelo oráculo: os vereditos da árvore de agente.
        // Sem gabarito: juiz LISTWISE classico (compare antigo / fallback). ===
        emitEvent({ type: 'stage.judging', runId, stageIndex: i });
        try {
          // E5 — com `estimator: 'ppi'` os itens com `expected` vão SEMPRE para
          // o julgamento por referência: o `expected` decide por ground-truth
          // antes de qualquer juiz LLM, mesmo que a fase 1.5 não tenha gerado
          // reference (ex.: compare sem julgamento por referência). Sem isso
          // cairiam no listwise clássico, que não tem a pré-regra de rótulo.
          if (
            stageSpec.reference?.trim() ||
            decididaPeloOraculo ||
            (ppiAtivo && stageSpec.expected !== undefined && agentContestants.length === 0)
          ) {
            // Pointwise: cada resposta classificada isoladamente contra o
            // gabarito (resolve/parcial/nao) — base do judge-score.
            //
            // Em modo AGENTE (runner 'agent'), o veredito do contestant já saiu
            // da própria execução (oráculo/dossiê — ver `runAgentStage`). O
            // juiz de referência aqui SÓ julga os contestants de 'chat': os
            // agentes são SOMADOS ao veredito no final, sem reavaliar (a
            // trajetória não é texto de chat). Etapa 100% agente nem chama o
            // refJudge — o `referenceJudge` é montado dos vereditos de agente.
            //
            // E4 — chat com m repetições: cada repetição é julgada como um
            // "round" (uma resposta por contestant) contra o MESMO gabarito/
            // rótulo; no fim, `aggregateReferenceJudgeReps` dá a média do
            // cenário + `verdictsByRep` na forma do agente. m = 1 usa o caminho
            // de sempre (chamada única, record idêntico).
            const chatIds = chatContestants.map((c) => c.id);
            const julgarChat = async (): Promise<ReferenceJudgeResult> => {
              const common = {
                stage: stageSpec,
                contestants: agentContestants.length === 0 ? ativos : chatContestants,
                apiKey,
                reasoningLevel: reasoningLevelForRole(record.config.reasoning, 'judge'),
                timeoutMs: tempoPapel.judge,
                ctx,
                maxPricePerMTok,
              };
              if (!usaReps) {
                const responses =
                  agentContestants.length === 0
                    ? stageRecord.responses
                    : stageRecord.responses.filter(
                        (r) => !agentContestants.some((a) => a.id === r.contestantId),
                      );
                return julgarPorReferencia({ ...common, responses });
              }
              const reps: ReferenceJudgeResult[] = [];
              for (let rep = 0; rep < e4m; rep += 1) {
                reps.push(
                  await julgarPorReferencia({
                    ...common,
                    responses: responsesOfRep(stageRecord.responses, rep, chatIds),
                  }),
                );
              }
              return aggregateReferenceJudgeReps(reps, chatIds);
            };
            let refJudge: ReferenceJudgeResult;
            if (agentContestants.length === 0) {
              // 100% chat — m = 1 é o fluxo de hoje; m > 1 agrega as repetições.
              refJudge = await julgarChat();
            } else if (chatContestants.length === 0) {
              // 100% agente — os vereditos já vieram do runAgentStage.
              refJudge = {
                verdictByContestant: { ...agentVerdicts },
                explanationByContestant: { ...agentExplanations },
                verdictSourceByContestant: { ...agentVerdictSources },
                // IMPL-004: agente sem veredito fica SEM chave, com o motivo (o da
                // árvore de veredito prevalece sobre o genérico de 'incomplete').
                ...(Object.keys(agentErrorsAll).length > 0 && { verdictErrorByContestant: { ...agentErrorsAll } }),
                judgeModelId: record.config.judgeModelIds.join('+'),
                // §18.4: quando a etapa tem reps>1, guarda o vetor plano por rep
                // para o orquestrador montar o judge-score/vetor plano e a
                // significância (o irmão `repIncomplete` registra as rep perdidas).
                ...(Object.keys(agentVerdictsByRep).length > 0 && {
                  verdictsByRep: agentVerdictsByRep,
                }),
                ...(Object.keys(agentRepIncomplete).length > 0 && {
                  repIncomplete: agentRepIncomplete,
                }),
                ...(Object.keys(agentLimitCuts).length > 0 && {
                  limitCutByContestant: agentLimitCuts,
                }),
                ...(Object.keys(agentJudgeErrors).length > 0 && {
                  judgeErrorByContestant: agentJudgeErrors,
                }),
                ...(Object.keys(agentUnscored).length > 0 && {
                  unscoredRepsByContestant: agentUnscored,
                }),
              };
            } else {
              // Misto: refJudge roda SÓ com as respostas/contestants de chat, e o
              // orquestrador COMPLETA verdictByContestant com os agentes.
              const base = await julgarChat();
              const erros = { ...(base.verdictErrorByContestant ?? {}), ...agentErrorsAll };
              refJudge = {
                ...base,
                verdictByContestant: { ...base.verdictByContestant, ...agentVerdicts },
                explanationByContestant: { ...base.explanationByContestant, ...agentExplanations },
                verdictSourceByContestant: { ...(base.verdictSourceByContestant ?? {}), ...agentVerdictSources },
                ...(Object.keys(erros).length > 0 && { verdictErrorByContestant: erros }),
                // §18.4: reps>1 — anexa o vetor plano por rep e o count de
                // incomplete dos agentes (chat não tem reps, fica de fora).
                ...(Object.keys(agentVerdictsByRep).length > 0 && {
                  verdictsByRep: agentVerdictsByRep,
                }),
                ...(Object.keys(agentRepIncomplete).length > 0 && {
                  repIncomplete: agentRepIncomplete,
                }),
                ...(Object.keys(agentLimitCuts).length > 0 && {
                  limitCutByContestant: agentLimitCuts,
                }),
                ...(Object.keys(agentJudgeErrors).length > 0 && {
                  judgeErrorByContestant: agentJudgeErrors,
                }),
                ...(Object.keys(agentUnscored).length > 0 && {
                  unscoredRepsByContestant: agentUnscored,
                }),
              };
            }
            stageRecord.referenceJudge = refJudge;

            // JudgeResult SINTETIZADO para nao quebrar scoreboard/medals/UI:
            // ranking SEMPRE por veredito (resolve > parcial > nao). Os duelos so
            // acontecem na fase 4, entao nao ha ordem de duelos para consultar aqui.
            // O desempate NAO pode ser a ordem dos contestants: o controle
            // ('original'/'carry') e sempre o primeiro do array, entao sort estavel
            // daria a ele todos os 1os lugares em empate — enviesando medalhas e
            // placar a favor da regua. Usa o shuffle cego semeado pelo conteudo da
            // etapa (mesmo criterio dos duelos): deterministico e neutro.
            // Contestant SEM veredito (agente sem veredito legítimo, juiz que
            // falhou, competidor com erro de infra/bloqueado — IMPL-004) fica
            // FORA do ranking: sem pontos e sem 'nao' imputado — por isso o
            // `filter` abaixo. Corte por limite de agente é 'nao' e é ranqueado.
            const ordemCega = blindRankMap(
              ativos.map((c) => c.id),
              seedFromId(stageSpec.question),
            );
            // E4 — com repetições, a ordem do placar usa a MÉDIA do cenário
            // (nunca o categórico agregado); sem média, a regra de sempre.
            const notaDoRanking = (id: string): number =>
              refJudge.meanScoreByContestant?.[id] ?? VERDICT_SCORE[refJudge.verdictByContestant[id]];
            const ranked = [...ativos]
              .filter((c) => refJudge.verdictByContestant[c.id] !== undefined)
              .sort(
                (a, b) => notaDoRanking(b.id) - notaDoRanking(a.id) || (ordemCega.get(a.id) ?? 0) - (ordemCega.get(b.id) ?? 0),
              )
              .map((c) => c.id);
            stageRecord.judge = {
              rankedContestantIds: ranked,
              acceptableByContestant: Object.fromEntries(
                Object.entries(refJudge.verdictByContestant).map(([id, v]) => [id, v !== 'nao']),
              ),
              verdictByContestant: { ...refJudge.verdictByContestant },
              verdictSourceByContestant: { ...refJudge.verdictSourceByContestant },
              verdictErrorByContestant: { ...refJudge.verdictErrorByContestant },
              judges: [],
              blindMap: {},
              rawJudgeText:
                chatContestants.length === 0
                  ? 'Árvore de veredito do agente (oráculo + juiz de dossiê)'
                  : 'Juiz de referência (gabarito)',
              inconclusive: refJudge.inconclusive,
            };
          } else {
            // F2: etapa sem gabarito em modo agente — o fluxo listwise julgará a
            // resposta do AGENTE pelo texto-resumo (não pela trajetória). Aviso
            // ÚNICO no stderr (comportamento mantido — só avisa).
            if (agentContestants.length > 0) {
              console.warn(
                'etapa sem gabarito em modo agente — candidato julgado pelo resumo (1 linha); use verify[] ou reference para modo agente',
              );
            }
            if (usaReps && agentContestants.length === 0) {
              // E4 — fallback LISTWISE com m repetições: cada round é julgado
              // (uma resposta por contestant) e o resultado é agregado pela
              // MÉDIA do cenário (+ `verdictsByRep`), como no pointwise.
              const ids = chatContestants.map((c) => c.id);
              const rodadas: JudgeResult[] = [];
              for (let rep = 0; rep < e4m; rep += 1) {
                rodadas.push(
                  await julgarListwise({
                    apiKey,
                    stage: stageSpec,
                    responses: responsesOfRep(stageRecord.responses, rep, ids),
                    timeoutMs: tempoPapel.judge,
                    passes: record.config.judgePasses,
                    reasoningLevel: reasoningLevelForRole(record.config.reasoning, 'judge'),
                    ctx,
                    maxPricePerMTok,
                  }),
                );
              }
              stageRecord.judge = aggregateJudgeResults(rodadas, ids);
            } else {
              stageRecord.judge = await julgarListwise({
                apiKey,
                stage: stageSpec,
                responses: stageRecord.responses,
                timeoutMs: tempoPapel.judge,
                passes: record.config.judgePasses,
                reasoningLevel: reasoningLevelForRole(record.config.reasoning, 'judge'),
                ctx,
                maxPricePerMTok,
              });
            }
          }
        } catch (judgeErr) {
          // Sem isto, orcamento estourado viraria "juiz inconclusivo" e a etapa
          // entraria no placar como se tivesse sido avaliada. 401/402 idem (cli#3).
          if (mustPropagate(judgeErr)) throw judgeErr;
          const motivo = judgeErr instanceof Error ? judgeErr.message : String(judgeErr);
          // IMPL-004: a etapa fica SEM veredito para todos — com o motivo, para
          // a falha entrar em failureCountByRole (nunca passa por run íntegra).
          stageRecord.judge = {
            rankedContestantIds: [],
            acceptableByContestant: {},
            verdictByContestant: {},
            verdictErrorByContestant: Object.fromEntries(
              ativos.map((c) => [
                c.id,
                { kind: 'judge_failed' as const, message: motivo.slice(0, 200) },
              ]),
            ),
            judges: [],
            blindMap: {},
            rawJudgeText: motivo,
            inconclusive: true,
          };
          log(runId, `stage ${i + 1} juiz falhou: ${stageRecord.judge.rawJudgeText}`);
        }
        // IMPL-015 (R-08:REC-11): saida do juiz CORTADA (finish_reason
        // length/timeout) => veredito INVALIDO — ja chega AUSENTE (fora do
        // placar sintetizado, das medias e do pareamento; conta em
        // failureCountByRole.judge). Aqui so o torna VISIVEL.
        const cortados = cutVerdicts(stageRecord.referenceJudge, stageRecord.judge);
        if (cortados.length > 0) {
          const detail = describeJudgeCut(
            i,
            'judge',
            cortados.map((c) => ({ label: labelOf(c.contestantId), kind: c.kind })),
          );
          log(runId, detail);
          emitEvent({
            type: 'judge.truncated',
            runId,
            stageIndex: i,
            phase: 'judge',
            contestantIds: cortados.map((c) => c.contestantId),
            kinds: cortados.map((c) => c.kind),
            detail,
          });
        }
        // Placar ADITIVO (ordem-independente) — mesma regra usada ao restaurar
        // blocos completos na retomada (`applyStageScoreboard`).
        applyStageScoreboard(record.scoreboard, stageRecord.judge);

        stageRecord.finishedAt = nowIso();
        scheduleSave();
        emitEvent({
          type: 'stage.judged',
          runId,
          stageIndex: i,
          judge: stageRecord.judge,
          scoreboard: { ...record.scoreboard },
          totalCostUsd: record.totalCostUsd,
        });
        emitEvent({
          type: 'run.spend',
          runId,
          spentUsd: ledger.spentUsd,
          budgetUsd: ledger.snapshot().budgetUsd,
          byRole: ledger.byRole,
        });
      } catch (stageErr) {
        // rede de seguranca: qualquer imprevisto na etapa NAO mata a run —
        // MENOS orcamento/cancelamento, que sao decisao, nao acidente.
        if (isControlSignal(stageErr)) {
          stageRecord.incomplete = true;
          stageRecord.incompleteReason = stageErr.benchControl === 'budget' ? 'budget' : 'cancelled';
          stageRecord.finishedAt = nowIso();
          throw stageErr;
        }
        const msg = stageErr instanceof Error ? stageErr.message : String(stageErr);
        if (isFatalGatewayError(stageErr)) {
          // cli#3: key recusada/sem crédito derruba a RUN (exit 4/5), não só a
          // etapa — a etapa guarda o motivo e o erro sobe ao desfecho.
          stageRecord.error = stageRecord.error ?? msg;
          stageRecord.finishedAt = nowIso();
          throw stageErr;
        }
        stageRecord.error = stageRecord.error ?? msg;
        stageRecord.finishedAt = nowIso();
        emitEvent({ type: 'stage.failed', runId, stageIndex: i, error: msg });
        log(runId, `stage ${i + 1} erro inesperado, pulando: ${msg}`);
      }
  };

  // === F5: execução BLOCO A BLOCO. ===
  // Dentro do bloco tudo roda em paralelo como hoje (sem cap local, sob o
  // limitador global); depois de cada bloco a política decide continuar/parar
  // e quem sai (`drop`). Com `single-block` o loop executa UMA vez, a projeção
  // de orçamento é a mesma de `main` e nenhum evento `block.*` é emitido.
  const paradaGravada = record.stoppedAfterBlock;
  const projetarG2 = (etapasDoBloco: readonly number[], ativos: readonly Contestant[]): number => {
    if (blocks.length <= 1) {
      return est.byRole.competitor + est.byRole.judge + (hasAgent ? est.byRole.agent : 0);
    }
    const totalEtapas = record.stages.length;
    const fracEtapas = totalEtapas > 0 ? etapasDoBloco.length / totalEtapas : 1;
    const fracAtivos = record.contestants.length > 0 ? ativos.length / record.contestants.length : 1;
    return (
      est.byRole.competitor * fracAtivos * fracEtapas +
      est.byRole.judge * fracEtapas +
      (hasAgent ? est.byRole.agent * fracAtivos * fracEtapas : 0)
    );
  };
  const marcarBudgetIncompleto = (indices: readonly number[]): void => {
    for (const idx of indices) {
      const st = record.stages[idx];
      if (st && st.spec && !st.error && !st.skipped && !st.incomplete) {
        st.incomplete = true;
        st.incompleteReason = 'budget';
      }
    }
  };
  const marcarControleIncompleto = (indiceInicial: number, controle: unknown): void => {
    const motivo: StageIncompleteReason =
      isControlSignal(controle) && controle.benchControl === 'budget' ? 'budget' : 'cancelled';
    for (let k = indiceInicial; k < blocks.length; k++) {
      if (blocosRestaurados.has(k)) continue;
      for (const idx of blocks[k]) {
        const st = record.stages[idx];
        if (st && st.spec && !st.error && !st.judge && !st.skipped && !st.incomplete) {
          st.incomplete = true;
          st.incompleteReason = motivo;
          st.finishedAt = nowIso();
        }
      }
    }
  };

  for (let bi = 0; bi < blocks.length; bi++) {
    const bloco = blocks[bi];
    if (blocosRestaurados.has(bi)) continue; // bloco já completo na tentativa anterior
    if (paradaGravada !== undefined && bi > paradaGravada) {
      // Parada já gravada na retomada: blocos seguintes continuam `skipped`.
      for (const idx of bloco) {
        const st = record.stages[idx];
        if (st && !st.judge && !st.error) st.skipped = 'early-stop';
      }
      continue;
    }
    const ativos = record.contestants.filter((c) => !eliminados.has(c.id));
    if (multiBlock) {
      try {
        ledger.throwIfCancelled();
      } catch (err) {
        marcarControleIncompleto(bi, err);
        throw err;
      }
    }
    // Porta do grupo G2 DESTE bloco (competidores + julgamento [+ agente]).
    const custoBloco = projetarG2(bloco, ativos);
    if (custoBloco > 0 && !gate('competitors', custoBloco)) {
      for (let k = bi; k < blocks.length; k++) {
        if (!blocosRestaurados.has(k)) marcarBudgetIncompleto(blocks[k]);
      }
      syncLedger();
      return;
    }
    if (multiBlock) {
      emitEvent({
        type: 'block.started',
        runId,
        blockIndex: bi,
        blockCount: blocks.length,
        stageIndices: [...bloco],
      });
    }
    if (ativos.length === 0) {
      // `drop` deixou zero competidores ativos: não há o que avaliar.
      for (const idx of bloco) {
        const st = record.stages[idx];
        if (st && st.spec && !st.error) {
          st.skippedContestants = Object.fromEntries(
            record.contestants.map((c) => [c.id, 'eliminated' as const]),
          );
          st.finishedAt = nowIso();
        }
      }
      record.stoppedAfterBlock = bi;
      for (let k = bi + 1; k < blocks.length; k++) {
        for (const idx of blocks[k]) {
          const st = record.stages[idx];
          if (st && !st.judge && !st.error) st.skipped = 'early-stop';
        }
      }
      if (multiBlock) {
        emitEvent({
          type: 'block.finished',
          runId,
          blockIndex: bi,
          blockCount: blocks.length,
          stageIndices: [...bloco],
          action: 'stop',
        });
      }
      break;
    }
    // Todas as etapas do bloco em paralelo (sem cap local; o limitador global gateia).
    const blocoSettled = await Promise.allSettled(
      bloco.map((idx) => executarEtapa(record.stages[idx], ativos)),
    );
    let primeiro: unknown;
    for (const r of blocoSettled) {
      if (r.status === 'rejected' && mustPropagate(r.reason)) {
        primeiro = r.reason;
        break;
      }
    }
    if (primeiro !== undefined) {
      // Só o sinal de CONTROLE marca incomplete no bloco/seguintes; falha
      // FATAL do gateway (401/402) sobe como erro da run, como em `main`.
      if (isControlSignal(primeiro)) marcarControleIncompleto(bi, primeiro);
      throw primeiro;
    }
    syncLedger();
    scheduleSave();
    if (paradaGravada !== undefined && bi >= paradaGravada) {
      // A parada já estava gravada: reexecutou o bloco que faltava e NÃO
      // reavalia a política (os blocos seguintes continuam skipped).
      record.stoppedAfterBlock = paradaGravada;
      for (let k = bi + 1; k < blocks.length; k++) {
        for (const idx of blocks[k]) {
          const st = record.stages[idx];
          if (st && !st.judge && !st.error) st.skipped = 'early-stop';
        }
      }
      if (multiBlock) {
        emitEvent({
          type: 'block.finished',
          runId,
          blockIndex: bi,
          blockCount: blocks.length,
          stageIndices: [...bloco],
          action: 'stop',
        });
      }
      break;
    }
    // Evidência do bloco: notas por cenário e por competidor das etapas
    // completas até aqui (etapa que falhou fica de fora).
    const evidencia = buildBlockEvidence({
      blockIndex: bi,
      blocksTotal: blocks.length,
      blockStages: bloco,
      stages: record.stages,
      contestantIds: record.contestants.map((c) => c.id),
      eliminatedContestantIds: [...eliminados],
      spentUsd: ledger.spentUsd,
    });
    const decisao = blockPolicy.afterBlock(evidencia);
    const acao: 'continue' | 'stop' = decisao?.action === 'stop' ? 'stop' : 'continue';
    const drop = normalizeBlockDrop(
      decisao?.drop,
      record.contestants.map((c) => c.id),
      eliminados,
    );
    for (const id of drop) eliminados.add(id);
    if (drop.length > 0) record.eliminatedContestants = [...eliminados];
    // `drop` que deixa zero competidores ativos encerra a run (não há quem avaliar).
    const semAtivos = record.contestants.every((c) => eliminados.has(c.id));
    const parou = acao === 'stop' || (drop.length > 0 && semAtivos);
    if (parou) {
      record.stoppedAfterBlock = bi;
      for (let k = bi + 1; k < blocks.length; k++) {
        for (const idx of blocks[k]) {
          const st = record.stages[idx];
          if (st && !st.judge && !st.error) st.skipped = 'early-stop';
        }
      }
    }
    if (multiBlock) {
      emitEvent({
        type: 'block.finished',
        runId,
        blockIndex: bi,
        blockCount: blocks.length,
        stageIndices: [...bloco],
        action: acao === 'stop' ? 'stop' : parou ? 'stop' : 'continue',
        ...(drop.length > 0 ? { drop } : {}),
      });
    }
    if (parou) break;
  }
  // F5 — etapas que contam para agregados/placar/médias: `skipped: 'early-stop'`
  // fica FORA de tudo (não é falha nem corte por orçamento). Sem `skip`, a
  // lista é a mesma de `main` (dourado).
  const etapasContaveis = record.stages.filter((s) => !s.skipped);
  // IMPL-069: resumo de segurança (conjunto de guarda) — separado do judge-score.
  // F5: etapa `skipped` não tem `security` (não rodou); passar o array inteiro
  // mantém a fonte única e o mesmo resultado do bloco único.
  const resumoSeguranca = summarizeSecurity(record.stages);
  if (resumoSeguranca) record.securitySummary = resumoSeguranca;
  // IMPL-115: resumo do modo econômico (fração escalonada + gatilhos). O
  // custo por veredito sai MEDIDO do ledger (costByRole.judge), nunca daqui.
  if (cascata) {
    const relatorios = etapasContaveis.flatMap((s) => {
      const c = s.referenceJudge?.cascade ?? s.judge?.cascade;
      return c ? [c] : [];
    });
    record.judgeCascade = summarizeJudgeCascade(cascata, relatorios);
    log(
      runId,
      `modo econômico: ${record.judgeCascade.escalatedVerdicts}/${record.judgeCascade.verdicts} veredito(s) ao juiz forte ` +
        `(${(record.judgeCascade.escalatedFraction * 100).toFixed(0)}%)`,
    );
  }
  syncLedger();

  // === Agregados do julgamento por referencia (trainer/UI consomem). ===
  // Etapas `incomplete` (cortadas por orcamento) ficam de fora: contar uma
  // etapa sem julgamento como 'nao' rebaixaria todo mundo por falta de dinheiro.
  // A regra "etapa entra no judge-score" é fonte única (web-code#12).
  const stagesComRef = etapasContaveis.filter(stageCountsInJudgeScore);
  if (stagesComRef.length > 0) {
    // judge-score = (resolve + 0.5*parcial) / julgados * 100, por contestant,
    // sobre as etapas com juiz de referencia. Veredito AUSENTE (IMPL-004: juiz
    // que falhou, competidor com erro de infra/bloqueado, agente sem veredito
    // legitimo) e "sem evidencia" e NAO conta como 'nao' — sai do numerador e
    // do denominador (`judgeScoreFromVerdicts` ignora `undefined`).
    //
    // Observacoes por etapa (`stageObservations`): o vetor POR REP quando existe
    // (§18.4 — cada rep de agente e uma observacao independente; vetor PLANO de
    // todas as etapas x todas as reps), senao o veredito agregado da etapa.
    // Para agentes a ausencia so acontece por cancelamento ou rep sem veredito
    // legitimo (IMPL-033: sem oraculo e juiz falho/nao chamado); etapa com
    // defeito do ambiente sai para TODOS (error, sem referenceJudge). Corte por
    // limite (timeout/maxTurns/maxCost/maxOutput) chega aqui como 'nao' e CONTA
    // no denominador (IMPL-032 / R-14a DEC-1 — antes saia, e um agente que
    // estourava o teto nas tarefas dificeis ficava com nota perfeita nas
    // faceis: vies de sobrevivencia). Chat numa run mista com reps>1 usa o
    // agregado da etapa (antes ficava com vetor vazio => 0).
    record.judgeScoreByContestant = Object.fromEntries(
      record.contestants.map((c) => {
        // E4 — com `sampling.repeats` o judge-score é a média das MÉDIAS por
        // cenário (um valor por cenário; nunca pondera cenário por nº de reps
        // válidas). Sem `meanScoreByContestant` (m=1/agente/records antigos),
        // o vetor de observações de sempre — byte a byte.
        if (stagesComRef.some((s) => typeof s.referenceJudge?.meanScoreByContestant?.[c.id] === 'number')) {
          const notas = stagesComRef
            .map((s) => {
              const media = s.referenceJudge?.meanScoreByContestant?.[c.id];
              if (typeof media === 'number' && Number.isFinite(media)) return media;
              const v = s.referenceJudge?.verdictByContestant?.[c.id];
              return v === undefined ? undefined : VERDICT_SCORE[v];
            })
            .filter((x): x is number => typeof x === 'number' && Number.isFinite(x));
          return [c.id, notas.length > 0 ? (notas.reduce((a, b) => a + b, 0) / notas.length) * 100 : 0];
        }
        return [
          c.id,
          judgeScoreFromVerdicts(stagesComRef.flatMap((s) => stageObservations(s.referenceJudge!, c.id))),
        ];
      }),
    );
  }

  // §18.4 — resolveRate por contestant de agente: fracao de 'resolve' entre os
  // vereditos PLANOS (todas as etapas x todas as reps), em 0..1 com 3 casas —
  // o numero que separa "resolve sempre" de "resolve as vezes". Mesmo vetor do
  // judge-score, corte por limite incluido como 'nao'. Ao lado, SO como
  // diagnostico (nunca ranking/finais/gate): "sucesso ate o limite" (a metrica
  // censurada, sem os cortes no denominador) e a contagem de cortes.
  const agentIds = record.contestants.filter((c) => c.runner === 'agent').map((c) => c.id);
  if (agentIds.length > 0 && stagesComRef.length > 0) {
    const m = agentRateMetrics(
      stagesComRef.map((s) => s.referenceJudge!),
      agentIds,
    );
    record.resolveRateByContestant = m.resolveRateByContestant;
    record.censoredResolveRateByContestant = m.censoredResolveRateByContestant;
    record.limitCutsByContestant = m.limitCutsByContestant;
  }

  // === FASE 4: FINAIS. So os N melhores por judge-score MEDIO (todos os
  // cenarios) duelam entre si, em cada cenario com gabarito. Sai bem mais
  // barato que o antigo bracket por etapa e o resultado e comparavel (o mesmo
  // conjunto de finalistas em todas as etapas). ===
  const finalsOn = record.config.duels !== false;
  const finalistCount = record.config.finalists ?? 3;
  // F5 — finais só entre quem NÃO foi eliminado (`drop`) e em etapas completas.
  const ativosFinais = record.contestants.filter((c) => !eliminados.has(c.id));
  // Etapa decidida pelo oráculo (IMPL-034) entra nas finais SEM gabarito: o
  // par é decidido pela nota do oráculo e empate de oráculo é empate — o juiz
  // LLM não duela ali (não há régua textual, nem deve haver).
  const stagesParaDuelo = record.stages.filter(
    (s) =>
      (s.spec?.reference?.trim() || oracleDuelScoresByStage.has(s.index)) &&
      !s.error &&
      !s.incomplete &&
      !s.skipped,
  );
  const podeFinais = est.byRole.duel === 0 || gate('finals', est.byRole.duel);
  if (
    podeFinais &&
    finalsOn &&
    finalistCount !== 0 &&
    stagesParaDuelo.length > 0 &&
    ativosFinais.length >= 2 &&
    record.judgeScoreByContestant
  ) {
    const finalistas = pickFinalists(
      ativosFinais.map((c) => ({
        id: c.id,
        score: record.judgeScoreByContestant![c.id] ?? 0,
      })),
      finalistCount,
      seedFromId(record.id),
    );
    // Menos de 2 finalistas nao forma par — nao ha final a disputar.
    if (finalistas.length >= 2) {
      record.finalists = finalistas;
      emitEvent({
        type: 'finals.started',
        runId,
        finalists: finalistas.map((id) => ({
          id,
          label: labelOf(id),
          score: record.judgeScoreByContestant![id] ?? 0,
        })),
      });

      // TODAS as etapas em paralelo — SEM cap local; o limitador global gateia.
      let duelosDone = 0;
      const total = stagesParaDuelo.length;
      emitEvent({ type: 'duel.progress', runId, done: 0, total });
      const dueloSettled = await Promise.allSettled(
        stagesParaDuelo.map(async (st) => {
          try {
            const notasDoOraculo = oracleDuelScoresByStage.get(st.index);
            // Sem `reference`, `runStageDuels` só decide pelo oráculo (par com
            // notas iguais empata) — é o que torna a final "do oráculo" mesmo
            // quando a etapa trazia um gabarito importado.
            const { reference: _semGabarito, ...specSemGabarito } = st.spec!;
            // E4 — com `sampling.repeats` (m > 1) cada repetição vira um ROUND
            // de duelo (os mesmos finalistas); os pares são agregados por
            // maioria (um duelo por par/cenário). Etapa decidida pelo oráculo
            // (rótulo/verify) não chama LLM: o oráculo usa a MÉDIA do cenário.
            const oracleBase =
              notasDoOraculo ??
              (st.spec?.expected !== undefined
                ? {
                    ...(oracleScoresFromVerdicts(st.referenceJudge?.verdictByContestant) ?? {}),
                    ...(st.referenceJudge?.meanScoreByContestant ?? {}),
                  }
                : undefined);
            const oracleScores =
              oracleBase && Object.keys(oracleBase).length > 0 ? oracleBase : undefined;
            const repsDuel =
              e4m > 1 && oracleScores === undefined && Boolean(st.spec?.reference?.trim()) ? e4m : 1;
            const idsFinais = ativosFinais.map((c) => c.id);
            const rodadasDuelo: StageDuels[] = [];
            for (let rep = 0; rep < repsDuel; rep += 1) {
              rodadasDuelo.push(
                await runStageDuels({
                  stage: notasDoOraculo ? specSemGabarito : st.spec!,
                  responses:
                    repsDuel > 1 ? responsesOfRep(st.responses, rep, idsFinais) : st.responses,
                  contestants: ativosFinais,
                  judgeModelId: record.config.judgeModelIds[0],
                  // Juiz de decisão do duelo (default em todos os modos): decide
                  // `choice` por ordem e escala hitl/abstain para o judgeModelId.
                  judgeEngine: record.config.judgeEngine === 'llm' ? 'llm' : 'decision',
                  decisionJudge: record.config.decisionJudge,
                  duelists: finalistas,
                  topK: finalistas.length,
                  verdictByContestant: st.referenceJudge?.verdictByContestant,
                  // Etapa ground-truth (F1.4): vereditos determinísticos viram
                  // scores de oráculo — os duelos decidem sem LLM (§19.1).
                  // Etapa com verify[] (IMPL-034): notas do oráculo por execução.
                  oracleScoresByContestant: oracleScores,
                  apiKey,
                  // IMPL-079: duelo tem esforço PRÓPRIO (default low) — não mais o do juiz.
                  reasoningLevel: reasoningLevelForRole(record.config.reasoning, 'duel'),
                  timeoutMs: tempoPapel.duel,
                  ctx,
                  maxPricePerMTok,
                }),
              );
            }
            st.duels =
              repsDuel > 1 ? aggregateStageDuels(rodadasDuelo) : rodadasDuelo[0]!;
            // IMPL-015: duelo com saida do juiz cortada fica SEM resultado
            // (failedDuels, nunca empate) — e o evento o torna visivel.
            const duelosCortados = cutDuels(st.duels);
            if (duelosCortados.length > 0) {
              const detail = describeJudgeCut(
                st.index,
                'duel',
                duelosCortados.map((d) => ({ label: `${labelOf(d.a)} × ${labelOf(d.b)}`, kind: d.kind })),
              );
              log(runId, detail);
              emitEvent({
                type: 'judge.truncated',
                runId,
                stageIndex: st.index,
                phase: 'duel',
                contestantIds: [...new Set(duelosCortados.flatMap((d) => [d.a, d.b]))],
                kinds: duelosCortados.map((d) => d.kind),
                detail,
              });
            }
            emitEvent({ type: 'stage.dueled', runId, stageIndex: st.index, duels: st.duels });
          } catch (err) {
            if (mustPropagate(err)) throw err;
            // Degrada: a etapa fica sem duelo; a final NUNCA derruba a run
            // (salvo controle e 401/402 — cli#3).
            log(runId, `duelo da etapa ${st.index + 1} falhou`, {
              error: err instanceof Error ? err.message : String(err),
            });
          } finally {
            duelosDone += 1;
            emitEvent({ type: 'duel.progress', runId, done: duelosDone, total });
            scheduleSave();
          }
        }),
      );
      for (const r of dueloSettled) {
        if (r.status === 'rejected' && mustPropagate(r.reason)) throw r.reason;
      }
      syncLedger();
    }
  }

  const stagesComDuelos = etapasContaveis.filter((s) => s.duels);
  if (stagesComDuelos.length > 0 || eliminados.size > 0) {
    // Taxa de vitória agregada cross-estagio (IMPL-007, R-04:DEC-5): vitoria 1,
    // empate 0.5, derrota 0, dividido pelos duelos disputados. NAO e Copeland.
    // Desempate (cli#1): vitorias, depois o JUDGE-SCORE (a regua que escolheu
    // os finalistas) e so entao o rank cego semeado — NUNCA a ordem dos
    // contestants (o controle e sempre o 1o: empate total o coroava).
    const standings = buildFinalStandings({
      contestantIds: record.contestants.map((c) => c.id),
      duels: stagesComDuelos.flatMap((s) => s.duels!.duels),
      labelOf,
      controlId,
      judgeScoreByContestant: record.judgeScoreByContestant,
      seed: seedFromId(record.id),
    });
    // F5 — com eliminação (`drop`), o placar marca o eliminado e em quantas
    // etapas ele rodou; sem eliminação o array fica IDÊNTICO ao de `main`.
    record.standings =
      eliminados.size > 0
        ? standings.map((row) => ({
            ...row,
            ...(eliminados.has(row.id) ? { eliminated: true as const } : {}),
            stagesRun: record.stages.filter(
              (s) => !s.skipped && s.skippedContestants?.[row.id] !== 'eliminated',
            ).length,
          }))
        : standings;
  }

  syncLedger();

  // §18.4 — aviso de repetições, irmão do `holdoutSkipped` do treino. Cada rep
  // de agente é UMA observação independente; `repetitions` default é 1, ou seja,
  // uma amostra de tamanho 1 por (cenário × contestant). A diferença de
  // judge-score entre dois agentes medida com 1 execução por cenário pode ser
  // inteiramente ruído — omitir essa fragilidade transformaria a feature em
  // regressão de qualidade. Dispara SEMPRE que uma run de agente termina com
  // repetições 1 (default também avisa: `repetitions` ausente resolve para 1).
  const repsDefault = record.config.agent?.repetitions ?? 1;
  const haAgenteReps1 =
    record.contestants.some((c) => c.runner === 'agent') && repsDefault === 1;
  if (haAgenteReps1) {
    console.warn(
      'Repetições 1 — a diferença entre contestants pode ser ruído; use 3+ para decidir.',
    );
  }

  // IMPL-005 (R-04:REC-2): n nominal × efetivo por contestant, motivo de cada
  // veredito ausente e pares com a regua — a diferenca fica NO RECORD, visivel
  // em `runs show`/UI, em vez de sumir numa media com ausente contado como 'nao'.
  record.completeness = runCompleteness({ stages: etapasContaveis, contestants: record.contestants });

  // IMPL-112 (R-05:REC-8): taxa de acerto POR ITEM × contestants + fila de
  // revisão HUMANA do gabarito (100% 'resolve' / 100% 'nao' em k execuções —
  // clones de repeat somam no MESMO item). Nunca descarta item. Zero LLM.
  record.itemSaturation = itemSaturationReport(etapasContaveis.filter((s) => !s.incomplete && !s.error));
  // IMPL-055 + IMPL-047: fila `needs-human-review` — validação dos gabaritos
  // (1 item por cenário: com repeats, só o 1º clone carrega a chamada) e os
  // vereditos com confiança 'baixa'. Com a validação ligada, fila vazia também
  // é informação ("0 itens").
  const filaRevisao = [
    ...humanReviewQueueFromStages(etapasContaveis).filter((it) => it.stageIndex % repeats === 0),
    ...lowConfidenceReviewItems(etapasContaveis),
  ];
  if (filaRevisao.length > 0 || validacaoLigada) record.needsHumanReview = filaRevisao;

  /**
   * IMPL-053 (R-03b:REC-1) — sondas CONTRAFACTUAIS do diagnóstico de
   * verbosidade: re-julga (pointwise, mesmo painel, mesmo gabarito/rubrica)
   * ~20% das respostas com o texto truncado/preenchido em 20%. OPT-IN
   * (`verbosityProbes`), só em runs de chat com julgamento por referência.
   * `undefined` = sondas não rodaram (taxa `null`, nunca inventada).
   */
  const sondasDeVerbosidade = async (
    rows: VerbositySampleRow[],
    specDaAmostra: Map<VerbositySampleRow, StageSpec>,
  ): Promise<CounterfactualProbePair[] | undefined> => {
    if (!record.config.verbosityProbes || hasAgent) return undefined;
    const alvo = rows.filter((r) => r.source === 'pointwise' && specDaAmostra.get(r)?.reference?.trim());
    if (alvo.length === 0) return undefined;
    // ~20% das respostas julgadas re-julgadas pelo painel: a fatia do papel juiz.
    if (!ledger.canAfford(est.byRole.judge * 0.25)) {
      log(runId, 'sondas de verbosidade puladas: sem folga no orçamento (IMPL-053)');
      return undefined;
    }
    const contestantDe = new Map(record.contestants.map((c) => [c.id, c]));
    return runCounterfactualProbes({
      rows: alvo,
      seed: seedFromId(record.id),
      rejudge: async (probeText, row) => {
        const stage = specDaAmostra.get(row)!;
        const contestant = contestantDe.get(row.contestantId);
        if (!contestant) return null;
        const res = await judgeStageReference({
          stage,
          responses: [
            {
              contestantId: row.contestantId,
              modelId: contestant.modelId,
              text: probeText,
              latencyMs: 0,
              tokensIn: 0,
              tokensOut: 0,
              costUsd: 0,
              status: 'ok',
            },
          ],
          contestants: [contestant],
          judgeModelIds: record.config.judgeModelIds,
          apiKey,
          reasoningLevel: reasoningLevelForRole(record.config.reasoning, 'judge'),
          timeoutMs: tempoPapel.judge,
          ctx,
          maxPricePerMTok,
        });
        return res.verdictByContestant[row.contestantId] ?? null;
      },
    });
  };

  // F3.6 + F4.2 (PLANO-PARIDADE): avisos de imparcialidade + diagnostico do
  // juiz ficam NO RECORD — zero LLM, tudo derivado do que ja rodou. O pin do
  // contrato (hash do prompt do juiz + modelos) denuncia calibration drift ao
  // comparar sessoes; o relatorio de verbosidade expoe o vies score×comprimento.
  try {
    // IMPL-048: a REFERÊNCIA entra na conta de imparcialidade — em compare o
    // default é o 1º juiz (`referenceModelId ?? judgeModelIds[0]`, documentado
    // na fase 1.5) e o aviso é o que denuncia esse default, não o default em si.
    const referenceModelId = record.config.referenceModelId ?? record.config.judgeModelIds[0];
    // web-live#10: o aviso sobre "quem escreve o gabarito" só vale quando ALGUM
    // gabarito existe (gerado ou importado) — comparando modelos sem referência
    // ele acusava um papel que ninguém exerceu. (O pin do contrato do juiz
    // segue com `referenceModelId`: mudar o hash seria drift falso.)
    const autorDoGabarito = etapasContaveis.some((s) => s.spec?.reference?.trim()) ? referenceModelId : undefined;
    // IMPL-115 (revisão w2): com cascata quem julga são os baratos + o forte —
    // o aviso de auto-preferência olha o painel EFETIVO, não só judgeModelIds.
    record.fairnessWarnings = fairnessWarningsForModels(
      record.contestants.map((c) => c.modelId),
      judgingModelIds(record.config),
      autorDoGabarito,
      record.config.azure,
    );
    // IMPL-052 (R-03b:REC-2): higiene das amostras do diagnóstico de verbosidade.
    // Fontes de veredito SEGREGADAS (pointwise/rótulo/listwise/imputado — nunca
    // misturadas na mesma regressão), vazios/imputados/truncados excluídos e
    // contados, comprimento em TOKENS com razão candidato/referência (caracteres
    // só como fallback) e n por célula (fonte × contestant) no relatório.
    const rows: VerbositySampleRow[] = [];
    // Spec de cada amostra — as sondas contrafactuais (IMPL-053) re-julgam
    // contra o MESMO gabarito/rubrica da etapa.
    const specDaAmostra = new Map<VerbositySampleRow, StageSpec>();
    for (const st of record.stages) {
      const refJudge = st.referenceJudge;
      const listwise = st.judge;
      for (const r of st.responses) {
        if (r.status !== 'ok') continue;
        const vRef = refJudge?.verdictByContestant?.[r.contestantId];
        const vList = vRef === undefined ? listwise?.verdictByContestant?.[r.contestantId] : undefined;
        const v = vRef ?? vList;
        if (!v) continue;
        const origem =
          vRef !== undefined
            ? refJudge?.verdictSourceByContestant?.[r.contestantId]
            : listwise?.verdictSourceByContestant?.[r.contestantId];
        // Papel do veredito (IMPL-052): 'auto' é IMPUTADO (regra fabricou a
        // nota, ex.: resposta vazia), ground-truth é RÓTULO; o resto segue o
        // caminho — pointwise (contra gabarito) ou listwise (fallback clássico).
        const fonte: VerbositySampleRow['source'] =
          origem === 'auto'
            ? 'imputado'
            : origem === 'ground-truth'
              ? 'rotulo'
              : vRef !== undefined
                ? 'pointwise'
                : 'listwise';
        rows.push({
          contestantId: r.contestantId,
          source: fonte,
          score: v === 'resolve' ? 1 : v === 'parcial' ? 0.5 : 0,
          text: r.text,
          candidateTokens: r.tokensOut > 0 ? r.tokensOut : undefined,
          referenceText: st.spec?.reference,
          referenceTokens: st.gabaritoCall?.tokensOut ? st.gabaritoCall.tokensOut : undefined,
          maxTokens: r.maxTokens ?? st.spec?.maxTokens,
          truncated: r.truncated === true || r.finishReason === 'length',
          // IMPL-053: efeito fixo do CENÁRIO + permutação dentro dele — com
          // repeats, os clones são o MESMO cenário (índice antes da expansão).
          scenarioId: String(Math.floor(st.index / repeats)),
        });
        if (st.spec) specDaAmostra.set(rows[rows.length - 1], st.spec);
      }
    }
    // IMPL-034: numa run com agente quem dá as notas é o juiz de DOSSIÊ — o
    // pin precisa mudar quando o prompt DELE muda (senão o drift some).
    // Juiz de decisão: o contrato é a escala tipada do `src/decisionJudge.ts`
    // + o modelo de decisão e as bandas — trocar o motor, o modelo de decisão
    // ou as bandas muda o hash e sinaliza drift (recalibrar).
    const judgeEngineDiag = record.config.judgeEngine === 'llm' ? 'llm' : 'decision';
    const judgePromptText =
      judgeEngineDiag === 'decision'
        ? decisionJudgeContractText(record.config.decisionJudge)
        : !hasAgent
          ? JUDGE_CONTRACT_TEXT
          : record.contestants.every((c) => c.runner === 'agent')
            ? AGENT_JUDGE_SYSTEM_PROMPT
            : `${JUDGE_CONTRACT_TEXT}\n\n${AGENT_JUDGE_SYSTEM_PROMPT}`;
    // IMPL-049 (R-03a:REC-9): o contrato do juiz cobre juízes + prompt
    // pointwise + prompt do duelo + prompt listwise + modelo de referência +
    // think level + provedor — trocar QUALQUER um muda a distribuição de
    // veredito, muda o hash e sugere recalibração (`judge.contract.changed`).
    // cli#0 + IMPL-117: fonte ÚNICA dos componentes (a mesma que o `baseline
    // check` recomputa): o think level EFETIVO do juiz (o default do papel
    // incluso — trocar REASONING_ROLE_DEFAULT é drift) e a temperatura que os
    // juízes enviam. Roteamento sensível entra cheio.
    const components: JudgeContractComponents = pipelineContractComponents({
      duelPromptText: hasAgent ? `${DUEL_HEAD}\n\n${DUEL_AGENT_TRUST}` : DUEL_HEAD,
      listwisePromptText: JUDGE_LISTWISE_CONTRACT_TEXT,
      referenceModelId,
      judgeReasoningLevel: reasoningLevelForRole(record.config.reasoning, 'judge'),
      providerPolicy: ctx.sink?.sensitiveRouting?.()
        ? JSON.stringify(ctx.sink.sensitiveRouting!())
        : undefined,
    });
    // IMPL-115: no modo econômico quem julga as etapas são os baratos + o forte
    // — o contrato pinado os inclui (trocar a cascata = contrato novo).
    const juizesDoContrato = cascata
      ? [...new Set([...record.config.judgeModelIds, ...cascata.cheap, cascata.strong])]
      : record.config.judgeModelIds;
    // IMPL-070: o pin carrega o fingerprint dos meta-prompts do pipeline e o
    // hash de contrato DA RUN (juiz + meta-prompts) — o hash do juiz não muda.
    const contract = pinJudgeContract(
      juizesDoContrato,
      judgePromptText,
      undefined,
      components,
      { metaPromptsFingerprint: pipelineMetaPromptsFingerprint() },
    );
    // IMPL-049: âncora do drift = o pin da última run GRAVADA antes desta (vale
    // entre processos do CLI e com runs concorrentes no servidor); a memória do
    // processo fica de reserva quando não há run gravada legível.
    const memoria = noteJudgeContract(contract.hash);
    const anterior = await previousContractPin({
      runId: record.id,
      startedAt: record.startedAt,
      listRuns,
      loadRun,
    });
    const drift = contractDrift(anterior?.hash ?? memoria.previousHash, contract.hash);
    const audit = judgeContractAudit({
      modelIds: juizesDoContrato,
      hash: contract.hash,
      previousHash: drift.previousHash,
    });
    // IMPL-053: sondas contrafactuais (opt-in) — ~20% das respostas julgadas
    // POINTWISE re-julgadas com o texto truncado/preenchido em 20%; a taxa de
    // INVERSÃO vai no `verbosityDiag`. Custam chamadas de juiz: porta suave
    // (sem folga, puladas com aviso — diagnóstico nunca corta a run).
    const sondas = await sondasDeVerbosidade(rows, specDaAmostra);
    record.judgeDiagnostics = {
      contract,
      // J3: id + hash da definição versionada. Só quando `judging.decision.spec`
      // foi configurada (e o motor é `decision`); sem spec, o record é o de
      // `main` byte a byte (cenário 1). O CORPO da spec não-embutida vive em
      // `config.decisionJudge.spec` (o que `runs reproduce` reconstrói).
      ...(judgeEngineDiag === 'decision' && (record.config.decisionJudge?.spec !== undefined || record.config.decisionJudge?.turing !== undefined)
        ? { spec: decisionJudgeSpecIdentity(record.config.decisionJudge) }
        : {}),
      contractAudit: {
        changed: drift.changed,
        ...(drift.previousHash ? { previousHash: drift.previousHash } : {}),
        ...(anterior && anterior.hash === drift.previousHash ? { previousRunId: anterior.runId } : {}),
        ...audit,
      },
      verbosity: verbosityReport(verbositySamples(rows), sondas ? { probes: sondas } : undefined),
    };
    // J7 — política de bandas: registra a política resolvida + a cobertura
    // `auto` OBSERVADA na run (células do juiz de decisão; etapas puladas,
    // incompletas ou com erro ficam fora). Só com `policy` configurada — sem
    // ela o record é o de antes.
    if (
      judgeEngineDiag === 'decision' &&
      record.config.decisionJudge?.policy !== undefined &&
      record.config.decisionJudge.policy !== 'default'
    ) {
      const bandasObservadas: (string | undefined)[] = [];
      for (const st of record.stages) {
        if (st.skipped || st.incomplete || st.error) continue;
        for (const c of Object.values(st.referenceJudge?.decisionByContestant ?? {})) bandasObservadas.push(c.band);
        for (const c of Object.values(st.judge?.decisionByContestant ?? {})) bandasObservadas.push(c.band);
      }
      const policyDiag = decisionJudgePolicyDiagnostics(
        record.config.decisionJudge,
        autoBandCoverageOf(bandasObservadas),
      );
      if (policyDiag) record.judgeDiagnostics = { ...record.judgeDiagnostics, policy: policyDiag };
    }
    if (drift.changed) {
      const detail = `judge.contract.changed: ${drift.message}`;
      log(runId, detail);
      emitEvent({
        type: 'judge.contract.changed',
        runId,
        previousHash: drift.previousHash ?? '',
        currentHash: contract.hash,
        detail,
      });
    }
    if (record.judgeDiagnostics.verbosity.warning) {
      log(runId, `aviso de verbosidade do juiz: ${record.judgeDiagnostics.verbosity.warning}`);
    }
    for (const aviso of record.fairnessWarnings) log(runId, `imparcialidade: ${aviso}`);
    const desfechos = record.competitorOutcomeCounts;
    if (desfechos && desfechos.blocked + desfechos.refused + desfechos.error > 0) {
      // Bloqueio NAO e erro de key nem falha do prompt: e a defesa do gateway.
      log(runId, 'desfechos dos competidores (bloqueio ≠ recusa ≠ erro)', { ...desfechos });
    }
    // IMPL-014: acima de 2% de chamadas truncadas (TODOS os papeis) o teto
    // esta baixo p/ estes modelos; o alerta diz quais papeis truncaram.
    syncLedger();
    const alertaTrunc = truncationAlert(
      { ...record.truncationCounts!, rate: record.truncationRate! },
      record.finishSignalsByRole,
    );
    if (alertaTrunc) log(runId, `ALERTA de truncamento: ${alertaTrunc}`);
    // IMPL-015: taxa por papel x esforco, alerta por celula > 1%.
    const alertaCelula = truncationCellAlert(truncationByRoleEffort(record.finishSignalsByRole));
    if (alertaCelula) log(runId, `ALERTA de truncamento: ${alertaCelula}`);
  } catch (err) {
    // Orçamento/cancelamento no meio das sondas (IMPL-053) é CONTROLE, não
    // falha de diagnóstico: sobe (a run fecha como parcial, honesta).
    if (isControlSignal(err)) throw err;
    // Diagnostico e SUPORTE, nunca derruba a finalizacao.
    log(runId, `diagnostico do juiz falhou (ignorado): ${err instanceof Error ? err.message : String(err)}`);
  }

  // === J8 — SOMBRA DO JUIZ (auditoria contínua) ===
  // Roda por ÚLTIMO (depois de finais, placar e diagnóstico) e num ledger FORK
  // próprio: o veredito de sombra nunca entra em placar, médias, gate, cache de
  // vereditos ou finais. O custo medido cai nos papéis existentes (`judge`/
  // `gabarito`); a porta suave por etapa corta a sombra primeiro e marca
  // `judgeAudit.truncated` sem tocar nenhuma etapa real. `BudgetExceeded`/
  // `RunCancelled` sobem como CONTROLE (a etapa real já está concluída).
  const shadowCfg = shadowConfigOf(record.config.decisionJudge);
  if (shadowCfg.mode !== 'off') {
    const shadowMode: JudgeShadowAuditMode = shadowCfg.mode;
    const shadowRate = shadowCfg.rate;
    const sombraLedger = ledger.fork();
    // Cache de vereditos DESLIGADO na sombra: ela não lê nem polui o cache real.
    desligarCacheExato(sombraLedger);
    const sombraCtx: RunCtx = { ...ctx, sink: sombraLedger };
    const sombraEst = estimateRunCost(
      estimateInputFromConfig(record.config, {
        contestantIds: record.contestants.map((c) => c.id),
        contestantReasoningLevels: record.contestants.map(
          (c) => c.reasoningLevel ?? record.config.reasoning?.competitor,
        ),
      }),
      catalogo,
      { unknownPrice: 'worst-case' },
    ).shadow;
    const unitCellUsd = sombraEst?.perCellJudgeUsd ?? 0;
    const unitGabaritoUsd = sombraEst?.perStageGabaritoUsd ?? 0;

    const planos: ShadowStagePlan[] = [];
    for (const st of record.stages) {
      if (st.skipped || st.incomplete || st.error || !st.spec || st.spec.expected === undefined) continue;
      const sources: Record<string, VerdictSource | undefined> = {
        ...(st.judge?.verdictSourceByContestant ?? {}),
        ...(st.referenceJudge?.verdictSourceByContestant ?? {}),
      };
      const plano = planShadowStage({
        stageIndex: st.index,
        stage: st.spec,
        responses: st.responses,
        verdictSources: sources,
        rate: shadowRate,
      });
      if (plano) planos.push(plano);
    }
    const eligibleCells = planos.reduce((s, p) => s + p.eligibleContestantIds.length, 0);
    const eligibleStages = planos.length;
    const contestantDe = new Map(record.contestants.map((c) => [c.id, c]));
    const stagePorIndice = new Map(record.stages.map((s) => [s.index, s]));
    const celulas: JudgeAuditCell[] = [];
    let stagesAudited = 0;
    let truncated = false;
    let truncatedAtStage: number | undefined;
    let controlError: unknown;
    let judgeCalls = 0;
    let gabCalls = 0;
    const custoAte = (): { usd: number; judge: number; gab: number } => ({
      usd: sombraLedger.spentUsd,
      judge: sombraLedger.byRole.judge.calls,
      gab: sombraLedger.byRole.gabarito.calls,
    });

    for (const plano of planos) {
      const stRecord = stagePorIndice.get(plano.stageIndex);
      if (!stRecord || plano.cells.length === 0) continue;
      // Repeats (compare): o gabarito é 1× por cenário (índice antes da expansão).
      const scenarioIdx = Math.floor(plano.stageIndex / repeats);
      // E5 — com `estimator: 'ppi'`, o veredito do juiz nos itens com ouro usa
      // o MESMO procedimento dos sem ouro (gabarito de IA + juiz): a referência
      // HUMANA da etapa é ignorada na sombra. Se a fase 1.5 já gerou o gabarito
      // de IA desta etapa (`refGeradaPorIA`), ele é REUSADO (não paga de novo).
      // Sem ppi, vale a regra de sempre (referência humana quando não gerada).
      const refEtapa = plano.stage.reference?.trim();
      const refGeradaPorIA = gabaritoCalls.has(scenarioIdx);
      const baseRef = ppiAtivo ? (refGeradaPorIA ? refEtapa : undefined) : refEtapa;
      const reusarBase = ppiAtivo ? Boolean(baseRef) : Boolean(baseRef && !refGeradaPorIA);
      const precisaGabarito = shadowMode === 'pipeline' && !reusarBase;
      const projected = plano.cells.length * unitCellUsd + (precisaGabarito ? unitGabaritoUsd : 0);
      try {
        ledger.throwIfCancelled();
      } catch (err) {
        if (isControlSignal(err)) {
          truncated = true;
          truncatedAtStage = plano.stageIndex;
          controlError = err;
          break;
        }
        throw err;
      }
      if (projected > 0 && !ledger.canAfford(projected)) {
        // Corte SUAVE: a sombra é o primeiro grupo cortado quando o teto aperta;
        // a etapa real já foi julgada e NÃO vira `incomplete`.
        truncated = true;
        truncatedAtStage = plano.stageIndex;
        stRecord.judgeAudit = shadowStageAudit({
          mode: shadowMode,
          sampled: plano.cells.length,
          cells: [],
          costUsd: 0,
          calls: 0,
          truncated: true,
        });
        log(runId, `sombra do juiz cortada por orçamento na etapa ${plano.stageIndex + 1}`);
        break;
      }
      const antes = custoAte();
      const responses = plano.cells.map((c) => c.response);
      const contestants = plano.cells.map(
        (c) => contestantDe.get(c.contestantId) ?? { id: c.contestantId, label: c.contestantId, modelId: c.contestantId },
      );
      let cellsDaEtapa: JudgeAuditCell[] = [];
      let gabaritoMatched: boolean | undefined;
      try {
        if (shadowMode === 'judge-only') {
          if (judgeEngine === 'decision') {
            const res = await judgeStageShadowJudgeOnly({
              stage: plano.stage,
              responses,
              contestants,
              decisionJudge: record.config.decisionJudge,
              apiKey,
              reasoningLevel: reasoningLevelForRole(record.config.reasoning, 'judge'),
              timeoutMs: tempoPapel.judge,
              ctx: sombraCtx,
              maxPricePerMTok,
            });
            cellsDaEtapa = plano.cells.map((c) => {
              const dc = res.decisionByContestant?.[c.contestantId];
              const verdict = dc?.verdict;
              const band: ShadowBand = dc?.band ?? 'failed';
              const failure =
                verdict !== undefined
                  ? undefined
                  : res.decisionFallback
                    ? 'decision_fallback'
                    : dc?.failure ?? (dc?.band === 'failed' ? 'judge_failed' : 'no_verdict');
              return buildShadowCell({
                stageIndex: plano.stageIndex,
                contestantId: c.contestantId,
                expected: c.expected,
                mode: 'judge-only',
                ...(verdict !== undefined ? { shadow: verdict } : {}),
                band,
                ...(failure ? { failure } : {}),
                ...(dc?.members ? { members: dc.members } : {}),
              });
            });
          } else {
            const semRotulo: StageSpec = {
              ...plano.stage,
              expected: undefined,
              labelSet: undefined,
              reference: expectedReferenceText(plano.stage.expected!),
            };
            const res = await judgeStageReference({
              stage: semRotulo,
              responses,
              contestants,
              judgeModelIds: record.config.judgeModelIds,
              apiKey,
              reasoningLevel: reasoningLevelForRole(record.config.reasoning, 'judge'),
              timeoutMs: tempoPapel.judge,
              ctx: sombraCtx,
              maxPricePerMTok,
            });
            cellsDaEtapa = plano.cells.map((c) => {
              const verdict = res.verdictByContestant[c.contestantId];
              const failure =
                verdict !== undefined
                  ? undefined
                  : res.verdictErrorByContestant?.[c.contestantId]?.kind ?? 'no_verdict';
              return buildShadowCell({
                stageIndex: plano.stageIndex,
                contestantId: c.contestantId,
                expected: c.expected,
                mode: 'judge-only',
                ...(verdict !== undefined ? { shadow: verdict } : {}),
                band: 'llm',
                ...(failure ? { failure } : {}),
              });
            });
          }
        } else {
          // pipeline: como numa etapa SEM rótulo — gabarito de IA (ou a
          // referência humana que a etapa já trazia) + cascata inteira — e
          // compara o veredito FINAL com o rótulo.
          const semRotuloBase: StageSpec = {
            ...plano.stage,
            expected: undefined,
            labelSet: undefined,
          };
          let stagePipeline: StageSpec | undefined;
          let referencia: string | undefined;
          if (reusarBase && baseRef) {
            referencia = baseRef;
            stagePipeline = { ...semRotuloBase, reference: baseRef };
          } else {
            const modeloGabarito = record.config.referenceModelId ?? record.config.judgeModelIds[0];
            if (modeloGabarito) {
              try {
                const gerado = await generateReferences({
                  stages: [{ ...semRotuloBase, reference: undefined }],
                  stageNumbers: [plano.stageIndex + 1],
                  apiKey,
                  modelId: modeloGabarito,
                  reasoningLevel: reasoningLevelForRole(record.config.reasoning, 'gab'),
                  timeoutMs: tempoPapel.gabarito,
                  ctx: sombraCtx,
                  maxPricePerMTok,
                });
                referencia = gerado[0]?.reference?.trim();
                if (referencia) stagePipeline = { ...semRotuloBase, reference: referencia };
              } catch (err) {
                if (isControlSignal(err)) throw err;
                log(
                  runId,
                  `sombra: gabarito da etapa ${plano.stageIndex + 1} falhou: ${err instanceof Error ? err.message : String(err)}`,
                );
              }
            }
          }
          if (!stagePipeline) {
            gabaritoMatched = false;
            cellsDaEtapa = plano.cells.map((c) =>
              buildShadowCell({
                stageIndex: plano.stageIndex,
                contestantId: c.contestantId,
                expected: c.expected,
                mode: 'pipeline',
                band: 'failed',
                failure: 'gabarito_failed',
                gabaritoMatched: false,
              }),
            );
          } else {
            gabaritoMatched = expectedVerdictOf(plano.stage, referencia ?? '') === 'resolve';
            const res = await julgarPorReferencia({
              stage: stagePipeline,
              responses,
              contestants,
              apiKey,
              reasoningLevel: reasoningLevelForRole(record.config.reasoning, 'judge'),
              timeoutMs: tempoPapel.judge,
              ctx: sombraCtx,
              maxPricePerMTok,
            });
            const resD = res as DecisionReferenceJudgeResult;
            cellsDaEtapa = plano.cells.map((c) => {
              const dc = resD.decisionByContestant?.[c.contestantId];
              const verdict = res.verdictByContestant[c.contestantId];
              const band: ShadowBand =
                dc?.band ?? (judgeEngine === 'llm' || resD.decisionFallback ? 'llm' : 'failed');
              const failure =
                verdict !== undefined
                  ? undefined
                  : res.verdictErrorByContestant?.[c.contestantId]?.kind ?? 'no_verdict';
              return buildShadowCell({
                stageIndex: plano.stageIndex,
                contestantId: c.contestantId,
                expected: c.expected,
                mode: 'pipeline',
                ...(verdict !== undefined ? { shadow: verdict } : {}),
                band,
                ...(failure ? { failure } : {}),
                ...(dc?.members ? { members: dc.members } : {}),
                gabaritoMatched,
              });
            });
          }
        }
      } catch (err) {
        if (isControlSignal(err)) {
          // CONTROLE sobe depois de fechar a auditoria do que já rodou — a
          // etapa REAL já estava concluída e não vira `incomplete`.
          truncated = true;
          truncatedAtStage = plano.stageIndex;
          controlError = err;
          log(
            runId,
            `sombra do juiz interrompida (${err.benchControl ?? 'controle'}) na etapa ${plano.stageIndex + 1} — auditoria truncada`,
          );
        } else {
          // Erro comum na sombra NUNCA derruba a run: vira célula de falha.
          const msg = err instanceof Error ? err.message : String(err);
          log(runId, `sombra da etapa ${plano.stageIndex + 1} falhou (fora do resultado real): ${msg}`);
          cellsDaEtapa = plano.cells.map((c) =>
            buildShadowCell({
              stageIndex: plano.stageIndex,
              contestantId: c.contestantId,
              expected: c.expected,
              mode: shadowMode,
              band: shadowMode === 'judge-only' && judgeEngine === 'decision' ? 'failed' : 'llm',
              failure: 'shadow_error',
              ...(shadowMode === 'pipeline' ? { gabaritoMatched } : {}),
            }),
          );
        }
      }
      const depois = custoAte();
      const deltaJudge = Math.max(0, depois.judge - antes.judge);
      const deltaGab = Math.max(0, depois.gab - antes.gab);
      const deltaUsd = Math.max(0, depois.usd - antes.usd);
      judgeCalls += deltaJudge;
      gabCalls += deltaGab;
      stRecord.judgeAudit = shadowStageAudit({
        mode: shadowMode,
        sampled: plano.cells.length,
        cells: cellsDaEtapa,
        costUsd: deltaUsd,
        calls: deltaJudge + deltaGab,
        ...(truncated && controlError !== undefined && truncatedAtStage === plano.stageIndex
          ? { truncated: true }
          : {}),
        ...(gabaritoMatched !== undefined ? { gabaritoMatched } : {}),
      });
      if (cellsDaEtapa.length > 0) {
        celulas.push(...cellsDaEtapa);
        stagesAudited += 1;
      }
      syncLedger();
      scheduleSave();
      if (controlError !== undefined) break;
    }

    const agregado = aggregateShadowAudit({
      mode: shadowMode,
      rate: shadowRate,
      cells: celulas,
      eligibleCells,
      eligibleStages,
      stagesAudited,
      costUsd: sombraLedger.spentUsd,
      costByRole: {
        judge: sombraLedger.byRole.judge.usd,
        gabarito: sombraLedger.byRole.gabarito.usd,
      },
      calls: { judge: judgeCalls, gabarito: gabCalls },
      truncated,
      ...(truncatedAtStage !== undefined ? { truncatedAtStage } : {}),
    });
    // J7 — deriva da política com a sombra: precisão da banda `auto` medida ×
    // alvo da política; abaixo do alvo grava o aviso em `judgeAudit.policy`.
    // Sem política configurada, o record de sombra fica igual ao da J8.
    if (
      judgeEngine === 'decision' &&
      record.config.decisionJudge?.policy !== undefined &&
      record.config.decisionJudge.policy !== 'default'
    ) {
      const policyAudit = decisionJudgeShadowPolicy(record.config.decisionJudge, agregado.precisionByBand.auto);
      if (policyAudit) agregado.policy = policyAudit;
    }
    record.judgeAudit = agregado;
    syncLedger();
    scheduleSave();
    log(
      runId,
      `sombra do juiz (${shadowMode}): n=${agregado.n} acordo=${
        agregado.agreement === null ? 'n/a' : `${(agregado.agreement * 100).toFixed(1)}%`
      } · custo ${agregado.costUsd.toFixed(4)} USD${truncated ? ' · TRUNCADA por orçamento' : ''}`,
    );
    if (agregado.policy?.warning) log(runId, agregado.policy.warning);
    // E5 — bloco PPI++ mesmo quando a sombra foi cortada por orçamento: o
    // record parcial leva `ppi` com `classic_only` + motivo (sombra truncada).
    if (ppiAtivo) {
      const blocoPpi = ppiBlockFromRecord(record);
      if (blocoPpi) {
        record.ppi = blocoPpi;
        syncLedger();
        scheduleSave();
      }
    }
    // Controle (orçamento/cancelamento) sobe DEPOIS de gravar a auditoria; a
    // run fecha como parcial/honesta e o `judgeAudit.truncated` fica no record.
    if (controlError !== undefined) throw controlError;
  }

  // === E5 — BLOCO PPI++ (ouro parcial) ===
  // Dado para a V3: nota clássica só com ouro, corrigida, λ, n/N, ganho de
  // amostra efetiva e acerto do juiz medido na sombra. NUNCA entra em placar,
  // ranking, médias, gate ou finais. Roda mesmo sem sombra (aí sai
  // `classic_only` com o motivo: a sombra pipeline é precondição do PPI++).
  if (ppiAtivo) {
    const blocoPpi = ppiBlockFromRecord(record);
    if (blocoPpi) {
      record.ppi = blocoPpi;
      syncLedger();
      scheduleSave();
      log(
        runId,
        `ouro parcial (PPI++): status=${blocoPpi.status} n=${blocoPpi.n} N=${blocoPpi.N} acerto=${
          blocoPpi.judgeAccuracy === null ? 'n/a' : `${(blocoPpi.judgeAccuracy * 100).toFixed(1)}%`
        }${blocoPpi.reason ? ` — ${blocoPpi.reason}` : ''}`,
      );
    }
  }

  // IMPL-004 (R-03b:REC-4): a run terminou o pipeline, mas só é `finished` se
  // a evidência sustenta conclusão — senão `inconclusive` (terminal), com a
  // conta gravada no record para auditoria.
  // F5: parada por política (`stoppedAfterBlock`) ou eliminação (`drop`) é
  // decisão explícita de olhar menos cenários — o PISO de n efetivo não pode
  // rebaixar a run para `inconclusive`. As falhas REAIS (>10% por papel)
  // continuam valendo; `skipped` fica fora de `etapasContaveis`.
  const integridade = assessVerdictIntegrity(
    {
      stages: etapasContaveis,
      contestants: record.contestants,
      referenceJudging,
      decisionOnly: onlyDecision,
    },
    record.stoppedAfterBlock !== undefined || eliminados.size > 0 ? { minJudgedScenarios: 0 } : {},
  );
  record.failureCountByRole = integridade.failureCountByRole;
  record.verdictIntegrity = integridade.integrity;
  // IMPL-094: taxa de infra_error das execuções de agente — alerta acima de 5%;
  // acima de 10% a run é INVÁLIDA (mede a infraestrutura, não os agentes): fica
  // `inconclusive` com o motivo gravado (exit 6 `run.infra_invalid` no CLI).
  const infraRate = assessInfraErrorRate(record.agentInfra);
  if (infraRate) {
    record.infraErrorRate = infraRate.rate;
    if (infraRate.invalid) integridade.integrity.reasons.push(infraRate.message);
    else if (infraRate.warn) log(runId, `ALERTA infra_error: ${infraRate.message}`);
  }
  for (const motivo of integridade.integrity.reasons) log(runId, `inconclusiva: ${motivo}`);

  record.status = integridade.inconclusive || infraRate?.invalid ? 'inconclusive' : 'finished';
  record.finishedAt = nowIso();
  await saver.settle(); // IMPL-074: pendentes conciliadas antes da escrita terminal
  await saver.flush();
  emitEvent({ type: 'run.finished', runId, record });
  log(runId, record.status, { totalCostUsd: record.totalCostUsd });
}
