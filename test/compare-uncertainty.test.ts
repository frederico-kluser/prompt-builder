// E6 — `compare` e `vary` com incerteza e parada (ROADMAP §7 E6).
//
// Cobre os critérios de aceite e os cenários de teste da task:
//   • IC95 do judge-score por competidor (cenário como unidade, repetições
//     agrupadas, `incomplete`/`early-stop` fora com o n mostrado);
//   • líder × rivais com max-T BILATERAL (tieGroup/separated/texto);
//   • P(melhor) por bootstrap pareado (determinístico, soma 1);
//   • simulações: dois modelos idênticos empatam em ≥95%; 3 modelos com +20 pp
//     do líder e n=200 separam em ≥90%;
//   • `runs show`/`runs winner`/`runs export` (texto e --json) + `--require-separation`
//     (exit 6 só no empate estatístico; default 0);
//   • com `rigor`, `compare`/`vary` usam as paradas da E2 e param por separação
//     ou por futilidade no teto de cenários (política + orquestrador real);
//   • sem `rigor`, ranking/campos existentes não mudam e os novos só se somam.

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import {
  PBEST_SEED,
  UNCERTAINTY_SCHEMA,
  analyzeLeaderSeparation,
  assessSeparationFutility,
  formatUncertaintyLines,
  formatWinnerSeparationLines,
  meanCi95,
  pairedPBest,
  runUncertainty,
  runWinnerUncertainty,
  separationHeadline,
  type UncertaintyRecordLike,
} from '../src/engine/uncertainty.js';
import {
  COMPARE_STOP_POLICY_ID,
  buildBlockEvidence,
  compareBlockPolicy,
  decideCompareStop,
  resolveBlockPolicy,
  singleBlockPolicy,
  wantsCompareStops,
} from '../src/engine/blockPolicy.js';
import { buildRunArtifact } from '../src/runArtifact.js';
import { applyRigorPlan, resolveRigor } from '../src/engine/rigor.js';
import { runToCompletion } from '../src/orchestrator.js';
import { getDataDir, setDataDir } from '../src/storage.js';
import { mulberry32 } from '../src/stats.js';
import { blockFake, blocksConfig, withFakeGateway, BLOCK_KEY } from './support/blockFixtures.js';
import { catalogItem, fakeOpenRouter, type FakeRequest } from './fakeOpenRouter.js';
import { candidateOf, duelReply, pointwiseReply } from './judgeReplies.js';
import type { RunConfig, RunRecord, StageRecord, StageSpec, Verdict } from '../src/types.js';
import * as webUncertainty from '../web/src/engine/uncertainty.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
// Spawna SEMPRE o `src/` via tsx (o `dist/` pode estar de um build anterior e
// não é reconstruído no meio da integração das tasks).
const TSX = path.join(ROOT, 'node_modules', '.bin', 'tsx');
const ENTRY = path.join(ROOT, 'src', 'cli', 'index.ts');

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

function judgeStage(
  index: number,
  verdicts: Record<string, Verdict>,
  opts: {
    incomplete?: boolean;
    skipped?: 'early-stop';
    error?: string;
    reps?: Record<string, Verdict[]>;
    listwiseOnly?: boolean;
  } = {},
): StageRecord {
  const verdictByContestant = { ...verdicts };
  const base = {
    index,
    spec: { question: `cenario ${index}`, productContext: 'ctx', maxTokens: 100, reference: `ref ${index}` },
    responses: [],
    startedAt: '2026-01-01T00:00:00.000Z',
  };
  const bearer = {
    verdictByContestant,
    explanationByContestant: {},
    verdictSourceByContestant: Object.fromEntries(Object.keys(verdicts).map((id) => [id, 'judge'])),
    judgeModelId: 'fake/judge',
    ...(opts.reps ? { verdictsByRep: opts.reps } : {}),
  };
  return {
    ...base,
    ...(opts.listwiseOnly
      ? { judge: bearer as never }
      : { referenceJudge: bearer as never, judge: { rankedContestantIds: [] } as never }),
    ...(opts.incomplete ? { incomplete: true } : {}),
    ...(opts.skipped ? { skipped: opts.skipped } : {}),
    ...(opts.error ? { error: opts.error } : {}),
  } as unknown as StageRecord;
}

function recordOf(
  verdicts: Record<string, Verdict[]>,
  opts: {
    id?: string;
    labels?: Record<string, string>;
    incomplete?: number[];
    skipped?: number[];
    error?: number[];
    missing?: Record<string, number[]>;
    reps?: Record<string, Verdict[][]>;
    listwiseOnly?: boolean;
    standings?: RunRecord['standings'];
    judgeScoreByContestant?: Record<string, number>;
  } = {},
): UncertaintyRecordLike {
  const ids = Object.keys(verdicts);
  const n = Math.max(0, ...ids.map((id) => verdicts[id]?.length ?? 0));
  const stages: StageRecord[] = [];
  for (let i = 0; i < n; i += 1) {
    const v: Record<string, Verdict> = {};
    for (const id of ids) {
      if ((opts.missing?.[id] ?? []).includes(i)) continue;
      const verdict = verdicts[id]![i];
      if (verdict) v[id] = verdict;
    }
    const rep = opts.reps
      ? Object.fromEntries(ids.map((id) => [id, opts.reps![id]?.[i] ?? []]).filter(([, arr]) => (arr as Verdict[]).length > 0))
      : undefined;
    stages.push(
      judgeStage(i, v, {
        ...(opts.incomplete?.includes(i) ? { incomplete: true } : {}),
        ...(opts.skipped?.includes(i) ? { skipped: 'early-stop' as const } : {}),
        ...(opts.error?.includes(i) ? { error: 'falha' } : {}),
        ...(rep ? { reps: rep as Record<string, Verdict[]> } : {}),
        ...(opts.listwiseOnly ? { listwiseOnly: true } : {}),
      }),
    );
  }
  return {
    stages,
    contestants: ids.map((id) => ({ id, label: opts.labels?.[id] ?? id.toUpperCase() })),
    ...(opts.judgeScoreByContestant ? { judgeScoreByContestant: opts.judgeScoreByContestant } : {}),
  } as UncertaintyRecordLike;
}

