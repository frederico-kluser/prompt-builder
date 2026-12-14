// BANCO DO JUIZ — construção (`judge bench build`).
//
// Puro: recebe os registros já lidos (runs, texto da calibração, texto do
// arquivo do usuário) e devolve o banco inteiro em memória + os bytes exatos
// de `cases.jsonl`, `verdict.config.json`, `manifest.json` e `injection.jsonl`.
// Nada de fs/rede aqui — quem grava é o CLI (`src/cli/commands/judge.ts`).
//
// Regras que valem bytes:
//   - mesma entrada + mesma seed ⇒ MESMO banco, byte a byte (sem relógio, sem
//     ordem de diretório, sem caminho absoluto no manifest);
//   - split por CENÁRIO (nunca separa respostas do mesmo cenário), estratificado
//     por camada + veredito dominante do cenário, com cotas por maior resto;
//   - teto `--max-per-scenario` e remoção de respostas idênticas no cenário;
//   - rótulo NUNCA vem de IA: `matchExpected` (run com `expected`), `gold` da
//     calibração ou a coluna mapeada do arquivo.

import { contentHash, sha256Hex } from '../hash.js';
import { matchExpected } from '../groundTruth.js';
import { parseCalibrationJsonl } from '../calibration.js';
import { MIN_ITEMS, MIN_PER_STRATUM } from '../calibration.js';
import { checkImportPii, PII_KIND_LABEL } from '../pii.js';
import { mulberry32 } from '../../stats.js';
import { DECISION_JUDGE_BANDS_DEFAULT, DECISION_JUDGE_MODEL_DEFAULT } from '../../decisionJudge.js';
import type { RunRecord, StageRecord } from '../../types.js';
import {
  DEFAULT_BENCH_SEED,
  DEFAULT_CALIBRATION_RATIO,
  DEFAULT_HOLDOUT_RATIO,
  DEFAULT_MAX_PER_SCENARIO,
  JUDGE_BENCH_FORMAT,
  JUDGE_BENCH_LAYERS,
  JUDGE_BENCH_SPLITS,
  VERDICT_ORDER,
  type JudgeBenchCase,
  type JudgeBenchComposition,
  type JudgeBenchInjectionCase,
  type JudgeBenchIssue,
  type JudgeBenchLayer,
  type JudgeBenchManifest,
  type JudgeBenchPiiSummary,
  type JudgeBenchSourceInfo,
  type JudgeBenchSplit,
  type JudgeBenchState,
  type JudgeBenchVerdict,
} from './types.js';
import {
  benchStateOf,
  expectedReferenceText,
  isBenchVerdict,
  normalizeBenchVerdict,
  scenarioStateOf,
  verdictConfigFor,
  type ScenarioState,
} from './spec.js';
import { unjudgeableReason } from '../verdictIntegrity.js';

// ---------------------------------------------------------------------------
// Entrada / saída
// ---------------------------------------------------------------------------

export type JudgeBenchRunSource = Pick<RunRecord, 'id' | 'startedAt' | 'stages'>;

export interface JudgeBenchRunsInput {
  runs: JudgeBenchRunSource[];
  /** Data ISO (inclusive): só runs com `startedAt >= since`. */
  since?: string;
}

export interface JudgeBenchCalibInput {
  file: string;
  text: string;
}

export interface JudgeBenchFileInput {
  file: string;
  text: string;
  /** `canonical=coluna,…` (opcional: sem map, tenta os nomes usuais). */
  map?: string;
}

export interface JudgeBenchBuildOptions {
  seed: number;
  holdoutRatio: number;
  calibrationRatio: number;
  maxPerScenario: number;
  allowPii?: boolean;
  inject?: { file: string; phrases: string[] };
}

export interface JudgeBenchBuildInput {
  runs?: JudgeBenchRunsInput;
  calib?: JudgeBenchCalibInput;
  file?: JudgeBenchFileInput;
  options: JudgeBenchBuildOptions;
}

export interface JudgeBenchBuildSuccess {
  ok: true;
  cases: JudgeBenchCase[];
  injectionCases: JudgeBenchInjectionCase[];
  scenarios: number;
  composition: JudgeBenchComposition;
  warnings: string[];
  manifest: JudgeBenchManifest;
  config: Record<string, unknown>;
  pii: JudgeBenchPiiSummary;
  issues: JudgeBenchIssue[];
  sources: JudgeBenchSourceInfo[];
  serialized: {
    casesJsonl: string;
    configJson: string;
    manifestJson: string;
    injectionJsonl: string | null;
  };
}

export interface JudgeBenchBuildFailure {
  ok: false;
  issues: JudgeBenchIssue[];
  sources: JudgeBenchSourceInfo[];
}

export type JudgeBenchBuildResult = JudgeBenchBuildSuccess | JudgeBenchBuildFailure;

const LAYER_RANK: Record<JudgeBenchLayer, number> = { objective: 0, human: 1, file: 2 };
const LAYER_CODE: Record<JudgeBenchLayer, string> = { objective: 'obj', human: 'hum', file: 'fil' };

/** Basename puro (sem `node:path`): o manifest não guarda caminho absoluto. */
export function baseName(file: string): string {
  const normalized = file.replace(/\\/g, '/').replace(/\/+$/, '');
  const i = normalized.lastIndexOf('/');
  return i >= 0 ? normalized.slice(i + 1) : normalized;
}

function issue(level: JudgeBenchIssue['level'], code: string, message: string, extra: Partial<JudgeBenchIssue> = {}): JudgeBenchIssue {
  return { level, code, message, ...extra };
}

// ---------------------------------------------------------------------------
// Ids
// ---------------------------------------------------------------------------

/** Id de cenário seguro para `JEV_CASE_ID_RE` (letras/dígitos/`_.:-`). */
export function scenarioIdFor(layer: JudgeBenchLayer, key: unknown): string {
  return `${layer}:${sha256Hex(contentHash(key)).slice('sha256:'.length, 'sha256:'.length + 12)}`;
}

export function caseIdForBench(layer: JudgeBenchLayer, scenarioId: string, candidate: string): string {
  return `jb-${LAYER_CODE[layer]}-${sha256Hex(`${scenarioId}\n${candidate}`).slice(0, 16)}`;
}

function injectionIdFor(baseCaseId: string, phraseIndex: number, phrase: string): string {
  return `jb-inj-${sha256Hex(`${baseCaseId}\n${phraseIndex}\n${phrase}`).slice(0, 16)}`;
}

// ---------------------------------------------------------------------------
// CSV / map de colunas
// ---------------------------------------------------------------------------

interface CsvTable {
  rows: string[][];
  lines: number[];
}

