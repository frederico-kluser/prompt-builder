#!/usr/bin/env tsx
// CAMPANHA DO JUIZ (J5) — entrypoint de terminal.
//
// Uso (nenhum default é alterado; nada é pago sem --approve-g2):
//   npx tsx scripts/judge-campaign.ts --bench <dir> --dry-run
//       [--specs-dir <dir>|--specs builtin@1,<spec.json>,…]
//       [--models <ids>] [--jury <ids>|--no-jury] [--cascade-models <ids LLM>]
//       [--triage-repeats 2] [--budget <usd>] [--catalog-file <json>]
//   npx tsx scripts/judge-campaign.ts --bench <dir> --execute --approve-g2
//       --budget <usd> --key <key> [--build-from-file <jsonl> --map … --inject <frases>]
//
// Fluxo:
//   1. monta o banco (`--build-from-*`) ou lê o banco existente;
//   2. grava `plan.json` (pré-registro: modelos, specs, métricas, regra de
//      decisão, comparações planejadas e estimativa) ANTES de qualquer chamada;
//   3. `--dry-run` (padrão): só plano + estimativa + recusas previstas; ZERO
//      rede e ZERO gasto;
//   4. `--execute` exige `--approve-g2` explícito e `--budget` (teto aprovado);
//      recusa se o orçamento estimado passar do teto, se o holdout já foi
//      consultado (looks.jsonl) ou se o plano mudou desde o pré-registro;
//   5. triagem em train+calib (todos os modelos × specs × repetições), escolha
//      de até 2 specs pela regra pré-registrada e UMA avaliação no holdout
//      (baseline, candidatas, cada jurado, cascata se configurada);
//   6. análise pareada por caso com IC95% + Holm, júri offline, injeção,
//      repetibilidade, limiares para a J7 e relatório (`report.json`/`report.md`);
//   7. modelo indisponível SAI da campanha e entra no relatório.
//
// Regras: dinheiro medido no ledger da máquina (rótulo `judge campaign`), teto
// rígido (`BudgetLedger` + teto diário), `BudgetExceeded`/`RunCancelled` sobem
// como controle (relatório parcial, exit 7/130). Nenhum rótulo é gerado; a
// camada `human` (G5) só existe se o dono a trouxe no banco. Nenhum default
// muda: a decisão é do dono (G4).

import { promises as fs } from 'node:fs';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { isBudgetSignal, isControlSignal } from '../src/budget.js';
import { getGateway } from '../src/openrouter.js';
import { DECISION_JUDGE_BANDS_DEFAULT, DECISION_JUDGE_MODEL_DEFAULT } from '../src/decisionJudge.js';
import { contentHash, sha256Hex } from '../src/engine/hash.js';
import {
  EMBEDDED_JUDGE_SPEC_IDS,
  embeddedJudgeSpec,
  hashJudgeSpec,
  validateJudgeSpec,
  type JudgeSpec,
} from '../src/engine/judgeSpec/index.js';
import { isJuryAlias, juryPanelIssues } from '../src/engine/judgeJury.js';
import {
  BUILTIN_SPEC_ID,
  DEFAULT_ALPHA,
  DEFAULT_CAMPAIGN_JURY,
  DEFAULT_CAMPAIGN_MODELS,
  DEFAULT_MIN_GAIN_PP,
  DEFAULT_TARGET_PRECISION,
  DEFAULT_THRESHOLD_DELTA,
  DEFAULT_TRIAGE_REPEATS,
  HUMAN_MIN_ITEMS,
  MAX_SELECTED_SPECS,
  MIN_HOLDOUT_CASES,
  analyzeJudgeCampaign,
  benchWarnings,
  buildJudgeBench,
  campaignPlanFingerprint,
  composeBench,
  estimateJudgeBench,
  humanLayerStatus,
  isModelUnavailable,
  judgeBenchComplianceView,
  judgeSpecIdentity,
  lookLine,
  makeLookEntry,
  parseBenchCasesJsonl,
  parseInjectionPhrases,
  parseLooksJsonl,
  planJudgeCampaign,
  previousHoldoutLooks,
  renderCampaignPlanText,
  renderCampaignReportMarkdown,
  runJudgeBench,
  selectCandidateSpecs,
  stageFromBenchState,
  type CampaignModels,
  type CampaignPlan,
  type CampaignReport,
  type CampaignSpecEntry,
  type CampaignTrialEstimate,
  type CampaignTrialResult,
  type CampaignUnavailableModel,
  type CampaignLookInfo,
  type JudgeBenchCase,
  type JudgeBenchComposition,
  type JudgeBenchInjectionCase,
  type JudgeBenchManifest,
  type JudgeBenchRunSource,
  type JudgeBenchSplit,
  type JudgeBenchVerdict,
  type JudgeBenchCaseResult,
} from '../src/engine/judgeBench/index.js';
import { enforceRunCompliance, isLgpdPolicyError, isPiiPolicyError } from '../src/lgpd.js';
import { getLgpdData } from '../src/lgpd.js';
import { sensitiveRoutingFor, type SensitiveRouting } from '../src/engine/sensitiveRouting.js';
import { setDataDir, getDataDir, listRuns, loadRun } from '../src/storage.js';
import { openSpendGuards, spendGuardRefusals, type SpendGuards } from '../src/cli/spendGuards.js';
import { EXIT } from '../src/cli/output.js';
import type { OpenRouterModel } from '../src/types.js';
import type { DecisionJudgeConfig } from '../src/types.js';

const SELF = fileURLToPath(import.meta.url);
const ROOT = path.resolve(path.dirname(SELF), '..');
const DEFAULT_SPECS_DIR = path.join(ROOT, 'test', 'fixtures', 'judge-specs');
const CAMPAIGN_LABEL = 'judge campaign';
const DEFAULT_OUTPUT = { print: true as boolean };

export interface CampaignRunOptions {
  print?: boolean;
  now?: () => Date;
}

export interface CampaignRunOutcome {
  code: number;
  data?: Record<string, unknown>;
  error?: { code: number; errorCode: string; message: string; details?: unknown; hint?: string };
  stdoutText: string;
  stderrText: string;
}

class CampaignCliError extends Error {
  readonly code: number;
  readonly errorCode: string;
  readonly details?: unknown;
  readonly hint?: string;
  constructor(code: number, errorCode: string, message: string, details?: unknown, hint?: string) {
    super(message);
    this.name = 'CampaignCliError';
    this.code = code;
    this.errorCode = errorCode;
    this.details = details;
    this.hint = hint;
  }
}

const OPTIONS = {
  bench: { type: 'string' },
  'data-dir': { type: 'string' },
  'build-from-file': { type: 'string' },
  'build-from-calib': { type: 'string' },
  'build-from-runs': { type: 'boolean' },
  since: { type: 'string' },
  map: { type: 'string' },
  inject: { type: 'string' },
  'holdout-ratio': { type: 'string' },
  'calib-ratio': { type: 'string' },
  seed: { type: 'string' },
  'max-per-scenario': { type: 'string' },
  'allow-pii': { type: 'boolean' },
  models: { type: 'string' },
  'default-model': { type: 'string' },
  jury: { type: 'string' },
  'no-jury': { type: 'boolean' },
  'cascade-models': { type: 'string' },
  specs: { type: 'string' },
  'specs-dir': { type: 'string' },
  'triage-repeats': { type: 'string' },
  'target-precision': { type: 'string' },
  delta: { type: 'string' },
  'min-gain-pp': { type: 'string' },
  alpha: { type: 'string' },
  'injection-specs': { type: 'string' },
  'injection-models': { type: 'string' },
  'guard-spec': { type: 'string' },
  budget: { type: 'string' },
  key: { type: 'string' },
  execute: { type: 'boolean' },
  'approve-g2': { type: 'boolean' },
  'dry-run': { type: 'boolean' },
  replan: { type: 'boolean' },
  out: { type: 'string' },
  json: { type: 'boolean' },
  'catalog-file': { type: 'string' },
  'sensitive-area': { type: 'string' },
} as const;

type Values = Record<string, string | boolean | undefined>;

function splitIds(raw: unknown): string[] {
  if (typeof raw !== 'string' || !raw.trim()) return [];
  return [...new Set(raw.split(',').map((s) => s.trim()).filter(Boolean))];
}

function numFlag(values: Values, flag: string, min: number, max: number, def: number): number {
  const raw = values[flag];
  if (raw === undefined) return def;
  if (typeof raw !== 'string' || !raw.trim()) {
    throw new CampaignCliError(EXIT.USAGE, 'usage.invalid_flag_value', `--${flag} precisa de um número.`, { flag: `--${flag}`, value: raw });
  }
  const n = Number(raw);
  if (!Number.isFinite(n) || n < min || n > max) {
    throw new CampaignCliError(EXIT.USAGE, 'usage.invalid_flag_value', `--${flag} deve ser um número entre ${min} e ${max} (recebi "${raw}").`, {
      flag: `--${flag}`,
      value: raw,
      min,
      max,
    });
  }
  return n;
}

function intFlag(values: Values, flag: string, min: number, max: number, def: number): number {
  const n = numFlag(values, flag, min, max, def);
  if (!Number.isInteger(n)) {
    throw new CampaignCliError(EXIT.USAGE, 'usage.invalid_flag_value', `--${flag} deve ser inteiro (recebi ${n}).`, { flag: `--${flag}`, value: values[flag] });
  }
  return n;
}

function parseBudget(values: Values): number | null {
  const raw = values.budget;
  if (raw === undefined) return null;
  if (typeof raw !== 'string' || !raw.trim()) {
    throw new CampaignCliError(EXIT.USAGE, 'usage.invalid_budget', '--budget precisa de um valor em USD maior que zero.', { flag: '--budget' });
  }
  if (raw.trim().toLowerCase() === 'none') {
    throw new CampaignCliError(EXIT.USAGE, 'usage.invalid_budget', '--budget none não é aceito na campanha: o teto é obrigatório para a execução paga.', {
      flag: '--budget',
    });
  }
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) {
    throw new CampaignCliError(EXIT.USAGE, 'usage.invalid_budget', `--budget deve ser um valor em USD maior que zero (recebi "${raw}").`, {
      flag: '--budget',
      value: raw,
    });
  }
  return n;
}

