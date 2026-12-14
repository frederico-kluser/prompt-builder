// E2 — GATE SEQUENCIAL COM PARADAS PRÉ-REGISTRADAS.
//
// Cobre o núcleo puro (`src/engine/training/sequentialPolicy.ts`), a costura no
// trainer (blocos F5, `iteration.look`, record, reavaliação limpa em cenários
// não revelados, ganho exibido de reavaliação/holdout, interrupção/orçamento
// entre paradas), o `looks: 'off'` idêntico ao `fixed-n` e a liberação de
// `sampling.looks`/`spending` + flags `--looks`/`--spending`.
//
// A grade estatística (FWER/poder/economia/viés) vive em
// `test/sequential-gate-lab.test.ts` + `test/fixtures/sequential-gate-baseline.json`.

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  BOUNDARY_KINDS,
  DEFAULT_BOUNDARY,
  DEFAULT_SPENDING,
  LOOKS_AUTO_3,
  LOOKS_AUTO_4,
  LOOKS_FIRST_MIN,
  LOOKS_MC_B_FACTOR,
  LOOKS_MC_B_MAX,
  LOOKS_MC_B_MIN,
  SEQUENTIAL_POLICY_ID,
  assessStopFutility,
  autoLookCounts,
  booleBoundaryAlphas,
  buildSequentialLayout,
  decideSequential,
  jointBoundaryAlphas,
  looksListIssue,
  obfCumulativeAlpha,
  pairedGainUpperPp,
  planLooks,
  sequentialPolicy,
  selectsSequential,
} from '../src/engine/training/sequentialPolicy.js';
import {
  FIXED_N_POLICY_ID,
  resolveSelectionPolicy,
} from '../src/engine/training/index.js';
import { normalizeGoldenArtifact, diffGolden, goldenTrainingConfig, runGoldenRaw } from './support/trainerGolden.js';
import { createPlantedLlm, plantedScenarios, plantedTechniqueMap } from './plantedLlm.js';
import { createGateway, getGateway, setDefaultGateway } from '../src/openrouter.js';
import { subscribe as subscribeRun, subscribeSession } from '../src/events.js';
import { getDataDir, loadRun, setDataDir } from '../src/storage.js';
import { trainToCompletion } from '../src/trainer.js';
import { noSleep } from './fakeOpenRouter.js';
import { exitFor } from '../src/cli/commands/run.js';
import { EXIT } from '../src/cli/output.js';
import { Output } from '../src/cli/output.js';
import { emitSessionEventNdjson } from '../src/cli/ndjson.js';
import type {
  Contestant,
  IterationLookRecord,
  RunRecord,
  SessionRecord,
  StageRecord,
  StageSpec,
  TrainingConfig,
  Verdict,
  SessionEvent,
} from '../src/types.js';
import type {
  SelectionDecision,
  SelectionEvidence,
  SelectionPlan,
} from '../src/engine/training/types.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const NODE = path.join(ROOT, 'node_modules', '.bin', 'tsx');
const ENTRY = path.join(ROOT, 'src', 'cli', 'index.ts');
const DEAD_BASE = 'http://127.0.0.1:9/api/v1';

// ===========================================================================
// 1. Planejamento das paradas e gasto de α
// ===========================================================================

function cfgLooks(looks: number[] | 'auto' | 'off', extra: Record<string, unknown> = {}) {
  return { sampling: { looks, ...(extra.sampling as object) }, ...(extra.rigor ? { rigor: extra.rigor } : {}) } as never;
}

