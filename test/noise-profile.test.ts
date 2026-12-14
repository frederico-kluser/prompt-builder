// F3 — Ruído medido (núcleo puro): σd com limite superior de confiança,
// taxa de troca com IC de Wilson, n efetivo, chave do perfil (modelo ×
// temperatura × esforço × contrato do juiz × cenários), hash do conjunto de
// cenários e extração do histórico (régua × variantes).
//
// Cenário 1 da task: fixture com 40 pares e 3 trocas → taxa 7,5% com o Wilson
// esperado e σd igual ao calculado à mão (mesma fórmula de `sigmaFromPilot`).

import { describe, expect, it } from 'vitest';
import {
  MIN_NOISE_PAIRS,
  makeNoiseKey,
  makeNoiseProfile,
  measureNoiseFromPairs,
  noiseHistoryFromEntries,
  noiseJudgeContractHash,
  noiseKeyPartsForConfig,
  noisePairsFromRunRecord,
  noiseProfileKeyForConfig,
  noiseProfileMatchesParts,
  parseNoiseProfile,
  scenarioSetHashForConfig,
  scenariosHashOf,
  type NoiseProfile,
} from '../src/engine/noiseProfile.js';
import { wilson } from '../src/engine/calibration.js';
import { chi2Quantile, upperSigmaFromSample, type PairScore } from '../src/stats.js';
import type { RunConfig, RunRecord, StageRecord, StageSpec, Verdict } from '../src/types.js';

function scen(i: number, over: Partial<StageSpec> = {}): StageSpec {
  return {
    question: `Pergunta ${i}: como troco o produto com defeito?`,
    productContext: 'Loja de eletrodomésticos; troca em até 30 dias.',
    maxTokens: 300,
    ...over,
  };
}

function trainingConfig(over: Partial<RunConfig> = {}): RunConfig {
  return {
    mode: 'training',
    theme: 'suporte',
    stages: 20,
    iterations: 2,
    datagenModelId: 'fake/gen',
    judgeModelIds: ['fake/judge'],
    referenceModelId: 'fake/ref',
    referenceJudging: true,
    contestantModelId: 'fake/a',
    basePrompt: 'Você é um atendente cordial.',
    temperature: 0.2,
    reasoning: { competitor: 'high' },
    techniqueIds: ['persona', 'cot'],
    customStages: Array.from({ length: 20 }, (_, i) => scen(i)),
    ...over,
  } as RunConfig;
}

describe('cenário 1 — 40 pares, 3 trocas: taxa 7,5% (Wilson) e σd à mão', () => {
  const first: PairScore[] = Array.from({ length: 40 }, () => 0);
  // 3 trocas: 0 → 1 (veredito 'nao' → 'resolve') em 3 pares; 37 iguais.
  const second: PairScore[] = first.map((_, i) => (i < 3 ? 1 : 0));

  it('swapRate = 3/40 = 7,5% com IC95% de Wilson igual ao da biblioteca', () => {
    const m = measureNoiseFromPairs(first, second);
    expect(m.pairs).toBe(40);
    expect(m.pairsNominal).toBe(40);
    expect(m.excludedPairs).toBe(0);
    expect(m.swaps).toBe(3);
    expect(m.swapRate).toBeCloseTo(0.075, 12);
    const w = wilson(3, 40).ci95!;
    expect(m.swapWilson.low).toBeCloseTo(w.low, 12);
    expect(m.swapWilson.high).toBeCloseTo(w.high, 12);
    // valores conferidos à mão: IC95% de Wilson para 3/40 ≈ [0,026; 0,190]
    expect(m.swapWilson.low).toBeGreaterThan(0.02);
    expect(m.swapWilson.low).toBeLessThan(0.03);
    expect(m.swapWilson.high).toBeGreaterThan(0.18);
    expect(m.swapWilson.high).toBeLessThan(0.20);
  });

  it('σd = limite superior de confiança do DP amostral das diferenças (conta à mão)', () => {
    const n = 40;
    const diffs = [...Array(37).fill(0), ...Array(3).fill(1)];
    const mean = diffs.reduce((s, x) => s + x, 0) / n;
    const variance = diffs.reduce((s, x) => s + (x - mean) ** 2, 0) / (n - 1);
    const sd = Math.sqrt(variance);
    const chi2 = chi2Quantile(0.05, n - 1);
    const expectedUpper = sd * Math.sqrt((n - 1) / chi2);

    const m = measureNoiseFromPairs(first, second);
    expect(m.meanDiff).toBeCloseTo(3 / 40, 12);
    expect(m.meanDiffPp).toBeCloseTo(7.5, 12);
    expect(m.sigmaPoint).toBeCloseTo(sd, 12);
    expect(m.sigmaD).toBeCloseTo(expectedUpper, 12);
    // a mesma conta que o `sigmaFromPilot` usa como limite superior do IC
    expect(m.sigmaD).toBeCloseTo(upperSigmaFromSample(sd, n)!, 12);
    expect(m.sigmaD).toBeGreaterThan(m.sigmaPoint); // conservador (limite superior)
    expect(m.usable).toBe(true);
  });

  it('pares com observação ausente em qualquer lado saem do n efetivo (nunca imputados)', () => {
    const a: PairScore[] = [1, null, 0.5, undefined, 1, 0];
    const b: PairScore[] = [1, 1, 0, 0.5, null, 0];
    const m = measureNoiseFromPairs(a, b);
    expect(m.pairsNominal).toBe(6);
    expect(m.pairs).toBe(3); // (1,1), (0.5,0)? não: ver abaixo
    expect(m.excludedPairs).toBe(3);
  });
});

