// J3 — validação da definição versionada do juiz (`judge-spec@1`), com
// mensagens em PT-BR e caminhos. Reaproveita os schemas de pergunta e de
// projeção de estado do `jev-config@1` (fonte única em `src/engine/jev/config.ts`):
// não existe um segundo formato de pergunta.
//
// Regras semânticas além da forma:
//   - `choice-keymap`: 1 `choice`; toda opção mapeada em `keyMap`; cada
//     veredito interno resolve/parcial/nao com EXATAMENTE uma opção;
//   - `binary-pair` (J4/H6): exatamente 2 perguntas `noul`;
//   - `score-levels` (J4/H9): exatamente 1 pergunta `score` de 3 níveis;
//   - checklist: `{{item}}` obrigatório quando `enabled`;
//   - duelo: `choice` com `keyMap` levando a A/B/tie (cada um exatamente uma vez);
//   - `builtin@1` é imutável (alterá-la é erro; crie `builtin@2`/outro id);
//   - ids de pergunta únicos e sem colidir com os `criterio_N` gerados.

import { z } from 'zod';
import { jevConfigSchema } from '../jev/config.js';
import { JEV_QUESTION_ID_RE, isPlainObject } from '../jev/wire.js';
import { BUILTIN_JUDGE_SPEC, BUILTIN_SPEC_ID, EMBEDDED_JUDGE_SPEC_IDS, embeddedJudgeSpec } from './builtin.js';
import { hashJudgeSpec } from './hash.js';
import {
  JUDGE_DUEL_WINNERS,
  JUDGE_INTERNAL_VERDICTS,
  JUDGE_SPEC_FORMAT,
  JUDGE_SPEC_IMPLEMENTED_FORMS,
  JUDGE_SPEC_PLACEHOLDERS,
  JUDGE_SPEC_VERDICT_FORMS,
  type JudgeInternalVerdict,
  type JudgeSpec,
  type JudgeSpecIssue,
  type JudgeSpecValidation,
  type ResolveJudgeSpecResult,
} from './types.js';

// ---------------------------------------------------------------------------
// Schemas reutilizados do `jev-config@1`
// ---------------------------------------------------------------------------

type RawShape = z.ZodRawShape;
const jevSpecShape = jevConfigSchema.shape.spec.shape;
const baseQuestionSchema = (jevSpecShape.questions as unknown as { valueType: z.ZodObject<RawShape> }).valueType;
const baseStateViewSchema = (
  jevSpecShape.stateView as unknown as { unwrap(): z.ZodObject<RawShape> }
).unwrap();

/** Pergunta do modo de decisões + `id` (na `JevSpec` o id é a chave do mapa). */
const questionSpecSchema = baseQuestionSchema.extend({
  id: z
    .string({ error: 'id da pergunta deve ser texto' })
    .regex(JEV_QUESTION_ID_RE, 'id da pergunta deve ter 1..96 caracteres [A-Za-z0-9_.-]'),
});

const criteriaSchema = z.strictObject(
  {
    enabled: z.boolean({ error: 'criteria.enabled deve ser boolean' }),
    max: z
      .number({ error: 'criteria.max deve ser número inteiro' })
      .int('criteria.max deve ser número inteiro')
      .min(0, 'criteria.max mínimo 0')
      .max(24, 'criteria.max máximo 24'),
    qidPrefix: z
      .string({ error: 'criteria.qidPrefix deve ser texto' })
      .min(1, 'criteria.qidPrefix não pode ser vazio')
      .regex(/^[A-Za-z0-9_.-]+$/, 'criteria.qidPrefix deve usar [A-Za-z0-9_.-]'),
    instructions: z.string({ error: 'criteria.instructions deve ser texto' }),
    labels: z.strictObject(
      {
        true: z.string({ error: 'criteria.labels.true deve ser texto' }).min(1, 'criteria.labels.true não pode ser vazio'),
        false: z.string({ error: 'criteria.labels.false deve ser texto' }).min(1, 'criteria.labels.false não pode ser vazio'),
      },
      'criteria.labels deve ser um objeto { true, false }',
    ),
  },
  'criteria deve ser um objeto',
);

const duelSchema = z.strictObject(
  {
    question: questionSpecSchema,
    stateView: baseStateViewSchema,
  },
  'duel deve ser um objeto { question, stateView }',
);