describe('E2 — planLooks: paradas pré-registradas', () => {
  it("auto: 3 paradas (1/4, 1/2, 1) no padrão e 4 (1/8, 1/4, 1/2, 1) no rigoroso; 1ª nunca < 20", () => {
    expect(LOOKS_FIRST_MIN).toBe(20);
    expect(LOOKS_AUTO_3).toEqual([0.25, 0.5, 1]);
    expect(LOOKS_AUTO_4).toEqual([0.125, 0.25, 0.5, 1]);
    const p3 = planLooks(400, cfgLooks('auto'));
    expect(p3.enabled).toBe(true);
    expect(p3.stops.map((s) => s.n)).toEqual([100, 200, 400]);
    expect(p3.stops.map((s) => s.t)).toEqual([0.25, 0.5, 1]);
    const p4 = planLooks(400, cfgLooks('auto', { rigor: 'rigoroso' }));
    expect(p4.stops.map((s) => s.n)).toEqual([50, 100, 200, 400]);
    // 4 paradas: a 1ª tem α minúsculo (inalcançável no B máximo) → só futilidade.
    expect(p4.stops[0]!.futilityOnly).toBe(true);
    expect(p4.stops[0]!.mcB).toBe(0);
    expect(p4.stops[0]!.alpha).toBeLessThan(LOOKS_MC_B_FACTOR / LOOKS_MC_B_MAX);
    // n=100: 1ª do auto-4 é 20 (1/8=12.5 seria < 20).
    expect(autoLookCounts(100)).toEqual([25, 50, 100]);
    expect(autoLookCounts(100, 'rigoroso')).toEqual([20, 25, 50, 100]);
    // n=70: 1/4=17.5→20; 1/2=35; 1=70.
    expect(autoLookCounts(70)).toEqual([20, 35, 70]);
    // n<20: não há como a 1ª ficar ≥20 — uma parada só.
    expect(autoLookCounts(15)).toEqual([15]);
    expect(planLooks(15, cfgLooks('auto')).stops.map((s) => s.n)).toEqual([15]);
    // perfil rápido: 1 parada.
    expect(planLooks(400, cfgLooks('auto', { rigor: 'rapido' })).stops.map((s) => s.n)).toEqual([400]);
  });

  it('lista explícita: validada (crescente, inteiros ≥1), capada no disponível e termina em nSelecao', () => {
    expect(looksListIssue([50, 40])).toMatch(/crescente/);
    expect(looksListIssue([100, 100])).toMatch(/crescente/);
    expect(looksListIssue([0])).toMatch(/inteiro >= 1/);
    expect(looksListIssue([10.5])).toMatch(/inteiro >= 1/);
    expect(looksListIssue([])).toMatch(/não vazia/);
    expect(looksListIssue([50, 100, 200])).toBeUndefined();
    // Lista inválida: plano com issue (a CLI devolve exit 2; config zod recusa).
    const ruim = planLooks(400, cfgLooks([50, 40]));
    expect(ruim.issues.length).toBeGreaterThan(0);
    expect(ruim.stops).toEqual([]);
    // Capa no disponível e estende a última parada para nSelecao.
    const cap = planLooks(280, cfgLooks([100, 200, 400]));
    expect(cap.stops.map((s) => s.n)).toEqual([100, 200, 280]);
    expect(cap.notes.join(' ')).toMatch(/capada/);
    const est = planLooks(100, cfgLooks([10, 20]));
    expect(est.stops.map((s) => s.n)).toEqual([10, 20, 100]);
    expect(est.notes.join(' ')).toMatch(/estendida/);
  });

  it("'off' e ausente desligam o gate sequencial (fixed-n)", () => {
    expect(planLooks(400, cfgLooks('off')).enabled).toBe(false);
    expect(planLooks(400, cfgLooks('off')).stops).toEqual([]);
    expect(planLooks(400, undefined).enabled).toBe(false);
    expect(selectsSequential(cfgLooks('auto'))).toBe(true);
    expect(selectsSequential(cfgLooks([50, 100]))).toBe(true);
    expect(selectsSequential(cfgLooks('off'))).toBe(false);
    expect(selectsSequential(undefined)).toBe(false);
    expect(resolveSelectionPolicy(cfgLooks('auto')).id).toBe(SEQUENTIAL_POLICY_ID);
    expect(resolveSelectionPolicy(cfgLooks('off')).id).toBe(FIXED_N_POLICY_ID);
    expect(resolveSelectionPolicy(undefined).id).toBe(FIXED_N_POLICY_ID);
  });

  it('α: OBF acumulado; Boole soma ≤ 0,05; fronteira conjunta calibrada (última parada ≈0,047–0,049)', () => {
    expect(obfCumulativeAlpha(1)).toBeCloseTo(0.05, 12);
    expect(obfCumulativeAlpha(0.25)).toBeGreaterThan(0.0003);
    expect(obfCumulativeAlpha(0.25)).toBeLessThan(0.0008);
    expect(obfCumulativeAlpha(0)).toBe(0);
    // Boole clássica: Σ α_k = α, por construção.
    for (const scheme of ['obf', 'pocock'] as const) {
      const boole = booleBoundaryAlphas([0.25, 0.5, 1], scheme, 0.05);
      expect(boole.reduce((a, b) => a + b, 0)).toBeCloseTo(0.05, 12);
      for (const a of boole) expect(a).toBeGreaterThanOrEqual(0);
      const boole4 = booleBoundaryAlphas([0.125, 0.25, 0.5, 1], scheme, 0.05);
      expect(boole4.reduce((a, b) => a + b, 0)).toBeCloseTo(0.05, 12);
    }
    // Pocock Boole: α/K igual em cada parada.
    const pock = booleBoundaryAlphas([0.25, 0.5, 1], 'pocock', 0.05);
    for (const a of pock) expect(a).toBeCloseTo(0.05 / 3, 12);
    expect(pock[0]).toBeCloseTo(pock[1]!, 12);
    // Fronteira conjunta (default): determinística; OBF reserva ~0,049 para a última.
    expect(BOUNDARY_KINDS).toContain(DEFAULT_BOUNDARY);
    expect(DEFAULT_BOUNDARY).toBe('joint');
    expect(DEFAULT_SPENDING).toBe('obf');
    const j3 = jointBoundaryAlphas([0.25, 0.5, 1], 'obf', 0.05);
    expect(jointBoundaryAlphas([0.25, 0.5, 1], 'obf', 0.05)).toEqual(j3);
    expect(j3[2]!).toBeGreaterThan(0.046);
    expect(j3[2]!).toBeLessThan(0.05);
    expect(j3[0]!).toBeLessThan(0.001);
    const j4 = jointBoundaryAlphas([0.125, 0.25, 0.5, 1], 'obf', 0.05);
    expect(j4[3]!).toBeGreaterThan(0.045);
    expect(j4[3]!).toBeLessThan(0.05);
    expect(j4[0]!).toBeLessThan(LOOKS_MC_B_FACTOR / LOOKS_MC_B_MAX);
    // A fronteira conjunta usa MAIS α na última parada que a soma de Boole.
    const b3 = booleBoundaryAlphas([0.25, 0.5, 1], 'obf', 0.05);
    expect(j3[2]!).toBeGreaterThan(b3[2]!);
    // Pocock: α igual em todas as paradas.
    const jp = jointBoundaryAlphas([0.25, 0.5, 1], 'pocock', 0.05);
    expect(jp[0]).toBeCloseTo(jp[1]!, 12);
    expect(jp[1]).toBeCloseTo(jp[2]!, 12);
  });

  it('B por parada: B ≥ 20/α_k (mín. 10.000) e "só futilidade" quando α_k é inalcançável', () => {
    const p3 = planLooks(400, cfgLooks('auto'));
    for (const s of p3.stops) {
      expect(s.futilityOnly).toBe(false);
      expect(s.mcB).toBeGreaterThanOrEqual(LOOKS_MC_B_MIN);
      expect(s.mcB).toBeGreaterThanOrEqual(Math.ceil(LOOKS_MC_B_FACTOR / s.alpha));
      expect(s.mcB).toBeLessThanOrEqual(LOOKS_MC_B_MAX);
    }
    expect(p3.stops[0]!.alpha).toBeGreaterThan(LOOKS_MC_B_FACTOR / LOOKS_MC_B_MAX);
    expect(p3.stops[0]!.mcB).toBeGreaterThan(LOOKS_MC_B_MIN); // 20/α_1 > 10.000
    // Cenário 4: α_k = 1e-7 → marcada "só futilidade"; não tenta rejeitar.
    const p = planLooks(1000, cfgLooks([100, 500, 1000]));
    expect(p.stops[0]!.futilityOnly).toBe(true);
    expect(p.stops[0]!.alpha).toBeLessThan(1e-6);
    expect(p.stops[0]!.mcB).toBe(0);
    expect(p.stops.slice(1).every((s) => !s.futilityOnly)).toBe(true);
  });

  it('layout: bloco k revela exatamente n_k cenários de seleção (holdout intercalado fora da contagem)', () => {
    const cfg = { holdoutRatio: 0.3, sampling: { looks: 'auto' } } as never;
    // n total 142 → splitHoldout(142,.3): 43 holdout, 99 seleção.
    const layout = buildSequentialLayout(142, 0, cfg);
    expect(layout.nSelection).toBe(99);
    expect(layout.plan.stops.map((s) => s.n)).toEqual([25, 50, 99]);
    // Blocos particionam 0..141; o bloco k termina na n_k-ésima etapa de SELEÇÃO.
    expect(layout.blocks[0]!.length).toBe(layout.selectionStageIndices[24]! + 1);
    expect(layout.blocks[1]!.at(-1)).toBe(layout.selectionStageIndices[49]!);
    expect(layout.blocks[2]!.at(-1)).toBe(141);
    expect(layout.blocks.flat().length).toBe(142);
    // i>0: a run é pinada no treino; bloco k termina em n_k-1.
    const l1 = buildSequentialLayout(100, 1, cfgLooks('auto'));
    expect(l1.blocks.map((b) => b.at(-1))).toEqual([24, 49, 99]);
    expect(l1.blocks.flat().length).toBe(100);
  });
});

