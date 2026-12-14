// J7 — costura de DISCO da política de bandas (`judge-bench-policy@1`).
//
// O módulo do motor (`src/engine/judgeSpec/policies.ts`) é PURO: não lê
// arquivo. Quem lê é o CLI — `--judge-policy <arquivo>`, `{ "path": "..." }` no
// `--config`/`config validate` e `judge bench fit`. A SPA e a API recebem o
// OBJETO inline. Espelha a costura da spec (`src/cli/judgeSpecIo.ts`).

import { promises as fs } from 'node:fs';
import path from 'node:path';
import { isPlainObject } from '../engine/jev/wire.js';
import {
  JUDGE_POLICY_FORMAT,
  validateJudgePolicy,
  type JudgePolicy,
  type JudgePolicyIssue,
} from '../engine/judgeSpec/index.js';
import { CliError, EXIT } from './output.js';

export type LoadJudgePolicyResult =
  | { ok: true; file: string; policy: JudgePolicy }
  | { ok: false; kind: 'unreadable' | 'invalid_json' | 'invalid_policy'; file: string; error: string; issues?: JudgePolicyIssue[] };

/** Lê e valida um arquivo `judge-bench-policy@1`. Nunca lança. */
export async function loadJudgePolicyFile(file: string): Promise<LoadJudgePolicyResult> {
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
  const r = validateJudgePolicy(json);
  if (!r.ok) return { ok: false, kind: 'invalid_policy', file: abs, error: r.error, issues: r.issues };
  return { ok: true, file: abs, policy: r.policy };
}

/** Mensagem única de política inválida (hint com o comando que gera o arquivo). */
export const JUDGE_POLICY_INVALID_HINT =
  'Gere a política com `prompt-builder judge bench fit --bench <dir> --model <id> --spec <id> ' +
  '--target 0.95 --delta 0.1 -o policy.json` e use `judging.decision.policy: { "path": "policy.json" }`.';

/** Erro de CLI (exit 3) para uma política inválida, com caminho e issues. */
export function judgePolicyCliError(opts: {
  fieldPath: string;
  file?: string;
  issues: readonly JudgePolicyIssue[];
  hint?: string;
}): CliError {
  const prefix = opts.fieldPath.trim();
  const issues = opts.issues.map((i) => ({
    path: prefix && i.path ? `${prefix}.${i.path}` : prefix || i.path,
    message: i.message,
  }));
  const onde = prefix ? ` (${prefix})` : '';
  const lista = issues.map((i) => (i.path ? `${i.path}: ${i.message}` : i.message)).join('; ');
  return new CliError(
    `Política de bandas inválida${opts.file ? ` em "${opts.file}"` : ''}${onde}: ${lista}`,
    EXIT.CONFIG,
    { ...(prefix ? { field: prefix } : {}), ...(opts.file ? { file: opts.file } : {}), issues },
    { code: 'judge_policy.invalid', hint: opts.hint ?? JUDGE_POLICY_INVALID_HINT },
  );
}

const pathLikeRef = (v: unknown): v is { path: unknown } =>
  isPlainObject(v) && Object.prototype.hasOwnProperty.call(v, 'path') && !('format' in v);

/**
 * Resolve `{ path }` de `judging.decision.policy` (arena-config) ou
 * `decisionJudge.policy` (RunConfig cru) lendo o arquivo relativo a `baseDir`;
 * devolve uma CÓPIA com o objeto `judge-bench-policy@1` no lugar de `{ path }`.
 * Outro formato de config (agente) passa intacto: lá a política é inline.
 */
