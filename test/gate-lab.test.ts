// F1 do ROADMAP — teste REDUZIDO, determinístico e abaixo de 20 s do
// laboratório do gate em escala (`src/engine/gateLab/`).
//
// A grade COMPLETA (2.000 ensaios/célula, tabela §1 do ROADMAP) é gerada por
// `npm run gate:lab` para `test/fixtures/gate-lab-baseline.json`. Aqui:
// - o fixture versionado é conferido contra os critérios de aceite (reprodução
//   da tabela §1 em ±3 p.p., H0 ≤ 5% + margem de MC, cenários 1–3 da F1);
// - duas células baratas (n=50, 2.000 ensaios) são re-executadas AO VIVO e têm
//   de bater byte a byte com o fixture (prova que o fixture é genuíno, que a
//   implementação é determinística e que a mesma seed gera o mesmo JSON);
// - os cenários pesados (n=400 +10 pp e H0 n=800) têm uma checagem ao vivo
//   reduzida que exercita o caminho Monte Carlo (B = 10.000) do gate real;
// - o gerador e a interface `GateDesign` são provados em separado — inclusive
//   com desenhos de brinquedo, um que sempre promove (reprovado no H0) e outro
//   que só promove pelo primeiro cenário revelado (aprovado no H0).
//
// Os cenários 4 (mesma seed → saídas idênticas) e 5 (desenho que sempre promove
// reprovado no H0) também vivem aqui.

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  BASELINE_CELL_OVERRIDES,
  BASELINE_MODEL,
  BASELINE_TRIALS,
  baselineGrid,
  baselineSeedFor,
  baselineTrialsFor,
  buildBaselineFixture,
  checkH0FalsePromotion,
  checkTableReproduction,
  checkTaskScenarios,
  compareLabCells,
  createFixedNDesign,
  createLabSession,
  evaluateTrial,
  falsePromotionLimit,
  falseValidatedLimit,
  fixedN,
  GATE_LAB_BASELINE_SCHEMA,
  labSessionSeed,
  mcMargin95,
  resolveLabSessionSpec,
  ROADMAP_S1_TABLE,
  runLabCell,
  runLabSessionTrial,
  serializeBaseline,
  trialSeedOf,
  type GateDesign,
  type GateLabBaseline,
  type LabCellResult,
  type RevealSource,
  type ScenarioReveal,
} from '../src/engine/gateLab/index.js';

const FIXTURE_URL = new URL('./fixtures/gate-lab-baseline.json', import.meta.url);
const FIXTURE_RAW = readFileSync(fileURLToPath(FIXTURE_URL), 'utf8');
const FIXTURE = JSON.parse(FIXTURE_RAW) as GateLabBaseline;

const BASE_MODEL = {
  K: 3,
  baseAccuracy: 0.79,
  retestFlip: 0.064,
  holdoutRatio: 0.3,
  verdicts: 'binary' as const,
};

function fixtureCell(n: number, deltaPp: number): LabCellResult {
  const cell = FIXTURE.cells.find((c) => c.n === n && c.deltaPp === deltaPp);
  if (!cell) throw new Error(`célula ausente na fixture: n=${n} deltaPp=${deltaPp}`);
  return cell;
}

// ---------------------------------------------------------------------------
// Gerador de sessão
// ---------------------------------------------------------------------------

