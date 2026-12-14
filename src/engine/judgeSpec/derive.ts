// J3 + J4 — derivação do veredito interno a partir das respostas tipadas do
// modelo.
//
// É o ÚNICO lugar que sabe traduzir a resposta do fio em `resolve`/`parcial`/
// `nao` (e a confiança que decide a banda). Implementa as três formas:
//
//   - `choice-keymap` (J3): um `choice` cujo `keyMap` leva a chave lida pelo
//     modelo ao veredito interno (a chave pode diferir — H1). O PREVISTO é a
//     resposta DECLARADA — nunca o argmax; `confidence` opaco decide a banda e,
//     sem ele, cai no pTop (max p) arredondado a 2 casas, como sempre foi.
//   - `binary-pair` (H6/J4): duas `noul` — "alcança plenamente o resultado?" e
//     "acerta o essencial?". (sim, sim) = resolve; (não, sim) = parcial;
//     (não, não) = nao; (sim, não) é INCONSISTÊNCIA e ESCALA (`ok:false`,
//     `escalate:true`) — nenhum veredito é inventado. Confiança = a MENOR das
//     duas certezas (a noul mais insegura manda na banda).
//   - `score-levels` (H9/J4): um `score` de 3 níveis (0 = nao, 1 = parcial,
//     2 = resolve). O nível declarado (`level` do LLM; senão o argmax das
//     probabilidades; senão o `score` arredondado, como no modo de decisões)
//     decide o veredito; nível do meio = parcial. Confiança = `confidence` da
//     API ou pTop (max das probabilidades de nível), como em `choice-keymap`.
//
// A J4 implementa as duas formas novas SÓ neste módulo puro: o juiz já chama
// `deriveVerdict` (`src/decisionJudge.ts` não mudou).

import { isPlainObject, toWireQuestion, validateDecisionsResponse } from '../jev/wire.js';
import type { JevQuestionSpec, JevWireAnswer, JevWireQuestion } from '../jev/types.js';
import {
  JUDGE_INTERNAL_VERDICTS,
  JUDGE_SPEC_IMPLEMENTED_FORMS,
  type JudgeInternalVerdict,
  type JudgeSpec,
} from './types.js';

const isVerdict = (v: string): v is JudgeInternalVerdict =>
  (JUDGE_INTERNAL_VERDICTS as readonly string[]).includes(v);

/** Perguntas do veredito no formato do fio (sem `keyMap`: ele não vai ao modelo). */
export function verdictWireQuestionsOf(spec: JudgeSpec): Record<string, JevWireQuestion> {
  const out: Record<string, JevWireQuestion> = {};
  for (const q of spec.verdict.questions) out[q.id] = toWireQuestion(q);
  return out;
}

export interface DeriveChoiceOk {
  ok: true;
  /** Chave declarada no fio (`resolve` ou `atende_plenamente`). */
  declared: string;
  /** Rótulo canônico pelo `keyMap` (ausente = o próprio declarado). */
  mapped: string;
  /** Distribuição declarada, nas chaves do fio (2 casas já no fio). */
  probabilities?: Record<string, number>;
  /** `confidence` opaco da API, quando veio. */
  apiConfidence?: number;
  /** max(p) cru (sem arredondar) — o sinal de reserva quando não há confidence. */
  pTop?: number;
}

export interface DeriveChoiceFail {
  ok: false;
  invalid?: string;
  refused?: boolean;
  message?: string;
}

export type DeriveChoiceResult = DeriveChoiceOk | DeriveChoiceFail;

export interface DeriveVerdictOk {
  ok: true;
  verdict: JudgeInternalVerdict;
  /**
   * O que o modelo declarou, em texto estável: a chave do `choice` (H1), o par
   * `id=true;id=false` (binary-pair) ou o índice do nível 0/1/2 (score-levels).
   */
  declared: string;
  /** Probabilidades remapeadas para o veredito INTERNO (arredondadas a 2 casas). */
  probabilities?: Partial<Record<JudgeInternalVerdict, number>>;
  /** `confidence` crua da API (para o diagnóstico da célula). */
  apiConfidence?: number;
  /** Confiança usada pela banda: `apiConfidence` ou, sem ele, o pTop (2 casas). */
  confidence?: number;
}

