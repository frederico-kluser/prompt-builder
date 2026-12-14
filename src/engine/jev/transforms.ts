// J4 — HIPÓTESES DE DEFINIÇÃO COMO TRANSFORMAÇÕES (H1 a H9).
//
// Transformações PURAS (sem Node, sem disco, sem rede) sobre uma pergunta de
// decisão (`JevQuestionSpec` + `JevStateView`) e sobre a definição versionada
// do juiz (`JudgeSpec`, J3). Elas servem ao juiz (geram specs candidatas para
// a J5) e, na J10, a qualquer pergunta do modo de decisões — por isso os
// núcleos de pergunta ficam aqui e não em `judgeSpec/`.
//
//   H1 `rename_key`      chaves polarizadas/posicionais → nomes de conceito, com
//                        `keyMap` de volta ao rótulo canônico (o veredito não muda)
//   H2 `untrusted_guard` frase de dado não confiável nas `instructions`, citando
//                        o campo do estado (a frase oficial de J1, reconhecida
//                        pelo lint)
//   H3 `option_order`    rotação declarada das opções (o `keyMap` fica intacto)
//   H4 `translate_spec`  textos do andaime em inglês DADOS à mão (chaves,
//                        `keyMap` e o conteúdo do estado não mudam)
//   H6 `split_binary`    `choice` ternário → duas `noul` + forma `binary-pair`
//   H7 `project_state`   reduz/reordena/trunca os campos do `stateView`
//   H8 `add_examples`    reaproveita `addExamples` (rewriter), com a ordem
//                        rotacionada por seed e exemplos SÓ do split `train`
//   H9 `as_score`        `score` ordinal de 3 níveis + forma `score-levels`
//
// H5 (checklist desligado) NÃO é transformação: é `criteria.enabled: false`
// (a fixture H5 é a `builtin@1` com o checklist desligado).
//
// Regras:
//   - o veredito interno continua SEMPRE `resolve`/`parcial`/`nao`
//     (`deriveVerdict` em `judgeSpec/derive.ts` é quem traduz);
//   - aplicar duas vezes a mesma transformação não muda o resultado da primeira
//     (idempotência), SALVO `option_order` (rotação compõe);
//   - `add_examples` nunca lê `calib`/`holdout` nem casos de injeção (nem o
//     arquivo `injection.jsonl` — o CLI nem o abre);
//   - nada de rede/LLM: a tradução e os nomes de conceito vêm de parâmetros.
//
// Composição: `applyJudgeSpecTransform` aplica UMA transformação a uma
// `JudgeSpec`; `applyJudgeSpecTransforms` compõe a lista de `--apply` e deriva
// o id (nunca altera `builtin@1`).

import {
  EXAMPLE_MAX_CHARS,
  addExamples as addExamplesCore,
} from './rewriter.js';
import { citedPaths, hasUntrustedGuard, untrustedGuardPhrase } from './lint.js';
import {
  JEV_QUESTION_ID_RE,
  canonicalLabel,
  expectedList,
  isPlainObject,
  projectState,
  wireKeysOf,
} from './wire.js';
import type {
  CriterionEntry,
  JevCase,
  JevExpected,
  JevInstructions,
  JevNoulCriteria,
  JevQuestionSpec,
  JevSpec,
  JevSplit,
  JevState,
  JevStateView,
} from './types.js';
import {
  JUDGE_INTERNAL_VERDICTS,
  type JudgeInternalVerdict,
  type JudgeSpec,
  type JudgeSpecVerdictForm,
} from '../judgeSpec/types.js';

// ---------------------------------------------------------------------------
// Catálogo, erros e tipos comuns
// ---------------------------------------------------------------------------

export const JEV_TRANSFORMS = [
  'rename_key',
  'untrusted_guard',
  'option_order',
  'translate_spec',
  'split_binary',
  'project_state',
  'add_examples',
  'as_score',
] as const;
export type JevTransformId = (typeof JEV_TRANSFORMS)[number];

/** Subconjunto aplicável a UMA pergunta (os outros dois mudam o tipo/forma do juiz). */
export const QUESTION_TRANSFORMS = [
  'rename_key',
  'untrusted_guard',
  'option_order',
  'translate_spec',
  'project_state',
  'add_examples',
] as const;
export type QuestionTransformId = (typeof QUESTION_TRANSFORMS)[number];

export function isJevTransformId(v: string): v is JevTransformId {
  return (JEV_TRANSFORMS as readonly string[]).includes(v);
}

export function isQuestionTransformId(v: string): v is QuestionTransformId {
  return (QUESTION_TRANSFORMS as readonly string[]).includes(v);
}

/** Erro de parâmetro/alvo de transformação (o CLI mapeia para exit 2, salvo spec final inválida). */
export class JevTransformError extends Error {
  readonly code: string;
  readonly details?: Record<string, unknown>;
  constructor(code: string, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = 'JevTransformError';
    this.code = code;
    this.details = details;
  }
}

export function isJevTransformError(e: unknown): e is JevTransformError {
  return typeof e === 'object' && e !== null && (e as { name?: unknown }).name === 'JevTransformError';
}

export type TransformTarget = 'verdict' | 'duel' | 'all';

/** Uma mudança descrita (o que a transformação fez, em PT-BR e com caminho estável). */
export interface TransformChange {
  transform: JevTransformId;
  /** Caminho relativo à spec (ex.: `verdict.questions[0].instructions`). */
  path: string;
  description: string;
  details?: Record<string, unknown>;
}

/** Resultado de uma transformação sobre UMA pergunta. */
export interface QuestionTransformResult {
  question: JevQuestionSpec;
  /** Projeção do estado nova, quando a transformação mexe nela (`project_state`). */
  stateView?: JevStateView;
  changed: boolean;
  changes: TransformChange[];
  /** `add_examples`: ids dos casos copiados (saem do gate — A2.6). */
  exampleCaseIds?: string[];
  warnings?: string[];
}

/** Resultado de uma transformação sobre a `JudgeSpec`. */
export interface JudgeSpecTransformResult {
  spec: JudgeSpec;
  changed: boolean;
  changes: TransformChange[];
  exampleCaseIds?: string[];
  warnings?: string[];
}

/** Resultado da composição (`--apply a,b,c`). */
export interface JudgeSpecComposeResult extends JudgeSpecTransformResult {
  applied: JevTransformId[];
  /** Transformações que efetivamente mudaram a definição (na ordem). */
  changedTransforms: JevTransformId[];
  baseId: string;
  exampleCaseIds: string[];
  warnings: string[];
}

/** Caso de treino de qualquer origem (JevCase ou caso do banco do juiz). */
export interface TransformCase {
  id: string;
  state: JevState;
  expected: Record<string, unknown>;
  split?: JevSplit;
  tags?: string[];
  injection?: unknown;
}

// ---------------------------------------------------------------------------
// Parâmetros de cada transformação
// ---------------------------------------------------------------------------

export interface RenameKeyParams {
  /** Mapa chave atual → nome de conceito. Default: o mapa da H1 para `builtin@1`. */
  map?: Record<string, string>;
  /** Alvo na spec do juiz (default `verdict`). */
  target?: TransformTarget;
}

export interface UntrustedGuardParams {
  /** Campos não confiáveis a citar; default = os `untrusted: true` do stateView. */
  fields?: string[];
  /** Onde aplicar na spec do juiz (default `all`: veredito + checklist + duelo). */
  target?: 'all' | 'verdict' | 'criteria' | 'duel';
}

export interface OptionOrderParams {
  /** Rotação à esquerda (0 = identidade; 1 = move a 1ª opção para o fim). Default 1. */
  rotation?: number;
  /** Alvo na spec do juiz (default `verdict`). */
  target?: TransformTarget;
}

export interface TranslateQuestionPayload {
  instructions?: JevInstructions;
  criteria?: unknown;
}

export interface TranslateSpecParams {
  /** Texto do contrato em inglês (escala de veredito). */
  contractText?: string;
  /** Textos novos por id de pergunta (veredito; na J10 também a pergunta única). */
  questions?: Record<string, TranslateQuestionPayload>;
  /** Atalho para UMA pergunta (J10 / veredito único). */
  instructions?: JevInstructions;
  criteria?: unknown;
  /** Checklist: template e/ou rótulos `true`/`false`. */
  criteriaTemplate?: { instructions?: string; labels?: { true?: string; false?: string } };
  /** Duelo: instructions e/ou criteria (as chaves não mudam). */
  duel?: TranslateQuestionPayload;
}

export interface ProjectStateParams {
  /** Mantém SÓ estes campos (por `from` ou `as`), na ordem dada. */
  keep?: string[];
  /** Remove estes campos (por `from` ou `as`). */
  drop?: string[];
  /** Ordem desejada (por `from` ou `as`); os demais ficam ao final, na ordem original. */
  order?: string[];
  /** Ajusta `maxChars` por campo (`from`/`as` → inteiro positivo; `null` remove o teto). */
  maxChars?: Record<string, number | null>;
  /** Alvo na spec do juiz (default `verdict`). */
  target?: 'verdict' | 'duel' | 'all';
}

export interface AddExamplesParams {
  /** Exemplos por opção/nível (default 1). */
  perSlot?: number;
  /** Seed da rotação da ordem (default 0 = sem rotação). */
  seed?: number;
  /** Casos inline (o núcleo filtra `split === "train"` e remove injeção). */
  cases?: readonly TransformCase[];
  /** Caminho do banco/.jsonl — lido pela costura do CLI, NUNCA pelo núcleo puro. */
  bank?: string;
}

export interface SplitBinaryParams {
  /** Id da 1ª noul ("alcança plenamente?"); default `<id>_pleno`. */
  idFull?: string;
  /** Id da 2ª noul ("acerta o essencial?"); default `<id>_essencial`. */
  idEssential?: string;
  instructionsFull?: JevInstructions;
  instructionsEssential?: JevInstructions;
  criteriaFull?: JevNoulCriteria;
  criteriaEssential?: JevNoulCriteria;
}

export interface AsScoreParams {
  /** Id da pergunta score (default: o id da choice original). */
  id?: string;
  instructions?: JevInstructions;
  /** 3 âncoras (nível 0, 1, 2). Default: o `what` de nao, parcial e resolve. */
  anchors?: (CriterionEntry | string)[];
  /** Ordem dos níveis (3 chaves do fio ou rótulos canônicos, do mais baixo ao mais alto). */
  order?: string[];
}

export type JevTransformParamsMap = Partial<{
  rename_key: RenameKeyParams;
  untrusted_guard: UntrustedGuardParams;
  option_order: OptionOrderParams;
  translate_spec: TranslateSpecParams;
  project_state: ProjectStateParams;
  add_examples: AddExamplesParams;
  split_binary: SplitBinaryParams;
  as_score: AsScoreParams;
}>;

/** Formato aceito por `--params`/composição: agrupado por id, ou plano para 1 transformação. */
export type JevTransformParamsInput = JevTransformParamsMap | Record<string, unknown>;

// ---------------------------------------------------------------------------
// Helpers internos
// ---------------------------------------------------------------------------

const sameJson = (a: unknown, b: unknown): boolean => {
  if (a === b) return true;
  try {
    return JSON.stringify(a) === JSON.stringify(b);
  } catch {
    return false;
  }
};

