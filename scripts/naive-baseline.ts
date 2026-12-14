#!/usr/bin/env node
// V5 — ORÇAMENTO IGUAL CONTRA SELEÇÃO INGÊNUA (ROADMAP §7 V5) — `npx tsx scripts/naive-baseline.ts`.
//
// O que este script mede, no BANCO PLANTADO da V1 (`test/plantedLlm.ts`, o
// mesmo gateway falso, sem rede):
//
//   • `ingenuo` — a seleção ingênua: gera N variantes, mede TODAS (mais a base)
//     na mesma amostra e fica com a de maior nota (empate fica com a base);
//   • `train-sem-rigor`, `train-padrao`, `train-rigoroso` — o `train` REAL
//     (`trainToCompletion`) sem `rigor` e com `rigor: 'padrao'` / `'rigoroso'`.
//
// O ORÇAMENTO DE CHAMADAS é igual por PAR (ingênuo × braço de treino):
//   • o alvo é a média de chamadas (reescritor + competidor) do braço de treino
//     na célula;
//   • o ingênuo gera N variantes (N derivado do alvo) e mede base + N na mesma
//     amostra de SELEÇÃO (o holdout do split 0,3 nunca é usado para escolher);
//     chamadas do ingênuo = (N + 1) × seleção + N;
//   • o script RECUSA a comparação (exit 3, nada rodado para o par) se não
//     houver N que deixe a diferença relativa |a−b| / média ≤ 5% (constante
//     `NAIVE_BUDGET_TOLERANCE`). `--naive-variants N` força um N e serve para
//     demonstrar a recusa.
//
// MÉTRICAS POR CÉLULA (n × efeito plantado na marca `cot`), por método:
//   • `ganhoVerdadeiroPp` — ganho ESPERADO (oráculo) do prompt escolhido sobre
//     a base, em p.p.: o banco declara o efeito de cada marca, então o ganho
//     verdadeiro não depende de sorteio; `achouVerdadeiro` é a fração de
//     sessões em que o escolhido carrega a marca útil;
//   • `regressao` — fração de sessões em que o prompt escolhido fica PIOR que a
//     base numa AMOSTRA DE AVALIAÇÃO INDEPENDENTE (sorteio novo nas mesmas n
//     perguntas, 3 repetições, semente própria; nunca usada para escolher nem
//     para treinar) — é a "regressão" empírica que o estudo de 49% abaixo do
//     zero-shot mede;
//   • `semTroca` — fração de sessões em que o prompt escolhido é a própria
//     base (o ingênuo manteve a base por empate/maior nota; o `train` não
//     promoveu);
//   • `chamadas` (reescritor + competidor), `ganhoAvaliacaoPp` (ganho medido na
//     amostra de avaliação) e, no `train`, promoções certas/nulas e holdout.
//
// O banco plantado é SINTÉTICO (efeito declarado + veredito por ground-truth);
// a ressalva vai na fixture e no README. O holdout NUNCA escolhe nada: a
// seleção do ingênuo usa a amostra de seleção do split e o `train` já escolhe
// na visão de seleção; a amostra de avaliação é só MEDIÇÃO.
//
// Uso:
//   npx tsx scripts/naive-baseline.ts [--sessions N] [--reduced N] [--seed N]
//                                     [--only 50x20] [--jobs N] [--naive-variants N]
//                                     [--no-write] [--write-baseline] [--help]
//   npx tsx scripts/naive-baseline.ts real --g6 <g6.json> [--g3 <g3.json>] [--config <arena.json>] [--dataset <csv>]
//
// Saída: stdout = JSON determinístico (a mesma forma da fixture, sem
// timestamps); stderr = tabela/narração. Exit 0 ok; 3 orçamento desigual
// (comparação recusada); 10 portão G6 (caso real sem aprovação); 2 uso.
//
// O CASO REAL (opcional, portão humano G6) fica em `real`: sem aprovação G6
// válida o script PARA NO PORTÃO (exit 10, zero chamada, zero gasto) e lista o
// que o dono precisa decidir. A medição no conjunto da V2 é feita SÓ no
// holdout pinado que nenhum dos dois métodos viu; o orçamento aprovado é o
// teto do par ingênuo × train. Sem G6 aprovado, NADA é executado nem gasto.

import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { EXIT } from '../src/cli/output.js';
import { HOLDOUT_RATIO_DEFAULT, splitHoldout } from '../src/holdout.js';
import { createGateway, setDefaultGateway } from '../src/openrouter.js';
import { runToCompletion } from '../src/orchestrator.js';
import { prepareOptsFor } from '../src/prepareRun.js';
import { stageScoresByContestant } from '../src/stats.js';
import { getDataDir, setDataDir } from '../src/storage.js';
import { variationConfigFrom } from '../src/trainer.js';
import type { RunConfig, StageSpec, TrainingConfig, VariationConfig } from '../src/types.js';
import { noSleep } from '../test/fakeOpenRouter.js';
import {
  createPlantedLlm,
  plantedBaseAccuracy,
  plantedCompetitorDraw,
  plantedMarkerOf,
  plantedScenarioId,
  plantedScenarios,
  PLANTED_BASE_PROMPT,
  PLANTED_TARGET_TECHNIQUE,
  plantedTechniqueMap,
  withDeterministicUuids,
  type PlantedTechniqueMap,
} from '../test/plantedLlm.js';
import {
  benchCellKey,
  benchSessionSalt,
  OPTIMIZER_BENCH_SEED,
  plantedTrainingConfig,
  round4,
  runPlantedSession,
  type BenchCell,
  type SessionMetrics,
} from '../test/optimizerBenchHarness.js';
import { validateG3Approval } from './real-case.js';

// ---------------------------------------------------------------------------
// Constantes do benchmark
// ---------------------------------------------------------------------------

/** Seed do banco plantado (a mesma da V1 — a mesma sessão reproduz os mesmos sorteios). */
export const NAIVE_BASELINE_SEED = OPTIMIZER_BENCH_SEED;

/** Diferença relativa máxima tolerada entre as chamadas do ingênuo e do treino. */
export const NAIVE_BUDGET_TOLERANCE = 0.05;

/** Sessões por célula × braço na grade completa. */
export const NAIVE_SESSIONS_DEFAULT = 30;
/** Prefixo reduzido (reproduzido pelo teste) — primeiras N sessões de cada par. */
export const NAIVE_REDUCED_SESSIONS = 2;

/** Efeitos plantados na marca `cot` (p.p.) — a mesma grade de efeito da V1. */
export const NAIVE_EFFECTS_PP = [0, 10, 20, 30] as const;
/** Valores de n do banco plantado (a mesma grade da V1). */
export const NAIVE_GRID_NS = [20, 50] as const;

/** Variantes do cenário 1 (efeito 0, 6 variantes, n = 50) e do cenário 2. */
export const NAIVE_SCENARIO_VARIANTS = 6;
/** Sorteios independentes por pergunta na amostra de avaliação (só medição). */
export const NAIVE_AVALIACAO_REPETICOES = 3;
/** Sessões dos cenários 1 e 2 (reproduzíveis por seed). */
export const NAIVE_SCENARIO_SESSIONS = 30;

/** API key falsa: o gateway plantado nunca toca a rede. */
export const NAIVE_FAKE_API_KEY = 'sk-or-v1-fake-key-naive-baseline-0000000000';

/** A amostra de seleção nunca inclui o holdout do split 0,3 (o mesmo do `train`). */
export const NAIVE_HOLDOUT_RATIO = HOLDOUT_RATIO_DEFAULT;

/**
 * Técnicas conhecidas do produto usadas para gerar as N variantes do ingênuo.
 * `cot` é a primeira (a marca útil do banco); as demais são variantes nulas.
 * O reescritor plantado devolve base + marca da técnica pedida — cada id vira
 * um prompt distinto.
 */
export const NAIVE_TECHNIQUE_IDS = [
  'cot',
  'constraints',
  'format',
  'persona',
  'decompose',
  'specificity',
  'concise',
  'emphasis',
  'positive',
  'delimiters',
  'stepback',
  'xml-tags',
  'rubric',
  'uncertainty',
  'length-control',
  'contrastive',
  'prefill',
  'selfcritique',
  'fewshot',
] as const;

/** Técnicas do cenário 2: SEIS variantes, UMA com o efeito de +20 p.p. */
export const NAIVE_SCENARIO2_TECHNIQUE_IDS = ['cot', 'constraints', 'format', 'persona', 'decompose', 'specificity'] as const;

export type TrainArmId = 'train-sem-rigor' | 'train-padrao' | 'train-rigoroso';

export interface TrainArmSpec {
  id: TrainArmId;
  label: string;
  /** Override de config que define o braço (sem rigor = o config default do banco). */
  overrides: Partial<TrainingConfig>;
}

export const TRAIN_ARMS: readonly TrainArmSpec[] = [
  { id: 'train-sem-rigor', label: 'train (sem rigor)', overrides: {} },
  { id: 'train-padrao', label: 'train (padrão)', overrides: { rigor: 'padrao' } },
  { id: 'train-rigoroso', label: 'train (rigoroso)', overrides: { rigor: 'rigoroso' } },
];

export const TRAIN_ARM_IDS: readonly TrainArmId[] = TRAIN_ARMS.map((a) => a.id);

/** Ressalva obrigatória do banco plantado (vai na fixture e no README). */
export const NAIVE_BASELINE_CAVEAT =
  'Banco SINTÉTICO (efeito plantado e veredito por ground-truth, sem LLM real): os números medem o laço de ' +
  'decisão e a seleção, não a qualidade de um prompt em produção. O efeito é declarado na marca `cot`; ' +
  'o holdout nunca escolhe nada (a seleção do ingênuo usa a amostra de seleção; o train escolhe na visão de seleção).';

// ---------------------------------------------------------------------------
// Grade e chaves
// ---------------------------------------------------------------------------

export interface NaiveGridCell {
  n: number;
  effectPp: number;
}

export function naiveBaselineGrid(): NaiveGridCell[] {
  const cells: NaiveGridCell[] = [];
  for (const n of NAIVE_GRID_NS) {
    for (const effectPp of NAIVE_EFFECTS_PP) cells.push({ n, effectPp });
  }
  return cells;
}

/** Chave estável de um par (célula × braço de treino). */
export function pairKey(cell: BenchCell, arm: TrainArmId): string {
  return `${benchCellKey(cell)}|${arm}`;
}

export function armSpecOf(arm: TrainArmId): TrainArmSpec {
  const spec = TRAIN_ARMS.find((a) => a.id === arm);
  if (!spec) throw new Error(`braço desconhecido: ${String(arm)}`);
  return spec;
}

const pad4 = (n: number): string => String(n).padStart(4, '0');

// ---------------------------------------------------------------------------
// Banco plantado do ingênuo (mapa de técnicas + amostras)
// ---------------------------------------------------------------------------

