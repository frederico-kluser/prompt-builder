// Decisões de SESSÃO em texto (CLI, UI, handoff e relatório leem a MESMA frase).
//
// Módulo puro (sem node:*, sem I/O): o web importa direto de src/engine/ — não
// é uma terceira cópia. A entrada é ESTRUTURAL (subconjunto do SessionRecord),
// para servir aos dois motores (o do web aceita `stoppedReason: 'orphan'`) e a
// records antigos, gravados antes de `holdoutSkipReason`/`reevalRunIds`.
//
// - `holdoutSkipReasonOf`: POR QUE a sessão ficou sem holdout (web-code#8,
//   cli#9) — gravado pelo trainer; em record antigo, derivado dos campos que
//   já existiam (o caminho do piso nunca grava `stoppedReason`).
// - `sessionConfirmationText`: a palavra "validado" só com holdout forte que
//   rodou E confirmou (IMPL-050) — o texto antigo ignorava regressão e p.
// - `convergenceReasonText`: o motivo da convergência (IMPL-051), platão vs
//   paciência, com o mesmo texto no CLI e na UI.
// - `reevalRunIdsOf`: as runs de re-avaliação limpa (web-code#18), fora de
//   `runIds` de propósito.
// - `sessionRecommendationOf`: o veredito de recomendação com recusa honesta
//   (IMPL-046) — o MESMO objeto em `sessions show`/`winner` e na TrainingView,
//   com os braços rotulados (nunca o id interno `holdout-control`).
// - `sessionOutcomeOf`/`sessionOutcomeText` (E1): sessão SEM promoção com
//   plano de rigor e ganho-alvo. P(validar) planejada ≥ 80% ⇒ "sem ganho
//   detectável acima de X pp (poder 80%)" (`outcome: 'no-detectable-gain'`);
//   abaixo de 80% ⇒ "sem poder para concluir", com quanto dado faltaria.
//   Sem plano/alvo, nada muda (undefined — o texto de `main`).

import {
  holdoutConfirmationText,
  holdoutStrength,
  type HoldoutOutcome,
} from '../holdout.js';
import {
  recommendationFromStored,
  reportPValue,
  significanceOrigin,
  type RecommendationDecision,
  type SignificanceWithOrigin,
} from '../stats.js';
import type { HoldoutSkipReason, RigorPlan, SessionOutcome } from '../types.js';
import { TRAINING_PATIENCE } from './trainingPolicy.js';

/** Poder-alvo do desfecho "sem ganho detectável" (ROADMAP §3/§7 E1). */
export const SESSION_OUTCOME_POWER = 0.8;

/** O que as decisões de sessão leem do SessionRecord (subconjunto estrutural). */
export interface SessionDecisionInput {
  holdout?: {
    n: number;
    gain: number;
    regressed: boolean;
    /** D4 — consultas ao holdout, p exigido (strict) e reuso. */
    looks?: number;
    reused?: boolean;
    pRequired?: number;
    maxLooks?: number;
    strict?: boolean;
  } | null;
  holdoutSkipped?: boolean;
  holdoutSkipReason?: HoldoutSkipReason;
  stoppedReason?: string | null;
  budgetExhausted?: boolean;
  significance?: SignificanceWithOrigin | null;
  pairing?: { source: 'holdout' | 'training'; controlId?: string; championId?: string } | null;
  /** E1 — plano de rigor resolvido (ausente em sessões sem `rigor`). */
  plan?: RigorPlan | null;
  /** E1 — desfecho gravado pelo treinador (tem prioridade sobre a derivação). */
  outcome?: SessionOutcome | null;
  /** true/false quando o chamador sabe se houve promoção; ausente = deriva do gate. */
  promoted?: boolean;
  /** E1 — iterações gravadas; `gate.decision === 'promoted'` indica promoção. */
  bestPromptByIteration?: readonly { gate?: { decision?: string } }[];
}

/**
 * Por que a sessão ficou sem resultado de holdout. O motivo GRAVADO pelo
 * trainer vence; em record antigo (sem o campo) deriva: parada por
 * orçamento/cancelamento grava `stoppedReason`/`budgetExhausted`, e o caminho
 * do piso de 10 cenários nunca grava — `holdoutSkipped` sem parada é seleção
 * pequena demais. Com `holdout` presente não há o que explicar (`undefined`).
 */
export function holdoutSkipReasonOf(s: SessionDecisionInput): HoldoutSkipReason | undefined {
  if (s.holdoutSkipReason) return s.holdoutSkipReason;
  if (s.holdout) return undefined;
  if (!s.holdoutSkipped) return undefined;
  if (s.stoppedReason === 'budget' || s.budgetExhausted) return 'budget';
  if (s.stoppedReason) return 'cancelled';
  return 'min-scenarios';
}

