// E6 — INCERTEZA E PARADA EM `compare` E `vary` (ROADMAP §7 E6).
//
// O ranking continua sendo por veredito e as finais por taxa de vitória (nada
// aqui muda ordem, placar ou finais). O que este módulo PURO acrescenta é a
// leitura estatística AO LADO do ranking:
//
//   • IC95 do judge-score por competidor, com o CENÁRIO como unidade (repetições
//     do mesmo cenário entram pela média daquele cenário — nunca como n
//     independente). Etapa `incomplete`/`early-stop`/erro fica de fora e o `n`
//     efetivo aparece ao lado do intervalo;
//   • líder × cada rival: teste pareado por troca de sinais com max-T entre os
//     rivais (Westfall-Young, o MESMO núcleo de `bestOfK.ts`). O teste é
//     BILATERAL: o líder é escolhido como o maior judge-score observado, então
//     um teste unilateral "líder > rival" rejeitaria ~2×α sob H0 (o líder é o
//     máximo de K!) e dois modelos idênticos não empatariam em 95% das
//     simulações. A bilateralidade sai do truque de 2K cópias: além de
//     `rival − líder`, entra no mesmo max-T a cópia `líder − rival` obtida por
//     `rival' = rival − 2·líder` com controle `−líder`; o p ajustado da cópia
//     positiva/negativa é exatamente P(máx |T*| ≥ |T_obs|), que controla a FWER
//     bilateral;
//   • `tieGroup` = líder + rivais que NÃO se separam dele; `separated` = o líder
//     se separa de todos os rivais (e está à frente de todos);
//   • `P(melhor)` por bootstrap PAREADO: reamostra CENÁRIOS (o mesmo índice para
//     todos os competidores, preservando a correlação dentro do cenário) e mede
//     a fração de reamostragens em que cada competidor tem a maior média; empate
//     na reamostragem divide o crédito;
//   • futilidade no teto: o limite superior de 95% do ganho do líder contra
//     algum rival, projetado para o teto de cenários, fica abaixo do mínimo
//     detectável no teto → os empatados não podem mais se separar e a run
//     encerra sem gastar os cenários restantes (`assessSeparationFutility`).
//
// Puro (sem Node, sem disco): roda no Node e no bundle do navegador (shim
// `web/src/engine/uncertainty.ts`). A mesma função alimenta `runs show`,
// `runs winner`, `runs export` e os dados do relatório (V3); a política de parada
// de `compare`/`vary` em `src/engine/blockPolicy.ts` reusa estas contas.
//
// Premissa honesta do max-T: a troca conjunta de sinais supõe o vetor de
// diferenças simétrico sob H0 — exata para K = 1, aproximada para K ≥ 2 (a mesma
// premissa de `bestOfK.ts`). O critério de aceite é empírico e está nos testes:
// dois modelos idênticos empatam em ≥95% das simulações; 3 modelos com +20 pp do
// líder e n = 200 separam em ≥90%.

import { bestOfKTest } from './bestOfK.js';
import { winnerFromStandings, type StandingsWinner } from './duelCore.js';
import {
  VERDICT_SCORE,
  invNormalCdf,
  mulberry32,
  studentTCritical,
  type PairScore,
} from '../stats.js';
import type { SignificanceMethod, Verdict } from '../types.js';

/** Formato do bloco de incerteza (JSON de `runs show`/`runs export`/relatório). */
export const UNCERTAINTY_SCHEMA = 'run-uncertainty@1';
/** α bilateral do IC e do teste líder × rivais. */
export const UNCERTAINTY_ALPHA = 0.05;
/** Reamostragens do bootstrap pareado de P(melhor). */
export const PBEST_RESAMPLES = 2000;
/** Seed fixa do bootstrap de P(melhor) (recomputar reproduz). */
export const PBEST_SEED = 1337;
/** Seed fixa do Monte Carlo do max-T líder × rivais. */
export const SEPARATION_SEED = 1337;
/** B default do max-T líder × rivais (o mesmo de `bestOfK.ts`). */
export const SEPARATION_MC_B = 10_000;
/** Teto do B no teste de parada (o p de Monte Carlo é válido em qualquer B). */
export const SEPARATION_MC_B_MAX = 20_000;
/** z unilateral de 95% do limite superior do ganho (mesmo da futilidade da E2). */
export const FUTILITY_UPPER_Z = 1.6448536269514722;

const ALPHA_TOL = 1e-9;