/** Record "de verdade" (campos que `runs show`/`runs export`/orquestrador leem). */
function runRecord(
  id: string,
  verdicts: Record<string, Verdict[]>,
  opts: Parameters<typeof recordOf>[1] & { standings?: RunRecord['standings'] } = {},
): RunRecord {
  const base = recordOf(verdicts, opts) as unknown as { stages: StageRecord[]; contestants: { id: string; label: string }[] };
  const n = base.stages.length;
  const mean = (idc: string): number => {
    const arr = verdicts[idc] ?? [];
    const obs = arr.filter((v): v is Verdict => v === 'resolve' || v === 'parcial' || v === 'nao');
    if (obs.length === 0) return 0;
    return ((obs.filter((v) => v === 'resolve').length + 0.5 * obs.filter((v) => v === 'parcial').length) / obs.length) * 100;
  };
  return {
    id,
    status: 'finished',
    mode: 'compare',
    config: {
      mode: 'compare',
      theme: 'trocas',
      stages: n,
      datagenModelId: 'fake/gen',
      judgeModelIds: ['fake/judge'],
      competitorModelIds: base.contestants.filter((c) => c.id !== 'control').map((c) => c.id),
      judgeEngine: 'llm',
    },
    contestants: base.contestants.map((c) => ({ ...c, modelId: `fake/${c.id}`, systemPrompt: `PROMPT-${c.label}` })),
    stages: base.stages,
    scoreboard: {},
    totalCostUsd: 0,
    startedAt: '2026-01-01T00:00:00.000Z',
    finishedAt: '2026-01-01T00:01:00.000Z',
    judgeScoreByContestant: opts.judgeScoreByContestant ?? Object.fromEntries(base.contestants.map((c) => [c.id, mean(c.id)])),
    ...(opts.standings ? { standings: opts.standings } : {}),
  } as unknown as RunRecord;
}

const seq = (n: number, resolve: number): Verdict[] =>
  Array.from({ length: n }, (_, i) => (i < resolve ? 'resolve' : 'nao'));

const rngVerdicts = (rng: () => number, n: number, p: number): Verdict[] =>
  Array.from({ length: n }, () => (rng() < p ? 'resolve' : 'nao'));

/** Nota 0..1 a partir de vereditos (para as funções que recebem scores). */
const numOf = (vs: readonly Verdict[]): number[] => vs.map((v) => (v === 'resolve' ? 1 : v === 'parcial' ? 0.5 : 0));
/** Vetor numérico 0..1 com `resolve` primeiros cenários em 1. */
const numSeq = (n: number, resolve: number): number[] => Array.from({ length: n }, (_, i) => (i < resolve ? 1 : 0));

// ---------------------------------------------------------------------------
// 1. IC95 por competidor + tieGroup/separated/texto (cenários 1, 2, 4)
// ---------------------------------------------------------------------------

