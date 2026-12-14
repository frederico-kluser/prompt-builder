// E5 — ESTIMADOR COM OURO PARCIAL (PPI++).
//
// O caso comum do dado real: MUITAS entradas, POUCAS com resposta. O juiz dá
// um veredito em todos os cenários; nas poucas com ouro (`expected`) o veredito
// verdadeiro é conhecido. O PPI++ (arXiv 2311.01453) combina os dois:
//
//   clássica  = média de Y nos itens com ouro (n de N)
//   corrigida = clássica + λ · (média do juiz em TODOS − média do juiz nos rotulados)
//   λ         = Cov(Y, f) / ((1 + n/N) · Var(f))     (λ = 0 ⇒ a clássica)
//
// λ é o valor que minimiza a variância assintótica do estimador; com λ = 0 ele
// nunca é pior que a média clássica. O intervalo sai por bootstrap PERCENTIL
// PAREADO POR CENÁRIO (os mesmos cenários reamostrados para todos os
// competidores e para o clássico/corrigido/só-juiz) — assim a comparação entre
// os estimadores é emparelhada.
//
// Condição dura: as rotuladas têm de ser amostra ALEATÓRIA do mesmo conjunto
// (sem isso a cobertura de um IC de 90% caiu a 0,24 — arXiv 2403.07008). A
// origem do ouro mora no perfil da biblioteca (`goldSampling`): `random` (com
// o sorteio gravado por `library gold sample`) habilita o estimador;
// `convenience` (ou ausência de sorteio) desliga, com aviso explícito.
// Abaixo de ~0,85 de acerto do juiz o estimador não compensa
// (arXiv 2511.21140), e com menos de 30 itens com ouro o intervalo seria
// fantasia: nesses casos o bloco reporta SÓ a clássica, com o motivo.
//
// Definições deste produto (linkadas ao J8):
//   • OURO = cenário com `expected` (o único Y determinístico — `matchExpected`
//     — e o único que a sombra do juiz audita). Itens com só `reference`
//     humana ficam FORA do PPI: o veredito deles é contra a referência humana,
//     um procedimento diferente do dos itens sem ouro;
//   • f nos itens COM ouro vem da sombra `pipeline` (J8), taxa 1, com
//     gabarito de IA + juiz — o MESMO procedimento dos itens sem ouro (que são
//     julgados contra gabarito de IA como um cenário gerado);
//   • os itens sem ouro (sem `expected` nem `reference`) entram em N com o
//     veredito REAL do juiz.
//
// Puro e determinístico (seed fixa do bootstrap): fonte única do Node e da SPA
// pelo shim `web/src/engine/ppi.ts`.

import { mulberry32, VERDICT_SCORE } from '../stats.js';
import type {
  LibraryGoldConfig,
  PpiBlock,
  PpiContestantEstimate,
  PpiEstimateInterval,
  PpiEstimatePoint,
  PpiPairwiseEstimate,
  PpiStatus,
  Verdict,
} from '../types.js';

// ---------------------------------------------------------------------------
// Constantes do contrato
// ---------------------------------------------------------------------------

/** Mínimo de itens com ouro para o estimador valer (abaixo: só a clássica). */
export const PPI_MIN_LABELED = 30;
/** Piso de acerto do juiz na sombra para o estimador compensar. */
export const PPI_MIN_JUDGE_ACCURACY = 0.85;
/** Nível do IC do bootstrap (95%). */
export const PPI_CI_LEVEL = 0.95;
/** Reamostragens default do bootstrap (mesmo seed ⇒ mesmo intervalo). */
export const PPI_BOOTSTRAP_RESAMPLES = 400;
/** Semente default do bootstrap — determinística, como o resto do repo. */
export const PPI_BOOTSTRAP_SEED = 1337;

/** Código estável da recusa de `sampling.estimator: 'ppi'` no treino. */
export const ESTIMATOR_TRAINING_CODE = 'config.estimator_training_only';
/** Mensagem PT-BR única da recusa no treino (CLI, MCP, HTTP e SPA citam o mesmo texto). */
export const ESTIMATOR_TRAINING_MESSAGE =
  '"sampling.estimator": "ppi" não vale no modo training: o gate de promoção usa só itens com ouro ' +
  '(a nota clássica), nunca o estimador com ouro parcial.';
/** Dica da recusa no treino. */
export const ESTIMATOR_TRAINING_HINT =
  'Remova `sampling.estimator` (ou use "classic") no treino; o PPI++ existe para compare e vary.';

/** `sampling.estimator: 'ppi'` pedido num modo que aceita o estimador (compare/vary)? */
export function ppiRequested(mode: unknown, sampling: unknown): boolean {
  if (mode === 'training') return false;
  if (!sampling || typeof sampling !== 'object' || Array.isArray(sampling)) return false;
  return (sampling as { estimator?: unknown }).estimator === 'ppi';
}

/**
 * Recusa de `sampling.estimator: 'ppi'` no treino (exit 3). `undefined` = sem
 * recusa. A mesma função é chamada pelos parsers de arquivo/run e pelo
 * schema (para as rotas HTTP).
 */
export function estimatorIssue(
  mode: unknown,
  sampling: unknown,
): { code: string; message: string; hint: string } | undefined {
  if (!sampling || typeof sampling !== 'object' || Array.isArray(sampling)) return undefined;
  if ((sampling as { estimator?: unknown }).estimator !== 'ppi') return undefined;
  if (mode === 'compare' || mode === 'variation') return undefined;
  return { code: ESTIMATOR_TRAINING_CODE, message: ESTIMATOR_TRAINING_MESSAGE, hint: ESTIMATOR_TRAINING_HINT };
}

