// E3 — DESENHO `race` no laboratório do gate (F1).
//
// Registra a CORRIDA DE CANDIDATOS como um `GateDesign` sobre o MESMO gerador
// de sessão (`session.ts`) e as MESMAS métricas (`evaluateTrial`/`runLabCell`)
// dos desenhos `fixed-n` e `sequential`. A regra de eliminação e o método do
// teste são os MESMOS módulos puros da produção (`src/engine/training/racePolicy.ts`):
//
//   • `planLooks` com a PARTIÇÃO DE BOOLE (Σα_k = 0,05) — a corrida troca
//     max-T por Bonferroni após a 1ª eliminação e a união das paradas precisa
//     caber em α;
//   • `assessRaceElimination` (limite superior < ganho mínimo OU < limite
//     inferior do líder) — eliminação NÃO gasta α;
//   • teste da parada entre os sobreviventes: max-T enquanto ninguém saiu;
//     Bonferroni com o K ORIGINAL (`pRaw ≤ α_k / K_orig`) depois da 1ª
//     eliminação; a eliminação da parada é aplicada ANTES do teste.
//
// O GANHO REPORTADO (H6) vem só de cenários FORA da corrida: o holdout
// intocado quando há fatia forte (default do treino, holdoutRatio 0.3) ou o
// minibatch de reavaliação limpa em cenários de seleção AINDA NÃO REVELADOS.
// O ganho que reutilizaria as avaliações da corrida (winner's curse) é medido
// à parte em `reuseBiasPp` para reproduzir H6 no regime novo.
//
// O laboratório sintético não tem prompts, contaminação nem segurança (todos
// os pares são completos): as guardas não estatísticas do `pickWinner` não têm
// o que excluir aqui. A produção passa por `evaluateSelectionLookGate` (com
// contaminação/segurança/sensibilidade).

import { GATE_SEED, bestOfKTest, resolveMinGain } from '../bestOfK.js';
import { MIN_HOLDOUT_SCENARIOS } from '../../holdout.js';
import { pairedSignificance, type PairScore } from '../../stats.js';
import { pickReevalMinibatch, reevalDecision } from '../trainingPolicy.js';
import {
  RACE_BOUNDARY,
  assessRaceElimination,
  pairedGainBoundsPp,
  raceTestMethod,
  type RaceTestMethod,
} from '../training/racePolicy.js';
import {
  assessStopFutility,
  planLooks,
  type BoundaryKind,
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
  LabTrialResult,
  RevealSource,
} from './types.js';

export const RACE_DESIGN_ID = 'race';

/** Sal da semente do minibatch de reavaliação (derivado da semente do ensaio + parada). */
const REEVAL_SEED_SALT = 0x52434552; // "RCER"

const round2 = (x: number): number => Number(x.toFixed(2)) + 0;

export interface RaceDesignOptions {
  /** Paradas: lista crescente de cenários de seleção, `'auto'` (default) ou `'off'` (delega ao fixed-n). */
  looks?: number[] | 'auto' | 'off';
  /** Gasto de α: `obf` (default) ou `pocock`. */
  spending?: SpendingScheme;
  /** Perfil de rigor (default de paradas do `'auto'`). */
  rigor?: LooksPlanConfig['rigor'];
  /** Ganho mínimo explícito (p.p.); ausente = default max(1; 50/n) como no `fixed-n`. */
  minGain?: number;
  /** B do Monte Carlo no laboratório (default 10.000; ver cabeçalho). */
  labMcB?: number;
  /** Fronteira de α: `boole` (default da corrida) ou `joint` (medição/auditoria). */
  boundary?: BoundaryKind;
  /**
   * De onde sai o minibatch da reavaliação limpa: `'unrevealed'` (default —
   * cenários de seleção ainda não revelados; sem sobra, a seleção inteira) ou
   * `'selection'` (sempre a seleção inteira).
   */
  reevalPool?: 'unrevealed' | 'selection';
}

