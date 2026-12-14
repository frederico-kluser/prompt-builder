// D4 — integração ponta a ponta: config/flag liberados, pré-voo (cenários 7 e
// 8), split pinado + livro-razão (cenários 1 e 3), `sessions show --json`,
// `library holdout rotate` (cenário 5), strict (cenário 4) e vazamento zero em
// lição/exemplo/dossiê (item 9). Sem rede/LLM real: `test/fakeOpenRouter.ts`.

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createGateway, setDefaultGateway, type OpenRouterGateway } from '../src/openrouter.js';
import { getDataDir, setDataDir } from '../src/storage.js';
import {
  saveItems,
  holdoutLedgerPath,
  holdoutSplitPath,
  listItems,
  readHoldoutLedger,
  readHoldoutSplit,
  appendHoldoutLedger,
} from '../src/library.js';
import { cmdRun } from '../src/cli/commands/run.js';
import { cmdLibrary } from '../src/cli/commands/library.js';
import { cmdSessions } from '../src/cli/commands/misc.js';
import { EXIT, resetOutputState, toCliError } from '../src/cli/output.js';
import { parseArenaConfig } from '../src/configFile.js';
import { parseRunConfig } from '../src/runConfigSchema.js';
import { configFromJson } from '../src/cli/commands/run.js';
import { catalogItem, fakeOpenRouter, noSleep, type FakeOpenRouterOptions } from './fakeOpenRouter.js';
import { resolveHoldoutPlan } from '../src/engine/holdoutPlan.js';
import { holdoutConfirmationText } from '../src/holdout.js';
import { sessionConfirmationText } from '../src/engine/sessionDecision.js';
import type { LibraryItem } from '../src/engine/libraryCore.js';

const KEY = 'sk-or-v1-fake-key-para-teste-0000000000';
const BASE = 'Você é um atendente de suporte cordial.';
const MODELOS = ['fake/gen', 'fake/judge', 'fake/ref', 'fake/a'];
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

function itens(n: number, prefix = 'it', extra: (i: number) => Partial<LibraryItem> = () => ({})): LibraryItem[] {
  return Array.from({ length: n }, (_, i) => ({
    id: `${prefix}-${String(i).padStart(4, '0')}`,
    title: `Cenário ${i}`,
    tier: i % 2 === 0 ? 'mft' : 'edge',
    dimensionTags: [i % 2 === 0 ? 'a' : 'b'],
    question: `Pergunta ${i} (${prefix}): qual o procedimento correto para o caso ${i * 7 + 3}?`,
    productContext: 'Contexto de teste com informação suficiente para responder com segurança.',
    maxTokens: 120,
    rubric: 'Responder de forma objetiva e verificável.',
    reference: 'Resposta de referência: siga o procedimento descrito no contexto e confirme os dados.',
    expected: 'ok',
    labelSet: ['ok', 'falha'],
    origin: 'manual',
    createdAt: '2026-01-01T00:00:00.000Z',
    ...extra(i),
  }));
}

/** Respostas falsas: reescritor devolve prompt válido; base erra; candidato acerta. */
function fakeTreino(req: { system: string }): { text: string; usage: { prompt_tokens: number; completion_tokens: number; cost: number } } {
  const usage = { prompt_tokens: 80, completion_tokens: 40, cost: 1e-4 };
  if (req.system.startsWith('Voce e um reescritor')) {
    return {
      text: 'Você é um atendente de suporte cordial, objetivo e preciso. Responda sempre de forma clara, direta e verificável ao cliente.',
      usage,
    };
  }
  if (req.system === BASE) {
    return { text: 'falha — resposta propositalmente errada do controle.', usage };
  }
  return { text: 'ok — resposta do candidato, objetiva e completa.', usage };
}

interface CliResultado {
  exit: number;
  stdout: string;
  stderr: string;
  message?: string;
  json?: Record<string, unknown>;
  errorCode?: string;
  details?: unknown;
}

async function cli(
  dir: string,
  fn: (argv: string[]) => Promise<number>,
  argv: string[],
  fakeOpts: FakeOpenRouterOptions = {},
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
  try {
    const exit = await fn([...argv, '--data-dir', dir, '--key', KEY, '--json']);
    const stdout = out.join('');
    let json: Record<string, unknown> | undefined;
    try {
      json = JSON.parse(stdout.trim().split('\n').at(-1) ?? '') as Record<string, unknown>;
    } catch {
      /* comando em texto/sem envelope */
    }
    return { exit, stdout, stderr: err.join(''), ...(json ? { json } : {}) };
  } catch (e) {
    const ce = toCliError(e);
    return {
      exit: ce.code,
      stdout: out.join(''),
      stderr: err.join(''),
      message: ce.message,
      errorCode: ce.errorCode,
      details: ce.details,
    };
  } finally {
    so.mockRestore();
    se.mockRestore();
    resetOutputState();
    setDefaultGateway(prev);
  }
}