/**
 * As DUAS regras que barram entrada sem ouro caem SÓ com
 * `sampling.estimator: 'ppi'`:
 *   1. item de biblioteca sem `reference`/`expected` (`resolveArenaLibrary`);
 *   2. acima de 50 cenários, todo cenário precisa de âncora (D2).
 *
 * Para (2), os chamadores filtram as issues `config.scenarios_not_anchored`
 * quando `ppiRequested(mode, sampling)`. Os demais tetos (sintético 50,
 * `sampling.maxScenarios` e absoluto 5000) continuam valendo.
 */
export function filterAnchorIssuesForPpi<T extends { code: string }>(
  mode: unknown,
  sampling: unknown,
  issues: readonly T[],
): T[] {
  if (!ppiRequested(mode, sampling)) return [...issues];
  return issues.filter((i) => i.code !== 'config.scenarios_not_anchored');
}

// ---------------------------------------------------------------------------
// Ouro: origem aleatória × convenience
// ---------------------------------------------------------------------------

/** Origem do ouro conferida contra o sorteio gravado no perfil. */
export interface PpiGoldCheck {
  sampling: 'random' | 'convenience' | 'none';
  ok: boolean;
  /** Motivo PT-BR quando `ok` é falso (o estimador fica DESLIGADO). */
  reason?: string;
  /** Ids dos cenários com ouro (`expected`), únicos. */
  goldIds: string[];
  /** Ids do sorteio aleatório gravado no perfil (quando há). */
  sampledIds: string[];
}

/** Item mínimo para conferir o ouro (StageSpec/LibraryItem servem). */
export interface PpiGoldStageLike {
  id?: string;
  expected?: unknown;
}

function truncList(ids: readonly string[], max = 5): string {
  const mostrados = ids.slice(0, max).join(', ');
  return ids.length > max ? `${mostrados} (+${ids.length - max})` : mostrados;
}

/**
 * Confere se os itens com ouro (`expected`) da seleção são uma amostra
 * aleatória do conjunto, pelo que o perfil da biblioteca gravou:
 *   • `goldSampling: 'random'` + `sampledIds` (de `library gold sample`);
 *   • todo item com `expected` está no sorteio (nada de ouro escolhido à mão);
 *   • todo item sorteado presente na seleção tem `expected` (o sorteio foi
 *     rotulado por inteiro — não só os casos fáceis).
 * Qualquer falha desliga o estimador com motivo explícito.
 */
export function checkGoldSampling(
  stages: readonly PpiGoldStageLike[],
  gold: (Pick<LibraryGoldConfig, 'sampling' | 'sampledIds'> & { profile?: string }) | undefined,
): PpiGoldCheck {
  const selectedIds: string[] = [];
  const goldIds: string[] = [];
  let goldSemId = 0;
  for (const s of stages) {
    const id = typeof s.id === 'string' && s.id.trim() ? s.id.trim() : undefined;
    if (id) selectedIds.push(id);
    if (s.expected !== undefined) {
      if (id) goldIds.push(id);
      else goldSemId += 1;
    }
  }
  const goldUnicos = [...new Set(goldIds)];
  const sampled = gold?.sampledIds ?? [];
  const sampling: PpiGoldCheck['sampling'] =
    gold?.sampling === 'random' ? 'random' : gold?.sampling === 'convenience' ? 'convenience' : 'none';
  const base = { sampling, goldIds: goldUnicos, sampledIds: [...sampled] };

  if (sampling === 'convenience') {
    return {
      ...base,
      ok: false,
      reason:
        'ouro convenience: o perfil não tem sorteio aleatório registrado (goldSampling "convenience") — o PPI++ ' +
        'exige amostra aleatória; rode `library gold sample --profile <id> -n N --seed S`. Estimador DESLIGADO.',
    };
  }
  if (sampling !== 'random') {
    return {
      ...base,
      ok: false,
      reason:
        'ouro convenience (sem sorteio aleatório registrado no perfil da biblioteca) — o PPI++ só roda com ' +
        '`library gold sample --profile <id> -n N --seed S`. Estimador DESLIGADO.',
    };
  }
  if (sampled.length === 0) {
    return {
      ...base,
      ok: false,
      reason:
        'sorteio de ouro inválido: o perfil tem goldSampling "random" mas nenhum id sorteado gravado — ' +
        'rode `library gold sample --profile <id> -n N --seed S` de novo. Estimador DESLIGADO.',
    };
  }
  if (goldSemId > 0) {
    return {
      ...base,
      ok: false,
      reason: `${goldSemId} item(ns) com ouro sem id estável — não dá para conferir o sorteio aleatório. Estimador DESLIGADO.`,
    };
  }
  if (goldUnicos.length === 0) {
    return {
      ...base,
      ok: false,
      reason:
        'nenhum item com ouro (expected) na seleção — o PPI++ precisa de itens rotulados; ' +
        'rode `library gold sample` e rotule os sorteados. Estimador DESLIGADO.',
    };
  }
  const sampledSet = new Set(sampled);
  const goldSet = new Set(goldUnicos);
  const foraDoSorteio = goldUnicos.filter((id) => !sampledSet.has(id));
  if (foraDoSorteio.length > 0) {
    return {
      ...base,
      ok: false,
      reason:
        `ouro fora do sorteio aleatório: ${foraDoSorteio.length} item(ns) com expected não foram sorteados ` +
        `(${truncList(foraDoSorteio)}) — a amostra deixou de ser aleatória. Estimador DESLIGADO.`,
    };
  }
  const sorteadosNaSelecao = [...new Set(selectedIds)].filter((id) => sampledSet.has(id));
  const sorteadosSemOuro = sorteadosNaSelecao.filter((id) => !goldSet.has(id));
  if (sorteadosSemOuro.length > 0) {
    return {
      ...base,
      ok: false,
      reason:
        `sorteio de ouro incompleto: ${sorteadosSemOuro.length} item(ns) sorteados na seleção estão sem expected ` +
        `(${truncList(sorteadosSemOuro)}) — rotule todos os sorteados ou refaça o sorteio. Estimador DESLIGADO.`,
    };
  }
  return { ...base, ok: true };
}