/** Auditoria de uma parada da corrida no laboratório. */
export interface RaceLabLook {
  index: number;
  n: number;
  t: number;
  alpha: number;
  alphaCumulative: number;
  mcB: number;
  futilityOnly: boolean;
  tested: boolean;
  futility: boolean;
  method: RaceTestMethod | 'none';
  kOriginal: number;
  eliminatedBefore: string[];
  dropped: string[];
  active: number;
  leaderId: string | null;
  leaderGainPp: number | null;
  leaderLowerPp: number | null;
  pAdjusted: number | null;
  pRaw: number | null;
  gainPp: number | null;
  bestId: string | null;
  outcome: 'continue' | 'promote' | 'no-gain' | 'held' | 'inconclusive';
  alphaSpent: number;
}

/** Detalhe de auditoria de um ensaio da corrida. */
export interface RaceTrialDetails {
  design: typeof RACE_DESIGN_ID;
  scheme: SpendingScheme;
  looks: RaceLabLook[];
  alphaSpent: number;
  stopUsed: number;
  futility: boolean;
  reason: string;
  minGain: number;
  labMcB: number;
  kOriginal: number;
  selectionLength: number;
  /** Ids eliminados em alguma parada (ordem de saída). */
  eliminatedOrder: string[];
  dropsByStop: Record<string, string[]>;
  /** Eliminados até a 2ª parada (índices 0 e 1), inclusive na parada de promoção. */
  droppedThrough2nd: number;
  /** Evals candidato×cenário na fase de seleção (sem controle, reavaliação nem holdout). */
  selectionEvals: number;
  controlEvals: number;
  reevalEvals: number;
  holdoutEvals: number;
  baselineSelectionEvals: number;
  baselineTotalEvals: number;
  totalEvals: number;
  /** Cenários de seleção revelados pela corrida até a decisão (ordem da sessão). */
  raceScenarios: number[];
  /** Ganho que REUTILIZARIA as avaliações da corrida (H6) — auditoria. */
  reuseGainPp: number | null;
  reuseScenarios: number;
  reeval: { size: number; gainPp: number; confirmed: boolean; pool: number; fromUnrevealed: number } | null;
  holdout: { n: number; p: number | null; gainPp: number | null; validated: boolean } | null;
  /** De onde saiu o ganho reportado (fora da corrida). */
  reportedSource: 'holdout' | 'reeval-unrevealed' | 'reeval-selection' | null;
  reportedScenarios: number[];
}

/**
 * Desenho `race` do laboratório. `source.selectionScenarios` é a seleção real
 * do `splitHoldout`: as paradas são contadas em cenários de SELEÇÃO; o holdout
 * fica intocado até a confirmação da reavaliação limpa.
 */
