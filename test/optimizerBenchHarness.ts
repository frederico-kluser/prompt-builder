// Harness do BANCO DO OTIMIZADOR (V1 do ROADMAP — §7, "Banco do otimizador com
// efeito plantado").
//
// Roda sessões REAIS de `trainToCompletion` (trainer → variator → orchestrator →
// competidor/reescritor) contra o gateway falso plantado (`test/plantedLlm.ts`).
// Nada de rede, nada de LLM real: cenários com `expected` + `labelSet` fazem o
// veredito sair determinístico (juiz de ground-truth), e o "modelo" segue a
// regra plantada.
//
// Compartilhado por:
//   • `scripts/optimizer-bench.ts` — grade completa (`npm run optimizer:bench`),
//     200 sessões por célula; grava a linha de base;
//   • `test/optimizer-bench.test.ts` — grade reduzida (30 sessões por célula,
//     <60 s) e cenários de contrato.
//
// A grade: n ∈ {20, 50} cenários × efeito plantado ∈ {0, +10, +20, +30} p.p.
// O efeito vai SEMPRE na marca da técnica `cot` (ver `plantedTechniqueMap`).
// Cada célula é um conjunto de sessões independentes; a semente de cada sessão
// é derivada de (seed do banco, n, efeito, índice da sessão) — a mesma seed
// reproduz tudo byte a byte, venha o teste de 30 sessões ou o bench de 200.

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createGateway, setDefaultGateway } from '../src/openrouter.js';
import { getDataDir, setDataDir } from '../src/storage.js';
import { trainToCompletion } from '../src/trainer.js';
import { sessionConfirmationText } from '../src/engine/sessionDecision.js';
import { FEWSHOT_MIN_DEMOS } from '../src/techniques.js';
import type { SessionRecord, StageSpec, TrainingConfig } from '../src/types.js';
import { noSleep } from './fakeOpenRouter.js';
import {
  createPlantedLlm,
  PLANTED_BASE_PROMPT,
  PLANTED_LABELS,
  PLANTED_MODELS,
  PLANTED_TARGET_TECHNIQUE,
  PLANTED_TECHNIQUES,
  plantedScenarioId,
  plantedScenarios,
  plantedTechniqueMap,
  plantedMarkerOf,
  withDeterministicUuids,
  type PlantedDemoEffect,
  type PlantedRewriterMode,
  type PlantedTechniqueMap,
} from './plantedLlm.js';

// ---------------------------------------------------------------------------
// Grade e constantes de aceite
// ---------------------------------------------------------------------------

/** Seed fixa do banco — todas as métricas e a linha de base saem dela. */
export const OPTIMIZER_BENCH_SEED = 20261214;
/** Valores de n da grade (cenários configurados). */
export const OPTIMIZER_BENCH_NS = [20, 50] as const;
/** Efeitos plantados na marca da técnica `cot` (p.p.). */
export const OPTIMIZER_BENCH_EFFECTS_PP = [0, 10, 20, 30] as const;
/** Sessões por célula na grade completa (`npm run optimizer:bench`). */
export const OPTIMIZER_BENCH_FULL_SESSIONS = 200;
/** Sessões por célula no teste reduzido. */
export const OPTIMIZER_BENCH_REDUCED_SESSIONS = 30;
/** Efeito 0 = nenhuma marca útil; a taxa de promoção de variante nula é a FALSA promoção. */
export const OPTIMIZER_BENCH_FALSE_PROMOTION_LIMIT = 0.05;
/** Queda máxima tolerada da descoberta contra a linha de base (p.p.). */
export const OPTIMIZER_BENCH_DISCOVERY_DROP_MAX_PP = 10;

/** Uma célula da grade. */
export interface BenchCell {
  n: number;
  effectPp: number;
}

/** Grade completa (n ascendente × efeito ascendente). */
export function optimizerBenchGrid(): BenchCell[] {
  const cells: BenchCell[] = [];
  for (const n of OPTIMIZER_BENCH_NS) {
    for (const effectPp of OPTIMIZER_BENCH_EFFECTS_PP) cells.push({ n, effectPp });
  }
  return cells;
}

/** Identidade estável de uma célula (também o rótulo na tabela/JSON). */
export function benchCellKey(cell: BenchCell): string {
  return `n${cell.n}-e${cell.effectPp}`;
}

/**
 * Margem de Monte Carlo (normal aproximada, 95%) para uma proporção `p` medida
 * em `sessions` ensaios independentes. É o "mais a margem de Monte Carlo" do
 * critério de promoção falsa: 5% + margem.
 */
