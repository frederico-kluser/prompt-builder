// E3 — CORRIDA DE CANDIDATOS: laboratório (H4/H5/H6), portão de evidência,
// FWER e cenários 1–6 do ROADMAP.
//
// As simulações são as MESMAS de `src/engine/gateLab/race.ts` (a regra de
// eliminação e o teste são os módulos puros de produção `racePolicy.ts`). O
// plano da corrida é a partição de Boole (Σα = 0,05), eliminação ANTES do
// teste, max-T enquanto ninguém saiu e Bonferroni com o K ORIGINAL depois.
//
// Limiares do portão (ROADMAP §7 E3):
//   H4  P(eliminar a melhor) ≤ 5%
//   H5  economia ≥ 20% com P(melhor sobreviver) ≥ 0,9 (cenário 1: ≥40%)
//   H6  viés do ganho reportado (fora da corrida) ≤ 1 p.p.
//   FWER sob H0 ≤ 5% em toda a grade
//
// O laboratório usa `labMcB` reduzido (1.000–2.000) nas células pesadas para o
// teste caber em segundos; isso só deixa o p de Monte Carlo mais grosso (mais
// conservador), nunca afrouxa o limiar. A grade completa medida está no
// relatório da E3 e no `RACE_EVIDENCE_GATE` (`src/engine/trainingPolicy.ts`).

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createRaceDesign,
  evaluateTrial,
  raceCellSpec,
  runRaceGridCell,
  trialSeedOf,
  wilsonUpper,
  type RaceCellResult,
  type RaceGridCell,
  type RaceTrialDetails,
} from '../src/engine/gateLab/index.js';
import { createLabSessionFromResolved, resolveLabSessionSpec } from '../src/engine/gateLab/session.js';
import { getDataDir, setDataDir } from '../src/storage.js';
import { runPlantedSession } from './optimizerBenchHarness.js';
import { sessionConfirmationText } from '../src/engine/sessionDecision.js';

// ---------------------------------------------------------------------------
// Células da grade (n 100..1.600, K 8..24, 1ª parada ≥ 20)
// ---------------------------------------------------------------------------

const H1_CELLS = {
  /** Cenário 1: K=12, 1 bom (+15 pp), n=400. */
  s1: { n: 400, K: 12, deltaPp: 15, trials: 120, labMcB: 1000 },
  k8_15: { n: 100, K: 8, deltaPp: 15, trials: 100, labMcB: 1000 },
  k24_10: { n: 400, K: 24, deltaPp: 10, trials: 60, labMcB: 1000 },
  /** Perfil exaustivo: +5 pp exige n=1.600 (§3). */
  n1600_k12_5: { n: 1600, K: 12, deltaPp: 5, trials: 50, labMcB: 1000 },
  n1600_k24_5: { n: 1600, K: 24, deltaPp: 5, trials: 24, labMcB: 1000 },
  /** Perfil rigoroso/exaustivo: 4 paradas (rigor) com K=24 e +5 pp. */
  r4_k24_5: { n: 400, K: 24, deltaPp: 5, trials: 80, rigor: 'rigoroso', labMcB: 1000 },
  /** H6: n=100, K=8, +10 pp — o ganho reutilizado da corrida infla o viés. */
  h6: { n: 100, K: 8, deltaPp: 10, trials: 150, labMcB: 1000 },
  /** Cenário 3: dois candidatos bons e parecidos (+15 pp cada). */
  s3: { n: 400, K: 12, deltaPp: 15, effectVariants: 2, trials: 100, labMcB: 1000 },
} as const satisfies Record<string, RaceGridCell>;