/**
 * Origem do p gravado. Sessões entre o IMPL-001 e o IMPL-050 não gravavam
 * `pOrigin`, mas o pareamento final dizia de onde o teste veio — o p exato
 * (com `pValueTwoSided`) de um pareamento `holdout` É do holdout.
 */
function pOriginOf(s: SessionDecisionInput): HoldoutOutcome['pOrigin'] {
  const sig = s.significance;
  if (!sig) return 'sem p';
  if (sig.pOrigin) return sig.pOrigin;
  if (s.pairing?.source === 'holdout' && reportPValue(sig).kind === 'two-sided') return 'holdout';
  return significanceOrigin(sig);
}

/**
 * Texto de confirmação do campeão contra sobreajuste (IMPL-050) — o que
 * `sessions show`/`sessions winner` e a UI mostram. "validado" SÓ quando o
 * holdout é forte (n ≥ 10), rodou, não regrediu e o p unilateral DO HOLDOUT
 * ficou ≤ 0,05; sem holdout, a frase traz o MOTIVO (nunca "orçamento" por
 * padrão).
 */
export function sessionConfirmationText(s: SessionDecisionInput): string {
  if (s.holdout) {
    const sig = s.significance;
    return holdoutConfirmationText(s.holdout.n, {
      strength: holdoutStrength(s.holdout.n),
      // D4 — strict exige p ≤ 0,05/maxLooks; acima de maxLooks é holdout
      // reusado. Ausentes (record antigo) = comportamento de hoje (α=0,05).
      ...(s.holdout.pRequired !== undefined ? { pRequired: s.holdout.pRequired } : {}),
      ...(s.holdout.reused !== undefined ? { reused: s.holdout.reused } : {}),
      ...(s.holdout.looks !== undefined ? { looks: s.holdout.looks } : {}),
      ...(s.holdout.maxLooks !== undefined ? { maxLooks: s.holdout.maxLooks } : {}),
      outcome: {
        regressed: s.holdout.regressed,
        gainPp: s.holdout.gain,
        pValue: sig ? sig.pValue : null,
        pOrigin: pOriginOf(s),
      },
    });
  }
  return holdoutConfirmationText(0, {
    skipped: Boolean(s.holdoutSkipped),
    strength: 'nenhum',
    skipReason: holdoutSkipReasonOf(s),
  });
}

/**
 * Rótulo legível de um braço do pareamento final (IMPL-046). Os ids são
 * internos do trainer (`holdout-control`, `carry`, …) e vazavam no texto do
 * veredito ("recomendo manter holdout-control"). O candidato é sempre o
 * campeão da sessão; o controle é a régua do pareamento.
 */
export function pairingArmLabel(role: 'control' | 'candidate', id?: string): string {
  if (role === 'candidate') return 'campeão';
  switch (id) {
    case 'holdout-control':
      return 'controle (base)';
    case 'original':
      return 'original';
    case 'carry':
      return 'campeão anterior';
    case undefined:
    case '':
      return 'controle';
    default:
      return id;
  }
}

/**
 * Veredito de recomendação da sessão (IMPL-046, R-11a:REC-4) — o objeto
 * ESTÁVEL de `recommendationFromStored` sobre a significância gravada, com os
 * braços rotulados por `pairingArmLabel`. É a MESMA chamada no CLI
 * (`sessions show`/`sessions winner`) e na tela de Treino: a recusa honesta
 * ("empate técnico … rode N=…") sai igual nas duas. `null` = sem significância
 * gravada (menos de 5 pares) — quem chama mostra o "amostra insuficiente".
 */
export function sessionRecommendationOf(s: SessionDecisionInput): RecommendationDecision | null {
  return recommendationFromStored(s.significance, {
    labels: {
      candidate: pairingArmLabel('candidate', s.pairing?.championId),
      control: pairingArmLabel('control', s.pairing?.controlId),
    },
  });
}

/**
 * Motivo da convergência (IMPL-051) em PT-BR — platão (IC95 do ganho abaixo
 * de minGain) ou paciência (N iterações seguidas sem promoção).
 */
export function convergenceReasonText(reason: 'patience' | 'plateau' | undefined, patience?: number): string {
  if (reason === 'plateau') return 'platão — IC95 do ganho abaixo de minGain';
  if (reason === 'patience') {
    // Sem `patience` no config vale o default do laço (o mesmo do trainer).
    const p = typeof patience === 'number' && patience > 0 ? Math.floor(patience) : TRAINING_PATIENCE;
    return `paciência — ${p} iteraç${p === 1 ? 'ão' : 'ões'} seguida${p === 1 ? '' : 's'} sem promoção`;
  }
  return 'motivo não registrado';
}

