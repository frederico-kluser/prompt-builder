// J3 — placeholders dos textos-modelo da spec do juiz.
//
// `{{contract}}` (escala de veredito do `contractText`), `{{i}}` (número do
// critério, 1-based) e `{{item}}` (texto do item de checklist). Substituição
// literal (`split/join`): um `$&` no texto do contrato/rubrica não é
// interpretado como padrão de regex.

import type { JevInstructions, JevQuestionSpec } from '../jev/types.js';

/** Troca `{{chave}}` por `vars[chave]` numa string (sem interpretar `$`). */
export function interpolateJudgeText(template: string, vars: Readonly<Record<string, string>>): string {
  let out = template;
  for (const [k, v] of Object.entries(vars)) out = out.split(`{{${k}}}`).join(v);
  return out;
}

/** Interpola strings dentro de `instructions` (texto, lista ou objeto). */
export function interpolateJudgeInstructions(
  instructions: JevInstructions,
  vars: Readonly<Record<string, string>>,
): JevInstructions {
  if (typeof instructions === 'string') return interpolateJudgeText(instructions, vars);
  if (Array.isArray(instructions)) {
    return instructions.map((x) => (typeof x === 'string' ? interpolateJudgeText(x, vars) : x));
  }
  if (instructions && typeof instructions === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(instructions as Record<string, unknown>)) {
      out[k] = typeof v === 'string' ? interpolateJudgeText(v, vars) : v;
    }
    return out;
  }
  return instructions;
}

/** Cópia da pergunta com `instructions` interpoladas (nada mais muda). */
export function interpolateJudgeQuestion(
  q: JevQuestionSpec,
  vars: Readonly<Record<string, string>>,
): JevQuestionSpec {
  return { ...q, instructions: interpolateJudgeInstructions(q.instructions, vars) };
}