// ---------------------------------------------------------------------------
// Núcleo numérico: PPI++ sobre duas séries pareadas por cenário (y, f)
// ---------------------------------------------------------------------------

export interface PpiBootstrapOptions {
  /** Reamostragens do bootstrap (default 400). */
  resamples?: number;
  /** Semente determinística (default 1337). */
  seed?: number;
  /** Nível do IC em (0,1) (default 0,95). */
  level?: number;
}

interface NormalizedBootstrap {
  resamples: number;
  seed: number;
  level: number;
}

function normalizeBootstrap(opts: PpiBootstrapOptions = {}): NormalizedBootstrap {
  const rawB = typeof opts.resamples === 'number' && Number.isFinite(opts.resamples) ? Math.floor(opts.resamples) : PPI_BOOTSTRAP_RESAMPLES;
  const resamples = Math.max(1, Math.min(100_000, rawB));
  const rawSeed = typeof opts.seed === 'number' && Number.isFinite(opts.seed) ? Math.trunc(opts.seed) : PPI_BOOTSTRAP_SEED;
  const rawLevel = typeof opts.level === 'number' && Number.isFinite(opts.level) ? opts.level : PPI_CI_LEVEL;
  const level = Math.min(0.999, Math.max(0.5, rawLevel));
  return { resamples, seed: rawSeed >>> 0, level };
}

const round2 = (v: number): number => Math.round(v * 100) / 100;
const round4 = (v: number): number => Math.round(v * 10_000) / 10_000;

/** Quantil linear de uma lista JÁ ordenada. */
function quantileSorted(sorted: readonly number[], p: number): number {
  const n = sorted.length;
  if (n === 0) return NaN;
  if (n === 1) return sorted[0]!;
  const pos = (n - 1) * Math.min(1, Math.max(0, p));
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  return sorted[lo]! + (sorted[hi]! - sorted[lo]!) * (pos - lo);
}

function meanOf(values: readonly number[]): number {
  if (values.length === 0) return NaN;
  let s = 0;
  for (const v of values) s += v;
  return s / values.length;
}

/** Variância amostral (n−1); 0 com menos de 2 observações. */
function sampleVariance(values: readonly number[], mean: number): number {
  const n = values.length;
  if (n < 2) return 0;
  let ss = 0;
  for (const v of values) ss += (v - mean) ** 2;
  return ss / (n - 1);
}

function percentileInterval(values: readonly number[], level: number): PpiEstimateInterval {
  const sorted = values.slice().sort((a, b) => a - b);
  const alpha = (1 - level) / 2;
  return {
    low: quantileSorted(sorted, alpha),
    high: quantileSorted(sorted, 1 - alpha),
    level,
  };
}

/**
 * Estimador PPI++ sobre séries pareadas por cenário:
 * `y[i]` = score verdadeiro (NaN = cenário sem ouro); `f[i]` = score do juiz
 * (presente em TODOS os cenários). `n` = cenários com ouro; `N` = cenários
 * totais. Fórmulas em `estimatePpiScore`/`estimatePpiDifference`.
 */
export interface PpiSeriesEstimate {
  classic: number;
  classicInterval: PpiEstimateInterval;
  corrected: number;
  correctedInterval: PpiEstimateInterval;
  lambda: number;
  n: number;
  N: number;
  effectiveN: number;
  sampleGain: number;
  judgeOnly: PpiEstimatePoint;
  /** Reamostragens e nível usados (reprodutibilidade). */
  resamples: number;
  level: number;
}

/**
 * Estimador para UMA nota (0..1) com ouro parcial. Puro e determinístico.
 *
 * @param observations um item por cenário: `y` = score verdadeiro (ausente =
 *   sem ouro), `f` = score do juiz. Cenários sem `f` são ignorados; cenários
 *   com `y` e sem `f` também (o estimador é pareado nos dois lados).
 * @returns `null` quando não há ao menos um cenário com ouro.
 */
export function estimatePpiScore(
  observations: readonly { y?: number | null; f?: number | null }[],
  opts: PpiBootstrapOptions = {},
): PpiSeriesEstimate | null {
  const ys: number[] = [];
  const fs: number[] = [];
  let labeled = 0;
  for (const o of observations) {
    if (typeof o.f !== 'number' || !Number.isFinite(o.f)) continue;
    const hasY = typeof o.y === 'number' && Number.isFinite(o.y);
    ys.push(hasY ? (o.y as number) : NaN);
    fs.push(o.f);
    if (hasY) labeled += 1;
  }
  if (labeled === 0 || fs.length === 0) return null;
  return estimateSeries(Float64Array.from(ys), Float64Array.from(fs), normalizeBootstrap(opts));
}

/**
 * Estimador da DIFERENÇA PAREADA entre dois competidores (A − B) com ouro
 * parcial: `yA/yB` = scores verdadeiros (ambos presentes = cenário com ouro),
 * `fA/fB` = scores do juiz (ambos presentes em todos os cenários usados).
 * Aplica o MESMO PPI++ sobre `dY = yA − yB` e `dF = fA − fB` — é o que remove o
 * viés de um juiz que favorece um lado (ex.: respostas longas). Pares com só
 * um lado presente ficam fora dos DOIS lados.
 */
