#!/usr/bin/env node
// Harness do PRIMEIRO CASO REAL (V2 do ROADMAP — §7 V2) — `npx tsx scripts/real-case.ts`.
//
// O que este script faz:
//   • `plan`     valida os pré-requisitos SEM rede e SEM gasto: biblioteca com
//                ≥ 200 itens ancorados e rotulados, curadoria 100% aprovada,
//                aprovação G3 (conjunto + área LGPD + prompt + modelo +
//                orçamento + teto diário + aprovação em lote), rota LGPD/ZDR e
//                o plano de poder do laboratório F1. Sem G3, sai 10 (portão)
//                e lista o que o dono precisa decidir;
//   • `dry-run`  roda o `train --dry-run` REAL (só catálogo público, zero
//                gasto) e captura faixa prevista de custo e chamadas;
//   • `run`      só com G3 aprovado: confere o dry-run, roda UMA sessão de
//                `train` com `--output-format ndjson --idempotency-key
//                --budget --yes --require-approved`, captura custo real ×
//                previsto, confere holdout consultado no máximo UMA vez,
//                re-ponteia as runs com `runs reproduce --replay` (exit 0, US$ 0),
//                gera `sessions report` (HTML/MD fora do git), classifica o
//                resultado em uma das três categorias honestas e escreve o
//                recap agregado em `recaps/caso-real-<data>.md`;
//   • `verify`   reexecuta a verificação (relatório, replay, custo, holdout,
//                git, recap) sobre uma sessão já terminada, sem gastar.
//
// O que este script NÃO faz (por construção):
//   • NÃO gasta por default: `run` exige a subcategoria explícita E um arquivo
//     de aprovação G3 válido (`--g3 <arquivo>`); `plan` não chama o CLI nem a
//     rede; `dry-run` só lê o catálogo público;
//   • NÃO aprova itens em lote (`library review --approve` é ato do dono); só
//     confere o estado `aprovado` + contentHash atual e o revisor gravado;
//   • NÃO commita, NÃO cria branch, NÃO lê `.env` nem `~/.prompt-builder`
//     quando `--data-dir` é informado;
//   • NÃO inventa estatística: o poder vem do laboratório F1
//     (`src/engine/gateLab/`), o texto/veredito de holdout vem de
//     `sessionConfirmationText` (fonte única) e os números do relatório vêm de
//     `sessions report`. Enquanto a E1 não entrega `rigor.ts`/`outcome`, a
//     categoria "sem ganho detectável acima de X pp" usa o plano do F1 para o
//     ganho-alvo aprovado no G3 (o mesmo simulador que o planejador da E1 vai
//     chamar) — ver `classifyOutcome`.
//
// Uso:
//   npx tsx scripts/real-case.ts plan    --config arena.json --g3 g3.json
//   npx tsx scripts/real-case.ts dry-run --config arena.json --g3 g3.json --budget 10
//   npx tsx scripts/real-case.ts run     --config arena.json --g3 g3.json --dataset dados.csv --budget 10
//   npx tsx scripts/real-case.ts verify  --session <id> --config arena.json --g3 g3.json
//
// Saída: stdout = payload JSON (um objeto `caso-real-report@1`); stderr =
// narração. A aprovação G3 e o checklist moram em `recaps/caso-real-TEMPLATE.md`.

import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

import { EXIT } from '../src/cli/output.js';
import { resolveHome } from '../src/cli/context.js';
import { readConfigFile, type LibraryCuration } from '../src/cli/commands/run.js';
import { readDailySnapshot } from '../src/cli/spendLedger.js';
import {
  AREA_LIVRE,
  allowlistHealth,
  assertRunCompliance,
  assertRunPii,
  getLgpdData,
  isLgpdPolicyError,
  isPiiPolicyError,
  isSensitiveArea,
  runModelRoles,
  sensitiveRoute,
  type AllowlistHealth,
} from '../src/lgpd.js';
import { listItems } from '../src/library.js';
import {
  computeContentHash,
  hasGabarito,
  isApproved,
  type LibraryItem,
} from '../src/engine/libraryCore.js';
import { splitHoldout } from '../src/holdout.js';
import {
  SESSION_OUTCOME_POWER,
  holdoutSkipReasonOf,
  sessionConfirmationText,
  sessionOutcomeOf,
  sessionOutcomeText,
} from '../src/engine/sessionDecision.js';
import type { SessionReport } from '../src/engine/sessionReport.js';
import { runLabCell, type LabCellResult, type LabCellSpec } from '../src/engine/gateLab/index.js';
import { POWER_TARGET } from '../src/stats.js';
import { getDataDir, setDataDir } from '../src/storage.js';
import type { RigorPlan, RunConfig, SessionRecord, TrainingConfig } from '../src/types.js';

const SELF = fileURLToPath(import.meta.url);
const ROOT = path.resolve(path.dirname(SELF), '..');

// ---------------------------------------------------------------------------
// Contrato do caso real e do G3
// ---------------------------------------------------------------------------

export const REAL_CASE_REPORT_FORMAT = 'caso-real-report@1';
export const REAL_CASE_G3_FORMAT = 'caso-real-g3@1';
export const REAL_CASE_STATE_FORMAT = 'caso-real-state@1';

/** Piso de cenários da V2 (conjunto real com resposta). */
export const REAL_CASE_MIN_ITEMS = 200;
/** Poder (P(validar)) mínimo para fechar "sem ganho detectável acima de X pp". */
export const REAL_CASE_TARGET_POWER = POWER_TARGET;
/** Ensaios do laboratório F1 no plano de poder (E1: 1.000; o teste usa 100). */
export const REAL_CASE_DEFAULT_POWER_TRIALS = 1000;
export const REAL_CASE_DEFAULT_POWER_SEED = 20261214;
/** Teto de cenários do plano de poder (busca do n necessário). */
export const REAL_CASE_MAX_POWER_N = 1600;

/** As decisões que SÓ o dono toma no G3 (ROADMAP §5.5 e §7 V2, passo 1). */
export const G3_DECISIONS: readonly string[] = [
  'qual conjunto real usar (arquivo FORA do repositório, com sha256 e nº de itens)',
  'a área LGPD do conjunto (livre | geral | juridico | saude | financeiro | criancas_adolescentes | setor_publico)',
  'o prompt de partida (igual ao prompt.text do arena-config)',
  'o modelo sob teste (igual a models.contestant do arena-config)',
  'o orçamento aprovado da sessão (`orcamentoUsd`, em US$; teto do `train --budget`)',
  'o teto diário da máquina (`tetoDiarioUsd`; se o teto atual for menor, o dono roda `limits set --daily <usd>`)',
  'a aprovação em lote dos itens (revisor + quantidade; `library review --approve-file <ids> --reviewer "<quem>"` — ato do dono, nunca do agente)',
];

/** Formato do arquivo de aprovação G3 (`caso-real-g3@1`). */
export interface G3Approval {
  format: typeof REAL_CASE_G3_FORMAT;
  aprovadoPor: string;
  aprovadoEm: string;
  areaLgpd: string;
  conjunto: {
    descricao?: string;
    arquivo: string;
    sha256: string;
    itens: number;
  };
  modelo: string;
  promptInicial: string;
  ganhoAlvoPp: number;
  orcamentoUsd: number;
  tetoDiarioUsd: number;
  aprovacaoItens: {
    revisor: string;
    aprovados: number;
    aprovadoEm?: string;
  };
  idempotencyKey?: string;
}

// ---------------------------------------------------------------------------
// Tipos do relatório
// ---------------------------------------------------------------------------

export type RealCaseMode = 'plan' | 'dry-run' | 'run' | 'verify';

export interface CliResult {
  exit: number;
  stdout: string;
  stderr: string;
  json?: Record<string, unknown>;
  ndjson?: Array<Record<string, unknown>>;
}

export type CliRunner = (
  args: string[],
  opts?: { dataDir?: string; timeoutMs?: number },
) => Promise<CliResult>;

export interface RealCaseDeps {
  /** Executa o CLI (default: processo filho com `tsx src/cli/index.ts`; testes injetam in-process). */
  runner?: CliRunner;
  /** `git status --porcelain` (default: git real; testes injetam). */
  gitStatus?: (repoRoot: string) => string;
  /** Simulador do poder (default `runLabCell` do F1; testes injetam). */
  labCell?: (spec: LabCellSpec) => LabCellResult;
  now?: () => Date;
  stdout?: { write(chunk: string): unknown };
  stderr?: { write(chunk: string): unknown };
}

export interface RealCaseOptions {
  mode?: RealCaseMode;
  configPath?: string;
  g3Path?: string;
  datasetPath?: string;
  profile?: string;
  dataDir?: string;
  repoRoot?: string;
  budgetUsd?: number;
  targetDeltaPp?: number;
  powerTrials?: number;
  powerSeed?: number;
  /** Plano de poder já calculado (testes; em produção é calculado pelo F1). */
  powerPlan?: PowerPlan;
  idempotencyKey?: string;
  recapPath?: string;
  reportDir?: string;
  sessionId?: string;
  outPath?: string;
}

export interface RealCaseCheck {
  id: string;
  ok: boolean;
  severity: 'fail' | 'warn';
  message: string;
}

export interface PowerPlan {
  n: number;
  targetDeltaPp: number;
  techniques: number;
  trials: number;
  seed: number;
  pValidar: number;
  pValidarUpper95: number;
  pGate: number;
  metaPValidar: number;
  certifiable: boolean;
  nNecessario?: number;
  faltam?: number;
  nNecessarioTrials?: number;
  fonte: 'gate-lab/f1' | 'e1/rigor';
  nota: string;
}

export interface LibraryReport {
  profile: string;
  total: number;
  anchored: number;
  approved: number;
  selected: number;
  selectedAnchored: number;
  selectedApproved: number;
  selectedLabeled: number;
  reviewersCount: number;
  labels: Array<{ label: string; count: number }>;
  slices: Array<{ slice: string; count: number }>;
  exactDuplicates: number;
  minItems: number;
  issues: string[];
}

export interface LgpdReport {
  area: string;
  sensivel: boolean;
  allowlist: { state: string; usable: boolean; dataGeracao: string | null; ageDays: number | null } | null;
  modelos: Array<{ papel: string; modelId: string; rota?: string[]; motivo?: string }>;
  issues: string[];
}

export interface BudgetReport {
  aprovadoUsd: number | null;
  usadoUsd: number | null;
  tetoDiarioUsd: number | null;
  tetoDiarioMaquinaUsd: number | null;
  origemTeto: string | null;
  gastoHojeUsd: number;
  restanteHojeUsd: number | null;
  issues: string[];
}

export interface DryRunEstimate {
  low: number;
  high: number;
  point?: number;
  byRole?: Record<string, number>;
  assumptions?: Record<string, unknown>;
}

export interface DryRunCalls {
  total: number;
  competidor: number;
  gabarito: number;
  reescritor: number;
  nota: string;
}

export interface DryRunReport {
  exit: number;
  estimate?: DryRunEstimate;
  calls?: DryRunCalls;
  wouldRefuse: unknown[];
  requires: unknown[];
  warnings: string[];
  curatedKofN?: string;
  idempotencyReused?: boolean;
  /** E1 — plano de rigor resolvido devolvido pelo `--dry-run` (quando a config pede `rigor`/`targetDeltaPp`). */
  rigor?: RigorPlan;
  error?: { code?: string; message: string; hint?: string | null };
  zeroSpend: boolean;
}

export interface ReplayRunResult {
  id: string;
  iteration: number | null;
  exit: number;
  identical: boolean;
  costUsd: number;
  calls?: number;
  scenarios?: number;
  error?: string;
}

export interface CostCheckReport {
  previstoLow: number | null;
  previstoHigh: number | null;
  real: number;
  teto: number | null;
  posicao: 'dentro' | 'abaixo' | 'acima' | 'sem-previsao';
  ok: boolean;
  issues: string[];
}

export interface OutcomeReport {
  categoria: 'validado' | 'sem-ganho-detectavel' | 'sem-poder-para-concluir' | 'inconclusivo';
  rotulo: string;
  evidencia: Record<string, unknown>;
}

export interface RealCaseReport {
  format: typeof REAL_CASE_REPORT_FORMAT;
  mode: RealCaseMode;
  generatedAt: string;
  ok: boolean;
  g3: {
    status: 'aprovado' | 'blocked';
    sha256?: string;
    issues: string[];
    decisoesPendentes: string[];
  };
  config?: {
    arquivo: string;
    profile: string;
    mode: string;
    areaLgpd: string;
    model: string;
    promptSha256: string;
    promptChars: number;
    models: { datagen?: string; judges: string[]; reference?: string; rewriter?: string };
    techniques: string[];
    iterations: number;
    holdoutRatio: number;
    duels: boolean;
    n: number;
    sample?: { size?: number; seed?: number; stratifyBy?: string };
  };
  library?: LibraryReport;
  lgpd?: LgpdReport;
  budget?: BudgetReport;
  power?: PowerPlan | null;
  dryRun?: DryRunReport;
  session?: {
    id: string;
    status: string;
    totalCostUsd: number;
    budgetUsd?: number;
    budgetExhausted: boolean;
    stoppedReason: string | null;
    iterationsDone: number;
    iterationsPlanned: number;
    promotions: number;
    championChanged: boolean;
    confirmation: string;
    holdout: Record<string, unknown> | null;
    holdoutSkipReason: string | null;
    significance: Record<string, unknown> | null;
    runs: ReplayRunResult[];
    report?: {
      verdict: string;
      headline: string;
      noChange: Record<string, unknown> | null;
      quality: Record<string, unknown>;
      power: Record<string, unknown>;
      costUsd: number;
      warnings: string[];
    };
    reportFiles?: { html?: string; markdown?: string };
  };
  holdout?: { consultas: number; ok: boolean; esperado: 'uma' | 'nenhuma'; motivo?: string; issues: string[] };
  replay?: { ok: boolean; runs: number; custoUsd: number; issues: string[] };
  cost?: CostCheckReport;
  outcome?: OutcomeReport;
  checks: RealCaseCheck[];
  recapPath?: string;
  git?: { ok: boolean; issues: string[]; arquivosAlterados?: string[] };
  errors: Array<{ code: string; message: string; exit: number; hint?: string | null }>;
  nextSteps?: string[];
}

// ---------------------------------------------------------------------------
// Utilidades
// ---------------------------------------------------------------------------

const round4 = (x: number): number => Math.round((x + Number.EPSILON) * 10_000) / 10_000;
const sha256Hex = (data: string | Buffer): string => createHash('sha256').update(data).digest('hex');
const fmtUsd = (v: number | null | undefined): string =>
  v == null ? '—' : v === 0 ? 'US$ 0' : `US$ ${v.toFixed(4)}`;
const fmtPct = (x: number): string => `${(x * 100).toFixed(1)}%`;

/**
 * `realpath` tolerante a caminho que ainda não existe: resolve os symlinks do
 * maior prefixo existente (no macOS `/tmp` → `/private/tmp`; sem isto um
 * `data-dir` inexistente dentro do repo passaria batido na checagem de git).
 */
function resolveRealpath(p: string): string {
  const abs = path.resolve(p);
  let cur = abs;
  const tail: string[] = [];
  for (;;) {
    try {
      const real = realpathSync(cur);
      return tail.length > 0 ? path.join(real, ...tail.reverse()) : real;
    } catch {
      const parent = path.dirname(cur);
      if (parent === cur) return abs;
      tail.push(path.basename(cur));
      cur = parent;
    }
  }
}

