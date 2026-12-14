// E2 — GATE SEQUENCIAL COM PARADAS PRÉ-REGISTRADAS.
//
// A política `sequential` avalia os cenários em BLOCOS (a costura F5 do
// orquestrador) e decide em paradas definidas ANTES da run:
//   • promove cedo quando a evidência sobra (max-T sobre o que já foi revelado,
//     com o α_k pré-registrado da parada);
//   • encerra cedo por FUTILIDADE — sem gastar α — quando o limite superior de
//     confiança do ganho de todo candidato fica abaixo do ganho mínimo;
//   • nunca gasta mais α do que 5% no total: o α de cada parada é o incremento
//     de uma função cumulativa α*(t) (t = fração dos cenários de SELEÇÃO
//     revelados) e a união das paradas é combinada pela desigualdade de Boole
//     (Σ α_k ≤ 0,05). `obf` (default) é conservadora no começo; `pocock` gasta
//     α_k = α/K em cada parada.
//
// O teste de cada parada é o MESMO max-T por troca de sinais de
// `src/engine/bestOfK.ts` (via `evaluateSelectionLookGate` → `pickWinner`, com
// as guardas de hoje: ganho mínimo, sensibilidade a pares ausentes,
// contaminação e segurança). O B do Monte Carlo é dimensionado por parada
// (B ≥ 20/α_k); quando α_k é inalcançável com o B máximo, a parada é marcada
// "só futilidade": não tenta rejeitar.
//
// O ganho EXIBIDO nunca sai da parada que disparou: o trainer faz a
// reavaliação limpa (preferindo cenários de seleção ainda não revelados) e o
// holdout; `meta.gainFromReeval` avisa o trainer para publicar o ganho da
// reavaliação no evento/registro. O `gate.gainPp` da parada fica como auditoria
// (rotulado como bruto do gate), como em qualquer iteração.
//
// Puro (sem Node): roda igual no Node e na SPA. O estado das paradas vai no
// `meta.look` da `SelectionDecision` (`IterationLookRecord`, em `types.ts`); o
// trainer o grava no record da iteração e emite `iteration.look`.

import { GATE_ALPHA, GATE_SEED, resolveMinGain } from '../bestOfK.js';
import { HOLDOUT_RATIO_DEFAULT, splitHoldout } from '../../holdout.js';
import { exactHoldoutSpecs, resolveHoldoutPlan } from '../holdoutPlan.js';
import { MONTE_CARLO_B, mulberry32, stageScoresByContestant, type PairScore } from '../../stats.js';
import { z } from 'zod';
import type {
  Contestant,
  HoldoutPlanConfig,
  IterationLookRecord,
  RigorProfile,
  StageSpec,
  TrainingConfig,
} from '../../types.js';
import { evaluateSelectionLookGate, revealedSelectionStages } from './selection.js';
import type {
  SelectionDecision,
  SelectionEvidence,
  SelectionPlan,
  SelectionPlanInput,
  SelectionPolicy,
  TrainingSeamConfig,
} from './types.js';

export const SEQUENTIAL_POLICY_ID = 'sequential';

/** Código estável da recusa de `sampling.looks`/`spending` fora do treino. */
export const SAMPLING_TRAINING_ONLY_CODE = 'config.sampling_training_only';
/** Mensagem PT-BR única da recusa (CLI, MCP, HTTP e SPA citam o mesmo texto). */
export const SAMPLING_TRAINING_ONLY_MESSAGE =
  '"sampling.looks"/"sampling.spending" só valem no modo training — compare e vary ainda não têm ' +
  'paradas pré-registradas; remova o campo para rodar nesses modos.';
/** Código estável de `sampling.spending` sem `sampling.looks`. */
export const SPENDING_WITHOUT_LOOKS_CODE = 'config.spending_without_looks';
/** Mensagem PT-BR de `sampling.spending` sem `sampling.looks`. */
export const SPENDING_WITHOUT_LOOKS_MESSAGE =
  '"sampling.spending" exige "sampling.looks" (auto ou lista de paradas): sem paradas não há gasto de α a configurar; ' +
  'defina looks ou remova spending.';

/**
 * `true` quando o config traz `sampling.looks`/`spending` fora do treino
 * (compare/vary ainda não têm parada — E6). Os parsers recusam com
 * `config.sampling_training_only` em vez de ignorar o campo em silêncio.
 */
export function samplingTrainingOnlyIssues(
  mode: string,
  sampling: LooksPlanConfig['sampling'] | undefined,
): boolean {
  return mode !== 'training' && (sampling?.looks !== undefined || sampling?.spending !== undefined);
}

/**
 * Recusa de consistência de `sampling` no TREINO: `spending` exige `looks`
 * (sem paradas não há gasto de α a configurar). Em compare/vary campos de
 * treino são aceitos no arquivo e ignorados com aviso no formulário (paridade
 * arena-form); o CLI avisa e o RunConfig cru é recusado por modo.
 */
export function samplingConfigIssue(
  mode: string,
  sampling: LooksPlanConfig['sampling'] | undefined,
): { code: string; message: string; hint?: string } | undefined {
  if (mode !== 'training') return undefined;
  if (sampling?.spending !== undefined && sampling?.looks === undefined) {
    return {
      code: SPENDING_WITHOUT_LOOKS_CODE,
      message: SPENDING_WITHOUT_LOOKS_MESSAGE,
      hint: 'Ex.: "sampling": { "looks": "auto", "spending": "pocock" }.',
    };
  }
  return undefined;
}

/** Recusa de `sampling.looks`/`spending` num RunConfig cru fora do treino (compare/vary). */
export function samplingRunConfigIssue(
  mode: string,
  sampling: LooksPlanConfig['sampling'] | undefined,
): { code: string; message: string; hint?: string } | undefined {
  if (samplingTrainingOnlyIssues(mode, sampling)) {
    return {
      code: SAMPLING_TRAINING_ONLY_CODE,
      message: SAMPLING_TRAINING_ONLY_MESSAGE,
      hint: 'Remova `sampling.looks`/`sampling.spending` para compare/vary; no treino eles ligam o gate sequencial.',
    };
  }
  return samplingConfigIssue(mode, sampling);
}