function markerText(id: string): string {
  return `[MARCA:${id}] Instrução plantada da variante ${id}: responda com o rótulo correto.`;
}

/**
 * Mapa do ingênuo: N técnicas conhecidas, sendo `cot` a única com efeito
 * (`effectPp`); as demais são nulas. Devolve também os ids na ordem.
 */
export function naiveTechniqueMap(
  variants: number,
  effectPp: number,
  targetTechnique: string = PLANTED_TARGET_TECHNIQUE,
): { techniqueIds: string[]; techniques: PlantedTechniqueMap } {
  if (!Number.isInteger(variants) || variants < 1 || variants > NAIVE_TECHNIQUE_IDS.length) {
    throw new Error(
      `naiveTechniqueMap: variantes=${String(variants)} fora de 1..${NAIVE_TECHNIQUE_IDS.length} (técnicas conhecidas)`,
    );
  }
  const techniqueIds = NAIVE_TECHNIQUE_IDS.slice(0, variants);
  const techniques: PlantedTechniqueMap = {};
  for (const id of techniqueIds) {
    techniques[id] = { text: markerText(id), effectPp: id === targetTechnique ? effectPp : 0 };
  }
  return { techniqueIds: [...techniqueIds], techniques };
}

/** Mapa do cenário 2 (6 variantes; `cot` com +20 p.p.). */
export function scenario2TechniqueMap(
  effectPp: number,
  targetTechnique: string = PLANTED_TARGET_TECHNIQUE,
): { techniqueIds: string[]; techniques: PlantedTechniqueMap } {
  const techniqueIds = [...NAIVE_SCENARIO2_TECHNIQUE_IDS];
  const techniques: PlantedTechniqueMap = {};
  for (const id of techniqueIds) {
    techniques[id] = { text: markerText(id), effectPp: id === targetTechnique ? effectPp : 0 };
  }
  return { techniqueIds, techniques };
}

/** Amostra de SELEÇÃO de uma célula: o mesmo split 0,3 do `train`, sem o holdout. */
export function selectionStagesFor(n: number): StageSpec[] {
  return splitHoldout(plantedScenarios(n), NAIVE_HOLDOUT_RATIO).train;
}

/** Semente do sorteio (competidor) de uma sessão — a MESMA do `train` da V1. */
export function drawSaltOf(seed: number, cell: BenchCell, sessionIndex: number): string {
  return benchSessionSalt(seed, cell, sessionIndex);
}

/** Semente dos UUIDs determinísticos do ingênuo (distinta da do `train` para não colidir ids). */
export function naiveRunSaltOf(seed: number, cell: BenchCell, sessionIndex: number, variants: number): string {
  return `naive-baseline:run:${seed}:${benchCellKey(cell)}:s${pad4(sessionIndex)}:n${variants}`;
}

/** Semente da amostra de AVALIAÇÃO independente (nunca usada para escolher). */
export function evalSaltOf(seed: number, cell: BenchCell, sessionIndex: number, prefix = 'naive-baseline:avaliacao'): string {
  return `${prefix}:${seed}:${benchCellKey(cell)}:s${pad4(sessionIndex)}`;
}

// ---------------------------------------------------------------------------
// Oráculo e amostra de avaliação (medição, nunca seleção)
// ---------------------------------------------------------------------------

/** Acerto ESPERADO (p do modelo plantado) do prompt, em % (0–100). */
export function expectedAccuracyPct(
  prompt: string,
  techniques: PlantedTechniqueMap,
  n: number,
  baseAccuracy: (scenarioIndex: number, scenarioId: string) => number = plantedBaseAccuracy,
): number {
  let sum = 0;
  for (let i = 0; i < n; i += 1) {
    const scenarioId = plantedScenarioId(i);
    // `plantedCompetitorDraw` calcula `p = base + efeitos das marcas` sem
    // depender do sorteio: o ganho VERDADEIRO sai daí, sem ruído.
    const d = plantedCompetitorDraw({
      scenarioIndex: i,
      scenarioId,
      prompt,
      repetition: 0,
      techniques,
      baseAccuracy,
      seed: 'v5-oraculo',
    });
    sum += d.p;
  }
  return n === 0 ? 0 : (sum / n) * 100;
}

/** Ganho VERDADEIRO (oráculo) do prompt escolhido sobre a base, em p.p. */
export function trueGainPpOf(
  chosenPrompt: string,
  basePrompt: string,
  techniques: PlantedTechniqueMap,
  n: number,
): number {
  const chosen = expectedAccuracyPct(chosenPrompt, techniques, n);
  const base = expectedAccuracyPct(basePrompt, techniques, n);
  return chosen - base;
}

/**
 * Nota de um prompt na AMOSTRA DE AVALIAÇÃO independente: n perguntas ×
 * `repetitions` sorteios com semente própria (nunca usada para escolher nem
 * para treinar). Devolve o acerto em 0–1.
 */
export function evaluationScore(
  prompt: string,
  techniques: PlantedTechniqueMap,
  n: number,
  evalSalt: string,
  repetitions: number = NAIVE_AVALIACAO_REPETICOES,
): number {
  const reps = Math.max(1, Math.floor(repetitions));
  let ok = 0;
  for (let r = 0; r < reps; r += 1) {
    for (let i = 0; i < n; i += 1) {
      const d = plantedCompetitorDraw({
        scenarioIndex: i,
        scenarioId: plantedScenarioId(i),
        prompt,
        repetition: r,
        techniques,
        baseAccuracy: plantedBaseAccuracy,
        seed: evalSalt,
      });
      if (d.success) ok += 1;
    }
  }
  return ok / (n * reps);
}

// ---------------------------------------------------------------------------
// Orçamento de chamadas (igualdade por par, com recusa > 5%)
// ---------------------------------------------------------------------------

/** Chamadas do ingênuo com N variantes na amostra de seleção de tamanho S. */
export function naiveCallsFor(variants: number, selectionSize: number): number {
  return (variants + 1) * selectionSize + variants;
}

/** Diferença relativa simétrica entre dois orçamentos: |a−b| / média. */
export function relativeBudgetDifference(a: number, b: number): number {
  const mean = (a + b) / 2;
  if (mean <= 0) return a === b ? 0 : 1;
  return Math.abs(a - b) / mean;
}

export interface NaiveBudgetMatch {
  variants: number;
  calls: number;
  targetCalls: number;
  relDiff: number;
  ok: boolean;
}

/**
 * Escolhe N (1..maxVariants) para que as chamadas do ingênuo fiquem o mais
 * perto possível do alvo do braço de treino. `ok` só é true se a diferença
 * relativa ficar em ≤ `tolerance` (5%).
 */
export function matchNaiveVariants(input: {
  targetCalls: number;
  selectionSize: number;
  maxVariants?: number;
  tolerance?: number;
}): NaiveBudgetMatch {
  const max = Math.max(1, Math.floor(input.maxVariants ?? NAIVE_TECHNIQUE_IDS.length));
  const tolerance = input.tolerance ?? NAIVE_BUDGET_TOLERANCE;
  let best: NaiveBudgetMatch | undefined;
  for (let v = 1; v <= max; v += 1) {
    const calls = naiveCallsFor(v, input.selectionSize);
    const relDiff = relativeBudgetDifference(calls, input.targetCalls);
    const cand: NaiveBudgetMatch = { variants: v, calls, targetCalls: input.targetCalls, relDiff, ok: relDiff <= tolerance };
    if (!best || cand.relDiff < best.relDiff) best = cand;
  }
  const chosen = best!;
  return { ...chosen, ok: chosen.relDiff <= tolerance };
}

export interface BudgetCheck {
  /** Braço de treino do par. */
  braco: TrainArmId;
  variantesIngenuo: number;
  chamadasIngenuo: number;
  /** Média observada de chamadas do braço de treino (na grade rodada). */
  chamadasTreino: number;
  /** Orçamento de referência do par (na grade completa = média do treino). */
  alvoChamadas: number;
  diferencaRelativa: number;
  limite: number;
  ok: boolean;
}

/** Confere a igualdade de orçamento do par (chamadas do ingênuo × alvo). */
export function checkNaiveBudget(input: {
  variantesIngenuo: number;
  selectionSize: number;
  alvoChamadas: number;
  chamadasTreino: number;
  arm: TrainArmId;
  tolerance?: number;
}): BudgetCheck {
  const chamadasIngenuo = naiveCallsFor(input.variantesIngenuo, input.selectionSize);
  const limite = input.tolerance ?? NAIVE_BUDGET_TOLERANCE;
  const diferencaRelativa = relativeBudgetDifference(chamadasIngenuo, input.alvoChamadas);
  return {
    braco: input.arm,
    variantesIngenuo: input.variantesIngenuo,
    chamadasIngenuo,
    chamadasTreino: round4(input.chamadasTreino),
    alvoChamadas: round4(input.alvoChamadas),
    diferencaRelativa: round4(diferencaRelativa),
    limite,
    ok: diferencaRelativa <= limite,
  };
}

/** Erro de orçamento desigual: o script recusa a comparação (exit 3). */
export class NaiveBudgetError extends Error {
  readonly checks: BudgetCheck[];
  readonly code = 'naive.budget_unequal';
  constructor(checks: BudgetCheck[]) {
    const pior = [...checks].sort((a, b) => b.diferencaRelativa - a.diferencaRelativa)[0];
    super(
      `orçamento de chamadas desigual (${pior.braco}): ingênuo ${pior.chamadasIngenuo} × treino ` +
        `${pior.chamadasTreino} (alvo ${pior.alvoChamadas}; diferença ${(pior.diferencaRelativa * 100).toFixed(1)}% > ` +
        `${(pior.limite * 100).toFixed(0)}%) — comparação recusada; nada foi rodado para o par`,
    );
    this.name = 'NaiveBudgetError';
    this.checks = checks;
  }
}

export function assertBudgetEqual(checks: readonly BudgetCheck[]): void {
  const bad = checks.filter((c) => !c.ok);
  if (bad.length > 0) throw new NaiveBudgetError(bad);
}

// ---------------------------------------------------------------------------
// Sessão do ingênuo (gateway falso, caminho real de variation)
// ---------------------------------------------------------------------------

export interface NaiveSessionOptions {
  cell: BenchCell;
  sessionIndex: number;
  /** N variantes (base + N = N+1 prompts medidos na amostra de seleção). */
  variants: number;
  seed?: number;
  /** Semente do sorteio do competidor (default: a mesma do train da V1). */
  salt?: string;
  /** Semente da amostra de avaliação (default: derivada de seed × célula × sessão). */
  evalSalt?: string;
  /** Mapa/ids explícitos (cenário 2); default: `naiveTechniqueMap`. */
  techniqueIds?: readonly string[];
  techniques?: PlantedTechniqueMap;
  silent?: boolean;
}