/**
 * Runs de re-avaliação limpa da sessão (web-code#18): a lista gravada
 * (`reevalRunIds`) ∪ os ids que ficaram no gate de cada iteração — records
 * antigos só têm os do gate. Sem repetição, na ordem em que apareceram.
 */
export function reevalRunIdsOf(s: {
  reevalRunIds?: readonly string[];
  bestPromptByIteration?: readonly { gate?: { reeval?: { runId?: string } } }[];
}): string[] {
  const ids = new Set<string>(s.reevalRunIds ?? []);
  for (const it of s.bestPromptByIteration ?? []) {
    const rid = it.gate?.reeval?.runId;
    if (rid) ids.add(rid);
  }
  return [...ids];
}

// ---------------------------------------------------------------------------
// E1 — resultado da sessão sem promoção com plano de rigor
// ---------------------------------------------------------------------------

/** `2` / `2,5` — p.p. em texto PT-BR (sem decimal desnecessário). */
function fmtPpOutcome(x: number): string {
  const r = Math.round(x * 10) / 10;
  return Number.isInteger(r) ? String(r) : r.toFixed(1).replace('.', ',');
}

const pctOutcome = (x: number): string => `${Math.round(x * 100)}%`;

/**
 * Desfecho de uma sessão SEM promoção quando havia plano de rigor com
 * ganho-alvo. O gravado (`outcome`) vence; em record sem o campo, deriva da
 * P(validar) planejada — mas NUNCA marca como "sem ganho" uma sessão que
 * promoveu (gate `decision: 'promoted'` ou `promoted: true`).
 */
export function sessionOutcomeOf(s: SessionDecisionInput): SessionOutcome | undefined {
  if (s.outcome === 'no-detectable-gain' || s.outcome === 'insufficient-power') return s.outcome;
  const plan = s.plan;
  if (!plan || plan.targetDeltaPp === null || plan.targetDeltaPp === undefined) return undefined;
  const p = plan.probability?.pValidated;
  if (typeof p !== 'number' || !Number.isFinite(p)) return undefined;
  if (s.promoted === true) return undefined;
  if (s.promoted === undefined) {
    const promoveu = (s.bestPromptByIteration ?? []).some((it) => it.gate?.decision === 'promoted');
    if (promoveu) return undefined;
  }
  return p >= SESSION_OUTCOME_POWER ? 'no-detectable-gain' : 'insufficient-power';
}

/**
 * Texto do desfecho (PT-BR, uma frase; CLI/UI/handoff leem a MESMA).
 *
 * - `no-detectable-gain`: "sem ganho detectável acima de X pp (poder 80%)";
 * - `insufficient-power`: "sem poder para concluir: ...; faltam N cenários
 *   (N=Y para 80% de poder)" — `Needed`/`n` vêm do plano (simulação F1).
 */
export function sessionOutcomeText(s: SessionDecisionInput): string | undefined {
  const outcome = sessionOutcomeOf(s);
  if (!outcome) return undefined;
  const plan = s.plan;
  const target = plan?.targetDeltaPp ?? null;
  const p = plan?.probability?.pValidated ?? null;
  const targetPower = plan?.probability?.targetPower ?? SESSION_OUTCOME_POWER;
  const needed = plan?.shortfall?.neededScenarios ?? plan?.probability?.neededScenarios ?? null;
  const n = plan?.scenarios?.total ?? plan?.probability?.n ?? null;
  const x = target !== null ? fmtPpOutcome(target) : '—';
  if (outcome === 'no-detectable-gain') {
    return `sem ganho detectável acima de ${x} pp (poder ${pctOutcome(targetPower)})`;
  }
  const partes: string[] = [
    p !== null ? `P(validar)=${pctOutcome(p)} para +${x} pp (abaixo de ${pctOutcome(targetPower)})` : `P(validar) abaixo de ${pctOutcome(targetPower)} para +${x} pp`,
  ];
  if (n !== null) partes.push(`com ${n} cenário(s)`);
  if (needed !== null) {
    partes.push(
      n !== null && needed > n
        ? `faltam ${needed - n} cenário(s) (N=${needed} para ${pctOutcome(targetPower)} de poder)`
        : `seriam necessários ${needed} cenário(s) para ${pctOutcome(targetPower)} de poder`,
    );
  } else {
    partes.push('nem com 5.000 cenários o alvo fica certificável');
  }
  return `sem poder para concluir: ${partes.join('; ')}`;
}