// ---------------------------------------------------------------------------
// α spending e planejamento das paradas
// ---------------------------------------------------------------------------

/** Esquemas de gasto de α entre paradas. `obf` é o default (conservador no começo). */
export const SPENDING_SCHEMES = ['obf', 'pocock'] as const;
export type SpendingScheme = (typeof SPENDING_SCHEMES)[number];
export const DEFAULT_SPENDING: SpendingScheme = 'obf';

/**
 * Como as paradas combinam o α:
 * - `joint` (default): fronteira OBF/Pocock calibrada na distribuição conjunta
 *   de troca de sinais entre as paradas (incrementos normais aninhados com
 *   correlação √(t_j/t_k)); o α NOMINAL de cada parada é `1−Φ(b_k)` e a FWER
 *   conjunta fica em α. É o fallback que a E2 adota porque a soma de Boole
 *   custava >2 pp de poder na última parada (medido: 4,0 pp em n=100/+10 pp,
 *   4,7 pp com 4 paradas);
 * - `boole`: partição de Boole clássica (Σ α_k = α = 0,05; OBF α*(t) =
 *   1−Φ(z_{1−α}/√t), incrementos; Pocock α/K por parada) — conservadora,
 *   mantida para auditoria/testes.
 */
export const BOUNDARY_KINDS = ['joint', 'boole'] as const;
export type BoundaryKind = (typeof BOUNDARY_KINDS)[number];
export const DEFAULT_BOUNDARY: BoundaryKind = 'joint';

/** Piso da PRIMEIRA parada do modo `'auto'` (cenários de seleção). */
export const LOOKS_FIRST_MIN = 20;
/** Frações cumulativas dos cenários de seleção para `'auto'` com 3 e 4 paradas. */
export const LOOKS_AUTO_3 = [1 / 4, 1 / 2, 1] as const;
export const LOOKS_AUTO_4 = [1 / 8, 1 / 4, 1 / 2, 1] as const;

/** Piso do B do Monte Carlo (o mesmo do `bestOfK`). */
export const LOOKS_MC_B_MIN = MONTE_CARLO_B;
/**
 * Teto do B do Monte Carlo por parada. Acima disto o α_k é tido como
 * inalcançável na prática e a parada vira "só futilidade".
 */
export const LOOKS_MC_B_MAX = 100_000;
/** Margem de segurança do B: B ≥ 20/α_k (≈ 20 excedências esperadas no limiar). */
export const LOOKS_MC_B_FACTOR = 20;
/** z unilateral de 95% do limite superior de confiança usado na futilidade. */
export const LOOKS_FUTILITY_Z = 1.6448536269514722;

const LOOKS_EPS = 1e-9;