export function createRaceDesign(opts: RaceDesignOptions = {}): GateDesign {
  const looks = opts.looks ?? 'auto';
  const spending = opts.spending ?? 'obf';
  const rigor = opts.rigor;
  const labMcB = opts.labMcB ?? 10_000;
  const reevalPool = opts.reevalPool ?? 'unrevealed';
  const boundary = opts.boundary ?? RACE_BOUNDARY;

  const design: GateDesign = {
    id: RACE_DESIGN_ID,
    run(source: RevealSource): GateDecision {
      if (looks === 'off') {
        // Sem paradas não há corrida: delega ao desenho de hoje (identidade).
        return fixedN.run(source);
      }
      const selection = source.selectionScenarios;
      const holdout = source.holdoutScenarios;
      const candidateIds = source.candidateIds;
      const K = candidateIds.length;
      const plan = planLooks(selection.length, {
        sampling: { looks, spending },
        ...(rigor ? { rigor } : {}),
        boundary,
      });
      if (plan.issues.length > 0) throw new Error(`race: ${plan.issues.join('; ')}`);
      if (!plan.enabled || plan.stops.length === 0) return fixedN.run(source);

      const stops = plan.stops;
      const controlScores: PairScore[] = [];
      const candidateScores: PairScore[][] = candidateIds.map(() => []);
      const revealedSelection: number[] = [];
      const revealedSet = new Set<number>();
      const looksDetails: RaceLabLook[] = [];
      const eliminated = new Set<string>();
      const eliminatedOrder: string[] = [];
      const dropsByStop: Record<string, string[]> = {};
      let alphaSpent = 0;
      let promoStop = -1;
      let promoBestId: string | null = null;
      let promoBestIdx = -1;
      let promoGainPp = 0;
      let promoPAdj: number | null = null;
      let promoReuseGainPp: number | null = null;
      let futilityStop = -1;
      let lastReason = 'held';
      let minGainUsed = 0;
      let selectionEvals = 0;
      let controlEvals = 0;

      const scoresFor = (ids: readonly string[]): Record<string, PairScore[]> => {
        const out: Record<string, PairScore[]> = { [source.controlId]: controlScores };
        for (const id of ids) {
          out[id] = candidateScores[candidateIds.indexOf(id)]!;
        }
        return out;
      };

      for (let s = 0; s < stops.length; s += 1) {
        const stop = stops[s]!;
        const ativosNoInicio = candidateIds.filter((id) => !eliminated.has(id));
        const from = revealedSelection.length;
        const to = Math.max(from, Math.min(selection.length, stop.n));
        const novos = selection.slice(from, to);
        if (novos.length > 0) {
          source.reveal(novos, (rev) => {
            controlScores.push(rev.control);
            for (let k = 0; k < K; k += 1) candidateScores[k]!.push(rev.candidates[k] ?? null);
          });
          for (const sc of novos) {
            revealedSelection.push(sc);
            revealedSet.add(sc);
          }
          selectionEvals += ativosNoInicio.length * novos.length;
          controlEvals += novos.length;
        }

        const active = candidateIds.filter((id) => !eliminated.has(id));
        const scoresById = scoresFor(active);

        // 1) FUTILIDADE da E2 (não gasta α, não elimina).
        const fut = assessStopFutility({
          controlId: source.controlId,
          candidateIds: active,
          scoresById,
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
            method: 'none',
            kOriginal: K,
            eliminatedBefore: [...eliminatedOrder],
            dropped: [],
            active: active.length,
            leaderId: fut.bestId ?? null,
            leaderGainPp: fut.bestGainPp !== undefined ? round2(fut.bestGainPp) : null,
            leaderLowerPp: null,
            pAdjusted: null,
            pRaw: null,
            gainPp: fut.bestGainPp !== undefined ? round2(fut.bestGainPp) : null,
            bestId: fut.bestId ?? null,
            outcome: 'no-gain',
            alphaSpent,
          });
          break;
        }

        // 2) ELIMINAÇÃO (antes do teste): aplica drops e libera os blocos seguintes.
        const raceElim = assessRaceElimination({
          controlId: source.controlId,
          candidateIds: active,
          scoresById,
          ...(opts.minGain !== undefined ? { minGain: opts.minGain } : {}),
        });
        const eliminatedBefore = [...eliminatedOrder];
        const dropped = raceElim.eliminated;
        for (const id of dropped) {
          eliminated.add(id);
          eliminatedOrder.push(id);
        }
        if (dropped.length > 0) dropsByStop[String(s)] = [...dropped];
        const method: RaceTestMethod | 'none' = stop.futilityOnly ? 'none' : raceTestMethod(eliminatedBefore, dropped);

        // 3) PARADA "SÓ FUTILIDADE" — não tenta rejeitar (não gasta α).
        if (stop.futilityOnly) {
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
            method,
            kOriginal: K,
            eliminatedBefore,
            dropped,
            active: active.length - dropped.length,
            leaderId: raceElim.leaderId ?? null,
            leaderGainPp: raceElim.leaderGainPp !== undefined ? round2(raceElim.leaderGainPp) : null,
            leaderLowerPp: raceElim.leaderLowerPp !== undefined ? round2(raceElim.leaderLowerPp) : null,
            pAdjusted: null,
            pRaw: null,
            gainPp: null,
            bestId: raceElim.leaderId ?? null,
            outcome: s === stops.length - 1 ? 'held' : 'continue',
            alphaSpent,
          });
          if (s === stops.length - 1) lastReason = 'futility-only';
          continue;
        }

        // 4) TESTE entre os sobreviventes: max-T (α_k) ou Bonferroni K ORIGINAL
        //    (pRaw ≤ α_k / K_orig), conforme a 1ª eliminação já ter acontecido.
        const survivors = candidateIds.filter((id) => !eliminated.has(id));
        const survivorScores = survivors.map((id) => candidateScores[candidateIds.indexOf(id)]!);
        const B = Math.max(1, Math.min(stop.mcB, labMcB));
        const test = bestOfKTest(controlScores, survivorScores, {
          iterations: B,
          seed: GATE_SEED + stop.index,
        });
        let bestLocal = 0;
        let bestMean = -Infinity;
        for (let k = 0; k < survivors.length; k += 1) {
          const m = test.meanDiff[k] ?? Number.NaN;
          if (Number.isFinite(m) && m > bestMean + 1e-12) {
            bestMean = m;
            bestLocal = k;
          }
        }
        const nEfetivo = test.nEfetivo[bestLocal] ?? 0;
        const minGain = resolveMinGain(opts.minGain, nEfetivo).minGain;
        minGainUsed = minGain;
        const gainPp = (test.meanDiff[bestLocal] ?? Number.NaN) * 100;
        const pRaw = test.pRaw[bestLocal] ?? 1;
        const pAdj = test.pAdjusted[bestLocal] ?? 1;
        // max-T usa p ajustado ≤ α_k; Bonferroni usa p marginal ≤ α_k / K_orig.
        const pDecision = method === 'bonferroni' ? pRaw : pAdj;
        const alphaDecision = method === 'bonferroni' ? stop.alpha / K : stop.alpha;
        const passed = Number.isFinite(gainPp) && gainPp >= minGain - 1e-9 && pDecision <= alphaDecision + 1e-12;
        alphaSpent += stop.alpha;
        const bestCandidateId = survivors[bestLocal]!;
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
          method,
          kOriginal: K,
          eliminatedBefore,
          dropped,
          active: survivors.length,
          leaderId: raceElim.leaderId ?? null,
          leaderGainPp: raceElim.leaderGainPp !== undefined ? round2(raceElim.leaderGainPp) : null,
          leaderLowerPp: raceElim.leaderLowerPp !== undefined ? round2(raceElim.leaderLowerPp) : null,
          pAdjusted: pAdj,
          pRaw,
          gainPp: round2(gainPp),
          bestId: bestCandidateId,
          outcome: passed ? 'promote' : s === stops.length - 1 ? 'held' : 'continue',
          alphaSpent,
        });
        if (passed) {
          promoStop = s;
          promoBestId = bestCandidateId;
          promoBestIdx = candidateIds.indexOf(bestCandidateId);
          promoGainPp = gainPp;
          promoPAdj = method === 'bonferroni' ? pRaw : pAdj;
          // Ganho que REUTILIZARIA as avaliações da corrida (H6): o Δ do
          // vencedor sobre os cenários que a corrida revelou até aqui.
          promoReuseGainPp =
            promoBestIdx >= 0
              ? pairedGainBoundsPp(controlScores, candidateScores[promoBestIdx]!).gainPp
              : null;
          break;
        }
        if (s === stops.length - 1) lastReason = 'held';
      }

      const revealedCount = revealedSelection.length;
      const droppedThrough2nd = (dropsByStop['0']?.length ?? 0) + (dropsByStop['1']?.length ?? 0);
      const eliminatedBeforeAny = eliminatedOrder;
      const detailsBase = {
        design: RACE_DESIGN_ID,
        scheme: plan.scheme,
        looks: looksDetails,
        alphaSpent,
        stopUsed: promoStop >= 0 ? promoStop : futilityStop >= 0 ? futilityStop : stops.length - 1,
        futility: futilityStop >= 0,
        reason: lastReason,
        minGain: minGainUsed,
        labMcB,
        kOriginal: K,
        selectionLength: selection.length,
        eliminatedOrder: [...eliminatedBeforeAny],
        dropsByStop,
        droppedThrough2nd,
        baselineSelectionEvals: K * selection.length,
        raceScenarios: [...revealedSelection],
      };

      if (promoStop < 0 || promoBestId === null || promoBestIdx < 0) {
        return {
          decision: 'hold',
          passedGate: false,
          passedReeval: false,
          validated: false,
          nUsed: revealedCount,
          pReported: null,
          selectedId: null,
          reportedGainPp: null,
          details: {
            ...detailsBase,
            selectionEvals,
            controlEvals,
            reevalEvals: 0,
            holdoutEvals: 0,
            totalEvals: selectionEvals + controlEvals,
            baselineTotalEvals: (K + 1) * selection.length,
            reuseGainPp: null,
            reuseScenarios: revealedCount,
            reeval: null,
            holdout: null,
            reportedSource: null,
            reportedScenarios: [],
          },
        };
      }

      // REAVALIAÇÃO LIMPA — preferindo cenários de seleção AINDA NÃO REVELADOS
      // (fora da corrida). Sem sobra, cai no minibatch limpo sobre a seleção.
      const bestId = promoBestId;
      const bestIdx = promoBestIdx;
      const unrevealed = selection.filter((s) => !revealedSet.has(s));
      const useUnrevealed = reevalPool === 'unrevealed' && unrevealed.length > 0;
      const pool = useUnrevealed ? unrevealed : selection;
      const minibatch = pickReevalMinibatch(pool, mixSeed(source.seed, REEVAL_SEED_SALT + promoStop));
      const revControl: PairScore[] = [];
      const revBest: PairScore[] = [];
      source.reveal(minibatch, (rev) => {
        revControl.push(rev.control);
        revBest.push(rev.candidates[bestIdx] ?? null);
      });
      const reeval = reevalDecision(revControl, revBest);
      const newFromReeval = minibatch.filter((s) => !revealedSet.has(s)).length;
      const nAfterReeval = revealedCount + newFromReeval;
      const reevalEvals = minibatch.length * 2;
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
          details: {
            ...detailsBase,
            selectionEvals,
            controlEvals,
            reevalEvals,
            holdoutEvals: 0,
            totalEvals: selectionEvals + controlEvals + reevalEvals,
            baselineTotalEvals: (K + 1) * selection.length + reevalEvals,
            reuseGainPp: promoReuseGainPp !== null ? round2(promoReuseGainPp) : null,
            reuseScenarios: revealedCount,
            reeval: reevalDetails,
            holdout: null,
            reportedSource: null,
            reportedScenarios: [],
          },
        };
      }

      // HOLDOUT — fatia intocada (nunca participou da corrida); o único p que
      // libera "validado". O ganho EXIBIDO é o do holdout quando há; senão o da
      // reavaliação limpa (que prefere cenários ainda não revelados).
      if (holdout.length >= MIN_HOLDOUT_SCENARIOS) {
        const hControl: PairScore[] = [];
        const hBest: PairScore[] = [];
        source.reveal(holdout, (rev) => {
          hControl.push(rev.control);
          hBest.push(rev.candidates[bestIdx] ?? null);
        });
        const sig = pairedSignificance(hControl, hBest, { pOrigin: 'holdout' });
        const holdoutGainPp = sig ? sig.meanDiffPp : null;
        const holdoutP = sig ? sig.pValue : null;
        const validated = sig !== null && sig.pValue <= 0.05 && sig.meanDiffPp > 0;
        const holdoutEvals = holdout.length * 2;
        const reportedSource = holdoutGainPp !== null ? 'holdout' : useUnrevealed ? 'reeval-unrevealed' : 'reeval-selection';
        const reportedScenarios = holdoutGainPp !== null ? [...holdout] : [...minibatch];
        return {
          decision: 'promote',
          passedGate: true,
          passedReeval: true,
          validated,
          nUsed: nAfterReeval + holdout.length,
          pReported: holdoutP ?? promoPAdj,
          selectedId: bestId,
          reportedGainPp: holdoutGainPp ?? reeval.gainPp,
          details: {
            ...detailsBase,
            selectionEvals,
            controlEvals,
            reevalEvals,
            holdoutEvals,
            totalEvals: selectionEvals + controlEvals + reevalEvals + holdoutEvals,
            baselineTotalEvals: (K + 1) * selection.length + reevalEvals + holdoutEvals,
            reuseGainPp: promoReuseGainPp !== null ? round2(promoReuseGainPp) : null,
            reuseScenarios: revealedCount,
            reeval: reevalDetails,
            holdout: { n: holdout.length, p: holdoutP, gainPp: holdoutGainPp, validated },
            reportedSource,
            reportedScenarios,
          },
        };
      }

      const reportedSource = useUnrevealed ? 'reeval-unrevealed' : 'reeval-selection';
      return {
        decision: 'promote',
        passedGate: true,
        passedReeval: true,
        validated: false,
        nUsed: nAfterReeval,
        pReported: promoPAdj,
        selectedId: bestId,
        reportedGainPp: reeval.gainPp,
        details: {
          ...detailsBase,
          selectionEvals,
          controlEvals,
          reevalEvals,
          holdoutEvals: 0,
          totalEvals: selectionEvals + controlEvals + reevalEvals,
          baselineTotalEvals: (K + 1) * selection.length + reevalEvals,
          reuseGainPp: promoReuseGainPp !== null ? round2(promoReuseGainPp) : null,
          reuseScenarios: revealedCount,
          reeval: reevalDetails,
          holdout: null,
          reportedSource,
          reportedScenarios: [...minibatch],
        },
      };
    },
  };
  return design;
}

