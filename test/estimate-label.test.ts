// F6 — estimativa fiel ao RÓTULO (`stage.expected`), à costura de variantes e
// ao dourado do motor LLM.
//
// Contratos provados aqui:
//  (i)   cenário com `expected` não chama juiz nem duelo LLM: `judge` e `duel`
//        ficam ZERO; o total cai para competidores, gabarito e reescritor;
//  (ii)  60 rotulados + 60 com referência humana: juiz/duelo só nos 60 sem
//        rótulo (proporção exata; com `judgeEngine: 'llm'` também);
//  (iii) `variantsCapFor` devolve 6 (TECHNIQUES_PER_ITERATION.max) para toda
//        config de hoje — costura aberta pela F6 para a E3;
//  (iv)  TESTE DOURADO: com `judgeEngine: 'llm'` e sem rótulo, a estimativa é
//        idêntica à de `main` (fixture gerada do `dist` de main em 2026-12-14).

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  CostCalibration,
  estimateInputFromConfig,
  estimateRunCost,
  type CostEstimate,
} from '../src/estimate.js';
import { parseModelsPayload } from '../src/openrouter.js';
import { variantsCapFor } from '../src/engine/trainingPolicy.js';
import { estimateLaunchCost } from '../src/engine/costConfirmation.js';
import type { RunConfig, StageSpec } from '../src/types.js';

/** Catálogo de trabalho (o mesmo do dourado): preços fixos e SEM raciocínio. */
const CATALOG = [
  { id: 'fake/a', name: 'fake/a', context_length: 128_000, pricing: { prompt: '0.000001', completion: '0.000002' }, supported_parameters: ['temperature', 'seed', 'max_tokens', 'response_format'] },
  { id: 'fake/b', name: 'fake/b', context_length: 128_000, pricing: { prompt: '0.000002', completion: '0.000004' }, supported_parameters: ['temperature', 'seed', 'max_tokens', 'response_format'] },
  { id: 'fake/judge', name: 'fake/judge', context_length: 128_000, pricing: { prompt: '0.000003', completion: '0.000015' }, supported_parameters: ['temperature', 'seed', 'max_tokens', 'response_format'] },
  { id: 'fake/ref', name: 'fake/ref', context_length: 128_000, pricing: { prompt: '0.000001', completion: '0.000002' }, supported_parameters: ['temperature', 'seed', 'max_tokens', 'response_format'] },
  { id: 'fake/gen', name: 'fake/gen', context_length: 128_000, pricing: { prompt: '0.000001', completion: '0.000002' }, supported_parameters: ['temperature', 'seed', 'max_tokens', 'response_format'] },
  { id: 'fake/opt', name: 'fake/opt', context_length: 128_000, pricing: { prompt: '0.000002', completion: '0.000004' }, supported_parameters: ['temperature', 'seed', 'max_tokens', 'response_format'] },
];
const MODELS = parseModelsPayload({ data: CATALOG });

const OPTS = { calibration: new CostCalibration(), decisionHistory: [] as unknown[] };

function stage(i: number, over: Partial<StageSpec> = {}): StageSpec {
  return {
    question: `Pergunta ${i}: como faço a troca do produto com defeito?`,
    productContext: 'Loja de eletrodomésticos; troca em até 30 dias com nota fiscal.',
    maxTokens: 300,
    ...over,
  };
}

const LABELED: Partial<StageSpec> = { expected: 'ok', labelSet: ['ok', 'falha'] };
const HUMAN_REF: Partial<StageSpec> = { reference: 'Abra a troca em até 30 dias com a nota fiscal.' };

function trainingConfig(over: Partial<RunConfig> = {}): RunConfig {
  return {
    mode: 'training',
    theme: 'suporte',
    stages: 120,
    iterations: 2,
    customStages: Array.from({ length: 120 }, (_, i) => stage(i, LABELED)),
    judgeModelIds: ['fake/judge'],
    referenceModelId: 'fake/ref',
    referenceJudging: true,
    contestantModelId: 'fake/a',
    basePrompt: 'Você é um atendente de suporte cordial.',
    techniqueIds: ['persona', 'cot', 'constraints'],
    optimizerModelId: 'fake/opt',
    finalists: 3,
    ...over,
  } as RunConfig;
}