// ===========================================================================
// 2. Futilidade e decisão por parada (evidência sintética)
// ===========================================================================

function spec(i: number, question = `Q${i}`): StageSpec {
  return { question, productContext: 'ctx', maxTokens: 16, reference: 'r', expected: 'ok', labelSet: ['ok', 'no'] };
}

function contestant(id: string, prompt = id): Contestant {
  return { id, label: id, modelId: 'm', systemPrompt: prompt };
}

type StageMode = 'complete' | 'skipped' | 'error' | 'incomplete';

interface SyntheticOpts {
  total: number;
  revealed: number[];
  verdicts: (i: number) => Record<string, Verdict> | undefined;
  candidates?: string[];
  controlId?: string;
  iteration?: number;
  config: Record<string, unknown>;
  minGain?: number;
  phase?: 'block' | 'final';
  blockIndex?: number;
  decisions?: SelectionDecision[];
  eliminated?: string[];
  stageMode?: (i: number) => StageMode;
}

function syntheticEvidence(o: SyntheticOpts): SelectionEvidence {
  const candidates = o.candidates ?? ['v0', 'v1'];
  const controlId = o.controlId ?? 'original';
  const contestants = [contestant(controlId), ...candidates.map((id) => contestant(id))];
  const revealed = new Set(o.revealed);
  const modeOf = (i: number): StageMode => o.stageMode?.(i) ?? (revealed.has(i) ? 'complete' : 'skipped');
  const stages: StageRecord[] = [];
  for (let i = 0; i < o.total; i += 1) {
    const m = modeOf(i);
    const st: StageRecord = {
      index: i,
      spec: spec(i),
      responses: [],
      startedAt: '2026-01-01T00:00:00.000Z',
      ...(m === 'skipped' ? { skipped: 'early-stop' as const } : {}),
      ...(m === 'error' ? { error: 'falhou' } : {}),
      ...(m === 'incomplete' ? { incomplete: true, incompleteReason: 'budget' as const } : {}),
    };
    if (m === 'complete') {
      const v = o.verdicts(i);
      if (v) {
        st.referenceJudge = {
          verdictByContestant: v,
          explanationByContestant: {},
          judgeModelId: 'j',
        } as never;
        st.judge = { rankedContestantIds: [] } as never;
      }
    }
    stages.push(st);
  }
  const layout = buildSequentialLayout(o.total, o.iteration ?? 0, o.config as never);
  const blockIndex = o.blockIndex ?? 0;
  const blockStages = layout.blocks[blockIndex] ?? [];
  const completedStages = stages.filter((s) => s.referenceJudge).map((s) => s.index);
  return {
    phase: o.phase ?? 'block',
    blockIndex,
    blocksTotal: layout.blocks.length,
    blockStages: [...blockStages],
    completedStages,
    stages: stages as never,
    contestants,
    verdictByScenario: {},
    scoreByScenario: {},
    scoreByContestant: {},
    scenariosByContestant: {},
    eliminatedContestantIds: [...(o.eliminated ?? [])],
    spentUsd: 0.5,
    iteration: o.iteration ?? 0,
    controlId,
    config: { mode: 'training', holdoutRatio: 0, ...o.config } as never,
    ...(o.minGain !== undefined ? { minGain: o.minGain } : {}),
    contractsActive: false,
    plan: { blocks: layout.blocks } as SelectionPlan,
    decisions: o.decisions ?? [],
    pinnedStages: (o.iteration ?? 0) > 0 ? stages.map((s) => s.spec!) : undefined,
    holdoutStages: [],
  };
}

const cfgAuto = { sampling: { looks: 'auto' } } as Record<string, unknown>;