describe('E6 — IC95 e empate estatístico (runUncertainty)', () => {
  it('cenário 1: 5 cenários A 80 × B 60 → ICs se sobrepõem; tieGroup {A, B}; texto de empate', () => {
    const rec = recordOf({ a: ['resolve', 'resolve', 'resolve', 'resolve', 'nao'], b: ['resolve', 'resolve', 'resolve', 'nao', 'nao'] });
    const u = runUncertainty(rec);
    expect(u.schema).toBe(UNCERTAINTY_SCHEMA);
    expect(u.scenarios).toBe(5);
    const a = u.ci95.a!;
    const b = u.ci95.b!;
    expect(a.mean).toBe(80);
    expect(b.mean).toBe(60);
    expect(a.n).toBe(5);
    expect(b.n).toBe(5);
    expect(a.ci95).toEqual([24.5, 100]);
    expect(b.ci95).toEqual([0, 100]);
    // intervalos se sobrepõem
    expect(a.ci95![0]).toBeLessThanOrEqual(b.ci95![1]!);
    expect(b.ci95![0]).toBeLessThanOrEqual(a.ci95![1]!);
    // grupo de empate estatístico {A, B}: o líder não se separa
    expect(u.leaderId).toBe('a');
    expect(u.separated).toBe(false);
    expect(u.tieGroup).toEqual(['a', 'b']);
    expect(u.tests).toHaveLength(1);
    expect(u.tests[0]).toMatchObject({ id: 'b', separated: false, n: 5 });
    expect(u.tests[0]!.pAdjusted).toBeGreaterThan(0.05);
    // P(melhor) soma 1 e o líder é favorito (mas não certeza)
    expect(u.pBest.a! + u.pBest.b!).toBeCloseTo(1, 3);
    expect(u.pBest.a!).toBeGreaterThan(0.5);
    expect(u.pBest.a!).toBeLessThan(1);
    // texto: diz que o líder NÃO se separa e lista o grupo
    const linhas = formatUncertaintyLines(u, (id) => u.ci95[id]?.label ?? id);
    const texto = linhas.join('\n');
    expect(texto).toContain('A · 80.0 · IC95 [24.5; 100.0] · n=5 · P(melhor)=');
    expect(texto).toContain('B · 60.0 · IC95 [0.0; 100.0] · n=5');
    expect(texto).toContain('líder A · empate estatístico com B — não se separa dos rivais; rode mais cenários');
    expect(separationHeadline(u, (id) => u.ci95[id]?.label ?? id)).toContain('empate estatístico');
  });

  it('cenário 2: 200 cenários A 80 × B 60 → ICs disjuntos, A separado, vencedor A', () => {
    const u = runUncertainty(recordOf({ a: seq(200, 160), b: seq(200, 120) }));
    const a = u.ci95.a!;
    const b = u.ci95.b!;
    expect(a.mean).toBe(80);
    expect(b.mean).toBe(60);
    expect(a.ci95).toEqual([74.4, 85.6]);
    expect(b.ci95).toEqual([53.2, 66.8]);
    expect(a.ci95![0]).toBeGreaterThan(b.ci95![1]!); // disjuntos
    expect(u.separated).toBe(true);
    expect(u.tieGroup).toEqual(['a']);
    expect(u.tests[0]).toMatchObject({ id: 'b', deltaPp: 20, separated: true, n: 200 });
    expect(u.tests[0]!.pAdjusted).toBeLessThanOrEqual(0.05);
    expect(u.pBest.a).toBe(1);
    expect(u.pBest.b).toBe(0);
    const texto = formatUncertaintyLines(u, (id) => u.ci95[id]?.label ?? id).join('\n');
    expect(texto).toContain('líder A · separado dos rivais (max-T bilateral, α=0,05)');
    expect(texto).not.toContain('empate estatístico');
  });

  it('cenário 4: etapas incomplete ficam FORA do IC, com o n efetivo mostrado', () => {
    const u = runUncertainty(
      recordOf(
        {
          a: ['resolve', 'resolve', 'parcial', 'resolve', 'resolve'],
          b: ['resolve', 'resolve', 'resolve', 'resolve', 'resolve'],
          c: ['resolve', 'resolve', 'resolve', 'resolve', 'resolve'],
        },
        { incomplete: [3, 4], missing: { c: [1] } },
      ),
    );
    expect(u.scenarios).toBe(3);
    expect(u.excluded).toEqual({ incomplete: 2, skipped: 0, error: 0, total: 5 });
    // A: 1, 1, 0.5 → 83.3 com n=3; B: 1,1,1 → 100 com n=3; C: só 2 observações → n=2 de 3
    expect(u.ci95.a!.mean).toBe(83.3);
    expect(u.ci95.a!.n).toBe(3);
    expect(u.ci95.b!.n).toBe(3);
    expect(u.ci95.c!.n).toBe(2);
    expect(u.ci95.c!.nScenarios).toBe(3);
    const texto = formatUncertaintyLines(u, (id) => u.ci95[id]?.label ?? id).join('\n');
    expect(texto).toContain('cenários: 3 completo(s) de 5 (fora: 2 incomplete)');
    expect(texto).toContain('A · 83.3 · IC95');
    expect(texto).toContain('n=3');
    expect(texto).toMatch(/C · 100\.0 · IC95 .* · n=2 de 3/);
  });

  it('etapas early-stop (parada antecipada) também ficam fora do IC', () => {
    const u = runUncertainty(
      recordOf({ a: seq(5, 5), b: seq(5, 0) }, { skipped: [3, 4] }),
    );
    expect(u.scenarios).toBe(3);
    expect(u.excluded).toEqual({ incomplete: 0, skipped: 2, error: 0, total: 5 });
    expect(u.ci95.a!.n).toBe(3);
    expect(u.ci95.b!.n).toBe(3);
    const texto = formatUncertaintyLines(u, (id) => u.ci95[id]?.label ?? id).join('\n');
    expect(texto).toContain('fora: 2 early-stop');
  });

  it('repetições são agrupadas POR CENÁRIO: n = cenários, não observações', () => {
    const u = runUncertainty(
      recordOf(
        {
          a: ['parcial', 'resolve', 'parcial'],
          b: ['parcial', 'parcial', 'resolve'],
        },
        {
          reps: {
            a: [
              ['resolve', 'nao'],
              ['resolve', 'resolve'],
              ['parcial', 'nao'],
            ],
            b: [
              ['nao', 'nao'],
              ['parcial', 'parcial'],
              ['resolve', 'resolve'],
            ],
          },
        },
      ),
    );
    // a: [0.5, 1, 0.25] → 58.3; b: [0, 0.5, 1] → 50.0; n = 3 cenários, 6 observações brutas
    expect(u.ci95.a!.mean).toBe(58.3);
    expect(u.ci95.b!.mean).toBe(50);
    expect(u.ci95.a!.n).toBe(3);
    expect(u.ci95.a!.observations).toBe(6);
    expect(u.ci95.a!.nScenarios).toBe(3);
    expect(u.scenarios).toBe(3);
  });

  it('record antigo sem referência cai no listwise (régua primária) e ainda mede', () => {
    const u = runUncertainty(recordOf({ a: seq(5, 4), b: seq(5, 3) }, { listwiseOnly: true }));
    expect(u.method.ruler).toBe('listwise');
    expect(u.ci95.a!.mean).toBe(80);
    expect(u.ci95.b!.mean).toBe(60);
    expect(u.tieGroup).toEqual(['a', 'b']);
  });

  it('meanCi95: n=0 → null; n=1 → escala inteira (insuficiente); n≥2 → t bilateral limitado a [0;100]', () => {
    expect(meanCi95([])).toMatchObject({ mean: null, ci95: null, n: 0, method: 'vazio' });
    expect(meanCi95([1])).toMatchObject({ mean: 100, ci95: [0, 100], n: 1, method: 'insuficiente' });
    expect(meanCi95([1, 0])).toMatchObject({ mean: 50, ci95: [0, 100], n: 2, method: 't' });
    expect(meanCi95([1, 1, 1])).toMatchObject({ mean: 100, ci95: [100, 100], n: 3, method: 't' });
  });

  it('P(melhor): idênticos dividem 50/50; vetor determinístico; soma 1; melhor separado fica ≥95%', () => {
    const a = [1, 0, 1, 0, 1, 0, 1, 0, 1, 0];
    const igual = pairedPBest({ a, b: [...a] }, ['a', 'b']);
    expect(igual).toEqual({ a: 0.5, b: 0.5 });
    expect(PBEST_SEED).toBe(1337);
    const melhor = pairedPBest({ a: numOf(seq(20, 18)), b: numOf(seq(20, 6)) }, ['a', 'b']);
    expect(melhor.a!).toBeGreaterThanOrEqual(0.95);
    expect(melhor.a! + melhor.b!).toBeCloseTo(1, 3);
    // determinístico: mesma entrada ⇒ mesma saída
    const r1 = runUncertainty(recordOf({ a: seq(12, 9), b: seq(12, 6), c: seq(12, 3) }));
    const r2 = runUncertainty(recordOf({ a: seq(12, 9), b: seq(12, 6), c: seq(12, 3) }));
    expect(JSON.stringify(r1)).toBe(JSON.stringify(r2));
  });

  it('4 modelos com 2 no topo iguais: tieGroup {A, B}; C e D separados do líder', () => {
    const u = runUncertainty(
      recordOf({
        a: seq(20, 12),
        b: seq(20, 12),
        c: seq(20, 0),
        d: seq(20, 0),
      }),
    );
    expect(u.leaderId).toBe('a');
    expect(u.separated).toBe(false);
    expect(u.tieGroup).toEqual(['a', 'b']);
    const sepC = u.tests.find((t) => t.id === 'c')!;
    const sepD = u.tests.find((t) => t.id === 'd')!;
    expect(sepC.separated).toBe(true);
    expect(sepD.separated).toBe(true);
  });

  it('runs winner com vencedor que NÃO é o topo do judge-score: separated=false (não prova superioridade)', () => {
    const rec = runRecord(
      'r-winner-baixo',
      {
        a: ['resolve', 'resolve', 'resolve', 'resolve', 'nao'],
        b: ['resolve', 'resolve', 'parcial', 'parcial', 'nao'],
      },
      {
        standings: [
          { id: 'a', label: 'A', isControl: true, wins: 1, ties: 0, losses: 2, winRate: 0.3333 },
          { id: 'b', label: 'B', isControl: false, wins: 2, ties: 0, losses: 1, winRate: 0.6667 },
        ],
      },
    );
    const { winner, uncertainty } = runWinnerUncertainty(rec);
    expect(winner.contestantId).toBe('b');
    expect(uncertainty.leaderId).toBe('b');
    expect(uncertainty.separated).toBe(false);
    expect(uncertainty.tieGroup[0]).toBe('b');
    expect(uncertainty.tieGroup).toContain('a');
    expect(uncertainty.pBest.a!).toBeGreaterThan(uncertainty.pBest.b!);
    expect(formatWinnerSeparationLines(uncertainty, (id) => uncertainty.ci95[id]?.label ?? id).join('\n')).toContain(
      'empate estatístico',
    );
  });

  it('não muta o record e é puro: os campos novos só se somam (ranking/placar intactos)', () => {
    const rec = runRecord('r-puro', { a: seq(5, 4), b: seq(5, 3) });
    const antes = JSON.stringify(rec);
    runUncertainty(rec);
    expect(JSON.stringify(rec)).toBe(antes);
    // shim do web é a MESMA função (fonte única)
    expect(webUncertainty.runUncertainty).toBe(runUncertainty);
    expect(webUncertainty.UNCERTAINTY_SCHEMA).toBe(UNCERTAINTY_SCHEMA);
  });
});

