// F4 — REGISTRO de fontes de candidatos e políticas de seleção.
//
// É o que permite às trilhas E/P/D (e aos testes) acrescentarem uma fonte ou
// uma política SEM tocar no trainer: basta registrar aqui; o laço resolve pelo
// registro a cada sessão.
//
// • Fontes: a lista configurada é `training.candidates.sources` (default
//   `['techniques']`). Um registro pode declarar `select(config)` — quando um
//   ou mais seletores casam, essas fontes são usadas no lugar da lista (é o
//   gancho para testes com fonte de brinquedo e para fontes que dependem de
//   perfil de rigor). Os ids `demos`/`failures` (P1/P2) entram pela lista.
// • Políticas: `fixed-n` é o fallback; a varredura é da MAIS RECENTE para a
//   mais antiga e vence o primeiro `select(config)` verdadeiro (política sem
//   `select` casa sempre). A E2 registra `sequential` com `select` por
//   `sampling.looks`; a E3 registra `race`.
//
// Tudo puro (sem Node): o mesmo registro vale para Node e para a SPA (shim).

import { FIXED_N_POLICY_ID, fixedNPolicy } from './policies/fixedN.js';
import { BUILTIN_SELECTION_POLICIES } from './policies/index.js';
import { TECHNIQUES_SOURCE_ID } from './sources/techniques.js';
import { BUILTIN_CANDIDATE_SOURCES } from './sources/index.js';
import type {
  CandidateSource,
  CandidateSourceRegistration,
  SelectionPolicy,
  SelectionPolicyRegistration,
  TrainingSeamConfig,
} from './types.js';

export type { CandidateSourceRegistration, SelectionPolicyRegistration, TrainingSeamConfig };

const fontes = new Map<string, CandidateSourceRegistration>();
const politicas = new Map<string, SelectionPolicyRegistration>();

function registrarPadroes(): void {
  for (const source of BUILTIN_CANDIDATE_SOURCES) fontes.set(source.id, { source });
  for (const reg of BUILTIN_SELECTION_POLICIES) politicas.set(reg.policy.id, { ...reg });
}
registrarPadroes();

/**
 * Registra (ou substitui pelo mesmo id) uma fonte de candidatos. `select`
 * opcional permite que a fonte se autodeclare para certas configs (usado por
 * testes e por fontes condicionadas a perfil); sem `select`, ela entra quando o
 * id aparece em `training.candidates.sources`.
 */
export function registerCandidateSource(
  source: CandidateSource,
  opts: { select?: (config: TrainingSeamConfig) => boolean } = {},
): void {
  fontes.set(source.id, { source, ...(opts.select ? { select: opts.select } : {}) });
}

/** Registra (ou substitui pelo mesmo id) uma política de seleção. */
export function registerSelectionPolicy(
  policy: SelectionPolicy,
  opts: { select?: (config: TrainingSeamConfig) => boolean } = {},
): void {
  politicas.set(policy.id, { policy, ...(opts.select ? { select: opts.select } : {}) });
}

/** Remove uma fonte registrada (testes/limpeza). true = existia. */
export function unregisterCandidateSource(id: string): boolean {
  return fontes.delete(id);
}

/** Remove uma política registrada (testes/limpeza). true = existia. */
export function unregisterSelectionPolicy(id: string): boolean {
  return politicas.delete(id);
}

/** Restaura o registro ao estado de fábrica (`techniques` + `fixed-n`). */
export function resetTrainingRegistry(): void {
  fontes.clear();
  politicas.clear();
  registrarPadroes();
}

/**
 * Fontes efetivas de uma sessão. Ordem: fontes com `select` verdadeiro (na
 * ordem de registro) ou, sem nenhuma, os ids de `candidates.sources` (default
 * `['techniques']`). Ids desconhecidos são ignorados; se nada resolver, volta
 * para `techniques` (nunca roda uma sessão sem fonte).
 */
export function resolveCandidateSources(config?: TrainingSeamConfig): CandidateSource[] {
  const selecionadas = [...fontes.values()].filter((r) => r.select && r.select(config));
  if (selecionadas.length > 0) return selecionadas.map((r) => r.source);
  const ids = config?.candidates?.sources;
  const pedidas: string[] = Array.isArray(ids) && ids.length > 0 ? ids : [TECHNIQUES_SOURCE_ID];
  const out: CandidateSource[] = [];
  for (const id of pedidas) {
    const reg = fontes.get(id);
    if (reg && !out.includes(reg.source)) out.push(reg.source);
  }
  if (out.length > 0) return out;
  const fallback = fontes.get(TECHNIQUES_SOURCE_ID);
  return fallback ? [fallback.source] : [];
}

/**
 * Política efetiva de uma sessão: varre da mais recente para a mais antiga e
 * devolve a primeira cujo `select` (ou ausência dele) casa; `fixed-n` fica de
 * fallback no fim.
 */
export function resolveSelectionPolicy(config?: TrainingSeamConfig): SelectionPolicy {
  const registros = [...politicas.values()].reverse();
  for (const reg of registros) {
    if (!reg.select || reg.select(config)) return reg.policy;
  }
  const fallback = politicas.get(FIXED_N_POLICY_ID);
  return fallback ? fallback.policy : fixedNPolicy;
}

/** Ids registrados (diagnóstico/testes). */
export function registeredCandidateSourceIds(): string[] {
  return [...fontes.keys()];
}

/** Ids de políticas registradas (ordem de registro). */
export function registeredSelectionPolicyIds(): string[] {
  return [...politicas.keys()];
}

/** Id da fonte default (o record de hoje não grava `candidateSource` para ela). */
export const DEFAULT_CANDIDATE_SOURCE_ID = TECHNIQUES_SOURCE_ID;
/** Id da política default. */
export const DEFAULT_SELECTION_POLICY_ID = FIXED_N_POLICY_ID;