function compareConfig(stages: StageSpec[], over: Partial<RunConfig> = {}): RunConfig {
  return {
    mode: 'compare',
    theme: 'suporte',
    stages: stages.length,
    customStages: stages,
    judgeModelIds: ['fake/judge'],
    referenceModelId: 'fake/ref',
    referenceJudging: true,
    competitorModelIds: ['fake/a', 'fake/b'],
    finalists: 2,
    ...over,
  } as RunConfig;
}

const est = (cfg: RunConfig): CostEstimate => estimateRunCost(estimateInputFromConfig(cfg), MODELS, OPTS);

describe('F6 (i) — cenário com `expected` não paga juiz nem duelo LLM', () => {
  it('120 rotulados, 5 participantes, 2 iterações: judge=0 e duel=0; total cai para competidor/gabarito/reescritor', () => {
    const cfg = trainingConfig();
    const rotulado = est(cfg);
    expect(rotulado.assumptions).toMatchObject({ stages: 120, iterations: 2, contestants: 5, labeledStages: 120 });
    expect(rotulado.byRole.judge).toBe(0);
    expect(rotulado.byRole.duel).toBe(0);
    expect(rotulado.assumptions.decisionCalls).toBe(0);
    // O total que sobra é competidores + gabarito + reescritor (o gabarito segue
    // a regra do motor: falta `reference` na lista, então ele é cobrado).
    expect(rotulado.byRole.competitor).toBeGreaterThan(0);
    expect(rotulado.byRole.gabarito).toBeGreaterThan(0);
    expect(rotulado.byRole.rewriter).toBeGreaterThan(0);
    expect(rotulado.byRole.datagen).toBe(0);
    expect(rotulado.assumptions.escalationRate).toMatchObject({ origin: 'prior', value: 1, n: 0 });

    // Sem rótulo, o mesmo trabalho pagaria juiz e duelo — a diferença é o que a F6 corrige.
    const semRotulo = est(
      trainingConfig({ customStages: Array.from({ length: 120 }, (_, i) => stage(i, HUMAN_REF)) }),
    );
    expect(semRotulo.byRole.judge).toBeGreaterThan(0);
    expect(semRotulo.byRole.duel).toBeGreaterThan(0);
    expect(rotulado.high).toBeLessThan(semRotulo.high);
    expect(semRotulo.assumptions.decisionCalls).toBeGreaterThan(0);
  });

  it('60 rotulados + 60 com referência humana: juiz e duelo cobrados só nos 60 sem rótulo', () => {
    const mistos = [
      ...Array.from({ length: 60 }, (_, i) => stage(i, LABELED)),
      ...Array.from({ length: 60 }, (_, i) => stage(60 + i, HUMAN_REF)),
    ];
    const todosSem = Array.from({ length: 120 }, (_, i) => stage(i, HUMAN_REF));
    const todosCom = Array.from({ length: 120 }, (_, i) => stage(i, LABELED));

    const m = est(compareConfig(mistos));
    const u = est(compareConfig(todosSem));
    const l = est(compareConfig(todosCom));

    expect(m.assumptions.labeledStages).toBe(60);
    expect(u.assumptions.labeledStages).toBe(0);
    expect(l.assumptions.labeledStages).toBe(120);
    // Proporção exata: metade das células → metade do custo de juiz e de duelo.
    expect(m.byRole.judge).toBeCloseTo(u.byRole.judge / 2, 12);
    expect(m.byRole.duel).toBeCloseTo(u.byRole.duel / 2, 12);
    expect(l.byRole.judge).toBe(0);
    expect(l.byRole.duel).toBe(0);
    // Os demais papéis não mudam com o rótulo.
    expect(m.byRole.competitor).toBeCloseTo(u.byRole.competitor, 12);
    expect(m.byRole.gabarito).toBeCloseTo(u.byRole.gabarito, 12);
    // decisionCalls acompanha as células sem rótulo (juiz 60×2 + duelo 60×2 ordens).
    expect(m.assumptions.decisionCalls).toBe(60 * 2 + 60 * 1 * 2);
    expect(u.assumptions.decisionCalls).toBe(120 * 2 + 120 * 1 * 2);
    expect(l.assumptions.decisionCalls).toBe(0);

    // O mesmo vale com o painel LLM puro (`judgeEngine: 'llm'`): rótulo também não chama LLM.
    const mLlm = est(compareConfig(mistos, { judgeEngine: 'llm' }));
    const uLlm = est(compareConfig(todosSem, { judgeEngine: 'llm' }));
    expect(mLlm.byRole.judge).toBeCloseTo(uLlm.byRole.judge / 2, 12);
    expect(mLlm.byRole.duel).toBeCloseTo(uLlm.byRole.duel / 2, 12);
    expect(mLlm.assumptions.decisionCalls).toBe(0);
  });

  it('seed: cenários do `scenarioSeed` com expected também contam como rotulados', () => {
    const seed = [
      stage(0, LABELED),
      stage(1, LABELED),
      stage(2, LABELED),
      stage(3),
      stage(4),
    ];
    const cfg = {
      mode: 'compare',
      theme: 'suporte',
      stages: 5,
      scenarioSeed: seed,
      judgeModelIds: ['fake/judge'],
      referenceModelId: 'fake/ref',
      referenceJudging: true,
      competitorModelIds: ['fake/a', 'fake/b'],
      finalists: 2,
    } as unknown as RunConfig;
    const e = est(cfg);
    expect(e.assumptions.labeledStages).toBe(3);
    // 3 de 5 rotulados → juiz cobrado só em 2 cenários (2 × 2 células).
    expect(e.assumptions.decisionCalls).toBeGreaterThan(0);
    const semLabel = est({ ...cfg, scenarioSeed: seed.map((s) => stage(0, HUMAN_REF)) } as RunConfig);
    expect(e.byRole.judge).toBeCloseTo(semLabel.byRole.judge * (2 / 5), 12);
  });
});

