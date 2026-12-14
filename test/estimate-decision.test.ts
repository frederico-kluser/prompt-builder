// F6 — estimativa de custo fiel ao JUIZ DE DECISÃO e ao histórico de escalada.
//
// Contratos provados aqui:
//  (1) com `judgeEngine` ausente/`decision`, o papel `judge` = decisão + painel
//      com fração p; a faixa é low=p0, high=p1, point=p do histórico;
//  (2) sem histórico: `point = high`, origem `prior`, n = 0 (nunca se inventa
//      fração de escalada); com histórico: origem `history`, n e runs medidos;
//  (3) records antigos (JEV) migram na leitura (`normalizeRunRecord`), e o
//      histórico filtra pelo MESMO modelo de decisão e MESMO painel;
//  (4) duelo e listwise com juiz de decisão seguem a mesma regra;
//  (5) o piso do orçamento (`usage.budget_below_estimate`) usa o `low` novo e
//      orçamento entre low e high é aceito com aviso (pré-voo dry-run);
//  (6) regressão com o gateway falso: custo REAL dentro de [low, high] em três
//      configs (tudo rotulado; nada rotulado + decision; `judgeEngine: 'llm'`).

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CostCalibration,
  DECISION_DUEL_QUESTIONS_TOKENS,
  DECISION_FALLBACK_PROMPT_PRICE,
  DECISION_JUDGE_QUESTIONS_TOKENS,
  decisionEscalationRateFromRecords,
  estimateInputFromConfig,
  estimateRunCost,
  formatAssumptions,
  setCostCalibrationProvider,
  setDecisionHistoryProvider,
  type CostEstimate,
  type EscalationRate,
} from '../src/estimate.js';
import {
  countTextTokens,
  createGateway,
  DECISION_REQUEST_OVERHEAD_TOKENS,
  parseModelsPayload,
  resetCostSamples,
  setDefaultGateway,
} from '../src/openrouter.js';
import {
  installCostSamplesPersistence,
  loadDecisionHistoryRecords,
} from '../src/costSamplesStore.js';
import { EXIT } from '../src/cli/output.js';
import { dailyCapError, runPreflight, type PreflightDeps } from '../src/cli/preflight.js';
import { getDataDir, setDataDir } from '../src/storage.js';
import { runToCompletion } from '../src/orchestrator.js';
import { trainToCompletion } from '../src/trainer.js';
import { catalogItem, fakeOpenRouter, noSleep } from './fakeOpenRouter.js';
import { decisionCatalogItem } from './fakeDecisions.js';
import { pointwiseReply } from './judgeReplies.js';
import type { DecisionJudgeCell, RunConfig, StageSpec } from '../src/types.js';

// ---------------------------------------------------------------------------
// Catálogo/helpers das unidades
// ---------------------------------------------------------------------------

/** Catálogo comum: preço de ENTRADA barato e SAÍDA mais caro; sem raciocínio. */
const CATALOG = [
  catalogItem('fake/a', 1e-7, 2e-6),
  catalogItem('fake/b', 1e-7, 2e-6),
  catalogItem('fake/judge', 1e-7, 2e-6),
  catalogItem('fake/ref', 1e-7, 2e-6),
  catalogItem('fake/gen', 1e-7, 2e-6),
  catalogItem('fake/opt', 1e-7, 2e-6),
];
const MODELS = parseModelsPayload({ data: CATALOG });
const DECISION_MODEL = 'liquid/d1.3-ultra';
const EMPTY = { calibration: new CostCalibration(), decisionHistory: [] as unknown[] };

function stage(i: number, over: Partial<StageSpec> = {}): StageSpec {
  return {
    question: `Pergunta ${i}: como faço a troca do produto com defeito?`,
    productContext: 'Loja de eletrodomésticos; troca em até 30 dias com nota fiscal.',
    maxTokens: 1000,
    ...over,
  };
}

function compareConfig(over: Partial<RunConfig> = {}): RunConfig {
  return {
    mode: 'compare',
    theme: 'suporte',
    stages: 4,
    customStages: Array.from({ length: 4 }, (_, i) => stage(i)),
    judgeModelIds: ['fake/judge'],
    referenceModelId: 'fake/ref',
    referenceJudging: true,
    competitorModelIds: ['fake/a', 'fake/b'],
    duels: false,
    finalists: 0,
    maxOutputTokens: 1000,
    reasoning: { competitor: 'off', judge: 'off', rewriter: 'off' },
    ...over,
  } as RunConfig;
}

const est = (
  cfg: RunConfig,
  opts: { decisionHistory?: readonly unknown[]; escalationRate?: EscalationRate } = {},
): CostEstimate =>
  estimateRunCost(estimateInputFromConfig(cfg), MODELS, {
    calibration: new CostCalibration(),
    ...(opts.decisionHistory !== undefined ? { decisionHistory: opts.decisionHistory } : { decisionHistory: [] }),
    ...(opts.escalationRate ? { escalationRate: opts.escalationRate } : {}),
  });