export function monteCarloMargin(p: number, sessions: number, z = 1.96): number {
  if (!(sessions > 0)) return 1;
  const q = Math.max(0, Math.min(1, p));
  return z * Math.sqrt((q * (1 - q)) / sessions);
}

/** Limite de promoção falsa para uma célula de efeito 0 com `sessions` sessões. */
export function falsePromotionLimit(sessions: number): number {
  return OPTIMIZER_BENCH_FALSE_PROMOTION_LIMIT + monteCarloMargin(OPTIMIZER_BENCH_FALSE_PROMOTION_LIMIT, sessions);
}

// ---------------------------------------------------------------------------
// Sessão plantada
// ---------------------------------------------------------------------------

export interface PlantedSessionOptions {
  cell: BenchCell;
  /** Índice da sessão dentro da célula (0-based) — entra na semente. */
  sessionIndex: number;
  /** Seed do banco (default {@link OPTIMIZER_BENCH_SEED}). */
  seed?: number;
  /** 'map' (default) = reescritor com marcas; 'identity' = prompt original verbatim. */
  rewriterMode?: PlantedRewriterMode;
  /** Técnica alvo do efeito plantado (default `cot`). */
  targetTechnique?: string;
  /** Iterações do laço (default 3 — o default do produto). */
  iterations?: number;
  /** Silencia os logs do motor (default true no harness). */
  silent?: boolean;
  /** Mapa explícito (sobrepõe o mapa da célula; útil nos cenários de teste). */
  techniques?: PlantedTechniqueMap;
  /** P1: efeito plantado que só vale com a marca dentro de `<exemplos_reais>`. */
  demoEffect?: PlantedDemoEffect;
  /**
   * P1: marca considerada "variante certa" (default: marca da técnica alvo,
   * como no V1). `null` desliga explicitamente (célula H0: nenhuma promoção é
   * "certa").
   */
  usefulMark?: string | null;
  /** Overrides pontuais da config (ex.: `candidates.sources`, `techniqueIds`, `customStages`). */
  configOverrides?: Partial<TrainingConfig>;
  /** Salt explícito (P1: distinguir braços `demos`/`fewshot` da mesma célula). */
  salt?: string;
}

/** Métricas de UMA sessão (booleans/contadores crus; a célula agrega). */
export interface SessionMetrics {
  /** Promoveu ao menos uma variante que carrega a marca útil (a variante certa). */
  promoveuCerta: boolean;
  /** Promoveu ao menos uma variante SEM a marca útil (nula). Sob efeito 0, TODA promoção é nula. */
  promoveuNula: boolean;
  /** O campeão final carrega a marca útil. */
  campeaoFinalCerto: boolean;
  /** A sessão saiu "validado em holdout" (texto único de `sessionConfirmationText`). */
  validadoHoldout: boolean;
  /** Iteração (1-based) da primeira promoção da variante certa; null se não descobriu. */
  iteracaoDescoberta: number | null;
  promocoes: number;
  iteracoesExecutadas: number;
  chamadas: number;
  chamadasReescritor: number;
  chamadasCompetidor: number;
  convergencia: 'patience' | 'plateau' | null;
  holdoutSkipReason: string | null;
}

export interface PlantedSessionResult {
  record: SessionRecord;
  metrics: SessionMetrics;
  logs: string[];
}

/** Salt determinístico de (seed, célula, índice da sessão). */
export function benchSessionSalt(seed: number, cell: BenchCell, sessionIndex: number): string {
  return `optimizer-bench:${seed}:${benchCellKey(cell)}:s${String(sessionIndex).padStart(4, '0')}`;
}

/** Config de treino do banco (a MESMA para todas as sessões/células). */
export function plantedTrainingConfig(cell: BenchCell, opts: { iterations?: number } = {}): TrainingConfig {
  return {
    mode: 'training',
    theme: 'classificacao plantada do otimizador',
    stages: cell.n,
    customStages: plantedScenarios(cell.n),
    datagenModelId: PLANTED_MODELS.datagen,
    judgeModelIds: [PLANTED_MODELS.judge],
    referenceModelId: PLANTED_MODELS.reference,
    referenceJudging: true,
    contestantModelId: PLANTED_MODELS.contestant,
    optimizerModelId: PLANTED_MODELS.optimizer,
    basePrompt: PLANTED_BASE_PROMPT,
    promptOptimization: true,
    techniqueIds: [...PLANTED_TECHNIQUES],
    iterations: opts.iterations ?? 3,
    // Paciência 2 = default do laço (IMPL-051); paciência 1 pararia cedo demais.
    patience: 2,
    // Split anti-overfit default (0,3): n=50 => 35 treino + 15 holdout;
    // n=20 => 10 treino + 10 holdout; n<20 => confirmacao-fraca (min-scenarios).
    holdoutRatio: 0.3,
    // Finais (duelos) FORA: não fazem parte da descoberta e, com etapa
    // ground-truth, empates de oráculo cairiam em duelo LLM (custo/ruído à toa).
    duels: false,
    // Juiz LLM: com `expected`+`labelSet` a etapa é decidida por ground-truth e
    // NENHUMA chamada de juiz acontece — o motor de decisão também não é
    // consultado (o caminho é o LLM puro, sem lookup de catálogo de decisões).
    judgeEngine: 'llm',
    timeoutMs: 5_000,
  };
}