export function estimatePpiDifference(
  observations: readonly { yA?: number | null; yB?: number | null; fA?: number | null; fB?: number | null }[],
  opts: PpiBootstrapOptions = {},
): PpiSeriesEstimate | null {
  const dys: number[] = [];
  const dfs: number[] = [];
  let labeled = 0;
  for (const o of observations) {
    const temFA = typeof o.fA === 'number' && Number.isFinite(o.fA);
    const temFB = typeof o.fB === 'number' && Number.isFinite(o.fB);
    if (!temFA || !temFB) continue;
    const temYA = typeof o.yA === 'number' && Number.isFinite(o.yA);
    const temYB = typeof o.yB === 'number' && Number.isFinite(o.yB);
    if (temYA !== temYB) continue; // par inconsistente: fora dos dois lados
    const df = (o.fA as number) - (o.fB as number);
    if (temYA && temYB) {
      dys.push((o.yA as number) - (o.yB as number));
      labeled += 1;
    } else {
      dys.push(NaN);
    }
    dfs.push(df);
  }
  if (labeled === 0 || dfs.length === 0) return null;
  return estimateSeries(Float64Array.from(dys), Float64Array.from(dfs), normalizeBootstrap(opts));
}

/**
 * Núcleo comum: PPI++ + bootstrap percentil pareado por cenário.
 * Fórmulas (S = cenários com ouro, T = todos):
 *   clássica  = ΣY/S
 *   λ         = (Σ(Y−Ȳ)(f−f̄_S)/S) / ((1 + S/N)·(Σ(f−f̄_S)²/S))
 *   corrigida = clássica + λ·(f̄_T − f̄_S)
 * A cada reamostra o λ é RECALCULADO (bootstrap plug-in), o que preserva a
 * cobertura mesmo com o λ estimado.
 */
function estimateSeries(
  yArr: Float64Array,
  fArr: Float64Array,
  boot: NormalizedBootstrap,
): PpiSeriesEstimate {
  const N = fArr.length;
  const point = () => {
    let n = 0;
    let sumY = 0;
    let sumF = 0;
    let sumFg = 0;
    let sumYF = 0;
    let sumF2g = 0;
    for (let i = 0; i < N; i++) {
      const f = fArr[i]!;
      const y = yArr[i]!;
      sumF += f;
      if (y === y) {
        n += 1;
        sumY += y;
        sumFg += f;
        sumYF += y * f;
        sumF2g += f * f;
      }
    }
    const classic = sumY / n;
    const fbar = sumF / N;
    const fbarG = sumFg / n;
    const cov = sumYF / n - classic * fbarG;
    const varf = sumF2g / n - fbarG * fbarG;
    const lambda = varf > 0 && Number.isFinite(cov) ? cov / ((1 + n / N) * varf) : 0;
    const corrected = classic + lambda * (fbar - fbarG);
    return { n, classic, fbar, fbarG, lambda, corrected };
  };

  const p = point();
  const classicReps: number[] = new Array(boot.resamples);
  const correctedReps: number[] = new Array(boot.resamples);
  const judgeReps: number[] = new Array(boot.resamples);
  const rng = mulberry32(boot.seed);

  for (let b = 0; b < boot.resamples; b++) {
    let sf = 0;
    let sy = 0;
    let sfg = 0;
    let syf = 0;
    let sf2g = 0;
    let nb = 0;
    for (let k = 0; k < N; k++) {
      const idx = Math.floor(rng() * N);
      const f = fArr[idx]!;
      const y = yArr[idx]!;
      sf += f;
      if (y === y) {
        nb += 1;
        sy += y;
        sfg += f;
        syf += y * f;
        sf2g += f * f;
      }
    }
    const fbarB = sf / N;
    judgeReps[b] = fbarB;
    if (nb === 0) {
      // Sem nenhum cenário com ouro na reamostra (raro com n ≥ 1): mantém o ponto.
      classicReps[b] = p.classic;
      correctedReps[b] = p.corrected;
      continue;
    }
    const classicB = sy / nb;
    const fbarGB = sfg / nb;
    const covB = syf / nb - classicB * fbarGB;
    const varfB = sf2g / nb - fbarGB * fbarGB;
    const lambdaB = varfB > 0 && Number.isFinite(covB) ? covB / ((1 + nb / N) * varfB) : 0;
    classicReps[b] = classicB;
    correctedReps[b] = classicB + lambdaB * (fbarB - fbarGB);
  }

  const classicInterval = percentileInterval(classicReps, boot.level);
  const correctedInterval = percentileInterval(correctedReps, boot.level);
  const judgeOnlyInterval = percentileInterval(judgeReps, boot.level);

  // Ganho de amostra efetiva: n_eff = n · Var(clássica)/Var(corrigida).
  // Com o bootstrap percentil, a razão dos desvios-padrão é a mesma razão das
  // larguras dos ICs; o ganho é n_eff/n − 1 (0 = sem ganho; 0,25 = +25%).
  const sdClassic = Math.sqrt(sampleVariance(classicReps, meanOf(classicReps)));
  const sdCorrected = Math.sqrt(sampleVariance(correctedReps, meanOf(correctedReps)));
  let effectiveN: number;
  if (sdCorrected <= 1e-12) {
    effectiveN = sdClassic <= 1e-12 ? p.n : N;
  } else if (sdClassic <= 1e-12) {
    effectiveN = p.n;
  } else {
    effectiveN = Math.min(N, Math.max(0, p.n * (sdClassic / sdCorrected) ** 2));
  }
  const sampleGain = p.n > 0 ? effectiveN / p.n - 1 : 0;

  return {
    classic: p.classic,
    classicInterval,
    corrected: p.corrected,
    correctedInterval,
    lambda: p.lambda,
    n: p.n,
    N,
    effectiveN,
    sampleGain,
    judgeOnly: { estimate: p.fbar, interval: judgeOnlyInterval },
    resamples: boot.resamples,
    level: boot.level,
  };
}