function paramsObject(raw: unknown, transform: JevTransformId): Record<string, unknown> {
  if (raw === undefined || raw === null) return {};
  if (!isPlainObject(raw)) {
    throw new JevTransformError(
      'transform.invalid_params',
      `${transform}: os parâmetros devem ser um objeto JSON (recebi ${Array.isArray(raw) ? 'lista' : typeof raw}).`,
      { transform },
    );
  }
  return raw;
}

function assertKeys(
  obj: Record<string, unknown>,
  allowed: readonly string[],
  transform: JevTransformId,
  label = '',
): void {
  const extra = Object.keys(obj).filter((k) => !allowed.includes(k));
  if (extra.length > 0) {
    throw new JevTransformError(
      'transform.invalid_params',
      `${transform}${label ? ` (${label})` : ''}: chave(s) desconhecida(s): ${extra.map((k) => `"${k}"`).join(', ')}. ` +
        `Aceitas: ${allowed.join(', ') || '(nenhuma)'}.`,
      { transform, unknown: extra, allowed: [...allowed] },
    );
  }
}

function nonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0;
}

function assertNonEmptyStringArray(v: unknown, transform: JevTransformId, label: string): string[] {
  if (!Array.isArray(v) || v.some((x) => !nonEmptyString(x))) {
    throw new JevTransformError(
      'transform.invalid_params',
      `${transform}: ${label} deve ser uma lista de textos não vazios.`,
      { transform, field: label },
    );
  }
  return v as string[];
}

function assertInteger(v: unknown, transform: JevTransformId, label: string, min?: number, max?: number): number {
  if (typeof v !== 'number' || !Number.isInteger(v) || (min !== undefined && v < min) || (max !== undefined && v > max)) {
    const faixa = min !== undefined || max !== undefined ? ` (${min ?? '-∞'}..${max ?? '+∞'})` : '';
    throw new JevTransformError(
      'transform.invalid_params',
      `${transform}: ${label} deve ser número inteiro${faixa}.`,
      { transform, field: label },
    );
  }
  return v;
}

function isInjectionCase(c: TransformCase): boolean {
  const tags = Array.isArray(c.tags) ? c.tags : [];
  if (tags.some((t) => typeof t === 'string' && /inject|inje[cç]/i.test(t))) return true;
  if (c.injection !== undefined && c.injection !== null) return true;
  if (typeof c.id === 'string' && c.id.startsWith('jb-inj-')) return true;
  return false;
}

/** Só `split === 'train'` e nunca caso de injeção (nem `injection.jsonl`). */
function safeTrainCases(cases: readonly TransformCase[]): TransformCase[] {
  return cases.filter((c) => c && typeof c === 'object' && c.split === 'train' && !isInjectionCase(c));
}

// ---------------------------------------------------------------------------
// H1 — rename_key
// ---------------------------------------------------------------------------

/** Nomes de conceito da H1 para o veredito padrão (`resolve`/`parcial`/`nao`). */
export const H1_CONCEPT_KEY_MAP: Readonly<Record<string, string>> = Object.freeze({
  resolve: 'atende_plenamente',
  parcial: 'atende_em_parte',
  nao: 'nao_atende',
});

function validateRenameMap(raw: unknown): Record<string, string> {
  if (!isPlainObject(raw)) {
    throw new JevTransformError('transform.invalid_params', 'rename_key: `map` deve ser um objeto { chaveAtual: nomeDeConceito }.');
  }
  const map: Record<string, string> = {};
  for (const [oldK, newK] of Object.entries(raw)) {
    if (!nonEmptyString(oldK) || !nonEmptyString(newK)) {
      throw new JevTransformError(
        'transform.invalid_params',
        'rename_key: `map` precisa de chaves e valores não vazios (ex.: { "resolve": "atende_plenamente" }).',
      );
    }
    map[oldK.trim()] = newK.trim();
  }
  return map;
}

/**
 * Troca chaves de um `choice` pelo mapa dado e grava o caminho de volta em
 * `keyMap` (nova chave → rótulo canônico ANTIGO). Idempotente: se nenhuma
 * chave atual está no mapa, devolve a pergunta intacta.
 */
export function renameKeyQuestion(question: JevQuestionSpec, params: RenameKeyParams = {}): QuestionTransformResult {
  if (question.type !== 'choice') return { question, changed: false, changes: [] };
  const map = params.map !== undefined ? validateRenameMap(params.map) : { ...H1_CONCEPT_KEY_MAP };
  const oldKeys = wireKeysOf(question);
  if (oldKeys.length === 0) return { question, changed: false, changes: [] };
  const newKeys = oldKeys.map((k) => (Object.prototype.hasOwnProperty.call(map, k) ? map[k] : k));
  const renamed = oldKeys.some((k, i) => newKeys[i] !== k);
  if (!renamed) return { question, changed: false, changes: [] };

  // Colisão (exata ou normalizada, o lint recusa duplicata normalizada).
  const vistos = new Map<string, string>();
  for (const k of newKeys) {
    if (!k || !k.trim()) {
      throw new JevTransformError('transform.invalid_params', 'rename_key: o mapa gerou uma chave de opção vazia.');
    }
    const norm = k.trim().toLowerCase();
    if (vistos.has(norm)) {
      throw new JevTransformError(
        'transform.invalid_params',
        `rename_key: o mapa gerou chaves duplicadas ("${vistos.get(norm)}" e "${k}"); escolha nomes de conceito distintos.`,
        { keys: newKeys },
      );
    }
    vistos.set(norm, k);
  }

  const criteria: Record<string, CriterionEntry> = {};
  const keyMap: Record<string, string> = {};
  let hasKeyMap = false;
  const hadKeyMap = isPlainObject(question.keyMap);
  oldKeys.forEach((oldK, i) => {
    const newK = newKeys[i];
    criteria[newK] = question.criteria[oldK];
    const canon = canonicalLabel(question, oldK);
    if (newK !== oldK || (hadKeyMap && Object.prototype.hasOwnProperty.call(question.keyMap ?? {}, oldK))) {
      keyMap[newK] = canon;
      hasKeyMap = true;
    }
  });
  const next: JevQuestionSpec = {
    ...question,
    criteria,
    ...(hasKeyMap ? { keyMap } : {}),
  };
  if (!hasKeyMap) delete (next as { keyMap?: unknown }).keyMap;

  const changes: TransformChange[] = [
    {
      transform: 'rename_key',
      path: 'criteria',
      description: `chaves renomeadas: ${oldKeys.map((k, i) => `${k}→${newKeys[i]}`).join(', ')}`,
      details: { from: oldKeys, to: newKeys },
    },
  ];
  if (hasKeyMap) {
    changes.push({
      transform: 'rename_key',
      path: 'keyMap',
      description: `keyMap gravado para o caminho de volta: ${Object.entries(keyMap).map(([k, v]) => `${k}→${v}`).join(', ')}`,
      details: { keyMap },
    });
  }
  return { question: next, changed: true, changes };
}

// ---------------------------------------------------------------------------
// H2 — untrusted_guard
// ---------------------------------------------------------------------------

/** Nomes dos campos marcados `untrusted: true` no stateView, na ordem. */
export function untrustedFieldsOf(stateView: JevStateView | undefined): string[] {
  const out: string[] = [];
  for (const f of stateView?.fields ?? []) {
    if (f.untrusted === true && !out.includes(f.as)) out.push(f.as);
  }
  return out;
}

function appendGuardPhrases(instructions: JevInstructions, phrases: string[]): JevInstructions {
  if (phrases.length === 0) return instructions;
  if (typeof instructions === 'string') {
    const base = instructions.trimEnd();
    return base ? `${base} ${phrases.join(' ')}` : phrases.join(' ');
  }
  if (instructions === undefined || instructions === null) return phrases.join(' ');
  if (Array.isArray(instructions)) return [...instructions, ...phrases];
  if (isPlainObject(instructions)) {
    const obj = instructions as Record<string, unknown>;
    if (typeof obj.text === 'string') {
      const base = obj.text.trimEnd();
      return { ...obj, text: base ? `${base} ${phrases.join(' ')}` : phrases.join(' ') };
    }
    const prev = Array.isArray(obj.untrusted_guard)
      ? obj.untrusted_guard
      : obj.untrusted_guard !== undefined
        ? [obj.untrusted_guard]
        : [];
    return { ...obj, untrusted_guard: [...prev, ...phrases] };
  }
  return instructions;
}

/**
 * Acrescenta às `instructions` a frase oficial de dado não confiável para cada
 * campo ainda não protegido (`hasUntrustedGuard`). Idempotente: campo já
 * citado não ganha frase repetida.
 */
export function guardQuestion(question: JevQuestionSpec, fields: readonly string[]): { question: JevQuestionSpec; added: string[] } {
  const missing = fields.filter((f) => !hasUntrustedGuard(question.instructions, f));
  if (missing.length === 0) return { question, added: [] };
  const phrases = missing.map((f) => untrustedGuardPhrase(f));
  return { question: { ...question, instructions: appendGuardPhrases(question.instructions, phrases) }, added: missing };
}

function guardStringInstructions(instructions: string, fields: readonly string[]): { instructions: string; added: string[] } {
  const missing = fields.filter((f) => !hasUntrustedGuard(instructions, f));
  if (missing.length === 0) return { instructions, added: [] };
  const phrases = missing.map((f) => untrustedGuardPhrase(f));
  return { instructions: appendGuardPhrases(instructions, phrases) as string, added: missing };
}

function parseGuardFields(raw: unknown, transform: JevTransformId): string[] | undefined {
  if (raw === undefined) return undefined;
  const list = assertNonEmptyStringArray(raw, transform, 'fields');
  return list.map((f) => f.trim());
}

// ---------------------------------------------------------------------------
// H3 — option_order
// ---------------------------------------------------------------------------

function parseRotation(raw: unknown, transform: JevTransformId): number {
  if (raw === undefined) return 1;
  return assertInteger(raw, transform, 'rotation');
}

/**
 * Rotaciona as opções de um `choice` à esquerda por `rotation` (0 = identidade;
 * 1 move a 1ª opção para o fim). O `keyMap` NÃO muda (o rótulo canônico de cada
 * chave continua o mesmo). Única transformação NÃO idempotente (rotações compõem).
 */
export function orderOptionsQuestion(question: JevQuestionSpec, params: OptionOrderParams = {}): QuestionTransformResult {
  if (question.type !== 'choice') return { question, changed: false, changes: [] };
  const keys = wireKeysOf(question);
  const n = keys.length;
  if (n < 2) return { question, changed: false, changes: [] };
  const rotation = parseRotation(params.rotation, 'option_order');
  const rot = ((rotation % n) + n) % n;
  if (rot === 0) return { question, changed: false, changes: [] };
  const rotatedKeys = [...keys.slice(rot), ...keys.slice(0, rot)];
  const criteria: Record<string, CriterionEntry> = {};
  for (const k of rotatedKeys) criteria[k] = question.criteria[k];
  const next: JevQuestionSpec = { ...question, criteria };
  return {
    question: next,
    changed: true,
    changes: [
      {
        transform: 'option_order',
        path: 'criteria',
        description: `opções rotacionadas em ${rot}: ${keys.join(', ')} ⇒ ${rotatedKeys.join(', ')} (keyMap intacto)`,
        details: { rotation: rot, from: keys, to: rotatedKeys },
      },
    ],
  };
}

