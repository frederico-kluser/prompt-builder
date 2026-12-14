// E5 — OURO PARCIAL (PPI++) ponta a ponta: biblioteca + CLI (`compare`/`train`)
// + orquestrador com gateway falso (nenhuma rede/LLM real).
//
// Cenários e critérios cobertos:
//   • cenário 5 — `library gold sample -n 100 --seed 7` duas vezes devolve os
//     mesmos ids e grava o sorteio + `goldSampling: 'random'` no perfil;
//   • cenário 6 — biblioteca 300 itens / 60 com ouro + `estimator: 'ppi'` no
//     `compare --dry-run`: aceita os 300, cobra juiz nos 240 sem ouro e sombra
//     pipeline nos 60 (não gasta nada);
//   • cenário 7 — a MESMA biblioteca sem o campo: recusa os sem gabarito como
//     hoje (`config.scenarios_not_anchored`, exit 3);
//   • `train` + `estimator: 'ppi'` = exit 3 (`config.estimator_training_only`);
//   • run real (50 itens: 40 com ouro aleatório + 10 sem): sombra pipeline só
//     nos 40 com ouro (gabarito de IA), fase 1.5 só nos 10 sem ouro, bloco
//     `ppi` no record e no `--json` com clássica/corrigida/λ/n/N/ganho/acerto;
//   • ouro `convenience`: run avisa explicitamente, NÃO paga sombra e o bloco
//     sai `disabled` (só a clássica);
//   • sem o campo: record não ganha `ppi`/`judgeAudit` e o config não muda.

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createGateway, setDefaultGateway, type OpenRouterGateway } from '../src/openrouter.js';
import { getDataDir, loadRun, setDataDir } from '../src/storage.js';
import { cmdRun } from '../src/cli/commands/run.js';
import { cmdLibrary } from '../src/cli/commands/library.js';
import { EXIT, resetOutputState, toCliError, type CliError } from '../src/cli/output.js';
import {
  getProfile,
  markGoldConvenience,
  sampleGold,
  saveItems,
  saveProfile,
} from '../src/library.js';
import { parseArenaConfig } from '../src/configFile.js';
import { parseRunConfig } from '../src/runConfigSchema.js';
import { catalogItem, fakeOpenRouter, noSleep, type FakeOpenRouterOptions } from './fakeOpenRouter.js';
import { candidateOf, pointwiseReply, questionOf } from './judgeReplies.js';
import type { LibraryItem } from '../src/engine/libraryCore.js';
import type { PpiBlock, RunConfig, RunRecord, Verdict } from '../src/types.js';

const KEY = 'sk-or-v1-fake-key-para-teste-e5-0000000000';
const CATALOGO = ['fake/gen', 'fake/judge', 'fake/ref', 'fake/a', 'fake/b'].map((id) => catalogItem(id, 1e-6, 1e-6));

const envSalvo: Record<string, string | undefined> = {};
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

let dirAnterior = '';
let gatewayAnterior: OpenRouterGateway | undefined;
beforeEach(() => {
  dirAnterior = getDataDir();
});
afterEach(() => {
  if (gatewayAnterior) setDefaultGateway(gatewayAnterior);
  gatewayAnterior = undefined;
  setDataDir(dirAnterior);
});

function novoDir(prefix: string): string {
  const d = mkdtempSync(path.join(tmpdir(), prefix));
  tmpDirs.push(d);
  setDataDir(d);
  return d;
}

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

/** Item de biblioteca SEM gabarito (E5: itens sem ouro só entram com `ppi`). */
function item(i: number, over: Partial<LibraryItem> = {}): LibraryItem {
  return {
    id: `e5-${String(i).padStart(4, '0')}`,
    title: `Cenário ${i}`,
    tier: i % 2 === 0 ? 'mft' : 'edge',
    dimensionTags: [i % 2 === 0 ? 'a' : 'b'],
    question: `Pergunta ${i}: qual o procedimento correto?`,
    productContext: 'Contexto de teste com informação suficiente para responder com segurança.',
    maxTokens: 120,
    rubric: 'Responder de forma objetiva e verificável.',
    origin: 'manual',
    createdAt: '2026-01-01T00:00:00.000Z',
    ...over,
  };
}