const judgeSpecShapeSchema = z.strictObject(
  {
    format: z.literal(JUDGE_SPEC_FORMAT, { error: `format deve ser "${JUDGE_SPEC_FORMAT}"` }),
    id: z
      .string({ error: 'id deve ser texto' })
      .min(1, 'id não pode ser vazio')
      .max(96, 'id tem no máximo 96 caracteres')
      .regex(/^[A-Za-z0-9][A-Za-z0-9_.@-]*$/u, 'id deve usar letras, dígitos, "_", ".", "@" ou "-"'),
    contractText: z.string({ error: 'contractText deve ser texto' }).min(1, 'contractText não pode ser vazio'),
    stateView: baseStateViewSchema,
    verdict: z.strictObject(
      {
        form: z.enum(JUDGE_SPEC_VERDICT_FORMS as [string, ...string[]], {
          error: `verdict.form deve ser uma de: ${JUDGE_SPEC_VERDICT_FORMS.join(', ')}`,
        }),
        questions: z
          .array(questionSpecSchema, 'verdict.questions deve ser uma lista de perguntas')
          .min(1, 'verdict.questions precisa de ao menos 1 pergunta'),
      },
      'verdict deve ser um objeto { form, questions }',
    ),
    criteria: criteriaSchema,
    duel: duelSchema,
  },
  'definição do juiz deve ser um objeto judge-spec@1',
);

// ---------------------------------------------------------------------------
// Mensagens PT-BR e caminhos
// ---------------------------------------------------------------------------

type AnyIssue = {
  code?: string;
  path?: PropertyKey[];
  message?: string;
  keys?: string[];
  minimum?: number | bigint;
  maximum?: number | bigint;
  origin?: string;
  expected?: string;
  values?: unknown[];
};

const EN_DEFAULT_RE = /^(Invalid|Unrecognized|Too |Expected|Unsupported|Cannot|Array|String|Number|BigInt|Date|Symbol|Boolean)/;

const EXPECTED_PT: Record<string, string> = {
  string: 'texto',
  number: 'número',
  int: 'número inteiro',
  bigint: 'inteiro',
  boolean: 'boolean',
  object: 'objeto',
  array: 'lista',
  date: 'data',
  null: 'null',
  undefined: 'ausente',
};

function ptIssueMessage(issue: AnyIssue): string {
  const msg = issue.message ?? '';
  if (!EN_DEFAULT_RE.test(msg)) return msg; // já veio em PT-BR (nossa ou do schema)
  const min = issue.minimum === undefined ? undefined : Number(issue.minimum);
  const max = issue.maximum === undefined ? undefined : Number(issue.maximum);
  switch (issue.code) {
    case 'invalid_type':
      return `deve ser ${EXPECTED_PT[issue.expected ?? ''] ?? issue.expected ?? 'valor válido'}`;
    case 'unrecognized_keys':
      return `chave(s) desconhecida(s): ${(issue.keys ?? []).map((k) => `"${k}"`).join(', ')}`;
    case 'too_small':
      if (issue.origin === 'string') return `deve ter ao menos ${min} caractere(s)`;
      if (issue.origin === 'array') return `precisa de ao menos ${min} item(ns)`;
      return `deve ser no mínimo ${min}`;
    case 'too_big':
      if (issue.origin === 'string') return `deve ter no máximo ${max} caractere(s)`;
      if (issue.origin === 'array') return `pode ter no máximo ${max} item(ns)`;
      return `deve ser no máximo ${max}`;
    case 'invalid_value':
      return `valor inválido${issue.values?.length ? ` (aceitos: ${issue.values.map((v) => JSON.stringify(v)).join(', ')})` : ''}`;
    case 'invalid_format':
      return 'formato inválido';
    case 'invalid_union':
      return 'valor inválido';
    default:
      return 'valor inválido';
  }
}

/** Caminho legível: `verdict.questions[0].keyMap`. */
export function formatJudgeSpecPath(parts: readonly (string | number)[]): string {
  let out = '';
  for (const p of parts) {
    if (typeof p === 'number') out += `[${p}]`;
    else out += out ? `.${p}` : p;
  }
  return out;
}