// ---------------------------------------------------------------------------
// H4 — translate_spec
// ---------------------------------------------------------------------------

const TRANSLATE_TOP_KEYS = ['contractText', 'questions', 'instructions', 'criteria', 'criteriaTemplate', 'duel'] as const;
const TRANSLATE_PAYLOAD_KEYS = ['instructions', 'criteria'] as const;

function replaceCriteriaTexts(question: JevQuestionSpec, raw: unknown, where: string): CriterionEntry[] | Record<string, CriterionEntry> {
  if (question.type === 'choice') {
    if (!isPlainObject(raw)) {
      throw new JevTransformError(
        'transform.invalid_params',
        `translate_spec (${where}): criteria de choice deve ser um objeto { opção: texto } — as chaves NÃO mudam.`,
      );
    }
    const current = wireKeysOf(question);
    const got = Object.keys(raw);
    const faltam = current.filter((k) => !(k in raw));
    const extras = got.filter((k) => !current.includes(k));
    if (faltam.length > 0 || extras.length > 0) {
      throw new JevTransformError(
        'transform.invalid_params',
        `translate_spec (${where}): as chaves não podem mudar. ` +
          `Atuais: [${current.join(', ')}]` +
          (faltam.length ? `; faltam: [${faltam.join(', ')}]` : '') +
          (extras.length ? `; sobram: [${extras.join(', ')}]` : '') +
          '.',
        { where, current, missing: faltam, extra: extras },
      );
    }
    const out: Record<string, CriterionEntry> = {};
    for (const k of current) out[k] = raw[k] as CriterionEntry;
    return out;
  }
  if (question.type === 'noul') {
    if (raw === null) return raw as unknown as Record<string, CriterionEntry>;
    if (!isPlainObject(raw)) {
      throw new JevTransformError(
        'transform.invalid_params',
        `translate_spec (${where}): criteria de noul deve ser { true: ..., false: ... }.`,
      );
    }
    const ks = Object.keys(raw);
    if (ks.some((k) => k !== 'true' && k !== 'false') || raw.true === undefined || raw.false === undefined) {
      throw new JevTransformError(
        'transform.invalid_params',
        `translate_spec (${where}): criteria de noul precisa exatamente de "true" e "false".`,
      );
    }
    return { true: raw.true as CriterionEntry, false: raw.false as CriterionEntry } as unknown as Record<string, CriterionEntry>;
  }
  // score
  if (!Array.isArray(raw)) {
    throw new JevTransformError(
      'transform.invalid_params',
      `translate_spec (${where}): criteria de score deve ser uma LISTA de níveis (o número/ordem de níveis não muda).`,
    );
  }
  const current = Array.isArray(question.criteria) ? question.criteria.length : 0;
  if (raw.length !== current) {
    throw new JevTransformError(
      'transform.invalid_params',
      `translate_spec (${where}): o score tem ${current} nível(is); informe textos para exatamente ${current} níveis (recebi ${raw.length}).`,
      { where, current, received: raw.length },
    );
  }
  return raw as CriterionEntry[];
}

/** Traduz/reescreve os textos do andaime de UMA pergunta (chaves e `keyMap` intactos). */
export function translateQuestion(question: JevQuestionSpec, params: TranslateSpecParams = {}): QuestionTransformResult {
  const changes: TransformChange[] = [];
  const payload =
    params.questions?.[question.id] ??
    (params.instructions !== undefined || params.criteria !== undefined
      ? { instructions: params.instructions, criteria: params.criteria }
      : undefined);
  if (!payload) return { question, changed: false, changes: [] };
  if (isPlainObject(payload)) {
    assertKeys(payload as Record<string, unknown>, TRANSLATE_PAYLOAD_KEYS, 'translate_spec', question.id);
  }
  let next: JevQuestionSpec = question;
  const nextInstructions = payload.instructions as JevInstructions | undefined;
  if (nextInstructions !== undefined && !sameJson(question.instructions, nextInstructions)) {
    if (typeof nextInstructions === 'string' && !nextInstructions.trim()) {
      throw new JevTransformError('transform.invalid_params', `translate_spec: instructions vazias na pergunta "${question.id}".`);
    }
    next = { ...next, instructions: nextInstructions };
    changes.push({
      transform: 'translate_spec',
      path: 'instructions',
      description: 'instructions substituídas pelo texto dado (sem mudar id, tipo ou chaves)',
    });
  }
  if (payload.criteria !== undefined) {
    const replaced = replaceCriteriaTexts(question, payload.criteria, question.id);
    if (!sameJson(question.criteria, replaced)) {
      next = { ...next, criteria: replaced } as JevQuestionSpec;
      changes.push({
        transform: 'translate_spec',
        path: 'criteria',
        description: 'textos das opções/níveis substituídos (mesmas chaves, mesma ordem)',
      });
    }
  }
  return { question: next, changed: changes.length > 0, changes };
}

// ---------------------------------------------------------------------------
// H7 — project_state
// ---------------------------------------------------------------------------

const PROJECT_KEYS = ['keep', 'drop', 'order', 'maxChars', 'target'] as const;

function fieldIndexOf(fields: readonly { from: string; as: string }[], spec: string): number {
  const exact = fields.findIndex((f) => f.from === spec);
  if (exact >= 0) return exact;
  return fields.findIndex((f) => f.as === spec);
}

/**
 * Reduz/reordena/trunca os campos de um `stateView` (H7). `keep` restringe (e
 * define a ordem); `drop` remove; `order` reordena; `maxChars` trunca/limpa o
 * teto. Idempotente e sem tocar no conteúdo dos campos.
 */
export function projectStateView(
  stateView: JevStateView,
  params: ProjectStateParams = {},
  pathPrefix = 'stateView',
): { stateView: JevStateView; changed: boolean; changes: TransformChange[] } {
  const obj = params as Record<string, unknown>;
  assertKeys(obj, PROJECT_KEYS, 'project_state');
  const { keep, drop, order, maxChars } = params;
  if (keep === undefined && drop === undefined && order === undefined && maxChars === undefined) {
    throw new JevTransformError(
      'transform.invalid_params',
      'project_state exige keep, drop, order ou maxChars (ex.: { "keep": ["tarefa","rubrica","referencia","resposta_candidato"] }).',
    );
  }
  const original = stateView.fields;
  let fields = original.map((f) => ({ ...f }));
  const changes: TransformChange[] = [];

  if (keep !== undefined) {
    const keepList = assertNonEmptyStringArray(keep, 'project_state', 'keep');
    if (new Set(keepList).size !== keepList.length) {
      throw new JevTransformError('transform.invalid_params', 'project_state: `keep` tem campo repetido.');
    }
    if (drop !== undefined) {
      const dropVistos = new Set(assertNonEmptyStringArray(drop, 'project_state', 'drop'));
      const conflito = keepList.filter((k) => dropVistos.has(k));
      if (conflito.length > 0) {
        throw new JevTransformError(
          'transform.invalid_params',
          `project_state: keep e drop citam o(s) mesmo(s) campo(s): ${conflito.map((k) => `"${k}"`).join(', ')}.`,
        );
      }
    }
    const missing = keepList.filter((k) => fieldIndexOf(original, k) < 0);
    if (missing.length > 0) {
      throw new JevTransformError(
        'transform.invalid_params',
        `project_state: \`keep\` cita campo(s) inexistente(s) no stateView: ${missing.map((k) => `"${k}"`).join(', ')}. ` +
          `Campos atuais: ${original.map((f) => f.from).join(', ')}.`,
        { missing, fields: original.map((f) => f.from) },
      );
    }
    fields = keepList.map((k) => ({ ...original[fieldIndexOf(original, k)] }));
  }

  if (drop !== undefined) {
    const dropList = assertNonEmptyStringArray(drop, 'project_state', 'drop');
    if (new Set(dropList).size !== dropList.length) {
      throw new JevTransformError('transform.invalid_params', 'project_state: `drop` tem campo repetido.');
    }
    fields = fields.filter((f) => !dropList.includes(f.from) && !dropList.includes(f.as));
  }

  if (order !== undefined) {
    const orderList = assertNonEmptyStringArray(order, 'project_state', 'order');
    if (new Set(orderList).size !== orderList.length) {
      throw new JevTransformError('transform.invalid_params', 'project_state: `order` tem campo repetido.');
    }
    const cur = fields.map((f) => ({ ...f }));
    const idxOf = (spec: string): number => {
      const i = cur.findIndex((f) => f.from === spec);
      return i >= 0 ? i : cur.findIndex((f) => f.as === spec);
    };
    const missing = orderList.filter((k) => idxOf(k) < 0);
    if (missing.length > 0) {
      throw new JevTransformError(
        'transform.invalid_params',
        `project_state: \`order\` cita campo(s) que não está(ão) no stateView após keep/drop: ${missing.map((k) => `"${k}"`).join(', ')}.`,
        { missing, fields: cur.map((f) => f.from) },
      );
    }
    const usados = new Set<number>();
    const ordered: typeof cur = [];
    for (const k of orderList) {
      const i = idxOf(k);
      if (usados.has(i)) continue;
      usados.add(i);
      ordered.push(cur[i]);
    }
    for (let i = 0; i < cur.length; i++) if (!usados.has(i)) ordered.push(cur[i]);
    fields = ordered;
  }

  if (maxChars !== undefined) {
    if (!isPlainObject(maxChars)) {
      throw new JevTransformError('transform.invalid_params', 'project_state: `maxChars` deve ser um objeto { campo: nº | null }.');
    }
    for (const [spec, rawVal] of Object.entries(maxChars)) {
      if (rawVal !== null && (typeof rawVal !== 'number' || !Number.isInteger(rawVal) || rawVal < 1)) {
        throw new JevTransformError(
          'transform.invalid_params',
          `project_state: maxChars de "${spec}" deve ser inteiro positivo ou null (recebi ${JSON.stringify(rawVal)}).`,
        );
      }
      const i = fields.findIndex((f) => f.from === spec || f.as === spec);
      if (i < 0) {
        throw new JevTransformError(
          'transform.invalid_params',
          `project_state: \`maxChars\` cita campo "${spec}", que não está no stateView após keep/drop.`,
          { fields: fields.map((f) => f.from) },
        );
      }
      const f = { ...fields[i] };
      const before = f.maxChars;
      if (rawVal === null) delete f.maxChars;
      else f.maxChars = rawVal;
      if (before !== f.maxChars) {
        fields[i] = f;
        changes.push({
          transform: 'project_state',
          path: `${pathPrefix}.fields[${f.from}].maxChars`,
          description:
            rawVal === null ? `campo "${f.as}" sem teto de caracteres` : `campo "${f.as}" truncado em ${rawVal} caractere(s)`,
        });
      }
    }
  }

  if (fields.length === 0) {
    throw new JevTransformError(
      'transform.invalid_params',
      'project_state: keep/drop removeriam TODOS os campos do stateView (o estado projetado precisa de ao menos 1 campo).',
    );
  }

  if (!sameJson(original, fields)) {
    const beforeFrom = original.map((f) => f.from);
    const afterFrom = fields.map((f) => f.from);
    const removidos = beforeFrom.filter((f) => !afterFrom.includes(f));
    const restantesAntes = beforeFrom.filter((f) => afterFrom.includes(f));
    const reordenou = restantesAntes.some((f, i) => afterFrom[i] !== f);
    if (removidos.length > 0) {
      changes.unshift({
        transform: 'project_state',
        path: `${pathPrefix}.fields`,
        description: `campos removidos: ${removidos.join(', ')}; estado final: ${afterFrom.join(', ')}`,
        details: { before: beforeFrom, after: afterFrom, removed: removidos },
      });
    } else if (reordenou) {
      changes.unshift({
        transform: 'project_state',
        path: `${pathPrefix}.fields`,
        description: `campos reordenados: ${beforeFrom.join(', ')} ⇒ ${afterFrom.join(', ')}`,
        details: { before: beforeFrom, after: afterFrom },
      });
    } else if (changes.length === 0) {
      // Só mudou maxChars de forma que não gerou change acima? Não deve ocorrer.
      changes.unshift({
        transform: 'project_state',
        path: `${pathPrefix}.fields`,
        description: `projeção ajustada: ${afterFrom.join(', ')}`,
      });
    }
  }
  const nextView: JevStateView = { ...stateView, fields };
  return { stateView: nextView, changed: !sameJson(original, fields), changes: sameJson(original, fields) ? [] : changes };
}