describe('F6 (iii) — costura `variantsCapFor`', () => {
  it('sem `candidates.perIteration` devolve 6; com o campo (E3) devolve o valor configurado (1..24)', () => {
    const cfgs = [
      compareConfig([stage(0), stage(1)]),
      { mode: 'variation', theme: 't', stages: 2, contestantModelId: 'fake/a', techniqueIds: ['persona', 'cot'] },
      trainingConfig(),
      undefined,
    ];
    for (const cfg of cfgs) expect(variantsCapFor(cfg as never)).toBe(6);
    // E3 — a corrida passou no portão de evidência: o teto lê o campo (1..24).
    expect(variantsCapFor(trainingConfig({ candidates: { perIteration: 12 } } as Partial<RunConfig>) as never)).toBe(12);
    expect(variantsCapFor(trainingConfig({ candidates: { perIteration: 8 } } as Partial<RunConfig>) as never)).toBe(8);
    expect(variantsCapFor(trainingConfig({ candidates: { perIteration: 3 } } as Partial<RunConfig>) as never)).toBe(3);
  });

  it('a estimativa usa a costura: 8 técnicas no treino continuam valendo 6 por iteração', () => {
    const cfg = trainingConfig({
      techniqueIds: ['persona', 'cot', 'constraints', 'format', 'fewshot', 'specificity', 'role', 'stepback'],
    });
    const input = estimateInputFromConfig(cfg);
    expect(input.variantsPerIteration).toBe(6);
    // 6 técnicas + base + carry = 8 participantes.
    expect(input.contestantModelIds).toHaveLength(8);
  });
});