/** Biblioteca com N itens; com `gold` sorteia `n` ids e marca `expected` neles. */
async function biblioteca(
  profile: string,
  n: number,
  gold?: { n: number; seed: number },
): Promise<{ ids: string[]; goldIds: Set<string> }> {
  await saveProfile({ id: profile, name: profile });
  const base = Array.from({ length: n }, (_, i) => item(i));
  await saveItems(profile, base);
  if (!gold) return { ids: base.map((i) => i.id), goldIds: new Set() };
  const draw = await sampleGold(profile, gold);
  if (!draw.ok) throw new Error(draw.message);
  const goldSet = new Set(draw.ids);
  await saveItems(
    profile,
    base.map((it) =>
      goldSet.has(it.id) ? { ...it, expected: 'ok', labelSet: ['ok', 'falha'] } : it,
    ),
  );
  return { ids: base.map((i) => i.id), goldIds: goldSet };
}

function arenaCompare(profile: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    format: 'arena-config@1',
    mode: 'compare',
    theme: 'ouro parcial E5',
    models: { datagen: 'fake/gen', judges: ['fake/judge'], reference: 'fake/ref', competitors: ['fake/a', 'fake/b'] },
    scenarios: { from: 'library', profile },
    duels: false,
    finalists: 0,
    limits: { maxOutputTokens: 120, timeoutMs: 30_000, concurrency: 16 },
    judging: { engine: 'llm' },
    ...extra,
  };
}

function arquivo(dir: string, raw: Record<string, unknown>, nome = 'arena.json'): string {
  const f = path.join(dir, nome);
  writeFileSync(f, JSON.stringify(raw), 'utf-8');
  return f;
}

interface CliResultado {
  exit: number;
  stdout: string;
  stderr: string;
  json?: Record<string, unknown>;
  errorCode?: string;
  details?: unknown;
  fake: ReturnType<typeof fakeOpenRouter>;
}

/** Captura stdout/stderr + exit de uma chamada em processo. */
async function capturar(
  fn: (argv: string[]) => Promise<number>,
  argv: string[],
): Promise<{ exit: number; stdout: string; stderr: string; json?: Record<string, unknown>; err?: CliError }> {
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
  try {
    const exit = await fn(argv);
    const stdout = out.join('');
    let json: Record<string, unknown> | undefined;
    try {
      json = JSON.parse(stdout.trim().split('\n').at(-1) ?? '') as Record<string, unknown>;
    } catch {
      /* sem envelope */
    }
    return { exit, stdout, stderr: err.join(''), ...(json ? { json } : {}) };
  } catch (e) {
    const ce = toCliError(e);
    return {
      exit: ce.code,
      stdout: out.join(''),
      stderr: err.join(''),
      err: ce,
      json: { ok: false, error: { code: ce.errorCode, message: ce.message, hint: ce.hint ?? null, details: ce.details ?? null } },
    };
  } finally {
    so.mockRestore();
    se.mockRestore();
    resetOutputState();
  }
}

async function cliRun(
  dir: string,
  mode: 'compare' | 'variation' | 'training',
  argv: string[],
  fakeOpts: FakeOpenRouterOptions = {},
): Promise<CliResultado> {
  const fake = fakeOpenRouter({ catalog: CATALOGO, keyData: { label: 'fake', usage: 0, limit: null }, ...fakeOpts });
  gatewayAnterior = setDefaultGateway(createGateway({ fetch: fake.fetch, sleep: noSleep }));
  try {
    const r = await capturar(
      (a) => cmdRun(mode, a),
      [...argv, '--data-dir', dir, '--key', KEY, '--json'],
    );
    const erro = r.json?.error as { code?: string } | undefined;
    return {
      exit: r.exit,
      stdout: r.stdout,
      stderr: r.stderr,
      ...(r.json ? { json: r.json } : {}),
      ...(erro?.code ? { errorCode: erro.code } : {}),
      ...(r.err?.details !== undefined ? { details: r.err.details } : {}),
      fake,
    };
  } finally {
    setDefaultGateway(gatewayAnterior);
    gatewayAnterior = undefined;
  }
}

async function cliLibrary(
  dir: string,
  argv: string[],
): Promise<{ exit: number; stdout: string; stderr: string; json?: Record<string, unknown>; errorCode?: string }> {
  const r = await capturar((a) => cmdLibrary(a), [...argv, '--data-dir', dir, '--json']);
  const erro = r.json?.error as { code?: string } | undefined;
  return { exit: r.exit, stdout: r.stdout, stderr: r.stderr, ...(r.json ? { json: r.json } : {}), ...(erro?.code ? { errorCode: erro.code } : {}) };
}