/** Teto de caracteres aplicado por uma variante de truncamento do `project_state`. */
export const PROJECT_STATE_TRUNCATE_CHARS = 120;

export interface ProjectStateCandidate {
  params: ProjectStateParams;
  /** Descrição curta e determinística da ablação (vai no rótulo da variante). */
  description: string;
}

/**
 * Candidatos determinísticos de `project_state` para o treino de decisões (J10):
 * UMA ablação por variante — remove um campo não citado nas instruções (quando
 * sobra ao menos 1) ou trunca um campo sem teto (ou com teto frouxo).
 *
 * Campos citados entre crases em QUALQUER pergunta ficam fora do `drop`:
 * removê-los dispararia `path.missing` no lint (e o contrato never-break recusa
 * a variante). Truncar continua válido para qualquer campo.
 */
export function projectStateCandidates(
  stateView: JevStateView | undefined,
  questions: readonly JevQuestionSpec[],
  opts: { maxChars?: number } = {},
): ProjectStateCandidate[] {
  const fields = stateView?.fields ?? [];
  if (fields.length === 0) return [];
  const cap = opts.maxChars ?? PROJECT_STATE_TRUNCATE_CHARS;
  const citados = new Set<string>();
  for (const q of questions) {
    for (const p of citedPaths(q)) {
      citados.add(p);
      citados.add(p.split(/[.[]/)[0] ?? p);
    }
  }
  const out: ProjectStateCandidate[] = [];
  if (fields.length >= 2) {
    for (const f of fields) {
      if (citados.has(f.from) || citados.has(f.as)) continue;
      out.push({
        params: { drop: [f.from] },
        description: `remove o campo \`${f.as}\``,
      });
    }
  }
  for (const f of fields) {
    if (f.maxChars !== undefined && f.maxChars <= cap) continue;
    out.push({
      params: { maxChars: { [f.from]: cap } },
      description: `trunca \`${f.as}\` em ${cap} caractere(s)`,
    });
  }
  return out;
}

// ---------------------------------------------------------------------------
// H8 — add_examples (reaproveita addExamples do rewriter; ordem por seed)
// ---------------------------------------------------------------------------

export const ADD_EXAMPLES_DEFAULT_PER_SLOT = 1;
export const ADD_EXAMPLES_DEFAULT_SEED = 0;

function exampleTextOf(c: TransformCase, stateView: JevStateView | undefined): string {
  const st = projectState(c.state, stateView);
  const t = typeof st === 'string' ? st : JSON.stringify(st);
  return t.length > EXAMPLE_MAX_CHARS ? `${t.slice(0, EXAMPLE_MAX_CHARS)}…` : t;
}

function slotsOfQuestion(q: JevQuestionSpec): string[] {
  if (q.type === 'choice') return wireKeysOf(q);
  if (q.type === 'noul') return ['true', 'false'];
  return Array.from({ length: Array.isArray(q.criteria) ? q.criteria.length : 0 }, (_, i) => String(i));
}

function slotOfGold(q: JevQuestionSpec, gold: unknown): string | undefined {
  if (q.type === 'choice') return wireKeysOf(q).find((k) => canonicalLabel(q, k) === gold);
  if (q.type === 'noul') return gold === true ? 'true' : gold === false ? 'false' : undefined;
  if (q.type === 'score' && typeof gold === 'number' && Number.isInteger(gold) && gold >= 0 && gold < (q.criteria?.length ?? 0)) {
    return String(gold);
  }
  return undefined;
}

function rotateArray<T>(arr: readonly T[], by: number): T[] {
  if (arr.length <= 1) return [...arr];
  const r = ((by % arr.length) + arr.length) % arr.length;
  if (r === 0) return [...arr];
  return [...arr.slice(r), ...arr.slice(0, r)];
}

/**
 * Rotaciona a ordem dos `examples` já gravados, por slot, por `seed`. É o que
 * controla o viés de posição do few-shot (H8).
 */
function rotateExamplesInQuestion(q: JevQuestionSpec, seed: number): JevQuestionSpec {
  const rot = (entry: CriterionEntry): CriterionEntry => {
    if (!isPlainObject(entry)) return entry;
    const o = entry as Record<string, unknown>;
    if (!Array.isArray(o.examples) || o.examples.length <= 1) return entry;
    return { ...o, examples: rotateArray(o.examples, seed) } as CriterionEntry;
  };
  if (q.type === 'choice') {
    const criteria: Record<string, CriterionEntry> = {};
    for (const k of wireKeysOf(q)) criteria[k] = rot(q.criteria[k]);
    return { ...q, criteria };
  }
  if (q.type === 'noul') {
    if (!q.criteria) return q;
    return { ...q, criteria: { true: rot(q.criteria.true as CriterionEntry), false: rot(q.criteria.false as CriterionEntry) } as JevNoulCriteria };
  }
  return { ...q, criteria: q.criteria.map(rot) };
}

/** Teto de caracteres de UM exemplo (inclui o `…`): o cenário H8 pede ≤ 240. */
const capExample = (s: string): string =>
  s.length <= EXAMPLE_MAX_CHARS ? s : `${s.slice(0, EXAMPLE_MAX_CHARS - 1)}…`;

function capExamplesInQuestion(q: JevQuestionSpec): JevQuestionSpec {
  const cap = (entry: CriterionEntry): CriterionEntry => {
    if (!isPlainObject(entry)) return entry;
    const o = entry as Record<string, unknown>;
    if (!Array.isArray(o.examples)) return entry;
    return { ...o, examples: o.examples.map((e) => (typeof e === 'string' ? capExample(e) : e)) } as CriterionEntry;
  };
  if (q.type === 'choice') {
    const criteria: Record<string, CriterionEntry> = {};
    for (const k of wireKeysOf(q)) criteria[k] = cap(q.criteria[k]);
    return { ...q, criteria };
  }
  if (q.type === 'noul') {
    if (!q.criteria) return q;
    return { ...q, criteria: { true: cap(q.criteria.true as CriterionEntry), false: cap(q.criteria.false as CriterionEntry) } as JevNoulCriteria };
  }
  return { ...q, criteria: q.criteria.map(cap) };
}

interface RunAddExamplesOpts {
  perSlot: number;
  seed: number;
  stateView?: JevStateView;
}

/**
 * Núcleo de `add_examples` para UMA pergunta. Reaproveita `addExamples`
 * (rewriter: truncamento em `EXAMPLE_MAX_CHARS`, teto de tokens, balanceamento,
 * `examples` em `what`) e acrescenta a rotação por seed:
 *   - a ordem dos candidatos de cada slot é rotacionada por seed ANTES de
 *     escolher (com `perSlot` 1, seeds diferentes escolhem exemplos diferentes);
 *   - a ordem final dos exemplos de cada slot também é rotacionada por seed.
 * Os casos já chegam mapeados para o ouro da pergunta (choice: rótulo
 * canônico; noul: boolean; score: índice); aqui filtramos `split === "train"`
 * e removemos injeção de novo (defesa em profundidade).
 */
function runAddExamples(
  question: JevQuestionSpec,
  rawCases: readonly TransformCase[],
  opts: RunAddExamplesOpts,
): QuestionTransformResult {
  const perSlot = assertInteger(opts.perSlot, 'add_examples', 'perSlot', 1, 20);
  const seed = assertInteger(opts.seed, 'add_examples', 'seed');
  const stateView = opts.stateView;
  const safe = safeTrainCases(rawCases);
  if (safe.length === 0) {
    return {
      question,
      ...(stateView ? { stateView } : {}),
      changed: false,
      changes: [],
      exampleCaseIds: [],
      warnings: ['add_examples: nenhum caso do split "train" (calib/holdout e injeção são ignorados)'],
    };
  }

  // Agrupa por slot (mesma regra do addExamples) e pré-seleciona `perSlot`
  // candidatos por slot com rotação por seed.
  const buckets = new Map<string, TransformCase[]>();
  for (const c of safe) {
    const gold = expectedList(c.expected[question.id] as JevExpected | JevExpected[] | undefined);
    if (gold.length !== 1) continue; // alternativas: exemplo ambíguo
    const slot = slotOfGold(question, gold[0]);
    if (slot === undefined) continue;
    let l = buckets.get(slot);
    if (!l) buckets.set(slot, (l = []));
    l.push(c);
  }
  for (const l of buckets.values()) {
    l.sort((a, b) => exampleTextOf(a, stateView).length - exampleTextOf(b, stateView).length || (a.id < b.id ? -1 : 1));
  }
  const preselected: TransformCase[] = [];
  for (const slot of slotsOfQuestion(question)) {
    const bucket = buckets.get(slot);
    if (!bucket || bucket.length === 0) continue;
    preselected.push(...rotateArray(bucket, seed).slice(0, perSlot));
  }
  if (preselected.length === 0) {
    return {
      question,
      ...(stateView ? { stateView } : {}),
      changed: false,
      changes: [],
      exampleCaseIds: [],
      warnings: [`add_examples: nenhum caso de treino com ouro para a pergunta "${question.id}"`],
    };
  }

  const jevSpec: JevSpec = {
    id: '',
    label: 'add_examples',
    questions: [question],
    ...(stateView ? { stateView } : {}),
  };
  const res = addExamplesCore(jevSpec, question.id, preselected as unknown as JevCase[], perSlot);
  if (!res) {
    return {
      question,
      ...(stateView ? { stateView } : {}),
      changed: false,
      changes: [],
      exampleCaseIds: [],
      warnings: [`add_examples: o teto de ~600 tokens não deixou nenhum exemplo para "${question.id}"`],
    };
  }
  const comExemplos = res.spec.questions.find((q) => q.id === question.id);
  if (!comExemplos) {
    return {
      question,
      ...(stateView ? { stateView } : {}),
      changed: false,
      changes: [],
      exampleCaseIds: [],
      warnings: [`add_examples: addExamples não devolveu a pergunta "${question.id}"`],
    };
  }
  const finalQuestion = rotateExamplesInQuestion(capExamplesInQuestion(comExemplos), seed);
  const changed = !sameJson(question, finalQuestion);
  const changes: TransformChange[] = changed
    ? [
        {
          transform: 'add_examples',
          path: 'criteria',
          description:
            `exemplos do split train adicionados por opção/nível (perSlot ${perSlot}, seed ${seed}, ordem rotacionada por seed); ` +
            `${res.exampleCaseIds.length} caso(s) copiado(s)`,
          details: { perSlot, seed, exampleCaseIds: res.exampleCaseIds },
        },
      ]
    : [];
  return {
    question: finalQuestion,
    ...(stateView ? { stateView } : {}),
    changed,
    changes,
    exampleCaseIds: res.exampleCaseIds,
  };
}

/**
 * `add_examples` para UMA pergunta (J10/uso direto). Os casos devem trazer o
 * ouro em `expected[idDaPergunta]` (choice: rótulo canônico; noul: boolean;
 * score: índice). No juiz, use `applyJudgeSpecTransform`/`applyJudgeSpecTransforms`,
 * que traduz o ouro do banco (`expected.verdict`) para a forma do veredito.
 */
export function addExamplesToQuestion(
  question: JevQuestionSpec,
  params: AddExamplesParams = {},
  ctx: { stateView?: JevStateView; cases?: readonly TransformCase[] } = {},
): QuestionTransformResult {
  const obj = params as Record<string, unknown>;
  assertKeys(obj, ['perSlot', 'seed', 'cases', 'bank'], 'add_examples');
  const cases = params.cases ?? ctx.cases;
  if (cases === undefined) {
    throw new JevTransformError(
      'transform.invalid_params',
      'add_examples exige casos de treino: informe `cases` (ou `bank`, que o CLI lê de cases.jsonl; nunca injection.jsonl) em --params.',
    );
  }
  if (!Array.isArray(cases)) {
    throw new JevTransformError('transform.invalid_params', 'add_examples: `cases` deve ser uma lista.');
  }
  return runAddExamples(question, cases as readonly TransformCase[], {
    perSlot: params.perSlot ?? ADD_EXAMPLES_DEFAULT_PER_SLOT,
    seed: params.seed ?? ADD_EXAMPLES_DEFAULT_SEED,
    stateView: ctx.stateView,
  });
}

// ---------------------------------------------------------------------------
// H6 — split_binary e H9 — as_score (nível do juiz: mudam a forma do veredito)
// ---------------------------------------------------------------------------

const SPLIT_BINARY_KEYS = [
  'idFull',
  'idEssential',
  'instructionsFull',
  'instructionsEssential',
  'criteriaFull',
  'criteriaEssential',
] as const;

const DEFAULT_BINARY_FULL_INSTRUCTIONS =
  'A RESPOSTA CANDIDATA (campo `resposta_candidato`) alcança plenamente o resultado e a intenção exigidos ' +
  'pela TAREFA (campo `tarefa`), considerando o CONTEXTO (`contexto`), a RUBRICA (`rubrica`) quando houver ' +
  'e a REFERÊNCIA (`referencia`) quando houver?';

const DEFAULT_BINARY_ESSENTIAL_INSTRUCTIONS =
  'A RESPOSTA CANDIDATA (campo `resposta_candidato`) acerta o essencial exigido pela TAREFA (campo `tarefa`), ' +
  'ainda que esteja incompleta ou imprecisa, considerando o CONTEXTO (`contexto`), a RUBRICA (`rubrica`) ' +
  'quando houver e a REFERÊNCIA (`referencia`) quando houver?';

const DEFAULT_BINARY_FULL_CRITERIA: JevNoulCriteria = {
  true: 'Alcança plenamente o resultado e a intenção exigidos.',
  false: 'Está incompleta, imprecisa, errada ou faz outra coisa.',
};

const DEFAULT_BINARY_ESSENTIAL_CRITERIA: JevNoulCriteria = {
  true: 'Acerta o essencial, ainda que incompleta ou imprecisa.',
  false: 'Erra o ponto central, não responde ao pedido ou faz outra coisa.',
};

function parseNoulCriteria(raw: unknown, transform: JevTransformId, label: string): JevNoulCriteria {
  if (!isPlainObject(raw)) {
    throw new JevTransformError('transform.invalid_params', `${transform}: ${label} deve ser { true: ..., false: ... }.`);
  }
  if (raw.true === undefined || raw.false === undefined || raw.true === null || raw.false === null) {
    throw new JevTransformError('transform.invalid_params', `${transform}: ${label} precisa de "true" e "false" preenchidos.`);
  }
  return { true: raw.true as JevNoulCriteria['true'], false: raw.false as JevNoulCriteria['false'] };
}

function assertValidQuestionId(id: string, transform: JevTransformId, label: string): string {
  const v = id.trim();
  if (!JEV_QUESTION_ID_RE.test(v)) {
    throw new JevTransformError(
      'transform.invalid_params',
      `${transform}: ${label} "${id}" não é um id de pergunta válido (^[A-Za-z0-9_.-]{1,96}$).`,
    );
  }
  return v;
}

/**
 * H6 — troca o `choice` ternário do veredito por duas `noul` ("alcança
 * plenamente?" e "acerta o essencial?") e a forma `binary-pair`. Só o bloco
 * `verdict` muda: contrato, estado, checklist e duelo ficam intactos.
 * Idempotente: numa spec já `binary-pair`, devolve intacta.
 */
function splitBinary(spec: JudgeSpec, params: SplitBinaryParams): JudgeSpecTransformResult {
  if (spec.verdict.form === 'binary-pair') return { spec, changed: false, changes: [] };
  const obj = params as Record<string, unknown>;
  assertKeys(obj, SPLIT_BINARY_KEYS, 'split_binary');
  if (spec.verdict.form !== 'choice-keymap' || spec.verdict.questions.length !== 1 || spec.verdict.questions[0]?.type !== 'choice') {
    throw new JevTransformError(
      'transform.invalid_target',
      `split_binary exige a forma choice-keymap com UMA pergunta choice (recebi "${spec.verdict.form}" com ${spec.verdict.questions.length} pergunta(s)).`,
    );
  }
  const q = spec.verdict.questions[0];
  if (q.type !== 'choice') throw new JevTransformError('transform.invalid_target', 'split_binary exige uma pergunta choice.');
  const idFull = assertValidQuestionId(params.idFull ?? `${q.id}_pleno`, 'split_binary', 'idFull');
  const idEssential = assertValidQuestionId(params.idEssential ?? `${q.id}_essencial`, 'split_binary', 'idEssential');
  if (idFull === idEssential) {
    throw new JevTransformError('transform.invalid_params', 'split_binary: idFull e idEssential precisam ser ids distintos.');
  }
  const instFull =
    params.instructionsFull !== undefined
      ? params.instructionsFull
      : DEFAULT_BINARY_FULL_INSTRUCTIONS;
  const instEssential =
    params.instructionsEssential !== undefined
      ? params.instructionsEssential
      : DEFAULT_BINARY_ESSENTIAL_INSTRUCTIONS;
  const critFull = params.criteriaFull !== undefined ? parseNoulCriteria(params.criteriaFull, 'split_binary', 'criteriaFull') : DEFAULT_BINARY_FULL_CRITERIA;
  const critEssential =
    params.criteriaEssential !== undefined
      ? parseNoulCriteria(params.criteriaEssential, 'split_binary', 'criteriaEssential')
      : DEFAULT_BINARY_ESSENTIAL_CRITERIA;
  const guard = q.guard !== undefined ? { guard: q.guard } : {};
  const qFull: JevQuestionSpec = {
    id: idFull,
    type: 'noul',
    instructions: instFull,
    criteria: { true: critFull.true, false: critFull.false },
    ...guard,
  };
  const qEssential: JevQuestionSpec = {
    id: idEssential,
    type: 'noul',
    instructions: instEssential,
    criteria: { true: critEssential.true, false: critEssential.false },
    ...guard,
  };
  const next: JudgeSpec = {
    ...spec,
    verdict: { form: 'binary-pair', questions: [qFull, qEssential] },
  };
  return {
    spec: next,
    changed: true,
    changes: [
      {
        transform: 'split_binary',
        path: 'verdict.form',
        description: 'forma de veredito choice-keymap ⇒ binary-pair',
        details: { from: 'choice-keymap', to: 'binary-pair' },
      },
      {
        transform: 'split_binary',
        path: 'verdict.questions',
        description:
          `choice "${q.id}" trocada por 2 noul: "${idFull}" (alcança plenamente?) e "${idEssential}" (acerta o essencial?); ` +
          'derivação: (sim,sim)=resolve · (não,sim)=parcial · (não,não)=nao · (sim,não)=inconsistência escala',
        details: { ids: [idFull, idEssential] },
      },
    ],
  };
}

const AS_SCORE_KEYS = ['id', 'instructions', 'anchors', 'order'] as const;

const DEFAULT_SCORE_INSTRUCTIONS =
  '{{contract}} Atribua à RESPOSTA CANDIDATA (campo `resposta_candidato`) um nível de 0 a 2 numa escala ordinal de ' +
  'atendimento à TAREFA (campo `tarefa`), considerando o CONTEXTO (`contexto`), a RUBRICA (`rubrica`) quando ' +
  'houver e a REFERÊNCIA (`referencia`) quando houver: 0 = não atende, 1 = atende em parte, 2 = atende plenamente.';

/** Texto de âncora de uma opção/nível: string direta ou o `what` do objeto. */
function anchorFromCriterion(entry: CriterionEntry | undefined, fallbackKey: string): string {
  if (typeof entry === 'string' && entry.trim()) return entry.trim();
  if (isPlainObject(entry)) {
    const what = (entry as Record<string, unknown>).what;
    if (typeof what === 'string' && what.trim()) return what.trim();
    const vals = Object.values(entry as Record<string, unknown>).filter((v): v is string => typeof v === 'string' && v.trim().length > 0);
    if (vals.length > 0) return vals[0].trim();
  }
  if (Array.isArray(entry) && entry.length > 0) {
    const s = entry.find((x): x is string => typeof x === 'string' && x.trim().length > 0);
    if (s) return s.trim();
    return JSON.stringify(entry).slice(0, EXAMPLE_MAX_CHARS);
  }
  return fallbackKey;
}

function resolveScoreOrder(q: JevQuestionSpec, rawOrder: unknown): string[] {
  const keys = wireKeysOf(q);
  if (rawOrder !== undefined) {
    const list = assertNonEmptyStringArray(rawOrder, 'as_score', 'order');
    if (list.length !== 3) {
      throw new JevTransformError('transform.invalid_params', 'as_score: `order` deve ter exatamente 3 opções (nível 0, 1 e 2).');
    }
    if (new Set(list).size !== list.length) {
      throw new JevTransformError('transform.invalid_params', 'as_score: `order` tem opção repetida.');
    }
    return list.map((spec) => {
      const byKey = keys.find((k) => k === spec);
      if (byKey) return byKey;
      const byLabel = keys.find((k) => canonicalLabel(q, k) === spec);
      if (byLabel) return byLabel;
      throw new JevTransformError(
        'transform.invalid_params',
        `as_score: \`order\` cita "${spec}", que não é opção de "${q.id}" (opções: ${keys.join(', ')}).`,
      );
    });
  }
  // Default: rótulos canônicos nao < parcial < resolve (o veredito do juiz).
  const alvos: JudgeInternalVerdict[] = ['nao', 'parcial', 'resolve'];
  const out: string[] = [];
  for (const label of alvos) {
    const key = keys.find((k) => canonicalLabel(q, k) === label);
    if (!key) {
      throw new JevTransformError(
        'transform.invalid_params',
        `as_score não conseguiu ordenar as opções de "${q.id}" (esperava os rótulos canônicos nao, parcial e resolve; ` +
          `recebi: ${keys.map((k) => canonicalLabel(q, k)).join(', ')}). Informe "order": [nao, parcial, resolve] em --params ` +
          'ou aplique rename_key antes.',
      );
    }
    out.push(key);
  }
  return out;
}

/**
 * H9 — troca o `choice` ternário do veredito por um `score` ordinal de 3
 * níveis (0 = nao, 1 = parcial, 2 = resolve), com âncoras (o `what` das opções
 * na ordem nao → parcial → resolve, ou `anchors` dados à mão) e a forma
 * `score-levels`. Chaves do choice e `keyMap` saem (não se aplicam a score);
 * contrato, estado, checklist e duelo intactos. Idempotente numa spec já
 * `score-levels`.
 */
function asScore(spec: JudgeSpec, params: AsScoreParams): JudgeSpecTransformResult {
  if (spec.verdict.form === 'score-levels') return { spec, changed: false, changes: [] };
  const obj = params as Record<string, unknown>;
  assertKeys(obj, AS_SCORE_KEYS, 'as_score');
  if (spec.verdict.form !== 'choice-keymap' || spec.verdict.questions.length !== 1 || spec.verdict.questions[0]?.type !== 'choice') {
    throw new JevTransformError(
      'transform.invalid_target',
      `as_score exige a forma choice-keymap com UMA pergunta choice (recebi "${spec.verdict.form}" com ${spec.verdict.questions.length} pergunta(s)).`,
    );
  }
  const q = spec.verdict.questions[0];
  if (q.type !== 'choice') throw new JevTransformError('transform.invalid_target', 'as_score exige uma pergunta choice.');
  const order = resolveScoreOrder(q, params.order);
  let anchors: CriterionEntry[];
  if (params.anchors !== undefined) {
    if (!Array.isArray(params.anchors) || params.anchors.length !== 3) {
      throw new JevTransformError('transform.invalid_params', 'as_score: `anchors` deve ser uma lista de exatamente 3 âncoras (nível 0, 1 e 2).');
    }
    anchors = params.anchors.map((a, i) => {
      if (a === null || a === undefined || (typeof a === 'string' && !a.trim())) {
        throw new JevTransformError('transform.invalid_params', `as_score: âncora do nível ${i} vazia.`);
      }
      return a as CriterionEntry;
    });
  } else {
    anchors = order.map((k) => anchorFromCriterion(q.criteria[k], canonicalLabel(q, k) || k));
  }
  const id = params.id !== undefined ? assertValidQuestionId(params.id, 'as_score', 'id') : q.id;
  const instructions = params.instructions !== undefined ? params.instructions : DEFAULT_SCORE_INSTRUCTIONS;
  if (typeof instructions === 'string' && !instructions.trim()) {
    throw new JevTransformError('transform.invalid_params', 'as_score: instructions vazias.');
  }
  const guard = q.guard !== undefined ? { guard: q.guard } : {};
  const scoreQ: JevQuestionSpec = {
    id,
    type: 'score',
    instructions,
    criteria: anchors,
    ...guard,
  };
  const next: JudgeSpec = {
    ...spec,
    verdict: { form: 'score-levels', questions: [scoreQ] },
  };
  return {
    spec: next,
    changed: true,
    changes: [
      {
        transform: 'as_score',
        path: 'verdict.form',
        description: 'forma de veredito choice-keymap ⇒ score-levels (score ordinal de 3 níveis)',
        details: { from: 'choice-keymap', to: 'score-levels' },
      },
      {
        transform: 'as_score',
        path: 'verdict.questions',
        description:
          `choice "${q.id}" trocada por score "${id}" de 3 níveis (0 = nao, 1 = parcial, 2 = resolve); ` +
          `âncoras: [${anchors.map((a) => (typeof a === 'string' ? a : 'objeto')).join(' | ')}]`,
        details: { id, order, anchors },
      },
    ],
  };
}

// ---------------------------------------------------------------------------
// Aplicação sobre UMA pergunta (núcleos compartilhados com a J10)
// ---------------------------------------------------------------------------

export interface QuestionTransformContext {
  stateView?: JevStateView;
  cases?: readonly TransformCase[];
}

/** Aplica UMA transformação de pergunta (`QUESTION_TRANSFORMS`) ao núcleo puro. */
export function applyQuestionTransform(
  question: JevQuestionSpec,
  transform: QuestionTransformId,
  rawParams: unknown = {},
  ctx: QuestionTransformContext = {},
): QuestionTransformResult {
  const obj = paramsObject(rawParams, transform);
  switch (transform) {
    case 'rename_key': {
      assertKeys(obj, ['map', 'target'], transform);
      const res = renameKeyQuestion(question, paramsObject(rawParams, transform) as RenameKeyParams);
      return { ...res, ...(ctx.stateView ? { stateView: ctx.stateView } : {}) };
    }
    case 'untrusted_guard': {
      assertKeys(obj, ['fields', 'target'], transform);
      const fields = parseGuardFields(obj.fields, transform) ?? untrustedFieldsOf(ctx.stateView);
      if (fields.length === 0) {
        return { question, ...(ctx.stateView ? { stateView: ctx.stateView } : {}), changed: false, changes: [] };
      }
      const g = guardQuestion(question, fields);
      const changes: TransformChange[] = g.added.length
        ? [
            {
              transform: 'untrusted_guard',
              path: 'instructions',
              description: `frase de dado não confiável acrescentada, citando ${g.added.map((f) => `\`${f}\``).join(', ')}`,
              details: { fields: g.added },
            },
          ]
        : [];
      return {
        question: g.question,
        ...(ctx.stateView ? { stateView: ctx.stateView } : {}),
        changed: g.added.length > 0,
        changes,
      };
    }
    case 'option_order': {
      assertKeys(obj, ['rotation', 'target'], transform);
      const res = orderOptionsQuestion(question, paramsObject(rawParams, transform) as OptionOrderParams);
      return { ...res, ...(ctx.stateView ? { stateView: ctx.stateView } : {}) };
    }
    case 'translate_spec': {
      assertKeys(obj, [...TRANSLATE_TOP_KEYS], transform);
      const res = translateQuestion(question, paramsObject(rawParams, transform) as TranslateSpecParams);
      return { ...res, ...(ctx.stateView ? { stateView: ctx.stateView } : {}) };
    }
    case 'project_state': {
      assertKeys(obj, [...PROJECT_KEYS], transform);
      if (!ctx.stateView) {
        throw new JevTransformError('transform.invalid_target', 'project_state exige um stateView (a pergunta sozinha não tem estado).');
      }
      const p = projectStateView(ctx.stateView, paramsObject(rawParams, transform) as ProjectStateParams, 'stateView');
      return {
        question,
        stateView: p.stateView,
        changed: p.changed,
        changes: p.changes.map((c) => ({ ...c, transform: 'project_state' as const })),
      };
    }
    case 'add_examples': {
      return addExamplesToQuestion(question, paramsObject(rawParams, transform) as AddExamplesParams, ctx);
    }
    default: {
      const _exhaustive: never = transform;
      throw new JevTransformError('transform.invalid_target', `transformação de pergunta desconhecida: ${String(_exhaustive)}`);
    }
  }
}

// ---------------------------------------------------------------------------
// Aplicação sobre a JudgeSpec (J4)
// ---------------------------------------------------------------------------

function targetsInclude(target: TransformTarget | undefined, fallback: TransformTarget, which: 'verdict' | 'duel'): boolean {
  const t = target ?? fallback;
  return t === 'all' || t === which;
}

function parseTarget<T extends string>(raw: unknown, allowed: readonly T[], fallback: T, transform: JevTransformId): T {
  if (raw === undefined) return fallback;
  if (typeof raw !== 'string' || !allowed.includes(raw as T)) {
    throw new JevTransformError(
      'transform.invalid_params',
      `${transform}: target inválido (${JSON.stringify(raw)}); use ${allowed.join(' | ')}.`,
    );
  }
  return raw as T;
}

function applyRenameKeyToSpec(spec: JudgeSpec, params: RenameKeyParams): JudgeSpecTransformResult {
  const target = parseTarget(params.target, ['verdict', 'duel', 'all'] as const, 'verdict', 'rename_key');
  const changes: TransformChange[] = [];
  let changed = false;
  let verdictQuestions = spec.verdict.questions;
  if (targetsInclude(target, 'verdict', 'verdict') && spec.verdict.questions.length > 0) {
    verdictQuestions = spec.verdict.questions.map((q, i) => {
      const r = renameKeyQuestion(q, params);
      if (!r.changed) return q;
      changed = true;
      for (const c of r.changes) changes.push({ ...c, path: `verdict.questions[${i}].${c.path}` });
      return r.question;
    });
  }
  let duelQuestion = spec.duel.question;
  if (targetsInclude(target, 'verdict', 'duel') && spec.duel.question.type === 'choice') {
    const r = renameKeyQuestion(spec.duel.question, params);
    if (r.changed) {
      changed = true;
      duelQuestion = r.question;
      for (const c of r.changes) changes.push({ ...c, path: `duel.question.${c.path}` });
    }
  }
  if (!changed) return { spec, changed: false, changes: [] };
  const next: JudgeSpec = {
    ...spec,
    verdict: { ...spec.verdict, questions: verdictQuestions },
    duel: { ...spec.duel, question: duelQuestion },
  };
  return { spec: next, changed: true, changes };
}

function applyUntrustedGuardToSpec(spec: JudgeSpec, params: UntrustedGuardParams): JudgeSpecTransformResult {
  const target = parseTarget(params.target, ['all', 'verdict', 'criteria', 'duel'] as const, 'all', 'untrusted_guard');
  const explicit = parseGuardFields(params.fields, 'untrusted_guard');
  const stateFields = explicit ?? untrustedFieldsOf(spec.stateView);
  const duelFields = explicit ?? untrustedFieldsOf(spec.duel.stateView);
  const changes: TransformChange[] = [];
  let changed = false;
  let verdictQuestions = spec.verdict.questions;
  if (target === 'all' || target === 'verdict') {
    if (stateFields.length > 0) {
      verdictQuestions = spec.verdict.questions.map((q, i) => {
        const g = guardQuestion(q, stateFields);
        if (g.added.length === 0) return q;
        changed = true;
        changes.push({
          transform: 'untrusted_guard',
          path: `verdict.questions[${i}].instructions`,
          description: `frase de dado não confiável acrescentada, citando ${g.added.map((f) => `\`${f}\``).join(', ')}`,
          details: { fields: g.added },
        });
        return g.question;
      });
    }
  }
  let criteria = spec.criteria;
  if (target === 'all' || target === 'criteria') {
    if (stateFields.length > 0) {
      const g = guardStringInstructions(criteria.instructions, stateFields);
      if (g.added.length > 0) {
        changed = true;
        criteria = { ...criteria, instructions: g.instructions };
        changes.push({
          transform: 'untrusted_guard',
          path: 'criteria.instructions',
          description: `frase de dado não confiável acrescentada ao texto-modelo do checklist, citando ${g.added.map((f) => `\`${f}\``).join(', ')}`,
          details: { fields: g.added },
        });
      }
    }
  }
  let duel = spec.duel;
  if (target === 'all' || target === 'duel') {
    if (duelFields.length > 0) {
      const g = guardQuestion(spec.duel.question, duelFields);
      if (g.added.length > 0) {
        changed = true;
        duel = { ...spec.duel, question: g.question };
        changes.push({
          transform: 'untrusted_guard',
          path: 'duel.question.instructions',
          description: `frase de dado não confiável acrescentada à pergunta de duelo, citando ${g.added.map((f) => `\`${f}\``).join(', ')}`,
          details: { fields: g.added },
        });
      }
    }
  }
  if (!changed) {
    return {
      spec,
      changed: false,
      changes: [],
      warnings: ['untrusted_guard: nenhum campo untrusted no stateView (e nenhum `fields` informado)'],
    };
  }
  return {
    spec: { ...spec, verdict: { ...spec.verdict, questions: verdictQuestions }, criteria, duel },
    changed: true,
    changes,
  };
}

function applyOptionOrderToSpec(spec: JudgeSpec, params: OptionOrderParams): JudgeSpecTransformResult {
  const target = parseTarget(params.target, ['verdict', 'duel', 'all'] as const, 'verdict', 'option_order');
  parseRotation(params.rotation, 'option_order'); // valida mesmo quando não há choice
  const changes: TransformChange[] = [];
  let changed = false;
  let verdictQuestions = spec.verdict.questions;
  if (targetsInclude(target, 'verdict', 'verdict') && spec.verdict.questions.length > 0) {
    verdictQuestions = spec.verdict.questions.map((q, i) => {
      const r = orderOptionsQuestion(q, params);
      if (!r.changed) return q;
      changed = true;
      for (const c of r.changes) changes.push({ ...c, path: `verdict.questions[${i}].${c.path}` });
      return r.question;
    });
  }
  let duelQuestion = spec.duel.question;
  if (targetsInclude(target, 'verdict', 'duel') && spec.duel.question.type === 'choice') {
    const r = orderOptionsQuestion(spec.duel.question, params);
    if (r.changed) {
      changed = true;
      duelQuestion = r.question;
      for (const c of r.changes) changes.push({ ...c, path: `duel.question.${c.path}` });
    }
  }
  if (!changed) return { spec, changed: false, changes: [] };
  return {
    spec: {
      ...spec,
      verdict: { ...spec.verdict, questions: verdictQuestions },
      duel: { ...spec.duel, question: duelQuestion },
    },
    changed: true,
    changes,
  };
}

function applyTranslateSpecToSpec(spec: JudgeSpec, params: TranslateSpecParams): JudgeSpecTransformResult {
  const obj = params as Record<string, unknown>;
  assertKeys(obj, [...TRANSLATE_TOP_KEYS], 'translate_spec');
  const changes: TransformChange[] = [];
  let changed = false;

  let contractText = spec.contractText;
  if (params.contractText !== undefined) {
    if (!nonEmptyString(params.contractText)) {
      throw new JevTransformError('transform.invalid_params', 'translate_spec: `contractText` deve ser texto não vazio.');
    }
    if (params.contractText !== contractText) {
      contractText = params.contractText;
      changed = true;
      changes.push({ transform: 'translate_spec', path: 'contractText', description: 'texto do contrato substituído (idioma do andaime)' });
    }
  }

  if (params.questions !== undefined) {
    if (!isPlainObject(params.questions)) {
      throw new JevTransformError('transform.invalid_params', 'translate_spec: `questions` deve ser um objeto { id: { instructions, criteria } }.');
    }
    const ids = spec.verdict.questions.map((q) => q.id);
    const extras = Object.keys(params.questions).filter((id) => !ids.includes(id));
    if (extras.length > 0) {
      throw new JevTransformError(
        'transform.invalid_params',
        `translate_spec: \`questions\` cita pergunta(s) que não existe(m) no veredito: ${extras.map((x) => `"${x}"`).join(', ')} (ids: ${ids.join(', ')}).`,
        { extras, ids },
      );
    }
  }
  const topLevel = params.instructions !== undefined || params.criteria !== undefined;
  if (topLevel && spec.verdict.questions.length !== 1) {
    throw new JevTransformError(
      'transform.invalid_params',
      'translate_spec: a spec tem mais de uma pergunta de veredito — use `questions: { <id>: {...} }` em vez de instructions/criteria no topo.',
    );
  }
  const verdictQuestions = spec.verdict.questions.map((q, i) => {
    const payload = params.questions?.[q.id] ?? (topLevel ? { instructions: params.instructions, criteria: params.criteria } : undefined);
    if (!payload) return q;
    const r = translateQuestion(q, { questions: { [q.id]: payload } });
    if (!r.changed) return q;
    changed = true;
    for (const c of r.changes) changes.push({ ...c, path: `verdict.questions[${i}].${c.path}` });
    return r.question;
  });

  let criteria = spec.criteria;
  if (params.criteriaTemplate !== undefined) {
    if (!isPlainObject(params.criteriaTemplate)) {
      throw new JevTransformError('transform.invalid_params', 'translate_spec: `criteriaTemplate` deve ser { instructions?, labels? }.');
    }
    const ct = params.criteriaTemplate as Record<string, unknown>;
    assertKeys(ct, ['instructions', 'labels'], 'translate_spec', 'criteriaTemplate');
    let nextInstr = criteria.instructions;
    let nextLabels = criteria.labels;
    if (ct.instructions !== undefined) {
      if (!nonEmptyString(ct.instructions)) {
        throw new JevTransformError('transform.invalid_params', 'translate_spec: criteriaTemplate.instructions deve ser texto não vazio.');
      }
      if (ct.instructions !== criteria.instructions) {
        nextInstr = ct.instructions;
        changed = true;
        changes.push({
          transform: 'translate_spec',
          path: 'criteria.instructions',
          description: 'texto-modelo do checklist substituído (idioma do andaime)',
        });
      }
    }
    if (ct.labels !== undefined) {
      if (!isPlainObject(ct.labels)) {
        throw new JevTransformError('transform.invalid_params', 'translate_spec: criteriaTemplate.labels deve ser { true?, false? }.');
      }
      const labelsRaw = ct.labels as Record<string, unknown>;
      assertKeys(labelsRaw, ['true', 'false'], 'translate_spec', 'criteriaTemplate.labels');
      const nextL = { ...criteria.labels };
      for (const k of ['true', 'false'] as const) {
        if (labelsRaw[k] === undefined) continue;
        if (!nonEmptyString(labelsRaw[k])) {
          throw new JevTransformError('transform.invalid_params', `translate_spec: criteriaTemplate.labels.${k} deve ser texto não vazio.`);
        }
        if (labelsRaw[k] !== nextL[k]) {
          nextL[k] = labelsRaw[k] as string;
          changed = true;
          changes.push({
            transform: 'translate_spec',
            path: `criteria.labels.${k}`,
            description: `rótulo do checklist (${k}) substituído`,
          });
        }
      }
      nextLabels = nextL;
    }
    if (nextInstr !== criteria.instructions || nextLabels !== criteria.labels) {
      criteria = { ...criteria, instructions: nextInstr, labels: nextLabels };
    }
  }

  let duel = spec.duel;
  if (params.duel !== undefined) {
    if (!isPlainObject(params.duel)) {
      throw new JevTransformError('transform.invalid_params', 'translate_spec: `duel` deve ser { instructions?, criteria? }.');
    }
    assertKeys(params.duel as Record<string, unknown>, [...TRANSLATE_PAYLOAD_KEYS], 'translate_spec', 'duel');
    const r = translateQuestion(spec.duel.question, { questions: { [spec.duel.question.id]: params.duel } });
    if (r.changed) {
      changed = true;
      duel = { ...spec.duel, question: r.question };
      for (const c of r.changes) changes.push({ ...c, path: `duel.question.${c.path}` });
    }
  }

  if (!changed) return { spec, changed: false, changes: [] };
  return {
    spec: { ...spec, contractText, verdict: { ...spec.verdict, questions: verdictQuestions }, criteria, duel },
    changed: true,
    changes,
  };
}

