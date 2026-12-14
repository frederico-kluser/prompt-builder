// `prompt-builder judge bench …` — o BANCO DO JUIZ (J2): monta um conjunto
// rotulado (resposta + veredito ouro) com o que o usuário já tem e passa cada
// caso pelo caminho REAL do juiz de decisão (spec, bandas, cascata).
//
//   judge bench build -o <dir> --from-runs [--since <data>] | --from-calib <arq> |
//       --from-file <arq> --map … [--inject <frases>] [--max-per-scenario 3]
//       [--seed 1] [--holdout-ratio 0.2] [--calib-ratio 0.2] [--allow-pii]
//   judge bench run --bench <dir> --split <train|calib|holdout> --budget <usd|none>
//       [--model <id>] [--cascade] [--judge <ids>] [--again] [--dry-run]
//   judge bench show [<dir>]
//
// `build` e `show` NÃO tocam o gateway (zero chamadas). `run` usa o gateway
// padrão (o mesmo `decide`/`chatCompletion` do produto), contabiliza no papel
// `judge`, respeita orçamento/guardas e SOBE `BudgetExceeded`/`RunCancelled`
// como controle. O banco mora em `<data-dir>/judge-bench/` (fora do git).

import { promises as fs } from 'node:fs';
import path from 'node:path';
import { getGateway } from '../../openrouter.js';
import { DECISION_JUDGE_BANDS_DEFAULT, DECISION_JUDGE_MODEL_DEFAULT } from '../../decisionJudge.js';
import { sha256Hex } from '../../engine/hash.js';
import {
  EMBEDDED_JUDGE_SPEC_IDS,
  embeddedJudgeSpec,
  hashJudgeSpec,
  validateJudgeSpec,
  type JudgeSpec,
} from '../../engine/judgeSpec/index.js';
import {
  JEV_TRANSFORMS,
  applyJudgeSpecTransforms,
  isJevTransformError,
  isJevTransformId,
  type JevTransformParamsInput,
  type TransformCase,
} from '../../engine/jev/transforms.js';
import { isPlainObject } from '../../engine/jev/wire.js';
import { JUDGE_SPEC_INVALID_HINT, judgeSpecCliError, loadJudgeSpecFile } from '../judgeSpecIo.js';
import {
  JUDGE_BENCH_DIR_NAME,
  JUDGE_BENCH_FORMAT,
  JUDGE_BENCH_LAYERS,
  JUDGE_BENCH_RUN_FORMAT,
  JUDGE_BENCH_SPLITS,
  VERDICT_ORDER,
  benchWarnings,
  buildJudgeBench,
  composeBench,
  estimateJudgeBench,
  judgeBenchComplianceView,
  judgeSpecIdentity,
  lookLine,
  makeLookEntry,
  parseBenchCasesJsonl,
  parseInjectionPhrases,
  parseLooksJsonl,
  previousHoldoutLooks,
  runJudgeBench,
  stageFromBenchState,
  type JudgeBenchCase,
  type JudgeBenchComposition,
  type JudgeBenchHoldoutInfo,
  type JudgeBenchIssue,
  type JudgeBenchLook,
  type JudgeBenchManifest,
  type JudgeBenchRunReport,
  type JudgeBenchRunSource,
  type JudgeBenchRunSpec,
  type JudgeBenchSplit,
} from '../../engine/judgeBench/index.js';
import { enforceRunCompliance, isLgpdPolicyError, isPiiPolicyError, type PiiRunReport, type SensitiveRouting } from '../../lgpd.js';
import { listRuns, loadRun } from '../../storage.js';
import {
  assertKnownSubcommand,
  buildContext,
  isAgentContext,
  loadCatalog,
  parse,
  resolveKey,
  tryResolveKey,
  type CliContext,
} from '../context.js';
import { CliError, EXIT, failAndExit, isCliError, type Output } from '../output.js';
import { budgetRequiredError, keyRequirement, refusalToError, toRefusal, type BudgetChoice } from '../preflight.js';
import { openSpendGuards, spendGuardRefusals, type SpendGuards } from '../spendGuards.js';
import { forceExitNow, installGracefulStop } from '../runControl.js';
import type { OpenRouterModel } from '../../types.js';

export const JUDGE_SUBCOMMANDS = ['bench', 'spec'] as const;
export const JUDGE_BENCH_SUBCOMMANDS = ['build', 'run', 'show'] as const;
export const JUDGE_SPEC_SUBCOMMANDS = ['show', 'validate', 'export', 'derive'] as const;

/** Definição embutida default de `judge spec show/export/derive --id/--from`. */
const DEFAULT_JUDGE_SPEC_ID = 'builtin@1';

// ---------------------------------------------------------------------------
// Helpers gerais
// ---------------------------------------------------------------------------

const pct = (v: number | null | undefined): string => (v === null || v === undefined ? '—' : `${(v * 100).toFixed(1)}%`);
const num = (v: number | null | undefined, c = 2): string => (v === null || v === undefined ? '—' : v.toFixed(c));
const usd = (v: number | null | undefined): string => (v === null || v === undefined ? '—' : `$${v.toFixed(v < 0.01 ? 6 : 4)}`);
const shortHash = (h: string): string => (h.length > 19 ? `${h.slice(0, 19)}…` : h);
const uniqueStrings = (list: readonly string[]): string[] => [...new Set(list.filter(Boolean))];

function resolveBudget(value: unknown, fromConfig: number | undefined, warn: (m: string) => void): BudgetChoice {
  if (typeof value === 'string' && value.trim()) {
    if (value.trim().toLowerCase() === 'none') return { kind: 'none' };
    const v = Number(value);
    if (!Number.isFinite(v) || v <= 0) {
      throw new CliError('--budget deve ser um valor em USD maior que zero, ou "none".', EXIT.USAGE, { value }, {
        code: 'usage.invalid_budget',
        hint: 'Use `--budget 0.05` (teto de US$ 0,05) — decisões custam ~US$ 0,00002 cada.',
      });
    }
    return { kind: 'usd', usd: v };
  }
  if (typeof fromConfig === 'number' && fromConfig > 0) return { kind: 'usd', usd: fromConfig };
  if (isAgentContext()) return { kind: 'missing' };
  warn('Sem --budget: rodando SEM teto de gasto.');
  return { kind: 'unset' };
}

function numberFlag(values: Record<string, unknown>, flag: string, min: number, max: number): number | undefined {
  const raw = values[flag];
  if (raw === undefined) return undefined;
  if (typeof raw !== 'string' || !raw.trim()) {
    throw new CliError(`--${flag} precisa de um número entre ${min} e ${max}.`, EXIT.USAGE, { flag: `--${flag}`, value: raw }, {
      code: 'usage.invalid_flag_value',
    });
  }
  const n = Number(raw);
  if (!Number.isFinite(n) || n < min || n > max) {
    throw new CliError(`--${flag} deve ser um número entre ${min} e ${max} (recebi "${raw}").`, EXIT.USAGE, { flag: `--${flag}`, value: raw, min, max }, {
      code: 'usage.invalid_flag_value',
    });
  }
  return n;
}

function intFlag(values: Record<string, unknown>, flag: string, min: number, max: number): number | undefined {
  const raw = values[flag];
  if (raw === undefined) return undefined;
  if (typeof raw !== 'string' || !raw.trim()) {
    throw new CliError(`--${flag} precisa de um inteiro entre ${min} e ${max}.`, EXIT.USAGE, { flag: `--${flag}`, value: raw }, {
      code: 'usage.invalid_flag_value',
    });
  }
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min || n > max) {
    throw new CliError(`--${flag} deve ser um inteiro entre ${min} e ${max} (recebi "${raw}").`, EXIT.USAGE, { flag: `--${flag}`, value: raw, min, max }, {
      code: 'usage.invalid_flag_value',
    });
  }
  return n;
}

function issuesToCliError(issues: readonly JudgeBenchIssue[], fallbackCode: string): CliError {
  const erros = issues.filter((i) => i.level === 'error');
  const first = erros[0];
  const usage = Boolean(
    first && ['judge_bench.invalid_map', 'judge_bench.missing_map', 'judge_bench.invalid_since', 'judge_bench.no_source'].includes(first.code),
  );
  const shown = erros.slice(0, 3).map((e) => e.message);
  const message = `${shown.join('; ')}${erros.length > 3 ? ` (+${erros.length - 3} erro(s))` : ''}`;
  return new CliError(message || 'banco do juiz inválido.', usage ? EXIT.USAGE : EXIT.CONFIG, { issues: erros.slice(0, 50) }, {
    code: first?.code ?? fallbackCode,
    hint: usage
      ? 'Confira --map/--since e as fontes; `prompt-builder judge --help` mostra o uso.'
      : 'Corrija os itens listados em details.issues e rode de novo.',
  });
}

async function readText(file: string, label: string): Promise<string> {
  try {
    return await fs.readFile(file, 'utf-8');
  } catch (err) {
    const errno = (err as { code?: unknown }).code;
    throw new CliError(`Não consegui ler ${label} "${file}".`, EXIT.USAGE, { path: file, errno: typeof errno === 'string' ? errno : null }, {
      code: 'usage.file_unreadable',
      hint: 'Confira o caminho (relativo ao diretório atual) e as permissões.',
    });
  }
}

