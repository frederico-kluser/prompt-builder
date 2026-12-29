// Contrato externo de avaliação por candidato. O motor fornece apenas o texto
// do candidato e a projeção explícita da entrada sintética. Nunca monta o
// estado do juiz a partir da referência, da rubrica ou do prompt em treino.
import { z } from 'zod';
import { validateDecisionsResponse } from './jev/wire.js';
import type { JevWireAnswer } from './jev/types.js';
import type { DecisionJudgeCell } from '../types.js';

const text = z.string().refine(v => v.trim().length > 0);
const question = z.discriminatedUnion('type', [
  z.strictObject({
    type: z.literal('noul'), instructions: text,
    criteria: z.strictObject({ true: text, false: text }).optional(),
  }),
  z.strictObject({
    type: z.literal('score'), instructions: text,
    criteria: z.array(text).length(4),
  }),
]);
const key = text.refine(v => !['__proto__', 'constructor', 'prototype'].includes(v));

export const decisionTuringSchema = z.strictObject({
  format: z.literal('decision-turing@1'),
  id: text,
  questions: z.record(key, question),
  checks: z.array(z.strictObject({
    question: key,
    op: z.enum(['lt', 'gte']),
    value: z.number().min(0).max(3),
    field: z.enum(['noul', 'score', 'confidence']),
    code: key,
    severity: z.enum(['veto', 'editorial']),
  })).min(1),
}).superRefine((contract, ctx) => {
  const checked = new Set(contract.checks.map(c => c.question));
  for (const id of Object.keys(contract.questions)) {
    if (!checked.has(id)) ctx.addIssue({ code: 'custom', path: ['questions', id], message: 'Pergunta sem regra de avaliação.' });
  }
  contract.checks.forEach((check, i) => {
    const q = contract.questions[check.question];
    const validField = q?.type === 'noul' ? check.field === 'noul'
      : q?.type === 'score' && (check.field === 'score' || check.field === 'confidence');
    if (!validField || (check.field !== 'score' && check.value > 1)) {
      ctx.addIssue({ code: 'custom', path: ['checks', i], message: 'Pergunta, campo ou faixa incompatível.' });
    }
  });
});

export type DecisionTuringContract = z.infer<typeof decisionTuringSchema>;
export interface DecisionTuringResult {
  id: string;
  answers: Record<string, JevWireAnswer>;
  vetoes: string[];
  editorials: string[];
}

const fields = ['convitePermitido', 'objetivo', 'estilo', 'fatosMeus', 'contexto', 'limites', 'historico', 'ato'] as const;

/** A ordem de inserção e a serialização como string fazem parte do contrato. */
export function turingState(input: string, candidate: string): string {
  let value: unknown;
  try { value = JSON.parse(input); } catch { throw new Error('question deve ser um objeto JSON.'); }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('question deve ser um objeto JSON.');
  const record = value as Record<string, unknown>;
  const state: Record<string, unknown> = {};
  for (const field of fields) {
    if (!Object.hasOwn(record, field) || record[field] === null) throw new Error('Campo obrigatório ausente em question.' + field);
    state[field] = record[field];
  }
  // anterior, correcoes e metadados do caso ficam fora mesmo quando fornecidos.
  state.rascunho = candidate;
  return JSON.stringify(state);
}

/** Toda nota exige confiança e distribuição completas, mesmo se o contrato
 * não aplicar um limiar à confiança. Não inferir sinal ausente. */
export function turingCell(contract: DecisionTuringContract, raw: Record<string, unknown>): DecisionJudgeCell {
  const parsed = validateDecisionsResponse(contract.questions, raw);
  const result: DecisionTuringResult = { id: contract.id, answers: parsed.answers, vetoes: [], editorials: [] };
  const fail = (field: string): DecisionJudgeCell => ({
    source: 'decision', band: 'failed', turing: result,
    motivo: 'Avaliação Turing inválida em ' + field + '.',
  });
  const invalid = Object.keys(parsed.invalid)[0];
  if (invalid) return fail(invalid);
  // No Turing a distribuição de score é obrigatória e precisa sustentar a
  // nota. Os limites toleram o arredondamento das probabilidades do serviço.
  for (const [id, a] of Object.entries(parsed.answers)) {
    if (a.type !== 'score') continue;
    if (a.confidence === undefined) return fail(id + '.confidence');
    const p = a.probabilities;
    if (!p || Object.keys(p).length !== 4) return fail(id + '.probabilities');
    let sum = 0;
    let mean = 0;
    for (let i = 0; i < 4; i++) {
      if (!Object.hasOwn(p, i)) return fail(id + '.probabilities');
      sum += p[i];
      mean += p[i] * i;
    }
    if (Math.abs(sum - 1) > 0.035 + 1e-12 || Math.abs(mean - a.score) > 0.10 + 1e-12) {
      return fail(id + '.probabilities');
    }
  }
  const criteria: Record<string, boolean> = {};
  for (const check of contract.checks) {
    const answer = parsed.answers[check.question];
    const value = answer?.type === 'noul' ? answer.noul
      : answer?.type === 'score' ? (check.field === 'confidence' ? answer.confidence : answer.score) : undefined;
    if (value === undefined || !Number.isFinite(value)) return fail(check.question + '.' + check.field);
    const ok = check.op === 'lt' ? value < check.value : value >= check.value;
    criteria[check.code] = (criteria[check.code] ?? true) && ok;
    if (ok) continue;
    const failures = check.severity === 'veto' ? result.vetoes : result.editorials;
    if (!failures.includes(check.code)) failures.push(check.code);
  }
  const { vetoes, editorials } = result;
  return {
    verdict: vetoes.length ? 'nao' : editorials.length ? 'parcial' : 'resolve',
    source: 'decision', band: 'auto', criteria, turing: result,
    motivo: [
      vetoes.length ? 'Veto por ' + vetoes.join(', ') : '',
      editorials.length ? 'Revisão editorial por ' + editorials.join(', ') : '',
    ].filter(Boolean).join(' · ') || 'Todos os critérios Turing passaram.',
  };
}
