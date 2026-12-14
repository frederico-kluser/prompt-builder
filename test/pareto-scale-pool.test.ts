// P3 — CENÁRIOS DE MECÂNICA DO POOL (ROADMAP §7 P3, cenários 4 e 5).
//
// Stubs determinísticos (orchestrator/variator) sobre o trainer REAL, como em
// `test/trainer-pareto.test.ts`:
//   • cenário 4 — cenários de UMA fatia só com `paretoPool: 3`: elitismo
//     EXPLÍCITO, como hoje (sem `record.pool`, `paretoMetrics.mode: 'elitismo'`);
//   • cenário 5 — n = 15 com 3 fatias, `paretoPool: 3` + cobertura: pool ATIVO
//     (modo Pareto, 2 membros incomparáveis), cobertura DESLIGADA (n < 20) e
//     ALERTA DE RUÍDO no log; com a cobertura desligada a escolha do pai é o
//     rodízio pelo menos usado (não a cobertura).
//
// A comparação em escala (n = 200/400, arranjos, H0) vive em
// `test/pareto-scale.test.ts` e no fixture `test/fixtures/pareto-pool-baseline.json`.

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type {
  Contestant,
  RunRecord,
  SessionRecord,
  StageSpec,
  TrainingConfig,
  Verdict,
} from '../src/types.js';
import { PARETO_MIN_N } from '../src/engine/pareto.js';

// ----------------------------------------------------------------------------
// Dublês determinísticos (orchestrator/variator) — sem rede, sem gasto.
// ----------------------------------------------------------------------------

const dubles = vi.hoisted(() => {
  type Kind = 'selection' | 'reeval' | 'holdout';
  interface Ctx {
    kind: Kind;
    iteration: number;
    scenario: number;
  }
  const estado: {
    politica: (ctx: Ctx, contestantId: string) => Verdict | undefined;
    nCenarios: number;
    variantes: string[];
    /** Fatias por cenário; vazio = cenário sem currículo (fatia única 'geral'). */
    fatias: string[];
    geracoes: { basePrompt?: string; analysisHint?: string; carryPrompt?: string }[];
  } = {
    politica: () => 'parcial',
    nCenarios: 15,
    variantes: ['v0', 'v1', 'v2'],
    fatias: ['A', 'B', 'C'],
    geracoes: [],
  };

  function fakeRun(config: Record<string, unknown>, _key: string, opts: Record<string, unknown>): RunRecord {
    const contestants = opts.contestants as Contestant[];
    const pinned = opts.pinnedStages as StageSpec[] | undefined;
    const iteration = opts.iteration as number;
    const kind: Kind = contestants.some((c) => c.id === 'holdout-control')
      ? 'holdout'
      : config.duels === false
        ? 'reeval'
        : 'selection';
    const specs: StageSpec[] =
      pinned ??
      Array.from({ length: estado.nCenarios }, (_, i) => {
        const fatia = estado.fatias.length ? estado.fatias[i % estado.fatias.length] : undefined;
        return {
          question: `cenario ${i}`,
          productContext: 'ctx',
          maxTokens: 100,
          reference: 'ref',
          ...(fatia ? { dimensionTags: [fatia] } : {}),
        };
      });
    const stages = specs.map((spec, i) => {
      const scenario = Number(spec.question.replace('cenario ', ''));
      const verdictByContestant: Record<string, Verdict> = {};
      const explanationByContestant: Record<string, string> = {};
      for (const c of contestants) {
        const v = estado.politica({ kind, iteration, scenario }, c.id);
        if (v) verdictByContestant[c.id] = v;
        explanationByContestant[c.id] = `motivo-${c.id}-it${iteration}-c${scenario}`;
      }
      return {
        index: i,
        spec,
        responses: [],
        referenceJudge: { verdictByContestant, explanationByContestant, judgeModelId: 'fake/judge' },
        startedAt: '2026-09-27T00:00:00.000Z',
      };
    });
    const score = { resolve: 1, parcial: 0.5, nao: 0 } as const;
    const judgeScoreByContestant = Object.fromEntries(
      contestants.map((c) => {
        const vs = stages
          .map((s) => (s.referenceJudge as { verdictByContestant: Record<string, Verdict> }).verdictByContestant[c.id])
          .filter((v): v is Verdict => v !== undefined);
        return [c.id, vs.length ? (vs.reduce((a, v) => a + score[v], 0) / vs.length) * 100 : 0];
      }),
    );
    return {
      id: opts.runId as string,
      status: 'finished',
      config,
      mode: 'variation',
      contestants,
      stages,
      scoreboard: {},
      judgeScoreByContestant,
      totalCostUsd: 0,
      startedAt: '2026-09-27T00:00:00.000Z',
      finishedAt: '2026-09-27T00:00:01.000Z',
      sessionId: opts.sessionId as string,
      iteration,
    } as unknown as RunRecord;
  }

  function fakeGenerate(p: {
    modelId: string;
    includeOriginal?: boolean;
    originalPrompt?: string;
    carryPrompt?: string;
    basePrompt?: string;
    analysisHint?: string;
  }): Contestant[] {
    estado.geracoes.push({
      basePrompt: p.basePrompt,
      analysisHint: p.analysisHint,
      carryPrompt: p.carryPrompt,
    });
    const out: Contestant[] = [];
    if (p.includeOriginal && p.originalPrompt) {
      out.push({ id: 'original', label: 'Original', modelId: p.modelId, systemPrompt: p.originalPrompt });
    }
    if (p.carryPrompt) out.push({ id: 'carry', label: 'Carry', modelId: p.modelId, systemPrompt: p.carryPrompt });
    for (const id of estado.variantes) {
      out.push({ id, label: id, modelId: p.modelId, systemPrompt: `prompt ${id} da geracao` });
    }
    return out;
  }

  return { estado, fakeRun, fakeGenerate };
});

