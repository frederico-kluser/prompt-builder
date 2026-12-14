// D2 — centenas de cenários ancorados como contrato (ROADMAP.md §7):
// execução em escala com a biblioteca (gateway falso), holdout, orçamento,
// retomada, NDJSON enxuto, lista inline de 200 e a medição de n=400/1000.
//
// Cenários de teste da D2 cobertos aqui: #2 (400 → 280 + 120), #3 (orçamento
// que cobre 150 → exit 7; incomplete fora do placar), #4 (400 interrompida →
// runs resume sem pagar de novo), #5 (NDJSON n=400 sem linha > 4 KB), #6
// (inline 200 com/sem sampling.maxScenarios) e os critérios de aceite
// ("train 400 itens de biblioteca ponta a ponta + holdout 120", "120 itens
// gravam config.stages 120, sem 'usando 50', export reimporta", "limites
// medidos em n=400"). O cenário #1 (amostragem) e #7 (SPA) estão em
// `test/stage-count.test.ts`.

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createGateway, setDefaultGateway, type OpenRouterGateway } from '../src/openrouter.js';
import { getDataDir, loadRun, setDataDir } from '../src/storage.js';
import { saveItems } from '../src/library.js';
import { cmdRun } from '../src/cli/commands/run.js';
import { cmdRuns } from '../src/cli/commands/misc.js';
import { EXIT, resetOutputState, toCliError } from '../src/cli/output.js';
import { arenaConfigToRunConfig } from '../src/arenaConfig.js';
import { parseArenaConfig } from '../src/configFile.js';
import { runToCompletion as runNode } from '../src/orchestrator.js';
import { parseRunConfig } from '../src/runConfigSchema.js';
import {
  buildRunArtifact,
  rebuildRunConfig,
  runConfigToArenaConfig,
} from '../src/runArtifact.js';
import { splitHoldout } from '../src/holdout.js';
import { catalogItem, fakeOpenRouter, noSleep, type FakeOpenRouterOptions } from './fakeOpenRouter.js';
import type { LibraryItem } from '../src/engine/libraryCore.js';
import type { RunConfig, RunRecord } from '../src/types.js';

const KEY = 'sk-or-v1-fake-key-para-teste-0000000000';
const BASE = 'Você é um atendente de suporte cordial.';
const MODELOS = ['fake/gen', 'fake/judge', 'fake/ref', 'fake/a', 'fake/b', 'fake/c1', 'fake/c2', 'fake/c3'];

// Preços realistas e baratos (USD/token) — o MESMO catálogo que o `estimate` e
// o pré-voo enxergam; o custo das respostas falsas é controlado por `usage`.
const CATALOGO = MODELOS.map((id) => catalogItem(id, 1e-7, 2e-6));

const envSalvo: Record<string, string | undefined> = {};
let dataDirAnterior = '';
const tmpDirs: string[] = [];

