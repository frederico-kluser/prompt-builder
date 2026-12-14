// F3 — comando `noise` e integração com `estimate` (cli-noise):
//  1. `noise --dry-run` não gasta e mostra custo + nº de chamadas;
//  2. perfil medido (40 pares/3 trocas → 7,5% Wilson; σd à mão) e o `estimate`
//     passa a usar σd medido com origem `measured` e data;
//  3. perfil de outro modelo/temperatura/contrato do juiz é ignorado → fallback;
//  4. `noise` sem `--budget` fora de TTY → exit 2, nada gasto;
//  5. orçamento estourado no meio → exit 7 e NENHUM perfil parcial gravado;
//  6. perfil com menos de 5 pares → `estimate.pilot_unusable` (exit 3);
//  7. perfil implícito por histórico de sessões → origem `history` + data.
//
// Zero rede: gateway falso (`test/fakeOpenRouter.ts`) e `--data-dir` temporário.

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createGateway, setDefaultGateway, type OpenRouterGateway } from '../src/openrouter.js';
import { catalogItem, fakeOpenRouter, noSleep, type FakeChatReply, type FakeOpenRouterOptions } from './fakeOpenRouter.js';
import { cmdNoise } from '../src/cli/commands/noise.js';
import { cmdEstimate } from '../src/cli/commands/misc.js';
import { cmdRun } from '../src/cli/commands/run.js';
import { EXIT, resetOutputState, toCliError } from '../src/cli/output.js';
import { parseRunConfig } from '../src/runConfigSchema.js';
import {
  makeNoiseKey,
  makeNoiseProfile,
  measureNoiseFromPairs,
  noiseKeyPartsForConfig,
  noiseProfileKeyForConfig,
  type NoiseProfile,
} from '../src/engine/noiseProfile.js';
import { getDataDir, setDataDir } from '../src/storage.js';
import { upperSigmaFromSample } from '../src/stats.js';
import type { RunConfig, StageSpec, Verdict } from '../src/types.js';

const FAKE_KEY = `sk-or-v1-${'c'.repeat(48)}`;

/** Catálogo de trabalho: preços minúsculos para o pré-voo nunca estourar por engano. */
const CATALOG = [
  catalogItem('fake/a', 1e-9, 1e-9),
  catalogItem('fake/b', 1e-9, 1e-9),
  catalogItem('fake/judge', 1e-9, 1e-9),
  catalogItem('fake/judge2', 1e-9, 1e-9),
  catalogItem('fake/ref', 1e-9, 1e-9),
  catalogItem('fake/gen', 1e-9, 1e-9),
  catalogItem('fake/opt', 1e-9, 1e-9),
];

const tmpDirs: string[] = [];
function tempDir(prefix: string): string {
  const d = mkdtempSync(path.join(tmpdir(), prefix));
  tmpDirs.push(d);
  return d;
}

const envSalvo: Record<string, string | undefined> = {};
let dataDirAnterior = '';
beforeAll(() => {
  for (const k of ['CI', 'OPENROUTER_API_KEY', 'PROMPT_BUILDER_HOME']) envSalvo[k] = process.env[k];
  process.env.CI = '1';
  delete process.env.OPENROUTER_API_KEY;
  delete process.env.PROMPT_BUILDER_HOME;
  dataDirAnterior = getDataDir();
});
afterAll(() => {
  setDataDir(dataDirAnterior);
  for (const [k, v] of Object.entries(envSalvo)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  for (const d of tmpDirs) rmSync(d, { recursive: true, force: true });
});
beforeEach(() => resetOutputState());
afterEach(() => resetOutputState());

// ---------------------------------------------------------------------------
// Configs e gateway falso
// ---------------------------------------------------------------------------

type ScenarioKind = 'expected' | 'reference' | 'unlabeled';

function makeStages(n: number, kind: ScenarioKind): StageSpec[] {
  return Array.from({ length: n }, (_, i) => ({
    question: `Cenário ${i}: qual é o prazo de troca do produto com defeito?`,
    productContext: 'Loja de eletrodomésticos; troca em até 30 dias com nota fiscal.',
    maxTokens: 100,
    ...(kind === 'expected' ? { expected: 'ok', labelSet: ['ok', 'falha'] } : {}),
    ...(kind === 'reference' ? { reference: 'A troca pode ser feita em até 30 dias com nota fiscal.' } : {}),
  }));
}

interface ConfigOpts {
  n?: number;
  kind?: ScenarioKind;
  model?: string;
  judge?: string;
  temperature?: number;
  effort?: 'off' | 'low' | 'medium' | 'high';
  judgeEngine?: 'decision' | 'llm';
  decisionModel?: string;
  stages?: StageSpec[];
}

function rawConfig(opts: ConfigOpts = {}): Record<string, unknown> {
  const n = opts.n ?? 6;
  const stages = opts.stages ?? makeStages(n, opts.kind ?? 'expected');
  return {
    mode: 'training',
    theme: 'suporte de faturamento',
    stages: stages.length,
    iterations: 2,
    datagenModelId: 'fake/gen',
    judgeModelIds: [opts.judge ?? 'fake/judge'],
    referenceModelId: 'fake/ref',
    referenceJudging: true,
    contestantModelId: opts.model ?? 'fake/a',
    basePrompt: 'Você é um atendente cordial e objetivo.',
    techniqueIds: ['persona', 'cot'],
    customStages: stages,
    duels: false,
    ...(opts.temperature !== undefined ? { temperature: opts.temperature } : {}),
    ...(opts.effort ? { reasoning: { competitor: opts.effort } } : {}),
    ...(opts.judgeEngine ? { judgeEngine: opts.judgeEngine } : {}),
    ...(opts.decisionModel ? { decisionJudge: { decisionModelId: opts.decisionModel } } : {}),
  };
}

function parsed(raw: Record<string, unknown>): RunConfig {
  const p = parseRunConfig(raw);
  if (!p.ok) throw new Error(`config inválida no teste: ${p.error}`);
  return p.config;
}

function writeConfig(dir: string, raw: Record<string, unknown>, name = 'arena.json'): string {
  const file = path.join(dir, name);
  writeFileSync(file, JSON.stringify(raw, null, 2));
  return file;
}

interface Captured {
  exit: number;
  errorCode?: string;
  details?: unknown;
  json?: Record<string, any>;
  stdout: string;
  stderr: string;
}

interface CmdResult extends Captured {
  fake: ReturnType<typeof fakeOpenRouter>;
}

async function runCli(
  fn: (argv: string[]) => Promise<number>,
  argv: string[],
  fakeOpts: FakeOpenRouterOptions = {},
): Promise<CmdResult> {
  const fake = fakeOpenRouter({ catalog: CATALOG, keyData: { label: 'fake', usage: 0, limit: null }, ...fakeOpts });
  const gateway = createGateway({ fetch: fake.fetch, sleep: noSleep });
  const prevGateway: OpenRouterGateway = setDefaultGateway(gateway);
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
    let json: Record<string, any> | undefined;
    try {
      json = JSON.parse(stdout.trim().split('\n').at(-1) ?? '') as Record<string, any>;
    } catch {
      /* comando em texto */
    }
    return { exit, stdout, stderr: err.join(''), ...(json ? { json } : {}), fake };
  } catch (e) {
    const ce = toCliError(e);
    const stdout = out.join('');
    let json: Record<string, any> | undefined;
    try {
      json = JSON.parse(stdout.trim().split('\n').at(-1) ?? '') as Record<string, any>;
    } catch {
      /* sem envelope */
    }
    // Em processo o `main` do CLI não roda: o envelope de erro que ele
    // renderizaria é montado aqui para o teste ler como um consumidor real.
    json ??= {
      ok: false,
      command: '?',
      error: {
        code: ce.errorCode,
        message: ce.message,
        hint: ce.hint ?? null,
        details: ce.details ?? null,
      },
    };
    return {
      exit: ce.code,
      errorCode: ce.errorCode,
      details: ce.details,
      stdout,
      stderr: err.join(''),
      ...(json ? { json } : {}),
      fake,
    };
  } finally {
    so.mockRestore();
    se.mockRestore();
    resetOutputState();
    setDefaultGateway(prevGateway);
  }
}

