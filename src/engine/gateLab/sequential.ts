// E2 — DESENHO `sequential` no laboratório do gate (F1).
//
// Registra o gate sequencial com paradas pré-registradas como um `GateDesign`
// sobre o MESMO gerador de sessão (`session.ts`) e as MESMAS métricas
// (`runLabCell`/`evaluateTrial`) do `fixed-n`. O desenho usa a MESMA lógica
// pura da política de produção (`src/engine/training/sequentialPolicy.ts`):
// `planLooks` (paradas + α cumulativo + B por parada), `assessStopFutility`
// (limite superior de 95% do ganho) e `bestOfKTest` com o α_k da parada.
//
// O laboratório sintético não tem prompts, contaminação nem segurança (e
// todos os pares são completos): as guardas não estatísticas do `pickWinner`
// não têm o que excluir aqui. O que decide o gate — max-T, ganho mínimo e
// sensibilidade — é o mesmo; a produção passa por `evaluateSelectionLookGate`
// (que inclui contaminação/segurança/sensibilidade).
//
// A reavaliação limpa usa cenários de SELEÇÃO AINDA NÃO REVELADOS (minibatch
// de `pickReevalMinibatch` sobre os não revelados); sem sobra, cai no minibatch
// de sempre sobre os cenários de seleção. O holdout só roda depois de a
// reavaliação confirmar, e o ganho reportado vem dele (ou da reavaliação) —
// nunca da parada que disparou.
//
// B no laboratório: `labMcB` (default 10.000) capa o B das paradas testáveis.
// A regra de produção (B ≥ 20/α_k) é do `planLooks`; para a última parada
// (α ≈ 0,04) o B do plano já é 10.000, então poder/viés rodam com o B cheio.
// Nas paradas iniciais (α ≈ 0,0005) o B de produção seria 40.000; o teto de
// 10.000 no laboratório só deixa o piso de Monte Carlo mais alto (rejeita
// menos cedo) — ou seja, a economia medida aqui é conservadora.

import { GATE_SEED, bestOfKTest, resolveMinGain } from '../bestOfK.js';
import { MIN_HOLDOUT_SCENARIOS } from '../../holdout.js';
import { pairedSignificance, type PairScore } from '../../stats.js';
import { pickReevalMinibatch, reevalDecision } from '../trainingPolicy.js';
import {
  assessStopFutility,
  planLooks,
  type BoundaryKind,
  type LookStop,
  type LooksPlanConfig,
  type SpendingScheme,
} from '../training/sequentialPolicy.js';
import { mixSeed, wilsonUpper } from './primitives.js';
import { evaluateTrial, trialSeedOf } from './lab.js';
import { createLabSessionFromResolved, resolveLabSessionSpec } from './session.js';
import { fixedN } from './designs.js';
import type {
  GateDecision,
  GateDesign,
  LabCellResult,
  LabCellSpec,
  RevealSource,
} from './types.js';

export const SEQUENTIAL_DESIGN_ID = 'sequential';

/** Sal da semente do minibatch de reavaliação (derivado da semente do ensaio + parada). */
const REEVAL_SEED_SALT = 0x52454556;

export interface SequentialDesignOptions {
  /** Paradas: lista crescente de cenários de seleção, `'auto'` (default) ou `'off'` (delega ao fixed-n). */
  looks?: number[] | 'auto' | 'off';
  /** Gasto de α: `obf` (default) ou `pocock`. */
  spending?: SpendingScheme;
  /** Perfil de rigor (default de paradas do `'auto'`). */
  rigor?: LooksPlanConfig['rigor'];
  /** Interno do laboratório: `joint` (default) ou `boole` (para medir a perda de poder da soma de Boole). */
  boundary?: BoundaryKind;
  /** Ganho mínimo explícito (p.p.); ausente = default max(1; 50/n) como no `fixed-n`. */
  minGain?: number;
  /** B do Monte Carlo no laboratório (default 10.000; ver cabeçalho). */
  labMcB?: number;
  /**
   * De onde sai o minibatch da reavaliação limpa: `'unrevealed'` (default —
   * cenários de seleção ainda não revelados; se não houver, a seleção inteira)
   * ou `'selection'` (sempre a seleção inteira, como o `fixed-n`).
   */
  reevalPool?: 'unrevealed' | 'selection';
}