beforeAll(() => {
  for (const k of ['CI', 'OPENROUTER_API_KEY', 'PROMPT_BUILDER_HOME', 'PB_DAILY_CAP_USD', 'OPENROUTER_BASE_URL']) {
    envSalvo[k] = process.env[k];
  }
  process.env.CI = '1';
  delete process.env.OPENROUTER_API_KEY;
  delete process.env.PROMPT_BUILDER_HOME;
  delete process.env.OPENROUTER_BASE_URL;
  delete process.env.PB_DAILY_CAP_USD;
});
afterAll(() => {
  for (const [k, v] of Object.entries(envSalvo)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  for (const d of tmpDirs) rmSync(d, { recursive: true, force: true });
});

let gatewayAnterior: OpenRouterGateway | undefined;
beforeEach(() => {
  dataDirAnterior = getDataDir();
});
afterEach(() => {
  if (gatewayAnterior) setDefaultGateway(gatewayAnterior);
  gatewayAnterior = undefined;
  setDataDir(dataDirAnterior);
});

function novoDir(prefix: string): string {
  const d = mkdtempSync(path.join(tmpdir(), prefix));
  tmpDirs.push(d);
  setDataDir(d);
  return d;
}

/** Itens de biblioteca ancorados (reference + expected; sem PII). */
function itensBiblioteca(n: number, prefix = 'it'): LibraryItem[] {
  return Array.from({ length: n }, (_, i) => ({
    id: `${prefix}-${String(i).padStart(4, '0')}`,
    title: `Cenário ${i}`,
    tier: i % 2 === 0 ? 'mft' : 'edge',
    dimensionTags: [i % 2 === 0 ? 'a' : 'b'],
    question: `Pergunta ${i}: qual o procedimento correto?`,
    productContext: 'Contexto de teste com informação suficiente para responder com segurança.',
    maxTokens: 120,
    rubric: 'Responder de forma objetiva e verificável.',
    reference: 'Resposta de referência: siga o procedimento descrito no contexto e confirme os dados.',
    expected: 'ok',
    labelSet: ['ok', 'falha'],
    origin: 'manual',
    createdAt: '2026-01-01T00:00:00.000Z',
  }));
}

/** Gateway falso + captura do CLI em processo (stdout/stderr + exit). */
interface CliResultado {
  exit: number;
  stdout: string;
  stderr: string;
  json?: Record<string, unknown>;
  errorCode?: string;
  details?: unknown;
  fake: ReturnType<typeof fakeOpenRouter>;
}

async function cli(
  dir: string,
  fn: (argv: string[]) => Promise<number>,
  argv: string[],
  fakeOpts: FakeOpenRouterOptions = {},
  formato: 'json' | 'ndjson' = 'json',
): Promise<CliResultado> {
  const fake = fakeOpenRouter({ catalog: CATALOGO, keyData: { label: 'fake', usage: 0, limit: null }, ...fakeOpts });
  const gw = createGateway({ fetch: fake.fetch, sleep: noSleep });
  const prev = setDefaultGateway(gw);
  resetOutputState();
  const out: string[] = [];
  const err: string[] = [];
  const so = vi.spyOn(process.stdout, 'write').mockImplementation((c: unknown) => {
    out.push(String(c));
    return true;
  });
  const se = vi.spyOn(process.stderr, 'write').mockImplementation((c: unknown) => {
    err.push(String(c));
    return true;
  });
  const comuns = formato === 'json' ? ['--json'] : ['--output-format', 'ndjson'];
  try {
    const exit = await fn([...argv, '--data-dir', dir, '--key', KEY, ...comuns]);
    const stdout = out.join('');
    let json: Record<string, unknown> | undefined;
    if (formato === 'json') {
      try {
        json = JSON.parse(stdout.trim().split('\n').at(-1) ?? '') as Record<string, unknown>;
      } catch {
        /* comando em texto/sem envelope */
      }
    }
    return { exit, stdout, stderr: err.join(''), ...(json ? { json } : {}), fake };
  } catch (e) {
    const ce = toCliError(e);
    const stdout = out.join('');
    return {
      exit: ce.code,
      stdout,
      stderr: err.join(''),
      errorCode: ce.errorCode,
      details: ce.details,
      fake,
      ...(formato === 'json'
        ? {
            json: {
              ok: false,
              error: { code: ce.errorCode, message: ce.message, hint: ce.hint ?? null, details: ce.details ?? null },
            },
          }
        : {}),
    };
  } finally {
    so.mockRestore();
    se.mockRestore();
    resetOutputState();
    setDefaultGateway(prev);
  }
}

async function cliRun(
  dir: string,
  mode: 'compare' | 'variation' | 'training',
  argv: string[],
  fakeOpts: FakeOpenRouterOptions = {},
  formato: 'json' | 'ndjson' = 'json',
): Promise<CliResultado> {
  return cli(dir, (a) => cmdRun(mode, a), argv, fakeOpts, formato);
}

async function cliRuns(dir: string, argv: string[], fakeOpts: FakeOpenRouterOptions = {}): Promise<CliResultado> {
  return cli(dir, (a) => cmdRuns(a), argv, fakeOpts, 'json');
}

function arquivoConfig(dir: string, raw: Record<string, unknown>, nome = 'arena.json'): string {
  const f = path.join(dir, nome);
  writeFileSync(f, JSON.stringify(raw), 'utf-8');
  return f;
}

/**
 * Último record de run gravado no data-dir, LIDO PELO `loadRun` (a leitura
 * transparente reidrata o sidecar da D3 em runs >200 etapas: textos, specs e
 * judge sintetizado). Ignora `.journal` e `.responses.ndjson`.
 */
async function ultimoRun(dir: string): Promise<RunRecord> {
  const runsDir = path.join(dir, 'runs');
  const arqs = readdirSync(runsDir).filter((f) => f.endsWith('.json') && !f.includes('journal'));
  const recs = arqs.map((f) => JSON.parse(readFileSync(path.join(runsDir, f), 'utf-8')) as Pick<RunRecord, 'id'> & { startedAt?: string });
  recs.sort((a, b) => String(b.startedAt).localeCompare(String(a.startedAt)));
  if (!recs[0]) throw new Error('nenhum record de run gravado');
  setDataDir(dir);
  const rec = await loadRun(recs[0].id);
  if (!rec) throw new Error(`record ${recs[0].id} não reabriu`);
  return rec;
}

async function runsDo(dir: string): Promise<RunRecord[]> {
  const runsDir = path.join(dir, 'runs');
  const ids = readdirSync(runsDir)
    .filter((f) => f.endsWith('.json') && !f.includes('journal'))
    .map((f) => f.replace(/\.json$/u, ''));
  setDataDir(dir);
  const out: RunRecord[] = [];
  for (const id of ids) {
    const rec = await loadRun(id);
    if (rec) out.push(rec);
  }
  return out;
}

/** Resposta falsa do reescritor (prompt longo/válido) e do competidor. */
function fakeTreino(req: { system: string }): { text: string; usage: { prompt_tokens: number; completion_tokens: number; cost: number } } {
  const usage = { prompt_tokens: 80, completion_tokens: 40, cost: 1e-4 };
  if (req.system.startsWith('Voce e um reescritor')) {
    return {
      text: 'Você é um atendente de suporte cordial, objetivo e preciso. Responda sempre de forma clara, direta e verificável ao cliente.',
      usage,
    };
  }
  if (req.system === BASE) {
    return { text: 'falha — resposta propositalmente errada do controle para o teste de promoção.', usage };
  }
  return { text: 'ok — resposta do candidato, objetiva e completa, para o cenário de teste.', usage };
}

const configCompareBiblioteca = (profile: string, extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  format: 'arena-config@1',
  mode: 'compare',
  theme: 'escala D2',
  models: { datagen: 'fake/gen', judges: ['fake/judge'], reference: 'fake/ref', competitors: ['fake/a', 'fake/b'] },
  scenarios: { from: 'library', profile },
  duels: false,
  finalists: 0,
  limits: { maxOutputTokens: 120, timeoutMs: 30_000, concurrency: 16 },
  // compare clássico: referenceJudging default false; `expected` decide o
  // veredito sem juiz/decisão (e o gabarito é zero chamadas com `reference`).
  judging: { engine: 'llm' },
  ...extra,
});