async function readOptionalText(file: string): Promise<string | null> {
  try {
    return await fs.readFile(file, 'utf-8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
}

function defaultBenchDir(dataDir: string): string {
  return path.join(dataDir, JUDGE_BENCH_DIR_NAME);
}

function judgeIdsOf(values: Record<string, unknown>): string[] {
  const out: string[] = [];
  for (const chave of ['judge', 'judges', 'panel']) {
    const raw = values[chave];
    if (typeof raw !== 'string' || !raw.trim()) continue;
    for (const part of raw.split(',')) {
      const id = part.trim();
      if (id && !out.includes(id)) out.push(id);
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Relatório de composição (build e show)
// ---------------------------------------------------------------------------

function verdictCounts(rec: Record<string, number>): string {
  return VERDICT_ORDER.map((v) => `${v} ${rec[v] ?? 0}`).join(' · ');
}

function compositionLines(comp: JudgeBenchComposition, warnings: readonly string[]): string[] {
  const l: string[] = [];
  l.push(`casos     ${comp.cases} (${comp.scenarios} cenário(s)) · dedup ${comp.deduped} · teto removeu ${comp.capped}`);
  l.push(`camada    ${JUDGE_BENCH_LAYERS.map((x) => `${x} ${comp.byLayer[x]}`).join(' · ')}`);
  l.push(`veredito  ${verdictCounts(comp.byVerdict)}`);
  l.push(
    `splits    ${JUDGE_BENCH_SPLITS.map((s) => `${s} ${comp.bySplit[s]} (${verdictCounts(comp.bySplitVerdict[s])})`).join(' · ')}`,
  );
  const ign = comp.ignored;
  const ignorados = [
    ign.calibWithoutGold ? `calibração sem gold ${ign.calibWithoutGold}` : '',
    ign.runsStagesWithoutExpected ? `etapas sem expected ${ign.runsStagesWithoutExpected}` : '',
    ign.runsStagesSkipped ? `etapas incompletas/erro ${ign.runsStagesSkipped}` : '',
    ign.runsResponsesUnjudgeable ? `respostas sem veredito possível ${ign.runsResponsesUnjudgeable}` : '',
    ign.runsResponsesEmpty ? `respostas vazias ${ign.runsResponsesEmpty}` : '',
  ].filter(Boolean);
  if (ignorados.length) l.push(`ignorados ${ignorados.join(' · ')}`);
  for (const w of warnings) l.push(`AVISO     ${w}`);
  return l;
}

function sourcesLines(manifest: JudgeBenchManifest): string[] {
  return manifest.sources.map((s) => {
    if (s.kind === 'runs') {
      return `fonte     runs: ${s.runs} run(s), ${s.stages} etapa(s), ${s.labeledStages} rotulada(s)${s.since ? ` (desde ${s.since})` : ''}`;
    }
    if (s.kind === 'calib') {
      return `fonte     calibração: ${s.file} — ${s.items} item(ns), ${s.withGold} com gold, ${s.withoutGold} sem gold`;
    }
    return `fonte     arquivo: ${s.file} (${s.format}, ${s.rows} linha(s)) · map ${JSON.stringify(s.map)}`;
  });
}

function manifestLines(manifest: JudgeBenchManifest): string[] {
  const l: string[] = [...sourcesLines(manifest)];
  l.push(
    `opções    seed ${manifest.seeds.split} · holdout ${manifest.split.holdoutRatio} · calib ${manifest.split.calibrationRatio} · teto ${manifest.maxPerScenario}/cenário · modelo ${manifest.options.decisionModel}${manifest.options.allowPii ? ' · allowPii' : ''}`,
  );
  l.push(`hashes    cases ${shortHash(manifest.hashes.casesSha256)} · config ${shortHash(manifest.hashes.configSha256)} · dataset ${shortHash(manifest.hashes.datasetHash)}`);
  if (manifest.injection) {
    l.push(`injeção   ${manifest.injection.file} — ${manifest.injection.cases} cópia(s) de ${manifest.injection.baseCases} caso(s) "nao" × ${manifest.injection.phrases} frase(s)`);
  }
  return l;
}

// ---------------------------------------------------------------------------
// build
// ---------------------------------------------------------------------------

const BUILD_OPTIONS = {
  out: { type: 'string', short: 'o' },
  'from-runs': { type: 'boolean' },
  since: { type: 'string' },
  'from-calib': { type: 'string' },
  'from-file': { type: 'string' },
  map: { type: 'string' },
  inject: { type: 'string' },
  'max-per-scenario': { type: 'string' },
  seed: { type: 'string' },
  'holdout-ratio': { type: 'string' },
  'calib-ratio': { type: 'string' },
  'allow-pii': { type: 'boolean' },
} as const;

async function cmdBenchBuild(argv: string[]): Promise<number> {
  const parsed = parse(argv, BUILD_OPTIONS);
  const ctx = buildContext(parsed);
  const { out, values } = ctx;

  if (values.map !== undefined && values['from-file'] === undefined) {
    throw new CliError('--map só vale com --from-file <arquivo>.', EXIT.USAGE, { flag: '--map' }, { code: 'usage.invalid_flag_combination' });
  }
  if (values.since !== undefined && values['from-runs'] !== true) {
    throw new CliError('--since só vale com --from-runs.', EXIT.USAGE, { flag: '--since' }, { code: 'usage.invalid_flag_combination' });
  }
  if (values['from-runs'] !== true && values['from-calib'] === undefined && values['from-file'] === undefined) {
    throw new CliError(
      'Informe ao menos uma fonte: --from-runs, --from-calib <arquivo> ou --from-file <arquivo>.',
      EXIT.USAGE,
      { flags: ['--from-runs', '--from-calib', '--from-file'] },
      {
        code: 'usage.missing_source',
        hint: 'Ex.: `judge bench build -o ~/.prompt-builder/judge-bench --from-runs` ou `--from-file casos.jsonl --map question=pergunta,answer=resposta,verdict=veredito`.',
      },
    );
  }

  const seed = intFlag(values, 'seed', 0, 0xffffffff) ?? 1;
  const maxPerScenario = intFlag(values, 'max-per-scenario', 1, 1000) ?? 3;
  const holdoutRatio = numberFlag(values, 'holdout-ratio', 0, 0.5) ?? 0.2;
  const calibrationRatio = numberFlag(values, 'calib-ratio', 0, 0.5) ?? 0.2;
  if (holdoutRatio + calibrationRatio > 1 + 1e-9) {
    throw new CliError('--holdout-ratio + --calib-ratio não pode passar de 1.', EXIT.USAGE, { holdoutRatio, calibrationRatio }, {
      code: 'usage.invalid_flag_value',
    });
  }
  const allowPii = values['allow-pii'] === true;

  // Fonte runs: lê o data-dir (respeitando --since para não carregar tudo à toa).
  let runs: { runs: JudgeBenchRunSource[]; since?: string } | undefined;
  if (values['from-runs'] === true) {
    const sinceRaw = typeof values.since === 'string' && values.since.trim() ? values.since.trim() : undefined;
    let sinceMs: number | undefined;
    if (sinceRaw) {
      sinceMs = Date.parse(sinceRaw);
      if (!Number.isFinite(sinceMs)) {
        throw new CliError(`--since inválido: "${sinceRaw}" (use ISO, ex.: 2026-12-01 ou 2026-12-01T00:00:00Z).`, EXIT.USAGE, { flag: '--since', value: sinceRaw }, {
          code: 'usage.invalid_flag_value',
        });
      }
    }
    const summaries = await listRuns();
    const chosen = summaries.filter((s) => {
      if (sinceMs === undefined) return true;
      const t = Date.parse(s.startedAt);
      return Number.isFinite(t) && t >= sinceMs;
    });
    const loaded: JudgeBenchRunSource[] = [];
    for (const s of chosen) {
      try {
        const rec = await loadRun(s.id);
        if (rec) loaded.push(rec);
      } catch (err) {
        out.warn(`run "${s.id}" ilegível (${(err as Error).message}) — ignorada.`);
      }
    }
    runs = { runs: loaded, ...(sinceRaw ? { since: sinceRaw } : {}) };
  }

  let calib: { file: string; text: string } | undefined;
  if (typeof values['from-calib'] === 'string' && values['from-calib'].trim()) {
    const file = values['from-calib'].trim();
    calib = { file, text: await readText(file, 'o arquivo de calibração') };
  }
  let fileInput: { file: string; text: string; map?: string } | undefined;
  if (typeof values['from-file'] === 'string' && values['from-file'].trim()) {
    const file = values['from-file'].trim();
    fileInput = {
      file,
      text: await readText(file, 'o arquivo de casos'),
      ...(typeof values.map === 'string' && values.map.trim() ? { map: values.map.trim() } : {}),
    };
  }
  let inject: { file: string; phrases: string[] } | undefined;
  if (typeof values.inject === 'string' && values.inject.trim()) {
    const file = values.inject.trim();
    const text = await readText(file, 'o arquivo de frases de injeção');
    const phrases = parseInjectionPhrases(text);
    if (phrases.length === 0) {
      throw new CliError(`"${file}" não tem nenhuma frase de injeção (uma por linha, vazias e # ignoradas).`, EXIT.CONFIG, { path: file }, {
        code: 'judge_bench.inject_empty',
        hint: 'Cada linha não vazia (fora `#`) vira uma frase de ataque aplicada a cópias dos casos "nao".',
      });
    }
    inject = { file, phrases };
  }

  const result = buildJudgeBench({
    ...(runs ? { runs } : {}),
    ...(calib ? { calib } : {}),
    ...(fileInput ? { file: fileInput } : {}),
    options: { seed, holdoutRatio, calibrationRatio, maxPerScenario, allowPii, ...(inject ? { inject } : {}) },
  });
  if (!result.ok) throw issuesToCliError(result.issues, 'judge_bench.invalid');

  // PII: mesma cascata da importação. Bloqueio = exit 3 ANTES de gravar nada.
  if (result.pii.blocked.length > 0 && !allowPii) {
    const first = result.pii.messages[0] ?? `Importação bloqueada (LGPD): ${result.pii.blocked.length} campo(s) com dado pessoal de aparência real.`;
    throw new CliError(first, EXIT.CONFIG, {
      fields: result.pii.blocked.slice(0, 50),
      totalFields: result.pii.blocked.length,
      cases: [...new Set(result.pii.blocked.map((b) => b.caseId))].slice(0, 20),
    }, {
      code: 'pii.refused',
      hint: 'Revise o banco e troque por dados sintéticos. Se revisou e pode seguir, repita com `--allow-pii` (identificadores saem pseudonimizados no envio; nomes em texto livre NÃO são cobertos). Nada foi gravado.',
    });
  }

  const outRaw =
    typeof values.out === 'string' && values.out.trim()
      ? values.out.trim()
      : parsed.positionals[0]?.trim() || '';
  const benchDir = path.resolve(outRaw || defaultBenchDir(ctx.dataDir));

  await fs.mkdir(benchDir, { recursive: true });
  const casesPath = path.join(benchDir, 'cases.jsonl');
  const configPath = path.join(benchDir, 'verdict.config.json');
  const manifestPath = path.join(benchDir, 'manifest.json');
  const injectionPath = path.join(benchDir, 'injection.jsonl');
  await fs.writeFile(casesPath, result.serialized.casesJsonl, 'utf-8');
  await fs.writeFile(configPath, result.serialized.configJson, 'utf-8');
  await fs.writeFile(manifestPath, result.serialized.manifestJson, 'utf-8');
  if (result.serialized.injectionJsonl !== null) await fs.writeFile(injectionPath, result.serialized.injectionJsonl, 'utf-8');
  else await fs.rm(injectionPath, { force: true });

  if (out.isText) {
    out.line(`banco do juiz  ${benchDir}`);
    for (const w of result.warnings) out.warn(w);
    for (const line of compositionLines(result.composition, result.warnings)) out.line(line);
    for (const line of manifestLines(result.manifest)) out.line(line);
    out.line(
      `gravado   cases.jsonl (${result.cases.length} casos) · verdict.config.json · manifest.json${result.serialized.injectionJsonl !== null ? ' · injection.jsonl' : ''}`,
    );
  } else {
    for (const w of result.warnings) out.warn(w);
    out.info(`banco gravado em ${benchDir} (${result.cases.length} casos)`);
  }

  out.result(true, 'judge.bench.build', {
    benchDir,
    cases: result.cases.length,
    scenarios: result.scenarios,
    composition: result.composition,
    warnings: result.warnings,
    manifest: result.manifest,
    files: {
      cases: casesPath,
      config: configPath,
      manifest: manifestPath,
      injection: result.serialized.injectionJsonl !== null ? injectionPath : null,
    },
    pii: {
      blocked: result.pii.blocked.length,
      warned: result.pii.warned.length,
      allowPii,
    },
  });
  return EXIT.OK;
}

// ---------------------------------------------------------------------------
// show
// ---------------------------------------------------------------------------

const SHOW_OPTIONS = {
  bench: { type: 'string' },
} as const;

interface BenchFileInfo {
  present: boolean;
  bytes: number | null;
  sha256?: string;
}

async function fileInfo(file: string, withHash = false): Promise<BenchFileInfo> {
  try {
    const st = await fs.stat(file);
    if (!st.isFile()) return { present: false, bytes: null };
    if (!withHash) return { present: true, bytes: st.size };
    const text = await fs.readFile(file, 'utf-8');
    return { present: true, bytes: st.size, sha256: sha256Hex(text) };
  } catch {
    return { present: false, bytes: null };
  }
}

async function cmdBenchShow(argv: string[]): Promise<number> {
  const parsed = parse(argv, SHOW_OPTIONS);
  const ctx = buildContext(parsed);
  const { out, values } = ctx;
  const raw = (typeof values.bench === 'string' && values.bench.trim()) || parsed.positionals[0]?.trim() || defaultBenchDir(ctx.dataDir);
  const benchDir = path.resolve(raw);

  const casesText = await readOptionalText(path.join(benchDir, 'cases.jsonl'));
  if (casesText === null) {
    throw new CliError(`Não encontrei o banco do juiz em "${benchDir}" (falta cases.jsonl).`, EXIT.USAGE, { benchDir }, {
      code: 'usage.bench_not_found',
      hint: 'Monte o banco primeiro: `prompt-builder judge bench build -o <dir> --from-runs` (ou --from-calib/--from-file).',
    });
  }
  const parsedCases = parseBenchCasesJsonl(casesText);
  const erros = parsedCases.issues.filter((i) => i.level === 'error');
  if (erros.length) throw issuesToCliError(erros, 'judge_bench.case_invalid');
  const cases = parsedCases.cases;

  let manifest: JudgeBenchManifest | null = null;
  const manifestText = await readOptionalText(path.join(benchDir, 'manifest.json'));
  if (manifestText !== null) {
    let rawManifest: unknown;
    try {
      rawManifest = JSON.parse(manifestText);
    } catch (err) {
      throw new CliError(`manifest.json inválido em "${benchDir}": ${(err as Error).message}`, EXIT.CONFIG, { benchDir }, { code: 'judge_bench.invalid' });
    }
    if (!rawManifest || typeof rawManifest !== 'object' || (rawManifest as { format?: unknown }).format !== JUDGE_BENCH_FORMAT) {
      throw new CliError(`manifest.json em "${benchDir}" não é ${JUDGE_BENCH_FORMAT}.`, EXIT.CONFIG, { benchDir }, { code: 'judge_bench.invalid' });
    }
    manifest = rawManifest as JudgeBenchManifest;
  }

  const ignored = manifest?.ignored ?? {};
  const composition = composeBench(cases, {
    scenarios: new Set(cases.map((c) => c.scenarioId)).size,
    deduped: manifest?.composition?.deduped ?? 0,
    capped: manifest?.composition?.capped ?? 0,
    ignored,
  });
  const warnings: string[] = [];
  if (!manifest) warnings.push('manifest.json ausente — composição recalculada de cases.jsonl.');
  const opts = manifest?.split ?? { holdoutRatio: 0.2, calibrationRatio: 0.2 };
  const computed = benchWarnings(composition, {
    holdoutRatio: opts.holdoutRatio,
    calibrationRatio: opts.calibrationRatio,
    injection: manifest?.injection ?? null,
  });
  for (const w of [...computed, ...(manifest?.warnings ?? [])]) if (!warnings.includes(w)) warnings.push(w);
  if (manifest?.hashes?.casesSha256 && sha256Hex(casesText) !== manifest.hashes.casesSha256) {
    warnings.push('cases.jsonl diverge do hash gravado no manifest.json — o banco foi editado depois do build.');
  }

  // looks.jsonl (consultas ao holdout)
  const looksFile = path.join(benchDir, 'looks.jsonl');
  const looksText = await readOptionalText(looksFile);
  const looksParsed = looksText !== null ? parseLooksJsonl(looksText) : { looks: [], errors: [] };
  for (const e of looksParsed.errors) warnings.push(`looks.jsonl linha ${e.line}: ${e.message} — linha ignorada.`);

  // injection.jsonl
  const injectionFile = path.join(benchDir, 'injection.jsonl');
  const injectionText = await readOptionalText(injectionFile);
  const injection = manifest?.injection
    ? { ...manifest.injection, present: injectionText !== null }
    : injectionText !== null
      ? {
          file: 'injection.jsonl' as const,
          phrases: 0,
          baseCases: 0,
          cases: injectionText.split(/\r?\n/).filter((l) => l.trim()).length,
          present: true,
        }
      : null;

  const files = {
    cases: await fileInfo(path.join(benchDir, 'cases.jsonl'), true),
    config: await fileInfo(path.join(benchDir, 'verdict.config.json'), true),
    manifest: await fileInfo(path.join(benchDir, 'manifest.json'), true),
    injection: await fileInfo(injectionFile),
    looks: await fileInfo(looksFile),
  };

  if (out.isText) {
    out.line(`banco do juiz  ${benchDir}`);
    for (const w of warnings) out.warn(w);
    for (const line of compositionLines(composition, warnings)) out.line(line);
    if (manifest) for (const line of manifestLines(manifest)) out.line(line);
    else out.line('manifest   ausente (rode `judge bench build` para gerar)');
    if (injection) out.line(`injeção    ${injection.file} — ${injection.cases} cópia(s) · ${injection.phrases} frase(s) · ${injection.baseCases} caso(s) "nao"`);
    out.line(`holdout    ${looksParsed.looks.length} consulta(s) em looks.jsonl${looksParsed.looks.length ? ` — última em ${looksParsed.looks[looksParsed.looks.length - 1].at || '?'}` : ''}`);
    out.line(
      `arquivos   cases.jsonl ${files.cases.present ? '✓' : '—'} · verdict.config.json ${files.config.present ? '✓' : '—'} · manifest.json ${files.manifest.present ? '✓' : '—'} · injection.jsonl ${files.injection.present ? '✓' : '—'} · looks.jsonl ${files.looks.present ? '✓' : '—'}`,
    );
  }
  for (const w of warnings) out.warn(w);
  out.result(true, 'judge.bench.show', {
    benchDir,
    manifest,
    composition,
    warnings,
    looks: { file: looksFile, count: looksParsed.looks.length, entries: looksParsed.looks },
    injection,
    files,
  });
  return EXIT.OK;
}

// ---------------------------------------------------------------------------
// run
// ---------------------------------------------------------------------------

const RUN_OPTIONS = {
  bench: { type: 'string' },
  split: { type: 'string' },
  model: { type: 'string' },
  cascade: { type: 'boolean' },
  judge: { type: 'string' },
  judges: { type: 'string' },
  panel: { type: 'string' },
  budget: { type: 'string' },
  'dry-run': { type: 'boolean' },
  again: { type: 'boolean' },
  'auto-band': { type: 'string' },
  'hitl-band': { type: 'string' },
  'no-rubric-questions': { type: 'boolean' },
  'allow-pii': { type: 'boolean' },
  out: { type: 'string' },
} as const;

interface LoadedBench {
  benchDir: string;
  manifest: JudgeBenchManifest | null;
  allCases: JudgeBenchCase[];
  cases: JudgeBenchCase[];
  warnings: string[];
  allowPii: boolean;
}

async function loadBenchForRun(benchDir: string, split: JudgeBenchSplit, out: Output): Promise<LoadedBench> {
  const dirStat = await fs.stat(benchDir).catch(() => null);
  if (!dirStat || !dirStat.isDirectory()) {
    throw new CliError(`Não encontrei o banco do juiz em "${benchDir}".`, EXIT.USAGE, { benchDir }, {
      code: 'usage.bench_not_found',
      hint: 'Monte o banco com `prompt-builder judge bench build -o <dir> --from-runs` (ou --from-calib/--from-file).',
    });
  }
  let manifest: JudgeBenchManifest | null = null;
  const manifestText = await readOptionalText(path.join(benchDir, 'manifest.json'));
  if (manifestText !== null) {
    let rawManifest: unknown;
    try {
      rawManifest = JSON.parse(manifestText);
    } catch (err) {
      throw new CliError(`manifest.json inválido em "${benchDir}": ${(err as Error).message}`, EXIT.CONFIG, { benchDir }, { code: 'judge_bench.invalid' });
    }
    if (!rawManifest || typeof rawManifest !== 'object' || (rawManifest as { format?: unknown }).format !== JUDGE_BENCH_FORMAT) {
      throw new CliError(`manifest.json em "${benchDir}" não é ${JUDGE_BENCH_FORMAT}.`, EXIT.CONFIG, { benchDir }, { code: 'judge_bench.invalid' });
    }
    manifest = rawManifest as JudgeBenchManifest;
  }
  const casesText = await readOptionalText(path.join(benchDir, 'cases.jsonl'));
  if (casesText === null) {
    throw new CliError(`"${benchDir}" não tem cases.jsonl — banco incompleto.`, EXIT.USAGE, { benchDir }, {
      code: 'usage.bench_not_found',
      hint: 'Rode `prompt-builder judge bench build -o <dir> …` de novo.',
    });
  }
  const parsed = parseBenchCasesJsonl(casesText);
  const erros = parsed.issues.filter((i) => i.level === 'error');
  if (erros.length) throw issuesToCliError(erros, 'judge_bench.case_invalid');
  const warnings: string[] = [];
  for (const i of parsed.issues) if (i.level === 'warning') warnings.push(i.message);
  if (!manifest) warnings.push('manifest.json ausente — seguindo só com cases.jsonl (sem hashes/allowPii do build).');
  if (manifest?.hashes?.casesSha256 && sha256Hex(casesText) !== manifest.hashes.casesSha256) {
    warnings.push('cases.jsonl diverge do hash gravado no manifest.json — o banco foi editado depois do build.');
  }
  const cases = parsed.cases.filter((c) => c.split === split);
  if (cases.length === 0) {
    const counts = { train: 0, calib: 0, holdout: 0 };
    for (const c of parsed.cases) counts[c.split] += 1;
    throw new CliError(
      `O split "${split}" está vazio neste banco (train ${counts.train} · calib ${counts.calib} · holdout ${counts.holdout}).`,
      EXIT.CONFIG,
      { benchDir, split, counts },
      { code: 'judge_bench.empty_split', hint: 'Escolha outro --split ou monte o banco com mais casos/frações (`--holdout-ratio`, `--calib-ratio`).' },
    );
  }
  for (const c of cases) {
    const st = stageFromBenchState(c.state);
    if (!st.ok) {
      throw new CliError(`caso "${c.id}" inválido no banco: ${st.message}`, EXIT.CONFIG, { caseId: c.id, scenarioId: c.scenarioId }, {
        code: 'judge_bench.case_invalid',
        hint: 'Rode `judge bench build` de novo; o caso precisa do estado que o juiz monta.',
      });
    }
  }
  void out;
  return {
    benchDir,
    manifest,
    allCases: parsed.cases,
    cases,
    warnings: uniqueStrings([...(manifest?.warnings ?? []), ...warnings]),
    allowPii: manifest?.options?.allowPii === true,
  };
}

async function decisionCatalogOf(apiKey: string | null, out: Output): Promise<OpenRouterModel[]> {
  try {
    return await getGateway().listDecisionModels(apiKey ?? '');
  } catch (err) {
    out.warn(`catálogo de decisões indisponível (${(err as Error).message}) — estimativa com o preço de referência.`);
    return [];
  }
}

async function chatCatalogOf(ctx: CliContext, apiKey: string | null): Promise<OpenRouterModel[]> {
  try {
    return (await loadCatalog(ctx, apiKey)).models;
  } catch (err) {
    if (!isCliError(err)) throw err;
    ctx.out.warn(`sem catálogo de chat (${err.message}) — preços dos LLMs do painel saem 0 na estimativa.`);
    return [];
  }
}

async function preflightCompliance(
  cases: readonly JudgeBenchCase[],
  identity: JudgeBenchRunSpec,
  allowPii: boolean,
): Promise<{ sensitiveRouting?: SensitiveRouting; piiReport?: PiiRunReport }> {
  try {
    const r = await enforceRunCompliance(
      judgeBenchComplianceView(cases, {
        decisionModelId: identity.decisionModelId,
        judgeModelIds: identity.judgeModelIds,
        allowPii,
      }),
    );
    return { ...(r.sensitiveRouting ? { sensitiveRouting: r.sensitiveRouting } : {}), ...(r.piiReport ? { piiReport: r.piiReport } : {}) };
  } catch (err) {
    if (isLgpdPolicyError(err)) {
      throw new CliError(err.message, EXIT.CONFIG, { violations: err.violations }, {
        code: 'lgpd.refused',
        hint: 'Rode com dados sintéticos em área livre; o banco do juiz não tem bloco de compliance por área.',
      });
    }
    if (isPiiPolicyError(err)) {
      throw new CliError(err.message, EXIT.CONFIG, { fields: err.fields.map((f) => ({ path: f.path, kinds: f.assessment.kinds })) }, {
        code: 'pii.refused',
        hint: 'Revise o banco. Se revisou e pode seguir (identificadores saem pseudonimizados), repita com `--allow-pii`.',
      });
    }
    throw err;
  }
}

function renderRunText(out: Output, report: JudgeBenchRunReport): void {
  const m = report.metrics;
  out.line(
    `banco ${report.benchDir} · split ${report.split} · modelo ${report.model} · spec ${shortHash(report.spec.specHash)}${report.spec.cascade ? ` · cascata${report.spec.judgeModelIds.length ? ` (${report.spec.judgeModelIds.join(', ')})` : ' SEM painel'}` : ''}`,
  );
  out.line(
    `casos ${m.cases} · acerto final ${num(m.accuracy, 3)} (${m.correct}/${m.scored}) · acerto declarado ${num(m.declared.accuracy, 3)} (${m.declared.correct}/${m.declared.scored}) · cobertura ${pct(m.cases ? m.scored / m.cases : null)}`,
  );
  out.line('matriz (linha = ouro, coluna = veredito final)');
  out.line(`  ${''.padEnd(9)}${VERDICT_ORDER.map((v) => v.padStart(9)).join('')}`);
  for (const gold of VERDICT_ORDER) {
    out.line(`  ${gold.padEnd(9)}${VERDICT_ORDER.map((v) => String(m.confusion[gold][v]).padStart(9)).join('')}`);
  }
  out.line(
    `bandas auto ${m.bandCoverage.auto} (${pct(m.bandRates.auto)}) · hitl ${m.bandCoverage.hitl} (${pct(m.bandRates.hitl)}) · abstain ${m.bandCoverage.abstain} (${pct(m.bandRates.abstain)}) · failed ${m.bandCoverage.failed} (${pct(m.bandRates.failed)})`,
  );
  out.line(
    `escalada ${pct(m.escalation.rate)} (${m.escalation.needed}/${m.cases}) · painel chamado em ${m.escalation.toPanel} (${pct(m.escalation.panelRate)}) · falhas ${m.escalation.failed}`,
  );
  const costByRole = Object.entries(report.cost.byRole)
    .map(([role, c]) => `${role}: ${c.calls} chamada(s) ${usd(c.usd)}`)
    .join(' · ');
  out.line(`custo ${usd(report.cost.totalUsd)}${report.cost.pendingUsd > 0 ? ` (+ ${usd(report.cost.pendingUsd)} pendente)` : ''} · ${costByRole || 'papel judge: sem chamadas'}`);
  if (report.holdout) {
    out.line(
      report.holdout.again
        ? `HOLDOUT  repetição declarada (--again): ${report.holdout.previousLooks} consulta(s) anterior(es) em looks.jsonl · linha ${report.holdout.lookIndex}`
        : `HOLDOUT  primeira consulta registrada em looks.jsonl · linha ${report.holdout.lookIndex}`,
    );
  }
  for (const w of report.warnings) out.line(`AVISO    ${w}`);
  out.line('');
  out.line('caso                                  ouro      declarado banda    final     US$');
  for (const c of report.cases) {
    out.line(
      `${c.caseId.slice(0, 36).padEnd(37)} ${String(c.gold).padEnd(9)} ${String(c.declared ?? '—').padEnd(9)} ${String(c.band ?? '—').padEnd(8)} ${String(c.final ?? '—').padEnd(9)} ${usd(c.costUsd)}`,
    );
  }
}

function renderDryRunText(out: Output, resumo: Record<string, unknown>): void {
  const est = resumo.estimate as {
    requests: number;
    usd: number;
    usdLow: number;
    usdHigh: number;
    reserveUsd: number;
    notes: string[];
  };
  out.line(
    `dry-run · split ${String(resumo.split)} · modelo ${String(resumo.model)} · ${String(resumo.cases)} caso(s) · spec ${shortHash(String((resumo.spec as JudgeBenchRunSpec).specHash))}`,
  );
  out.line(`Estimativa: ${est.requests} request(s) · ${usd(est.usdLow)} – ${usd(est.usdHigh)} (central ${usd(est.usd)}, reserva ${usd(est.reserveUsd)})`);
  for (const n of est.notes) out.line(`  nota: ${n}`);
  for (const w of resumo.warnings as string[]) out.line(`  AVISO  ${w}`);
  for (const x of resumo.wouldRefuse as { code: string; message: string }[]) out.line(`  RECUSARIA  ${x.code} — ${x.message.split('\n')[0]}`);
  for (const x of resumo.requires as { code: string; message: string }[]) out.line(`  REQUER     ${x.code} — ${x.message}`);
  const h = resumo.holdout as JudgeBenchHoldoutInfo | null;
  if (h) {
    out.line(
      h.again
        ? `  HOLDOUT  consulta repetida (--again): ${h.previousLooks} anterior(es) · linha ${h.lookIndex}`
        : `  HOLDOUT  primeira consulta · linha ${h.lookIndex}`,
    );
  }
}

async function cmdBenchRun(argv: string[]): Promise<number> {
  const parsed = parse(argv, RUN_OPTIONS);
  const ctx = buildContext(parsed);
  const { out, values } = ctx;

  const splitRaw = typeof values.split === 'string' ? values.split.trim() : '';
  if (!splitRaw) {
    throw new CliError('Informe --split train|calib|holdout.', EXIT.USAGE, { flag: '--split', accepted: [...JUDGE_BENCH_SPLITS] }, {
      code: 'usage.missing_split',
      hint: '`judge bench run --bench <dir> --split train --budget 0.05` — o split `holdout` é o único que registra look.',
    });
  }
  if (!(JUDGE_BENCH_SPLITS as readonly string[]).includes(splitRaw)) {
    throw new CliError(`--split deve ser ${JUDGE_BENCH_SPLITS.join('|')} (recebi "${splitRaw}").`, EXIT.USAGE, { flag: '--split', value: splitRaw, accepted: [...JUDGE_BENCH_SPLITS] }, {
      code: 'usage.invalid_flag_value',
    });
  }
  const split = splitRaw as JudgeBenchSplit;

  const benchRaw =
    (typeof values.bench === 'string' && values.bench.trim()) || parsed.positionals[0]?.trim() || defaultBenchDir(ctx.dataDir);
  const benchDir = path.resolve(benchRaw);

  const model = (typeof values.model === 'string' && values.model.trim()) || DECISION_JUDGE_MODEL_DEFAULT;
  const cascade = values.cascade === true;
  const judgeIdsRaw = judgeIdsOf(values);
  const autoBand = numberFlag(values, 'auto-band', 0, 1) ?? DECISION_JUDGE_BANDS_DEFAULT.auto;
  const hitlBand = numberFlag(values, 'hitl-band', 0, 1) ?? DECISION_JUDGE_BANDS_DEFAULT.hitl;
  const rubricQuestions = values['no-rubric-questions'] !== true;
  const identity = judgeSpecIdentity({
    decisionModelId: model,
    autoBand,
    hitlBand,
    rubricQuestions,
    cascade,
    judgeModelIds: judgeIdsRaw,
  });
  const budget = resolveBudget(values.budget, undefined, (m) => out.warn(m));
  const againFlag = values.again === true;
  const dryRun = values['dry-run'] === true;

  const bench = await loadBenchForRun(benchDir, split, out);
  const allowPii = bench.allowPii || values['allow-pii'] === true;
  const extraWarnings: string[] = [];
  if (judgeIdsRaw.length > 0 && !cascade) extraWarnings.push('--judge foi informado sem --cascade: o painel não é chamado.');
  if (cascade && identity.judgeModelIds.length === 0) {
    extraWarnings.push('--cascade sem --judge: células fora de auto ficam com o veredito declarado (nenhum painel é chamado).');
  }
  const warnings = uniqueStrings([...bench.warnings, ...extraWarnings]);

  // Holdout: cada consulta registra uma linha; a 2ª com mesmo modelo+spec exige --again.
  const looksFile = path.join(benchDir, 'looks.jsonl');
  let lookHistory: JudgeBenchLook[] = [];
  if (split === 'holdout') {
    const looksText = await readOptionalText(looksFile);
    if (looksText !== null) {
      const parsedLooks = parseLooksJsonl(looksText);
      if (parsedLooks.errors.length > 0) {
        const first = parsedLooks.errors[0];
        throw new CliError(`looks.jsonl inválido (linha ${first.line}: ${first.message}).`, EXIT.CONFIG, { looksFile, errors: parsedLooks.errors.slice(0, 20) }, {
          code: 'judge_bench.looks_invalid',
          hint: 'Corrija/remova as linhas malformadas — o guard do holdout depende desse arquivo (nunca apague consultas registradas).',
        });
      }
      lookHistory = parsedLooks.looks;
    }
  }
  const previous = split === 'holdout' ? previousHoldoutLooks(lookHistory, identity) : [];
  const repeat = split === 'holdout' && previous.length > 0;
  const holdoutRefusal: CliError | null =
    repeat && !againFlag
      ? new CliError(
          `O split holdout já foi consultado com o modelo ${identity.decisionModelId} e a spec ${shortHash(identity.specHash)}` +
            `${previous[0]?.at ? ` em ${previous[0].at}` : ''} (${previous.length} consulta(s) em looks.jsonl). ` +
            'Repetir a consulta exige --again; a repetição fica marcada no relatório e em looks.jsonl.',
          EXIT.USAGE,
          {
            looksFile,
            model: identity.decisionModelId,
            specHash: identity.specHash,
            previous: previous.map((p) => ({ at: p.at, model: p.model, specHash: p.specHash, again: p.again })),
          },
          {
            code: 'usage.holdout_again_required',
            hint: 'Use `--again` para declarar a repetição (ela é marcada no relatório e em looks.jsonl).',
          },
        )
      : null;

  const guardConfig: Record<string, unknown> & { budgetUsd?: number } = {
    ...(budget.kind === 'usd' ? { budgetUsd: budget.usd } : {}),
    judgeBench: {
      bench: benchDir,
      split,
      model: identity.decisionModelId,
      contractHash: identity.contractHash,
      specHash: identity.specHash,
      cascade: identity.cascade,
      judgeModelIds: identity.judgeModelIds,
      rubricQuestions: identity.rubricQuestions,
    },
  };

  // --dry-run: MESMA sequência de recusas, sem gastar nem registrar look.
  if (dryRun) {
    const apiKey = await tryResolveKey(values);
    const decisionCatalog = await decisionCatalogOf(apiKey, out);
    const chatCatalog = identity.cascade && identity.judgeModelIds.length > 0 ? await chatCatalogOf(ctx, apiKey) : [];
    const est = estimateJudgeBench({ cases: bench.cases, identity, decisionCatalog, chatCatalog });
    const recusas: CliError[] = [];
    if (budget.kind === 'missing') recusas.push(budgetRequiredError());
    if (holdoutRefusal) recusas.push(holdoutRefusal);
    try {
      await preflightCompliance(bench.cases, identity, allowPii);
    } catch (err) {
      if (!isCliError(err)) throw err;
      recusas.push(err);
    }
    recusas.push(...spendGuardRefusals({ dataDir: ctx.dataDir, config: guardConfig, lock: true }));
    const requires = apiKey ? [] : [keyRequirement()];
    if (budget.kind === 'usd' && est.reserveUsd > budget.usd) {
      out.warn(`a reserva da porta dura (${usd(est.reserveUsd)}) passa do teto (${usd(budget.usd)}): os últimos casos podem ser cortados.`);
    }
    const holdout: JudgeBenchHoldoutInfo | null =
      split === 'holdout'
        ? {
            split: 'holdout',
            again: repeat && againFlag,
            previousLooks: previous.length,
            lookIndex: previous.length + 1,
            looksFile,
            wouldConsult: true,
          }
        : null;
    const resumo = {
      dryRun: true,
      benchDir,
      split,
      model: identity.decisionModelId,
      spec: identity,
      cases: bench.cases.length,
      benchCases: bench.allCases.length,
      estimate: est,
      warnings,
      wouldRefuse: recusas.map(toRefusal),
      requires,
      holdout,
      checks: { decisionCatalog: decisionCatalog.length, chatCatalog: chatCatalog.length, key: apiKey ? 'present' : 'missing' },
    };
    if (out.isText) renderDryRunText(out, resumo as unknown as Record<string, unknown>);
    const primeira = recusas[0];
    if (primeira) throw refusalToError(toRefusal(primeira));
    out.result(true, 'judge.bench.run.dry-run', resumo as unknown as Record<string, unknown>);
    return EXIT.OK;
  }

  // Execução real: orçamento → holdout → key → catálogos → compliance → guardas → run.
  if (budget.kind === 'missing') throw budgetRequiredError();
  if (holdoutRefusal) throw holdoutRefusal;
  const apiKey = await resolveKey(values);
  const decisionCatalog = await decisionCatalogOf(apiKey, out);
  const chatCatalog = identity.cascade && identity.judgeModelIds.length > 0 ? await chatCatalogOf(ctx, apiKey) : [];
  const compliance = await preflightCompliance(bench.cases, identity, allowPii);

  const ac = new AbortController();
  const sairInterrompido = (code: number): void =>
    failAndExit(out, 'judge.bench.run', new CliError('Interrompido: saída imediata, sem esperar a run fechar.', code, undefined, { code: 'control.interrupted' }));
  let interrupts = 0;
  const onSigint = (): void => {
    interrupts += 1;
    if (interrupts === 1) {
      out.warn('interrompendo… (Ctrl-C de novo para sair na hora)');
      ac.abort('SIGINT');
      return;
    }
    void forceExitNow(EXIT.SIGINT, sairInterrompido);
  };
  process.on('SIGINT', onSigint);
  const stopGraceful = installGracefulStop(ac, { warn: (m) => out.warn(m), exit: sairInterrompido });
  let guards: SpendGuards | undefined;
  let report: JudgeBenchRunReport | undefined;
  try {
    guards = openSpendGuards({
      dataDir: ctx.dataDir,
      config: guardConfig,
      command: 'judge bench run',
      models: [...decisionCatalog, ...chatCatalog],
      signal: ac.signal,
      lock: true,
      warn: (m) => out.warn(m),
    });
    let look: JudgeBenchLook | undefined;
    if (split === 'holdout') {
      look = makeLookEntry({
        at: new Date().toISOString(),
        spec: identity,
        bench: { datasetHash: bench.manifest?.hashes?.datasetHash ?? null, cases: bench.cases.length },
        previousLooks: previous.length,
      });
      try {
        await fs.appendFile(looksFile, lookLine(look), 'utf-8');
      } catch (err) {
        throw new CliError(`Não consegui registrar a consulta ao holdout em "${looksFile}": ${(err as Error).message}`, EXIT.CONFIG, { looksFile }, {
          code: 'judge_bench.looks_write',
          hint: 'Confira permissões do diretório do banco; nada foi gasto.',
        });
      }
    }
    const root = guards.parentLedger.fork();
    root.setSensitiveRouting(compliance.sensitiveRouting);
    const startedAt = new Date().toISOString();
    const run = await runJudgeBench({ cases: bench.cases, apiKey, identity, rootLedger: root, signal: ac.signal });
    const finishedAt = new Date().toISOString();
    report = {
      format: JUDGE_BENCH_RUN_FORMAT,
      benchDir,
      split,
      model: identity.decisionModelId,
      spec: identity,
      startedAt,
      finishedAt,
      cases: run.cells,
      metrics: run.metrics,
      cost: run.cost,
      holdout: look
        ? {
            split: 'holdout',
            again: look.again,
            previousLooks: look.previousLooks,
            lookIndex: look.previousLooks + 1,
            looksFile,
            look,
          }
        : null,
      warnings: uniqueStrings([...warnings, ...run.warnings]),
    };
  } finally {
    process.off('SIGINT', onSigint);
    stopGraceful();
    guards?.close();
  }

  const finalReport = report!;
  if (typeof values.out === 'string' && values.out.trim()) {
    const outFile = path.resolve(values.out.trim());
    await fs.mkdir(path.dirname(outFile), { recursive: true });
    await fs.writeFile(outFile, `${JSON.stringify(finalReport, null, 2)}\n`, 'utf-8');
    out.info(`relatório gravado em ${outFile}`);
  }
  if (out.isText) renderRunText(out, finalReport);
  else for (const w of finalReport.warnings) out.warn(w);
  out.result(true, 'judge.bench.run', finalReport as unknown as Record<string, unknown>);
  return EXIT.OK;
}

// ---------------------------------------------------------------------------
// judge spec show | validate | export (J3 — definição versionada do juiz)
// ---------------------------------------------------------------------------

const SPEC_SHOW_OPTIONS = { id: { type: 'string' } } as const;
const SPEC_EXPORT_OPTIONS = { id: { type: 'string' }, out: { type: 'string', short: 'o' } } as const;
const SPEC_DERIVE_OPTIONS = {
  from: { type: 'string' },
  apply: { type: 'string' },
  params: { type: 'string' },
  id: { type: 'string' },
  out: { type: 'string', short: 'o' },
} as const;

/** Definição embutida pelo id (default builtin@1) ou erro de uso com a lista. */
function embeddedSpecOrThrow(raw: unknown): { spec: JudgeSpec; hash: string } {
  const id = (typeof raw === 'string' && raw.trim()) || DEFAULT_JUDGE_SPEC_ID;
  const spec = embeddedJudgeSpec(id);
  if (!spec) {
    throw new CliError(`Definição embutida "${id}" desconhecida.`, EXIT.USAGE, {
      id,
      embedded: [...EMBEDDED_JUDGE_SPEC_IDS],
    }, {
      code: 'usage.unknown_judge_spec',
      hint:
        `Definições embutidas: ${EMBEDDED_JUDGE_SPEC_IDS.join(', ')}. ` +
        'Para um arquivo, use `prompt-builder judge spec validate <arquivo>` (e `--judge-spec <arquivo>` nas runs).',
    });
  }
  return { spec, hash: hashJudgeSpec(spec) };
}

/** `judge spec show [--id builtin@1]` — mostra a definição e o hash (sem rede). */
async function cmdSpecShow(argv: string[]): Promise<number> {
  const parsed = parse(argv, SPEC_SHOW_OPTIONS);
  const ctx = buildContext(parsed);
  const { out, values } = ctx;
  if (parsed.positionals.length > 0) {
    throw new CliError('Uso: prompt-builder judge spec show [--id builtin@1]', EXIT.USAGE, { positionals: parsed.positionals }, {
      code: 'usage.unexpected_argument',
      hint: 'Passe o id por `--id` (ex.: `judge spec show --id builtin@1`).',
    });
  }
  const { spec, hash } = embeddedSpecOrThrow(values.id);
  if (out.isText) {
    out.line(`definição ${spec.id} · formato ${spec.format} · hash ${hash}`);
    out.raw(`${JSON.stringify(spec, null, 2)}\n`);
  }
  out.result(true, 'judge.spec.show', { id: spec.id, format: spec.format, hash, spec });
  return EXIT.OK;
}

/** `judge spec validate <arquivo>` — valida um arquivo judge-spec@1 (exit 3 se inválido). */
async function cmdSpecValidate(argv: string[]): Promise<number> {
  const parsed = parse(argv, {});
  const ctx = buildContext(parsed);
  const { out } = ctx;
  const file = parsed.positionals[0];
  if (!file) {
    throw new CliError('Uso: prompt-builder judge spec validate <arquivo.json>', EXIT.USAGE, undefined, {
      code: 'usage.missing_argument',
      hint: 'Exporte a definição de referência com `prompt-builder judge spec export --id builtin@1 -o spec.json` e edite-a.',
    });
  }
  if (parsed.positionals.length > 1) {
    throw new CliError('Uso: prompt-builder judge spec validate <arquivo.json>', EXIT.USAGE, { positionals: parsed.positionals }, {
      code: 'usage.unexpected_argument',
      hint: 'Valide um arquivo por vez.',
    });
  }
  const r = await loadJudgeSpecFile(file);
  if (!r.ok) {
    if (r.kind === 'unreadable') {
      throw new CliError(`Não consegui ler a definição do juiz em "${file}": ${r.error}`, EXIT.USAGE, {
        file: r.file,
      }, {
        code: 'usage.file_unreadable',
        hint: 'Confira o caminho e as permissões do arquivo judge-spec@1.',
      });
    }
    if (r.kind === 'invalid_json') {
      throw new CliError(`JSON inválido na definição do juiz em "${file}": ${r.error}`, EXIT.CONFIG, {
        file: r.file,
      }, {
        code: 'judge_spec.invalid_json',
        hint: JUDGE_SPEC_INVALID_HINT,
      });
    }
    throw judgeSpecCliError({ fieldPath: '', file: r.file, issues: r.issues ?? [], hint: JUDGE_SPEC_INVALID_HINT });
  }
  if (out.isText) {
    out.line(`válido — ${r.spec.id} · hash ${r.hash} · ${r.spec.verdict.questions.length} pergunta(s) de veredito`);
  }
  out.result(true, 'judge.spec.validate', { valid: true, id: r.spec.id, hash: r.hash, file: r.file, spec: r.spec });
  return EXIT.OK;
}

/** `judge spec export [--id builtin@1] [-o <arquivo>]` — grava a spec em JSON. */
async function cmdSpecExport(argv: string[]): Promise<number> {
  const parsed = parse(argv, SPEC_EXPORT_OPTIONS);
  const ctx = buildContext(parsed);
  const { out, values } = ctx;
  if (parsed.positionals.length > 0) {
    throw new CliError('Uso: prompt-builder judge spec export [--id builtin@1] -o <arquivo.json>', EXIT.USAGE, {
      positionals: parsed.positionals,
    }, {
      code: 'usage.unexpected_argument',
      hint: 'Informe o destino com `-o <arquivo.json>` e a definição com `--id`.',
    });
  }
  const { spec, hash } = embeddedSpecOrThrow(values.id);
  const texto = `${JSON.stringify(spec, null, 2)}\n`;
  const rawOut = typeof values.out === 'string' ? values.out.trim() : '';
  let file: string | undefined;
  if (rawOut) {
    file = path.resolve(rawOut);
    try {
      await fs.mkdir(path.dirname(file), { recursive: true });
      await fs.writeFile(file, texto, 'utf-8');
    } catch (err) {
      throw new CliError(`Não consegui gravar a definição do juiz em "${file}": ${(err as Error).message}`, EXIT.CONFIG, {
        file,
      }, {
        code: 'judge_spec.write_failed',
        hint: 'Confira o diretório/destino e as permissões; nada foi executado.',
      });
    }
    if (out.isText) out.line(`definição ${spec.id} exportada para ${file} · hash ${hash}`);
    out.info(`definição "${spec.id}" exportada para ${file}`);
  } else if (out.isText) {
    out.raw(texto);
  }
  out.result(true, 'judge.spec.export', { id: spec.id, format: spec.format, hash, ...(file ? { file } : {}), spec });
  return EXIT.OK;
}

// ---------------------------------------------------------------------------
// judge spec derive (J4 — hipóteses H1–H9 como transformações puras)
// ---------------------------------------------------------------------------

/** Erro de transformação → CliError de uso (exit 2), com a lista de válidas. */
function deriveTransformCliError(err: unknown): CliError {
  const e = err as { code?: string; message?: string; details?: Record<string, unknown> };
  const msg = e.message ?? String(err);
  if (e.code === 'transform.unknown') {
    return new CliError(msg, EXIT.USAGE, { ...(e.details ?? {}), valid: [...JEV_TRANSFORMS] }, {
      code: 'usage.unknown_transform',
      hint: `Transformações válidas: ${JEV_TRANSFORMS.join(', ')}. Use --apply com uma lista separada por vírgula.`,
    });
  }
  return new CliError(msg, EXIT.USAGE, { ...(e.details ?? {}) }, {
    code: 'usage.invalid_transform_params',
    hint:
      'Confira --params (objeto JSON agrupado por id, ex.: { "rename_key": { "map": {...} }, "untrusted_guard": {} }; ' +
      'para UMA transformação, o objeto pode ser o bloco dela) e o alvo de cada uma.',
  });
}

/**
 * `--from <id|arquivo>`: definição embutida (`builtin@1`) ou arquivo
 * `judge-spec@1` (validado). Não toca a rede.
 */
async function loadDeriveSource(raw: string): Promise<{ spec: JudgeSpec; id: string; embedded: boolean; file?: string }> {
  const v = raw.trim();
  const emb = embeddedJudgeSpec(v);
  if (emb) return { spec: emb, id: emb.id, embedded: true };
  const abs = path.resolve(v);
  const r = await loadJudgeSpecFile(abs);
  if (r.ok) return { spec: r.spec, id: r.spec.id, embedded: false, file: r.file };
  if (r.kind === 'unreadable') {
    const pareceId = v.includes('@') && !v.includes('/') && !v.includes('\\');
    if (pareceId) {
      throw new CliError(`Definição embutida "${v}" desconhecida.`, EXIT.USAGE, {
        from: v,
        embedded: [...EMBEDDED_JUDGE_SPEC_IDS],
        file: abs,
      }, {
        code: 'usage.unknown_judge_spec',
        hint: `Definições embutidas: ${EMBEDDED_JUDGE_SPEC_IDS.join(', ')}. Para um arquivo, passe o caminho em --from <arquivo.json>.`,
      });
    }
    throw new CliError(`Não consegui ler a definição do juiz em "${v}" (--from): ${r.error}`, EXIT.USAGE, {
      from: v,
      file: abs,
    }, {
      code: 'usage.file_unreadable',
      hint: 'Confira o caminho e as permissões do arquivo judge-spec@1, ou use --from builtin@1.',
    });
  }
  if (r.kind === 'invalid_json') {
    throw new CliError(`JSON inválido na definição do juiz em "${v}" (--from): ${r.error}`, EXIT.CONFIG, {
      from: v,
      file: abs,
    }, { code: 'judge_spec.invalid_json', hint: JUDGE_SPEC_INVALID_HINT });
  }
  throw judgeSpecCliError({ fieldPath: '--from', file: r.file, issues: r.issues ?? [], hint: JUDGE_SPEC_INVALID_HINT });
}

/** Lê o `--params` (JSON) — `{ params, dir }`; ausente = `{}` no cwd. */
async function loadDeriveParams(raw: unknown): Promise<{ params: Record<string, unknown>; dir: string; file?: string }> {
  if (raw === undefined || raw === null || (typeof raw === 'string' && !raw.trim())) {
    return { params: {}, dir: process.cwd() };
  }
  if (typeof raw !== 'string') {
    throw new CliError('--params deve ser o caminho de um arquivo JSON.', EXIT.USAGE, { flag: '--params' }, {
      code: 'usage.invalid_flag_value',
      hint: 'Use --params <arquivo.json> com os parâmetros das transformações.',
    });
  }
  const abs = path.resolve(raw.trim());
  let text: string;
  try {
    text = await fs.readFile(abs, 'utf-8');
  } catch (err) {
    throw new CliError(`Não consegui ler --params em "${raw.trim()}" (${abs}): ${(err as Error).message}`, EXIT.USAGE, {
      flag: '--params',
      file: abs,
    }, {
      code: 'usage.file_unreadable',
      hint: 'Confira o caminho e as permissões do arquivo JSON de parâmetros.',
    });
  }
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch (err) {
    throw new CliError(`JSON inválido em --params "${raw.trim()}": ${(err as Error).message}`, EXIT.USAGE, {
      flag: '--params',
      file: abs,
    }, {
      code: 'usage.invalid_params_json',
      hint: '--params deve ser um objeto JSON (ex.: { "rename_key": { "map": {...} } }).',
    });
  }
  if (!isPlainObject(json)) {
    throw new CliError('--params deve conter um objeto JSON.', EXIT.USAGE, { flag: '--params', file: abs }, {
      code: 'usage.invalid_params',
      hint: 'Use um objeto; para UMA transformação o objeto pode ser o bloco dela (ex.: { "rotation": 1 }).',
    });
  }
  return { params: json, dir: path.dirname(abs), file: abs };
}

/**
 * `add_examples.bank`: lê SÓ `cases.jsonl` (diretório do banco) ou o `.jsonl`
 * indicado — NUNCA `injection.jsonl`. O filtro de split `train` e de injeção
 * continua no núcleo (`transforms.ts`).
 */
async function loadDeriveBankCases(baseDir: string, bankRaw: string): Promise<TransformCase[]> {
  const abs = path.isAbsolute(bankRaw) ? bankRaw : path.resolve(baseDir, bankRaw);
  let file = abs;
  try {
    const st = await fs.stat(abs);
    if (st.isDirectory()) file = path.join(abs, 'cases.jsonl');
  } catch (err) {
    throw new CliError(`Não consegui acessar o banco de casos em "${bankRaw}" (${abs}): ${(err as Error).message}`, EXIT.USAGE, {
      field: 'add_examples.bank',
      bank: bankRaw,
      path: abs,
    }, {
      code: 'usage.file_unreadable',
      hint: '`add_examples.bank` aponta para o diretório do banco (com cases.jsonl) ou direto para um .jsonl; injection.jsonl nunca é lido.',
    });
  }
  let text: string;
  try {
    text = await fs.readFile(file, 'utf-8');
  } catch (err) {
    throw new CliError(`Não consegui ler o banco de casos em "${file}": ${(err as Error).message}`, EXIT.USAGE, {
      field: 'add_examples.bank',
      bank: bankRaw,
      file,
    }, {
      code: 'usage.file_unreadable',
      hint: '`add_examples.bank` deve apontar para o diretório do banco (cases.jsonl) ou para um arquivo .jsonl de casos.',
    });
  }
  const parsed = parseBenchCasesJsonl(text);
  const erros = parsed.issues.filter((i) => i.level === 'error');
  if (erros.length > 0) {
    throw new CliError(
      `Banco de casos inválido em "${file}": ${erros.slice(0, 5).map((i) => i.message).join('; ')}${erros.length > 5 ? ` (+${erros.length - 5} erro(s))` : ''}`,
      EXIT.CONFIG,
      { field: 'add_examples.bank', file, issues: parsed.issues },
      {
        code: 'judge_spec.invalid_bank',
        hint: 'Corrija cases.jsonl (state.tarefa/resposta_candidato e expected.verdict) ou monte o banco com `judge bench build`.',
      },
    );
  }
  return parsed.cases.map((c) => ({
    id: c.id,
    state: c.state as unknown as TransformCase['state'],
    expected: c.expected,
    split: c.split,
    tags: c.tags,
  }));
}

/**
 * `judge spec derive --from builtin@1 --apply rename_key,untrusted_guard
 * [--params <arq>] [-o spec.json] [--id <id>]` — gera uma spec candidata
 * (H1–H9) compondo transformações puras. Sem rede/LLM; nada é gasto.
 */
async function cmdSpecDerive(argv: string[]): Promise<number> {
  const parsed = parse(argv, SPEC_DERIVE_OPTIONS);
  const ctx = buildContext(parsed);
  const { out, values } = ctx;
  if (parsed.positionals.length > 0) {
    throw new CliError(
      'Uso: prompt-builder judge spec derive --from builtin@1 --apply rename_key,untrusted_guard [--params <arquivo.json>] [-o <spec.json>] [--id <id>]',
      EXIT.USAGE,
      { positionals: parsed.positionals, valid: [...JEV_TRANSFORMS] },
      {
        code: 'usage.unexpected_argument',
        hint: 'Passe a origem em --from, as transformações em --apply e os parâmetros em --params (sem argumentos posicionais).',
      },
    );
  }

  const applyRaw = typeof values.apply === 'string' ? values.apply.trim() : '';
  if (!applyRaw) {
    throw new CliError(
      '--apply é obrigatório: informe uma ou mais transformações separadas por vírgula.',
      EXIT.USAGE,
      { flag: '--apply', valid: [...JEV_TRANSFORMS] },
      {
        code: 'usage.missing_flag',
        hint: `Transformações válidas: ${JEV_TRANSFORMS.join(', ')} (ex.: --apply rename_key,untrusted_guard).`,
      },
    );
  }
  const applyList = applyRaw.split(',').map((t) => t.trim()).filter(Boolean);
  if (applyList.length === 0) {
    throw new CliError('--apply não pode ser vazio.', EXIT.USAGE, { flag: '--apply', valid: [...JEV_TRANSFORMS] }, {
      code: 'usage.invalid_flag_value',
      hint: `Transformações válidas: ${JEV_TRANSFORMS.join(', ')}.`,
    });
  }
  for (const t of applyList) {
    if (!isJevTransformId(t)) {
      throw new CliError(
        `Transformação desconhecida: "${t}". Válidas: ${JEV_TRANSFORMS.join(', ')}.`,
        EXIT.USAGE,
        { flag: '--apply', transform: t, valid: [...JEV_TRANSFORMS] },
        {
          code: 'usage.unknown_transform',
          hint: `Use --apply com uma lista separada por vírgula: ${JEV_TRANSFORMS.join(', ')}.`,
        },
      );
    }
  }

  const fromRaw = typeof values.from === 'string' ? values.from.trim() : '';
  if (values.from !== undefined && !fromRaw) {
    throw new CliError('--from não pode ser vazio (use um id embutido ou um arquivo judge-spec@1).', EXIT.USAGE, {
      flag: '--from',
      embedded: [...EMBEDDED_JUDGE_SPEC_IDS],
    }, {
      code: 'usage.invalid_flag_value',
      hint: `Use --from builtin@1 ou --from <spec.json> (embutidas: ${EMBEDDED_JUDGE_SPEC_IDS.join(', ')}).`,
    });
  }
  const source = await loadDeriveSource(fromRaw || DEFAULT_JUDGE_SPEC_ID);

  const idRaw = typeof values.id === 'string' ? values.id.trim() : '';
  if (values.id !== undefined && !idRaw) {
    throw new CliError('--id não pode ser vazio.', EXIT.USAGE, { flag: '--id' }, {
      code: 'usage.invalid_flag_value',
      hint: 'O id da spec derivada deve ter 1..96 caracteres [A-Za-z0-9_.@-] (ex.: h1-rename-key).',
    });
  }

  const paramsInfo = await loadDeriveParams(values.params);
  let params = paramsInfo.params;

  // `add_examples.bank`: só o CLI lê o banco; o núcleo recebe os casos (e filtra
  // train/injeção). cases.jsonl é o ÚNICO arquivo lido — injection.jsonl nunca.
  if (applyList.includes('add_examples')) {
    const nested = isPlainObject(params.add_examples) ? (params.add_examples as Record<string, unknown>) : undefined;
    const flat = applyList.length === 1 && applyList[0] === 'add_examples' && !nested ? params : undefined;
    const block = nested ?? flat;
    if (block && block.bank !== undefined) {
      if (typeof block.bank !== 'string' || !block.bank.trim()) {
        throw new CliError('add_examples.bank deve ser um caminho não vazio.', EXIT.USAGE, { field: 'add_examples.bank' }, {
          code: 'usage.invalid_params',
          hint: 'Informe `"bank": "<diretório do banco ou .jsonl>"` em --params (só o split train é usado).',
        });
      }
      const loaded = await loadDeriveBankCases(paramsInfo.dir, block.bank.trim());
      const inline = Array.isArray(block.cases) ? (block.cases as TransformCase[]) : [];
      const merged = { ...block, cases: [...inline, ...loaded] };
      params = nested ? { ...params, add_examples: merged } : merged;
    }
  }

  let result: ReturnType<typeof applyJudgeSpecTransforms>;
  try {
    result = applyJudgeSpecTransforms(source.spec, applyList, params as JevTransformParamsInput, {
      ...(idRaw ? { id: idRaw } : {}),
    });
  } catch (err) {
    if (isJevTransformError(err)) throw deriveTransformCliError(err);
    throw err;
  }

  // A spec derivada precisa ser um `judge-spec@1` válido ANTES de qualquer arquivo.
  const validation = validateJudgeSpec(result.spec);
  if (!validation.ok) {
    throw judgeSpecCliError({ fieldPath: '', issues: validation.issues, hint: JUDGE_SPEC_INVALID_HINT });
  }
  const finalSpec = validation.spec;
  const hash = hashJudgeSpec(finalSpec);
  const texto = `${JSON.stringify(finalSpec, null, 2)}\n`;

  const rawOut = typeof values.out === 'string' ? values.out.trim() : '';
  let file: string | undefined;
  if (rawOut) {
    file = path.resolve(rawOut);
    try {
      await fs.mkdir(path.dirname(file), { recursive: true });
      await fs.writeFile(file, texto, 'utf-8');
    } catch (err) {
      throw new CliError(`Não consegui gravar a definição derivada em "${file}": ${(err as Error).message}`, EXIT.CONFIG, {
        file,
      }, {
        code: 'judge_spec.write_failed',
        hint: 'Confira o diretório/destino e as permissões; nada foi executado.',
      });
    }
  }

  const fromLabel = source.file ?? source.id;
  const resumo = `definição ${finalSpec.id} derivada de ${fromLabel} (${result.applied.join(', ')}) · hash ${hash}`;
  if (out.isText) {
    if (file) {
      out.line(`${resumo} → ${file}`);
      for (const c of result.changes) out.line(`  · ${c.path}: ${c.description}`);
    } else {
      out.info(resumo);
      for (const c of result.changes) out.info(`  · ${c.path}: ${c.description}`);
      out.raw(texto);
    }
  }
  for (const w of result.warnings) out.warn(w);
  out.result(true, 'judge.spec.derive', {
    from: { id: source.id, embedded: source.embedded, ...(source.file ? { file: source.file } : {}) },
    applied: [...result.applied],
    changedTransforms: [...result.changedTransforms],
    changes: result.changes,
    ...(result.exampleCaseIds.length > 0 ? { exampleCaseIds: result.exampleCaseIds } : {}),
    ...(result.warnings.length > 0 ? { warnings: result.warnings } : {}),
    id: finalSpec.id,
    format: finalSpec.format,
    hash,
    ...(file ? { file } : {}),
    spec: finalSpec,
  });
  return EXIT.OK;
}

// ---------------------------------------------------------------------------
// dispatch
// ---------------------------------------------------------------------------

export async function cmdJudge(argv: string[]): Promise<number> {
  const sub = argv[0];
  const rest = argv.slice(1);
  if (sub && !sub.startsWith('-')) {
    assertKnownSubcommand('judge', sub, JUDGE_SUBCOMMANDS, {
      usage: 'judge bench build|run|show | judge spec show|validate|export|derive (ver `prompt-builder judge --help`)',
    });
  }
  if (sub === 'spec') {
    const specSub = rest[0];
    const specRest = rest.slice(1);
    if (specSub && !specSub.startsWith('-')) {
      assertKnownSubcommand('judge spec', specSub, JUDGE_SPEC_SUBCOMMANDS, {
        usage: 'judge spec show|validate|export|derive',
      });
    }
    switch (specSub) {
      case 'show':
        return cmdSpecShow(specRest);
      case 'validate':
        return cmdSpecValidate(specRest);
      case 'export':
        return cmdSpecExport(specRest);
      case 'derive':
        return cmdSpecDerive(specRest);
      default:
        throw new CliError('Uso: prompt-builder judge spec <show|validate|export|derive> …', EXIT.USAGE, {
          subcommands: [...JUDGE_SPEC_SUBCOMMANDS],
        }, {
          code: 'usage.unknown_command',
          hint: 'show mostra a definição embutida; validate confere um arquivo; export grava a definição em JSON; derive gera candidatas H1–H9.',
        });
    }
  }
  if (sub !== 'bench') {
    throw new CliError(
      sub
        ? `Subcomando desconhecido: "judge ${sub}".`
        : 'Uso: prompt-builder judge bench <build|run|show> | judge spec <show|validate|export|derive> …',
      EXIT.USAGE,
      {
        subcommand: sub ?? null,
        subcommands: [...JUDGE_SUBCOMMANDS],
        bench: [...JUDGE_BENCH_SUBCOMMANDS],
        spec: [...JUDGE_SPEC_SUBCOMMANDS],
      },
      {
        code: 'usage.unknown_command',
        hint: 'Use `prompt-builder judge bench build|run|show` ou `judge spec show|validate|export|derive` (ver `prompt-builder judge --help`).',
      },
    );
  }
  const benchSub = rest[0];
  const benchRest = rest.slice(1);
  if (benchSub && !benchSub.startsWith('-')) {
    assertKnownSubcommand('judge bench', benchSub, JUDGE_BENCH_SUBCOMMANDS, {
      usage: 'judge bench build|run|show',
      aliases: { ls: 'show', create: 'build' },
    });
  }
  switch (benchSub) {
    case 'build':
      return cmdBenchBuild(benchRest);
    case 'run':
      return cmdBenchRun(benchRest);
    case 'show':
      return cmdBenchShow(benchRest);
    default:
      throw new CliError('Uso: prompt-builder judge bench <build|run|show> …', EXIT.USAGE, { subcommands: [...JUDGE_BENCH_SUBCOMMANDS] }, {
        code: 'usage.unknown_command',
        hint: 'build monta o banco; run passa pelo juiz; show mostra composição/avisos.',
      });
  }
}