vi.mock('../src/orchestrator.js', async (orig) => ({
  ...(await orig<typeof import('../src/orchestrator.js')>()),
  runToCompletion: vi.fn(async (c: Record<string, unknown>, k: string, o: Record<string, unknown>) =>
    dubles.fakeRun(c, k, o),
  ),
}));
vi.mock('../src/variator.js', async (orig) => ({
  ...(await orig<typeof import('../src/variator.js')>()),
  generateContestants: vi.fn(async (p: Parameters<typeof dubles.fakeGenerate>[0]) => dubles.fakeGenerate(p)),
}));

import { trainToCompletion } from '../src/trainer.js';
import { createGateway, setDefaultGateway, type OpenRouterGateway } from '../src/openrouter.js';
import { getDataDir, setDataDir } from '../src/storage.js';
import { fakeOpenRouter, catalogItem, noSleep } from './fakeOpenRouter.js';

const KEY = 'sk-or-v1-fake-key-para-teste-p3-0000000000';
const BASE = 'Voce e um atendente de suporte. Responda com base no contexto do produto.';

function config(over: Partial<TrainingConfig> = {}): TrainingConfig {
  return {
    mode: 'training',
    theme: 'suporte ao cliente',
    stages: 15,
    datagenModelId: 'fake/gen',
    judgeModelIds: ['fake/judge'],
    referenceModelId: 'fake/ref',
    referenceJudging: true,
    contestantModelId: 'fake/a',
    basePrompt: BASE,
    iterations: 3,
    holdoutRatio: 0.3,
    feedbackDriven: false,
    timeoutMs: 5_000,
    ...over,
  } as TrainingConfig;
}