// ---------------------------------------------------------------------------
// 2. Critérios estatísticos (simulações)
// ---------------------------------------------------------------------------

describe('E6 — critérios estatísticos em simulação', () => {
  it('dois modelos idênticos empatam em ≥95% das simulações (H0, n=10, 400 ensaios)', () => {
    const rng = mulberry32(0xe6a1);
    const trials = 400;
    let ties = 0;
    for (let t = 0; t < trials; t += 1) {
      const a = numOf(rngVerdicts(rng, 10, 0.7));
      const b = numOf(rngVerdicts(rng, 10, 0.7));
      const r = analyzeLeaderSeparation({ ids: ['a', 'b'], scoresById: { a, b } });
      if (!r.separated) ties += 1;
    }
    const taxa = ties / trials;
    expect(taxa, `taxa de empate ${taxa}`).toBeGreaterThanOrEqual(0.95);
    // scores idênticos (mesmo modelo/config determinístico) empatam sempre
    for (let t = 0; t < 50; t += 1) {
      const a = numOf(rngVerdicts(rng, 8, 0.6));
      const r = analyzeLeaderSeparation({ ids: ['a', 'b'], scoresById: { a, b: [...a] } });
      expect(r.separated).toBe(false);
    }
  });

  it('3 modelos com +20 pp reais do líder e n=200: o líder separa em ≥90% (80 ensaios, B=1.000)', () => {
    const rng = mulberry32(0xe6a2);
    const trials = 80;
    let separados = 0;
    for (let t = 0; t < trials; t += 1) {
      const a = numOf(rngVerdicts(rng, 200, 0.8));
      const b = numOf(rngVerdicts(rng, 200, 0.6));
      const c = numOf(rngVerdicts(rng, 200, 0.6));
      const r = analyzeLeaderSeparation({
        ids: ['a', 'b', 'c'],
        scoresById: { a, b, c },
        leaderId: 'a',
        iterations: 1000,
        seed: 1337 + t,
      });
      if (r.separated) separados += 1;
    }
    const taxa = separados / trials;
    expect(taxa, `taxa de separação ${taxa}`).toBeGreaterThanOrEqual(0.9);
  });
});

// ---------------------------------------------------------------------------
// 3. Política de parada de compare/vary (blocos = paradas da E2)
// ---------------------------------------------------------------------------