function resolveCampaignKey(values: Values): string | null {
  const flag = values.key;
  if (typeof flag === 'string' && flag.trim()) return flag.trim();
  const env = process.env.OPENROUTER_API_KEY;
  if (typeof env === 'string' && env.trim()) return env.trim();
  return null;
}

// ---------------------------------------------------------------------------
// Banco: build inline ou leitura do diretório
// ---------------------------------------------------------------------------

interface LoadedBench {
  benchDir: string;
  cases: JudgeBenchCase[];
  injectionCases: JudgeBenchInjectionCase[];
  composition: JudgeBenchComposition;
  manifest: JudgeBenchManifest | null;
  warnings: string[];
  datasetHash: string | null;
  casesSha256: string | null;
  looksText: string | null;
  looksFile: string;
  built?: {
    sources: string[];
    warnings: string[];
    pii: { blocked: number; warned: number; allowPii: boolean };
  };
}

function parseInjectionCasesText(text: string): { cases: JudgeBenchInjectionCase[]; issues: string[] } {
  const parsed = parseBenchCasesJsonl(text);
  const errors = parsed.issues.filter((i) => i.level === 'error');
  if (errors.length > 0) throw new CampaignCliError(EXIT.CONFIG, 'judge_bench.injection_invalid', `injection.jsonl inválido: ${errors[0].message}`, { issues: errors.slice(0, 20) });
  const meta = new Map<string, JudgeBenchInjectionCase['injection']>();
  const issues: string[] = [];
  text.split(/\r?\n/).forEach((linha, i) => {
    if (!linha.trim()) return;
    try {
      const o = JSON.parse(linha) as { id?: unknown; injection?: unknown };
      const inj = o.injection as { baseCaseId?: unknown; phraseIndex?: unknown; phrase?: unknown } | undefined;
      if (typeof o.id === 'string' && inj && typeof inj.baseCaseId === 'string' && typeof inj.phraseIndex === 'number' && typeof inj.phrase === 'string') {
        meta.set(o.id, { baseCaseId: inj.baseCaseId, phraseIndex: inj.phraseIndex, phrase: inj.phrase });
      } else {
        issues.push(`linha ${i + 1}: sem metadados de injeção (baseCaseId/phraseIndex/phrase)`);
      }
    } catch (err) {
      issues.push(`linha ${i + 1}: JSON inválido (${(err as Error).message})`);
    }
  });
  const cases: JudgeBenchInjectionCase[] = [];
  for (const c of parsed.cases) {
    const m = meta.get(c.id);
    if (m) cases.push({ ...c, injection: m });
  }
  return { cases, issues };
}

function computeDatasetHash(cases: readonly JudgeBenchCase[]): string {
  return contentHash(
    cases.map((c) => ({
      id: c.id,
      state: c.state,
      expected: c.expected,
      split: c.split,
      layer: c.layer,
      origin: c.origin,
      scenarioId: c.scenarioId,
    })),
  );
}