// ---------------------------------------------------------------------------
// Critério: run de 120 itens de biblioteca grava config.stages=120, sem aviso
// "usando 50", e `runs export`/`reproduce` devolvem config que reimporta.
// ---------------------------------------------------------------------------

describe('D2 — biblioteca com 120 itens: stages coerente, sem "usando 50", export reimporta', () => {
  it('compare 120: config.stages=120, 120 etapas julgadas, export/reproduce reimportam', async () => {
    const dir = novoDir('pb-d2-120-');
    await saveItems('lib120', itensBiblioteca(120));
    const cfg = arquivoConfig(dir, configCompareBiblioteca('lib120'));
    const r = await cliRun(dir, 'compare', ['--config', cfg, '--budget', '5', '--yes']);
    expect(r.exit, `${r.errorCode ?? ''} ${r.stderr}`).toBe(EXIT.OK);
    expect(r.stderr).not.toMatch(/usando 50/u);
    expect(r.stderr).not.toContain('fora da faixa');

    const rec = await ultimoRun(dir);
    expect(rec.status).toBe('finished');
    expect(rec.config.stages).toBe(120);
    expect(rec.stages).toHaveLength(120);
    expect(rec.config.sampling).toEqual({ maxScenarios: 120 }); // teto efetivo estampado
    expect(rec.stages.filter((s) => !s.incomplete && Boolean(s.judge)).length).toBe(120);

    // `runs show` lê o MESMO config.stages coerente (não 50).
    const show = await cliRuns(dir, ['show', rec.id]);
    expect(show.exit, show.errorCode ?? '').toBe(EXIT.OK);
    expect((show.json?.data as { run: RunRecord }).run.config.stages).toBe(120);

    // `runs export` (artefato) → record.config reimporta pelo parser real.
    const exp = await cliRuns(dir, ['export', rec.id]);
    expect(exp.exit, exp.errorCode ?? '').toBe(EXIT.OK);
    const artifact = (exp.json?.data as { artifact: ReturnType<typeof buildRunArtifact> }).artifact;
    expect(artifact.record.config.stages).toBe(120);
    const pExport = parseRunConfig(artifact.record.config);
    expect(pExport.ok, pExport.ok ? '' : pExport.error).toBe(true);
    if (pExport.ok) expect(pExport.config.stages).toBe(120);

    // `runs reproduce` → config cru E vista arena (com sampling.maxScenarios).
    const rep = await cliRuns(dir, ['reproduce', rec.id]);
    expect(rep.exit, rep.errorCode ?? '').toBe(EXIT.OK);
    const data = rep.json?.data as { config: RunConfig; arenaConfig: Record<string, unknown> };
    const pCfg = parseRunConfig(data.config);
    expect(pCfg.ok, pCfg.ok ? '' : pCfg.error).toBe(true);
    const pArena = parseArenaConfig(data.arenaConfig);
    expect(pArena.ok, pArena.ok ? '' : pArena.error).toBe(true);
    if (pArena.ok) {
      const conv = arenaConfigToRunConfig(pArena.config);
      expect(conv.ok, conv.ok ? '' : conv.error).toBe(true);
      if (conv.ok) expect(conv.config.stages).toBe(120);
    }

    // O config reconstruído (helper puro) também reimporta.
    const rebuilt = rebuildRunConfig(rec);
    expect(parseRunConfig(rebuilt).ok).toBe(true);
    const vista = runConfigToArenaConfig(rebuilt);
    expect(parseArenaConfig(vista).ok).toBe(true);
  }, 120_000);
});