const isObs = (v: PairScore): v is number => typeof v === 'number' && Number.isFinite(v);
const round1 = (x: number): number => Math.round(x * 10) / 10 + 0;
const round4 = (x: number): number => Number(x.toFixed(4)) + 0;
/** p-valor: 6 casas em cima; em baixo, 3 algarismos — nunca vira 0 por arredondar. */
const roundP = (p: number): number => {
  if (!(p > 0)) return 0;
  return p >= 1e-4 ? Number(p.toFixed(6)) : Number(p.toPrecision(3));
};

// ---------------------------------------------------------------------------
// Entrada: record (ou evidência de bloco) → nota por CENÁRIO
// ---------------------------------------------------------------------------

/** Mínimo de uma etapa que a leitura de incerteza precisa. */
export interface UncertaintyStageLike {
  index?: number;
  error?: string;
  incomplete?: boolean;
  skipped?: 'early-stop';
  referenceJudge?: {
    verdictByContestant?: Record<string, Verdict | undefined>;
    verdictsByRep?: Record<string, readonly (Verdict | undefined)[] | undefined>;
  } | null;
  judge?: { verdictByContestant?: Record<string, Verdict | undefined> } | null;
}

/** O que `runUncertainty` lê de um record (estrutural: aceita `RunRecord`). */
export interface UncertaintyRecordLike {
  stages: readonly UncertaintyStageLike[];
  contestants: readonly { id: string; label?: string }[];
  judgeScoreByContestant?: Record<string, number>;
}

export interface RunUncertaintyOptions {
  /** Líder a testar (ex.: vencedor das finais em `runs winner`); ausente = topo do judge-score. */
  leaderId?: string | null;
  alpha?: number;
  /** B do max-T líder × rivais (ausente: 10.000; exato é automático quando cabe). */
  iterations?: number;
  seed?: number;
  /** Reamostragens de P(melhor) (ausente: 2.000). */
  resamples?: number;
}

/** Um veredito `v` vale como observação? (ausente/inválido = sem veredito). */
function isVerdict(v: unknown): v is Verdict {
  return v === 'resolve' || v === 'parcial' || v === 'nao';
}

interface RulerChoice {
  ruler: 'reference' | 'listwise';
  /** Etapas que contam como cenário (completas: sem erro/incomplete/early-stop). */
  stageIndexes: number[];
}

/**
 * Régua primária: referência se alguma etapa observável tem julgamento por
 * referência; senão listwise (records antigos). Etapa `skipped: 'early-stop'`,
 * `incomplete` ou com `error` fica FORA — é a mesma regra do judge-score.
 */
function chooseRuler(stages: readonly UncertaintyStageLike[]): RulerChoice {
  const observaveis = stages.filter((s) => s && !s.incomplete && !s.skipped && !s.error);
  const ruler: 'reference' | 'listwise' = observaveis.some((s) => s.referenceJudge) ? 'reference' : 'listwise';
  return { ruler, stageIndexes: observaveis.map((s) => s.index ?? -1) };
}

interface ScenarioObservation {
  /** Nota do cenário na escala 0..1 (média das repetições válidas). */
  score: number;
  /** Observações brutas (cenário × repetição) que formaram a nota. */
  observations: number;
}

/**
 * Nota de UM competidor num cenário, com repetições agrupadas POR CENÁRIO.
 * `verdictsByRep` (agente/E4) entra pela média das repetições válidas daquele
 * cenário; sem ele, vale o veredito agregado da etapa (1 observação).
 */
function scenarioObservation(
  stage: UncertaintyStageLike,
  contestantId: string,
  ruler: 'reference' | 'listwise',
): ScenarioObservation | null {
  if (!stage || stage.incomplete || stage.skipped || stage.error) return null;
  const bearer = ruler === 'reference' ? stage.referenceJudge : stage.judge;
  if (!bearer) return null;
  const reps = ruler === 'reference' ? stage.referenceJudge?.verdictsByRep?.[contestantId] : undefined;
  if (Array.isArray(reps) && reps.length > 0) {
    let sum = 0;
    let n = 0;
    for (const v of reps) {
      if (!isVerdict(v)) continue;
      sum += VERDICT_SCORE[v];
      n += 1;
    }
    if (n > 0) return { score: sum / n, observations: n };
  }
  const v = bearer.verdictByContestant?.[contestantId];
  if (!isVerdict(v)) return null;
  return { score: VERDICT_SCORE[v], observations: 1 };
}