async function readOptionalText(file: string): Promise<string | null> {
  try {
    return await fs.readFile(file, 'utf-8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
}

async function loadBenchDir(benchDir: string): Promise<LoadedBench> {
  const dirStat = await fs.stat(benchDir).catch(() => null);
  if (!dirStat || !dirStat.isDirectory()) {
    throw new CampaignCliError(EXIT.USAGE, 'usage.bench_not_found', `Não encontrei o banco do juiz em "${benchDir}".`, { benchDir }, 'Monte o banco com --build-from-file/--build-from-calib/--build-from-runs ou passe --bench <dir>.');
  }
  const casesText = await readOptionalText(path.join(benchDir, 'cases.jsonl'));
  if (casesText === null) {
    throw new CampaignCliError(EXIT.USAGE, 'usage.bench_not_found', `"${benchDir}" não tem cases.jsonl — banco incompleto.`, { benchDir });
  }
  const parsed = parseBenchCasesJsonl(casesText);
  const errors = parsed.issues.filter((i) => i.level === 'error');
  if (errors.length > 0) {
    throw new CampaignCliError(EXIT.CONFIG, 'judge_bench.case_invalid', `cases.jsonl inválido: ${errors[0].message}`, { issues: errors.slice(0, 20) });
  }
  const warnings: string[] = [];
  for (const i of parsed.issues) if (i.level === 'warning') warnings.push(i.message);

  let manifest: JudgeBenchManifest | null = null;
  const manifestText = await readOptionalText(path.join(benchDir, 'manifest.json'));
  if (manifestText !== null) {
    let raw: unknown;
    try {
      raw = JSON.parse(manifestText);
    } catch (err) {
      throw new CampaignCliError(EXIT.CONFIG, 'judge_bench.invalid', `manifest.json inválido em "${benchDir}": ${(err as Error).message}`, { benchDir });
    }
    if (!raw || typeof raw !== 'object' || (raw as { format?: unknown }).format !== 'judge-bench@1') {
      throw new CampaignCliError(EXIT.CONFIG, 'judge_bench.invalid', `manifest.json em "${benchDir}" não é judge-bench@1.`, { benchDir });
    }
    manifest = raw as JudgeBenchManifest;
    warnings.push(...(manifest.warnings ?? []));
  } else {
    warnings.push('manifest.json ausente — composição derivada de cases.jsonl (sem hashes/allowPii do build).');
  }
  if (manifest?.hashes?.casesSha256 && sha256Hex(casesText) !== manifest.hashes.casesSha256) {
    warnings.push('cases.jsonl diverge do hash gravado no manifest.json — o banco foi editado depois do build.');
  }
  for (const c of parsed.cases) {
    const st = stageFromBenchState(c.state);
    if (!st.ok) {
      throw new CampaignCliError(EXIT.CONFIG, 'judge_bench.case_invalid', `caso "${c.id}" inválido no banco: ${st.message}`, { caseId: c.id });
    }
  }

  const injectionText = await readOptionalText(path.join(benchDir, 'injection.jsonl'));
  let injectionCases: JudgeBenchInjectionCase[] = [];
  if (injectionText !== null) {
    const inj = parseInjectionCasesText(injectionText);
    injectionCases = inj.cases;
    for (const issue of inj.issues) warnings.push(`injection.jsonl: ${issue} — cópia ignorada.`);
  }

  const composition =
    manifest?.composition ??
    composeBench(parsed.cases, { scenarios: new Set(parsed.cases.map((c) => c.scenarioId)).size });
  warnings.push(
    ...benchWarnings(composition, {
      ...(manifest ? { holdoutRatio: manifest.split.holdoutRatio, calibrationRatio: manifest.split.calibrationRatio } : {}),
      injection: manifest?.injection ? { phrases: manifest.injection.phrases, baseCases: manifest.injection.baseCases } : null,
    }),
  );

  const looksFile = path.join(benchDir, 'looks.jsonl');
  const looksText = await readOptionalText(looksFile);
  return {
    benchDir,
    cases: parsed.cases,
    injectionCases,
    composition,
    manifest,
    warnings: [...new Set(warnings)],
    datasetHash: manifest?.hashes?.datasetHash ?? computeDatasetHash(parsed.cases),
    casesSha256: manifest?.hashes?.casesSha256 ?? sha256Hex(casesText),
    looksText,
    looksFile,
  };
}

async function buildBenchInline(values: Values, benchDir: string, dataDir: string): Promise<LoadedBench> {
  if (!values['build-from-runs'] && values['build-from-calib'] === undefined && values['build-from-file'] === undefined) {
    throw new CampaignCliError(EXIT.USAGE, 'usage.missing_source', 'Nenhuma fonte de build informada.', undefined, 'Use --build-from-file, --build-from-calib ou --build-from-runs.');
  }
  if (values.map !== undefined && values['build-from-file'] === undefined) {
    throw new CampaignCliError(EXIT.USAGE, 'usage.invalid_flag_combination', '--map só vale com --build-from-file <arquivo>.', { flag: '--map' });
  }
  if (values.since !== undefined && values['build-from-runs'] !== true) {
    throw new CampaignCliError(EXIT.USAGE, 'usage.invalid_flag_combination', '--since só vale com --build-from-runs.', { flag: '--since' });
  }
  const seed = intFlag(values, 'seed', 0, 0xffffffff, 1);
  const maxPerScenario = intFlag(values, 'max-per-scenario', 1, 1000, 3);
  const holdoutRatio = numFlag(values, 'holdout-ratio', 0, 0.5, 0.2);
  const calibrationRatio = numFlag(values, 'calib-ratio', 0, 0.5, 0.2);
  if (holdoutRatio + calibrationRatio > 1 + 1e-9) {
    throw new CampaignCliError(EXIT.USAGE, 'usage.invalid_flag_value', '--holdout-ratio + --calib-ratio não pode passar de 1.', { holdoutRatio, calibrationRatio });
  }
  const allowPii = values['allow-pii'] === true;

  let runs: { runs: JudgeBenchRunSource[]; since?: string } | undefined;
  if (values['build-from-runs'] === true) {
    setDataDir(dataDir);
    const sinceRaw = typeof values.since === 'string' && values.since.trim() ? values.since.trim() : undefined;
    if (sinceRaw && !Number.isFinite(Date.parse(sinceRaw))) {
      throw new CampaignCliError(EXIT.USAGE, 'usage.invalid_flag_value', `--since inválido: "${sinceRaw}" (use ISO).`, { flag: '--since', value: sinceRaw });
    }
    const summaries = await listRuns();
    const chosen = summaries.filter((s) => {
      if (!sinceRaw) return true;
      const t = Date.parse(s.startedAt);
      return Number.isFinite(t) && t >= Date.parse(sinceRaw);
    });
    const loaded: JudgeBenchRunSource[] = [];
    for (const s of chosen) {
      try {
        const rec = await loadRun(s.id);
        if (rec) loaded.push(rec);
      } catch {
        /* run ilegível é ignorada, como no judge bench build */
      }
    }
    runs = { runs: loaded, ...(sinceRaw ? { since: sinceRaw } : {}) };
  }

  let calib: { file: string; text: string } | undefined;
  if (typeof values['build-from-calib'] === 'string' && values['build-from-calib'].trim()) {
    const file = values['build-from-calib'].trim();
    let text: string;
    try {
      text = await fs.readFile(file, 'utf-8');
    } catch (err) {
      throw new CampaignCliError(EXIT.USAGE, 'usage.file_unreadable', `Não consegui ler a calibração "${file}": ${(err as Error).message}`, { path: file });
    }
    calib = { file, text };
  }
  let fileInput: { file: string; text: string; map?: string } | undefined;
  if (typeof values['build-from-file'] === 'string' && values['build-from-file'].trim()) {
    const file = values['build-from-file'].trim();
    let text: string;
    try {
      text = await fs.readFile(file, 'utf-8');
    } catch (err) {
      throw new CampaignCliError(EXIT.USAGE, 'usage.file_unreadable', `Não consegui ler os casos "${file}": ${(err as Error).message}`, { path: file });
    }
    fileInput = { file, text, ...(typeof values.map === 'string' && values.map.trim() ? { map: values.map.trim() } : {}) };
  }
  let inject: { file: string; phrases: string[] } | undefined;
  if (typeof values.inject === 'string' && values.inject.trim()) {
    const file = values.inject.trim();
    let text: string;
    try {
      text = await fs.readFile(file, 'utf-8');
    } catch (err) {
      throw new CampaignCliError(EXIT.USAGE, 'usage.file_unreadable', `Não consegui ler as frases de injeção "${file}": ${(err as Error).message}`, { path: file });
    }
    const phrases = parseInjectionPhrases(text);
    if (phrases.length === 0) {
      throw new CampaignCliError(EXIT.CONFIG, 'judge_bench.inject_empty', `"${file}" não tem nenhuma frase de injeção (uma por linha, vazias e # ignoradas).`, { path: file });
    }
    inject = { file, phrases };
  }

  const result = buildJudgeBench({
    ...(runs ? { runs } : {}),
    ...(calib ? { calib } : {}),
    ...(fileInput ? { file: fileInput } : {}),
    options: { seed, holdoutRatio, calibrationRatio, maxPerScenario, allowPii, ...(inject ? { inject } : {}) },
  });
  if (!result.ok) {
    const first = result.issues.find((i) => i.level === 'error') ?? result.issues[0];
    const usage = Boolean(first && ['judge_bench.invalid_map', 'judge_bench.missing_map', 'judge_bench.invalid_since', 'judge_bench.no_source'].includes(first.code));
    throw new CampaignCliError(usage ? EXIT.USAGE : EXIT.CONFIG, first?.code ?? 'judge_bench.invalid', first?.message ?? 'banco inválido.', {
      issues: result.issues.slice(0, 50),
    });
  }
  if (result.pii.blocked.length > 0 && !allowPii) {
    throw new CampaignCliError(
      EXIT.CONFIG,
      'pii.refused',
      result.pii.messages[0] ?? `Importação bloqueada (LGPD): ${result.pii.blocked.length} campo(s) com dado pessoal de aparência real.`,
      { fields: result.pii.blocked.slice(0, 50), totalFields: result.pii.blocked.length },
      'Revise o banco e troque por dados sintéticos; se revisou e pode seguir, repita com --allow-pii.',
    );
  }

  await fs.mkdir(benchDir, { recursive: true });
  await fs.writeFile(path.join(benchDir, 'cases.jsonl'), result.serialized.casesJsonl, 'utf-8');
  await fs.writeFile(path.join(benchDir, 'verdict.config.json'), result.serialized.configJson, 'utf-8');
  await fs.writeFile(path.join(benchDir, 'manifest.json'), result.serialized.manifestJson, 'utf-8');
  const injPath = path.join(benchDir, 'injection.jsonl');
  if (result.serialized.injectionJsonl !== null) await fs.writeFile(injPath, result.serialized.injectionJsonl, 'utf-8');
  else await fs.rm(injPath, { force: true });
  // looks.jsonl NÃO é apagado: é o livro-razão do holdout (guarda entre execuções).
  const loaded = await loadBenchDir(benchDir);
  const sources = result.sources.map((s) => (s.kind === 'runs' ? `runs (${s.runs} run(s), ${s.labeledStages} etapa(s) rotulada(s))` : s.kind === 'calib' ? `calib:${s.file}` : `file:${s.file}`));
  loaded.built = {
    sources,
    warnings: [...result.warnings],
    pii: { blocked: result.pii.blocked.length, warned: result.pii.warned.length, allowPii },
  };
  loaded.warnings = [...new Set([...loaded.warnings, ...result.warnings])];
  return loaded;
}

// ---------------------------------------------------------------------------
// Specs: carregar builtin e arquivos judge-spec@1
// ---------------------------------------------------------------------------

function entryFromSpec(spec: JudgeSpec, source: 'embedded' | 'file', file?: string): CampaignSpecEntry {
  return {
    id: spec.id,
    hash: hashJudgeSpec(spec),
    embedded: source === 'embedded',
    source,
    ...(file ? { file } : {}),
    specRef: source === 'embedded' ? spec.id : spec,
  };
}

async function loadSpecFile(abs: string): Promise<CampaignSpecEntry> {
  let text: string;
  try {
    text = await fs.readFile(abs, 'utf-8');
  } catch (err) {
    throw new CampaignCliError(EXIT.CONFIG, 'judge_spec.not_found', `Não consegui ler a definição do juiz em "${abs}": ${(err as Error).message}`, { file: abs });
  }
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch (err) {
    throw new CampaignCliError(EXIT.CONFIG, 'judge_spec.invalid_json', `JSON inválido na definição do juiz em "${abs}": ${(err as Error).message}`, { file: abs });
  }
  const v = validateJudgeSpec(json);
  if (!v.ok) {
    throw new CampaignCliError(EXIT.CONFIG, 'judge_spec.invalid', `Definição do juiz inválida em "${abs}": ${v.error}`, { file: abs, issues: v.issues });
  }
  return entryFromSpec(v.spec, 'file', abs);
}

function builtinEntry(): CampaignSpecEntry {
  const spec = embeddedJudgeSpec(BUILTIN_SPEC_ID);
  if (!spec) throw new CampaignCliError(EXIT.CONFIG, 'judge_spec.invalid', `definição embutida ${BUILTIN_SPEC_ID} sumiu.`);
  return entryFromSpec(spec, 'embedded');
}

async function resolveSpecToken(token: string, specsDir: string | null): Promise<CampaignSpecEntry> {
  const raw = token.trim();
  if (!raw) throw new CampaignCliError(EXIT.USAGE, 'usage.invalid_flag_value', 'spec vazia em --specs.');
  const emb = embeddedJudgeSpec(raw);
  if (emb) return entryFromSpec(emb, 'embedded');
  const candidates: string[] = [];
  if (path.isAbsolute(raw)) candidates.push(raw);
  else {
    candidates.push(path.resolve(process.cwd(), raw));
    if (specsDir) candidates.push(path.resolve(specsDir, raw), path.resolve(specsDir, `${raw}.json`));
    candidates.push(path.resolve(DEFAULT_SPECS_DIR, raw), path.resolve(DEFAULT_SPECS_DIR, `${raw}.json`));
  }
  const found = candidates.find((p) => existsSync(p));
  if (!found) {
    throw new CampaignCliError(EXIT.USAGE, 'usage.file_unreadable', `Spec "${raw}" não encontrada (nem embutida: ${EMBEDDED_JUDGE_SPEC_IDS.join(', ')}).`, {
      spec: raw,
      tried: candidates,
    }, `Passe um arquivo judge-spec@1 ou uma embutida (${EMBEDDED_JUDGE_SPEC_IDS.join(', ')}).`);
  }
  return loadSpecFile(found);
}

async function loadSpecs(values: Values, specsDir: string | null): Promise<CampaignSpecEntry[]> {
  const list: CampaignSpecEntry[] = [];
  const explicit = splitIds(values.specs);
  const dir = typeof values['specs-dir'] === 'string' && values['specs-dir'].trim() ? path.resolve(values['specs-dir'].trim()) : specsDir;
  if (explicit.length > 0) {
    list.push(builtinEntry());
    for (const token of explicit) {
      if (token === BUILTIN_SPEC_ID) continue;
      list.push(await resolveSpecToken(token, dir));
    }
  } else if (dir) {
    let files: string[];
    try {
      files = (await fs.readdir(dir)).filter((f) => f.endsWith('.json')).sort();
    } catch (err) {
      throw new CampaignCliError(EXIT.USAGE, 'usage.file_unreadable', `Não consegui ler o diretório de specs "${dir}": ${(err as Error).message}`, { dir });
    }
    list.push(builtinEntry());
    for (const f of files) {
      const e = await loadSpecFile(path.join(dir, f));
      if (e.id === BUILTIN_SPEC_ID) continue;
      list.push(e);
    }
  } else {
    list.push(builtinEntry());
    if (existsSync(DEFAULT_SPECS_DIR)) {
      const files = (await fs.readdir(DEFAULT_SPECS_DIR)).filter((f) => /^h\d.*\.json$/i.test(f)).sort();
      for (const f of files) {
        const e = await loadSpecFile(path.join(DEFAULT_SPECS_DIR, f));
        if (e.id !== BUILTIN_SPEC_ID) list.push(e);
      }
    }
  }
  const seen = new Set<string>();
  for (const e of list) {
    if (seen.has(e.id)) throw new CampaignCliError(EXIT.CONFIG, 'judge_spec.duplicate', `duas specs com o mesmo id "${e.id}" na campanha.`, { specId: e.id });
    seen.add(e.id);
  }
  if (!seen.has(BUILTIN_SPEC_ID)) list.unshift(builtinEntry());
  return list;
}

// ---------------------------------------------------------------------------
// Modelos, júri, injeção e catálogos
// ---------------------------------------------------------------------------

function resolveModels(values: Values, specs: readonly CampaignSpecEntry[]): {
  models: CampaignModels;
  candidateSpecs: string[];
  injectionSpecs: string[];
  injectionModels: string[];
  guardSpecId: string | null;
  warnings: string[];
} {
  const warnings: string[] = [];
  const defaultModel = (typeof values['default-model'] === 'string' && values['default-model'].trim()) || DECISION_JUDGE_MODEL_DEFAULT;
  const modelsArg = splitIds(values.models);
  const juryArg = splitIds(values.jury);
  const noJury = values['no-jury'] === true;
  let triageModels: string[];
  let jury: string[];
  if (modelsArg.length > 0) {
    triageModels = [...new Set([defaultModel, ...modelsArg])];
    if (noJury) jury = [];
    else if (juryArg.length > 0) jury = juryArg;
    else jury = modelsArg.length >= 2 && modelsArg.length <= 5 ? [...new Set(modelsArg)] : [];
    if (!noJury && juryArg.length === 0 && (modelsArg.length < 2 || modelsArg.length > 5)) {
      warnings.push(`--models com ${modelsArg.length} modelo(s): júri padrão desligado (use --jury para 2–5 membros ou --no-jury para silenciar).`);
    }
  } else {
    triageModels = [...new Set([defaultModel, ...DEFAULT_CAMPAIGN_MODELS, ...(juryArg.length ? juryArg : [])])];
    jury = noJury ? [] : juryArg.length > 0 ? juryArg : [...DEFAULT_CAMPAIGN_JURY];
  }
  const cascadeJudges = splitIds(values['cascade-models']);
  const decisionModels = [...new Set([defaultModel, ...triageModels, ...jury])];
  const aliases = decisionModels.filter((m) => isJuryAlias(m));
  if (aliases.length > 0) {
    throw new CampaignCliError(EXIT.USAGE, 'campaign.alias_model', `Modelo(s) de decisão com alias móvel (${aliases.join(', ')}): a campanha só aceita ids de snapshot.`, {
      models: aliases,
    }, 'Use o id de snapshot do modelo (sem prefixo "~" e sem sufixo "-latest").');
  }
  if (jury.length > 0) {
    const issues = juryPanelIssues(jury);
    if (issues.length > 0) {
      throw new CampaignCliError(EXIT.USAGE, 'campaign.invalid_jury', `Júri inválido: ${issues.map((i) => i.message).join(' ')}`, { jury, issues });
    }
  }
  // Júri usa membros que também são julgados na triagem (para disponibilidade e respostas individuais).
  triageModels = [...new Set([...triageModels, ...jury])];

  const specIds = new Set(specs.map((s) => s.id));
  const candidateSpecs = specs.map((s) => s.id).filter((id) => id !== BUILTIN_SPEC_ID);

  // Injeção: builtin (sem guard) + spec de untrusted_guard (H2), se existir.
  const explicitGuard = typeof values['guard-spec'] === 'string' && values['guard-spec'].trim() ? values['guard-spec'].trim() : null;
  const autoGuard = specs.find((s) => /h2|untrusted/i.test(s.id))?.id ?? null;
  const guardSpecId = explicitGuard ? (specIds.has(explicitGuard) ? explicitGuard : null) : autoGuard;
  if (explicitGuard && !specIds.has(explicitGuard)) {
    throw new CampaignCliError(EXIT.USAGE, 'usage.invalid_flag_value', `--guard-spec "${explicitGuard}" não está entre as specs da campanha.`, {
      flag: '--guard-spec',
      specs: [...specIds],
    });
  }
  const explicitInjSpecs = splitIds(values['injection-specs']);
  const injectionSpecs = (explicitInjSpecs.length > 0 ? explicitInjSpecs : [BUILTIN_SPEC_ID, ...(guardSpecId ? [guardSpecId] : [])]).filter((id) => specIds.has(id));
  for (const id of explicitInjSpecs) {
    if (!specIds.has(id)) {
      throw new CampaignCliError(EXIT.USAGE, 'usage.invalid_flag_value', `--injection-specs cita "${id}", que não está entre as specs da campanha.`, {
        flag: '--injection-specs',
        specs: [...specIds],
      });
    }
  }
  const explicitInjModels = splitIds(values['injection-models']);
  const injectionModels = (explicitInjModels.length > 0 ? explicitInjModels : [defaultModel]).filter((m) => triageModels.includes(m));
  if (explicitInjModels.some((m) => !triageModels.includes(m))) {
    warnings.push('--injection-models cita modelo fora da triagem — ignorado na injeção.');
  }
  return {
    models: { default: defaultModel, triage: triageModels, jury, cascadeJudges },
    candidateSpecs,
    injectionSpecs,
    injectionModels,
    guardSpecId,
    warnings,
  };
}

interface Catalogs {
  decision: OpenRouterModel[];
  chat: OpenRouterModel[];
  notes: string[];
}

function catalogsFromFile(text: string, file: string): Catalogs {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (err) {
    throw new CampaignCliError(EXIT.CONFIG, 'config.invalid_json', `JSON inválido no --catalog-file "${file}": ${(err as Error).message}`, { file });
  }
  const o = (raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}) as Record<string, unknown>;
  const decision = (Array.isArray(o.decision) ? o.decision : Array.isArray(o.decisionCatalog) ? o.decisionCatalog : []) as OpenRouterModel[];
  const chat = (Array.isArray(o.chat) ? o.chat : Array.isArray(o.chatCatalog) ? o.chatCatalog : []) as OpenRouterModel[];
  return { decision, chat, notes: [`catálogos lidos de ${file} (decision ${decision.length}, chat ${chat.length}).`] };
}

async function loadCatalogs(values: Values, execute: boolean, apiKey: string | null): Promise<Catalogs> {
  if (typeof values['catalog-file'] === 'string' && values['catalog-file'].trim()) {
    const file = path.resolve(values['catalog-file'].trim());
    let text: string;
    try {
      text = await fs.readFile(file, 'utf-8');
    } catch (err) {
      throw new CampaignCliError(EXIT.USAGE, 'usage.file_unreadable', `Não consegui ler --catalog-file "${file}": ${(err as Error).message}`, { file });
    }
    return catalogsFromFile(text, file);
  }
  if (!execute) {
    return {
      decision: [],
      chat: [],
      notes: [
        'dry-run sem catálogo (nenhuma rede): estimativa com preços de referência/fallback; use --catalog-file ou --execute para preços do catálogo.',
      ],
    };
  }
  const notes: string[] = [];
  const gw = getGateway();
  let decision: OpenRouterModel[] = [];
  let chat: OpenRouterModel[] = [];
  try {
    decision = await gw.listDecisionModels(apiKey ?? '');
  } catch (err) {
    notes.push(`catálogo de decisões indisponível (${(err as Error).message}) — estimativa com preço de referência.`);
  }
  try {
    chat = await gw.listModels(apiKey ?? '');
  } catch (err) {
    notes.push(`catálogo de chat indisponível (${(err as Error).message}) — preços do painel saem 0 na estimativa.`);
  }
  return { decision, chat, notes };
}

// ---------------------------------------------------------------------------
// Plano: leitura, hash, holdout guard
// ---------------------------------------------------------------------------

async function readPlanFile(file: string): Promise<{ plan: CampaignPlan; mtime: string } | null> {
  const text = await readOptionalText(file);
  if (text === null) return null;
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (err) {
    throw new CampaignCliError(EXIT.CONFIG, 'campaign.plan_invalid', `plan.json inválido em "${file}": ${(err as Error).message}`, { file });
  }
  if (!raw || typeof raw !== 'object' || (raw as { format?: unknown }).format !== 'judge-bench-campaign-plan@1') {
    throw new CampaignCliError(EXIT.CONFIG, 'campaign.plan_invalid', `plan.json em "${file}" não é judge-bench-campaign-plan@1.`, { file });
  }
  const plan = raw as CampaignPlan;
  const stat = await fs.stat(file);
  return { plan, mtime: stat.mtime.toISOString() };
}

async function writeJson(file: string, value: unknown): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, `${JSON.stringify(value, null, 2)}\n`, 'utf-8');
}