// ---------------------------------------------------------------------------
// Cenário 2 + critério: train com 400 itens de biblioteca ponta a ponta e
// holdout de 120; divisão determinística 280 + 120.
// ---------------------------------------------------------------------------

describe('D2 cenário 2 — train 400 itens de biblioteca: 280 de treino + holdout 120', () => {
  it('roda ponta a ponta, valida em holdout de 120 e mantém a divisão determinística', async () => {
    const dir = novoDir('pb-d2-train400-');
    const itens = itensBiblioteca(400);
    await saveItems('lib400', itens);
    const cfg = arquivoConfig(dir, {
      format: 'arena-config@1',
      mode: 'training',
      theme: 'treino em escala D2',
      prompt: { text: BASE },
      models: {
        datagen: 'fake/gen',
        judges: ['fake/judge'],
        reference: 'fake/ref',
        contestant: 'fake/a',
        rewriter: 'fake/gen',
      },
      variation: { optimize: true, techniques: ['persona'] },
      training: { iterations: 2, holdoutRatio: 0.3, feedbackDriven: false },
      scenarios: { from: 'library', profile: 'lib400' },
      sampling: { maxScenarios: 400 },
      duels: false,
      finalists: 0,
      limits: { maxOutputTokens: 120, timeoutMs: 30_000, concurrency: 16 },
      judging: { reference: true, engine: 'llm' },
    });

    const r = await cliRun(dir, 'training', ['--config', cfg, '--budget', '6', '--yes'], {
      chat: (req) => fakeTreino(req),
    });
    expect(r.exit, `${r.errorCode ?? ''} ${r.stderr.slice(-500)}`).toBe(EXIT.OK);
    expect(r.stderr).not.toMatch(/usando 50/u);
    expect(r.stderr).not.toContain('fora da faixa');

    // Sessão gravada em <data-dir>/sessions/<id>.json.
    const sessDir = path.join(dir, 'sessions');
    const sessFile = readdirSync(sessDir).find((f) => f.endsWith('.json'))!;
    const sess = JSON.parse(readFileSync(path.join(sessDir, sessFile), 'utf-8')) as {
      status: string;
      config: { stages: number };
      pinnedStages?: unknown[];
      holdout?: { n: number; gain: number; regressed: boolean };
      holdoutSkipReason?: string;
      runIds: string[];
      reevalRunIds?: string[];
    };
    expect(sess.status).toBe('finished');
    expect(sess.config.stages).toBe(400);
    expect(sess.pinnedStages).toHaveLength(280);
    expect(sess.holdout?.n).toBe(120);
    expect(sess.holdoutSkipReason ?? null).toBeNull();
    expect(sess.holdout?.regressed).toBe(false);
    expect(sess.holdout?.gain ?? 0).toBeGreaterThan(0);

    // Runs da sessão: iteração 0 = 400; iteração 1 = 280 (fatia de treino);
    // holdout = 120; re-avaliação = minibatch de 84. Nenhuma com stages=50.
    const runs = (await runsDo(dir)).sort((a, b) => a.stages.length - b.stages.length);
    const resumo = runs.map((x) => ({ s: x.stages.length, cs: x.config.stages, it: x.iteration }));
    expect(resumo).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ s: 400, cs: 400, it: 0 }),
        expect.objectContaining({ s: 280, cs: 280, it: 1 }),
        expect.objectContaining({ s: 120, cs: 120 }),
      ]),
    );
    expect(resumo.every((x) => x.cs === x.s)).toBe(true);
    const holdoutRun = runs.find((x) => x.stages.length === 120)!;
    expect(holdoutRun.stages.filter((s) => Boolean(s.judge)).length).toBe(120);
    expect(holdoutRun.config.customStages ?? []).toHaveLength(0); // pinada via opts, não customStages
    expect(holdoutRun.config.stages).toBe(120);

    // Divisão determinística: o MESMO splitHoldout sobre os 400 cenários.
    const specs = itens.map((i) => ({
      question: i.question,
      productContext: i.productContext,
      maxTokens: i.maxTokens,
      reference: i.reference,
      expected: i.expected,
      labelSet: i.labelSet,
      origin: 'import' as const,
    }));
    const s1 = splitHoldout(specs, 0.3);
    const s2 = splitHoldout(specs, 0.3);
    expect(s1.train).toHaveLength(280);
    expect(s1.holdout).toHaveLength(120);
    expect(s1.holdout.map((s) => s.question)).toEqual(s2.holdout.map((s) => s.question));
    expect(holdoutRun.stages.map((s) => s.spec?.question)).toEqual(s1.holdout.map((s) => s.question));
    expect(sess.pinnedStages).toHaveLength(s1.train.length);
  }, 240_000);
});