interface ScenarioTable {
  ruler: 'reference' | 'listwise';
  stageIndexes: number[];
  /** Por competidor: nota por cenário (null = sem observação naquele cenário). */
  scoresById: Record<string, PairScore[]>;
  /** Observações brutas (cenário × repetição) por competidor. */
  observationsById: Record<string, number>;
  excluded: { incomplete: number; skipped: number; error: number; total: number };
}

/** Monta a tabela cenário × competidor (escala 0..1) a partir do record. */
function buildScenarioTable(record: UncertaintyRecordLike): ScenarioTable {
  const stages = record.stages ?? [];
  const ids = (record.contestants ?? []).map((c) => c.id);
  const { ruler, stageIndexes } = chooseRuler(stages);
  const observaveis = stages.filter((s) => s && !s.incomplete && !s.skipped && !s.error);
  const scoresById: Record<string, PairScore[]> = {};
  const observationsById: Record<string, number> = {};
  for (const id of ids) {
    const scores: PairScore[] = [];
    let observations = 0;
    for (const st of observaveis) {
      const obs = scenarioObservation(st, id, ruler);
      if (obs) {
        scores.push(obs.score);
        observations += obs.observations;
      } else {
        scores.push(null);
      }
    }
    scoresById[id] = scores;
    observationsById[id] = observations;
  }
  let incomplete = 0;
  let skipped = 0;
  let error = 0;
  for (const s of stages) {
    if (!s) continue;
    if (s.skipped === 'early-stop') skipped += 1;
    else if (s.incomplete) incomplete += 1;
    else if (s.error) error += 1;
  }
  return {
    ruler,
    stageIndexes,
    scoresById,
    observationsById,
    excluded: { incomplete, skipped, error, total: stages.length },
  };
}

// ---------------------------------------------------------------------------
// IC95 do judge-score por competidor (cenário como unidade)
// ---------------------------------------------------------------------------

export interface ContestantUncertainty {
  id: string;
  label?: string;
  /** Média do judge-score (0–100) nos cenários completos observados; null sem observação. */
  mean: number | null;
  /** IC95% bilateral (t de Student em n−1 g.l.), em pontos de judge-score; null sem observação. */
  ci95: [number, number] | null;
  /** Cenários com veredito (a unidade do IC; repetições agrupadas por cenário). */
  n: number;
  /** Cenários completos considerados (o denominador possível do n). */
  nScenarios: number;
  /** Observações brutas (cenário × repetição) que entraram. */
  observations: number;
  /** Método do intervalo: `t` (n ≥ 2) ou `insuficiente` (n = 1, reta honesta [0;100]). */
  method: 't' | 'insuficiente' | 'vazio';
}

/**
 * Média e IC95% de um vetor de notas por cenário (escala 0..1), em pontos de
 * judge-score (0..100). O intervalo é o t bilateral de n−1 g.l., limitado à
 * escala [0,100]: com n = 1 não há variância estimável e o IC honesto é a escala
 * inteira; com n = 0 não há intervalo.
 */
export function meanCi95(
  scores: readonly PairScore[],
  opts?: { alpha?: number },
): { mean: number | null; ci95: [number, number] | null; n: number; method: 't' | 'insuficiente' | 'vazio' } {
  const vals: number[] = [];
  for (const v of scores) if (isObs(v)) vals.push(v * 100);
  const n = vals.length;
  if (n === 0) return { mean: null, ci95: null, n: 0, method: 'vazio' };
  let sum = 0;
  for (const v of vals) sum += v;
  const mean = sum / n;
  if (n === 1) return { mean: round1(mean), ci95: [0, 100], n: 1, method: 'insuficiente' };
  let ss = 0;
  for (const v of vals) ss += (v - mean) ** 2;
  const sd = Math.sqrt(ss / (n - 1));
  const se = sd / Math.sqrt(n);
  const alpha = opts?.alpha ?? UNCERTAINTY_ALPHA;
  const tCrit = studentTCritical(1 - alpha, n - 1);
  const lo = Math.max(0, mean - tCrit * se);
  const hi = Math.min(100, mean + tCrit * se);
  return { mean: round1(mean), ci95: [round1(lo), round1(hi)], n, method: 't' };
}

// ---------------------------------------------------------------------------
// Líder × rivais: teste pareado bilateral com max-T
// ---------------------------------------------------------------------------

export interface RivalTest {
  id: string;
  /** Δ observado líder − rival (p.p.; positivo = líder à frente). */
  deltaPp: number;
  /** p bilateral AJUSTADO pelo max-T entre os rivais (o menor entre as 2 cópias). */
  pAdjusted: number;
  /** true = líder à frente E p ≤ α. */
  separated: boolean;
  /** Pares completos líder × rival. */
  n: number;
}

