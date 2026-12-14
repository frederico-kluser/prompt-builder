// BANCO P3 — POOL DE PARETO EM ESCALA (ROADMAP §7 P3).
//
// Extensão ADITIVA do banco da V1 (`test/plantedLlm.ts` + harness V1) para
// medir a decisão da P3: o pool de Pareto (`training.paretoPool`) e a
// amostragem de pai ∝ cobertura (`training.paretoCoverageSampling`) melhoram a
// descoberta em escala (n = 200/400) sem elevar a promoção falsa?
//
// O modelo falso segue a regra DECLARADA:
//   • cenários plantados com FATIAS (`dimensionTags`): cada cenário pertence a
//     um grupo (`grupoA`, `grupoB`, ...); o acerto base é o da V1 (45/50/55%);
//   • cada TÉCNICA carrega a marca de um grupo: `cot` → marca A, `constraints`
//     → marca B, `format` → marca C; `persona` é neutra (marca sem efeito);
//   • competidor: p = base(cenário) + efeito(pp) da marca do GRUPO DO CENÁRIO
//     presente no prompt. O efeito é POR GRUPO: a marca A só ajuda cenários do
//     grupo A (e assim por diante). O sorteio é o da V1 — PRNG semeado em
//     (seed, cenário, hash do prompt, repetição) — para o ruído do juiz ser
//     realista (é o que permite medir promoção falsa sob H0). Repetição nova
//     (re-avaliação, iteração seguinte, holdout) = sorteio novo;
//   • reescritor de técnicas: parte do prompt do PAI (o pool decide qual é) e
//     TROCA só a marca do grupo da técnica pedida, preservando as marcas dos
//     outros grupos. É o que permite a um filho combinar especializações de
//     pais diferentes (como o reescritor real preserva o conteúdo do pai);
//   • sem efeito (H0): todas as marcas têm efeito 0 — qualquer promoção é
//     promoção falsa.
//
// Métricas por sessão (ver `ParetoSessionMetrics`):
//   • `descoberta`: promoveu uma variante com TODOS os grupos úteis (o
//     "prompt completo" dos efeitos plantados; sob um efeito só, é a marca
//     útil, como na V1);
//   • `descobertaParcial`: promoveu variante com AO MENOS UM grupo útil;
//   • `promovidaNula`: promoveu variante SEM nenhum grupo útil (= promoção
//     falsa sob H0 e "promoção nula" nos regimes com efeito);
//   • custo (`chamadas*`), iterações, e o estado do pool (`pool*`,
//     `pareto*` — incluindo `poolDoisCandidatos`).
//
// Diferenças de desenho em relação à V1/P1/P2:
//   • o efeito é por FATIA (grupo), não global — é o que a dominância de Pareto
//     compara;
//   • o reescritor preserva as marcas do pai (igual ao banco P2), então o pool
//     tem chance real de influenciar os candidatos;
//   • a SEMENTE DA SESSÃO (id e salt do LLM) não depende do arranjo
//     (pool/cobertura): os seis arranjos comparam as MESMAS sessões indexadas
//     (variáveis comuns) — diferença medida é do arranjo, não de sorte nova.
//
// Compartilhado por `test/pareto-scale.test.ts`, `test/pareto-scale-pool.test.ts`
// e `scripts/pareto-scale-bench.ts`. Não altera V1/P1/P2: os arquivos deles
// seguem intactos e o fixture novo é `test/fixtures/pareto-pool-baseline.json`.

import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mulberry32 } from '../../src/stats.js';
import { createGateway, setDefaultGateway, type OpenRouterGateway } from '../../src/openrouter.js';
import { trainToCompletion } from '../../src/trainer.js';
import { getDataDir, setDataDir } from '../../src/storage.js';
import type { SessionRecord, StageSpec, TrainingConfig } from '../../src/types.js';
import {
  catalogItem,
  fakeOpenRouter,
  noSleep,
  type FakeChatReply,
  type FakeRequest,
  type FakeOpenRouter,
} from '../fakeOpenRouter.js';
import {
  PLANTED_BASE_PROMPT,
  PLANTED_MODELS,
  PLANTED_TECHNIQUES,
  plantedBaseAccuracy,
} from '../plantedLlm.js';
import { withFixedFirstUuid } from './trainerGolden.js';

// ---------------------------------------------------------------------------
// Contrato do banco P3
// ---------------------------------------------------------------------------

/** Seed fixa do banco P3 (a mesma da V1; os salts incluem regime/n/sessão). */
export const PARETO_BANK_SEED = 20261214;
/** Prefixo dos ids de cenário (o competidor lê daqui). */
export const PARETO_BANK_PREFIX = 'P3C-';
export const PARETO_BANK_LABELS = { expected: 'alfa', wrong: 'beta' } as const;
export const PARETO_BANK_BASE_PROMPT = PLANTED_BASE_PROMPT;
export const PARETO_BANK_MODELS = PLANTED_MODELS;
export const PARETO_BANK_TECHNIQUES = PLANTED_TECHNIQUES;

/** Grupos (fatias) do banco. */
export const PARETO_BANK_GROUPS = ['grupoA', 'grupoB', 'grupoC'] as const;
export type ParetoBankGroup = (typeof PARETO_BANK_GROUPS)[number];

/** Marca de cada grupo: o competidor a procura literalmente no system prompt. */
export const PARETO_BANK_MARKS: Readonly<Record<ParetoBankGroup, string>> = {
  grupoA: '[MARCA:pareto:grupoA] Priorize o grupo A: responda alfa quando o caso pedir o grupo A.',
  grupoB: '[MARCA:pareto:grupoB] Priorize o grupo B: responda alfa quando o caso pedir o grupo B.',
  grupoC: '[MARCA:pareto:grupoC] Priorize o grupo C: responda alfa quando o caso pedir o grupo C.',
};
export const PARETO_BANK_NEUTRAL_MARK = '[MARCA:pareto:neutro] Seja objetivo e responda só o rótulo.';

/** Técnica → grupo cuja marca ela aplica (`null` = marca neutra, sem efeito). */
export const PARETO_BANK_TECH_GROUP: Readonly<Record<string, ParetoBankGroup | null>> = {
  cot: 'grupoA',
  constraints: 'grupoB',
  format: 'grupoC',
  persona: null,
};

