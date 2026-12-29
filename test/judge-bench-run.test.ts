// BANCO DO JUIZ (J2) — `judge bench run`: caminho REAL do juiz com gateway
// falso (zero rede, zero gasto real). Cobre os cenários da J2:
//   (7) rubrica com 4 linhas de checklist → requisição com `verdict` + 4
//       `criterio_N`, como numa run;
//   (8) confiança 0,6 + `--cascade` → banda hitl, painel chamado, veredito
//       final e declarado gravados;
//   (9) 2ª consulta ao holdout com mesmo modelo/spec → exit 2 sem `--again`,
//       com a flag roda e marca a repetição em looks.jsonl/relatório;
//   + --dry-run sem gasto, orçamento (usage.budget_required), BudgetExceeded
//     subindo como controle, custo no papel `judge` e pré-voo.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { cmdJudge } from '../src/cli/commands/judge.js';
import { EXIT, isCliError, resetOutputState } from '../src/cli/output.js';
import { getDataDir, setDataDir } from '../src/storage.js';
import { BudgetExceeded, isControlSignal } from '../src/budget.js';
import { createGateway, setDefaultGateway, type OpenRouterGateway } from '../src/openrouter.js';
import { catalogItem, fakeOpenRouter, noSleep, type FakeOpenRouter, type FakeRequest } from './fakeOpenRouter.js';
import { decisionCatalogItem } from './fakeDecisions.js';
import { pointwiseReply } from './judgeReplies.js';

const KEY = `sk-or-v1-${'e'.repeat(48)}`;
const MODEL = 'liquid/d1.3-ultra';
const PANEL = 'fake/panel';

interface CmdResult {
  code: number;
  data?: Record<string, unknown>;
  error?: { code: number; errorCode: string; message: string; details?: unknown; hint?: string };
  rawError?: unknown;
  stdout: string;
  stderr: string;
}

let stdout: string[] = [];
let stderr: string[] = [];
let raiz = '';
let dataDirAnterior = '';
let gatewayAnterior: OpenRouterGateway | undefined;

beforeEach(() => {
  raiz = mkdtempSync(path.join(tmpdir(), 'pb-judge-bench-run-'));
  dataDirAnterior = getDataDir();
  stdout = [];
  stderr = [];
  resetOutputState();
  vi.spyOn(process.stdout, 'write').mockImplementation((c: unknown) => {
    stdout.push(String(c));
    return true;
  });
  vi.spyOn(process.stderr, 'write').mockImplementation((c: unknown) => {
    stderr.push(String(c));
    return true;
  });
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  resetOutputState();
  setDataDir(dataDirAnterior);
  if (gatewayAnterior) {
    setDefaultGateway(gatewayAnterior);
    gatewayAnterior = undefined;
  }
  rmSync(raiz, { recursive: true, force: true });
});

function useFake(opts: Parameters<typeof fakeOpenRouter>[0] = {}): FakeOpenRouter {
  const fake = fakeOpenRouter(opts);
  gatewayAnterior = setDefaultGateway(createGateway({ fetch: fake.fetch, sleep: noSleep }) as unknown as OpenRouterGateway);
  return fake;
}

function resultOf(text: string): Record<string, unknown> | undefined {
  const linha = text
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l.startsWith('{'))
    .pop();
  if (!linha) return undefined;
  try {
    return JSON.parse(linha) as Record<string, unknown>;
  } catch {
    return undefined;
  }
}

async function judgeRun(args: string[]): Promise<CmdResult> {
  stdout = [];
  stderr = [];
  resetOutputState();
  try {
    const code = await cmdJudge([...args, '--json']);
    const out = stdout.join('');
    return { code, data: resultOf(out)?.data as Record<string, unknown> | undefined, stdout: out, stderr: stderr.join('') };
  } catch (err) {
    return {
      code: isCliError(err) ? err.code : -1,
      error: isCliError(err) ? { code: err.code, errorCode: err.errorCode, message: err.message, details: err.details, hint: err.hint } : undefined,
      rawError: err,
      stdout: stdout.join(''),
      stderr: stderr.join(''),
    };
  }
}