function arquivo(dir: string, raw: Record<string, unknown>, nome = 'arena.json'): string {
  const f = path.join(dir, nome);
  writeFileSync(f, JSON.stringify(raw), 'utf-8');
  return f;
}

function configTreinoBiblioteca(profile: string, trainingExtra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    format: 'arena-config@1',
    mode: 'training',
    theme: 'D4 holdout',
    prompt: { text: BASE },
    models: {
      datagen: 'fake/gen',
      judges: ['fake/judge'],
      reference: 'fake/ref',
      contestant: 'fake/a',
      rewriter: 'fake/gen',
    },
    variation: { optimize: true, techniques: ['persona'] },
    training: { iterations: 2, holdoutRatio: 0.3, feedbackDriven: false, ...trainingExtra },
    scenarios: { from: 'library', profile },
    sampling: { maxScenarios: 500 },
    duels: false,
    finalists: 0,
    limits: { maxOutputTokens: 120, timeoutMs: 30_000, concurrency: 16 },
    judging: { reference: true, engine: 'llm' },
  };
}

async function rodarTreino(
  dir: string,
  cfgRaw: Record<string, unknown>,
  fakeOpts: FakeOpenRouterOptions = {},
): Promise<CliResultado> {
  const cfg = arquivo(dir, cfgRaw);
  return cli(dir, (a) => cmdRun('training', a), ['--config', cfg, '--budget', '5', '--yes'], {
    chat: (req) => fakeTreino(req as { system: string }),
    ...fakeOpts,
  });
}

// ---------------------------------------------------------------------------
// 1. Liberação do campo/flag (receita §6 regra 22)
// ---------------------------------------------------------------------------

