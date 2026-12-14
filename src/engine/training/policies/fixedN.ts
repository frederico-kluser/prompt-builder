// F4 — POLÍTICA `fixed-n`: embrulha o fluxo ATUAL como um bloco único.
//
// Plano: UM bloco com todas as etapas da run de seleção (nada de parada
// antecipada). Decisão: na fase `final` (run completa, depois das finais e dos
// agregados), roda o MESMO `pickWinner` de hoje (visão de seleção + guardas de
// contaminação/segurança) e devolve `promote` com o candidato/gate ou `stop`
// quando o gate segura. A reavaliação limpa (minibatch de treino) é disparada
// pelo trainer ao receber `promote` — como antes.
//
// Não muda comportamento: com `fixed-n`, o record e os eventos são idênticos
// aos de antes da costura (teste dourado em `test/trainer-seams.test.ts`).

import { evaluateSelectionGate, type SelectionGateResult } from '../selection.js';
import type {
  SelectionDecision,
  SelectionEvidence,
  SelectionPlan,
  SelectionPlanInput,
  SelectionPolicy,
} from '../types.js';

export const FIXED_N_POLICY_ID = 'fixed-n';

/** Plano `fixed-n`: um bloco com todas as etapas (`stageCount` 0 => plano vazio). */
export function planFixedN(stageCount: number): SelectionPlan {
  if (!Number.isInteger(stageCount) || stageCount <= 0) return { blocks: [] };
  return { blocks: [Array.from({ length: stageCount }, (_, i) => i)] };
}

/** Decide a promoção de uma iteração `fixed-n` (só a fase `final` decide). */
export function decideFixedN(evidence: SelectionEvidence): SelectionDecision {
  if (evidence.phase === 'block') {
    // Bloco único: não há bloco seguinte para continuar/parar — a decisão é a
    // da run completa (`phase: 'final'`), depois das finais/duelos.
    return { action: 'continue' };
  }
  return decidePromotionFromGate(runFixedNGate(evidence), evidence);
}

/** Roda o gate `fixed-n` sobre a evidência final (exposto para testes/auditoria). */
export function runFixedNGate(evidence: SelectionEvidence): SelectionGateResult {
  return evaluateSelectionGate({
    stages: evidence.stages,
    contestants: evidence.contestants,
    iteration: evidence.iteration,
    controlId: evidence.controlId,
    config: evidence.config,
    pinnedStages: evidence.pinnedStages,
    holdoutStages: evidence.holdoutStages,
    minGain: evidence.minGain,
    contractsActive: evidence.contractsActive,
  });
}

/** Traduz o resultado de `pickWinner` na `SelectionDecision` da costura. */
export function decidePromotionFromGate(
  result: SelectionGateResult,
  evidence: Pick<SelectionEvidence, 'controlId'>,
): SelectionDecision {
  const pick = result.pick;
  const common = {
    controlId: evidence.controlId,
    gain: pick.gain,
    ...(pick.best ? { bestId: pick.best.id } : {}),
    ...(pick.gate ? { gate: pick.gate } : {}),
  };
  if (pick.isWinner && pick.best) {
    return { action: 'promote', candidateId: pick.best.id, ...common };
  }
  return {
    action: 'stop',
    ...common,
    reason: pick.gate?.decision === 'inconclusive' ? 'inconclusive' : 'held',
  };
}

export const fixedNPolicy: SelectionPolicy = {
  id: FIXED_N_POLICY_ID,
  plan: (input: SelectionPlanInput): SelectionPlan => planFixedN(input.stageCount),
  decide: decideFixedN,
};
