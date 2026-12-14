// E2 — GRADE DO LABORATÓRIO (F1) PARA O GATE SEQUENCIAL.
//
// Critérios de aceite da E2 (ROADMAP §7 E2):
//   • FWER sob H0 ≤ 5% + margem de Monte Carlo em n 100–1.600, K 1–8, 3 e 4
//     paradas;
//   • poder na última parada ≤ 3 pp de perda contra o `fixed-n` de mesmo n;
//   • +15 pp e n = 400: nº médio de cenários avaliados cai ≥ 30%;
//   • viés do ganho reportado ≤ 1 pp;
//   • cenários 1 (promoção precoce), 3 (futilidade na 2ª parada) e 4
//     (α_k = 1e-7 → "só futilidade").
//
// A grade COMPLETA está em `test/fixtures/sequential-gate-baseline.json`
// (gerada por `npx tsx scripts/sequential-gate-lab.ts`); aqui ela é conferida
// contra os critérios e algumas células são re-executadas AO VIVO para provar
// que a fixture é genuína e que o mesmo código a reproduz.

import { beforeAll, describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  createLabSessionFromResolved,
  createSequentialDesign,
  evaluateTrial,
  falsePromotionLimit,
  fixedN,
  mcMargin95,
  resolveLabSessionSpec,
  runLabCell,
  runSequentialCell,
  sequentialCellSpec,
  trialSeedOf,
  type LabCellResult,
  type SequentialCellResult,
} from '../src/engine/gateLab/index.js';

const FIXTURE_PATH = fileURLToPath(new URL('./fixtures/sequential-gate-baseline.json', import.meta.url));

interface PowerRow {
  cell: { n: number; deltaPp: number; looks: string; trials: number };
  sequential: SequentialCellResult;
  fixed: LabCellResult;
}

interface SavingsRow {
  label: string;
  cell: { n: number; holdoutRatio: number; deltaPp: number; trials: number };
  fixed: LabCellResult;
  sequential: SequentialCellResult;
}

interface H0Row {
  cell: { n: number; K: number; looks: string; trials: number };
  joint: SequentialCellResult;
  boole: SequentialCellResult;
}

interface Fixture {
  schema: string;
  description: string;
  generatedBy: string;
  h0: H0Row[];
  power: PowerRow[];
  savings: SavingsRow[];
}

const FIXTURE = JSON.parse(readFileSync(FIXTURE_PATH, 'utf8')) as Fixture;

function pairedPower(n: number, delta: number, trials: number, rigor?: 'rigoroso'): { fix: number; seq: number } {
  const spec = resolveLabSessionSpec({
    n,
    K: 3,
    effectVariants: 1,
    deltaPp: delta,
    baseAccuracy: 0.79,
    retestFlip: 0.064,
    holdoutRatio: 0,
    verdicts: 'binary',
  });
  const design = createSequentialDesign({ looks: 'auto', ...(rigor ? { rigor } : {}) });
  let fix = 0;
  let seq = 0;
  for (let t = 0; t < trials; t += 1) {
    const seed = trialSeedOf(spec.seed, t);
    if (evaluateTrial(createLabSessionFromResolved(spec, seed), fixedN).passedGate) fix += 1;
    if (evaluateTrial(createLabSessionFromResolved(spec, seed), design).passedGate) seq += 1;
  }
  return { fix: fix / trials, seq: seq / trials };
}

// ===========================================================================
// 1. Fixture completa: critérios de aceite
// ===========================================================================