describe('E2 — futilidade (limite superior de confiança)', () => {
  it('pairedGainUpperPp: média + z·EP; sem 2 pares = Infinity', () => {
    expect(pairedGainUpperPp([], [])).toBe(Infinity);
    expect(pairedGainUpperPp([1], [1])).toBe(Infinity);
    // 10 pares +1 e 10 pares -1: média 0, EP = √(1/19)/√20; upper ≈ 37,7 pp.
    const c = [...Array(10).fill(1), ...Array(10).fill(0)] as number[];
    const v = [...Array(10).fill(0), ...Array(10).fill(1)] as number[];
    const up = pairedGainUpperPp(c, v);
    expect(up).toBeGreaterThan(36);
    expect(up).toBeLessThan(40);
    // Diferença constante +0,2 em 20 pares: média 20pp, EP 0 → upper = 20pp.
    const c2 = Array(20).fill(0.5) as number[];
    const v2 = Array(20).fill(0.7) as number[];
    expect(pairedGainUpperPp(c2, v2)).toBeCloseTo(20, 9);
  });

  it('assessStopFutility: TODOS abaixo do mínimo → fútil; um acima → não fútil', () => {
    const control = Array(20).fill(0.5) as number[];
    const equal = Array(20).fill(0.5) as number[];
    const r1 = assessStopFutility({
      controlId: 'c',
      candidateIds: ['a', 'b'],
      scoresById: { c: control, a: equal, b: equal },
      minGain: 5,
    });
    expect(r1.futile).toBe(true);
    expect(r1.candidates.every((x) => x.belowMinGain)).toBe(true);
    // Um candidato com +6pp: limite superior acima de 5 → não fútil.
    const better = Array(20).fill(0.56) as number[];
    const r2 = assessStopFutility({
      controlId: 'c',
      candidateIds: ['a', 'b'],
      scoresById: { c: control, a: equal, b: better },
      minGain: 5,
    });
    expect(r2.futile).toBe(false);
    expect(r2.candidates.find((x) => x.id === 'a')!.belowMinGain).toBe(true);
    expect(r2.candidates.find((x) => x.id === 'b')!.belowMinGain).toBe(false);
    expect(r2.bestId).toBe('b');
    // Sem pares suficientes não se conclui futilidade.
    const r3 = assessStopFutility({
      controlId: 'c',
      candidateIds: ['a'],
      scoresById: { c: [1], a: [1] },
      minGain: 5,
    });
    expect(r3.futile).toBe(false);
    expect(r3.candidates[0]!.upperPp).toBe(Infinity);
  });
});

describe('E2 — decideSequential: promoção precoce, futilidade e guardas', () => {
  /** 20 cenários revelados: candidato vence a régua em todos (Δ=+100pp). */
  const allWin = (i: number) => ({ original: 'nao' as Verdict, v0: 'resolve' as Verdict, v1: 'resolve' as Verdict });

  it('promove na 1ª parada com max-T e α_k; final reaproveita a decisão sem duplicar look', () => {
    // n=40, auto → [20, 40]: bloco 0 revela 20 cenários (t=0.5).
    const ev0 = syntheticEvidence({ total: 40, revealed: Array.from({ length: 20 }, (_, i) => i), verdicts: allWin, config: cfgAuto });
    const d0 = decideSequential(ev0);
    expect(d0.action).toBe('promote');
    expect(d0.candidateId).toBe('v0');
    expect(d0.gate?.decision).toBe('promoted');
    // 20 cenários revelados (os 20 futuros NÃO contam como pares ausentes).
    expect(d0.gate?.pairing.n).toBe(20);
    expect(d0.gate?.pairing.excludedPairs).toBe(0);
    expect(d0.gate?.test?.alpha).toBeCloseTo(planLooks(40, cfgAuto).stops[0]!.alpha, 12);
    const look = d0.meta?.look as IterationLookRecord;
    expect(look.outcome).toBe('promote');
    expect(look.tested).toBe(true);
    expect(look.look).toBe(0);
    expect(look.nSelection).toBe(20);
    expect(look.candidateId).toBe('v0');
    expect(look.alphaSpent).toBeCloseTo(look.alpha, 12);
    expect(d0.meta?.gainFromReeval).toBe(true);
    // Fase final com a run parada no bloco 0 (só 20 revelados; 20 skipped):
    const evFinal = syntheticEvidence({
      total: 40,
      revealed: Array.from({ length: 20 }, (_, i) => i),
      verdicts: allWin,
      config: cfgAuto,
      phase: 'final',
      blockIndex: 1,
      decisions: [d0],
    });
    const df = decideSequential(evFinal);
    expect(df.action).toBe('promote');
    expect(df.candidateId).toBe('v0');
    expect(df.gate).toEqual(d0.gate);
    // O look já foi emitido no bloco: a fase final NÃO reemite.
    expect((df.meta as Record<string, unknown> | undefined)?.look).toBeUndefined();
  });

  it('guarda de ganho mínimo: Δ=25pp significativo passa com minGain 20 e segura com 30', () => {
    // 20 cenários +0,5 e 20 empates (n=40, todos revelados): Δ=+25pp; p exato = 2^-20.
    const verdicts = (i: number) =>
      i < 20
        ? { original: 'parcial' as Verdict, v0: 'resolve' as Verdict, v1: 'parcial' as Verdict }
        : { original: 'parcial' as Verdict, v0: 'parcial' as Verdict, v1: 'parcial' as Verdict };
    const all40 = Array.from({ length: 40 }, (_, i) => i);
    const ok = decideSequential(
      syntheticEvidence({ total: 40, revealed: all40, verdicts, config: cfgAuto, minGain: 20, phase: 'final', blockIndex: 1 }),
    );
    expect(ok.action).toBe('promote');
    expect(ok.gate?.gainPp).toBeCloseTo(25, 6);
    const held = decideSequential(
      syntheticEvidence({ total: 40, revealed: all40, verdicts, config: cfgAuto, minGain: 30, phase: 'final', blockIndex: 1 }),
    );
    expect(held.action).toBe('stop');
    expect(held.reason).toBe('held');
    expect(held.gate?.heldBy).toContain('min-gain');
  });

  it('cenário 3: futilidade na 2ª parada encerra no-gain sem gastar α e sem testar', () => {
    // n=40, auto → [20, 40]; minGain=20.
    // 1ª parada: 10 pares +1 e 10 pares -1 → média 0, EP alto → limite > 20 (não fútil, testa).
    // 2ª parada: +20 empates → EP cai; limite ≈ 18,6pp < 20 → fútil.
    const v = (i: number): Record<string, Verdict> => {
      if (i < 20) {
        return i % 2 === 0
          ? { original: 'resolve', v0: 'nao', v1: 'nao' }
          : { original: 'nao', v0: 'resolve', v1: 'resolve' };
      }
      return { original: 'parcial', v0: 'parcial', v1: 'parcial' };
    };
    const first20 = Array.from({ length: 20 }, (_, i) => i);
    const d0 = decideSequential(syntheticEvidence({ total: 40, revealed: first20, verdicts: v, config: cfgAuto, minGain: 20 }));
    expect(d0.action).toBe('continue');
    const look0 = d0.meta?.look as IterationLookRecord;
    expect(look0.outcome).toBe('continue');
    expect(look0.tested).toBe(true);
    expect(look0.futility).toBeUndefined();
    expect(look0.alphaSpent).toBeGreaterThan(0);
    // 2ª parada (final) com os 40 revelados.
    const all40 = Array.from({ length: 40 }, (_, i) => i);
    const df = decideSequential(
      syntheticEvidence({
        total: 40,
        revealed: all40,
        verdicts: v,
        config: cfgAuto,
        minGain: 20,
        phase: 'final',
        blockIndex: 1,
        decisions: [d0],
      }),
    );
    expect(df.action).toBe('stop');
    expect(df.reason).toBe('no-gain');
    const look1 = df.meta?.look as IterationLookRecord;
    expect(look1.outcome).toBe('no-gain');
    expect(look1.futility).toBe(true);
    expect(look1.tested).toBe(false);
    expect(look1.pAdjusted).toBeUndefined();
    // Não gastou o α da 2ª parada: alphaSpent continua o da 1ª.
    expect(look1.alphaSpent).toBeCloseTo(look0.alphaSpent!, 12);
    expect(look1.alphaSpent).toBeLessThan(planLooks(40, cfgAuto).stops[1]!.alpha);
    // A decisão final reusa a terminal (futilidade) sem reemitir look.
    const again = decideSequential(
      syntheticEvidence({
        total: 40,
        revealed: all40,
        verdicts: v,
        config: cfgAuto,
        minGain: 20,
        phase: 'final',
        blockIndex: 1,
        decisions: [d0, df],
      }),
    );
    expect(again.action).toBe('stop');
    expect(again.reason).toBe('no-gain');
    expect((again.meta as Record<string, unknown> | undefined)?.look).toBeUndefined();
  });

  it.each(['continue'] as const)('cenário 4: parada "só futilidade" (α_k≈1e-7) NÃO tenta rejeitar', () => {
    // n=1000, looks [100,500,1000]: t=0.1 → α_1 ≈ 1e-7 (inalcançável).
    const conf = { sampling: { looks: [100, 500, 1000] } } as Record<string, unknown>;
    const revealed = Array.from({ length: 100 }, (_, i) => i);
    const win = (i: number) => ({ original: 'nao' as Verdict, v0: 'resolve' as Verdict, v1: 'resolve' as Verdict });
    const d = decideSequential(
      syntheticEvidence({ total: 1000, revealed, verdicts: win, config: conf, blockIndex: 0 }),
    );
    // Mesmo com evidência máxima, a parada não rejeita: só futilidade.
    expect(d.action).toBe('continue');
    expect(d.reason).toBe('futility-only');
    const look = d.meta?.look as IterationLookRecord;
    expect(look.futilityOnly).toBe(true);
    expect(look.tested).toBe(false);
    expect(look.pAdjusted).toBeUndefined();
    expect(look.alphaSpent).toBe(0);
    expect(d.gate).toBeUndefined();
  });

  it('guarda de futilidade vence o "só futilidade": ganho nulo → no-gain sem testar', () => {
    const conf = { sampling: { looks: [100, 500, 1000] } } as Record<string, unknown>;
    const revealed = Array.from({ length: 100 }, (_, i) => i);
    const equal = (i: number) => ({ original: 'parcial' as Verdict, v0: 'parcial' as Verdict, v1: 'parcial' as Verdict });
    const d = decideSequential(
      syntheticEvidence({ total: 1000, revealed, verdicts: equal, config: conf, blockIndex: 0, minGain: 5 }),
    );
    expect(d.action).toBe('stop');
    expect(d.reason).toBe('no-gain');
    const look = d.meta?.look as IterationLookRecord;
    expect(look.futility).toBe(true);
    expect(look.tested).toBe(false);
    expect(look.alphaSpent).toBe(0);
  });
});