let dir: string;
let dataDirAnterior: string;
let prevGw: OpenRouterGateway;
beforeAll(() => {
  dataDirAnterior = getDataDir();
  dir = mkdtempSync(join(tmpdir(), 'pb-p3-pool-'));
  setDataDir(dir);
  const fake = fakeOpenRouter({
    catalog: ['fake/gen', 'fake/ref', 'fake/judge', 'fake/a'].map((id) => catalogItem(id, 1e-6, 2e-6)),
    chat: () => {
      throw new Error('o teste stub não deveria chamar chat/completions');
    },
  });
  prevGw = setDefaultGateway(createGateway({ fetch: fake.fetch, sleep: noSleep }));
});
afterAll(() => {
  setDefaultGateway(prevGw);
  setDataDir(dataDirAnterior);
  rmSync(dir, { recursive: true, force: true });
});
beforeEach(() => {
  dubles.estado.nCenarios = 15;
  dubles.estado.variantes = ['v0', 'v1', 'v2'];
  dubles.estado.fatias = ['A', 'B', 'C'];
  dubles.estado.politica = () => 'parcial';
  dubles.estado.geracoes = [];
});

async function treinar(cfg: TrainingConfig, logs: string[]): Promise<SessionRecord> {
  const espiao = vi.spyOn(console, 'error').mockImplementation((...a: unknown[]) => {
    logs.push(a.map(String).join(' '));
  });
  try {
    return await trainToCompletion(cfg, KEY);
  } finally {
    espiao.mockRestore();
  }
}

// ---------------------------------------------------------------------------
// Cenário 4 — fatia única: elitismo explícito mesmo com paretoPool 3
// ---------------------------------------------------------------------------

describe('P3 cenário 4 — fatia única com pool 3: elitismo explícito, como hoje', () => {
  it('sem currículo (uma fatia "geral") o pool NÃO se forma e o record diz elitismo', async () => {
    dubles.estado.fatias = []; // todos os cenários caem em 'geral'
    dubles.estado.nCenarios = 12;
    // v0 resolve tudo na iteração 0 (promove); nada muda o fato de haver 1 fatia.
    dubles.estado.politica = (c, id) => (c.iteration === 0 && id === 'v0' ? 'resolve' : 'nao');
    const logs: string[] = [];
    const rec = await treinar(config({ stages: 12, paretoPool: 3, paretoCoverageSampling: true }), logs);
    expect(rec.status, rec.error).toBe('finished');
    // Elitismo explícito: sem pool no record; diagnóstico diz 'elitismo'.
    expect(rec.pool).toBeUndefined();
    expect(rec.paretoMetrics).toMatchObject({
      mode: 'elitismo',
      n: 12,
      frontSize: 1,
      nonDominatedPairFraction: 0,
    });
    // Nenhum log de pool Pareto (o diagnóstico é silencioso no elitismo).
    expect(logs.some((l) => l.includes('pool Pareto:'))).toBe(false);
  });

  it('o resultado é o mesmo com pool 1 (default) — a fatia única não liga o pool', async () => {
    dubles.estado.fatias = [];
    dubles.estado.nCenarios = 12;
    dubles.estado.politica = (c, id) => (c.iteration === 0 && id === 'v0' ? 'resolve' : 'nao');
    const rec3 = await treinar(config({ stages: 12, paretoPool: 3, paretoCoverageSampling: true }), []);
    dubles.estado.geracoes = [];
    const rec1 = await treinar(config({ stages: 12, paretoPool: 1 }), []);
    expect(rec3.status, rec3.error).toBe('finished');
    expect(rec1.status, rec1.error).toBe('finished');
    expect(rec3.paretoMetrics).toEqual(rec1.paretoMetrics);
    expect(rec3.bestPromptByIteration.map((b) => [b.iteration, b.winnerContestantId])).toEqual(
      rec1.bestPromptByIteration.map((b) => [b.iteration, b.winnerContestantId]),
    );
  });
});

// ---------------------------------------------------------------------------
// Cenário 5 — n = 15 com 3 fatias: pool ativo, cobertura desligada (n < 20) e
// alerta de ruído do front.
// ---------------------------------------------------------------------------