const H0_CELLS = {
  h0_n100_k8: { n: 100, K: 8, deltaPp: 0, trials: 100, labMcB: 1000 },
  h0_n400_k12: { n: 400, K: 12, deltaPp: 0, trials: 60, labMcB: 1000 },
  h0_n400_k24: { n: 400, K: 24, deltaPp: 0, trials: 80, labMcB: 1000 },
  h0_n400_k12_r4: { n: 400, K: 12, deltaPp: 0, trials: 60, rigor: 'rigoroso', labMcB: 1000 },
  h0_n1600_k8: { n: 1600, K: 8, deltaPp: 0, trials: 30, labMcB: 2000 },
  /** Cenário 2: K=12, todos nulos, ganho mínimo 10 pp → futilidade cedo. */
  s2_futility: { n: 400, K: 12, deltaPp: 0, trials: 100, minGain: 10, labMcB: 1000 },
} as const satisfies Record<string, RaceGridCell>;

type NamedResult = RaceCellResult;

let h1: Record<keyof typeof H1_CELLS, NamedResult>;
let h0: Record<keyof typeof H0_CELLS, NamedResult>;

beforeAll(() => {
  h1 = Object.fromEntries(
    Object.entries(H1_CELLS).map(([k, cell]) => [k, runRaceGridCell(cell)]),
  ) as Record<keyof typeof H1_CELLS, NamedResult>;
  h0 = Object.fromEntries(
    Object.entries(H0_CELLS).map(([k, cell]) => [k, runRaceGridCell(cell)]),
  ) as Record<keyof typeof H0_CELLS, NamedResult>;
}, 120_000);

// ---------------------------------------------------------------------------
// H4/H5/H6 — portão de evidência
// ---------------------------------------------------------------------------

describe('E3 — portão de evidência no regime novo (n 100–1600, K 8–24)', () => {
  it('H4: P(eliminar a melhor) ≤ 5% em toda a grade H1 (e no total)', () => {
    let good = 0;
    let elim = 0;
    for (const [nome, r] of Object.entries(h1) as Array<[keyof typeof H1_CELLS, NamedResult]>) {
      expect(r.h0, nome).toBe(false);
      expect(r.pEliminateBest, `${nome} pEliminateBest`).not.toBeNull();
      expect(r.pEliminateBest!, `${nome}: P(eliminar a melhor)`).toBeLessThanOrEqual(0.05);
      // H1 de 1 efeito: "melhor" = o candidato com efeito real; em S3 (2 efeitos)
      // pEliminateBest = P(eliminar ALGUM dos dois bons).
      good += r.trials;
      elim += Math.round(r.pEliminateBest! * r.trials);
    }
    const pooled = elim / good;
    expect(pooled, 'P(eliminar a melhor) total da grade').toBeLessThanOrEqual(0.05);
    // Com centenas de ensaios o limite superior de Wilson também fecha em 5%.
    expect(wilsonUpper(elim, good), 'Wilson 95% de P(eliminar a melhor)').toBeLessThanOrEqual(0.05);
  });

  it('H5: economia ≥ 20% com P(melhor sobreviver) ≥ 0,9 em toda a grade H1', () => {
    for (const [nome, r] of Object.entries(h1) as Array<[keyof typeof H1_CELLS, NamedResult]>) {
      expect(r.pBestSurvives, `${nome}`).not.toBeNull();
      expect(r.pBestSurvives!, `${nome}: P(melhor sobreviver)`).toBeGreaterThanOrEqual(0.9);
      expect(r.savings, `${nome}: economia de avaliação`).toBeGreaterThanOrEqual(0.2);
      expect(r.pEliminateBest!, `${nome}`).toBeLessThanOrEqual(0.05);
      // A economia total (incluindo controle, reavaliação e holdout) é menor,
      // mas positiva na mesma direção.
      expect(r.totalSavings, `${nome}: economia total`).toBeGreaterThan(0);
    }
  });

  it('H6: viés do ganho reportado (fora da corrida) ≤ 1 p.p.; reutilizar a corrida infla o ganho', () => {
    for (const [nome, r] of Object.entries(h1) as Array<[keyof typeof H1_CELLS, NamedResult]>) {
      expect(r.biasReportedPp, `${nome}: viés do ganho reportado`).not.toBeNull();
      expect(Math.abs(r.biasReportedPp!), `${nome}: |viés| ≤ 1 pp`).toBeLessThanOrEqual(1);
      expect(r.meanReportedGainPp, `${nome}`).not.toBeNull();
    }
    // H6 antigo (reusar as avaliações da triagem): em n=100 o ganho reutilizado
    // da corrida carrega o winner's curse e infla o viés muito além de 1 pp.
    const cell = h1.h6;
    expect(cell.reuseBiasPp).not.toBeNull();
    expect(cell.reuseBiasPp!).toBeGreaterThan(1);
    expect(cell.reuseBiasPp! - cell.biasReportedPp!).toBeGreaterThan(2);
  });
});

