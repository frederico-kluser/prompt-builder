// J3 — DEFINIÇÃO VERSIONADA DO JUIZ DE DECISÃO (`judge-spec@1`).
//
// O "prompt" do juiz de decisão deixa de morar em código (texto, campos do
// estado, pergunta, opções e ordem em `src/decisionJudge.ts`) e passa a ser um
// ARTEFATO DE DADOS versionado: cada run registra id e hash da definição que
// usou. Hipóteses (J4) e treino (J10) mudam o juiz sem editar o motor.
//
// Puro (sem Node, sem disco, sem rede): o web re-exporta pelo shim
// `web/src/engine/judgeSpec.ts`. Tipos de pergunta e projeção de estado são os
// MESMOS do modo de decisões (`JevQuestionSpec`, `JevStateView`).

import type { JevQuestionSpec, JevStateView } from '../jev/types.js';

/** Discriminador de versão do artefato. */
export const JUDGE_SPEC_FORMAT = 'judge-spec@1' as const;

/**
 * Formas de derivação do veredito (J3 + J4):
 *   - `choice-keymap`: um `choice` cujo `keyMap` leva a `resolve`/`parcial`/`nao`;
 *   - `binary-pair` (H6): duas `noul`, na ordem "alcança plenamente?" e "acerta
 *     o essencial?" — (sim, sim) = resolve · (não, sim) = parcial · (não, não)
 *     = nao · (sim, não) = inconsistência (escala, sem veredito inventado);
 *   - `score-levels` (H9): um `score` de 3 níveis (0 = nao, 1 = parcial,
 *     2 = resolve).
 * O tipo já aceitava as três desde a J3; a J4 implementa as duas últimas em
 * `derive.ts`/`validate.ts`, sem tocar em `src/decisionJudge.ts`.
 */
export type JudgeSpecVerdictForm = 'choice-keymap' | 'binary-pair' | 'score-levels';
export const JUDGE_SPEC_VERDICT_FORMS: readonly JudgeSpecVerdictForm[] = [
  'choice-keymap',
  'binary-pair',
  'score-levels',
] as const;
/** Formas que esta versão de `deriveVerdict` sabe derivar. */
export const JUDGE_SPEC_IMPLEMENTED_FORMS: readonly JudgeSpecVerdictForm[] = [
  'choice-keymap',
  'binary-pair',
  'score-levels',
] as const;

/** Veredito INTERNO do produto (invariante: nunca sai de resolve/parcial/nao). */
export const JUDGE_INTERNAL_VERDICTS = ['resolve', 'parcial', 'nao'] as const;
export type JudgeInternalVerdict = (typeof JUDGE_INTERNAL_VERDICTS)[number];

/** Vencedores possíveis de uma ordem de duelo (rótulo canônico do `keyMap`). */
export const JUDGE_DUEL_WINNERS = ['A', 'B', 'tie'] as const;
export type JudgeDuelWinner = (typeof JUDGE_DUEL_WINNERS)[number];

/**
 * Checklist da rubrica: o TEXTO-MODELO das perguntas `noul` por critério da
 * rubrica. `enabled` é o interruptor da SPEC; `rubricQuestions: false` na
 * config do juiz continua vencendo (precedência documentada no `judge.md`).
 * Placeholders: `{{i}}` (1-based) e `{{item}}` (o texto do critério).
 */
export interface JudgeSpecCriteria {
  enabled: boolean;
  /** Máximo de critérios decompostos (0 = nenhum). */
  max: number;
  /** Prefixo do id das perguntas geradas (`criterio_` + número). */
  qidPrefix: string;
  instructions: string;
  labels: { true: string; false: string };
}

/** Veredito: a forma de derivação + as perguntas que a produzem. */
export interface JudgeSpecVerdict {
  form: JudgeSpecVerdictForm;
  questions: JevQuestionSpec[];
}

/**
 * Ordem de duelo (finais): a pergunta `choice` sobre o par e a projeção do
 * estado dela (`resposta_a`/`resposta_b`). O `keyMap` da pergunta leva a opção
 * lida pelo modelo ao rótulo canônico `A`, `B` ou `tie`.
 */
export interface JudgeSpecDuel {
  question: JevQuestionSpec;
  stateView: JevStateView;
}

/**
 * Definição completa do juiz. `contractText` é a escala de veredito (texto
 * pinado no hash do contrato); as `instructions` podem citá-la com
 * `{{contract}}`. Bandas (`autoBand`/`hitlBand`) NÃO moram na spec: são
 * política do juiz (J7) e seguem na config.
 */
export interface JudgeSpec {
  format: typeof JUDGE_SPEC_FORMAT;
  id: string;
  contractText: string;
  stateView: JevStateView;
  verdict: JudgeSpecVerdict;
  criteria: JudgeSpecCriteria;
  duel: JudgeSpecDuel;
}

/** Um problema de validação da spec (caminho relativo à raiz da spec). */
export interface JudgeSpecIssue {
  /** Caminho legível (`verdict.questions[0].keyMap`). */
  path: string;
  message: string;
  /** Caminho em partes (para o zod do config reproduzir o mesmo caminho). */
  parts?: (string | number)[];
}

export type JudgeSpecValidation =
  | { ok: true; spec: JudgeSpec }
  | { ok: false; issues: JudgeSpecIssue[]; error: string };

/** Identidade registrada no record: id, hash da definição e se é embutida. */
export interface JudgeSpecIdentity {
  id: string;
  hash: string;
  /** `true` = definição embutida no código (`builtin@1`); o corpo não vai no record. */
  embedded: boolean;
}

export interface ResolvedJudgeSpec {
  spec: JudgeSpec;
  embedded: boolean;
  identity: JudgeSpecIdentity;
}

export type ResolveJudgeSpecResult =
  | { ok: true; resolved: ResolvedJudgeSpec }
  | { ok: false; issues: JudgeSpecIssue[]; error: string };

/** Placeholders dos textos-modelo da spec. */
export const JUDGE_SPEC_PLACEHOLDERS = {
  contract: '{{contract}}',
  index: '{{i}}',
  item: '{{item}}',
} as const;