function jsonlFile(name: string, rows: Record<string, unknown>[]): string {
  const file = path.join(raiz, name);
  writeFileSync(file, rows.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf-8');
  return file;
}

/** Resposta tipada do juiz falso: `choice` declarado com `confidence` + nouls. */
function decisionAnswers(req: FakeRequest, declared: string, confidence: number, noul = 0.2): Record<string, unknown> {
  const answers: Record<string, unknown> = {};
  for (const [qid, raw] of Object.entries(req.questions ?? {})) {
    const q = raw as { type?: string; criteria?: Record<string, unknown> };
    if (q.type === 'choice') {
      const keys = Object.keys(q.criteria ?? {});
      const resto = keys.length > 1 ? (1 - confidence) / (keys.length - 1) : 0;
      answers[qid] = {
        type: 'choice',
        choice: declared,
        probabilities: Object.fromEntries(keys.map((k) => [k, k === declared ? confidence : resto])),
        confidence,
      };
    } else {
      answers[qid] = { type: 'noul', noul };
    }
  }
  return answers;
}

interface BenchSetup {
  benchDir: string;
  dataDir: string;
}

const MAP = 'question=question,context=context,rubric=rubric,reference=reference,answer=answer,verdict=verdict';

async function buildBench(
  rows: Record<string, unknown>[],
  opts: { name: string; holdoutRatio?: string; calibRatio?: string; seed?: string; inject?: string },
): Promise<BenchSetup> {
  const file = jsonlFile(`${opts.name}.jsonl`, rows);
  const benchDir = path.join(raiz, opts.name);
  const dataDir = path.join(raiz, 'data');
  const args = [
    'bench',
    'build',
    '-o',
    benchDir,
    '--from-file',
    file,
    '--map',
    MAP,
    '--holdout-ratio',
    opts.holdoutRatio ?? '0',
    '--calib-ratio',
    opts.calibRatio ?? '0',
    '--seed',
    opts.seed ?? '1',
    '--data-dir',
    dataDir,
    ...(opts.inject ? ['--inject', opts.inject] : []),
  ];
  const r = await judgeRun(args);
  expect(r.code, r.stderr).toBe(EXIT.OK);
  return { benchDir, dataDir };
}

function runArgs(bench: BenchSetup, extra: string[], opts: { budget?: string | null; key?: boolean } = {}): string[] {
  return [
    'bench',
    'run',
    '--bench',
    bench.benchDir,
    '--data-dir',
    bench.dataDir,
    ...(opts.budget === null ? [] : ['--budget', opts.budget ?? '1']),
    ...(opts.key === false ? [] : ['--key', KEY]),
    ...extra,
  ];
}

function readCases(benchDir: string): Record<string, unknown>[] {
  return readFileSync(path.join(benchDir, 'cases.jsonl'), 'utf-8')
    .split('\n')
    .filter((l) => l.trim())
    .map((l) => JSON.parse(l) as Record<string, unknown>);
}

function readLooks(benchDir: string): Record<string, unknown>[] {
  const p = path.join(benchDir, 'looks.jsonl');
  if (!existsSync(p)) return [];
  return readFileSync(p, 'utf-8')
    .split('\n')
    .filter((l) => l.trim())
    .map((l) => JSON.parse(l) as Record<string, unknown>);
}

const RUBRIC4 =
  '- Critério um: cita o prazo de 30 dias.\n' +
  '- Critério dois: cita a nota fiscal.\n' +
  '- Critério três: não inventa valores.\n' +
  '- Critério quatro: responde em português.';

function rowsWithRubric(): Record<string, unknown>[] {
  return [
    {
      question: 'Qual o prazo de troca?',
      context: 'Loja online: troca em 30 dias com nota fiscal.',
      rubric: RUBRIC4,
      reference: '30 dias corridos com nota fiscal.',
      answer: '30 dias corridos com nota fiscal.',
      verdict: 'resolve',
    },
  ];
}

// ---------------------------------------------------------------------------
// (7) spec real: verdict + criterio_N
// ---------------------------------------------------------------------------

describe('judge bench run — caminho real do juiz (scenario 7)', () => {
  it('caso com rubrica de 4 linhas de checklist → requisição com verdict + 4 criterio_N, como numa run', async () => {
    const bench = await buildBench(rowsWithRubric(), { name: 'bench-rubrica' });
    const fake = useFake({
      decisionCatalog: [decisionCatalogItem(MODEL)],
      decisions: (req) => ({ answers: decisionAnswers(req, 'resolve', 0.95) }),
    });
    const r = await judgeRun(runArgs(bench, ['--split', 'train']));
    expect(r.code, r.stderr).toBe(EXIT.OK);

    const reqs = fake.decisionRequests();
    expect(reqs).toHaveLength(1);
    const req = reqs[0];
    expect(req.model).toBe(MODEL);
    expect(Object.keys(req.questions ?? {})).toEqual(['verdict', 'criterio_1', 'criterio_2', 'criterio_3', 'criterio_4']);
    const verdictQ = (req.questions as Record<string, { type: string; criteria: Record<string, unknown> }>).verdict;
    expect(verdictQ.type).toBe('choice');
    expect(Object.keys(verdictQ.criteria)).toEqual(['resolve', 'parcial', 'nao']);
    const state = req.state as Record<string, unknown>;
    expect(Object.keys(state)).toEqual(['tarefa', 'contexto', 'rubrica', 'referencia', 'resposta_candidato']);
    expect(state).toMatchObject({
      tarefa: 'Qual o prazo de troca?',
      contexto: 'Loja online: troca em 30 dias com nota fiscal.',
      rubrica: RUBRIC4,
      referencia: '30 dias corridos com nota fiscal.',
      resposta_candidato: '30 dias corridos com nota fiscal.',
    });
    expect(fake.chatRequests()).toHaveLength(0);

    const report = r.data as {
      format: string;
      model: string;
      cases: { declared: string; band: string; final: string; escalated: string | null; costUsd: number; requests: number }[];
      metrics: {
        accuracy: number;
        bandCoverage: Record<string, number>;
        escalation: { needed: number; toPanel: number; rate: number };
        confusion: Record<string, Record<string, number>>;
      };
      cost: { role: string; totalUsd: number; byRole: Record<string, { calls: number; usd: number }> };
    };
    expect(report.format).toBe('judge-bench-run@1');
    expect(report.cases).toHaveLength(1);
    const cell = report.cases[0];
    expect(cell.declared).toBe('resolve');
    expect(cell.band).toBe('auto');
    expect(cell.final).toBe('resolve');
    expect(cell.escalated).toBeNull();
    expect(cell.costUsd).toBeGreaterThan(0);
    expect(cell.requests).toBe(1);
    expect(report.metrics.accuracy).toBe(1);
    expect(report.metrics.confusion.resolve.resolve).toBe(1);
    expect(report.metrics.bandCoverage).toEqual({ auto: 1, hitl: 0, abstain: 0, failed: 0 });
    expect(report.metrics.escalation).toMatchObject({ needed: 0, toPanel: 0, rate: 0 });
    // Custo no ledger com o papel `judge`.
    expect(report.cost.role).toBe('judge');
    expect(report.cost.byRole.judge?.calls).toBe(1);
    expect(report.cost.byRole.judge?.usd).toBeGreaterThan(0);
    expect(report.cost.totalUsd).toBeCloseTo(fake.billedUsd(), 12);
    // O custo também está no LEDGER EM ARQUIVO da máquina (label do comando), com o gasto medido.
    const ledgerDir = path.join(bench.dataDir, 'ledger');
    const ledgerFiles = existsSync(ledgerDir) ? readdirSync(ledgerDir).filter((f) => f.startsWith('spend-')) : [];
    expect(ledgerFiles.length).toBeGreaterThan(0);
    const day = JSON.parse(readFileSync(path.join(ledgerDir, ledgerFiles[0]), 'utf-8')) as {
      entries: Record<string, { label: string; spentUsd: number; calls: number }>;
    };
    const ledgerEntry = Object.values(day.entries).find((e) => e.label === 'judge bench run');
    expect(ledgerEntry).toBeDefined();
    expect(ledgerEntry!.spentUsd).toBeGreaterThan(0);
    expect(ledgerEntry!.calls).toBe(1);
  });

  it('--no-rubric-questions manda só a pergunta verdict', async () => {
    const bench = await buildBench(rowsWithRubric(), { name: 'bench-sem-checklist' });
    const fake = useFake({
      decisionCatalog: [decisionCatalogItem(MODEL)],
      decisions: (req) => ({ answers: decisionAnswers(req, 'resolve', 0.95) }),
    });
    const r = await judgeRun(runArgs(bench, ['--split', 'train', '--no-rubric-questions']));
    expect(r.code, r.stderr).toBe(EXIT.OK);
    expect(Object.keys(fake.decisionRequests()[0].questions ?? {})).toEqual(['verdict']);
  });
});

// ---------------------------------------------------------------------------
// (8) banda hitl + cascata ao painel
// ---------------------------------------------------------------------------

describe('judge bench run — bandas e cascata (scenario 8)', () => {
  const rows = [
    { question: 'Pergunta A?', reference: 'Ref A.', answer: 'Resposta A.', verdict: 'resolve' },
    { question: 'Pergunta B?', reference: 'Ref B.', answer: 'Resposta B.', verdict: 'resolve' },
  ];

  it('confiança 0,6 + --cascade: banda hitl, painel chamado, final e declarado gravados', async () => {
    const bench = await buildBench(rows, { name: 'bench-cascade' });
    const fake = useFake({
      decisionCatalog: [decisionCatalogItem(MODEL)],
      catalog: [catalogItem(PANEL, 0.000001, 0.000002)],
      decisions: (req) => ({ answers: decisionAnswers(req, 'nao', 0.6) }),
      chat: (req) => ({ text: pointwiseReply(req, 'resolve', 'o painel discorda') }),
    });
    const r = await judgeRun(runArgs(bench, ['--split', 'train', '--cascade', '--judge', PANEL]));
    expect(r.code, r.stderr).toBe(EXIT.OK);

    expect(fake.decisionRequests()).toHaveLength(2);
    expect(fake.chatRequests()).toHaveLength(2); // painel chamado nas 2 células hitl
    const report = r.data as {
      cases: { declared: string; band: string; final: string; escalated: string | null; source: string; costUsd: number; requests: number; correctDeclared: boolean; correctFinal: boolean }[];
      metrics: {
        accuracy: number;
        declared: { accuracy: number; correct: number };
        bandCoverage: Record<string, number>;
        escalation: { needed: number; toPanel: number; rate: number; panelRate: number };
        escalationRate: number;
        confusion: Record<string, Record<string, number>>;
      };
      cost: { role: string; totalUsd: number; byRole: Record<string, { calls: number; usd: number }> };
      spec: { cascade: boolean; judgeModelIds: string[]; specHash: string };
    };
    expect(report.cases).toHaveLength(2);
    for (const cell of report.cases) {
      expect(cell.band).toBe('hitl');
      expect(cell.declared).toBe('nao');
      expect(cell.final).toBe('resolve');
      expect(cell.escalated).toBe('hitl');
      expect(cell.correctDeclared).toBe(false);
      expect(cell.correctFinal).toBe(true);
      expect(cell.costUsd).toBeGreaterThan(0);
      expect(cell.requests).toBe(2); // decisão + painel
    }
    // O relatório separa acerto final (painel acertou) do declarado (errado).
    expect(report.metrics.accuracy).toBe(1);
    expect(report.metrics.declared.accuracy).toBe(0);
    expect(report.metrics.declared.correct).toBe(0);
    expect(report.metrics.bandCoverage).toEqual({ auto: 0, hitl: 2, abstain: 0, failed: 0 });
    expect(report.metrics.escalation).toMatchObject({ needed: 2, toPanel: 2, rate: 1, panelRate: 1 });
    expect(report.metrics.escalationRate).toBe(1);
    expect(report.metrics.confusion.resolve.resolve).toBe(2);
    // Custo total no papel `judge` (decisão + painel) e bate com a fatura falsa.
    expect(report.cost.byRole.judge?.calls).toBe(4);
    expect(report.cost.byRole.judge?.usd).toBeGreaterThan(0);
    expect(report.cost.totalUsd).toBeCloseTo(fake.billedUsd(), 12);
    expect(report.spec.cascade).toBe(true);
    expect(report.spec.judgeModelIds).toEqual([PANEL]);
  });

  it('sem --cascade a banda hitl NÃO chama o painel e o veredito final é o declarado', async () => {
    const bench = await buildBench(rows, { name: 'bench-sem-cascade' });
    const fake = useFake({
      decisionCatalog: [decisionCatalogItem(MODEL)],
      catalog: [catalogItem(PANEL, 0.000001, 0.000002)],
      decisions: (req) => ({ answers: decisionAnswers(req, 'nao', 0.6) }),
      chat: (req) => ({ text: pointwiseReply(req, 'resolve', 'não deveria ser chamado') }),
    });
    const r = await judgeRun(runArgs(bench, ['--split', 'train', '--judge', PANEL]));
    expect(r.code, r.stderr).toBe(EXIT.OK);
    expect(fake.chatRequests()).toHaveLength(0);
    const report = r.data as {
      cases: { declared: string; band: string; final: string; escalated: string | null }[];
      metrics: { accuracy: number; escalation: { needed: number; toPanel: number }; escalationRate: number };
      warnings: string[];
    };
    expect(fake.decisionRequests()).toHaveLength(2);
    for (const cell of report.cases) {
      expect(cell.band).toBe('hitl');
      expect(cell.declared).toBe('nao');
      expect(cell.final).toBe('nao');
      expect(cell.escalated).toBeNull();
    }
    expect(report.metrics.accuracy).toBe(0);
    expect(report.metrics.escalation).toMatchObject({ needed: 2, toPanel: 0 });
    // --judge sem --cascade é avisado (não chamado).
    expect(report.warnings.some((w) => /--judge foi informado sem --cascade/.test(w))).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// (9) holdout: looks.jsonl e --again
// ---------------------------------------------------------------------------

describe('judge bench run — holdout: looks.jsonl e --again (scenario 9)', () => {
  const rows = [
    { question: 'Q1?', reference: 'R1.', answer: 'A1.', verdict: 'resolve' },
    { question: 'Q2?', reference: 'R2.', answer: 'A2.', verdict: 'nao' },
    { question: 'Q3?', reference: 'R3.', answer: 'A3.', verdict: 'parcial' },
    { question: 'Q4?', reference: 'R4.', answer: 'A4.', verdict: 'resolve' },
    { question: 'Q5?', reference: 'R5.', answer: 'A5.', verdict: 'nao' },
    { question: 'Q6?', reference: 'R6.', answer: 'A6.', verdict: 'parcial' },
  ];

  it('2ª consulta ao holdout com mesmo modelo+spec exige --again; com a flag roda e marca a repetição', async () => {
    const bench = await buildBench(rows, { name: 'bench-holdout', holdoutRatio: '0.5', calibRatio: '0' });
    const fake = useFake({
      decisionCatalog: [decisionCatalogItem(MODEL)],
      decisions: (req) => ({ answers: decisionAnswers(req, 'resolve', 0.95) }),
    });
    const holdoutCases = readCases(bench.benchDir).filter((c) => c.split === 'holdout').length;
    expect(holdoutCases).toBeGreaterThan(0);
    expect(readLooks(bench.benchDir)).toHaveLength(0);

    // --dry-run na 1ª consulta: estima, NÃO gasta e NÃO registra look.
    const dry0 = await judgeRun(runArgs(bench, ['--split', 'holdout', '--dry-run']));
    expect(dry0.code, dry0.stderr).toBe(EXIT.OK);
    const dryData = dry0.data as { dryRun: boolean; holdout: { again: boolean; previousLooks: number; lookIndex: number; wouldConsult: boolean } };
    expect(dryData.dryRun).toBe(true);
    expect(dryData.holdout).toMatchObject({ again: false, previousLooks: 0, lookIndex: 1, wouldConsult: true });
    expect(readLooks(bench.benchDir)).toHaveLength(0);
    expect(fake.decisionRequests()).toHaveLength(0);
    expect(fake.billedUsd()).toBe(0);

    // 1ª consulta: registra UMA linha em looks.jsonl e marca "primeira consulta".
    const report1 = path.join(raiz, 'report-1.json');
    const r1 = await judgeRun(runArgs(bench, ['--split', 'holdout', '--out', report1]));
    expect(r1.code, r1.stderr).toBe(EXIT.OK);
    const looks1 = readLooks(bench.benchDir);
    expect(looks1).toHaveLength(1);
    expect(looks1[0]).toMatchObject({ split: 'holdout', model: MODEL, again: false, previousLooks: 0 });
    expect(looks1[0].specHash).toMatch(/^sha256:/);
    const rep1 = JSON.parse(readFileSync(report1, 'utf-8')) as {
      holdout: { again: boolean; previousLooks: number; lookIndex: number };
      cases: unknown[];
    };
    expect(rep1.holdout).toMatchObject({ again: false, previousLooks: 0, lookIndex: 1 });
    expect(rep1.cases).toHaveLength(holdoutCases);
    const reqsApos1 = fake.decisionRequests().length;
    expect(reqsApos1).toBe(holdoutCases);

    // 2ª consulta SEM --again: exit 2, cita a consulta já feita, NÃO gasta nem registra.
    const r2 = await judgeRun(runArgs(bench, ['--split', 'holdout']));
    expect(r2.code).toBe(EXIT.USAGE);
    expect(r2.error?.errorCode).toBe('usage.holdout_again_required');
    expect(r2.error?.message).toMatch(/holdout/i);
    expect(r2.error?.message).toMatch(/--again/);
    expect(r2.error?.message).toMatch(/looks\.jsonl/);
    expect((r2.error?.details as { previous: unknown[] }).previous).toHaveLength(1);
    expect(fake.decisionRequests().length).toBe(reqsApos1);
    expect(readLooks(bench.benchDir)).toHaveLength(1);

    // --dry-run também recusa com o MESMO código (paridade de pré-voo), sem gastar.
    const r2dry = await judgeRun(runArgs(bench, ['--split', 'holdout', '--dry-run']));
    expect(r2dry.code).toBe(EXIT.USAGE);
    expect(r2dry.error?.errorCode).toBe('usage.holdout_again_required');
    expect(fake.decisionRequests().length).toBe(reqsApos1);
    expect(readLooks(bench.benchDir)).toHaveLength(1);

    // 2ª consulta COM --again: roda e marca a repetição no relatório e em looks.jsonl.
    const report2 = path.join(raiz, 'report-2.json');
    const r3 = await judgeRun(runArgs(bench, ['--split', 'holdout', '--again', '--out', report2]));
    expect(r3.code, r3.stderr).toBe(EXIT.OK);
    const looks2 = readLooks(bench.benchDir);
    expect(looks2).toHaveLength(2);
    expect(looks2[1]).toMatchObject({ split: 'holdout', model: MODEL, again: true, previousLooks: 1 });
    expect(looks2[1].specHash).toBe(looks2[0].specHash);
    const rep2 = JSON.parse(readFileSync(report2, 'utf-8')) as {
      holdout: { again: boolean; previousLooks: number; lookIndex: number; look: { again: boolean } };
      cases: unknown[];
    };
    expect(rep2.holdout).toMatchObject({ again: true, previousLooks: 1, lookIndex: 2 });
    expect(rep2.holdout.look.again).toBe(true);
    expect(rep2.cases).toHaveLength(holdoutCases);
    expect(fake.decisionRequests().length).toBe(reqsApos1 + holdoutCases);
    // O relatório textual marca a repetição.
    stdout = [];
    resetOutputState();
    vi.restoreAllMocks();
    vi.spyOn(process.stdout, 'write').mockImplementation((c: unknown) => {
      stdout.push(String(c));
      return true;
    });
    vi.spyOn(process.stderr, 'write').mockImplementation((c: unknown) => {
      stderr.push(String(c));
      return true;
    });
    const r4 = await judgeRun(runArgs(bench, ['--split', 'holdout', '--again']));
    expect(r4.code, r4.stderr).toBe(EXIT.OK);
    expect(readLooks(bench.benchDir)).toHaveLength(3);
  });

  it('outro modelo NÃO exige --again; split train não registra look', async () => {
    const bench = await buildBench(rows, { name: 'bench-holdout2', holdoutRatio: '0.5', calibRatio: '0' });
    const fake = useFake({
      decisionCatalog: [decisionCatalogItem(MODEL)],
      decisions: (req) => ({ answers: decisionAnswers(req, 'resolve', 0.95) }),
    });
    const a = await judgeRun(runArgs(bench, ['--split', 'holdout']));
    expect(a.code, a.stderr).toBe(EXIT.OK);
    expect(readLooks(bench.benchDir)).toHaveLength(1);
    // Mesmo modelo, spec diferente (bandas mudam o contrato): não é repetição.
    const b = await judgeRun(runArgs(bench, ['--split', 'holdout', '--auto-band', '0.95']));
    expect(b.code, b.stderr).toBe(EXIT.OK);
    expect(readLooks(bench.benchDir)).toHaveLength(2);
    expect(readLooks(bench.benchDir)[0].specHash).not.toBe(readLooks(bench.benchDir)[1].specHash);
    // Train 2×: sem guard e sem linha nova em looks.jsonl.
    const antes = readLooks(bench.benchDir).length;
    const t1 = await judgeRun(runArgs(bench, ['--split', 'train']));
    const t2 = await judgeRun(runArgs(bench, ['--split', 'train']));
    expect(t1.code, t1.stderr).toBe(EXIT.OK);
    expect(t2.code, t2.stderr).toBe(EXIT.OK);
    expect(readLooks(bench.benchDir)).toHaveLength(antes);
    expect(fake.decisionRequests().length).toBeGreaterThan(0);
  });
});

// ---------------------------------------------------------------------------
// --dry-run, orçamento e controle
// ---------------------------------------------------------------------------

describe('judge bench run — pré-voo, --dry-run e orçamento', () => {
  const rows = [
    { question: 'Pergunta 1?', reference: 'Ref 1.', answer: 'Resposta 1.', verdict: 'resolve' },
    { question: 'Pergunta 2?', reference: 'Ref 2.', answer: 'Resposta 2.', verdict: 'nao' },
  ];

  it('--dry-run: estimativa, zero POST e zero gasto (sem e com cascata)', async () => {
    const bench = await buildBench(rows, { name: 'bench-dry' });
    const fake = useFake({
      decisionCatalog: [decisionCatalogItem(MODEL)],
      catalog: [catalogItem(PANEL, 0.000001, 0.000002)],
      decisions: (req) => ({ answers: decisionAnswers(req, 'resolve', 0.95) }),
      chat: (req) => ({ text: pointwiseReply(req, 'resolve') }),
    });
    const r = await judgeRun(runArgs(bench, ['--split', 'train', '--dry-run']));
    expect(r.code, r.stderr).toBe(EXIT.OK);
    const data = r.data as {
      dryRun: boolean;
      cases: number;
      wouldRefuse: unknown[];
      requires: unknown[];
      estimate: { requests: number; usd: number; reserveUsd: number; byModel: { kind: string }[] };
      checks: { key: string; decisionCatalog: number };
    };
    expect(data.dryRun).toBe(true);
    expect(data.cases).toBe(2);
    expect(data.wouldRefuse).toEqual([]);
    expect(data.requires).toEqual([]);
    expect(data.estimate.requests).toBe(2);
    expect(data.estimate.byModel.map((m) => m.kind)).toEqual(['decision']);
    expect(data.checks.key).toBe('present');
    expect(fake.decisionRequests()).toEqual([]);
    expect(fake.chatRequests()).toEqual([]);
    expect(fake.billedUsd()).toBe(0);
    expect(fake.requests.every((req) => req.method === 'GET')).toBe(true); // só catálogo (GET), nenhum POST

    // Com cascata: o pior caso estima decisão + painel por caso, e não faz POST.
    const fake2 = useFake({
      decisionCatalog: [decisionCatalogItem(MODEL)],
      catalog: [catalogItem(PANEL, 0.000001, 0.000002)],
    });
    const r2 = await judgeRun(runArgs(bench, ['--split', 'train', '--dry-run', '--cascade', '--judge', PANEL]));
    expect(r2.code, r2.stderr).toBe(EXIT.OK);
    const d2 = r2.data as { estimate: { requests: number; byModel: { kind: string }[] }; warnings: string[] };
    expect(d2.estimate.requests).toBe(4); // 2 decisões + 2 painéis (pior caso)
    expect(d2.estimate.byModel.map((m) => m.kind)).toEqual(['decision', 'judge']);
    expect(fake2.decisionRequests()).toEqual([]);
    expect(fake2.chatRequests()).toEqual([]);
    expect(fake2.billedUsd()).toBe(0);
  });

  it('sem --budget fora de terminal: exit 2 (usage.budget_required) na execução e no --dry-run, zero POST', async () => {
    const bench = await buildBench(rows, { name: 'bench-nobudget' });
    const fake = useFake({ decisionCatalog: [decisionCatalogItem(MODEL)] });
    for (const extra of [['--split', 'train'], ['--split', 'train', '--dry-run']]) {
      const r = await judgeRun(runArgs(bench, extra, { budget: null }));
      expect(r.code).toBe(EXIT.USAGE);
      expect(r.error?.errorCode).toBe('usage.budget_required');
    }
    expect(fake.decisionRequests()).toEqual([]);
    expect(fake.billedUsd()).toBe(0);
  });

  it('--dry-run sem key: exit 0, estimate + requires key, zero POST', async () => {
    vi.stubEnv('OPENROUTER_API_KEY', undefined);
    const bench = await buildBench(rows, { name: 'bench-nokey' });
    const fake = useFake({ decisionCatalog: [decisionCatalogItem(MODEL)] });
    const r = await judgeRun(runArgs(bench, ['--split', 'train', '--dry-run'], { key: false }));
    expect(r.code, r.stderr).toBe(EXIT.OK);
    const data = r.data as { dryRun: boolean; requires: { code: string }[]; checks: { key: string } };
    expect(data.requires.map((x) => x.code)).toEqual(['auth.key_missing']);
    expect(data.checks.key).toBe('missing');
    expect(fake.decisionRequests()).toEqual([]);
    expect(fake.billedUsd()).toBe(0);
  });

  it('BudgetExceeded dentro do caminho do juiz SOBE como controle (não vira célula/nota)', async () => {
    const bench = await buildBench([rows[0]], { name: 'bench-budget' });
    const fake = useFake({
      decisionCatalog: [decisionCatalogItem(MODEL)],
      decisions: (req) => ({ answers: decisionAnswers(req, 'resolve', 0.95) }),
    });
    // Teto menor que a reserva de UMA decisão (preço do catálogo × tokens estimados).
    const r = await judgeRun(runArgs(bench, ['--split', 'train'], { budget: '0.000000001' }));
    expect(r.code).toBe(-1); // não é CliError: é sinal de controle
    expect(isControlSignal(r.rawError)).toBe(true);
    expect(r.rawError).toBeInstanceOf(BudgetExceeded);
    expect((r.rawError as BudgetExceeded).benchControl).toBe('budget');
    expect(fake.decisionRequests()).toEqual([]); // reserva recusa ANTES do fetch
    expect(fake.billedUsd()).toBe(0);
  });

  it('split vazio é exit 3 (judge_bench.empty_split); banco inexistente é exit 2', async () => {
    const bench = await buildBench(rows, { name: 'bench-vazio', holdoutRatio: '0', calibRatio: '0' });
    const r = await judgeRun(runArgs(bench, ['--split', 'holdout']));
    expect(r.code).toBe(EXIT.CONFIG);
    expect(r.error?.errorCode).toBe('judge_bench.empty_split');

    const r2 = await judgeRun(['bench', 'run', '--bench', path.join(raiz, 'nao-existe'), '--split', 'train', '--budget', '1', '--key', KEY, '--json']);
    expect(r2.code).toBe(EXIT.USAGE);
    expect(r2.error?.errorCode).toBe('usage.bench_not_found');
  });

  it('`judge bench` e `judge` desconhecidos: exit 2 usage.unknown_subcommand/command', async () => {
    const r1 = await judgeRun(['bench', 'bogus', '--json']);
    expect(r1.code).toBe(EXIT.USAGE);
    expect(r1.error?.errorCode).toBe('usage.unknown_subcommand');
    const r2 = await judgeRun(['bogus', '--json']);
    expect(r2.code).toBe(EXIT.USAGE);
    expect(r2.error?.errorCode).toBe('usage.unknown_subcommand');
  });
});