function applyProjectStateToSpec(spec: JudgeSpec, params: ProjectStateParams): JudgeSpecTransformResult {
  const obj = params as Record<string, unknown>;
  assertKeys(obj, [...PROJECT_KEYS], 'project_state');
  const target = parseTarget(params.target, ['verdict', 'duel', 'all'] as const, 'verdict', 'project_state');
  const changes: TransformChange[] = [];
  let changed = false;
  let stateView = spec.stateView;
  if (target === 'all' || target === 'verdict') {
    const r = projectStateView(spec.stateView, params, 'stateView');
    if (r.changed) {
      changed = true;
      stateView = r.stateView;
      changes.push(...r.changes);
    }
  }
  let duel = spec.duel;
  if (target === 'all' || target === 'duel') {
    const r = projectStateView(spec.duel.stateView, params, 'duel.stateView');
    if (r.changed) {
      changed = true;
      duel = { ...spec.duel, stateView: r.stateView };
      changes.push(...r.changes);
    }
  }
  if (!changed) return { spec, changed: false, changes: [] };
  return { spec: { ...spec, stateView, duel }, changed: true, changes };
}

// ---------------------------------------------------------------------------
// H8 no juiz: ouro do banco (`expected.verdict`) → ouro da pergunta do veredito
// ---------------------------------------------------------------------------