/** CDF da normal padrão (Abramowitz-Stegun 7.1.26; erro < 1e-7). */
export function normalCdf(x: number): number {
  const sinal = x < 0 ? -1 : 1;
  const ax = Math.abs(x) / Math.SQRT2;
  const t = 1 / (1 + 0.3275911 * ax);
  const erf =
    1 -
    (((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t) *
      Math.exp(-ax * ax);
  return 0.5 * (1 + sinal * erf);
}

/** Inversa da CDF normal padrão (Acklam; erro < 1.15e-9) — para z_{1−α} de outro α. */
export function normalInv(p: number): number {
  if (!(p > 0 && p < 1)) return p <= 0 ? -Infinity : Infinity;
  const a = [-3.969683028665376e1, 2.209460984245205e2, -2.759285104469687e2, 1.38357751867269e2, -3.066479806614716e1, 2.506628277459239];
  const b = [-5.447609879822406e1, 1.615858368580409e2, -1.556989798598866e2, 6.680131188771972e1, -1.328068155288572e1];
  const c = [-7.784894002430293e-3, -3.223964580411365e-1, -2.400758277161838, -2.549732539343734, 4.374664141464968, 2.938163982698783];
  const d = [7.784695709041462e-3, 3.224671290700398e-1, 2.445134137142996, 3.754408661907416];
  const plow = 0.02425;
  const phigh = 1 - plow;
  let q: number;
  let r: number;
  if (p < plow) {
    q = Math.sqrt(-2 * Math.log(p));
    return (((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) /
      ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1);
  }
  if (p <= phigh) {
    q = p - 0.5;
    r = q * q;
    return (((((a[0] * r + a[1]) * r + a[2]) * r + a[3]) * r + a[4]) * r + a[5]) * q /
      (((((b[0] * r + b[1]) * r + b[2]) * r + b[3]) * r + b[4]) * r + 1);
  }
  q = Math.sqrt(-2 * Math.log(1 - p));
  return -(((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) /
    ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1);
}

/**
 * Gasto cumulativo de α no estilo O'Brien-Fleming (Lan-DeMets, unilateral):
 * α*(t) = 1 − Φ(z_{1−α} / √t). Conservador no começo (α*(1/4) ≈ 0,0005 com
 * α = 0,05) e devolve o α integral em t = 1.
 */
export function obfCumulativeAlpha(t: number, alpha: number = GATE_ALPHA): number {
  if (!(t > 0)) return 0;
  if (t >= 1) return alpha;
  const z = normalInv(1 - alpha);
  return Math.min(alpha, Math.max(0, 1 - normalCdf(z / Math.sqrt(t))));
}

/** Config mínima lida pelo planejamento das paradas (TrainingConfig satisfaz). */
export interface LooksPlanConfig {
  sampling?: { looks?: number[] | 'auto' | 'off'; spending?: SpendingScheme };
  rigor?: RigorProfile;
  /** Interno (laboratório/testes): força `boole` ou `joint`; a config do usuário não expõe. */
  boundary?: BoundaryKind;
}

/** Entrada aceita pelas funções de layout (config da sessão + holdoutRatio). */
export type SequentialConfig = LooksPlanConfig & {
  holdoutRatio?: number;
  /**
   * D4 — índices de SELEÇÃO da iteração 0 quando o split não é o posicional
   * (`pinned`/`by:'date'`): o trainer passa os índices do `resolveHoldoutPlan`;
   * ausente = `splitHoldout` de hoje (byte a byte).
   */
  selectionIndices?: readonly number[];
  /** D4 — `training.holdout`/specs exatas (fallback quando os índices não vêm prontos). */
  holdout?: HoldoutPlanConfig;
  customStages?: readonly StageSpec[];
  scenarioSeed?: readonly StageSpec[];
  stages?: number;
};

/** Uma parada pré-registrada (resolvida contra o nº de cenários de seleção). */
export interface LookStop {
  /** Índice 0-based da parada. */
  index: number;
  /** Cenários de SELEÇÃO acumulados até esta parada. */
  n: number;
  /** Fração de informação t = n / nSelecao. */
  t: number;
  /** α NOMINAL da parada (limiar do max-T; 0 quando futilityOnly). */
  alpha: number;
  /**
   * Soma dos α nominais até esta parada (fronteira conjunta) ou α*(t)
   * acumulado (Boole). Na fronteira conjunta pode passar de α (OBF clássica).
   */
  alphaCumulative: number;
  /**
   * B do Monte Carlo dimensionado (B ≥ 20/α_k, mínimo 10.000); 0 quando a
   * parada é "só futilidade" (não tenta rejeitar).
   */
  mcB: number;
  /** true = α_k inalcançável com o B máximo: a parada só checa futilidade. */
  futilityOnly: boolean;
}

/** Plano resolvido das paradas (`planLooks`). */
export interface LookPlan {
  /** false = `looks: 'off'`/ausente: não há parada sequencial (fixed-n). */
  enabled: boolean;
  scheme: SpendingScheme;
  /** α total da família de paradas (0,05). */
  alpha: number;
  /** Como as paradas combinam o α (default: fronteira conjunta calibrada). */
  boundary: BoundaryKind;
  /** Cenários de SELEÇÃO sobre os quais as paradas são definidas. */
  nSelection: number;
  stops: LookStop[];
  /** Problemas de validação de uma lista explícita (vazio = plano válido). */
  issues: string[];
  /** Ajustes declarados (ex.: parada além do disponível capada; última estendida). */
  notes: string[];
}

/** Valida uma lista EXPLÍCITA de paradas (cenários de seleção). undefined = ok. */
export function looksListIssue(list: unknown): string | undefined {
  if (!Array.isArray(list) || list.length === 0) {
    return 'deve ser uma lista não vazia de cenários (inteiros >= 1), "auto" ou "off"';
  }
  for (let i = 0; i < list.length; i += 1) {
    const v = list[i];
    if (typeof v !== 'number' || !Number.isFinite(v) || !Number.isInteger(v) || v < 1) {
      return `looks[${i}] deve ser inteiro >= 1 (recebeu ${String(v)})`;
    }
    if (i > 0 && (v as number) <= (list[i - 1] as number)) {
      return `deve ser estritamente crescente (looks[${i - 1}]=${list[i - 1]}, looks[${i}]=${v})`;
    }
  }
  return undefined;
}

/**
 * Schema zod de `sampling.looks` — FONTE ÚNICA para os dois parsers de arquivo,
 * o `RunConfig` cru e o espelho web: `'auto' | 'off' | number[]` crescente de
 * inteiros >= 1.
 */
export const looksSchema = z.union(
  [
    z.literal('auto', "deve ser 'auto', 'off' ou lista crescente de cenários"),
    z.literal('off', "deve ser 'auto', 'off' ou lista crescente de cenários"),
    z
      .array(
        z.number('deve ser uma lista de inteiros >= 1').int('deve ser inteiro >= 1').min(1, 'deve ser >= 1'),
        'deve ser uma lista de inteiros >= 1',
      )
      .min(1, 'não pode ser vazia')
      .superRefine((arr, ctx) => {
        const issue = looksListIssue(arr);
        if (issue) ctx.addIssue({ code: 'custom', message: issue });
      }),
  ],
  "deve ser 'auto', 'off' ou lista crescente de cenários",
);

/** Schema zod de `sampling.spending` — `'obf'` (default) ou `'pocock'`. */
export const spendingSchema = z.enum(['obf', 'pocock'], "deve ser 'obf' ou 'pocock'");

/** `true` se o esquema de gasto é válido. */
export function isSpendingScheme(v: unknown): v is SpendingScheme {
  return v === 'obf' || v === 'pocock';
}

/**
 * Partição de Boole clássica: cumulativa α*(t) (OBF) ou α·(k+1)/K (Pocock) e
 * incrementos que somam exatamente α. Usada quando `boundary: 'boole'` ou como
 * insumo do teste de perda de poder.
 */
export function booleBoundaryAlphas(
  fractions: readonly number[],
  scheme: SpendingScheme,
  alpha: number = GATE_ALPHA,
): number[] {
  const K = fractions.length;
  if (K === 0) return [];
  const cumulativos = fractions.map((t, idx) =>
    scheme === 'pocock' ? Math.min(alpha, (alpha * (idx + 1)) / K) : obfCumulativeAlpha(t, alpha),
  );
  const out: number[] = [];
  let soma = 0;
  for (let k = 0; k < K; k += 1) {
    const alvo = k === K - 1 ? Math.max(0, alpha - soma) : Math.max(0, cumulativos[k]! - (k > 0 ? cumulativos[k - 1]! : 0));
    out.push(alvo);
    soma += alvo;
  }
  return out;
}

/** Semente fixa da calibração da fronteira conjunta (determinística). */
const BOUNDARY_SEED = 0x4532_4f42; // "E2OB"
/** Caminhos da calibração (antitéticos; erro de Monte Carlo ~0,001 na FWER). */
const BOUNDARY_PATHS = 150_000;
/** Cache por (esquema, α, frações) — a calibração é chamada a cada parada/iteração. */
const boundaryCache = new Map<string, number[]>();

/** Probabilidade (simulada) de cruzar a fronteira em ALGUMA parada sob H0 (incrementos normais aninhados). */
function crossingProbability(
  fractions: readonly number[],
  scheme: SpendingScheme,
  c: number,
  paths: number,
): number {
  const rng = mulberry32(BOUNDARY_SEED);
  const K = fractions.length;
  const pares = Math.ceil(paths / 2);
  let hits = 0;
  for (let p = 0; p < pares; p += 1) {
    let s = 0;
    let sAnti = 0;
    let prev = 0;
    let hit = false;
    let hitAnti = false;
    for (let k = 0; k < K; k += 1) {
      const t = fractions[k]!;
      const dt = Math.max(0, t - prev);
      prev = t;
      const u1 = Math.max(rng(), 1e-12);
      const u2 = rng();
      const r = Math.sqrt(-2 * Math.log(u1));
      const z = r * Math.cos(2 * Math.PI * u2);
      const inc = z * Math.sqrt(dt);
      s += inc;
      sAnti -= inc;
      const b = scheme === 'obf' ? c / Math.sqrt(t) : c;
      if (!hit && s / Math.sqrt(t) >= b) hit = true;
      if (!hitAnti && sAnti / Math.sqrt(t) >= b) hitAnti = true;
    }
    if (hit) hits += 1;
    if (hitAnti) hits += 1;
  }
  return hits / (pares * 2);
}

/**
 * Fronteira OBF/Pocock calibrada na distribuição CONJUNTA entre paradas:
 * incrementos normais aninhados com correlação √(t_j/t_k) (o mesmo processo de
 * informação da troca de sinais). A constante `c` é calibrada por bisseção
 * determinística para P(alguma parada cruzar) = α; o α nominal da parada k é
 * `1−Φ(c/√t_k)` (OBF) ou `1−Φ(c)` (Pocock). A soma dos nominais pode passar de
 * α (como na fronteira OBF clássica); quem controla a FWER é a probabilidade
 * conjunta, verificada na grade de troca de sinais do laboratório.
 */
export function jointBoundaryAlphas(
  fractions: readonly number[],
  scheme: SpendingScheme,
  alpha: number = GATE_ALPHA,
): number[] {
  const ts = fractions.map((x) => (x > 1 ? 1 : x));
  if (ts.length === 0) return [];
  if (ts.length === 1) return [alpha];
  const key = `${scheme}|${alpha}|${ts.map((x) => x.toFixed(8)).join(',')}`;
  const cached = boundaryCache.get(key);
  if (cached) return [...cached];
  let lo = 0.5;
  let hi = 4;
  for (let it = 0; it < 24; it += 1) {
    const mid = (lo + hi) / 2;
    const p = crossingProbability(ts, scheme, mid, BOUNDARY_PATHS);
    if (p > alpha) lo = mid;
    else hi = mid;
  }
  const c = (lo + hi) / 2;
  const alphas = ts.map((t) => Math.min(1, Math.max(0, 1 - normalCdf(scheme === 'obf' ? c / Math.sqrt(t) : c))));
  if (boundaryCache.size > 64) boundaryCache.clear();
  boundaryCache.set(key, alphas);
  return [...alphas];
}

/** Frações cumulativas do `'auto'` conforme o perfil de rigor. */
export function autoLookFractions(rigor?: RigorProfile): number[] {
  if (rigor === 'rapido') return [1];
  if (rigor === 'rigoroso' || rigor === 'exaustivo') return [...LOOKS_AUTO_4];
  return [...LOOKS_AUTO_3];
}

/** Contagens de seleção do modo `'auto'`: 3 ou 4 paradas, 1ª nunca abaixo de 20. */
export function autoLookCounts(nSelecao: number, rigor?: RigorProfile): number[] {
  const n = Math.max(0, Math.floor(nSelecao));
  if (n === 0) return [];
  // Abaixo do piso da 1ª parada não há como pré-registrar 3/4 paradas: uma só.
  if (n < LOOKS_FIRST_MIN) return [n];
  const fracoes = autoLookFractions(rigor);
  const brutos = fracoes.map((f) => Math.min(n, Math.max(LOOKS_FIRST_MIN, Math.ceil(f * n))));
  brutos[brutos.length - 1] = n;
  const out: number[] = [];
  for (const c of brutos) if (out.length === 0 || c > out[out.length - 1]!) out.push(c);
  return out;
}

/**
 * Normaliza uma lista EXPLÍCITA de contagens de seleção: capa em nSelecao,
 * remove repetidas e garante a parada final em nSelecao (a última parada sempre
 * cobre toda a seleção). Devolve também as notas de ajuste.
 */
export function normalizeLookCounts(list: readonly number[], nSelecao: number): { counts: number[]; notes: string[] } {
  const n = Math.max(0, Math.floor(nSelecao));
  const notes: string[] = [];
  if (n === 0) return { counts: [], notes };
  const capadas = list.map((v) => {
    if (v > n) {
      notes.push(`parada ${v} acima dos ${n} cenários de seleção: capada para ${n}`);
      return n;
    }
    return v;
  });
  const counts: number[] = [];
  for (const c of capadas) if (counts.length === 0 || c > counts[counts.length - 1]!) counts.push(c);
  if (counts[counts.length - 1] !== n) {
    notes.push(`última parada estendida de ${counts[counts.length - 1] ?? 0} para ${n} cenários de seleção`);
    counts.push(n);
  }
  return { counts, notes };
}

/**
 * Planeja as paradas a partir do nº de cenários de SELEÇÃO e da config.
 *
 * - `'auto'`: 3 paradas (1/4, 1/2, 1) ou 4 (1/8, 1/4, 1/2, 1) conforme o
 *   perfil (`rigoroso`/`exaustivo` = 4; `rapido` = 1; senão 3), com a 1ª nunca
 *   abaixo de 20 cenários (quando a seleção tem menos de 20, uma parada só);
 * - lista explícita: validada (`looksListIssue`), capada no disponível e
 *   sempre com a parada final em nSelecao;
 * - `'off'`/ausente: `enabled: false` (o `fixed-n` é quem roda).
 *
 * O α de cada parada é o incremento de α*(t) (Boole: Σ α_k = α = 0,05). O B do
 * Monte Carlo é `max(10.000, ceil(20/α_k))`; se passar do teto de 100.000, a
 * parada vira "só futilidade" (`futilityOnly`).
 */
export function planLooks(nSelecao: number, cfg?: LooksPlanConfig | null): LookPlan {
  const n = Math.max(0, Math.floor(nSelecao));
  const scheme = isSpendingScheme(cfg?.sampling?.spending) ? cfg!.sampling!.spending! : DEFAULT_SPENDING;
  const looks = cfg?.sampling?.looks;
  const base = {
    scheme,
    alpha: GATE_ALPHA,
    boundary: cfg?.boundary !== undefined && BOUNDARY_KINDS.includes(cfg.boundary) ? cfg.boundary : DEFAULT_BOUNDARY,
    nSelection: n,
    issues: [] as string[],
    notes: [] as string[],
  };
  if (looks === undefined || looks === 'off') return { ...base, enabled: false, stops: [] };

  let counts: number[];
  let notes: string[] = [];
  if (looks === 'auto') {
    counts = autoLookCounts(n, cfg?.rigor);
  } else if (Array.isArray(looks)) {
    const issue = looksListIssue(looks);
    if (issue) return { ...base, enabled: true, stops: [], issues: [issue] };
    const norm = normalizeLookCounts(looks, n);
    counts = norm.counts;
    notes = norm.notes;
  } else {
    return {
      ...base,
      enabled: true,
      stops: [],
      issues: ['sampling.looks deve ser "auto", "off" ou uma lista crescente de cenários de seleção'],
    };
  }
  if (counts.length === 0) return { ...base, enabled: true, stops: [], notes };

  // α nominal de cada parada: fronteira conjunta (default) ou partição de Boole.
  // A fronteira conjunta é o fallback do item 9 da E2: a soma de Boole deixava a
  // última parada com α=0,04 e custava 4,0 pp de poder em n=100/+10 pp.
  const fracoes = counts.map((c) => c / n);
  const alphas =
    base.boundary === 'boole'
      ? booleBoundaryAlphas(fracoes, scheme, GATE_ALPHA)
      : jointBoundaryAlphas(fracoes, scheme, GATE_ALPHA);
  const cumulativos: number[] = [];
  let acumulado = 0;
  for (const a of alphas) {
    acumulado += a;
    cumulativos.push(acumulado);
  }
  const stops: LookStop[] = counts.map((c, idx) => {
    const alpha = alphas[idx]!;
    // α inalcançável: o B exigido (20/α) passaria do teto fechado.
    const exigido = alpha > 0 ? Math.ceil(LOOKS_MC_B_FACTOR / alpha) : Infinity;
    const futilityOnly = !(exigido <= LOOKS_MC_B_MAX);
    return {
      index: idx,
      n: c,
      t: c / n,
      alpha,
      alphaCumulative: cumulativos[idx]!,
      mcB: futilityOnly ? 0 : Math.max(LOOKS_MC_B_MIN, exigido),
      futilityOnly,
    };
  });
  return { ...base, enabled: true, stops, notes };
}

// ---------------------------------------------------------------------------
// Layout: paradas (cenários de seleção) → blocos de ÍNDICES de etapa
// ---------------------------------------------------------------------------

/** Layout executável: plano das paradas + partição dos estágios da run em blocos. */
export interface SequentialLayout {
  plan: LookPlan;
  /** Cenários de seleção (n) sobre os quais o plano foi resolvido. */
  nSelection: number;
  /** Índices de etapa que são cenários de seleção, em ordem. */
  selectionStageIndices: number[];
  /** Partição exata de 0..stageCount−1 (uma entrada por bloco/parada). */
  blocks: number[][];
}

function range(start: number, end: number): number[] {
  return Array.from({ length: Math.max(0, end - start + 1) }, (_, i) => start + i);
}

/**
 * Resolve o plano das paradas em BLOCOS de índices de etapa.
 *
 * Na iteração 0 a run cobre a sessão inteira (o split de holdout só congela
 * depois): os cenários de holdout são intercalados determinísticos de
 * `splitHoldout`, então a k-ésima parada termina no índice da (n_k)-ésima etapa
 * de SELEÇÃO (a última parada cobre também as etapas de holdout restantes).
 * Assim o bloco k revela exatamente n_k cenários de seleção — o teste e o gasto
 * de α não dependem de quantos cenários de holdout caíram no caminho.
 * Nas iterações > 0 a run já é pinada no treino: o bloco k termina em n_k − 1.
 */
export function buildSequentialLayout(
  stageCount: number,
  iteration: number,
  cfg?: SequentialConfig | null,
): SequentialLayout {
  const nStages = Math.max(0, Math.floor(stageCount));
  const ratio = cfg?.holdoutRatio ?? HOLDOUT_RATIO_DEFAULT;
  let selectionStageIndices: number[];
  if (iteration === 0) {
    // D4: split pinado/por data → índices de seleção vindos do
    // `resolveHoldoutPlan`; sem eles, `splitHoldout` de hoje (o de sempre).
    const informados = Array.isArray(cfg?.selectionIndices)
      ? [...new Set(cfg!.selectionIndices!)].filter((i) => Number.isInteger(i) && i >= 0 && i < nStages).sort((a, b) => a - b)
      : [];
    if (informados.length > 0) {
      selectionStageIndices = informados;
    } else {
      // D4: sem índices prontos, com `training.holdout` e specs exatas o split
      // sai do MESMO resolvedor (`resolveHoldoutPlan`); sem o campo, `splitHoldout`
      // de hoje (byte a byte).
      const exatas =
        cfg?.holdout !== undefined
          ? exactHoldoutSpecs({
              ...(cfg.customStages ? { customStages: cfg.customStages } : {}),
              ...(cfg.scenarioSeed ? { scenarioSeed: cfg.scenarioSeed } : {}),
              ...(cfg.stages !== undefined ? { stages: cfg.stages } : {}),
            })
          : undefined;
      if (exatas && exatas.length === nStages) {
        selectionStageIndices = resolveHoldoutPlan(exatas, {
          holdoutRatio: ratio,
          holdout: cfg!.holdout,
        }).selectionIndices;
      } else {
        // `splitHoldout` devolve os próprios índices (lista de 0..n−1): os de
        // treino são os cenários de seleção da iteração 0.
        const split = splitHoldout(
          Array.from({ length: nStages }, (_, i) => i),
          ratio,
        );
        selectionStageIndices = [...split.train].sort((a, b) => a - b);
      }
    }
  } else {
    selectionStageIndices = Array.from({ length: nStages }, (_, i) => i);
  }
  const nSelection = selectionStageIndices.length;
  const plan = planLooks(nSelection, cfg);
  if (plan.issues.length > 0) {
    return { plan, nSelection, selectionStageIndices, blocks: [] };
  }
  // `looks: 'off'`/ausente: um bloco único (o fixed-n não passa por aqui).
  const counts = plan.enabled && plan.stops.length > 0 ? plan.stops.map((s) => s.n) : nSelection > 0 ? [nSelection] : [];
  if (counts.length === 0) return { plan, nSelection, selectionStageIndices, blocks: [] };

  const blocks: number[][] = [];
  let inicio = 0;
  for (let k = 0; k < counts.length; k += 1) {
    const ultima = k === counts.length - 1;
    let fim: number;
    if (ultima) fim = nStages - 1;
    else if (iteration === 0) fim = selectionStageIndices[Math.min(nSelection, counts[k]!) - 1] ?? nStages - 1;
    else fim = Math.min(nStages - 1, counts[k]! - 1);
    if (fim < inicio) fim = inicio;
    blocks.push(range(inicio, fim));
    inicio = fim + 1;
  }
  return { plan, nSelection, selectionStageIndices, blocks };
}

/** Parada efetiva para uma decisão (o plano desligado vira uma única parada em t=1). */
function effectiveStops(layout: SequentialLayout): LookStop[] {
  if (layout.plan.stops.length > 0) return layout.plan.stops;
  if (layout.nSelection <= 0) return [];
  return [
    {
      index: 0,
      n: layout.nSelection,
      t: 1,
      alpha: GATE_ALPHA,
      alphaCumulative: GATE_ALPHA,
      mcB: LOOKS_MC_B_MIN,
      futilityOnly: false,
    },
  ];
}

// ---------------------------------------------------------------------------
// Futilidade (limite superior de confiança do ganho)
// ---------------------------------------------------------------------------

export interface FutilityCandidate {
  id: string;
  /** Pares completos (candidato e régua observados). */
  n: number;
  /** Δ médio observado (p.p.). */
  gainPp: number;
  /** Limite superior unilateral de 95% do ganho (p.p.) — Infinity sem pares suficientes. */
  upperPp: number;
  /** Ganho mínimo aplicável (config ou default max(1; 50/n)). */
  minGain: number;
  /** true = mesmo o limite superior fica abaixo do ganho mínimo. */
  belowMinGain: boolean;
}

export interface FutilityAssessment {
  /** true = NENHUM candidato pode alcançar o ganho mínimo: encerra `no-gain` sem gastar α. */
  futile: boolean;
  /** Candidato com maior Δ médio (auditoria; ausente sem candidatos). */
  bestId?: string;
  bestGainPp?: number;
  candidates: FutilityCandidate[];
}

const isNum = (v: PairScore): v is number => typeof v === 'number' && Number.isFinite(v);

/**
 * Limite superior unilateral de 95% do ganho pareado (candidato − régua), em
 * p.p. Aproximação normal sobre os pares completos: média + z·EP amostral. Sem
 * 2 pares completos não há como concluir futilidade → Infinity.
 */
export function pairedGainUpperPp(control: readonly PairScore[], candidate: readonly PairScore[]): number {
  let n = 0;
  let soma = 0;
  let soma2 = 0;
  const total = Math.min(control.length, candidate.length);
  for (let i = 0; i < total; i += 1) {
    const c = control[i];
    const v = candidate[i];
    if (!isNum(c) || !isNum(v)) continue;
    const d = v - c;
    n += 1;
    soma += d;
    soma2 += d * d;
  }
  if (n < 2) return Infinity;
  const media = soma / n;
  const variancia = Math.max(0, (soma2 - n * media * media) / (n - 1));
  const ep = Math.sqrt(variancia / n);
  return (media + LOOKS_FUTILITY_Z * ep) * 100;
}

/**
 * Avalia a FUTILIDADE da parada: para cada candidato, o limite superior de 95%
 * do ganho e o ganho mínimo aplicável; se TODOS ficarem abaixo, a iteração
 * encerra `no-gain` sem rodar o teste (sem gastar α). Candidato sem pares
 * suficientes impede a conclusão (conservador).
 */
export function assessStopFutility(input: {
  controlId: string;
  candidateIds: readonly string[];
  scoresById: Readonly<Record<string, readonly PairScore[] | undefined>>;
  minGain?: number;
}): FutilityAssessment {
  const control = input.scoresById[input.controlId] ?? [];
  const candidates: FutilityCandidate[] = [];
  for (const id of input.candidateIds) {
    const cand = input.scoresById[id] ?? [];
    const total = Math.min(control.length, cand.length);
    let n = 0;
    let soma = 0;
    for (let i = 0; i < total; i += 1) {
      const c = control[i];
      const v = cand[i];
      if (!isNum(c) || !isNum(v)) continue;
      n += 1;
      soma += v - c;
    }
    const gainPp = n > 0 ? (soma / n) * 100 : 0;
    const upperPp = pairedGainUpperPp(control, cand);
    const minGain = resolveMinGain(input.minGain, n).minGain;
    const belowMinGain = n >= 2 && upperPp < minGain - LOOKS_EPS;
    candidates.push({ id, n, gainPp, upperPp, minGain, belowMinGain });
  }
  let best: FutilityCandidate | undefined;
  for (const c of candidates) {
    if (!best || c.gainPp > best.gainPp) best = c;
  }
  const futile = candidates.length > 0 && candidates.every((c) => c.belowMinGain);
  return {
    futile,
    ...(best ? { bestId: best.id, bestGainPp: best.gainPp } : {}),
    candidates,
  };
}

// ---------------------------------------------------------------------------
// Decisão por parada
// ---------------------------------------------------------------------------

const round2 = (x: number): number => Number(x.toFixed(2)) + 0;
const round4p = (p: number): number => Number(p.toPrecision(4));

function terminalDecision(decisions: readonly SelectionDecision[]): SelectionDecision | undefined {
  for (let i = decisions.length - 1; i >= 0; i -= 1) {
    const d = decisions[i]!;
    if (d.action === 'promote' || d.action === 'stop') return d;
  }
  return undefined;
}

/** Reaproveita a decisão terminal de um bloco na fase `final`, sem o `look` já emitido. */
function reuseTerminal(decision: SelectionDecision): SelectionDecision {
  const meta = decision.meta;
  if (!meta) return decision;
  const { look: _look, ...rest } = meta;
  const { meta: _m, ...base } = decision;
  return Object.keys(rest).length > 0 ? { ...base, meta: rest } : base;
}

function layoutForEvidence(evidence: SelectionEvidence): SequentialLayout {
  return buildSequentialLayout(evidence.stages.length, evidence.iteration, {
    ...evidence.config,
    ...(evidence.selectionIndices !== undefined ? { selectionIndices: evidence.selectionIndices } : {}),
  });
}

function alphaSpentBefore(evidence: SelectionEvidence): number {
  let soma = 0;
  for (const d of evidence.decisions) {
    const look = d.meta?.look as IterationLookRecord | undefined;
    if (look && typeof look.alphaSpent === 'number') soma = Math.max(soma, look.alphaSpent);
  }
  return soma;
}

const LOOK_GAIN_META = { gainFromReeval: true } as const;

function decideAtStop(
  evidence: SelectionEvidence,
  stop: LookStop,
  layout: SequentialLayout,
  blockIndex: number,
): SelectionDecision {
  const controlId = evidence.controlId;
  const isFinal = evidence.phase === 'final';
  const revelados = revealedSelectionStages(evidence);
  const eliminated = new Set(evidence.eliminatedContestantIds);
  const candidatos = evidence.contestants
    .filter((c) => c.id !== controlId && !eliminated.has(c.id))
    .map((c) => c.id);
  const scoresById = stageScoresByContestant(revelados.stages, [controlId, ...candidatos]);
  const fut = assessStopFutility({
    controlId,
    candidateIds: candidatos,
    scoresById,
    ...(evidence.minGain !== undefined ? { minGain: evidence.minGain } : {}),
  });

  const baseLook = {
    look: stop.index,
    blockIndex,
    stageIndices: [...evidence.blockStages],
    nSelection: stop.n,
    t: stop.t,
    alpha: stop.alpha,
    alphaCumulative: stop.alphaCumulative,
    mcB: stop.mcB,
    futilityOnly: stop.futilityOnly,
    nRevealed: revelados.stages.length,
    ...(typeof evidence.spentUsd === 'number' ? { spentUsd: evidence.spentUsd } : {}),
  };
  const alphaAntes = alphaSpentBefore(evidence);

  // 1) FUTILIDADE — encerra `no-gain` sem gastar α (não roda o teste).
  if (fut.futile) {
    const look: IterationLookRecord = {
      ...baseLook,
      outcome: 'no-gain',
      tested: false,
      futility: true,
      alphaSpent: alphaAntes,
      ...(fut.bestId ? { bestId: fut.bestId } : {}),
      ...(fut.bestGainPp !== undefined ? { gainPp: round2(fut.bestGainPp) } : {}),
    };
    return {
      action: 'stop',
      controlId,
      ...(fut.bestId ? { bestId: fut.bestId } : {}),
      ...(fut.bestGainPp !== undefined ? { gain: round2(fut.bestGainPp) } : {}),
      reason: 'no-gain',
      meta: { ...LOOK_GAIN_META, futility: true, look },
    };
  }

  // 2) PARADA "SÓ FUTILIDADE" — α inalcançável: não tenta rejeitar.
  if (stop.futilityOnly) {
    const look: IterationLookRecord = {
      ...baseLook,
      outcome: isFinal ? 'held' : 'continue',
      tested: false,
      alphaSpent: alphaAntes,
      ...(fut.bestId ? { bestId: fut.bestId } : {}),
      ...(fut.bestGainPp !== undefined ? { gainPp: round2(fut.bestGainPp) } : {}),
    };
    if (!isFinal) {
      return { action: 'continue', controlId, reason: 'futility-only', meta: { ...LOOK_GAIN_META, look } };
    }
    return {
      action: 'stop',
      controlId,
      ...(fut.bestId ? { bestId: fut.bestId } : {}),
      ...(fut.bestGainPp !== undefined ? { gain: round2(fut.bestGainPp) } : {}),
      reason: 'futility-only',
      meta: { ...LOOK_GAIN_META, look },
    };
  }

  // 3) TESTE da parada: max-T com o α_k do gasto cumulativo + guardas de hoje.
  const gate = evaluateSelectionLookGate(evidence, {
    alpha: stop.alpha,
    iterations: stop.mcB,
    seed: GATE_SEED + stop.index,
  });
  const pick = gate.pick;
  const pAdjusted = pick.gate?.test?.pAdjusted;
  const gainPp = pick.gate ? pick.gate.gainPp : round2(pick.gain);
  const bestId = pick.best?.id;
  const alphaSpent = alphaAntes + stop.alpha;
  const baseGateLook = {
    ...baseLook,
    tested: true,
    ...(pAdjusted !== undefined ? { pAdjusted } : {}),
    ...(bestId ? { bestId } : {}),
    gainPp: round2(gainPp),
    alphaSpent,
  };

  if (pick.isWinner && pick.best) {
    const look: IterationLookRecord = {
      ...baseGateLook,
      outcome: 'promote',
      candidateId: pick.best.id,
    };
    return {
      action: 'promote',
      candidateId: pick.best.id,
      controlId,
      bestId: pick.best.id,
      gain: gainPp,
      ...(pick.gate ? { gate: pick.gate } : {}),
      reason: 'promoted',
      meta: { ...LOOK_GAIN_META, look },
    };
  }

  if (!isFinal) {
    const look: IterationLookRecord = { ...baseGateLook, outcome: 'continue' };
    return {
      action: 'continue',
      controlId,
      ...(bestId ? { bestId } : {}),
      gain: gainPp,
      reason: 'look',
      meta: { ...LOOK_GAIN_META, look },
    };
  }

  const inconclusive = pick.gate?.decision === 'inconclusive';
  const outcome: IterationLookRecord['outcome'] = inconclusive ? 'inconclusive' : 'held';
  const look: IterationLookRecord = { ...baseGateLook, outcome };
  return {
    action: 'stop',
    controlId,
    ...(bestId ? { bestId } : {}),
    gain: gainPp,
    ...(pick.gate ? { gate: pick.gate } : {}),
    reason: inconclusive ? 'inconclusive' : 'held',
    meta: { ...LOOK_GAIN_META, look },
  };
}

/**
 * Decide uma parada (fase `block`) ou a última parada / reaproveitamento de uma
 * parada terminal anterior (fase `final`).
 *
 * O contrato do adaptador de blocos do trainer adia o ÚLTIMO bloco para a fase
 * `final` (depois das finais/duelos): aqui as paradas 0..K−2 decidem na fase
 * `block`; se uma delas promoveu ou encerrou por futilidade, a fase `final`
 * devolve a MESMA decisão terminal (sem emitir um `look` duplicado); senão a
 * fase `final` roda a última parada.
 */
export function decideSequential(evidence: SelectionEvidence): SelectionDecision {
  const layout = layoutForEvidence(evidence);
  if (layout.plan.issues.length > 0) {
    throw new Error(`sampling.looks inválido: ${layout.plan.issues.join('; ')}`);
  }
  const stops = effectiveStops(layout);
  if (stops.length === 0) {
    // Run sem etapas: nada a promover nem a parar.
    return { action: 'stop', controlId: evidence.controlId, reason: 'no-scenarios' };
  }
  if (evidence.phase === 'final') {
    const terminal = terminalDecision(evidence.decisions);
    if (terminal) return reuseTerminal(terminal);
  }
  const blockIndex = evidence.phase === 'final' ? stops.length - 1 : evidence.blockIndex;
  const stop = stops[blockIndex];
  if (!stop) {
    // Plano ausente/mismatch (defensivo): não trava a sessão; a última parada decide.
    if (evidence.phase === 'block') return { action: 'continue', controlId: evidence.controlId };
    return decideAtStop(evidence, stops[stops.length - 1]!, layout, stops.length - 1);
  }
  return decideAtStop(evidence, stop, layout, blockIndex);
}

/** Plano de blocos da política sequencial (partição exata de 0..stageCount−1). */
export function planSequential(input: SelectionPlanInput): SelectionPlan {
  const layout = buildSequentialLayout(input.stageCount, input.iteration, {
    ...input.config,
    ...(input.selectionIndices !== undefined ? { selectionIndices: input.selectionIndices } : {}),
  });
  if (layout.plan.issues.length > 0) {
    throw new Error(`sampling.looks inválido: ${layout.plan.issues.join('; ')}`);
  }
  return { blocks: layout.blocks };
}

/** Política `sequential` (registrada em `policies/index.ts` quando `sampling.looks` está ligado). */
export const sequentialPolicy: SelectionPolicy = {
  id: SEQUENTIAL_POLICY_ID,
  plan: planSequential,
  decide: decideSequential,
};

/** Seletor do registro: `sampling.looks` presente e diferente de `'off'`. */
export function selectsSequential(cfg?: TrainingSeamConfig | null): boolean {
  const looks = cfg?.sampling?.looks;
  return looks !== undefined && looks !== 'off';
}

/** Scorer de conveniência (auditoria/testes): o exato `gainPp` que a parada usaria. */
export function lookConfigFor(config: TrainingConfig): LooksPlanConfig {
  return { sampling: config.sampling, ...(config.rigor !== undefined ? { rigor: config.rigor } : {}) };
}

/** Lista de ids de candidato elegíveis (sem a régua e sem eliminados) — reexport para testes. */
export function eligibleCandidateIds(contestants: readonly Contestant[], controlId: string, eliminated: readonly string[] = []): string[] {
  const fora = new Set(eliminated);
  return contestants.filter((c) => c.id !== controlId && !fora.has(c.id)).map((c) => c.id);
}