async function ultimoRun(dir: string): Promise<RunRecord> {
  const runsDir = path.join(dir, 'runs');
  const arqs = readdirSync(runsDir).filter((f) => f.endsWith('.json') && !f.includes('journal'));
  const recs = arqs.map(
    (f) => JSON.parse(readFileSync(path.join(runsDir, f), 'utf-8')) as { id: string; startedAt?: string },
  );
  recs.sort((a, b) => String(b.startedAt).localeCompare(String(a.startedAt)));
  if (!recs[0]) throw new Error('nenhum record de run gravado');
  setDataDir(dir);
  const rec = await loadRun(recs[0].id);
  if (!rec) throw new Error(`record ${recs[0].id} não reabriu`);
  return rec;
}

// ===========================================================================
// Cenário 5 — `library gold sample -n N --seed S` é determinístico e gravado
// ===========================================================================

describe('E5 cenário 5 — `library gold sample` determinístico e gravado no perfil', () => {
  it('-n 100 --seed 7 duas vezes → mesmos ids; perfil fica goldSampling random + sorteio', async () => {
    const dir = novoDir('pb-e5-gold-');
    await saveProfile({ id: 'g5', name: 'g5' });
    await saveItems('g5', Array.from({ length: 150 }, (_, i) => item(i)));

    const r1 = await cliLibrary(dir, ['gold', 'sample', '--profile', 'g5', '-n', '100', '--seed', '7']);
    expect(r1.exit, r1.stderr).toBe(EXIT.OK);
    const d1 = r1.json!.data as { ids: string[]; n: number; seed: number; sampling: string };
    expect(d1.n).toBe(100);
    expect(d1.seed).toBe(7);
    expect(d1.sampling).toBe('random');
    expect(d1.ids).toHaveLength(100);

    const r2 = await cliLibrary(dir, ['gold', 'sample', '--profile', 'g5', '-n', '100', '--seed', '7']);
    expect(r2.exit, r2.stderr).toBe(EXIT.OK);
    const d2 = r2.json!.data as { ids: string[] };
    expect(d2.ids).toEqual(d1.ids);

    // Outra seed ⇒ outro sorteio (não é "primeiros N").
    const r3 = await cliLibrary(dir, ['gold', 'sample', '--profile', 'g5', '-n', '100', '--seed', '8']);
    expect(r3.exit, r3.stderr).toBe(EXIT.OK);
    const d3 = r3.json!.data as { ids: string[] };
    expect(d3.ids).not.toEqual(d1.ids);

    // O sorteio é GRAVADO no perfil (não só devolvido).
    const perfil = await getProfile('g5');
    expect(perfil?.goldSampling).toBe('random');
    expect(perfil?.goldSample?.sampling).toBe('random');
    expect(perfil?.goldSample?.n).toBe(100);
    expect(perfil?.goldSample?.seed).toBe(8);
    expect(perfil?.goldSample?.ids).toEqual(d3.ids);
    // A mesma seed, chamada de novo, reproduz exatamente o sorteio da seed 7.
    const perfilDepois7 = await sampleGold('g5', { n: 100, seed: 7 });
    expect(perfilDepois7.ok && perfilDepois7.ids).toEqual(d1.ids);

    // `show` inspeciona origem/sorteio/itens com ouro.
    const show = await cliLibrary(dir, ['gold', 'show', '--profile', 'g5']);
    expect(show.exit, show.stderr).toBe(EXIT.OK);
    const st = show.json!.data as { goldSampling: string; sampledIds: string[]; goldIds: string[]; items: number };
    expect(st.goldSampling).toBe('random');
    expect(st.sampledIds).toHaveLength(100);
    expect(st.goldIds).toEqual([]);
    expect(st.items).toBe(150);

    // `mark --sampling convenience` limpa o sorteio e marca a origem.
    const mark = await cliLibrary(dir, ['gold', 'mark', '--profile', 'g5', '--sampling', 'convenience']);
    expect(mark.exit, mark.stderr).toBe(EXIT.OK);
    const pConv = await getProfile('g5');
    expect(pConv?.goldSampling).toBe('convenience');
    expect(pConv?.goldSample).toBeUndefined();
  });

  it('uso inválido: sem --seed / -n maior que os itens → recusa clara; nada gravado', async () => {
    const dir = novoDir('pb-e5-gold-bad-');
    await saveProfile({ id: 'g5b', name: 'g5b' });
    await saveItems('g5b', Array.from({ length: 5 }, (_, i) => item(i)));
    const semSeed = await cliLibrary(dir, ['gold', 'sample', '--profile', 'g5b', '-n', '2']);
    expect(semSeed.exit).toBe(EXIT.USAGE);
    expect(semSeed.errorCode).toBe('usage.missing_flag');
    const grande = await cliLibrary(dir, ['gold', 'sample', '--profile', 'g5b', '-n', '9', '--seed', '1']);
    expect(grande.exit).toBe(EXIT.CONFIG);
    expect(grande.errorCode).toBe('library.gold_invalid_size');
    expect((await getProfile('g5b'))?.goldSampling).toBeUndefined();
  });
});