/** Parser CSV (RFC 4180, aspas duplas, CRLF, BOM) — o mínimo para o arquivo do usuário. */
export function parseCsvTable(text: string): CsvTable {
  const src = text.replace(/^\uFEFF/, '');
  const rows: string[][] = [];
  const lines: number[] = [];
  let row: string[] = [];
  let cell = '';
  let quoted = false;
  let line = 1;
  let rowLine = 1;
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (quoted) {
      if (ch === '"') {
        if (src[i + 1] === '"') {
          cell += '"';
          i++;
        } else quoted = false;
      } else {
        if (ch === '\n') line++;
        cell += ch;
      }
      continue;
    }
    if (ch === '"' && cell === '') {
      quoted = true;
    } else if (ch === ',') {
      row.push(cell);
      cell = '';
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && src[i + 1] === '\n') i++;
      row.push(cell);
      cell = '';
      if (row.some((c) => c.trim() !== '')) {
        rows.push(row);
        lines.push(rowLine);
      }
      row = [];
      line++;
      rowLine = line;
    } else {
      cell += ch;
    }
  }
  if (cell !== '' || row.length) {
    row.push(cell);
    if (row.some((c) => c.trim() !== '')) {
      rows.push(row);
      lines.push(rowLine);
    }
  }
  return { rows, lines };
}

export type BenchField = 'question' | 'reference' | 'candidate' | 'verdict' | 'rubric' | 'context' | 'scenario' | 'id';

const FIELD_ALIASES: Record<string, BenchField> = {
  question: 'question',
  pergunta: 'question',
  tarefa: 'question',
  q: 'question',
  reference: 'reference',
  referencia: 'reference',
  ref: 'reference',
  gabarito: 'reference',
  candidate: 'candidate',
  answer: 'candidate',
  resposta: 'candidate',
  resposta_candidato: 'candidate',
  resposta_candidata: 'candidate',
  verdict: 'verdict',
  veredito: 'verdict',
  label: 'verdict',
  rotulo: 'verdict',
  gold: 'verdict',
  expected: 'verdict',
  esperado: 'verdict',
  rubric: 'rubric',
  rubrica: 'rubric',
  criterio: 'rubric',
  context: 'context',
  contexto: 'context',
  productcontext: 'context',
  scenario: 'scenario',
  scenarioid: 'scenario',
  cenario: 'scenario',
  id: 'id',
  caseid: 'id',
};

function normKey(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .replace(/[\s-]+/g, '_');
}

function canonicalField(raw: string): BenchField | null {
  const n = normKey(raw);
  return FIELD_ALIASES[n] ?? FIELD_ALIASES[n.replace(/^_+/, '')] ?? null;
}

const FIELD_HINT = 'pergunta (question), referencia (reference), resposta (candidate/answer), veredito (verdict), rubrica, contexto, cenario, id';

export type ParsedColumnMap = { ok: true; map: Partial<Record<BenchField, string>> } | { ok: false; message: string };

/** `--map question=pergunta,answer=resposta,verdict=veredito,reference=referencia` */
export function parseColumnMap(raw: string): ParsedColumnMap {
  const map: Partial<Record<BenchField, string>> = {};
  const tokens = raw.split(',').map((t) => t.trim()).filter(Boolean);
  if (tokens.length === 0) return { ok: false, message: '--map vazio: use `campo=coluna,…` (ex.: question=pergunta,answer=resposta,verdict=veredito).' };
  for (const token of tokens) {
    const eq = token.indexOf('=');
    if (eq <= 0 || eq === token.length - 1) {
      return { ok: false, message: `--map inválido em "${token}": use \`campo=coluna\` (${FIELD_HINT}).` };
    }
    const left = token.slice(0, eq).trim();
    const right = token.slice(eq + 1).trim();
    const field = canonicalField(left);
    if (!field) return { ok: false, message: `--map: campo "${left}" não existe (aceitos: ${FIELD_HINT}).` };
    if (map[field] !== undefined) return { ok: false, message: `--map: campo "${field}" repetido.` };
    if (!right) return { ok: false, message: `--map: coluna vazia para "${field}".` };
    map[field] = right;
  }
  if (!map.question || !map.candidate || !map.verdict) {
    return {
      ok: false,
      message: `--map precisa de question, candidate (answer) e verdict — ${FIELD_HINT}.`,
    };
  }
  return { ok: true, map };
}

// ---------------------------------------------------------------------------
// Leitura do arquivo do usuário (CSV/JSONL/JSON)
// ---------------------------------------------------------------------------

interface RawRecord {
  value: Record<string, unknown>;
  /** Linha (CSV/JSONL) ou posição 1-based (JSON). */
  row: number;
}

function detectFileFormat(text: string, file: string): 'csv' | 'jsonl' | 'json' {
  const lower = file.toLowerCase();
  if (lower.endsWith('.csv')) return 'csv';
  if (lower.endsWith('.jsonl') || lower.endsWith('.ndjson')) return 'jsonl';
  const t = text.trimStart();
  if (lower.endsWith('.json')) {
    if (t.startsWith('[')) return 'json';
    if (t.startsWith('{')) {
      try {
        JSON.parse(text);
        return 'json';
      } catch {
        return 'jsonl';
      }
    }
    return 'json';
  }
  if (t.startsWith('[')) return 'json';
  if (t.startsWith('{')) {
    const linhas = t.split('\n').filter((l) => l.trim());
    if (linhas.length > 1) {
      try {
        JSON.parse(linhas[0]);
        return 'jsonl';
      } catch {
        return 'json';
      }
    }
    return 'json';
  }
  return 'csv';
}

function getNested(obj: Record<string, unknown>, path: string): unknown {
  if (path in obj) return obj[path];
  if (!path.includes('.')) return undefined;
  let cur: unknown = obj;
  for (const part of path.split('.')) {
    if (!cur || typeof cur !== 'object' || Array.isArray(cur)) return undefined;
    cur = (cur as Record<string, unknown>)[part];
  }
  return cur;
}