/** Serializa um valor desconhecido para log sem quebrar a captura. */
function brief(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value instanceof Error) return `${value.name}: ${value.message}`;
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

/**
 * Extrai as métricas de uma sessão terminada. A "variante certa" é a que
 * carrega a marca útil (efeito > 0); qualquer promoção de um prompt sem essa
 * marca é promoção NULA — sob efeito 0, toda promoção é falsa.
 */
export function sessionMetricsOf(
  record: SessionRecord,
  opts: {
    usefulMark?: string;
    chamadas: number;
    chamadasReescritor: number;
    chamadasCompetidor: number;
  },
): SessionMetrics {
  const usefulMark = opts.usefulMark;
  const summaries = record.bestPromptByIteration ?? [];
  let promoveuCerta = false;
  let promoveuNula = false;
  let iteracaoDescoberta: number | null = null;
  let promocoes = 0;
  for (const summary of summaries) {
    if (summary.gate?.decision !== 'promoted') continue;
    promocoes += 1;
    const temMarca = Boolean(usefulMark && summary.systemPrompt.includes(usefulMark));
    if (temMarca) {
      promoveuCerta = true;
      if (iteracaoDescoberta === null) iteracaoDescoberta = summary.iteration + 1;
    } else {
      promoveuNula = true;
    }
  }
  const campeaoFinal = summaries.length ? summaries[summaries.length - 1].systemPrompt : '';
  const campeaoFinalCerto = Boolean(usefulMark && campeaoFinal.includes(usefulMark));
  const confirmacao = sessionConfirmationText(record);
  return {
    promoveuCerta,
    promoveuNula,
    campeaoFinalCerto,
    validadoHoldout: confirmacao.includes('validado em holdout'),
    iteracaoDescoberta,
    promocoes,
    iteracoesExecutadas: summaries.length,
    chamadas: opts.chamadas,
    chamadasReescritor: opts.chamadasReescritor,
    chamadasCompetidor: opts.chamadasCompetidor,
    convergencia: record.convergenceReason ?? null,
    holdoutSkipReason: record.holdoutSkipReason ?? null,
  };
}

/**
 * Roda UMA sessão plantada de ponta a ponta. O data-dir corrente é usado (o
 * chamador aponta para um diretório temporário); a rede nunca é tocada.
 */
export async function runPlantedSession(opts: PlantedSessionOptions): Promise<PlantedSessionResult> {
  const seed = opts.seed ?? OPTIMIZER_BENCH_SEED;
  const targetTechnique = opts.targetTechnique ?? PLANTED_TARGET_TECHNIQUE;
  const cell = opts.cell;
  const techniques = opts.techniques ?? plantedTechniqueMap(cell.effectPp, targetTechnique);
  const usefulMark =
    opts.usefulMark !== undefined
      ? (opts.usefulMark ?? undefined)
      : cell.effectPp > 0
        ? plantedMarkerOf(techniques, targetTechnique)?.text
        : undefined;
  const salt = opts.salt ?? benchSessionSalt(seed, cell, opts.sessionIndex);
  const silent = opts.silent !== false;
  const logs: string[] = [];
  const origConsole = { log: console.log, warn: console.warn, error: console.error };
  const capture = (...args: unknown[]): void => {
    logs.push(args.map(brief).join(' '));
  };

  const llm = createPlantedLlm({
    techniques,
    rewriterMode: opts.rewriterMode ?? 'map',
    seed: salt,
    ...(opts.demoEffect ? { demoEffect: opts.demoEffect } : {}),
  });
  const gateway = createGateway({ fetch: llm.fake.fetch, sleep: noSleep });
  const prevGateway = setDefaultGateway(gateway);
  if (silent) {
    console.log = capture;
    console.warn = capture;
    console.error = capture;
  }
  try {
    const config = {
      ...plantedTrainingConfig(cell, { iterations: opts.iterations }),
      ...(opts.configOverrides ?? {}),
    } as TrainingConfig;
    const record = await withDeterministicUuids(salt, () =>
      trainToCompletion(config, 'sk-or-v1-fake-key-optimizer-bench-0000000000'),
    );
    if (record.status !== 'finished') {
      const tail = logs.slice(-12).join('\n');
      throw new Error(
        `banco do otimizador: sessão ${salt} terminou com status ${record.status}` +
          `${record.error ? ` (${record.error})` : ''}${tail ? `\n--- log do motor ---\n${tail}` : ''}`,
      );
    }
    const metrics = sessionMetricsOf(record, {
      usefulMark,
      chamadas: llm.totalCalls(),
      chamadasReescritor: llm.rewriterCalls(),
      chamadasCompetidor: llm.competitorCalls(),
    });
    return { record, metrics, logs };
  } catch (err) {
    if (logs.length > 0 && !(err instanceof Error && err.message.includes('--- log do motor ---'))) {
      const tail = logs.slice(-12).join('\n');
      throw new Error(`${err instanceof Error ? err.message : String(err)}\n--- log do motor ---\n${tail}`);
    }
    throw err;
  } finally {
    setDefaultGateway(prevGateway);
    if (silent) {
      console.log = origConsole.log;
      console.warn = origConsole.warn;
      console.error = origConsole.error;
    }
  }
}