export interface DeriveVerdictFail {
  ok: false;
  invalid?: string;
  refused?: boolean;
  message?: string;
  /**
   * A célula deve ESCALAR (banda hitl/abstain ou painel) sem veredito
   * inventado. Hoje só `binary-pair` inconsistente usa: `decisionJudgeCellFrom`
   * devolve `band: 'failed'`, que `needsEscalation` já manda ao painel.
   */
  escalate?: boolean;
}

export type DeriveVerdictResult = DeriveVerdictOk | DeriveVerdictFail;

/**
 * Lê UMA pergunta `choice` contra as respostas cruas. Valida o contrato do
 * fio (inclui recusa `type: "refusal"` como estado próprio). Devolve a chave
 * declarada e o rótulo canônico pelo `keyMap` da pergunta.
 */
export function deriveChoice(
  question: JevQuestionSpec,
  answers: Record<string, unknown>,
  opts: { questions?: Record<string, JevWireQuestion> } = {},
): DeriveChoiceResult {
  if (question.type !== 'choice') {
    return { ok: false, invalid: 'question.type', message: 'deriveChoice exige uma pergunta choice' };
  }
  const questions = opts.questions ?? { [question.id]: toWireQuestion(question) };
  const v = validateDecisionsResponse(questions, answers ?? {});
  const a = v.answers[question.id] as JevWireAnswer | undefined;
  const invalid = v.invalid[question.id];
  const refused = v.refused[question.id] === true;
  if (refused || invalid || !a || a.type !== 'choice') {
    return {
      ok: false,
      ...(refused ? { refused: true } : {}),
      ...(invalid ? { invalid } : {}),
      ...(!invalid && !refused ? { invalid: 'answer.missing' } : {}),
    };
  }
  const keyMap = question.keyMap;
  if (keyMap && !(a.choice in keyMap)) {
    return { ok: false, invalid: 'choice.not_mapped' };
  }
  const mapped = keyMap?.[a.choice] ?? a.choice;
  return {
    ok: true,
    declared: a.choice,
    mapped,
    ...(a.probabilities ? { probabilities: { ...a.probabilities } } : {}),
    ...(a.confidence !== undefined ? { apiConfidence: a.confidence } : {}),
    ...(a.probabilities ? { pTop: Math.max(...Object.values(a.probabilities)) } : {}),
  };
}

const round2 = (p: number): number => Math.round(p * 100) / 100;

/** Pergunta do fio para a validação: a do request quando houver, senão derivada da spec. */
function wireQuestionFor(
  q: JevQuestionSpec,
  opts: { questions?: Record<string, JevWireQuestion> },
): JevWireQuestion {
  return opts.questions?.[q.id] ?? toWireQuestion(q);
}

/** `[0] = nao`, `[1] = parcial`, `[2] = resolve` — ordem ordinal do `score-levels`. */
const SCORE_LEVEL_VERDICTS: readonly JudgeInternalVerdict[] = ['nao', 'parcial', 'resolve'];

/** Certa de uma `noul`: a p da resposta DECLARADA (sim → p; não → 1−p), 2 casas. */
function noulCertainty(declared: boolean, pYes: number): number {
  const p = round2(pYes);
  return declared ? p : round2(1 - p);
}

/**
 * H6 — derivação do par binário: (sim, sim) = resolve; (não, sim) = parcial;
 * (não, não) = nao; (sim, não) = inconsistência → `ok:false` + `escalate`.
 * A confiança é a MENOR das duas certezas (a pergunta mais insegura manda).
 */