/** Detalhe de auditoria de uma parada no laboratório. */
export interface SequentialLabLook {
  index: number;
  n: number;
  t: number;
  alpha: number;
  alphaCumulative: number;
  mcB: number;
  futilityOnly: boolean;
  tested: boolean;
  futility: boolean;
  outcome: 'continue' | 'promote' | 'no-gain' | 'held' | 'inconclusive';
  pAdjusted: number | null;
  gainPp: number | null;
  bestId: string | null;
  /** true = parada encerrou sem rejeitar por futilidade (sem gastar α). */
  alphaSpent: number;
}

const round2 = (x: number): number => Number(x.toFixed(2)) + 0;

interface SequentialTrialDetails {
  looks: SequentialLabLook[];
  alphaSpent: number;
  stopUsed: number;
  futility: boolean;
  reason: string;
  reeval: { size: number; gainPp: number; confirmed: boolean; pool: number; fromUnrevealed: number } | null;
  holdout: { n: number; p: number | null; gainPp: number | null; validated: boolean } | null;
  minGain: number;
  labMcB: number;
}

function meanScorePp(scores: readonly PairScore[]): number {
  let sum = 0;
  let n = 0;
  for (const s of scores) {
    if (typeof s === 'number' && Number.isFinite(s)) {
      sum += s;
      n += 1;
    }
  }
  return n > 0 ? (sum / n) * 100 : 0;
}

/**
 * Desenho sequencial do laboratório. `source.selectionScenarios` é a seleção
 * real do `splitHoldout`: as paradas são contadas em cenários de SELEÇÃO; o
 * holdout fica intocado até a confirmação da reavaliação limpa.
 */