// ---------------------------------------------------------------------------
// Histórico: fixtures de records (moderno + JEV antigo + ruído)
// ---------------------------------------------------------------------------

/** `n` células de decisão, `escalated` delas fora da banda auto. */
function cells(idPrefix: string, n: number, escalated: number): Record<string, DecisionJudgeCell> {
  const out: Record<string, DecisionJudgeCell> = {};
  for (let i = 0; i < n; i += 1) {
    const escalada = i < escalated;
    out[`${idPrefix}c${i}`] = {
      verdict: escalada ? 'parcial' : 'resolve',
      band: escalada ? 'hitl' : 'auto',
      motivo: escalada ? 'p(parcial)=0,52 · confiança 0,71 → banda hitl' : 'p(resolve)=0,95 → banda auto',
      source: 'decision',
      ...(escalada ? { escalated: 'hitl' as const } : {}),
    };
  }
  return out;
}

const RL_MODEL = {
  mode: 'compare',
  judgeEngine: 'decision',
  decisionJudge: { decisionModelId: DECISION_MODEL },
  judgeModelIds: ['fake/judge'],
};

const RL_JEV_OLD = {
  mode: 'compare',
  judgeEngine: 'jev',
  jevJudge: { model: DECISION_MODEL },
  judgeModelIds: ['fake/judge'],
};

/** 2 runs que casam (50 células cada: 32 escaladas + 18 auto), sendo 1 antiga do JEV. */
function historyRecords(): unknown[] {
  const moderno = {
    id: 'run-moderno',
    status: 'finished',
    config: { ...RL_MODEL },
    stages: [
      {
        index: 0,
        spec: stage(0),
        responses: [],
        referenceJudge: { verdictByContestant: {}, explanationByContestant: {}, judgeModelId: DECISION_MODEL, decisionByContestant: cells('a', 50, 32) },
      },
    ],
  };
  // JEV antigo: células em `jevByContestant` (listwise) e config com `jevJudge`.
  const antigo = {
    id: 'run-jev',
    status: 'finished',
    config: { ...RL_JEV_OLD },
    stages: [
      {
        index: 0,
        spec: stage(0),
        responses: [],
        judge: {
          rankedContestantIds: [],
          acceptableByContestant: {},
          verdictSourceByContestant: Object.fromEntries(
            Object.keys(cells('b', 50, 0)).map((k) => [k, 'jev']),
          ),
          jevByContestant: cells('b', 50, 32),
          judges: [],
          blindMap: {},
          rawJudgeText: '',
        },
      },
    ],
  };
  // Ruído: outro modelo de decisão, outro painel, e um record corrompido.
  const outroModelo = {
    id: 'run-outro-modelo',
    status: 'finished',
    config: { ...RL_MODEL, decisionJudge: { decisionModelId: 'upstage/solar-decide' } },
    stages: [{ index: 0, referenceJudge: { decisionByContestant: cells('c', 40, 40) } }],
  };
  const outroPainel = {
    id: 'run-outro-painel',
    status: 'finished',
    config: { ...RL_MODEL, judgeModelIds: ['fake/judge', 'outro/judge'] },
    stages: [{ index: 0, referenceJudge: { decisionByContestant: cells('d', 30, 30) } }],
  };
  const corrompido = { config: null, stages: 'não é lista' };
  return [moderno, antigo, outroModelo, outroPainel, corrompido];
}

const QUERY = { decisionModelId: DECISION_MODEL, panelModelIds: ['fake/judge'] };