export interface NaiveSessionMetrics {
  chamadas: number;
  chamadasReescritor: number;
  chamadasCompetidor: number;
  variantes: number;
  troca: boolean;
  semTroca: boolean;
  chosenId: string;
  chosenScore: number;
  baseScore: number;
  ganhoVerdadeiroPp: number;
  achouVerdadeiro: boolean;
  avaliacaoEscolhido: number;
  avaliacaoBase: number;
  ganhoAvaliacaoPp: number;
  regressao: boolean;
}

export interface NaiveSessionResult {
  metrics: NaiveSessionMetrics;
  chosenPrompt: string;
  basePrompt: string;
  logs: string[];
}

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
 * Roda UMA sessão do ingênuo: gera N variantes pelo reescritor real do gateway
 * falso (`prepareOptsFor`/`generateContestants`) e mede base + N na amostra de
 * seleção num run `variation` real (juiz por ground-truth, sem finais). A
 * escolha é o prompt de maior nota; empate fica com a base.
 *
 * O data-dir corrente é usado (o chamador aponta para um diretório temporário).
 */
export async function runNaiveSession(opts: NaiveSessionOptions): Promise<NaiveSessionResult> {
  const seed = opts.seed ?? NAIVE_BASELINE_SEED;
  const cell = opts.cell;
  const variants = Math.max(1, Math.floor(opts.variants));
  const selection = selectionStagesFor(cell.n);
  const fallback = naiveTechniqueMap(variants, cell.effectPp);
  const techniqueIds = opts.techniqueIds ? [...opts.techniqueIds] : fallback.techniqueIds;
  const techniques = opts.techniques ?? fallback.techniques;
  if (techniqueIds.length !== variants) {
    throw new Error(`runNaiveSession: ${techniqueIds.length} técnica(s) para ${variants} variante(s)`);
  }
  const drawSalt = opts.salt ?? drawSaltOf(seed, cell, opts.sessionIndex);
  const runSalt = naiveRunSaltOf(seed, cell, opts.sessionIndex, variants);
  const evalSalt = opts.evalSalt ?? evalSaltOf(seed, cell, opts.sessionIndex);
  const silent = opts.silent !== false;

  const llm = createPlantedLlm({ techniques, rewriterMode: 'map', seed: drawSalt });
  const gateway = createGateway({ fetch: llm.fake.fetch, sleep: noSleep });
  const prevGateway = setDefaultGateway(gateway);
  const logs: string[] = [];
  const origConsole = { log: console.log, warn: console.warn, error: console.error };
  const capture = (...args: unknown[]): void => {
    logs.push(args.map(brief).join(' '));
  };
  if (silent) {
    console.log = capture;
    console.warn = capture;
    console.error = capture;
  }
  try {
    const base = plantedTrainingConfig(cell);
    const v = variationConfigFrom(base);
    const cfg: VariationConfig = {
      ...v,
      stages: selection.length,
      customStages: selection,
      techniqueIds,
      duels: false,
      judgeEngine: 'llm',
      referenceJudging: true,
      timeoutMs: 5_000,
    };
    // O `prepareOptsFor` gera os contestants pela closure `prepare` (variator
    // real → reescritor do gateway falso); `pinnedStages` dispensa datagen.
    const record = await withDeterministicUuids(runSalt, () =>
      runToCompletion(cfg, NAIVE_FAKE_API_KEY, {
        ...prepareOptsFor(cfg as RunConfig, NAIVE_FAKE_API_KEY),
        pinnedStages: selection,
      }),
    );
    if (record.status !== 'finished') {
      const tail = logs.slice(-12).join('\n');
      throw new Error(
        `naive-baseline: sessão ${drawSalt} (N=${variants}) terminou com status ${record.status}` +
          `${record.error ? ` (${record.error})` : ''}${tail ? `\n--- log do motor ---\n${tail}` : ''}`,
      );
    }
    const contestants = record.contestants ?? [];
    if (contestants.length !== variants + 1) {
      throw new Error(
        `naive-baseline: esperava ${variants + 1} contestants (base + ${variants} variantes), veio ${contestants.length} ` +
          `— o reescritor plantado pode ter recusado/dropado alguma técnica (ids: ${techniqueIds.join(', ')})`,
      );
    }
    const expectedComp = (variants + 1) * selection.length;
    if (llm.rewriterCalls() !== variants || llm.competitorCalls() !== expectedComp) {
      throw new Error(
        `naive-baseline: chamadas inesperadas (reescritor ${llm.rewriterCalls()}/${variants}, ` +
          `competidor ${llm.competitorCalls()}/${expectedComp}) — o run variation só pode gerar e medir`,
      );
    }
    const ids = contestants.map((c) => c.id);
    const scoreMap = stageScoresByContestant(record.stages, ids);
    const meanScore = (id: string): number => {
      const arr = scoreMap[id].filter((x): x is number => x !== null);
      return arr.length === 0 ? -1 : arr.reduce((a, b) => a + b, 0) / arr.length;
    };
    const baseC = contestants.find((c) => c.isOriginal) ?? contestants.find((c) => c.id === 'original');
    if (!baseC) throw new Error('naive-baseline: run variation sem contestant original (base)');
    const basePrompt = baseC.systemPrompt ?? PLANTED_BASE_PROMPT;
    let bestId = baseC.id;
    for (const c of contestants) {
      if (c.id === baseC.id) continue;
      if (meanScore(c.id) > meanScore(bestId) + 1e-12) bestId = c.id;
    }
    const chosen = contestants.find((c) => c.id === bestId)!;
    const chosenPrompt = chosen.systemPrompt ?? basePrompt;
    const troca = chosenPrompt.trim() !== basePrompt.trim();
    const ganhoVerdadeiroPp = trueGainPpOf(chosenPrompt, basePrompt, techniques, cell.n);
    const avaliacaoEscolhido = evaluationScore(chosenPrompt, techniques, cell.n, evalSalt);
    const avaliacaoBase = evaluationScore(basePrompt, techniques, cell.n, evalSalt);
    const metrics: NaiveSessionMetrics = {
      chamadas: llm.totalCalls(),
      chamadasReescritor: llm.rewriterCalls(),
      chamadasCompetidor: llm.competitorCalls(),
      variantes: variants,
      troca,
      semTroca: !troca,
      chosenId: bestId,
      chosenScore: round4(meanScore(bestId)),
      baseScore: round4(meanScore(baseC.id)),
      ganhoVerdadeiroPp: round4(ganhoVerdadeiroPp),
      achouVerdadeiro: ganhoVerdadeiroPp > 1e-9,
      avaliacaoEscolhido: round4(avaliacaoEscolhido),
      avaliacaoBase: round4(avaliacaoBase),
      ganhoAvaliacaoPp: round4((avaliacaoEscolhido - avaliacaoBase) * 100),
      regressao: avaliacaoEscolhido < avaliacaoBase - 1e-12,
    };
    return { metrics, chosenPrompt, basePrompt, logs };
  } catch (err) {
    if (logs.length > 0 && !(err instanceof Error && err.message.includes('--- log do motor ---'))) {
      const tail = logs.slice(-12).join('\n');
      throw new Error(`${err instanceof Error ? err.message : String(err)}\n--- log do motor ---\n${tail}`, {
        cause: err,
      });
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
// Sessão do treino (braço sem rigor/padrao/rigoroso) + medição externa
// ---------------------------------------------------------------------------

export interface TrainSessionOptions {
  cell: BenchCell;
  sessionIndex: number;
  arm: TrainArmId;
  seed?: number;
  salt?: string;
  evalSalt?: string;
  techniques?: PlantedTechniqueMap;
  usefulMark?: string | null;
  configOverrides?: Partial<TrainingConfig>;
  silent?: boolean;
}

export interface TrainSessionResult {
  metrics: SessionMetrics;
  chosenPrompt: string;
  basePrompt: string;
  ganhoVerdadeiroPp: number;
  achouVerdadeiro: boolean;
  avaliacaoEscolhido: number;
  avaliacaoBase: number;
  ganhoAvaliacaoPp: number;
  regressao: boolean;
}

/**
 * Roda UMA sessão do `train` real no banco plantado (via harness da V1) e mede
 * o prompt escolhido no oráculo e na amostra de avaliação independente.
 */
export async function runTrainSession(opts: TrainSessionOptions): Promise<TrainSessionResult> {
  const seed = opts.seed ?? NAIVE_BASELINE_SEED;
  const cell = opts.cell;
  const arm = armSpecOf(opts.arm);
  const targetTechnique = PLANTED_TARGET_TECHNIQUE;
  const techniques = opts.techniques ?? plantedTechniqueMap(cell.effectPp, targetTechnique);
  if (opts.usefulMark === undefined) {
    // No banco default, a marca útil é a da técnica alvo quando o efeito > 0;
    // no cenário 2 o chamador passa a marca explicitamente.
    // (O harness da V1 aplica a mesma regra; aqui só espelhamos para o evaluate.)
  }
  const salt = opts.salt ?? drawSaltOf(seed, cell, opts.sessionIndex);
  const evalSalt = opts.evalSalt ?? evalSaltOf(seed, cell, opts.sessionIndex);
  const usefulMark =
    opts.usefulMark !== undefined
      ? opts.usefulMark
      : cell.effectPp > 0
        ? plantedMarkerOf(techniques, targetTechnique)?.text
        : undefined;
  const result = await runPlantedSession({
    cell,
    sessionIndex: opts.sessionIndex,
    seed,
    salt,
    techniques,
    ...(usefulMark !== undefined ? { usefulMark } : {}),
    configOverrides: { ...arm.overrides, ...(opts.configOverrides ?? {}) },
    silent: opts.silent !== false,
  });
  const last = result.record.bestPromptByIteration[result.record.bestPromptByIteration.length - 1];
  const chosenPrompt = last?.systemPrompt ?? PLANTED_BASE_PROMPT;
  const basePrompt = PLANTED_BASE_PROMPT;
  const ganhoVerdadeiroPp = trueGainPpOf(chosenPrompt, basePrompt, techniques, cell.n);
  const avaliacaoEscolhido = evaluationScore(chosenPrompt, techniques, cell.n, evalSalt);
  const avaliacaoBase = evaluationScore(basePrompt, techniques, cell.n, evalSalt);
  return {
    metrics: result.metrics,
    chosenPrompt,
    basePrompt,
    ganhoVerdadeiroPp: round4(ganhoVerdadeiroPp),
    achouVerdadeiro: ganhoVerdadeiroPp > 1e-9,
    avaliacaoEscolhido: round4(avaliacaoEscolhido),
    avaliacaoBase: round4(avaliacaoBase),
    ganhoAvaliacaoPp: round4((avaliacaoEscolhido - avaliacaoBase) * 100),
    regressao: avaliacaoEscolhido < avaliacaoBase - 1e-12,
  };
}

// ---------------------------------------------------------------------------
// Agregação por método/célula
// ---------------------------------------------------------------------------

export interface MethodCellMetrics {
  sessions: number;
  chamadas: number;
  chamadasReescritor: number;
  chamadasCompetidor: number;
  troca: number;
  semTroca: number;
  ganhoVerdadeiroPp: number;
  achouVerdadeiro: number;
  ganhoAvaliacaoPp: number;
  regressao: number;
  /** Só no ingênuo: N de variantes do par. */
  variantes?: number;
  /** Só no train: promoções (média por sessão), certa/nula, holdout validado. */
  promocoes?: number;
  promocaoCerta?: number;
  promocaoNula?: number;
  validadoHoldout?: number;
}

export interface PairMetrics {
  cell: { n: number; effectPp: number };
  arm: TrainArmId;
  /** N de variantes do ingênuo casado ao orçamento do braço. */
  variantesIngenuo: number;
  orcamento: BudgetCheck;
  ingenuo: MethodCellMetrics;
  train: MethodCellMetrics;
}

function ratesAndMeans<T>(
  sessions: readonly T[],
  pick: {
    chamadas: (m: T) => number;
    reescritor: (m: T) => number;
    competidor: (m: T) => number;
    troca: (m: T) => boolean;
    ganhoVerdadeiroPp: (m: T) => number;
    achouVerdadeiro: (m: T) => boolean;
    ganhoAvaliacaoPp: (m: T) => number;
    regressao: (m: T) => boolean;
  },
): MethodCellMetrics {
  const total = sessions.length;
  const rate = (pred: (m: T) => boolean): number => (total === 0 ? 0 : sessions.filter(pred).length / total);
  const mean = (f: (m: T) => number): number => (total === 0 ? 0 : sessions.reduce((s, m) => s + f(m), 0) / total);
  const troca = rate(pick.troca);
  return {
    sessions: total,
    chamadas: round4(mean(pick.chamadas)),
    chamadasReescritor: round4(mean(pick.reescritor)),
    chamadasCompetidor: round4(mean(pick.competidor)),
    troca: round4(troca),
    semTroca: round4(1 - troca),
    ganhoVerdadeiroPp: round4(mean(pick.ganhoVerdadeiroPp)),
    achouVerdadeiro: round4(rate(pick.achouVerdadeiro)),
    ganhoAvaliacaoPp: round4(mean(pick.ganhoAvaliacaoPp)),
    regressao: round4(rate(pick.regressao)),
  };
}

export function aggregateNaiveMetrics(sessions: readonly NaiveSessionMetrics[], variants?: number): MethodCellMetrics {
  const base = ratesAndMeans(sessions, {
    chamadas: (m) => m.chamadas,
    reescritor: (m) => m.chamadasReescritor,
    competidor: (m) => m.chamadasCompetidor,
    troca: (m) => m.troca,
    ganhoVerdadeiroPp: (m) => m.ganhoVerdadeiroPp,
    achouVerdadeiro: (m) => m.achouVerdadeiro,
    ganhoAvaliacaoPp: (m) => m.ganhoAvaliacaoPp,
    regressao: (m) => m.regressao,
  });
  const v = variants ?? (sessions[0]?.variantes ?? 0);
  return { ...base, variantes: v };
}

export function aggregateTrainMetrics(sessions: readonly TrainSessionResult[]): MethodCellMetrics {
  const base = ratesAndMeans(sessions, {
    chamadas: (m) => m.metrics.chamadas,
    reescritor: (m) => m.metrics.chamadasReescritor,
    competidor: (m) => m.metrics.chamadasCompetidor,
    troca: (m) => m.chosenPrompt.trim() !== m.basePrompt.trim(),
    ganhoVerdadeiroPp: (m) => m.ganhoVerdadeiroPp,
    achouVerdadeiro: (m) => m.achouVerdadeiro,
    ganhoAvaliacaoPp: (m) => m.ganhoAvaliacaoPp,
    regressao: (m) => m.regressao,
  });
  const total = sessions.length;
  const rate = (pred: (m: TrainSessionResult) => boolean): number => (total === 0 ? 0 : sessions.filter(pred).length / total);
  const mean = (f: (m: TrainSessionResult) => number): number => (total === 0 ? 0 : sessions.reduce((s, m) => s + f(m), 0) / total);
  return {
    ...base,
    promocoes: round4(mean((m) => m.metrics.promocoes)),
    promocaoCerta: round4(rate((m) => m.metrics.promoveuCerta)),
    promocaoNula: round4(rate((m) => m.metrics.promoveuNula)),
    validadoHoldout: round4(rate((m) => m.metrics.validadoHoldout)),
  };
}

// ---------------------------------------------------------------------------
// Execução de um par (célula × braço) — o que um worker faz
// ---------------------------------------------------------------------------

export interface PairRunOptions {
  cell: BenchCell;
  arm: TrainArmId;
  sessions: number;
  seed?: number;
  /** N fixo (scenario 3/teste); ausente = derivado do orçamento do treino. */
  naiveVariants?: number;
  /** Alvo de chamadas (reprodução reduzida); ausente = média do treino rodado. */
  budgetTarget?: number;
  tolerateUnequalBudget?: boolean;
  onSession?: (info: { tipo: 'train' | 'ingenuo'; sessionIndex: number; sessions: number }) => void;
}

export interface PairRunResult {
  full: PairMetrics;
  /** Prefixo das primeiras `reducedSessions` sessões (vazio se 0). */
  reduced: PairMetrics | null;
  trainSessions: TrainSessionResult[];
  naiveSessions: NaiveSessionResult[];
}

function pairMetricsOf(
  cell: BenchCell,
  arm: TrainArmId,
  variants: number,
  budget: BudgetCheck,
  train: readonly TrainSessionResult[],
  naive: readonly NaiveSessionResult[],
): PairMetrics {
  return {
    cell: { n: cell.n, effectPp: cell.effectPp },
    arm,
    variantesIngenuo: variants,
    orcamento: budget,
    ingenuo: aggregateNaiveMetrics(naive.map((r) => r.metrics), variants),
    train: aggregateTrainMetrics(train),
  };
}

/**
 * Roda um par (treino → alvo de orçamento → N do ingênuo → checagem → ingênuo).
 * Recusa (`NaiveBudgetError`) antes de rodar o ingênuo quando não há N em 5%.
 */
export async function runPair(
  opts: PairRunOptions & { reducedSessions?: number },
): Promise<PairRunResult> {
  const seed = opts.seed ?? NAIVE_BASELINE_SEED;
  const cell = opts.cell;
  const sessions = Math.max(1, Math.floor(opts.sessions));
  const reducedSessions = opts.reducedSessions && opts.reducedSessions > 0 ? Math.min(sessions, Math.floor(opts.reducedSessions)) : 0;
  const selectionSize = selectionStagesFor(cell.n).length;

  const trainSessions: TrainSessionResult[] = [];
  for (let s = 0; s < sessions; s += 1) {
    opts.onSession?.({ tipo: 'train', sessionIndex: s, sessions });
    trainSessions.push(await runTrainSession({ cell, sessionIndex: s, arm: opts.arm, seed }));
  }
  const trainMeanCalls = trainSessions.reduce((a, r) => a + r.metrics.chamadas, 0) / Math.max(1, trainSessions.length);
  const target = opts.budgetTarget ?? trainMeanCalls;
  const variants =
    opts.naiveVariants !== undefined
      ? Math.max(1, Math.floor(opts.naiveVariants))
      : matchNaiveVariants({ targetCalls: target, selectionSize }).variants;
  const budget = checkNaiveBudget({
    variantesIngenuo: variants,
    selectionSize,
    alvoChamadas: target,
    chamadasTreino: trainMeanCalls,
    arm: opts.arm,
  });
  if (!budget.ok && opts.tolerateUnequalBudget !== true) {
    throw new NaiveBudgetError([budget]);
  }

  const naiveSessions: NaiveSessionResult[] = [];
  for (let s = 0; s < sessions; s += 1) {
    opts.onSession?.({ tipo: 'ingenuo', sessionIndex: s, sessions });
    naiveSessions.push(await runNaiveSession({ cell, sessionIndex: s, variants, seed }));
  }

  const full = pairMetricsOf(cell, opts.arm, variants, budget, trainSessions, naiveSessions);
  let reduced: PairMetrics | null = null;
  if (reducedSessions > 0) {
    const rTrain = trainSessions.slice(0, reducedSessions);
    const rNaive = naiveSessions.slice(0, reducedSessions);
    // O orçamento do prefixo reduzido usa a MÉDIA OBSERVADA do próprio prefixo
    // (o alvo continua o da grade completa) — é o que o teste reduzido
    // reproduz com `sessionsPerCell = reduzido`.
    const rMeanCalls = rTrain.reduce((a, r) => a + r.metrics.chamadas, 0) / Math.max(1, rTrain.length);
    const rBudget = checkNaiveBudget({
      variantesIngenuo: variants,
      selectionSize,
      alvoChamadas: target,
      chamadasTreino: rMeanCalls,
      arm: opts.arm,
    });
    reduced = pairMetricsOf(cell, opts.arm, variants, rBudget, rTrain, rNaive);
  }
  return { full, reduced, trainSessions, naiveSessions };
}

// ---------------------------------------------------------------------------
// Cenários 1 e 2 (comportamento: 6 variantes)
// ---------------------------------------------------------------------------

export interface Scenario1Result {
  descricao: string;
  n: number;
  effectPp: number;
  variantes: number;
  sessions: number;
  chamadas: number;
  troca: number;
  semTroca: number;
  ganhoVerdadeiroPp: number;
  achouVerdadeiro: number;
  regressao: number;
  ganhoAvaliacaoPp: number;
  /** `true` se o cenário 1 se confirma (troca na maioria e ganho verdadeiro nulo). */
  ok: boolean;
  leitura: string;
}

export interface Scenario2Result {
  descricao: string;
  n: number;
  effectPp: number;
  variantes: number;
  sessions: number;
  ingenuo: MethodCellMetrics;
  train: MethodCellMetrics;
  /** `true` se os dois acham e o train não regride. */
  ok: boolean;
  leitura: string;
}

/**
 * Cenário 1: efeito 0, 6 variantes, n = 50. O ingênuo troca de prompt na
 * maioria das vezes e o ganho VERDADEIRO é nulo (o banco não plantou efeito).
 * A amostra é a de seleção (35 de 50); a avaliação é independente.
 */
export async function runScenario1(opts: {
  sessions?: number;
  seed?: number;
  variants?: number;
  n?: number;
  onSession?: (info: { sessionIndex: number; sessions: number }) => void;
} = {}): Promise<Scenario1Result> {
  const seed = opts.seed ?? NAIVE_BASELINE_SEED;
  const sessions = Math.max(1, Math.floor(opts.sessions ?? NAIVE_SCENARIO_SESSIONS));
  const variants = opts.variants ?? NAIVE_SCENARIO_VARIANTS;
  const n = opts.n ?? 50;
  const cell: BenchCell = { n, effectPp: 0 };
  const metrics: NaiveSessionMetrics[] = [];
  for (let s = 0; s < sessions; s += 1) {
    opts.onSession?.({ sessionIndex: s, sessions });
    const salt = `naive-baseline:cenario1:${seed}:s${pad4(s)}`;
    const r = await runNaiveSession({
      cell,
      sessionIndex: s,
      variants,
      seed,
      salt,
      evalSalt: evalSaltOf(seed, cell, s, 'naive-baseline:avaliacao:cenario1'),
    });
    metrics.push(r.metrics);
  }
  const agg = aggregateNaiveMetrics(metrics, variants);
  const maxTrueGain = Math.max(...metrics.map((m) => Math.abs(m.ganhoVerdadeiroPp)));
  const ok = agg.troca > 0.5 && maxTrueGain <= 1e-9;
  const leitura =
    `efeito 0, ${variants} variantes, n=${n}: ingênuo troca ${(agg.troca * 100).toFixed(1)}% ` +
    `(maioria=${agg.troca > 0.5}); ganho verdadeiro ${agg.ganhoVerdadeiroPp.toFixed(1)} p.p. ` +
    `(máx |ganho| ${maxTrueGain.toFixed(1)} p.p.); regressão na avaliação ${(agg.regressao * 100).toFixed(1)}%`;
  return {
    descricao: 'Cenário 1 — efeito 0, 6 variantes, n = 50 (só o ingênuo)',
    n,
    effectPp: 0,
    variantes: variants,
    sessions,
    chamadas: agg.chamadas,
    troca: agg.troca,
    semTroca: agg.semTroca,
    ganhoVerdadeiroPp: agg.ganhoVerdadeiroPp,
    achouVerdadeiro: agg.achouVerdadeiro,
    regressao: agg.regressao,
    ganhoAvaliacaoPp: agg.ganhoAvaliacaoPp,
    ok,
    leitura,
  };
}

/**
 * Cenário 2: efeito de +20 p.p. em 1 de 6 variantes (marca `cot`), n = 50.
 * O ingênuo gera 6 variantes (uma útil); o `train` sem rigor roda com as MESMAS
 * 6 técnicas (K = 6). Os dois devem achar a variante útil e o `train` não pode
 * regredir (promover variante nula). É um cenário COMPORTAMENTAL: o orçamento
 * igual é exigido na tabela (`pares`), não aqui (K=6 × 3 iterações ≠ N=6).
 */
export async function runScenario2(opts: {
  sessions?: number;
  seed?: number;
  n?: number;
  onSession?: (info: { tipo: 'train' | 'ingenuo'; sessionIndex: number; sessions: number }) => void;
} = {}): Promise<Scenario2Result> {
  const seed = opts.seed ?? NAIVE_BASELINE_SEED;
  const sessions = Math.max(1, Math.floor(opts.sessions ?? NAIVE_SCENARIO_SESSIONS));
  const n = opts.n ?? 50;
  const cell: BenchCell = { n, effectPp: 20 };
  const { techniqueIds, techniques } = scenario2TechniqueMap(20);
  const usefulMark = techniques[PLANTED_TARGET_TECHNIQUE]!.text;
  const naiveMetrics: NaiveSessionMetrics[] = [];
  const trainSessions: TrainSessionResult[] = [];
  for (let s = 0; s < sessions; s += 1) {
    const salt = `naive-baseline:cenario2:${seed}:s${pad4(s)}`;
    const evalSalt = evalSaltOf(seed, cell, s, 'naive-baseline:avaliacao:cenario2');
    opts.onSession?.({ tipo: 'ingenuo', sessionIndex: s, sessions });
    const naive = await runNaiveSession({
      cell,
      sessionIndex: s,
      variants: NAIVE_SCENARIO_VARIANTS,
      seed,
      salt,
      evalSalt,
      techniqueIds,
      techniques,
    });
    naiveMetrics.push(naive.metrics);
    opts.onSession?.({ tipo: 'train', sessionIndex: s, sessions });
    const train = await runTrainSession({
      cell,
      sessionIndex: s,
      arm: 'train-sem-rigor',
      seed,
      salt,
      evalSalt,
      techniques,
      usefulMark,
      configOverrides: { techniqueIds, candidates: { sources: ['techniques'], perIteration: NAIVE_SCENARIO_VARIANTS } },
    });
    trainSessions.push(train);
  }
  const ing = aggregateNaiveMetrics(naiveMetrics, NAIVE_SCENARIO_VARIANTS);
  const trn = aggregateTrainMetrics(trainSessions);
  const trainNaoRegride = trn.regressao <= NAIVE_BUDGET_TOLERANCE;
  const ok = ing.achouVerdadeiro > 0 && trn.achouVerdadeiro > 0 && trainNaoRegride;
  const leitura =
    `+20 p.p. em 1 de ${NAIVE_SCENARIO_VARIANTS} variantes (n=${n}): ingênuo acha ${(ing.achouVerdadeiro * 100).toFixed(1)}% ` +
    `(regressão ${(ing.regressao * 100).toFixed(1)}%); train sem rigor acha ${(trn.achouVerdadeiro * 100).toFixed(1)}% ` +
    `(promoção certa ${((trn.promocaoCerta ?? 0) * 100).toFixed(1)}%, nula ${((trn.promocaoNula ?? 0) * 100).toFixed(1)}%, ` +
    `regressão ${(trn.regressao * 100).toFixed(1)}%) — train não regride: ${trainNaoRegride}`;
  return {
    descricao: 'Cenário 2 — +20 p.p. em 1 de 6 variantes, n = 50 (ingênuo × train sem rigor)',
    n,
    effectPp: 20,
    variantes: NAIVE_SCENARIO_VARIANTS,
    sessions,
    ingenuo: ing,
    train: trn,
    ok,
    leitura,
  };
}

// ---------------------------------------------------------------------------
// Grade completa
// ---------------------------------------------------------------------------

export interface NaiveBaselineOptions {
  seed?: number;
  sessionsPerCell?: number;
  reducedSessions?: number;
  cells?: readonly BenchCell[];
  arms?: readonly TrainArmId[];
  /** N fixo por par (reprodução reduzida / cenário 3). Chave = `pairKey`. */
  naiveVariants?: Readonly<Record<string, number>>;
  /** Alvo de chamadas por par (reprodução reduzida). Chave = `pairKey`. */
  budgetTargets?: Readonly<Record<string, number>>;
  /** Se true, só aceita pares com orçamento ≤5% (default); reprodução reduzida herda os alvos. */
  requireBudgetEquality?: boolean;
  dataDir?: string;
  skipScenarios?: boolean;
  scenarioSessions?: number;
  /** Progresso por sessão (o script imprime; o teste fica quieto). */
  onSession?: (info: { pair: string; tipo: 'train' | 'ingenuo'; sessionIndex: number; sessions: number }) => void;
}

export interface OrcamentoSummary {
  limite: number;
  diferencaMaxima: number;
  ok: boolean;
  nota: string;
}

export interface NaiveBaselineResult {
  seed: number;
  sessionsPerCell: number;
  reducedSessions: number;
  pairs: PairMetrics[];
  reduced: PairMetrics[];
  orcamento: OrcamentoSummary;
  cenarios: {
    cenario1: Scenario1Result | null;
    cenario2: Scenario2Result | null;
  };
}

export function summarizeBudget(pairs: readonly PairMetrics[]): OrcamentoSummary {
  const checks = pairs.map((p) => p.orcamento);
  const diferencaMaxima = checks.reduce((m, c) => Math.max(m, c.diferencaRelativa), 0);
  const ok = checks.length > 0 && checks.every((c) => c.ok);
  return {
    limite: NAIVE_BUDGET_TOLERANCE,
    diferencaMaxima: round4(diferencaMaxima),
    ok,
    nota:
      'por PAR (ingênuo × braço de treino): alvo = média de chamadas do braço; N do ingênuo escolhido para ' +
      '|a−b|/média ≤ 5%; o script recusa a comparação (exit 3) se não houver N que caiba',
  };
}

/**
 * Roda a grade (ou subconjunto) com sessões reais de `train` e do ingênuo no
 * gateway falso. Determinístico: mesma seed + mesmos parâmetros => mesmos
 * números e mesmo JSON.
 */
export async function runNaiveBaseline(opts: NaiveBaselineOptions = {}): Promise<NaiveBaselineResult> {
  const sessionsPerCell = Math.max(1, Math.floor(opts.sessionsPerCell ?? NAIVE_SESSIONS_DEFAULT));
  const reducedSessions =
    opts.reducedSessions && opts.reducedSessions > 0 ? Math.min(sessionsPerCell, Math.floor(opts.reducedSessions)) : 0;
  const seed = opts.seed ?? NAIVE_BASELINE_SEED;
  const cells = opts.cells ?? naiveBaselineGrid();
  const arms = opts.arms ?? TRAIN_ARM_IDS;
  const requireBudgetEquality = opts.requireBudgetEquality !== false;
  const ownDataDir = !opts.dataDir;
  const dataDir = opts.dataDir ?? mkdtempSync(join(tmpdir(), 'pb-naive-baseline-'));
  const prevDataDir = getDataDir();
  setDataDir(dataDir);
  try {
    const pairs: PairMetrics[] = [];
    const reduced: PairMetrics[] = [];
    const checks: BudgetCheck[] = [];
    for (const cell of cells) {
      for (const arm of arms) {
        const key = pairKey(cell, arm);
        const r = await runPair({
          cell,
          arm,
          sessions: sessionsPerCell,
          reducedSessions,
          seed,
          ...(opts.naiveVariants?.[key] !== undefined ? { naiveVariants: opts.naiveVariants[key] } : {}),
          ...(opts.budgetTargets?.[key] !== undefined ? { budgetTarget: opts.budgetTargets[key] } : {}),
          tolerateUnequalBudget: !requireBudgetEquality,
          onSession: (info) => opts.onSession?.({ pair: key, ...info }),
        });
        pairs.push(r.full);
        if (r.reduced) reduced.push(r.reduced);
        checks.push(r.full.orcamento);
      }
    }
    if (requireBudgetEquality) assertBudgetEqual(checks);

    let cenario1: Scenario1Result | null = null;
    let cenario2: Scenario2Result | null = null;
    if (!opts.skipScenarios) {
      const scenarioSessions = Math.max(1, Math.floor(opts.scenarioSessions ?? opts.sessionsPerCell ?? NAIVE_SCENARIO_SESSIONS));
      cenario1 = await runScenario1({
        sessions: scenarioSessions,
        seed,
        ...(opts.onSession ? { onSession: (i) => opts.onSession?.({ pair: 'cenario1', tipo: 'ingenuo', ...i }) } : {}),
      });
      cenario2 = await runScenario2({
        sessions: scenarioSessions,
        seed,
        ...(opts.onSession ? { onSession: (i) => opts.onSession?.({ pair: 'cenario2', ...i }) } : {}),
      });
    }
    return {
      seed,
      sessionsPerCell,
      reducedSessions,
      pairs,
      reduced,
      orcamento: summarizeBudget(pairs),
      cenarios: { cenario1, cenario2 },
    };
  } finally {
    setDataDir(prevDataDir);
    if (ownDataDir) rmSync(dataDir, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
// Fixture (linha de base) determinística
// ---------------------------------------------------------------------------

export const NAIVE_BASELINE_CELULAS_KEY = 'pares';

/** Serialização ESTÁVEL (sem timestamps/duração): mesma seed => mesmo texto. */
export function serializeNaiveBaseline(result: NaiveBaselineResult): string {
  return JSON.stringify(result, null, 2);
}

export function baselineFromNaiveResult(result: NaiveBaselineResult): Record<string, unknown> {
  return {
    versao: 1,
    seed: result.seed,
    grade: {
      n: [...NAIVE_GRID_NS],
      efeitoPp: [...NAIVE_EFFECTS_PP],
      sessoesPorCelula: result.sessionsPerCell,
      sessoesReduzido: result.reducedSessions,
      bracosTreino: [...TRAIN_ARM_IDS],
      variantesIngenuo: `casado ao orçamento do braço: N = argmin |chamadas(N) − alvo| / média (≤ ${NAIVE_BUDGET_TOLERANCE * 100}%)`,
      tecnicaAlvo: PLANTED_TARGET_TECHNIQUE,
    },
    ressalva: NAIVE_BASELINE_CAVEAT,
    metodo: {
      ingenuo:
        'gera N variantes (reescritor real do gateway falso), mede base + N na MESMA amostra de seleção ' +
        '(35 de 50 em n=50; holdout nunca usado para escolher) e fica com a de maior nota; empate fica com a base',
      train: 'trainToCompletion real do produto (sem rigor / rigor=padrao / rigor=rigoroso), holdout 0,3 default',
      ganhoVerdadeiroPp: 'ganho esperado (oráculo) do prompt escolhido sobre a base, em p.p., nas n perguntas',
      regressao:
        'fração de sessões em que o escolhido fica pior que a base numa amostra de avaliação independente ' +
        `(n perguntas × ${NAIVE_AVALIACAO_REPETICOES} sorteios com semente própria, nunca usada para escolher/treinar)`,
      semTroca: 'fração de sessões em que o prompt escolhido é a própria base (ingênuo manteve; train não promoveu)',
      chamadas: 'reescritor + competidor da seleção (medição externa não conta no orçamento)',
    },
    orcamento: {
      ...result.orcamento,
      pares: result.pairs.map((p) => ({
        par: pairKey(p.cell, p.arm),
        ...p.orcamento,
      })),
    },
    [NAIVE_BASELINE_CELULAS_KEY]: result.pairs,
    reduzido: result.reduced,
    cenarios: {
      cenario1: result.cenarios.cenario1,
      cenario2: result.cenarios.cenario2,
    },
  };
}

export function tableLines(result: Pick<NaiveBaselineResult, 'pairs'>): string[] {
  const head =
    'célula     braço             N ing.  chamadas ing.  chamadas train  dif.   ing.:troca regred ganhoVer  train:troca regred ganhoVer';
  const lines = [head, '-'.repeat(head.length)];
  for (const p of result.pairs) {
    const key = benchCellKey(p.cell);
    const ing = p.ingenuo;
    const trn = p.train;
    lines.push(
      `${key.padEnd(10)} ${p.arm.padEnd(17)} ${String(p.variantesIngenuo).padStart(6)}  ` +
        `${String(ing.chamadas).padStart(14)}  ${String(trn.chamadas).padStart(14)}  ` +
        `${((p.orcamento.diferencaRelativa ?? 0) * 100).toFixed(1).padStart(5)}% ` +
        ` ${((ing.troca ?? 0) * 100).toFixed(1).padStart(8)}% ${((ing.regressao ?? 0) * 100).toFixed(1).padStart(6)}% ` +
        `${(ing.ganhoVerdadeiroPp ?? 0).toFixed(1).padStart(8)}  ` +
        ` ${((trn.troca ?? 0) * 100).toFixed(1).padStart(8)}% ${((trn.regressao ?? 0) * 100).toFixed(1).padStart(6)}% ` +
        `${(trn.ganhoVerdadeiroPp ?? 0).toFixed(1).padStart(8)}`,
    );
  }
  return lines;
}

// ---------------------------------------------------------------------------
// Caso real (opcional) — portão G6
// ---------------------------------------------------------------------------

export const G6_FORMAT = 'naive-baseline-g6@1';

export const G6_DECISIONS: readonly string[] = [
  'o orçamento aprovado da comparação no conjunto da V2 (`orcamentoUsd`, em US$; teto das chamadas do ingênuo e da medição no holdout)',
  'o teto diário da máquina e a aprovação do dono para gastar (`aprovadoPor` + `aprovadoEm`)',
  'o conjunto/dataset e o `config` da V2 aprovados (hashes batendo com o G3 existente) e o holdout pinado que nenhum método viu',
  'a confirmação de que a MEDIÇÃO acontece SÓ no holdout pinado e que nenhum dos dois métodos escolhe no holdout',
];

export interface G6Approval {
  formato: typeof G6_FORMAT;
  aprovadoPor: string;
  aprovadoEm: string;
  orcamentoUsd: number;
  tetoDiarioUsd?: number;
  conjunto: string;
  datasetSha256?: string;
  configSha256?: string;
  holdoutPinned: boolean;
  observacao?: string;
}

export interface G6Validation {
  approval?: G6Approval;
  issues: string[];
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** Valida a aprovação G6 (portão humano de orçamento do caso real). Puro. */
export function validateG6Approval(raw: unknown): G6Validation {
  const issues: string[] = [];
  if (!isRecord(raw)) return { issues: ['aprovação G6 deve ser um objeto JSON (formato naive-baseline-g6@1)'] };
  if (raw.formato !== G6_FORMAT) issues.push(`formato deve ser "${G6_FORMAT}" (recebi ${JSON.stringify(raw.formato)})`);
  if (typeof raw.aprovadoPor !== 'string' || !raw.aprovadoPor.trim()) issues.push('aprovadoPor obrigatório (quem aprovou)');
  if (typeof raw.aprovadoEm !== 'string' || !Number.isFinite(Date.parse(raw.aprovadoEm))) {
    issues.push('aprovadoEm obrigatório (data ISO-8601)');
  }
  if (typeof raw.orcamentoUsd !== 'number' || !Number.isFinite(raw.orcamentoUsd) || raw.orcamentoUsd <= 0) {
    issues.push('orcamentoUsd obrigatório (número > 0, em US$)');
  }
  if (raw.tetoDiarioUsd !== undefined && (typeof raw.tetoDiarioUsd !== 'number' || !Number.isFinite(raw.tetoDiarioUsd) || raw.tetoDiarioUsd <= 0)) {
    issues.push('tetoDiarioUsd, quando presente, deve ser número > 0');
  }
  if (typeof raw.conjunto !== 'string' || !raw.conjunto.trim()) {
    issues.push('conjunto obrigatório (o conjunto da V2 aprovado no G3)');
  }
  for (const k of ['datasetSha256', 'configSha256'] as const) {
    const v = raw[k];
    if (v !== undefined && (typeof v !== 'string' || !/^[0-9a-f]{64}$/i.test(v))) {
      issues.push(`${k}, quando presente, deve ser sha256 (64 hex)`);
    }
  }
  if (raw.holdoutPinned !== true) {
    issues.push('holdoutPinned deve ser true: a medição do caso real é feita SÓ no holdout pinado que nenhum método viu');
  }
  if (issues.length > 0) return { issues };
  return {
    approval: {
      formato: G6_FORMAT,
      aprovadoPor: String(raw.aprovadoPor).trim(),
      aprovadoEm: String(raw.aprovadoEm),
      orcamentoUsd: Number(raw.orcamentoUsd),
      ...(raw.tetoDiarioUsd !== undefined ? { tetoDiarioUsd: Number(raw.tetoDiarioUsd) } : {}),
      conjunto: String(raw.conjunto).trim(),
      ...(typeof raw.datasetSha256 === 'string' ? { datasetSha256: raw.datasetSha256 } : {}),
      ...(typeof raw.configSha256 === 'string' ? { configSha256: raw.configSha256 } : {}),
      holdoutPinned: true,
      ...(typeof raw.observacao === 'string' ? { observacao: raw.observacao } : {}),
    },
    issues: [],
  };
}

export interface RealModeOptions {
  g6Path?: string;
  g3Path?: string;
  configPath?: string;
  datasetPath?: string;
  seed?: number;
  /** Execução injetada (testes); ausente = só portão/plano sem rede. */
  execute?: boolean;
}

export interface RealModeReport {
  formato: 'naive-baseline-real@1';
  modo: 'real';
  geradoEm: string;
  g6: {
    status: 'aprovado' | 'blocked';
    aprovadoPor?: string;
    aprovadoEm?: string;
    orcamentoUsd?: number;
    conjunto?: string;
    decisoesPendentes: string[];
    issues: string[];
  };
  holdout: {
    medicaoSomenteNoHoldout: true;
    escolhaNoHoldout: false;
    nota: string;
  };
  executado: boolean;
  gasto?: number;
  issues: string[];
  nextSteps: string[];
}

/**
 * Modo real (opcional, portão G6). SEM aprovação G6 válida: para no portão
 * (exit 10), zero chamada e zero gasto, lista o que o dono precisa decidir.
 * Com G6 válida: exige G3 (conjunto/config/holdout da V2) e executa a medição
 * SÓ no holdout pinado — nunca escolhe nada no holdout. A execução paga só é
 * possível com as aprovações e a rede; sem elas o script não inventa número.
 */
export async function runRealMode(opts: RealModeOptions, deps: { now?: () => Date } = {}): Promise<{ exit: number; report: RealModeReport }> {
  const now = deps.now?.() ?? new Date();
  const report: RealModeReport = {
    formato: 'naive-baseline-real@1',
    modo: 'real',
    geradoEm: now.toISOString(),
    g6: { status: 'blocked', decisoesPendentes: [...G6_DECISIONS], issues: [] },
    holdout: {
      medicaoSomenteNoHoldout: true,
      escolhaNoHoldout: false,
      nota:
        'a comparação no conjunto da V2 mede os DOIS prompts escolhidos apenas no holdout pinado que nenhum método viu; ' +
        'a escolha do ingênuo e do train acontece só na amostra de seleção',
    },
    executado: false,
    issues: [],
    nextSteps: [],
  };
  const errors = report.issues;

  // 1) Portão G6: sem aprovação válida, nada mais é lido/executado/gasto.
  const g6Raw = readJsonIfPresent(opts.g6Path);
  if (!opts.g6Path) {
    report.g6.issues.push('G6 não aprovado: falta `--g6 <arquivo>` (orçamento do caso real); nada foi gasto.');
    report.nextSteps.push('Preencha a aprovação G6 com `--g6` (formato naive-baseline-g6@1), decidindo as quatro linhas acima.');
    return { exit: EXIT.GATE_BLOCKED, report };
  }
  if (g6Raw.error) {
    report.g6.issues.push(g6Raw.error);
    return { exit: EXIT.GATE_BLOCKED, report };
  }
  const g6 = validateG6Approval(g6Raw.value);
  if (!g6.approval) {
    report.g6.issues.push(...g6.issues);
    return { exit: EXIT.GATE_BLOCKED, report };
  }
  report.g6 = {
    status: 'aprovado',
    aprovadoPor: g6.approval.aprovadoPor,
    aprovadoEm: g6.approval.aprovadoEm,
    orcamentoUsd: g6.approval.orcamentoUsd,
    conjunto: g6.approval.conjunto,
    decisoesPendentes: [],
    issues: [],
  };

  // 2) Pré-requisitos da V2 (G3 + config + dataset): o caso real usa o conjunto
  //    e o holdout pinado da V2. Sem eles, para no portão; nada é gasto.
  const g3Raw = readJsonIfPresent(opts.g3Path);
  if (!opts.g3Path || g3Raw.error) {
    errors.push(opts.g3Path ? g3Raw.error! : 'G3 (V2) ausente: `--g3 <arquivo>` obrigatório para o conjunto e o holdout pinado da V2');
    return { exit: EXIT.GATE_BLOCKED, report };
  }
  const g3v = validateG3Approval(g3Raw.value);
  if (!g3v.approval) {
    errors.push(...g3v.issues.map((i) => `G3: ${i}`));
    errors.push('valide o G3 com `npx tsx scripts/real-case.ts plan`');
    return { exit: EXIT.GATE_BLOCKED, report };
  }
  const g3 = g3v.approval;
  if (g6.approval.conjunto !== g3.conjunto.sha256 && g6.approval.conjunto !== g3.conjunto.arquivo) {
    errors.push(
      `G6/e G3 divergem no conjunto: G6 "${g6.approval.conjunto}" × G3 ` +
        `"${g3.conjunto.sha256}" (sha256) / "${g3.conjunto.arquivo}" (arquivo)`,
    );
  }
  if (!opts.configPath) errors.push('--config <arena.json> da V2 obrigatório');
  if (!opts.datasetPath) errors.push('--dataset <csv/jsonl> da V2 obrigatório (a mesma entrada do G3)');
  if (opts.configPath && opts.datasetPath && errors.length === 0) {
    for (const [label, file, expected, expectedG3] of [
      ['config', opts.configPath, g6.approval.configSha256, undefined],
      ['dataset', opts.datasetPath, g6.approval.datasetSha256, g3.conjunto.sha256],
    ] as const) {
      try {
        const sha = createHash('sha256').update(readFileSync(file)).digest('hex');
        if ((expected && sha !== expected.toLowerCase()) || (expectedG3 && sha !== expectedG3.toLowerCase())) {
          const alvo = expected ?? expectedG3!;
          errors.push(`sha256 do ${label} diverge do aprovado (${sha.slice(0, 12)}… × ${alvo.slice(0, 12)}…)`);
        }
      } catch (err) {
        errors.push(`não consegui ler o ${label} "${file}": ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }
  if (errors.length > 0) return { exit: EXIT.GATE_BLOCKED, report };

  // 3) A execução paga exige rede/credenciais e o harness real da V2; este
  //    script NUNCA gasta sozinho e NÃO inventa número: aprovado o portão, ele
  //    devolve o plano de medição (só holdout) e para antes de qualquer gasto.
  //    A comparação no conjunto real deve ser executada pelo dono com o
  //    orçamento aprovado e MEDIDA SÓ no holdout pinado (nenhum dos métodos
  //    escolhe no holdout). Enquanto isso não rodar, `executado: false`.
  report.nextSteps.push(
    `G6 válido (orçamento US$ ${g6.approval.orcamentoUsd.toFixed(2)}) e G3 coerente: o teto aprovado é o do par ` +
      'ingênuo × train no conjunto da V2; este harness NÃO gasta por conta própria e NÃO foi executado. ' +
      'Para rodar o caso real, o dono executa o harness V2 (`npx tsx scripts/real-case.ts run --config <arena.json> ' +
      '--g3 <g3.json> ...`) com o G3/orçamento aprovados e mede a comparação SÓ no holdout pinado; ' +
      'nenhuma seleção pode usar o holdout.',
  );
  report.executado = false;
  return { exit: EXIT.OK, report };
}

function readJsonIfPresent(file: string | undefined): { value?: unknown; error?: string } {
  if (!file) return {};
  try {
    return { value: JSON.parse(readFileSync(file, 'utf-8')) as unknown };
  } catch (err) {
    return { error: `não consegui ler ${file}: ${err instanceof Error ? err.message : String(err)}` };
  }
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

const SELF = fileURLToPath(import.meta.url);
const BASELINE_PATH = fileURLToPath(new URL('../test/fixtures/naive-baseline-baseline.json', import.meta.url));

const HELP = `uso: npx tsx scripts/naive-baseline.ts [--sessions N] [--reduced N] [--seed N]
                                     [--only <n>x<efeito>] [--jobs N] [--naive-variants N]
                                     [--data-dir <dir>] [--no-scenarios] [--no-write] [--write-baseline]
       npx tsx scripts/naive-baseline.ts real --g6 <g6.json> [--g3 <g3.json>] [--config <arena.json>] [--dataset <csv>]

  grade     banco plantado (n ∈ {20, 50} × efeito ∈ {0, 10, 20, 30}), ingênuo × train (sem rigor/padrão/rigoroso),
            orçamento de chamadas igual por par (≤ 5%; o script RECUSA se não houver N que caiba) e cenários 1 e 2.
  real      caso real da V2 (opcional, portão humano G6): sem --g6 válido PARA no portão (exit 10), zero gasto.

  --sessions N        sessões por célula × braço (default ${NAIVE_SESSIONS_DEFAULT})
  --reduced N         prefixo reduzido gravado na fixture (default ${NAIVE_REDUCED_SESSIONS})
  --only n x efeito   uma célula (ex.: 50x20)
  --naive-variants N  força o N do ingênuo (demonstra a recusa por orçamento desigual)
  --no-write          não grava a fixture; --write-baseline grava com grade completa

Saída: stdout = JSON determinístico (mesma forma da fixture); stderr = tabela/narração.
Exit: 0 ok · 2 uso · 3 orçamento desigual (comparação recusada) · 10 portão G6.`;

function parseOnly(raw: string | undefined): BenchCell[] | undefined {
  if (!raw) return undefined;
  const m = /^(\d+)x(\d+)$/.exec(raw.trim());
  if (!m) throw new Error(`--only espera <n>x<efeito> (ex.: 50x20); recebi "${raw}"`);
  const cell = { n: Number(m[1]), effectPp: Number(m[2]) };
  const exists = naiveBaselineGrid().some((c) => benchCellKey(c) === benchCellKey(cell));
  if (!exists) throw new Error(`--only: célula ${benchCellKey(cell)} fora da grade (n 20/50 × efeito 0/10/20/30)`);
  return [cell];
}

function printProgress(result: NaiveBaselineResult): void {
  for (const line of tableLines(result)) console.error(line);
  if (result.cenarios.cenario1) console.error(`\n${result.cenarios.cenario1.leitura} — ok=${result.cenarios.cenario1.ok}`);
  if (result.cenarios.cenario2) console.error(`${result.cenarios.cenario2.leitura} — ok=${result.cenarios.cenario2.ok}`);
  console.error(`\norçamento: diferença máxima ${(result.orcamento.diferencaMaxima * 100).toFixed(2)}% (limite 5%) — ok=${result.orcamento.ok}`);
}

interface WorkerPairOutput {
  pair: string;
  full: PairMetrics;
  reduced: PairMetrics | null;
}

function spawnPairWorker(
  pair: { cell: BenchCell; arm: TrainArmId },
  args: string[],
): Promise<WorkerPairOutput | { refused: BudgetCheck[] }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [...process.execArgv, SELF, '--worker-pair', JSON.stringify(pair), ...args], {
      stdio: ['ignore', 'pipe', 'inherit'],
    });
    let out = '';
    child.stdout.on('data', (d: Buffer) => {
      out += d.toString();
    });
    child.on('error', reject);
    child.on('close', (code) => {
      const line = out.trim().split('\n').pop() ?? '';
      let parsed: unknown;
      try {
        parsed = JSON.parse(line) as unknown;
      } catch {
        return reject(new Error(`worker ${pairKey(pair.cell, pair.arm)}: saída inválida (exit ${code})`));
      }
      if (code === EXIT.CONFIG) {
        if (isRecord(parsed) && Array.isArray(parsed.refused)) return resolve({ refused: parsed.refused as BudgetCheck[] });
        return reject(new Error(`worker ${pairKey(pair.cell, pair.arm)}: recusa sem detalhes (exit ${code})`));
      }
      if (code !== 0) return reject(new Error(`worker ${pairKey(pair.cell, pair.arm)}: saiu com ${code}`));
      resolve(parsed as WorkerPairOutput);
    });
  });
}

async function main(argv: string[]): Promise<number> {
  let parsed: ReturnType<typeof parseArgs>;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        sessions: { type: 'string' },
        reduced: { type: 'string' },
        seed: { type: 'string' },
        only: { type: 'string' },
        jobs: { type: 'string' },
        'naive-variants': { type: 'string' },
        'data-dir': { type: 'string' },
        'no-scenarios': { type: 'boolean', default: false },
        'no-write': { type: 'boolean', default: false },
        'write-baseline': { type: 'boolean', default: false },
        'worker-pair': { type: 'string' },
        g6: { type: 'string' },
        g3: { type: 'string' },
        config: { type: 'string' },
        dataset: { type: 'string' },
        help: { type: 'boolean', short: 'h', default: false },
      },
    });
  } catch (err) {
    console.error(`Erro: ${err instanceof Error ? err.message : String(err)}\n\n${HELP}`);
    return EXIT.USAGE;
  }
  const values = parsed.values;
  const positionals = parsed.positionals ?? [];
  if (values.help) {
    console.log(HELP);
    return EXIT.OK;
  }
  const mode = positionals[0] ?? 'grade';
  if (mode !== 'grade' && mode !== 'real') {
    console.error(`modo desconhecido "${mode}" — use grade | real\n\n${HELP}`);
    return EXIT.USAGE;
  }
  if (mode === 'real') {
    const out = await runRealMode({
      ...(typeof values.g6 === 'string' ? { g6Path: values.g6 } : {}),
      ...(typeof values.g3 === 'string' ? { g3Path: values.g3 } : {}),
      ...(typeof values.config === 'string' ? { configPath: values.config } : {}),
      ...(typeof values.dataset === 'string' ? { datasetPath: values.dataset } : {}),
      ...(typeof values.seed === 'string' ? { seed: Number(values.seed) } : {}),
    });
    if (out.report.g6.status === 'blocked') {
      console.error('real-case (V5) — G6 BLOQUEADO (portão):');
      for (const d of out.report.g6.decisoesPendentes) console.error(`  • ${d}`);
      for (const i of out.report.g6.issues) console.error(`  ! ${i}`);
      for (const n of out.report.nextSteps) console.error(`→ ${n}`);
    } else {
      console.error(`real-case (V5) — G6 aprovado (${out.report.g6.aprovadoPor}, US$ ${out.report.g6.orcamentoUsd})`);
      for (const n of out.report.nextSteps) console.error(`→ ${n}`);
    }
    process.stdout.write(`${JSON.stringify(out.report, null, 2)}\n`);
    return out.exit;
  }

  const sessions = values.sessions !== undefined ? Math.max(1, Math.floor(Number(values.sessions))) : NAIVE_SESSIONS_DEFAULT;
  const reduced = values.reduced !== undefined ? Math.max(0, Math.floor(Number(values.reduced))) : NAIVE_REDUCED_SESSIONS;
  const seed = values.seed !== undefined ? Number(values.seed) : undefined;
  const naiveVariants = values['naive-variants'] !== undefined ? Math.max(1, Math.floor(Number(values['naive-variants']))) : undefined;
  const skipScenarios = values['no-scenarios'] === true || values['worker-pair'] !== undefined;
  if (naiveVariants !== undefined && !Number.isFinite(naiveVariants)) {
    console.error('--naive-variants espera inteiro ≥ 1');
    return EXIT.USAGE;
  }
  const cells = parseOnly(typeof values.only === 'string' ? values.only : undefined) ?? naiveBaselineGrid();
  const arms = TRAIN_ARM_IDS;

  // Modo filho: UM par (célula × braço) — treino → alvo → N → checagem → ingênuo.
  if (typeof values['worker-pair'] === 'string') {
    const pair = JSON.parse(values['worker-pair']) as { cell: BenchCell; arm: TrainArmId };
    // Cada worker usa o PRÓPRIO data-dir temporário (nunca o do usuário).
    const workerDir = mkdtempSync(join(tmpdir(), 'pb-naive-worker-'));
    const workerPrevDir = getDataDir();
    setDataDir(workerDir);
    try {
      const r = await runPair({
        cell: pair.cell,
        arm: pair.arm,
        sessions,
        reducedSessions: reduced,
        ...(seed !== undefined ? { seed } : {}),
        ...(naiveVariants !== undefined ? { naiveVariants } : {}),
      });
      const out: WorkerPairOutput = { pair: pairKey(pair.cell, pair.arm), full: r.full, reduced: r.reduced };
      process.stdout.write(`${JSON.stringify(out)}\n`);
      return EXIT.OK;
    } catch (err) {
      if (err instanceof NaiveBudgetError) {
        process.stdout.write(`${JSON.stringify({ refused: err.checks })}\n`);
        console.error(`RECUSADO: ${err.message}`);
        return EXIT.CONFIG;
      }
      throw err;
    } finally {
      setDataDir(workerPrevDir);
      rmSync(workerDir, { recursive: true, force: true });
    }
  }

  const allCells = naiveBaselineGrid();
  const isFullGrade =
    cells.length === allCells.length &&
    sessions === NAIVE_SESSIONS_DEFAULT &&
    reduced === NAIVE_REDUCED_SESSIONS &&
    seed === undefined &&
    naiveVariants === undefined &&
    values['no-scenarios'] !== true;
  const shouldWrite = !values['no-write'] && (isFullGrade || values['write-baseline'] === true);
  if (values['write-baseline'] === true && cells.length !== allCells.length) {
    console.error('--write-baseline exige a grade completa (sem --only)');
    return EXIT.USAGE;
  }
  const jobs = Math.max(1, Math.floor(Number(values.jobs ?? Math.min(cells.length * arms.length, 8))));
  const childArgs: string[] = [
    '--sessions',
    String(sessions),
    '--reduced',
    String(reduced),
    ...(seed !== undefined ? ['--seed', String(seed)] : []),
    ...(naiveVariants !== undefined ? ['--naive-variants', String(naiveVariants)] : []),
    '--no-write',
  ];
  console.error(
    `naive-baseline — ${cells.length} célula(s) × ${arms.length} braço(s) × ${sessions} sessão(ões)` +
      ` (prefixo reduzido de ${reduced}); ${Math.min(jobs, cells.length * arms.length)} worker(s)` +
      `${naiveVariants !== undefined ? `; N forçado = ${naiveVariants}` : ''}${seed !== undefined ? `; seed=${seed}` : ''}`,
  );
  const t0 = Date.now();
  const pairs: PairMetrics[] = [];
  const reducedPairs: PairMetrics[] = [];
  try {
    if (jobs > 1 && cells.length * arms.length > 1) {
      const todo: { cell: BenchCell; arm: TrainArmId }[] = [];
      for (const cell of cells) for (const arm of arms) todo.push({ cell, arm });
      const done = new Array<WorkerPairOutput | undefined>(todo.length);
      let next = 0;
      let finished = 0;
      let refused: BudgetCheck[] | undefined;
      const worker = async (): Promise<void> => {
        for (;;) {
          if (refused) return;
          const i = next++;
          if (i >= todo.length) return;
          const tPair = Date.now();
          const r = await spawnPairWorker(todo[i], childArgs);
          if ('refused' in r) {
            refused = r.refused;
            return;
          }
          done[i] = r;
          finished += 1;
          console.error(
            `[${finished}/${todo.length}] ${r.pair} concluído em ${((Date.now() - tPair) / 1000).toFixed(1)}s` +
              ` — N ing.=${r.full.variantesIngenuo}, ing. troca ${(r.full.ingenuo.troca * 100).toFixed(0)}%, ` +
              `regressão ${(r.full.ingenuo.regressao * 100).toFixed(0)}%; train troca ${(r.full.train.troca * 100).toFixed(0)}%, ` +
              `regressão ${(r.full.train.regressao * 100).toFixed(0)}%`,
          );
        }
      };
      await Promise.all(Array.from({ length: Math.min(jobs, todo.length) }, () => worker()));
      if (refused) {
        console.error(`RECUSADO: orçamento de chamadas desigual — ${refused.map((c) => `${c.braco}: ing. ${c.chamadasIngenuo} × treino ${c.chamadasTreino} (${(c.diferencaRelativa * 100).toFixed(1)}%)`).join('; ')}`);
        return EXIT.CONFIG;
      }
      for (const d of done) {
        if (!d) continue;
        pairs.push(d.full);
        if (d.reduced) reducedPairs.push(d.reduced);
      }
      const checks = pairs.map((p) => p.orcamento);
      assertBudgetEqual(checks);
    } else {
      const dataDir = typeof values['data-dir'] === 'string' ? values['data-dir'] : undefined;
      const result = await runNaiveBaseline({
        sessionsPerCell: sessions,
        reducedSessions: reduced,
        cells,
        arms,
        ...(seed !== undefined ? { seed } : {}),
        ...(naiveVariants !== undefined
          ? {
              naiveVariants: Object.fromEntries(
                cells.flatMap((cell) => arms.map((arm) => [pairKey(cell, arm), naiveVariants])),
              ),
            }
          : {}),
        ...(dataDir ? { dataDir } : {}),
        skipScenarios,
        onSession: ({ pair, tipo, sessionIndex, sessions: total }) => {
          if (sessionIndex === 0 || (sessionIndex + 1) % 5 === 0 || sessionIndex + 1 === total) {
            console.error(`  ${pair}: ${tipo} ${sessionIndex + 1}/${total}`);
          }
        },
      });
      pairs.push(...result.pairs);
      reducedPairs.push(...result.reduced);
    }
  } catch (err) {
    if (err instanceof NaiveBudgetError) {
      console.error(`RECUSADO: ${err.message}`);
      return EXIT.CONFIG;
    }
    throw err;
  }

  // Cenários (só no processo pai, in-process) — pulados em workers/`--no-scenarios`.
  let cenario1: Scenario1Result | null = null;
  let cenario2: Scenario2Result | null = null;
  if (!skipScenarios) {
    const scenarioSessions = Math.min(sessions, NAIVE_SCENARIO_SESSIONS);
    const dataDir = typeof values['data-dir'] === 'string' ? values['data-dir'] : mkdtempSync(join(tmpdir(), 'pb-naive-scenarios-'));
    const prev = getDataDir();
    setDataDir(dataDir);
    try {
      cenario1 = await runScenario1({ sessions: scenarioSessions, ...(seed !== undefined ? { seed } : {}) });
      cenario2 = await runScenario2({ sessions: scenarioSessions, ...(seed !== undefined ? { seed } : {}) });
    } finally {
      setDataDir(prev);
      if (typeof values['data-dir'] !== 'string') rmSync(dataDir, { recursive: true, force: true });
    }
  }

  const result: NaiveBaselineResult = {
    seed: seed ?? NAIVE_BASELINE_SEED,
    sessionsPerCell: sessions,
    reducedSessions: reduced,
    pairs,
    reduced: reducedPairs,
    orcamento: summarizeBudget(pairs),
    cenarios: { cenario1, cenario2 },
  };
  console.error('');
  printProgress(result);
  const elapsed = ((Date.now() - t0) / 1000).toFixed(1);
  console.error(`tempo total: ${elapsed}s`);

  const text = `${JSON.stringify(baselineFromNaiveResult(result), null, 2)}\n`;
  if (shouldWrite) {
    writeFileSync(BASELINE_PATH, text);
    console.error(`linha de base gravada em ${BASELINE_PATH}`);
    const lido = readFileSync(BASELINE_PATH, 'utf-8');
    if (lido !== text) {
      console.error('ERRO: linha de base gravada difere do texto calculado');
      return EXIT.ERROR;
    }
  } else {
    console.error('linha de base NÃO gravada (use a grade completa ou --write-baseline)');
  }
  process.stdout.write(text);
  if (!result.orcamento.ok) return EXIT.CONFIG;
  if ((cenario1 !== null && !cenario1.ok) || (cenario2 !== null && !cenario2.ok)) {
    console.error('critério de cenário não atendido (ver leitura acima)');
    return EXIT.ERROR;
  }
  return EXIT.OK;
}

// Entrypoint (importável por testes: `main`/`runNaiveBaseline` não rodam no import).
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (err: unknown) => {
      console.error(err instanceof Error ? (err.stack ?? err.message) : String(err));
      process.exit(2);
    },
  );
}