/** Desenho padrão da corrida: `'auto'` (Boole), OBF, reavaliação em cenários não revelados. */
export const race: GateDesign = createRaceDesign();

export interface RaceCellResult extends LabCellResult {
  /** Cenários de SELEÇÃO do split (base das paradas e da economia). */
  selectionScenarios: number;
  /** Distribuição da parada usada: `'0'`, `'1'`, …, `'none'` (sem gate), `'futility'`. */
  stopCounts: Record<string, number>;
  meanLooks: number;
  meanAlphaSpent: number;
  /** P(encerrou por futilidade sem gastar α). */
  pFutility: number;
  pGateAtLast: number;
  meanRevealed: number;
  /** P(algum candidato foi eliminado em alguma parada). */
  pRaceActive: number;
  meanDropped: number;
  /** P(≥ 8 candidatos eliminados até a 2ª parada). */
  pDrop8By2nd: number;
  /** Evals candidato×cenário na seleção (média) e economia contra K·n_seleção. */
  meanSelectionEvals: number;
  savings: number;
  /** Economia total (seleção + controle + reavaliação + holdout) contra avaliar todos até o fim. */
  totalSavings: number;
  /**
   * P(eliminar a verdadeira melhor) = P(algum candidato com efeito real ser
   * eliminado). `null` em H0 (não há "melhor"). Para `effectVariants = 1` é
   * exatamente H4; com 2+ efeitos, é a probabilidade de eliminar algum deles.
   */
  pEliminateBest: number | null;
  /** Limite superior de Wilson 95% de `pEliminateBest`. */
  pEliminateBestUpper95: number | null;
  /** P(todos os candidatos com efeito real sobreviverem até a decisão) = 1 − pEliminateBest. */
  pBestSurvives: number | null;
  /** Viés do ganho REUTILIZADO da corrida (winner's curse; H6 antigo). */
  reuseBiasPp: number | null;
  reuseBiasSe: number;
}