describe('F6 — histórico de escalada: função pura + migração de records antigos', () => {
  it('64% (32/50 + 32/50), n=100, runs=2; records antigos do JEV migram na leitura', () => {
    const records = historyRecords();
    const r = decisionEscalationRateFromRecords(records, QUERY);
    expect(r.origin).toBe('history');
    expect(r.value).toBeCloseTo(0.64, 12);
    expect(r.n).toBe(100);
    expect(r.runs).toBe(2);
    // A migração é NA LEITURA: o record cru não é mutado (o provedor reusa os
    // mesmos records em outras estimativas) e a 2ª chamada dá o mesmo resultado.
    expect((records[1] as { config: { judgeEngine: string; jevJudge?: unknown } }).config.judgeEngine).toBe('jev');
    expect((records[1] as { config: { jevJudge?: unknown } }).config.jevJudge).toBeDefined();
    expect(decisionEscalationRateFromRecords(records, QUERY)).toEqual(r);
  });

  it('record antigo do JEV SEM modelo explícito NÃO contamina o histórico do default de hoje', () => {
    // O JEV usava outro default (TypeSafe); sem modelo declarado, não é o
    // `liquid/d1.3-ultra` de hoje — fica fora do histórico deste modelo.
    const jevSemModelo = {
      id: 'jev-sem-modelo',
      status: 'finished',
      config: { mode: 'compare', judgeEngine: 'jev', judgeModelIds: ['fake/judge'] },
      stages: [{ index: 0, referenceJudge: { jevByContestant: cells('z', 10, 10) } }],
    };
    expect(decisionEscalationRateFromRecords([jevSemModelo], QUERY)).toEqual({
      value: 1,
      origin: 'prior',
      n: 0,
      runs: 0,
    });
    // Se o record antigo declarou o MESMO modelo, ele entra (e migra na leitura).
    const jevComModelo = {
      ...jevSemModelo,
      config: { ...jevSemModelo.config, jevJudge: { model: DECISION_MODEL } },
    };
    expect(decisionEscalationRateFromRecords([jevComModelo], QUERY)).toMatchObject({
      origin: 'history',
      n: 10,
      runs: 1,
    });
  });

  it('filtra pelo MESMO modelo de decisão e MESMO painel (conjunto, ordem indiferente)', () => {
    const doPainel = {
      id: 'p',
      status: 'finished',
      config: { ...RL_MODEL, judgeModelIds: ['j2', 'j1', 'j1'] },
      stages: [{ index: 0, referenceJudge: { decisionByContestant: cells('x', 4, 1) } }],
    };
    expect(
      decisionEscalationRateFromRecords([doPainel], { decisionModelId: DECISION_MODEL, panelModelIds: ['j1', 'j2'] }),
    ).toMatchObject({ origin: 'history', n: 4, runs: 1 });
    expect(
      decisionEscalationRateFromRecords([doPainel], { decisionModelId: DECISION_MODEL, panelModelIds: ['j1'] }),
    ).toEqual({ value: 1, origin: 'prior', n: 0, runs: 0 });
    expect(
      decisionEscalationRateFromRecords([doPainel], { decisionModelId: 'outro/modelo', panelModelIds: ['j1', 'j2'] }),
    ).toEqual({ value: 1, origin: 'prior', n: 0, runs: 0 });
  });

  it('sem histórico (ou só runs LLM) devolve prior p=1/n=0 — nunca inventa fração', () => {
    const llmRun = {
      id: 'llm',
      status: 'finished',
      config: { mode: 'compare', judgeEngine: 'llm', judgeModelIds: ['fake/judge'] },
      stages: [{ index: 0, referenceJudge: { decisionByContestant: cells('e', 10, 10) } }],
    };
    expect(decisionEscalationRateFromRecords([], QUERY)).toEqual({ value: 1, origin: 'prior', n: 0, runs: 0 });
    expect(decisionEscalationRateFromRecords([llmRun], QUERY)).toEqual({ value: 1, origin: 'prior', n: 0, runs: 0 });
  });
});

