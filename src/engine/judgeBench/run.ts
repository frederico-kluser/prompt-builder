// BANCO DO JUIZ — execução (`judge bench run`): passa cada caso pelo caminho
// REAL do juiz (`buildDecisionJudgeSpec` + `decide` + bandas + cascata ao
// painel LLM, via `judgeStageReferenceDecision`). Nada de prompt paralelo.
//
// Puro no sentido de não tocar fs/rede diretamente: o gateway é o padrão
// (`decide`/`chatCompletion`), o ledger e o sinal vêm do CLI. Dinheiro no papel
// `judge` (decisão e painel); `BudgetExceeded`/`RunCancelled` SOBEM como
// controle (nunca viram célula/nota inventada).
//
// O que se grava por caso: veredito DECLARADO, banda, veredito FINAL e custo.
// O que se agrega: acerto, matriz de confusão (ouro × final), cobertura por
// banda e taxa de escalada.

import { isControlSignal, type BudgetLedger } from '../../budget.js';
import { judgeStageReferenceDecision } from '../../decisionJudge.js';
import type { CompetitorResponse, Contestant, DecisionJudgeBand, DecisionJudgeConfig, VerdictSource } from '../../types.js';
import {
  VERDICT_ORDER,
  type ConfusionMatrix,
  type JudgeBenchBandStats,
  type JudgeBenchCase,
  type JudgeBenchCaseResult,
  type JudgeBenchMetrics,
  type JudgeBenchRunSpec,
  type JudgeBenchVerdict,
} from './types.js';
import { decisionJudgeConfigOf, stageFromBenchCase } from './spec.js';

const BENCH_CONTESTANT_ID = 'bench-candidate';
const BENCH_CONTESTANT: Contestant = { id: BENCH_CONTESTANT_ID, label: 'candidato', modelId: 'judge-bench' };

const BANDS: readonly DecisionJudgeBand[] = ['auto', 'hitl', 'abstain', 'failed'];

function r4(v: number): number {
  return Math.round(v * 10_000) / 10_000;
}

function emptyConfusion(): ConfusionMatrix {
  const out = {} as ConfusionMatrix;
  for (const gold of VERDICT_ORDER) {
    out[gold] = { resolve: 0, parcial: 0, nao: 0 };
  }
  return out;
}

function benchResponse(text: string): CompetitorResponse {
  return {
    contestantId: BENCH_CONTESTANT_ID,
    modelId: 'judge-bench',
    text,
    latencyMs: 0,
    tokensIn: 0,
    tokensOut: 0,
    costUsd: 0,
    status: 'ok',
  };
}

/** Agrega as células: acerto, matriz de confusão, cobertura por banda e escalada. */
export function computeJudgeBenchMetrics(cells: readonly JudgeBenchCaseResult[]): JudgeBenchMetrics {
  const total = cells.length;
  const bandOf = (c: JudgeBenchCaseResult): DecisionJudgeBand => c.band ?? 'failed';

  const scored = cells.filter((c) => c.final !== null);
  const correct = scored.filter((c) => c.final === c.gold).length;
  const declaredScored = cells.filter((c) => c.declared !== null);
  const declaredCorrect = declaredScored.filter((c) => c.declared === c.gold).length;

  const confusion = emptyConfusion();
  const declaredConfusion = emptyConfusion();
  for (const c of cells) {
    if (c.final !== null) confusion[c.gold][c.final] += 1;
    if (c.declared !== null) declaredConfusion[c.gold][c.declared] += 1;
  }

  const bandCoverage: Record<DecisionJudgeBand, number> = { auto: 0, hitl: 0, abstain: 0, failed: 0 };
  for (const c of cells) bandCoverage[bandOf(c)] += 1;

  const bandRates = {} as Record<DecisionJudgeBand, number>;
  const byBand = {} as Record<DecisionJudgeBand, JudgeBenchBandStats>;
  for (const band of BANDS) {
    const inBand = cells.filter((c) => bandOf(c) === band);
    const inScored = inBand.filter((c) => c.final !== null);
    const inCorrect = inScored.filter((c) => c.final === c.gold).length;
    bandRates[band] = total > 0 ? r4(inBand.length / total) : 0;
    byBand[band] = {
      n: inBand.length,
      scored: inScored.length,
      correct: inCorrect,
      accuracy: inScored.length > 0 ? r4(inCorrect / inScored.length) : null,
    };
  }

  const needed = cells.filter((c) => bandOf(c) !== 'auto').length;
  const toPanel = cells.filter((c) => c.escalated !== null).length;
  const rate = total > 0 ? r4(needed / total) : 0;
  return {
    cases: total,
    scored: scored.length,
    correct,
    accuracy: scored.length > 0 ? r4(correct / scored.length) : null,
    accuracyOverAll: total > 0 ? r4(correct / total) : null,
    declared: {
      scored: declaredScored.length,
      correct: declaredCorrect,
      accuracy: declaredScored.length > 0 ? r4(declaredCorrect / declaredScored.length) : null,
    },
    confusion,
    declaredConfusion,
    bandCoverage,
    bandRates,
    byBand,
    escalation: {
      needed,
      rate,
      toPanel,
      panelRate: total > 0 ? r4(toPanel / total) : 0,
      failed: bandCoverage.failed,
    },
    escalationRate: rate,
  };
}