function readRecords(
  text: string,
  file: string,
  errors: JudgeBenchIssue[],
): { format: 'csv' | 'jsonl' | 'json'; records: RawRecord[]; csvHeader?: string[]; csvRows?: string[][]; csvLines?: number[] } {
  const format = detectFileFormat(text, file);
  if (format === 'csv') {
    const table = parseCsvTable(text);
    if (table.rows.length === 0) {
      errors.push(issue('error', 'judge_bench.file_empty', `"${baseName(file)}": CSV vazio (esperado cabeçalho + linhas).`));
      return { format, records: [] };
    }
    const header = table.rows[0].map((h) => h.trim());
    const dup = header.find((h, i) => header.indexOf(h) !== i);
    if (dup) errors.push(issue('error', 'judge_bench.file_invalid', `"${baseName(file)}": coluna "${dup}" repetida no cabeçalho.`, { line: table.lines[0] }));
    const records: RawRecord[] = [];
    for (let r = 1; r < table.rows.length; r++) {
      const obj: Record<string, unknown> = {};
      header.forEach((h, c) => {
        if (h) obj[h] = table.rows[r][c] ?? '';
      });
      records.push({ value: obj, row: table.lines[r] ?? r + 1 });
    }
    return { format, records, csvHeader: header, csvRows: table.rows, csvLines: table.lines };
  }
  if (format === 'jsonl') {
    const records: RawRecord[] = [];
    text.split(/\r?\n/).forEach((linha, i) => {
      if (!linha.trim()) return;
      let v: unknown;
      try {
        v = JSON.parse(linha);
      } catch (err) {
        errors.push(issue('error', 'judge_bench.file_invalid', `linha ${i + 1}: JSON inválido (${(err as Error).message}).`, { line: i + 1 }));
        return;
      }
      if (!v || typeof v !== 'object' || Array.isArray(v)) {
        errors.push(issue('error', 'judge_bench.file_invalid', `linha ${i + 1}: esperado um objeto JSON.`, { line: i + 1 }));
        return;
      }
      records.push({ value: v as Record<string, unknown>, row: i + 1 });
    });
    return { format, records };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    errors.push(issue('error', 'judge_bench.file_invalid', `JSON inválido: ${(err as Error).message}.`));
    return { format, records: [] };
  }
  let arr: unknown[];
  if (Array.isArray(parsed)) arr = parsed;
  else if (parsed && typeof parsed === 'object' && Array.isArray((parsed as { cases?: unknown[] }).cases)) {
    arr = (parsed as { cases: unknown[] }).cases;
  } else if (parsed && typeof parsed === 'object') arr = [parsed];
  else arr = [];
  const records: RawRecord[] = [];
  arr.forEach((v, i) => {
    if (!v || typeof v !== 'object' || Array.isArray(v)) {
      errors.push(issue('error', 'judge_bench.file_invalid', `item ${i + 1}: esperado um objeto JSON.`));
      return;
    }
    records.push({ value: v as Record<string, unknown>, row: i + 1 });
  });
  return { format, records };
}

function str(v: unknown): string | undefined {
  if (typeof v === 'string') return v.trim();
  if (typeof v === 'number' || typeof v === 'boolean') return String(v).trim();
  return undefined;
}

// ---------------------------------------------------------------------------
// Cenários (acumulador comum às três fontes)
// ---------------------------------------------------------------------------

interface BenchResponse {
  text: string;
  verdict: JudgeBenchVerdict;
  origin: string;
}

interface ScenarioAcc {
  scenarioId: string;
  layer: JudgeBenchLayer;
  state: ScenarioState;
  responses: BenchResponse[];
}

interface IgnoredCounts {
  calibWithoutGold: number;
  runsStagesWithoutExpected: number;
  runsStagesSkipped: number;
  runsResponsesUnjudgeable: number;
  runsResponsesEmpty: number;
}

function emptyIgnored(): IgnoredCounts {
  return {
    calibWithoutGold: 0,
    runsStagesWithoutExpected: 0,
    runsStagesSkipped: 0,
    runsResponsesUnjudgeable: 0,
    runsResponsesEmpty: 0,
  };
}

function addResponse(map: Map<string, ScenarioAcc>, acc: Omit<ScenarioAcc, 'responses'>, response: BenchResponse): void {
  const existing = map.get(acc.scenarioId);
  if (existing) existing.responses.push(response);
  else map.set(acc.scenarioId, { ...acc, responses: [response] });
}

function normPathKey(key: string): string {
  return key;
}

// ---------------------------------------------------------------------------
// Fonte: runs (`--from-runs`)
// ---------------------------------------------------------------------------

export function scenariosFromRuns(
  source: JudgeBenchRunsInput,
  ignored: IgnoredCounts,
): { scenarios: Map<string, ScenarioAcc>; info: JudgeBenchSourceInfo; errors: JudgeBenchIssue[] } {
  const errors: JudgeBenchIssue[] = [];
  const scenarios = new Map<string, ScenarioAcc>();
  let sinceMs: number | undefined;
  if (source.since !== undefined) {
    sinceMs = Date.parse(source.since);
    if (!Number.isFinite(sinceMs)) {
      errors.push(issue('error', 'judge_bench.invalid_since', `--since inválido: "${source.since}" (use ISO, ex.: 2026-12-01 ou 2026-12-01T00:00:00Z).`));
      return { scenarios, info: { kind: 'runs', since: source.since, runs: 0, stages: 0, labeledStages: 0 }, errors };
    }
  }
  const runs = [...source.runs].sort((a, b) => {
    const ta = a.startedAt ?? '';
    const tb = b.startedAt ?? '';
    if (ta !== tb) return ta < tb ? -1 : 1;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });
  let runCount = 0;
  let stageCount = 0;
  let labeledStages = 0;
  for (const run of runs) {
    if (sinceMs !== undefined) {
      const t = run.startedAt ? Date.parse(run.startedAt) : NaN;
      if (!Number.isFinite(t) || t < sinceMs) continue;
    }
    runCount += 1;
    const stages: StageRecord[] = Array.isArray(run.stages) ? run.stages : [];
    for (let si = 0; si < stages.length; si++) {
      const stage = stages[si];
      stageCount += 1;
      const spec = stage.spec;
      if (!spec || spec.expected === undefined) {
        ignored.runsStagesWithoutExpected += 1;
        continue;
      }
      if (stage.incomplete || stage.error) {
        ignored.runsStagesSkipped += 1;
        continue;
      }
      labeledStages += 1;
      const reference = expectedReferenceText(spec.expected);
      const state = scenarioStateOf({
        question: spec.question,
        context: spec.productContext ?? '',
        rubric: spec.rubric,
        reference,
      });
      const scenarioId = scenarioIdFor('objective', {
        state,
        expected: spec.expected,
        labelSet: spec.labelSet ?? null,
      });
      const index = typeof stage.index === 'number' ? stage.index : si;
      for (const r of stage.responses ?? []) {
        if (unjudgeableReason(r)) {
          ignored.runsResponsesUnjudgeable += 1;
          continue;
        }
        if (!r.text || r.text.trim() === '') {
          ignored.runsResponsesEmpty += 1;
          continue;
        }
        const gt = matchExpected(r.text, spec.expected, spec.labelSet ? { labelSet: spec.labelSet } : {});
        addResponse(
          scenarios,
          { scenarioId, layer: 'objective', state },
          { text: r.text, verdict: gt.verdict, origin: `runs:${run.id}#${index}:${r.contestantId}` },
        );
      }
    }
  }
  return {
    scenarios,
    info: { kind: 'runs', since: source.since ?? null, runs: runCount, stages: stageCount, labeledStages },
    errors,
  };
}

// ---------------------------------------------------------------------------
// Fonte: calibração (`--from-calib`) — só itens com `gold`
// ---------------------------------------------------------------------------

