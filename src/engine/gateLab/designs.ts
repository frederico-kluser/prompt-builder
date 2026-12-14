// Desenhos de gate do laboratório (F1 do ROADMAP).
//
// `fixed-n` é o desenho de HOJE, montado sobre o código real do motor:
// - gate: `pickWinner` (minGain default max(1; 50/n), max-T por troca de sinais
//   sobre as K variantes, com o ganho pareado e a sensibilidade do IMPL-005);
// - re-avaliação LIMPA: `pickReevalMinibatch` + `reevalDecision` num minibatch
//   de cenários de TREINO com respostas NOVAS (sem reaproveitar a seleção);
// - holdout: `splitHoldout` (fatia intocada, piso de 10) + `pairedSignificance`
//   unilateral a α=0,05, origem 'holdout' — o ÚNICO p que libera "validado".
//
// O desenho recebe as notas REVELADAS CENÁRIO A CENÁRIO pela `RevealSource` e
// devolve decisão, n usado e p reportado. Os desenhos da E2 (paradas
// sequenciais) e da E3 (corrida de candidatos) implementam a mesma interface.

import { HOLDOUT_ALPHA, MIN_HOLDOUT_SCENARIOS } from '../../holdout.js';
import { pickWinner, type RankEntry } from '../../rank.js';
import { pairedSignificance, type PairScore } from '../../stats.js';
import { pickReevalMinibatch, reevalDecision } from '../trainingPolicy.js';
import { mixSeed } from './primitives.js';
import type { GateDecision, GateDesign, RevealSource } from './types.js';

export const FIXED_N_DESIGN_ID = 'fixed-n';

/** Sal da semente do minibatch de re-avaliação (deriva da semente do ensaio). */
const REEVAL_SEED_SALT = 0x52454556;

/** Média dos scores observados (0–1) em pontos de judge-score (0–100), ignorando ausentes. */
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

/** Resumo do gate para `details` (auditoria; nunca usado nas métricas). */
function gateDetails(pick: ReturnType<typeof pickWinner>): Record<string, unknown> {
  const gate = pick.gate;
  if (!gate) return {};
  return {
    gatePAdjusted: gate.test?.pAdjusted ?? null,
    gatePValueRaw: gate.test?.pRaw ?? null,
    gateGainPp: gate.gainPp,
    gateGainCorrectedPp: gate.gainCorrectedPp ?? null,
    gateMinGain: gate.minGain,
    gateMinGainSource: gate.minGainSource,
    gateHeldBy: gate.heldBy ?? [],
    gateDecision: gate.decision,
    gateBestId: pick.best?.id ?? null,
    gateControlId: pick.control?.id ?? null,
  };
}

/**
 * Desenho de hoje (`fixed-n`): revela a seleção inteira cenário a cenário, roda
 * o gate; se passar, re-avalia em minibatch limpo; se confirmar, testa em
 * holdout intocado. Determinístico para a mesma sessão/semente.
 */