// ===========================================================================
// Cenários 6 e 7 — `compare --dry-run` com 300 itens / 60 ouro
// ===========================================================================

describe('E5 cenário 6 — 300 itens (60 com ouro) + estimator ppi no compare --dry-run', () => {
  it('aceita os 300; juiz cobrado nos 240 sem ouro e sombra pipeline nos 60; nada é gasto', async () => {
    const dir = novoDir('pb-e5-dry-ok-');
    const lib = await biblioteca('p300', 300, { n: 60, seed: 7 });
    // Juiz de decisão (default do produto) para o dry-run mostrar as chamadas
    // reais de juiz: 240 sem ouro × 2 competidores (+ 120 da sombra).
    const cfg = arquivo(dir, arenaCompare('p300', { sampling: { estimator: 'ppi' }, judging: { engine: 'decision' } }));
    const r = await cliRun(dir, 'compare', ['--config', cfg, '--budget', '20', '--dry-run']);
    expect(r.exit, `${r.errorCode ?? ''} ${r.stderr.slice(-400)}`).toBe(EXIT.OK);
    expect(r.fake.chatRequests()).toHaveLength(0); // dry-run não chama modelo

    const data = r.json!.data as {
      config: RunConfig;
      dryRun: boolean;
      wouldRefuse: unknown[];
      estimate: {
        byRole: Record<string, number>;
        assumptions: { stages: number; labeledStages: number; decisionCalls: number };
        shadow?: {
          mode: string;
          rate: number;
          cells: number;
          stages: number;
          calls: { judge: number; decision: number; panel: number; gabarito: number };
        };
      };
    };
    expect(data.dryRun).toBe(true);
    expect(data.wouldRefuse).toEqual([]);
    // Os 300 itens são aceitos (240 sem gabarito não derrubam a run com ppi).
    expect(data.config.customStages).toHaveLength(300);
    expect(data.config.customStages!.filter((s) => s.expected !== undefined)).toHaveLength(60);
    expect(data.config.stages).toBe(300);
    // Proveniência do ouro + sombra pipeline/1 + julgamento por referência nos sem ouro.
    expect(data.config.sampling?.estimator).toBe('ppi');
    expect(data.config.libraryGold).toMatchObject({ profile: 'p300', sampling: 'random' });
    expect(data.config.libraryGold?.sampledIds).toHaveLength(60);
    expect(data.config.decisionJudge).toMatchObject({ shadow: 'pipeline', shadowRate: 1 });
    expect(data.config.referenceJudging).toBe(true);

    // Sombra: 60 cenários × 2 competidores = 120 células; gabarito de IA nos 60.
    const shadow = data.estimate.shadow!;
    expect(shadow.mode).toBe('pipeline');
    expect(shadow.rate).toBe(1);
    expect(shadow.stages).toBe(60);
    expect(shadow.cells).toBe(120);
    expect(shadow.calls.gabarito).toBe(60);
    expect(shadow.calls.decision).toBe(120);
    // Juiz cobrado nos 240 SEM ouro: 240 × 2 = 480 células reais (+120 da sombra).
    expect(data.estimate.assumptions.stages).toBe(300);
    expect(data.estimate.assumptions.labeledStages).toBe(60);
    expect(data.estimate.assumptions.decisionCalls).toBe(480 + 120);
    expect(data.estimate.byRole.judge).toBeGreaterThan(0);
    expect(data.estimate.byRole.gabarito).toBeGreaterThan(0);

    // O sorteio gravado no perfil coincide com o entregue ao config.
    const perfil = await getProfile('p300');
    expect(data.config.libraryGold?.sampledIds).toEqual(perfil?.goldSample?.ids);
    expect(lib.goldIds.size).toBe(60);
  }, 120_000);

  it('cenário 7 — a MESMA biblioteca SEM o campo: recusa os sem gabarito como hoje (exit 3)', async () => {
    const dir = novoDir('pb-e5-dry-refuse-');
    const lib = await biblioteca('p300b', 300, { n: 60, seed: 7 });
    const cfg = arquivo(dir, arenaCompare('p300b'));
    const r = await cliRun(dir, 'compare', ['--config', cfg, '--budget', '5', '--dry-run']);
    expect(r.exit).toBe(EXIT.CONFIG);
    expect(r.errorCode).toBe('config.scenarios_not_anchored');
    expect(r.fake.chatRequests()).toHaveLength(0);
    const msg = String(((r.json?.error as { message?: string } | undefined)?.message) ?? r.stderr);
    // Cita ids dos itens sem gabarito (não os 60 com ouro).
    const semOuro = [...lib.ids].filter((id) => !lib.goldIds.has(id));
    expect(msg).toContain(semOuro[0]!);
    expect(msg).not.toContain([...lib.goldIds][0]!);
  }, 120_000);
});

