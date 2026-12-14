// F4 — montagem dos competidores a partir dos rascunhos das fontes.
//
// Fonte única (Node e web chamam a mesma função):
//   • divide as vagas (`variantsCapFor`) entre as fontes resolvidas, com o
//     resto indo para as primeiras (1 fonte => todas as vagas);
//   • atribui ids automáticos (`c0`, `c1`, …) aos rascunhos sem id, preservando
//     os ids explícitos (`original`, `carry`, `v0`, …) da fonte `techniques`;
//   • grava a ORIGEM: `candidateSource` (id da fonte) e `candidateMeta` para
//     fontes ≠ `techniques`. A fonte `techniques` não grava nada novo — o
//     `techniqueId` já é a origem e o record de hoje fica idêntico (dourado).
//
// A ordem final é a ordem de resolução das fontes e, dentro de cada fonte, a
// ordem dos rascunhos — para `techniques` é exatamente a ordem de antes
// (`original` → `carry` → `v0..`/`m0..`).

import type { Contestant } from '../../types.js';
import type { CandidateDraft, CandidateSource } from './types.js';

/** Fonte default: não grava `candidateSource` (o `techniqueId` já é a origem). */
export const NO_ORIGIN_SOURCE_ID = 'techniques';

/**
 * Divide `total` vagas entre `count` fontes: as primeiras recebem o resto
 * (`total = 6`, `count = 2` => `[3, 3]`; `total = 7` => `[4, 3]`). Uma fonte
 * recebe todas as vagas. `count <= 0` devolve `[]`.
 */
export function slotsForSources(total: number, count: number): number[] {
  const t = Math.max(0, Math.floor(Number.isFinite(total) ? total : 0));
  const n = Math.max(0, Math.floor(count));
  if (n === 0) return [];
  const base = Math.floor(t / n);
  const resto = t % n;
  return Array.from({ length: n }, (_, i) => base + (i < resto ? 1 : 0));
}

export interface DraftBuildOptions {
  /** Modelo sob teste (todos os competidores do treino compartilham). */
  modelId: string;
  /** Runner a estampar quando o rascunho não trouxer (treino com agente). */
  runner?: 'chat' | 'agent';
  /** Fonte que NÃO grava `candidateSource` (default `techniques`). */
  noOriginSourceId?: string;
}

/**
 * Converte rascunhos (por fonte, na ordem dos `sources`) em `Contestant[]`.
 * Ids explícitos são preservados; id ausente vira `c0`, `c1`, … (sem colidir).
 * Id explícito duplicado é erro claro — nunca deixa o orchestrator sobrescrever
 * silenciosamente um competidor.
 */
export function contestantsFromDrafts(
  draftGroups: readonly (readonly CandidateDraft[])[],
  sources: readonly CandidateSource[],
  opts: DraftBuildOptions,
): Contestant[] {
  const noOrigin = opts.noOriginSourceId ?? NO_ORIGIN_SOURCE_ID;
  const out: Contestant[] = [];
  const usados = new Set<string>();
  let auto = 0;
  const proximoId = (): string => {
    while (usados.has(`c${auto}`)) auto += 1;
    const id = `c${auto}`;
    auto += 1;
    return id;
  };
  draftGroups.forEach((drafts, gi) => {
    const source = sources[gi];
    for (const d of drafts) {
      const id = d.id !== undefined && d.id !== '' ? d.id : proximoId();
      if (usados.has(id)) {
        throw new Error(
          `Fonte de candidatos "${source?.id ?? `#${gi}`}" devolveu id duplicado: ${id}`,
        );
      }
      usados.add(id);
      const origem = d.source ?? (source && source.id !== noOrigin ? source.id : undefined);
      const candidato: Contestant = {
        id,
        label: d.label,
        modelId: opts.modelId,
        ...(d.systemPrompt !== undefined ? { systemPrompt: d.systemPrompt } : {}),
        ...(d.promptFragment !== undefined ? { promptFragment: d.promptFragment } : {}),
        ...(d.techniqueId !== undefined ? { techniqueId: d.techniqueId } : {}),
        ...(d.isOriginal ? { isOriginal: true } : {}),
        ...(d.parentContestantId !== undefined ? { parentContestantId: d.parentContestantId } : {}),
        ...(d.temperature !== undefined ? { temperature: d.temperature } : {}),
        ...(d.reasoningLevel !== undefined ? { reasoningLevel: d.reasoningLevel } : {}),
        ...(d.runner !== undefined ? { runner: d.runner } : {}),
        ...(origem ? { candidateSource: origem } : {}),
        ...(d.meta && Object.keys(d.meta).length > 0 ? { candidateMeta: d.meta } : {}),
      };
      if (opts.runner && candidato.runner === undefined) candidato.runner = opts.runner;
      out.push(candidato);
    }
  });
  return out;
}