/** IC bootstrap percentil da média de uma lista (usado no fallback só-clássica). */
function bootstrapMean(values: readonly number[], boot: NormalizedBootstrap): PpiEstimatePoint {
  const n = values.length;
  const estimate = meanOf(values);
  if (n === 0) return { estimate: 0, interval: { low: 0, high: 0, level: boot.level } };
  if (n === 1) return { estimate, interval: { low: estimate, high: estimate, level: boot.level } };
  const rng = mulberry32(boot.seed);
  const reps: number[] = new Array(boot.resamples);
  for (let b = 0; b < boot.resamples; b++) {
    let s = 0;
    for (let k = 0; k < n; k++) s += values[Math.floor(rng() * n)]!;
    reps[b] = s / n;
  }
  return { estimate, interval: percentileInterval(reps, boot.level) };
}

// ---------------------------------------------------------------------------
// Relatório: o bloco `ppi` do record/`--json`
// ---------------------------------------------------------------------------

/** Um cenário/célula para o bloco: vereditos reais e (no ouro) os da sombra. */
export interface PpiStageInput {
  /** Id estável do cenário (biblioteca). */
  id?: string;
  /** Presente = cenário COM ouro (Y determinístico = veredito real). */
  expected?: unknown;
  /** Presente (texto) e sem `expected` = só referência humana → fica FORA do PPI. */
  reference?: unknown;
  /** Veredito REAL por competidor (no ouro é o ground-truth, Y; nos sem ouro é f). */
  verdictByContestant: Readonly<Record<string, Verdict | undefined>>;
  /** Veredito da sombra `pipeline` por competidor (f nos itens com ouro). */
  shadowByContestant?: Readonly<Record<string, Verdict | undefined>>;
  /** Etapa fora (skipped/incomplete/error) — ignorada. */
  skip?: boolean;
}

export interface PpiContestantInput {
  id: string;
  label?: string;
  isOriginal?: boolean;
}

/** Sombra agregada (J8) — o que o bloco usa para o gate de acerto/taxa. */
export interface PpiShadowSummary {
  mode?: string;
  rate?: number;
  truncated?: boolean;
  agreement?: number | null;
  n?: number;
  correct?: number;
  eligibleStages?: number;
}

export interface PpiBlockInput {
  mode: 'compare' | 'variation' | 'training';
  estimator?: 'classic' | 'ppi';
  /** Proveniência do ouro no perfil da biblioteca (`config.libraryGold`). */
  gold?: LibraryGoldConfig;
  stages: readonly PpiStageInput[];
  contestants: readonly PpiContestantInput[];
  shadow?: PpiShadowSummary;
  /** Repetições por cenário (compare/E4): agrupa clones do MESMO cenário. */
  repeats?: number;
  /** Âncora das diferenças pareadas (controle); default = 1º competidor. */
  anchorId?: string;
  bootstrap?: PpiBootstrapOptions;
}

const fmtPct = (v: number): string => `${(v * 100).toFixed(1).replace('.', ',')}%`;

interface StageGroup {
  id?: string;
  gold: boolean;
  referenceOnly: boolean;
  skip: boolean;
  verdicts: Map<string, number[]>;
  shadows: Map<string, number[]>;
}

function pushScore(map: Map<string, number[]>, id: string, v: Verdict | undefined): void {
  if (v === undefined) return;
  const s = VERDICT_SCORE[v];
  if (typeof s !== 'number') return;
  const arr = map.get(id);
  if (arr) arr.push(s);
  else map.set(id, [s]);
}

function averageScores(values: readonly number[] | undefined): number | undefined {
  if (!values || values.length === 0) return undefined;
  let s = 0;
  for (const v of values) s += v;
  return s / values.length;
}

function groupStages(stages: readonly PpiStageInput[], repeats: number): StageGroup[] {
  const k = Math.max(1, Math.floor(repeats || 1));
  const grupos: StageGroup[] = [];
  for (let i = 0; i < stages.length; i += k) {
    const clones = stages.slice(i, i + k);
    const skip = clones.every((c) => c.skip === true);
    const gold = clones.some((c) => c.expected !== undefined);
    const referenceOnly =
      !gold && clones.some((c) => typeof c.reference === 'string' && c.reference.trim().length > 0);
    const verdicts = new Map<string, number[]>();
    const shadows = new Map<string, number[]>();
    for (const clone of clones) {
      if (clone.skip) continue;
      for (const [id, v] of Object.entries(clone.verdictByContestant ?? {})) pushScore(verdicts, id, v);
      for (const [id, v] of Object.entries(clone.shadowByContestant ?? {})) pushScore(shadows, id, v);
    }
    const first = clones.find((c) => c.skip !== true) ?? clones[0];
    grupos.push({
      ...(first?.id !== undefined ? { id: first.id } : {}),
      gold,
      referenceOnly,
      skip,
      verdicts,
      shadows,
    });
  }
  return grupos;
}

/**
 * Monta o bloco `ppi` (dado para a V3) a partir dos cenários/competidores e da
 * sombra. Puro e determinístico: é chamado no fim do orquestrador (Node e SPA)
 * e testado direto nos cenários 2/3 (acerto baixo / n baixo → só a clássica).
 *
 * Regras do status:
 *   • `disabled`: ouro convenience/sem sorteio aleatório/fora do sorteio, ou
 *     nenhum item com ouro — o estimador não roda;
 *   • `classic_only`: ouro aleatório válido, mas sombra ausente/truncada/fora
 *     do modo pipeline/taxa 1, acerto do juiz < 0,85, n < 30 ou sem pares
 *     (Y,f) suficientes → reporta SÓ a clássica, com o `reason`;
 *   • `ok`: clássica + corrigida + λ + n/N + ganho de amostra efetiva + acerto.
 */