describe('F6 (iv) — dourado: `judgeEngine: "llm"` sem rótulo é idêntico a main', () => {
  interface Golden {
    catalog: unknown[];
    expected: Record<
      string,
      Omit<CostEstimate, 'assumptions'> & {
        assumptions: Omit<CostEstimate['assumptions'], 'labeledStages' | 'decisionCalls' | 'escalationRate'>;
      }
    >;
  }
  const golden = JSON.parse(
    readFileSync(fileURLToPath(new URL('./fixtures/estimate-golden-llm.json', import.meta.url)), 'utf8'),
  ) as Golden;
  const models = parseModelsPayload({ data: golden.catalog });

  const configs: Record<string, [RunConfig, { holdoutStages?: number }]> = {
    compare: [
      {
        mode: 'compare',
        theme: 'suporte',
        stages: 4,
        datagenModelId: 'fake/gen',
        judgeModelIds: ['fake/judge'],
        referenceModelId: 'fake/ref',
        referenceJudging: true,
        competitorModelIds: ['fake/a', 'fake/b'],
        finalists: 2,
        maxOutputTokens: 600,
        judgeEngine: 'llm',
      } as RunConfig,
      {},
    ],
    'training-holdout': [
      {
        mode: 'training',
        theme: 'suporte',
        stages: 12,
        iterations: 2,
        datagenModelId: 'fake/gen',
        judgeModelIds: ['fake/judge'],
        referenceModelId: 'fake/ref',
        referenceJudging: true,
        contestantModelId: 'fake/a',
        basePrompt: 'Voce e um atendente.',
        techniqueIds: ['persona', 'cot', 'constraints', 'format'],
        optimizerModelId: 'fake/opt',
        finalists: 2,
        maxOutputTokens: 600,
        judgeEngine: 'llm',
      } as RunConfig,
      { holdoutStages: 4 },
    ],
    'variation-listwise': [
      {
        mode: 'variation',
        theme: 'suporte',
        stages: 6,
        datagenModelId: 'fake/gen',
        judgeModelIds: ['fake/judge'],
        referenceJudging: false,
        contestantModelId: 'fake/a',
        basePrompt: 'Voce e um atendente.',
        techniqueIds: ['persona', 'cot'],
        optimizerModelId: 'fake/opt',
        duels: false,
        maxOutputTokens: 600,
        judgeEngine: 'llm',
      } as RunConfig,
      {},
    ],
  };

  it('as três configs (compare, training+holdout, variation listwise) batem campo a campo com o dourado', () => {
    for (const [nome, [cfg, opts]] of Object.entries(configs)) {
      const e = estimateRunCost(estimateInputFromConfig(cfg, opts), models, {
        calibration: new CostCalibration(),
        decisionHistory: [],
      });
      const { labeledStages, decisionCalls, escalationRate, ...oldAssumptions } = e.assumptions;
      const atual = { ...e, assumptions: oldAssumptions };
      expect(atual, `${nome}: divergiu do dourado de main`).toEqual(golden.expected[nome]);
      // Campos novos (F6) declarados mesmo no caminho LLM.
      expect(labeledStages).toBe(0);
      expect(decisionCalls).toBe(0);
      expect(escalationRate).toMatchObject({ origin: 'prior', value: 1, n: 0 });
    }
  });
});

describe('F6 — SPA (mesmo estimador, via shim `costConfirmation`)', () => {
  it('todo rotulado: drivers não cobram julgamento/duelo e a soma fecha com a ponta alta', () => {
    const est = estimateLaunchCost(trainingConfig(), MODELS);
    expect(est.assumptions.labeledStages).toBe(120);
    expect(est.assumptions.decisionCalls).toBe(0);
    expect(est.drivers.reduce((s, d) => s + d.usd, 0)).toBeCloseTo(est.high, 10);
    expect(est.drivers.some((d) => d.role === 'judge' || d.role === 'duel')).toBe(false);
  });

  it('60 rotulados + 60 com referência humana: drivers de juiz/duelo contam só os 60 sem rótulo', () => {
    const mistos = [
      ...Array.from({ length: 60 }, (_, i) => stage(i, LABELED)),
      ...Array.from({ length: 60 }, (_, i) => stage(60 + i, HUMAN_REF)),
    ];
    const est = estimateLaunchCost(compareConfig(mistos), MODELS);
    expect(est.assumptions.labeledStages).toBe(60);
    expect(est.drivers.reduce((s, d) => s + d.usd, 0)).toBeCloseTo(est.high, 10);
    const calls = (role: string) => est.drivers.find((d) => d.role === role)?.calls ?? 0;
    // 60 cenários × 2 participantes × 1 juiz; duelo: 60 cenários × 1 par × 2 ordens.
    expect(calls('judge')).toBe(60 * 2);
    expect(calls('duel')).toBe(60 * 2);
    expect(calls('competitor')).toBe(120 * 2);
    expect(calls('gabarito')).toBe(120);
  });
});