function deriveBinaryPair(
  spec: JudgeSpec,
  respostas: Record<string, unknown>,
  opts: { questions?: Record<string, JevWireQuestion> },
): DeriveVerdictResult {
  const qs = spec.verdict.questions;
  if (qs.length !== 2 || qs[0]?.type !== 'noul' || qs[1]?.type !== 'noul') {
    return {
      ok: false,
      invalid: 'verdict.questions',
      message: 'spec binary-pair inválida: exige exatamente 2 perguntas do tipo "noul"',
    };
  }
  const questions: Record<string, JevWireQuestion> = {};
  for (const q of qs) questions[q.id] = wireQuestionFor(q, opts);
  const v = validateDecisionsResponse(questions, respostas ?? {});
  const lidas: { id: string; declared: boolean; pYes: number }[] = [];
  for (const q of qs) {
    if (v.refused[q.id]) {
      return {
        ok: false,
        refused: true,
        invalid: v.invalid[q.id] ?? 'answer.refusal',
        message: `a pergunta "${q.id}" foi recusada pelo modelo (refusal)`,
      };
    }
    if (v.invalid[q.id]) {
      return {
        ok: false,
        invalid: v.invalid[q.id],
        message: `resposta fora do contrato na pergunta "${q.id}" (${v.invalid[q.id]})`,
      };
    }
    const a = v.answers[q.id] as JevWireAnswer | undefined;
    if (!a || a.type !== 'noul') {
      return { ok: false, invalid: 'answer.missing', message: `resposta ausente na pergunta "${q.id}"` };
    }
    // Declarado: `answer` (LLM) ou p ≥ 0,5 (Jev), como no modo de decisões.
    const raw = (respostas ?? {})[q.id];
    const rawAnswer = isPlainObject(raw) ? raw.answer : undefined;
    const declared = typeof rawAnswer === 'boolean' ? rawAnswer : a.noul >= 0.5;
    lidas.push({ id: q.id, declared, pYes: a.noul });
  }
  const [pleno, essencial] = lidas;
  if (pleno.declared && !essencial.declared) {
    return {
      ok: false,
      invalid: 'binary_pair.inconsistent',
      escalate: true,
      message:
        `combinação inconsistente nas duas perguntas binárias ("${pleno.id}"=sim e "${essencial.id}"=não): ` +
        'a célula escala em vez de inventar veredito',
    };
  }
  const verdict: JudgeInternalVerdict = pleno.declared ? 'resolve' : essencial.declared ? 'parcial' : 'nao';
  const confidence = round2(
    Math.min(noulCertainty(pleno.declared, pleno.pYes), noulCertainty(essencial.declared, essencial.pYes)),
  );
  return {
    ok: true,
    verdict,
    declared: `${pleno.id}=${pleno.declared};${essencial.id}=${essencial.declared}`,
    confidence,
  };
}

/**
 * H9 — derivação do `score` ordinal de 3 níveis: 0 = nao, 1 = parcial,
 * 2 = resolve. O previsto é a resposta DECLARADA (`level` do LLM), senão o
 * argmax das probabilidades, senão o `score` arredondado (regra do scoring do
 * modo de decisões). `confidence` = `confidence` da API ou pTop (max das
 * probabilidades de nível arredondadas a 2 casas).
 */
function deriveScoreLevels(
  spec: JudgeSpec,
  respostas: Record<string, unknown>,
  opts: { questions?: Record<string, JevWireQuestion> },
): DeriveVerdictResult {
  const qs = spec.verdict.questions;
  if (qs.length !== 1 || qs[0]?.type !== 'score') {
    return {
      ok: false,
      invalid: 'verdict.questions',
      message: 'spec score-levels inválida: exige exatamente 1 pergunta do tipo "score"',
    };
  }
  const q = qs[0];
  const levels = Array.isArray(q.criteria) ? q.criteria.length : 0;
  if (levels !== 3) {
    return {
      ok: false,
      invalid: 'verdict.questions',
      message: `spec score-levels inválida: exige um score de exatamente 3 níveis (recebi ${levels})`,
    };
  }
  const questions = { [q.id]: wireQuestionFor(q, opts) };
  const v = validateDecisionsResponse(questions, respostas ?? {});
  if (v.refused[q.id]) {
    return {
      ok: false,
      refused: true,
      invalid: v.invalid[q.id] ?? 'answer.refusal',
      message: 'o modelo recusou a pergunta de veredito (refusal)',
    };
  }
  if (v.invalid[q.id]) {
    return {
      ok: false,
      invalid: v.invalid[q.id],
      message: `resposta fora do contrato na pergunta "${q.id}" (${v.invalid[q.id]})`,
    };
  }
  const a = v.answers[q.id] as JevWireAnswer | undefined;
  if (!a || a.type !== 'score') {
    return { ok: false, invalid: 'answer.missing', message: `resposta ausente na pergunta "${q.id}"` };
  }

  let probabilities: Partial<Record<JudgeInternalVerdict, number>> | undefined;
  let pTop: number | undefined;
  if (a.probabilities) {
    probabilities = {};
    const rounded: number[] = [];
    for (let i = 0; i < 3; i++) {
      const rawP = a.probabilities[String(i)];
      if (typeof rawP !== 'number') continue;
      const r = round2(rawP);
      rounded.push(r);
      probabilities[SCORE_LEVEL_VERDICTS[i]] = r;
    }
    if (rounded.length > 0) pTop = Math.max(...rounded);
  }

  // Nível declarado: `level` (LLM) → argmax das probabilidades → `score` arredondado.
  let level: number | undefined;
  const raw = (respostas ?? {})[q.id];
  if (isPlainObject(raw) && typeof raw.level === 'number' && Number.isInteger(raw.level) && raw.level >= 0 && raw.level < 3) {
    level = raw.level;
  }
  if (level === undefined && a.probabilities) {
    let melhor: number | undefined;
    for (let i = 0; i < 3; i++) {
      const p = a.probabilities[String(i)];
      if (typeof p !== 'number') continue;
      if (melhor === undefined || p > (a.probabilities[String(melhor)] ?? 0) + 1e-12) melhor = i;
    }
    if (melhor !== undefined) level = melhor;
  }
  if (level === undefined) level = Math.min(2, Math.max(0, Math.round(a.score)));

  const verdict = SCORE_LEVEL_VERDICTS[level];
  const apiConfidence = a.confidence;
  const signal = apiConfidence ?? pTop;
  return {
    ok: true,
    verdict,
    declared: String(level),
    ...(probabilities ? { probabilities } : {}),
    ...(apiConfidence !== undefined ? { apiConfidence } : {}),
    ...(signal !== undefined ? { confidence: signal } : {}),
  };
}