describe('F1 · gerador de sessão (parâmetros explícitos)', () => {
  it('defaults da §1 e validação de parâmetros', () => {
    const resolved = resolveLabSessionSpec({ n: 50, K: 3 });
    expect(resolved).toMatchObject({
      n: 50,
      K: 3,
      effectVariants: 1,
      deltaPp: 10,
      baseAccuracy: 0.79,
      retestFlip: 0.064,
      holdoutRatio: 0.3,
      verdicts: 'binary',
    });
    // A semente padrão é derivada dos parâmetros (independe de ordem/paralelismo).
    expect(resolved.seed).toBe(labSessionSeed({ ...resolved }));

    expect(() => resolveLabSessionSpec({ n: 50, K: 3, effectVariants: 4 })).toThrow(/effectVariants/);
    expect(() => resolveLabSessionSpec({ n: 50, K: 3, retestFlip: 0.6 })).toThrow(/retestFlip/);
    // Base 90% + ruído de 6,4% não comporta +10 p.p.: o máximo atingível é ~6,7 p.p.
    expect(() => resolveLabSessionSpec({ n: 50, K: 3, baseAccuracy: 0.9, deltaPp: 10 })).toThrow(/máximo atingível/);
    expect(() => resolveLabSessionSpec({ n: 0, K: 3 })).toThrow(/n inválido/);
  });

  it('binário: acerto médio da base 79%, troca teste-reteste 6,4% e efeito +10 p.p.', () => {
    const N = 12_000;
    const session = createLabSession({
      n: N,
      K: 3,
      effectVariants: 1,
      deltaPp: 10,
      baseAccuracy: 0.79,
      retestFlip: 0.064,
      holdoutRatio: 0,
      verdicts: 'binary',
      seed: 7,
    });
    const all = Array.from({ length: N }, (_, i) => i);
    const r1 = session.reveal(all);
    const r2 = session.reveal(all);
    let acc = 0;
    let flips = 0;
    let effect = 0;
    let nullEffect = 0;
    for (let i = 0; i < N; i += 1) {
      const c = r1[i].control as number;
      const v0 = r1[i].candidates[0] as number;
      const v1 = r1[i].candidates[1] as number;
      acc += c;
      if (r1[i].control !== r2[i].control) flips += 1;
      effect += v0 - c;
      nullEffect += v1 - c;
    }
    expect(Math.abs(acc / N - 0.79)).toBeLessThan(0.015);
    expect(Math.abs(flips / N - 0.064)).toBeLessThan(0.01);
    expect(Math.abs((effect / N) * 100 - 10)).toBeLessThan(1.5);
    expect(Math.abs((nullEffect / N) * 100)).toBeLessThan(1.2);
    // Vereditos binários: só 0 e 1.
    for (const r of r1.slice(0, 200)) {
      expect([0, 1]).toContain(r.control);
      for (const v of r.candidates) expect([0, 1]).toContain(v);
    }
  });

  it('ternário: mesma calibração com resolve/parcial/nao (escala 0; 0,5; 1)', () => {
    const N = 12_000;
    const session = createLabSession({
      n: N,
      K: 3,
      effectVariants: 1,
      deltaPp: 10,
      baseAccuracy: 0.79,
      retestFlip: 0.064,
      holdoutRatio: 0,
      verdicts: 'ternary',
      seed: 13,
    });
    const all = Array.from({ length: N }, (_, i) => i);
    const r1 = session.reveal(all);
    const r2 = session.reveal(all);
    let acc = 0;
    let flips = 0;
    let effect = 0;
    let nullEffect = 0;
    for (let i = 0; i < N; i += 1) {
      const c = r1[i].control as number;
      acc += c;
      if (r1[i].control !== r2[i].control) flips += 1;
      effect += (r1[i].candidates[0] as number) - c;
      nullEffect += (r1[i].candidates[1] as number) - c;
    }
    expect(Math.abs(acc / N - 0.79)).toBeLessThan(0.015);
    expect(Math.abs(flips / N - 0.064)).toBeLessThan(0.01);
    expect(Math.abs((effect / N) * 100 - 10)).toBeLessThan(1.5);
    expect(Math.abs((nullEffect / N) * 100)).toBeLessThan(1.2);
    for (const r of r1.slice(0, 200)) {
      expect([0, 0.5, 1]).toContain(r.control);
      for (const v of r.candidates) expect([0, 0.5, 1]).toContain(v);
    }
  });

  it('holdout é o splitHoldout real (piso de 10) e effectVariants=0 é H0', () => {
    const s50 = createLabSession({ n: 50, K: 3, effectVariants: 1, deltaPp: 10, seed: 1 });
    expect(s50.selectionScenarios).toHaveLength(35);
    expect(s50.holdoutScenarios).toHaveLength(15);
    expect(s50.split.strength).toBe('holdout');
    expect(s50.trueEffectPp).toEqual({ ctl: 0, v0: 10, v1: 0, v2: 0 });

    const s12 = createLabSession({ n: 12, K: 3, seed: 1 });
    expect(s12.holdoutScenarios).toEqual([]);
    expect(s12.split.strength).toBe('confirmacao-fraca');

    const h0 = createLabSession({ n: 50, K: 3, effectVariants: 0, deltaPp: 10, seed: 1 });
    expect(Object.values(h0.trueEffectPp).every((v) => v === 0)).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// GateDesign e fixed-n
// ---------------------------------------------------------------------------

describe('F1 · GateDesign e fixed-n sobre o código real', () => {
  it('fixed-n recebe as notas cenário a cenário e devolve decisão, n usado e p reportado', () => {
    const spec = { n: 50, K: 3, effectVariants: 1, deltaPp: 10, ...BASE_MODEL, seed: 1051 };
    const session = createLabSession(spec);
    const calls: number[][] = [];
    const revealed: ScenarioReveal[] = [];
    const spy: RevealSource = {
      n: session.n,
      controlId: session.controlId,
      candidateIds: session.candidateIds,
      selectionScenarios: session.selectionScenarios,
      holdoutScenarios: session.holdoutScenarios,
      seed: session.seed,
      reveal(indices, onReveal) {
        calls.push([...indices]);
        return session.reveal(indices, (r) => {
          revealed.push(r);
          onReveal?.(r);
        });
      },
    };
    const decision = fixedN.run(spy);
    // Seed 1051: passa no gate, confirma na re-avaliação e valida no holdout.
    expect(decision.decision).toBe('promote');
    expect(decision.passedGate).toBe(true);
    expect(decision.passedReeval).toBe(true);
    expect(decision.validated).toBe(true);
    expect(decision.selectedId).toBe('v0');
    expect(decision.nUsed).toBe(50);
    expect(decision.pReported).not.toBeNull();
    expect(decision.pReported!).toBeLessThanOrEqual(0.05);
    expect(decision.reportedGainPp).toBeGreaterThan(0);
    // 35 cenários de seleção + 11 de re-avaliação (ceil(0,3·35)) + 15 de holdout.
    expect(calls).toHaveLength(35 + 11 + 15);
    expect(calls.every((c) => c.length === 1)).toBe(true);
    expect(calls.slice(0, 35).flat()).toEqual(session.selectionScenarios);
    expect(calls.slice(35, 46).flat().every((i) => session.selectionScenarios.includes(i))).toBe(true);
    expect(calls.slice(46).flat()).toEqual(session.holdoutScenarios);
    expect(revealed).toHaveLength(61);
    expect(decision.details?.holdoutValidated).toBe(true);
    expect(decision.details?.reevalSize).toBe(11);
  });

  it('sem holdout (n < 20) promove pelo gate+reavaliação, mas nunca valida', () => {
    const r = runLabCell({ n: 12, K: 3, effectVariants: 1, deltaPp: 10, ...BASE_MODEL, trials: 40 });
    expect(r.pValidated).toBe(0);
    expect(r.validatedCount).toBe(0);
    // n < 20: splitHoldout não forma holdout; 12 cenários distintos em todo ensaio.
    expect(r.meanNUsed).toBe(12);
  });

  it('n usado = seleção + holdout quando a promoção é confirmada', () => {
    const cell = fixtureCell(50, 10);
    // 35 de seleção + 15 de holdout nos ensaios que passaram na re-avaliação.
    expect(Math.abs(cell.meanNUsed - (35 + cell.pReeval * 15))).toBeLessThan(0.02);
  });

  it('evaluateTrial normaliza a decisão e calcula a verdade da selecionada', () => {
    const session = createLabSession({ n: 50, K: 3, effectVariants: 1, deltaPp: 10, ...BASE_MODEL, seed: 3 });
    const toy: GateDesign = {
      id: 'toy-seleciona-v0',
      run(source) {
        source.reveal([source.selectionScenarios[0]]);
        return {
          decision: 'promote',
          nUsed: 1,
          pReported: 0.01,
          selectedId: source.candidateIds[0],
          reportedGainPp: 7,
        };
      },
    };
    const trial = evaluateTrial(session, toy);
    expect(trial.passedGate).toBe(true);
    expect(trial.passedReeval).toBe(true);
    expect(trial.validated).toBe(false);
    expect(trial.nUsed).toBe(1);
    expect(trial.pReported).toBe(0.01);
    expect(trial.trueGainPp).toBe(10);
    expect(trial.reportedGainPp).toBe(7);
  });
});

// ---------------------------------------------------------------------------
// Fixture de referência §1 (2.000 ensaios/célula)
// ---------------------------------------------------------------------------

describe('F1 · fixture de referência (grade §1, mín. 2.000 ensaios/célula)', () => {
  it('estrutura, grade e modelo da §1', () => {
    expect(FIXTURE.schema).toBe(GATE_LAB_BASELINE_SCHEMA);
    expect(FIXTURE.model).toMatchObject({ ...BASELINE_MODEL, trials: BASELINE_TRIALS });
    expect(FIXTURE.cells).toHaveLength(22);
    // Mínimo de 2.000 ensaios/célula; overrides documentados podem dar mais.
    expect(FIXTURE.cells.every((c) => c.trials >= BASELINE_TRIALS)).toBe(true);
    expect(FIXTURE.cells.every((c) => c.trials === baselineTrialsFor(c.n, c.deltaPp))).toBe(true);
    expect(FIXTURE.model.cellOverrides).toEqual(
      Object.entries(BASELINE_CELL_OVERRIDES).map(([key, o]) => ({
        key,
        trials: o.trials ?? BASELINE_TRIALS,
        ...(o.seed !== undefined ? { seed: o.seed } : {}),
      })),
    );
    expect(fixtureCell(400, 10).trials).toBe(BASELINE_CELL_OVERRIDES['400|10']?.trials);
    expect(fixtureCell(400, 10).seed).toBe(BASELINE_CELL_OVERRIDES['400|10']?.seed);
    expect(FIXTURE.cells.every((c) => c.design === 'fixed-n')).toBe(true);
    expect([...FIXTURE.cells].sort(compareLabCells)).toEqual(FIXTURE.cells);
    // Cobertura: n 50..800 × {H0, +5, +10, +15} + n 1.600 × {H0, +5}.
    const keys = new Set(FIXTURE.cells.map((c) => `${c.n}/${c.deltaPp}`));
    for (const n of [50, 100, 200, 400, 800]) {
      for (const d of [0, 5, 10, 15]) expect(keys.has(`${n}/${d}`), `célula ${n}/${d}`).toBe(true);
    }
    expect(keys.has('1600/0')).toBe(true);
    expect(keys.has('1600/5')).toBe(true);
    expect(keys.size).toBe(22);
    // Semente derivada dos parâmetros (ou a semente fixa do override da célula).
    for (const c of FIXTURE.cells) {
      expect(c.seed).toBe(baselineSeedFor(c.n, c.deltaPp) ?? labSessionSeed({ ...c }));
    }
    // H0 = effectVariants 0 e deltaPp 0; H1 = 1 variante com efeito + 2 nulas.
    for (const c of FIXTURE.cells) {
      if (c.deltaPp === 0) {
        expect(c.h0).toBe(true);
        expect(c.effectVariants).toBe(0);
      } else {
        expect(c.h0).toBe(false);
        expect(c.effectVariants).toBe(1);
      }
    }
    // Serialização canônica: o arquivo é exatamente o que o script grava.
    expect(serializeBaseline(FIXTURE)).toBe(FIXTURE_RAW);
  });

  it('fixed-n reproduz a tabela §1 dentro de ±3 p.p. por célula (mín. 2.000 ensaios)', () => {
    const table = checkTableReproduction(FIXTURE.cells);
    expect(table.missing).toEqual([]);
    expect(table.deviations).toEqual([]);
    expect(table.ok).toBe(true);
    expect(table.checked).toBe(ROADMAP_S1_TABLE.length);
    expect(table.tolerancePp).toBe(3);
  });

  it('sob H0 a promoção falsa no gate fica em 5% + margem de MC em toda célula', () => {
    const h0 = checkH0FalsePromotion(FIXTURE.cells);
    expect(h0.checked).toBe(6);
    expect(h0.failures).toEqual([]);
    expect(h0.ok).toBe(true);
    for (const cell of FIXTURE.cells.filter((c) => c.h0)) {
      expect(cell.pGate, `n=${cell.n} H0`).toBeLessThanOrEqual(falsePromotionLimit(cell.trials));
      expect(cell.pValidated, `n=${cell.n} H0 validado`).toBeLessThanOrEqual(falseValidatedLimit(cell.trials));
    }
    // A margem documentada em 2.000 ensaios é ~0,96 p.p. (limite ~5,96% < 6%).
    expect(mcMargin95(0.05, 2000)).toBeCloseTo(1.96 * Math.sqrt((0.05 * 0.95) / 2000), 12);
    expect(falsePromotionLimit(2000)).toBeGreaterThan(0.05);
    expect(falsePromotionLimit(2000)).toBeLessThanOrEqual(0.06);
  });

  it('cenários 1–3 da F1 (2.000 ensaios) e checagem consolidada', () => {
    const s1 = fixtureCell(50, 10);
    expect(s1.pGate).toBeGreaterThanOrEqual(0.2);
    expect(s1.pGate).toBeLessThanOrEqual(0.26);
    expect(s1.pValidated).toBeLessThan(0.02);

    const s2 = fixtureCell(400, 10);
    expect(s2.pGate).toBeGreaterThan(0.97);
    expect(s2.pValidated).toBeGreaterThanOrEqual(0.78);
    expect(s2.pValidated).toBeLessThanOrEqual(0.88);

    const s3 = fixtureCell(800, 0);
    expect(s3.h0).toBe(true);
    expect(s3.pGate).toBeLessThanOrEqual(0.06);
    expect(s3.pValidated).toBeLessThanOrEqual(0.01);

    const checks = checkTaskScenarios(FIXTURE.cells);
    expect(checks.checks.map((c) => c.id)).toEqual([1, 2, 3]);
    expect(checks.checks.flatMap((c) => c.reasons)).toEqual([]);
    expect(checks.ok).toBe(true);
  });

  it('duas células baratas de 2.000 ensaios batem byte a byte com o fixture (ao vivo)', () => {
    for (const [n, deltaPp] of [
      [50, 10],
      [50, 0],
    ] as const) {
      const cell = fixtureCell(n, deltaPp);
      const live = runLabCell({
        n: cell.n,
        K: cell.K,
        effectVariants: cell.effectVariants,
        deltaPp: cell.deltaPp,
        baseAccuracy: cell.baseAccuracy,
        retestFlip: cell.retestFlip,
        holdoutRatio: cell.holdoutRatio,
        verdicts: cell.verdicts,
        trials: cell.trials,
      });
      expect(JSON.stringify(live)).toBe(JSON.stringify(cell));
    }
  });
});

// ---------------------------------------------------------------------------
// Cenários 2 e 3 ao vivo (reduzidos): exercitam o caminho Monte Carlo real
// ---------------------------------------------------------------------------

describe('F1 · cenários pesados ao vivo (reduzidos, caminho Monte Carlo)', () => {
  it('cenário 2: n=400, +10 pp — gate > 97% e validado em [78%; 88%] no fixture; ao vivo confirma o sentido', () => {
    // No fixture (referência: 8.000 ensaios nesta célula) os limites são exatos;
    // aqui 30 ensaios só exercitam o caminho MC B=10.000 do pickWinner real em
    // n=280 de seleção.
    const live = runLabCell({ n: 400, K: 3, effectVariants: 1, deltaPp: 10, ...BASE_MODEL, trials: 30 });
    expect(live.pGate).toBeGreaterThanOrEqual(0.87);
    expect(live.pValidated).toBeGreaterThanOrEqual(0.55);
    expect(live.h0).toBe(false);
  });

  it('cenário 3: H0 n=800 — gate ≤ 6% e validado ≤ 1% no fixture; ao vivo confirma H0 controlado', () => {
    const live = runLabCell({ n: 800, K: 3, effectVariants: 0, deltaPp: 0, ...BASE_MODEL, trials: 15 });
    expect(live.h0).toBe(true);
    expect(live.pGate).toBeLessThanOrEqual(0.27);
    expect(live.pValidated).toBeLessThanOrEqual(0.14);
  });
});

// ---------------------------------------------------------------------------
// Cenários 4 e 5: determinismo e desenho inválido
// ---------------------------------------------------------------------------

describe('F1 · determinismo (cenário 4) e desenho inválido (cenário 5)', () => {
  it('mesma seed gera o mesmo JSON byte a byte; seed diferente diverge', () => {
    const spec = {
      n: 50,
      K: 3,
      effectVariants: 1,
      deltaPp: 10,
      ...BASE_MODEL,
      trials: 300,
    };
    const a = runLabCell(spec);
    const b = runLabCell(spec);
    expect(JSON.stringify(a)).toBe(JSON.stringify(b));
    expect(a).toEqual(b);

    const c = runLabCell({ ...spec, seed: (a.seed ^ 0x51ed270b) >>> 0 });
    expect(c.seed).not.toBe(a.seed);
    expect(JSON.stringify(c)).not.toBe(JSON.stringify(a));

    // O ensaio é determinístico pela semente do ensaio (mesma sessão/semente).
    const t1 = runLabSessionTrial(spec, fixedN, trialSeedOf(a.seed, 0));
    const t2 = runLabSessionTrial(spec, fixedN, trialSeedOf(a.seed, 0));
    expect(JSON.stringify(t1)).toBe(JSON.stringify(t2));
  });

  it('cenário 5: desenho que sempre promove é REPROVADO no H0; a interface serve a desenhos de brinquedo', () => {
    const h0Spec = { n: 50, K: 3, effectVariants: 0, deltaPp: 0, ...BASE_MODEL };

    // Desenho 1 (inválido): sempre promove; recebe uma nota cenário a cenário.
    const alwaysPromote: GateDesign = {
      id: 'toy-sempre-promove',
      run(source) {
        source.reveal([source.selectionScenarios[0]]);
        return {
          decision: 'promote',
          passedGate: true,
          passedReeval: true,
          validated: false,
          nUsed: 1,
          pReported: 0.01,
          selectedId: source.candidateIds[0],
          reportedGainPp: 7,
        };
      },
    };
    const bad = runLabCell({ ...h0Spec, trials: 200 }, { design: alwaysPromote });
    expect(bad.pGate).toBe(1);
    expect(bad.falsePromotionRate).toBe(1);
    expect(bad.pGate).toBeGreaterThan(falsePromotionLimit(bad.trials));
    expect(bad.meanNUsed).toBe(1);
    // Viés do ganho reportado: +7 p.p. reportado − 0 verdadeiro em todo ensaio promovido.
    expect(bad.biasReportedPp).toBe(7);
    const failed = checkH0FalsePromotion([bad]);
    expect(failed.ok).toBe(false);
    expect(failed.failures.map((f) => f.metric)).toContain('falsePromotion');

    // Desenho 2 (válido): promove só se a primeira nota revelada já mostra a
    // candidata v0 acima do controle; usa o n usado e o p reportado próprios.
    const firstScenario: GateDesign = {
      id: 'toy-primeiro-cenario',
      run(source) {
        const [rev] = source.reveal([source.selectionScenarios[0]]);
        const c = rev.control as number;
        const v = rev.candidates[0] as number;
        if (v > c) {
          return {
            decision: 'promote',
            nUsed: 1,
            pReported: 0.5,
            selectedId: source.candidateIds[0],
            reportedGainPp: (v - c) * 100,
          };
        }
        return { decision: 'hold', passedGate: false, nUsed: 1, pReported: 1, selectedId: null };
      },
    };
    const ok = runLabCell({ ...h0Spec, trials: 400 }, { design: firstScenario });
    expect(ok.meanNUsed).toBe(1);
    expect(ok.pReeval).toBe(ok.pGate);
    expect(ok.pValidated).toBe(0);
    // Só promove quando v0=1 e controle=0: ~3,2% (inferior a 5% + margem).
    expect(ok.pGate).toBeGreaterThan(0);
    expect(ok.pGate).toBeLessThan(0.1);
    expect(checkH0FalsePromotion([ok]).ok).toBe(true);
    // O ganho reportado (100 p.p. quando vence) menos a verdade (0 no H0) é +100.
    expect(ok.biasReportedPp).toBe(100);
  });

  it('baselineGrid() é a grade §1 com 2.000 ensaios por célula e default fixed-n', () => {
    const grid = baselineGrid();
    expect(grid).toHaveLength(22);
    expect(grid.every((c) => c.trials >= BASELINE_TRIALS)).toBe(true);
    expect(grid.every((c) => c.trials === baselineTrialsFor(c.n, c.deltaPp))).toBe(true);
    expect(grid.find((c) => c.n === 400 && c.deltaPp === 10)).toMatchObject({ trials: 8000, seed: 20261214 });
    expect(grid.filter((c) => c.n === 1600).map((c) => c.deltaPp)).toEqual([0, 5]);
    expect(createFixedNDesign().id).toBe('fixed-n');
    // A fixture é exatamente o resultado de buildBaselineFixture sobre a grade.
    expect(buildBaselineFixture(FIXTURE.cells).cells).toEqual(FIXTURE.cells);
  });
});