describe('D4 — `training.holdout` e `--holdout-by` liberados pela receita', () => {
  it('arena-config e RunConfig aceitam o bloco; valores inválidos são recusados', () => {
    const arenaBase = {
      format: 'arena-config@1',
      mode: 'training',
      theme: 't',
      prompt: { text: 'p' },
      models: { datagen: 'a/g', judges: ['a/j'], reference: 'a/ref', contestant: 'a/c' },
      variation: { optimize: true, techniques: ['persona', 'cot'] },
      scenarios: [
        { id: 'c1', question: 'q1', productContext: 'ctx', observedAt: '2026-01-01' },
        { id: 'c2', question: 'q2', productContext: 'ctx', observedAt: '2026-01-02' },
      ],
      stages: 2,
      training: { iterations: 2, holdout: { pinned: false, by: 'date', maxLooks: 7, strict: true } },
    };
    const a = parseArenaConfig(arenaBase);
    expect(a.ok, a.ok ? '' : a.error).toBe(true);
    if (a.ok) expect(a.config.training?.holdout).toEqual({ pinned: false, by: 'date', maxLooks: 7, strict: true });

    const runBase = {
      mode: 'training',
      theme: 't',
      stages: 5,
      datagenModelId: 'a/g',
      judgeModelIds: ['a/j'],
      referenceModelId: 'a/ref',
      contestantModelId: 'a/c',
      basePrompt: 'Responda ao cliente.',
      techniqueIds: ['persona', 'cot'],
      iterations: 2,
      holdout: { pinned: false, by: 'hash' },
    };
    const r = parseRunConfig(runBase);
    expect(r.ok, r.ok ? '' : r.error).toBe(true);
    if (r.ok) expect(r.config.holdout).toEqual({ pinned: false, by: 'hash' });

    expect(parseRunConfig({ ...runBase, holdout: { by: 'ontem' } }).ok).toBe(false);
    expect(parseRunConfig({ ...runBase, holdout: { maxLooks: 0 } }).ok).toBe(false);
    expect(parseArenaConfig({ ...arenaBase, training: { holdout: { strict: 'sim' } } }).ok).toBe(false);
  });

  it('`--holdout-by` aparece no train --help e não em compare/vary', async () => {
    const help = await import('../src/cli/help.js');
    expect(help.renderCommandHelp('train')).toContain('--holdout-by');
    expect(help.renderCommandHelp('compare')).not.toContain('--holdout-by');
    expect(help.renderCommandHelp('vary')).not.toContain('--holdout-by');
  });

  it('config: `--holdout-by date` sobrescreve training.holdout.by; `--holdout-by ontem` = exit 2', async () => {
    const cfg = await configFromJson(
      {
        format: 'arena-config@1',
        mode: 'training',
        theme: 't',
        prompt: { text: 'p' },
        models: {
          datagen: 'a/g',
          judges: ['a/j'],
          reference: 'a/ref',
          contestant: 'a/c',
          rewriter: 'a/g',
        },
        variation: { optimize: true, techniques: ['persona', 'cot'] },
        training: { iterations: 2 },
        scenarios: [{ id: 'c1', question: 'q1', productContext: 'ctx', observedAt: '2026-01-01' }],
        stages: 1,
      },
      {},
      { holdoutBy: 'date' },
    );
    expect(cfg.holdout).toEqual({ by: 'date' });
    // flag inválida no caminho das flags → exit 2 (uso), nada gasto
    const { holdoutByFlag } = await import('../src/cli/commands/run.js');
    try {
      holdoutByFlag('ontem');
      throw new Error('deveria ter recusado');
    } catch (e) {
      expect((e as { code?: number }).code).toBe(EXIT.USAGE);
    }
    expect(holdoutByFlag('date')).toBe('date');
  });

  it('SPA (arenaForm): `training.holdout.*` classificado e round-trip pelo estado', async () => {
    const { ARENA_FIELD_HANDLING, applyArenaConfigToForm, defaultArenaFormState, exportArenaConfig } =
      await import('../web/src/arenaForm.js');
    for (const p of [
      'training.holdout.pinned',
      'training.holdout.by',
      'training.holdout.maxLooks',
      'training.holdout.strict',
      'scenarios[].observedAt',
    ]) {
      expect(ARENA_FIELD_HANDLING[p], p).toBeDefined();
    }
    const arena = {
      format: 'arena-config@1',
      mode: 'training',
      theme: 't',
      prompt: { text: 'p' },
      models: { datagen: 'a/g', judges: ['a/j'], reference: 'a/ref', contestant: 'a/c', rewriter: 'a/g' },
      variation: { optimize: true, techniques: ['persona', 'cot'] },
      scenarios: [{ id: 'c1', question: 'q1', productContext: 'ctx' }],
      stages: 1,
      training: { iterations: 2, holdout: { pinned: true, by: 'hash', maxLooks: 7, strict: true } },
    };
    const parsed = parseArenaConfig(arena);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    const { state } = applyArenaConfigToForm(defaultArenaFormState(), parsed.config, { raw: arena });
    expect(state.trainingHoldout).toEqual({ pinned: true, by: 'hash', maxLooks: 7, strict: true });
    const { config } = exportArenaConfig(state);
    expect((config.training as { holdout?: unknown }).holdout).toEqual({
      pinned: true,
      by: 'hash',
      maxLooks: 7,
      strict: true,
    });
  });
});

// ---------------------------------------------------------------------------
// 2. Cenários 7 e 8 — recusa no pré-voo (exit 3 com ids)
// ---------------------------------------------------------------------------