function runNoise(dir: string, configFile: string, extra: string[], fakeOpts: FakeOpenRouterOptions = {}) {
  return runCli(
    (argv) => cmdNoise(argv),
    ['-c', configFile, '--data-dir', dir, ...extra],
    fakeOpts,
  );
}

function runEstimate(dir: string, configFile: string, extra: string[] = [], fakeOpts: FakeOpenRouterOptions = {}) {
  return runCli(
    (argv) => cmdEstimate(argv),
    ['-c', configFile, '--data-dir', dir, ...extra],
    fakeOpts,
  );
}

/** Chat falso que distingue os cenários pela pergunta e devolve o 1º/2º veredito por cenário. */
function fakeChatForStages(stages: StageSpec[], swaps: number, opts: { cost?: number } = {}) {
  const seen = new Map<string, number>();
  const cost = opts.cost ?? 0.00005;
  return (req: { model: string; user: string }): FakeChatReply => {
    const idx = stages.findIndex((s) => req.user.includes(s.question));
    const key = idx >= 0 ? String(idx) : req.user;
    const n = seen.get(key) ?? 0;
    seen.set(key, n + 1);
    // expected = 'ok': 0ª execução devolve 'ok' (resolve); a 2ª devolve 'falha'
    // (nao) só nos cenários de troca. Não depende da ordem entre as duas
    // execuções (o contador é por cenário).
    const text = idx >= 0 && idx < swaps && n === 1 ? 'falha' : 'ok';
    return { text, usage: { prompt_tokens: 20, completion_tokens: 5, cost } };
  };
}

function noiseFiles(dir: string): string[] {
  const noiseDir = path.join(dir, 'noise');
  return existsSync(noiseDir) ? readdirSync(noiseDir) : [];
}

// ---------------------------------------------------------------------------
// 1. dry-run
// ---------------------------------------------------------------------------