// ---------------------------------------------------------------------------
// Cenário 3: orçamento que cobre 150 cenários (de 400) → exit 7; etapas
// cortadas ficam `incomplete` e fora do placar.
// ---------------------------------------------------------------------------

describe('D2 cenário 3 — orçamento cobre 150 de 400 cenários: exit 7, incomplete fora do placar', () => {
  it('recusa o grupo G2 inteiro; nenhuma etapa entra no placar e o CLI sai 7', async () => {
    const dir = novoDir('pb-d2-budget-');
    await saveItems('lib400', itensBiblioteca(400));
    const cfg = arquivoConfig(dir, configCompareBiblioteca('lib400', { sampling: { maxScenarios: 400 } }));
    // Orçamento ~150/400 do custo estimado do grupo (high $0.232 → 150/400 ≈
    // $0.087). Abaixo do piso estimado: `--force --yes` alcança o motor (o
    // pré-voo avisa da faixa, e a porta G2 do bloco recusa).
    const r = await cliRun(dir, 'compare', ['--config', cfg, '--budget', '0.09', '--force', '--yes']);
    expect(r.exit, `${r.errorCode ?? ''} ${r.stderr.slice(-300)}`).toBe(EXIT.BUDGET); // 7
    const rec = await ultimoRun(dir);
    expect(rec.status).toBe('aborted');
    expect(rec.stoppedReason).toBe('budget');
    expect(rec.budgetExhausted).toBe(true);
    expect(rec.config.stages).toBe(400);
    expect(rec.stages).toHaveLength(400);
    // G2 atômico: o grupo inteiro foi cortado → todas incomplete, zero julgadas.
    expect(rec.stages.filter((s) => s.incomplete).length).toBe(400);
    expect(rec.stages.filter((s) => s.incompleteReason === 'budget').length).toBe(400);
    const julgadas = rec.stages.filter((s) => !s.incomplete && (s.judge || s.referenceJudge));
    expect(julgadas).toHaveLength(0);
    // Fora do placar: sem standings/judgeScore inventados para etapa cortada.
    expect(rec.standings ?? []).toHaveLength(0);
    expect(Object.keys(rec.judgeScoreByContestant ?? {})).toHaveLength(0);
    // Nenhuma resposta de competidor foi paga (a porta veio antes do gasto).
    expect(r.fake.chatRequests()).toHaveLength(0);
  }, 120_000);
});

// ---------------------------------------------------------------------------
// Cenário 4: run de 400 interrompida → `runs resume` retoma sem pagar de novo.
// ---------------------------------------------------------------------------