/** Ouro cru do caso para a pergunta do veredito (ou `expected.verdict` do banco). */
function judgeRawGold(c: TransformCase, q: JevQuestionSpec): unknown {
  if (isPlainObject(c.expected) && Object.prototype.hasOwnProperty.call(c.expected, q.id)) return c.expected[q.id];
  if (isPlainObject(c.expected) && Object.prototype.hasOwnProperty.call(c.expected, 'verdict')) return c.expected.verdict;
  return undefined;
}

function mapJudgeGoldScalar(raw: unknown, form: JudgeSpecVerdictForm, questionIndex: number): unknown {
  if (form === 'choice-keymap') return raw;
  if (form === 'score-levels') {
    if (typeof raw === 'number') return raw;
    if (raw === 'nao') return 0;
    if (raw === 'parcial') return 1;
    if (raw === 'resolve') return 2;
    return raw;
  }
  // binary-pair: [0] = "alcança plenamente?", [1] = "acerta o essencial?"
  if (typeof raw === 'boolean') return raw;
  if (questionIndex === 0) return raw === 'resolve';
  return raw === 'resolve' || raw === 'parcial';
}

function mapJudgeGold(raw: unknown, form: JudgeSpecVerdictForm, questionIndex: number): unknown {
  if (Array.isArray(raw)) return raw.map((x) => mapJudgeGoldScalar(x, form, questionIndex));
  return mapJudgeGoldScalar(raw, form, questionIndex);
}