describe('piso de pares efetivos', () => {
  it('menos de 5 pares (MIN_NOISE_PAIRS) não é utilizável', () => {
    const a: PairScore[] = [1, 0, 1, 0];
    const b: PairScore[] = [1, 0, 0, 0];
    const m = measureNoiseFromPairs(a, b);
    expect(m.pairs).toBe(4);
    expect(m.usable).toBe(false);
    expect(MIN_NOISE_PAIRS).toBe(5);
  });

  it('5 pares efetivos já é utilizável; todos iguais ⇒ σd 0 (sem trocas)', () => {
    const a: PairScore[] = [1, 0.5, 0, 1, 0.5];
    const m = measureNoiseFromPairs(a, [...a]);
    expect(m.pairs).toBe(5);
    expect(m.swaps).toBe(0);
    expect(m.sigmaD).toBe(0);
    expect(m.usable).toBe(true);
  });
});

describe('chave do perfil: modelo × temperatura × esforço × contrato do juiz × cenários', () => {
  const base = trainingConfig();
  const keyOf = (cfg: RunConfig, opts?: Parameters<typeof noiseKeyPartsForConfig>[1]) =>
    noiseProfileKeyForConfig(cfg, opts);

  it('é determinística e estável para o mesmo config', () => {
    const k1 = keyOf(base);
    const k2 = keyOf(trainingConfig());
    expect(k1).toBe(k2);
    expect(k1).toMatch(/^[a-f0-9]{64}$/);
    expect(noiseKeyPartsForConfig(base)).toMatchObject({
      modelId: 'fake/a',
      temperature: 0.2,
      effort: 'high',
    });
  });

  it('mudou modelo, temperatura, esforço ou contrato do juiz ⇒ chave diferente', () => {
    const k = keyOf(base);
    expect(keyOf(trainingConfig({ contestantModelId: 'fake/b' }))).not.toBe(k);
    expect(keyOf(trainingConfig({ temperature: 0.9 }))).not.toBe(k);
    expect(keyOf(trainingConfig({ reasoning: { competitor: 'low' } }))).not.toBe(k);
    // contrato do juiz: motor, painel, modelo de decisão, bandas, passes
    expect(keyOf(trainingConfig({ judgeEngine: 'llm' }))).not.toBe(k);
    expect(keyOf(trainingConfig({ judgeModelIds: ['fake/judge2'] }))).not.toBe(k);
    expect(keyOf(trainingConfig({ decisionJudge: { decisionModelId: 'outro/modelo' } }))).not.toBe(k);
    expect(keyOf(trainingConfig({ decisionJudge: { autoBand: 0.7 } }))).not.toBe(k);
    expect(keyOf(trainingConfig({ judgePasses: 2 }))).not.toBe(k);
    expect(keyOf(trainingConfig({ reasoning: { competitor: 'high', judge: 'low' } }))).not.toBe(k);
    expect(keyOf(trainingConfig({ judgeCascade: { cheap: ['fake/j1', 'fake/j2'], strong: 'fake/j3' } }))).not.toBe(k);
  });

  it('hash do contrato do juiz muda com o modelo de decisão/bandas (não é só o painel)', () => {
    const h = noiseJudgeContractHash(base);
    expect(noiseJudgeContractHash(trainingConfig())).toBe(h);
    expect(noiseJudgeContractHash(trainingConfig({ decisionJudge: { decisionModelId: 'x/y' } }))).not.toBe(h);
    expect(noiseJudgeContractHash(trainingConfig({ decisionJudge: { hitlBand: 0.3 } }))).not.toBe(h);
    expect(noiseJudgeContractHash(trainingConfig({ judgeEngine: 'llm' }))).not.toBe(h);
  });

  it('mudou o conjunto de cenários (pergunta/contexto/expected) ⇒ chave diferente', () => {
    const k = keyOf(base);
    const mudeiPergunta = trainingConfig({
      customStages: base.customStages!.map((s, i) => (i === 3 ? { ...s, question: 'Outra pergunta' } : s)),
    });
    const mudeiContexto = trainingConfig({
      customStages: base.customStages!.map((s, i) => (i === 0 ? { ...s, productContext: 'Outro contexto' } : s)),
    });
    const mudeiExpected = trainingConfig({
      customStages: base.customStages!.map((s, i) => (i === 0 ? { ...s, expected: 'ok', labelSet: ['ok', 'falha'] } : s)),
    });
    expect(keyOf(mudeiPergunta)).not.toBe(k);
    expect(keyOf(mudeiContexto)).not.toBe(k);
    expect(keyOf(mudeiExpected)).not.toBe(k);
    // campos de operação/proveniência não mudam o conjunto
    const soOrigem = trainingConfig({
      customStages: base.customStages!.map((s) => ({ ...s, origin: 'import' as const, observedAt: '2026-01-01T00:00:00.000Z' })),
    });
    expect(keyOf(soOrigem)).toBe(k);
  });

  it('config sem cenários pinados hasheia o PLANO de geração (tema/briefing/N/idiomas/gerador)', () => {
    const semCenarios = trainingConfig({ customStages: undefined, scenarioSeed: undefined, stages: 20 });
    const k = scenarioSetHashForConfig(semCenarios);
    expect(scenarioSetHashForConfig(trainingConfig({ customStages: undefined, stages: 20, scenarioBrief: 'outro' }))).not.toBe(k);
    expect(scenarioSetHashForConfig(trainingConfig({ customStages: undefined, stages: 30 }))).not.toBe(k);
    expect(scenarioSetHashForConfig(trainingConfig({ customStages: undefined, stages: 20, languages: ['en'] }))).not.toBe(k);
    // `--scenarios N` (override) entra no hash; o mesmo N reproduz o mesmo hash
    expect(scenarioSetHashForConfig(semCenarios, { stages: 40 })).not.toBe(k);
    expect(scenarioSetHashForConfig(semCenarios, { stages: 40 })).toBe(scenarioSetHashForConfig(semCenarios, { stages: 40 }));
  });

  it('scenarioSeed cobre o alvo ⇒ hash dos cenários; seed curto ⇒ plano (seed + gerar)', () => {
    const seed = Array.from({ length: 6 }, (_, i) => scen(i));
    const cobre = trainingConfig({ customStages: undefined, scenarioSeed: seed, stages: 6 });
    expect(scenarioSetHashForConfig(cobre)).toBe(scenariosHashOf(seed));
    const parcial = trainingConfig({ customStages: undefined, scenarioSeed: seed, stages: 10 });
    expect(scenarioSetHashForConfig(parcial)).not.toBe(scenariosHashOf(seed));
    expect(scenarioSetHashForConfig(parcial, { stages: 6 })).toBe(scenariosHashOf(seed));
  });

  it('perfil gravado casa com os componentes da mesma chave (e não com outro modelo)', () => {
    const parts = noiseKeyPartsForConfig(base);
    const m = measureNoiseFromPairs([1, 0, 1, 0, 1, 0], [1, 1, 1, 0, 0, 0]);
    const profile = makeNoiseProfile({
      keyParts: parts,
      measurement: m,
      createdAt: '2026-12-14T12:00:00.000Z',
      scenarios: 6,
    });
    expect(noiseProfileMatchesParts(profile, parts)).toBe(true);
    expect(noiseProfileMatchesParts(profile, noiseKeyPartsForConfig(trainingConfig({ contestantModelId: 'fake/b' })))).toBe(false);
    expect(makeNoiseKey(parts).key).toBe(profile.key);
    // round-trip pelo parser do arquivo
    const parsed = parseNoiseProfile(JSON.parse(JSON.stringify(profile)));
    expect(parsed).toEqual(profile);
    expect(parseNoiseProfile({ ...profile, format: 'outro@1' })).toBeUndefined();
    expect(parseNoiseProfile({ ...profile, sigmaD: undefined })).toBeUndefined();
    expect(parseNoiseProfile({ ...profile, pairs: undefined, n: undefined, nEfetivo: undefined })).toBeUndefined();
    // fixture manual mínimo: a chave vem do NOME do arquivo; metadados ausentes
    // são curinga e não impedem o uso do σd medido.
    const minimo = parseNoiseProfile({ sigmaD: 0.25, pairs: 200 }, { key: 'chave-do-arquivo' });
    expect(minimo).toMatchObject({ key: 'chave-do-arquivo', sigmaD: 0.25, pairs: 200, scenarios: 200 });
    expect(noiseProfileMatchesParts(minimo!, parts)).toBe(true);
  });
});

