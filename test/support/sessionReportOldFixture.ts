// Fixture de uma sessão de treino GRAVADA EM 2026-11 (formato anterior às
// trilhas D/E/J do roadmap): sem `plan`/`outcome` (E1), sem `looks`/`pRequired`/
// `pinned` no holdout (D4), sem `judgeAudit`/`spec`/`policy`/`panel` (J3/J6/J7/J8),
// sem `ppi` (E5), sem `candidateSource`/`candidateMeta` (P1/P2), sem `expected`
// nos cenários (D5) e sem `repeatsPlan` (E4).
//
// É a "sessão de 2026-11" do cenário 5 da V3: o relatório dela tem de continuar
// IDÊNTICO ao de antes (sem nenhum bloco novo, sem chave `undefined`, sem zero
// inventado). Os dois goldens (`test/fixtures/session-report-2026-11.golden.*`)
// foram gravados ANTES das mudanças da V3.
import type { CompetitorResponse, RunRecord, SessionRecord, StageRecord, Verdict } from '../../src/types.js';

export const OLD_ORIG = 'Você é um atendente. Responda com base no contexto.';
export const OLD_CHAMP =
  'Você é um atendente sênior.\nResponda com base no contexto.\nCite a política quando houver.';
export const OLD_SAVED_AT = '2026-11-18T14:00:00.000Z';
export const OLD_FINISHED_AT = '2026-11-18T14:06:40.000Z';

interface CallSpec {
  cost: number;
  tin: number;
  tout: number;
  lat: number;
}

export const CHEAP: CallSpec = { cost: 0.001, tin: 400, tout: 200, lat: 1000 };
export const PRICY: CallSpec = { cost: 0.0013, tin: 520, tout: 210, lat: 1200 };

function resp(contestantId: string, c: CallSpec): CompetitorResponse {
  return {
    contestantId,
    modelId: 'fake/a',
    text: 'ok',
    latencyMs: c.lat,
    tokensIn: c.tin,
    tokensOut: c.tout,
    costUsd: c.cost,
    status: 'ok',
  } as unknown as CompetitorResponse;
}

export function oldStage(
  index: number,
  calls: Record<string, CallSpec>,
  verdicts: Record<string, Verdict>,
  question: string,
): StageRecord {
  return {
    index,
    spec: { question, productContext: 'ctx', maxTokens: 200, reference: 'ref' },
    responses: Object.entries(calls).map(([id, c]) => resp(id, c)),
    referenceJudge: {
      verdictByContestant: verdicts,
      explanationByContestant: {},
      judgeModelId: 'fake/judge-1',
    },
    startedAt: OLD_SAVED_AT,
  } as unknown as StageRecord;
}

export function oldRun(
  id: string,
  iteration: number,
  contestants: { id: string; label?: string; techniqueId?: string }[],
  stages: StageRecord[],
  totalCostUsd: number,
): RunRecord {
  return {
    id,
    status: 'finished',
    mode: 'variation',
    config: {
      mode: 'variation',
      theme: 'suporte ao cliente (legado 2026-11)',
      stages: stages.length,
      datagenModelId: 'fake/gen-v1',
      judgeModelIds: ['fake/judge-1'],
      contestantModelId: 'fake/a',
      referenceJudging: true,
      judgeEngine: 'decision',
      basePrompt: OLD_ORIG,
    },
    contestants: contestants.map((c) => ({ modelId: 'fake/a', label: c.id, ...c })),
    stages,
    scoreboard: {},
    totalCostUsd,
    startedAt: OLD_SAVED_AT,
    finishedAt: OLD_FINISHED_AT,
    sessionId: 'sess-2026-11-18-old',
    iteration,
    // Diagnóstico de juiz do formato ANTIGO (IMPL-049/IMPL-052): contrato,
    // auditoria entre runs e verbosidade. Sem `spec` (J3), `policy` (J7),
    // `judgeAudit` (J8) nem `panel` (J6) — o bloco de juiz da V3 não pode
    // aparecer por causa deles.
    judgeDiagnostics: {
      contract: { hash: 'a'.repeat(64), modelIds: ['fake/judge-1'], pinnedAt: OLD_SAVED_AT },
      contractAudit: {
        changed: false,
        line: 'juiz: fake/judge-1 (mesmo contrato desde a última run)',
        detail: `juiz: fake/judge-1 (mesmo contrato desde a última run) · contrato ${'a'.repeat(12)}`,
      },
      verbosity: { n: 0, r: 0, biased: false, warning: '' },
    },
  } as unknown as RunRecord;
}