export async function resolveJudgePolicyRefsInConfig(
  input: unknown,
  opts: { baseDir?: string } = {},
): Promise<unknown> {
  if (!isPlainObject(input)) return input;
  const format = input.format;
  let dialect: 'arena' | 'run';
  if (format === 'arena-config@1') dialect = 'arena';
  else if (typeof format === 'string') return input; // agente/outro formato: não é aqui
  else dialect = 'run';

  const decision =
    dialect === 'arena'
      ? isPlainObject(input.judging) && isPlainObject(input.judging.decision)
        ? input.judging.decision
        : undefined
      : isPlainObject(input.decisionJudge)
        ? input.decisionJudge
        : undefined;
  if (!decision || !Object.prototype.hasOwnProperty.call(decision, 'policy')) return input;
  const ref = decision.policy;
  if (!pathLikeRef(ref)) return input;

  const fieldPath = dialect === 'arena' ? 'judging.decision.policy' : 'decisionJudge.policy';
  if (Object.keys(ref).length > 1) {
    throw new CliError(
      `A referência ${fieldPath} aceita só a chave "path" (para inline, passe o objeto judge-bench-policy@1).`,
      EXIT.CONFIG,
      { field: fieldPath },
      { code: 'judge_policy.invalid', hint: JUDGE_POLICY_INVALID_HINT },
    );
  }
  const rawPath = ref.path;
  if (typeof rawPath !== 'string' || !rawPath.trim()) {
    throw new CliError(`${fieldPath}.path: path da política de bandas não pode ser vazio.`, EXIT.CONFIG, { field: fieldPath }, {
      code: 'judge_policy.invalid',
      hint: JUDGE_POLICY_INVALID_HINT,
    });
  }

  const baseDir = opts.baseDir ?? process.cwd();
  const abs = path.resolve(baseDir, rawPath.trim());
  const r = await loadJudgePolicyFile(abs);
  if (!r.ok) {
    if (r.kind === 'unreadable') {
      throw new CliError(
        `Não consegui ler a política de bandas "${rawPath.trim()}" (${fieldPath}, arquivo ${abs}): ${r.error}`,
        EXIT.CONFIG,
        { field: fieldPath, path: rawPath.trim(), file: abs },
        {
          code: 'judge_policy.not_found',
          hint:
            'Confira o caminho em { "path": "..." } (relativo ao arquivo de config) e as permissões; nada foi executado. ' +
            JUDGE_POLICY_INVALID_HINT,
        },
      );
    }
    if (r.kind === 'invalid_json') {
      throw new CliError(`JSON inválido na política de bandas "${rawPath.trim()}" (${fieldPath}): ${r.error}`, EXIT.CONFIG, {
        field: fieldPath,
        path: rawPath.trim(),
        file: abs,
      }, { code: 'judge_policy.invalid_json', hint: JUDGE_POLICY_INVALID_HINT });
    }
    throw judgePolicyCliError({ fieldPath, file: abs, issues: r.issues ?? [] });
  }

  if (dialect === 'arena') {
    const judging = input.judging as Record<string, unknown>;
    const decisionObj = decision as Record<string, unknown>;
    return {
      ...input,
      judging: { ...judging, decision: { ...decisionObj, policy: r.policy } },
    };
  }
  return { ...input, decisionJudge: { ...(decision as Record<string, unknown>), policy: r.policy } };
}

/**
 * Resolve `--judge-policy <valor>`: `default`/`calibrated` passam como nome;
 * qualquer outro valor é caminho de arquivo (relativo ao cwd), lido e validado,
 * devolvido como OBJETO.
 */
export async function resolveJudgePolicyFlag(
  raw: string,
  opts: { baseDir?: string } = {},
): Promise<'default' | 'calibrated' | JudgePolicy> {
  const v = raw.trim();
  if (!v) {
    throw new CliError('--judge-policy não pode ser vazio (use default, calibrated ou um arquivo de política).', EXIT.USAGE, {
      flag: '--judge-policy',
      value: raw,
    }, {
      code: 'usage.invalid_flag_value',
      hint: 'Use `--judge-policy default`, `--judge-policy calibrated` ou `--judge-policy <policy.json>` (gerado por `judge bench fit`).',
    });
  }
  if (v === 'default' || v === 'calibrated') return v;

  const abs = path.resolve(opts.baseDir ?? process.cwd(), v);
  const r = await loadJudgePolicyFile(abs);
  if (r.ok) return r.policy;
  if (r.kind === 'unreadable') {
    throw new CliError(`--judge-policy "${v}": não consegui ler o arquivo da política (${abs}).`, EXIT.CONFIG, {
      flag: '--judge-policy',
      value: v,
      file: abs,
    }, {
      code: 'judge_policy.not_found',
      hint:
        'Use `default`, `calibrated` ou um arquivo `judge-bench-policy@1` ' +
        '(`prompt-builder judge bench fit … -o policy.json`). Nada foi executado.',
    });
  }
  if (r.kind === 'invalid_json') {
    throw new CliError(`--judge-policy "${v}": JSON inválido (${abs}): ${r.error}`, EXIT.CONFIG, {
      flag: '--judge-policy',
      value: v,
      file: abs,
    }, { code: 'judge_policy.invalid_json', hint: JUDGE_POLICY_INVALID_HINT });
  }
  throw judgePolicyCliError({ fieldPath: '--judge-policy', file: abs, issues: r.issues ?? [] });
}

/** Marca/validação de formato para mensagens de `judge bench fit`. */
export function isJudgePolicyFormat(v: unknown): v is typeof JUDGE_POLICY_FORMAT {
  return v === JUDGE_POLICY_FORMAT;
}