// ===========================================================================
// `train` + `estimator: 'ppi'` → exit 3
// ===========================================================================

describe('E5 — `vary` aceita `estimator: "ppi"` (só compare/vary)', () => {
  it('arena-config@1 e RunConfig cru de variação aceitam ppi no parser', () => {
    const arena = parseArenaConfig({
      format: 'arena-config@1',
      mode: 'variation',
      theme: 'vary E5',
      stages: 3,
      prompt: { text: 'Você é um assistente.' },
      variation: { techniques: ['cot', 'format'] },
      models: { datagen: 'fake/gen', judges: ['fake/judge'], reference: 'fake/ref', contestant: 'fake/a' },
      sampling: { estimator: 'ppi' },
    });
    expect(arena.ok, arena.ok ? '' : arena.error).toBe(true);
    if (arena.ok) expect(arena.config.sampling?.estimator).toBe('ppi');
    const run = parseRunConfig({
      mode: 'variation',
      theme: 'vary E5',
      stages: 3,
      datagenModelId: 'fake/gen',
      judgeModelIds: ['fake/judge'],
      referenceModelId: 'fake/ref',
      contestantModelId: 'fake/a',
      basePrompt: 'Você é um assistente.',
      techniqueIds: ['cot', 'format'],
      sampling: { estimator: 'ppi' },
    });
    expect(run.ok, run.ok ? '' : run.error).toBe(true);
    if (run.ok) {
      expect(run.config.sampling?.estimator).toBe('ppi');
      expect(run.config.mode).toBe('variation');
    }
  });
});

describe('E5 — `train` com `estimator: "ppi"` é recusado (exit 3)', () => {
  it('config de treino com ppi → exit 3 config.estimator_training_only, nada executado', async () => {
    const dir = novoDir('pb-e5-train-');
    const file = arquivo(
      dir,
      {
        format: 'arena-config@1',
        mode: 'training',
        theme: 'treino E5',
        stages: 20,
        prompt: { text: 'Você é um assistente.' },
        variation: { techniques: ['cot', 'format'] },
        models: { datagen: 'fake/gen', judges: ['fake/judge'], reference: 'fake/ref', contestant: 'fake/a' },
        sampling: { estimator: 'ppi' },
      },
      'treino.json',
    );
    const r = await cliRun(dir, 'training', ['--config', file, '--budget', '5', '--dry-run']);
    expect(r.exit).toBe(EXIT.CONFIG);
    expect(r.errorCode).toBe('config.estimator_training_only');
    const msg = String(((r.json?.error as { message?: string } | undefined)?.message) ?? r.stderr);
    expect(msg).toMatch(/ppi/u);
    expect(msg).toMatch(/training|treino/u);
    expect(r.fake.chatRequests()).toHaveLength(0);
  });
});

// ===========================================================================
// Run REAL com gateway falso — bloco `ppi` ok no record e no `--json`
// ===========================================================================

