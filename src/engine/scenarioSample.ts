// D2 — amostragem determinística e estratificada da biblioteca
// (`scenarios.sample: { size, stratifyBy?, seed? }` com `scenarios.from: 'library'`).
//
// Puro (sem Node, sem disco): a resolução da biblioteca (`resolveArenaLibrary`,
// no CLI) carrega os itens e chama esta função. A mesma seed produz os MESMOS
// ids, na mesma ordem; a ordem final é embaralhada de forma determinística para
// o holdout/treino não herdarem a ordem do diretório.
//
// Estratificação:
//   • `label` (rótulo): chave canônica do `expected` (string; lista = alternativas
//     ordenadas; objeto = JSON canônico). Sem `expected` = `sem-rótulo`.
//   • `dimensionTags` (DEFAULT; fatia): `dimensionTags` do item ou, na falta,
//     `tier` — a MESMA regra de `sliceKeysOf`/`itemSliceKeys`. Itens com o mesmo
//     conjunto de fatias formam um estrato.
//   • `tier`: o `tier` do item.
//
// Alocação: método dos maiores restos (Hamilton) — a cota de cada estrato é
// floor ou ceil da proporção exata (`size * n_estrato / N`), então cada fatia
// fica a ±1 do esperado. Se `size >= N`, a seleção é a biblioteca inteira
// (ordenada por id, sem sorteio).

import { mulberry32, seedFromId } from './duelCore.js';
import {
  SCENARIO_SAMPLE_SIZE_MAX,
  SCENARIO_SAMPLE_SIZE_MIN,
  type StageAnchorLike,
} from './stageCount.js';

export const SCENARIO_SAMPLE_STRATIFY_BY = ['label', 'dimensionTags', 'tier'] as const;
export type ScenarioSampleStratifyBy = (typeof SCENARIO_SAMPLE_STRATIFY_BY)[number];
/** Estratificação padrão quando `stratifyBy` é omitido: a fatia (dimensionTags/tier). */
export const SCENARIO_SAMPLE_DEFAULT_STRATIFY_BY: ScenarioSampleStratifyBy = 'dimensionTags';
/** Seed padrão quando omitida: determinística (mesma biblioteca → mesma amostra). */
export const SCENARIO_SAMPLE_DEFAULT_SEED = 1;

/** Item mínimo que a amostragem lê (LibraryItem é um superconjunto). */
export interface ScenarioSampleItem extends StageAnchorLike {
  id: string;
  question?: string;
  tier?: string;
  dimensionTags?: string[];
}

export interface ScenarioSampleOptions {
  /** Tamanho da amostra (1..5000; se ≥ N, devolve a biblioteca inteira). */
  size: number;
  stratifyBy?: ScenarioSampleStratifyBy;
  /** Seed determinística (default 1). */
  seed?: number;
}

export interface ScenarioSampleStratum {
  key: string;
  population: number;
  selected: number;
}

export interface ScenarioSampleResult<T extends ScenarioSampleItem> {
  selected: T[];
  strata: ScenarioSampleStratum[];
  /** Estratificação efetivamente usada. */
  stratifyBy: ScenarioSampleStratifyBy;
  seed: number;
  /** Tamanho pedido e população disponível. */
  requested: number;
  population: number;
}

/** Chave canônica do rótulo (`expected`). */
export function scenarioLabelKey(item: Pick<ScenarioSampleItem, 'expected'>): string {
  const e = item.expected;
  if (e === undefined) return 'sem-rótulo';
  if (typeof e === 'string') return e.trim() || 'sem-rótulo';
  if (Array.isArray(e)) {
    const vals = [...new Set(e.map((x) => String(x).trim()).filter(Boolean))].sort();
    return vals.length ? vals.join('|') : 'sem-rótulo';
  }
  if (e && typeof e === 'object') {
    const keys = Object.keys(e as Record<string, unknown>).sort();
    if (keys.length === 0) return 'sem-rótulo';
    try {
      return JSON.stringify(Object.fromEntries(keys.map((k) => [k, (e as Record<string, unknown>)[k]])));
    } catch {
      return 'sem-rótulo';
    }
  }
  return 'sem-rótulo';
}

/** Chave da fatia do item — mesma regra de `itemSliceKeys` (dimensionTags, senão tier). */
export function scenarioSliceKey(item: Pick<ScenarioSampleItem, 'dimensionTags' | 'tier'>): string {
  const tags = Array.isArray(item.dimensionTags)
    ? item.dimensionTags.map((t) => String(t).trim()).filter(Boolean)
    : [];
  const fatias = tags.length > 0 ? tags : [item.tier && item.tier.trim() ? item.tier.trim() : 'geral'];
  return [...new Set(fatias)].sort().join('+');
}

/** Chave do estrato conforme `stratifyBy`. */
export function scenarioStratumKey(
  item: ScenarioSampleItem,
  stratifyBy: ScenarioSampleStratifyBy,
): string {
  if (stratifyBy === 'label') return scenarioLabelKey(item);
  if (stratifyBy === 'tier') return item.tier && item.tier.trim() ? item.tier.trim() : 'geral';
  return scenarioSliceKey(item);
}