/** Efeito plantado default por grupo (p.p.) — metade do +20pp global da V1 por fatia. */
export const PARETO_BANK_EFFECT_PP = 20;
/** n da grade de escala (cenários configurados). */
export const PARETO_BANK_NS = [200, 400] as const;
/** Tamanhos de pool comparados (1 = elitismo clássico, o default). */
export const PARETO_BANK_POOLS = [1, 3, 5] as const;
/** Braços de amostragem de pai (desligada/ligada). */
export const PARETO_BANK_COVERAGE = [false, true] as const;
/** Regimes de efeito plantado. */
export const PARETO_BANK_REGIMES = ['dois-efeitos', 'um-efeito', 'h0'] as const;
export type ParetoRegimeId = (typeof PARETO_BANK_REGIMES)[number];
/** Limite de promoção falsa sob H0 (critério de aceite). */
export const PARETO_BANK_FALSE_PROMOTION_LIMIT = 0.05;
/** Ganho mínimo de descoberta (p.p.) para ligar um arranjo nos perfis (critério). */
export const PARETO_BANK_ENABLE_GAIN_PP = 5;
/** Sessões por célula na grade completa (script). */
export const PARETO_BANK_FULL_SESSIONS = 16;
/** Sessões por célula sob H0 (mais sessões para o limite de 5% pesar). */
export const PARETO_BANK_FULL_SESSIONS_H0 = 40;
/** Prefixo reduzido reproduzido pelo teste (as primeiras N sessões de cada célula). */
export const PARETO_BANK_REDUCED_SESSIONS = 2;

/** Id do cenário `index` (0-based). */
export function paretoBankScenarioId(index: number): string {
  return `${PARETO_BANK_PREFIX}${String(index).padStart(4, '0')}`;
}

/** Resolve o regime de efeito plantado (sobrescrevível por `slices`/`effectByGroup`). */
export function paretoRegimeSpec(
  regime: ParetoRegimeId,
  effectPp: number = PARETO_BANK_EFFECT_PP,
): { slices: ParetoBankGroup[]; effectByGroup: Partial<Record<ParetoBankGroup, number>> } {
  if (regime === 'dois-efeitos') {
    return { slices: ['grupoA', 'grupoB'], effectByGroup: { grupoA: effectPp, grupoB: effectPp } };
  }
  if (regime === 'um-efeito') {
    return { slices: ['grupoA', 'grupoB'], effectByGroup: { grupoA: effectPp } };
  }
  return { slices: ['grupoA', 'grupoB'], effectByGroup: {} };
}

/** Grupo do cenário `index` (cicla pelas fatias). */
export function paretoBankGroupOf(index: number, slices: readonly ParetoBankGroup[]): ParetoBankGroup {
  return slices[index % slices.length];
}

/** Cenários do banco P3: gabarito fechado (`expected` + `labelSet`) e fatia em `dimensionTags`. */
export function paretoBankScenarios(input: {
  n: number;
  slices: readonly ParetoBankGroup[];
  /** Prefixo textual opcional (ex.: "P3-15-3fatias") para não colidir ids em testes. */
  idPrefix?: string;
}): StageSpec[] {
  const prefix = input.idPrefix ?? PARETO_BANK_PREFIX;
  return Array.from({ length: input.n }, (_, i) => {
    const g = paretoBankGroupOf(i, input.slices);
    const id = `${prefix}${String(i).padStart(4, '0')}`;
    return {
      question:
        `Cenário ${id}: classifique a mensagem do cliente do grupo ${g} e responda apenas com o rótulo ` +
        `"${PARETO_BANK_LABELS.expected}" ou "${PARETO_BANK_LABELS.wrong}".`,
      productContext: `Caso sintético ${id} — grupo ${g} do banco P3 (pool de Pareto em escala).`,
      maxTokens: 16,
      reference: PARETO_BANK_LABELS.expected,
      expected: PARETO_BANK_LABELS.expected,
      labelSet: [PARETO_BANK_LABELS.expected, PARETO_BANK_LABELS.wrong],
      dimensionTags: [g],
    };
  });
}

// ---------------------------------------------------------------------------
// Regra do competidor e do reescritor (puras; exportadas para teste direto)
// ---------------------------------------------------------------------------

export interface ParetoBankCompetitorInput {
  scenarioIndex: number;
  slices: readonly ParetoBankGroup[];
  effectByGroup: Partial<Record<ParetoBankGroup, number>>;
  prompt: string;
  seed?: string | number;
  repetition?: number;
  baseAccuracy?: (index: number) => number;
  idPrefix?: string;
}