// ===========================================================================
// 3. Costura no trainer: sessão real com o gateway plantado
// ===========================================================================

function seqConfig(over: Record<string, unknown> = {}): TrainingConfig {
  return {
    ...goldenTrainingConfig(),
    customStages: plantedScenarios(100),
    stages: 100,
    iterations: 1,
    holdoutRatio: 0,
    duels: false,
    sampling: { looks: 'auto' },
    ...over,
  } as unknown as TrainingConfig;
}

function planted(effectPp: number, seed = 'e2-seq'): ReturnType<typeof createPlantedLlm> {
  return createPlantedLlm({
    techniques: plantedTechniqueMap(effectPp, 'cot'),
    rewriterMode: 'map',
    seed,
  });
}

describe('E2 — trainer: paradas, reavaliação limpa e ganho exibido', () => {
  it('promove na 2ª parada (n=100, auto), reavalia em cenários NÃO revelados e grava look/record', async () => {
    const llm = planted(30, 'e2-probe');
    const { record, events, runs } = await runGoldenRaw('node', {
      config: seqConfig({ sampling: { looks: 'auto' } }),
      llm,
    });
    expect(record.status, record.error).toBe('finished');
    const it = record.bestPromptByIteration[0]!;
    // auto n=100 → paradas 25/50/100; +30pp promove na 2ª parada (50 cenários).
    expect(it.looks?.map((l) => [l.look, l.nSelection, l.t, l.outcome])).toEqual([
      [0, 25, 0.25, 'continue'],
      [1, 50, 0.5, 'promote'],
    ]);
    const look0 = it.looks![0]!;
    const look1 = it.looks![1]!;
    expect(look0.alphaSpent).toBeCloseTo(look0.alpha, 12);
    expect(look1.alphaSpent).toBeCloseTo(look0.alpha + look1.alpha, 12);
    expect(look1.candidateId).toBe(it.winnerContestantId);
    expect(look1.spentUsd).toBeGreaterThan(0);
    // A run parou no bloco 1: 50 cenários executados, 50 skipped early-stop.
    const run = runs[0]!;
    expect(run.stoppedAfterBlock).toBe(1);
    expect(run.stages.filter((s) => s.skipped === 'early-stop')).toHaveLength(50);
    expect(run.stages.filter((s) => s.judge)).toHaveLength(50);
    // Reavaliação limpa: pool = 50 cenários NÃO revelados; minibatch = ceil(0.3·50)=15.
    const reeval = it.gate?.reeval;
    expect(reeval?.poolSize).toBe(50);
    expect(reeval?.size).toBe(15);
    expect(reeval?.pairing?.n).toBe(15);
    // O ganho EXIBIDO no evento vem da reavaliação, não da parada que disparou.
    const promoted = events.find((e) => (e as { type: string }).type === 'iteration.promoted') as
      | { gain: number }
      | undefined;
    expect(promoted).toBeDefined();
    expect(promoted!.gain).toBe(reeval!.gainPp);
    expect(it.gate?.gainPp).not.toBe(reeval!.gainPp);
    // Eventos: um `iteration.look` por parada, antes de `iteration.finished`.
    const tipos = (events as { type: string }[]).map((e) => e.type);
    expect(tipos.filter((t) => t === 'iteration.look')).toHaveLength(2);
    expect(tipos.indexOf('iteration.look')).toBeLessThan(tipos.indexOf('iteration.finished'));
    const lookEvents = events.filter((e) => (e as { type: string }).type === 'iteration.look') as Array<{
      look: IterationLookRecord;
    }>;
    expect(lookEvents.map((e) => e.look.outcome)).toEqual(['continue', 'promote']);
    // `pendingLooks` some quando a iteração fecha.
    expect(record.pendingLooks).toBeUndefined();
  });

  it("looks: 'off' gera o MESMO comportamento do fixed-n (runs e eventos idênticos)", async () => {
    const base = seqConfig({ sampling: undefined, iterations: 1 });
    delete (base as unknown as Record<string, unknown>).sampling;
    const off = seqConfig({ sampling: { looks: 'off' } });
    const a = await runGoldenRaw('node', { config: base, llm: planted(30, 'e2-off') });
    const b = await runGoldenRaw('node', { config: off, llm: planted(30, 'e2-off') });
    // O bus da sessão Node é global por sessionId e os dois runs usam o MESMO
    // id fixo: o 1º assinante também recebe os eventos do 2º run. Corta na 2ª
    // sessão iniciada (os 5 eventos do 1º run).
    const firstRunEvents = (all: unknown[]): unknown[] => {
      const idx = all.findIndex((e, i) => i > 0 && (e as { type?: string }).type === 'session.started');
      return idx >= 0 ? all.slice(0, idx) : all;
    };
    const evA = firstRunEvents(a.events);
    const evB = firstRunEvents(b.events);
    // Nenhum look, nenhum evento novo; reavaliação no pool de treino inteiro (100 → 30).
    expect(a.record.bestPromptByIteration[0]?.looks).toBeUndefined();
    expect(evA.some((e) => (e as { type: string }).type === 'iteration.look')).toBe(false);
    expect(a.runs[0]?.stoppedAfterBlock).toBeUndefined();
    expect(a.record.bestPromptByIteration[0]?.gate?.reeval?.poolSize).toBe(100);
    expect(a.record.bestPromptByIteration[0]?.gate?.reeval?.size).toBe(30);
    // O único campo diferente é o `config.sampling` ecoado (`{looks:'off'}`) nos
    // records/eventos; comportamento (runs, gates, eventos) é idêntico ao fixed-n.
    const clean = (art: ReturnType<typeof normalizeGoldenArtifact>) => {
      const out = JSON.parse(JSON.stringify(art)) as Record<string, unknown>;
      const strip = (v: unknown): void => {
        if (Array.isArray(v)) v.forEach(strip);
        else if (v && typeof v === 'object') {
          const o = v as Record<string, unknown>;
          if (o.config && typeof o.config === 'object') delete (o.config as Record<string, unknown>).sampling;
          for (const val of Object.values(o)) strip(val);
        }
      };
      strip(out);
      return out;
    };
    const na = clean(normalizeGoldenArtifact({ record: a.record, events: evA, runs: a.runs }));
    const nb = clean(normalizeGoldenArtifact({ record: b.record, events: evB, runs: b.runs }));
    expect(diffGolden(na, nb)).toEqual([]);
  });

  it('reavaliação em cenários não revelados: com parada na 1ª parada (looks [50,100]), pool=50 e size=15', async () => {
    const { record, runs } = await runGoldenRaw('node', {
      config: seqConfig({ sampling: { looks: [50, 100] } }),
      llm: planted(30, 'e2-seq-look50'),
    });
    expect(record.status, record.error).toBe('finished');
    const it = record.bestPromptByIteration[0]!;
    expect(it.looks?.map((l) => l.outcome)).toEqual(['promote']);
    const reeval = it.gate?.reeval;
    expect(reeval?.poolSize).toBe(50); // 100 − 50 revelados
    expect(reeval?.size).toBe(15); // ceil(0,3·50)
    expect(reeval?.pairing?.n).toBe(15);
    expect(runs[0]!.stoppedAfterBlock).toBe(0);
    expect(runs[0]!.stages.filter((s) => s.skipped === 'early-stop')).toHaveLength(50);
  });
});