export interface SeparationResult {
  leaderId: string | null;
  /** true = o líder se separa de TODOS os rivais (vacuamente true sem rivais com dados). */
  separated: boolean;
  /** Líder + rivais que NÃO se separam dele (ordem: líder primeiro; rivais na ordem de `ids`). */
  tieGroup: string[];
  tests: RivalTest[];
  alpha: number;
  method: {
    separation: 'max-t-bilateral';
    /** `exact` = enumeração agrupada (sem B); `monte-carlo` = B sorteado. */
    enumeration: SignificanceMethod;
    /** B do Monte Carlo; ausente no exato. */
    iterations?: number;
    seed?: number;
  };
}

/** Média observada (escala 0..1) ignorando ausentes; null sem observação. */
function observedMean(scores: readonly PairScore[] | undefined): number | null {
  if (!scores) return null;
  let sum = 0;
  let n = 0;
  for (const v of scores) {
    if (!isObs(v)) continue;
    sum += v;
    n += 1;
  }
  return n > 0 ? sum / n : null;
}

/** Competidor com maior média observada (empate: ordem de `ids`); null sem dados. */
export function pickLeaderId(
  ids: readonly string[],
  scoresById: Readonly<Record<string, readonly PairScore[] | undefined>>,
): string | null {
  let bestId: string | null = null;
  let bestMean = -Infinity;
  for (const id of ids) {
    const mean = observedMean(scoresById[id]);
    if (mean === null) continue;
    if (mean > bestMean) {
      bestMean = mean;
      bestId = id;
    }
  }
  return bestId;
}

/**
 * Teste pareado BILATERAL líder × cada rival, com max-T entre os rivais.
 *
 * As notas vêm na escala 0..1, no MESMO vetor de cenários para todos. Pares sem
 * observação em qualquer lado saem dos dois (nunca imputados). O p ajustado é o
 * da cópia positiva/negativa (`min(pAdj[2k], pAdj[2k+1])`), que no step-down
 * equivale a P(máx_j |T*_j| ≥ |T_obs|) — controla a FWER bilateral.
 *
 * `separated` exige as duas coisas: p ≤ α E líder observado à frente do rival
 * (média maior). Se um rival estiver significativamente À FRENTE do líder
 * (possível quando o líder vem das finais e não do judge-score), ele entra no
 * `tieGroup` e a separação é false — `--require-separation` só aceita um líder
 * provadamente acima de todos.
 */
export function analyzeLeaderSeparation(input: {
  ids: readonly string[];
  scoresById: Readonly<Record<string, readonly PairScore[] | undefined>>;
  leaderId?: string | null;
  alpha?: number;
  iterations?: number;
  seed?: number;
}): SeparationResult {
  const alpha = input.alpha ?? UNCERTAINTY_ALPHA;
  // Líder forçado (ex.: vencedor das finais) é respeitado mesmo sem observação:
  // sem dado ele não se separa de ninguém (nunca trocamos pelo topo em silêncio).
  const forced =
    typeof input.leaderId === 'string' && input.ids.includes(input.leaderId) ? input.leaderId : null;
  const leaderId = forced ?? pickLeaderId(input.ids, input.scoresById);
  if (leaderId === null) {
    return {
      leaderId: null,
      separated: false,
      tieGroup: [],
      tests: [],
      alpha,
      method: { separation: 'max-t-bilateral', enumeration: 'exact' },
    };
  }
  const rivals = input.ids.filter((id) => id !== leaderId);
  if (rivals.length === 0) {
    return {
      leaderId,
      separated: true,
      tieGroup: [leaderId],
      tests: [],
      alpha,
      method: { separation: 'max-t-bilateral', enumeration: 'exact' },
    };
  }
  const leader = input.scoresById[leaderId] ?? [];
  // Cópia negativa do líder como controle: T = variante − controle.
  const control = leader.map((v) => (isObs(v) ? -v : null));
  const variants: PairScore[][] = [];
  for (const id of rivals) {
    const rival = input.scoresById[id] ?? [];
    // Cópia A: +rival' com rival' = −rival → T_A = média(líder − rival).
    variants.push(rival.map((v, i) => (isObs(v) && isObs(leader[i]) ? -v : null)));
    // Cópia B: rival'' = rival − 2·líder → T_B = média(rival − líder) = −T_A.
    variants.push(rival.map((v, i) => (isObs(v) && isObs(leader[i]) ? v - 2 * leader[i]! : null)));
  }
  const iterations = Math.max(1, Math.floor(input.iterations ?? SEPARATION_MC_B));
  const seed = input.seed ?? SEPARATION_SEED;
  const res = bestOfKTest(control, variants, { iterations, seed });
  const leaderMean = observedMean(leader);
  const separatedIds = new Set<string>();
  const tests: RivalTest[] = rivals.map((id, k) => {
    const p = Math.min(res.pAdjusted[2 * k] ?? 1, res.pAdjusted[2 * k + 1] ?? 1);
    const rawMean = res.meanDiff[2 * k];
    const delta = (Number.isFinite(rawMean) ? rawMean : 0) * 100;
    const rivalMean = observedMean(input.scoresById[id]);
    const ahead = leaderMean !== null && (rivalMean === null || leaderMean > rivalMean + 1e-12);
    const sep = p <= alpha + ALPHA_TOL && ahead && delta > 0;
    if (sep) separatedIds.add(id);
    return {
      id,
      deltaPp: round1(delta),
      pAdjusted: roundP(p),
      separated: sep,
      n: res.nEfetivo[2 * k] ?? 0,
    };
  });
  const tieGroup = [leaderId, ...rivals.filter((id) => !separatedIds.has(id))];
  return {
    leaderId,
    separated: tests.every((t) => t.separated),
    tieGroup,
    tests,
    alpha,
    method: {
      separation: 'max-t-bilateral',
      enumeration: res.enumeration,
      ...(res.enumeration === 'monte-carlo'
        ? { iterations: res.permutations, ...(res.seed !== undefined ? { seed: res.seed } : {}) }
        : res.seed !== undefined
          ? { seed: res.seed }
          : {}),
    },
  };
}