export function buildPpiBlock(input: PpiBlockInput): PpiBlock | undefined {
  if (input.estimator !== 'ppi') return undefined;
  if (input.mode === 'training') return undefined;
  const boot = normalizeBootstrap(input.bootstrap);
  const repeats = Math.max(1, Math.floor(input.repeats ?? 1));
  const grupos = groupStages(input.stages, repeats);
  const uteis = grupos.filter((g) => !g.skip);
  const goldGroups = uteis.filter((g) => g.gold);
  const n = goldGroups.length;
  const N = uteis.filter((g) => g.gold || !g.referenceOnly).length;

  const goldCheck = checkGoldSampling(input.stages, input.gold);
  const shadow = input.shadow;
  const pipelineAtiva = shadow?.mode === 'pipeline';
  let judgeAccuracy: number | null = null;
  if (pipelineAtiva) {
    if (typeof shadow.agreement === 'number' && Number.isFinite(shadow.agreement)) {
      judgeAccuracy = Math.max(0, Math.min(1, shadow.agreement));
    } else if (
      typeof shadow.n === 'number' &&
      shadow.n > 0 &&
      typeof shadow.correct === 'number' &&
      Number.isFinite(shadow.correct)
    ) {
      judgeAccuracy = Math.max(0, Math.min(1, shadow.correct / shadow.n));
    }
  }

  const classicReasons: string[] = [];
  if (goldCheck.ok) {
    if (shadow === undefined) {
      classicReasons.push('sombra do juiz não executada (o PPI++ precisa da sombra pipeline nos itens com ouro)');
    } else {
      if (!pipelineAtiva) {
        classicReasons.push(`sombra do juiz em modo "${shadow.mode ?? 'off'}" (o PPI++ exige "pipeline")`);
      }
      if (shadow.truncated === true) {
        classicReasons.push('sombra do juiz truncada por orçamento (sem veredito do juiz em todos os itens com ouro)');
      }
      if (typeof shadow.rate === 'number' && Number.isFinite(shadow.rate) && shadow.rate < 1) {
        classicReasons.push(`sombra do juiz com taxa ${round4(shadow.rate)} < 1 (o PPI++ exige taxa 1)`);
      }
      if (pipelineAtiva && judgeAccuracy === null) {
        classicReasons.push('acerto do juiz não medido na sombra');
      } else if (pipelineAtiva && judgeAccuracy !== null && judgeAccuracy < PPI_MIN_JUDGE_ACCURACY) {
        classicReasons.push(
          `acerto do juiz na sombra ${fmtPct(judgeAccuracy)} < mínimo ${fmtPct(PPI_MIN_JUDGE_ACCURACY)} — ` +
            'abaixo disso o estimador não compensa',
        );
      }
    }
    if (n > 0 && n < PPI_MIN_LABELED) {
      classicReasons.push(`itens com ouro insuficientes: n=${n} < mínimo ${PPI_MIN_LABELED}`);
    }
  }

  let status: PpiStatus;
  let reason: string | undefined;
  if (!goldCheck.ok) {
    status = 'disabled';
    reason = goldCheck.reason;
  } else if (n === 0) {
    status = 'disabled';
    reason = 'nenhum item com ouro (expected) na seleção — o PPI++ precisa de itens rotulados. Estimador DESLIGADO.';
  } else if (classicReasons.length > 0) {
    status = 'classic_only';
    reason = classicReasons.join('; ');
  } else {
    status = 'ok';
  }

  // Observações por competidor (no ouro: Y real + f da sombra; sem ouro: f real).
  interface ContestantData {
    ys: number[]; // Y sobre os cenários com ouro (para a clássica/fallback)
    observations: { y?: number; f?: number }[];
    nPares: number;
  }
  const porCompetidor = new Map<string, ContestantData>();
  for (const c of input.contestants) {
    const ys: number[] = [];
    const observations: { y?: number; f?: number }[] = [];
    let nPares = 0;
    for (const g of uteis) {
      if (g.referenceOnly) continue;
      const real = averageScores(g.verdicts.get(c.id));
      if (g.gold) {
        if (real !== undefined) ys.push(real);
        const f = averageScores(g.shadows.get(c.id));
        if (real !== undefined && f !== undefined) {
          observations.push({ y: real, f });
          nPares += 1;
        }
      } else if (real !== undefined) {
        observations.push({ f: real });
      }
    }
    porCompetidor.set(c.id, { ys, observations, nPares });
  }

  // Com status `ok`, TODOS os competidores precisam de pares (Y,f) suficientes;
  // se algum ficou sem, o bloco inteiro volta para "só a clássica".
  let dadosOk = status === 'ok';
  if (dadosOk) {
    const semPares: string[] = [];
    for (const c of input.contestants) {
      const d = porCompetidor.get(c.id)!;
      if (d.nPares === 0 || d.observations.length === 0 || d.ys.length === 0) semPares.push(c.id);
    }
    if (semPares.length > 0) {
      status = 'classic_only';
      reason =
        (reason ? `${reason}; ` : '') +
        `sem pares (Y,f) suficientes para o PPI++ em: ${truncList(semPares)}`;
      dadosOk = false;
    }
  }

  const contestants: PpiContestantEstimate[] = [];
  if (n > 0) {
    for (const c of input.contestants) {
      const d = porCompetidor.get(c.id)!;
      if (d.ys.length === 0) {
        // Sem nenhum veredito real no ouro: não há clássica para reportar.
        continue;
      }
      const classicFallback = bootstrapMean(d.ys, boot);
      const classicPts = round2(classicFallback.estimate * 100);
      const classicInterval: PpiEstimateInterval = {
        low: round2(classicFallback.interval.low * 100),
        high: round2(classicFallback.interval.high * 100),
        level: boot.level,
      };
      const baseEntry: PpiContestantEstimate = {
        id: c.id,
        classic: classicPts,
        classicInterval,
        n: d.ys.length,
        N,
      };
      if (!dadosOk) {
        contestants.push(baseEntry);
        continue;
      }
      const est = estimatePpiScore(d.observations, boot);
      if (!est) {
        // Defensivo: não deveria acontecer (dadosOk já exigiu pares).
        contestants.push({ ...baseEntry, reason: 'sem pares (Y,f) suficientes para o PPI++' });
        continue;
      }
      contestants.push({
        id: c.id,
        classic: round2(est.classic * 100),
        classicInterval: {
          low: round2(est.classicInterval.low * 100),
          high: round2(est.classicInterval.high * 100),
          level: est.level,
        },
        corrected: round2(est.corrected * 100),
        correctedInterval: {
          low: round2(est.correctedInterval.low * 100),
          high: round2(est.correctedInterval.high * 100),
          level: est.level,
        },
        lambda: round4(est.lambda),
        sampleGain: round4(est.sampleGain),
        effectiveN: round2(est.effectiveN),
        judgeOnly: {
          estimate: round2(est.judgeOnly.estimate * 100),
          interval: {
            low: round2(est.judgeOnly.interval.low * 100),
            high: round2(est.judgeOnly.interval.high * 100),
            level: est.level,
          },
        },
        n: est.n,
        N: est.N,
      });
    }
    if (dadosOk && contestants.length === 0) {
      status = 'classic_only';
      reason = (reason ? `${reason}; ` : '') + 'sem vereditos reais suficientes nos itens com ouro';
      dadosOk = false;
    }
  }

  // Diferenças pareadas contra a âncora (controle) — só com status ok.
  let pairs: PpiPairwiseEstimate[] | undefined;
  if (dadosOk && contestants.length >= 2) {
    const anchor =
      (input.anchorId && input.contestants.some((c) => c.id === input.anchorId) ? input.anchorId : undefined) ??
      input.contestants.find((c) => c.isOriginal || c.id === 'carry')?.id ??
      input.contestants[0]!.id;
    const outs: PpiPairwiseEstimate[] = [];
    for (const c of input.contestants) {
      if (c.id === anchor) continue;
      const pares: { yA?: number; yB?: number; fA?: number; fB?: number }[] = [];
      for (const g of uteis) {
        if (g.referenceOnly) continue;
        const realA = averageScores(g.verdicts.get(anchor));
        const realB = averageScores(g.verdicts.get(c.id));
        if (g.gold) {
          const fA = averageScores(g.shadows.get(anchor));
          const fB = averageScores(g.shadows.get(c.id));
          if (realA !== undefined && realB !== undefined && fA !== undefined && fB !== undefined) {
            pares.push({ yA: realA, yB: realB, fA, fB });
          }
        } else if (realA !== undefined && realB !== undefined) {
          pares.push({ fA: realA, fB: realB });
        }
      }
      const est = estimatePpiDifference(pares, boot);
      if (!est) continue;
      outs.push({
        a: anchor,
        b: c.id,
        classic: round2(est.classic * 100),
        classicInterval: {
          low: round2(est.classicInterval.low * 100),
          high: round2(est.classicInterval.high * 100),
          level: est.level,
        },
        corrected: round2(est.corrected * 100),
        correctedInterval: {
          low: round2(est.correctedInterval.low * 100),
          high: round2(est.correctedInterval.high * 100),
          level: est.level,
        },
        lambda: round4(est.lambda),
        sampleGain: round4(est.sampleGain),
        effectiveN: round2(est.effectiveN),
        n: est.n,
        N: est.N,
      });
    }
    if (outs.length > 0) pairs = outs;
  }

  if (status === 'ok' && !dadosOk) status = 'classic_only';

  const block: PpiBlock = {
    estimator: 'ppi',
    status,
    ...(reason !== undefined ? { reason } : {}),
    goldSampling: goldCheck.sampling,
    ...(input.gold?.profile ? { goldProfile: input.gold.profile } : {}),
    judgeAccuracy: judgeAccuracy === null ? null : round4(judgeAccuracy),
    minJudgeAccuracy: PPI_MIN_JUDGE_ACCURACY,
    minLabeled: PPI_MIN_LABELED,
    confidence: boot.level,
    n,
    N,
    contestants,
    ...(pairs && status === 'ok' ? { pairs } : {}),
  };
  return block;
}