describe('`noise --dry-run` — não gasta e mostra custo + nº de chamadas', () => {
  it('config com 6 cenários rotulados: 12 chamadas de competidor, custo > 0, nenhuma chamada de chat', async () => {
    const dir = tempDir('pb-noise-dry-');
    const raw = rawConfig({ n: 6, kind: 'expected' });
    const cfg = writeConfig(dir, raw);

    const r = await runNoise(dir, cfg, ['--scenarios', '6', '--budget', '5', '--dry-run', '--json']);
    expect(r.exit, r.stderr).toBe(EXIT.OK);
    expect(r.json?.ok).toBe(true);
    expect(r.json?.command).toBe('noise.dry-run');
    const data = r.json!.data as Record<string, any>;
    expect(data.dryRun).toBe(true);
    expect(data.calls).toBe(12);
    expect(data.drivers.find((d: any) => d.role === 'competitor').calls).toBe(12);
    expect(data.drivers.find((d: any) => d.role === 'judge')?.calls ?? 0).toBe(0);
    expect(data.drivers.find((d: any) => d.role === 'gabarito')?.calls ?? 0).toBe(0);
    expect(data.estimate.high).toBeGreaterThan(0);
    expect(data.estimate.low).toBeLessThanOrEqual(data.estimate.high);
    expect(data.noise.key).toBe(noiseProfileKeyForConfig(parsed(raw)));
    expect(data.noise.scenarios).toBe(6);
    expect(data.noise.modelId).toBe('fake/a');
    // nada gasto e nada gravado
    expect(r.fake.chatRequests()).toHaveLength(0);
    expect(noiseFiles(dir)).toEqual([]);
  });

  it('saída em texto mostra custo e nº de chamadas', async () => {
    const dir = tempDir('pb-noise-dry-txt-');
    const cfg = writeConfig(dir, rawConfig({ n: 6, kind: 'expected' }));
    const r = await runNoise(dir, cfg, ['--scenarios', '6', '--budget', '5', '--dry-run']);
    expect(r.exit, r.stderr).toBe(EXIT.OK);
    expect(r.stdout).toMatch(/Custo estimado: \S+ – \S+/);
    expect(r.stdout).toMatch(/Chamadas planejadas: 12/);
    expect(r.stdout).toMatch(/Chave do perfil: [a-f0-9]{64}/);
    expect(r.fake.chatRequests()).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// 2. execução real → perfil measured → estimate
// ---------------------------------------------------------------------------

describe('`noise` real + `estimate` com perfil measured', () => {
  it('6 pares com 3 trocas: perfil em <data-dir>/noise/<chave>.json; estimate usa σd medido, origem measured e data', async () => {
    const dir = tempDir('pb-noise-real-');
    const raw = rawConfig({ n: 6, kind: 'expected' });
    const cfg = writeConfig(dir, raw);
    const stages = raw.customStages as StageSpec[];

    const r = await runNoise(dir, cfg, ['--scenarios', '6', '--budget', '5', '--key', FAKE_KEY, '--json'], {
      chat: fakeChatForStages(stages, 3),
    });
    expect(r.exit, r.stderr).toBe(EXIT.OK);
    const data = r.json!.data as Record<string, any>;
    const profile = data.profile as NoiseProfile;
    expect(profile.format).toBe('noise-profile@1');
    expect(profile.pairs).toBe(6);
    expect(profile.pairsNominal).toBe(6);
    expect(profile.swaps).toBe(3);
    expect(profile.swapRate).toBeCloseTo(0.5, 12);
    // 12 chamadas = 2 execuções × 6 cenários; nenhum gabarito/juiz (rotulados)
    expect(r.fake.chatRequests()).toHaveLength(12);
    expect(r.fake.decisionRequests()).toHaveLength(0);

    // σd = limite superior do DP das diferenças (0,0,0,-1,-1,-1) — à mão
    const diffs = [0, 0, 0, -1, -1, -1];
    const mean = diffs.reduce((s, x) => s + x, 0) / diffs.length;
    const sd = Math.sqrt(diffs.reduce((s, x) => s + (x - mean) ** 2, 0) / (diffs.length - 1));
    expect(profile.sigmaPoint).toBeCloseTo(sd, 12);
    expect(profile.sigmaD).toBeCloseTo(upperSigmaFromSample(sd, 6)!, 12);
    expect(profile.sigmaD).toBe(measureNoiseFromPairs([1, 1, 1, 1, 1, 1], [0, 0, 0, 1, 1, 1]).sigmaD);

    // arquivo no caminho exigido
    const expectedPath = path.join(dir, 'noise', `${profile.key}.json`);
    expect(existsSync(expectedPath)).toBe(true);
    expect(data.profilePath).toBe(expectedPath);
    expect(JSON.parse(readFileSync(expectedPath, 'utf-8'))).toMatchObject({ key: profile.key, pairs: 6, sigmaD: profile.sigmaD });

    // estimate: sem piloto, lê o perfil medido
    const e = await runEstimate(dir, cfg, ['--json'], {
      chat: () => ({ status: 500, bodyText: 'estimate não pode chamar chat' }),
    });
    expect(e.exit, e.stderr).toBe(EXIT.OK);
    const power = (e.json!.data as Record<string, any>).power as Record<string, any>;
    expect(power.sigmaSource).toBe('measured');
    expect(power.sigmaD).toBeCloseTo(profile.sigmaD, 12);
    expect(power.sigmaPairs).toBe(6);
    expect(power.sigmaDate).toBe(profile.createdAt);
    expect(power.uncalibrated).toBe(false);
    expect(power.deltaDetectavelPp).toBeGreaterThan(0);

    // texto do estimate mostra a origem e a data
    const txt = await runEstimate(dir, cfg, []);
    expect(txt.exit, txt.stderr).toBe(EXIT.OK);
    expect(txt.stdout).toContain('origem: measured');
    expect(txt.stdout).toContain(profile.createdAt.slice(0, 10));

    // `estimate` não chamou chat
    expect(e.fake.chatRequests()).toHaveLength(0);
    expect(txt.fake.chatRequests()).toHaveLength(0);

    // `--dry-run` de um comando de run também usa o perfil medido (origem+data)
    const cfgCompare = writeConfig(
      dir,
      {
        mode: 'compare',
        theme: raw.theme,
        stages: 6,
        datagenModelId: 'fake/gen',
        judgeModelIds: ['fake/judge'],
        referenceModelId: 'fake/ref',
        referenceJudging: true,
        competitorModelIds: ['fake/a', 'fake/b'],
        customStages: raw.customStages,
        duels: false,
      },
      'compare-measured.json',
    );
    const dry = await runCli((argv) => cmdRun('compare', argv), [
      '-c', cfgCompare, '--data-dir', dir, '--dry-run', '--budget', '5', '--json',
    ]);
    expect(dry.exit, dry.stderr).toBe(EXIT.OK);
    const dryPower = (dry.json!.data as Record<string, any>).power;
    expect(dryPower.sigmaSource).toBe('measured');
    expect(dryPower.sigmaD).toBeCloseTo(profile.sigmaD, 12);
    expect(dryPower.sigmaDate).toBe(profile.createdAt);
    expect(dry.fake.chatRequests()).toHaveLength(0);
  });

  it('perfil measured com σd 0,25 e n=200: Δ detectável é METADE do da tabela e a origem é measured', async () => {
    const dir = tempDir('pb-noise-measured-');
    const raw = rawConfig({ n: 20, kind: 'expected' });
    const cfgObj = parsed(raw);
    const cfgFile = writeConfig(dir, raw);

    const parts = noiseKeyPartsForConfig(cfgObj);
    const profile = makeNoiseProfile({
      keyParts: parts,
      measurement: {
        pairsNominal: 200,
        pairs: 200,
        excludedPairs: 0,
        swaps: 0,
        swapRate: 0,
        swapWilson: { low: 0, high: 0.02 },
        meanDiff: 0,
        meanDiffPp: 0,
        sigmaPoint: 0.2,
        sigmaD: 0.25,
        usable: true,
      },
      createdAt: '2026-12-14T15:00:00.000Z',
      scenarios: 20,
      runId: 'run-fixture',
    });
    mkdirSync(path.join(dir, 'noise'), { recursive: true });
    writeFileSync(path.join(dir, 'noise', `${profile.key}.json`), JSON.stringify(profile, null, 2));

    const e = await runEstimate(dir, cfgFile, ['--json']);
    expect(e.exit, e.stderr).toBe(EXIT.OK);
    const power = (e.json!.data as Record<string, any>).power as Record<string, any>;
    expect(power.sigmaSource).toBe('measured');
    expect(power.sigmaD).toBe(0.25);
    expect(power.sigmaPairs).toBe(200);
    expect(power.sigmaDate).toBe('2026-12-14T15:00:00.000Z');
    // Δ detectável = (z1−α+z_power)·σd/√n: σd 0,25 é METADE de 0,5 ⇒ Δ metade
    const n = (e.json!.data as Record<string, any>).sample.stages as number;
    const fallbackHalf = (2.4865 * 0.25) / Math.sqrt(n) * 100;
    expect(power.deltaDetectavelPp).toBeCloseTo(fallbackHalf, 1);
    const nParaDelta = power.nParaDelta as number;
    expect(nParaDelta).toBe(10); // ⌈(2,4865·0,25/0,2)²⌉ = 10 (com σd 0,5 seria 39)
  });

  it('fixture manual mínimo ({sigmaD, pairs}) no caminho da chave é aceito como measured', async () => {
    const dir = tempDir('pb-noise-minimal-');
    const raw = rawConfig({ n: 8, kind: 'expected' });
    const cfg = writeConfig(dir, raw);
    const key = noiseProfileKeyForConfig(parsed(raw));
    mkdirSync(path.join(dir, 'noise'), { recursive: true });
    writeFileSync(path.join(dir, 'noise', `${key}.json`), JSON.stringify({ sigmaD: 0.25, pairs: 200 }));
    const e = await runEstimate(dir, cfg, ['--json']);
    expect(e.exit, e.stderr).toBe(EXIT.OK);
    const power = (e.json!.data as Record<string, any>).power;
    expect(power.sigmaSource).toBe('measured');
    expect(power.sigmaD).toBe(0.25);
    expect(power.sigmaPairs).toBe(200);
    expect(power.sigmaDate).toBeUndefined();
  });

  it('cenários com referência + juiz LLM: pointwise real, 2 execuções × 6 cenários, 3 trocas; perfil medido', async () => {
    const dir = tempDir('pb-noise-ref-');
    const raw = rawConfig({ n: 6, kind: 'reference', judgeEngine: 'llm' });
    const cfg = writeConfig(dir, raw);
    const stages = raw.customStages as StageSpec[];
    const seen = new Map<string, number>();
    const chat = (req: { model: string; system: string; user: string }): FakeChatReply => {
      if (req.model === 'fake/a') {
        // Competidor: 1ª execução do cenário responde "trinta dias"; a 2ª só
        // nos cenários de troca responde "sete dias".
        const idx = stages.findIndex((s) => req.user.includes(s.question));
        const key = String(idx);
        const n = seen.get(key) ?? 0;
        seen.set(key, n + 1);
        const text =
          idx >= 0 && idx < 3 && n === 1
            ? 'O prazo é de sete dias.'
            : 'A troca pode ser feita em até 30 dias com nota fiscal.';
        return { text, usage: { prompt_tokens: 20, completion_tokens: 10, cost: 0.00002 } };
      }
      // Juiz pointwise (llm): devolve o veredito com o CANÁRIO do prompt.
      const prompt = `${req.system}\n${req.user}`;
      const canary = /CANÁRIO deste veredito: ([a-z0-9]+)/.exec(prompt)?.[1] ?? '';
      const verdict = /sete dias/i.test(req.user) ? 'nao' : 'resolve';
      return {
        text: JSON.stringify({ canario: canary, explanation: 'ok', verdict, confianca: 'alta' }),
        usage: { prompt_tokens: 30, completion_tokens: 10, cost: 0.00002 },
      };
    };
    const r = await runNoise(dir, cfg, ['--scenarios', '6', '--budget', '5', '--key', FAKE_KEY, '--json'], { chat });
    expect(r.exit, r.stderr).toBe(EXIT.OK);
    const data = r.json!.data as Record<string, any>;
    const profile = data.profile as NoiseProfile;
    expect(profile.pairs).toBe(6);
    expect(profile.swaps).toBe(3);
    expect(profile.swapRate).toBeCloseTo(0.5, 12);
    // 2 execuções × 6 + 1 voto pointwise por (resposta × juiz) = 12 + 12
    expect(r.fake.chatRequests()).toHaveLength(24);
    // a chave do perfil é a mesma que o estimate calcularia para o config
    expect(profile.key).toBe(noiseProfileKeyForConfig(parsed(raw)));
    // e o estimate usa o perfil medido
    const e = await runEstimate(dir, cfg, ['--json']);
    expect(e.exit, e.stderr).toBe(EXIT.OK);
    expect((e.json!.data as Record<string, any>).power.sigmaSource).toBe('measured');
  });
});

// ---------------------------------------------------------------------------
// 3. perfil de outro modelo/temperatura/contrato não é usado
// ---------------------------------------------------------------------------

describe('perfil antigo não é usado quando modelo, temperatura ou contrato do juiz mudam', () => {
  it('perfil de outro modelo ⇒ estimate ignora e cai no fallback', async () => {
    const dir = tempDir('pb-noise-other-');
    // perfil gravado para o modelo fake/b
    const rawB = rawConfig({ n: 6, kind: 'expected', model: 'fake/b' });
    const cfgB = parsed(rawB);
    const partsB = noiseKeyPartsForConfig(cfgB);
    const profB = makeNoiseProfile({
      keyParts: partsB,
      measurement: {
        pairsNominal: 200,
        pairs: 200,
        excludedPairs: 0,
        swaps: 0,
        swapRate: 0,
        swapWilson: { low: 0, high: 0.02 },
        meanDiff: 0,
        meanDiffPp: 0,
        sigmaPoint: 0.2,
        sigmaD: 0.25,
        usable: true,
      },
      createdAt: '2026-12-14T15:00:00.000Z',
      scenarios: 6,
    });
    mkdirSync(path.join(dir, 'noise'), { recursive: true });
    writeFileSync(path.join(dir, 'noise', `${profB.key}.json`), JSON.stringify(profB, null, 2));

    // estimate com o modelo fake/a: chave diferente ⇒ fallback
    const rawA = rawConfig({ n: 6, kind: 'expected', model: 'fake/a' });
    const cfgA = writeConfig(dir, rawA, 'arena-a.json');
    expect(noiseProfileKeyForConfig(parsed(rawA))).not.toBe(profB.key);
    const e = await runEstimate(dir, cfgA, ['--json']);
    expect(e.exit, e.stderr).toBe(EXIT.OK);
    const power = (e.json!.data as Record<string, any>).power;
    expect(power.sigmaSource).toBe('fallback');
    expect(power.uncalibrated).toBe(true);
    expect(power.sigmaD).toBe(0.5);
  });

  it('metadados de outro modelo no caminho da chave deste config ⇒ ignorado (fallback)', async () => {
    const dir = tempDir('pb-noise-wrongmeta-');
    const raw = rawConfig({ n: 6, kind: 'expected' });
    const cfgObj = parsed(raw);
    const cfgFile = writeConfig(dir, raw);
    const key = noiseProfileKeyForConfig(cfgObj);
    // O arquivo está no caminho da chave do fake/a, mas o conteúdo diz fake/b:
    // o resolvedor confere os metadados e NÃO usa o perfil.
    mkdirSync(path.join(dir, 'noise'), { recursive: true });
    writeFileSync(
      path.join(dir, 'noise', `${key}.json`),
      JSON.stringify({ key, modelId: 'fake/b', sigmaD: 0.25, pairs: 200 }),
    );
    const e = await runEstimate(dir, cfgFile, ['--json']);
    expect(e.exit, e.stderr).toBe(EXIT.OK);
    const power = (e.json!.data as Record<string, any>).power;
    expect(power.sigmaSource).toBe('fallback');
    expect(power.sigmaD).toBe(0.5);
    expect(e.stderr).toContain('não corresponde a este config');
  });

  it('mudou temperatura, esforço ou contrato do juiz ⇒ perfil antigo não casa (fallback)', async () => {
    const dir = tempDir('pb-noise-mismatch-');
    const baseRaw = rawConfig({ n: 6, kind: 'expected' });
    const base = parsed(baseRaw);
    const parts = noiseKeyPartsForConfig(base);
    const key = makeNoiseKey(parts).key;
    const prof = {
      format: 'noise-profile@1',
      key,
      createdAt: '2026-12-14T15:00:00.000Z',
      source: 'measured',
      modelId: parts.modelId,
      temperature: parts.temperature,
      effort: parts.effort,
      judgeContractHash: parts.judgeContractHash,
      scenarioSetHash: parts.scenarioSetHash,
      scenarios: 6,
      pairsNominal: 200,
      pairs: 200,
      excludedPairs: 0,
      swaps: 0,
      swapRate: 0,
      swapWilson: { low: 0, high: 0.02 },
      meanDiffPp: 0,
      sigmaPoint: 0.2,
      sigmaD: 0.25,
    };
    mkdirSync(path.join(dir, 'noise'), { recursive: true });
    writeFileSync(path.join(dir, 'noise', `${key}.json`), JSON.stringify(prof, null, 2));

    // com o MESMO config, o perfil é usado
    const same = writeConfig(dir, baseRaw, 'same.json');
    const ok = await runEstimate(dir, same, ['--json']);
    expect((ok.json!.data as Record<string, any>).power.sigmaSource).toBe('measured');

    const variants: Array<[string, Record<string, unknown>]> = [
      ['temp.json', rawConfig({ n: 6, kind: 'expected', temperature: 0.9 })],
      ['effort.json', rawConfig({ n: 6, kind: 'expected', effort: 'high' })],
      ['decision.json', rawConfig({ n: 6, kind: 'expected', decisionModel: 'outro/modelo' })],
      ['engine.json', rawConfig({ n: 6, kind: 'expected', judgeEngine: 'llm' })],
      ['judge.json', rawConfig({ n: 6, kind: 'expected', judge: 'fake/judge2' })],
    ];
    for (const [name, raw] of variants) {
      const f = writeConfig(dir, raw, name);
      const r = await runEstimate(dir, f, ['--json']);
      expect(r.exit, `${name}: ${r.stderr}`).toBe(EXIT.OK);
      const p = (r.json!.data as Record<string, any>).power;
      expect(p.sigmaSource, name).toBe('fallback');
      expect(p.uncalibrated, name).toBe(true);
    }
  });
});

// ---------------------------------------------------------------------------
// Sem perfil e sem histórico: a saída é a de hoje
// ---------------------------------------------------------------------------

describe('sem perfil e sem histórico, a saída é a de hoje (fallback/tabela)', () => {
  it('estimate mantém σd 0,5 e σdSource fallback; dry-run de run não ganha bloco Poder', async () => {
    const dir = tempDir('pb-noise-today-');
    const raw = rawConfig({ n: 6, kind: 'expected' });
    const cfgFile = writeConfig(dir, raw);
    const e = await runEstimate(dir, cfgFile, ['--json']);
    expect(e.exit, e.stderr).toBe(EXIT.OK);
    const power = (e.json!.data as Record<string, any>).power;
    expect(power.sigmaSource).toBe('fallback');
    expect(power.sigmaD).toBe(0.5);
    expect(power.uncalibrated).toBe(true);
    expect(power.sigmaDate).toBeUndefined();
    expect(power.sigmaPairs).toBeUndefined();

    const cfgCompare = writeConfig(
      dir,
      {
        mode: 'compare',
        theme: 'suporte',
        stages: 6,
        datagenModelId: 'fake/gen',
        judgeModelIds: ['fake/judge'],
        referenceModelId: 'fake/ref',
        referenceJudging: true,
        competitorModelIds: ['fake/a', 'fake/b'],
        customStages: raw.customStages,
        duels: false,
      },
      'compare-today.json',
    );
    const dryJson = await runCli((argv) => cmdRun('compare', argv), [
      '-c', cfgCompare, '--data-dir', dir, '--dry-run', '--budget', '5', '--json',
    ]);
    expect(dryJson.exit, dryJson.stderr).toBe(EXIT.OK);
    expect((dryJson.json!.data as Record<string, any>).power).toBeUndefined();

    const dryTxt = await runCli((argv) => cmdRun('compare', argv), [
      '-c', cfgCompare, '--data-dir', dir, '--dry-run', '--budget', '5',
    ]);
    expect(dryTxt.exit, dryTxt.stderr).toBe(EXIT.OK);
    expect(dryTxt.stdout).not.toContain('Poder:');
    expect(dryTxt.stdout).toMatch(/Nenhuma recusa de configuração/);
  });
});

// ---------------------------------------------------------------------------
// 4. sem --budget fora de TTY
// ---------------------------------------------------------------------------

describe('`noise` sem --budget fora de TTY → exit 2, nada gasto', () => {
  it('recusa com usage.budget_required, zero chamadas de chat e nenhum perfil', async () => {
    const dir = tempDir('pb-noise-nobudget-');
    const cfg = writeConfig(dir, rawConfig({ n: 6, kind: 'expected' }));
    const r = await runNoise(dir, cfg, ['--scenarios', '6', '--json'], { chat: fakeChatForStages([], 0) });
    expect(r.exit).toBe(EXIT.USAGE);
    expect(r.json?.error?.code).toBe('usage.budget_required');
    expect(r.fake.chatRequests()).toHaveLength(0);
    expect(noiseFiles(dir)).toEqual([]);
  });

  it('--scenarios 4 (<5 pares) é recusado como estimate.pilot_unusable antes de gastar', async () => {
    const dir = tempDir('pb-noise-min-');
    const cfg = writeConfig(dir, rawConfig({ n: 4, kind: 'expected' }));
    const r = await runNoise(dir, cfg, ['--scenarios', '4', '--budget', '5', '--json'], { chat: fakeChatForStages([], 0) });
    expect(r.exit).toBe(EXIT.CONFIG);
    expect(r.json?.error?.code).toBe('estimate.pilot_unusable');
    expect(r.fake.chatRequests()).toHaveLength(0);
    expect(noiseFiles(dir)).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// 5. orçamento estoura no meio → exit 7, nenhum perfil parcial
// ---------------------------------------------------------------------------

describe('orçamento estoura no meio → exit 7 e nenhum perfil gravado', () => {
  it('run de ruído para por orçamento antes do julgamento: exit 7, erro control.budget_exhausted, zero arquivos em noise/', async () => {
    const dir = tempDir('pb-noise-budget-');
    // cenários com referência (não rotulados): competidores + juiz LLM.
    // Preços do catálogo são ~0 (pré-voo e porta G2 passam); o custo REAL
    // devolvido pelo provedor é alto e estoura o teto no meio da run.
    const raw = rawConfig({ n: 8, kind: 'reference', judgeEngine: 'llm' });
    const cfg = writeConfig(dir, raw);
    const r = await runNoise(dir, cfg, ['--scenarios', '8', '--budget', '0.0015', '--key', FAKE_KEY, '--json'], {
      chat: (req) => {
        // competidor responde normalmente; custo real 0.001 por chamada (16
        // competidores = 0.016 >> teto 0.0015). O juiz nem chega a reservar.
        return { text: 'A troca pode ser feita em até 30 dias com nota fiscal.', usage: { prompt_tokens: 20, completion_tokens: 10, cost: 0.001 } };
      },
    });
    expect(r.exit, r.stderr).toBe(EXIT.BUDGET);
    expect(r.json?.error?.code).toBe('control.budget_exhausted');
    // nenhum perfil (nem parcial) foi gravado
    expect(noiseFiles(dir)).toEqual([]);
    expect(existsSync(path.join(dir, 'noise'))).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// 6. perfil <5 pares → estimate.pilot_unusable
// ---------------------------------------------------------------------------

describe('perfil com menos de 5 pares efetivos → estimate.pilot_unusable', () => {
  it('estimate recusa o perfil curto (exit 3) em vez de usar σd inválido', async () => {
    const dir = tempDir('pb-noise-short-');
    const raw = rawConfig({ n: 6, kind: 'expected' });
    const cfgObj = parsed(raw);
    const cfgFile = writeConfig(dir, raw);
    const parts = noiseKeyPartsForConfig(cfgObj);
    const prof = {
      format: 'noise-profile@1',
      key: makeNoiseKey(parts).key,
      createdAt: '2026-12-14T15:00:00.000Z',
      source: 'measured',
      modelId: parts.modelId,
      temperature: parts.temperature,
      effort: parts.effort,
      judgeContractHash: parts.judgeContractHash,
      scenarioSetHash: parts.scenarioSetHash,
      scenarios: 4,
      pairsNominal: 4,
      pairs: 4,
      excludedPairs: 0,
      swaps: 0,
      swapRate: 0,
      swapWilson: { low: 0, high: 0.5 },
      meanDiffPp: 0,
      sigmaPoint: 0.2,
      sigmaD: 0.25,
    };
    mkdirSync(path.join(dir, 'noise'), { recursive: true });
    writeFileSync(path.join(dir, 'noise', `${prof.key}.json`), JSON.stringify(prof, null, 2));
    const r = await runEstimate(dir, cfgFile, ['--json']);
    expect(r.exit).toBe(EXIT.CONFIG);
    expect(r.json?.error?.code).toBe('estimate.pilot_unusable');
    expect(noiseFiles(dir)).toHaveLength(1); // o arquivo do fixture permanece; estimate não o usou
  });

  it('run de 5 cenários com uma execução falha (4 pares efetivos) → exit 3 estimate.pilot_unusable e nenhum perfil', async () => {
    const dir = tempDir('pb-noise-short-run-');
    const raw = rawConfig({ n: 5, kind: 'expected' });
    const cfg = writeConfig(dir, raw);
    const stages = raw.customStages as StageSpec[];
    const seen = new Map<string, number>();
    const chat = (req: { model: string; user: string }): FakeChatReply => {
      const idx = stages.findIndex((s) => req.user.includes(s.question));
      const key = String(idx);
      const n = seen.get(key) ?? 0;
      seen.set(key, n + 1);
      // No cenário 0, a 1ª execução falha de forma não-retentável (400): só
      // resta 1 veredito do par; os outros 4 cenários formam 4 pares efetivos.
      if (idx === 0 && n === 0) return { status: 400, bodyText: 'pedido inválido' };
      return { text: 'ok', usage: { prompt_tokens: 20, completion_tokens: 5, cost: 0.00002 } };
    };
    const r = await runNoise(dir, cfg, ['--scenarios', '5', '--budget', '5', '--key', FAKE_KEY, '--json'], { chat });
    expect(r.exit, r.stderr).toBe(EXIT.CONFIG);
    expect(r.json?.error?.code).toBe('estimate.pilot_unusable');
    expect(r.json?.error?.details).toMatchObject({ pairs: 4, pairsNominal: 5, minPairs: 5 });
    expect(noiseFiles(dir)).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// 7. perfil implícito por histórico de sessões → origem history + data
// ---------------------------------------------------------------------------

describe('perfil implícito por histórico: sessões gravadas com a mesma chave (régua × variantes)', () => {
  function stageRecord(i: number, verdicts: Record<string, Verdict>) {
    return {
      index: i,
      spec: makeStages(1, 'expected')[0],
      responses: [],
      referenceJudge: { verdictByContestant: verdicts, explanationByContestant: {}, judgeModelId: 'ground-truth' },
      startedAt: '2026-12-10T10:00:00.000Z',
    };
  }
  function runRecord(id: string, contestants: string[], verdicts: Record<string, Verdict>[]) {
    return {
      id,
      status: 'finished',
      mode: 'training',
      config: {},
      contestants: contestants.map((c) => ({ id: c, label: c, modelId: 'fake/a' })),
      stages: verdicts.map((v, i) => stageRecord(i, v)),
      scoreboard: {},
      totalCostUsd: 0,
      startedAt: '2026-12-10T10:00:00.000Z',
    };
  }

  it('sem perfil, estimate deriva σd das runs de iteração (régua × variantes), com origem history e data', async () => {
    const dir = tempDir('pb-noise-history-');
    const raw = rawConfig({ n: 6, kind: 'expected' });
    const cfgObj = parsed(raw);
    const cfgFile = writeConfig(dir, raw);
    const expectedKey = noiseProfileKeyForConfig(cfgObj);

    // Duas sessões com a MESMA chave; a mais recente dá a data.
    const r0 = runRecord(
      'hr0',
      ['original', 'v0', 'v1'],
      [
        { original: 'resolve', v0: 'resolve', v1: 'resolve' },
        { original: 'resolve', v0: 'parcial', v1: 'resolve' },
        { original: 'parcial', v0: 'parcial', v1: 'resolve' },
        { original: 'nao', v0: 'nao', v1: 'parcial' },
        { original: 'resolve', v0: 'resolve', v1: 'resolve' },
        { original: 'parcial', v0: 'nao', v1: 'resolve' },
      ],
    );
    const r1 = runRecord(
      'hr1',
      ['carry', 'w0'],
      [
        { carry: 'resolve', w0: 'parcial' },
        { carry: 'resolve', w0: 'resolve' },
        { carry: 'parcial', w0: 'nao' },
        { carry: 'nao', w0: 'nao' },
        { carry: 'resolve', w0: 'resolve' },
        { carry: 'parcial', w0: 'parcial' },
      ],
    );
    mkdirSync(path.join(dir, 'runs'), { recursive: true });
    mkdirSync(path.join(dir, 'sessions'), { recursive: true });
    writeFileSync(path.join(dir, 'runs', 'hr0.json'), JSON.stringify(r0));
    writeFileSync(path.join(dir, 'runs', 'hr1.json'), JSON.stringify(r1));
    writeFileSync(
      path.join(dir, 'sessions', 'hs1.json'),
      JSON.stringify({
        id: 'hs1',
        status: 'finished',
        config: cfgObj,
        runIds: ['hr0', 'hr1'],
        bestPromptByIteration: [
          { iteration: 0, runId: 'hr0', winnerContestantId: 'original', systemPrompt: 'p', score: 1 },
          { iteration: 1, runId: 'hr1', winnerContestantId: 'carry', systemPrompt: 'p', score: 1 },
        ],
        totalCostUsd: 0,
        startedAt: '2026-12-10T10:00:00.000Z',
        finishedAt: '2026-12-12T09:30:00.000Z',
      }),
    );

    // esperado à mão: os mesmos 18 pares (variante − régua)
    const score: Record<Verdict, number> = { resolve: 1, parcial: 0.5, nao: 0 };
    const diffs: number[] = [];
    for (const st of [...r0.stages]) {
      const v = st.referenceJudge.verdictByContestant as Record<string, Verdict>;
      for (const variant of ['v0', 'v1']) diffs.push(score[v[variant]] - score[v.original]);
    }
    for (const st of [...r1.stages]) {
      const v = st.referenceJudge.verdictByContestant as Record<string, Verdict>;
      diffs.push(score[v.w0] - score[v.carry]);
    }
    const mean = diffs.reduce((s, x) => s + x, 0) / diffs.length;
    const sd = Math.sqrt(diffs.reduce((s, x) => s + (x - mean) ** 2, 0) / (diffs.length - 1));
    const expectedSigma = upperSigmaFromSample(sd, diffs.length)!;

    const e = await runEstimate(dir, cfgFile, ['--json']);
    expect(e.exit, e.stderr).toBe(EXIT.OK);
    const data = e.json!.data as Record<string, any>;
    expect(data.power.sigmaSource).toBe('history');
    expect(data.power.sigmaD).toBeCloseTo(expectedSigma, 12);
    expect(data.power.sigmaPairs).toBe(diffs.length);
    expect(data.power.sigmaDate).toBe('2026-12-12T09:30:00.000Z');
    expect(data.power.sigmaKey).toBe(expectedKey);
    expect(data.power.uncalibrated).toBe(false);

    const txt = await runEstimate(dir, cfgFile, []);
    expect(txt.exit, txt.stderr).toBe(EXIT.OK);
    expect(txt.stdout).toContain('origem: history');
    expect(txt.stdout).toContain('2026-12-12');

    // O histórico também entra no `--dry-run` de um comando de run.
    const cfgCompare = writeConfig(
      dir,
      {
        mode: 'compare',
        theme: 'suporte',
        stages: 6,
        datagenModelId: 'fake/gen',
        judgeModelIds: ['fake/judge'],
        referenceModelId: 'fake/ref',
        referenceJudging: true,
        competitorModelIds: ['fake/a', 'fake/b'],
        customStages: raw.customStages,
        duels: false,
      },
      'compare.json',
    );
    // O compare tem o MESMO modelo sob teste (fake/a), temperatura/esforço,
    // contrato do juiz e cenários: a chave inteira casa e o `--dry-run` mostra
    // o plano com origem `history` e a data da sessão.
    const dry = await runCli((argv) => cmdRun('compare', argv), [
      '-c',
      cfgCompare,
      '--data-dir',
      dir,
      '--dry-run',
      '--budget',
      '5',
      '--json',
    ]);
    expect(dry.exit, dry.stderr).toBe(EXIT.OK);
    const dryData = dry.json!.data as Record<string, any>;
    expect(dryData.dryRun).toBe(true);
    expect(dryData.power.sigmaSource).toBe('history');
    expect(dryData.power.sigmaDate).toBe('2026-12-12T09:30:00.000Z');
  });
});