// ---------------------------------------------------------------------------
// P(melhor) por bootstrap PAREADO de cenários
// ---------------------------------------------------------------------------

/**
 * P(melhor) de cada competidor: bootstrap PAREADO (reamostra cenários com
 * reposição e usa o MESMO índice para todos, preservando a correlação dentro do
 * cenário). Em cada reamostragem, o competidor com maior média entre os
 * observados leva 1; empate exato divide o crédito. Determinístico (seed fixa).
 */
export function pairedPBest(
  scoresById: Readonly<Record<string, readonly PairScore[] | undefined>>,
  ids: readonly string[],
  opts?: { resamples?: number; seed?: number },
): Record<string, number> {
  const out: Record<string, number> = Object.fromEntries(ids.map((id) => [id, 0]));
  if (ids.length === 0) return out;
  const resamples = Math.max(1, Math.floor(opts?.resamples ?? PBEST_RESAMPLES));
  const seed = opts?.seed ?? PBEST_SEED;
  // Universo de cenários: a maior tabela entre os competidores (todos alinhados).
  let nScenarios = 0;
  for (const id of ids) nScenarios = Math.max(nScenarios, scoresById[id]?.length ?? 0);
  if (nScenarios === 0) return out;
  const table = ids.map((id) => scoresById[id] ?? []);
  if (ids.length === 1) {
    const only = ids[0]!;
    if (observedMean(table[0]) !== null) out[only] = 1;
    return out;
  }
  const rng = mulberry32(seed);
  const acc: number[] = new Array<number>(ids.length).fill(0);
  for (let b = 0; b < resamples; b += 1) {
    // Reamostra os CENÁRIOS uma vez e usa o mesmo índice para todos (pareado).
    const pick = new Int32Array(nScenarios);
    for (let i = 0; i < nScenarios; i += 1) pick[i] = Math.floor(rng() * nScenarios);
    let best = -Infinity;
    let winners: number[] = [];
    for (let k = 0; k < ids.length; k += 1) {
      let sum = 0;
      let n = 0;
      const row = table[k]!;
      for (let j = 0; j < nScenarios; j += 1) {
        const v = row[pick[j]!];
        if (isObs(v)) {
          sum += v;
          n += 1;
        }
      }
      if (n === 0) continue;
      const mean = sum / n;
      if (mean > best + 1e-12) {
        best = mean;
        winners = [k];
      } else if (Math.abs(mean - best) <= 1e-12) {
        winners.push(k);
      }
    }
    for (const k of winners) acc[k] = (acc[k] ?? 0) + 1 / winners.length;
  }
  ids.forEach((id, k) => {
    out[id] = round4((acc[k] ?? 0) / resamples);
  });
  return out;
}