export interface RunJudgeBenchParams {
  cases: readonly JudgeBenchCase[];
  apiKey: string;
  identity: JudgeBenchRunSpec;
  rootLedger: BudgetLedger;
  /**
   * J5/J7 (aditivo): configuração do juiz de decisão a usar (spec versionada,
   * bandas, júri). Ausente = `decisionJudgeConfigOf(identity)`, exatamente como
   * antes. O caminho do juiz é o MESMO (`judgeStageReferenceDecision`).
   */
  decisionJudge?: DecisionJudgeConfig;
  signal?: AbortSignal;
  timeoutMs?: number;
}

export interface RunJudgeBenchResult {
  cells: JudgeBenchCaseResult[];
  metrics: JudgeBenchMetrics;
  cost: {
    role: 'judge';
    totalUsd: number;
    pendingUsd: number;
    byRole: Record<string, { calls: number; usd: number; tokensIn: number; tokensOut: number }>;
  };
  warnings: string[];
}

function plainByRole(ledger: BudgetLedger): Record<string, { calls: number; usd: number; tokensIn: number; tokensOut: number }> {
  const out: Record<string, { calls: number; usd: number; tokensIn: number; tokensOut: number }> = {};
  for (const [role, entry] of Object.entries(ledger.byRole)) {
    if (!entry || entry.calls === 0) continue;
    out[role] = { calls: entry.calls, usd: entry.usd, tokensIn: entry.tokensIn, tokensOut: entry.tokensOut };
  }
  return out;
}

/**
 * Roda todos os casos pelo caminho real do juiz, em paralelo (quem limita a
 * vazão é o limitador global do gateway). Cada caso tem um ledger filho para
 * o custo por célula; o pai agrega o total no papel `judge`.
 */
export async function runJudgeBench(params: RunJudgeBenchParams): Promise<RunJudgeBenchResult> {
  const { cases, identity, rootLedger } = params;
  const panel = identity.cascade ? identity.judgeModelIds : [];
  const decisionJudge = params.decisionJudge ?? decisionJudgeConfigOf(identity);
  const internal = new AbortController();
  const signal = params.signal ? AbortSignal.any([params.signal, internal.signal]) : internal.signal;
  const warnings: string[] = [];

  const tasks = cases.map(async (c): Promise<JudgeBenchCaseResult> => {
    const parsed = stageFromBenchCase(c);
    if (!parsed.ok) {
      throw new Error(`caso "${c.id}": ${parsed.message}`);
    }
    const caseLedger = rootLedger.fork();
    try {
      const res = await judgeStageReferenceDecision({
        stage: parsed.stage,
        responses: [benchResponse(parsed.candidate)],
        contestants: [BENCH_CONTESTANT],
        judgeModelIds: panel,
        apiKey: params.apiKey,
        decisionJudge,
        ctx: { signal, sink: caseLedger },
        ...(params.timeoutMs ? { timeoutMs: params.timeoutMs } : {}),
      });
      const cell = res.decisionByContestant?.[BENCH_CONTESTANT_ID];
      const declared = cell?.verdict ?? null;
      const final = res.verdictByContestant?.[BENCH_CONTESTANT_ID] ?? null;
      const source = (res.verdictSourceByContestant?.[BENCH_CONTESTANT_ID] ?? null) as VerdictSource | null;
      const error = res.verdictErrorByContestant?.[BENCH_CONTESTANT_ID] ?? null;
      if (!cell) {
        warnings.push(`caso "${c.id}": o caminho do juiz não produziu célula de decisão.`);
      }
      const judgeRole = caseLedger.byRole.judge;
      const gold = c.expected.verdict;
      return {
        caseId: c.id,
        scenarioId: c.scenarioId,
        layer: c.layer,
        origin: c.origin,
        gold,
        declared,
        band: cell?.band ?? null,
        final,
        source,
        escalated: cell?.escalated ?? null,
        correctDeclared: declared !== null ? declared === gold : null,
        correctFinal: final !== null ? final === gold : null,
        ...(cell?.criteria ? { criteria: cell.criteria } : {}),
        ...(cell?.probabilities ? { probabilities: cell.probabilities } : {}),
        ...(cell?.confidence !== undefined ? { confidence: cell.confidence } : {}),
        ...(cell?.motivo ? { motivo: cell.motivo } : {}),
        error,
        costUsd: typeof judgeRole?.usd === 'number' ? judgeRole.usd : 0,
        requests: typeof judgeRole?.calls === 'number' ? judgeRole.calls : 0,
      };
    } catch (err) {
      // Controle (orçamento/cancelamento) NUNCA vira célula: aborta o resto e sobe.
      if (isControlSignal(err)) {
        if (!internal.signal.aborted) internal.abort(err);
        throw err;
      }
      throw err;
    }
  });

  const cells = await Promise.all(tasks);
  const metrics = computeJudgeBenchMetrics(cells);
  return {
    cells,
    metrics,
    cost: {
      role: 'judge',
      totalUsd: rootLedger.spentUsd,
      pendingUsd: rootLedger.pendingUsd,
      byRole: plainByRole(rootLedger),
    },
    warnings: [...new Set(warnings)].sort(),
  };
}

export { BANDS as JUDGE_BENCH_BANDS };
export type { JudgeBenchVerdict };