describe('F6 — ramo de decisão: low=p0, high=p1, point=p_hist', () => {
  it('input: ausente = decision (default) e modelo default fixado; `llm` explícito', () => {
    const dec = estimateInputFromConfig(compareConfig());
    expect(dec.judgeEngine).toBe('decision');
    expect(dec.decisionModelId).toBe(DECISION_MODEL);
    expect(dec.labeledStages).toBe(0);
    const llm = estimateInputFromConfig(compareConfig({ judgeEngine: 'llm' }));
    expect(llm.judgeEngine).toBe('llm');
    const outro = estimateInputFromConfig(
      compareConfig({ decisionJudge: { decisionModelId: 'upstage/solar-decide' } }),
    );
    expect(outro.decisionModelId).toBe('upstage/solar-decide');
  });

  it('sem histórico: point = high (prior), escalationRate prior com n=0; low já é o piso da decisão', () => {
    const e = est(compareConfig());
    expect(e.assumptions.labeledStages).toBe(0);
    expect(e.assumptions.decisionCalls).toBe(4 * 2); // 4 cenários × 2 participantes
    expect(e.assumptions.escalationRate).toEqual({ value: 1, origin: 'prior', n: 0, runs: 0 });
    expect(e.point).toBeCloseTo(e.high, 12);
    expect(e.low).toBeLessThan(e.point);

    // O mesmo trabalho com o painel LLM puro: o ramo decision adiciona chamadas
    // de decisão ao teto (e o piso p=0 não paga o painel).
    const llm = est(compareConfig({ judgeEngine: 'llm' }));
    expect(e.byRole.judge).toBeGreaterThan(llm.byRole.judge);
    expect(e.byRole.judge - llm.byRole.judge).toBeGreaterThan(0);
    expect(e.high - llm.high).toBeCloseTo(e.byRole.judge - llm.byRole.judge, 12);
    // Prior p=1: point/high do papel judge = teto inteiro (decisão + painel).
    expect(e.assumptions.range.perRole.judge?.point).toBeCloseTo(1, 12);
    expect(e.assumptions.range.perRole.judge?.high).toBeCloseTo(1, 12);
  });

  it('p controla a faixa: p=0 → só decisão; p=1 → high; p=0,5 → meio do painel', () => {
    const input = estimateInputFromConfig(compareConfig());
    const base = { calibration: new CostCalibration() };
    const p0 = estimateRunCost(input, MODELS, { ...base, escalationRate: { value: 0, origin: 'history', n: 1, runs: 1 } });
    const p5 = estimateRunCost(input, MODELS, { ...base, escalationRate: { value: 0.5, origin: 'history', n: 1, runs: 1 } });
    const p1 = estimateRunCost(input, MODELS, { ...base, escalationRate: { value: 1, origin: 'history', n: 1, runs: 1 } });
    const llm = est(compareConfig({ judgeEngine: 'llm' }));

    expect(p0.point).toBeLessThan(p5.point);
    expect(p5.point).toBeLessThan(p1.point);
    // Só o painel do papel `judge` é multiplicado por p (banda prior = 1).
    expect(p1.point - p0.point).toBeCloseTo(llm.byRole.judge, 12);
    expect(p5.point - p0.point).toBeCloseTo(0.5 * llm.byRole.judge, 12);
    expect(p1.point).toBeCloseTo(p1.high, 12);
    // low não depende de p (é p=0 por construção).
    expect(p0.low).toBeCloseTo(p5.low, 12);
    expect(p5.low).toBeCloseTo(p1.low, 12);
  });

  it('histórico 64%: point usa 0,64, origem history, n mostrado; low/high continuam nos extremos', () => {
    const records = historyRecords();
    const cfg = compareConfig();
    const e = est(cfg, { decisionHistory: records });
    expect(e.assumptions.escalationRate).toMatchObject({ origin: 'history', n: 100, runs: 2 });
    expect(e.assumptions.escalationRate.value).toBeCloseTo(0.64, 12);

    const noHist = est(cfg, { decisionHistory: [] });
    const llm = est(compareConfig({ judgeEngine: 'llm' }));
    expect(e.high).toBeCloseTo(noHist.high, 12);
    expect(e.low).toBeCloseTo(noHist.low, 12);
    // point = teto − (1 − 0,64) × painel do juiz (a parte não escalada).
    expect(e.point).toBeCloseTo(noHist.high - 0.36 * llm.byRole.judge, 10);
    expect(e.point).toBeLessThan(noHist.point);

    const texto = formatAssumptions(e.assumptions).join('\n');
    expect(texto).toMatch(/escalationRate\s+p=0\.640/);
    expect(texto).toContain('origem history');
    expect(texto).toContain('n=100');
  });

  it('provedor injetável: usado quando não há histórico explícito; exceção cai no prior', () => {
    const records = historyRecords();
    try {
      setDecisionHistoryProvider((q) => decisionEscalationRateFromRecords(records, q));
      const viaProvider = estimateRunCost(estimateInputFromConfig(compareConfig()), MODELS, {
        calibration: new CostCalibration(),
      });
      expect(viaProvider.assumptions.escalationRate).toMatchObject({ origin: 'history', n: 100 });
      // Histórico explícito (mesmo vazio) vence o provedor.
      const explicitoVazio = estimateRunCost(estimateInputFromConfig(compareConfig()), MODELS, {
        calibration: new CostCalibration(),
        decisionHistory: [],
      });
      expect(explicitoVazio.assumptions.escalationRate).toMatchObject({ origin: 'prior', n: 0 });
      // Provedor quebrado nunca derruba a estimativa: cai no prior.
      setDecisionHistoryProvider(() => {
        throw new Error('disco indisponível');
      });
      const quebrado = estimateRunCost(estimateInputFromConfig(compareConfig()), MODELS, {
        calibration: new CostCalibration(),
      });
      expect(quebrado.assumptions.escalationRate).toMatchObject({ origin: 'prior', n: 0 });
    } finally {
      setDecisionHistoryProvider(undefined);
    }
  });

  it('duelo com juiz de decisão: ordens pagam decisão + escalada p, e entram em decisionCalls', () => {
    const cfg = compareConfig({ duels: true, finalists: 2 });
    const input = estimateInputFromConfig(cfg);
    const base = { calibration: new CostCalibration() };
    const dec = estimateRunCost(input, MODELS, { ...base, decisionHistory: [] });
    const llm = estimateRunCost({ ...input, judgeEngine: 'llm' }, MODELS, { ...base, decisionHistory: [] });
    const p0 = estimateRunCost(input, MODELS, { ...base, escalationRate: { value: 0, origin: 'history', n: 1, runs: 1 } });
    const p1 = estimateRunCost(input, MODELS, { ...base, escalationRate: { value: 1, origin: 'history', n: 1, runs: 1 } });

    expect(dec.assumptions.duelPairs).toBe(1);
    // 4 cenários × 2 participantes = 8 células de juiz + 4 cenários × 1 par × 2 ordens = 8 decisões de duelo.
    expect(dec.assumptions.decisionCalls).toBe(8 + 8);
    expect(dec.byRole.duel).toBeGreaterThan(llm.byRole.duel);
    const decisaoDuelo = dec.byRole.duel - llm.byRole.duel;
    expect(decisaoDuelo).toBeCloseTo(
      8 *
        (500 + 2 * 1000 + 1500 + DECISION_DUEL_QUESTIONS_TOKENS + DECISION_REQUEST_OVERHEAD_TOKENS) *
        DECISION_FALLBACK_PROMPT_PRICE,
      10,
    );
    // p só mexe no painel (juiz + duelo): p1 − p0 = painel inteiro do LLM.
    expect(p1.point - p0.point).toBeCloseTo(llm.byRole.judge + llm.byRole.duel, 10);
    expect(p1.point).toBeCloseTo(p1.high, 12);
  });

  it('listwise com juiz de decisão: 1 decisão por célula + painel listwise na escalada', () => {
    const cfg = compareConfig({ referenceJudging: false, duels: false, stages: 3, customStages: Array.from({ length: 3 }, (_, i) => stage(i)) });
    const input = estimateInputFromConfig(cfg);
    const base = { calibration: new CostCalibration() };
    const dec = estimateRunCost(input, MODELS, { ...base, decisionHistory: [] });
    const llm = estimateRunCost({ ...input, judgeEngine: 'llm' }, MODELS, { ...base, decisionHistory: [] });
    const p0 = estimateRunCost(input, MODELS, { ...base, escalationRate: { value: 0, origin: 'history', n: 1, runs: 1 } });

    expect(dec.assumptions.decisionCalls).toBe(3 * 2);
    expect(dec.byRole.judge - llm.byRole.judge).toBeCloseTo(
      3 *
        2 *
        (500 + 1000 + DECISION_JUDGE_QUESTIONS_TOKENS + DECISION_REQUEST_OVERHEAD_TOKENS) *
        DECISION_FALLBACK_PROMPT_PRICE,
      10,
    );
    expect(dec.byRole.duel).toBe(0);
    // p=0 tira o painel listwise; sobra só a decisão (a diferença = painel inteiro).
    expect(dec.high - p0.point).toBeCloseTo(llm.byRole.judge, 10);
  });
});