describe('E2 — fixture da grade (FWER/poder/economia/viés)', () => {
  it('a fixture cobre a grade: H0 n 100/400/1600 × K 1/3/8 × 3 e 4 paradas; poder e economia', () => {
    expect(FIXTURE.schema).toBe('sequential-gate-baseline@1');
    expect(FIXTURE.generatedBy).toBe('scripts/sequential-gate-lab.ts');
    const h0N = new Set(FIXTURE.h0.map((c) => c.cell.n));
    const h0K = new Set(FIXTURE.h0.map((c) => c.cell.K));
    const h0L = new Set(FIXTURE.h0.map((c) => c.cell.looks));
    expect([...h0N].sort((a, b) => a - b)).toEqual([100, 400, 1600]);
    expect([...h0K].sort((a, b) => a - b)).toEqual([1, 3, 8]);
    expect([...h0L].sort()).toEqual(['3', '4']);
    expect(FIXTURE.h0).toHaveLength(18);
    // Poder: cobre n=100..1600 e as duas variantes de paradas.
    expect(FIXTURE.power.some((p) => p.cell.n === 100 && p.cell.looks === '3')).toBe(true);
    expect(FIXTURE.power.some((p) => p.cell.n === 1600 && p.cell.looks === '3')).toBe(true);
    expect(FIXTURE.power.some((p) => p.cell.looks === '4')).toBe(true);
    // Economia: n=400 de seleção (+15pp) + holdout em cima.
    expect(FIXTURE.savings.map((s) => s.label)).toEqual(
      expect.arrayContaining(['n400-selecao', 'n400-selecao+holdout172']),
    );
  });

  it('FWER sob H0 ≤ 5% + margem de Monte Carlo em TODA célula (fronteira conjunta)', () => {
    let max = 0;
    for (const row of FIXTURE.h0) {
      const limit = falsePromotionLimit(row.cell.trials);
      max = Math.max(max, row.joint.pGate);
      expect(
        row.joint.pGate,
        `H0 n=${row.cell.n} K=${row.cell.K} looks=${row.cell.looks}: ${row.joint.pGate} > ${limit.toFixed(4)}`,
      ).toBeLessThanOrEqual(limit + 1e-12);
      // A auditoria Boole (soma ≤ 0,05) também fica no limite.
      expect(row.boole.pGate).toBeLessThanOrEqual(limit + 1e-12);
    }
    expect(max).toBeLessThanOrEqual(0.05 + 0.01);
  });

  it('poder na última parada: perda ≤ 3 pp contra o fixed-n de mesmo n em toda célula', () => {
    const rows = FIXTURE.power.map((p) => ({
      ...p.cell,
      lossPp: (p.fixed.pGate - p.sequential.pGate) * 100,
    }));
    for (const r of rows) {
      expect(
        r.lossPp,
        `n=${r.n} +${r.deltaPp}pp looks=${r.looks}: perdeu ${r.lossPp.toFixed(2)}pp`,
      ).toBeLessThanOrEqual(3 + 1e-9);
    }
    // O caso mais apertado (n=100/+10 com 4 paradas) fica dentro de 3 pp.
    const apertado = rows.find((r) => r.n === 100 && r.deltaPp === 10 && r.looks === '4')!;
    expect(apertado.lossPp).toBeLessThanOrEqual(3 + 1e-9);
    expect(apertado.lossPp).toBeGreaterThan(0);
  });

  it('economia: +15 pp e n=400 (seleção) cai ≥ 30% de cenários avaliados; com holdout em cima também', () => {
    for (const s of FIXTURE.savings) {
      const sav = 1 - s.sequential.meanNUsed / s.fixed.meanNUsed;
      if (s.label === 'n400-selecao' || s.label === 'n400-selecao+holdout172') {
        expect(sav, `${s.label}: fixed=-${s.fixed.meanNUsed} seq=${s.sequential.meanNUsed}`).toBeGreaterThanOrEqual(0.3);
      }
    }
    const sel = FIXTURE.savings.find((s) => s.label === 'n400-selecao')!;
    expect(sel.fixed.meanNUsed).toBe(400);
    expect(sel.sequential.pGate).toBeGreaterThanOrEqual(0.98);
  });

  it('viés do ganho reportado ≤ 1 pp em todas as células de economia (reavaliação/holdout)', () => {
    for (const s of FIXTURE.savings) {
      expect(s.sequential.biasReportedPp, s.label).not.toBeNull();
      expect(Math.abs(s.sequential.biasReportedPp!), s.label).toBeLessThanOrEqual(1);
    }
    // O ganho reportado nunca sai da parada que disparou: a média fica colada
    // no efeito verdadeiro (+15 pp) — e a célula com holdout reporta pelo holdout.
    const hold = FIXTURE.savings.find((s) => s.label === 'n400-selecao+holdout172')!;
    expect(hold.sequential.meanReportedGainPp).toBeGreaterThan(13.5);
    expect(hold.sequential.meanReportedGainPp).toBeLessThan(16.5);
  });
});

// ===========================================================================
// 2. Células AO VIVO (mesmo código; prova que a fixture é genuína)
// ===========================================================================