// ---------------------------------------------------------------------------
// Futilidade no teto de cenários (parada de compare/vary)
// ---------------------------------------------------------------------------

export interface CeilingRivalFutility {
  id: string;
  /** Pares líder × rival observados (com os dois lados). */
  n: number;
  /** Δ observado líder − rival (p.p.). */
  deltaPp: number;
  /** Desvio-padrão amostral dos pares (p.p.). */
  sdPp: number;
  /** Limite superior unilateral de 95% do ganho no TETO (δ + z·SE_N), em p.p. */
  upperPp: number;
  /** Mínimo detectável no teto (z bilateral de α_last · SE_N), em p.p. */
  mdePp: number;
  /** true = o ganho do líder contra este rival não alcança o mínimo detectável no teto. */
  impossible: boolean;
}

export interface CeilingFutility {
  /** true = algum rival é impossível de separar no teto → parar por futilidade. */
  futile: boolean;
  /** Cenários restantes considerados (o teto é n observados + restantes). */
  futureScenarios: number;
  rivals: CeilingRivalFutility[];
}

/**
 * Futilidade no TETO DE CENÁRIOS (adaptação do princípio de `assessStopFutility`
 * da E2): se o limite superior de 95% do ganho do líder contra um rival, já
 * projetado para o nº máximo de cenários da run (SE_N = s/√(n + restantes)),
 * fica ABAIXO da diferença mínima detectável no teto (z bilateral de α_last ·
 * SE_N), então mesmo com todos os cenários restantes aquele rival não se separa
 * do líder. Se algum rival for impossível, o líder NUNCA se separa de todos e a
 * run encerra sem gastar os cenários restantes (não gasta α).
 *
 * Em termos práticos: um empate estatístico (δ ≈ 0) é fútil — a vantagem
 * observada é pequena demais para cruzar o limiar no teto; um líder que já está
 * à frente por uma fração relevante do erro-padrão continua. O limiar usa o
 * α da ÚLTIMA parada (o teste que valeria no teto) e o z marginal (o max-T é
 * mais exigente ⇒ otimista sobre separar ⇒ conservador para parar).
 *
 * Casos de borda: com menos de 2 pares não há variância estimável → não declara
 * futilidade (conservador); com desvio 0, um Δ > 0 é vantagem constante (não
 * fútil) e Δ ≤ 0 (scores idênticos) é impossível de separar.
 */
export function assessSeparationFutility(input: {
  scoresById: Readonly<Record<string, readonly PairScore[] | undefined>>;
  leaderId: string;
  rivalIds: readonly string[];
  futureScenarios: number;
  /** α do teste final (α da última parada do plano; 0,05 se não houver plano). */
  alphaLast?: number;
}): CeilingFutility {
  const alpha = input.alphaLast ?? UNCERTAINTY_ALPHA;
  const future = Math.max(0, Math.floor(input.futureScenarios));
  const zMde = invNormalCdf(1 - alpha / 2);
  const leader = input.scoresById[input.leaderId] ?? [];
  const rivals: CeilingRivalFutility[] = input.rivalIds.map((id) => {
    const rival = input.scoresById[id] ?? [];
    const diffs: number[] = [];
    const total = Math.min(leader.length, rival.length);
    for (let i = 0; i < total; i += 1) {
      const a = leader[i];
      const b = rival[i];
      if (isObs(a) && isObs(b)) diffs.push((a - b) * 100);
    }
    const n = diffs.length;
    if (n < 2) {
      // Sem variância estimável: não conclui futilidade (conservador).
      return { id, n, deltaPp: 0, sdPp: 0, upperPp: 0, mdePp: 0, impossible: false };
    }
    let sum = 0;
    for (const d of diffs) sum += d;
    const deltaPp = sum / n;
    let ss = 0;
    for (const d of diffs) ss += (d - deltaPp) ** 2;
    const sdPp = Math.sqrt(ss / (n - 1));
    const ceilingN = Math.max(1, n + future);
    const seN = sdPp / Math.sqrt(ceilingN);
    const upperPp = deltaPp + FUTILITY_UPPER_Z * seN;
    const mdePp = zMde * seN;
    const impossible =
      sdPp <= 1e-12 ? deltaPp <= 1e-12 : upperPp < mdePp - ALPHA_TOL;
    return {
      id,
      n,
      deltaPp: round1(deltaPp),
      sdPp: round1(sdPp),
      upperPp: round1(upperPp),
      mdePp: round1(mdePp),
      impossible,
    };
  });
  return {
    futile: rivals.length > 0 && rivals.some((r) => r.impossible),
    futureScenarios: future,
    rivals,
  };
}