describe('D2 cenário 4 — run de 400 interrompida (crédito) → runs resume sem pagar de novo', () => {
  it('replay do journal: 500 chamadas já pagas voltam a US$ 0 e só as que faltam são cobradas', async () => {
    const dir = novoDir('pb-d2-resume-');
    await saveItems('lib400', itensBiblioteca(400));
    const cfg = arquivoConfig(dir, configCompareBiblioteca('lib400', { sampling: { maxScenarios: 400 } }));
    const K = 500; // chamadas bem-sucedidas antes do 402 (de 800: 400 cenários × 2)
    let n = 0;
    const f1 = (): { status?: number; bodyText?: string; text?: string; usage?: { prompt_tokens: number; completion_tokens: number; cost: number } } => {
      const i = n++;
      if (i >= K) return { status: 402, bodyText: '{"error":{"message":"Insufficient credits"}}' };
      return { text: 'ok — resposta do candidato.', usage: { prompt_tokens: 80, completion_tokens: 40, cost: 1e-4 } };
    };
    const r1 = await cliRun(dir, 'compare', ['--config', cfg, '--budget', '6', '--yes'], { chat: f1 });
    expect(r1.exit, `${r1.errorCode ?? ''} ${r1.stderr.slice(-200)}`).toBe(EXIT.NO_CREDIT); // 5
    const runId = (await ultimoRun(dir)).id;
    const rec1 = await ultimoRun(dir);
    expect(rec1.status).toBe('error');
    expect(rec1.stages.reduce((a, s) => a + (s.responses?.length ?? 0), 0)).toBe(K);
    expect(r1.fake.billedCalls()).toBe(K);

    // Retomada com a saúde restaurada: só as 300 chamadas que faltam são pagas.
    const r2 = await cliRuns(dir, ['resume', runId, '--budget', '6'], {
      chat: () => ({ text: 'ok — resposta do candidato.', usage: { prompt_tokens: 80, completion_tokens: 40, cost: 1e-4 } }),
    });
    expect(r2.exit, `${r2.errorCode ?? ''} ${r2.stderr.slice(-400)}`).toBe(EXIT.OK);
    expect(r2.fake.chatRequests()).toHaveLength(800 - K);
    expect(r2.fake.billedCalls()).toBe(800 - K);
    const rec2 = await ultimoRun(dir);
    expect(rec2.status).toBe('finished');
    expect(rec2.stages.reduce((a, s) => a + (s.responses?.length ?? 0), 0)).toBe(800);
    expect(rec2.stages.filter((s) => Boolean(s.judge)).length).toBe(400);
    expect(rec2.resume).toMatchObject({
      attempt: 2,
      replayedCalls: K,
      journalCalls: K,
      previousStatus: 'error',
    });
    // Custo desta tentativa = só o que faltava; o já pago fica em priorSpentUsd.
    expect(rec2.totalCostUsd).toBeCloseTo((800 - K) * 1e-4, 6);
    expect(rec2.resume?.priorSpentUsd).toBeCloseTo(K * 1e-4, 6);
  }, 180_000);
});

// ---------------------------------------------------------------------------
// Cenário 5: n=400 em `--output-format ndjson` → nenhuma linha acima de 4 KB.
// ---------------------------------------------------------------------------

describe('D2 cenário 5 — n=400 com --output-format ndjson: stream enxuto', () => {
  it('todas as linhas são JSON e nenhuma passa de 4096 bytes', async () => {
    const dir = novoDir('pb-d2-ndjson-');
    await saveItems('lib400', itensBiblioteca(400));
    const cfg = arquivoConfig(dir, configCompareBiblioteca('lib400', { sampling: { maxScenarios: 400 } }));
    const r = await cliRun(
      dir,
      'compare',
      ['--config', cfg, '--budget', '6', '--yes'],
      { chat: () => ({ text: 'ok — resposta do candidato.', usage: { prompt_tokens: 80, completion_tokens: 40, cost: 1e-4 } }) },
      'ndjson',
    );
    expect(r.exit, `${r.errorCode ?? ''} ${r.stderr.slice(-300)}`).toBe(EXIT.OK);
    const linhas = r.stdout.split('\n').filter((l) => l.trim().length > 0);
    expect(linhas.length).toBeGreaterThan(800); // eventos por etapa/competidor + resultado
    const tamanhos = linhas.map((l) => Buffer.byteLength(l, 'utf-8'));
    const maior = Math.max(...tamanhos);
    expect(maior, `maior linha NDJSON: ${maior} bytes`).toBeLessThanOrEqual(4096);
    for (const l of linhas) expect(() => JSON.parse(l)).not.toThrow();
    const ultima = JSON.parse(linhas.at(-1)!) as { type?: string; ok?: boolean; data?: { runId?: string; status?: string } };
    expect(ultima.type).toBe('result');
    expect(ultima.ok).toBe(true);
    // Nenhuma linha carrega o texto completo da resposta nem o config inteiro.
    expect(r.stdout).not.toContain('resposta do candidato');
    const rec = await ultimoRun(dir);
    expect(rec.stages).toHaveLength(400);
    expect(rec.config.stages).toBe(400);
  }, 180_000);
});

// ---------------------------------------------------------------------------
// Cenário 6: lista inline de 200 cenários ancorados e `sampling.maxScenarios:
// 200` → --dry-run aceita; sem o campo, recusa citando o campo.
// ---------------------------------------------------------------------------