/**
 * Deriva o veredito INTERNO e a confiança usada pela banda.
 *
 * - `choice-keymap`: um `choice` com `keyMap` → `resolve`/`parcial`/`nao`; a
 *   chave declarada manda (nunca o argmax); o `keyMap` remapeia a distribuição
 *   para o veredito interno; `confidence` da API ou pTop (arredondado a 2
 *   casas, como sempre foi) é o sinal da banda.
 * - `binary-pair`: duas `noul`; ver `deriveBinaryPair` (inconsistência escala).
 * - `score-levels`: `score` de 3 níveis; ver `deriveScoreLevels` (meio = parcial).
 */
export function deriveVerdict(
  spec: JudgeSpec,
  respostas: Record<string, unknown>,
  opts: { questions?: Record<string, JevWireQuestion> } = {},
): DeriveVerdictResult {
  const form = spec.verdict.form;
  if (form === 'binary-pair') return deriveBinaryPair(spec, respostas, opts);
  if (form === 'score-levels') return deriveScoreLevels(spec, respostas, opts);
  if (form !== 'choice-keymap') {
    return {
      ok: false,
      invalid: 'verdict.form_unsupported',
      message: `forma de veredito "${String(form)}" não é suportada (disponíveis: ${JUDGE_SPEC_IMPLEMENTED_FORMS.join(', ')})`,
    };
  }
  const q = spec.verdict.questions[0];
  if (!q || q.type !== 'choice') {
    return { ok: false, invalid: 'verdict.questions', message: 'spec choice-keymap inválida: falta a pergunta choice' };
  }
  const choice = deriveChoice(q, respostas, opts);
  if (!choice.ok) return choice;
  if (!isVerdict(choice.mapped)) {
    return {
      ok: false,
      invalid: 'choice.not_in_internal',
      message: `o keyMap levou "${choice.declared}" a "${choice.mapped}", que não é veredito interno`,
    };
  }
  const keyMap = q.keyMap ?? {};
  let probabilities: Partial<Record<JudgeInternalVerdict, number>> | undefined;
  let pTop: number | undefined;
  if (choice.probabilities) {
    probabilities = {};
    const rounded: number[] = [];
    for (const [wire, p] of Object.entries(choice.probabilities)) {
      const r = round2(p);
      rounded.push(r);
      const target = keyMap[wire] ?? wire;
      if (isVerdict(target)) probabilities[target] = r;
    }
    pTop = rounded.length > 0 ? Math.max(...rounded) : undefined;
  }
  const signal = choice.apiConfidence ?? pTop;
  return {
    ok: true,
    verdict: choice.mapped,
    declared: choice.declared,
    ...(probabilities ? { probabilities } : {}),
    ...(choice.apiConfidence !== undefined ? { apiConfidence: choice.apiConfidence } : {}),
    ...(signal !== undefined ? { confidence: signal } : {}),
  };
}