export const fixedN: GateDesign = {
  id: FIXED_N_DESIGN_ID,
  run(source: RevealSource): GateDecision {
    const selection = source.selectionScenarios;
    const candidates = source.candidateIds;
    const K = candidates.length;

    // 1) SELEÇÃO — notas reveladas cenário a cenário (uma execução nova).
    const controlScores: PairScore[] = [];
    const candidateScores: PairScore[][] = candidates.map(() => []);
    for (const scenario of selection) {
      source.reveal([scenario], (rev) => {
        controlScores.push(rev.control);
        for (let k = 0; k < K; k += 1) candidateScores[k].push(rev.candidates[k] ?? null);
      });
    }

    // 2) GATE — as MESMAS funções do trainer (pickWinner + scoresById).
    const entries: RankEntry[] = [
      {
        id: source.controlId,
        label: source.controlId,
        isControl: true,
        judgeScore: meanScorePp(controlScores),
        errored: 0,
        promptLen: 0,
      },
    ];
    candidates.forEach((id, k) => {
      entries.push({
        id,
        label: id,
        isControl: false,
        judgeScore: meanScorePp(candidateScores[k]),
        errored: 0,
        // Desempate determinístico por índice (como na simulação N1).
        promptLen: 100 + k,
      });
    });
    const scoresById: Record<string, PairScore[]> = { [source.controlId]: controlScores };
    candidates.forEach((id, k) => {
      scoresById[id] = candidateScores[k];
    });
    const pick = pickWinner(entries, { scoresById });
    const gateP = pick.gate?.test?.pAdjusted ?? null;
    const gatePassed = pick.isWinner && Boolean(pick.best);

    if (!gatePassed || !pick.best) {
      const inconclusive = pick.gate?.decision === 'inconclusive';
      return {
        decision: inconclusive ? 'inconclusive' : 'hold',
        passedGate: false,
        passedReeval: false,
        validated: false,
        nUsed: selection.length,
        pReported: gateP,
        selectedId: null,
        reportedGainPp: null,
        details: { ...gateDetails(pick), reevalSize: 0, reevalConfirmed: false },
      };
    }

    const bestIdx = candidates.indexOf(pick.best.id);
    const bestId = pick.best.id;

    // 3) RE-AVALIAÇÃO LIMPA — minibatch de TREINO com respostas NOVAS.
    const minibatch = pickReevalMinibatch(selection, mixSeed(source.seed, REEVAL_SEED_SALT));
    const reevalControl: PairScore[] = [];
    const reevalBest: PairScore[] = [];
    for (const scenario of minibatch) {
      source.reveal([scenario], (rev) => {
        reevalControl.push(rev.control);
        reevalBest.push(rev.candidates[bestIdx] ?? null);
      });
    }
    const reeval = reevalDecision(reevalControl, reevalBest);
    if (!reeval.confirmed) {
      return {
        decision: 'hold',
        passedGate: true,
        passedReeval: false,
        validated: false,
        nUsed: selection.length,
        pReported: gateP,
        selectedId: null,
        reportedGainPp: null,
        details: {
          ...gateDetails(pick),
          reevalSize: minibatch.length,
          reevalGainPp: reeval.gainPp,
          reevalConfirmed: false,
        },
      };
    }

    // 4) HOLDOUT — fatia intocada (splitHoldout); único p que valida.
    const holdout = source.holdoutScenarios;
    if (holdout.length >= MIN_HOLDOUT_SCENARIOS) {
      const hControl: PairScore[] = [];
      const hBest: PairScore[] = [];
      for (const scenario of holdout) {
        source.reveal([scenario], (rev) => {
          hControl.push(rev.control);
          hBest.push(rev.candidates[bestIdx] ?? null);
        });
      }
      const sig = pairedSignificance(hControl, hBest, { pOrigin: 'holdout' });
      const holdoutGainPp = sig ? sig.meanDiffPp : null;
      const holdoutP = sig ? sig.pValue : null;
      // "Validado" = holdout forte rodou, sem regressão e p unilateral ≤ α.
      const validated = sig !== null && sig.pValue <= HOLDOUT_ALPHA && sig.meanDiffPp > 0;
      return {
        decision: 'promote',
        passedGate: true,
        passedReeval: true,
        validated,
        nUsed: selection.length + holdout.length,
        pReported: holdoutP ?? gateP,
        selectedId: bestId,
        reportedGainPp: holdoutGainPp ?? reeval.gainPp,
        details: {
          ...gateDetails(pick),
          reevalSize: minibatch.length,
          reevalGainPp: reeval.gainPp,
          reevalConfirmed: true,
          holdoutN: holdout.length,
          holdoutP,
          holdoutGainPp,
          holdoutValidated: validated,
        },
      };
    }

    // Sem holdout forte (n < 20 / holdoutRatio 0): promove pelo gate+re-avaliação,
    // mas NUNCA "validado" (a palavra exige holdout intocado — IMPL-050).
    return {
      decision: 'promote',
      passedGate: true,
      passedReeval: true,
      validated: false,
      nUsed: selection.length,
      pReported: gateP,
      selectedId: bestId,
      reportedGainPp: reeval.gainPp,
      details: {
        ...gateDetails(pick),
        reevalSize: minibatch.length,
        reevalGainPp: reeval.gainPp,
        reevalConfirmed: true,
        holdoutN: 0,
        holdoutP: null,
        holdoutGainPp: null,
        holdoutValidated: false,
      },
    };
  },
};

/** Cria um desenho fixed-n (o objeto é stateless; a fábrica existe para extensão). */
export function createFixedNDesign(): GateDesign {
  return fixedN;
}