describe('P3 cenário 5 — n = 15 com 3 fatias, pool 3 + cobertura', () => {
  // Duas promoções em fatias diferentes, com bySlice INCOMPARÁVEIS:
  //   it0: v0 resolve A e B, parcial em C → {A:100, B:100, C:50}
  //   it1: v1 parcial em A e B, resolve C → {A:50, B:50, C:100}
  //   (a régua em it1 é 'nao' em tudo; v1 vence em todos os cenários)
  //   it2: sem promoção — só interessa ver QUAL pai o pool escolheu.
  // Com n = 15 (< PARETO_MIN_N = 20), a amostragem ∝ cobertura fica DESLIGADA:
  // o pai de it2 é o rodízio pelo menos usado (it-1, ainda não usado), não a
  // cobertura (que preferiria it-0, que venceu A e B).
  const politicaTresFatias = (c: { iteration: number; scenario: number }, id: string): Verdict | undefined => {
    const fatia = dubles.estado.fatias[c.scenario % dubles.estado.fatias.length];
    if (c.iteration === 0) {
      const regua = id === 'original';
      if (id === 'v0') return fatia === 'C' ? 'parcial' : 'resolve';
      return regua ? 'nao' : 'nao';
    }
    if (c.iteration === 1) {
      if (id === 'v1') return fatia === 'C' ? 'resolve' : 'parcial';
      return 'nao';
    }
    return 'nao';
  };

  it('pool forma, modo é pareto, n < 20 desliga a cobertura e o front ruidoso dispara o ALERTA', async () => {
    expect(PARETO_MIN_N).toBe(20);
    dubles.estado.fatias = ['A', 'B', 'C'];
    dubles.estado.nCenarios = 15;
    dubles.estado.politica = politicaTresFatias;
    const logs: string[] = [];
    const rec = await treinar(config({ paretoPool: 3, paretoCoverageSampling: true }), logs);
    expect(rec.status, rec.error).toBe('finished');
    // Pool ATIVO: 2 promoções em fatias diferentes ⇒ 2 membros incomparáveis.
    expect(rec.pool).toHaveLength(2);
    expect(rec.pool).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: 'it-0', bySlice: { A: 100, B: 100, C: 50 } }),
        expect.objectContaining({ id: 'it-1', bySlice: { A: 50, B: 50, C: 100 } }),
      ]),
    );
    // n = 15 < 20: cobertura DESLIGADA e front = ruído (pares não dominados 100%).
    expect(rec.paretoMetrics).toMatchObject({
      mode: 'pareto',
      n: 15,
      frontSize: 2,
      nonDominatedPairFraction: 1,
      noiseAlert: true,
    });
    expect(rec.paretoMetrics!.n).toBeLessThan(PARETO_MIN_N);
    expect(logs.some((l) => l.includes('ALERTA: front = RUIDO'))).toBe(true);
    // Prova comportamental da cobertura desligada: no it2 o pai é o membro
    // menos usado (it-1 → prompt 'prompt v1 da geracao'), embora a cobertura
    // (se ligada) preferisse it-0 (venceu A e B contra 5 cenários de it-1).
    const geracaoIt2 = dubles.estado.geracoes[2]?.basePrompt ?? '';
    expect(geracaoIt2).toBe('prompt v1 da geracao');
    // O uso do pool entra no diagnóstico: it-1 ainda não tinha sido usado.
    expect(rec.bestPromptByIteration).toHaveLength(3);
  });

  it('n = 15 com pool 1 (sem pool) não forma pool nem alerta — o efeito é do pool 3', async () => {
    dubles.estado.fatias = ['A', 'B', 'C'];
    dubles.estado.nCenarios = 15;
    dubles.estado.politica = politicaTresFatias;
    const logs: string[] = [];
    const rec = await treinar(config({ paretoPool: 1 }), logs);
    expect(rec.status, rec.error).toBe('finished');
    expect(rec.pool).toBeUndefined();
    expect(rec.paretoMetrics).toMatchObject({ mode: 'elitismo', n: 15 });
    expect(logs.some((l) => l.includes('ALERTA: front = RUIDO'))).toBe(false);
  });
});
