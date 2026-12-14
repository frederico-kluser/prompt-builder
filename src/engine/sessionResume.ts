// D6 — RETOMADA DE SESSÃO DE TREINO (lógica pura, compartilhada Node × SPA × CLI × MCP).
//
// A sessão de treino vive de um record (`sessions/<id>.json` / IndexedDB) e de
// runs filhas (uma por iteração + reavaliação + holdout). Até a D6, uma queda,
// um Ctrl-C ou o teto de orçamento obrigavam a recomeçar do zero: a fatia de
// holdout, a paciência, o pool Pareto e o cache de vereditos viviam só em
// memória. Agora o record carrega `resumeState` (`session-resume@1`), gravado
// no início, ao fim de cada iteração e depois de cada parada/bloco.
//
// Este módulo é a POLÍTICA da retomada (sem I/O): quem pode retomar, por que
// não, qual é o teto da continuação e qual é a impressão digital do contrato
// do juiz que não pode mudar entre o início da sessão e a retomada.

import { decisionJudgeContractText } from '../decisionJudge.js';
import { canonicalJson, sha256Hex } from './hash.js';
import type { SessionRecord, SessionResumeInfo, SessionResumeState, TrainingConfig } from '../types.js';

/** Formato do estado de retomada gravado no record da sessão. */
export const SESSION_RESUME_FORMAT = 'session-resume@1' as const;

/** Códigos estáveis das recusas de retomada (CLI/MCP/SPA citam o mesmo). */
export type SessionResumeRefusalCode =
  | 'session.completed'
  | 'session.resume_unsupported'
  | 'session.judge_contract_changed'
  | 'session.running'
  | 'session.not_resumable';

export interface SessionResumeRefusal {
  code: SessionResumeRefusalCode;
  message: string;
  hint: string;
}

