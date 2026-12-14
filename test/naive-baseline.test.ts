// V5 — ORÇAMENTO IGUAL CONTRA SELEÇÃO INGÊNUA (ROADMAP §7 V5).
//
// Cobre os critérios de aceite e os cenários 1–4:
//   • fixture do banco plantado em `test/fixtures/naive-baseline-baseline.json`
//     (tabela por célula × método), reproduzível por seed (o prefixo reduzido é
//     reexecutado e comparado byte a byte com a fixture);
//   • sob efeito 0 o ingênuo troca de prompt na maioria (fração medida e
//     reportada) e o `train` fica em ≤ 5%; ganho VERDADEIRO nulo;
//   • orçamento de chamadas dos métodos difere ≤ 5% (por par; o script recusa
//     a comparação — exit 3 — se não houver N que caiba);
//   • cenário 1 (efeito 0, 6 variantes, n=50): ingênuo troca na maioria;
//     ganho verdadeiro nulo;
//   • cenário 2 (+20 pp em 1 de 6 variantes, n=50): os dois acham; o train não
//     regride;
//   • cenário 3 (orçamentos desiguais): `runPair`/CLI recusam a comparação;
//   • cenário 4 (caso real sem aprovação G6): para no portão, exit 10, zero
//     chamada/gasto.
//
// ⚠️ PERSISTÊNCIA FORA DO CAMINHO MEDIDO: como no teste da V1, o prefixo
// reduzido troca SÓ `saveRun`/`saveSession` por no-op para caber no tempo de
// CI; trainer → variator → orchestrator → competidor/reescritor → veredito
// ground-truth e o caminho real do ingênuo (variation + prepare) são os REAIS.
// A fixture foi gerada pelo script com persistência real: o mesmo cenário com
// persistência real deu os MESMOS números (a linha de base é determinística).

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

vi.mock('../src/storage.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/storage.js')>();
  return { ...actual, saveRun: async () => undefined, saveSession: async () => undefined };
});

import { EXIT } from '../src/cli/output.js';
import { getDataDir, setDataDir } from '../src/storage.js';
import {
  assertBudgetEqual,
  baselineFromNaiveResult,
  checkNaiveBudget,
  matchNaiveVariants,
  naiveCallsFor,
  naiveTechniqueMap,
  NaiveBudgetError,
  NAIVE_BASELINE_CAVEAT,
  NAIVE_BASELINE_SEED,
  NAIVE_BUDGET_TOLERANCE,
  NAIVE_SCENARIO_VARIANTS,
  NAIVE_TECHNIQUE_IDS,
  pairKey,
  relativeBudgetDifference,
  runNaiveBaseline,
  runPair,
  runRealMode,
  runScenario1,
  runScenario2,
  scenario2TechniqueMap,
  validateG6Approval,
  type NaiveBaselineResult,
  type OrcamentoSummary,
  type PairMetrics,
  type Scenario1Result,
  type Scenario2Result,
  type TrainArmId,
} from '../scripts/naive-baseline.js';
import type { BenchCell } from './optimizerBenchHarness.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const FIXTURE_PATH = join(ROOT, 'test', 'fixtures', 'naive-baseline-baseline.json');
const SCRIPT_PATH = join(ROOT, 'scripts', 'naive-baseline.ts');
const TSX = join(ROOT, 'node_modules', '.bin', 'tsx');

interface FixtureDoc {
  versao: number;
  seed: number;
  grade: {
    n: number[];
    efeitoPp: number[];
    sessoesPorCelula: number;
    sessoesReduzido: number;
    bracosTreino: TrainArmId[];
  };
  ressalva: string;
  metodo: Record<string, string>;
  orcamento: OrcamentoSummary & { pares: Array<{ par: string } & Record<string, unknown>> };
  pares: PairMetrics[];
  reduzido: PairMetrics[];
  cenarios: { cenario1: Scenario1Result | null; cenario2: Scenario2Result | null };
}

let fixture: FixtureDoc;
let tempDir = '';
let prevDataDir = '';
let tempHome = '';

function findPair(list: readonly PairMetrics[], cell: BenchCell, arm: TrainArmId): PairMetrics {
  const key = pairKey(cell, arm);
  const p = list.find((x) => pairKey(x.cell, x.arm) === key);
  if (!p) throw new Error(`par ausente: ${key}`);
  return p;
}