describe('E6 — parada de compare/vary (blockPolicy)', () => {
  const stagesOf = (n: number, complete: number, verdictAt: (i: number) => Record<string, Verdict> | null): StageRecord[] =>
    Array.from({ length: n }, (_, i) => {
      const v = i < complete ? verdictAt(i) : null;
      return {
        index: i,
        spec: { question: `q${i}`, productContext: 'ctx', maxTokens: 100, reference: `ref ${i}` },
        responses: [],
        ...(v
          ? {
              referenceJudge: {
                verdictByContestant: v,
                explanationByContestant: {},
                verdictSourceByContestant: Object.fromEntries(Object.keys(v).map((id) => [id, 'judge'])),
                judgeModelId: 'fake/judge',
              },
              judge: { rankedContestantIds: [] },
            }
          : {}),
      } as unknown as StageRecord;
    });

  it('sem rigor (e rigor rapido / training): single-block; com rigor confirmatório ou looks: compare-separation', () => {
    expect(wantsCompareStops({ mode: 'compare' })).toBe(false);
    expect(wantsCompareStops({ mode: 'compare', rigor: 'rapido' })).toBe(false);
    expect(wantsCompareStops({ mode: 'variation', sampling: { looks: 'off' } })).toBe(false);
    expect(wantsCompareStops({ mode: 'training', rigor: 'rigoroso' })).toBe(false);
    expect(wantsCompareStops({ mode: 'compare', rigor: 'padrao' })).toBe(true);
    expect(wantsCompareStops({ mode: 'variation', rigor: 'rigoroso' })).toBe(true);
    expect(wantsCompareStops({ mode: 'compare', sampling: { looks: 'auto' } })).toBe(true);

    expect(resolveBlockPolicy({ mode: 'compare' } as RunConfig).id).toBe(singleBlockPolicy.id);
    expect(resolveBlockPolicy({ mode: 'compare', rigor: 'rapido' } as RunConfig).id).toBe(singleBlockPolicy.id);
    expect(resolveBlockPolicy({ mode: 'training', rigor: 'rigoroso' } as RunConfig).id).toBe(singleBlockPolicy.id);
    const pol = resolveBlockPolicy({ mode: 'compare', rigor: 'rigoroso' } as RunConfig);
    expect(pol.id).toBe(COMPARE_STOP_POLICY_ID);
    expect(resolveBlockPolicy({ mode: 'variation', rigor: 'padrao' } as RunConfig).id).toBe(COMPARE_STOP_POLICY_ID);
  });

  it('plan(): blocos = paradas da E2 (rigoroso 50 → [20, 5, 25]; 24 → [20, 4]); partição exata', () => {
    const pol = compareBlockPolicy({ mode: 'compare', rigor: 'rigoroso' });
    expect(pol.plan(50).map((b) => b.length)).toEqual([20, 5, 25]);
    expect(pol.plan(50)).toEqual([
      Array.from({ length: 20 }, (_, i) => i),
      [20, 21, 22, 23, 24],
      Array.from({ length: 25 }, (_, i) => 25 + i),
    ]);
    expect(pol.plan(24).map((b) => b.length)).toEqual([20, 4]);
    expect(pol.plan(0)).toEqual([]);
    // padrao 50 → 3 paradas [20, 25, 50] → blocos [20, 5, 25]
    const padrao = compareBlockPolicy({ mode: 'compare', rigor: 'padrao' });
    expect(padrao.plan(50).map((b) => b.length)).toEqual([20, 5, 25]);
    // `vary` usa as MESMAS paradas (a política não distingue compare × variation)
    const vary = resolveBlockPolicy({ mode: 'variation', rigor: 'rigoroso' } as RunConfig);
    expect(vary.id).toBe(COMPARE_STOP_POLICY_ID);
    expect(vary.plan(50).map((b) => b.length)).toEqual([20, 5, 25]);
  });

  it('cenário 3: 4 modelos, 2 no topo iguais, rigor: rigoroso → para por FUTILIDADE com {A, B} empatados', () => {
    const N = 50;
    const top = seq(N, 20); // A e B idênticos no topo (12 resolve + 8 nao na 1ª parada)
    const low = seq(N, 6);
    const stages = stagesOf(N, 20, (i) => ({
      a: top[i]!,
      b: top[i]!,
      c: low[i]!,
      d: seq(N, 2)[i]!,
    }));
    const pol = resolveBlockPolicy({ mode: 'compare', rigor: 'rigoroso' } as RunConfig);
    const blocks = pol.plan(N);
    expect(blocks.map((b) => b.length)).toEqual([20, 5, 25]);
    const ev = buildBlockEvidence({
      blockIndex: 0,
      blocksTotal: blocks.length,
      blockStages: blocks[0]!,
      stages,
      contestantIds: ['a', 'b', 'c', 'd'],
      spentUsd: 1,
    });
    const decisao = pol.afterBlock(ev);
    expect(decisao).toEqual({ action: 'stop', reason: 'futility' });

    // A run parada no bloco 0 tem 20 completas + 30 early-stop; o grupo de
    // empate estatístico é {A, B}.
    const parada = stages.map((s, i) =>
      i < 20 ? s : ({ ...s, skipped: 'early-stop' as const } as StageRecord),
    );
    const u = runUncertainty({
      stages: parada,
      contestants: [
        { id: 'a', label: 'A' },
        { id: 'b', label: 'B' },
        { id: 'c', label: 'C' },
        { id: 'd', label: 'D' },
      ],
    });
    expect(u.scenarios).toBe(20);
    expect(u.excluded).toEqual({ incomplete: 0, skipped: 30, error: 0, total: 50 });
    expect(u.tieGroup).toEqual(['a', 'b']);
    expect(u.separated).toBe(false);
    const texto = formatUncertaintyLines(u, (id) => u.ci95[id]?.label ?? id).join('\n');
    expect(texto).toContain('fora: 30 early-stop');
    expect(texto).toContain('líder A · empate estatístico com B');
  });

  it('separa quando o líder se destaca de TODOS (rigor padrao, bloco 0, α da parada)', () => {
    const N = 50;
    const stages = stagesOf(N, 20, () => ({ a: 'resolve', b: 'nao', c: 'nao' }));
    const pol = resolveBlockPolicy({ mode: 'compare', rigor: 'padrao' } as RunConfig);
    const blocks = pol.plan(N);
    expect(blocks.map((b) => b.length)).toEqual([20, 5, 25]);
    const ev = buildBlockEvidence({
      blockIndex: 0,
      blocksTotal: blocks.length,
      blockStages: blocks[0]!,
      stages,
      contestantIds: ['a', 'b', 'c'],
      spentUsd: 1,
    });
    expect(pol.afterBlock(ev)).toEqual({ action: 'stop', reason: 'separation' });
  });

  it('não para quando o líder está à frente mas ainda não separado e pode separar no teto', () => {
    const N = 50;
    // A resolve sempre, B parcial sempre, C nunca: A está 20 pp à frente de B
    // (não separa no bloco 0: C alarga o max-T), e o ganho é grande demais para
    // ser fútil no teto.
    const stages = stagesOf(N, 20, () => ({ a: 'resolve', b: 'parcial', c: 'nao' }));
    const pol = resolveBlockPolicy({ mode: 'compare', rigor: 'rigoroso' } as RunConfig);
    const blocks = pol.plan(N);
    const ev = buildBlockEvidence({
      blockIndex: 0,
      blocksTotal: blocks.length,
      blockStages: blocks[0]!,
      stages,
      contestantIds: ['a', 'b', 'c'],
      spentUsd: 1,
    });
    expect(pol.afterBlock(ev)).toEqual({ action: 'continue' });
  });

  it('E1×E6: o plano de rigor de compare/vary e a política usam as MESMAS paradas (sem sampling.looks no patch)', () => {
    const customStages = Array.from({ length: 50 }, (_, i) => ({
      question: `q${i}`,
      productContext: 'ctx',
      maxTokens: 100,
      reference: `r${i}`,
    }));
    for (const mode of ['compare', 'variation'] as const) {
      const cfg = {
        mode,
        stages: 50,
        customStages,
        competitorModelIds: ['fake/a', 'fake/b'],
        rigor: 'rigoroso',
      } as unknown as RunConfig;
      const plan = resolveRigor(cfg, undefined, undefined, { skipSimulation: true });
      expect(plan.stops.enabled).toBe(true);
      expect(plan.stops.source).toBe('profile');
      expect(plan.stops.selection).toEqual([20, 25, 50]);
      const aplicado = applyRigorPlan(cfg, plan);
      // O patch NÃO liga `sampling.looks` em compare/vary (o parser recusa fora
      // do treino; `runs reproduce` continuaria válido) e `rigor` segue no config.
      expect(aplicado.sampling?.looks).toBeUndefined();
      expect(aplicado.rigor).toBe('rigoroso');
      const pol = resolveBlockPolicy(aplicado);
      expect(pol.id).toBe(COMPARE_STOP_POLICY_ID);
      expect(pol.plan(aplicado.stages ?? 50).map((b) => b.length)).toEqual([20, 5, 25]);
    }
    // rigor: rapido (fixed-n) → single-block, como sem rigor
    const rapido = resolveRigor(
      { mode: 'compare', stages: 12, customStages: customStages.slice(0, 12), rigor: 'rapido' } as unknown as RunConfig,
      undefined,
      undefined,
      { skipSimulation: true },
    );
    expect(resolveBlockPolicy(applyRigorPlan({ mode: 'compare', stages: 12, rigor: 'rapido' } as unknown as RunConfig, rapido)).id).toBe(
      singleBlockPolicy.id,
    );
  });

  it('não para no último bloco (a run termina naturalmente; record sem stoppedAfterBlock)', () => {
    const pol = compareBlockPolicy({ mode: 'compare', rigor: 'rigoroso' });
    const blocks = pol.plan(24);
    const stages = stagesOf(24, 24, () => ({ a: 'resolve', b: 'nao' }));
    const ev = buildBlockEvidence({
      blockIndex: blocks.length - 1,
      blocksTotal: blocks.length,
      blockStages: blocks[blocks.length - 1]!,
      stages,
      contestantIds: ['a', 'b'],
    });
    expect(pol.afterBlock(ev)).toEqual({ action: 'continue' });
  });

  it('assessSeparationFutility: empate (δ≈0) é fútil; à frente por 20 pp não; <2 pares não conclui', () => {
    const N = 50;
    // A e B com mesma média (empate) mas padrões diferentes → δ≈0, s>0
    const a = Array.from({ length: 20 }, (_, i) => (i % 2 === 0 ? 1 : 0));
    const b = Array.from({ length: 20 }, (_, i) => (i % 2 === 0 ? 0 : 1));
    const empate = assessSeparationFutility({
      scoresById: { a, b },
      leaderId: 'a',
      rivalIds: ['b'],
      futureScenarios: 30,
      alphaLast: 0.047,
    });
    expect(empate.futile).toBe(true);
    expect(empate.rivals[0]).toMatchObject({ id: 'b', n: 20, impossible: true });
    expect(empate.rivals[0]!.upperPp).toBeLessThan(empate.rivals[0]!.mdePp);

    // líder 20 pp à frente de B com n=20 e teto 50 → não é fútil
    const frente = assessSeparationFutility({
      scoresById: { a: numSeq(20, 16), b: numSeq(20, 12) },
      leaderId: 'a',
      rivalIds: ['b'],
      futureScenarios: 30,
      alphaLast: 0.047,
    });
    expect(frente.futile).toBe(false);
    expect(frente.rivals[0]!.impossible).toBe(false);

    // <2 pares: conservador, não declara futilidade
    const pouco = assessSeparationFutility({
      scoresById: { a: [1], b: [0] },
      leaderId: 'a',
      rivalIds: ['b'],
      futureScenarios: 10,
    });
    expect(pouco.futile).toBe(false);
    expect(pouco.rivals[0]).toMatchObject({ n: 1, impossible: false });
  });

  it('decideCompareStop: sem dados / um só competidor / último bloco → continue', () => {
    const state = { plan: { stops: [] }, blocks: [[0, 1], [2, 3]], stageCount: 4 } as never;
    const vazio = buildBlockEvidence({ blockIndex: 0, blocksTotal: 2, blockStages: [0, 1], stages: [], contestantIds: [] });
    expect(decideCompareStop(vazio, state, 4)).toEqual({ action: 'continue' });
    const um = buildBlockEvidence({
      blockIndex: 0,
      blocksTotal: 2,
      blockStages: [0, 1],
      stages: stagesOf(4, 2, () => ({ a: 'resolve' })),
      contestantIds: ['a'],
    });
    expect(decideCompareStop(um, state, 4)).toEqual({ action: 'continue' });
    const ultimo = buildBlockEvidence({
      blockIndex: 1,
      blocksTotal: 2,
      blockStages: [2, 3],
      stages: stagesOf(4, 4, () => ({ a: 'resolve', b: 'nao' })),
      contestantIds: ['a', 'b'],
    });
    expect(decideCompareStop(ultimo, state, 4)).toEqual({ action: 'continue' });
  });
});