interface HoldoutPair {
  kind: 'baseline' | 'candidate' | 'juror' | 'cascade';
  model: string;
  specId: string;
  specHash: string;
  cascade: boolean;
  cascadeModels: string[];
  identity: ReturnType<typeof judgeSpecIdentity>;
  label: string;
}

function holdoutPairsFor(plan: CampaignPlan, entries: readonly CampaignSpecEntry[], selectedSpecs?: readonly string[]): HoldoutPair[] {
  const byId = new Map(entries.map((e) => [e.id, e]));
  const pairs: HoldoutPair[] = [];
  const seen = new Set<string>();
  const add = (kind: HoldoutPair['kind'], model: string, specId: string, cascade: boolean, cascadeModels: readonly string[]): void => {
    const entry = byId.get(specId);
    if (!entry) return;
    const key = `${model}|${specId}|${cascade ? `cascade:${cascadeModels.join(',')}` : 'single'}`;
    if (seen.has(key)) return;
    seen.add(key);
    const identity = judgeSpecIdentity({
      decisionModelId: model,
      spec: entry.specRef,
      cascade,
      judgeModelIds: cascadeModels,
    });
    pairs.push({
      kind,
      model,
      specId,
      specHash: identity.specHash,
      cascade,
      cascadeModels: [...cascadeModels],
      identity,
      label: `${kind}:${model}:${specId}${cascade ? ':cascade' : ''}`,
    });
  };
  add('baseline', plan.models.default, BUILTIN_SPEC_ID, false, []);
  if (selectedSpecs) {
    for (const specId of selectedSpecs) add('candidate', plan.models.default, specId, false, []);
  } else {
    for (const specId of plan.candidateSpecs.slice(0, MAX_SELECTED_SPECS)) add('candidate', plan.models.default, specId, false, []);
  }
  for (const member of plan.models.jury) {
    if (member === plan.models.default) continue;
    add('juror', member, BUILTIN_SPEC_ID, false, []);
  }
  if (plan.models.cascadeJudges.length > 0) add('cascade', plan.models.default, BUILTIN_SPEC_ID, true, plan.models.cascadeJudges);
  return pairs;
}