beforeAll(() => {
  fixture = JSON.parse(readFileSync(FIXTURE_PATH, 'utf-8')) as FixtureDoc;
  tempDir = mkdtempSync(join(tmpdir(), 'pb-v5-naive-test-'));
  tempHome = mkdtempSync(join(tmpdir(), 'pb-v5-naive-home-'));
  prevDataDir = getDataDir();
  setDataDir(tempDir);
});

afterAll(() => {
  setDataDir(prevDataDir);
  if (tempDir) rmSync(tempDir, { recursive: true, force: true });
  if (tempHome) rmSync(tempHome, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// 1. Unidade: orçamento de chamadas e mapa de variantes
// ---------------------------------------------------------------------------

describe('V5 — orçamento de chamadas: formula, casamento e recusa (> 5%)', () => {
  it('chamadas do ingênuo = (N + 1) × seleção + N (base + N variantes + N reescritas)', () => {
    expect(naiveCallsFor(6, 35)).toBe(251);
    expect(naiveCallsFor(11, 35)).toBe(431);
    expect(naiveCallsFor(12, 35)).toBe(467);
    expect(naiveCallsFor(13, 10)).toBe(153);
  });

  it('escolhe N que casa com o alvo do treino dentro de 5% (n=50, efeito 0: alvo 433 → N=11)', () => {
    const m = matchNaiveVariants({ targetCalls: 433, selectionSize: 35 });
    expect(m.variants).toBe(11);
    expect(m.calls).toBe(431);
    expect(m.ok).toBe(true);
    expect(m.relDiff).toBeLessThanOrEqual(NAIVE_BUDGET_TOLERANCE);
    expect(relativeBudgetDifference(431, 433)).toBeLessThan(0.01);
  });

  it('cenário 3 — orçamentos desiguais: recusa a comparação (N=6 → 251 × 433 = 53%)', () => {
    const forced = matchNaiveVariants({ targetCalls: 433, selectionSize: 35, maxVariants: 6 });
    expect(forced.variants).toBe(6);
    expect(forced.calls).toBe(251);
    expect(forced.ok).toBe(false);
    expect(forced.relDiff).toBeGreaterThan(0.5);

    const check = checkNaiveBudget({
      variantesIngenuo: 6,
      selectionSize: 35,
      alvoChamadas: 433,
      chamadasTreino: 433,
      arm: 'train-sem-rigor',
    });
    expect(check.ok).toBe(false);
    expect(check.diferencaRelativa).toBeCloseTo(relativeBudgetDifference(251, 433), 3);
    expect(() => assertBudgetEqual([check])).toThrow(NaiveBudgetError);
    expect(() => assertBudgetEqual([check])).toThrow(/desigual|recusada/i);
  });

  it('o mapa do ingênuo tem N variantes distintas e só `cot` carrega o efeito', () => {
    const { techniqueIds, techniques } = naiveTechniqueMap(6, 20);
    expect(techniqueIds).toHaveLength(6);
    expect(new Set(techniqueIds).size).toBe(6);
    expect(techniqueIds[0]).toBe('cot');
    expect(new Set(Object.values(techniques).map((m) => m.text)).size).toBe(6);
    for (const id of techniqueIds) expect(techniques[id].effectPp).toBe(id === 'cot' ? 20 : 0);
    expect(() => naiveTechniqueMap(0, 0)).toThrow();
    expect(() => naiveTechniqueMap(NAIVE_TECHNIQUE_IDS.length + 1, 0)).toThrow();
    // Cenário 2: 6 variantes, 1 útil (+20).
    const s2 = scenario2TechniqueMap(20);
    expect(s2.techniqueIds).toHaveLength(NAIVE_SCENARIO_VARIANTS);
    expect(s2.techniqueIds.filter((id) => s2.techniques[id].effectPp > 0)).toEqual(['cot']);
  });

  it('runPair recusa antes de rodar o ingênuo quando o N forçado deixa o orçamento desigual', async () => {
    await expect(
      runPair({
        cell: { n: 50, effectPp: 0 },
        arm: 'train-sem-rigor',
        sessions: 1,
        reducedSessions: 0,
        naiveVariants: 6,
      }),
    ).rejects.toMatchObject({
      name: 'NaiveBudgetError',
      code: 'naive.budget_unequal',
      checks: [{ chamadasIngenuo: 251, braco: 'train-sem-rigor' }],
    });
  }, 30_000);

  it('o CLI recusa orçamentos desiguais com exit 3 (`--naive-variants 6` força a recusa)', () => {
    const r = spawnSync(
      TSX,
      [
        SCRIPT_PATH,
        '--only',
        '50x0',
        '--sessions',
        '1',
        '--no-scenarios',
        '--no-write',
        '--jobs',
        '1',
        '--naive-variants',
        '6',
        '--data-dir',
        join(tempHome, 'cli-refusal'),
      ],
      {
        encoding: 'utf-8',
        timeout: 90_000,
        env: { ...process.env, HOME: tempHome, PROMPT_BUILDER_HOME: join(tempHome, '.prompt-builder') },
      },
    );
    expect(r.status, r.stderr).toBe(EXIT.CONFIG);
    expect(r.stderr).toMatch(/RECUSADO/);
    expect(r.stderr).toMatch(/orçamento de chamadas desigual|desigual/i);
  }, 90_000);
});

// ---------------------------------------------------------------------------
// 2. Fixture: a tabela do banco plantado e seus critérios
// ---------------------------------------------------------------------------

describe('V5 — tabela do banco plantado (fixture reproduzível por seed)', () => {
  it('fixture tem a grade completa, ressalva de banco sintético e orçamento conferido', () => {
    expect(fixture.versao).toBe(1);
    expect(fixture.seed).toBe(NAIVE_BASELINE_SEED);
    expect(fixture.grade.n).toEqual([20, 50]);
    expect(fixture.grade.efeitoPp).toEqual([0, 10, 20, 30]);
    expect(fixture.grade.bracosTreino).toEqual(['train-sem-rigor', 'train-padrao', 'train-rigoroso']);
    expect(fixture.ressalva).toBe(NAIVE_BASELINE_CAVEAT);
    expect(fixture.ressalva).toMatch(/SINTÉTICO/);
    // 8 células × 3 braços = 24 pares.
    expect(fixture.pares).toHaveLength(24);
    expect(fixture.orcamento.ok).toBe(true);
    expect(fixture.orcamento.limite).toBe(NAIVE_BUDGET_TOLERANCE);
    expect(fixture.orcamento.diferencaMaxima).toBeLessThanOrEqual(NAIVE_BUDGET_TOLERANCE);
    for (const p of fixture.pares) {
      expect(p.orcamento.ok, pairKey(p.cell, p.arm)).toBe(true);
      expect(p.orcamento.diferencaRelativa, pairKey(p.cell, p.arm)).toBeLessThanOrEqual(NAIVE_BUDGET_TOLERANCE);
      // As chamadas do ingênuo seguem a fórmula; o braço de treino está no alvo.
      expect(p.ingenuo.chamadas, pairKey(p.cell, p.arm)).toBe(naiveCallsFor(p.variantesIngenuo, p.cell.n === 20 ? 10 : 35));
      expect(p.orcamento.chamadasIngenuo).toBe(p.ingenuo.chamadas);
      expect(p.orcamento.alvoChamadas).toBeCloseTo(p.train.chamadas, 3);
    }
  });

  it('efeito 0: o ingênuo troca de prompt na maioria e o ganho VERDADEIRO é nulo; o train fica em ≤ 5%', () => {
    for (const arm of fixture.grade.bracosTreino) {
      for (const n of fixture.grade.n) {
        const p = findPair(fixture.pares, { n, effectPp: 0 }, arm);
        const tag = pairKey(p.cell, p.arm);
        // Ganho verdadeiro nulo (o banco não plantou efeito): oráculo exato.
        expect(p.ingenuo.ganhoVerdadeiroPp, tag).toBe(0);
        expect(p.ingenuo.achouVerdadeiro, tag).toBe(0);
        expect(p.train.ganhoVerdadeiroPp, tag).toBe(0);
        // O ingênuo troca na maioria das vezes (argmax de N+1 notas ruidosas).
        expect(p.ingenuo.troca, `${tag}: ingênuo deveria trocar na maioria`).toBeGreaterThan(0.5);
        expect(p.ingenuo.regressao, `${tag}: regressão do ingênuo medida/reportada`).toBeGreaterThan(0);
        // O train só troca quando promove (promoção falsa ≤ 5%).
        expect(p.train.troca, `${tag}: train troca acima de 5%`).toBeLessThanOrEqual(NAIVE_BUDGET_TOLERANCE);
        expect(p.train.regressao, `${tag}: train regride acima de 5%`).toBeLessThanOrEqual(NAIVE_BUDGET_TOLERANCE);
      }
    }
  });

  it('efeito +20 p.p.: os métodos acham a variante útil e o train não regride', () => {
    const cell = { n: 50, effectPp: 20 };
    const semRigor = findPair(fixture.pares, cell, 'train-sem-rigor');
    expect(semRigor.ingenuo.achouVerdadeiro).toBeGreaterThan(0);
    expect(semRigor.ingenuo.ganhoVerdadeiroPp).toBeGreaterThan(0);
    expect(semRigor.train.achouVerdadeiro).toBeGreaterThan(0);
    expect(semRigor.train.ganhoVerdadeiroPp).toBeGreaterThan(0);
    expect(semRigor.train.regressao).toBeLessThanOrEqual(NAIVE_BUDGET_TOLERANCE);
    for (const arm of fixture.grade.bracosTreino) {
      const p = findPair(fixture.pares, cell, arm);
      expect(p.train.regressao, pairKey(cell, arm)).toBeLessThanOrEqual(NAIVE_BUDGET_TOLERANCE);
    }
  });

  it('cenários 1 e 2 gravados na fixture confirmam o contrato', () => {
    const c1 = fixture.cenarios.cenario1;
    const c2 = fixture.cenarios.cenario2;
    expect(c1).not.toBeNull();
    expect(c2).not.toBeNull();
    expect(c1!.ok).toBe(true);
    expect(c1!.variantes).toBe(NAIVE_SCENARIO_VARIANTS);
    expect(c1!.n).toBe(50);
    expect(c1!.troca).toBeGreaterThan(0.5);
    expect(c1!.ganhoVerdadeiroPp).toBe(0);
    expect(c1!.achouVerdadeiro).toBe(0);
    expect(c1!.regressao).toBeGreaterThan(0);
    expect(c2!.ok).toBe(true);
    expect(c2!.ingenuo.achouVerdadeiro).toBeGreaterThan(0);
    expect(c2!.train.achouVerdadeiro).toBeGreaterThan(0);
    expect(c2!.train.regressao).toBeLessThanOrEqual(NAIVE_BUDGET_TOLERANCE);
    expect(c2!.train.promocaoNula).toBeLessThanOrEqual(NAIVE_BUDGET_TOLERANCE);
  });
});

// ---------------------------------------------------------------------------
// 3. Cenários 1, 2 e 4 executados diretamente (sem rede)
// ---------------------------------------------------------------------------

describe('V5 — cenários 1 e 2 (6 variantes, n = 50)', () => {
  it('cenário 1 — efeito 0, 6 variantes: o ingênuo troca na maioria; ganho verdadeiro nulo', async () => {
    const c1 = await runScenario1({ sessions: 20 });
    expect(c1.ok).toBe(true);
    expect(c1.troca).toBeGreaterThan(0.5);
    expect(c1.ganhoVerdadeiroPp).toBe(0);
    expect(c1.achouVerdadeiro).toBe(0);
    expect(c1.leitura).toMatch(/maioria=true/);
    expect(c1.leitura).toMatch(/ganho verdadeiro 0\.0 p\.p\./);
    // A regressão é MEDIDA e reportada (amostra de avaliação independente).
    expect(c1.regressao).toBeGreaterThan(0);
    expect(c1.leitura).toMatch(/regressão na avaliação/);
  }, 60_000);

  it('cenário 2 — +20 pp em 1 de 6: os dois acham; o train não regride', async () => {
    const c2 = await runScenario2({ sessions: 8 });
    expect(c2.ok).toBe(true);
    expect(c2.ingenuo.achouVerdadeiro).toBeGreaterThan(0);
    expect(c2.train.achouVerdadeiro).toBeGreaterThan(0);
    expect(c2.train.regressao).toBeLessThanOrEqual(NAIVE_BUDGET_TOLERANCE);
    expect(c2.train.promocaoNula).toBeLessThanOrEqual(NAIVE_BUDGET_TOLERANCE);
    expect(c2.leitura).toMatch(/train não regride: true/);
  }, 90_000);
});

describe('V5 — cenário 4: caso real sem aprovação para no portão G6', () => {
  it('sem --g6: exit 10 (portão), decisões do dono, zero chamada/gasto', async () => {
    const out = await runRealMode({});
    expect(out.exit).toBe(EXIT.GATE_BLOCKED);
    expect(out.report.g6.status).toBe('blocked');
    expect(out.report.executado).toBe(false);
    expect(out.report.holdout.medicaoSomenteNoHoldout).toBe(true);
    expect(out.report.holdout.escolhaNoHoldout).toBe(false);
    expect(out.report.g6.decisoesPendentes.length).toBeGreaterThanOrEqual(3);
    expect(out.report.g6.decisoesPendentes.join('\n')).toMatch(/orçamento/i);
    expect(out.report.g6.issues.join('\n')).toMatch(/G6 não aprovado/);
    expect(out.report.gasto).toBeUndefined();
  });

  it('G6 inválido (sem orçamento/holdout pinado) também bloqueia com exit 10', async () => {
    const bad = join(tempHome, 'g6-bad.json');
    writeFileSync(bad, JSON.stringify({ formato: 'naive-baseline-g6@1', aprovadoPor: 'dono', aprovadoEm: new Date().toISOString(), conjunto: 'x' }));
    const issues = validateG6Approval(JSON.parse(readFileSync(bad, 'utf-8')) as unknown).issues;
    expect(issues.join('\n')).toMatch(/orcamentoUsd/);
    expect(issues.join('\n')).toMatch(/holdoutPinned/);
    const out = await runRealMode({ g6Path: bad });
    expect(out.exit).toBe(EXIT.GATE_BLOCKED);
    expect(out.report.executado).toBe(false);
  });

  it('G6 válido sem G3 (V2) também para no portão, sem executar/gastar', async () => {
    const good = join(tempHome, 'g6-good.json');
    writeFileSync(
      good,
      JSON.stringify({
        formato: 'naive-baseline-g6@1',
        aprovadoPor: 'dono',
        aprovadoEm: new Date().toISOString(),
        orcamentoUsd: 10,
        conjunto: 'conjunto-sintetico-v2',
        holdoutPinned: true,
      }),
    );
    const val = validateG6Approval(JSON.parse(readFileSync(good, 'utf-8')) as unknown);
    expect(val.issues).toEqual([]);
    expect(val.approval?.orcamentoUsd).toBe(10);
    const out = await runRealMode({ g6Path: good });
    expect(out.exit).toBe(EXIT.GATE_BLOCKED);
    expect(out.report.g6.status).toBe('aprovado');
    expect(out.report.executado).toBe(false);
    expect(out.report.issues.join('\n')).toMatch(/G3/);
  });

  it('o modo `real` do CLI sem G6 sai 10 sem tocar a rede', () => {
    const r = spawnSync(TSX, [SCRIPT_PATH, 'real'], {
      encoding: 'utf-8',
      timeout: 60_000,
      env: { ...process.env, HOME: tempHome, PROMPT_BUILDER_HOME: join(tempHome, '.prompt-builder') },
    });
    expect(r.status, r.stderr).toBe(EXIT.GATE_BLOCKED);
    expect(r.stderr).toMatch(/G6 BLOQUEADO|portão/i);
    const payload = JSON.parse(r.stdout.slice(r.stdout.indexOf('{'))) as { g6: { status: string }; executado: boolean };
    expect(payload.g6.status).toBe('blocked');
    expect(payload.executado).toBe(false);
  }, 60_000);

  it('G6 + G3 + config/dataset coerentes: devolve o plano (executado:false), ainda sem gastar', async () => {
    const datasetFile = join(tempHome, 'dataset.csv');
    const configFile = join(tempHome, 'arena.json');
    writeFileSync(datasetFile, 'question,expected\n"Pergunta PLANTADO-C01?","sim"\n');
    writeFileSync(configFile, JSON.stringify({ mode: 'training', stages: 1 }));
    const datasetSha = createHash('sha256').update(readFileSync(datasetFile)).digest('hex');
    const configSha = createHash('sha256').update(readFileSync(configFile)).digest('hex');
    const g3File = join(tempHome, 'g3.json');
    writeFileSync(
      g3File,
      JSON.stringify({
        format: 'caso-real-g3@1',
        aprovadoPor: 'dono',
        aprovadoEm: new Date().toISOString(),
        areaLgpd: 'livre',
        modelo: 'fake/a',
        promptInicial: 'Classifique e responda.',
        ganhoAlvoPp: 15,
        orcamentoUsd: 10,
        tetoDiarioUsd: 20,
        conjunto: { arquivo: datasetFile, sha256: datasetSha, itens: 1 },
        aprovacaoItens: { revisor: 'dono', aprovados: 1 },
      }),
    );
    const g6File = join(tempHome, 'g6-aprovado.json');
    writeFileSync(
      g6File,
      JSON.stringify({
        formato: 'naive-baseline-g6@1',
        aprovadoPor: 'dono',
        aprovadoEm: new Date().toISOString(),
        orcamentoUsd: 10,
        conjunto: datasetSha,
        holdoutPinned: true,
      }),
    );
    const ok = await runRealMode({ g6Path: g6File, g3Path: g3File, configPath: configFile, datasetPath: datasetFile });
    expect(ok.exit).toBe(EXIT.OK);
    expect(ok.report.g6.status).toBe('aprovado');
    expect(ok.report.executado).toBe(false);
    expect(ok.report.gasto).toBeUndefined();
    expect(ok.report.issues).toEqual([]);
    expect(ok.report.holdout.medicaoSomenteNoHoldout).toBe(true);
    expect(ok.report.nextSteps.join('\n')).toMatch(/holdout pinado/);
    // Hash do dataset divergente do aprovado no G3 → portão.
    writeFileSync(datasetFile, 'question,expected\n"Outro","nao"\n');
    const bad = await runRealMode({ g6Path: g6File, g3Path: g3File, configPath: configFile, datasetPath: datasetFile });
    expect(bad.exit).toBe(EXIT.GATE_BLOCKED);
    expect(bad.report.executado).toBe(false);
    expect(bad.report.issues.join('\n')).toMatch(/sha256 do dataset diverge/);
  });
});

// ---------------------------------------------------------------------------
// 4. Reprodução por seed: prefixo reduzido reexecutado = fixture
// ---------------------------------------------------------------------------

describe('V5 — reprodução por seed (prefixo reduzido da fixture)', () => {
  it('reexecuta o prefixo reduzido da fixture e bate campo a campo (grade completa)', async () => {
    const cells: BenchCell[] = fixture.grade.n.flatMap((n) =>
      fixture.grade.efeitoPp.map((effectPp) => ({ n, effectPp })),
    );
    const naiveVariants: Record<string, number> = {};
    const budgetTargets: Record<string, number> = {};
    for (const p of fixture.pares) {
      const key = pairKey(p.cell, p.arm);
      naiveVariants[key] = p.variantesIngenuo;
      budgetTargets[key] = p.orcamento.alvoChamadas;
    }
    const t0 = performance.now();
    const result: NaiveBaselineResult = await runNaiveBaseline({
      sessionsPerCell: fixture.grade.sessoesReduzido,
      reducedSessions: 0,
      cells,
      arms: fixture.grade.bracosTreino,
      naiveVariants,
      budgetTargets,
      skipScenarios: true,
      dataDir: mkdtempSync(join(tmpdir(), 'pb-v5-repro-')),
    });
    const elapsed = performance.now() - t0;
    expect(elapsed, `reprodução reduzida levou ${(elapsed / 1000).toFixed(1)}s`).toBeLessThan(120_000);
    const expected = fixture.reduzido;
    expect(result.pairs).toHaveLength(expected.length);
    expect(result.pairs).toEqual(expected);
    // A fixture inteira (grade reduzida) é determinística pela seed: o
    // serializador estável não muda entre duas execuções.
    expect(JSON.stringify(result.pairs)).toBe(JSON.stringify(expected));
    expect(result.orcamento.ok).toBe(true);
    expect(result.orcamento.diferencaMaxima).toBeLessThanOrEqual(NAIVE_BUDGET_TOLERANCE);
  }, 180_000);

  it('a linha de base serializada é estável e válida (sem timestamps)', () => {
    const doc = baselineFromNaiveResult({
      seed: fixture.seed,
      sessionsPerCell: fixture.grade.sessoesPorCelula,
      reducedSessions: fixture.grade.sessoesReduzido,
      pairs: fixture.pares,
      reduced: fixture.reduzido,
      orcamento: fixture.orcamento,
      cenarios: fixture.cenarios,
    });
    const json = JSON.stringify(doc);
    expect(json).not.toMatch(/geradoEm|timestamp|finishedAt|startedAt/);
    expect(doc).toMatchObject({ versao: 1, seed: fixture.seed });
    // O documento gravado pelo script tem a MESMA forma (chaves principais).
    expect(Object.keys(JSON.parse(JSON.stringify(doc)) as object).sort()).toEqual([
      'cenarios',
      'grade',
      'metodo',
      'orcamento',
      'pares',
      'reduzido',
      'ressalva',
      'seed',
      'versao',
    ]);
  });
});
