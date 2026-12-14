// Primitivas determinísticas do laboratório do gate (F1 do ROADMAP).
//
// Módulo puro (Node e navegador): sem `node:*`, sem `process.env`. É a base de
// seed/hash/estatística descritiva que o harness antigo (`scripts/stats-sim-core.ts`)
// e o novo (`src/engine/gateLab/`) compartilham — uma fonte só para o hash FNV,
// o limite superior de Wilson e o arredondamento das células.

/** FNV-1a 32 bits de uma chave textual (determinístico entre plataformas). */
export function fnv1a(key: string): number {
  let h = 2166136261;
  for (let i = 0; i < key.length; i += 1) {
    h ^= key.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

/**
 * Mistura duas sementes (uint32) num uint32 novo. Usado para derivar a semente
 * de cada ensaio a partir da semente da célula e para a re-avaliação/desenho.
 * A mistura é um avalanche simples (fmix32 + xor) — sementes vizinhas saem
 * bem diferentes, e o resultado não depende da ordem de execução.
 */
export function mixSeed(seed: number, salt: number): number {
  let h = ((seed >>> 0) ^ Math.imul(((salt >>> 0) + 0x9e3779b9) | 0, 0x85ebca6b)) >>> 0;
  h = Math.imul(h ^ (h >>> 16), 0x7feb352d) >>> 0;
  h = Math.imul(h ^ (h >>> 15), 0x846ca68b) >>> 0;
  return (h ^ (h >>> 16)) >>> 0;
}

/** Limite superior do IC95% de Wilson para uma proporção `x/n`. */
export function wilsonUpper(x: number, n: number, z = 1.96): number {
  if (n <= 0) return 1;
  const p = x / n;
  const den = 1 + (z * z) / n;
  const center = p + (z * z) / (2 * n);
  const half = z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n));
  return Math.min(1, (center + half) / den);
}

/** Arredonda para 2 casas (p.p., médias). */
export const round2 = (x: number): number => Number(x.toFixed(2)) + 0;
/** Arredonda para 4 casas (proporções, p-valores). */
export const round4 = (x: number): number => Number(x.toFixed(4)) + 0;