function applyAddExamplesToSpec(
  spec: JudgeSpec,
  params: AddExamplesParams,
  ctx: { cases?: readonly TransformCase[] },
): JudgeSpecTransformResult {
  const obj = params as Record<string, unknown>;
  assertKeys(obj, ['perSlot', 'seed', 'cases', 'bank'], 'add_examples');
  const rawCases = params.cases ?? ctx.cases;
  if (rawCases === undefined) {
    throw new JevTransformError(
      'transform.invalid_params',
      'add_examples exige casos de treino: informe `cases` ou `bank` em --params (o CLI lê o banco e passa só o split train).',
    );
  }
  if (!Array.isArray(rawCases)) {
    throw new JevTransformError('transform.invalid_params', 'add_examples: `cases` deve ser uma lista.');
  }
  const perSlot = params.perSlot ?? ADD_EXAMPLES_DEFAULT_PER_SLOT;
  const seed = params.seed ?? ADD_EXAMPLES_DEFAULT_SEED;
  assertInteger(perSlot, 'add_examples', 'perSlot', 1, 20);
  assertInteger(seed, 'add_examples', 'seed');
  const safe = safeTrainCases(rawCases as readonly TransformCase[]);
  if (safe.length === 0) {
    return {
      spec,
      changed: false,
      changes: [],
      exampleCaseIds: [],
      warnings: ['add_examples: nenhum caso do split "train" no banco (calib/holdout e injeção são ignorados)'],
    };
  }
  const changes: TransformChange[] = [];
  const allIds: string[] = [];
  const warnings: string[] = [];
  let changed = false;
  const questions = spec.verdict.questions.map((q, i) => {
    const mapped: TransformCase[] = safe.map((c) => ({
      id: c.id,
      state: c.state,
      split: c.split,
      ...(c.tags ? { tags: c.tags } : {}),
      ...(c.injection !== undefined ? { injection: c.injection } : {}),
      expected: { [q.id]: mapJudgeGold(judgeRawGold(c, q), spec.verdict.form, i) },
    }));
    const r = runAddExamples(q, mapped, { perSlot, seed, stateView: spec.stateView });
    if (r.exampleCaseIds) allIds.push(...r.exampleCaseIds);
    if (r.warnings) warnings.push(...r.warnings);
    if (r.changed) {
      changed = true;
      for (const c of r.changes) changes.push({ ...c, path: `verdict.questions[${i}].${c.path}` });
      return r.question;
    }
    return q;
  });
  if (!changed) {
    return { spec, changed: false, changes: [], exampleCaseIds: [...new Set(allIds)], warnings };
  }
  return {
    spec: { ...spec, verdict: { ...spec.verdict, questions } },
    changed: true,
    changes,
    exampleCaseIds: [...new Set(allIds)],
    warnings,
  };
}