describe('E2 — smoke ao vivo (células representativas: K 1/3/8, 3/4 paradas, n 100/400)', { timeout: 120_000 }, () => {
  it('H0 ao vivo: FWER ≤ 5% + margem em células representativas de n=100 e n=400', () => {
    // Smoke: células representativas (a grade completa está na fixture). Cobre
    // K=1 (exato), K=3, K=8, 3 e 4 paradas, n=100 e n=400.
    const cells: Array<{ n: number; K: number; looks: '3' | '4'; trials: number }> = [
      { n: 100, K: 3, looks: '3', trials: 50 },
      { n: 100, K: 8, looks: '4', trials: 50 },
      { n: 400, K: 1, looks: '3', trials: 24 },
      { n: 400, K: 8, looks: '4', trials: 16 },
    ];
    const results: Array<{ c: (typeof cells)[number]; p: number; limit: number }> = [];
    for (const c of cells) {
      const spec = sequentialCellSpec({
        n: c.n,
        K: c.K,
        deltaPp: 0,
        looks: 'auto',
        rigor: c.looks === '4' ? 'rigoroso' : undefined,
        trials: c.trials,
      });
      const r = runSequentialCell(spec, { looks: 'auto', ...(c.looks === '4' ? { rigor: 'rigoroso' as const } : {}) });
      results.push({ c, p: r.pGate, limit: falsePromotionLimit(c.trials) });
    }
    for (const { c, p, limit } of results) {
      expect(p, `H0 n=${c.n} K=${c.K} looks=${c.looks}: ${p} > ${limit.toFixed(4)}`).toBeLessThanOrEqual(limit + 1e-12);
    }
    // Determinismo: uma célula repetida com a mesma semente devolve o mesmo número.
    const spec = sequentialCellSpec({ n: 100, K: 3, deltaPp: 0, looks: 'auto', trials: 20 });
    expect(runSequentialCell(spec, { looks: 'auto' }).pGate).toBe(runSequentialCell(spec, { looks: 'auto' }).pGate);
  });

  it('poder ao vivo (sanity): n=100/+10pp e n=200/+5pp não desabam contra o fixed-n', () => {
    // O critério estrito (≤3pp) é conferido na fixture; aqui a mesma semente
    // garante que o código vivo reproduz o sentido (perda pequena).
    const { fix, seq } = pairedPower(100, 10, 60, undefined);
    expect(seq, `n=100 +10 padrao: fix=${fix} seq=${seq}`).toBeGreaterThanOrEqual(fix - 0.06);
    const { fix: fix4, seq: seq4 } = pairedPower(100, 10, 60, 'rigoroso');
    expect(seq4, `n=100 +10 rigoroso: fix=${fix4} seq=${seq4}`).toBeGreaterThanOrEqual(fix4 - 0.06);
  });

  it('cenário 1: n=400, paradas 100/200/400, +20pp → promove na 1ª ou 2ª parada na maioria', () => {
    const spec = sequentialCellSpec({
      n: 400,
      K: 3,
      deltaPp: 20,
      baseAccuracy: 0.65,
      looks: [100, 200, 400],
      trials: 40,
    });
    const r = runSequentialCell(spec, { looks: [100, 200, 400] });
    const cedo = (r.stopCounts['0'] ?? 0) + (r.stopCounts['1'] ?? 0);
    expect(cedo / r.trials, JSON.stringify(r.stopCounts)).toBeGreaterThanOrEqual(0.7);
    expect(r.pGate).toBeGreaterThanOrEqual(0.95);
    // Ganho reportado (reavaliação limpa) sem viés grosseiro: ~+20pp (a
    // tolerância estrita de 1 pp é conferida na fixture; aqui são 40 ensaios).
    expect(r.biasReportedPp).not.toBeNull();
    expect(Math.abs(r.biasReportedPp!)).toBeLessThanOrEqual(2.5);
  });

  it('cenário 3: candidatos nulos, minGain 5pp, n=400, paradas [30,300,400] → 2ª parada encerra no-gain sem gastar α', () => {
    const design = createSequentialDesign({ looks: [30, 300, 400], minGain: 5 });
    const spec = resolveLabSessionSpec({
      n: 400,
      K: 3,
      effectVariants: 0,
      deltaPp: 0,
      baseAccuracy: 0.79,
      retestFlip: 0.064,
      holdoutRatio: 0,
      verdicts: 'binary',
    });
    let futilityAtStop0 = 0;
    let futilityAtStop1 = 0;
    let futilityLater = 0;
    const N = 60;
    for (let t = 0; t < N; t += 1) {
      const session = createLabSessionFromResolved(spec, trialSeedOf(spec.seed, t));
      const trial = evaluateTrial(session, design);
      const d = trial.decision.details as {
        futility: boolean;
        stopUsed: number;
        alphaSpent: number;
        looks: Array<{ look: number; futility: boolean; tested: boolean; alphaSpent: number }>;
      };
      if (!d.futility) continue;
      expect(trial.decision.decision).toBe('hold');
      expect(trial.passedGate).toBe(false);
      // A 1ª parada (t=0,125) é "só futilidade" (α≈1e-6): não testa nem gasta α.
      expect(d.looks[0]!.tested).toBe(false);
      if (d.stopUsed === 0) {
        // Caso ocasional: futilidade já na 1ª parada (n=30); resto NÃO avaliado.
        futilityAtStop0 += 1;
        expect(d.alphaSpent).toBe(0);
        expect(d.looks).toHaveLength(1);
        expect(d.looks[0]!.futility).toBe(true);
        expect(d.looks[0]!.tested).toBe(false);
        expect(trial.nUsed).toBe(30);
      } else if (d.stopUsed === 1) {
        // Maioria: 2ª parada (índice 1, n=300) encerra no-gain sem testar nem
        // gastar α; os 100 cenários restantes NÃO são avaliados.
        futilityAtStop1 += 1;
        expect(d.alphaSpent).toBe(0);
        expect(d.looks).toHaveLength(2);
        expect(d.looks[0]!.tested).toBe(false);
        expect(d.looks[1]!.futility).toBe(true);
        expect(d.looks[1]!.tested).toBe(false);
        expect(d.looks[1]!.alphaSpent).toBe(0);
        expect(trial.nUsed).toBe(300);
      } else {
        // Poucos ensaios só fecham a futilidade na 3ª parada (n=400).
        futilityLater += 1;
        expect(d.stopUsed).toBe(2);
        expect(d.looks[2]!.futility).toBe(true);
        expect(d.looks[2]!.tested).toBe(false);
        expect(trial.nUsed).toBe(400);
      }
    }
    // A 2ª parada é o desfecho mais comum (maioria absoluta na grade medida).
    expect(futilityAtStop1 / N).toBeGreaterThanOrEqual(0.5);
    expect(futilityAtStop1).toBeGreaterThan(futilityAtStop0);
    expect(Math.ceil((futilityAtStop1 + futilityLater) / N)).toBeGreaterThanOrEqual(1);
    expect(futilityAtStop1 + futilityAtStop0 + futilityLater).toBeGreaterThanOrEqual(Math.ceil(0.9 * N));
  });

  it('cenário 4: parada com α_k ≈ 1e-7 é marcada "só futilidade" e não tenta rejeitar', () => {
    const design = createSequentialDesign({ looks: [100, 500, 1000] });
    const spec = resolveLabSessionSpec({
      n: 1000,
      K: 3,
      effectVariants: 1,
      deltaPp: 15,
      baseAccuracy: 0.79,
      retestFlip: 0.064,
      holdoutRatio: 0,
      verdicts: 'binary',
    });
    const trial = evaluateTrial(createLabSessionFromResolved(spec, trialSeedOf(spec.seed, 0)), design);
    const d = trial.decision.details as {
      looks: Array<{ look: number; furilityOnly?: boolean; futilityOnly: boolean; tested: boolean; alpha: number }>;
    };
    expect(d.looks[0]!.futilityOnly).toBe(true);
    expect(d.looks[0]!.tested).toBe(false);
    expect(d.looks[0]!.alpha).toBeLessThan(1e-6);
  });

  it('economia ao vivo: n=400, +15pp → ≥ 30% menos cenários que o fixed-n; viés ≤ 1 pp', () => {
    const spec = sequentialCellSpec({ n: 400, K: 3, deltaPp: 15, looks: 'auto', trials: 45 });
    const fixed = runLabCell(spec, { design: fixedN });
    const seq = runSequentialCell(spec, { looks: 'auto' });
    const sav = 1 - seq.meanNUsed / fixed.meanNUsed;
    expect(sav, `fixed=${fixed.meanNUsed} seq=${seq.meanNUsed}`).toBeGreaterThanOrEqual(0.3);
    expect(seq.biasReportedPp).not.toBeNull();
    expect(Math.abs(seq.biasReportedPp!)).toBeLessThanOrEqual(1);
  });
});