// ---------------------------------------------------------------------------
// Agregação por célula
// ---------------------------------------------------------------------------

/** Métricas agregadas de uma célula (o que vai para a tabela e para a linha de base). */
export interface CellMetrics {
  n: number;
  effectPp: number;
  sessions: number;
  /** Chance de promover a variante CERTA (a marca útil) — a "descoberta". */
  promocaoCerta: number;
  /** Alias de `promocaoCerta` (vocabulário do critério de aceite). */
  descoberta: number;
  /** Chance de promover uma variante NULA (sem a marca útil). Sob efeito 0 = promoção falsa. */
  promocaoNula: number;
  /** Alias de `promocaoNula`: promoção de variante sem efeito verdadeiro. */
  promocaoFalsa: number;
  /** Chance de sair "validado em holdout" (texto único de `sessionConfirmationText`). */
  validadoHoldout: number;
  /** Chance de o campeão final carregar a marca útil. */
  campeaoFinalCerto: number;
  /** Média das iterações (1-based) até a primeira promoção da variante certa; null se ninguém descobriu. */
  iteracoesAteDescoberta: number | null;
  iteracoesAteDescobertaMediana: number | null;
  /** Média de chamadas de chat por sessão (reescritor + competidor). */
  chamadas: number;
  chamadasReescritor: number;
  chamadasCompetidor: number;
  /** Média de iterações executadas por sessão. */
  iteracoesExecutadas: number;
  /** Convergências por paciência / platão (contagem de sessões). */
  convergenciaPaciencia: number;
  convergenciaPlatao: number;
}

/** Arredonda para 4 casas (estável e legível; evita ruído de ponto flutuante). */
export function round4(x: number): number {
  return Math.round((x + Number.EPSILON) * 10_000) / 10_000;
}