// ---------------------------------------------------------------------------
// Ponte com o record: extrai os vereditos (Y real, f da sombra, f do juiz)
// ---------------------------------------------------------------------------
//
// Tipos ESTRUTURAIS de propósito: o record do Node (`src/types.ts`) e o da SPA
// (`web/src/engine/types.ts`) divergem em campos que não interessam ao PPI
// (ex.: `stoppedReason`), e esta função é fonte única dos dois motores.

/** Forma mínima da spec de um cenário no record. */
export interface PpiRecordStageSpecLike {
  id?: string;
  question?: string;
  productContext?: string;
  rubric?: string;
  expected?: unknown;
  reference?: string;
  labelSet?: unknown;
}

/** Forma mínima de uma etapa do record. */
export interface PpiRecordStageLike {
  spec?: PpiRecordStageSpecLike;
  skipped?: unknown;
  incomplete?: boolean;
  error?: unknown;
  gabaritoCall?: unknown;
  referenceJudge?: { verdictByContestant?: Readonly<Record<string, Verdict | undefined>> } | null;
  judge?: { verdictByContestant?: Readonly<Record<string, Verdict | undefined>> } | null;
  judgeAudit?: { cells?: readonly { contestantId: string; shadow?: Verdict }[] } | null;
}

/** Forma mínima do record para o bloco `ppi` (Node e SPA). */
export interface PpiRecordLike {
  config: {
    mode: 'compare' | 'variation' | 'training';
    sampling?: { estimator?: 'classic' | 'ppi'; repeats?: number | 'auto' } | null;
    libraryGold?: LibraryGoldConfig;
    repeats?: number;
    competitorAnchor?: boolean;
  };
  contestants: readonly { id: string; label?: string; isOriginal?: boolean }[];
  stages: readonly PpiRecordStageLike[];
  judgeAudit?: PpiShadowSummary | null;
}