// ===========================================================================
// 4. Interrupção entre paradas e orçamento na 2ª parada
// ===========================================================================

describe('E2 — interrupção entre paradas e orçamento', () => {
  let baseDir = '';
  beforeAll(() => {
    baseDir = mkdtempSync(path.join(tmpdir(), 'pb-e2-'));
  });
  afterAll(() => {
    if (baseDir) rmSync(baseDir, { recursive: true, force: true });
  });

  it('cenário 6: processo interrompido entre a 1ª e a 2ª parada guarda a 1ª parada e NÃO promove', async () => {
    const dir = mkdtempSync(path.join(baseDir, 'abort-'));
    const prevDir = getDataDir();
    setDataDir(dir);
    const llm = planted(0, 'e2-abort');
    const gateway = createGateway({ fetch: llm.fake.fetch, sleep: noSleep });
    const prevGw = setDefaultGateway(gateway);
    const controller = new AbortController();
    const events: SessionEvent[] = [];
    const runEvents: Array<{ type: string; [k: string]: unknown }> = [];
    const origConsole = { log: console.log, warn: console.warn, error: console.error };
    console.log = () => undefined;
    console.warn = () => undefined;
    console.error = () => undefined;
    try {
      const record = await trainToCompletion(
        seqConfig({ sampling: { looks: [50, 100] } }),
        'sk-or-v1-fake-key-0000000000000000',
        {
          signal: controller.signal,
          gateway,
          onSession: (id) => {
            subscribeSession(id, (e) => {
              events.push(JSON.parse(JSON.stringify(e)) as SessionEvent);
              if (e.type === 'iteration.started') {
                subscribeRun(e.runId, (re) => {
                  runEvents.push(JSON.parse(JSON.stringify(re)) as { type: string });
                  // Aborta logo após o 1º bloco (a parada 0 já foi gravada).
                  if (re.type === 'block.finished' && re.blockIndex === 0 && re.action === 'continue') {
                    controller.abort();
                  }
                });
              }
            });
          },
        },
      );
      expect(record.status).toBe('aborted');
      expect(record.stoppedReason).toBe('cancelled');
      expect(record.bestPromptByIteration).toHaveLength(0);
      expect(record.reevalRunIds).toBeUndefined();
      // A 1ª parada completa está no record (estado parcial), sem promoção.
      expect(record.pendingLooks?.iteration).toBe(0);
      expect(record.pendingLooks?.looks).toHaveLength(1);
      const look0 = record.pendingLooks!.looks[0]!;
      expect(look0.outcome).toBe('continue');
      expect(look0.tested).toBe(true);
      expect(look0.nSelection).toBe(50);
      expect(look0.alphaSpent).toBeCloseTo(look0.alpha, 12);
      // Nada promovido com dado parcial.
      expect(events.some((e) => e.type === 'iteration.promoted')).toBe(false);
      expect(events.some((e) => e.type === 'iteration.finished')).toBe(false);
      // O bloco 2 não rodou: 50 completas, 50 incomplete (cancelled).
      const run = await loadRun(record.runIds[0]!);
      expect(run).not.toBeNull();
      expect(run!.status).toBe('aborted');
      expect(run!.stages.filter((s) => s.judge)).toHaveLength(50);
      expect(run!.stages.filter((s) => s.incomplete && s.incompleteReason === 'cancelled')).toHaveLength(50);
      expect(runEvents.filter((e) => e.type === 'block.finished').map((e) => e.blockIndex)).toEqual([0]);
    } finally {
      console.log = origConsole.log;
      console.warn = origConsole.warn;
      console.error = origConsole.error;
      setDefaultGateway(prevGw);
      setDataDir(prevDir);
    }
  });

  it('cenário 7: orçamento acaba na 2ª parada → sessão aborted/budget (exit 7), nada promovido', async () => {
    // +0pp: a 1ª parada (50 cenários) não rejeita; o bloco 2 não cabe no teto.
    const { record, events, runs } = await runGoldenRaw('node', {
      config: seqConfig({ sampling: { looks: [50, 100] }, budgetUsd: 0.8 }),
      llm: planted(0, 'e2-budget-null'),
    });
    expect(record.status).toBe('aborted');
    expect(record.stoppedReason).toBe('budget');
    expect(record.budgetExhausted).toBe(true);
    expect(exitFor(record.stoppedReason, record.budgetExhausted)).toBe(EXIT.BUDGET);
    expect(EXIT.BUDGET).toBe(7);
    // Nada promovido com dado parcial; a 1ª parada está guardada.
    expect(record.bestPromptByIteration).toHaveLength(0);
    expect(record.reevalRunIds).toBeUndefined();
    expect(record.pendingLooks?.looks).toHaveLength(1);
    expect(record.pendingLooks?.looks[0]?.outcome).toBe('continue');
    expect(events.some((e) => e.type === 'iteration.promoted')).toBe(false);
    const run = runs[0]!;
    expect(run.stages.filter((s) => s.judge)).toHaveLength(50);
    expect(run.stages.filter((s) => s.incomplete && s.incompleteReason === 'budget')).toHaveLength(50);
  });
});