describe('extração de notas e histórico (régua × variantes)', () => {
  function stageWith(i: number, verdicts: Record<string, Verdict>): StageRecord {
    return {
      index: i,
      spec: scen(i),
      responses: [],
      referenceJudge: { verdictByContestant: verdicts, explanationByContestant: {}, judgeModelId: 'fake/judge' },
      startedAt: '2026-12-10T10:00:00.000Z',
    } as StageRecord;
  }

  function runRecord(id: string, contestants: string[], verdicts: Record<string, Verdict>[]): RunRecord {
    return {
      id,
      status: 'finished',
      mode: 'variation',
      config: {} as RunConfig,
      contestants: contestants.map((c) => ({ id: c, label: c, modelId: 'fake/a' })),
      stages: verdicts.map((v, i) => stageWith(i, v)),
      scoreboard: {},
      totalCostUsd: 0,
      startedAt: '2026-12-10T10:00:00.000Z',
    } as unknown as RunRecord;
  }

  it('noisePairsFromRunRecord pareia os dois contestants e ignora etapa com erro/incompleta', () => {
    const record = {
      stages: [
        stageWith(0, { 'noise-a': 'resolve', 'noise-b': 'parcial' }),
        stageWith(1, { 'noise-a': 'nao', 'noise-b': 'nao' }),
        { ...stageWith(2, { 'noise-a': 'resolve', 'noise-b': 'resolve' }), incomplete: true },
        stageWith(3, { 'noise-a': 'parcial', 'noise-b': 'resolve' }),
      ],
    };
    const pairs = noisePairsFromRunRecord(record, ['noise-a', 'noise-b']);
    expect(pairs.nominal).toBe(3);
    expect(pairs.first).toEqual([1, 0, 0.5]);
    expect(pairs.second).toEqual([0.5, 0, 1]);
    const m = measureNoiseFromPairs(pairs.first, pairs.second);
    expect(m.pairs).toBe(3);
    expect(m.swaps).toBe(2);
    expect(m.usable).toBe(false); // < 5
  });

  it('histórico: pares (variante − régua) das runs de iteração, com n efetivo e data mais recente', () => {
    const r0 = runRecord(
      'r0',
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
      'r1',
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
    const ev = noiseHistoryFromEntries([
      { id: 's0', date: '2026-12-10T10:00:00.000Z', runs: [r0] },
      { id: 's1', date: '2026-12-12T10:00:00.000Z', runs: [r1] },
    ]);
    expect(ev).toBeDefined();
    expect(ev!.pairs).toBe(6 * 2 + 6); // r0: 2 variantes × 6; r1: 1 variante × 6
    expect(ev!.sessions).toBe(2);
    expect(ev!.runs).toBe(2);
    expect(ev!.date).toBe('2026-12-12T10:00:00.000Z');
    expect(ev!.sigmaD).toBeGreaterThan(0);
    expect(ev!.sigmaD).toBeLessThanOrEqual(1);
    expect(ev!.sigmaD).toBeGreaterThanOrEqual(ev!.sigmaPoint);
  });

  it('histórico sem pares (só controle) devolve undefined', () => {
    const r = runRecord('r0', ['original'], [{ original: 'resolve' }]);
    expect(noiseHistoryFromEntries([{ id: 's', runs: [r] }])).toBeUndefined();
  });
});