/** Issues no formato do zod (path em partes) → `{ path, message }`. */
function issueOfZod(issue: unknown): JudgeSpecIssue {
  const i = issue as AnyIssue;
  const parts = (i.path ?? []).map((p) => (typeof p === 'number' ? p : String(p)));
  return { path: formatJudgeSpecPath(parts), message: ptIssueMessage(i), parts };
}

/** Issues de validação → frase PT-BR (até 8 caminhos + contagem). */
export function formatJudgeSpecIssues(issues: readonly JudgeSpecIssue[]): string {
  const shown = issues.slice(0, 8).map((i) => (i.path ? `${i.path}: ${i.message}` : i.message));
  const rest = issues.length - shown.length;
  return `${shown.join('; ')}${rest > 0 ? ` (+${rest} erro(s))` : ''}`;
}

// ---------------------------------------------------------------------------
// Validação semântica
// ---------------------------------------------------------------------------

const isVerdict = (v: string): v is JudgeInternalVerdict =>
  (JUDGE_INTERNAL_VERDICTS as readonly string[]).includes(v);
const isDuelWinner = (v: string): boolean => (JUDGE_DUEL_WINNERS as readonly string[]).includes(v);

const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function semanticIssues(spec: JudgeSpec): JudgeSpecIssue[] {
  const out: JudgeSpecIssue[] = [];
  const push = (parts: (string | number)[], message: string): void => {
    out.push({ path: formatJudgeSpecPath(parts), message, parts });
  };

  // Spec embutida é imutável: outro conteúdo com o id de builtin@1 é erro.
  if (spec.id === BUILTIN_SPEC_ID && hashJudgeSpec(spec) !== hashJudgeSpec(BUILTIN_JUDGE_SPEC)) {
    push(
      ['id'],
      `a definição embutida "${BUILTIN_SPEC_ID}" é imutável — exporte-a com \`judge spec export\` e use outro id (ex.: "builtin@2") em vez de alterá-la`,
    );
  }

  const vQ = spec.verdict.questions;
  if (!(JUDGE_SPEC_IMPLEMENTED_FORMS as readonly string[]).includes(spec.verdict.form)) {
    push(
      ['verdict', 'form'],
      `a forma "${spec.verdict.form}" ainda não foi implementada (disponíveis: ${JUDGE_SPEC_IMPLEMENTED_FORMS.join(', ')})`,
    );
  } else if (spec.verdict.form === 'choice-keymap') {
    if (vQ.length !== 1) {
      push(['verdict', 'questions'], `a forma choice-keymap usa exatamente 1 pergunta (recebi ${vQ.length})`);
    } else {
      const q = vQ[0];
      if (q.type !== 'choice') {
        push(['verdict', 'questions', 0, 'type'], 'a forma choice-keymap exige uma pergunta do tipo "choice"');
      } else {
        const criteria = isPlainObject(q.criteria) ? q.criteria : undefined;
        const options = criteria ? Object.keys(criteria) : [];
        if (!criteria || options.length === 0) {
          push(['verdict', 'questions', 0, 'criteria'], 'a pergunta choice do veredito precisa de criteria com ao menos uma opção');
        }
        const keyMap = isPlainObject(q.keyMap) ? q.keyMap : undefined;
        const kmPath = ['verdict', 'questions', 0, 'keyMap'];
        if (!keyMap) {
          push(kmPath, 'a forma choice-keymap exige keyMap (opção do fio → veredito interno)');
        } else {
          // Toda opção precisa de mapa (o modelo escolhe a chave do fio).
          if (criteria) {
            for (const opt of options) {
              if (!(opt in keyMap)) {
                push(
                  kmPath,
                  `a opção "${opt}" não tem entrada em keyMap — mapeie cada opção para resolve, parcial ou nao`,
                );
              }
            }
          }
          const byVerdict = new Map<JudgeInternalVerdict, number>();
          for (const [wire, targetRaw] of Object.entries(keyMap)) {
            const target = typeof targetRaw === 'string' ? targetRaw : '';
            if (criteria && !(wire in criteria)) {
              push(kmPath, `keyMap mapeia "${wire}", que não é opção do verdict`);
            }
            if (!isVerdict(target)) {
              push(
                kmPath,
                `o keyMap mapeia "${wire}" para "${String(targetRaw)}", que não é veredito interno (resolve, parcial ou nao)`,
              );
              continue;
            }
            byVerdict.set(target, (byVerdict.get(target) ?? 0) + 1);
          }
          for (const v of JUDGE_INTERNAL_VERDICTS) {
            const n = byVerdict.get(v) ?? 0;
            if (n === 0) {
              push(
                kmPath,
                `cada veredito precisa de exatamente uma opção no keyMap: falta "${v}"`,
              );
            } else if (n > 1) {
              push(
                kmPath,
                `cada veredito precisa de exatamente uma opção no keyMap: "${v}" aparece ${n} vezes`,
              );
            }
          }
        }
      }
    }
  } else if (spec.verdict.form === 'binary-pair') {
    // H6/J4: duas noul, na ordem "alcança plenamente?" e "acerta o essencial?".
    if (vQ.length !== 2) {
      push(['verdict', 'questions'], `a forma binary-pair usa exatamente 2 perguntas (recebi ${vQ.length})`);
    } else {
      vQ.forEach((q, i) => {
        if (q.type !== 'noul') {
          push(
            ['verdict', 'questions', i, 'type'],
            'a forma binary-pair exige perguntas do tipo "noul" (a 1ª = "alcança plenamente?", a 2ª = "acerta o essencial?")',
          );
        }
      });
    }
  } else if (spec.verdict.form === 'score-levels') {
    // H9/J4: um score ordinal de 3 níveis (0 = nao, 1 = parcial, 2 = resolve).
    if (vQ.length !== 1) {
      push(['verdict', 'questions'], `a forma score-levels usa exatamente 1 pergunta (recebi ${vQ.length})`);
    } else {
      const q = vQ[0];
      if (q.type !== 'score') {
        push(['verdict', 'questions', 0, 'type'], 'a forma score-levels exige uma pergunta do tipo "score"');
      } else {
        const levels = Array.isArray(q.criteria) ? q.criteria.length : 0;
        if (levels !== 3) {
          push(
            ['verdict', 'questions', 0, 'criteria'],
            `a forma score-levels exige um score de exatamente 3 níveis (0 = nao, 1 = parcial, 2 = resolve); recebi ${levels}`,
          );
        }
      }
    }
  }

  // Checklist: o texto-modelo precisa usar o item da rubrica.
  if (spec.criteria.enabled && !spec.criteria.instructions.includes(JUDGE_SPEC_PLACEHOLDERS.item)) {
    push(
      ['criteria', 'instructions'],
      `o texto-modelo do critério precisa conter "${JUDGE_SPEC_PLACEHOLDERS.item}" (o item da rubrica)`,
    );
  }

  // Ids do veredito: únicos e sem colidir com os critério_N gerados.
  const prefixRe = new RegExp(`^${escapeRe(spec.criteria.qidPrefix)}\\d+$`);
  const vistos = new Set<string>();
  vQ.forEach((q, i) => {
    if (vistos.has(q.id)) {
      push(['verdict', 'questions', i, 'id'], `id de pergunta repetido: "${q.id}"`);
    }
    vistos.add(q.id);
    if (prefixRe.test(q.id)) {
      push(
        ['verdict', 'questions', i, 'id'],
        `o id "${q.id}" colide com os ids gerados pelo checklist (prefixo "${spec.criteria.qidPrefix}") — escolha outro id para o veredito`,
      );
    }
  });

  // Duelo: choice com keyMap completo → A/B/tie, exatamente um por vencedor.
  const dq = spec.duel.question;
  const dqPath = ['duel', 'question'];
  if (dq.type !== 'choice') {
    push([...dqPath, 'type'], 'a pergunta de duelo precisa ser do tipo "choice"');
  } else {
    const criteria = isPlainObject(dq.criteria) ? dq.criteria : undefined;
    const options = criteria ? Object.keys(criteria) : [];
    if (!criteria || options.length === 0) {
      push([...dqPath, 'criteria'], 'a pergunta de duelo precisa de criteria com ao menos uma opção');
    }
    const keyMap = isPlainObject(dq.keyMap) ? dq.keyMap : undefined;
    if (!keyMap) {
      push([...dqPath, 'keyMap'], 'a pergunta de duelo exige keyMap (opção do fio → A, B ou tie)');
    } else {
      if (criteria) {
        for (const opt of options) {
          if (!(opt in keyMap)) {
            push([...dqPath, 'keyMap'], `a opção "${opt}" do duelo não tem entrada em keyMap`);
          }
        }
      }
      const byWinner = new Map<string, number>();
      for (const [wire, targetRaw] of Object.entries(keyMap)) {
        const target = typeof targetRaw === 'string' ? targetRaw : '';
        if (criteria && !(wire in criteria)) {
          push([...dqPath, 'keyMap'], `o keyMap do duelo mapeia "${wire}", que não é opção do duelo`);
        }
        if (!isDuelWinner(target)) {
          push(
            [...dqPath, 'keyMap'],
            `o keyMap do duelo mapeia "${wire}" para "${String(targetRaw)}", que não é vencedor (A, B ou tie)`,
          );
          continue;
        }
        byWinner.set(target, (byWinner.get(target) ?? 0) + 1);
      }
      for (const w of JUDGE_DUEL_WINNERS) {
        const n = byWinner.get(w) ?? 0;
        if (n !== 1) {
          push(
            [...dqPath, 'keyMap'],
            `o duelo precisa de exatamente uma opção para cada vencedor (A, B, tie): "${w}" aparece ${n} vez(es)`,
          );
        }
      }
    }
  }

  return out;
}