function median(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

/** Agrega as métricas de sessões de uma mesma célula. */
export function aggregateCellMetrics(cell: BenchCell, sessions: readonly SessionMetrics[]): CellMetrics {
  const total = sessions.length;
  const rate = (pred: (m: SessionMetrics) => boolean): number => (total === 0 ? 0 : sessions.filter(pred).length / total);
  const mean = (pick: (m: SessionMetrics) => number): number => (total === 0 ? 0 : sessions.reduce((s, m) => s + pick(m), 0) / total);
  const descobertas = sessions.map((m) => m.iteracaoDescoberta).filter((v): v is number => v !== null);
  const promocaoCerta = rate((m) => m.promoveuCerta);
  const promocaoNula = rate((m) => m.promoveuNula);
  return {
    n: cell.n,
    effectPp: cell.effectPp,
    sessions: total,
    promocaoCerta: round4(promocaoCerta),
    descoberta: round4(promocaoCerta),
    promocaoNula: round4(promocaoNula),
    promocaoFalsa: round4(promocaoNula),
    validadoHoldout: round4(rate((m) => m.validadoHoldout)),
    campeaoFinalCerto: round4(rate((m) => m.campeaoFinalCerto)),
    iteracoesAteDescoberta: descobertas.length ? round4(descobertas.reduce((a, b) => a + b, 0) / descobertas.length) : null,
    iteracoesAteDescobertaMediana: median(descobertas) === null ? null : round4(median(descobertas)!),
    chamadas: round4(mean((m) => m.chamadas)),
    chamadasReescritor: round4(mean((m) => m.chamadasReescritor)),
    chamadasCompetidor: round4(mean((m) => m.chamadasCompetidor)),
    iteracoesExecutadas: round4(mean((m) => m.iteracoesExecutadas)),
    convergenciaPaciencia: sessions.filter((m) => m.convergencia === 'patience').length,
    convergenciaPlatao: sessions.filter((m) => m.convergencia === 'plateau').length,
  };
}

// ---------------------------------------------------------------------------
// Grade
// ---------------------------------------------------------------------------

export interface OptimizerBenchOptions {
  /** Sessões por célula (default 200 na grade completa; o teste passa 30). */
  sessionsPerCell?: number;
  /** Se > 0, agrega também o prefixo das primeiras N sessões de cada célula. */
  reducedSessions?: number;
  seed?: number;
  cells?: readonly BenchCell[];
  rewriterMode?: PlantedRewriterMode;
  targetTechnique?: string;
  iterations?: number;
  /** Diretório de dados (default: temporário criado e removido pelo próprio runner). */
  dataDir?: string;
  /** Progresso por sessão (o script imprime; o teste fica quieto). */
  onSession?: (info: { cell: BenchCell; sessionIndex: number; sessions: number }) => void;
}

export interface OptimizerBenchResult {
  seed: number;
  sessionsPerCell: number;
  reducedSessions: number;
  cells: CellMetrics[];
  /** Prefixo das primeiras `reducedSessions` sessões de cada célula (vazio se 0). */
  reduced: CellMetrics[];
}

/**
 * Roda a grade (ou um subconjunto de células) com sessões reais de `train`.
 * Determinístico: mesma seed + mesmos parâmetros => mesmos números e mesmo JSON.
 */
export async function runOptimizerBench(opts: OptimizerBenchOptions = {}): Promise<OptimizerBenchResult> {
  const sessionsPerCell = Math.max(1, Math.floor(opts.sessionsPerCell ?? OPTIMIZER_BENCH_FULL_SESSIONS));
  const reducedSessions =
    opts.reducedSessions && opts.reducedSessions > 0 ? Math.min(sessionsPerCell, Math.floor(opts.reducedSessions)) : 0;
  const seed = opts.seed ?? OPTIMIZER_BENCH_SEED;
  const cells = opts.cells ?? optimizerBenchGrid();
  const rewriterMode = opts.rewriterMode ?? 'map';
  const targetTechnique = opts.targetTechnique ?? PLANTED_TARGET_TECHNIQUE;

  const ownDataDir = !opts.dataDir;
  const dataDir = opts.dataDir ?? mkdtempSync(join(tmpdir(), 'pb-optimizer-bench-'));
  const prevDataDir = getDataDir();
  setDataDir(dataDir);
  try {
    const full: CellMetrics[] = [];
    const reduced: CellMetrics[] = [];
    for (const cell of cells) {
      const metrics: SessionMetrics[] = [];
      for (let s = 0; s < sessionsPerCell; s += 1) {
        opts.onSession?.({ cell, sessionIndex: s, sessions: sessionsPerCell });
        const result = await runPlantedSession({
          cell,
          sessionIndex: s,
          seed,
          rewriterMode,
          targetTechnique,
          iterations: opts.iterations,
          silent: true,
        });
        metrics.push(result.metrics);
      }
      full.push(aggregateCellMetrics(cell, metrics));
      if (reducedSessions > 0) reduced.push(aggregateCellMetrics(cell, metrics.slice(0, reducedSessions)));
    }
    return { seed, sessionsPerCell, reducedSessions, cells: full, reduced };
  } finally {
    setDataDir(prevDataDir);
    if (ownDataDir) rmSync(dataDir, { recursive: true, force: true });
  }
}

/**
 * Serialização ESTÁVEL do resultado (sem timestamps/duração): a mesma seed
 * produz o mesmo texto, byte a byte — é o que o teste de determinismo compara e
 * o que o script grava na linha de base.
 */
export function serializeBenchResult(result: OptimizerBenchResult): string {
  return JSON.stringify(result, null, 2);
}

/**
 * Linha de base: a MESMA forma do `serializeBenchResult`, mais a grade
 * declarada e o rótulo das versões (o teste lê `reduced` para proteger a
 * descoberta e o bench grava `cells` com a grade completa).
 */
export type BaselineCell = CellMetrics & { leitura: string };

/**
 * Leitura determinística de uma célula para a linha de base (texto curto):
 * registra explicitamente a promoção falsa sob H0 e a falta de poder.
 */
export function leituraDeCell(c: CellMetrics): string {
  if (c.effectPp === 0) {
    const limite = falsePromotionLimit(c.sessions);
    return c.promocaoFalsa <= limite
      ? `H0: promoção falsa ${(c.promocaoFalsa * 100).toFixed(1)}% dentro do limite ${(limite * 100).toFixed(1)}%`
      : `H0: promoção falsa ${(c.promocaoFalsa * 100).toFixed(1)}% ACIMA do limite ${(limite * 100).toFixed(1)}%`;
  }
  if (c.descoberta >= 0.5) return 'descoberta majoritária (efeito detectável)';
  if (c.descoberta <= 0.15) return `falta de poder: descoberta ${(c.descoberta * 100).toFixed(1)}% (≤ 15%)`;
  return `descoberta parcial: ${(c.descoberta * 100).toFixed(1)}%`;
}

/** Célula da linha de base: métricas + leitura determinística. */
export function baselineCell(c: CellMetrics): BaselineCell {
  return { ...c, leitura: leituraDeCell(c) };
}

export function baselineFromResult(result: OptimizerBenchResult): Record<string, unknown> {
  return {
    versao: 1,
    seed: result.seed,
    grade: {
      n: [...OPTIMIZER_BENCH_NS],
      efeitoPp: [...OPTIMIZER_BENCH_EFFECTS_PP],
      sessoesPorCelula: result.sessionsPerCell,
      sessoesReduzido: result.reducedSessions,
    },
    tecnicaAlvo: PLANTED_TARGET_TECHNIQUE,
    rotulos: { ...PLANTED_LABELS },
    celulas: result.cells.map(baselineCell),
    reduzido: result.reduced.map(baselineCell),
  };
}

// ---------------------------------------------------------------------------
// P1 — banco de EXEMPLOS (efeito que só aparece com exemplos)
// ---------------------------------------------------------------------------
// Extensão ADITIVA do banco da V1 (não altera `celulas`/`reduzido`): mesma
// sessão real de `trainToCompletion` + gateway plantado, agora com um efeito
// que SÓ vale quando a marca `GOLDEN_DEMO_MARK` está dentro do bloco
// `<exemplos_reais>` (parseado por `fewShotDemosOf`) com ≥ 3 demos.
//
// Grade: dois braços × efeito 0/+20 pp, n = 50:
//   • `demos`   — `training.candidates.sources: ['demos']` (P1): reservatório
//                 estratificado + 3 estratégias; exemplos de A (perguntas
//                 longas, marcadas) entram no bloco via reservatório.
//   • `fewshot` — `techniqueIds: ['fewshot']` (a técnica existente SOZINHA):
//                 `selectFewShotDemos` pega os 5 mais curtos = só B (sem marca),
//                 então o efeito nunca aparece.
// O critério de aceite: no +20 pp / n = 50 a fonte `demos` descobre o efeito
// mais vezes que a técnica `fewshot` sozinha; sob H0 (0 pp) a promoção falsa
// de `demos` fica em ≤ 5% + margem de Monte Carlo.

/** Marca plantada nas perguntas da fatia "exemplo-ouro" (só aparece com exemplos). */
export const GOLDEN_DEMO_MARK = 'EXEMPLO-OURO';
/** Fatias plantadas do banco de exemplos (`dimensionTags`): A = exemplo-ouro, B = básico. */
export const DEMO_SLICE_A = 'exemplo-ouro';
export const DEMO_SLICE_B = 'basico';
/** n do banco de exemplos (mesmo n = 50 do critério de aceite da P1). */
export const DEMOS_BENCH_NS = [50] as const;
/** Efeito de exemplos da grade: H0 (0) e o efeito do critério (+20 pp). */
export const DEMOS_BENCH_EFFECTS_PP = [0, 20] as const;
/** Braços comparados: a fonte `demos` × a técnica `fewshot` sozinha. */
export const DEMOS_BENCH_ARMS = ['demos', 'fewshot'] as const;
export type DemosBenchArm = (typeof DEMOS_BENCH_ARMS)[number];
/**
 * Sessões por célula na grade completa (script) e no prefixo reduzido (o que o
 * teste reproduz). A célula `demos` custa ~6 candidatos × 35 cenários × 2
 * iterações por sessão; 200/célula (a mesma grade do V1) dá margem de Monte
 * Carlo de ~3 p.p. e o prefixo de 4 (o que o teste reproduz) mantém o teste
 * abaixo de ~25 s.
 */
export const DEMOS_BENCH_FULL_SESSIONS = 200;
export const DEMOS_BENCH_REDUCED_SESSIONS = 4;

export interface DemosBenchCell {
  arm: DemosBenchArm;
  n: number;
  effectPp: number;
}

/** Grade do banco de exemplos (braço → n → efeito). */
export function demosBenchGrid(): DemosBenchCell[] {
  const cells: DemosBenchCell[] = [];
  for (const arm of DEMOS_BENCH_ARMS) {
    for (const n of DEMOS_BENCH_NS) {
      for (const effectPp of DEMOS_BENCH_EFFECTS_PP) cells.push({ arm, n, effectPp });
    }
  }
  return cells;
}

export function demosBenchCellKey(cell: DemosBenchCell): string {
  return `${cell.arm}-n${cell.n}-e${cell.effectPp}`;
}

/**
 * Cenários do banco de exemplos: 2/5 da fatia A (pergunta LONGA com a marca
 * `GOLDEN_DEMO_MARK`) e 3/5 da fatia B (pergunta curta). Todos com o mesmo
 * rótulo esperado (`alfa`): o `selectFewShotDemos` da técnica `fewshot` ordena
 * por tamanho dentro do rótulo e pega só B; o reservatório estratificado por
 * fatia da fonte `demos` SEMPRE carrega exemplos de A.
 */
export function plantedDemoScenarios(n: number): StageSpec[] {
  return Array.from({ length: n }, (_, i) => {
    const id = plantedScenarioId(i);
    const fatiaA = i % 5 < 2;
    // Pergunta LONGA e ÚNICA (tokens `w<i>x<k>` nunca repetem entre cenários):
    // a marca do exemplo é a ÚNICA coisa compartilhada — assim o corpus de
    // contaminação (IMPL-067) não acha span de 8 tokens por template repetido, e
    // o que bloqueia/libera é a presença da demo no bloco `<exemplos_reais>`.
    const unico = Array.from({ length: 24 }, (_, k) => `w${i}x${k}`).join(' ');
    const pergunta = fatiaA
      ? `Cenário ${id}: [${GOLDEN_DEMO_MARK}] relato ${unico} responda ${PLANTED_LABELS.expected}.`
      : `Cenário ${id}: relato rápido ${id} responda ${PLANTED_LABELS.expected}.`;
    return {
      question: pergunta,
      productContext: `Caso sintético ${id} — banco de exemplos do otimizador.`,
      maxTokens: 16,
      reference: PLANTED_LABELS.expected,
      expected: PLANTED_LABELS.expected,
      labelSet: [PLANTED_LABELS.expected, PLANTED_LABELS.wrong],
      dimensionTags: [fatiaA ? DEMO_SLICE_A : DEMO_SLICE_B],
    };
  });
}

export function demosBenchSalt(seed: number, cell: DemosBenchCell, sessionIndex: number): string {
  return `optimizer-bench:exemplos:${seed}:${demosBenchCellKey(cell)}:s${String(sessionIndex).padStart(4, '0')}`;
}

export interface DemosBenchCellMetrics extends CellMetrics {
  arm: DemosBenchArm;
}

export interface DemosBenchOptions {
  sessionsPerCell?: number;
  reducedSessions?: number;
  seed?: number;
  cells?: readonly DemosBenchCell[];
  dataDir?: string;
  onSession?: (info: { cell: DemosBenchCell; sessionIndex: number; sessions: number }) => void;
}

export interface DemosBenchResult {
  seed: number;
  sessionsPerCell: number;
  reducedSessions: number;
  cells: DemosBenchCellMetrics[];
  reduced: DemosBenchCellMetrics[];
}

/**
 * Roda o banco de exemplos (ou um subconjunto de células) com sessões reais.
 * Determinístico: mesma seed + mesmos parâmetros => mesmos números e JSON.
 */
export async function runDemosBench(opts: DemosBenchOptions = {}): Promise<DemosBenchResult> {
  const sessionsPerCell = Math.max(1, Math.floor(opts.sessionsPerCell ?? DEMOS_BENCH_FULL_SESSIONS));
  const reducedSessions =
    opts.reducedSessions && opts.reducedSessions > 0 ? Math.min(sessionsPerCell, Math.floor(opts.reducedSessions)) : 0;
  const seed = opts.seed ?? OPTIMIZER_BENCH_SEED;
  const cells = opts.cells ?? demosBenchGrid();
  const ownDataDir = !opts.dataDir;
  const dataDir = opts.dataDir ?? mkdtempSync(join(tmpdir(), 'pb-demos-bench-'));
  const prevDataDir = getDataDir();
  setDataDir(dataDir);
  try {
    const full: DemosBenchCellMetrics[] = [];
    const reduced: DemosBenchCellMetrics[] = [];
    for (const cell of cells) {
      const metrics: SessionMetrics[] = [];
      for (let s = 0; s < sessionsPerCell; s += 1) {
        opts.onSession?.({ cell, sessionIndex: s, sessions: sessionsPerCell });
        const configOverrides: Partial<TrainingConfig> = {
          customStages: plantedDemoScenarios(cell.n),
          ...(cell.arm === 'demos'
            ? { candidates: { sources: ['demos'] } }
            : { techniqueIds: ['fewshot'] }),
        };
        const result = await runPlantedSession({
          cell: { n: cell.n, effectPp: cell.effectPp },
          sessionIndex: s,
          seed,
          salt: demosBenchSalt(seed, cell, s),
          // Reescreve o base sem marca; o efeito de exemplos é o ÚNICO plantado.
          techniques: plantedTechniqueMap(0),
          demoEffect: { mark: GOLDEN_DEMO_MARK, effectPp: cell.effectPp, minDemos: FEWSHOT_MIN_DEMOS },
          ...(cell.effectPp > 0 ? { usefulMark: GOLDEN_DEMO_MARK } : { usefulMark: null }),
          configOverrides,
          silent: true,
        });
        metrics.push(result.metrics);
      }
      const agg = aggregateCellMetrics({ n: cell.n, effectPp: cell.effectPp }, metrics);
      full.push({ ...agg, arm: cell.arm });
      if (reducedSessions > 0) {
        reduced.push({ ...aggregateCellMetrics({ n: cell.n, effectPp: cell.effectPp }, metrics.slice(0, reducedSessions)), arm: cell.arm });
      }
    }
    return { seed, sessionsPerCell, reducedSessions, cells: full, reduced };
  } finally {
    setDataDir(prevDataDir);
    if (ownDataDir) rmSync(dataDir, { recursive: true, force: true });
  }
}

export function serializeDemosBenchResult(result: DemosBenchResult): string {
  return JSON.stringify(result, null, 2);
}

export type BaselineDemosCell = DemosBenchCellMetrics & { leitura: string };

function findDemosCell<T extends { arm: DemosBenchArm; n: number; effectPp: number }>(
  cells: readonly T[],
  arm: DemosBenchArm,
  n: number,
  effectPp: number,
): T | undefined {
  return cells.find((c) => c.arm === arm && c.n === n && c.effectPp === effectPp);
}

/** Leitura determinística do banco de exemplos (texto curto para o fixture). */
export function leituraExemplos(cells: readonly DemosBenchCellMetrics[]): string {
  const demos20 = findDemosCell(cells, 'demos', 50, 20);
  const fewshot20 = findDemosCell(cells, 'fewshot', 50, 20);
  const demos0 = findDemosCell(cells, 'demos', 50, 0);
  const partes: string[] = [];
  if (demos20 && fewshot20) {
    partes.push(
      `demos descobre ${(demos20.descoberta * 100).toFixed(1)}% vs fewshot ${(fewshot20.descoberta * 100).toFixed(1)}% ` +
        `(+${demos20.effectPp}pp, n=${demos20.n})`,
    );
  }
  if (demos0) {
    const limite = falsePromotionLimit(demos0.sessions);
    partes.push(
      `${demos0.promocaoFalsa <= limite ? 'H0 ok' : 'H0 ACIMA'}: promoção falsa demos ` +
        `${(demos0.promocaoFalsa * 100).toFixed(1)}% (limite ${(limite * 100).toFixed(1)}%, n=${demos0.sessions})`,
    );
  }
  return partes.join('; ');
}

export function baselineFromDemosResult(result: DemosBenchResult): Record<string, unknown> {
  const celulas: BaselineDemosCell[] = result.cells.map((c) => ({ ...c, leitura: leituraDeCell(c) }));
  const reduzido: BaselineDemosCell[] = result.reduced.map((c) => ({ ...c, leitura: leituraDeCell(c) }));
  return {
    versao: 1,
    seed: result.seed,
    grade: {
      arm: [...DEMOS_BENCH_ARMS],
      n: [...DEMOS_BENCH_NS],
      efeitoPp: [...DEMOS_BENCH_EFFECTS_PP],
      sessoesPorCelula: result.sessionsPerCell,
      sessoesReduzido: result.reducedSessions,
    },
    marcaExemplo: GOLDEN_DEMO_MARK,
    celulas,
    reduzido,
    leitura: leituraExemplos(result.cells),
  };
}

// Exporta os helpers do plantado que os testes usam diretamente, num ponto só.
export {
  createPlantedLlm,
  demoEffectApplies,
  PLANTED_BASE_PROMPT,
  PLANTED_LABELS,
  PLANTED_SCENARIO_PREFIX,
  PLANTED_TARGET_TECHNIQUE,
  PLANTED_TECHNIQUES,
  plantedBaseAccuracy,
  plantedCompetitorDraw,
  plantedMarkerOf,
  plantedScenarioId,
  plantedScenarios,
  plantedTechniqueMap,
  rewritePlantedPrompt,
} from './plantedLlm.js';
export type { PlantedAnswer, PlantedDemoEffect, PlantedRewriterMode, PlantedTechniqueMap } from './plantedLlm.js';