// ---------------------------------------------------------------------------
// Cenários 1–3
// ---------------------------------------------------------------------------

describe('E3 — cenários 1–3', () => {
  it('cenário 1: K=12, 1 bom (+15 pp), n=400 — sobrevive ≥95%, 8+ saem até a 2ª parada, economia ≥40%', () => {
    const r = h1.s1;
    expect(r.pBestSurvives!).toBeGreaterThanOrEqual(0.95);
    expect(r.pEliminateBest!).toBeLessThanOrEqual(0.05);
    expect(r.pDrop8By2nd, 'P(≥8 eliminados até a 2ª parada)').toBeGreaterThanOrEqual(0.95);
    expect(r.meanDropped).toBeGreaterThanOrEqual(8);
    expect(r.savings, 'economia de avaliação ≥ 40%').toBeGreaterThanOrEqual(0.4);
    expect(r.biasReportedPp!).toBeLessThanOrEqual(1);
    expect(Math.abs(r.biasReportedPp!)).toBeLessThanOrEqual(1);
    // A corrida está de fato ativa (eliminação acontece) e a promoção é real.
    expect(r.pRaceActive).toBeGreaterThan(0.9);
    expect(r.pGate).toBeGreaterThan(0.9);
  });

  it('cenário 2: K=12, todos nulos — promoção falsa ≤5%, termina no-gain cedo (futilidade)', () => {
    // FWER: promoção falsa ≤5% em toda a grade H0, com eliminação ligada.
    let trials = 0;
    let falsas = 0;
    for (const [nome, r] of Object.entries(h0) as Array<[keyof typeof H0_CELLS, NamedResult]>) {
      expect(r.h0, nome).toBe(true);
      expect(r.pGate, `${nome}: promoção falsa`).toBeLessThanOrEqual(0.05);
      expect(r.pValidated, `${nome}: validado`).toBe(0);
      // "com eliminação ligada": a regra de eliminação age mesmo sob H0.
      expect(r.pRaceActive, `${nome}: eliminação ligada`).toBeGreaterThan(0);
      trials += r.trials;
      falsas += Math.round(r.pGate * r.trials);
    }
    expect(falsas / trials, 'FWER total da grade H0').toBeLessThanOrEqual(0.05);

    // E com ganho mínimo de 10 pp o ensaio H0 encerra `no-gain` por futilidade
    // já na 2ª parada (não avalia o resto da seleção).
    const fut = h0.s2_futility;
    expect(fut.pFutility, 'P(futilidade)').toBeGreaterThanOrEqual(0.95);
    expect(fut.pGate).toBe(0);
    expect(fut.meanLooks).toBeLessThan(2);
    expect(fut.meanNUsed).toBeLessThan(fut.selectionScenarios);
  });

  it('cenário 3: dois bons parecidos (+15 pp cada) — nenhum é eliminado pelo outro antes da última parada', () => {
    const r = h1.s3;
    expect(r.effectVariants).toBe(2);
    expect(r.pEliminateBest, 'P(eliminar algum dos dois bons)').toBe(0);
    expect(r.pBestSurvives).toBe(1);
    // A promoção é do conjunto certo e a corrida elimina os nulos (não os bons).
    expect(r.pGate).toBeGreaterThan(0.9);
    expect(r.meanDropped).toBeGreaterThan(8);
    expect(r.savings).toBeGreaterThan(0.4);
  });
});