/** Hash FNV-1a de 32 bits (determinístico, sem Node). */
function hash32(text: string): number {
  let h = 2166136261;
  for (let i = 0; i < text.length; i += 1) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

/** Resposta e probabilidade do competidor P3 para um cenário. */
export function paretoBankCompetitor(input: ParetoBankCompetitorInput): {
  text: string;
  p: number;
  group: ParetoBankGroup;
  base: number;
  effectPp: number;
  correct: boolean;
} {
  const idx = input.scenarioIndex;
  const group = paretoBankGroupOf(idx, input.slices);
  const base = (input.baseAccuracy ?? plantedBaseAccuracy)(idx);
  let effectPp = 0;
  if (input.prompt.includes(PARETO_BANK_MARKS[group])) effectPp += input.effectByGroup[group] ?? 0;
  const p = Math.max(0, Math.min(1, base + effectPp / 100));
  const id = `${input.idPrefix ?? PARETO_BANK_PREFIX}${String(idx).padStart(4, '0')}`;
  const promptHash = sha256(input.prompt);
  const digest = createHash('sha256')
    .update(`${String(input.seed ?? 'p3')}|${id}|${promptHash}|${String(input.repetition ?? 0)}`)
    .digest();
  const u = mulberry32(digest.readUInt32BE(0))();
  const correct = u < p;
  return {
    text: correct ? PARETO_BANK_LABELS.expected : PARETO_BANK_LABELS.wrong,
    p,
    group,
    base,
    effectPp,
    correct,
  };
}

/** Grupos cuja marca aparece no prompt (na ordem do banco). */
export function paretoBankMarksIn(
  prompt: string,
  slices: readonly ParetoBankGroup[],
): ParetoBankGroup[] {
  const grupos = [...new Set(slices)];
  return grupos.filter((g) => prompt.includes(PARETO_BANK_MARKS[g]));
}

/**
 * Reescrita de técnica do banco P3: preserva o prompt do PAI e TROCA só a marca
 * do grupo da técnica pedida (o pai pode trazer marcas de outros grupos — o
 * filho as herda). Técnica neutra preserva o pai e anexa a marca neutra.
 */
export function paretoBankRewriteTechnique(
  parent: string,
  techniqueId: string,
  slices: readonly ParetoBankGroup[],
): string {
  const g = PARETO_BANK_TECH_GROUP[techniqueId] ?? null;
  if (g === null || !slices.includes(g)) {
    // Técnica sem grupo no banco: preserva o pai + marca neutra.
    return parent ? `${parent}\n${PARETO_BANK_NEUTRAL_MARK}` : PARETO_BANK_NEUTRAL_MARK;
  }
  let kept = parent.split(PARETO_BANK_MARKS[g]).join('');
  kept = kept.replace(/[ \t]+\n/g, '\n').replace(/\n{2,}/g, '\n').trim();
  return kept ? `${kept}\n${PARETO_BANK_MARKS[g]}` : PARETO_BANK_MARKS[g];
}

/** Mesma regra de reescrita para o que o variator chama de "técnica" (payload). */
function techniqueOfRewriteRequest(user: string): string {
  const m = /<tecnica id="([^"]+)"/.exec(user);
  if (!m) throw new Error('paretoBank: payload do reescritor sem <tecnica id="…">');
  return m[1];
}

function basePromptOfRewriteRequest(user: string): string {
  const open = '<prompt_base>\n';
  const close = '\n</prompt_base>';
  const start = user.indexOf(open);
  const end = user.lastIndexOf(close);
  if (start < 0 || end < start + open.length) {
    throw new Error('paretoBank: payload do reescritor sem <prompt_base>');
  }
  return user.slice(start + open.length, end);
}

/** Índice do cenário no pedido do competidor (aceita qualquer prefixo P3C-/P3-…). */
function scenarioIndexOfCompetitorRequest(user: string, idPrefix: string): number {
  const re = new RegExp(`${idPrefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(\\d{2,})`);
  const m = re.exec(user);
  if (!m) throw new Error(`paretoBank: pedido do competidor sem cenário ${idPrefix}… no user`);
  return Number(m[1]);
}

// ---------------------------------------------------------------------------
// Gateway falso P3
// ---------------------------------------------------------------------------

export interface ParetoBankLlmOptions {
  seed: string | number;
  slices: readonly ParetoBankGroup[];
  effectByGroup: Partial<Record<ParetoBankGroup, number>>;
  baseAccuracy?: (index: number) => number;
  /** Prefixo do id de cenário (default PARETO_BANK_PREFIX). */
  idPrefix?: string;
}

export interface ParetoBankLlm {
  fake: FakeOpenRouter;
  /** Total de chamadas de chat (reescritor + competidor). */
  totalCalls(): number;
  rewriterCalls(): number;
  competitorCalls(): number;
  /** Marcas do PAI vista em cada chamada do reescritor (para diagnóstico). */
  parentMarkSets(): ParetoBankGroup[][];
  /** Marcas do prompt gerado em cada chamada do reescritor. */
  generatedMarkSets(): ParetoBankGroup[][];
  requests(): FakeRequest[];
}

/** Cria o gateway falso P3 (mesmo contrato do V1/P2; reescritor preserva marcas do pai). */
export function createParetoBankLlm(options: ParetoBankLlmOptions): ParetoBankLlm {
  const idPrefix = options.idPrefix ?? PARETO_BANK_PREFIX;
  const repetitions = new Map<string, number>();
  const seenRequests: FakeRequest[] = [];
  const parentMarks: ParetoBankGroup[][] = [];
  const generatedMarks: ParetoBankGroup[][] = [];
  let rewriterCalls = 0;
  let competitorCalls = 0;

  const chat = (req: FakeRequest): FakeChatReply => {
    seenRequests.push(req);
    if (req.model === PARETO_BANK_MODELS.optimizer) {
      rewriterCalls += 1;
      const tecnica = techniqueOfRewriteRequest(req.user);
      const parent = basePromptOfRewriteRequest(req.user);
      parentMarks.push(paretoBankMarksIn(parent, options.slices));
      const out = paretoBankRewriteTechnique(parent, tecnica, options.slices);
      generatedMarks.push(paretoBankMarksIn(out, options.slices));
      return { text: out };
    }
    if (req.model === PARETO_BANK_MODELS.contestant) {
      competitorCalls += 1;
      const scenarioIndex = scenarioIndexOfCompetitorRequest(req.user, idPrefix);
      const prompt = req.system;
      const key = `${idPrefix}${scenarioIndex}|${sha256(prompt)}`;
      const repetition = repetitions.get(key) ?? 0;
      repetitions.set(key, repetition + 1);
      const { text } = paretoBankCompetitor({
        scenarioIndex,
        slices: options.slices,
        effectByGroup: options.effectByGroup,
        prompt,
        seed: options.seed,
        repetition,
        ...(options.baseAccuracy ? { baseAccuracy: options.baseAccuracy } : {}),
        idPrefix,
      });
      return { text };
    }
    throw new Error(
      `paretoBank: pedido inesperado ao gateway (model=${req.model || '?'}, path=${req.path}) — ` +
        'o banco P3 só espera competidor e reescritor (juiz/gabarito/duelo devem ser dispensados).',
    );
  };

  const catalog = Object.values(PARETO_BANK_MODELS).map((id) => catalogItem(id, 1e-6, 2e-6));
  const fake = fakeOpenRouter({ catalog, chat });

  return {
    fake,
    totalCalls: () => rewriterCalls + competitorCalls,
    rewriterCalls: () => rewriterCalls,
    competitorCalls: () => competitorCalls,
    parentMarkSets: () => parentMarks,
    generatedMarkSets: () => generatedMarks,
    requests: () => seenRequests,
  };
}