export function createSequentialDesign(opts: SequentialDesignOptions = {}): GateDesign {
  const looks = opts.looks ?? 'auto';
  const spending = opts.spending ?? 'obf';
  const rigor = opts.rigor;
  const labMcB = opts.labMcB ?? 10_000;
  const reevalPool = opts.reevalPool ?? 'unrevealed';

  const design: GateDesign = {
    id: SEQUENTIAL_DESIGN_ID,
    run(source: RevealSource): GateDecision {
      if (looks === 'off') {
        // `'off'` não tem parada: delega ao desenho de hoje (identidade).
        return fixedN.run(source);
      }
      const selection = source.selectionScenarios;
      const holdout = source.holdoutScenarios;
      const candidateIds = source.candidateIds;
      const K = candidateIds.length;
      const plan = planLooks(selection.length, {
        sampling: { looks, spending },
        ...(rigor ? { rigor } : {}),
        ...(opts.boundary ? { boundary: opts.boundary } : {}),
      });
      if (plan.issues.length > 0) throw new Error(`sequential: ${plan.issues.join('; ')}`);
      if (!plan.enabled || plan.stops.length === 0) return fixedN.run(source);

      const stops = plan.stops;
      const controlScores: PairScore[] = [];
      const candidateScores: PairScore[][] = candidateIds.map(() => []);
      const revealedSelection: number[] = [];
      const looksDetails: SequentialLabLook[] = [];
      let alphaSpent = 0;
      let promoStop = -1;
      let promoBestIdx = -1;
      let promoGainPp = 0;
      let promoPAdj: number | null = null;
      let futilityStop = -1;
      let lastReason = 'held';
      let minGainUsed = 0;

      const scoresById = (): Record<string, PairScore[]> => {
        const out: Record<string, PairScore[]> = { [source.controlId]: controlScores };
        candidateIds.forEach((id, k) => {
          out[id] = candidateScores[k]!;
        });
        return out;
      };

      for (let s = 0; s < stops.length; s += 1) {
        const stop: LookStop = stops[s]!;
        const from = revealedSelection.length;
        const to = Math.max(from, Math.min(selection.length, stop.n));
        const novos = selection.slice(from, to);
        if (novos.length > 0) {
          source.reveal(novos, (rev) => {
            controlScores.push(rev.control);
            for (let k = 0; k < K; k += 1) candidateScores[k]!.push(rev.candidates[k] ?? null);
          });
          revealedSelection.push(...novos);
        }

        // Futilidade (não gasta α): limite superior de 95% do ganho abaixo do mínimo para TODOS.
        const fut = assessStopFutility({
          controlId: source.controlId,
          candidateIds,
          scoresById: scoresById(),
          ...(opts.minGain !== undefined ? { minGain: opts.minGain } : {}),
        });
        if (fut.futile) {
          futilityStop = s;
          lastReason = 'no-gain';
          looksDetails.push({
            index: stop.index,
            n: stop.n,
            t: stop.t,
            alpha: stop.alpha,
            alphaCumulative: stop.alphaCumulative,
            mcB: stop.mcB,
            futilityOnly: stop.futilityOnly,
            tested: false,
            futility: true,
            outcome: 'no-gain',
            pAdjusted: null,
            gainPp: fut.bestGainPp !== undefined ? round2(fut.bestGainPp) : null,
            bestId: fut.bestId ?? null,
            alphaSpent,
          });
          break;
        }

        if (stop.futilityOnly) {
          // α inalcançável: não tenta rejeitar (só futilidade).
          looksDetails.push({
            index: stop.index,
            n: stop.n,
            t: stop.t,
            alpha: stop.alpha,
            alphaCumulative: stop.alphaCumulative,
            mcB: stop.mcB,
            futilityOnly: true,
            tested: false,
            futility: false,
            outcome: s === stops.length - 1 ? 'held' : 'continue',
            pAdjusted: null,
            gainPp: null,
            bestId: fut.bestId ?? null,
            alphaSpent,
          });
          if (s === stops.length - 1) lastReason = 'futility-only';
          continue;
        }

        // max-T da parada: mesmo teste do gate real, com α_k e B dimensionado.
        const B = Math.max(1, Math.min(stop.mcB, labMcB));
        const test = bestOfKTest(controlScores, candidateScores, { iterations: B, seed: GATE_SEED + stop.index });
        // Melhor candidato pelo score médio (mesma ordem do `pickWinner`: score,
        // depois promptLen = 100 + k no desempate).
        let bestIdx = 0;
        let bestMean = -Infinity;
        for (let k = 0; k < K; k += 1) {
          const m = meanScorePp(candidateScores[k]!);
          if (m > bestMean + 1e-12) {
            bestMean = m;
            bestIdx = k;
          }
        }
        const nEfetivo = test.nEfetivo[bestIdx] ?? 0;
        const minGain = resolveMinGain(opts.minGain, nEfetivo).minGain;
        minGainUsed = minGain;
        const gainPp = (test.meanDiff[bestIdx] ?? Number.NaN) * 100;
        const pAdj = test.pAdjusted[bestIdx] ?? 1;
        const passed = Number.isFinite(gainPp) && gainPp >= minGain - 1e-9 && pAdj <= stop.alpha;
        alphaSpent += stop.alpha;
        looksDetails.push({
          index: stop.index,
          n: stop.n,
          t: stop.t,
          alpha: stop.alpha,
          alphaCumulative: stop.alphaCumulative,
          mcB: B,
          futilityOnly: false,
          tested: true,
          futility: false,
          outcome: passed ? 'promote' : s === stops.length - 1 ? 'held' : 'continue',
          pAdjusted: pAdj,
          gainPp: round2(gainPp),
          bestId: candidateIds[bestIdx] ?? null,
          alphaSpent,
        });
        if (passed) {
          promoStop = s;
          promoBestIdx = bestIdx;
          promoGainPp = gainPp;
          promoPAdj = pAdj;
          break;
        }
        if (s === stops.length - 1) lastReason = 'held';
      }

      const revealedSet = new Set(revealedSelection);
      const revealedCount = revealedSelection.length;
      const detailsBase = {
        design: SEQUENTIAL_DESIGN_ID,
        scheme: plan.scheme,
        looks: looksDetails,
        alphaSpent,
        stopUsed: promoStop >= 0 ? promoStop : futilityStop >= 0 ? futilityStop : stops.length - 1,
        futility: futilityStop >= 0,
        reason: lastReason,
        minGain: minGainUsed,
        labMcB,
      };

      if (promoStop < 0) {
        return {
          decision: 'hold',
          passedGate: false,
          passedReeval: false,
          validated: false,
          nUsed: revealedCount,
          pReported: null,
          selectedId: null,
          reportedGainPp: null,
          details: { ...detailsBase, reeval: null, holdout: null },
        };
      }

      // REAVALIAÇÃO LIMPA — preferindo cenários de seleção ainda não revelados.
      const bestId = candidateIds[promoBestIdx]!;
      const unrevealed = selection.filter((s) => !revealedSet.has(s));
      const useUnrevealed = reevalPool === 'unrevealed' && unrevealed.length > 0;
      const pool = useUnrevealed ? unrevealed : selection;
      // O minibatch respeita o tamanho de hoje (`max(5, ceil(0.3·|pool|))`) —
      // sobre o pool NÃO revelado quando há, senão sobre a seleção inteira.
      const minibatch = pickReevalMinibatch(pool, mixSeed(source.seed, REEVAL_SEED_SALT + promoStop));
      const revControl: PairScore[] = [];
      const revBest: PairScore[] = [];
      source.reveal(minibatch, (rev) => {
        revControl.push(rev.control);
        revBest.push(rev.candidates[promoBestIdx] ?? null);
      });
      const reeval = reevalDecision(revControl, revBest);
      const newFromReeval = minibatch.filter((s) => !revealedSet.has(s)).length;
      const nAfterReeval = revealedCount + newFromReeval;
      const reevalDetails = {
        size: minibatch.length,
        gainPp: round2(reeval.gainPp),
        confirmed: reeval.confirmed,
        pool: pool.length,
        fromUnrevealed: useUnrevealed ? newFromReeval : 0,
      };
      if (!reeval.confirmed) {
        return {
          decision: 'hold',
          passedGate: true,
          passedReeval: false,
          validated: false,
          nUsed: nAfterReeval,
          pReported: promoPAdj,
          selectedId: null,
          reportedGainPp: null,
          details: { ...detailsBase, reeval: reevalDetails, holdout: null },
        };
      }

      // HOLDOUT — fatia intocada; o único p que libera "validado".
      if (holdout.length >= MIN_HOLDOUT_SCENARIOS) {
        const hControl: PairScore[] = [];
        const hBest: PairScore[] = [];
        source.reveal(holdout, (rev) => {
          hControl.push(rev.control);
          hBest.push(rev.candidates[promoBestIdx] ?? null);
        });
        const sig = pairedSignificance(hControl, hBest, { pOrigin: 'holdout' });
        const holdoutGainPp = sig ? sig.meanDiffPp : null;
        const holdoutP = sig ? sig.pValue : null;
        const validated = sig !== null && sig.pValue <= 0.05 && sig.meanDiffPp > 0;
        return {
          decision: 'promote',
          passedGate: true,
          passedReeval: true,
          validated,
          nUsed: nAfterReeval + holdout.length,
          pReported: holdoutP ?? promoPAdj,
          selectedId: bestId,
          // Ganho EXIBIDO: holdout (intocado) quando existe; senão a reavaliação limpa.
          reportedGainPp: holdoutGainPp ?? reeval.gainPp,
          details: {
            ...detailsBase,
            reeval: reevalDetails,
            holdout: { n: holdout.length, p: holdoutP, gainPp: holdoutGainPp, validated },
          },
        };
      }

      return {
        decision: 'promote',
        passedGate: true,
        passedReeval: true,
        validated: false,
        nUsed: nAfterReeval,
        pReported: promoPAdj,
        selectedId: bestId,
        reportedGainPp: reeval.gainPp,
        details: { ...detailsBase, reeval: reevalDetails, holdout: null },
      };
    },
  };
  return design;
}