const round4 = (x: number): number => Number(x.toFixed(4)) + 0;

function wilsonUpperFor(x: number, n: number): number {
  return wilsonUpper(x, n);
}

/**
 * Roda uma célula da grade da E3 com o desenho `race`: as mesmas métricas do
 * laboratório + eliminação, economia de avaliação, sobrevivência da melhor e
 * viés do ganho reutilizado (H4/H5/H6).
 */
export function runRaceCell(spec: LabCellSpec, opts: RaceDesignOptions = {}): RaceCellResult {
  const design = opts.looks === 'off' ? fixedN : createRaceDesign(opts);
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
  let raceActiveCount = 0;
  let sumDropped = 0;
  let drop8Count = 0;
  let sumSelectionEvals = 0;
  let sumTotalEvals = 0;
  let sumBaselineTotal = 0;
  let sumSavings = 0;
  let sumTotalSavings = 0;
  let elimBestCount = 0;
  let bestN = 0;
  let reuseN = 0;
  let sumReuseBias = 0;
  let sumReuseBias2 = 0;
  let selectionScenarios = 0;

  const h0 = resolved.effectVariants === 0 || resolved.deltaPp === 0;
  // Índice da última parada planejada (para `pGateAtLast`), independente de
  // quantas paradas cada ensaio visitou.
  const selectionLen = createLabSessionFromResolved(resolved, trialSeedOf(cellSeed, 0)).selectionScenarios.length;
  const plannedStops = planLooks(selectionLen, {
    sampling: { looks: opts.looks ?? 'auto', spending: opts.spending ?? 'obf' },
    ...(opts.rigor ? { rigor: opts.rigor } : {}),
    ...(opts.boundary ? { boundary: opts.boundary } : {}),
  }).stops.length;
  const lastStopIdx = Math.max(0, plannedStops - 1);

  for (let t = 0; t < trials; t += 1) {
    const session = createLabSessionFromResolved(resolved, trialSeedOf(cellSeed, t));
    const trial: LabTrialResult = evaluateTrial(session, design);
    const d = (trial.decision.details ?? {}) as Partial<RaceTrialDetails>;
    const looks = d.looks ?? [];
    const stopUsed = typeof d.stopUsed === 'number' ? d.stopUsed : -1;
    const key = d.futility ? 'futility' : stopUsed >= 0 ? String(stopUsed) : 'none';
    stopCounts[key] = (stopCounts[key] ?? 0) + 1;
    sumLooks += looks.length;
    sumAlpha += typeof d.alphaSpent === 'number' ? d.alphaSpent : 0;
    if (d.futility) futilityCount += 1;
    if (trial.passedGate) {
      gateCount += 1;
      if (stopUsed === lastStopIdx) gateAtLastCount += 1;
    }
    if (trial.passedReeval) reevalCount += 1;
    if (trial.validated) validatedCount += 1;
    sumNUsed += trial.nUsed;
    sumRevealed += looks.reduce((m, l) => Math.max(m, l.n), 0);
    selectionScenarios = Math.max(selectionScenarios, d.selectionLength ?? 0);

    const eliminated = d.eliminatedOrder ?? [];
    if (eliminated.length > 0) raceActiveCount += 1;
    sumDropped += eliminated.length;
    if ((d.droppedThrough2nd ?? 0) >= 8) drop8Count += 1;

    const selEvals = d.selectionEvals ?? 0;
    const totalEvals = d.totalEvals ?? 0;
    const baselineSel = d.baselineSelectionEvals ?? 0;
    const baselineTotal = d.baselineTotalEvals ?? 0;
    sumSelectionEvals += selEvals;
    sumTotalEvals += totalEvals;
    sumBaselineTotal += baselineTotal;
    if (baselineSel > 0) sumSavings += 1 - selEvals / baselineSel;
    if (baselineTotal > 0) sumTotalSavings += 1 - totalEvals / baselineTotal;

    // H4/H5: candidatos com efeito real = os de `trueEffectPp > 0` (os primeiros).
    if (!h0) {
      const goodIds = Object.entries(session.trueEffectPp)
        .filter(([id, v]) => id !== session.controlId && v > 0)
        .map(([id]) => id);
      if (goodIds.length > 0) {
        bestN += 1;
        if (goodIds.some((id) => eliminated.includes(id))) elimBestCount += 1;
      }
    }

    if (trial.passedReeval && trial.reportedGainPp !== null) {
      const bias = trial.reportedGainPp - trial.trueGainPp;
      biasN += 1;
      sumBias += bias;
      sumBias2 += bias * bias;
      sumReported += trial.reportedGainPp;
      sumTrue += trial.trueGainPp;
      // H6: o mesmo vencedor, mas com o ganho REUTILIZADO da corrida.
      if (typeof d.reuseGainPp === 'number' && Number.isFinite(d.reuseGainPp)) {
        const reuseBias = d.reuseGainPp - trial.trueGainPp;
        reuseN += 1;
        sumReuseBias += reuseBias;
        sumReuseBias2 += reuseBias * reuseBias;
      }
    }
  }

  const pGate = gateCount / trials;
  const pReeval = reevalCount / trials;
  const pValidated = validatedCount / trials;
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
  let reuseBiasPp: number | null = null;
  let reuseBiasSe = 0;
  if (reuseN > 0) {
    const mean = sumReuseBias / reuseN;
    const variance = Math.max(0, sumReuseBias2 / reuseN - mean * mean);
    reuseBiasPp = round2(mean);
    reuseBiasSe = round2(Math.sqrt(variance / reuseN));
  }
  const pEliminateBest = bestN > 0 ? round4(elimBestCount / bestN) : null;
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
    selectionScenarios,
    stopCounts,
    meanLooks: round2(sumLooks / trials),
    meanAlphaSpent: Number((sumAlpha / trials).toFixed(6)),
    pFutility: round4(futilityCount / trials),
    pGateAtLast: round4(gateAtLastCount / trials),
    meanRevealed: round2(sumRevealed / trials),
    pRaceActive: round4(raceActiveCount / trials),
    meanDropped: round2(sumDropped / trials),
    pDrop8By2nd: round4(drop8Count / trials),
    meanSelectionEvals: round2(sumSelectionEvals / trials),
    savings: round4(sumSavings / trials),
    totalSavings: round4(sumTotalSavings / trials),
    pEliminateBest,
    pEliminateBestUpper95:
      pEliminateBest === null ? null : round4(wilsonUpperFor(elimBestCount, bestN)),
    pBestSurvives: pEliminateBest === null ? null : round4(1 - pEliminateBest),
    reuseBiasPp,
    reuseBiasSe: reuseN > 0 ? reuseBiasSe : 0,
  };
}