describe('D4 — pré-voo: `by:date` sem observedAt (cenário 7) e `pinned` sem id (cenário 8)', () => {
  it('cenário 8: pinned com cenários inline sem id → exit 3 "pinar exige cenários com id"', async () => {
    const dir = novoDir('pb-d4-inline-');
    const cfg = arquivo(dir, {
      mode: 'training',
      theme: 'D4',
      stages: 25,
      datagenModelId: 'fake/gen',
      judgeModelIds: ['fake/judge'],
      referenceModelId: 'fake/ref',
      contestantModelId: 'fake/a',
      iterations: 2,
      holdout: { pinned: true },
      customStages: Array.from({ length: 25 }, (_, i) => ({
        // sem id — o pinned exige id
        question: `Pergunta ${i}?`,
        productContext: 'ctx',
        maxTokens: 50,
        reference: 'ref',
      })),
      basePrompt: BASE,
    });
    const r = await cli(dir, (a) => cmdRun('training', a), ['--config', cfg, '--budget', '5', '--dry-run']);
    expect(r.exit).toBe(EXIT.CONFIG);
    expect(r.errorCode).toBe('holdout.pinned_requires_id');
    // a mensagem cita o problema e os cenários sem id
    const texto = `${r.message ?? ''}\n${r.stdout}\n${r.stderr}\n${JSON.stringify(r.details ?? '')}`;
    expect(texto).toMatch(/pinar exige cenários com id/u);
    expect(texto).toMatch(/#1|#25/u);
  });

  it('cenário 7: by:date com 5 itens sem observedAt → exit 3 citando os 5 ids', async () => {
    const dir = novoDir('pb-d4-date-');
    const itens5 = itens(30).map((it, i) => (i < 5 ? { ...it, observedAt: undefined } : { ...it, observedAt: `2026-02-${String(i + 1).padStart(2, '0')}` }));
    await saveItems('datada', itens5);
    const cfg = arquivo(dir, configTreinoBiblioteca('datada', { holdout: { by: 'date' } }));
    const r = await cli(dir, (a) => cmdRun('training', a), ['--config', cfg, '--budget', '5', '--dry-run']);
    expect(r.exit).toBe(EXIT.CONFIG);
    expect(r.errorCode).toBe('holdout.missing_observed_at');
    const texto = `${r.message ?? ''}\n${r.stdout}\n${r.stderr}\n${JSON.stringify(r.details ?? '')}`;
    for (let i = 0; i < 5; i++) expect(texto, `id ${i}`).toContain(`it-${String(i).padStart(4, '0')}`);
  });

  it('by:date com observedAt em todos: dry-run passa e o split usa o bloco mais recente', async () => {
    const dir = novoDir('pb-d4-date-ok-');
    const itensOk = itens(40).map((it, i) => ({
      ...it,
      observedAt: new Date(Date.UTC(2026, 0, 1 + i)).toISOString(),
    }));
    await saveItems('datadaok', itensOk);
    const cfg = arquivo(dir, configTreinoBiblioteca('datadaok', { holdout: { by: 'date' } }));
    const r = await cli(dir, (a) => cmdRun('training', a), ['--config', cfg, '--budget', '5', '--dry-run']);
    expect(r.exit, `${r.errorCode ?? ''} ${r.stderr.slice(-400)}`).toBe(EXIT.OK);
  });

  it('`--holdout-by date` com --config injeta training.holdout.by antes do parse (recusa sem datas)', async () => {
    const dir = novoDir('pb-d4-flag-date-');
    const semData = itens(30).map((it, i) => ({
      ...it,
      ...(i < 5 ? {} : { observedAt: `2026-03-${String(i + 1).padStart(2, '0')}` }),
    }));
    await saveItems('flagdate', semData);
    const cfgSem = arquivo(dir, configTreinoBiblioteca('flagdate'), 'sem-holdout.json');
    const r = await cli(dir, (a) => cmdRun('training', a), [
      '--config',
      cfgSem,
      '--holdout-by',
      'date',
      '--budget',
      '5',
      '--dry-run',
    ]);
    expect(r.exit).toBe(EXIT.CONFIG);
    expect(r.errorCode).toBe('holdout.missing_observed_at');
    const texto = `${r.message ?? ''}\n${r.stdout}\n${r.stderr}\n${JSON.stringify(r.details ?? '')}`;
    for (let i = 0; i < 5; i++) expect(texto, `id ${i}`).toContain(`it-${String(i).padStart(4, '0')}`);
    // Todas datadas → o dry-run passa (a flag chega ao motor).
    const dir2 = novoDir('pb-d4-flag-date-ok-');
    const todas = itens(30).map((it, i) => ({ ...it, observedAt: `2026-03-${String(i + 1).padStart(2, '0')}` }));
    await saveItems('flagdate2', todas);
    const cfgOk = arquivo(dir2, configTreinoBiblioteca('flagdate2'), 'sem-holdout.json');
    const ok = await cli(dir2, (a) => cmdRun('training', a), [
      '--config',
      cfgOk,
      '--holdout-by',
      'date',
      '--budget',
      '5',
      '--dry-run',
    ]);
    expect(ok.exit, `${ok.errorCode ?? ''} ${ok.stderr.slice(-400)}`).toBe(EXIT.OK);
  });
});

// ---------------------------------------------------------------------------
// 3. Split pinado + livro-razão + sessions show (cenários 1 e 3)
// ---------------------------------------------------------------------------

describe('D4 — treino com biblioteca: split pinado, item novo, ledger e sessions show', () => {
  it('primeira sessão grava holdout-split.json; 2ª (50 itens) mantém os 40 antigos e grava ledger', async () => {
    const dir = novoDir('pb-d4-train-');
    await saveItems('libd4', itens(40));
    const r1 = await rodarTreino(dir, configTreinoBiblioteca('libd4', { holdout: { pinned: true } }));
    expect(r1.exit, `${r1.errorCode ?? ''} ${r1.stderr.slice(-600)}`).toBe(EXIT.OK);

    // Split gravado no perfil: 40 ids, 12 holdout (0,3), estratificado.
    expect(existsSync(holdoutSplitPath('libd4'))).toBe(true);
    const split1 = (await readHoldoutSplit('libd4')).split!;
    expect(split1).toBeDefined();
    expect(Object.keys(split1.roles)).toHaveLength(40);
    const holdout1 = Object.entries(split1.roles).filter(([, r]) => r === 'holdout').map(([id]) => id);
    expect(holdout1).toHaveLength(12);

    // Ledger: 1 linha de consulta, com sessão, hash do campeão, n e p.
    const ledger1 = await readHoldoutLedger('libd4');
    expect(ledger1.entries).toHaveLength(1);
    const look1 = ledger1.entries[0]!;
    expect(look1.type).toBe('look');
    if (look1.type === 'look') {
      expect(look1.at).toMatch(/^\d{4}-\d{2}-\d{2}T/u);
      expect(look1.sessionId).toBeTruthy();
      expect(look1.championHash).toMatch(/^[0-9a-f]{64}$/u);
      expect(look1.n).toBe(12);
      expect(look1.looks).toBe(1);
      expect(look1.reused).toBe(false);
      expect(look1.pinned).toBe(true);
      expect(look1.pRequired).toBeCloseTo(0.05);
    }

    // Record da sessão: holdout.looks/pinned/pRequired/by; confirmation legível.
    const sessId = String((r1.json?.data as { sessionId?: string } | undefined)?.sessionId ?? '');
    expect(sessId).toBeTruthy();
    const show1 = await cli(dir, (a) => cmdSessions(a), ['show', sessId]);
    expect(show1.exit, `${show1.errorCode ?? ''} ${show1.stderr}`).toBe(EXIT.OK);
    const data1 = show1.json?.data as { session: { holdout?: Record<string, unknown> }; holdout?: Record<string, unknown>; holdoutUsage?: Record<string, unknown> };
    expect(data1.session.holdout).toMatchObject({ looks: 1, reused: false, pinned: true, by: 'hash', pRequired: 0.05, n: 12 });
    expect(data1.holdoutUsage).toMatchObject({ looks: 1, pRequired: 0.05, reused: false, pinned: true, by: 'hash' });

    // 2ª sessão: +10 itens novos. Os 40 antigos mantêm o papel; os novos
    // completam a proporção (50 × 0,3 = 15 → 3 novos no holdout).
    const novos = itens(10, 'nv', (i) => ({
      question: `Caso novo ${i} do lote ${i * 11 + 5}: qual procedimento adotar quando o pedido chega?`,
      productContext: `Contexto novo ${i} do lote de teste.`,
    }));
    await saveItems('libd4', [...(await listItems('libd4')), ...(novos)]);
    const r2 = await rodarTreino(dir, configTreinoBiblioteca('libd4', { holdout: { pinned: true } }));
    expect(r2.exit, `${r2.errorCode ?? ''} ${r2.stderr.slice(-600)}`).toBe(EXIT.OK);
    const split2 = (await readHoldoutSplit('libd4')).split!;
    for (const [id, role] of Object.entries(split1.roles)) expect(split2.roles[id], id).toBe(role);
    const holdout2 = Object.entries(split2.roles).filter(([, r]) => r === 'holdout').map(([id]) => id);
    expect(holdout2).toHaveLength(15);
    expect(holdout2.filter((id) => id.startsWith('nv-'))).toHaveLength(3);

    // Ledger: 2 linhas; a 2ª consulta é looks 2 (dentro de maxLooks 5).
    const ledger2 = await readHoldoutLedger('libd4');
    expect(ledger2.entries).toHaveLength(2);
    const look2 = ledger2.entries.filter((e) => e.type === 'look')[1]!;
    if (look2.type === 'look') {
      expect(look2.looks).toBe(2);
      expect(look2.reused).toBe(false);
      expect(look2.n).toBe(15);
    }
  }, 180_000);

  it('cenário 3: 6ª consulta com maxLooks 5 (sem strict) → record looks 6 e reused true', async () => {
    const dir = novoDir('pb-d4-looks6-');
    const itens40 = itens(40);
    await saveItems('lib6', itens40);
    // Split pinado já existente + 5 consultas anteriores no ledger.
    const plan = resolveHoldoutPlan(itens40 as never, { holdoutRatio: 0.3, holdout: { pinned: true } });
    writeFileSync(
      holdoutSplitPath('lib6'),
      JSON.stringify(
        {
          format: 'prompt-builder-holdout-split@1',
          profile: 'lib6',
          ratio: 0.3,
          by: 'hash',
          roles: plan.roles,
          epoch: 0,
          createdAt: '2026-01-01T00:00:00.000Z',
          updatedAt: '2026-01-01T00:00:00.000Z',
        },
        null,
        2,
      ),
      'utf-8',
    );
    const { ensurePrivateDataDir } = await import('../src/storage.js');
    await ensurePrivateDataDir(path.dirname(holdoutLedgerPath('lib6')));
    for (let i = 1; i <= 5; i++) {
      await appendHoldoutLedger('lib6', {
        type: 'look',
        at: `2026-01-0${i}T00:00:00.000Z`,
        sessionId: `s-${i}`,
        championHash: 'a'.repeat(64),
        n: 12,
        p: 0.001,
        result: 'validado',
        looks: i,
        pRequired: 0.05,
        reused: false,
        pinned: true,
        by: 'hash',
      });
    }
    const r = await rodarTreino(dir, configTreinoBiblioteca('lib6', { holdout: { pinned: true, maxLooks: 5 } }));
    expect(r.exit, `${r.errorCode ?? ''} ${r.stderr.slice(-600)}`).toBe(EXIT.OK);
    const sessId = String((r.json?.data as { sessionId?: string } | undefined)?.sessionId ?? '');
    const show = await cli(dir, (a) => cmdSessions(a), ['show', sessId]);
    const data = show.json?.data as { session: { holdout?: Record<string, unknown> }; holdoutUsage?: Record<string, unknown>; confirmation?: string };
    expect(data.session.holdout).toMatchObject({ looks: 6, reused: true, maxLooks: 5, pRequired: 0.05 });
    expect(data.holdoutUsage).toMatchObject({ looks: 6, reused: true, pRequired: 0.05 });
    // Confirmação deixa claro o reuso (não é "holdout intocado").
    expect(String(data.confirmation)).toMatch(/reusado|NÃO confirmado|REG REDIU|sem p/u);
    const ledger = await readHoldoutLedger('lib6');
    expect(ledger.entries.filter((e) => e.type === 'look')).toHaveLength(6);
    const ultimo = ledger.entries.filter((e) => e.type === 'look').at(-1)!;
    if (ultimo.type === 'look') expect(ultimo.looks).toBe(6);
  }, 180_000);
});

// ---------------------------------------------------------------------------
// 4. Cenário 4 — strict: 2ª consulta com p = 0,03 não valida (p exigido ≤ 0,01)
// ---------------------------------------------------------------------------

describe('D4 — strict: p exigido 0,05/maxLooks (cenário 4)', () => {
  it('decisão com strict e p=0,03 não valida; exige p ≤ 0,01', () => {
    const txt = holdoutConfirmationText(12, {
      pRequired: 0.01,
      maxLooks: 5,
      reused: false,
      outcome: { regressed: false, gainPp: 12, pValue: 0.03, pOrigin: 'holdout' },
    });
    expect(txt).not.toMatch(/\bvalidado\b/u);
    expect(txt).toMatch(/NÃO confirmado/u);
    expect(txt).toContain('exige p ≤ 0,01');
    expect(txt).toContain('strict');
    // Com p ≤ 0,01 valida, dizendo o p exigido.
    const ok = holdoutConfirmationText(12, {
      pRequired: 0.01,
      maxLooks: 5,
      outcome: { regressed: false, gainPp: 12, pValue: 0.005, pOrigin: 'holdout' },
    });
    expect(ok).toMatch(/\bvalidado\b/u);
    expect(ok).toContain('0,01');
  });

  it('sessionConfirmationText lê holdout.pRequired do record (sem strict = α 0,05 de hoje)', () => {
    const base = {
      holdout: { n: 12, gain: 12, regressed: false, pRequired: 0.01, looks: 2, reused: false, maxLooks: 5, strict: true },
      significance: { pValue: 0.03, pOrigin: 'holdout' as const },
      pairing: { source: 'holdout' as const },
    };
    const txt = sessionConfirmationText(base as never);
    expect(txt).not.toMatch(/\bvalidado\b/u);
    expect(txt).toContain('0,01');
    // Record antigo (sem pRequired) segue com α=0,05 e "validado".
    const antigo = sessionConfirmationText({
      holdout: { n: 12, gain: 12, regressed: false },
      significance: { pValue: 0.03, pOrigin: 'holdout' as const },
      pairing: { source: 'holdout' as const },
    } as never);
    expect(antigo).toMatch(/\bvalidado\b/u);
  });

  it('treino strict grava pRequired 0,01 e maxima de consultas no record', async () => {
    const dir = novoDir('pb-d4-strict-');
    await saveItems('libstrict', itens(40));
    const r = await rodarTreino(
      dir,
      configTreinoBiblioteca('libstrict', { holdout: { pinned: true, strict: true, maxLooks: 5 } }),
    );
    expect(r.exit, `${r.errorCode ?? ''} ${r.stderr.slice(-600)}`).toBe(EXIT.OK);
    const sessId = String((r.json?.data as { sessionId?: string } | undefined)?.sessionId ?? '');
    const show = await cli(dir, (a) => cmdSessions(a), ['show', sessId]);
    const data = show.json?.data as { session: { holdout?: Record<string, unknown> } };
    expect(data.session.holdout).toMatchObject({ pRequired: 0.01, strict: true, maxLooks: 5, looks: 1 });
  }, 180_000);
});

// ---------------------------------------------------------------------------
// 5. Cenário 5 — `library holdout rotate`
// ---------------------------------------------------------------------------

describe('D4 — `library holdout rotate` (cenário 5)', () => {
  it('sem itens livres → exit 3 com a contagem do que falta', async () => {
    const dir = novoDir('pb-d4-rotate-');
    const itens40 = itens(40);
    await saveItems('rot', itens40);
    const plan = resolveHoldoutPlan(itens40 as never, { holdoutRatio: 0.3, holdout: { pinned: true } });
    writeFileSync(
      holdoutSplitPath('rot'),
      JSON.stringify(
        { format: 'prompt-builder-holdout-split@1', profile: 'rot', ratio: 0.3, by: 'hash', roles: plan.roles, epoch: 0, createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z' },
        null,
        2,
      ),
      'utf-8',
    );
    const r = await cli(dir, (a) => cmdLibrary(a), ['holdout', 'rotate', '--profile', 'rot']);
    expect(r.exit).toBe(EXIT.CONFIG);
    expect(r.errorCode).toBe('library.holdout_no_free_items');
    const d = r.details as { free?: number; needed?: number; missing?: number } | undefined;
    expect(d).toMatchObject({ free: 0, needed: 12, missing: 12 });
    expect(`${r.message ?? ''}\n${r.stdout}\n${r.stderr}`).toContain('faltam 12');
  });

  it('com itens livres: holdout novo sai dos livres, antigo volta à seleção, consultas zeram', async () => {
    const dir = novoDir('pb-d4-rotate2-');
    const antigos = itens(40);
    const livres = itens(12, 'lv');
    await saveItems('rot2', [...antigos, ...livres]);
    const plan = resolveHoldoutPlan(antigos as never, { holdoutRatio: 0.3, holdout: { pinned: true } });
    writeFileSync(
      holdoutSplitPath('rot2'),
      JSON.stringify(
        { format: 'prompt-builder-holdout-split@1', profile: 'rot2', ratio: 0.3, by: 'hash', roles: plan.roles, epoch: 0, createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z' },
        null,
        2,
      ),
      'utf-8',
    );
    await appendHoldoutLedger('rot2', {
      type: 'look',
      at: '2026-01-02T00:00:00.000Z',
      sessionId: 's1',
      championHash: 'h',
      n: 12,
      p: 0.001,
      result: 'validado',
      looks: 3,
      pRequired: 0.05,
      reused: false,
      pinned: true,
      by: 'hash',
    });
    const r = await cli(dir, (a) => cmdLibrary(a), ['holdout', 'rotate', '--profile', 'rot2']);
    expect(r.exit, `${r.errorCode ?? ''} ${r.stderr}`).toBe(EXIT.OK);
    const data = r.json?.data as { holdoutIds: string[]; demotedIds: string[]; epoch: number; remainingFreeIds: string[] };
    expect(data.epoch).toBe(1);
    expect(data.holdoutIds).toHaveLength(12);
    for (const id of data.holdoutIds) expect(id.startsWith('lv-')).toBe(true);
    expect(data.demotedIds).toHaveLength(12);
    expect(data.remainingFreeIds).toEqual([]);
    // Split e ledger atualizados.
    const split = (await readHoldoutSplit('rot2')).split!;
    expect(split.epoch).toBe(1);
    for (const id of data.holdoutIds) expect(split.roles[id]).toBe('holdout');
    for (const id of data.demotedIds) expect(split.roles[id]).toBe('selection');
    const ledger = await readHoldoutLedger('rot2');
    expect(ledger.entries.at(-1)?.type).toBe('rotate');
    // Append-only: a consulta anterior continua lá (não truncou).
    expect(ledger.entries).toHaveLength(2);
    expect(ledger.entries[0]!.type).toBe('look');
    // `holdout show` inspeciona o estado (consultas desde a última rotação = 0).
    const show = await cli(dir, (a) => cmdLibrary(a), ['holdout', 'show', '--profile', 'rot2']);
    expect(show.exit).toBe(EXIT.OK);
    expect((show.json?.data as { split?: { epoch?: number } }).split?.epoch).toBe(1);
  });

  it('livro-razão resiste a duas sessões simultâneas (append-only, duas linhas íntegras)', async () => {
    const dir = novoDir('pb-d4-conc-');
    await saveItems('conc', itens(20));
    await Promise.all([
      appendHoldoutLedger('conc', {
        type: 'look',
        at: '2026-01-01T00:00:00.000Z',
        sessionId: 's-a',
        championHash: 'a'.repeat(64),
        n: 10,
        p: 0.01,
        result: 'validado',
        looks: 1,
        pRequired: 0.05,
        reused: false,
        pinned: true,
        by: 'hash',
      }),
      appendHoldoutLedger('conc', {
        type: 'look',
        at: '2026-01-01T00:00:01.000Z',
        sessionId: 's-b',
        championHash: 'b'.repeat(64),
        n: 10,
        p: 0.02,
        result: 'nao-confirmado',
        looks: 1,
        pRequired: 0.05,
        reused: false,
        pinned: true,
        by: 'hash',
      }),
    ]);
    const lido = await readHoldoutLedger('conc');
    expect(lido.errors).toEqual([]);
    expect(lido.entries).toHaveLength(2);
    expect(new Set(lido.entries.map((e) => (e.type === 'look' ? e.sessionId : '')))).toEqual(new Set(['s-a', 's-b']));
    const bruto = readFileSync(holdoutLedgerPath('conc'), 'utf-8').trim().split('\n');
    expect(bruto).toHaveLength(2);
    for (const linha of bruto) expect(() => JSON.parse(linha)).not.toThrow();
  });
});

// ---------------------------------------------------------------------------
// 6. Vazamento zero (item 9): holdout nunca em lição, exemplo ou dossiê
// ---------------------------------------------------------------------------

describe('D4 — vazamento zero: item de holdout não aparece em lição/exemplo/dossiê', () => {
  it('sessão pinada com 40+ itens: nenhuma pergunta de holdout vai para o reescritor', async () => {
    const dir = novoDir('pb-d4-leak-');
    const itens45 = itens(45);
    await saveItems('leak', itens45);
    const reqs: { system: string; user: string; all: string }[] = [];
    const r = await rodarTreino(dir, configTreinoBiblioteca('leak', { holdout: { pinned: true } }), {
      chat: (req) => {
        const rec = req as unknown as { system?: string; user?: string; messages?: { role: string; content: string }[] };
        const all = JSON.stringify(rec);
        reqs.push({ system: String(rec.system ?? ''), user: String(rec.user ?? ''), all });
        return fakeTreino({ system: String(rec.system ?? '') });
      },
    });
    expect(r.exit, `${r.errorCode ?? ''} ${r.stderr.slice(-600)}`).toBe(EXIT.OK);
    const split = (await readHoldoutSplit('leak')).split!;
    const holdoutIds = new Set(Object.entries(split.roles).filter(([, v]) => v === 'holdout').map(([id]) => id));
    expect(holdoutIds.size).toBeGreaterThanOrEqual(10);
    const holdoutItens = itens45.filter((it) => holdoutIds.has(it.id));
    const rewriter = reqs.filter((q) => q.system.startsWith('Voce e um reescritor'));
    expect(rewriter.length).toBeGreaterThan(0);
    for (const q of rewriter) {
      for (const it of holdoutItens) {
        expect(q.all, `holdout ${it.id} vazou no reescritor`).not.toContain(it.question);
      }
    }
    // A seleção pinada não contém holdout; itens rotulados de treino também não.
    const sessId = String((r.json?.data as { sessionId?: string } | undefined)?.sessionId ?? '');
    const show = await cli(dir, (a) => cmdSessions(a), ['show', sessId]);
    const sess = (show.json?.data as { session?: { pinnedStages?: { id?: string }[] } }).session;
    const pinnedIds = new Set((sess?.pinnedStages ?? []).map((s) => s.id));
    for (const id of holdoutIds) expect(pinnedIds.has(id)).toBe(false);
  }, 180_000);
});