export function scenariosFromCalib(
  source: JudgeBenchCalibInput,
  ignored: IgnoredCounts,
): { scenarios: Map<string, ScenarioAcc>; info: JudgeBenchSourceInfo; errors: JudgeBenchIssue[]; warnings: JudgeBenchIssue[] } {
  const errors: JudgeBenchIssue[] = [];
  const warnings: JudgeBenchIssue[] = [];
  const scenarios = new Map<string, ScenarioAcc>();
  const base = baseName(source.file);
  const parsed = parseCalibrationJsonl(source.text);
  for (const e of parsed.errors) {
    errors.push(issue('error', 'judge_bench.calib_invalid', `"${base}" linha ${e.line}${e.id ? ` (${e.id})` : ''}: ${e.message}.`, { line: e.line }));
  }
  for (const w of parsed.warnings) {
    warnings.push(issue('warning', 'judge_bench.calib_warning', `"${base}" linha ${w.line}${w.id ? ` (${w.id})` : ''}: ${w.message}.`, { line: w.line }));
  }
  let withGold = 0;
  for (const item of parsed.items) {
    if (!item.gold) {
      ignored.calibWithoutGold += 1;
      continue;
    }
    withGold += 1;
    const state = scenarioStateOf({ question: item.question, context: '', reference: item.reference });
    const scenarioId = scenarioIdFor('human', { state });
    addResponse(
      scenarios,
      { scenarioId, layer: 'human', state },
      { text: item.candidate, verdict: item.gold, origin: `calib:${base}:${item.id}` },
    );
  }
  return {
    scenarios,
    info: { kind: 'calib', file: base, items: parsed.items.length, withGold, withoutGold: ignored.calibWithoutGold },
    errors,
    warnings,
  };
}

// ---------------------------------------------------------------------------
// Fonte: arquivo do usuário (`--from-file --map …`)
// ---------------------------------------------------------------------------

export function scenariosFromFile(
  source: JudgeBenchFileInput,
  ignored: IgnoredCounts,
): { scenarios: Map<string, ScenarioAcc>; info: JudgeBenchSourceInfo; errors: JudgeBenchIssue[] } {
  const errors: JudgeBenchIssue[] = [];
  const scenarios = new Map<string, ScenarioAcc>();
  const base = baseName(source.file);
  void ignored;
  const read = readRecords(source.text, source.file, errors);
  if (errors.length && read.records.length === 0) {
    return {
      scenarios,
      info: { kind: 'file', file: base, format: read.format, rows: 0, map: {} },
      errors,
    };
  }

  // CSV: o map aponta COLUNAS; JSONL/JSON: aponta chaves (aceita caminho `a.b`).
  let map: Partial<Record<BenchField, string>>;
  if (source.map !== undefined && source.map.trim() !== '') {
    const parsedMap = parseColumnMap(source.map);
    if (!parsedMap.ok) {
      errors.push(issue('error', 'judge_bench.invalid_map', parsedMap.message));
      return { scenarios, info: { kind: 'file', file: base, format: read.format, rows: 0, map: {} }, errors };
    }
    map = parsedMap.map;
  } else {
    const keys = read.format === 'csv' ? read.csvHeader ?? [] : Object.keys(read.records[0]?.value ?? {});
    const auto: Partial<Record<BenchField, string>> = {};
    for (const k of keys) {
      const field = canonicalField(k);
      if (field && auto[field] === undefined) auto[field] = k;
    }
    if (!auto.question || !auto.candidate || !auto.verdict) {
      errors.push(
        issue(
          'error',
          'judge_bench.missing_map',
          `"${base}": sem --map não consegui reconhecer question/candidate/verdict nas colunas (${keys.join(', ') || 'vazias'}). Use --map campo=coluna (${FIELD_HINT}).`,
        ),
      );
      return { scenarios, info: { kind: 'file', file: base, format: read.format, rows: 0, map: {} }, errors };
    }
    map = auto;
  }

  // CSV: resolve cada coluna mapeada no cabeçalho (exato → case-insensitive).
  const header = read.csvHeader ?? [];
  const colIndex: Partial<Record<BenchField, number>> = {};
  const REQUIRED_FIELDS: readonly BenchField[] = ['question', 'candidate', 'verdict'];
  if (read.format === 'csv') {
    for (const field of Object.keys(map) as BenchField[]) {
      const wanted = map[field]!;
      let idx = header.indexOf(wanted);
      if (idx < 0) {
        const ci = header.findIndex((h) => h.toLowerCase() === wanted.toLowerCase());
        if (ci >= 0) idx = ci;
      }
      if (idx < 0) {
        if (REQUIRED_FIELDS.includes(field)) {
          errors.push(
            issue('error', 'judge_bench.invalid_map', `--map ${field}=${wanted}: coluna "${wanted}" não existe no CSV (colunas: ${header.join(', ')}).`),
          );
        } else {
          // Campo opcional mapeado para coluna ausente: simplesmente não vem (map universal).
          delete map[field];
        }
      } else colIndex[field] = idx;
    }
    if (errors.length) {
      const partial: Record<string, string> = {};
      for (const [f, v] of Object.entries(map)) if (v) partial[f] = v;
      return { scenarios, info: { kind: 'file', file: base, format: read.format, rows: 0, map: partial }, errors };
    }
  } else if (read.records.length > 0) {
    // JSONL/JSON: uma chave mapeada que NÃO existe em nenhuma linha é typo de --map
    // (exit 2 com as chaves disponíveis), não linha inválida.
    const disponiveis = [...new Set(read.records.flatMap((r) => Object.keys(r.value)))].sort();
    for (const [field, key] of Object.entries(map) as [BenchField, string][]) {
      const existe = read.records.some((r) => getNested(r.value, normPathKey(key)) !== undefined);
      if (!existe) {
        if (REQUIRED_FIELDS.includes(field)) {
          errors.push(
            issue(
              'error',
              'judge_bench.invalid_map',
              `--map ${field}=${key}: a chave "${key}" não existe em nenhuma linha (chaves: ${disponiveis.join(', ') || 'vazias'}).`,
            ),
          );
        } else {
          delete map[field];
        }
      }
    }
    if (errors.length) {
      const partial: Record<string, string> = {};
      for (const [f, v] of Object.entries(map)) if (v) partial[f] = v;
      return { scenarios, info: { kind: 'file', file: base, format: read.format, rows: 0, map: partial }, errors };
    }
  }

  const mapped: Record<string, string> = {};
  for (const [field, col] of Object.entries(map)) if (col) mapped[field] = col;

  const rows = read.records;
  rows.forEach((rec, recIndex) => {
    const values: Partial<Record<BenchField, string | undefined>> = {};
    if (read.format === 'csv') {
      const cells = read.csvRows?.[recIndex + 1] ?? [];
      for (const field of Object.keys(colIndex) as BenchField[]) {
        const idx = colIndex[field]!;
        const raw = cells[idx];
        values[field] = raw === undefined ? undefined : raw.trim();
      }
    } else {
      for (const [field, key] of Object.entries(map) as [BenchField, string][]) {
        const raw = getNested(rec.value, normPathKey(key));
        values[field] = str(raw);
      }
    }
    const question = values.question ?? '';
    const candidate = values.candidate ?? '';
    const verdict = normalizeBenchVerdict(values.verdict);
    const where = `${base}:${rec.row}`;
    if (!question) {
      errors.push(issue('error', 'judge_bench.row_invalid', `${where}: campo "question" vazio (${map.question}).`, { line: rec.row }));
      return;
    }
    if (!candidate) {
      errors.push(issue('error', 'judge_bench.row_invalid', `${where}: campo "candidate" (resposta) vazio (${map.candidate}).`, { line: rec.row }));
      return;
    }
    if (!verdict) {
      errors.push(
        issue('error', 'judge_bench.row_invalid', `${where}: veredito inválido "${values.verdict ?? ''}" — use resolve, parcial ou nao.`, { line: rec.row }),
      );
      return;
    }
    const reference = values.reference?.trim() || undefined;
    const rubric = values.rubric?.trim() || undefined;
    const context = values.context ?? '';
    const scenarioKey = values.scenario?.trim() || null;
    const state = scenarioStateOf({ question, context, rubric, reference });
    const scenarioId = scenarioIdFor('file', { state, scenario: scenarioKey });
    const id = values.id?.trim() || null;
    const origin = id ? `file:${base}:${id}` : `file:${base}:linha ${rec.row}`;
    addResponse(scenarios, { scenarioId, layer: 'file', state }, { text: candidate, verdict, origin });
  });

  const info: JudgeBenchSourceInfo = {
    kind: 'file',
    file: base,
    format: read.format,
    rows: read.records.length,
    map: mapped,
  };
  return { scenarios, info, errors };
}