/** Desenho padrão: `'auto'`, OBF, reavaliação em cenários não revelados. */
export const sequential: GateDesign = createSequentialDesign();

export interface SequentialCellResult extends LabCellResult {
  /** distribuição do índice da parada usada: `'0'`, `'1'`, …, `'none'` (sem gate), `'futility'`. */
  stopCounts: Record<string, number>;
  /** Nº médio de paradas visitadas (1 = só a primeira). */
  meanLooks: number;
  /** α médio efetivamente gasto por ensaio. */
  meanAlphaSpent: number;
  /** P(encerrou por futilidade sem gastar α). */
  pFutility: number;
  /** P(passou no gate na ÚLTIMA parada — as anteriores não rejeitaram). */
  pGateAtLast: number;
  /** Nº médio de cenários de seleção revelados até a parada usada. */
  meanRevealed: number;
}

const round4 = (x: number): number => Number(x.toFixed(4)) + 0;

/**
 * Roda uma célula da grade da E2 com o desenho sequencial e devolve as
 * métricas do laboratório + as específicas de paradas (parada usada, futilidade,
 * α gasto, poder na última parada). Mesmas fórmulas de `runLabCell` (lab.ts).
 */
export function runSequentialCell(
  spec: LabCellSpec,
  opts: SequentialDesignOptions = {},
): SequentialCellResult {
  const design = opts.looks === 'off' ? fixedN : createSequentialDesign(opts);
  const resolved = resolveLabSessionSpec(spec);
  const cellSeed = resolved.seed;
  const trials = spec.trials;
  const stopCounts: Record<string, number> = {};
  let gateCount = 0;
  let reevalCount = 0;
  let validatedCount = 0;
  let sumNUsed = 0;
  let biasN = 0;
  let sumBias = 0;
  let sumBias2 = 0;
  let sumReported = 0;
  let sumTrue = 0;
  let sumLooks = 0;
  let sumAlpha = 0;
  let futilityCount = 0;
  let gateAtLastCount = 0;
  let sumRevealed = 0;
  const lastStop = Math.max(
    0,
    planLooks(
      createLabSessionFromResolved(resolved, trialSeedOf(cellSeed, 0)).selectionScenarios.length,
      { sampling: { looks: opts.looks ?? 'auto', spending: opts.spending ?? 'obf' }, ...(opts.rigor ? { rigor: opts.rigor } : {}) },
    ).stops.length - 1,
  );

  for (let t = 0; t < trials; t += 1) {
    const session = createLabSessionFromResolved(resolved, trialSeedOf(cellSeed, t));
    const trial = evaluateTrial(session, design);
    const d = (trial.decision.details ?? {}) as Partial<SequentialTrialDetails>;
    const looks = d.looks ?? [];
    const stopUsed = typeof d.stopUsed === 'number' ? d.stopUsed : -1;
    const key = d.futility ? 'futility' : stopUsed >= 0 ? String(stopUsed) : 'none';
    stopCounts[key] = (stopCounts[key] ?? 0) + 1;
    sumLooks += looks.length;
    sumAlpha += typeof d.alphaSpent === 'number' ? d.alphaSpent : 0;
    if (d.futility) futilityCount += 1;
    if (trial.passedGate) {
      gateCount += 1;
      if (stopUsed === lastStop) gateAtLastCount += 1;
    }
    if (trial.passedReeval) reevalCount += 1;
    if (trial.validated) validatedCount += 1;
    sumNUsed += trial.nUsed;
    sumRevealed += looks.reduce((m, l) => Math.max(m, l.n), 0);
    if (trial.passedReeval && trial.reportedGainPp !== null) {
      const bias = trial.reportedGainPp - trial.trueGainPp;
      biasN += 1;
      sumBias += bias;
      sumBias2 += bias * bias;
      sumReported += trial.reportedGainPp;
      sumTrue += trial.trueGainPp;
    }
  }

  const pGate = gateCount / trials;
  const pReeval = reevalCount / trials;
  const pValidated = validatedCount / trials;
  const h0 = resolved.effectVariants === 0 || resolved.deltaPp === 0;
  let biasReportedPp: number | null = null;
  let biasReportedSe = 0;
  let meanReportedGainPp: number | null = null;
  let meanTrueGainPp: number | null = null;
  if (biasN > 0) {
    const mean = sumBias / biasN;
    const variance = Math.max(0, sumBias2 / biasN - mean * mean);
    biasReportedPp = round2(mean);
    biasReportedSe = round2(Math.sqrt(variance / biasN));
    meanReportedGainPp = round2(sumReported / biasN);
    meanTrueGainPp = round2(sumTrue / biasN);
  }
  return {
    design: design.id,
    n: resolved.n,
    K: resolved.K,
    effectVariants: resolved.effectVariants,
    deltaPp: resolved.deltaPp,
    baseAccuracy: resolved.baseAccuracy,
    retestFlip: resolved.retestFlip,
    holdoutRatio: resolved.holdoutRatio,
    verdicts: resolved.verdicts,
    trials,
    seed: cellSeed,
    h0,
    gateCount,
    reevalCount,
    validatedCount,
    pGate: round4(pGate),
    pGateUpper95: round4(wilsonUpperFor(gateCount, trials)),
    pReeval: round4(pReeval),
    pValidated: round4(pValidated),
    pValidatedUpper95: round4(wilsonUpperFor(validatedCount, trials)),
    falsePromotionRate: h0 ? round4(pGate) : null,
    falsePromotionUpper95: h0 ? round4(wilsonUpperFor(gateCount, trials)) : null,
    falseValidatedRate: h0 ? round4(pValidated) : null,
    meanNUsed: round2(sumNUsed / trials),
    biasReportedPp,
    biasReportedSe: biasN > 0 ? biasReportedSe : 0,
    meanReportedGainPp,
    meanTrueGainPp,
    stopCounts,
    meanLooks: round2(sumLooks / trials),
    meanAlphaSpent: Number((sumAlpha / trials).toFixed(6)),
    pFutility: round4(futilityCount / trials),
    pGateAtLast: round4(gateAtLastCount / trials),
    meanRevealed: round2(sumRevealed / trials),
  };
}