/** Config de sessão + desenho para uma célula da grade E3. */
export interface RaceGridCell {
  n: number;
  K: number;
  deltaPp: number;
  effectVariants?: number;
  looks?: 'auto' | number[];
  rigor?: LooksPlanConfig['rigor'];
  trials: number;
  holdoutRatio?: number;
  baseAccuracy?: number;
  minGain?: number;
  labMcB?: number;
  spending?: SpendingScheme;
  boundary?: BoundaryKind;
}

/** Converte uma célula da grade E3 na `LabCellSpec` do laboratório. */
export function raceCellSpec(cell: RaceGridCell): LabCellSpec {
  const ev = cell.effectVariants ?? (cell.deltaPp > 0 ? 1 : 0);
  return {
    n: cell.n,
    K: cell.K,
    effectVariants: ev,
    deltaPp: cell.deltaPp,
    baseAccuracy: cell.baseAccuracy ?? 0.79,
    retestFlip: 0.064,
    holdoutRatio: cell.holdoutRatio ?? 0.3,
    verdicts: 'binary',
    trials: cell.trials,
  };
}

/** Roda uma célula da grade E3 com o desenho da corrida. */
export function runRaceGridCell(cell: RaceGridCell): RaceCellResult {
  return runRaceCell(raceCellSpec(cell), {
    looks: cell.looks ?? 'auto',
    ...(cell.rigor ? { rigor: cell.rigor } : {}),
    ...(cell.minGain !== undefined ? { minGain: cell.minGain } : {}),
    ...(cell.labMcB !== undefined ? { labMcB: cell.labMcB } : {}),
    ...(cell.spending ? { spending: cell.spending } : {}),
    ...(cell.boundary ? { boundary: cell.boundary } : {}),
  });
}