/** Hash FNV-1a de string → uuid determinístico `8-4-4-4-12` (id seguro de sessão). */
export function paretoSessionUuid(salt: string): string {
  const h = sha256(`pb-p3-session:${salt}`);
  const a = h.slice(0, 8);
  const b = h.slice(8, 12);
  const c = `4${h.slice(13, 16)}`;
  const d = `8${h.slice(17, 20)}`;
  const e = h.slice(20, 32);
  return `${a}-${b}-${c}-${d}-${e}`;
}

// ---------------------------------------------------------------------------
// Config e sessão plantada
// ---------------------------------------------------------------------------

export interface ParetoBankScenarioInput {
  n: number;
  slices: readonly ParetoBankGroup[];
  /** Efeito (p.p.) por grupo; grupos ausentes = 0. */
  effectByGroup: Partial<Record<ParetoBankGroup, number>>;
  /** Tamanho do pool (1 = elitismo). */
  pool: number;
  /** Amostragem de pai ∝ cobertura (só age com fatias múltiplas e n ≥ 20). */
  coverage: boolean;
  iterations?: number;
  holdoutRatio?: number;
  baseAccuracy?: (index: number) => number;
  idPrefix?: string;
}

/** Config de treino do banco P3 (o mesmo desenho da V1; pool/cobertura variam por célula). */
export function paretoBankTrainingConfig(input: ParetoBankScenarioInput): TrainingConfig {
  return {
    mode: 'training',
    theme: 'classificação plantada do pool de Pareto',
    stages: input.n,
    customStages: paretoBankScenarios({
      n: input.n,
      slices: input.slices,
      ...(input.idPrefix ? { idPrefix: input.idPrefix } : {}),
    }),
    datagenModelId: PARETO_BANK_MODELS.datagen,
    judgeModelIds: [PARETO_BANK_MODELS.judge],
    referenceModelId: PARETO_BANK_MODELS.reference,
    referenceJudging: true,
    contestantModelId: PARETO_BANK_MODELS.contestant,
    optimizerModelId: PARETO_BANK_MODELS.optimizer,
    basePrompt: PARETO_BANK_BASE_PROMPT,
    promptOptimization: true,
    techniqueIds: [...PARETO_BANK_TECHNIQUES],
    iterations: input.iterations ?? 3,
    patience: 2,
    holdoutRatio: input.holdoutRatio ?? 0.3,
    duels: false,
    judgeEngine: 'llm',
    timeoutMs: 5_000,
    paretoPool: input.pool,
    paretoCoverageSampling: input.coverage,
  } as TrainingConfig;
}

/** Sessão: a mesma sessão indexada para todos os arranjos (salt não inclui pool/cobertura). */
export function paretoBankSalt(
  seed: number,
  key: { regime: ParetoRegimeId | string; n: number },
  sessionIndex: number,
): string {
  return `pareto-bench:${seed}:${key.regime}:n${key.n}:s${String(sessionIndex).padStart(4, '0')}`;
}

/** Célula da grade P3. */
export interface ParetoCell {
  regime: ParetoRegimeId;
  n: number;
  pool: number;
  coverage: boolean;
}

export function paretoBenchGrid(): ParetoCell[] {
  const out: ParetoCell[] = [];
  for (const regime of PARETO_BANK_REGIMES) {
    for (const n of PARETO_BANK_NS) {
      for (const pool of PARETO_BANK_POOLS) {
        for (const coverage of PARETO_BANK_COVERAGE) out.push({ regime, n, pool, coverage });
      }
    }
  }
  return out;
}

export function paretoCellKey(cell: ParetoCell): string {
  return `${cell.regime}-n${cell.n}-p${cell.pool}-${cell.coverage ? 'cov' : 'rodizio'}`;
}

export interface ParetoSessionOptions {
  regime: ParetoRegimeId;
  n: number;
  pool: number;
  coverage: boolean;
  sessionIndex: number;
  seed?: number;
  effectPp?: number;
  iterations?: number;
  /** Sobrescreve o regime (ex.: n = 15 com 3 fatias; fatia única). */
  slices?: readonly ParetoBankGroup[];
  effectByGroup?: Partial<Record<ParetoBankGroup, number>>;
  baseAccuracy?: (index: number) => number;
  holdoutRatio?: number;
  idPrefix?: string;
  /** Chave de salt própria (células fora da grade; default = regime/n). */
  saltKey?: { regime: string; n: number };
}

/** Métricas de UMA sessão P3 (booleans/contadores crus; a célula agrega). */
export interface ParetoSessionMetrics {
  /** Promoveu variante com TODOS os grupos úteis (o "prompt completo"). */
  descoberta: boolean;
  /** Promoveu variante com AO MENOS UM grupo útil. */
  descobertaParcial: boolean;
  /** Promoveu variante SEM nenhum grupo útil (= promoção falsa sob H0). */
  promovidaNula: boolean;
  /** O campeão final carrega todos os grupos úteis. */
  campeaoFinalCerto: boolean;
  /** Iteração (1-based) da primeira promoção com todos os grupos úteis; null se não descobriu. */
  iteracaoDescoberta: number | null;
  /** Iteração (1-based) da primeira promoção com ao menos um grupo útil; null se não houve. */
  iteracaoDescobertaParcial: number | null;
  promocoes: number;
  iteracoesExecutadas: number;
  chamadas: number;
  chamadasReescritor: number;
  chamadasCompetidor: number;
  /** Tamanho do pool no fim da sessão (0 sob elitismo ou sem promoção). */
  poolTamanho: number;
  poolIds: string[];
  /** Marcas de cada entrada do pool, inferidas da linhagem da iteração (`it-N`). */
  poolMarks: ParetoBankGroup[][];
  /** true quando o pool tem ≥ 2 candidatos e cobre TODOS os grupos úteis. */
  poolDoisCandidatos: boolean;
  paretoMode: 'pareto' | 'elitismo';
  paretoN: number;
  paretoFront: number;
  paretoPares: number;
  noiseAlert: boolean;
  convergencia: string | null;
  holdoutSkipReason: string | null;
}

