// J3 — costura de DISCO da definição versionada do juiz (`judge-spec@1`).
//
// O módulo do motor (`src/engine/judgeSpec/`) é PURO: não lê arquivo. Quem lê
// é o CLI — `--judge-spec <arquivo>`, `{ "path": "..." }` no `--config` e o
// comando `judge spec validate`. A SPA e a API recebem o OBJETO inline.

import { promises as fs } from 'node:fs';
import path from 'node:path';
import { isPlainObject } from '../engine/jev/wire.js';
import {
  EMBEDDED_JUDGE_SPEC_IDS,
  embeddedJudgeSpec,
  formatJudgeSpecIssues,
  hashJudgeSpec,
  validateJudgeSpec,
  type JudgeSpec,
  type JudgeSpecIssue,
} from '../engine/judgeSpec/index.js';
import { CliError, EXIT } from './output.js';

export type LoadJudgeSpecResult =
  | { ok: true; file: string; spec: JudgeSpec; hash: string }
  | { ok: false; kind: 'unreadable' | 'invalid_json' | 'invalid_spec'; file: string; error: string; issues?: JudgeSpecIssue[] };

/** Lê e valida um arquivo `judge-spec@1`. Nunca lança: o chamador decide o exit. */
export async function loadJudgeSpecFile(file: string): Promise<LoadJudgeSpecResult> {
  const abs = path.resolve(file);
  let text: string;
  try {
    text = await fs.readFile(abs, 'utf-8');
  } catch (err) {
    return { ok: false, kind: 'unreadable', file: abs, error: (err as Error).message };
  }
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch (err) {
    return { ok: false, kind: 'invalid_json', file: abs, error: (err as Error).message };
  }
  const r = validateJudgeSpec(json);
  if (!r.ok) return { ok: false, kind: 'invalid_spec', file: abs, error: r.error, issues: r.issues };
  return { ok: true, file: abs, spec: r.spec, hash: hashJudgeSpec(r.spec) };
}

/** Erro de CLI (exit 3) para uma definição inválida, com caminho e issues. */
export function judgeSpecCliError(opts: {
  fieldPath: string;
  file?: string;
  issues: readonly JudgeSpecIssue[];
  hint: string;
}): CliError {
  const prefix = opts.fieldPath.trim();
  const issues = opts.issues.map((i) => ({
    ...i,
    path: prefix ? (i.path ? `${prefix}.${i.path}` : prefix) : i.path,
  }));
  const onde = prefix ? ` (${prefix})` : '';
  const msg = `Definição do juiz inválida${opts.file ? ` em "${opts.file}"` : ''}${onde}: ${formatJudgeSpecIssues(issues)}`;
  return new CliError(msg, EXIT.CONFIG, { ...(prefix ? { field: prefix } : {}), ...(opts.file ? { file: opts.file } : {}), issues }, {
    code: 'judge_spec.invalid',
    hint: opts.hint,
  });
}

/** Hint padrão para spec inválida (CLI/config). */
export const JUDGE_SPEC_INVALID_HINT =
  'Corrija os campos citados (`prompt-builder judge spec validate <arquivo>` confere um arquivo de spec ' +
  'e `prompt-builder judge spec show --id builtin@1` traz a definição de referência).';

/**
 * Resolve a referência `{ path }` de `judging.decision.spec` (arena-config) ou
 * `decisionJudge.spec` (RunConfig cru) lendo o arquivo relativo a `baseDir`
 * (diretório do arquivo de config; cwd quando o JSON vem de outra origem).
 * Devolve uma CÓPIA do JSON com o objeto `judge-spec@1` no lugar de `{ path }`;
 * qualquer outro formato de config passa intacto.
 */