function shuffleDeterministic<T>(items: readonly T[], key: string): T[] {
  const out = [...items];
  const rng = mulberry32(seedFromId(key));
  for (let i = out.length - 1; i > 0; i -= 1) {
    const j = Math.floor(rng() * (i + 1));
    [out[i], out[j]] = [out[j]!, out[i]!];
  }
  return out;
}

/**
 * Amostra determinística e estratificada.
 *
 * @throws RangeError se `size` não for inteiro em 1..5000.
 * @throws Error se `stratifyBy` for desconhecido.
 */
export function sampleScenarioItems<T extends ScenarioSampleItem>(
  items: readonly T[],
  opts: ScenarioSampleOptions,
): ScenarioSampleResult<T> {
  const size = Number(opts.size);
  if (!Number.isInteger(size) || size < SCENARIO_SAMPLE_SIZE_MIN || size > SCENARIO_SAMPLE_SIZE_MAX) {
    throw new RangeError(
      `scenarios.sample.size deve ser inteiro entre ${SCENARIO_SAMPLE_SIZE_MIN} e ${SCENARIO_SAMPLE_SIZE_MAX} (recebi ${String(opts.size)}).`,
    );
  }
  const stratifyBy = opts.stratifyBy ?? SCENARIO_SAMPLE_DEFAULT_STRATIFY_BY;
  if (!(SCENARIO_SAMPLE_STRATIFY_BY as readonly string[]).includes(stratifyBy)) {
    throw new Error(
      `scenarios.sample.stratifyBy deve ser ${SCENARIO_SAMPLE_STRATIFY_BY.join(', ')} (recebi ${String(stratifyBy)}).`,
    );
  }
  const seed = Number.isFinite(opts.seed) ? Math.trunc(opts.seed as number) : SCENARIO_SAMPLE_DEFAULT_SEED;
  // População em ordem canônica (id) — independe da ordem do diretório.
  const population = [...items].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const N = population.length;

  if (size >= N) {
    const porEstrato = new Map<string, number>();
    for (const it of population) {
      const k = scenarioStratumKey(it, stratifyBy);
      porEstrato.set(k, (porEstrato.get(k) ?? 0) + 1);
    }
    return {
      selected: population,
      strata: [...porEstrato.entries()]
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([key, population]) => ({ key, population, selected: population })),
      stratifyBy,
      seed,
      requested: size,
      population: N,
    };
  }

  // Agrupa por estrato (chaves ordenadas para a alocação ser determinística).
  const grupos = new Map<string, T[]>();
  for (const it of population) {
    const k = scenarioStratumKey(it, stratifyBy);
    const lista = grupos.get(k);
    if (lista) lista.push(it);
    else grupos.set(k, [it]);
  }
  const chaves = [...grupos.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

  // Hamilton (maiores restos): base = floor(size * n_s / N); sobras por maior
  // resto (empate pela chave do estrato). Cada cota é floor ou ceil da exata.
  const cotas = new Map<string, number>();
  let atribuidos = 0;
  const restos: { key: string; resto: number; n: number }[] = [];
  for (const k of chaves) {
    const n = grupos.get(k)!.length;
    const exato = (size * n) / N;
    const base = Math.floor(exato);
    cotas.set(k, base);
    atribuidos += base;
    restos.push({ key: k, resto: exato - base, n });
  }
  const sobras = size - atribuidos;
  restos.sort((a, b) => (b.resto !== a.resto ? b.resto - a.resto : a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  for (let i = 0; i < sobras; i += 1) {
    const alvo = restos[i]!;
    const cota = cotas.get(alvo.key) ?? 0;
    if (cota < alvo.n) cotas.set(alvo.key, cota + 1);
    else {
      // Estrato esgotado (só ocorre com arredondamento em N muito pequeno):
      // devolve a sobra ao próximo com capacidade.
      const proximo = restos.slice(i + 1).find((r) => (cotas.get(r.key) ?? 0) < r.n);
      if (proximo) cotas.set(proximo.key, (cotas.get(proximo.key) ?? 0) + 1);
    }
  }

  const escolhidos: T[] = [];
  const strata: ScenarioSampleStratum[] = [];
  for (const k of chaves) {
    const grupo = grupos.get(k)!;
    const cota = cotas.get(k) ?? 0;
    // Embaralha o estrato com seed derivada (chave canônica: seed + estrato).
    const embaralhado = shuffleDeterministic(grupo, `${seed}\u0000${stratifyBy}\u0000${k}`);
    escolhidos.push(...embaralhado.slice(0, cota));
    strata.push({ key: k, population: grupo.length, selected: cota });
  }
  // Ordem final embaralhada (mesma seed ⇒ mesmos ids E mesma ordem).
  const selected = shuffleDeterministic(escolhidos, `${seed}\u0000${stratifyBy}\u0000selecao`);
  return { selected, strata, stratifyBy, seed, requested: size, population: N };
}