/**
 * Valida uma definição `judge-spec@1`. Nunca lança: devolve `{ ok, spec }` ou
 * `{ ok:false, issues, error }` com caminhos legíveis em PT-BR.
 */
export function validateJudgeSpec(input: unknown): JudgeSpecValidation {
  const parsed = judgeSpecShapeSchema.safeParse(input);
  if (!parsed.success) {
    const issues = parsed.error.issues.map(issueOfZod);
    return { ok: false, issues, error: formatJudgeSpecIssues(issues) };
  }
  const spec = parsed.data as unknown as JudgeSpec;
  const semantic = semanticIssues(spec);
  if (semantic.length > 0) {
    return { ok: false, issues: semantic, error: formatJudgeSpecIssues(semantic) };
  }
  return { ok: true, spec };
}

// ---------------------------------------------------------------------------
// Referência da config (`judging.decision.spec`): nome | { path } | objeto
// ---------------------------------------------------------------------------

const pathLikeRef = (v: unknown): v is { path: unknown } =>
  isPlainObject(v) && Object.prototype.hasOwnProperty.call(v, 'path') && !('format' in v);

const objectBranch = z.custom<JudgeSpec>((v) => isPlainObject(v), 'deve ser nome embutido, { path } ou objeto judge-spec@1');
const pathBranch = z.strictObject(
  { path: z.string({ error: 'path deve ser texto' }).min(1, 'path não pode ser vazio') },
  'deve ser { path }',
);