export interface ParetoSessionResult {
  record: SessionRecord;
  metrics: ParetoSessionMetrics;
  llm: {
    totalCalls: number;
    rewriterCalls: number;
    competitorCalls: number;
    parentMarkSets: ParetoBankGroup[][];
    generatedMarkSets: ParetoBankGroup[][];
  };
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

/** Métricas de uma sessão terminada (exportada para os testes diretos). */
export function paretoSessionMetricsOf(
  record: SessionRecord,
  opts: {
    usefulGroups: readonly ParetoBankGroup[];
    slices: readonly ParetoBankGroup[];
    chamadas: number;
    chamadasReescritor: number;
    chamadasCompetidor: number;
  },
): ParetoSessionMetrics {
  const summaries = record.bestPromptByIteration ?? [];
  const useful = [...new Set(opts.usefulGroups)];
  const marksOf = (prompt: string): ParetoBankGroup[] => paretoBankMarksIn(prompt, opts.slices);
  let promocoes = 0;
  let descoberta = false;
  let descobertaParcial = false;
  let promovidaNula = false;
  let iteracaoDescoberta: number | null = null;
  let iteracaoDescobertaParcial: number | null = null;
  for (const summary of summaries) {
    if (summary.gate?.decision !== 'promoted') continue;
    promocoes += 1;
    const marks = marksOf(summary.systemPrompt);
    const temTodos = useful.length > 0 && useful.every((g) => marks.includes(g));
    const temAlgum = useful.some((g) => marks.includes(g));
    if (temTodos) {
      descoberta = true;
      if (iteracaoDescoberta === null) iteracaoDescoberta = summary.iteration + 1;
    }
    if (temAlgum) {
      descobertaParcial = true;
      if (iteracaoDescobertaParcial === null) iteracaoDescobertaParcial = summary.iteration + 1;
    } else {
      // Sem grupo útil no prompt promovido: nula (sob H0, TODA promoção é nula).
      promovidaNula = true;
    }
  }
  const campeaoFinal = summaries.length ? summaries[summaries.length - 1].systemPrompt : '';
  const marksFinal = marksOf(campeaoFinal);
  const campeaoFinalCerto = useful.length > 0 && useful.every((g) => marksFinal.includes(g));
  const pool = record.pool ?? [];
  const poolMarks: ParetoBankGroup[][] = pool.map((entry) => {
    const m = /^it-(\d+)$/.exec(entry.id);
    const it = m ? Number(m[1]) : -1;
    const summary = summaries.find((s) => s.iteration === it);
    return summary ? marksOf(summary.systemPrompt) : [];
  });
  const uniao = new Set(poolMarks.flat());
  const poolDoisCandidatos = useful.length > 0 && pool.length >= 2 && useful.every((g) => uniao.has(g));
  const pareto = record.paretoMetrics;
  return {
    descoberta,
    descobertaParcial,
    promovidaNula,
    campeaoFinalCerto,
    iteracaoDescoberta,
    iteracaoDescobertaParcial,
    promocoes,
    iteracoesExecutadas: summaries.length,
    chamadas: opts.chamadas,
    chamadasReescritor: opts.chamadasReescritor,
    chamadasCompetidor: opts.chamadasCompetidor,
    poolTamanho: pool.length,
    poolIds: pool.map((e) => e.id),
    poolMarks,
    poolDoisCandidatos,
    paretoMode: pareto?.mode ?? 'elitismo',
    paretoN: pareto?.n ?? 0,
    paretoFront: pareto?.frontSize ?? 0,
    paretoPares: pareto?.nonDominatedPairFraction ?? 0,
    noiseAlert: pareto?.noiseAlert === true,
    convergencia: record.convergenceReason ?? null,
    holdoutSkipReason: record.holdoutSkipReason ?? null,
  };
}

/**
 * Roda UMA sessão P3 de ponta a ponta (trainer → variator → orchestrator contra
 * o gateway falso P3). O data-dir corrente é usado (`setDataDir`); em teste a
 * persistência é trocada por stub, no script cada worker usa um dir temporário.
 */
export async function runParetoBankSession(opts: ParetoSessionOptions): Promise<ParetoSessionResult> {
  const seed = opts.seed ?? PARETO_BANK_SEED;
  const spec = paretoRegimeSpec(opts.regime, opts.effectPp);
  const slices = opts.slices ?? spec.slices;
  const effectByGroup = opts.effectByGroup ?? spec.effectByGroup;
  const usefulGroups = [...new Set(slices)].filter((g) => (effectByGroup[g] ?? 0) > 0);
  const salt = paretoBankSalt(seed, opts.saltKey ?? { regime: opts.regime, n: opts.n }, opts.sessionIndex);
  const sessionId = paretoSessionUuid(salt);
  const llm = createParetoBankLlm({
    seed: salt,
    slices,
    effectByGroup,
    ...(opts.baseAccuracy ? { baseAccuracy: opts.baseAccuracy } : {}),
    ...(opts.idPrefix ? { idPrefix: opts.idPrefix } : {}),
  });
  const gateway: OpenRouterGateway = createGateway({ fetch: llm.fake.fetch, sleep: noSleep });
  const prevGateway = setDefaultGateway(gateway);
  const logs: string[] = [];
  const orig = { log: console.log, warn: console.warn, error: console.error };
  const capture = (...args: unknown[]): void => {
    logs.push(args.map(brief).join(' '));
  };
  console.log = capture;
  console.warn = capture;
  console.error = capture;
  try {
    const config = paretoBankTrainingConfig({
      n: opts.n,
      slices,
      effectByGroup,
      pool: opts.pool,
      coverage: opts.coverage,
      ...(opts.iterations !== undefined ? { iterations: opts.iterations } : {}),
      ...(opts.holdoutRatio !== undefined ? { holdoutRatio: opts.holdoutRatio } : {}),
      ...(opts.baseAccuracy ? { baseAccuracy: opts.baseAccuracy } : {}),
      ...(opts.idPrefix ? { idPrefix: opts.idPrefix } : {}),
    });
    const record = await withFixedFirstUuid(sessionId, () =>
      trainToCompletion(config, 'sk-or-v1-fake-key-p3-pareto-000000000000'),
    );
    if (record.status !== 'finished') {
      const tail = logs.slice(-12).join('\n');
      throw new Error(
        `banco P3: sessão ${salt} terminou com status ${record.status}` +
          `${record.error ? ` (${record.error})` : ''}${tail ? `\n--- log do motor ---\n${tail}` : ''}`,
      );
    }
    const metrics = paretoSessionMetricsOf(record, {
      usefulGroups,
      slices,
      chamadas: llm.totalCalls(),
      chamadasReescritor: llm.rewriterCalls(),
      chamadasCompetidor: llm.competitorCalls(),
    });
    return {
      record,
      metrics,
      llm: {
        totalCalls: llm.totalCalls(),
        rewriterCalls: llm.rewriterCalls(),
        competitorCalls: llm.competitorCalls(),
        parentMarkSets: llm.parentMarkSets(),
        generatedMarkSets: llm.generatedMarkSets(),
      },
      logs,
    };
  } finally {
    setDefaultGateway(prevGateway);
    console.log = orig.log;
    console.warn = orig.warn;
    console.error = orig.error;
  }
}

// ---------------------------------------------------------------------------
// Agregação por célula e linha de base
// ---------------------------------------------------------------------------

export interface ParetoCellMetrics extends ParetoCell {
  sessions: number;
  /** Chance de promover o "prompt completo" (todos os grupos úteis). */
  descoberta: number;
  /** Chance de promover ao menos um grupo útil. */
  descobertaParcial: number;
  /** Chance de promover variante sem efeito (promoção falsa sob H0). */
  promocaoFalsa: number;
  campeaoFinalCerto: number;
  iteracoesAteDescoberta: number | null;
  iteracoesAteDescobertaMediana: number | null;
  chamadas: number;
  chamadasReescritor: number;
  chamadasCompetidor: number;
  iteracoesExecutadas: number;
  /** Média/máximo de entradas no pool (0 = elitismo/sem promoção). */
  poolMedio: number;
  poolMax: number;
  /** Fração de sessões em que o pool guardou ≥ 2 candidatos cobrindo todos os grupos úteis. */
  poolDoisCandidatos: number;
  /** Sessões com alerta de ruído do front (n < 20 e pares não dominados > 60%). */
  alertasRuido: number;
  leitura: string;
}

export function round4(x: number): number {
  return Math.round((x + Number.EPSILON) * 10_000) / 10_000;
}

function median(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

/** Leitura determinística de uma célula P3 (texto curto para o fixture). */
export function leituraPareto(cell: ParetoCell, m: Omit<ParetoCellMetrics, keyof ParetoCell | 'leitura'>): string {
  const partes: string[] = [];
  if (cell.regime === 'h0') {
    const ok = m.promocaoFalsa <= PARETO_BANK_FALSE_PROMOTION_LIMIT;
    partes.push(
      `H0: promoção falsa ${(m.promocaoFalsa * 100).toFixed(1)}% ${ok ? '≤' : 'ACIMA DE'} 5% (n=${m.sessions})`,
    );
  } else {
    partes.push(
      `descoberta ${(m.descoberta * 100).toFixed(1)}% (parcial ${(m.descobertaParcial * 100).toFixed(1)}%), ` +
        `promoção nula ${(m.promocaoFalsa * 100).toFixed(1)}%`,
    );
  }
  partes.push(
    `custo ${m.chamadas.toFixed(1)} chamadas/sessão (${m.chamadasReescritor.toFixed(1)} reescritor + ` +
      `${m.chamadasCompetidor.toFixed(1)} competidor)`,
  );
  partes.push(`pool médio ${m.poolMedio.toFixed(2)} (máx ${m.poolMax})`);
  return partes.join('; ');
}

/** Agrega as métricas de sessões de uma mesma célula. */
export function aggregateParetoCell(cell: ParetoCell, sessions: readonly ParetoSessionMetrics[]): ParetoCellMetrics {
  const total = sessions.length;
  const rate = (pred: (m: ParetoSessionMetrics) => boolean): number =>
    total === 0 ? 0 : sessions.filter(pred).length / total;
  const mean = (pick: (m: ParetoSessionMetrics) => number): number =>
    total === 0 ? 0 : sessions.reduce((s, m) => s + pick(m), 0) / total;
  const descobertas = sessions.map((m) => m.iteracaoDescoberta).filter((v): v is number => v !== null);
  const base = {
    sessions: total,
    descoberta: round4(rate((m) => m.descoberta)),
    descobertaParcial: round4(rate((m) => m.descobertaParcial)),
    promocaoFalsa: round4(rate((m) => m.promovidaNula)),
    campeaoFinalCerto: round4(rate((m) => m.campeaoFinalCerto)),
    iteracoesAteDescoberta: descobertas.length ? round4(descobertas.reduce((a, b) => a + b, 0) / descobertas.length) : null,
    iteracoesAteDescobertaMediana: median(descobertas) === null ? null : round4(median(descobertas)!),
    chamadas: round4(mean((m) => m.chamadas)),
    chamadasReescritor: round4(mean((m) => m.chamadasReescritor)),
    chamadasCompetidor: round4(mean((m) => m.chamadasCompetidor)),
    iteracoesExecutadas: round4(mean((m) => m.iteracoesExecutadas)),
    poolMedio: round4(mean((m) => m.poolTamanho)),
    poolMax: sessions.length ? Math.max(...sessions.map((m) => m.poolTamanho)) : 0,
    poolDoisCandidatos: round4(rate((m) => m.poolDoisCandidatos)),
    alertasRuido: sessions.filter((m) => m.noiseAlert).length,
  };
  return { ...cell, ...base, leitura: leituraPareto(cell, base) };
}

export interface ParetoBenchOptions {
  sessionsPerCell?: number;
  sessionsH0?: number;
  reducedSessions?: number;
  seed?: number;
  cells?: readonly ParetoCell[];
  /** Diretório de dados (default: temporário criado/removido pelo runner). */
  dataDir?: string;
  onSession?: (info: { cell: ParetoCell; sessionIndex: number; sessions: number }) => void;
}

export interface ParetoBenchResult {
  seed: number;
  sessionsPerCell: number;
  sessionsH0: number;
  reducedSessions: number;
  cells: ParetoCellMetrics[];
  reduced: ParetoCellMetrics[];
}

/** Sessões por célula: H0 usa mais sessões (limite de 5% pesa mais). */
export function sessionsForCell(cell: ParetoCell, opts: { sessionsPerCell?: number; sessionsH0?: number } = {}): number {
  if (cell.regime === 'h0') return Math.max(1, Math.floor(opts.sessionsH0 ?? PARETO_BANK_FULL_SESSIONS_H0));
  return Math.max(1, Math.floor(opts.sessionsPerCell ?? PARETO_BANK_FULL_SESSIONS));
}

/**
 * Roda a grade P3 (ou um subconjunto) com sessões reais de `train`. Determinístico:
 * mesma seed + mesmos parâmetros ⇒ mesmos números e mesmo JSON.
 */
export async function runParetoBench(opts: ParetoBenchOptions = {}): Promise<ParetoBenchResult> {
  const sessionsPerCell = Math.max(1, Math.floor(opts.sessionsPerCell ?? PARETO_BANK_FULL_SESSIONS));
  const sessionsH0 = Math.max(1, Math.floor(opts.sessionsH0 ?? PARETO_BANK_FULL_SESSIONS_H0));
  const seed = opts.seed ?? PARETO_BANK_SEED;
  const cells = opts.cells ?? paretoBenchGrid();
  const reducedSessions =
    opts.reducedSessions && opts.reducedSessions > 0
      ? Math.max(1, Math.floor(opts.reducedSessions))
      : 0;
  const ownDataDir = !opts.dataDir;
  const dataDir = opts.dataDir ?? mkdtempSync(join(tmpdir(), 'pb-p3-pareto-'));
  const prevDataDir = getDataDir();
  setDataDir(dataDir);
  try {
    const full: ParetoCellMetrics[] = [];
    const reduced: ParetoCellMetrics[] = [];
    for (const cell of cells) {
      const sessions = sessionsForCell(cell, { sessionsPerCell, sessionsH0 });
      const metrics: ParetoSessionMetrics[] = [];
      for (let s = 0; s < sessions; s += 1) {
        opts.onSession?.({ cell, sessionIndex: s, sessions });
        const result = await runParetoBankSession({
          regime: cell.regime,
          n: cell.n,
          pool: cell.pool,
          coverage: cell.coverage,
          sessionIndex: s,
          seed,
        });
        metrics.push(result.metrics);
      }
      full.push(aggregateParetoCell(cell, metrics));
      if (reducedSessions > 0) {
        reduced.push(aggregateParetoCell(cell, metrics.slice(0, Math.min(reducedSessions, metrics.length))));
      }
    }
    return { seed, sessionsPerCell, sessionsH0, reducedSessions, cells: full, reduced };
  } finally {
    setDataDir(prevDataDir);
    if (ownDataDir) rmSync(dataDir, { recursive: true, force: true });
  }
}

export function serializeParetoBenchResult(result: ParetoBenchResult): string {
  return JSON.stringify(result, null, 2);
}

// ---------------------------------------------------------------------------
// Decisão P3 — regra pré-registrada sobre os números medidos
// ---------------------------------------------------------------------------

export interface ParetoDecisionComparison {
  regime: ParetoRegimeId;
  n: number;
  pool: number;
  coverage: boolean;
  descoberta: number;
  baseDescoberta: number;
  deltaDescobertaPp: number;
  promocaoFalsa: number;
  basePromocaoFalsa: number;
  deltaPromocaoFalsaPp: number;
  chamadas: number;
  baseChamadas: number;
  deltaChamadas: number;
  elegivel: boolean;
}

export interface ParetoDecision {
  ligar: boolean;
  arranjo: { pool: number; coverage: boolean } | null;
  /** Texto PT-BR com os números que fundamentam a decisão. */
  motivo: string;
  /** Critério aplicado (pré-registrado). */
  criterio: string;
  comparacoes: ParetoDecisionComparison[];
}

/**
 * Decide se algum arranjo liga nos perfis `rigoroso`/`exaustivo`:
 *   • elegível = melhora a descoberta em ≥ 5 p.p. (nos DOIS regimes com efeito e
 *     em n = 200 E n = 400, contra o default pool 1 sem cobertura) E não eleva a
 *     promoção falsa (δ ≤ 0 em cada célula com efeito e ≤ 5% sob H0);
 *   • ainda exige H0 ≤ 5% em TODOS os arranjos (critério de aceite).
 * Se nenhum arranjo for elegível, o default (pool 1) fica e a decisão é NÃO ligar.
 */
export function decideParetoArranjo(result: ParetoBenchResult): ParetoDecision {
  const find = (regime: ParetoRegimeId, n: number, pool: number, coverage: boolean): ParetoCellMetrics | undefined =>
    result.cells.find((c) => c.regime === regime && c.n === n && c.pool === pool && c.coverage === coverage);
  const h0Cells = result.cells.filter((c) => c.regime === 'h0');
  const h0Max = h0Cells.reduce((mx, c) => Math.max(mx, c.promocaoFalsa), 0);
  const h0Ok = h0Max <= PARETO_BANK_FALSE_PROMOTION_LIMIT;

  const comparacoes: ParetoDecisionComparison[] = [];
  for (const regime of ['dois-efeitos', 'um-efeito'] as const) {
    for (const n of PARETO_BANK_NS) {
      const base = find(regime, n, 1, false);
      if (!base) continue;
      for (const pool of PARETO_BANK_POOLS) {
        for (const coverage of PARETO_BANK_COVERAGE) {
          if (pool === 1 && !coverage) continue; // é a própria linha de base
          const cell = find(regime, n, pool, coverage);
          if (!cell) continue;
          const deltaDescobertaPp = Number((((cell.descoberta - base.descoberta) * 100)).toFixed(2));
          const deltaPromocaoFalsaPp = Number((((cell.promocaoFalsa - base.promocaoFalsa) * 100)).toFixed(2));
          const deltaChamadas = Number((cell.chamadas - base.chamadas).toFixed(2));
          comparacoes.push({
            regime,
            n,
            pool,
            coverage,
            descoberta: cell.descoberta,
            baseDescoberta: base.descoberta,
            deltaDescobertaPp,
            promocaoFalsa: cell.promocaoFalsa,
            basePromocaoFalsa: base.promocaoFalsa,
            deltaPromocaoFalsaPp,
            chamadas: cell.chamadas,
            baseChamadas: base.chamadas,
            deltaChamadas,
            elegivel: false,
          });
        }
      }
    }
  }

  // Elegibilidade por arranjo: melhora ≥ 5 p.p. em TODOS os (regime, n) com efeito
  // e não eleva a promoção falsa em nenhum deles; H0 ≤ 5% em todos os arranjos.
  const arranjos = [] as { pool: number; coverage: boolean; ok: boolean }[];
  for (const pool of PARETO_BANK_POOLS) {
    for (const coverage of PARETO_BANK_COVERAGE) {
      if (pool === 1 && !coverage) continue;
      const rows = comparacoes.filter((c) => c.pool === pool && c.coverage === coverage);
      const ok =
        h0Ok &&
        rows.length === 4 &&
        rows.every((r) => r.deltaDescobertaPp >= PARETO_BANK_ENABLE_GAIN_PP && r.deltaPromocaoFalsaPp <= 0);
      for (const r of rows) r.elegivel = ok;
      arranjos.push({ pool, coverage, ok });
    }
  }

  const vencedor = arranjos.find((a) => a.ok);
  const dois400 = find('dois-efeitos', 400, 1, false);
  const baseTxt = dois400
    ? `dois-efeitos/n=400 no default (pool 1, sem cobertura): descoberta ${(dois400.descoberta * 100).toFixed(1)}%, custo ${dois400.chamadas.toFixed(1)} chamadas/sessão`
    : 'célula dois-efeitos/n=400/pool1 ausente';
  const melhor = [...comparacoes].sort((a, b) => b.deltaDescobertaPp - a.deltaDescobertaPp)[0];
  const h0Txt = h0Cells.length
    ? `H0: promoção falsa máxima ${(h0Max * 100).toFixed(1)}% em ${h0Cells.length} célula(s) (limite 5%; ${h0Ok ? 'ok' : 'ACIMA'})`
    : 'H0 ausente';
  const motivo = vencedor
    ? `LIGAR pool ${vencedor.pool}${vencedor.coverage ? ' com amostragem ∝ cobertura' : ' sem cobertura'} em rigoroso/exaustivo — ` +
      `ganho ≥ ${PARETO_BANK_ENABLE_GAIN_PP} p.p. em todos os regimes/n com efeito sem elevar promoção falsa; ${baseTxt}; ${h0Txt}.`
    : `NÃO ligar (default pool 1 permanece) — nenhum arranjo melhorou a descoberta em ≥ ${PARETO_BANK_ENABLE_GAIN_PP} p.p. ` +
      `em todos os regimes/n com efeito sem elevar a promoção falsa; maior ganho observado: ` +
      `${melhor ? `+${melhor.deltaDescobertaPp.toFixed(1)} p.p. (${melhor.regime}/n=${melhor.n}/pool ${melhor.pool}${melhor.coverage ? '+cobertura' : ''})` : 'n/d'}; ` +
      `${baseTxt}; ${h0Txt}.`;
  return {
    ligar: Boolean(vencedor),
    arranjo: vencedor ? { pool: vencedor.pool, coverage: vencedor.coverage } : null,
    motivo,
    criterio:
      `elegível se Δdescoberta ≥ ${PARETO_BANK_ENABLE_GAIN_PP} p.p. em (dois-efeitos, um-efeito) × (n=200, n=400) contra pool 1 sem cobertura, ` +
      'Δpromoção falsa ≤ 0 em todas essas células e H0 ≤ 5% em todos os arranjos testados',
    comparacoes,
  };
}

/** Agrega as métricas + decisão + leitura no documento do fixture. */
export function baselineFromParetoResult(result: ParetoBenchResult): Record<string, unknown> {
  const decisao = decideParetoArranjo(result);
  return {
    versao: 1,
    seed: result.seed,
    grade: {
      regimes: [...PARETO_BANK_REGIMES],
      n: [...PARETO_BANK_NS],
      pool: [...PARETO_BANK_POOLS],
      cobertura: [...PARETO_BANK_COVERAGE],
      sessoesPorCelula: result.sessionsPerCell,
      sessoesH0: result.sessionsH0,
      sessoesReduzido: result.reducedSessions,
    },
    efeitoPorGrupoPp: PARETO_BANK_EFFECT_PP,
    grupos: [...PARETO_BANK_GROUPS],
    tecnicas: Object.fromEntries(Object.entries(PARETO_BANK_TECH_GROUP).map(([k, v]) => [k, v])),
    celulas: result.cells,
    reduzido: result.reduced,
    decisao,
    leitura: decisao.motivo,
  };
}

/** Lê o fixture e devolve as células (usado pelos testes). */
export interface ParetoBaselineDoc {
  versao: number;
  seed: number;
  grade: {
    regimes: string[];
    n: number[];
    pool: number[];
    cobertura: boolean[];
    sessoesPorCelula: number;
    sessoesH0: number;
    sessoesReduzido: number;
  };
  efeitoPorGrupoPp: number;
  grupos: string[];
  tecnicas: Record<string, string | null>;
  celulas: ParetoCellMetrics[];
  reduzido: ParetoCellMetrics[];
  decisao: ParetoDecision;
  leitura: string;
}

export function findParetoCell<T extends { regime: string; n: number; pool: number; coverage: boolean }>(
  cells: readonly T[],
  regime: ParetoRegimeId,
  n: number,
  pool: number,
  coverage: boolean,
): T {
  const c = cells.find((x) => x.regime === regime && x.n === n && x.pool === pool && x.coverage === coverage);
  if (!c) throw new Error(`célula P3 ausente: ${regime}/n=${n}/pool=${pool}/coverage=${coverage}`);
  return c;
}