/** Recorte do record que a política lê (Node e web). */
export interface ResumableSessionLike {
  id: string;
  status: string;
  config: object;
  stoppedReason?: string;
  resumeState?: Partial<SessionResumeState> | null;
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null;

/**
 * Impressão digital do CONTRATO DO JUIZ da sessão: qualquer campo que muda
 * quem/qual modelo julga ou como o veredito é decidido. Gravada no início da
 * sessão; se a retomada recalcular outra, recusa — retomar com outro contrato
 * misturaria iterações julgadas por juízes diferentes.
 */
export function judgeContractFingerprint(cfg: Partial<TrainingConfig>): string {
  let decisionContract: string;
  try {
    decisionContract = decisionJudgeContractText(cfg.decisionJudge as never);
  } catch {
    decisionContract = canonicalJson(cfg.decisionJudge ?? null);
  }
  let decisionResolved: unknown = cfg.decisionJudge ?? null;
  try {
    decisionResolved = cfg.decisionJudge
      ? {
          // O texto acima já cobre spec/modelo/bandas/política/júri; aqui fica
          // o restante declarado (ex.: `rubricQuestions`, `shadow`) para que
          // trocar a configuração do juiz também mude o fingerprint.
          ...(cfg.decisionJudge as unknown as Record<string, unknown>),
        }
      : null;
  } catch {
    decisionResolved = null;
  }
  const payload = {
    v: 1,
    judgeEngine: cfg.judgeEngine === 'llm' ? 'llm' : 'decision',
    judgeModelIds: Array.isArray(cfg.judgeModelIds) ? [...cfg.judgeModelIds] : [],
    judgePasses: cfg.judgePasses ?? null,
    judgeCascade: cfg.judgeCascade ?? null,
    decisionContract,
    decisionResolved,
    referenceModelId: cfg.referenceModelId ?? null,
    referenceJudging: cfg.referenceJudging ?? null,
    secondReferenceModelId: cfg.secondReferenceModelId ?? null,
    validateReferences: cfg.validateReferences ?? null,
    auditable: cfg.auditable ?? null,
    reasoning: cfg.reasoning ?? null,
    agent: cfg.agent ?? null,
    compliance: cfg.compliance ?? null,
    piiMode: cfg.piiMode ?? null,
  };
  return sha256Hex(canonicalJson(payload));
}

/** Estado de retomada bem formado? (formato certo + campos mínimos coerentes) */
export function sessionResumeStateValid(state: unknown): state is SessionResumeState {
  if (!isObj(state)) return false;
  if (state.format !== SESSION_RESUME_FORMAT) return false;
  if (typeof state.iteration !== 'number' || !Number.isInteger(state.iteration) || state.iteration < 0) return false;
  if (typeof state.iterations !== 'number' || !Number.isInteger(state.iterations) || state.iterations <= 0) return false;
  if (state.phase !== 'loop' && state.phase !== 'iteration' && state.phase !== 'holdout' && state.phase !== 'finalizing') {
    return false;
  }
  if (!Array.isArray(state.pool) || !Array.isArray(state.holdoutStages) || !Array.isArray(state.runIds)) return false;
  if (!isObj(state.usoPai)) return false;
  const current = state.current as unknown;
  if (current !== undefined && (!isObj(current) || typeof current.runId !== 'string')) return false;
  const reeval = state.reeval as unknown;
  if (reeval !== undefined && (!isObj(reeval) || typeof reeval.runId !== 'string')) return false;
  const holdout = state.holdout as unknown;
  if (holdout !== undefined && (!isObj(holdout) || typeof holdout.runId !== 'string')) return false;
  return true;
}

/**
 * Por que a sessão NÃO pode ser retomada (`null` = pode). Ordem:
 *   1. concluída (`finished`/`inconclusive`) → recusa sempre;
 *   2. formato antigo/sem estado (ou estado corrompido) → recusa com a orientação
 *      de rodar o treino de novo;
 *   3. contrato do juiz mudou desde o início → recusa;
 *   4. `running` → recusa (quem chama adquire a trava ANTES e devolve
 *      `session.locked` para a 2ª retomada simultânea);
 *   5. qualquer status fora de `aborted`/`error` → recusa.
 */
export function sessionResumeRefusal(
  record: ResumableSessionLike,
  opts: { currentJudgeContract?: string } = {},
): SessionResumeRefusal | null {
  const status = String(record.status ?? '');
  if (status === 'finished' || status === 'inconclusive') {
    return {
      code: 'session.completed',
      message: `A sessão ${record.id} já terminou (${status}) — não há o que retomar.`,
      hint: 'Leia o resultado com `prompt-builder sessions show <id> --json`; para experimentar de novo, rode um `train` novo.',
    };
  }
  if (!sessionResumeStateValid(record.resumeState)) {
    return {
      code: 'session.resume_unsupported',
      message:
        `A sessão ${record.id} foi gravada no formato antigo (sem estado de retomada) — ela não pode ser retomada com segurança. ` +
        'Rode o treino de novo para gerar uma sessão retomável.',
      hint: 'Rode `prompt-builder train ...` de novo; o estado de retomada é gravado a partir desta versão.',
    };
  }
  const state = record.resumeState as SessionResumeState;
  const atual = opts.currentJudgeContract ?? judgeContractFingerprint(record.config as Partial<TrainingConfig>);
  if (typeof state.judgeContract !== 'string' || state.judgeContract !== atual) {
    return {
      code: 'session.judge_contract_changed',
      message:
        'O contrato do juiz mudou desde o início da sessão — retomada recusada para não misturar vereditos de contratos diferentes.',
      hint: 'Rode um treino novo com o contrato atual; a sessão antiga não pode ser retomada com outro juiz.',
    };
  }
  if (status === 'running') {
    return {
      code: 'session.running',
      message: `A sessão ${record.id} ainda está em execução — aguarde terminar (ou cancele) antes de retomar.`,
      hint: 'Veja `prompt-builder runs status <sessionId>`; se o processo dono morreu, a varredura de órfãs marca a sessão como interrompida.',
    };
  }
  if (status !== 'aborted' && status !== 'error') {
    return {
      code: 'session.not_resumable',
      message: `A sessão ${record.id} está com status "${status}" — só sessões interrompidas, canceladas, sem orçamento ou com erro podem ser retomadas.`,
      hint: 'Leia a sessão com `prompt-builder sessions show <id> --json`.',
    };
  }
  return null;
}

/** `true` quando a sessão pode ser retomada (a mesma regra da CLI/MCP/SPA). */
export function canResumeSession(record: ResumableSessionLike): boolean {
  return sessionResumeRefusal(record) === null;
}

/** Teto da CONTINUAÇÃO: `--budget` explícito ou o que sobrou do teto original. */
export function sessionResumeBudgetUsd(
  record: Pick<SessionRecord, 'config' | 'totalCostUsd' | 'costLedger'>,
  override?: number,
): number | undefined {
  if (typeof override === 'number' && Number.isFinite(override) && override >= 0) return override;
  const total = record.config?.budgetUsd;
  if (typeof total !== 'number' || !Number.isFinite(total)) return undefined;
  const prior = typeof record.totalCostUsd === 'number' && Number.isFinite(record.totalCostUsd) ? record.totalCostUsd : 0;
  const pending =
    typeof record.costLedger?.pendingUsd === 'number' && Number.isFinite(record.costLedger.pendingUsd)
      ? record.costLedger.pendingUsd
      : 0;
  return Math.max(0, total - prior - pending);
}

/**
 * Carimbo da retomada. `priorSpentUsd` já soma o gasto gravado das tentativas
 * anteriores (inclusive o desta tentativa que morreu antes de gravar, quando o
 * chamador conseguiu reconciliar pelo journal); `totalBudgetUsd` é o teto
 * exibido no record (gasto anterior + continuação).
 */
export function sessionResumeInfoFor(
  prev: ResumableSessionLike & { totalCostUsd?: number; costLedger?: { pendingUsd?: number }; resume?: SessionResumeInfo },
  input: { priorSpentUsd: number; priorPendingUsd: number; budgetUsd?: number; totalBudgetUsd?: number },
  now: string = new Date().toISOString(),
): SessionResumeInfo {
  return {
    attempt: (prev.resume && Number.isFinite(prev.resume.attempt) ? prev.resume.attempt : 1) + 1,
    resumedAt: now,
    priorSpentUsd: input.priorSpentUsd,
    priorPendingUsd: input.priorPendingUsd,
    ...(input.budgetUsd !== undefined ? { budgetUsd: input.budgetUsd } : {}),
    ...(input.totalBudgetUsd !== undefined ? { totalBudgetUsd: input.totalBudgetUsd } : {}),
    previousStatus: String(prev.status),
    ...(prev.stoppedReason ? { previousStoppedReason: prev.stoppedReason } : {}),
  };
}