interface FakeRunOpts {
  goldIds: Set<string>;
  wrongIds?: Set<string>;
}

/** Gateway falso do run E5: competidores por cenário, gabarito 'ok' de IA e juiz
 * pointwise com 10% de erro nos 4 cenários escolhidos (só no ouro). */
function fakePpi(opts: FakeRunOpts): FakeOpenRouterOptions {
  const qIndex = (text: string): number | undefined => {
    const m = /Pergunta (\d+):/u.exec(text);
    return m ? Number(m[1]) : undefined;
  };
  const idDe = (i: number | undefined): string | undefined =>
    i === undefined ? undefined : `e5-${String(i).padStart(4, '0')}`;
  return {
    catalog: CATALOGO,
    keyData: { label: 'fake', usage: 0, limit: null },
    chat: (req) => {
      const usage = { prompt_tokens: 10, completion_tokens: 5, cost: 0.00001 };
      if (req.model === 'fake/ref') return { text: 'ok', usage };
      if (req.model === 'fake/a' || req.model === 'fake/b') {
        const idx = qIndex(req.user);
        const ok = req.model === 'fake/a' ? (idx! % 2 === 0) : (idx! % 3 !== 0);
        return { text: ok ? 'ok' : 'falha', usage };
      }
      if (req.model === 'fake/judge') {
        const q = questionOf({ user: req.user });
        const cand = (candidateOf({ user: req.user }) ?? '').trim().toLowerCase();
        const id = idDe(qIndex(q));
        // Cenários "ruins": o juiz erra de propósito (parcial ≠ resolve/nao).
        if (id !== undefined && opts.goldIds.has(id) && opts.wrongIds?.has(id)) {
          return { text: pointwiseReply({ user: req.user }, 'parcial', 'fake-erro'), usage };
        }
        const verdict: Verdict = cand === 'ok' ? 'resolve' : 'nao';
        return { text: pointwiseReply({ user: req.user }, verdict, 'fake'), usage };
      }
      return { text: 'ok', usage };
    },
  };
}