/** 14 cenários de seleção (r0/r1) e 10 de holdout (rh). */
export function old202611Fixture(): { session: SessionRecord; runs: RunRecord[] } {
  // r0: original 25 p.p. (7 parcial + 7 nao), v0 78,57 (8 resolve + 6 parcial),
  // v1 92,86 (12 resolve + 2 parcial).
  const r0 = oldRun(
    'run-2026-11-18-it0',
    0,
    [
      { id: 'original', label: 'Original' },
      { id: 'v0', techniqueId: 'cot' },
      { id: 'v1', label: 'Persona sênior', techniqueId: 'persona' },
    ],
    Array.from({ length: 14 }, (_, i) =>
      oldStage(
        i,
        { original: CHEAP, v0: CHEAP, v1: PRICY },
        {
          original: i < 7 ? 'parcial' : 'nao',
          v0: i < 8 ? 'resolve' : 'parcial',
          v1: i < 12 ? 'resolve' : 'parcial',
        },
        `pergunta de seleção ${i}`,
      ),
    ),
    0.31,
  );
  // r1: carry 92,86 (12 resolve + 2 parcial), w0 71,43 (6 resolve + 8 parcial).
  const r1 = oldRun(
    'run-2026-11-18-it1',
    1,
    [
      { id: 'carry', label: 'Carry' },
      { id: 'w0', techniqueId: 'format' },
    ],
    Array.from({ length: 14 }, (_, i) =>
      oldStage(
        i,
        { carry: PRICY, w0: CHEAP },
        {
          carry: i < 12 ? 'resolve' : 'parcial',
          w0: i < 6 ? 'resolve' : 'parcial',
        },
        `pergunta de seleção ${i}`,
      ),
    ),
    0.24,
  );
  // Re-avaliação limpa do ciclo 1: minibatch de 5 cenários, Δ +40.
  const rr0 = oldRun(
    'run-2026-11-18-reeval',
    0,
    [{ id: 'original' }, { id: 'v1' }],
    Array.from({ length: 5 }, (_, i) =>
      oldStage(
        i,
        { original: CHEAP, v1: PRICY },
        { original: i < 2 ? 'parcial' : 'nao', v1: 'resolve' },
        `pergunta de re-avaliação ${i}`,
      ),
    ),
    0.05,
  );
  // rh: holdout de 10 cenários. controle 50 (4 resolve + 2 parcial + 4 nao),
  // campeão 85 (7 resolve + 3 parcial) → Δ +35; 6 positivos, 4 empates.
  const rh = oldRun(
    'run-2026-11-18-holdout',
    2,
    [{ id: 'holdout-control' }, { id: 'holdout-champion' }],
    Array.from({ length: 10 }, (_, i) =>
      oldStage(
        100 + i,
        { 'holdout-control': CHEAP, 'holdout-champion': PRICY },
        {
          'holdout-control': i < 4 ? 'resolve' : i < 6 ? 'parcial' : 'nao',
          'holdout-champion': i < 7 ? 'resolve' : 'parcial',
        },
        `pergunta de holdout ${i}`,
      ),
    ),
    0.16,
  );

  const session = {
    id: 'sess-2026-11-18-old',
    status: 'finished',
    config: {
      mode: 'training',
      theme: 'suporte ao cliente (legado 2026-11)',
      stages: 24,
      iterations: 2,
      holdoutRatio: 0.3,
      minGain: 5,
      datagenModelId: 'fake/gen-v1',
      judgeModelIds: ['fake/judge-1'],
      contestantModelId: 'fake/a',
      basePrompt: OLD_ORIG,
      referenceJudging: true,
      judgeEngine: 'decision',
    },
    runIds: ['run-2026-11-18-it0', 'run-2026-11-18-it1', 'run-2026-11-18-holdout'],
    reevalRunIds: ['run-2026-11-18-reeval'],
    bestPromptByIteration: [
      {
        iteration: 0,
        runId: 'run-2026-11-18-it0',
        winnerContestantId: 'v1',
        systemPrompt: OLD_CHAMP,
        score: 3,
        gate: {
          controlId: 'original',
          bestId: 'v1',
          minGain: 5,
          minGainSource: 'config',
          gainPp: 67.86,
          gainCorrectedPp: 60.1,
          pairing: {
            n: 14,
            nEfetivo: 14,
            excludedPairs: 0,
            completeness: 1,
            controlMeanPp: 25,
            championMeanPp: 92.86,
            meanDiffPp: 67.86,
          },
          test: {
            method: 'max-t',
            enumeration: 'exact',
            permutations: 8,
            alpha: 0.05,
            k: 2,
            nScenarios: 14,
            pAdjusted: 0.0078,
            pRaw: 0.0039,
            byContestant: {},
          },
          decision: 'promoted',
          reeval: {
            runId: 'run-2026-11-18-reeval',
            candidateId: 'v1',
            controlId: 'original',
            size: 5,
            poolSize: 14,
            pairing: { n: 5, nEfetivo: 5, excludedPairs: 0, completeness: 1 },
            gainPp: 40,
            confirmed: true,
          },
        },
      },
      {
        iteration: 1,
        runId: 'run-2026-11-18-it1',
        winnerContestantId: 'carry',
        systemPrompt: OLD_CHAMP,
        score: 3,
        gate: {
          controlId: 'carry',
          bestId: 'w0',
          minGain: 5,
          minGainSource: 'config',
          gainPp: -21.43,
          gainCorrectedPp: -21.43,
          pairing: {
            n: 14,
            nEfetivo: 14,
            excludedPairs: 0,
            completeness: 1,
            controlMeanPp: 92.86,
            championMeanPp: 71.43,
            meanDiffPp: -21.43,
          },
          test: {
            method: 'max-t',
            enumeration: 'exact',
            permutations: 2,
            alpha: 0.05,
            k: 1,
            nScenarios: 14,
            pAdjusted: 1,
            pRaw: 1,
            byContestant: {},
          },
          decision: 'held',
          heldBy: ['min-gain', 'significance'],
        },
      },
    ],
    holdout: {
      n: 10,
      controlScore: 50,
      championScore: 85,
      gain: 35,
      regressed: false,
      nEfetivo: 10,
      excludedPairs: 0,
      completeness: 1,
    },
    significance: {
      n: 10,
      meanDiffPp: 35,
      ci95Pp: [12.5, 60],
      pValue: 0.015625,
      pValueTwoSided: 0.03125,
      nEfetivo: 10,
      nNonZero: 6,
      pMinUnilateral: 0.015625,
      excludedPairs: 0,
      completeness: 1,
      method: 'exact',
      ciMethod: 'exact',
      signTest: { positive: 6, negative: 0, pValue: 0.015625, pValueTwoSided: 0.03125 },
      pOrigin: 'holdout',
    },
    pairing: {
      source: 'holdout',
      controlId: 'holdout-control',
      championId: 'holdout-champion',
      n: 10,
      nEfetivo: 10,
      excludedPairs: 0,
      completeness: 1,
      controlMeanPp: 50,
      championMeanPp: 85,
      meanDiffPp: 35,
    },
    totalCostUsd: 0.76,
    budgetUsd: 3,
    costByRole: {
      competitor: { calls: 92, usd: 0.22, tokensIn: 38000, tokensOut: 19000 },
      judge: { calls: 74, usd: 0.31, tokensIn: 31000, tokensOut: 8000 },
      rewriter: { calls: 9, usd: 0.18, tokensIn: 9000, tokensOut: 3000 },
      datagen: { calls: 4, usd: 0.05, tokensIn: 2000, tokensOut: 3000 },
    },
    costAccuracy: { exact: 179, estimated: 0, unknown: 0 },
    costLedger: {
      spentUsd: 0.76,
      committedUsd: 0,
      pendingUsd: 0,
      pendingCalls: 0,
      conservativeUsd: 0,
      conservativeCalls: 0,
    },
    judgeDrift: false,
    startedAt: OLD_SAVED_AT,
    finishedAt: OLD_FINISHED_AT,
  } as unknown as SessionRecord;

  return { session, runs: [r0, r1, rr0, rh] };
}