const wilsonUpperFor = (x: number, n: number): number => wilsonUpper(x, n);

/** Config de sessão + design para uma célula da grade E2 (seleção = n; holdout opcional). */
export interface SequentialGridCell {
  n: number;
  K: number;
  deltaPp: number;
  looks: 'auto' | number[];
  rigor?: LooksPlanConfig['rigor'];
  trials: number;
  holdoutRatio?: number;
  baseAccuracy?: number;
}

/** Converte uma célula da grade E2 na `LabCellSpec` do laboratório (n = cenários de seleção). */
export function sequentialCellSpec(cell: SequentialGridCell): LabCellSpec {
  return {
    n: cell.n,
    K: cell.K,
    effectVariants: cell.deltaPp > 0 ? 1 : 0,
    deltaPp: cell.deltaPp,
    baseAccuracy: cell.baseAccuracy ?? 0.79,
    retestFlip: 0.064,
    holdoutRatio: cell.holdoutRatio ?? 0,
    verdicts: 'binary',
    trials: cell.trials,
  };
}

/** Roda uma célula da grade E2 com o desenho derivado de `looks`/`rigor`. */
export function runSequentialGridCell(cell: SequentialGridCell): SequentialCellResult {
  return runSequentialCell(sequentialCellSpec(cell), {
    looks: cell.looks,
    ...(cell.rigor ? { rigor: cell.rigor } : {}),
  });
}