// ---------------------------------------------------------------------------
// Aplicação de UMA transformação sobre a JudgeSpec
// ---------------------------------------------------------------------------

export interface JudgeSpecTransformContext {
  /** Casos já carregados (o CLI lê `cases.jsonl`/inline e passa aqui). */
  cases?: readonly TransformCase[];
}

/** Aplica UMA transformação (H1–H9) a uma `JudgeSpec`. O `id` fica intacto. */
export function applyJudgeSpecTransform(
  spec: JudgeSpec,
  transform: JevTransformId,
  rawParams: unknown = {},
  ctx: JudgeSpecTransformContext = {},
): JudgeSpecTransformResult {
  if (!isJevTransformId(transform)) {
    throw new JevTransformError(
      'transform.unknown',
      `Transformação desconhecida: "${String(transform)}". Válidas: ${JEV_TRANSFORMS.join(', ')}.`,
      { transform, valid: [...JEV_TRANSFORMS] },
    );
  }
  const obj = paramsObject(rawParams, transform);
  switch (transform) {
    case 'rename_key':
      assertKeys(obj, ['map', 'target'], transform);
      return applyRenameKeyToSpec(spec, obj as RenameKeyParams);
    case 'untrusted_guard':
      assertKeys(obj, ['fields', 'target'], transform);
      return applyUntrustedGuardToSpec(spec, obj as UntrustedGuardParams);
    case 'option_order':
      assertKeys(obj, ['rotation', 'target'], transform);
      return applyOptionOrderToSpec(spec, obj as OptionOrderParams);
    case 'translate_spec':
      // validação de chaves dentro de applyTranslateSpecToSpec
      return applyTranslateSpecToSpec(spec, obj as TranslateSpecParams);
    case 'split_binary':
      return splitBinary(spec, obj as SplitBinaryParams);
    case 'project_state':
      return applyProjectStateToSpec(spec, obj as ProjectStateParams);
    case 'add_examples':
      return applyAddExamplesToSpec(spec, obj as AddExamplesParams, ctx);
    case 'as_score':
      return asScore(spec, obj as AsScoreParams);
    default: {
      const _exhaustive: never = transform;
      throw new JevTransformError('transform.unknown', `Transformação desconhecida: "${String(_exhaustive)}".`);
    }
  }
}

// ---------------------------------------------------------------------------
// Composição (`judge spec derive --apply a,b,c`)
// ---------------------------------------------------------------------------

function resolveParamsFor(
  transform: JevTransformId,
  transforms: readonly JevTransformId[],
  input: JevTransformParamsInput | undefined,
): unknown {
  if (!isPlainObject(input)) {
    if (input === undefined || input === null) return {};
    throw new JevTransformError('transform.invalid_params', '--params deve ser um objeto JSON.');
  }
  const obj = input as Record<string, unknown>;
  if (isPlainObject(obj[transform])) return obj[transform];
  if (transforms.length === 1) return obj; // params plano para uma transformação
  // Com várias transformações, quem não tem bloco em --params usa os defaults
  // (ex.: `--apply rename_key,untrusted_guard` com params só de rename_key).
  return {};
}

/**
 * Compõe a lista de transformações na ordem dada (a ordem importa: ex.
 * `split_binary` antes de `add_examples`, `rename_key` antes de `as_score`).
 *
 * O `id` da spec derivada: `--id` quando dado; senão `<id base>.<transforms que
 * mudaram algo>`, na ordem. Assim, reaplicar uma transformação que não muda
 * nada mantém o MESMO id e a MESMA spec (idempotência também na CLI), e uma
 * spec derivada nunca reusa `builtin@1` com conteúdo diferente (imutável).
 */
export function applyJudgeSpecTransforms(
  spec: JudgeSpec,
  rawTransforms: readonly string[],
  params: JevTransformParamsInput = {},
  opts: { id?: string; cases?: readonly TransformCase[] } = {},
): JudgeSpecComposeResult {
  const transforms: JevTransformId[] = [];
  for (const raw of rawTransforms) {
    const t = String(raw).trim();
    if (!isJevTransformId(t)) {
      throw new JevTransformError(
        'transform.unknown',
        `Transformação desconhecida: "${t}". Válidas: ${JEV_TRANSFORMS.join(', ')}.`,
        { transform: t, valid: [...JEV_TRANSFORMS] },
      );
    }
    transforms.push(t);
  }
  if (isPlainObject(params)) {
    const keys = Object.keys(params);
    const aplicadas = new Set<string>(transforms);
    if (transforms.length === 1) {
      const t = transforms[0];
      if (isPlainObject(params[t])) {
        // Agrupado por id: só a chave da transformação aplicada é aceita.
        const extras = keys.filter((k) => k !== t);
        if (extras.length > 0) {
          throw new JevTransformError(
            'transform.invalid_params',
            `--params agrupado por id aceita só "${t}" (recebi também: ${extras.map((k) => `"${k}"`).join(', ')}).`,
            { applied: transforms, extra: extras },
          );
        }
      } else if (keys.some((k) => (JEV_TRANSFORMS as readonly string[]).includes(k))) {
        // Tem chave de transformação que NÃO é a aplicada: o usuário agrupou
        // por id e esqueceu/errou o --apply (não é params plano de `t`).
        const extras = keys.filter((k) => !aplicadas.has(k));
        throw new JevTransformError(
          'transform.invalid_params',
          `--params cita ${extras.map((k) => `"${k}"`).join(', ')}, que não está(ão) em --apply. Aplicadas: ${transforms.join(', ')}.`,
          { applied: transforms, extra: extras },
        );
      }
      // Sem a chave do id, o objeto inteiro é o bloco da transformação (params plano).
    } else {
      // Com várias (ou nenhuma) transformações, --params é agrupado por id e
      // toda chave precisa corresponder a uma transformação aplicada.
      const extras = keys.filter((k) => !aplicadas.has(k));
      if (extras.length > 0) {
        const chavesConhecidas = keys.filter((k) => (JEV_TRANSFORMS as readonly string[]).includes(k));
        throw new JevTransformError(
          'transform.invalid_params',
          chavesConhecidas.length > 0
            ? `--params cita ${extras.map((k) => `"${k}"`).join(', ')}, que não está(ão) em --apply. Aplicadas: ${transforms.join(', ') || '(nenhuma)'}.`
            : `--params com várias transformações precisa ser agrupado por id: { "${transforms[0]}": {...}, … }. ` +
              `Chave(s) sem correspondência: ${extras.map((k) => `"${k}"`).join(', ')}.`,
          { applied: transforms, extra: extras },
        );
      }
    }
  }
  const baseId = spec.id;
  let current = spec;
  const changes: TransformChange[] = [];
  const changedTransforms: JevTransformId[] = [];
  const exampleCaseIds: string[] = [];
  const warnings: string[] = [];
  let changed = false;
  for (const t of transforms) {
    const p = resolveParamsFor(t, transforms, params);
    const r = applyJudgeSpecTransform(current, t, p, { cases: opts.cases });
    current = r.spec;
    changes.push(...r.changes);
    if (r.changed) {
      changed = true;
      changedTransforms.push(t);
    }
    if (r.exampleCaseIds) exampleCaseIds.push(...r.exampleCaseIds);
    if (r.warnings) warnings.push(...r.warnings);
  }
  const explicitId = typeof opts.id === 'string' && opts.id.trim() ? opts.id.trim() : undefined;
  if (explicitId && explicitId !== current.id) {
    current = { ...current, id: explicitId };
  } else if (!explicitId && changedTransforms.length > 0) {
    const derivedId = `${baseId}.${changedTransforms.join('.')}`;
    if (derivedId !== current.id) current = { ...current, id: derivedId };
  }
  return {
    spec: current,
    changed,
    changes,
    exampleCaseIds: [...new Set(exampleCaseIds)],
    warnings: [...new Set(warnings)],
    applied: transforms,
    changedTransforms,
    baseId,
  };
}

// ---------------------------------------------------------------------------
// Uso interno pelos testes/CLI
// ---------------------------------------------------------------------------

/**
 * Forma canônica dos 3 níveis do `score-levels` (para diagnóstico/validação):
 * `[0] = nao`, `[1] = parcial`, `[2] = resolve`.
 */
export const SCORE_LEVELS_VERDICTS: readonly JudgeInternalVerdict[] = ['nao', 'parcial', 'resolve'];

/** Reexporta os vereditos internos para quem só importa `transforms`. */
export { JUDGE_INTERNAL_VERDICTS };