export async function resolveJudgeSpecRefsInConfig(
  input: unknown,
  opts: { baseDir?: string } = {},
): Promise<unknown> {
  if (!isPlainObject(input)) return input;
  const format = input.format;
  let dialect: 'arena' | 'run';
  if (format === 'arena-config@1') dialect = 'arena';
  else if (typeof format === 'string') return input; // agente/outro formato: não é aqui
  else dialect = 'run';

  const judging = dialect === 'arena' ? input.judging : undefined;
  const decision = dialect === 'arena'
    ? isPlainObject(judging)
      ? judging.decision
      : undefined
    : input.decisionJudge;
  if (!isPlainObject(decision) || !Object.prototype.hasOwnProperty.call(decision, 'spec')) return input;
  const ref = decision.spec;
  if (!isPlainObject(ref) || !Object.prototype.hasOwnProperty.call(ref, 'path') || 'format' in ref) return input;

  const fieldPath = dialect === 'arena' ? 'judging.decision.spec' : 'decisionJudge.spec';
  if (Object.keys(ref).length > 1) {
    throw new CliError(
      `A referência ${fieldPath} aceita só a chave "path" (para a spec inline, passe o objeto judge-spec@1).`,
      EXIT.CONFIG,
      { field: fieldPath },
      { code: 'judge_spec.invalid', hint: JUDGE_SPEC_INVALID_HINT },
    );
  }
  const rawPath = ref.path;
  if (typeof rawPath !== 'string' || !rawPath.trim()) {
    throw new CliError(`${fieldPath}.path: path da definição do juiz não pode ser vazio.`, EXIT.CONFIG, { field: fieldPath }, {
      code: 'judge_spec.invalid',
      hint: JUDGE_SPEC_INVALID_HINT,
    });
  }

  const baseDir = opts.baseDir ?? process.cwd();
  const abs = path.resolve(baseDir, rawPath.trim());
  const r = await loadJudgeSpecFile(abs);
  if (!r.ok) {
    if (r.kind === 'unreadable') {
      throw new CliError(`Não consegui ler a definição do juiz "${rawPath.trim()}" (${fieldPath}, arquivo ${abs}): ${r.error}`, EXIT.CONFIG, {
        field: fieldPath,
        path: rawPath.trim(),
        file: abs,
      }, {
        code: 'judge_spec.not_found',
        hint: 'Confira o caminho em { "path": "..." } (relativo ao arquivo de config) e as permissões; nada foi executado.',
      });
    }
    if (r.kind === 'invalid_json') {
      throw new CliError(`JSON inválido na definição do juiz "${rawPath.trim()}" (${fieldPath}): ${r.error}`, EXIT.CONFIG, {
        field: fieldPath,
        path: rawPath.trim(),
        file: abs,
      }, { code: 'judge_spec.invalid_json', hint: JUDGE_SPEC_INVALID_HINT });
    }
    throw judgeSpecCliError({ fieldPath, file: abs, issues: r.issues ?? [], hint: JUDGE_SPEC_INVALID_HINT });
  }

  if (dialect === 'arena') {
    return {
      ...input,
      judging: { ...(judging as Record<string, unknown>), decision: { ...decision, spec: r.spec } },
    };
  }
  return { ...input, decisionJudge: { ...decision, spec: r.spec } };
}

/**
 * Resolve `--judge-spec <valor>`: nome embutido (`builtin@1`) → o próprio nome;
 * qualquer outro valor → caminho de arquivo (relativo ao cwd), lido e
 * validado, devolvido como OBJETO (spec de arquivo é não-embutida).
 */
export async function resolveJudgeSpecFlag(raw: string, opts: { baseDir?: string } = {}): Promise<string | JudgeSpec> {
  const v = raw.trim();
  if (!v) {
    throw new CliError('--judge-spec não pode ser vazio (use um nome embutido ou um arquivo judge-spec@1).', EXIT.USAGE, {
      flag: '--judge-spec',
      value: raw,
    }, {
      code: 'usage.invalid_flag_value',
      hint: `Use \`--judge-spec builtin@1\` ou \`--judge-spec <arquivo.json>\` (embutidas: ${EMBEDDED_JUDGE_SPEC_IDS.join(', ')}).`,
    });
  }
  if (embeddedJudgeSpec(v)) return v;

  const abs = path.resolve(opts.baseDir ?? process.cwd(), v);
  const r = await loadJudgeSpecFile(abs);
  if (r.ok) return r.spec;
  if (r.kind === 'unreadable') {
    const pareceId = v.includes('@') && !v.includes('/') && !v.includes('\\');
    const msg = pareceId
      ? `--judge-spec "${v}": definição embutida desconhecida (embutidas: ${EMBEDDED_JUDGE_SPEC_IDS.join(', ')}) e arquivo não encontrado.`
      : `--judge-spec "${v}": não consegui ler o arquivo da definição do juiz (${abs}).`;
    throw new CliError(msg, EXIT.CONFIG, { flag: '--judge-spec', value: v, file: abs }, {
      code: 'judge_spec.not_found',
      hint: `Use \`--judge-spec builtin@1\` ou um arquivo judge-spec@1 (exporte um com \`prompt-builder judge spec export -o <arquivo>\`).`,
    });
  }
  if (r.kind === 'invalid_json') {
    throw new CliError(`--judge-spec "${v}": JSON inválido (${abs}): ${r.error}`, EXIT.CONFIG, { flag: '--judge-spec', value: v, file: abs }, {
      code: 'judge_spec.invalid_json',
      hint: JUDGE_SPEC_INVALID_HINT,
    });
  }
  throw judgeSpecCliError({ fieldPath: '--judge-spec', file: abs, issues: r.issues ?? [], hint: JUDGE_SPEC_INVALID_HINT });
}