/** `target` está dentro de `root` (igual ou descendente)? */
export function isPathInside(root: string, target: string): boolean {
  const r = resolveRealpath(root);
  const t = resolveRealpath(target);
  const rel = path.relative(r, t);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function readJsonFile(file: string): { ok: true; value: unknown; raw: string } | { ok: false; error: string } {
  try {
    const raw = readFileSync(file, 'utf-8');
    return { ok: true, value: JSON.parse(raw) as unknown, raw };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

function sanitizeFileKey(key: string): string {
  return key.replace(/[^a-zA-Z0-9._-]+/g, '_').slice(0, 120) || 'caso-real';
}

function idempotencyKeyDefault(input: { datasetSha: string; model: string; targetDeltaPp: number; n: number }): string {
  const h = sha256Hex(`${input.datasetSha}|${input.model}|${input.targetDeltaPp}|${input.n}`).slice(0, 16);
  return `caso-real-${h}`;
}

function addCheck(
  report: RealCaseReport,
  id: string,
  ok: boolean,
  message: string,
  severity: 'fail' | 'warn' = 'fail',
): void {
  report.checks.push({ id, ok, severity, message });
}

function addError(
  report: RealCaseReport,
  code: string,
  message: string,
  exit: number,
  hint?: string | null,
): void {
  report.errors.push({ code, message, exit, ...(hint ? { hint } : {}) });
}

function emptyReport(mode: RealCaseMode, now: Date): RealCaseReport {
  return {
    format: REAL_CASE_REPORT_FORMAT,
    mode,
    generatedAt: now.toISOString(),
    ok: false,
    g3: { status: 'blocked', issues: [], decisoesPendentes: [] },
    checks: [],
    errors: [],
  };
}

// ---------------------------------------------------------------------------
// Runner padrão do CLI (processo filho) — testes injetam outro
// ---------------------------------------------------------------------------

const CLI_ENTRY = path.join(ROOT, 'src', 'cli', 'index.ts');
const TSX_BIN = path.join(
  ROOT,
  'node_modules',
  '.bin',
  process.platform === 'win32' ? 'tsx.cmd' : 'tsx',
);

export function parseCliOutput(
  args: string[],
  exit: number,
  stdout: string,
  stderr: string,
): CliResult {
  const result: CliResult = { exit, stdout, stderr };
  const ndjsonMode = args.includes('ndjson');
  if (ndjsonMode) {
    const events: Array<Record<string, unknown>> = [];
    for (const line of stdout.split(/\r?\n/)) {
      const t = line.trim();
      if (!t.startsWith('{')) continue;
      try {
        events.push(JSON.parse(t) as Record<string, unknown>);
      } catch {
        /* linha parcial/ruído */
      }
    }
    result.ndjson = events;
    const last = events.filter((e) => e.type === 'result').at(-1);
    if (last) {
      result.json = last.ok === true ? ({ ok: true, data: last } as Record<string, unknown>) : last;
    }
    return result;
  }
  // JSON: o último objeto no stdout é o envelope (ou o payload de um comando).
  for (const line of stdout.split(/\r?\n/).reverse()) {
    const t = line.trim();
    if (!t.startsWith('{')) continue;
    try {
      const parsed = JSON.parse(t) as Record<string, unknown>;
      result.json = parsed;
      break;
    } catch {
      /* continua */
    }
  }
  return result;
}

/** Runner real: `tsx src/cli/index.ts <args>` (mesmo código-fonte do harness). */
export function spawnCliRunner(): CliRunner {
  return (args, opts = {}) =>
    new Promise<CliResult>((resolve, reject) => {
      const child = spawn(TSX_BIN, [CLI_ENTRY, ...args], {
        cwd: ROOT,
        env: { ...process.env },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let stdout = '';
      let stderr = '';
      let timer: NodeJS.Timeout | undefined;
      if (opts.timeoutMs && opts.timeoutMs > 0) {
        timer = setTimeout(() => {
          child.kill('SIGTERM');
        }, opts.timeoutMs);
        timer.unref?.();
      }
      child.stdout.on('data', (chunk: Buffer) => {
        stdout += chunk.toString();
      });
      child.stderr.on('data', (chunk: Buffer) => {
        stderr += chunk.toString();
        process.stderr.write(chunk);
      });
      child.on('error', (err) => {
        if (timer) clearTimeout(timer);
        reject(err);
      });
      child.on('close', (code) => {
        if (timer) clearTimeout(timer);
        resolve(parseCliOutput(args, code ?? 1, stdout, stderr));
      });
    });
}

// ---------------------------------------------------------------------------
// G3 — aprovação do dono
// ---------------------------------------------------------------------------

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** Valida o FORMATO do arquivo G3; a coerência com config/biblioteca vem depois. */
export function validateG3Approval(raw: unknown): { approval?: G3Approval; issues: string[] } {
  const issues: string[] = [];
  if (!isRecord(raw)) return { issues: ['aprovação G3 deve ser um objeto JSON (formato caso-real-g3@1)'] };
  if (raw.format !== REAL_CASE_G3_FORMAT) issues.push(`format deve ser "${REAL_CASE_G3_FORMAT}"`);
  if (typeof raw.aprovadoPor !== 'string' || !raw.aprovadoPor.trim()) issues.push('aprovadoPor obrigatório (quem aprovou)');
  if (typeof raw.aprovadoEm !== 'string' || !Number.isFinite(Date.parse(raw.aprovadoEm))) {
    issues.push('aprovadoEm obrigatório (data ISO-8601)');
  }
  if (typeof raw.areaLgpd !== 'string' || !raw.areaLgpd.trim()) issues.push('areaLgpd obrigatória');
  if (typeof raw.modelo !== 'string' || !raw.modelo.trim()) issues.push('modelo obrigatório');
  if (typeof raw.promptInicial !== 'string' || !raw.promptInicial.trim()) issues.push('promptInicial obrigatório');
  const alvo = raw.ganhoAlvoPp;
  if (typeof alvo !== 'number' || !Number.isFinite(alvo) || alvo <= 0 || alvo > 50) {
    issues.push('ganhoAlvoPp obrigatório (número 1..50, em pontos percentuais)');
  }
  const orcamento = raw.orcamentoUsd;
  if (typeof orcamento !== 'number' || !Number.isFinite(orcamento) || orcamento <= 0) {
    issues.push('orcamentoUsd obrigatório (número > 0)');
  }
  const teto = raw.tetoDiarioUsd;
  if (typeof teto !== 'number' || !Number.isFinite(teto) || teto <= 0) {
    issues.push('tetoDiarioUsd obrigatório (número > 0)');
  }
  const conjunto = raw.conjunto;
  if (!isRecord(conjunto)) {
    issues.push('conjunto obrigatório ({ arquivo, sha256, itens })');
  } else {
    if (typeof conjunto.arquivo !== 'string' || !conjunto.arquivo.trim()) issues.push('conjunto.arquivo obrigatório');
    if (typeof conjunto.sha256 !== 'string' || !/^[0-9a-fA-F]{64}$/.test(conjunto.sha256)) {
      issues.push('conjunto.sha256 obrigatório (sha256 hex de 64 dígitos do arquivo do conjunto)');
    }
    if (typeof conjunto.itens !== 'number' || !Number.isInteger(conjunto.itens) || conjunto.itens <= 0) {
      issues.push('conjunto.itens obrigatório (inteiro > 0)');
    }
  }
  const aprov = raw.aprovacaoItens;
  if (!isRecord(aprov)) {
    issues.push('aprovacaoItens obrigatório ({ revisor, aprovados })');
  } else {
    if (typeof aprov.revisor !== 'string' || !aprov.revisor.trim()) {
      issues.push('aprovacaoItens.revisor obrigatório (quem revisou os itens em lote)');
    }
    if (typeof aprov.aprovados !== 'number' || !Number.isInteger(aprov.aprovados) || aprov.aprovados <= 0) {
      issues.push('aprovacaoItens.aprovados obrigatório (inteiro > 0)');
    }
  }
  if (issues.length > 0) return { issues };
  return {
    issues: [],
    approval: {
      format: REAL_CASE_G3_FORMAT,
      aprovadoPor: String(raw.aprovadoPor).trim(),
      aprovadoEm: String(raw.aprovadoEm),
      areaLgpd: String(raw.areaLgpd).trim(),
      conjunto: {
        ...(typeof (conjunto as Record<string, unknown>).descricao === 'string'
          ? { descricao: String((conjunto as Record<string, unknown>).descricao) }
          : {}),
        arquivo: String((conjunto as Record<string, unknown>).arquivo).trim(),
        sha256: String((conjunto as Record<string, unknown>).sha256).toLowerCase(),
        itens: Number((conjunto as Record<string, unknown>).itens),
      },
      modelo: String(raw.modelo).trim(),
      promptInicial: String(raw.promptInicial),
      ganhoAlvoPp: Number(alvo),
      orcamentoUsd: Number(orcamento),
      tetoDiarioUsd: Number(teto),
      aprovacaoItens: {
        revisor: String((aprov as Record<string, unknown>).revisor).trim(),
        aprovados: Number((aprov as Record<string, unknown>).aprovados),
        ...(typeof (aprov as Record<string, unknown>).aprovadoEm === 'string'
          ? { aprovadoEm: String((aprov as Record<string, unknown>).aprovadoEm) }
          : {}),
      },
      ...(typeof raw.idempotencyKey === 'string' && raw.idempotencyKey.trim()
        ? { idempotencyKey: raw.idempotencyKey.trim() }
        : {}),
    },
  };
}

function g3Blocked(report: RealCaseReport, issues: string[], missingFile = false): void {
  report.g3.status = 'blocked';
  report.g3.issues = issues;
  report.g3.decisoesPendentes = [...G3_DECISIONS];
  addCheck(
    report,
    'g3.aprovado',
    false,
    missingFile
      ? 'G3 não aprovado: falta o arquivo de aprovação do dono (--g3); nada foi gasto.'
      : `G3 bloqueado: ${issues[0] ?? 'aprovação inválida'}`,
  );
  report.nextSteps = [
    'Preencha a aprovação G3 seguindo `recaps/caso-real-TEMPLATE.md` (decisões acima; a aprovação em lote é ato do dono).',
    'Rode `npx tsx scripts/real-case.ts plan --config <arena.json> --g3 <g3.json>` antes de qualquer gasto.',
  ];
}

// ---------------------------------------------------------------------------
// Poder (laboratório F1)
// ---------------------------------------------------------------------------

export interface ComputePowerPlanOptions {
  n: number;
  targetDeltaPp: number;
  techniques?: number;
  holdoutRatio?: number;
  trials?: number;
  seed?: number;
  metaPValidar?: number;
  labCell?: (spec: LabCellSpec) => LabCellResult;
}

/**
 * P(validar) do ganho-alvo com o n disponível, pelo laboratório F1
 * (`src/engine/gateLab/` — o mesmo simulador que o planejador da E1 chama).
 * Determinístico por seed; a E1 troca o modelo fixo pelo ruído medido (F3).
 */
export function computePowerPlan(opts: ComputePowerPlanOptions): PowerPlan {
  const n = Math.floor(opts.n);
  if (!(n > 0)) throw new Error(`n inválido para o plano de poder: ${opts.n}`);
  const targetDeltaPp = opts.targetDeltaPp;
  if (!(targetDeltaPp > 0)) throw new Error(`ganho-alvo inválido: ${targetDeltaPp}`);
  const K = Math.max(1, Math.floor(opts.techniques ?? 3));
  const trials = Math.max(1, Math.floor(opts.trials ?? REAL_CASE_DEFAULT_POWER_TRIALS));
  const seed = opts.seed ?? REAL_CASE_DEFAULT_POWER_SEED;
  const meta = opts.metaPValidar ?? REAL_CASE_TARGET_POWER;
  const lab = opts.labCell ?? runLabCell;
  const holdoutRatio = opts.holdoutRatio ?? 0.3;
  const cell = lab({
    n,
    K,
    effectVariants: 1,
    deltaPp: targetDeltaPp,
    holdoutRatio,
    trials,
    seed,
  });
  return {
    n,
    targetDeltaPp,
    techniques: K,
    trials,
    seed,
    pValidar: round4(cell.pValidated),
    pValidarUpper95: round4(cell.pValidatedUpper95),
    pGate: round4(cell.pGate),
    metaPValidar: meta,
    certifiable: cell.pValidated >= meta,
    fonte: 'gate-lab/f1',
    nota:
      'P(validar) do ganho-alvo no desenho fixo-n (K variantes, 1 com efeito, holdout 0,3, ' +
      'base 0,79, troca 0,064) — laboratório F1; a E1 substitui pelo ruído medido (F3).',
  };
}

/**
 * Converte o plano de rigor do E1 (`RigorPlan`, gravado no record e devolvido
 * pelo `--dry-run`) para a forma resumida que o harness publica. Não inventa
 * número: P(validar), alvo, n, técnicas, ensaios/seed, meta e n necessário vêm
 * todos do plano do E1 (`probability`/`shortfall`/`scenarios`).
 */
export function powerPlanFromRigor(plan: RigorPlan): PowerPlan {
  const p = plan.probability;
  const pValidar = typeof p?.pValidated === 'number' && Number.isFinite(p.pValidated) ? round4(p.pValidated) : 0;
  const targetDeltaPp = plan.targetDeltaPp ?? p?.targetDeltaPp ?? 0;
  const meta = p?.targetPower ?? SESSION_OUTCOME_POWER;
  const n = plan.scenarios?.total ?? p?.n ?? 0;
  const neededRaw = plan.shortfall?.neededScenarios ?? p?.neededScenarios ?? null;
  const needed = typeof neededRaw === 'number' && Number.isFinite(neededRaw) ? neededRaw : undefined;
  return {
    n,
    targetDeltaPp,
    techniques: plan.variantsPerIteration ?? p?.K ?? 0,
    trials: p?.trials ?? 0,
    seed: p?.seed ?? 0,
    pValidar,
    // O E1 não publica IC superior; repetir o ponto seria fingir precisão.
    pValidarUpper95: pValidar,
    pGate: typeof p?.pGate === 'number' && Number.isFinite(p.pGate) ? round4(p.pGate) : 0,
    metaPValidar: meta,
    certifiable: plan.certifiableMeetsTargetPower ?? pValidar >= meta,
    ...(needed !== undefined ? { nNecessario: needed, faltam: Math.max(0, needed - n) } : {}),
    fonte: 'e1/rigor',
    nota: `plano de rigor do E1 (perfil ${plan.profile}, ${plan.label}; cenários ${plan.scenarios.total}, seleção ${plan.scenarios.selection}, holdout ${plan.scenarios.holdout})`,
  };
}

export interface FindRequiredNOptions {
  targetDeltaPp: number;
  fromN: number;
  techniques?: number;
  holdoutRatio?: number;
  trials?: number;
  seed?: number;
  metaPValidar?: number;
  /** Grade de busca (default: cresce a partir de `fromN` até 1600). */
  grid?: readonly number[];
  labCell?: (spec: LabCellSpec) => LabCellResult;
  maxN?: number;
}

/**
 * Menor n da grade em que P(validar) do ganho-alvo alcança a meta (80%).
 * Devolve `null` se nem `maxN` alcança. Usado apenas quando a sessão fecha sem
 * validação e o plano não tem poder: "sem poder para concluir" diz quanto dado
 * faltaria.
 */
export function findRequiredN(opts: FindRequiredNOptions): {
  nNecessario: number | null;
  faltam: number | null;
  trials: number;
  cells: Array<{ n: number; pValidar: number }>;
} {
  const meta = opts.metaPValidar ?? REAL_CASE_TARGET_POWER;
  const maxN = Math.max(opts.fromN, Math.floor(opts.maxN ?? REAL_CASE_MAX_POWER_N));
  const base = Math.max(1, Math.floor(opts.fromN));
  const padrao = Array.from(
    new Set([
      Math.ceil(base * 1.2),
      Math.ceil(base * 1.5),
      base * 2,
      base * 3,
      Math.ceil(base * 4),
      400,
      600,
      800,
      1200,
      REAL_CASE_MAX_POWER_N,
    ]),
  )
    .filter((n) => n > base && n <= maxN)
    .sort((a, b) => a - b);
  const grid = [...new Set((opts.grid ?? padrao).map((n) => Math.floor(n)).filter((n) => n > base && n <= maxN))].sort(
    (a, b) => a - b,
  );
  const trials = Math.max(1, Math.floor(opts.trials ?? 200));
  const cells: Array<{ n: number; pValidar: number }> = [];
  for (const n of grid) {
    const plan = computePowerPlan({
      n,
      targetDeltaPp: opts.targetDeltaPp,
      ...(opts.techniques !== undefined ? { techniques: opts.techniques } : {}),
      ...(opts.holdoutRatio !== undefined ? { holdoutRatio: opts.holdoutRatio } : {}),
      ...(opts.seed !== undefined ? { seed: opts.seed } : {}),
      metaPValidar: meta,
      trials,
      ...(opts.labCell ? { labCell: opts.labCell } : {}),
    });
    cells.push({ n, pValidar: plan.pValidar });
    if (plan.certifiable) return { nNecessario: n, faltam: n - base, trials, cells };
  }
  return { nNecessario: null, faltam: null, trials, cells };
}

// ---------------------------------------------------------------------------
// Biblioteca — pré-requisitos (≥ 200 ancorados, curadoria, rótulos)
// ---------------------------------------------------------------------------

function expectedKey(expected: unknown): string {
  if (typeof expected === 'string') return expected.trim();
  if (Array.isArray(expected)) return expected.map((x) => String(x)).join('|');
  if (expected !== undefined && expected !== null && typeof expected === 'object') return JSON.stringify(expected);
  return '';
}

export interface LibraryAnalysis {
  report: LibraryReport;
  selectedItems: LibraryItem[];
  reviewers: Set<string>;
  issues: string[];
  warnings: string[];
}

export function analyzeLibrary(args: {
  profile: string;
  items: readonly LibraryItem[];
  stages: readonly { id?: string; expected?: unknown }[];
  minItems?: number;
}): LibraryAnalysis {
  const minItems = args.minItems ?? REAL_CASE_MIN_ITEMS;
  const byId = new Map(args.items.map((i) => [i.id, i]));
  const selectedItems: LibraryItem[] = [];
  const missingIds: string[] = [];
  for (const st of args.stages) {
    const id = st.id;
    const item = id ? byId.get(id) : undefined;
    if (item) selectedItems.push(item);
    else missingIds.push(id ?? '(sem id)');
  }

  const selected = args.stages.length;
  const anchoredOf = (items: readonly LibraryItem[]): number => items.filter((i) => hasGabarito(i)).length;
  const approvedOf = (items: readonly LibraryItem[]): number => items.filter((i) => isApproved(i)).length;
  const labeledOf = (items: readonly LibraryItem[]): number => items.filter((i) => i.expected !== undefined).length;

  const reviewers = new Set(
    selectedItems.filter((i) => isApproved(i) && typeof i.reviewer === 'string' && i.reviewer.trim()).map((i) => i.reviewer!.trim()),
  );

  const labelCounts = new Map<string, number>();
  const sliceCounts = new Map<string, number>();
  for (const item of selectedItems) {
    const key = expectedKey(item.expected) || '(sem-rótulo)';
    labelCounts.set(key, (labelCounts.get(key) ?? 0) + 1);
    const slice = item.dimensionTags?.[0] ?? item.tier ?? '(sem-fatia)';
    sliceCounts.set(slice, (sliceCounts.get(slice) ?? 0) + 1);
  }
  const hashes = selectedItems.map((i) => computeContentHash(i));
  const exactDuplicates = selectedItems.length - new Set(hashes).size;

  const selectedAnchored = anchoredOf(selectedItems);
  const selectedApproved = approvedOf(selectedItems);
  const selectedLabeled = labeledOf(selectedItems);

  const issues: string[] = [];
  const warnings: string[] = [];
  const total = args.items.length;
  const anchored = anchoredOf(args.items);
  const approved = approvedOf(args.items);

  if (total < minItems) {
    issues.push(`biblioteca "${args.profile}" tem ${total} itens (< ${minItems} exigidos pela V2)`);
  }
  if (selected < minItems) {
    issues.push(`a seleção da run tem ${selected} cenários (< ${minItems} exigidos pela V2)`);
  }
  if (missingIds.length > 0) {
    issues.push(`${missingIds.length} cenário(s) da seleção não estão na biblioteca: ${missingIds.slice(0, 10).join(', ')}`);
  }
  if (selectedAnchored < selected) {
    issues.push(`${selected - selectedAnchored} item(ns) da seleção sem âncora (reference ou expected)`);
  }
  if (selectedLabeled < selected) {
    issues.push(
      `${selected - selectedLabeled} item(ns) da seleção sem \`expected\`: o plano de poder e a classificação da V2 ` +
        'usam o laboratório F1 (vereditos binários por rótulo) e dispensam juiz; importe os dados com a resposta em ' +
        '`expected` + `labelSet` (dados só com `reference` ficam para o planejador da E1)',
    );
  }
  if (selectedApproved < selected) {
    issues.push(
      `curadoria: ${selectedApproved} de ${selected} itens da seleção aprovados (estado \`aprovado\` + contentHash atual). ` +
        'A aprovação em lote é ato do dono: `library review --approve-file <ids> --reviewer "<quem>"`',
    );
  }
  if (exactDuplicates > 0) {
    warnings.push(`${exactDuplicates} duplicata(s) exata(s) na seleção — revise o relatório de qualidade da importação`);
  }
  const topLabel = [...labelCounts.entries()].sort((a, b) => b[1] - a[1])[0];
  if (selected > 0 && topLabel && topLabel[1] / selected > 0.9) {
    warnings.push(`distribuição de rótulos concentrada: "${topLabel[0]}" em ${topLabel[1]}/${selected} itens`);
  }

  const report: LibraryReport = {
    profile: args.profile,
    total,
    anchored,
    approved,
    selected,
    selectedAnchored,
    selectedApproved,
    selectedLabeled,
    reviewersCount: reviewers.size,
    labels: [...labelCounts.entries()].sort((a, b) => b[1] - a[1]).map(([label, count]) => ({ label, count })),
    slices: [...sliceCounts.entries()].sort((a, b) => b[1] - a[1]).map(([slice, count]) => ({ slice, count })),
    exactDuplicates,
    minItems,
    issues,
  };
  return { report, selectedItems, reviewers, issues, warnings };
}

// ---------------------------------------------------------------------------
// LGPD/PII — pré-voo canônico + rotas ZDR por papel
// ---------------------------------------------------------------------------

export interface LgpdAnalysis {
  report: LgpdReport;
  issues: string[];
}

export function analyzeLgpd(config: RunConfig, now: Date): LgpdAnalysis {
  const data = getLgpdData();
  const area = config.compliance?.area ?? AREA_LIVRE;
  const sensivel = isSensitiveArea(area, data);
  const health: AllowlistHealth = allowlistHealth(data.allowlist, now);
  const issues: string[] = [];

  const roles = runModelRoles(config);
  const modelos = roles.map(({ role, modelId }) => {
    if (!sensivel) return { papel: role, modelId };
    const route = sensitiveRoute(modelId, area, data, now);
    return route.ok
      ? { papel: role, modelId, rota: route.only }
      : { papel: role, modelId, motivo: route.message };
  });
  for (const m of modelos) {
    if (m.motivo) issues.push(`rota ZDR: ${m.motivo}`);
  }

  try {
    // `enforceRunCompliance` é async e agrega os dois pré-voos; aqui os asserts
    // SÍNCRONOS são os mesmos (compliance LGPD + PII) e lançam de verdade.
    assertRunCompliance(config, data, now);
    assertRunPii(config);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (isLgpdPolicyError(err)) {
      issues.push(msg);
    } else if (isPiiPolicyError(err)) {
      issues.push(`dado pessoal: ${msg}`);
    } else {
      issues.push(`pré-voo LGPD/PII: ${msg}`);
    }
  }

  // Mensagens duplicadas (rota + pré-voo) viram uma só, preservando a ordem.
  const unique = [...new Set(issues)];
  return {
    issues: unique,
    report: {
      area,
      sensivel,
      allowlist: data.allowlist
        ? {
            state: health.state,
            usable: health.usable,
            dataGeracao: health.geradoEm ?? null,
            ageDays: health.ageDays ?? null,
          }
        : null,
      modelos,
      issues: unique,
    },
  };
}

// ---------------------------------------------------------------------------
// Custo — real × previsto
// ---------------------------------------------------------------------------

export function checkCost(args: {
  actual: number;
  estimate?: DryRunEstimate | null;
  budget?: number | null;
}): CostCheckReport {
  const { actual } = args;
  const budget = args.budget ?? null;
  const issues: string[] = [];
  const low = args.estimate?.low ?? null;
  const high = args.estimate?.high ?? null;
  let posicao: CostCheckReport['posicao'] = 'sem-previsao';
  if (low !== null && high !== null) {
    posicao = actual > high + 1e-9 ? 'acima' : actual < low - 1e-9 ? 'abaixo' : 'dentro';
  }
  if (budget !== null && actual > budget + 1e-9) {
    issues.push(`custo real ${fmtUsd(actual)} excedeu o teto aprovado ${fmtUsd(budget)}`);
  }
  if (high !== null && actual > high + 1e-9) {
    issues.push(`custo real ${fmtUsd(actual)} excedeu o teto da faixa prevista ${fmtUsd(high)}`);
  }
  const ok = issues.length === 0;
  return { previstoLow: low, previstoHigh: high, real: round4(actual), teto: budget, posicao, ok, issues };
}

function callsFromEstimate(assumptions: Record<string, unknown> | undefined, techniques: number): DryRunCalls {
  const num = (k: string): number => {
    const v = assumptions?.[k];
    return typeof v === 'number' && Number.isFinite(v) ? v : 0;
  };
  const iters = Math.max(1, num('iterations'));
  const stages = num('stages');
  const contestants = num('contestants');
  const reeval = num('reevalStages');
  const competidor = (stages * contestants + reeval * 2) * iters;
  // O estimador cobra gabarito por iteração (a 1ª gera; as seguintes usam as
  // pinadas). Aqui é o TETO de chamadas que a previsão assume.
  const gabarito = stages * iters;
  const reescritor = Math.max(0, techniques) * iters;
  return {
    competidor,
    gabarito,
    reescritor,
    total: competidor + gabarito + reescritor,
    nota:
      'chamadas derivadas de estimate.assumptions (competidor = (cenários × participantes + reavaliação × 2) × iterações; ' +
      'gabarito = cenários × iterações; reescritor = técnicas × iterações) — teto da previsão, não medição',
  };
}

// ---------------------------------------------------------------------------
// Holdout consultado uma única vez
// ---------------------------------------------------------------------------

export interface SessionRunInfo {
  id: string;
  sessionId?: string;
  iteration?: number | null;
  status: string;
}

export function checkHoldoutOnce(args: {
  record: SessionRecord;
  runs: readonly SessionRunInfo[];
}): { consultas: number; ok: boolean; esperado: 'uma' | 'nenhuma'; motivo?: string; issues: string[] } {
  const { record } = args;
  const iterations = Math.max(1, Math.floor((record.config as TrainingConfig).iterations ?? 1));
  const holdoutRuns = args.runs.filter(
    (r) => (r.sessionId === undefined || r.sessionId === record.id) && r.iteration === iterations,
  );
  const consultas = holdoutRuns.length;
  const issues: string[] = [];
  const motivo = record.holdout ? undefined : holdoutSkipReasonOf(record);
  if (consultas > 1) {
    issues.push(`holdout consultado ${consultas} vezes (a V2 admite no máximo UMA consulta)`);
  }
  if (record.holdout) {
    if (consultas !== 1) {
      issues.push(`a sessão tem resultado de holdout, mas ${consultas} run(s) de holdout foram encontradas (esperado 1)`);
    }
    if (record.holdout.regressed) issues.push('holdout regrediu — a promoção não é validada');
  } else {
    if (consultas !== 0) {
      issues.push(`sem resultado de holdout, mas ${consultas} run(s) de holdout foram encontradas`);
    }
    if (!motivo) issues.push('sessão sem holdout e sem motivo gravado (`holdoutSkipReason` ausente)');
  }
  return {
    consultas,
    ok: issues.length === 0,
    esperado: record.holdout ? 'uma' : 'nenhuma',
    ...(motivo ? { motivo } : {}),
    issues,
  };
}

// ---------------------------------------------------------------------------
// Classificação do resultado (fonte única de holdout + plano do F1)
// ---------------------------------------------------------------------------

export interface ClassifyInput {
  record: SessionRecord;
  report?: SessionReport;
  runs: readonly SessionRunInfo[];
  plan: PowerPlan | null;
}

/**
 * Fecha a sessão em UMA das três categorias aceitas pela V2 (ou `inconclusivo`
 * quando não há integridade/plano):
 *   • `validado`                  — `sessionConfirmationText` (fonte única) diz
 *                                   "validado em holdout";
 *   • `sem-ganho-detectavel`      — não validado e P(validar) do ganho-alvo
 *                                   (F1) ≥ 80% → "sem ganho detectável acima
 *                                   de X pp";
 *   • `sem-poder-para-concluir`   — não validado e P(validar) < 80% → diz
 *                                   quanto dado faltaria (`nNecessario`);
 *   • `inconclusivo`              — sessão/runs sem integridade ou sem plano.
 */
export function classifyOutcome(input: ClassifyInput): OutcomeReport {
  const { record, report, runs, plan } = input;
  const config = record.config as TrainingConfig;
  const promotions = (record.bestPromptByIteration ?? []).filter((it) => it.gate?.decision === 'promoted').length;
  const confirmation = sessionConfirmationText(record);
  const runIntegrity = runs.length > 0 && runs.every((r) => r.status === 'finished');
  const sessaoIntegra =
    record.status === 'finished' && !record.budgetExhausted && !record.stoppedReason && runIntegrity;

  const baseEvidence: Record<string, unknown> = {
    n: config.stages,
    promocoesNoGate: promotions,
    championChanged: Boolean(record.bestPromptByIteration?.length && record.bestPromptByIteration.at(-1)?.systemPrompt !== config.basePrompt),
    holdout: record.holdout ?? null,
    holdoutSkipReason: record.holdout ? null : (holdoutSkipReasonOf(record) ?? null),
    confirmation,
    reportVerdict: report?.verdict ?? null,
    noChangeCause: report?.noChange?.cause ?? null,
  };

  if (!sessaoIntegra) {
    return {
      categoria: 'inconclusivo',
      rotulo: 'sessão sem integridade para conclusão',
      evidencia: { ...baseEvidence, status: record.status, stoppedReason: record.stoppedReason ?? null, runsStatus: runs.map((r) => r.status) },
    };
  }

  if (record.holdout && confirmation.includes('validado em holdout')) {
    return {
      categoria: 'validado',
      rotulo: 'validado em holdout',
      evidencia: {
        ...baseEvidence,
        fonte: 'sessionConfirmationText',
        holdoutN: record.holdout.n,
        holdoutGainPp: record.holdout.gain,
        holdoutRegressed: record.holdout.regressed,
        pValue: record.significance?.pValue ?? null,
        pOrigin: (record.significance as { pOrigin?: string } | null | undefined)?.pOrigin ?? null,
        reportSource: report?.quality?.source ?? null,
      },
    };
  }

  // E1 — quando a sessão tem plano de rigor gravado (`record.plan`) e o
  // desfecho canônico (`record.outcome` ou derivado da P(validar)), o texto
  // vem de `sessionOutcomeText` (fonte única) e não recalculamos nada.
  const e1Outcome = sessionOutcomeOf(record);
  if (e1Outcome !== undefined) {
    const e1Text = sessionOutcomeText(record);
    const rp = record.plan;
    const rpP = rp?.probability;
    const nE1 = rp?.scenarios?.total ?? rpP?.n ?? plan?.n ?? config.stages;
    const alvoE1 = rp?.targetDeltaPp ?? rpP?.targetDeltaPp ?? null;
    const neededRaw = rp?.shortfall?.neededScenarios ?? rpP?.neededScenarios ?? null;
    const needed = typeof neededRaw === 'number' && Number.isFinite(neededRaw) ? neededRaw : null;
    const e1Common = {
      ...baseEvidence,
      n: nE1,
      targetDeltaPp: alvoE1,
      pValidar: rpP?.pValidated ?? null,
      pGate: rpP?.pGate ?? null,
      trials: rpP?.trials ?? null,
      seed: rpP?.seed ?? null,
      metaPValidar: rpP?.targetPower ?? SESSION_OUTCOME_POWER,
      fonte: 'E1 sessionOutcomeText/record.plan (desfecho canônico)',
      texto: e1Text ?? null,
    };
    if (e1Outcome === 'no-detectable-gain') {
      return {
        categoria: 'sem-ganho-detectavel',
        rotulo:
          e1Text ??
          `sem ganho detectável acima de ${alvoE1 === null ? '—' : String(alvoE1)} pp (poder ${Math.round(((rpP?.targetPower ?? SESSION_OUTCOME_POWER) * 100))}%)`,
        evidencia: e1Common,
      };
    }
    return {
      categoria: 'sem-poder-para-concluir',
      rotulo: 'sem poder para concluir',
      evidencia: {
        ...e1Common,
        nNecessario: needed,
        faltam: needed !== null ? Math.max(0, needed - nE1) : null,
      },
    };
  }

  if (!plan) {
    return {
      categoria: 'inconclusivo',
      rotulo: 'sem plano de poder — não é possível classificar',
      evidencia: baseEvidence,
    };
  }

  const common = {
    ...baseEvidence,
    n: plan.n,
    targetDeltaPp: plan.targetDeltaPp,
    pValidar: plan.pValidar,
    pValidarUpper95: plan.pValidarUpper95,
    trials: plan.trials,
    seed: plan.seed,
    metaPValidar: plan.metaPValidar,
    fonte: 'gate-lab/f1 (E1 pendente para o outcome canônico)',
  };

  if (plan.pValidar >= REAL_CASE_TARGET_POWER) {
    return {
      categoria: 'sem-ganho-detectavel',
      rotulo: `sem ganho detectável acima de ${plan.targetDeltaPp} pp`,
      evidencia: {
        ...common,
        regra: `sem validação em holdout e P(validar) = ${fmtPct(plan.pValidar)} ≥ ${fmtPct(plan.metaPValidar)} para +${plan.targetDeltaPp} pp com n=${plan.n}`,
      },
    };
  }

  return {
    categoria: 'sem-poder-para-concluir',
    rotulo: 'sem poder para concluir',
    evidencia: {
      ...common,
      nNecessario: plan.nNecessario ?? null,
      faltam: plan.faltam ?? (plan.nNecessario !== null && plan.nNecessario !== undefined ? plan.nNecessario - plan.n : null),
      regra: `sem validação em holdout e P(validar) = ${fmtPct(plan.pValidar)} < ${fmtPct(plan.metaPValidar)} para +${plan.targetDeltaPp} pp com n=${plan.n}`,
    },
  };
}

// ---------------------------------------------------------------------------
// Sem dado do conjunto no git (dataset + recap)
// ---------------------------------------------------------------------------

export interface DatasetText {
  field: string;
  text: string;
}

export function collectDatasetTexts(items: readonly LibraryItem[], minLen = 24): DatasetText[] {
  const out: DatasetText[] = [];
  for (const item of items) {
    const fields: Array<[string, string | undefined]> = [
      ['title', item.title],
      ['question', item.question],
      ['productContext', item.productContext],
      ['reference', item.reference],
      ['context', item.context],
    ];
    for (const [field, text] of fields) {
      const t = (text ?? '').trim();
      if (t.length >= minLen) out.push({ field, text: t });
    }
  }
  return out;
}

/** Trechos de texto do conjunto que aparecem no recap (campo + tamanho, nunca o valor). */
export function recapLeaksDataset(
  recap: string,
  entries: readonly DatasetText[],
): Array<{ field: string; length: number }> {
  const leaks: Array<{ field: string; length: number }> = [];
  for (const e of entries) {
    if (recap.includes(e.text)) leaks.push({ field: e.field, length: e.text.length });
  }
  return leaks;
}

/** Caminhos alterados a partir de `git status --porcelain`. */
export function changedPathsFromPorcelain(porcelain: string): string[] {
  const out: string[] = [];
  for (const raw of porcelain.split(/\r?\n/)) {
    if (!raw.trim()) continue;
    let p = raw.slice(3).trim();
    if (p.includes(' -> ')) p = p.split(' -> ').pop()!.trim();
    out.push(p.replace(/^"|"$/g, ''));
  }
  return out;
}

const SUSPICIOUS_GIT_DIRS = ['data/', '.prompt-builder/', 'library/', 'runs/', 'sessions/'];

export interface GitAuditInput {
  repoRoot: string;
  dataDir: string;
  datasetPaths: readonly string[];
  recapPath?: string;
  recapText?: string;
  datasetTexts: readonly DatasetText[];
  gitStatus: (repoRoot: string) => string;
}

export interface GitAuditResult {
  ok: boolean;
  issues: string[];
  arquivosAlterados: string[];
}

/**
 * "Nenhum dado do conjunto entra no git":
 *   1. o dataset e o data-dir (biblioteca/runs/sessões) ficam FORA do repo;
 *   2. o `git status --porcelain` não tem caminho do conjunto, do data-dir nem
 *      diretórios de dados rastreados (`data/`, `runs/`…);
 *   3. o recap escrito não contém texto de cenário/resposta do conjunto;
 *   4. os relatórios HTML/MD (que têm dado bruto) ficam fora do repo.
 */
export function auditNoDatasetInGit(input: GitAuditInput): GitAuditResult {
  const issues: string[] = [];
  const repoRoot = resolveRealpath(input.repoRoot);
  const datasetPaths = input.datasetPaths.map((p) => resolveRealpath(p));

  for (const p of datasetPaths) {
    if (isPathInside(repoRoot, p)) {
      issues.push(`conjunto dentro do repositório (${path.relative(process.cwd(), p)}): mova o dado para fora do repo antes de rodar`);
    }
  }
  if (isPathInside(repoRoot, resolveRealpath(input.dataDir))) {
    issues.push('data-dir dentro do repositório: biblioteca/runs/sessões entrariam no git; use `~/.prompt-builder` ou um diretório fora do repo');
  }

  let changed: string[] = [];
  try {
    changed = changedPathsFromPorcelain(input.gitStatus(repoRoot));
  } catch (err) {
    issues.push(`git status indisponível: ${err instanceof Error ? err.message : String(err)} — confira manualmente`);
  }

  const protectedDirs = [...datasetPaths, resolveRealpath(input.dataDir)];
  for (const rel of changed) {
    const abs = resolveRealpath(path.resolve(repoRoot, rel));
    const noConjunto = protectedDirs.some((p) => abs === p || abs.startsWith(`${p}${path.sep}`));
    const suspeito = SUSPICIOUS_GIT_DIRS.some((d) => rel === d.slice(0, -1) || rel.startsWith(d));
    if (noConjunto || suspeito) {
      issues.push(`arquivo alterado no git carrega dado do conjunto/data-dir: ${rel}`);
    }
  }

  if (input.recapText !== undefined) {
    const leaks = recapLeaksDataset(input.recapText, input.datasetTexts);
    for (const l of leaks) {
      issues.push(`recap contém texto do conjunto (campo ${l.field}, ${l.length} chars) — o recap deve ter só config e números agregados`);
    }
  }

  return { ok: issues.length === 0, issues, arquivosAlterados: changed };
}

function defaultGitStatus(repoRoot: string): string {
  return execFileSync('git', ['status', '--porcelain', '--untracked-files=all'], {
    cwd: repoRoot,
    encoding: 'utf-8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

// ---------------------------------------------------------------------------
// Recuperação do "preparo" (plan/dry-run/run/verify)
// ---------------------------------------------------------------------------

interface Prepared {
  report: RealCaseReport;
  exit: number;
  /** Opções efetivas (no `verify`, já completadas pelo state da sessão). */
  options: RealCaseOptions;
  config?: TrainingConfig;
  approval?: G3Approval;
  datasetPath?: string;
  dataDir: string;
  repoRoot: string;
  stateDir: string;
  selectedItems: LibraryItem[];
  libraryAnalysis?: LibraryAnalysis;
  budget?: number;
  targetDeltaPp?: number;
  idempotencyKey?: string;
  plan?: PowerPlan;
  dryRun?: DryRunReport;
  dryRunEstimate?: DryRunEstimate;
  curatedKofN?: string;
}

interface RealCaseState {
  format: typeof REAL_CASE_STATE_FORMAT;
  idempotencyKey: string;
  configPath?: string;
  g3Path?: string;
  datasetPath?: string;
  sessionId?: string;
  budgetUsd?: number;
  targetDeltaPp?: number;
  power?: PowerPlan | null;
  dryRun?: DryRunReport;
  writtenAt: string;
}

function stateFilePath(stateDir: string, key: string): string {
  return path.join(stateDir, `${sanitizeFileKey(key)}.state.json`);
}

function readState(stateDir: string, key: string): RealCaseState | undefined {
  const f = stateFilePath(stateDir, key);
  if (!existsSync(f)) return undefined;
  try {
    const raw = JSON.parse(readFileSync(f, 'utf-8')) as RealCaseState;
    return raw?.format === REAL_CASE_STATE_FORMAT ? raw : undefined;
  } catch {
    return undefined;
  }
}

function findStateBySession(stateDir: string, sessionId: string): RealCaseState | undefined {
  if (!existsSync(stateDir)) return undefined;
  try {
    for (const f of readdirSync(stateDir)) {
      if (!f.endsWith('.state.json')) continue;
      try {
        const raw = JSON.parse(readFileSync(path.join(stateDir, f), 'utf-8')) as RealCaseState;
        if (raw?.format === REAL_CASE_STATE_FORMAT && raw.sessionId === sessionId) return raw;
      } catch {
        /* ignora */
      }
    }
  } catch {
    /* ignora */
  }
  return undefined;
}

function writeState(stateDir: string, state: RealCaseState): void {
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(stateFilePath(stateDir, state.idempotencyKey), `${JSON.stringify(state, null, 2)}\n`, 'utf-8');
}

function resolveDataDir(flag: string | undefined): string {
  return resolveHome({ ...(flag ? { 'data-dir': flag } : {}) });
}

interface PrepareEnv {
  opts: RealCaseOptions;
  deps: RealCaseDeps;
  dataDir: string;
  repoRoot: string;
  stateDir: string;
  now: Date;
  mode: RealCaseMode;
}

async function prepareCase(env: PrepareEnv): Promise<Prepared> {
  let { opts } = env;
  const { deps, dataDir, repoRoot, stateDir, now, mode } = env;
  const report = emptyReport(mode, now);
  const base: Prepared = {
    report,
    exit: EXIT.ERROR,
    options: opts,
    dataDir,
    repoRoot,
    stateDir,
    selectedItems: [],
  };
  const finish = (exit: number): Prepared => {
    base.exit = exit;
    base.options = opts;
    report.ok = exit === EXIT.OK && report.checks.filter((c) => c.severity === 'fail').every((c) => c.ok) && report.errors.length === 0;
    return base;
  };

  // `verify` pode tirar config/g3/dataset/orçamento/poder do state da sessão.
  let state: RealCaseState | undefined;
  if (mode === 'verify') {
    state =
      (opts.sessionId ? findStateBySession(stateDir, opts.sessionId) : undefined) ??
      (opts.idempotencyKey ? readState(stateDir, opts.idempotencyKey) : undefined);
    if (!state) {
      addError(
        report,
        'realcase.state_missing',
        `state da sessão não encontrado em ${stateDir}: rode \`run\` antes ou informe --idempotency-key/--session de uma sessão verificada`,
        EXIT.CONFIG,
      );
      return finish(EXIT.CONFIG);
    }
    opts = {
      ...opts,
      ...(opts.sessionId === undefined && state.sessionId ? { sessionId: state.sessionId } : {}),
      configPath: opts.configPath ?? state.configPath,
      g3Path: opts.g3Path ?? state.g3Path,
      datasetPath: opts.datasetPath ?? state.datasetPath,
      budgetUsd: opts.budgetUsd ?? state.budgetUsd,
      targetDeltaPp: opts.targetDeltaPp ?? state.targetDeltaPp,
      idempotencyKey: opts.idempotencyKey ?? state.idempotencyKey,
      ...(opts.powerPlan === undefined && state.power ? { powerPlan: state.power } : {}),
    };
  }

  // 1. Config bruto (arquivo tem de existir/parsear antes de qualquer portão).
  if (!opts.configPath) {
    addError(report, 'usage.config_required', 'informe `--config <arena.json>`', EXIT.USAGE);
    return finish(EXIT.USAGE);
  }
  const configPath = path.resolve(opts.configPath);
  const rawRead = readJsonFile(configPath);
  if (!rawRead.ok || !isRecord(rawRead.value)) {
    addError(report, 'realcase.config_invalida', `não consegui ler o config ${configPath}: ${rawRead.ok ? 'raiz deve ser objeto JSON' : rawRead.error}`, EXIT.CONFIG);
    return finish(EXIT.CONFIG);
  }
  const rawConfig = rawRead.value;

  // 2. Portão G3 — antes de resolver biblioteca/rodar qualquer coisa.
  const g3Path = opts.g3Path ? path.resolve(opts.g3Path) : undefined;
  if (!g3Path || !existsSync(g3Path)) {
    g3Blocked(
      report,
      ['G3 não aprovado: o dono ainda não decidiu/assinou o caso real (arquivo de aprovação ausente)'],
      true,
    );
    return finish(EXIT.GATE_BLOCKED);
  }
  const g3Read = readJsonFile(g3Path);
  if (!g3Read.ok) {
    g3Blocked(report, [`não consegui ler a aprovação G3 (${g3Path}): ${g3Read.error}`]);
    return finish(EXIT.GATE_BLOCKED);
  }
  const g3v = validateG3Approval(g3Read.value);
  if (!g3v.approval) {
    g3Blocked(report, g3v.issues.map((x) => `G3 inválido: ${x}`));
    return finish(EXIT.GATE_BLOCKED);
  }
  const approval = g3v.approval;
  report.g3.status = 'aprovado';
  report.g3.sha256 = sha256Hex(g3Read.raw);
  base.approval = approval;

  // 3. Config precisa apontar a biblioteca (o caso real nasce dela).
  const rawScenarios = rawConfig.scenarios;
  if (!isRecord(rawScenarios) || rawScenarios.from !== 'library' || typeof rawScenarios.profile !== 'string' || !rawScenarios.profile.trim()) {
    addError(
      report,
      'realcase.config_sem_biblioteca',
      'o caso real usa a biblioteca: o arena-config precisa de `scenarios: { from: "library", profile: "<id>" }`',
      EXIT.CONFIG,
    );
    return finish(EXIT.CONFIG);
  }
  const profile = rawScenarios.profile.trim();
  if (opts.profile && opts.profile !== profile) {
    addError(report, 'usage.profile_divergente', `--profile "${opts.profile}" difere de scenarios.profile ("${profile}") no config`, EXIT.USAGE);
    return finish(EXIT.USAGE);
  }

  // 4. Resolve o config (biblioteca → customStages, âncoras, labelSet,
  //    curadoria; `--require-approved` já recusa item não aprovado).
  const items = await listItems(profile);
  let curation: LibraryCuration | undefined;
  let config: RunConfig;
  try {
    config = await readConfigFile(configPath, {}, { library: { requireApproved: true, onCuration: (c) => (curation = c) } });
  } catch (err) {
    const e = err as { code?: number; errorCode?: string; message?: string; hint?: string; details?: unknown };
    const exit = typeof e.code === 'number' ? e.code : EXIT.CONFIG;
    addError(report, e.errorCode ?? 'realcase.config_recusada', e.message ?? String(err), exit, e.hint);
    if (curation) base.curatedKofN = curation.curatedKofN;
    return finish(exit);
  }
  const tc = config as TrainingConfig;
  base.config = tc;
  if (curation) base.curatedKofN = curation.curatedKofN;
  const selectedStages = (tc.customStages ?? []) as Array<{ id?: string; expected?: unknown }>;
  const rawSample = rawScenarios.sample;
  const sample = isRecord(rawSample)
    ? {
        ...(typeof rawSample.size === 'number' ? { size: rawSample.size } : {}),
        ...(typeof rawSample.seed === 'number' ? { seed: rawSample.seed } : {}),
        ...(typeof rawSample.stratifyBy === 'string' ? { stratifyBy: rawSample.stratifyBy } : {}),
      }
    : undefined;
  const areaLgpd = config.compliance?.area ?? AREA_LIVRE;
  const promptText = tc.basePrompt ?? '';
  report.config = {
    arquivo: configPath,
    profile,
    mode: config.mode,
    areaLgpd,
    model: tc.contestantModelId ?? '',
    promptSha256: sha256Hex(promptText),
    promptChars: promptText.length,
    models: {
      ...(config.datagenModelId ? { datagen: config.datagenModelId } : {}),
      judges: config.judgeModelIds ?? [],
      ...(config.referenceModelId ? { reference: config.referenceModelId } : {}),
      ...(config.optimizerModelId ? { rewriter: config.optimizerModelId } : {}),
    },
    techniques: [...(tc.techniqueIds ?? [])],
    iterations: tc.iterations ?? 1,
    holdoutRatio: tc.holdoutRatio ?? 0.3,
    duels: config.duels !== false,
    n: selectedStages.length,
    ...(sample ? { sample } : {}),
  };

  // 5. Biblioteca (≥ 200 ancorados/rotulados, curadoria 100%) e G3 × config.
  const lib = analyzeLibrary({ profile, items, stages: selectedStages });
  base.libraryAnalysis = lib;
  base.selectedItems = lib.selectedItems;
  report.library = lib.report;
  const selectedCount = lib.report.selected;
  const n = selectedCount;
  const targetDeltaPp = opts.targetDeltaPp ?? approval.ganhoAlvoPp;
  const budget = opts.budgetUsd ?? approval.orcamentoUsd;
  base.budget = budget;
  base.targetDeltaPp = targetDeltaPp;

  // Dataset: o aprovado no G3 ou `--dataset`; hash tem de bater.
  const approvalDatasetPath = path.isAbsolute(approval.conjunto.arquivo)
    ? approval.conjunto.arquivo
    : path.resolve(path.dirname(g3Path), approval.conjunto.arquivo);
  const datasetPath = opts.datasetPath ? path.resolve(opts.datasetPath) : approvalDatasetPath;
  base.datasetPath = datasetPath;
  const g3Issues: string[] = [];
  if (opts.datasetPath && resolveRealpath(datasetPath) !== resolveRealpath(approvalDatasetPath)) {
    g3Issues.push('--dataset informado difere de conjunto.arquivo aprovado no G3');
  }
  let datasetSha: string | null = null;
  if (!existsSync(datasetPath)) {
    g3Issues.push(`arquivo do conjunto não encontrado (${datasetPath}); o G3 aprova um arquivo concreto`);
  } else {
    try {
      datasetSha = sha256Hex(readFileSync(datasetPath));
    } catch (err) {
      g3Issues.push(`não consegui ler o conjunto: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  if (datasetSha && datasetSha !== approval.conjunto.sha256) {
    g3Issues.push('sha256 do conjunto difere do aprovado no G3 (o dado mudou depois da aprovação)');
  }
  if (approval.modelo !== tc.contestantModelId) {
    g3Issues.push(`modelo aprovado ("${approval.modelo}") difere do config ("${tc.contestantModelId ?? ''}")`);
  }
  if (approval.promptInicial.trim() !== promptText.trim()) {
    g3Issues.push('prompt de partida aprovado difere de prompt.text do config');
  }
  if (approval.areaLgpd !== areaLgpd) {
    g3Issues.push(`área LGPD aprovada ("${approval.areaLgpd}") difere do config ("${areaLgpd}")`);
  }
  if (approval.conjunto.itens !== lib.report.total) {
    g3Issues.push(`conjunto.itens aprovado (${approval.conjunto.itens}) difere da biblioteca (${lib.report.total} itens)`);
  }
  if (approval.aprovacaoItens.aprovados < selectedCount) {
    g3Issues.push(
      `aprovação em lote cobre ${approval.aprovacaoItens.aprovados} itens, menos que a seleção (${selectedCount})`,
    );
  }
  if (!lib.reviewers.has(approval.aprovacaoItens.revisor)) {
    g3Issues.push('o revisor do G3 não confere com o revisor gravado nos itens aprovados (a aprovação em lote tem de ser a mesma pessoa)');
  }
  if (opts.targetDeltaPp !== undefined && opts.targetDeltaPp !== approval.ganhoAlvoPp) {
    g3Issues.push(`ganho-alvo da linha de comando (${opts.targetDeltaPp}pp) difere do aprovado no G3 (${approval.ganhoAlvoPp}pp)`);
  }
  if (tc.sampling?.targetDeltaPp !== undefined && tc.sampling.targetDeltaPp !== approval.ganhoAlvoPp) {
    g3Issues.push(`sampling.targetDeltaPp do config (${tc.sampling.targetDeltaPp}pp) difere do ganho-alvo aprovado no G3 (${approval.ganhoAlvoPp}pp)`);
  }
  if (opts.budgetUsd !== undefined && opts.budgetUsd > approval.orcamentoUsd) {
    g3Issues.push(`orçamento da linha de comando (${fmtUsd(opts.budgetUsd)}) excede o aprovado no G3 (${fmtUsd(approval.orcamentoUsd)})`);
  }
  if (approval.orcamentoUsd > approval.tetoDiarioUsd) {
    g3Issues.push(`orçamento aprovado (${fmtUsd(approval.orcamentoUsd)}) excede o teto diário aprovado (${fmtUsd(approval.tetoDiarioUsd)})`);
  }
  const aprovadoEmMs = Date.parse(approval.aprovadoEm);
  if (Number.isFinite(aprovadoEmMs) && aprovadoEmMs > now.getTime() + 5 * 60_000) {
    g3Issues.push('aprovadoEm está no futuro');
  }
  if (Number.isFinite(aprovadoEmMs) && now.getTime() - aprovadoEmMs > 30 * 86_400_000) {
    addCheck(report, 'g3.validade', true, 'aviso: aprovação G3 tem mais de 30 dias — reconfirme antes de gastar', 'warn');
  }
  if (g3Issues.length > 0) {
    report.g3.status = 'blocked';
    report.g3.issues = g3Issues;
    report.g3.decisoesPendentes = [...G3_DECISIONS];
    addCheck(report, 'g3.aprovado', false, `G3 divergente do caso: ${g3Issues[0]}`);
    report.nextSteps = [
      'Reescreva a aprovação G3 com os valores que vão rodar (conjunto/modelo/prompt/área/orçamento/ganho-alvo/revisor).',
      'Rode `npx tsx scripts/real-case.ts plan ...` de novo.',
    ];
    // Ainda mostra biblioteca/LGPD? O portão veio antes; o dono corrige o G3 primeiro.
    return finish(EXIT.GATE_BLOCKED);
  }

  // 6. Checks da biblioteca.
  addCheck(
    report,
    'biblioteca.min_itens',
    lib.report.total >= REAL_CASE_MIN_ITEMS && lib.report.selected >= REAL_CASE_MIN_ITEMS,
    `biblioteca ${lib.report.total} itens; seleção ${lib.report.selected} (piso ${REAL_CASE_MIN_ITEMS})`,
  );
  addCheck(
    report,
    'biblioteca.ancoras',
    lib.report.selectedAnchored === lib.report.selected && lib.report.anchored === lib.report.total,
    `${lib.report.selectedAnchored}/${lib.report.selected} da seleção ancorados (biblioteca ${lib.report.anchored}/${lib.report.total})`,
  );
  addCheck(
    report,
    'biblioteca.rotulos',
    lib.report.selectedLabeled === lib.report.selected,
    `${lib.report.selectedLabeled}/${lib.report.selected} da seleção com \`expected\` (veredito determinístico; sem juiz)`,
  );
  addCheck(
    report,
    'biblioteca.curadoria',
    lib.report.selectedApproved === lib.report.selected && lib.reviewers.size > 0,
    `curadoria: ${lib.report.selectedApproved}/${lib.report.selected} itens aprovados (contentHash atual); ` +
      `${lib.reviewers.size} revisor(es); revisor do G3 confere`,
  );
  for (const w of lib.warnings) addCheck(report, 'biblioteca.qualidade', true, w, 'warn');
  // A curadoria do holdout continua sendo exigida pelo próprio motor (100%
  // aprovado); aqui já garantimos a seleção inteira aprovada.
  const split = splitHoldout(selectedStages, tc.holdoutRatio ?? 0.3);
  addCheck(
    report,
    'config.holdout',
    split.strength === 'holdout' && split.holdout.length >= 10,
    `holdout: ${split.holdout.length} de ${selectedStages.length} cenários (força ${split.strength})`,
  );
  addCheck(
    report,
    'config.treino',
    config.mode === 'training' && tc.iterations >= 2 && config.duels === false,
    config.mode !== 'training'
      ? `modo "${config.mode}" — a V2 roda \`train\``
      : config.duels !== false
        ? 'config do caso real roda com `duels: false` (finais não entram no gate/holdout e a estimativa não cobra o desempate LLM de oráculo empatado)'
        : `\`train\`, ${tc.iterations} iteração(ões), duels off`,
  );

  // 7. LGPD/PII (fail-closed) + rotas ZDR.
  const lgpd = analyzeLgpd(config, now);
  report.lgpd = lgpd.report;
  addCheck(
    report,
    'lgpd.rota_zdr',
    lgpd.issues.length === 0,
    lgpd.report.sensivel
      ? `área sensível "${lgpd.report.area}": ${lgpd.report.modelos.length} papel(is) com rota ZDR na allowlist`
      : `área "${lgpd.report.area}": não sensível — rota ZDR não exigida`,
  );

  // 8. Orçamento e teto diário da máquina.
  const snapshot = readDailySnapshot(dataDir);
  const tetoMaquina = snapshot.capUsd;
  const restante = snapshot.remainingUsd;
  const budgetIssues: string[] = [];
  if (tetoMaquina === null) {
    budgetIssues.push(
      `teto diário da máquina está desligado (\`none\`), mas o G3 aprovou ${fmtUsd(approval.tetoDiarioUsd)}; ` +
        `o dono precisa rodar \`limits set --daily ${approval.tetoDiarioUsd}\``,
    );
  } else if (tetoMaquina + 1e-9 < approval.tetoDiarioUsd) {
    budgetIssues.push(
      `teto diário da máquina é ${fmtUsd(tetoMaquina)} (${snapshot.capSource}), menor que o aprovado no G3 ` +
        `(${fmtUsd(approval.tetoDiarioUsd)}); o dono precisa rodar \`limits set --daily ${approval.tetoDiarioUsd}\``,
    );
  }
  if (restante !== null && restante <= 0) {
    budgetIssues.push(`teto diário esgotado hoje (UTC): ${fmtUsd(snapshot.spentUsd)} gastos; zera em ${snapshot.resetsAt}`);
  } else if (restante !== null && restante + 1e-9 < approval.orcamentoUsd) {
    budgetIssues.push(
      `restam ${fmtUsd(restante)} do teto diário hoje (UTC), menos que o orçamento aprovado (${fmtUsd(approval.orcamentoUsd)}); ` +
        'rode em outro dia UTC ou ajuste o teto/a aprovação',
    );
  }
  report.budget = {
    aprovadoUsd: approval.orcamentoUsd,
    usadoUsd: budget,
    tetoDiarioUsd: approval.tetoDiarioUsd,
    tetoDiarioMaquinaUsd: tetoMaquina,
    origemTeto: snapshot.capSource,
    gastoHojeUsd: round4(snapshot.spentUsd),
    restanteHojeUsd: restante === null ? null : round4(restante),
    issues: budgetIssues,
  };
  addCheck(
    report,
    'orcamento.aprovado',
    budget > 0 && budget <= approval.orcamentoUsd && approval.orcamentoUsd <= approval.tetoDiarioUsd,
    `orçamento da sessão ${fmtUsd(budget)} ≤ aprovado ${fmtUsd(approval.orcamentoUsd)} ≤ teto diário ${fmtUsd(approval.tetoDiarioUsd)}`,
  );
  addCheck(
    report,
    'orcamento.teto_diario',
    budgetIssues.length === 0,
    budgetIssues.length === 0
      ? `teto diário da máquina ${fmtUsd(tetoMaquina)}; restam ${restante === null ? 'sem teto' : fmtUsd(restante)} hoje (UTC)`
      : budgetIssues[0],
  );

  // 9. Erros de pré-requisito (biblioteca/LGPD/orçamento) → exit 3.
  const preIssues = [...lib.issues, ...lgpd.issues, ...budgetIssues];
  if (preIssues.length > 0) {
    addError(report, 'realcase.pre_requisitos', preIssues.join('; '), EXIT.CONFIG);
    return finish(EXIT.CONFIG);
  }

  // 10. Plano de poder (F1) para o n disponível e o ganho-alvo do G3.
  let plan: PowerPlan | undefined;
  if (opts.powerPlan) {
    plan = opts.powerPlan;
  } else {
    try {
      plan = computePowerPlan({
        n,
        targetDeltaPp,
        techniques: tc.techniqueIds?.length ?? 3,
        holdoutRatio: tc.holdoutRatio ?? 0.3,
        ...(opts.powerTrials !== undefined ? { trials: opts.powerTrials } : {}),
        ...(opts.powerSeed !== undefined ? { seed: opts.powerSeed } : {}),
        ...(deps.labCell ? { labCell: deps.labCell } : {}),
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      addError(report, 'realcase.poder_alvo', `não consegui calcular o plano de poder: ${msg}`, EXIT.CONFIG);
      return finish(EXIT.CONFIG);
    }
  }
  base.plan = plan;
  report.power = plan;
  addCheck(
    report,
    'poder.plano',
    plan.pValidar >= plan.metaPValidar,
    `P(validar) para +${plan.targetDeltaPp} pp com n=${plan.n}: ${fmtPct(plan.pValidar)} ` +
      `(meta ${fmtPct(plan.metaPValidar)}; ${plan.trials} ensaios, seed ${plan.seed}, K=${plan.techniques})` +
      (plan.pValidar >= plan.metaPValidar
        ? ' — se não houver validação, fecha "sem ganho detectável acima de ' + plan.targetDeltaPp + ' pp"'
        : ' — se não houver validação, fecha "sem poder para concluir"'),
    plan.pValidar >= plan.metaPValidar ? 'fail' : 'warn',
  );

  // Identidade idempotente: a mesma aprovação/conjunto não repete a sessão.
  const idKey =
    opts.idempotencyKey ??
    approval.idempotencyKey ??
    idempotencyKeyDefault({ datasetSha: approval.conjunto.sha256, model: tc.contestantModelId, targetDeltaPp, n });
  base.idempotencyKey = idKey;

  return finish(EXIT.OK);
}

// ---------------------------------------------------------------------------
// dry-run / run — CLI + captura
// ---------------------------------------------------------------------------

function baseCliArgs(configPath: string, dataDir: string, budget: number): string[] {
  return [
    '--config',
    configPath,
    '--budget',
    String(budget),
    '--yes',
    '--require-approved',
    '--data-dir',
    dataDir,
  ];
}

function cliErrorOf(res: CliResult, fallback: string): { code?: string; message: string; hint?: string | null; exit: number } {
  const j = (res.json ?? {}) as { error?: { code?: string; message?: string; hint?: string | null } };
  const err = j.error;
  return {
    ...(err?.code ? { code: err.code } : {}),
    message: err?.message ?? (res.stderr.trim().split('\n').pop() || fallback),
    ...(err?.hint ? { hint: err.hint } : {}),
    exit: res.exit,
  };
}

async function runDryRun(
  p: Prepared,
  opts: RealCaseOptions,
  deps: RealCaseDeps,
): Promise<{ report: DryRunReport; exit: number; estimate?: DryRunEstimate }> {
  const runner = deps.runner ?? spawnCliRunner();
  const args = [
    'train',
    ...baseCliArgs(path.resolve(opts.configPath!), p.dataDir, p.budget!),
    '--dry-run',
    '--json',
    ...(p.idempotencyKey ? ['--idempotency-key', p.idempotencyKey] : []),
  ];
  const res = await runner(args, { dataDir: p.dataDir });
  const data = (res.json as { data?: Record<string, unknown> } | undefined)?.data ?? (res.json as Record<string, unknown> | undefined);
  if (res.exit !== 0) {
    const e = cliErrorOf(res, 'o dry-run recusou');
    return {
      exit: res.exit,
      estimate: undefined,
      report: {
        exit: res.exit,
        wouldRefuse: [],
        requires: [],
        warnings: [],
        error: { ...(e.code ? { code: e.code } : {}), message: e.message, ...(e.hint ? { hint: e.hint } : {}) },
        zeroSpend: true,
      },
    };
  }
  const rigorPlan =
    data && isRecord(data.rigor) && (data.rigor as { schema?: string }).schema === 'rigor-plan@1'
      ? (data.rigor as unknown as RigorPlan)
      : undefined;
  const idem = data && isRecord(data.idempotency) ? data.idempotency : undefined;
  if (idem && idem.wouldReuse === true) {
    return {
      exit: 0,
      report: {
        exit: 0,
        wouldRefuse: [],
        requires: [],
        warnings: [],
        ...(rigorPlan ? { rigor: rigorPlan } : {}),
        idempotencyReused: true,
        zeroSpend: true,
      },
    };
  }
  const estRaw = data && isRecord(data.estimate) ? data.estimate : undefined;
  if (!estRaw || typeof estRaw.low !== 'number' || typeof estRaw.high !== 'number') {
    return {
      exit: EXIT.ERROR,
      report: {
        exit: EXIT.ERROR,
        wouldRefuse: [],
        requires: [],
        warnings: [],
        error: { code: 'realcase.dryrun_sem_estimativa', message: 'o dry-run não devolveu estimate.low/high no JSON' },
        zeroSpend: true,
      },
    };
  }
  const estimate: DryRunEstimate = {
    low: estRaw.low,
    high: estRaw.high,
    ...(typeof estRaw.point === 'number' ? { point: estRaw.point } : {}),
    ...(isRecord(estRaw.byRole) ? { byRole: estRaw.byRole as Record<string, number> } : {}),
    ...(isRecord(estRaw.assumptions) ? { assumptions: estRaw.assumptions } : {}),
  };
  const techniques = p.config?.techniqueIds?.length ?? 0;
  return {
    exit: 0,
    estimate,
    report: {
      exit: 0,
      estimate,
      calls: callsFromEstimate(estimate.assumptions, techniques),
      wouldRefuse: Array.isArray(data?.wouldRefuse) ? (data!.wouldRefuse as unknown[]) : [],
      requires: Array.isArray(data?.requires) ? (data!.requires as unknown[]) : [],
      warnings: Array.isArray(data?.warnings) ? (data!.warnings as string[]) : [],
      ...(typeof data?.curatedKofN === 'string' ? { curatedKofN: data.curatedKofN } : {}),
      ...(rigorPlan ? { rigor: rigorPlan } : {}),
      zeroSpend: true,
    },
  };
}

/**
 * Aplica o plano de rigor do E1 (quando o `--dry-run` o devolve) ao relatório
 * e ao `p.plan`: o alvo tem de ser o aprovado no G3 (perfil com outro alvo →
 * portão). Devolve `ok:false` com o exit a usar quando divergir.
 */
function applyDryRigor(
  p: Prepared,
  dry: DryRunReport,
  report: RealCaseReport,
  targetDeltaPp: number,
): { ok: boolean; exit: number } {
  const rp = dry.rigor;
  if (!rp) return { ok: true, exit: EXIT.OK };
  const power = powerPlanFromRigor(rp);
  p.plan = power;
  report.power = power;
  if (rp.targetDeltaPp !== null && rp.targetDeltaPp !== undefined && rp.targetDeltaPp !== targetDeltaPp) {
    report.g3.status = 'blocked';
    report.g3.issues = [
      `ganho-alvo aprovado no G3 (${targetDeltaPp} pp) difere do alvo do plano de rigor (${rp.targetDeltaPp} pp, perfil ${rp.profile})`,
    ];
    report.g3.decisoesPendentes = [...G3_DECISIONS];
    addCheck(report, 'g3.alvo_rigor', false, report.g3.issues[0]);
    return { ok: false, exit: EXIT.GATE_BLOCKED };
  }
  const check = report.checks.find((c) => c.id === 'poder.plano');
  const msg =
    `plano de rigor do E1 (perfil ${rp.profile}, ${rp.label}): alvo +${rp.targetDeltaPp ?? '—'} pp, n=${rp.scenarios.total}, ` +
    `P(validar)=${fmtPct(power.pValidar)} (meta ${fmtPct(power.metaPValidar)}; ${power.trials} ensaios, seed ${power.seed})`;
  if (check) {
    check.ok = power.pValidar >= power.metaPValidar;
    check.severity = check.ok ? 'fail' : 'warn';
    check.message = msg;
  } else {
    addCheck(report, 'poder.plano', power.pValidar >= power.metaPValidar, msg, power.pValidar >= power.metaPValidar ? 'fail' : 'warn');
  }
  return { ok: true, exit: EXIT.OK };
}

function checkDryRun(report: RealCaseReport, dry: DryRunReport, budget: number, strictBudget: boolean): boolean {
  const est = dry.estimate;
  if (!est) {
    addCheck(report, 'dry_run.faixa', false, `dry-run falhou: ${dry.error?.message ?? 'sem estimativa'}`);
    return false;
  }
  addCheck(
    report,
    'dry_run.faixa',
    est.low > 0 && est.high >= est.low,
    `faixa prevista ${fmtUsd(est.low)} – ${fmtUsd(est.high)}; chamadas previstas (teto) ${dry.calls?.total ?? '—'}; zero gasto`,
  );
  addCheck(
    report,
    'dry_run.sem_recusa',
    dry.wouldRefuse.length === 0,
    dry.wouldRefuse.length === 0 ? 'pré-voo sem recusas' : `pré-voo recusaria: ${JSON.stringify(dry.wouldRefuse[0])}`,
  );
  const cobre = est.high <= budget + 1e-9;
  addCheck(
    report,
    'dry_run.orcamento_cobre',
    cobre,
    cobre
      ? `orçamento ${fmtUsd(budget)} cobre o teto da faixa ${fmtUsd(est.high)}`
      : `orçamento ${fmtUsd(budget)} não cobre o teto da faixa ${fmtUsd(est.high)}` +
          (strictBudget ? ' — aumente o orçamento no G3 antes de gastar' : ' (o `run` recusaria antes de gastar)'),
    strictBudget ? 'fail' : 'warn',
  );
  return cobre;
}

// ---------------------------------------------------------------------------
// Verificação de uma sessão (relatório, holdout, replay, custo, categoria, recap, git)
// ---------------------------------------------------------------------------

interface VerifyEnv {
  p: Prepared;
  opts: RealCaseOptions;
  deps: RealCaseDeps;
  sessionId: string;
  dryRun?: DryRunReport;
  dryRunEstimate?: DryRunEstimate;
  plan?: PowerPlan | null;
  budget: number;
  targetDeltaPp: number;
  idempotencyKey: string;
}

interface VerifyOutcome {
  exit: number;
  recapPath?: string;
}

async function verifySession(env: VerifyEnv): Promise<VerifyOutcome> {
  const { p, opts, deps, sessionId, budget, targetDeltaPp, idempotencyKey } = env;
  const report = p.report;
  const runner = deps.runner ?? spawnCliRunner();
  const now = deps.now?.() ?? new Date();
  const repoRoot = p.repoRoot;
  const dataDir = p.dataDir;
  const configPath = path.resolve(opts.configPath!);
  const reportDir = opts.reportDir ? path.resolve(opts.reportDir) : path.join(dataDir, 'real-case');
  mkdirSync(reportDir, { recursive: true });

  // 1. Sessão (record) + runs.
  const showRes = await runner(['sessions', 'show', sessionId, '--json', '--data-dir', dataDir], { dataDir });
  if (showRes.exit !== 0) {
    const e = cliErrorOf(showRes, 'sessions show falhou');
    addError(report, e.code ?? 'realcase.sessions_show', e.message, showRes.exit, e.hint);
    return { exit: showRes.exit };
  }
  const record = ((showRes.json as { data?: { session?: SessionRecord } } | undefined)?.data?.session ?? null) as SessionRecord | null;
  if (!record) {
    addError(report, 'realcase.sessao_ausente', `sessão ${sessionId} não encontrada em sessions show`, EXIT.CONFIG);
    return { exit: EXIT.CONFIG };
  }
  const tc = record.config as TrainingConfig;

  const listRes = await runner(['runs', 'list', '--all', '--json', '--data-dir', dataDir], { dataDir });
  let listedRuns: Array<{ id: string; sessionId?: string; iteration?: number; status?: string }> = [];
  if (listRes.exit === 0) {
    const d = (listRes.json as { data?: { runs?: unknown[] } } | undefined)?.data;
    if (Array.isArray(d?.runs)) listedRuns = d!.runs as typeof listedRuns;
  }
  // Runs da sessão: `runIds` + `reevalRunIds` são a fonte; o `runs list` dá
  // status/iteration. Se faltar algum no list, busca em `runs show`.
  const sessionRunIds = [...new Set([...record.runIds, ...(record.reevalRunIds ?? [])])];
  const runs: SessionRunInfo[] = [];
  for (const id of sessionRunIds) {
    const hit = listedRuns.find((r) => r.id === id);
    if (hit) {
      runs.push({ id, ...(hit.sessionId ? { sessionId: hit.sessionId } : {}), iteration: hit.iteration ?? null, status: hit.status ?? '?' });
      continue;
    }
    const rr = await runner(['runs', 'show', id, '--json', '--data-dir', dataDir], { dataDir });
    const rec = rr.exit === 0 ? ((rr.json as { data?: { run?: { id?: string; sessionId?: string; iteration?: number; status?: string } } } | undefined)?.data?.run ?? null) : null;
    runs.push({
      id,
      ...(rec?.sessionId ? { sessionId: rec.sessionId } : {}),
      iteration: rec?.iteration ?? null,
      status: rec?.status ?? '?',
    });
  }
  // O `runs list` pode ter runs de OUTRAS sessões: só as desta contam.
  const runsDaSessao = runs.filter((r) => r.sessionId === undefined || r.sessionId === record.id);
  const runsPerdidas = sessionRunIds.filter((id) => !runsDaSessao.some((r) => r.id === id));

  // 2. Relatório de ciclos (fonte única) — HTML/MD com dado bruto FORA do git.
  const htmlPath = path.join(reportDir, `${sessionId}.html`);
  const mdPath = path.join(reportDir, `${sessionId}.md`);
  const repRes = await runner(
    ['sessions', 'report', sessionId, '--html', htmlPath, '--markdown', mdPath, '--json', '--data-dir', dataDir],
    { dataDir },
  );
  let sessionReport: SessionReport | undefined;
  if (repRes.exit === 0) {
    sessionReport = ((repRes.json as { data?: { report?: SessionReport } } | undefined)?.data?.report ?? undefined) as SessionReport | undefined;
  } else {
    const e = cliErrorOf(repRes, 'sessions report falhou');
    addError(report, e.code ?? 'realcase.sessions_report', e.message, repRes.exit, e.hint);
  }

  // 3. Holdout consultado no máximo uma vez.
  const holdout = checkHoldoutOnce({ record, runs: runsDaSessao });
  report.holdout = holdout;
  addCheck(
    report,
    'holdout.uma_consulta',
    holdout.ok,
    holdout.ok
      ? holdout.consultas === 1
        ? 'holdout consultado UMA vez (run de holdout + resultado gravado)'
        : `holdout não consultado (motivo gravado: ${holdout.motivo ?? 'n/d'}) — coerente com o campeão igual à base`
      : holdout.issues.join('; '),
  );

  // 4. Replay das runs da sessão (exit 0, idêntico, US$ 0) — FIM do replay.
  const replayIssues: string[] = [];
  const replayResults: ReplayRunResult[] = [];
  for (const r of runsDaSessao) {
    const rr = await runner(['runs', 'reproduce', r.id, '--replay', '--json', '--data-dir', dataDir], { dataDir });
    const d = (rr.json as { data?: Record<string, unknown> } | undefined)?.data;
    const identical = d?.identical === true;
    const costUsd = typeof d?.costUsd === 'number' ? d.costUsd : NaN;
    const errMsg = rr.exit !== 0 ? cliErrorOf(rr, 'replay falhou').message : undefined;
    const result: ReplayRunResult = {
      id: r.id,
      iteration: r.iteration ?? null,
      exit: rr.exit,
      identical,
      costUsd: Number.isFinite(costUsd) ? costUsd : 0,
      ...(typeof d?.calls === 'number' ? { calls: d.calls } : {}),
      ...(typeof d?.scenarios === 'number' ? { scenarios: d.scenarios } : {}),
      ...(errMsg ? { error: errMsg } : {}),
    };
    replayResults.push(result);
    if (rr.exit !== 0) replayIssues.push(`run ${r.id}: replay exit ${rr.exit}${errMsg ? ` (${errMsg})` : ''}`);
    else if (!identical) replayIssues.push(`run ${r.id}: replay não idêntico ao gravado`);
    else if (costUsd !== 0) replayIssues.push(`run ${r.id}: replay custou ${fmtUsd(costUsd)} (esperado US$ 0)`);
  }
  if (runsPerdidas.length > 0) replayIssues.push(`run(s) da sessão sem status/iteration: ${runsPerdidas.join(', ')}`);
  report.replay = { ok: replayIssues.length === 0, runs: replayResults.length, custoUsd: 0, issues: replayIssues };
  addCheck(
    report,
    'replay.exit0',
    report.replay.ok,
    report.replay.ok
      ? `${replayResults.length} run(s) reproduzida(s) com \`runs reproduce --replay\`: exit 0, idênticas, US$ 0`
      : replayIssues[0],
  );

  // 5. Custo real × previsto.
  const actual = record.totalCostUsd ?? 0;
  const estimate = env.dryRunEstimate ?? env.dryRun?.estimate;
  const cost = checkCost({ actual, estimate: estimate ?? null, budget });
  report.cost = cost;
  addCheck(
    report,
    'custo.dentro_do_teto',
    cost.ok,
    cost.ok
      ? `custo real ${fmtUsd(cost.real)} ≤ teto aprovado ${fmtUsd(budget)}` +
          (cost.previstoHigh !== null ? ` e ≤ teto da faixa prevista ${fmtUsd(cost.previstoHigh)}` : '') +
          ` (previsto ${fmtUsd(cost.previstoLow)} – ${fmtUsd(cost.previstoHigh)})`
      : cost.issues.join('; '),
  );
  addCheck(
    report,
    'custo.na_faixa',
    cost.posicao === 'dentro',
    cost.posicao === 'dentro'
      ? `custo real ${fmtUsd(cost.real)} dentro da faixa prevista [${fmtUsd(cost.previstoLow)}, ${fmtUsd(cost.previstoHigh)}]`
      : cost.posicao === 'abaixo'
        ? `custo real ${fmtUsd(cost.real)} ABAIXO do piso previsto ${fmtUsd(cost.previstoLow)} (gastou menos que o previsto; ` +
          'a faixa prior do F6 assume teto de tokens por chamada — registre no recap; não é estouro)'
        : cost.posicao === 'acima'
          ? `custo real ${fmtUsd(cost.real)} acima do teto previsto ${fmtUsd(cost.previstoHigh)}`
          : 'sem estimativa do dry-run para comparar o custo real',
    cost.posicao === 'dentro' ? 'fail' : 'warn',
  );

  // 6. Categoria (fonte única de holdout + plano F1). Se for "sem poder",
  //    busca o n necessário (quanto dado faltaria).
  let plan = env.plan ?? p.plan ?? null;
  // E1 — plano de rigor gravado no record é a fonte canônica do alvo/poder.
  if (record.plan) {
    const rpPower = powerPlanFromRigor(record.plan);
    plan = rpPower;
    report.power = rpPower;
    if (
      record.plan.targetDeltaPp !== null &&
      record.plan.targetDeltaPp !== undefined &&
      record.plan.targetDeltaPp !== targetDeltaPp
    ) {
      addCheck(
        report,
        'g3.alvo_executado',
        false,
        `ganho-alvo aprovado no G3 (${targetDeltaPp} pp) difere do alvo executado pelo plano de rigor (${record.plan.targetDeltaPp} pp)`,
      );
    }
  }
  if (plan && plan.pValidar < REAL_CASE_TARGET_POWER && plan.nNecessario === undefined && !record.plan) {
    const need = findRequiredN({
      targetDeltaPp: plan.targetDeltaPp,
      fromN: plan.n,
      techniques: plan.techniques,
      ...(tc.holdoutRatio !== undefined ? { holdoutRatio: tc.holdoutRatio } : {}),
      seed: plan.seed,
      metaPValidar: plan.metaPValidar,
      trials: Math.min(plan.trials, 200),
      ...(deps.labCell ? { labCell: deps.labCell } : {}),
    });
    if (need.nNecessario !== null) {
      plan = { ...plan, nNecessario: need.nNecessario, faltam: need.faltam ?? undefined, nNecessarioTrials: need.trials };
    }
    report.power = plan;
  }
  const outcome = classifyOutcome({ record, report: sessionReport, runs: runsDaSessao, plan });
  report.outcome = outcome;
  const accepted =
    outcome.categoria === 'validado' ||
    outcome.categoria === 'sem-ganho-detectavel' ||
    outcome.categoria === 'sem-poder-para-concluir';
  const fonteE1 = typeof outcome.evidencia.fonte === 'string' && outcome.evidencia.fonte.startsWith('E1');
  const semPoderComDado =
    outcome.categoria !== 'sem-poder-para-concluir' || plan?.nNecessario !== undefined || fonteE1;
  addCheck(
    report,
    'resultado.categoria',
    accepted && semPoderComDado,
    outcome.categoria === 'sem-poder-para-concluir' && !semPoderComDado
      ? 'sem poder para concluir, mas o n necessário não foi calculado'
      : `resultado: ${outcome.rotulo} (${outcome.categoria})`,
  );

  // 7. Monta `report.session` (números agregados; nenhum texto de cenário).
  const runsReport: ReplayRunResult[] = runsDaSessao.map((r) => {
    const rep = replayResults.find((x) => x.id === r.id);
    return rep ?? { id: r.id, iteration: r.iteration ?? null, exit: -1, identical: false, costUsd: 0, error: 'replay não executado' };
  });
  const champion = record.bestPromptByIteration?.at(-1);
  const promotions = (record.bestPromptByIteration ?? []).filter((it) => it.gate?.decision === 'promoted').length;
  report.session = {
    id: record.id,
    status: record.status,
    totalCostUsd: round4(actual),
    ...(record.budgetUsd !== undefined ? { budgetUsd: record.budgetUsd } : {}),
    budgetExhausted: Boolean(record.budgetExhausted),
    stoppedReason: record.stoppedReason ?? null,
    iterationsDone: record.bestPromptByIteration?.length ?? 0,
    iterationsPlanned: tc.iterations ?? 0,
    promotions,
    championChanged: Boolean(champion && champion.systemPrompt !== tc.basePrompt),
    confirmation: sessionConfirmationText(record),
    holdout: (record.holdout as unknown as Record<string, unknown>) ?? null,
    holdoutSkipReason: record.holdout ? null : (holdoutSkipReasonOf(record) ?? null),
    significance: (record.significance as unknown as Record<string, unknown>) ?? null,
    runs: runsReport,
    ...(sessionReport
      ? {
          report: {
            verdict: sessionReport.verdict,
            headline: sessionReport.headline,
            noChange: (sessionReport.noChange as unknown as Record<string, unknown>) ?? null,
            quality: sessionReport.quality as unknown as Record<string, unknown>,
            power: sessionReport.power as unknown as Record<string, unknown>,
            costUsd: round4(sessionReport.optimization?.totalUsd ?? actual),
            warnings: sessionReport.warnings ?? [],
          },
        }
      : {}),
    reportFiles: {
      html: htmlPath,
      markdown: mdPath,
    },
  };
  const reportOk =
    (sessionReport !== undefined && existsSync(htmlPath) && existsSync(mdPath) && !isPathInside(repoRoot, htmlPath) && !isPathInside(repoRoot, mdPath));
  addCheck(
    report,
    'relatorio.gerado',
    reportOk,
    sessionReport
      ? `sessions report gerado (HTML/MD fora do repo: ${reportDir}); veredito "${sessionReport.verdict}"`
      : 'não consegui gerar o relatório de ciclos (sessions report)',
  );
  if (sessionReport && (isPathInside(repoRoot, htmlPath) || isPathInside(repoRoot, mdPath))) {
    addError(report, 'realcase.relatorio_no_repo', 'HTML/MD do relatório (com texto de cenário/resposta) ficou dentro do repo; mova --report-dir para fora', EXIT.CONFIG);
  }

  // 8. Sessão íntegra (status finished e todas as runs finished) — fail check.
  const runsOk = runsDaSessao.length > 0 && runsDaSessao.every((r) => r.status === 'finished');
  addCheck(
    report,
    'sessao.terminou',
    record.status === 'finished' && !record.budgetExhausted && !record.stoppedReason && runsOk,
    record.status === 'finished' && !record.budgetExhausted && !record.stoppedReason && runsOk
      ? `sessão finished; ${runsDaSessao.length} run(s) finished`
      : `sessão não íntegra: status=${record.status}, budgetExhausted=${Boolean(record.budgetExhausted)}, ` +
          `stoppedReason=${record.stoppedReason ?? 'null'}, runs=${runsDaSessao.map((r) => r.status).join(',')}`,
  );

  // 9. Recap agregado (config + números; SEM cenário/resposta/nome).
  const recapDefault = path.join(repoRoot, 'recaps', `caso-real-${now.toISOString().slice(0, 10)}.md`);
  const recapPath = opts.recapPath ? path.resolve(opts.recapPath) : recapDefault;
  mkdirSync(path.dirname(recapPath), { recursive: true });
  const recapText = renderRecap(report, { budget, targetDeltaPp, idempotencyKey });
  writeFileSync(recapPath, recapText, 'utf-8');
  report.recapPath = recapPath;

  // 10. "Nenhum dado do conjunto entra no git".
  const datasetTexts = collectDatasetTexts(p.selectedItems);
  const git = auditNoDatasetInGit({
    repoRoot,
    dataDir,
    datasetPaths: p.datasetPath ? [p.datasetPath] : [],
    recapPath,
    recapText,
    datasetTexts,
    gitStatus: deps.gitStatus ?? defaultGitStatus,
  });
  report.git = git;
  addCheck(
    report,
    'git.sem_dado_do_conjunto',
    git.ok,
    git.ok
      ? `git status sem caminho do conjunto/data-dir; recap sem texto do conjunto (${datasetTexts.length} trechos conferidos)`
      : git.issues[0],
  );

  // Exit: integridade/categoria/cheques duros mandam.
  const hardOk = report.checks.filter((c) => c.severity === 'fail').every((c) => c.ok) && report.errors.length === 0;
  report.ok = hardOk && accepted;
  if (!hardOk) {
    return { exit: outcome.categoria === 'inconclusivo' ? EXIT.INCONCLUSIVE : EXIT.ERROR, recapPath };
  }
  return { exit: EXIT.OK, recapPath };
}

// ---------------------------------------------------------------------------
// Recap (Markdown) — só configuração e números agregados
// ---------------------------------------------------------------------------

function renderRecap(
  report: RealCaseReport,
  ctx: { budget: number; targetDeltaPp: number; idempotencyKey: string },
): string {
  const lines: string[] = [];
  const date = report.generatedAt.slice(0, 10);
  const cfg = report.config;
  const lib = report.library;
  const sess = report.session;
  const out = report.outcome;
  const cost = report.cost;
  const power = report.power ?? undefined;

  lines.push(`# Caso real — ${date}`);
  lines.push('');
  lines.push(
    '> Gerado pelo harness `scripts/real-case.ts` (V2). **Só configuração e números agregados**: nenhum texto de cenário, ' +
      'nenhuma resposta, nenhum nome de pessoa e nenhum caminho de dado. O relatório completo (HTML/MD) fica fora do git, no data-dir.',
  );
  lines.push('');
  lines.push('## Resultado');
  lines.push('');
  if (out) {
    lines.push(`- **Categoria:** \`${out.categoria}\` — **${out.rotulo}**`);
    const ev = out.evidencia;
    if (out.categoria === 'validado') {
      lines.push(
        `- Evidência: holdout intocado com n=${String(ev.holdoutN ?? '—')} cenários, ganho ${String(ev.holdoutGainPp ?? '—')} p.p., ` +
          `p unilateral ${typeof ev.pValue === 'number' ? ev.pValue.toExponential(2) : '—'} (origem ${String(ev.pOrigin ?? '—')}); ` +
          'texto de confirmação da fonte única `sessionConfirmationText`.',
      );
    } else if (out.categoria === 'sem-ganho-detectavel') {
      lines.push(
        `- Evidência: sem validação em holdout; plano de poder do F1 com n=${String(ev.n ?? '—')} e ganho-alvo +${String(ev.targetDeltaPp ?? '—')} pp ` +
          `→ P(validar)=${typeof ev.pValidar === 'number' ? fmtPct(ev.pValidar) : '—'} (${String(ev.trials ?? '—')} ensaios, seed ${String(ev.seed ?? '—')}; ` +
          `meta ${typeof ev.metaPValidar === 'number' ? fmtPct(ev.metaPValidar) : '80,0%'}).`,
      );
    } else if (out.categoria === 'sem-poder-para-concluir') {
      lines.push(
        `- Evidência: sem validação em holdout; P(validar)=${typeof ev.pValidar === 'number' ? fmtPct(ev.pValidar) : '—'} para +${String(ev.targetDeltaPp ?? '—')} pp ` +
          `com n=${String(ev.n ?? '—')} (< meta). Dado que faltaria: n=${String(ev.nNecessario ?? 'não calculado')} ` +
          `(faltam ${String(ev.faltam ?? '—')} cenários, ${String(ev.nNecessarioTrials ?? '—')} ensaios na busca).`,
      );
    } else {
      lines.push(`- Evidência: ${JSON.stringify(ev)}`);
    }
    lines.push(`- Promoções no gate: ${String(ev.promocoesNoGate ?? 0)}; campeão mudou: ${ev.championChanged ? 'sim' : 'não'}.`);
    lines.push(
      `- Holdout: ${sess?.holdout ? `n=${String((sess.holdout as { n?: unknown }).n ?? '—')}, ganho ${String((sess.holdout as { gain?: unknown }).gain ?? '—')} p.p., ` +
        `regrediu=${String((sess.holdout as { regressed?: unknown }).regressed)}` : `não consultado (motivo: ${sess?.holdoutSkipReason ?? '—'})`}.`,
    );
  } else {
    lines.push('- (sem classificação — sessão não verificada)');
  }
  if (sess?.report) {
    lines.push(`- Veredito do relatório de ciclos (\`sessions report\`): \`${sess.report.verdict}\`.`);
    if (sess.report.noChange) {
      const nc = sess.report.noChange as { cause?: string; why?: string; action?: string };
      lines.push(`- Diagnóstico de não-mudança: causa \`${nc.cause ?? '—'}\`${nc.why ? ` — ${nc.why}` : ''}${nc.action ? ` ${nc.action}` : ''}`);
    }
  }
  lines.push('');

  lines.push('## Configuração');
  lines.push('');
  lines.push('| Campo | Valor |');
  lines.push('|---|---|');
  if (cfg) {
    lines.push(`| conjunto | ${lib?.total ?? '—'} itens (sha256 conferido contra o G3; hash não reproduzido aqui) |`);
    lines.push(`| biblioteca | perfil \`${cfg.profile}\` — ${lib?.selected ?? '—'} selecionados; ${lib?.selectedApproved ?? '—'} aprovados; ${lib?.selectedLabeled ?? '—'} rotulados |`);
    lines.push(`| área LGPD | \`${cfg.areaLgpd}\`${report.lgpd?.sensivel ? ' (sensível — rota ZDR obrigatória)' : ''} |`);
    lines.push(`| modelo sob teste | \`${cfg.model}\` |`);
    lines.push(`| prompt de partida | ${cfg.promptChars} chars; sha256 \`${cfg.promptSha256.slice(0, 16)}…\` |`);
    lines.push(`| modelos | gerador \`${cfg.models.datagen ?? '—'}\` · juiz \`${cfg.models.judges.join(', ') || '—'}\` · referência \`${cfg.models.reference ?? '—'}\` · reescritor \`${cfg.models.rewriter ?? '—'}\` |`);
    lines.push(`| treino | ${cfg.iterations} iterações; holdoutRatio ${cfg.holdoutRatio}; técnicas [${cfg.techniques.join(', ')}]; duels ${cfg.duels ? 'on' : 'off'} |`);
    lines.push(`| n | ${cfg.n} cenários |`);
    lines.push(`| orçamento aprovado | ${fmtUsd(ctx.budget)} (teto diário G3: ${fmtUsd(report.budget?.tetoDiarioUsd)}; máquina: ${fmtUsd(report.budget?.tetoDiarioMaquinaUsd)}) |`);
    lines.push(`| chave de idempotência | \`${ctx.idempotencyKey}\` |`);
  }
  lines.push('');

  lines.push('## Plano de poder (F1/E1)');
  lines.push('');
  if (power) {
    lines.push(`- n=${power.n}; ganho-alvo +${power.targetDeltaPp} pp; K=${power.techniques}; holdoutRatio ${cfg?.holdoutRatio ?? '—'}.`);
    lines.push(
      `- P(validar)=${fmtPct(power.pValidar)}` +
        (power.fonte === 'gate-lab/f1'
          ? ` (IC95 superior ${fmtPct(power.pValidarUpper95)}; passa no gate ${fmtPct(power.pGate)})`
          : ` (passa no gate ${fmtPct(power.pGate)})`) +
        `; ${power.trials} ensaios, seed ${power.seed}; meta ${fmtPct(power.metaPValidar)}.`,
    );
    if (power.nNecessario !== undefined) {
      lines.push(`- n necessário para 80%: ${power.nNecessario} (faltam ${power.faltam ?? power.nNecessario - power.n}).`);
    }
    lines.push(`- Fonte: \`${power.fonte}\` — ${power.nota}`);
  } else {
    lines.push('- (sem plano de poder)');
  }
  lines.push('');

  lines.push('## Custo (real × previsto)');
  lines.push('');
  if (cost) {
    lines.push(`- Previsto no \`--dry-run\`: ${fmtUsd(cost.previstoLow)} – ${fmtUsd(cost.previstoHigh)} (zero gasto no dry-run).`);
    lines.push(`- Real cobrado: ${fmtUsd(cost.real)}; teto aprovado: ${fmtUsd(cost.teto)}.`);
    lines.push(
      `- Posição na faixa: **\`${cost.posicao}\`**` +
        (cost.posicao === 'abaixo'
          ? ' — gastou ABAIXO do piso (a faixa prior do F6 assume teto de tokens por chamada; não é estouro).'
          : cost.posicao === 'dentro'
            ? ' — dentro da faixa prevista.'
            : cost.posicao === 'acima'
              ? ' — ACIMA do teto previsto (ver checks).'
              : '.'),
    );
  } else {
    lines.push('- (sem comparação de custo)');
  }
  if (sess) {
    const byRole = Object.entries((report.dryRun?.estimate?.byRole as Record<string, number> | undefined) ?? {})
      .filter(([, v]) => v > 0)
      .map(([k, v]) => `${k} ${fmtUsd(v)}`)
      .join(' · ');
    if (byRole) lines.push(`- Previsto por papel (por iteração): ${byRole}.`);
  }
  lines.push('');

  lines.push('## Sessão, holdout e replay');
  lines.push('');
  if (sess) {
    lines.push(`- Sessão \`${sess.id}\` — status ${sess.status}; ${sess.iterationsDone}/${sess.iterationsPlanned} iteração(ões); promoções ${sess.promotions}.`);
    lines.push(`- Holdout: ${report.holdout ? `${report.holdout.consultas} consulta(s) — ${report.holdout.ok ? 'ok' : report.holdout.issues.join('; ')}` : '—'}.`);
    lines.push(`- Runs: ${sess.runs.map((r) => `\`${r.id}\` (iter ${r.iteration ?? '—'}, replay exit ${r.exit}, idêntico=${r.identical}, US$ ${r.costUsd})`).join('; ')}.`);
    lines.push(`- Relatório completo fora do git: \`${path.basename(sess.reportFiles?.html ?? 'relatorio.html')}\` (+ Markdown, no data-dir).`);
    if (sess.report?.headline) lines.push(`- Manchete: ${sess.report.headline}`);
    if (sess.report?.warnings?.length) lines.push(`- Ressalvas: ${sess.report.warnings.join(' | ')}`);
  } else {
    lines.push('- (sem sessão — modo plano/dry-run)');
  }
  lines.push('');

  lines.push('## Medições para F3/E1');
  lines.push('');
  if (sess?.report) {
    const gp = sess.report.power as { level?: string; stages?: number; selectionScenarios?: number; minPAdjusted?: number; recommendedStages?: number } | undefined;
    if (gp) {
      lines.push(
        `- Poder do gate (trainer/relatório): nível \`${gp.level ?? '—'}\`, seleção ${gp.selectionScenarios ?? '—'} cenários, ` +
          `p mínimo ajustado ${typeof gp.minPAdjusted === 'number' ? gp.minPAdjusted.toExponential(2) : '—'}, recomendado ${gp.recommendedStages ?? '—'} cenários.`,
      );
    }
    const q = sess.report.quality as { source?: string; n?: number; nEfetivo?: number; gainPp?: number | null; pValue?: number | null; pOrigin?: string | null } | undefined;
    if (q) {
      lines.push(
        `- Qualidade: fonte \`${q.source ?? '—'}\`, n=${q.n ?? '—'} (efetivo ${q.nEfetivo ?? '—'}), ganho ${q.gainPp ?? '—'} p.p., ` +
          `p=${q.pValue ?? '—'} (${q.pOrigin ?? '—'}).`,
      );
    }
    const ro = sess.report.noChange as { cause?: string } | null | undefined;
    if (ro) lines.push(`- Causa de não-mudança: \`${ro.cause ?? '—'}\` (base para F3/E1).`);
  }
  lines.push('- Ruído medido em escala desta sessão: ver `report`/`power` do JSON; a F3/E1 anota o σd e a troca do conjunto real.');
  lines.push('');

  lines.push('## Checklist (V2 — §7)');
  lines.push('');
  for (const c of report.checks) {
    const mark = c.ok ? (c.severity === 'warn' ? '[~]' : '[x]') : '[ ]';
    lines.push(`- ${mark} \`${c.id}\` — ${c.message}`);
  }
  lines.push('');

  lines.push('## Dados do usuário');
  lines.push('');
  lines.push('- Nenhum texto de cenário, resposta, referência ou nome de pessoa foi incluído neste recap.');
  lines.push('- O conjunto e o data-dir ficam fora do repositório; `git status` não mostra caminho de dado do conjunto.');
  lines.push('- O relatório HTML/MD (que contém dado bruto) fica no data-dir, fora do git.');
  lines.push('');
  lines.push(`_Gerado por \`scripts/real-case.ts\` em ${report.generatedAt}._`);
  lines.push('');
  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// Execução por modo
// ---------------------------------------------------------------------------

async function runPlan(opts: RealCaseOptions, deps: RealCaseDeps): Promise<{ exit: number; report: RealCaseReport }> {
  const env = makeEnv('plan', opts, deps);
  const p = await prepareCase(env);
  if (p.exit === EXIT.OK) {
    p.report.ok = true;
    p.report.nextSteps = [
      'Revise o plano (custo, poder, LGPD/ZDR) e rode `dry-run` com as mesmas flags.',
      'Se o dry-run couber no orçamento aprovado, rode `run` (UMA sessão; chave de idempotência evita repetição).',
    ];
  } else {
    p.report.ok = false;
  }
  return { exit: p.exit, report: p.report };
}

async function runDryRunMode(opts: RealCaseOptions, deps: RealCaseDeps): Promise<{ exit: number; report: RealCaseReport }> {
  const env = makeEnv('dry-run', opts, deps);
  const p = await prepareCase(env);
  if (p.exit !== EXIT.OK) return { exit: p.exit, report: p.report };
  const dry = await runDryRun(p, opts, deps);
  p.report.dryRun = dry.report;
  p.dryRunEstimate = dry.estimate;
  if (dry.exit === 0) {
    const e1 = applyDryRigor(p, dry.report, p.report, p.targetDeltaPp!);
    if (!e1.ok) return { exit: e1.exit, report: p.report };
  }
  if (dry.exit === 0 && dry.report.idempotencyReused) {
    addCheck(
      p.report,
      'dry_run.idempotencia',
      true,
      'a chave de idempotência já tem sessão: a execução real REUSARIA a sessão existente — nada seria gasto',
    );
    p.report.ok = true;
    p.report.nextSteps = [
      'Para verificar a sessão existente sem gastar, rode `verify --session <id>` (ou `run` com a mesma chave).',
      'Para uma sessão NOVA, use outra --idempotency-key (ou outro G3).',
    ];
    return { exit: EXIT.OK, report: p.report };
  }
  checkDryRun(p.report, dry.report, p.budget!, false);
  const ok = dry.exit === 0 && p.report.checks.filter((c) => c.severity === 'fail').every((c) => c.ok);
  p.report.ok = ok;
  if (ok) {
    p.report.nextSteps = [
      'Se a faixa couber no orçamento do G3, rode `run` (gasta de verdade) com as MESMAS flags.',
      'O `run` recusa se o orçamento aprovado não cobrir o teto da faixa ou se o teto diário restante for menor.',
    ];
  }
  return { exit: ok ? EXIT.OK : dry.exit !== 0 ? dry.exit : EXIT.ERROR, report: p.report };
}

async function runExecuteMode(opts: RealCaseOptions, deps: RealCaseDeps): Promise<{ exit: number; report: RealCaseReport }> {
  const env = makeEnv('run', opts, deps);
  const p = await prepareCase(env);
  if (p.exit !== EXIT.OK) return { exit: p.exit, report: p.report };
  const report = p.report;
  const budget = p.budget!;
  const targetDeltaPp = p.targetDeltaPp!;
  const idKey = p.idempotencyKey!;
  const configPath = path.resolve(opts.configPath!);

  // 1. Dry-run primeiro (zero gasto); faixa prevista é o teto da verificação.
  const dry = await runDryRun(p, opts, deps);
  report.dryRun = dry.report;
  p.dryRunEstimate = dry.estimate;
  if (dry.exit !== 0) {
    checkDryRun(report, dry.report, budget, true);
    report.ok = false;
    return { exit: dry.exit, report };
  }
  {
    const e1 = applyDryRigor(p, dry.report, report, targetDeltaPp);
    if (!e1.ok) return { exit: e1.exit, report };
  }
  if (dry.report.idempotencyReused) {
    // A mesma chave já tem sessão: NÃO gasta de novo; verifica a sessão existente.
    const runner = deps.runner ?? spawnCliRunner();
    // Descobre o id da sessão pelo state ou pelo resultado do dry-run.
    const existing = readState(p.stateDir, idKey);
    if (!existing?.sessionId) {
      addError(report, 'realcase.idempotencia_sem_state', 'a chave de idempotência já existe, mas não achei o state com o sessionId; rode `verify --session <id>`', EXIT.CONFIG);
      return { exit: EXIT.CONFIG, report };
    }
    const v = await verifySession({
      p,
      opts,
      deps,
      sessionId: existing.sessionId,
      dryRun: dry.report,
      dryRunEstimate: existing.dryRun?.estimate,
      plan: existing.power ?? p.plan ?? null,
      budget,
      targetDeltaPp,
      idempotencyKey: idKey,
    });
    report.ok = v.exit === EXIT.OK;
    return { exit: v.exit, report };
  }
  const cobre = checkDryRun(report, dry.report, budget, true);
  const est = dry.estimate!;
  if (!cobre) {
    addError(
      report,
      'realcase.orcamento_insuficiente',
      `orçamento aprovado ${fmtUsd(budget)} não cobre o teto da faixa ${fmtUsd(est.high)}; aumente o orçamento no G3 ou reduza o custo`,
      EXIT.CONFIG,
    );
    return { exit: EXIT.CONFIG, report };
  }
  const restante = report.budget?.restanteHojeUsd ?? null;
  if (restante !== null && restante + 1e-9 < est.high) {
    addError(
      report,
      'realcase.teto_diario_insuficiente',
      `restam ${fmtUsd(restante)} hoje (UTC) e o teto da faixa é ${fmtUsd(est.high)}; rode em outro dia UTC ou ajuste o teto (\`limits set --daily\`)`,
      EXIT.CONFIG,
    );
    return { exit: EXIT.CONFIG, report };
  }

  // Estado do dry-run (para `verify` e para não repetir a sessão).
  const stateBase: RealCaseState = {
    format: REAL_CASE_STATE_FORMAT,
    idempotencyKey: idKey,
    configPath,
    g3Path: path.resolve(opts.g3Path!),
    datasetPath: p.datasetPath,
    budgetUsd: budget,
    targetDeltaPp,
    power: p.plan ?? null,
    dryRun: dry.report,
    writtenAt: new Date().toISOString(),
  };
  const existing = readState(p.stateDir, idKey);
  writeState(p.stateDir, { ...stateBase, ...(existing?.sessionId ? { sessionId: existing.sessionId } : {}) });

  // 2. Execução PAGA — UMA sessão, NDJSON, idempotência.
  const runner = deps.runner ?? spawnCliRunner();
  const args = [
    'train',
    ...baseCliArgs(configPath, p.dataDir, budget),
    '--output-format',
    'ndjson',
    '--idempotency-key',
    idKey,
  ];
  const res = await runner(args, { dataDir: p.dataDir });
  // Guarda o NDJSON fora do git (auditoria local; pode ser grande).
  try {
    mkdirSync(p.stateDir, { recursive: true });
    writeFileSync(path.join(p.stateDir, `${sanitizeFileKey(idKey)}.ndjson`), res.stdout, 'utf-8');
  } catch {
    /* auditoria local é opcional */
  }
  const resultEvent = res.ndjson?.filter((e) => e.type === 'result').at(-1);
  const data = (resultEvent && resultEvent.ok === true ? resultEvent : undefined) as Record<string, unknown> | undefined;
  const sessionId = typeof data?.sessionId === 'string' ? data.sessionId : undefined;
  if (res.exit !== 0 || !sessionId) {
    const e = cliErrorOf(res, `train saiu com exit ${res.exit}`);
    addError(report, e.code ?? 'realcase.train_falhou', e.message, res.exit || EXIT.ERROR, e.hint);
    return { exit: res.exit || EXIT.ERROR, report };
  }
  writeState(p.stateDir, { ...stateBase, sessionId });
  // Custo da execução paga (o record é a fonte; o evento `result` traz total).
  if (typeof data?.totalCostUsd === 'number' && report.session === undefined) {
    // (o `verifySession` lê o record; este número fica só como conferência)
  }

  // 3. Verificação completa (holdout, replay, custo, categoria, recap, git).
  const v = await verifySession({
    p,
    opts,
    deps,
    sessionId,
    dryRun: dry.report,
    dryRunEstimate: est,
    plan: p.plan ?? null,
    budget,
    targetDeltaPp,
    idempotencyKey: idKey,
  });
  report.ok = v.exit === EXIT.OK;
  if (v.exit === EXIT.OK) {
    report.nextSteps = [
      'Revise o recap em `recaps/caso-real-<data>.md` (só config e números) e o diff antes de commitar.',
      'O relatório HTML/MD completo está no data-dir (fora do git); não copie dado do conjunto para o repo.',
    ];
  }
  return { exit: v.exit, report };
}

async function runVerifyMode(opts: RealCaseOptions, deps: RealCaseDeps): Promise<{ exit: number; report: RealCaseReport }> {
  const env = makeEnv('verify', opts, deps);
  const p = await prepareCase(env);
  if (p.exit !== EXIT.OK) return { exit: p.exit, report: p.report };
  // `prepareCase` preencheu p.options com o state (config/g3/dataset/budget/alvo/poder).
  const eff = p.options;
  if (!eff.sessionId) {
    addError(p.report, 'usage.session_required', 'informe `--session <id>` (ou `--idempotency-key` de uma sessão já rodada)', EXIT.USAGE);
    return { exit: EXIT.USAGE, report: p.report };
  }
  const state =
    findStateBySession(p.stateDir, eff.sessionId) ?? (p.idempotencyKey ? readState(p.stateDir, p.idempotencyKey) : undefined);
  const v = await verifySession({
    p,
    opts: eff,
    deps,
    sessionId: eff.sessionId,
    dryRun: state?.dryRun,
    dryRunEstimate: state?.dryRun?.estimate,
    plan: state?.power ?? p.plan ?? null,
    budget: p.budget!,
    targetDeltaPp: p.targetDeltaPp!,
    idempotencyKey: p.idempotencyKey!,
  });
  p.report.ok = v.exit === EXIT.OK;
  return { exit: v.exit, report: p.report };
}

function makeEnv(mode: RealCaseMode, opts: RealCaseOptions, deps: RealCaseDeps): PrepareEnv {
  const now = deps.now?.() ?? new Date();
  const dataDir = resolveDataDir(opts.dataDir);
  const repoRoot = opts.repoRoot ? path.resolve(opts.repoRoot) : ROOT;
  const stateDir = path.join(dataDir, 'real-case');
  return { opts: { ...opts, mode }, deps, dataDir, repoRoot, stateDir, now, mode };
}

/** Execute um modo do harness (injeta data-dir e restaura no finally). */
export async function executeRealCase(
  mode: RealCaseMode,
  opts: RealCaseOptions = {},
  deps: RealCaseDeps = {},
): Promise<{ exit: number; report: RealCaseReport }> {
  const prevDataDir = getDataDir();
  const dataDir = resolveDataDir(opts.dataDir);
  setDataDir(dataDir);
  try {
    switch (mode) {
      case 'plan':
        return await runPlan(opts, deps);
      case 'dry-run':
        return await runDryRunMode(opts, deps);
      case 'run':
        return await runExecuteMode(opts, deps);
      case 'verify':
        return await runVerifyMode(opts, deps);
      default:
        throw new Error(`modo desconhecido: ${String(mode)}`);
    }
  } finally {
    setDataDir(prevDataDir);
  }
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

const HELP = `uso: npx tsx scripts/real-case.ts <plan|dry-run|run|verify> --config <arena.json> --g3 <g3.json>
                                   [--dataset <arq>] [--budget <usd>] [--target-delta <pp>]
                                   [--profile <id>] [--data-dir <dir>] [--repo <dir>]
                                   [--idempotency-key <k>] [--power-trials <n>] [--power-seed <n>]
                                   [--recap <arq>] [--report-dir <dir>] [--session <id>] [--out <arq>]

  plan     valida G3 + biblioteca (>=200 ancorados/rotulados, curadoria) + LGPD/ZDR + orçamento + plano de poder; SEM rede e SEM gasto.
  dry-run  plan + \`train --dry-run\` real (catálogo público, zero gasto): faixa prevista de custo e chamadas.
  run      exige G3 aprovado: dry-run -> UMA sessão paga (NDJSON + idempotência) -> relatório, replay, holdout, custo, categoria, recap e git.
  verify   reexecuta a verificação de uma sessão já rodada (state em <data-dir>/real-case), sem gastar.

A aprovação G3 e o checklist estão em recaps/caso-real-TEMPLATE.md.
Sem G3: exit 10 (portão). Erro de uso: 2; pré-requisito/config: 3; sessão inconclusiva: 6.`;

export interface ParsedRealCaseArgs {
  mode: RealCaseMode;
  opts: RealCaseOptions;
  help: boolean;
}

function numFlag(raw: unknown, flag: string, opts: { min?: number; max?: number; integer?: boolean } = {}): number | undefined {
  if (raw === undefined) return undefined;
  const n = Number(raw);
  if (!Number.isFinite(n)) throw new Error(`${flag} deve ser número (recebi "${String(raw)}")`);
  if (opts.integer && !Number.isInteger(n)) throw new Error(`${flag} deve ser inteiro (recebi "${String(raw)}")`);
  if (opts.min !== undefined && n < opts.min) throw new Error(`${flag} deve ser >= ${opts.min} (recebi ${n})`);
  if (opts.max !== undefined && n > opts.max) throw new Error(`${flag} deve ser <= ${opts.max} (recebi ${n})`);
  return n;
}

export function parseRealCaseArgs(argv: string[]): ParsedRealCaseArgs {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    strict: true,
    options: {
      config: { type: 'string' },
      g3: { type: 'string' },
      dataset: { type: 'string' },
      profile: { type: 'string' },
      'data-dir': { type: 'string' },
      repo: { type: 'string' },
      budget: { type: 'string' },
      'target-delta': { type: 'string' },
      'power-trials': { type: 'string' },
      'power-seed': { type: 'string' },
      'idempotency-key': { type: 'string' },
      recap: { type: 'string' },
      'report-dir': { type: 'string' },
      session: { type: 'string' },
      out: { type: 'string' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  if (values.help) return { mode: 'plan', opts: {}, help: true };
  if (positionals.length > 1) throw new Error(`argumento inesperado: "${positionals[1]}"`);
  const modeRaw = positionals[0] ?? 'plan';
  if (!['plan', 'dry-run', 'run', 'verify'].includes(modeRaw)) {
    throw new Error(`modo desconhecido "${modeRaw}" — use plan | dry-run | run | verify`);
  }
  const mode = modeRaw as RealCaseMode;
  const optString = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v.trim() : undefined);
  const opts: RealCaseOptions = {
    mode,
    ...(optString(values.config) ? { configPath: optString(values.config) } : {}),
    ...(optString(values.g3) ? { g3Path: optString(values.g3) } : {}),
    ...(optString(values.dataset) ? { datasetPath: optString(values.dataset) } : {}),
    ...(optString(values.profile) ? { profile: optString(values.profile) } : {}),
    ...(optString(values['data-dir']) ? { dataDir: optString(values['data-dir']) } : {}),
    ...(optString(values.repo) ? { repoRoot: optString(values.repo) } : {}),
    ...(numFlag(values.budget, '--budget', { min: 0.000001 }) !== undefined ? { budgetUsd: numFlag(values.budget, '--budget') } : {}),
    ...(numFlag(values['target-delta'], '--target-delta', { min: 1, max: 50 }) !== undefined
      ? { targetDeltaPp: numFlag(values['target-delta'], '--target-delta') }
      : {}),
    ...(numFlag(values['power-trials'], '--power-trials', { min: 1, integer: true }) !== undefined
      ? { powerTrials: numFlag(values['power-trials'], '--power-trials') }
      : {}),
    ...(numFlag(values['power-seed'], '--power-seed', { min: 0, integer: true }) !== undefined
      ? { powerSeed: numFlag(values['power-seed'], '--power-seed') }
      : {}),
    ...(optString(values['idempotency-key']) ? { idempotencyKey: optString(values['idempotency-key']) } : {}),
    ...(optString(values.recap) ? { recapPath: optString(values.recap) } : {}),
    ...(optString(values['report-dir']) ? { reportDir: optString(values['report-dir']) } : {}),
    ...(optString(values.session) ? { sessionId: optString(values.session) } : {}),
    ...(optString(values.out) ? { outPath: optString(values.out) } : {}),
  };
  return { mode, opts, help: false };
}

function narrate(report: RealCaseReport, stream: { write(s: string): unknown }): void {
  const w = (s: string): void => {
    stream.write(`${s}\n`);
  };
  w(`real-case (${report.mode}) — ${report.ok ? 'OK' : 'NÃO OK'} em ${report.generatedAt}`);
  if (report.g3.status === 'blocked') {
    w('G3 BLOQUEADO — decisões do dono:');
    for (const d of report.g3.decisoesPendentes) w(`  • ${d}`);
    for (const i of report.g3.issues) w(`  ! ${i}`);
  }
  if (report.library) {
    w(
      `biblioteca: ${report.library.total} itens; seleção ${report.library.selected} ` +
        `(${report.library.selectedAnchored} ancorados, ${report.library.selectedLabeled} rotulados, ` +
        `${report.library.selectedApproved} aprovados)`,
    );
  }
  if (report.lgpd) w(`LGPD: área "${report.lgpd.area}"${report.lgpd.sensivel ? ' (sensível; ZDR obrigatória)' : ''}`);
  if (report.budget) {
    w(
      `orçamento: ${fmtUsd(report.budget.usadoUsd)} de ${fmtUsd(report.budget.aprovadoUsd)} aprovados; ` +
        `restam ${report.budget.restanteHojeUsd === null ? 'sem teto' : fmtUsd(report.budget.restanteHojeUsd)} hoje (UTC)`,
    );
  }
  if (report.power) {
    w(
      `poder (F1): P(validar) +${report.power.targetDeltaPp}pp com n=${report.power.n} = ${fmtPct(report.power.pValidar)} ` +
        `(meta ${fmtPct(report.power.metaPValidar)}; ${report.power.trials} ensaios)`,
    );
  }
  if (report.dryRun?.estimate) {
    w(
      `dry-run: faixa ${fmtUsd(report.dryRun.estimate.low)} – ${fmtUsd(report.dryRun.estimate.high)}; ` +
        `chamadas previstas (teto) ${report.dryRun.calls?.total ?? '—'}; gasto zero`,
    );
  }
  if (report.session) {
    w(
      `sessão ${report.session.id}: ${report.session.status}; custo real ${fmtUsd(report.session.totalCostUsd)}; ` +
        `promoções ${report.session.promotions}; holdout ${report.holdout?.consultas ?? 0} consulta(s)`,
    );
  }
  if (report.outcome) w(`resultado: ${report.outcome.categoria} — ${report.outcome.rotulo}`);
  if (report.replay) w(`replay: ${report.replay.ok ? 'OK' : 'FALHOU'} (${report.replay.runs} run(s), US$ 0)`);
  if (report.cost) {
    w(
      `custo: real ${fmtUsd(report.cost.real)} × previsto ${fmtUsd(report.cost.previstoLow)} – ${fmtUsd(report.cost.previstoHigh)} ` +
        `(${report.cost.posicao})`,
    );
  }
  if (report.git) w(`git: ${report.git.ok ? 'sem dado do conjunto' : report.git.issues.join('; ')}`);
  if (report.recapPath) w(`recap: ${report.recapPath}`);
  for (const e of report.errors) w(`ERRO ${e.code}: ${e.message}`);
  for (const c of report.checks) if (!c.ok) w(`CHECK ${c.severity === 'warn' ? 'AVISO' : 'FALHA'} ${c.id}: ${c.message}`);
  for (const n of report.nextSteps ?? []) w(`→ ${n}`);
}

export async function main(
  argv: string[],
  deps: RealCaseDeps = {},
): Promise<number> {
  const stdout = deps.stdout ?? process.stdout;
  const stderr = deps.stderr ?? process.stderr;
  let parsed: ParsedRealCaseArgs;
  try {
    parsed = parseRealCaseArgs(argv);
  } catch (err) {
    stderr.write(`Erro: ${err instanceof Error ? err.message : String(err)}\n\n${HELP}\n`);
    return EXIT.USAGE;
  }
  if (parsed.help) {
    stdout.write(`${HELP}\n`);
    return EXIT.OK;
  }
  let result: { exit: number; report: RealCaseReport };
  try {
    result = await executeRealCase(parsed.mode, parsed.opts, deps);
  } catch (err) {
    stderr.write(`Erro interno do harness: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}\n`);
    return EXIT.ERROR;
  }
  if (parsed.opts.outPath) {
    try {
      writeFileSync(path.resolve(parsed.opts.outPath), `${JSON.stringify(result.report, null, 2)}\n`, 'utf-8');
    } catch (err) {
      stderr.write(`! não consegui gravar --out: ${err instanceof Error ? err.message : String(err)}\n`);
    }
  }
  narrate(result.report, stderr);
  stdout.write(`${JSON.stringify(result.report, null, 2)}\n`);
  return result.exit;
}

// Entrypoint (importável por testes: `main`/`executeRealCase` não rodam no import).
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (err: unknown) => {
      process.stderr.write(`${err instanceof Error ? (err.stack ?? err.message) : String(err)}\n`);
      process.exit(2);
    },
  );
}