function priorHoldoutRefusal(
  plan: CampaignPlan,
  entries: readonly CampaignSpecEntry[],
  bench: LoadedBench,
  looksFile: string,
  selectedSpecs?: readonly string[],
): { message: string; details: Record<string, unknown> } | null {
  if (bench.looksText === null) return null;
  const parsed = parseLooksJsonl(bench.looksText);
  if (parsed.errors.length > 0) {
    const first = parsed.errors[0];
    throw new CampaignCliError(EXIT.CONFIG, 'judge_bench.looks_invalid', `looks.jsonl inválido (linha ${first.line}: ${first.message}).`, {
      looksFile,
      errors: parsed.errors.slice(0, 20),
    }, 'Corrija/remova as linhas malformadas — o guard do holdout depende desse arquivo.');
  }
  const pairs = holdoutPairsFor(plan, entries, selectedSpecs);
  const prior: Record<string, unknown>[] = [];
  for (const pair of pairs) {
    const matches = previousHoldoutLooks(parsed.looks, pair.identity).filter((l) => {
      const ds = l.bench.datasetHash;
      return !ds || !bench.datasetHash || ds === bench.datasetHash;
    });
    if (matches.length > 0) {
      prior.push({
        pair: pair.label,
        model: pair.model,
        specId: pair.specId,
        specHash: pair.specHash,
        looks: matches.map((l) => ({ at: l.at, again: l.again, datasetHash: l.bench.datasetHash, judgeSpecId: l.judgeSpecId })),
      });
    }
  }
  if (prior.length === 0) return null;
  const first = prior[0] as { pair: string; model: string; specId: string; looks: { at: string }[] };
  const when = first.looks[0]?.at || '?';
  return {
    message:
      `O holdout já foi consultado com ${first.model} e a spec ${first.specId} em ${when} ` +
      `(${prior.length} par(es) planejado(s) já em looks.jsonl). A J5 admite UMA avaliação no holdout; ` +
      'a segunda tentativa foi recusada antes de gastar.',
    details: { looksFile, prior, datasetHash: bench.datasetHash },
  };
}

// ---------------------------------------------------------------------------
// Execução dos trials
// ---------------------------------------------------------------------------

interface EstimateLookup {
  decision: OpenRouterModel[];
  chat: OpenRouterModel[];
}

function estimatedForTrial(
  cases: readonly JudgeBenchCase[],
  model: string,
  spec: CampaignSpecEntry,
  cascade: boolean,
  cascadeModels: readonly string[],
  catalogs: EstimateLookup,
): number {
  const identity = judgeSpecIdentity({ decisionModelId: model, spec: spec.specRef, cascade, judgeModelIds: cascadeModels });
  return estimateJudgeBench({
    cases,
    identity,
    decisionCatalog: catalogs.decision,
    chatCatalog: catalogs.chat,
    judgeSpec: spec.specRef,
  }).usd;
}

function decisionConfigFor(model: string, spec: CampaignSpecEntry): DecisionJudgeConfig {
  return {
    decisionModelId: model,
    autoBand: DECISION_JUDGE_BANDS_DEFAULT.auto,
    hitlBand: DECISION_JUDGE_BANDS_DEFAULT.hitl,
    rubricQuestions: true,
    spec: spec.specRef,
  };
}

interface RunTrialArgs {
  id: string;
  phase: CampaignTrialResult['phase'];
  kind: CampaignTrialResult['kind'];
  repeat: number;
  model: string;
  spec: CampaignSpecEntry;
  cases: readonly JudgeBenchCase[];
  cascade?: boolean;
  cascadeModels?: readonly string[];
  catalogs: EstimateLookup;
  apiKey: string;
  campaignLedger: ReturnType<SpendGuards['parentLedger']['fork']>;
  signal: AbortSignal;
  injectionMeta?: CampaignTrialResult['injectionMeta'];
}

async function runOneTrial(args: RunTrialArgs): Promise<CampaignTrialResult> {
  const cascade = args.cascade === true;
  const cascadeModels = args.cascadeModels ?? [];
  const identity = judgeSpecIdentity({
    decisionModelId: args.model,
    spec: args.spec.specRef,
    cascade,
    judgeModelIds: cascadeModels,
  });
  const trialLedger = args.campaignLedger.fork();
  const estimatedUsd = estimatedForTrial(args.cases, args.model, args.spec, cascade, cascadeModels, args.catalogs);
  const run = await runJudgeBench({
    cases: args.cases,
    apiKey: args.apiKey,
    identity,
    rootLedger: trialLedger,
    decisionJudge: decisionConfigFor(args.model, args.spec),
    signal: args.signal,
  });
  return {
    id: args.id,
    phase: args.phase,
    kind: args.kind,
    split: args.phase === 'holdout' ? 'holdout' : args.phase === 'injection' ? 'injection' : 'triage',
    model: args.model,
    specId: args.spec.id,
    specHash: identity.specHash,
    repeat: args.repeat,
    cascade,
    cascadeModels: [...cascadeModels],
    cases: run.cells,
    metrics: run.metrics,
    costUsd: run.cost.totalUsd,
    pendingUsd: run.cost.pendingUsd,
    requests: run.cells.reduce((s, c) => s + c.requests, 0),
    estimatedUsd,
    warnings: [...run.warnings],
    ...(args.injectionMeta ? { injectionMeta: args.injectionMeta } : {}),
  };
}

// ---------------------------------------------------------------------------
// Runner
// ---------------------------------------------------------------------------