describe('E5 — run compare real com ppi: bloco no record/--json, sombra só no ouro, gabarito de IA reusado e referência humana ignorada', () => {
  it('40 com ouro aleatório + 10 sem ouro: status ok, n=40/N=50, acerto 0,90, clássica/corrigida/λ/ganho', async () => {
    const dir = novoDir('pb-e5-real-');
    const lib = await biblioteca('real', 50, { n: 40, seed: 7 });
    const goldIds = lib.goldIds;
    const goldOrdenados = [...goldIds].sort();
    // 10 dos 40 com ouro trazem REFERÊNCIA HUMANA; os outros 30 só têm o
    // rótulo (`expected`). A sombra tem de usar gabarito de IA nos 40: reusa o
    // da fase 1.5 nos 30 (não paga de novo) e GERA gabarito de IA nos 10 mesmo
    // com a referência humana presente (o mesmo procedimento dos sem ouro).
    const humanRefGold = new Set(goldOrdenados.slice(0, 10));
    const wrongIds = new Set(goldOrdenados.slice(10, 14)); // 4 cenários × 2 competidores = 8 erros
    await saveItems(
      'real',
      Array.from({ length: 50 }, (_, i) => {
        const base = item(i);
        if (!goldIds.has(base.id)) return base;
        return {
          ...base,
          expected: 'ok',
          labelSet: ['ok', 'falha'],
          ...(humanRefGold.has(base.id) ? { reference: `Resposta humana de referência ${i}.` } : {}),
        };
      }),
    );
    const cfg = arquivo(dir, arenaCompare('real', { sampling: { estimator: 'ppi' } }));
    const r = await cliRun(dir, 'compare', ['--config', cfg, '--budget', '5', '--yes'], fakePpi({ goldIds, wrongIds }));
    expect(r.exit, `${r.errorCode ?? ''} ${r.stderr.slice(-500)}`).toBe(EXIT.OK);

    const rec = await ultimoRun(dir);
    expect(rec.status).toBe('finished');
    expect(rec.stages).toHaveLength(50);
    // Config: ouro de biblioteca + sombra ligada pelo estimador.
    expect(rec.config.sampling?.estimator).toBe('ppi');
    expect(rec.config.libraryGold).toMatchObject({ profile: 'real', sampling: 'random' });
    expect(rec.config.libraryGold?.sampledIds).toEqual([...goldIds].sort());
    expect(rec.config.decisionJudge).toMatchObject({ shadow: 'pipeline', shadowRate: 1 });
    expect(rec.config.referenceJudging).toBe(true);

    const ppi = rec.ppi as PpiBlock | undefined;
    expect(ppi, 'record deveria ter o bloco ppi').toBeDefined();
    expect(ppi!.estimator).toBe('ppi');
    expect(ppi!.status).toBe('ok');
    expect(ppi!.goldSampling).toBe('random');
    expect(ppi!.n).toBe(40);
    expect(ppi!.N).toBe(50); // 40 com ouro + 10 sem (todos entram em N)
    expect(ppi!.judgeAccuracy).toBeCloseTo(0.9, 4);
    expect(ppi!.minJudgeAccuracy).toBe(0.85);
    expect(ppi!.minLabeled).toBe(30);
    expect(ppi!.contestants).toHaveLength(2);
    for (const c of ppi!.contestants) {
      expect(c.n).toBe(40);
      expect(c.N).toBe(50);
      expect(c.corrected).toBeDefined();
      expect(c.correctedInterval).toBeDefined();
      expect(c.lambda).toBeDefined();
      expect(c.effectiveN).toBeDefined();
      expect(c.sampleGain).toBeDefined();
      expect(c.judgeOnly).toBeDefined();
      expect(c.classicInterval.low).toBeLessThanOrEqual(c.classic);
      expect(c.classicInterval.high).toBeGreaterThanOrEqual(c.classic);
    }
    expect(ppi!.pairs).toHaveLength(1);
    expect(ppi!.pairs![0]).toMatchObject({ a: 'fake/a', b: 'fake/b', n: 40, N: 50 });

    // A clássica é a média de Y (ground-truth) nos cenários com ouro.
    for (const c of ppi!.contestants) {
      const ys: number[] = [];
      for (const st of rec.stages) {
        if (st.spec?.expected === undefined) continue;
        const v = st.referenceJudge?.verdictByContestant?.[c.id] ?? st.judge?.verdictByContestant?.[c.id];
        if (v !== undefined) ys.push(v === 'resolve' ? 1 : v === 'parcial' ? 0.5 : 0);
      }
      const media = (ys.reduce((s, v) => s + v, 0) / ys.length) * 100;
      expect(c.classic, c.id).toBeCloseTo(media, 1);
    }

    // Sombra: só os 40 com ouro (80 células), 72 acordos = 0,90. O gabarito de
    // IA é pago UMA vez: reusa o da fase 1.5 nos 30 itens só-rótulo e GERA
    // gabarito de IA nos 10 com referência humana (ignorada na sombra).
    const ja = rec.judgeAudit!;
    expect(ja.mode).toBe('pipeline');
    expect(ja.eligibleStages).toBe(40);
    expect(ja.eligibleCells).toBe(80);
    expect(ja.n).toBe(80);
    expect(ja.correct).toBe(72);
    expect(ja.agreement).toBe(0.9);
    expect(ja.calls.gabarito).toBe(10);
    expect(ja.calls.judge).toBe(80);
    expect(ja.truncated).toBe(false);

    // Fase 1.5: os 10 SEM ouro e os 30 COM ouro só-rótulo geram gabarito de IA;
    // os 10 COM ouro com referência humana passam intactos (a sombra gera o
    // gabarito de IA deles) — nada de gabarito duplicado.
    const comOuro = rec.stages.filter((s) => s.spec?.expected !== undefined);
    const semOuro = rec.stages.filter((s) => s.spec?.expected === undefined);
    expect(comOuro).toHaveLength(40);
    expect(semOuro).toHaveLength(10);
    const goldComRefHumana = comOuro.filter((s) => humanRefGold.has(s.spec!.id!));
    expect(goldComRefHumana).toHaveLength(10);
    expect(goldComRefHumana.every((s) => s.gabaritoCall === undefined && s.spec?.reference?.trim())).toBe(true);
    expect(comOuro.filter((s) => s.gabaritoCall !== undefined)).toHaveLength(30);
    expect(semOuro.every((s) => s.gabaritoCall !== undefined)).toBe(true);
    // O veredito REAL dos itens com ouro continua sendo ground-truth (a sombra
    // não toca placar/ranking).
    for (const st of comOuro) {
      expect(st.judge?.verdictSourceByContestant?.['fake/a']).toBe('ground-truth');
    }
    // O bloco ppi não altera o placar: judgeScoreByContestant continua lá.
    expect(rec.judgeScoreByContestant).toBeDefined();

    // `--json`: o MESMO bloco ppi no payload do resultado.
    const data = r.json!.data as { ppi?: PpiBlock; judgeScoreByContestant?: Record<string, number> };
    expect(data.ppi).toEqual(rec.ppi);
    expect(data.judgeScoreByContestant).toEqual(rec.judgeScoreByContestant);
  }, 180_000);

  it('ouro convenience: aviso explícito, NÃO paga sombra e o bloco sai disabled (só a clássica)', async () => {
    const dir = novoDir('pb-e5-conv-');
    const lib = await biblioteca('conv', 50, { n: 40, seed: 7 });
    const marcado = await markGoldConvenience('conv');
    expect(marcado.ok).toBe(true);
    const cfg = arquivo(dir, arenaCompare('conv', { sampling: { estimator: 'ppi' }, duels: false, finalists: 0 }));
    const r = await cliRun(dir, 'compare', ['--config', cfg, '--budget', '5', '--yes'], fakePpi({ goldIds: lib.goldIds }));
    expect(r.exit, `${r.errorCode ?? ''} ${r.stderr.slice(-500)}`).toBe(EXIT.OK);
    // Aviso explícito no stderr (e não só no JSON).
    expect(r.stderr).toMatch(/convenience/u);
    expect(r.stderr).toMatch(/PPI\+\+/u);

    const rec = await ultimoRun(dir);
    expect(rec.status).toBe('finished');
    // Sem sombra: o estimador está desligado; não se paga auditoria.
    expect(rec.judgeAudit).toBeUndefined();
    expect(rec.config.decisionJudge?.shadow).toBeUndefined();
    const ppi = rec.ppi as PpiBlock | undefined;
    expect(ppi).toBeDefined();
    expect(ppi!.status).toBe('disabled');
    expect(ppi!.goldSampling).toBe('convenience');
    expect(ppi!.reason).toMatch(/convenience/u);
    expect(ppi!.reason).toMatch(/library gold sample/u);
    expect(ppi!.n).toBe(40);
    expect(ppi!.N).toBe(50);
    expect(ppi!.judgeAccuracy).toBeNull();
    expect(ppi!.contestants).toHaveLength(2);
    for (const c of ppi!.contestants) {
      expect(typeof c.classic).toBe('number');
      expect(c.corrected).toBeUndefined();
      expect(c.lambda).toBeUndefined();
      expect(c.sampleGain).toBeUndefined();
    }
    expect(ppi!.pairs).toBeUndefined();
  }, 180_000);

  it('sem o campo: record não ganha ppi/judgeAudit e o config fica como hoje (regressão)', async () => {
    const dir = novoDir('pb-e5-semcampo-');
    // Todos com ouro (reference + expected): a biblioteca roda sem ppi como hoje.
    await saveProfile({ id: 'gold5', name: 'gold5' });
    await saveItems(
      'gold5',
      Array.from({ length: 5 }, (_, i) => ({
        ...item(i),
        reference: `Resposta de referência ${i}.`,
        expected: 'ok',
        labelSet: ['ok', 'falha'],
      })),
    );
    const cfg = arquivo(dir, arenaCompare('gold5'));
    const r = await cliRun(dir, 'compare', ['--config', cfg, '--budget', '5', '--yes']);
    expect(r.exit, `${r.errorCode ?? ''} ${r.stderr.slice(-500)}`).toBe(EXIT.OK);
    const rec = await ultimoRun(dir);
    expect(rec.status).toBe('finished');
    expect(rec.ppi).toBeUndefined();
    expect(rec.judgeAudit).toBeUndefined();
    expect(rec.config.sampling).toBeUndefined();
    expect(rec.config.libraryGold).toBeUndefined();
    expect(rec.config.decisionJudge?.shadow).toBeUndefined();
    expect(rec.config.referenceJudging).toBe(false);
    expect(rec.judgeScoreByContestant).toBeDefined();
    const data = r.json!.data as Record<string, unknown>;
    expect(data.ppi).toBeUndefined();
  }, 120_000);
});