// ---------------------------------------------------------------------------
// 4. Integração com o orquestrador (compare real, fakeOpenRouter)
// ---------------------------------------------------------------------------

function tiedTopFake(cenarios: StageSpec[]) {
  const models = ['fake/gen', 'fake/ref', 'fake/judge', 'fake/opt', 'fake/a', 'fake/b', 'fake/c', 'fake/d'];
  return fakeOpenRouter({
    catalog: models.map((id) => catalogItem(id, 1e-6, 1e-6)),
    chat: (req: FakeRequest) => {
      const usage = { prompt_tokens: 100, completion_tokens: 20, cost: 0.0001 };
      if (req.model === 'fake/gen') return { text: JSON.stringify({ stages: cenarios }), usage };
      if (req.model === 'fake/ref') return { text: `Gabarito: ${req.user.slice(0, 40)}`, usage };
      if (req.model === 'fake/opt') return { text: 'Voce e um atendente cordial e preciso.', usage };
      if (req.stream) return { text: `Resposta de ${req.model}: ${req.user.slice(0, 24)}`, usage };
      if (req.system.includes('DUELO')) return { text: duelReply(req, 'tie', 'empate'), usage };
      const cand = candidateOf(req) ?? '';
      // A e B idênticos no topo; C e D abaixo.
      const verdict = cand.includes('fake/a') || cand.includes('fake/b') ? 'resolve' : 'nao';
      return { text: pointwiseReply(req, verdict, 'confere'), usage };
    },
  });
}

describe('E6 — integração com o orquestrador (compare com rigor)', () => {
  let rootTmp = '';
  let dirAnterior = '';
  let silencio: Array<{ mockRestore(): void }> = [];

  beforeAll(() => {
    rootTmp = mkdtempSync(path.join(tmpdir(), 'pb-e6-'));
    dirAnterior = getDataDir();
    silencio = [
      vi.spyOn(console, 'log').mockImplementation(() => undefined),
      vi.spyOn(console, 'warn').mockImplementation(() => undefined),
      vi.spyOn(console, 'error').mockImplementation(() => undefined),
    ];
  });
  afterAll(() => {
    silencio.forEach((s) => s.mockRestore());
    setDataDir(dirAnterior);
    rmSync(rootTmp, { recursive: true, force: true });
  });

  async function rodarCompare(cfg: RunConfig, fetch: ReturnType<typeof blockFake>['fetch']): Promise<RunRecord> {
    const dir = path.join(rootTmp, `run-${randomUUID()}`);
    mkdirSync(dir, { recursive: true });
    setDataDir(dir);
    return withFakeGateway(fetch, () => runToCompletion(cfg, BLOCK_KEY, { runId: randomUUID() } as never));
  }

  it('para por SEPARAÇÃO antes do teto: etapas restantes early-stop, incerteza só nas completas', async () => {
    const cfg = blocksConfig(50, {
      rigor: 'rigoroso',
      competitorModelIds: ['fake/a', 'fake/b', 'fake/c'],
      finalists: 2,
    } as Record<string, unknown>) as RunConfig;
    const fake = blockFake({ scenarios: cfg.customStages as StageSpec[] });
    const rec = await rodarCompare(cfg, fake.fetch);
    expect(rec.status).toBe('finished');
    expect(rec.stoppedAfterBlock).toBeDefined();
    expect(rec.stoppedAfterBlock!).toBeLessThan(2);
    const completas = rec.stages.filter((s) => !s.skipped && s.judge).length;
    const puladas = rec.stages.filter((s) => s.skipped === 'early-stop').length;
    expect(completas).toBeGreaterThanOrEqual(20);
    expect(completas).toBeLessThan(50);
    expect(puladas).toBe(50 - completas);
    // A incerteza usa só as etapas completas
    const u = runUncertainty(rec as unknown as UncertaintyRecordLike);
    expect(u.scenarios).toBe(completas);
    expect(u.excluded.skipped).toBe(puladas);
    expect(u.separated).toBe(true);
    expect(u.leaderId).toBe('fake/a');
    expect(u.tieGroup).toEqual(['fake/a']);
    // artefato de export leva o mesmo bloco
    const art = buildRunArtifact(rec, '2026-01-01T00:00:00.000Z');
    expect(art.uncertainty.separated).toBe(true);
    expect(art.stoppedAfterBlock).toBe(rec.stoppedAfterBlock);
  });

  it('para por FUTILIDADE no bloco 0 com A e B empatados no topo (4 modelos)', async () => {
    const cfg = blocksConfig(50, {
      rigor: 'rigoroso',
      competitorModelIds: ['fake/a', 'fake/b', 'fake/c', 'fake/d'],
      finalists: 2,
    } as Record<string, unknown>) as RunConfig;
    const fake = tiedTopFake(cfg.customStages as StageSpec[]);
    const rec = await rodarCompare(cfg, fake.fetch);
    expect(rec.status).toBe('finished');
    expect(rec.stoppedAfterBlock).toBe(0);
    const completas = rec.stages.filter((s) => !s.skipped && s.judge).length;
    expect(completas).toBe(20);
    expect(rec.stages.filter((s) => s.skipped === 'early-stop')).toHaveLength(30);
    const u = runUncertainty(rec as unknown as UncertaintyRecordLike);
    expect(u.scenarios).toBe(20);
    expect(u.excluded.skipped).toBe(30);
    expect(u.separated).toBe(false);
    expect(u.tieGroup).toEqual(['fake/a', 'fake/b']);
    const linhas = formatUncertaintyLines(u, (id) => rec.contestants.find((c) => c.id === id)?.label ?? id);
    expect(linhas.join('\n')).toContain('líder fake/a · empate estatístico com fake/b');
  });
});