// ---------------------------------------------------------------------------
// Persistência do histórico + pré-voo (piso do orçamento e aviso)
// ---------------------------------------------------------------------------

describe('F6 — histórico persistido no arranque do CLI (sem ler ~/.prompt-builder)', () => {
  it('installCostSamplesPersistence lê <data-dir>/runs/*.json (e dispose volta ao prior)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'pb-f6-hist-'));
    try {
      mkdirSync(join(dir, 'runs'), { recursive: true });
      const records = historyRecords();
      writeFileSync(join(dir, 'runs', 'run-moderno.json'), JSON.stringify(records[0]));
      writeFileSync(join(dir, 'runs', 'run-jev.json'), JSON.stringify(records[1]));
      writeFileSync(join(dir, 'runs', 'quebrado.json'), '{isto não é json');
      writeFileSync(join(dir, 'runs', 'ignorado.txt'), 'não é record');
      expect(loadDecisionHistoryRecords(join(dir, 'runs'))).toHaveLength(2);

      const p = installCostSamplesPersistence(dir, { exitHook: false });
      try {
        const e = estimateRunCost(estimateInputFromConfig(compareConfig()), MODELS, {
          calibration: new CostCalibration(),
        });
        expect(e.assumptions.escalationRate).toMatchObject({ origin: 'history', n: 100, runs: 2 });
        expect(e.assumptions.escalationRate.value).toBeCloseTo(0.64, 12);
      } finally {
        p.dispose();
      }
      // Sem provedor (processo novo/desligado): prior.
      const depois = estimateRunCost(estimateInputFromConfig(compareConfig()), MODELS, {
        calibration: new CostCalibration(),
      });
      expect(depois.assumptions.escalationRate).toMatchObject({ origin: 'prior', n: 0, runs: 0 });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

function preflightDeps(warnings: string[]): PreflightDeps {
  return {
    loadCatalog: async () => ({
      models: MODELS,
      catalogSource: 'disk' as const,
      catalogScope: 'public' as const,
      fetchedAt: Date.now(),
    }),
    checkKey: async () => {
      throw new Error('checkKey não deveria ser chamado sem key');
    },
    info: () => undefined,
    warn: (m) => warnings.push(m),
  };
}

describe('F6 — pré-voo: piso do orçamento usa o low novo; low<orçamento<high aceita com aviso', () => {
  beforeEach(() => {
    setDecisionHistoryProvider(undefined);
    setCostCalibrationProvider(undefined);
    resetCostSamples();
  });

  it('sem histórico: point = high no dry-run; orçamento entre low e high é aceito com aviso', async () => {
    const base = est(compareConfig());
    expect(base.assumptions.escalationRate).toMatchObject({ origin: 'prior', n: 0 });
    expect(base.point).toBeCloseTo(base.high, 12);
    const budget = (base.low + base.high) / 2;
    expect(budget).toBeGreaterThan(base.low);
    expect(budget).toBeLessThan(base.high);

    const warnings: string[] = [];
    const cfg = compareConfig();
    const rep = await runPreflight(
      {
        config: { ...cfg, budgetUsd: budget },
        budget: { kind: 'usd', usd: budget },
        apiKey: null,
        yes: false,
        force: false,
        agentContext: false, // TTY: aceita com aviso em vez de recusar confirmação
      },
      preflightDeps(warnings),
      'dry-run',
    );
    expect(rep.wouldRefuse).toEqual([]);
    expect(rep.estimate.low).toBeCloseTo(base.low, 10);
    expect(rep.estimate.high).toBeCloseTo(base.high, 10);
    expect(rep.estimate.point).toBeCloseTo(rep.estimate.high, 10);
    expect(rep.estimate.assumptions.escalationRate).toMatchObject({ origin: 'prior', n: 0 });
    // Aviso de que a run pode terminar parcial (exit 7).
    expect(warnings.some((w) => /parcial por orçamento, exit 7/.test(w))).toBe(true);
    expect(warnings.join('\n')).toContain('pode não cobrir o teto');
  });

  it('piso é o low NOVO: orçamento acima do low novo (mas abaixo do low antigo do painel) é aceito', async () => {
    const dec = est(compareConfig());
    const llm = est(compareConfig({ judgeEngine: 'llm' }));
    // O low do painel puro é o que a estimativa antiga usaria; o low novo (p=0)
    // é bem menor porque a decisão é barata e o painel só roda na escalada.
    expect(dec.low).toBeLessThan(llm.low);
    const budget = (dec.low + llm.low) / 2;
    expect(budget).toBeGreaterThan(dec.low);
    expect(budget).toBeLessThan(dec.high);
    // Abaixo do low antigo, mas acima do novo: a recusa antiga não acontece mais.
    const warnings: string[] = [];
    const rep = await runPreflight(
      {
        config: { ...compareConfig(), budgetUsd: budget },
        budget: { kind: 'usd', usd: budget },
        apiKey: null,
        yes: false,
        force: false,
        agentContext: false,
      },
      preflightDeps(warnings),
      'dry-run',
    );
    expect(rep.wouldRefuse.map((r) => r.code)).not.toContain('usage.budget_below_estimate');
    expect(warnings.some((w) => /parcial por orçamento, exit 7/.test(w))).toBe(true);

    // Abaixo do low NOVO: recusa com `usage.budget_below_estimate` (o piso é o low novo).
    const abaixo = dec.low / 2;
    const rep2 = await runPreflight(
      {
        config: { ...compareConfig(), budgetUsd: abaixo },
        budget: { kind: 'usd', usd: abaixo },
        apiKey: null,
        yes: false,
        force: false,
        agentContext: false,
      },
      preflightDeps([]),
      'dry-run',
    );
    const recusa = rep2.wouldRefuse.find((r) => r.code === 'usage.budget_below_estimate');
    expect(recusa).toBeDefined();
    expect(recusa!.exit).toBe(EXIT.USAGE);
    expect(recusa!.message).toContain('abaixo do piso estimado');
    expect((recusa!.details as { estimateLowUsd: number }).estimateLowUsd).toBeCloseTo(dec.low, 10);
  });

  it('dry-run com histórico persistido: ponto usa 0,64 e a origem/n aparecem no relatório', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'pb-f6-preflight-'));
    const p = installCostSamplesPersistence(dir, { exitHook: false });
    try {
      mkdirSync(join(dir, 'runs'), { recursive: true });
      const records = historyRecords();
      writeFileSync(join(dir, 'runs', 'run-moderno.json'), JSON.stringify(records[0]));
      writeFileSync(join(dir, 'runs', 'run-jev.json'), JSON.stringify(records[1]));

      const noHist = est(compareConfig());
      const llm = est(compareConfig({ judgeEngine: 'llm' }));
      const expectedPoint = noHist.high - 0.36 * llm.byRole.judge;
      const rep = await runPreflight(
        {
          config: compareConfig(),
          budget: { kind: 'none' },
          apiKey: null,
          yes: false,
          force: false,
          agentContext: false,
        },
        preflightDeps([]),
        'dry-run',
      );
      expect(rep.estimate.assumptions.escalationRate).toMatchObject({ origin: 'history', n: 100, runs: 2 });
      expect(rep.estimate.assumptions.escalationRate.value).toBeCloseTo(0.64, 12);
      expect(rep.estimate.point).toBeCloseTo(expectedPoint, 10);
      expect(rep.estimate.high).toBeCloseTo(noHist.high, 10);
      expect(rep.estimate.low).toBeCloseTo(noHist.low, 10);
    } finally {
      p.dispose();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('teto diário continua citando `limits set --daily`', () => {
    const err = dailyCapError(
      {
        day: '2026-12-14',
        capUsd: 20,
        capSource: 'default',
        spentUsd: 20,
        pendingUsd: 0,
        remainingUsd: 0,
        resetsAt: '2026-12-15T00:00:00.000Z',
      } as never,
      est(compareConfig()),
    );
    expect(err.hint).toContain('limits set --daily');
    expect(err.errorCode).toBe('control.daily_cap_reached');
    expect(err.code).toBe(EXIT.BUDGET);
  });
});

// ---------------------------------------------------------------------------
// (6) REGRESSÃO com o gateway falso: custo REAL dentro de [low, high]
// ---------------------------------------------------------------------------

/** Preço por token de cada modelo do fake (o mesmo do catálogo da estimativa). */
const PRICES: Record<string, { prompt: number; completion: number }> = {
  'fake/a': { prompt: 1e-7, completion: 2e-6 },
  'fake/b': { prompt: 1e-7, completion: 2e-6 },
  'fake/judge': { prompt: 1e-7, completion: 2e-6 },
  'fake/ref': { prompt: 1e-7, completion: 2e-6 },
  'fake/gen': { prompt: 1e-7, completion: 2e-6 },
  'fake/opt': { prompt: 1e-7, completion: 2e-6 },
};

const FRASE =
  'A resposta correta orienta o cliente a abrir a troca em até trinta dias com a nota fiscal e explica o prazo com clareza. ';
const FRASE_TOKENS = countTextTokens(FRASE);

function textoComTokens(alvo: number, prefixo = ''): string {
  const repeticoes = Math.max(1, Math.ceil(alvo / FRASE_TOKENS));
  return prefixo + FRASE.repeat(repeticoes);
}

/** Respostas do juiz de decisão todas na banda auto (confiança 0,95): zero escalada. */
function autoDecisionAnswers(questions: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [qid, raw] of Object.entries(questions)) {
    const q = raw as { type?: string; criteria?: unknown };
    if (q.type === 'noul') {
      out[qid] = { type: 'noul', noul: 0.95 };
    } else if (q.type === 'choice') {
      const keys = Object.keys((q.criteria ?? {}) as Record<string, unknown>);
      const choice = qid === 'vencedor' ? keys[0] : 'resolve';
      const probabilities = Object.fromEntries(
        keys.map((k) => [k, k === choice ? 0.95 : 0.05 / Math.max(1, keys.length - 1)]),
      );
      out[qid] = { type: 'choice', choice, probabilities, confidence: 0.95 };
    }
  }
  return out;
}

interface TextosFake {
  competitor: number;
  reference: number;
  judge?: number;
}

/** Gateway falso com `usage.cost` REALISTA: tokens medidos × preço do catálogo. */
function fakeComCusto(textos: TextosFake) {
  const fake = fakeOpenRouter({
    catalog: CATALOG,
    decisionCatalog: [decisionCatalogItem(DECISION_MODEL)],
    chat: (req) => {
      let text: string;
      if (req.model === 'fake/ref') text = textoComTokens(textos.reference, 'Referência: ');
      else if (req.model === 'fake/judge') {
        text = pointwiseReply(req, 'resolve', textoComTokens(textos.judge ?? 1500));
      } else text = textoComTokens(textos.competitor, 'ok ');
      const p = PRICES[req.model] ?? { prompt: 1e-7, completion: 2e-6 };
      const prompt_tokens = countTextTokens(`${req.system}\n${req.user}`);
      const completion_tokens = countTextTokens(text);
      return {
        text,
        usage: {
          prompt_tokens,
          completion_tokens,
          cost: prompt_tokens * p.prompt + completion_tokens * p.completion,
        },
      };
    },
    decisions: (req) => ({ answers: autoDecisionAnswers(req.questions ?? {}) }),
  });
  return fake;
}

async function comGateway<T>(
  fake: ReturnType<typeof fakeComCusto>,
  fn: (gw: ReturnType<typeof createGateway>) => Promise<T>,
): Promise<T> {
  const gw = createGateway({ fetch: fake.fetch, sleep: noSleep });
  const prev = setDefaultGateway(gw);
  try {
    await gw.listModels(KEY);
    await gw.listDecisionModels(KEY);
    return await fn(gw);
  } finally {
    setDefaultGateway(prev);
    resetCostSamples();
  }
}

const KEY = 'sk-or-v1-fake-key-f6-regressao-000000000000';

describe('F6 (6) — regressão com o gateway falso: real × previsto em três configs', () => {
  let dir = '';
  let dataDirAnterior = '';
  let mudos: Array<{ mockRestore(): void }> = [];

  beforeAll(() => {
    dataDirAnterior = getDataDir();
    dir = mkdtempSync(join(tmpdir(), 'pb-f6-fake-'));
    setDataDir(dir);
    mudos = (['log', 'warn', 'error'] as const).map((k) => vi.spyOn(console, k).mockImplementation(() => undefined));
  });
  afterAll(() => {
    mudos.forEach((m) => m.mockRestore());
    setDataDir(dataDirAnterior);
    rmSync(dir, { recursive: true, force: true });
  });
  beforeEach(() => {
    setDecisionHistoryProvider(undefined);
    setCostCalibrationProvider(undefined);
    resetCostSamples();
    setDataDir(dir);
  });

  it('config 1 — 120 cenários ROTULADOS, 5 participantes, 2 iterações (`train`): judge=0 e faixa cobre o real', async () => {
    const cfg = {
      mode: 'training',
      theme: 'suporte',
      stages: 120,
      iterations: 2,
      customStages: Array.from({ length: 120 }, (_, i) =>
        stage(i, { expected: 'ok', labelSet: ['ok', 'falha'] }),
      ),
      judgeModelIds: ['fake/judge'],
      referenceModelId: 'fake/ref',
      referenceJudging: true,
      contestantModelId: 'fake/a',
      basePrompt: 'Você é um atendente de suporte cordial.',
      promptOptimization: false,
      manualVariants: [
        { label: 'v1', systemPrompt: 'Você é um atendente cordial e objetivo.' },
        { label: 'v2', systemPrompt: 'Você é um atendente cordial, objetivo e claro.' },
        { label: 'v3', systemPrompt: 'Você é um atendente cordial e resolve o pedido com precisão.' },
      ],
      optimizerModelId: 'fake/opt',
      datagenModelId: 'fake/gen',
      holdoutRatio: 0,
      duels: false,
      finalists: 0,
      feedbackDriven: false,
      timeoutMs: 5_000,
      maxOutputTokens: 1000,
      reasoning: { competitor: 'off', judge: 'off', rewriter: 'off' },
    } as unknown as RunConfig;

    const previsto = estimateRunCost(estimateInputFromConfig(cfg), MODELS, {
      calibration: new CostCalibration(),
      decisionHistory: [],
    });
    expect(previsto.assumptions).toMatchObject({
      stages: 120,
      iterations: 2,
      contestants: 5,
      labeledStages: 120,
      decisionCalls: 0,
    });
    expect(previsto.byRole.judge).toBe(0);
    expect(previsto.byRole.duel).toBe(0);
    expect(previsto.byRole.competitor).toBeGreaterThan(0);
    expect(previsto.byRole.gabarito).toBeGreaterThan(0);

    const fake = fakeComCusto({ competitor: 700, reference: 1100 });
    const rec = await comGateway(fake, () => trainToCompletion(cfg as never, KEY));
    expect(rec.status).toBe('finished');
    const real = fake.billedUsd();
    // Nenhuma chamada ao juiz (ground-truth) e nenhuma decisão.
    expect(fake.chatRequests().filter((r) => r.model === 'fake/judge')).toHaveLength(0);
    expect(fake.decisionRequests()).toHaveLength(0);
    expect(real, `real ${real} fora de [${previsto.low}, ${previsto.high}]`).toBeGreaterThanOrEqual(previsto.low);
    expect(real, `real ${real} fora de [${previsto.low}, ${previsto.high}]`).toBeLessThanOrEqual(previsto.high);
  });

  it('config 2 — NADA rotulado com juiz de decisão (`compare`): faixa cobre o real; painel não roda (tudo auto)', async () => {
    // 5 cenários: abaixo de 5 o pipeline marca a run como inconclusiva (n efetivo < 5).
    const cfg = compareConfig({ stages: 5, customStages: Array.from({ length: 5 }, (_, i) => stage(i)) });
    const previsto = est(cfg);
    expect(previsto.assumptions.decisionCalls).toBe(5 * 2);
    expect(previsto.assumptions.escalationRate).toMatchObject({ origin: 'prior', n: 0 });
    expect(previsto.byRole.judge).toBeGreaterThan(0);

    const fake = fakeComCusto({ competitor: 700, reference: 1100 });
    const rec = await comGateway(fake, () => runToCompletion(cfg, KEY, {}));
    expect(rec.status).toBe('finished');
    const real = fake.billedUsd();
    // 10 células de decisão (5 cenários × 2 participantes), todas auto: painel LLM zero.
    expect(fake.decisionRequests()).toHaveLength(10);
    expect(fake.chatRequests().filter((r) => r.model === 'fake/judge')).toHaveLength(0);
    expect(real, `real ${real} fora de [${previsto.low}, ${previsto.high}]`).toBeGreaterThanOrEqual(previsto.low);
    expect(real, `real ${real} fora de [${previsto.low}, ${previsto.high}]`).toBeLessThanOrEqual(previsto.high);
  });

  it('config 3 — `judgeEngine: "llm"` sem rótulo (`compare`): faixa cobre o real e o painel é chamado por célula', async () => {
    const cfg = compareConfig({
      judgeEngine: 'llm',
      stages: 5,
      customStages: Array.from({ length: 5 }, (_, i) => stage(i)),
    });
    const previsto = est(cfg);
    expect(previsto.assumptions.decisionCalls).toBe(0);
    expect(previsto.assumptions.escalationRate).toMatchObject({ origin: 'prior', n: 0 });

    const fake = fakeComCusto({ competitor: 700, reference: 1100, judge: 1500 });
    const rec = await comGateway(fake, () => runToCompletion(cfg, KEY, {}));
    expect(rec.status).toBe('finished');
    const real = fake.billedUsd();
    expect(fake.decisionRequests()).toHaveLength(0);
    expect(fake.chatRequests().filter((r) => r.model === 'fake/judge')).toHaveLength(10);
    expect(real, `real ${real} fora de [${previsto.low}, ${previsto.high}]`).toBeGreaterThanOrEqual(previsto.low);
    expect(real, `real ${real} fora de [${previsto.low}, ${previsto.high}]`).toBeLessThanOrEqual(previsto.high);
  });
});