// ---------------------------------------------------------------------------
// Bloco completo do record: `runUncertainty`
// ---------------------------------------------------------------------------

export interface RunUncertainty {
  schema: typeof UNCERTAINTY_SCHEMA;
  alpha: number;
  /** Cenários completos considerados (unidade do IC e dos testes). */
  scenarios: number;
  /** Etapas fora da conta (contagem por motivo; `total` = etapas do record). */
  excluded: { incomplete: number; skipped: number; error: number; total: number };
  /** Intervalo por competidor (chave = id do contestant). */
  ci95: Record<string, ContestantUncertainty>;
  /** Líder considerado (topo do judge-score; ou o vencedor, em `runs winner`). */
  leaderId: string | null;
  /** true = o líder se separa de todos os rivais. */
  separated: boolean;
  /** Líder + rivais estatisticamente empatados com ele. */
  tieGroup: string[];
  /** P(melhor) por bootstrap pareado, por competidor. */
  pBest: Record<string, number>;
  /** Líder × cada rival (Δ, p ajustado do max-T bilateral, n). */
  tests: RivalTest[];
  method: {
    ci: 't';
    separation: 'max-t-bilateral';
    pBest: 'bootstrap-pareado';
    bootstrapResamples: number;
    seed: number;
    /** B do max-T quando Monte Carlo; ausente quando a enumeração foi exata. */
    separationIterations?: number;
    separationEnumeration: SignificanceMethod;
    ruler: 'reference' | 'listwise';
  };
}

/**
 * Lê o record e devolve o bloco de incerteza (puro, determinístico). O ranking,
 * o placar e as finais não são tocados; `leaderId` ausente = topo do judge-score
 * observado (empate: ordem dos contestants).
 */
export function runUncertainty(record: UncertaintyRecordLike, opts: RunUncertaintyOptions = {}): RunUncertainty {
  const table = buildScenarioTable(record);
  const ids = record.contestants.map((c) => c.id);
  const labels = new Map(record.contestants.map((c) => [c.id, c.label]));
  const alpha = opts.alpha ?? UNCERTAINTY_ALPHA;
  const resamples = Math.max(1, Math.floor(opts.resamples ?? PBEST_RESAMPLES));
  const separation = analyzeLeaderSeparation({
    ids,
    scoresById: table.scoresById,
    ...(opts.leaderId !== undefined ? { leaderId: opts.leaderId } : {}),
    alpha,
    ...(opts.iterations !== undefined ? { iterations: opts.iterations } : {}),
    ...(opts.seed !== undefined ? { seed: opts.seed } : {}),
  });
  const nScenarios = table.stageIndexes.length;
  const ci95: Record<string, ContestantUncertainty> = {};
  for (const id of ids) {
    const ci = meanCi95(table.scoresById[id] ?? [], { alpha });
    ci95[id] = {
      id,
      ...(labels.get(id) !== undefined ? { label: labels.get(id) } : {}),
      mean: ci.mean,
      ci95: ci.ci95,
      n: ci.n,
      nScenarios,
      observations: table.observationsById[id] ?? 0,
      method: ci.method,
    };
  }
  const pBest = pairedPBest(table.scoresById, ids, {
    resamples,
    ...(opts.seed !== undefined ? { seed: opts.seed } : {}),
  });
  return {
    schema: UNCERTAINTY_SCHEMA,
    alpha,
    scenarios: nScenarios,
    excluded: table.excluded,
    ci95,
    leaderId: separation.leaderId,
    separated: separation.separated,
    tieGroup: separation.tieGroup,
    pBest,
    tests: separation.tests,
    method: {
      ci: 't',
      separation: 'max-t-bilateral',
      pBest: 'bootstrap-pareado',
      bootstrapResamples: resamples,
      seed: opts.seed ?? PBEST_SEED,
      ...(separation.method.iterations !== undefined ? { separationIterations: separation.method.iterations } : {}),
      separationEnumeration: separation.method.enumeration,
      ruler: table.ruler,
    },
  };
}

/** Record + standings: incerteza do VENCEDOR das finais (líder = vencedor). */
export interface WinnerUncertaintyRecord extends UncertaintyRecordLike {
  id: string;
  standings?: ReadonlyArray<{ id: string; wins: number; winRate: number }>;
}

