// Modo JEV — contrato NEVER-BREAK de uma variante (§11.3). Recusa local, sem
// gasto, registrada em `candidates[].reason`.
//
// Uma variante PODE reescrever: instrução, texto e estrutura da rubrica,
// exemplos (só do treino), chaves de choice com `keyMap` fechando e — na J10 —
// a projeção do estado pelo `project_state` (subconjunto/reordem/maxChars dos
// mesmos campos; o contrato nunca deixa adicionar/renomear campo ou mudar
// `untrusted`).
// NÃO PODE: mudar tipo, rótulos canônicos, número/ordem de níveis; tocar
// pergunta de guarda ou pergunta irmã congelada; citar caminho inexistente;
// ter lint com erro.

import type { JevCase, JevSpec } from './types.js';
import { labelSpaceOf } from './wire.js';
import { isRunnable, lintJevSpec } from './lint.js';

export type ContractCheck = { ok: true } | { ok: false; reason: string };

/**
 * Igualdade ORDEM-SENSÍVEL (objetos inclusive): a ordem das opções de um
 * `choice` é parte da definição (H3 `option_order`) e o `canonicalJson` ordena
 * chaves — usá-lo faria `option_order` parecer "variante idêntica".
 */
const igual = (a: unknown, b: unknown): boolean => {
  try {
    return JSON.stringify(a) === JSON.stringify(b);
  } catch {
    return false;
  }
};

/**
 * A projeção nova é uma ablação/reordem/teto do MESMO conjunto de campos do
 * pai? (`project_state` na J10). Não permite campo novo, `from`/`as` trocados
 * nem mudar `untrusted`.
 */
function projectionOfParent(parent: unknown, child: unknown): { ok: true } | { ok: false; reason: string } {
  const p = parent as { fields?: { from: string; as: string; untrusted?: boolean }[] } | undefined;
  const c = child as { fields?: { from: string; as: string; untrusted?: boolean }[] } | undefined;
  if (!p && !c) return { ok: true };
  if (!p || !c) return { ok: false, reason: 'projeção do estado alterada: stateView ausente/criado fora de project_state' };
  const pf = p.fields ?? [];
  for (const f of c.fields ?? []) {
    const orig = pf.find((x) => x.from === f.from && x.as === f.as);
    if (!orig) return { ok: false, reason: `projeção do estado alterada: campo "${f.as}" (${f.from}) não existe na projeção original` };
    if (Boolean(orig.untrusted) !== Boolean(f.untrusted)) {
      return { ok: false, reason: `projeção do estado alterada: marca untrusted do campo "${f.as}" mudou` };
    }
  }
  return { ok: true };
}

/** Espaço de rótulos de uma pergunta (tipo + rótulos canônicos | nº de níveis). */
export const labelSpaceHash = labelSpaceOf;

export function checkVariantContract(
  parent: JevSpec,
  child: JevSpec,
  opts: { targetQuestions: readonly string[]; cases?: readonly JevCase[]; modelId?: string },
): ContractCheck {
  const idsP = parent.questions.map((q) => q.id);
  const idsC = child.questions.map((q) => q.id);
  if (!igual(idsP, idsC)) return { ok: false, reason: 'perguntas adicionadas/removidas/reordenadas' };
  if (!igual(parent.stateView ?? null, child.stateView ?? null)) {
    const proj = projectionOfParent(parent.stateView, child.stateView);
    if (!proj.ok) return proj;
  }
  const alvo = new Set(opts.targetQuestions);
  for (let i = 0; i < parent.questions.length; i++) {
    const p = parent.questions[i];
    const c = child.questions[i];
    if (p.type !== c.type) return { ok: false, reason: `"${p.id}": tipo mudou (${p.type} → ${c.type})` };
    if (labelSpaceOf(p) !== labelSpaceOf(c)) return { ok: false, reason: `"${p.id}": espaço de rótulos mudou (${labelSpaceOf(p)} → ${labelSpaceOf(c)})` };
    if (p.guard && !igual(p, c)) return { ok: false, reason: `"${p.id}" é pergunta de guarda: intocável` };
    if (Boolean(p.guard) !== Boolean(c.guard)) return { ok: false, reason: `"${p.id}": marca de guarda mudou` };
    if (!alvo.has(p.id) && !igual(p, c)) return { ok: false, reason: `"${p.id}" não é pergunta-alvo: está congelada` };
  }
  const issues = lintJevSpec(child, { mode: 'train', targetQuestions: opts.targetQuestions, ...(opts.cases ? { cases: opts.cases } : {}), ...(opts.modelId ? { modelId: opts.modelId } : {}) });
  if (!isRunnable(issues)) {
    const e = issues.filter((i) => i.level === 'error').slice(0, 2).map((i) => `${i.code}: ${i.message}`);
    return { ok: false, reason: `lint: ${e.join('; ')}` };
  }
  const caminho = issues.find((i) => i.code === 'path.missing' && i.questionId && alvo.has(i.questionId));
  if (caminho) return { ok: false, reason: `${caminho.code}: ${caminho.message}` };
  if (igual(parent.questions, child.questions) && igual(parent.stateView ?? null, child.stateView ?? null)) {
    return { ok: false, reason: 'variante idêntica à campeã' };
  }
  return { ok: true };
}