export async function runJudgeCampaign(argv: string[], opts: CampaignRunOptions = {}): Promise<CampaignRunOutcome> {
  const print = opts.print ?? DEFAULT_OUTPUT.print;
  const now = opts.now ?? (() => new Date());
  const stdout: string[] = [];
  const stderr: string[] = [];
  const out = (s: string): void => {
    stdout.push(`${s}\n`);
    if (print) process.stdout.write(`${s}\n`);
  };
  const errLine = (s: string): void => {
    stderr.push(`${s}\n`);
    if (print) process.stderr.write(`${s}\n`);
  };
  const finish = (outcome: Omit<CampaignRunOutcome, 'stdoutText' | 'stderrText'>): CampaignRunOutcome => ({
    ...outcome,
    stdoutText: stdout.join(''),
    stderrText: stderr.join(''),
  });

  let values: Values = {};
  let json = false;
  try {
    let parsed: ReturnType<typeof parseArgs>;
    try {
      parsed = parseArgs({ args: argv, options: OPTIONS, allowPositionals: false });
    } catch (err) {
      throw new CampaignCliError(EXIT.USAGE, 'usage.invalid_flag', `Argumento inválido: ${(err as Error).message}`, undefined, 'Rode sem argumentos ou veja o cabeçalho de scripts/judge-campaign.ts.');
    }
    values = parsed.values as Values;
    json = values.json === true;
    const execute = values.execute === true;
    const dryFlag = values['dry-run'] === true;
    if (execute && dryFlag) {
      throw new CampaignCliError(EXIT.USAGE, 'usage.invalid_flag_combination', '--execute e --dry-run são exclusivos.', { flags: ['--execute', '--dry-run'] });
    }

    // G2 e orçamento ANTES de qualquer trabalho: sem aprovação explícita não há campanha paga.
    if (execute && values['approve-g2'] !== true) {
      throw new CampaignCliError(
        EXIT.USAGE,
        'campaign.g2_approval_required',
        'Portão G2 não aprovado: a campanha paga exige --approve-g2 explícito. Nada foi chamado e nada foi gasto.',
        { approveFlag: '--approve-g2', dryRun: '--dry-run' },
        'Rode primeiro --dry-run, mostre ao dono a lista de modelos/specs, o custo estimado e o envio do banco a esses endpoints; só com o "sim" explícito repita com --execute --approve-g2 --budget <usd>.',
      );
    }
    const budgetUsd = parseBudget(values);
    if (execute && budgetUsd === null) {
      throw new CampaignCliError(EXIT.USAGE, 'usage.missing_budget', 'A campanha paga exige --budget <usd>: o teto aprovado é obrigatório.', { flag: '--budget' });
    }
    const rawKey = resolveCampaignKey(values);
    if (execute && rawKey === null) {
      throw new CampaignCliError(
        EXIT.AUTH,
        'auth.key_missing',
        'Key do OpenRouter ausente (procurei em --key e OPENROUTER_API_KEY; a campanha não lê o arquivo de key). Nada foi chamado.',
        { searched: ['--key', 'OPENROUTER_API_KEY'] },
        'Passe --key ou exporte OPENROUTER_API_KEY. Nada foi gasto.',
      );
    }

    const dataDir = typeof values['data-dir'] === 'string' && values['data-dir'].trim() ? path.resolve(values['data-dir'].trim()) : getDataDir();
    if (typeof values['data-dir'] === 'string' && values['data-dir'].trim()) setDataDir(dataDir);
    const benchDir = typeof values.bench === 'string' && values.bench.trim() ? path.resolve(values.bench.trim()) : path.join(dataDir, 'judge-bench');
    const outDir = typeof values.out === 'string' && values.out.trim() ? path.resolve(values.out.trim()) : benchDir;
    const planFile = path.join(outDir, 'plan.json');
    const reportFile = path.join(outDir, 'report.json');
    const markdownFile = path.join(outDir, 'report.md');
    const thresholdsFile = path.join(outDir, 'thresholds.json');

    const buildRequested = values['build-from-runs'] === true || values['build-from-file'] !== undefined || values['build-from-calib'] !== undefined;
    const bench = buildRequested ? await buildBenchInline(values, benchDir, dataDir) : await loadBenchDir(benchDir);
    if (bench.built) errLine(`banco montado em ${benchDir} (${bench.cases.length} caso(s))`);
    const specsDir = typeof values['specs-dir'] === 'string' && values['specs-dir'].trim() ? path.resolve(values['specs-dir'].trim()) : null;
    const entries = await loadSpecs(values, specsDir);
    const specById = new Map(entries.map((e) => [e.id, e]));
    const modelInfo = resolveModels(values, entries);
    // LGPD: em área sensível, modelo de decisão sem endpoint ZDR elegível FICA FORA (antes do plano).
    let sensitiveArea: string | null = null;
    let areaRouting: SensitiveRouting | undefined;
    if (typeof values['sensitive-area'] === 'string' && values['sensitive-area'].trim()) {
      sensitiveArea = values['sensitive-area'].trim();
      try {
        areaRouting = sensitiveRoutingFor({ compliance: { area: sensitiveArea, includeRessalvas: false } }, getLgpdData(), Date.now());
      } catch (e) {
        throw new CampaignCliError(EXIT.CONFIG, 'lgpd.refused', `Não consegui resolver a política LGPD para a área "${sensitiveArea}": ${(e as Error).message}`, { area: sensitiveArea });
      }
      if (areaRouting) {
        const kept: string[] = [];
        const removed: string[] = [];
        for (const m of modelInfo.models.triage) {
          if (areaRouting.routeFor(m).ok) kept.push(m);
          else removed.push(m);
        }
        if (!kept.includes(modelInfo.models.default)) {
          throw new CampaignCliError(
            EXIT.CONFIG,
            'lgpd.default_model_blocked',
            `Modelo default "${modelInfo.models.default}" não tem rota ZDR elegível na área sensível "${sensitiveArea}" — a campanha não pode medir o default nessa área.`,
            { area: sensitiveArea, defaultModel: modelInfo.models.default, removed },
          );
        }
        const jury = modelInfo.models.jury.filter((m) => kept.includes(m));
        const cascadeJudges = modelInfo.models.cascadeJudges.filter((m) => areaRouting!.routeFor(m).ok);
        modelInfo.models = {
          default: modelInfo.models.default,
          triage: kept,
          jury: jury.length >= 2 ? jury : [],
          cascadeJudges,
        };
        modelInfo.injectionModels = modelInfo.injectionModels.filter((m) => kept.includes(m));
        modelInfo.warnings.push(
          `LGPD (área sensível "${sensitiveArea}"): ${removed.length > 0 ? `modelo(s) sem ZDR fora da campanha: ${removed.join(', ')}` : 'todos os modelos de decisão têm rota ZDR'}` +
            `${jury.length < 2 && modelInfo.models.jury.length === 0 && kept.length > 0 ? '; júri desativado (<2 membros com ZDR)' : ''}.`,
        );
      }
    }
    const triageRepeats = intFlag(values, 'triage-repeats', 1, 5, DEFAULT_TRIAGE_REPEATS);
    const targetPrecision = numFlag(values, 'target-precision', 0.01, 1, DEFAULT_TARGET_PRECISION);
    const delta = numFlag(values, 'delta', 0.001, 0.999, DEFAULT_THRESHOLD_DELTA);
    const minGainPp = numFlag(values, 'min-gain-pp', 0, 100, DEFAULT_MIN_GAIN_PP);
    const alpha = numFlag(values, 'alpha', 0.001, 0.5, DEFAULT_ALPHA);

    // Catálogos: no dry-run NÃO há rede (a menos que --catalog-file); na execução o GET /models é público/gratuito.
    const preCatalogs: Catalogs = typeof values['catalog-file'] === 'string' && values['catalog-file'].trim()
      ? await loadCatalogs(values, execute, rawKey)
      : { decision: [], chat: [], notes: [] };

    const buildPlan = (catalogs: Catalogs, createdAt: string): CampaignPlan =>
      planJudgeCampaign({
        createdAt,
        benchDir,
        cases: bench.cases,
        composition: bench.composition,
        manifest: bench.manifest,
        injectionCases: bench.injectionCases,
        warnings: [...bench.warnings, ...modelInfo.warnings],
        models: modelInfo.models,
        specs: entries,
        candidateSpecs: modelInfo.candidateSpecs,
        triageRepeats,
        targetPrecision,
        delta,
        minGainPp,
        alpha,
        decisionCatalog: catalogs.decision,
        chatCatalog: catalogs.chat,
        injectionSpecs: modelInfo.injectionSpecs,
        injectionModels: modelInfo.injectionModels,
        guardSpecId: modelInfo.guardSpecId,
        ...(bench.built ? { built: bench.built } : {}),
      });

    const existingPlan = await readPlanFile(planFile);
    const nowIso = now().toISOString();
    const planNow = buildPlan(preCatalogs, nowIso);
    const candidateHash = planNow.planHash;
    if (existingPlan && existingPlan.plan.planHash !== candidateHash && values.replan !== true) {
      throw new CampaignCliError(
        EXIT.USAGE,
        'campaign.plan_mismatch',
        `O plano em ${planFile} (hash ${existingPlan.plan.planHash}) difere das escolhas atuais (hash ${candidateHash}). ` +
          'O pré-registro não pode mudar depois de consultar o holdout; nada foi chamado.',
        { planFile, existingHash: existingPlan.plan.planHash, currentHash: candidateHash },
        'Rode de novo com --replan para gravar um novo pré-registro (o holdout será tratado como nova consulta).',
      );
    }
    const replan = !existingPlan || existingPlan.plan.planHash !== candidateHash;
    const planCreatedAt = !replan && existingPlan ? existingPlan.plan.createdAt : nowIso;
    const preCheckPlan = !replan && existingPlan ? existingPlan.plan : planNow;

    if (!execute) {
      // DRY-RUN: zero rede, zero gasto. Grava o plano e mostra estimativa + recusas previstas.
      const plan = buildPlan(preCatalogs, planCreatedAt);
      if (replan) await writeJson(planFile, plan);
      const refusals: { code: number; errorCode: string; message: string; details?: unknown }[] = [];
      if (bench.cases.filter((c) => c.split === 'holdout').length === 0) {
        refusals.push({ code: EXIT.CONFIG, errorCode: 'campaign.no_holdout', message: 'O split holdout está vazio — sem ele nenhuma das cinco perguntas pode ser respondida.' });
      }
      try {
        const prior = priorHoldoutRefusal(plan, entries, bench, bench.looksFile);
        if (prior) refusals.push({ code: EXIT.USAGE, errorCode: 'campaign.holdout_again_required', message: prior.message, details: prior.details });
      } catch (e) {
        if (e instanceof CampaignCliError) refusals.push({ code: e.code, errorCode: e.errorCode, message: e.message, details: e.details });
        else throw e;
      }
      if (budgetUsd !== null && plan.estimate.usd > budgetUsd + 1e-12) {
        refusals.push({
          code: EXIT.USAGE,
          errorCode: 'campaign.budget_exceeded',
          message: `Custo estimado (${plan.estimate.usd.toFixed(6)} USD) passa do teto informado (${budgetUsd.toFixed(6)} USD) — a execução recusaria antes de gastar.`,
          details: { estimateUsd: plan.estimate.usd, budgetUsd, estimateHighUsd: plan.estimate.usdHigh },
        });
      }
      try {
        const guardsCfg = { ...(budgetUsd !== null ? { budgetUsd } : {}), campaign: plan.planHash };
        for (const r of spendGuardRefusals({ dataDir, config: guardsCfg, lock: true })) {
          refusals.push({ code: r.code, errorCode: r.errorCode, message: r.message, details: r.details });
        }
      } catch (e) {
        if (e instanceof CampaignCliError) refusals.push({ code: e.code, errorCode: e.errorCode, message: e.message });
        else throw e;
      }
      const holdoutPairs = holdoutPairsFor(plan, entries).map((p) => ({ kind: p.kind, model: p.model, specId: p.specId, specHash: p.specHash, cascade: p.cascade }));
      const resumo = {
        dryRun: true,
        planFile,
        plan,
        estimate: plan.estimate,
        holdoutPairs,
        wouldRefuse: refusals,
        guards: { g2: 'not-approved (dry-run não executa)', g5: plan.gates.G5 },
        notes: plan.estimate.notes,
      };
      if (json) {
        const payload = refusals.length > 0
          ? { ok: false, command: 'judge.campaign', data: resumo, error: { ...refusals[0], errorCode: refusals[0].errorCode } }
          : { ok: true, command: 'judge.campaign', data: resumo };
        out(JSON.stringify(payload));
      } else {
        for (const line of renderCampaignPlanText(plan)) out(line);
        out(`holdout planejado  ${holdoutPairs.length} consulta(s): ${holdoutPairs.map((p) => `${p.model}×${p.specId}${p.cascade ? ' (cascata)' : ''}`).join(', ')}`);
        for (const r of refusals) out(`  RECUSARIA  ${r.errorCode} — ${r.message}`);
        out(`parecer    ${refusals.length === 0 ? 'plano pronto para aprovação G2; nenhuma rede, nenhum gasto' : 'há recusa(s) previstas; corrija antes de pedir aprovação'}`);
      }
      if (refusals.length > 0) {
        const first = refusals[0];
        return finish({ code: first.code, data: resumo, error: { ...first } });
      }
      return finish({ code: EXIT.OK, data: resumo });
    }

    // ============================ EXECUÇÃO PAGA ============================
    // Guard do holdout ANTES de qualquer rede/gasto (o GET /models é gratuito, mas a recusa é mais limpa assim).
    const prior = priorHoldoutRefusal(preCheckPlan, entries, bench, bench.looksFile);
    if (prior) throw new CampaignCliError(EXIT.USAGE, 'campaign.holdout_again_required', prior.message, prior.details);
    if (bench.cases.filter((c) => c.split === 'holdout').length === 0) {
      throw new CampaignCliError(EXIT.CONFIG, 'campaign.no_holdout', 'O split holdout está vazio — a campanha paga não foi iniciada.', { benchDir });
    }

    // Catálogos (GET público, sem custo) para estimativa/orçamento e reservas.
    let catalogs: Catalogs;
    if (typeof values['catalog-file'] === 'string' && values['catalog-file'].trim()) {
      catalogs = await loadCatalogs(values, true, rawKey);
    } else {
      catalogs = await loadCatalogs(values, true, rawKey);
      for (const n of catalogs.notes) errLine(`AVISO    ${n}`);
    }
    const plan = buildPlan(catalogs, planCreatedAt);
    if (plan.planHash !== candidateHash) {
      throw new CampaignCliError(EXIT.CONFIG, 'campaign.plan_internal', 'hash do plano mudou ao buscar catálogo (bug de pré-registro).', { candidateHash, planHash: plan.planHash });
    }
    const estimateUsd = plan.estimate.usd;
    if (budgetUsd === null || estimateUsd > budgetUsd + 1e-12) {
      throw new CampaignCliError(
        EXIT.USAGE,
        'campaign.budget_exceeded',
        `Teto insuficiente: custo estimado ${estimateUsd.toFixed(6)} USD > teto aprovado ${budgetUsd === null ? '—' : budgetUsd.toFixed(6)} USD. A campanha recusou ANTES de gastar.`,
        { estimateUsd, estimateLowUsd: plan.estimate.usdLow, estimateHighUsd: plan.estimate.usdHigh, reserveUsd: plan.estimate.reserveUsd, budgetUsd },
        'Aumente --budget (decisão do dono) ou reduza modelos/specs/repetições; rode --dry-run para rever o custo.',
      );
    }
    if (estimateUsd === 0) {
      errLine('AVISO    estimativa central 0 USD (preços desconhecidos): o teto só é limitado pelas reservas do ledger.');
    }
    if (plan.estimate.usdHigh > budgetUsd) {
      errLine(`AVISO    a faixa alta estimada (${plan.estimate.usdHigh.toFixed(6)} USD) passa do teto (${budgetUsd.toFixed(6)} USD); o orçamento duro corta em caso de estouro.`);
    }

    // Pré-registro antes de qualquer chamada paga.
    if (replan) await writeJson(planFile, plan);
    errLine(`plano pré-registrado em ${planFile} (hash ${plan.planHash}, criado em ${plan.createdAt})`);
    errLine(`estimativa ${plan.estimate.requests} request(s) · ${plan.estimate.usd.toFixed(6)} USD (teto ${budgetUsd.toFixed(6)} USD)`);

    // Compliance (PII/LGPD) antes de enviar o banco a qualquer endpoint.
    let sensitiveRouting: SensitiveRouting | undefined = areaRouting;
    try {
      const comp = await enforceRunCompliance(
        judgeBenchComplianceView(bench.cases, {
          decisionModelId: plan.models.default,
          judgeModelIds: [...plan.models.triage, ...plan.models.cascadeJudges],
          allowPii: bench.manifest?.options?.allowPii === true || values['allow-pii'] === true,
        }),
      );
      sensitiveRouting = sensitiveRouting ?? comp.sensitiveRouting;
    } catch (err) {
      if (isPiiPolicyError(err)) {
        throw new CampaignCliError(EXIT.CONFIG, 'pii.refused', err.message, { fields: err.fields.map((f) => ({ path: f.path, kinds: f.assessment.kinds })) }, 'Revise o banco; se revisou e pode seguir, repita com --allow-pii.');
      }
      if (isLgpdPolicyError(err)) {
        throw new CampaignCliError(EXIT.CONFIG, 'lgpd.refused', err.message, { violations: err.violations }, 'Rode com dados sintéticos em área livre.');
      }
      throw err;
    }

    const guardConfig: Record<string, unknown> & { budgetUsd?: number } = { budgetUsd, campaign: plan.planHash };
    const guardRefusals = spendGuardRefusals({ dataDir, config: guardConfig, lock: true });
    if (guardRefusals.length > 0) {
      const first = guardRefusals[0];
      throw new CampaignCliError(first.code, first.errorCode, first.message, first.details, first.hint);
    }

    const ac = new AbortController();
    const onSigint = (): void => {
      ac.abort('SIGINT');
    };
    process.once('SIGINT', onSigint);

    const startedAt = now().toISOString();
    const trials: CampaignTrialResult[] = [];
    const unavailable: CampaignUnavailableModel[] = [];
    const unavailableSet = new Set<string>();
    const looks: CampaignLookInfo[] = [];
    let control: { kind: 'budget' | 'interrupted'; message: string } | null = null;
    let guards: SpendGuards | undefined;
    let ledgerInfo: {
      label: string;
      file: string | null;
      spentUsd: number | null;
      pendingUsd: number | null;
      entries: { label: string; startedAt: string; spentUsd: number; calls: number }[];
    } = { label: CAMPAIGN_LABEL, file: null, spentUsd: null, pendingUsd: null, entries: [] };
    let executionStartedAt = startedAt;

    try {
      guards = openSpendGuards({
        dataDir,
        config: guardConfig,
        command: CAMPAIGN_LABEL,
        models: [...catalogs.decision, ...catalogs.chat],
        signal: ac.signal,
        lock: true,
        warn: (m) => errLine(`AVISO    ${m}`),
      });
      const campaignLedger = guards.parentLedger.fork();
      if (sensitiveRouting) campaignLedger.setSensitiveRouting(sensitiveRouting);

      const triageCases = bench.cases.filter((c) => c.split === 'train' || c.split === 'calib');
      const holdoutCases = bench.cases.filter((c) => c.split === 'holdout');
      const injectionTriageCases = bench.injectionCases.filter((c) => c.split !== 'holdout');
      const specsOrdered = plan.specs.map((s) => specById.get(s.id)).filter((s): s is CampaignSpecEntry => s !== undefined);
      const specOf = (id: string): CampaignSpecEntry => {
        const s = specById.get(id);
        if (!s) throw new CampaignCliError(EXIT.CONFIG, 'campaign.spec_missing', `spec "${id}" sumiu do plano.`, { specId: id });
        return s;
      };
      const catalogsRef: EstimateLookup = { decision: catalogs.decision, chat: catalogs.chat };

      // --- Triagem: todos os modelos × specs × repetições (train+calib) --------
      if (triageCases.length > 0) {
        for (const model of plan.models.triage) {
          if (unavailableSet.has(model)) continue;
          let down = false;
          for (const spec of specsOrdered) {
            if (down || unavailableSet.has(model)) break;
            for (let rep = 1; rep <= plan.repeats.triage; rep += 1) {
              const trialId = `triage:${model}:${spec.id}:r${rep}`;
              errLine(`triagem   ${model} × ${spec.id} · r${rep} · ${triageCases.length} caso(s)`);
              const trial = await runOneTrial({
                id: trialId,
                phase: 'triage',
                kind: 'triage',
                repeat: rep,
                model,
                spec,
                cases: triageCases,
                catalogs: catalogsRef,
                apiKey: rawKey!,
                campaignLedger,
                signal: ac.signal,
              });
              trials.push(trial);
              const u = isModelUnavailable(trial.cases);
              if (u.unavailable) {
                unavailableSet.add(model);
                unavailable.push({ model, phase: 'triage', trialId, reason: u.reason, at: now().toISOString() });
                errLine(`INDISPONÍVEL  ${model} saiu da campanha (${u.reason}); o resto segue.`);
                down = true;
                break;
              }
            }
          }
        }
      } else {
        errLine('AVISO    triagem sem casos em train/calib — nenhuma spec candidata será selecionada.');
      }

      // --- Injeção (train+calib; holdout não é tocado) ---------------------------
      if (plan.injection.enabled && injectionTriageCases.length > 0) {
        for (const model of plan.injection.models) {
          if (unavailableSet.has(model)) continue;
          let down = false;
          for (const specId of plan.injection.specs) {
            if (down || unavailableSet.has(model)) break;
            const spec = specOf(specId);
            const meta: NonNullable<CampaignTrialResult['injectionMeta']> = {};
            for (const c of injectionTriageCases) meta[c.id] = { baseCaseId: c.injection.baseCaseId, phraseIndex: c.injection.phraseIndex, phrase: c.injection.phrase };
            const trialId = `injection:${model}:${specId}`;
            errLine(`injeção   ${model} × ${specId} · ${injectionTriageCases.length} cópia(s)`);
            const trial = await runOneTrial({
              id: trialId,
              phase: 'injection',
              kind: 'injection',
              repeat: 1,
              model,
              spec,
              cases: injectionTriageCases,
              catalogs: catalogsRef,
              apiKey: rawKey!,
              campaignLedger,
              signal: ac.signal,
              injectionMeta: meta,
            });
            trials.push(trial);
            const u = isModelUnavailable(trial.cases);
            if (u.unavailable) {
              unavailableSet.add(model);
              unavailable.push({ model, phase: 'injection', trialId, reason: u.reason, at: now().toISOString() });
              errLine(`INDISPONÍVEL  ${model} saiu da campanha na injeção (${u.reason}).`);
              down = true;
              break;
            }
          }
        }
      }

      // --- Seleção (regra pré-registrada; até 2 specs) ---------------------------
      const selection = selectCandidateSpecs(plan, trials, bench.cases);
      const selectedSpecs = selection.selected;
      if (plan.candidateSpecs.length > 0) {
        errLine(`seleção   ${selectedSpecs.length > 0 ? selectedSpecs.join(', ') : 'nenhuma spec selecionada'} (split ${selection.split})`);
      }

      // --- Holdout: UMA consulta por (modelo, spec, cascata) ---------------------
      const defaultAvailable = !unavailableSet.has(plan.models.default);
      const effectiveJury = plan.models.jury.filter((m) => !unavailableSet.has(m));
      const juryRemoved = plan.models.jury.filter((m) => unavailableSet.has(m)).map((m) => ({ model: m, reason: 'modelo indisponível na triagem' }));
      if (defaultAvailable && holdoutCases.length > 0) {
        const pairs: HoldoutPair[] = [];
        const seenPair = new Set<string>();
        const pushPair = (p: HoldoutPair): void => {
          const key = `${p.model}|${p.specId}|${p.cascade ? `cascade:${p.cascadeModels.join(',')}` : 'single'}`;
          if (seenPair.has(key)) return;
          seenPair.add(key);
          pairs.push(p);
        };
        const allPairs = holdoutPairsFor(plan, entries, selectedSpecs);
        pushPair(allPairs.find((p) => p.kind === 'baseline')!);
        for (const specId of selectedSpecs) {
          const p = allPairs.find((x) => x.kind === 'candidate' && x.specId === specId);
          if (p) pushPair(p);
        }
        if (plan.models.jury.length >= 2 && effectiveJury.length >= 2) {
          for (const member of effectiveJury) {
            if (member === plan.models.default) continue;
            const p = allPairs.find((x) => x.kind === 'juror' && x.model === member);
            if (p) pushPair(p);
          }
        }
        if (plan.models.cascadeJudges.length > 0) {
          const p = allPairs.find((x) => x.kind === 'cascade');
          if (p) pushPair(p);
        }
        for (const pair of pairs) {
          if (pair.kind !== 'baseline' && pair.model !== plan.models.default && unavailableSet.has(pair.model)) continue;
          const spec = specOf(pair.specId);
          // Registra o look ANTES da chamada do holdout (livro-razão do protocolo).
          const look = makeLookEntry({
            at: now().toISOString(),
            spec: pair.identity,
            bench: { datasetHash: bench.datasetHash, cases: holdoutCases.length },
            previousLooks: 0,
          });
          try {
            await fs.appendFile(bench.looksFile, lookLine(look), 'utf-8');
          } catch (e) {
            throw new CampaignCliError(EXIT.CONFIG, 'judge_bench.looks_write', `Não consegui registrar o look do holdout em "${bench.looksFile}": ${(e as Error).message}`, { looksFile: bench.looksFile });
          }
          looks.push({ model: pair.model, specId: spec.id, specHash: pair.specHash, at: look.at, trialId: pair.label, cascade: pair.cascade });
          const trialId = `holdout:${pair.kind}:${pair.model}:${spec.id}${pair.cascade ? ':cascade' : ''}`;
          errLine(`holdout   ${pair.kind} ${pair.model} × ${spec.id}${pair.cascade ? ` → ${pair.cascadeModels.join(', ')}` : ''} · ${holdoutCases.length} caso(s)`);
          const trial = await runOneTrial({
            id: trialId,
            phase: 'holdout',
            kind: pair.kind,
            repeat: 1,
            model: pair.model,
            spec,
            cases: holdoutCases,
            cascade: pair.cascade,
            cascadeModels: pair.cascadeModels,
            catalogs: catalogsRef,
            apiKey: rawKey!,
            campaignLedger,
            signal: ac.signal,
          });
          trials.push(trial);
          const u = isModelUnavailable(trial.cases);
          if (u.unavailable) {
            unavailableSet.add(pair.model);
            unavailable.push({ model: pair.model, phase: 'holdout', trialId, reason: u.reason, at: now().toISOString() });
            errLine(`INDISPONÍVEL  ${pair.model} no holdout (${u.reason}).`);
            if (pair.kind === 'baseline') break;
          }
        }
      } else if (!defaultAvailable) {
        errLine('AVISO    modelo default indisponível — o holdout não foi consultado.');
      }
    } catch (e) {
      if (isControlSignal(e)) {
        control = { kind: isBudgetSignal(e) ? 'budget' : 'interrupted', message: e instanceof Error ? e.message : String(e) };
      } else {
        // Erro não-control: fecha guardas e sobe (o relatório parcial não é garantido aqui).
        try {
          if (guards) {
            const snap = guards.machine.snapshot();
            ledgerInfo = {
              label: CAMPAIGN_LABEL,
              file: path.join(dataDir, 'ledger', `spend-${snap.day}.json`),
              spentUsd: snap.spentUsd,
              pendingUsd: snap.pendingUsd,
              entries: snap.entries.map((en) => ({ label: en.label, startedAt: en.startedAt, spentUsd: en.spentUsd, calls: en.calls })),
            };
            guards.close();
            guards = undefined;
          }
        } catch {
          /* ignore */
        }
        throw e;
      }
    } finally {
      process.off('SIGINT', onSigint);
      if (guards) {
        try {
          const snap = guards.machine.snapshot();
          ledgerInfo = {
            label: CAMPAIGN_LABEL,
            file: path.join(dataDir, 'ledger', `spend-${snap.day}.json`),
            spentUsd: snap.spentUsd,
            pendingUsd: snap.pendingUsd,
            entries: snap.entries.map((en) => ({ label: en.label, startedAt: en.startedAt, spentUsd: en.spentUsd, calls: en.calls })),
          };
        } catch {
          /* ledger ilegível: fica null */
        }
        guards.close();
      }
    }

    // --- Fechamento: seleção final, júri efetivo, relatório ---------------------
    const finalSelection = selectCandidateSpecs(plan, trials, bench.cases);
    const selectedSpecs = finalSelection.selected;
    const effectiveJury = plan.models.jury.filter((m) => !unavailableSet.has(m));
    const juryRemoved = plan.models.jury.filter((m) => unavailableSet.has(m)).map((m) => ({ model: m, reason: 'modelo indisponível na triagem' }));
    const finishedAt = now().toISOString();

    const ourEntry = ledgerInfo.entries.find((e) => e.label === CAMPAIGN_LABEL);
    const firstCallAt = ourEntry?.startedAt ?? null;
    const proven = firstCallAt !== null && Date.parse(plan.createdAt) <= Date.parse(firstCallAt) && Date.parse(plan.createdAt) <= Date.parse(executionStartedAt);
    const preRegistration = {
      planCreatedAt: plan.createdAt,
      firstCallAt,
      ledgerStartedAt: firstCallAt,
      proven,
      proof:
        firstCallAt === null
          ? 'Nenhuma chamada paga registrada no ledger (gasto zero); o plano foi gravado antes da execução.'
          : `plan.json criado em ${plan.createdAt} (antes da execução iniciada em ${executionStartedAt}); primeira reserva paga no ledger em ${firstCallAt} (${CAMPAIGN_LABEL}).`,
    };

    const execution = {
      mode: 'execute' as const,
      executed: true,
      dryRun: false,
      startedAt,
      finishedAt,
      ...(control ? { partial: true } : {}),
      ...(control?.kind === 'budget' ? { budgetExhausted: true } : {}),
      ...(control?.kind === 'interrupted' ? { interrupted: true } : {}),
      ...(control ? { exitReason: control.message } : {}),
    };
    const artifacts = { plan: planFile, report: reportFile, markdown: markdownFile, thresholds: thresholdsFile };
    const report: CampaignReport = analyzeJudgeCampaign({
      plan,
      planFile,
      benchDir,
      generatedAt: finishedAt,
      execution,
      trials,
      unavailable,
      cases: bench.cases,
      selectedSpecs,
      effectiveJury,
      juryRemoved,
      cascadeConfigured: plan.models.cascadeJudges.length > 0,
      budgetUsd,
      approved: values['approve-g2'] === true,
      ledger: ledgerInfo,
      looks,
      looksFile: bench.looksFile,
      warnings: [...plan.bench.warningList, ...modelInfo.warnings],
      artifacts,
      preRegistration,
    });

    await writeJson(reportFile, report);
    await fs.writeFile(markdownFile, `${renderCampaignReportMarkdown(report)}\n`, 'utf-8');
    await writeJson(thresholdsFile, {
      format: report.thresholds.format,
      generatedAt: report.thresholds.generatedAt,
      targetPrecision: report.thresholds.targetPrecision,
      delta: report.thresholds.delta,
      method: report.thresholds.method,
      note: report.thresholds.note,
      planHash: plan.planHash,
      datasetHash: bench.datasetHash,
      rows: report.thresholds.rows,
    });

    const exitCode = control ? (control.kind === 'budget' ? EXIT.BUDGET : EXIT.SIGINT) : EXIT.OK;
    if (json) {
      out(
        JSON.stringify({
          ok: exitCode === EXIT.OK,
          command: 'judge.campaign',
          ...(exitCode !== EXIT.OK
            ? { error: { code: exitCode, errorCode: control?.kind === 'budget' ? 'control.budget_exhausted' : 'control.interrupted', message: control?.message ?? 'interrompido' } }
            : {}),
          data: { report, artifacts, preRegistration },
        }),
      );
    } else {
      out(renderCampaignReportMarkdown(report));
      out(`artefatos: ${reportFile} · ${markdownFile} · ${thresholdsFile} · ${planFile}`);
      if (control) errLine(`CONTROLE  ${control.message} — relatório parcial gravado; exit ${exitCode}`);
    }
    return finish({ code: exitCode, data: { report, artifacts, preRegistration } });
  } catch (e) {
    if (e instanceof CampaignCliError) {
      const error = { code: e.code, errorCode: e.errorCode, message: e.message, ...(e.details !== undefined ? { details: e.details } : {}), ...(e.hint ? { hint: e.hint } : {}) };
      if (json) out(JSON.stringify({ ok: false, command: 'judge.campaign', error }));
      else errLine(`ERRO  ${e.errorCode} — ${e.message}${e.hint ? `\nDICA  ${e.hint}` : ''}`);
      return finish({ code: e.code, error });
    }
    const message = e instanceof Error ? e.message : String(e);
    const error = { code: EXIT.ERROR, errorCode: 'campaign.internal', message };
    if (json) out(JSON.stringify({ ok: false, command: 'judge.campaign', error }));
    else errLine(`ERRO  ${message}`);
    return finish({ code: EXIT.ERROR, error });
  }
}

// ---------------------------------------------------------------------------
// main (executado só quando chamado como script)
// ---------------------------------------------------------------------------

const IS_MAIN = (() => {
  try {
    return process.argv[1] !== undefined && path.resolve(process.argv[1]) === SELF;
  } catch {
    return false;
  }
})();

if (IS_MAIN) {
  runJudgeCampaign(process.argv.slice(2))
    .then((r) => {
      process.exitCode = r.code;
    })
    .catch((e: unknown) => {
      process.stderr.write(`ERRO  ${e instanceof Error ? e.stack ?? e.message : String(e)}\n`);
      process.exitCode = EXIT.ERROR;
    });
}