/**
 * Bloco de incerteza do `runs winner`: o líder é o vencedor pela régua das
 * finais (`winnerFromStandings`), não o topo do judge-score. Se o vencedor não
 * for o maior judge-score, `separated` é false (ele não está provadamente acima
 * dos rivais) e o tieGroup o lista com os rivais não separados.
 */
export function runWinnerUncertainty(
  record: WinnerUncertaintyRecord,
  opts: Omit<RunUncertaintyOptions, 'leaderId'> = {},
): { winner: StandingsWinner; uncertainty: RunUncertainty } {
  const winner = winnerFromStandings(record);
  const uncertainty = runUncertainty(record, { ...opts, leaderId: winner.contestantId ?? null });
  return { winner, uncertainty };
}

// ---------------------------------------------------------------------------
// Texto único (CLI, relatório e SPA importam o MESMO texto)
// ---------------------------------------------------------------------------

const fmtScore = (v: number | null): string => (v === null ? '—' : v.toFixed(1));
const fmtCi = (ci: [number, number] | null): string => (ci ? `[${ci[0].toFixed(1)}; ${ci[1].toFixed(1)}]` : '—');
const fmtPct = (v: number): string => `${(v * 100).toFixed(1)}%`;
const fmtAlpha = (a: number): string => String(a).replace('.', ',');

/** Frase curta do veredito de separação do líder (a mesma no CLI, relatório e SPA). */
export function separationHeadline(
  u: Pick<RunUncertainty, 'leaderId' | 'separated' | 'tieGroup' | 'alpha'> & { scenarios?: number },
  labelOf: (id: string) => string = (id) => id,
): string {
  // Sem cenário completo observado não há empate estatístico a declarar.
  if (!u.leaderId || u.scenarios === 0) return 'sem dados para avaliar separação';
  const lider = labelOf(u.leaderId);
  if (u.separated) return `líder ${lider} · separado dos rivais (max-T bilateral, α=${fmtAlpha(u.alpha)})`;
  const outros = u.tieGroup.filter((id) => id !== u.leaderId).map(labelOf);
  const quem = outros.length > 0 ? ` com ${outros.join(', ')}` : '';
  return `líder ${lider} · empate estatístico${quem} — não se separa dos rivais; rode mais cenários`;
}

/**
 * Linhas de texto do bloco de incerteza (as MESMAS em `runs show` e no
 * relatório): IC95 por competidor com o n efetivo, as etapas fora da conta e a
 * frase de separação do líder. `runs winner` usa `separationHeadline`.
 */
export function formatUncertaintyLines(
  u: RunUncertainty,
  labelOf: (id: string) => string = (id) => id,
): string[] {
  const lines: string[] = [
    `incerteza (IC95 do judge-score por competidor; cenário como unidade; α=${fmtAlpha(u.alpha)}):`,
  ];
  const fora: string[] = [];
  if (u.excluded.incomplete > 0) fora.push(`${u.excluded.incomplete} incomplete`);
  if (u.excluded.skipped > 0) fora.push(`${u.excluded.skipped} early-stop`);
  if (u.excluded.error > 0) fora.push(`${u.excluded.error} com erro`);
  lines.push(
    `  cenários: ${u.scenarios} completo(s) de ${u.excluded.total}` +
      (fora.length > 0 ? ` (fora: ${fora.join(', ')})` : ''),
  );
  for (const [id, c] of Object.entries(u.ci95)) {
    const p = u.pBest[id];
    const pTxt = p === undefined ? '' : ` · P(melhor)=${fmtPct(p)}`;
    if (c.n === 0) {
      lines.push(`  ${labelOf(id)} · sem veredito em cenário completo · n=0${pTxt}`);
      continue;
    }
    const nTxt = c.n < c.nScenarios ? `n=${c.n} de ${c.nScenarios}` : `n=${c.n}`;
    lines.push(
      `  ${labelOf(id)} · ${fmtScore(c.mean)} · IC95 ${fmtCi(c.ci95)} · ${nTxt}${pTxt}`,
    );
  }
  lines.push(`  ${separationHeadline(u, labelOf)}`);
  return lines;
}

/** Linhas do `runs winner` (frase de separação + o grupo, quando há empate). */
export function formatWinnerSeparationLines(
  u: RunUncertainty,
  labelOf: (id: string) => string = (id) => id,
): string[] {
  const lines = [`incerteza: ${separationHeadline(u, labelOf)}`];
  if (u.scenarios > 0 && !u.separated && u.tieGroup.length > 1) {
    lines.push(`  grupo de empate estatístico: ${u.tieGroup.map(labelOf).join(', ')}`);
  }
  return lines;
}