// ---------------------------------------------------------------------------
// 5. CLI: `runs show`, `runs winner`, `--require-separation`, `--json`, export
// ---------------------------------------------------------------------------

describe('E6 — CLI runs show/winner/require-separation', () => {
  let dir = '';
  let anterior = '';
  let homeAnterior: string | undefined;

  beforeAll(() => {
    anterior = getDataDir();
    homeAnterior = process.env.PROMPT_BUILDER_HOME;
    dir = mkdtempSync(path.join(tmpdir(), 'pb-e6-cli-'));
    process.env.PROMPT_BUILDER_HOME = dir;
    setDataDir(dir);
    mkdirSync(path.join(dir, 'runs'), { recursive: true });
    const idTie = '00000000-0000-4000-8000-00000000e6a1';
    const idSep = '00000000-0000-4000-8000-00000000e6a2';
    writeFileSync(
      path.join(dir, 'runs', `${idTie}.json`),
      JSON.stringify(
        runRecord(
          idTie,
          { a: ['resolve', 'resolve', 'resolve', 'resolve', 'nao'], b: ['resolve', 'resolve', 'resolve', 'nao', 'nao'] },
          {
            standings: [
              { id: 'a', label: 'A', isControl: true, wins: 3, ties: 0, losses: 2, winRate: 0.6 },
              { id: 'b', label: 'B', isControl: false, wins: 2, ties: 0, losses: 3, winRate: 0.4 },
            ],
          },
        ),
      ),
    );
    writeFileSync(
      path.join(dir, 'runs', `${idSep}.json`),
      JSON.stringify(
        runRecord(
          idSep,
          { a: seq(200, 160), b: seq(200, 120) },
          {
            standings: [
              { id: 'a', label: 'A', isControl: true, wins: 3, ties: 0, losses: 2, winRate: 0.6 },
              { id: 'b', label: 'B', isControl: false, wins: 2, ties: 0, losses: 3, winRate: 0.4 },
            ],
          },
        ),
      ),
    );
  });
  afterAll(() => {
    if (homeAnterior === undefined) delete process.env.PROMPT_BUILDER_HOME;
    else process.env.PROMPT_BUILDER_HOME = homeAnterior;
    setDataDir(anterior);
    rmSync(dir, { recursive: true, force: true });
  });

  const ID_TIE = '00000000-0000-4000-8000-00000000e6a1';
  const ID_SEP = '00000000-0000-4000-8000-00000000e6a2';
  const cli = (...args: string[]) =>
    spawnSync(TSX, [ENTRY, 'runs', ...args, '--data-dir', dir], {
      cwd: ROOT,
      encoding: 'utf-8',
      timeout: 60_000,
      env: { ...process.env, OPENROUTER_API_KEY: '', CI: '1' },
    });

  it('runs show (texto): IC95 por competidor, n, P(melhor) e o líder não se separa', () => {
    const r = cli('show', ID_TIE, '--output-format', 'text');
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain('incerteza (IC95 do judge-score por competidor; cenário como unidade; α=0,05):');
    expect(r.stdout).toContain('A · 80.0 · IC95 [24.5; 100.0] · n=5 · P(melhor)=');
    expect(r.stdout).toContain('B · 60.0 · IC95 [0.0; 100.0] · n=5');
    expect(r.stdout).toContain('líder A · empate estatístico com B — não se separa dos rivais; rode mais cenários');
  });

  it('runs show --json (cenário 5): ci95, tieGroup, separated e pBest presentes no payload', () => {
    const r = cli('show', ID_TIE, '--json');
    expect(r.status, r.stderr).toBe(0);
    const data = (JSON.parse(r.stdout) as { data: Record<string, unknown> }).data;
    const u = data.uncertainty as Record<string, unknown>;
    expect(u.schema).toBe(UNCERTAINTY_SCHEMA);
    expect(u.ci95).toMatchObject({
      a: { id: 'a', label: 'A', mean: 80, ci95: [24.5, 100], n: 5, nScenarios: 5, method: 't' },
      b: { id: 'b', label: 'B', mean: 60, ci95: [0, 100], n: 5, nScenarios: 5, method: 't' },
    });
    expect(u.tieGroup).toEqual(['a', 'b']);
    expect(u.separated).toBe(false);
    expect(u.pBest).toMatchObject({ a: expect.any(Number), b: expect.any(Number) });
    expect((u.pBest as Record<string, number>).a! + (u.pBest as Record<string, number>).b!).toBeCloseTo(1, 2);
    // atalhos no topo do payload (os mesmos valores)
    expect(data.tieGroup).toEqual(['a', 'b']);
    expect(data.separated).toBe(false);
    expect(data.ci95).toEqual(u.ci95);
    expect(data.pBest).toEqual(u.pBest);
    // campos existentes preservados (só somam)
    expect(data.completeness).toBeDefined();
    expect(data.repetition).toBeDefined();
    expect(data.judgeDiagnostics).toBeDefined();
    // o record em si não ganhou campo novo
    const rec = data.run as Record<string, unknown>;
    expect(rec.uncertainty).toBeUndefined();
    expect(rec.tieGroup).toBeUndefined();
  });

  it('runs show --json com 200 cenários: A separado, tieGroup {A}', () => {
    const r = cli('show', ID_SEP, '--json');
    expect(r.status, r.stderr).toBe(0);
    const data = (JSON.parse(r.stdout) as { data: Record<string, unknown> }).data;
    const u = data.uncertainty as { separated: boolean; tieGroup: string[]; ci95: Record<string, { ci95: [number, number] }> };
    expect(u.separated).toBe(true);
    expect(u.tieGroup).toEqual(['a']);
    expect(u.ci95.a!.ci95).toEqual([74.4, 85.6]);
    expect(u.ci95.b!.ci95).toEqual([53.2, 66.8]);
  });

  it('runs winner: texto diz quando o líder NÃO se separa; exit default continua 0; JSON ganha tieGroup/separated/pBest/ci95', () => {
    const txt = cli('winner', ID_TIE, '--output-format', 'text');
    expect(txt.status, txt.stderr).toBe(0);
    expect(txt.stdout).toContain('vencedor: A · judge-score 80.0');
    expect(txt.stdout).toContain('incerteza: líder A · empate estatístico com B — não se separa dos rivais; rode mais cenários');
    expect(txt.stdout).toContain('grupo de empate estatístico: A, B');

    const r = cli('winner', ID_TIE, '--json');
    expect(r.status, r.stderr).toBe(0);
    const data = (JSON.parse(r.stdout) as { data: Record<string, unknown> }).data;
    expect(data).toMatchObject({
      contestantId: 'a',
      ruler: 'duels',
      tie: false,
      tieBreak: 'none',
      unresolved: false,
      judgeScore: 80,
      tieGroup: ['a', 'b'],
      separated: false,
    });
    expect(data.pBest).toMatchObject({ a: expect.any(Number), b: expect.any(Number) });
    expect(data.ci95).toMatchObject({ a: { mean: 80, n: 5 }, b: { mean: 60, n: 5 } });
    expect(data.leaderId).toBe('a');
  });

  it('runs winner --require-separation: exit 6 SÓ no empate estatístico (JSON = envelope com details)', () => {
    const r = cli('winner', ID_TIE, '--json', '--require-separation');
    expect(r.status, r.stderr).toBe(6);
    const env = JSON.parse(r.stdout) as { ok: boolean; command: string; error: Record<string, unknown> };
    expect(env.ok).toBe(false);
    expect(env.command).toBe('runs.winner');
    expect(env.error).toMatchObject({
      code: 'runs.winner_not_separated',
      kind: 'inconclusive',
    });
    expect(String(env.error.message)).toContain('empate estatístico');
    expect(String(env.error.message)).toContain('A não se separa de B');
    const det = env.error.details as Record<string, unknown>;
    expect(det).toMatchObject({ contestantId: 'a', tieGroup: ['a', 'b'], separated: false });
    expect(det.pBest).toBeDefined();
    expect(det.ci95).toBeDefined();
  });

  it('runs winner --require-separation (texto): lista o grupo e sai 6; separado sai 0', () => {
    const txt = cli('winner', ID_TIE, '--output-format', 'text', '--require-separation');
    expect(txt.status).toBe(6);
    expect(txt.stdout).toContain('grupo de empate estatístico: A, B');
    expect(txt.stderr).toContain('empate estatístico');
    expect(txt.stderr).toContain('--require-separation');

    const sep = cli('winner', ID_SEP, '--json', '--require-separation');
    expect(sep.status, sep.stderr).toBe(0);
    const data = (JSON.parse(sep.stdout) as { data: Record<string, unknown> }).data;
    expect(data).toMatchObject({ contestantId: 'a', tieGroup: ['a'], separated: true });
    const sepTxt = cli('winner', ID_SEP, '--output-format', 'text');
    expect(sepTxt.status, sepTxt.stderr).toBe(0);
    expect(sepTxt.stdout).toContain('incerteza: líder A · separado dos rivais (max-T bilateral, α=0,05)');
  });

  it('--require-separation fora de `runs winner` é exit 2 (nunca ignorada em silêncio)', () => {
    const r = cli('show', ID_TIE, '--require-separation', '--json');
    expect(r.status).toBe(2);
    const env = JSON.parse(r.stdout) as { error?: { code?: string } };
    expect(env.error?.code).toBe('usage.require_separation_scope');
  });

  it('runs export: artefato leva `uncertainty` (mesmo bloco do show)', () => {
    const r = cli('export', ID_TIE, '--json');
    expect(r.status, r.stderr).toBe(0);
    const data = (JSON.parse(r.stdout) as { data: Record<string, unknown> }).data;
    const art = data.artifact as { uncertainty: { tieGroup: string[]; separated: boolean; pBest: Record<string, number> } };
    expect(art.uncertainty).toMatchObject({ tieGroup: ['a', 'b'], separated: false });
    expect(art.uncertainty.pBest.a).toBeDefined();
  });
});