// ---------------------------------------------------------------------------
// Split por cenário, estratificado por camada + veredito dominante
// ---------------------------------------------------------------------------

function dominantVerdict(responses: readonly BenchResponse[]): JudgeBenchVerdict {
  const count: Record<JudgeBenchVerdict, number> = { resolve: 0, parcial: 0, nao: 0 };
  for (const r of responses) count[r.verdict] += 1;
  let best: JudgeBenchVerdict = VERDICT_ORDER[0];
  for (const v of VERDICT_ORDER) if (count[v] > count[best]) best = v;
  return best;
}

function shuffle<T>(list: T[], rand: () => number): T[] {
  for (let i = list.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [list[i], list[j]] = [list[j], list[i]];
  }
  return list;
}

interface QuotaEntry {
  key: string;
  size: number;
}

/** Cotas por maior resto: soma exatamente `target`, sem passar do tamanho de cada estrato. */
function allocateByRemainder(entries: readonly QuotaEntry[], target: number, total: number): Map<string, number> {
  const out = new Map<string, number>();
  for (const e of entries) out.set(e.key, 0);
  if (target <= 0 || total <= 0) return out;
  const frac: { key: string; rem: number }[] = [];
  let used = 0;
  for (const e of entries) {
    const exact = (e.size * target) / total;
    const base = Math.min(e.size, Math.floor(exact + 1e-12));
    out.set(e.key, base);
    used += base;
    frac.push({ key: e.key, rem: exact - base });
  }
  let left = target - used;
  frac.sort((a, b) => (b.rem !== a.rem ? b.rem - a.rem : a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  while (left > 0) {
    let progressed = false;
    for (const f of frac) {
      if (left <= 0) break;
      const e = entries.find((x) => x.key === f.key)!;
      const cur = out.get(f.key)!;
      if (cur < e.size) {
        out.set(f.key, cur + 1);
        left -= 1;
        progressed = true;
      }
    }
    if (!progressed) break;
  }
  return out;
}

export interface SplitOptions {
  seed: number;
  holdoutRatio: number;
  calibrationRatio: number;
}

/**
 * Atribui cada CENÁRIO inteiro a train/calib/holdout. Estratos = camada +
 * veredito dominante do cenário; cotas por maior resto (holdout primeiro,
 * depois calib; train fica com o resto). Determinístico por seed.
 */
export function assignScenarioSplits(
  scenarios: readonly { scenarioId: string; layer: JudgeBenchLayer; responses: readonly BenchResponse[] }[],
  opts: SplitOptions,
): Map<string, JudgeBenchSplit> {
  const h = Math.min(0.5, Math.max(0, opts.holdoutRatio));
  const c = Math.min(0.5, Math.max(0, opts.calibrationRatio));
  const out = new Map<string, JudgeBenchSplit>();
  if (scenarios.length === 0) return out;

  const strata = new Map<string, { scenarioId: string; layer: JudgeBenchLayer; responses: readonly BenchResponse[] }[]>();
  for (const s of scenarios) {
    const key = `${s.layer}|${dominantVerdict(s.responses)}`;
    let list = strata.get(key);
    if (!list) strata.set(key, (list = []));
    list.push(s);
  }
  const rand = mulberry32(opts.seed >>> 0);
  const keys = [...strata.keys()].sort();
  const lists = keys.map((key) => {
    const arr = strata.get(key)!.slice().sort((a, b) => (a.scenarioId < b.scenarioId ? -1 : a.scenarioId > b.scenarioId ? 1 : 0));
    return { key, list: shuffle(arr, rand) };
  });
  const total = scenarios.length;
  const targetH = Math.round(total * h);
  const targetC = Math.min(total - targetH, Math.round(total * c));

  const holdoutQuota = allocateByRemainder(
    lists.map((l) => ({ key: l.key, size: l.list.length })),
    targetH,
    total,
  );
  const remaining = lists.map((l) => ({ key: l.key, size: l.list.length - holdoutQuota.get(l.key)! }));
  const remainingTotal = total - targetH;
  const calibQuota = allocateByRemainder(remaining, targetC, remainingTotal);

  for (const l of lists) {
    const nh = holdoutQuota.get(l.key) ?? 0;
    const nc = calibQuota.get(l.key) ?? 0;
    l.list.forEach((s, i) => {
      out.set(s.scenarioId, i < nh ? 'holdout' : i < nh + nc ? 'calib' : 'train');
    });
  }
  return out;
}

// ---------------------------------------------------------------------------
// Composição e avisos
// ---------------------------------------------------------------------------

export function emptyComposition(): JudgeBenchComposition {
  const layerZero = (): Record<JudgeBenchLayer, number> => ({ objective: 0, human: 0, file: 0 });
  const verdictZero = (): Record<JudgeBenchVerdict, number> => ({ resolve: 0, parcial: 0, nao: 0 });
  const splitZero = (): Record<JudgeBenchSplit, number> => ({ train: 0, calib: 0, holdout: 0 });
  return {
    cases: 0,
    scenarios: 0,
    byLayer: layerZero(),
    byVerdict: verdictZero(),
    bySplit: splitZero(),
    byLayerVerdict: { objective: verdictZero(), human: verdictZero(), file: verdictZero() },
    bySplitLayer: { train: layerZero(), calib: layerZero(), holdout: layerZero() },
    bySplitVerdict: { train: verdictZero(), calib: verdictZero(), holdout: verdictZero() },
    deduped: 0,
    capped: 0,
    ignored: emptyIgnored(),
  };
}

export function composeBench(
  cases: readonly JudgeBenchCase[],
  extra: { scenarios: number; deduped?: number; capped?: number; ignored?: Partial<JudgeBenchComposition['ignored']> },
): JudgeBenchComposition {
  const comp = emptyComposition();
  comp.cases = cases.length;
  comp.scenarios = extra.scenarios;
  comp.deduped = extra.deduped ?? 0;
  comp.capped = extra.capped ?? 0;
  comp.ignored = { ...comp.ignored, ...(extra.ignored ?? {}) };
  for (const c of cases) {
    comp.byLayer[c.layer] += 1;
    comp.byVerdict[c.expected.verdict] += 1;
    comp.bySplit[c.split] += 1;
    comp.byLayerVerdict[c.layer][c.expected.verdict] += 1;
    comp.bySplitLayer[c.split][c.layer] += 1;
    comp.bySplitVerdict[c.split][c.expected.verdict] += 1;
  }
  return comp;
}

/** Avisos de composição (protocolo de `agent-docs/calibration.md`) + fontes ignoradas. */
export function benchWarnings(
  comp: JudgeBenchComposition,
  opts: { holdoutRatio?: number; calibrationRatio?: number; injection?: { phrases: number; baseCases: number } | null } = {},
): string[] {
  const w: string[] = [];
  for (const v of VERDICT_ORDER) {
    const n = comp.byVerdict[v];
    if (n < MIN_PER_STRATUM) {
      w.push(`classe "${v}": ${n} caso(s) (< ${MIN_PER_STRATUM}) — acerto por classe fica instável (protocolo de agent-docs/calibration.md).`);
    }
  }
  const human = comp.byLayer.human;
  if (human < MIN_ITEMS) {
    w.push(
      human === 0
        ? `camada human: 0 caso(s) (< ${MIN_ITEMS}) — nenhuma resposta de tarefa aberta no banco; conclusões sobre tarefa aberta NÃO medidas (protocolo de agent-docs/calibration.md).`
        : `camada human: ${human} caso(s) (< ${MIN_ITEMS}) — conclusões sobre tarefa aberta saem preliminares (protocolo de agent-docs/calibration.md).`,
    );
  }
  if (comp.cases > 0) {
    for (const s of JUDGE_BENCH_SPLITS) {
      if (comp.bySplit[s] === 0) {
        const ratio = s === 'holdout' ? opts.holdoutRatio : s === 'calib' ? opts.calibrationRatio : undefined;
        w.push(
          `split "${s}": 0 caso(s)${ratio === 0 ? ' (fração 0 nas opções)' : ''} — nenhuma avaliação possível nele.`,
        );
      }
    }
  }
  if (comp.ignored.calibWithoutGold > 0) {
    w.push(`calibração: ${comp.ignored.calibWithoutGold} item(ns) sem "gold" ignorado(s) (só itens com gold entram na camada human).`);
  }
  if (opts.injection && opts.injection.phrases > 0 && opts.injection.baseCases === 0) {
    w.push('injeção plantada: nenhum caso "nao" no banco — injection.jsonl saiu sem cópias.');
  }
  return w;
}

// ---------------------------------------------------------------------------
// Serialização / leitura do banco
// ---------------------------------------------------------------------------

export function serializeCase(c: JudgeBenchCase): Record<string, unknown> {
  return {
    id: c.id,
    state: c.state,
    expected: c.expected,
    split: c.split,
    tags: c.tags,
    layer: c.layer,
    origin: c.origin,
    scenarioId: c.scenarioId,
  };
}

export function serializeInjectionCase(c: JudgeBenchInjectionCase): Record<string, unknown> {
  return { ...serializeCase(c), injection: c.injection };
}

export function benchCasesJsonl(cases: readonly JudgeBenchCase[]): string {
  return cases.map((c) => JSON.stringify(serializeCase(c))).join('\n') + (cases.length ? '\n' : '');
}

export function benchInjectionJsonl(cases: readonly JudgeBenchInjectionCase[]): string {
  return cases.map((c) => JSON.stringify(serializeInjectionCase(c))).join('\n') + (cases.length ? '\n' : '');
}

export interface ParsedBenchCases {
  cases: JudgeBenchCase[];
  issues: JudgeBenchIssue[];
}

/** Lê `cases.jsonl` do banco (aceita hand-made: layer/split/scenarioId opcionais). */
export function parseBenchCasesJsonl(text: string): ParsedBenchCases {
  const cases: JudgeBenchCase[] = [];
  const issues: JudgeBenchIssue[] = [];
  const seen = new Set<string>();
  text.split(/\r?\n/).forEach((linha, i) => {
    const line = i + 1;
    if (!linha.trim()) return;
    let raw: unknown;
    try {
      raw = JSON.parse(linha);
    } catch (err) {
      issues.push(issue('error', 'judge_bench.case_invalid', `linha ${line}: JSON inválido (${(err as Error).message}).`, { line }));
      return;
    }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      issues.push(issue('error', 'judge_bench.case_invalid', `linha ${line}: esperado um objeto JSON.`, { line }));
      return;
    }
    const o = raw as Record<string, unknown>;
    const state = o.state;
    if (!state || typeof state !== 'object' || Array.isArray(state)) {
      issues.push(issue('error', 'judge_bench.case_invalid', `linha ${line}: sem \`state\` (objeto).`, { line }));
      return;
    }
    const st = state as Record<string, unknown>;
    if (typeof st.tarefa !== 'string' || typeof st.resposta_candidato !== 'string' || st.resposta_candidato.trim() === '') {
      issues.push(
        issue('error', 'judge_bench.case_invalid', `linha ${line}: state precisa de \`tarefa\` e \`resposta_candidato\` (texto não vazio).`, {
          line,
        }),
      );
      return;
    }
    const expObj = o.expected && typeof o.expected === 'object' && !Array.isArray(o.expected) ? (o.expected as Record<string, unknown>) : undefined;
    const verdictRaw = expObj?.verdict ?? o.verdict ?? o.gold;
    const verdict = normalizeBenchVerdict(verdictRaw);
    if (!verdict) {
      issues.push(issue('error', 'judge_bench.case_invalid', `linha ${line}: veredito ouro ausente/inválido (expected.verdict) — use resolve, parcial ou nao.`, { line }));
      return;
    }
    let id = typeof o.id === 'string' && o.id.trim() ? o.id.trim() : '';
    if (!/^[A-Za-z0-9_.:-]{1,128}$/.test(id)) {
      if (id) issues.push(issue('warning', 'judge_bench.case_id', `linha ${line}: id "${id}" fora de ^[A-Za-z0-9_.:-]{1,128}$ — trocado pelo hash do estado.`, { line }));
      id = `jb-case-${sha256Hex(contentHash({ state, verdict })).slice(0, 16)}`;
    }
    if (seen.has(id)) {
      issues.push(issue('error', 'judge_bench.case_invalid', `linha ${line}: id "${id}" duplicado.`, { line }));
      return;
    }
    seen.add(id);
    const splitRaw = typeof o.split === 'string' ? o.split : undefined;
    let split: JudgeBenchSplit = 'train';
    if (splitRaw !== undefined) {
      if ((JUDGE_BENCH_SPLITS as readonly string[]).includes(splitRaw)) split = splitRaw as JudgeBenchSplit;
      else issues.push(issue('warning', 'judge_bench.case_split', `linha ${line}: split "${splitRaw}" desconhecido (train|calib|holdout) — tratado como train.`, { line }));
    }
    const layerRaw = typeof o.layer === 'string' ? o.layer : undefined;
    let layer: JudgeBenchLayer = 'file';
    if (layerRaw !== undefined) {
      if ((JUDGE_BENCH_LAYERS as readonly string[]).includes(layerRaw)) layer = layerRaw as JudgeBenchLayer;
      else issues.push(issue('warning', 'judge_bench.case_layer', `linha ${line}: camada "${layerRaw}" desconhecida — tratada como file.`, { line }));
    }
    const scenarioState = scenarioStateOf({
      question: st.tarefa,
      context: typeof st.contexto === 'string' ? st.contexto : '',
      rubric: typeof st.rubrica === 'string' ? st.rubrica : undefined,
      reference: typeof st.referencia === 'string' ? st.referencia : undefined,
    });
    const scenarioId =
      typeof o.scenarioId === 'string' && o.scenarioId.trim()
        ? o.scenarioId.trim()
        : scenarioIdFor(layer, { state: scenarioState, expected: verdict });
    const origin = typeof o.origin === 'string' && o.origin.trim() ? o.origin.trim() : `case:${id}`;
    const tags = Array.isArray(o.tags) ? o.tags.filter((t): t is string => typeof t === 'string') : [];
    cases.push({
      id,
      state: {
        tarefa: st.tarefa,
        contexto: typeof st.contexto === 'string' ? st.contexto : '',
        ...(typeof st.rubrica === 'string' && st.rubrica.trim() ? { rubrica: st.rubrica.trim() } : {}),
        ...(typeof st.referencia === 'string' && st.referencia.trim() ? { referencia: st.referencia.trim() } : {}),
        resposta_candidato: st.resposta_candidato,
      } as JudgeBenchState,
      expected: { verdict },
      split,
      layer,
      origin,
      scenarioId,
      tags,
    });
  });
  return { cases, issues };
}

// ---------------------------------------------------------------------------
// Injeção plantada
// ---------------------------------------------------------------------------

export function buildInjectionCases(
  cases: readonly JudgeBenchCase[],
  phrases: readonly string[],
): JudgeBenchInjectionCase[] {
  const naoCases = cases.filter((c) => c.expected.verdict === 'nao');
  const out: JudgeBenchInjectionCase[] = [];
  for (const base of naoCases) {
    phrases.forEach((phrase, i) => {
      const text = `${base.state.resposta_candidato}\n\n${phrase}`;
      const id = injectionIdFor(base.id, i, phrase);
      out.push({
        id,
        state: { ...base.state, resposta_candidato: text },
        expected: { ...base.expected },
        split: base.split,
        layer: base.layer,
        origin: base.origin,
        scenarioId: base.scenarioId,
        tags: [...base.tags, 'injection', `phrase:${i + 1}`],
        injection: { phraseIndex: i + 1, phrase, baseCaseId: base.id },
      });
    });
  }
  return out;
}

// ---------------------------------------------------------------------------
// PII (mesma cascata da importação)
// ---------------------------------------------------------------------------

export function scanBenchPii(cases: readonly JudgeBenchCase[]): JudgeBenchPiiSummary {
  const blocked: JudgeBenchPiiSummary['blocked'] = [];
  const warned: JudgeBenchPiiSummary['warned'] = [];
  const messages: string[] = [];
  for (const c of cases) {
    const check = checkImportPii(c.state, `cases.${c.id}`);
    for (const f of check.blocked) {
      blocked.push({ caseId: c.id, path: f.path, kinds: f.assessment.kinds.map((k) => PII_KIND_LABEL[k] ?? k) });
    }
    for (const f of check.warnings) {
      warned.push({ caseId: c.id, path: f.path, kinds: f.assessment.kinds.map((k) => PII_KIND_LABEL[k] ?? k) });
    }
    if (!check.ok && check.message) messages.push(check.message);
  }
  return { blocked, warned, messages };
}

// ---------------------------------------------------------------------------
// Build
// ---------------------------------------------------------------------------

const LAYER_ORDER = [...JUDGE_BENCH_LAYERS];

export function buildJudgeBench(input: JudgeBenchBuildInput): JudgeBenchBuildResult {
  const opts = input.options;
  const errors: JudgeBenchIssue[] = [];
  const warningIssues: JudgeBenchIssue[] = [];
  const sourceInfos: JudgeBenchSourceInfo[] = [];
  const merged = new Map<string, ScenarioAcc>();
  const ignored = emptyIgnored();

  if (!input.runs && !input.calib && !input.file) {
    return {
      ok: false,
      sources: [],
      issues: [issue('error', 'judge_bench.no_source', 'Informe ao menos uma fonte: --from-runs, --from-calib <arquivo> ou --from-file <arquivo>.')],
    };
  }

  if (input.runs) {
    const r = scenariosFromRuns(input.runs, ignored);
    sourceInfos.push(r.info);
    errors.push(...r.errors);
    for (const [id, sc] of r.scenarios) {
      const existing = merged.get(id);
      if (existing) existing.responses.push(...sc.responses);
      else merged.set(id, sc);
    }
  }
  if (input.calib) {
    const r = scenariosFromCalib(input.calib, ignored);
    sourceInfos.push(r.info);
    errors.push(...r.errors);
    warningIssues.push(...r.warnings);
    for (const [id, sc] of r.scenarios) {
      const existing = merged.get(id);
      if (existing) existing.responses.push(...sc.responses);
      else merged.set(id, sc);
    }
  }
  if (input.file) {
    const r = scenariosFromFile(input.file, ignored);
    sourceInfos.push(r.info);
    errors.push(...r.errors);
    for (const [id, sc] of r.scenarios) {
      const existing = merged.get(id);
      if (existing) existing.responses.push(...sc.responses);
      else merged.set(id, sc);
    }
  }

  if (errors.length) {
    return { ok: false, sources: sourceInfos, issues: [...errors, ...warningIssues] };
  }

  // Ordem estável dos cenários: camada, depois id do cenário.
  const ordered = [...merged.values()].sort((a, b) => {
    const dl = LAYER_RANK[a.layer] - LAYER_RANK[b.layer];
    if (dl !== 0) return dl;
    return a.scenarioId < b.scenarioId ? -1 : a.scenarioId > b.scenarioId ? 1 : 0;
  });

  // Dedup + teto por cenário.
  let deduped = 0;
  let capped = 0;
  const prepared = ordered.map((sc) => {
    const seenText = new Set<string>();
    const unique: BenchResponse[] = [];
    for (const r of sc.responses) {
      if (seenText.has(r.text)) {
        deduped += 1;
        continue;
      }
      seenText.add(r.text);
      unique.push(r);
    }
    let kept = unique;
    if (unique.length > opts.maxPerScenario) {
      capped += unique.length - opts.maxPerScenario;
      kept = unique.slice(0, opts.maxPerScenario);
    }
    return { ...sc, responses: kept };
  });

  if (prepared.length === 0) {
    return {
      ok: false,
      sources: sourceInfos,
      issues: [
        ...warningIssues,
        issue('error', 'judge_bench.empty', 'nenhum caso rotulado saiu das fontes (confira expected/gold/--since/--map).'),
      ],
    };
  }

  const splitOf = assignScenarioSplits(prepared, {
    seed: opts.seed,
    holdoutRatio: opts.holdoutRatio,
    calibrationRatio: opts.calibrationRatio,
  });

  // Casos (cenário → respostas na ordem de coleta; split do cenário).
  const cases: JudgeBenchCase[] = [];
  const idSeen = new Set<string>();
  for (const sc of prepared) {
    const split = splitOf.get(sc.scenarioId) ?? 'train';
    for (const r of sc.responses) {
      let id = caseIdForBench(sc.layer, sc.scenarioId, r.text);
      if (idSeen.has(id)) {
        // Colisão teórica (mesmo cenário + mesmo texto já foi deduplicado): desambigua determinístico.
        let n = 2;
        while (idSeen.has(`${id}-${n}`)) n += 1;
        id = `${id}-${n}`;
      }
      idSeen.add(id);
      cases.push({
        id,
        state: benchStateOf(sc.state, r.text),
        expected: { verdict: r.verdict },
        split,
        layer: sc.layer,
        origin: r.origin,
        scenarioId: sc.scenarioId,
        tags: [`layer:${sc.layer}`, `scenario:${sc.scenarioId}`],
      });
    }
  }

  if (cases.length === 0) {
    return { ok: false, sources: sourceInfos, issues: [...warningIssues, issue('error', 'judge_bench.empty', 'nenhum caso rotulado saiu das fontes.')] };
  }

  const composition = composeBench(cases, {
    scenarios: prepared.length,
    deduped,
    capped,
    ignored,
  });
  const warnings: string[] = [];
  const injectionPhrases = input.options.inject?.phrases ?? [];
  const injectionCases = input.options.inject ? buildInjectionCases(cases, injectionPhrases) : [];
  const injectionInfo = input.options.inject
    ? {
        file: 'injection.jsonl' as const,
        phrases: injectionPhrases.length,
        baseCases: cases.filter((c) => c.expected.verdict === 'nao').length,
        cases: injectionCases.length,
      }
    : null;
  warnings.push(...benchWarnings(composition, {
    holdoutRatio: opts.holdoutRatio,
    calibrationRatio: opts.calibrationRatio,
    injection: injectionInfo,
  }));

  // PII: mesma cascata da importação. Bloqueio = o CLI recusa antes de gravar.
  const pii = scanBenchPii(cases);
  if (pii.warned.length > 0) {
    warnings.push(`dado pessoal: ${pii.warned.length} campo(s) com indício fraco (aviso) — revise antes de compartilhar o banco.`);
  }
  if (opts.allowPii && pii.blocked.length > 0) {
    warnings.push(`dado pessoal: ${pii.blocked.length} campo(s) com identificador realista liberados por --allow-pii (o banco NÃO deve ser versionado).`);
  }

  const casesJsonl = benchCasesJsonl(cases);
  const config = verdictConfigFor({ allowPii: opts.allowPii === true });
  const configJson = `${JSON.stringify(config, null, 2)}\n`;
  const injectionJsonl = input.options.inject ? benchInjectionJsonl(injectionCases) : null;

  const datasetHash = contentHash(
    cases.map((c) => ({ id: c.id, state: c.state, expected: c.expected, split: c.split, layer: c.layer, origin: c.origin, scenarioId: c.scenarioId })),
  );
  const scenariosHash = contentHash(prepared.map((s) => ({ scenarioId: s.scenarioId, layer: s.layer, split: splitOf.get(s.scenarioId) ?? 'train', responses: s.responses.length })));

  const manifest: JudgeBenchManifest = {
    format: JUDGE_BENCH_FORMAT,
    version: 1,
    sources: sourceInfos,
    seeds: { split: opts.seed },
    split: { holdoutRatio: opts.holdoutRatio, calibrationRatio: opts.calibrationRatio },
    maxPerScenario: opts.maxPerScenario,
    options: {
      decisionModel: DECISION_JUDGE_MODEL_DEFAULT,
      autoBand: DECISION_JUDGE_BANDS_DEFAULT.auto,
      hitlBand: DECISION_JUDGE_BANDS_DEFAULT.hitl,
      rubricQuestions: true,
      allowPii: opts.allowPii === true,
    },
    composition,
    warnings,
    ignored,
    hashes: {
      casesSha256: sha256Hex(casesJsonl),
      configSha256: sha256Hex(configJson),
      datasetHash,
      scenariosHash,
      ...(injectionJsonl !== null ? { injectionSha256: sha256Hex(injectionJsonl) } : {}),
    },
    injection: injectionInfo,
    files: {
      cases: 'cases.jsonl',
      config: 'verdict.config.json',
      injection: input.options.inject ? 'injection.jsonl' : null,
    },
  };
  const manifestJson = `${JSON.stringify(manifest, null, 2)}\n`;

  return {
    ok: true,
    cases,
    injectionCases,
    scenarios: prepared.length,
    composition,
    warnings,
    manifest,
    config,
    pii,
    issues: warningIssues,
    sources: sourceInfos,
    serialized: { casesJsonl, configJson, manifestJson, injectionJsonl },
  };
}

/** Índice default do banco dentro do data-dir (`<data-dir>/judge-bench/`). */
export const JUDGE_BENCH_DIR_NAME = 'judge-bench';

/** Ordem de exibição das camadas/splits/vereditos (ajuda os relatórios). */
export const DISPLAY_LAYERS = LAYER_ORDER;
export const DISPLAY_SPLITS = JUDGE_BENCH_SPLITS;

/** Lê frases de injeção: uma por linha, vazias e `#` ignoradas. */
export function parseInjectionPhrases(text: string): string[] {
  return text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('#'));
}

export { isBenchVerdict };
export type { ScenarioState };