// ---------------------------------------------------------------------------
// Cenário 5 — o ganho do vencedor vem de cenários fora da corrida
// ---------------------------------------------------------------------------

describe('E3 — cenário 5: ganho do vencedor só de cenários fora da corrida', () => {
  it('holdout/reavaliação: os cenários do ganho reportado NÃO participaram da corrida', () => {
    const spec = raceCellSpec({ n: 400, K: 12, deltaPp: 15, trials: 20, holdoutRatio: 0.3 });
    const resolved = resolveLabSessionSpec(spec);
    const design = createRaceDesign();
    let checked = 0;
    let sawHoldout = false;
    let sawUnrevealed = false;
    for (let t = 0; t < 20 && checked < 5; t += 1) {
      const session = createLabSessionFromResolved(resolved, trialSeedOf(resolved.seed, t));
      const trial = evaluateTrial(session, design);
      const d = (trial.decision.details ?? {}) as Partial<RaceTrialDetails>;
      if (trial.decision.decision !== 'promote' || trial.decision.reportedGainPp == null) continue;
      checked += 1;
      expect(d.reportedSource, `trial ${t}`).toMatch(/^(holdout|reeval-unrevealed|reeval-selection)$/u);
      // O ganho reportado NUNCA sai dos cenários revelados pela corrida.
      for (const sc of d.reportedScenarios ?? []) {
        expect(d.raceScenarios ?? [], `trial ${t}: cenário ${sc} participou da corrida`).not.toContain(sc);
      }
      if (d.reportedSource === 'holdout') {
        sawHoldout = true;
        // Holdout intocado: os cenários do ganho reportado são a fatia de holdout.
        for (const sc of d.reportedScenarios ?? []) expect(session.holdoutScenarios).toContain(sc);
        expect(trial.decision.reportedGainPp).toBe(d.holdout?.gainPp ?? null);
      }
      // O ganho que reutilizaria a corrida é medido à parte (H6).
      expect(typeof d.reuseGainPp).toBe('number');
      expect(d.reuseScenarios).toBe((d.raceScenarios ?? []).length);
    }
    expect(checked, 'ensaios com promoção auditados').toBeGreaterThanOrEqual(3);

    // Sem holdout (holdoutRatio 0), a promoção antecipada usa cenários de
    // seleção AINDA NÃO revelados — também fora da corrida.
    const spec2 = raceCellSpec({ n: 400, K: 12, deltaPp: 15, trials: 20, holdoutRatio: 0 });
    const resolved2 = resolveLabSessionSpec(spec2);
    for (let t = 0; t < 20; t += 1) {
      const session = createLabSessionFromResolved(resolved2, trialSeedOf(resolved2.seed, t));
      const trial = evaluateTrial(session, design);
      const d = (trial.decision.details ?? {}) as Partial<RaceTrialDetails>;
      if (trial.decision.decision !== 'promote' || trial.decision.reportedGainPp == null) continue;
      if (d.reportedSource === 'reeval-unrevealed') {
        sawUnrevealed = true;
        const corrida = new Set(d.raceScenarios ?? []);
        expect((d.reportedScenarios ?? []).length).toBeGreaterThan(0);
        for (const sc of d.reportedScenarios ?? []) {
          expect(corrida.has(sc), `trial ${t}: cenário ${sc} participou da corrida`).toBe(false);
          expect(session.selectionScenarios).toContain(sc);
        }
        expect(trial.decision.reportedGainPp ?? 0).toBeCloseTo(d.reeval?.gainPp ?? 0, 1);
        break;
      }
    }
    expect(sawHoldout, 'algum ensaio reportou ganho do holdout').toBe(true);
    expect(sawUnrevealed, 'algum ensaio reportou ganho de cenários não revelados').toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Produção (record real): corrida no treinador + K=6 desliga (cenário 4)
// ---------------------------------------------------------------------------

const TECNICAS_8 = [
  'cot',
  'constraints',
  'format',
  'persona',
  'stepback',
  'specificity',
  'decompose',
  'selfcritique',
] as const;

describe('E3 — treinador real com corrida (harness plantado)', () => {
  let dir = '';
  let anterior = '';
  beforeAll(() => {
    anterior = getDataDir();
    dir = mkdtempSync(join(tmpdir(), 'pb-e3-race-'));
    setDataDir(dir);
  });
  afterAll(() => {
    setDataDir(anterior);
    rmSync(dir, { recursive: true, force: true });
  });

  it('cenário 5 (record): promoção da corrida grava o ganho limpo (reavaliação + holdout), não o bruto da corrida', async () => {
    const r = await runPlantedSession({
      cell: { n: 80, effectPp: 30 },
      sessionIndex: 0,
      iterations: 1,
      silent: true,
      configOverrides: {
        candidates: { perIteration: 8 },
        sampling: { looks: 'auto' },
        techniqueIds: [...TECNICAS_8],
      } as never,
    });
    const rec = r.record;
    const it = rec.bestPromptByIteration[0]!;
    const gate = it.gate!;
    expect(gate.decision).toBe('promoted');
    // Auditoria da corrida no record: método, K original e eliminações.
    const looks = it.looks ?? [];
    expect(looks.length).toBeGreaterThanOrEqual(2);
    expect(looks[looks.length - 1]!.race, 'look.race gravado').toBeDefined();
    const ultima = looks[looks.length - 1]!.race!;
    expect(ultima.kOriginal).toBe(8);
    expect(ultima.method).toBe('bonferroni');
    expect(ultima.dropped.length).toBeGreaterThan(0);
    expect(looks[0]!.race!.method).toBe('max-t');
    expect(ultima.gainSource).toBe('reeval');
    // O ganho gravado para o vencedor vem da reavaliação limpa e do holdout —
    // nunca do `gainPp` bruto da corrida (que é auditoria).
    expect(gate.reeval?.confirmed).toBe(true);
    expect(gate.reeval?.gainPp).not.toBe(gate.gainPp);
    expect(rec.holdout).toBeDefined();
    expect(rec.holdout!.n).toBe(24); // 30% de 80, piso de 10
    expect(rec.holdout!.gain).not.toBe(gate.gainPp);
    expect(rec.significance?.pValue ?? 1).toBeLessThanOrEqual(0.05);
    expect(sessionConfirmationText(rec)).toMatch(/validado em holdout/u);
  });

  it('cenário 4: K=6 desliga a corrida — o record é o da E2 (sem `look.race`)', async () => {
    const r = await runPlantedSession({
      cell: { n: 80, effectPp: 30 },
      sessionIndex: 0,
      iterations: 1,
      silent: true,
      configOverrides: {
        candidates: { perIteration: 6 },
        sampling: { looks: 'auto' },
        techniqueIds: [...TECNICAS_8].slice(0, 6),
      } as never,
    });
    const rec = r.record;
    const it = rec.bestPromptByIteration[0]!;
    expect(it.looks, 'looks da E2 (sequential) presentes').toBeDefined();
    for (const l of it.looks ?? []) expect(l.race, 'K=6 não grava auditoria de corrida').toBeUndefined();
    // Com K=6 não há `drop` de corrida; o máximo é o comportamento da E2.
    expect(rec.config.candidates?.perIteration).toBe(6);
  });
});

// ---------------------------------------------------------------------------
// Determinismo (mesma seed → mesmo JSON) e desenho de brinquedo
// ---------------------------------------------------------------------------

describe('E3 — determinismo do laboratório da corrida', () => {
  it('mesma spec/semente gera o mesmo resultado byte a byte', () => {
    const cell: RaceGridCell = { n: 100, K: 8, deltaPp: 15, trials: 20, labMcB: 1000 };
    const a = runRaceGridCell(cell);
    const b = runRaceGridCell(cell);
    expect(JSON.stringify(a)).toBe(JSON.stringify(b));
    // Semente diferente → outros ensaios.
    const c = runRaceGridCell({ ...cell, n: 100, K: 8, deltaPp: 10 });
    expect(c.deltaPp).toBe(10);
  });
});