// ---------------------------------------------------------------------------
// 6. Documentação e paridade (campos documentados; shim; sem rigor = main)
// ---------------------------------------------------------------------------

describe('E6 — docs e paridade', () => {
  it('agent-docs/uncertainty.md documenta ci95, tieGroup, separated, pBest e --require-separation', () => {
    const doc = readFileSync(path.join(ROOT, 'agent-docs', 'uncertainty.md'), 'utf-8');
    for (const campo of ['ci95', 'tieGroup', 'separated', 'pBest', '--require-separation', 'exit 6', 'P(melhor)']) {
      expect(doc, campo).toContain(campo);
    }
    const index = JSON.parse(readFileSync(path.join(ROOT, 'agent-docs', 'index.json'), 'utf-8')) as { topic: string }[];
    expect(index.map((e) => e.topic)).toContain('uncertainty');
    expect(doc.length).toBeLessThanOrEqual(20_480);
  });

  it('shim web re-exporta a fonte única e o engine-sync classifica uncertainty', () => {
    expect(webUncertainty.runUncertainty).toBe(runUncertainty);
    expect(webUncertainty.analyzeLeaderSeparation).toBe(analyzeLeaderSeparation);
    expect(webUncertainty.formatUncertaintyLines).toBe(formatUncertaintyLines);
    const sync = readFileSync(path.join(ROOT, 'test', 'engine-sync.test.ts'), 'utf-8');
    expect(sync).toMatch(/uncertainty: 'shim'/);
  });
});