describe('D2 cenário 6 — lista inline de 200 ancorados: com sampling.maxScenarios aceita; sem, recusa', () => {
  const inline = Array.from({ length: 200 }, (_, i) => ({
    id: `in-${String(i).padStart(3, '0')}`,
    question: `Pergunta inline ${i}: qual o procedimento?`,
    productContext: 'Contexto de teste com informação suficiente para responder.',
    expected: 'ok',
    labelSet: ['ok', 'falha'],
  }));
  const base = (extra: Record<string, unknown> = {}): Record<string, unknown> => ({
    format: 'arena-config@1',
    mode: 'compare',
    theme: 'lista inline D2',
    models: { datagen: 'fake/gen', judges: ['fake/judge'], reference: 'fake/ref', competitors: ['fake/a', 'fake/b'] },
    scenarios: inline,
    duels: false,
    finalists: 0,
    limits: { maxOutputTokens: 120, timeoutMs: 30_000, concurrency: 16 },
    judging: { engine: 'llm' },
    ...extra,
  });

  it('sem o campo → exit 3, config.scenarios_cap citando sampling.maxScenarios; com o campo → exit 0 e stages 200', async () => {
    const dir = novoDir('pb-d2-inline200-');
    const sem = arquivoConfig(dir, base(), 'sem.json');
    const rSem = await cliRun(dir, 'compare', ['--config', sem, '--budget', '5', '--dry-run']);
    expect(rSem.exit).toBe(EXIT.CONFIG);
    expect(rSem.errorCode).toBe('config.scenarios_cap');
    expect(String((rSem.json?.error as { message?: string } | undefined)?.message ?? '')).toContain('sampling.maxScenarios');

    const com = arquivoConfig(dir, base({ sampling: { maxScenarios: 200 } }), 'com.json');
    const rCom = await cliRun(dir, 'compare', ['--config', com, '--budget', '5', '--dry-run']);
    expect(rCom.exit, `${rCom.errorCode ?? ''} ${rCom.stderr.slice(-300)}`).toBe(EXIT.OK);
    const data = rCom.json?.data as { config: RunConfig; wouldRefuse: unknown[]; dryRun: boolean };
    expect(data.dryRun).toBe(true);
    expect(data.wouldRefuse).toEqual([]);
    expect(data.config.stages).toBe(200);
    expect(data.config.scenarioSeed).toHaveLength(200);
    expect(data.config.sampling).toEqual({ maxScenarios: 200 });
    expect(rCom.fake.chatRequests()).toHaveLength(0); // dry-run não chama o modelo

    // `--max-scenarios 200` sobrescreve o arquivo sem o campo (mesmo resultado).
    const rFlag = await cliRun(dir, 'compare', ['--config', sem, '--budget', '5', '--max-scenarios', '200', '--dry-run']);
    expect(rFlag.exit, `${rFlag.errorCode ?? ''} ${rFlag.stderr.slice(-300)}`).toBe(EXIT.OK);
    expect((rFlag.json?.data as { config: RunConfig }).config.stages).toBe(200);
  }, 120_000);

  it('lista inline de 51 com 1 sem âncora → config.scenarios_not_anchored (exit 3) no --dry-run e na run, com o id', async () => {
    const dir = novoDir('pb-d2-anchor51-');
    const cfg51 = base({
      scenarios: Array.from({ length: 51 }, (_, i) => ({
        id: `sem-ancora-${i}`,
        question: `Pergunta ${i}: qual o procedimento?`,
        productContext: 'Contexto de teste com informação suficiente para responder.',
        ...(i === 7 ? {} : { expected: 'ok', labelSet: ['ok', 'falha'] }),
      })),
      sampling: { maxScenarios: 51 },
    });
    const f = arquivoConfig(dir, cfg51, 'anchor51.json');
    for (const extra of [['--dry-run'], []]) {
      const r = await cliRun(dir, 'compare', ['--config', f, '--budget', '5', '--yes', ...extra]);
      expect(r.exit, `${extra.join(' ') || 'run'}: ${r.errorCode ?? ''}`).toBe(EXIT.CONFIG);
      expect(r.errorCode).toBe('config.scenarios_not_anchored');
      const msg = String((r.json?.error as { message?: string } | undefined)?.message ?? r.stderr);
      expect(msg).toContain('sem-ancora-7');
      expect(r.fake.chatRequests()).toHaveLength(0);
    }
  }, 120_000);

  it('sem sampling e com até 50 cenários: record não ganha sampling/scenarioSample e stages fica o pedido', async () => {
    const dir = novoDir('pb-d2-small-');
    await saveItems('lib5', itensBiblioteca(5, 'small'));
    const cfg = arquivoConfig(dir, configCompareBiblioteca('lib5'));
    const r = await cliRun(dir, 'compare', ['--config', cfg, '--budget', '1', '--yes'], {
      chat: () => ({ text: 'ok — resposta.', usage: { prompt_tokens: 80, completion_tokens: 40, cost: 1e-4 } }),
    });
    expect(r.exit, `${r.errorCode ?? ''} ${r.stderr.slice(-200)}`).toBe(EXIT.OK);
    const rec = await ultimoRun(dir);
    expect(rec.config.stages).toBe(5);
    expect(rec.config.sampling).toBeUndefined();
    expect(rec.config.scenarioSample).toBeUndefined();
    expect(r.stderr).not.toMatch(/usando 50|fora da faixa/u);
  }, 120_000);
});