// ===========================================================================
// 5. NDJSON `iteration.look` e CLI (`--looks`/`--spending`)
// ===========================================================================

describe('E2 — `iteration.look` no NDJSON', () => {
  it('mapeia a parada (α, t, p, desfecho, custo) sem transmitir o record cru', async () => {
    const out = new Output({ format: 'ndjson' });
    const chunks: string[] = [];
    const spy = vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: string | Uint8Array) => {
      chunks.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
      return true;
    }) as typeof process.stdout.write);
    try {
      emitSessionEventNdjson(out, {
        type: 'iteration.look',
        sessionId: 's1',
        iteration: 0,
        runId: 'r1',
        look: {
          look: 1,
          blockIndex: 1,
          stageIndices: [35, 36, 37],
          nSelection: 50,
          t: 0.5,
          alpha: 0.00926,
          alphaCumulative: 0.00969,
          mcB: 10000,
          futilityOnly: false,
          nRevealed: 50,
          spentUsd: 0.12,
          outcome: 'promote',
          tested: true,
          pAdjusted: 0.0013,
          gainPp: 38,
          bestId: 'v0',
          candidateId: 'v0',
          alphaSpent: 0.00969,
        },
      });
      await new Promise((r) => setTimeout(r, 0));
    } finally {
      spy.mockRestore();
    }
    const line = chunks.join('').trim().split('\n').at(-1)!;
    const ev = JSON.parse(line) as Record<string, unknown>;
    expect(ev).toMatchObject({
      type: 'iteration.look',
      scope: 'session',
      sessionId: 's1',
      iteration: 0,
      runId: 'r1',
      look: 1,
      nSelection: 50,
      t: 0.5,
      alpha: 0.00926,
      mcB: 10000,
      outcome: 'promote',
      tested: true,
      pAdjusted: 0.0013,
      gainPp: 38,
      candidateId: 'v0',
      alphaSpent: 0.00969,
    });
    // Nada de record/estágios no payload.
    expect(ev.record).toBeUndefined();
    expect(ev.stages).toBeUndefined();
  });
});