export interface JudgeSpecRefSchemaOptions {
  /** `true` no `arena-config@1` (o CLI resolve o arquivo); `false` no RunConfig (API/aba). */
  allowPath: boolean;
}

/**
 * Schema zod do campo de referência da spec, para os parsers de config.
 * O conteúdo do objeto inline é validado por `validateJudgeSpec` (mesmas
 * mensagens/caminhos do `judge spec validate`); o nome embutido é conferido
 * contra `EMBEDDED_JUDGE_SPECS`.
 */
export function makeJudgeSpecRefSchema(
  opts: JudgeSpecRefSchemaOptions,
): z.ZodType<string | { path: string } | JudgeSpec> {
  const strBranch = z.string({ error: 'definição do juiz deve ser nome embutido, { path } ou objeto judge-spec@1' });
  const union = opts.allowPath
    ? z.union([strBranch, pathBranch, objectBranch], {
        error: 'definição do juiz deve ser nome embutido, { path } ou objeto judge-spec@1',
      })
    : z.union([strBranch, objectBranch], {
        error: 'definição do juiz deve ser nome embutido, { path } ou objeto judge-spec@1',
      });
  return union
    .superRefine((value, ctx) => {
      if (typeof value === 'string') {
        const trimmed = value.trim();
        if (!trimmed) {
          ctx.addIssue({ code: 'custom', path: [], message: 'nome embutido da definição do juiz não pode ser vazio' });
          return;
        }
        if (!embeddedJudgeSpec(trimmed)) {
          ctx.addIssue({
            code: 'custom',
            path: [],
            message:
              `definição do juiz "${trimmed}" não é embutida (embutidas: ${EMBEDDED_JUDGE_SPEC_IDS.join(', ')}). ` +
              'Para um arquivo use { "path": "<arquivo>" } no config; para inline, o objeto judge-spec@1.',
          });
        }
        return;
      }
      if (pathLikeRef(value)) {
        if (!opts.allowPath) {
          ctx.addIssue({
            code: 'custom',
            path: [],
            message:
              'spec { path } só é lida pelo CLI (--config/--judge-spec); na API e na aba passe o objeto judge-spec@1 inline',
          });
          return;
        }
        if (typeof value.path !== 'string' || !value.path.trim()) {
          ctx.addIssue({ code: 'custom', path: ['path'], message: 'path da definição do juiz não pode ser vazio' });
          return;
        }
        if (Object.keys(value).length > 1) {
          ctx.addIssue({
            code: 'custom',
            path: [],
            message: 'a referência { path } aceita só a chave "path"; para inline, passe o objeto judge-spec@1',
          });
        }
        return;
      }
      const r = validateJudgeSpec(value);
      if (!r.ok) {
        for (const issue of r.issues) {
          ctx.addIssue({ code: 'custom', path: issue.parts ?? [], message: issue.message });
        }
      }
    }) as unknown as z.ZodType<string | { path: string } | JudgeSpec>;
}