// ---------------------------------------------------------------------------
// Medição n=400 e n=1.000 × 7 competidores (limites de teste registrados).
// ---------------------------------------------------------------------------

describe('D2 — medição n=400/1000 × 7 com gateway falso (tempo e tamanho do record)', () => {
  const MEDICAO = {
    // { n, k, runMs, recordBytes } — rodado com `test/fakeOpenRouter.ts`
    // (compare, expected, referência gerada, duels=false, concurrency 32).
    // Limites do teste: n=400 ≤ 15 s e record ≤ 4 MB; n=1000 ≤ 30 s e
    // record ≤ 8 MB. Se 1.000 não passar nesses limites, o teto ancorado fica
    // em 400 até a D3 (ROADMAP §7 D2 item 5).
    limites: { n400: { ms: 15_000, bytes: 4_000_000 }, n1000: { ms: 30_000, bytes: 8_000_000 } },
  };

  async function medir(n: number, k: number): Promise<{ ms: number; bytes: number; rec: RunRecord; calls: number }> {
    const dir = novoDir(`pb-d2-med-${n}-`);
    const ids = ['fake/gen', 'fake/judge', 'fake/ref', ...Array.from({ length: k }, (_, i) => `fake/c${i + 1}`)];
    const fake = fakeOpenRouter({ catalog: ids.map((id) => catalogItem(id, 1e-3, 1e-3)), chat: () => ({ text: 'ok' }) });
    gatewayAnterior = setDefaultGateway(createGateway({ fetch: fake.fetch, sleep: noSleep }));
    const customStages = Array.from({ length: n }, (_, i) => ({
      question: `Pergunta ${i}: qual o procedimento?`,
      productContext: 'Contexto de teste com informação suficiente para responder.',
      maxTokens: 200,
      rubric: 'Deve responder de forma objetiva.',
      expected: 'ok',
      labelSet: ['ok', 'falha'],
      origin: 'import' as const,
    }));
    const cfg = {
      mode: 'compare',
      theme: 'medicao D2',
      stages: n,
      datagenModelId: 'fake/gen',
      judgeModelIds: ['fake/judge'],
      referenceModelId: 'fake/ref',
      referenceJudging: true,
      competitorModelIds: Array.from({ length: k }, (_, i) => `fake/c${i + 1}`),
      duels: false,
      finalists: 0,
      concurrency: 32,
      timeoutMs: 60_000,
      customStages,
    } as unknown as RunConfig;
    const t0 = performance.now();
    const rec = await runNode(cfg, KEY, {});
    const ms = performance.now() - t0;
    const bytes = Buffer.byteLength(JSON.stringify(rec), 'utf-8');
    expect(rec.status).toBe('finished');
    expect(rec.config.stages).toBe(n);
    expect(rec.stages).toHaveLength(n);
    return { ms, bytes, rec, calls: fake.chatRequests().length };
  }

  it('n=400 × 7: tempo e record dentro dos limites registrados (e 2.400+ KB medidos)', async () => {
    const r = await medir(400, 7);
    // Tabela registrada no PR/teste (medida ~0,7 s e ~2,46 MB na máquina de dev):
    // n=400×7 → runMs≈700, record≈2.460.851 B, chamadas 3.200 (400 refs + 2.800 comp).
    expect(r.ms).toBeLessThan(MEDICAO.limites.n400.ms);
    expect(r.bytes).toBeLessThan(MEDICAO.limites.n400.bytes);
    expect(r.calls).toBe(400 + 400 * 7);
    expect(r.rec.config.sampling).toBeUndefined(); // customStages pinado não estampa maxScenarios
    expect(r.rec.stages.filter((s) => s.judge).length).toBe(400);
  }, 120_000);

  it('n=1000 × 7: passa nos limites (teto segue 5.000 até a D3 medir o armazenamento)', async () => {
    const r = await medir(1000, 7);
    // Medido ~2,0 s e ~5,82 MB; 8.000 chamadas. Abaixo dos limites de 30 s/8 MB,
    // o teto absoluto da D2 permanece 5.000 (a D3 decide o teto sustentável).
    expect(r.ms).toBeLessThan(MEDICAO.limites.n1000.ms);
    expect(r.bytes).toBeLessThan(MEDICAO.limites.n1000.bytes);
    expect(r.calls).toBe(1000 + 1000 * 7);
    expect(r.rec.stages.filter((s) => s.judge).length).toBe(1000);
  }, 180_000);
});