function specContentKey(spec: PpiRecordStageSpecLike | undefined): string {
  if (!spec) return '';
  return JSON.stringify([
    spec.id ?? null,
    spec.question ?? '',
    spec.productContext ?? '',
    spec.rubric ?? '',
    spec.reference ?? null,
    spec.expected ?? null,
    spec.labelSet ?? null,
  ]);
}

/** Repetições efetivas: compare usa `config.repeats`; vary infere clones adjacentes (E4). */
function repeatsForRecord(record: PpiRecordLike): number {
  const cfg = record.config;
  if (cfg.mode === 'compare') {
    const r = Math.round(cfg.repeats ?? 1);
    return Number.isFinite(r) ? Math.max(1, Math.min(3, r)) : 1;
  }
  if (cfg.mode !== 'variation') return 1;
  const raw = cfg.sampling?.repeats;
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return Math.max(1, Math.min(5, Math.round(raw)));
  }
  // `'auto'`/ausente: detecta grupos de clones adjacentes com o MESMO conteúdo
  // de spec (a expansão do orquestrador repete o cenário k vezes em seguida).
  const stages = record.stages;
  if (stages.length < 2) return 1;
  const chave = (i: number): string => specContentKey(stages[i]?.spec);
  const first = chave(0);
  let k = 1;
  while (k < stages.length && chave(k) === first) k += 1;
  if (k <= 1 || stages.length % k !== 0) return 1;
  for (let i = 0; i < stages.length; i += k) {
    const base = chave(i);
    for (let j = i + 1; j < i + k; j++) if (chave(j) !== base) return 1;
  }
  return k;
}

/** Veredito REAL de uma etapa/competidor (régua primária: referência > listwise). */
function realVerdictOf(
  stage: PpiRecordStageLike,
  contestantId: string,
): Verdict | undefined {
  const rj = stage.referenceJudge?.verdictByContestant?.[contestantId];
  if (rj !== undefined) return rj;
  const jd = stage.judge?.verdictByContestant?.[contestantId];
  return jd;
}

/**
 * Converte o record de uma run em `PpiBlockInput` para o bloco `ppi`.
 * `undefined` quando a run não pediu `sampling.estimator: 'ppi'` (ou é treino).
 */
export function ppiInputFromRecord(record: PpiRecordLike): PpiBlockInput | undefined {
  const cfg = record.config;
  if (!cfg || cfg.mode === 'training' || cfg.sampling?.estimator !== 'ppi') return undefined;
  const repeats = repeatsForRecord(record);
  // Gabaritos de IA gerados na fase 1.5 (`gabaritoCall`) NÃO são referência
  // humana: um cenário sem ouro com gabarito de IA é um item SEM OURO (entra
  // em N com o veredito real do juiz); só uma referência escrita por gente e
  // sem `expected` fica fora do PPI (o veredito dela é contra a referência
  // humana — procedimento diferente).
  const refGeradaPorCenario = new Set<number>();
  record.stages.forEach((st, i) => {
    if (st.gabaritoCall !== undefined) refGeradaPorCenario.add(Math.floor(i / repeats));
  });
  const stages: PpiStageInput[] = record.stages.map((st, i) => {
    const spec = st.spec;
    const skip = !spec || st.skipped !== undefined || st.incomplete === true || st.error !== undefined;
    if (skip || !spec) {
      return { ...(spec?.id !== undefined ? { id: spec.id } : {}), verdictByContestant: {}, skip: true };
    }
    const gold = spec.expected !== undefined;
    const referenciaHumana =
      !gold &&
      typeof spec.reference === 'string' &&
      spec.reference.trim().length > 0 &&
      !refGeradaPorCenario.has(Math.floor(i / repeats));
    const verdictByContestant: Record<string, Verdict | undefined> = {};
    for (const c of record.contestants) verdictByContestant[c.id] = realVerdictOf(st, c.id);
    const shadowByContestant: Record<string, Verdict | undefined> = {};
    for (const cell of st.judgeAudit?.cells ?? []) {
      if (cell.shadow !== undefined) shadowByContestant[cell.contestantId] = cell.shadow;
    }
    return {
      ...(spec.id !== undefined ? { id: spec.id } : {}),
      ...(gold ? { expected: spec.expected } : {}),
      ...(referenciaHumana ? { reference: spec.reference } : {}),
      verdictByContestant,
      ...(Object.keys(shadowByContestant).length > 0 ? { shadowByContestant } : {}),
    };
  });
  const contestants: PpiContestantInput[] = record.contestants.map((c) => ({
    id: c.id,
    ...(c.label !== undefined ? { label: c.label } : {}),
    ...(c.isOriginal ? { isOriginal: true } : {}),
  }));
  const ancora =
    record.contestants.find((c) => c.isOriginal || c.id === 'carry')?.id ??
    (cfg.competitorAnchor === false ? undefined : record.contestants[0]?.id);
  const ja = record.judgeAudit;
  const shadow: PpiShadowSummary | undefined = ja
    ? {
        mode: ja.mode,
        rate: ja.rate,
        truncated: ja.truncated,
        agreement: ja.agreement,
        n: ja.n,
        correct: ja.correct,
        eligibleStages: ja.eligibleStages,
      }
    : undefined;
  return {
    mode: cfg.mode,
    estimator: 'ppi',
    ...(cfg.libraryGold ? { gold: cfg.libraryGold } : {}),
    stages,
    contestants,
    ...(shadow ? { shadow } : {}),
    ...(repeats > 1 ? { repeats } : {}),
    ...(ancora !== undefined ? { anchorId: ancora } : {}),
  };
}

/** Bloco `ppi` pronto para o record (undefined sem `sampling.estimator: 'ppi'`). */
export function ppiBlockFromRecord(record: PpiRecordLike): PpiBlock | undefined {
  const input = ppiInputFromRecord(record);
  return input ? buildPpiBlock(input) : undefined;
}