/** Referência no `arena-config@1`/`arena-agent-config@1` (aceita `{ path }`). */
export const judgeSpecRefArenaSchema = makeJudgeSpecRefSchema({ allowPath: true });
/** Referência no `RunConfig` (API/aba aceitam objeto; `{ path }` é do CLI). */
export const judgeSpecRefRunSchema = makeJudgeSpecRefSchema({ allowPath: false });

/**
 * Resolve a referência já em memória (sem disco): `undefined`/`"builtin@1"` →
 * spec embutida; objeto → validado e NÃO embutido (mesmo que o id seja
 * `builtin@1` — cópia exportada em arquivo/inline não é a embutida). `{ path }`
 * é erro aqui: quem lê o arquivo é a costura do CLI (`src/cli/judgeSpecIo.ts`).
 */
export function resolveJudgeSpecRef(ref: unknown): ResolveJudgeSpecResult {
  if (ref === undefined || ref === null) {
    const spec = BUILTIN_JUDGE_SPEC;
    return { ok: true, resolved: { spec, embedded: true, identity: { id: spec.id, hash: hashJudgeSpec(spec), embedded: true } } };
  }
  if (typeof ref === 'string') {
    const emb = embeddedJudgeSpec(ref.trim());
    if (!emb) {
      const msg = `definição do juiz "${ref}" não é embutida (embutidas: ${EMBEDDED_JUDGE_SPEC_IDS.join(', ')}).`;
      return { ok: false, error: msg, issues: [{ path: '', message: msg }] };
    }
    const embedded = ref.trim() === BUILTIN_SPEC_ID;
    return { ok: true, resolved: { spec: emb, embedded, identity: { id: emb.id, hash: hashJudgeSpec(emb), embedded } } };
  }
  if (pathLikeRef(ref)) {
    const msg =
      'spec { path } precisa ser resolvida pelo CLI antes do parse (ela não chega ao motor). ' +
      'Use `--judge-spec <arquivo>` ou `{ "path": "..." }` em `--config`.';
    return { ok: false, error: msg, issues: [{ path: 'path', message: msg, parts: ['path'] }] };
  }
  if (isPlainObject(ref)) {
    const r = validateJudgeSpec(ref);
    if (!r.ok) return { ok: false, error: r.error, issues: r.issues };
    const spec = r.spec;
    return { ok: true, resolved: { spec, embedded: false, identity: { id: spec.id, hash: hashJudgeSpec(spec), embedded: false } } };
  }
  const msg = 'definição do juiz deve ser nome embutido, { path } ou objeto judge-spec@1';
  return { ok: false, error: msg, issues: [{ path: '', message: msg }] };
}