interface CliRun {
  status: number | null;
  stdout: string;
  stderr: string;
}

describe('E2 — CLI: `--looks`/`--spending` (uso inválido = exit 2; modo errado = exit 2)', () => {
  let dir = '';
  beforeAll(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'pb-e2-cli-'));
  });
  afterAll(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  function cli(args: string[]): CliRun {
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      HOME: path.join(dir, 'home'),
      USERPROFILE: path.join(dir, 'home'),
      PROMPT_BUILDER_HOME: path.join(dir, 'home', '.prompt-builder'),
      OPENROUTER_BASE_URL: DEAD_BASE,
      NO_COLOR: '1',
    };
    delete env.OPENROUTER_API_KEY;
    const r = spawnSync(NODE, [ENTRY, ...args], { env, cwd: dir, encoding: 'utf-8', timeout: 60_000 });
    return { status: r.status, stdout: r.stdout, stderr: r.stderr };
  }
  const envelope = (r: CliRun) =>
    JSON.parse(r.stdout.trim().split('\n').at(-1)!) as {
      error?: { code: string; message: string; details?: Record<string, unknown> };
    };
  const baseTrain = ['train', '--theme', 'suporte', '--model', 'a/contestant', '--judge', 'a/judge', '--techniques', 'persona,constraints'];

  it('cenário 5: `--looks 50,40` no train --dry-run → exit 2 (não crescente)', () => {
    const r = cli([...baseTrain, '--looks', '50,40', '--dry-run', '--json']);
    expect(r.status, r.stderr).toBe(EXIT.USAGE);
    const env = envelope(r);
    expect(env.error?.code).toBe('usage.invalid_flag_value');
    expect(env.error?.message).toMatch(/crescente/);
  });

  it('`--looks abc` e `--spending foo` → exit 2', () => {
    const a = cli([...baseTrain, '--looks', 'abc', '--dry-run', '--json']);
    expect(a.status, a.stderr).toBe(EXIT.USAGE);
    expect(envelope(a).error?.code).toBe('usage.invalid_flag_value');
    const b = cli([...baseTrain, '--spending', 'foo', '--dry-run', '--json']);
    expect(b.status, b.stderr).toBe(EXIT.USAGE);
    expect(envelope(b).error?.code).toBe('usage.invalid_flag_value');
    expect(envelope(b).error?.message).toMatch(/obf.*pocock/);
  });

  it('`--looks auto` em compare → exit 2 (paradas são do treino); em train NÃO cai em feature_pending', () => {
    const cmp = cli(['compare', '--theme', 'suporte', '--models', 'a/x,a/y', '--judge', 'a/judge', '--looks', 'auto', '--dry-run', '--json']);
    expect(cmp.status, cmp.stderr).toBe(EXIT.USAGE);
    expect(envelope(cmp).error?.code).toBe('usage.flag_not_applicable');
    const treino = cli([...baseTrain, '--looks', 'auto', '--spending', 'obf', '--dry-run', '--json']);
    expect(envelope(treino).error?.code).not.toBe('config.feature_pending');
  });

  it('config validate: arena de treino com sampling.looks/spending passa; compare com looks avisa e sai limpo', () => {
    const treino = path.join(dir, 'treino.json');
    writeFileSync(
      treino,
      JSON.stringify({
        format: 'arena-config@1',
        mode: 'training',
        theme: 'suporte',
        stages: 20,
        prompt: { text: 'Responda alfa.' },
        models: { datagen: 'a/datagen', judges: ['a/judge'], reference: 'a/reference', contestant: 'a/contestant' },
        variation: { techniques: ['persona', 'constraints'] },
        training: { iterations: 2 },
        sampling: { looks: 'auto', spending: 'obf' },
      }),
    );
    const ok = cli(['config', 'validate', treino, '--json']);
    expect(ok.status, ok.stdout + ok.stderr).toBe(0);
    // Compare com looks: campo de escopo de modo — avisa no stderr e valida.
    const compare = path.join(dir, 'compare-looks.json');
    writeFileSync(
      compare,
      JSON.stringify({
        format: 'arena-config@1',
        mode: 'compare',
        theme: 'suporte',
        stages: 5,
        models: { datagen: 'a/datagen', judges: ['a/judge'], competitors: ['a/x', 'a/y'] },
        sampling: { looks: 'auto' },
      }),
    );
    const aviso = cli(['config', 'validate', compare, '--json']);
    expect(aviso.status, aviso.stdout + aviso.stderr).toBe(0);
    // Campo de escopo de modo: aceito no arquivo (o formulário avisa e o
    // RunConfig sai limpo — ver test/feature-gate e arena-form-parity).
  });
});

// ===========================================================================
// 6. Shim web: política registrada e helpers puros compartilhados
// ===========================================================================

describe('E2 — web compartilha a mesma fonte única', () => {
  it('web/src/engine/training re-exporta a política sequential e os helpers', async () => {
    const web = await import('../web/src/engine/training.js');
    expect(web.sequentialPolicy).toBe(sequentialPolicy);
    expect(web.planLooks).toBe(planLooks);
    expect(web.SEQUENTIAL_POLICY_ID).toBe(SEQUENTIAL_POLICY_ID);
    expect(web.resolveSelectionPolicy({ sampling: { looks: 'auto' } }).id).toBe(SEQUENTIAL_POLICY_ID);
    expect(resolveSelectionPolicy({ sampling: { looks: 'auto' } }).id).toBe(SEQUENTIAL_POLICY_ID);
  });
});
