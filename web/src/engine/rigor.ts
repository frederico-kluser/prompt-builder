// E1 — plano de rigor (perfis, P(validar) via gateLab, custo): fonte ÚNICA em
// `src/engine/rigor.ts` (puro, sem Node). O web re-exporta por shim — a SPA
// pode mostrar o mesmo plano do `--dry-run` (W2) sem uma segunda cópia da
// tabela de perfis nem do planejador.
export * from '../../../src/engine/rigor.js';
