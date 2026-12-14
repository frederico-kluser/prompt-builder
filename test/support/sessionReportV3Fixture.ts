// Fixtures da V3 (relatórios): cenários 1–4 + sessão completa com TODOS os
// blocos novos. Construídas à mão (sem rede), com números coerentes com o que
// as tasks donas gravam (E1/E2/E4/E5/J3/J6/J7/J8/D4/D5/P2).
import type {
  IterationLookRecord,
  JudgeAuditAggregate,
  JudgeAuditCell,
  JudgeAuditPolicy,
  JudgePolicyDiagnostics,
  PpiBlock,
  RigorPlan,
  RunRecord,
  SessionRecord,
  StageRecord,
  Verdict,
} from '../../src/types.js';
import { resolveRigor } from '../../src/engine/rigor.js';
import { aggregateShadowAudit, shadowStageAudit } from '../../src/engine/judgeShadow.js';
import { OLD_CHAMP, OLD_FINISHED_AT, OLD_ORIG, OLD_SAVED_AT, old202611Fixture, PRICY, CHEAP } from './sessionReportOldFixture.js';

interface CallSpec {
  cost: number;
  tin: number;
  tout: number;
  lat: number;
}

interface FixtureContestant {
  id: string;
  label?: string;
  modelId?: string;
  techniqueId?: string;
  isOriginal?: boolean;
  candidateSource?: string;
  candidateMeta?: Record<string, unknown>;
}

interface StageOpts {
  question?: string;
  id?: string;
  expected?: string;
  labelSet?: string[];
  /** Texto por competitor; ausente = 'ok'. */
  responses?: Record<string, string>;
}

function mkStage(
  index: number,
  contestants: readonly FixtureContestant[],
  calls: Record<string, CallSpec>,
  verdicts: Record<string, Verdict>,
  question: string,
  opts: StageOpts = {},
): StageRecord {
  const q = opts.question ?? question;
  const modelOf = (id: string): string => contestants.find((c) => c.id === id)?.modelId ?? 'fake/a';
  return {
    index,
    spec: {
      ...(opts.id ? { id: opts.id } : {}),
      question: q,
      productContext: 'ctx',
      maxTokens: 200,
      reference: 'ref',
      ...(opts.expected !== undefined ? { expected: opts.expected } : {}),
      ...(opts.labelSet ? { labelSet: [...opts.labelSet] } : {}),
    },
    responses: contestants.map((c) => ({
      contestantId: c.id,
      modelId: modelOf(c.id),
      text: opts.responses?.[c.id] ?? 'ok',
      latencyMs: calls[c.id]?.lat ?? 1000,
      tokensIn: calls[c.id]?.tin ?? 400,
      tokensOut: calls[c.id]?.tout ?? 200,
      costUsd: calls[c.id]?.cost ?? 0.001,
      status: 'ok',
    })),
    referenceJudge: {
      verdictByContestant: { ...verdicts },
      explanationByContestant: {},
      judgeModelId: 'fake/judge-1',
    },
    startedAt: OLD_SAVED_AT,
  } as unknown as StageRecord;
}

function oldJudgeDiag() {
  return {
    contract: { hash: 'a'.repeat(64), modelIds: ['fake/judge-1'], pinnedAt: OLD_SAVED_AT },
    contractAudit: {
      changed: false,
      line: 'juiz: fake/judge-1 (mesmo contrato desde a última run)',
      detail: `juiz: fake/judge-1 (mesmo contrato desde a última run) · contrato ${'a'.repeat(12)}`,
    },
    verbosity: { n: 0, r: 0, biased: false, warning: '' },
  };
}

function mkRun(args: {
  id: string;
  sessionId: string;
  iteration: number;
  mode?: 'variation' | 'compare';
  contestants: FixtureContestant[];
  stages: StageRecord[];
  totalCostUsd: number;
  config?: Record<string, unknown>;
  extra?: Record<string, unknown>;
}): RunRecord {
  return {
    id: args.id,
    status: 'finished',
    mode: args.mode ?? 'variation',
    config: {
      mode: args.mode ?? 'variation',
      theme: 'suporte ao cliente (V3)',
      stages: args.stages.length,
      datagenModelId: 'fake/gen-v1',
      judgeModelIds: ['fake/judge-1'],
      contestantModelId: 'fake/a',
      referenceJudging: true,
      judgeEngine: 'decision',
      basePrompt: OLD_ORIG,
      ...args.config,
    },
    contestants: args.contestants.map((c) => ({
      modelId: c.modelId ?? 'fake/a',
      label: c.label ?? c.id,
      ...c,
    })),
    stages: args.stages,
    scoreboard: {},
    totalCostUsd: args.totalCostUsd,
    startedAt: OLD_SAVED_AT,
    finishedAt: OLD_FINISHED_AT,
    sessionId: args.sessionId,
    iteration: args.iteration,
    judgeDiagnostics: oldJudgeDiag(),
    ...args.extra,
  } as unknown as RunRecord;
}

/** Plano `rigoroso` real (E1) com 400 cenários ancorados: 280 seleção + 120 holdout, 4 paradas. */
export function rigorPlan400(withCost = true): RigorPlan {
  const plan = resolveRigor({ mode: 'training', rigor: 'rigoroso' }, null, 400);
  return withCost ? { ...plan, cost: { minUsd: 0.45, maxUsd: 2.4, dailyCapUsd: 20 } } : plan;
}

function look(look: number, blockIndex: number, nSelection: number, outcome: IterationLookRecord['outcome'], extra: Partial<IterationLookRecord> = {}): IterationLookRecord {
  return {
    look,
    blockIndex,
    stageIndices: [],
    nSelection,
    t: nSelection / 280,
    alpha: 0.001,
    alphaCumulative: 0.001 * (look + 1),
    mcB: 0,
    futilityOnly: false,
    nRevealed: nSelection,
    outcome,
    tested: outcome === 'promote',
    ...extra,
  };
}

// ---------------------------------------------------------------------------
// Cenário 1 — sessão `rigoroso` promovida na 2ª parada (de 4)
//   - plan.rigoroso (400): seleção 280 + holdout 120; 4 paradas (35/70/140/280)
//   - iteração 0 promove na 2ª parada (nRevealed 70) → 2 de 4 paradas usadas
//   - holdout intocado (1 consulta, n=120) confirma → "validado em holdout intocado"
//   - cenários avaliados: 70 (seleção) + 120 (holdout) = 190; poupados: 210
// ---------------------------------------------------------------------------
export function scenarioRigorPromovido(): { session: SessionRecord; runs: RunRecord[] } {
  const plan = rigorPlan400(true);
  const sid = 'sess-v3-rigoroso';
  const contestants: FixtureContestant[] = [
    { id: 'original', label: 'Original', modelId: 'fake/a', isOriginal: true },
    { id: 'v1', label: 'Persona sênior', modelId: 'fake/b', techniqueId: 'persona' },
  ];
  const selStages: StageRecord[] = [];
  for (let i = 0; i < 280; i += 1) {
    if (i < 70) {
      selStages.push(
        mkStage(
          i,
          contestants,
          { original: CHEAP, v1: PRICY },
          { original: i < 35 ? 'parcial' : 'nao', v1: i < 60 ? 'resolve' : 'parcial' },
          `pergunta de seleção ${i}`,
        ),
      );
    } else {
      selStages.push({
        index: i,
        spec: { question: `pergunta de seleção ${i}`, productContext: 'ctx', maxTokens: 200, reference: 'ref' },
        skipped: 'early-stop',
      } as unknown as StageRecord);
    }
  }
  const r0 = mkRun({
    id: 'run-v3-rigor-it0',
    sessionId: sid,
    iteration: 0,
    contestants,
    stages: selStages,
    totalCostUsd: 0.35,
    config: { stages: 280, sampling: { looks: 'auto', targetDeltaPp: 10 }, candidates: { perIteration: 8 } },
  });
  const rr0 = mkRun({
    id: 'run-v3-rigor-reeval',
    sessionId: sid,
    iteration: 0,
    contestants: [{ id: 'original' }, { id: 'v1' }],
    stages: Array.from({ length: 5 }, (_, i) =>
      mkStage(i, [{ id: 'original' }, { id: 'v1' }], { original: CHEAP, v1: PRICY }, { original: i < 2 ? 'parcial' : 'nao', v1: 'resolve' }, `pergunta de re-avaliação ${i}`),
    ),
    totalCostUsd: 0.05,
  });
  const holdContestants: FixtureContestant[] = [
    { id: 'holdout-control', label: 'Controle', modelId: 'fake/a' },
    { id: 'holdout-champion', label: 'Campeão', modelId: 'fake/b' },
  ];
  const rh = mkRun({
    id: 'run-v3-rigor-holdout',
    sessionId: sid,
    iteration: 2,
    contestants: holdContestants,
    stages: Array.from({ length: 120 }, (_, i) =>
      mkStage(
        100 + i,
        holdContestants,
        { 'holdout-control': CHEAP, 'holdout-champion': PRICY },
        {
          'holdout-control': i < 48 ? 'resolve' : i < 72 ? 'parcial' : 'nao',
          'holdout-champion': i < 84 ? 'resolve' : i < 108 ? 'parcial' : 'nao',
        },
        `pergunta de holdout ${i}`,
      ),
    ),
    totalCostUsd: 0.9,
  });
  const session = {
    id: sid,
    status: 'finished',
    config: {
      mode: 'training',
      theme: 'suporte ao cliente (V3 rigoroso)',
      stages: 400,
      iterations: 2,
      holdoutRatio: 0.3,
      minGain: 15,
      datagenModelId: 'fake/gen-v1',
      judgeModelIds: ['fake/judge-1'],
      contestantModelId: 'fake/a',
      basePrompt: OLD_ORIG,
      referenceJudging: true,
      judgeEngine: 'decision',
      rigor: 'rigoroso',
      sampling: { targetDeltaPp: 10, looks: 'auto' },
      candidates: { perIteration: 8 },
    },
    plan,
    runIds: [r0.id, rh.id],
    reevalRunIds: [rr0.id],
    bestPromptByIteration: [
      {
        iteration: 0,
        runId: r0.id,
        winnerContestantId: 'v1',
        systemPrompt: OLD_CHAMP,
        score: 3,
        gate: {
          controlId: 'original',
          bestId: 'v1',
          minGain: 15,
          minGainSource: 'config',
          gainPp: 67.86,
          gainCorrectedPp: 60,
          pairing: {
            n: 70,
            nEfetivo: 70,
            excludedPairs: 0,
            completeness: 1,
            controlMeanPp: 25,
            championMeanPp: 92.86,
            meanDiffPp: 67.86,
          },
          test: {
            method: 'max-t',
            enumeration: 'exact',
            permutations: 256,
            alpha: 0.05,
            k: 8,
            nScenarios: 70,
            pAdjusted: 0.002,
            pRaw: 0.0005,
            byContestant: {},
          },
          decision: 'promoted',
          reeval: {
            runId: rr0.id,
            candidateId: 'v1',
            controlId: 'original',
            size: 5,
            poolSize: 210,
            pairing: { n: 5, nEfetivo: 5, excludedPairs: 0, completeness: 1 },
            gainPp: 80,
            confirmed: true,
          },
        },
        looks: [
          look(0, 0, 35, 'continue', { gainPp: 4, bestId: 'v1', pAdjusted: 0.9, alphaSpent: 0.001, spentUsd: 0.18 }),
          look(1, 1, 70, 'promote', {
            gainPp: 60,
            bestId: 'v1',
            candidateId: 'v1',
            pAdjusted: 0.002,
            alphaSpent: 0.002,
            spentUsd: 0.35,
          }),
        ],
      },
    ],
    holdout: {
      n: 120,
      controlScore: 50,
      championScore: 80,
      gain: 30,
      regressed: false,
      nEfetivo: 120,
      excludedPairs: 0,
      completeness: 1,
      looks: 1,
      reused: false,
      pRequired: 0.05,
      maxLooks: 5,
      strict: false,
      pinned: false,
      by: 'hash',
    },
    significance: {
      n: 120,
      meanDiffPp: 30,
      ci95Pp: [20, 40],
      pValue: 0.0001,
      pValueTwoSided: 0.0002,
      nEfetivo: 120,
      nNonZero: 60,
      pMinUnilateral: 8.67e-19,
      excludedPairs: 0,
      completeness: 1,
      method: 'exact',
      ciMethod: 'exact',
      signTest: { positive: 60, negative: 0, pValue: 8.67e-19, pValueTwoSided: 1.73e-18 },
      pOrigin: 'holdout',
    },
    pairing: {
      source: 'holdout',
      controlId: 'holdout-control',
      championId: 'holdout-champion',
      n: 120,
      nEfetivo: 120,
      excludedPairs: 0,
      completeness: 1,
      controlMeanPp: 50,
      championMeanPp: 80,
      meanDiffPp: 30,
    },
    totalCostUsd: 1.3,
    budgetUsd: 3,
    costByRole: {
      competitor: { calls: 760, usd: 0.4, tokensIn: 320000, tokensOut: 160000 },
      judge: { calls: 700, usd: 0.6, tokensIn: 280000, tokensOut: 70000 },
      rewriter: { calls: 10, usd: 0.2, tokensIn: 10000, tokensOut: 3000 },
      datagen: { calls: 4, usd: 0.1, tokensIn: 2000, tokensOut: 3000 },
    },
    costAccuracy: { exact: 1474, estimated: 0, unknown: 0 },
    costLedger: {
      spentUsd: 1.3,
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
  return { session, runs: [r0, rr0, rh] };
}

// ---------------------------------------------------------------------------
// Cenário 2 — sessão rigorosa SEM promoção e com poder suficiente:
// "sem ganho detectável acima de 10 pp (poder 80%)". Sem holdout (no-change),
// sem plano.cost → `costForecast` NÃO aparece.
// ---------------------------------------------------------------------------
export function scenarioSemGanho(): { session: SessionRecord; runs: RunRecord[] } {
  const plan = rigorPlan400(false);
  const sid = 'sess-v3-sem-ganho';
  const contestants: FixtureContestant[] = [
    { id: 'original', label: 'Original', modelId: 'fake/a', isOriginal: true },
    { id: 'v1', label: 'Variante 1', modelId: 'fake/b', techniqueId: 'persona' },
  ];
  const selectionStages = (): StageRecord[] => {
    const out: StageRecord[] = [];
    for (let i = 0; i < 280; i += 1) {
      if (i < 35) {
        out.push(
          mkStage(
            i,
            contestants,
            { original: CHEAP, v1: PRICY },
            {
              original: i < 10 ? 'resolve' : i < 20 ? 'parcial' : 'nao',
              v1: i < 12 ? 'resolve' : i < 24 ? 'parcial' : 'nao',
            },
            `pergunta de seleção ${i}`,
          ),
        );
      } else {
        out.push({
          index: i,
          spec: { question: `pergunta de seleção ${i}`, productContext: 'ctx', maxTokens: 200, reference: 'ref' },
          skipped: 'early-stop',
        } as unknown as StageRecord);
      }
    }
    return out;
  };
  const gateHeld = (iteration: number) => ({
    controlId: iteration === 0 ? 'original' : 'carry',
    bestId: 'v1',
    minGain: 15,
    minGainSource: 'config',
    gainPp: 8.57,
    gainCorrectedPp: 8.57,
    pairing: {
      n: 35,
      nEfetivo: 35,
      excludedPairs: 0,
      completeness: 1,
      controlMeanPp: 42.86,
      championMeanPp: 51.43,
      meanDiffPp: 8.57,
    },
    test: {
      method: 'max-t',
      enumeration: 'exact',
      permutations: 2,
      alpha: 0.05,
      k: 8,
      nScenarios: 35,
      pAdjusted: 0.5,
      pRaw: 0.25,
      byContestant: {},
    },
    decision: 'held' as const,
    heldBy: ['min-gain' as const],
  });
  const r0 = mkRun({
    id: 'run-v3-nogain-it0',
    sessionId: sid,
    iteration: 0,
    contestants,
    stages: selectionStages(),
    totalCostUsd: 0.5,
    config: { stages: 280, sampling: { looks: 'auto', targetDeltaPp: 10 }, candidates: { perIteration: 8 } },
  });
  const r1 = mkRun({
    id: 'run-v3-nogain-it1',
    sessionId: sid,
    iteration: 1,
    contestants: [
      { id: 'carry', label: 'Carry', modelId: 'fake/a' },
      { id: 'v1', label: 'Variante 1', modelId: 'fake/b', techniqueId: 'persona' },
    ],
    stages: selectionStages(),
    totalCostUsd: 0.5,
    config: { stages: 280, sampling: { looks: 'auto', targetDeltaPp: 10 }, candidates: { perIteration: 8 } },
  });
  const lookFutility = (): IterationLookRecord[] => [
    look(0, 0, 35, 'no-gain', { tested: false, futility: true, alphaSpent: 0, spentUsd: 0.5 }),
  ];
  const session = {
    id: sid,
    status: 'finished',
    config: {
      mode: 'training',
      theme: 'suporte ao cliente (V3 sem ganho)',
      stages: 400,
      iterations: 2,
      holdoutRatio: 0.3,
      minGain: 15,
      datagenModelId: 'fake/gen-v1',
      judgeModelIds: ['fake/judge-1'],
      contestantModelId: 'fake/a',
      basePrompt: OLD_ORIG,
      referenceJudging: true,
      judgeEngine: 'decision',
      rigor: 'rigoroso',
      sampling: { targetDeltaPp: 10, looks: 'auto' },
      candidates: { perIteration: 8 },
    },
    plan,
    outcome: 'no-detectable-gain',
    runIds: [r0.id, r1.id],
    bestPromptByIteration: [
      {
        iteration: 0,
        runId: r0.id,
        winnerContestantId: 'original',
        systemPrompt: OLD_ORIG,
        score: 0,
        gate: gateHeld(0),
        looks: lookFutility(),
      },
      {
        iteration: 1,
        runId: r1.id,
        winnerContestantId: 'carry',
        systemPrompt: OLD_ORIG,
        score: 0,
        gate: gateHeld(1),
        looks: lookFutility(),
      },
    ],
    holdoutSkipped: true,
    holdoutSkipReason: 'no-change',
    totalCostUsd: 1.0,
    budgetUsd: 3,
    costByRole: {
      competitor: { calls: 560, usd: 0.35, tokensIn: 200000, tokensOut: 100000 },
      judge: { calls: 560, usd: 0.45, tokensIn: 200000, tokensOut: 50000 },
      rewriter: { calls: 12, usd: 0.15, tokensIn: 12000, tokensOut: 4000 },
      datagen: { calls: 4, usd: 0.05, tokensIn: 2000, tokensOut: 3000 },
    },
    costAccuracy: { exact: 1136, estimated: 0, unknown: 0 },
    costLedger: {
      spentUsd: 1.0,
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
  return { session, runs: [r0, r1] };
}

// ---------------------------------------------------------------------------
// Cenário 3 — holdout consultado 6 vezes (maxLooks 5) → "validado em holdout
// reusado". Record antigo + só os campos D4 do holdout: nenhum outro bloco.
// ---------------------------------------------------------------------------
export function scenarioHoldoutReusado(): { session: SessionRecord; runs: RunRecord[] } {
  const { session, runs } = old202611Fixture();
  const s = {
    ...session,
    id: 'sess-v3-reusado',
    holdout: {
      ...session.holdout!,
      looks: 6,
      reused: true,
      pRequired: 0.05,
      maxLooks: 5,
      strict: false,
      pinned: false,
      by: 'hash',
    },
  } as unknown as SessionRecord;
  return { session: s, runs };
}

// ---------------------------------------------------------------------------
// Sessão COMPLETA (paridade JSON/MD/HTML): todos os blocos novos de uma vez,
// incluindo rótulos suspeitos "forte" (3 modelos), PPI++, júri, política J7 e
// sombra J8 com matriz/AC2/escalada, e candidatos de fontes `failures`/`demos`.
// ---------------------------------------------------------------------------
export function fullV3Fixture(): { session: SessionRecord; runs: RunRecord[] } {
  const base = scenarioRigorPromovido();
  const sid = 'sess-v3-completa';
  const plan = rigorPlan400(true);
  const contestants: FixtureContestant[] = [
    { id: 'original', label: 'Original', modelId: 'fake/a', isOriginal: true },
    { id: 'v0', label: 'Cot', modelId: 'fake/a', techniqueId: 'cot', candidateMeta: { behaviorDelta: 7 } },
    {
      id: 'v1',
      label: 'Persona sênior',
      modelId: 'fake/b',
      candidateSource: 'failures',
      candidateMeta: { strategy: 'cirurgico', origin: 'cirurgico', group: 'par:B → C' },
    },
    {
      id: 'v2',
      label: 'Few-shot',
      modelId: 'fake/c',
      candidateSource: 'demos',
      candidateMeta: { strategy: 'few-shot' },
    },
  ];
  const selStages: StageRecord[] = [];
  for (let i = 0; i < 280; i += 1) {
    if (i >= 70) {
      selStages.push({
        index: i,
        spec: { question: `pergunta de seleção ${i}`, productContext: 'ctx', maxTokens: 200, reference: 'ref' },
        skipped: 'early-stop',
      } as unknown as StageRecord);
      continue;
    }
    // 3 últimos cenários executados têm rótulo fechado `B`: 3 MODELOS (fake/a,
    // fake/b, fake/c) respondem `C` ≠ `B` → suspeito FORTE (v0 acerta).
    const rotulado = i >= 67;
    selStages.push(
      mkStage(
        i,
        contestants,
        { original: CHEAP, v0: CHEAP, v1: PRICY, v2: PRICY },
        {
          original: i < 35 ? 'parcial' : 'nao',
          v0: i < 35 ? 'parcial' : i < 67 ? 'nao' : 'resolve',
          v1: i < 60 ? 'resolve' : i < 67 ? 'parcial' : 'nao',
          v2: i < 35 ? 'parcial' : i < 45 ? 'nao' : i < 67 ? 'resolve' : 'nao',
        },
        `pergunta de seleção ${i}`,
        rotulado
          ? {
              id: `item-v3-${i}`,
              expected: 'B',
              labelSet: ['A', 'B', 'C'],
              responses: { original: 'C', v0: 'B', v1: 'C', v2: 'C' },
            }
          : {},
      ),
    );
  }
  // J8 — sombra (judge-only) em 2 etapas × 4 competidores = 8 células:
  // 6 acordos, 1 erro (resolve→parcial) e 1 falha (refusal); 2 escaladas.
  const shadowCells: JudgeAuditCell[] = [
    { stageIndex: 0, contestantId: 'original', expected: 'nao', shadow: 'nao', band: 'auto', agrees: true },
    { stageIndex: 0, contestantId: 'v0', expected: 'nao', shadow: 'nao', band: 'auto', agrees: true },
    { stageIndex: 0, contestantId: 'v1', expected: 'resolve', shadow: 'resolve', band: 'auto', agrees: true },
    { stageIndex: 0, contestantId: 'v2', expected: 'parcial', shadow: 'parcial', band: 'auto', agrees: true },
    { stageIndex: 1, contestantId: 'original', expected: 'nao', shadow: 'nao', band: 'auto', agrees: true },
    { stageIndex: 1, contestantId: 'v0', expected: 'nao', shadow: 'nao', band: 'hitl', escalated: true, agrees: true },
    {
      stageIndex: 1,
      contestantId: 'v1',
      expected: 'resolve',
      shadow: 'parcial',
      band: 'auto',
      agrees: false,
      errorSource: 'judge',
    },
    {
      stageIndex: 1,
      contestantId: 'v2',
      expected: 'resolve',
      band: 'failed',
      escalated: true,
      agrees: false,
      failure: 'refusal',
      errorSource: 'judge',
    },
  ];
  const stageCells = (idx: 0 | 1): JudgeAuditCell[] => shadowCells.filter((c) => c.stageIndex === idx);
  for (const [i, st] of selStages.entries()) {
    if (i === 0 || i === 1) {
      st.judgeAudit = shadowStageAudit({
        mode: 'judge-only',
        sampled: 4,
        cells: stageCells(i as 0 | 1),
        costUsd: 0.002,
        calls: 4,
      });
    }
  }
  const policyAudit: JudgeAuditPolicy = {
    source: 'calibrated',
    targetPrecision: 0.95,
    autoBand: 0.92,
    autoDisabled: false,
    autoPrecision: { n: 6, correct: 5, precision: 0.8333 },
    drift: true,
    warning:
      'deriva da política de bandas: precisão da banda auto na sombra = 83.3% (5/6), abaixo do alvo 95.0% — recalibre com `prompt-builder judge bench fit` e atualize a política.',
  };
  const policyDiag: JudgePolicyDiagnostics = {
    source: 'calibrated',
    applied: true,
    model: 'liquid/d1.3-ultra',
    specId: 'minha-spec@1',
    specHash: 'sha256:spec-v3',
    aggregation: 'majority',
    auto: 0.92,
    autoDisabled: false,
    hitl: 0.55,
    targetPrecision: 0.95,
    delta: 0.1,
    n: 400,
    coverage: 0.745,
    precision: 0.96,
    upperErrorLimit: 0.048,
    benchHash: 'bench-abc123',
    benchSpecHash: 'sha256:spec-v3',
    fittedAt: '2026-12-01T00:00:00.000Z',
    minMainConfidence: 0.65,
    overridden: [],
    warnings: [],
    policyHash: 'policyhash1234567890',
    observed: { autoCells: 30, decisionCells: 40, autoCoverage: 0.75 },
  };
  const shadowAgg: JudgeAuditAggregate = {
    ...aggregateShadowAudit({
      mode: 'judge-only',
      rate: 1,
      cells: shadowCells,
      eligibleCells: 8,
      eligibleStages: 2,
      stagesAudited: 2,
      costUsd: 0.004,
      costByRole: { judge: 0.004, gabarito: 0 },
      calls: { judge: 8, gabarito: 0 },
      truncated: false,
    }),
    policy: policyAudit,
  };
  const ppi: PpiBlock = {
    estimator: 'ppi',
    status: 'ok',
    goldSampling: 'random',
    goldProfile: 'suporte-real',
    judgeAccuracy: 0.9,
    minJudgeAccuracy: 0.85,
    minLabeled: 30,
    confidence: 0.95,
    n: 60,
    N: 300,
    contestants: [
      {
        id: 'original',
        classic: 50.5,
        classicInterval: { low: 45, high: 56, level: 0.95 },
        corrected: 51.2,
        correctedInterval: { low: 47, high: 55.5, level: 0.95 },
        lambda: 0.42,
        sampleGain: 0.25,
        effectiveN: 75,
        judgeOnly: { estimate: 58, interval: { low: 53, high: 63, level: 0.95 } },
        n: 60,
        N: 300,
      },
      {
        id: 'v1',
        classic: 78.5,
        classicInterval: { low: 74, high: 83, level: 0.95 },
        corrected: 80.1,
        correctedInterval: { low: 76, high: 84.2, level: 0.95 },
        lambda: 0.42,
        sampleGain: 0.25,
        effectiveN: 75,
        judgeOnly: { estimate: 82, interval: { low: 77, high: 87, level: 0.95 } },
        n: 60,
        N: 300,
      },
      {
        id: 'v2',
        classic: 70,
        classicInterval: { low: 65, high: 75, level: 0.95 },
        corrected: 71.5,
        correctedInterval: { low: 67, high: 76, level: 0.95 },
        lambda: 0.42,
        sampleGain: 0.25,
        effectiveN: 75,
        judgeOnly: { estimate: 74, interval: { low: 69, high: 79, level: 0.95 } },
        n: 60,
        N: 300,
      },
      {
        id: 'v0',
        classic: 52,
        classicInterval: { low: 47, high: 57, level: 0.95 },
        corrected: 52.8,
        correctedInterval: { low: 48, high: 57.5, level: 0.95 },
        lambda: 0.42,
        sampleGain: 0.25,
        effectiveN: 75,
        judgeOnly: { estimate: 55, interval: { low: 50, high: 60, level: 0.95 } },
        n: 60,
        N: 300,
      },
    ],
    pairs: [
      {
        a: 'original',
        b: 'v1',
        classic: 28,
        classicInterval: { low: 20, high: 36, level: 0.95 },
        corrected: 28.9,
        correctedInterval: { low: 21.5, high: 36.5, level: 0.95 },
        lambda: 0.42,
        sampleGain: 0.25,
        effectiveN: 75,
        n: 60,
        N: 300,
      },
    ],
  };
  const r0 = mkRun({
    id: 'run-v3-full-it0',
    sessionId: sid,
    iteration: 0,
    contestants,
    stages: selStages,
    totalCostUsd: 0.35,
    config: {
      stages: 280,
      sampling: { looks: 'auto', targetDeltaPp: 10 },
      candidates: { perIteration: 8 },
      decisionJudge: {
        panel: ['liquid/d1.3-ultra', 'fake/dec-2', 'fake/dec-3'],
        aggregation: 'majority',
        decisionModelId: 'liquid/d1.3-ultra',
        shadow: 'judge-only',
        shadowRate: 1,
      },
    },
    extra: {
      judgeAudit: shadowAgg,
      ppi,
      judgeDiagnostics: {
        ...oldJudgeDiag(),
        spec: { id: 'minha-spec@1', hash: 'sha256:spec-v3', embedded: false },
        policy: policyDiag,
      },
    },
  });
  const rr0 = base.runs.find((r) => r.id === 'run-v3-rigor-reeval')!;
  const rh = base.runs.find((r) => r.id === 'run-v3-rigor-holdout')!;
  const r0With = { ...r0 };
  const rr0With = {
    ...rr0,
    id: 'run-v3-full-reeval',
    sessionId: sid,
    contestants: [
      { modelId: 'fake/a', label: 'original', id: 'original' },
      { modelId: 'fake/b', label: 'v1', id: 'v1' },
    ],
  } as unknown as RunRecord;
  const rhWith = {
    ...rh,
    id: 'run-v3-full-holdout',
    sessionId: sid,
    config: { ...(rh.config as object), decisionJudge: { panel: ['liquid/d1.3-ultra', 'fake/dec-2', 'fake/dec-3'], aggregation: 'majority' } },
  } as unknown as RunRecord;
  // Linhagem: gate coerente com os vereditos (v1 = 60 resolve + 7 parcial + 3 nao).
  const lineage0 = {
    ...base.session.bestPromptByIteration[0]!,
    runId: r0With.id,
    gate: {
      ...base.session.bestPromptByIteration[0]!.gate!,
      pairing: {
        n: 70,
        nEfetivo: 70,
        excludedPairs: 0,
        completeness: 1,
        controlMeanPp: 25,
        championMeanPp: 90.71,
        meanDiffPp: 65.71,
      },
      gainPp: 65.71,
      gainCorrectedPp: 58,
      reeval: {
        runId: rr0With.id,
        candidateId: 'v1',
        controlId: 'original',
        size: 5,
        poolSize: 210,
        pairing: { n: 5, nEfetivo: 5, excludedPairs: 0, completeness: 1 },
        gainPp: 80,
        confirmed: true,
      },
    },
  };
  const session = {
    ...base.session,
    id: sid,
    config: {
      ...(base.session.config as object),
      decisionJudge: {
        panel: ['liquid/d1.3-ultra', 'fake/dec-2', 'fake/dec-3'],
        aggregation: 'majority',
        decisionModelId: 'liquid/d1.3-ultra',
        shadow: 'judge-only',
        shadowRate: 1,
      },
    },
    plan,
    runIds: [r0With.id, rhWith.id],
    reevalRunIds: [rr0With.id],
    bestPromptByIteration: [lineage0],
  } as unknown as SessionRecord;
  return { session, runs: [r0With, rr0With, rhWith] };
}

// ---------------------------------------------------------------------------
// Cenário 4 — run com sombra ligada (para `runs show` e `runs export`):
// judge-only com 8 células (7 acordos, 1 erro, 1 escalada), matriz e IC95;
// `uncertainty` sai dos vereditos das etapas; PPI em `classic_only` (sombra
// judge-only não qualifica o PPI++); `expected` para a auditoria de rótulos.
// ---------------------------------------------------------------------------
export function runComSombra(): RunRecord {
  const id = 'run-v3-sombra';
  const contestants = [
    { id: 'a', label: 'Modelo A', modelId: 'fake/a' },
    { id: 'b', label: 'Modelo B', modelId: 'fake/b' },
  ];
  const cells: JudgeAuditCell[] = [
    { stageIndex: 0, contestantId: 'a', expected: 'resolve', shadow: 'resolve', band: 'auto', agrees: true },
    { stageIndex: 0, contestantId: 'b', expected: 'nao', shadow: 'nao', band: 'auto', agrees: true },
    { stageIndex: 1, contestantId: 'a', expected: 'resolve', shadow: 'resolve', band: 'auto', agrees: true },
    { stageIndex: 1, contestantId: 'b', expected: 'nao', shadow: 'nao', band: 'auto', agrees: true },
    { stageIndex: 2, contestantId: 'a', expected: 'resolve', shadow: 'resolve', band: 'auto', agrees: true },
    {
      stageIndex: 2,
      contestantId: 'b',
      expected: 'nao',
      shadow: 'parcial',
      band: 'hitl',
      escalated: true,
      agrees: false,
      errorSource: 'judge',
    },
    { stageIndex: 3, contestantId: 'a', expected: 'resolve', shadow: 'resolve', band: 'auto', agrees: true },
    { stageIndex: 3, contestantId: 'b', expected: 'nao', shadow: 'nao', band: 'auto', agrees: true },
  ];
  const stageCells = (i: number): JudgeAuditCell[] => cells.filter((c) => c.stageIndex === i);
  const stages: StageRecord[] = [0, 1, 2, 3].map((i) => {
    const st = mkStage(
      i,
      contestants,
      { a: CHEAP, b: PRICY },
      { a: i < 3 ? 'resolve' : 'parcial', b: i < 2 ? 'resolve' : 'parcial' },
      `cenário ${i}: qual plano devo escolher?`,
      { id: `c${i}`, expected: 'ok', labelSet: ['ok', 'falha'], responses: { a: 'ok', b: 'ok' } },
    );
    st.judgeAudit = shadowStageAudit({ mode: 'judge-only', sampled: 2, cells: stageCells(i), costUsd: 0.0008, calls: 2 });
    return st;
  });
  const judgeAudit: JudgeAuditAggregate = aggregateShadowAudit({
    mode: 'judge-only',
    rate: 1,
    cells,
    eligibleCells: 8,
    eligibleStages: 4,
    stagesAudited: 4,
    costUsd: 0.0032,
    costByRole: { judge: 0.0032, gabarito: 0 },
    calls: { judge: 8, gabarito: 0 },
    truncated: false,
  });
  const ppi: PpiBlock = {
    estimator: 'ppi',
    status: 'classic_only',
    reason: 'sombra do juiz em modo "judge-only" (o PPI++ exige "pipeline")',
    goldSampling: 'random',
    goldProfile: 'suporte-real',
    judgeAccuracy: null,
    minJudgeAccuracy: 0.85,
    minLabeled: 30,
    confidence: 0.95,
    n: 60,
    N: 300,
    contestants: [
      { id: 'a', classic: 80, classicInterval: { low: 75, high: 85, level: 0.95 }, n: 60, N: 300 },
      { id: 'b', classic: 70, classicInterval: { low: 64, high: 76, level: 0.95 }, n: 60, N: 300 },
    ],
  };
  return {
    id,
    status: 'finished',
    mode: 'compare',
    config: {
      mode: 'compare',
      theme: 'sombra do juiz (V3)',
      stages: 4,
      datagenModelId: 'fake/gen-v1',
      judgeModelIds: ['fake/judge-1'],
      competitorModelIds: ['fake/a', 'fake/b'],
      referenceJudging: true,
      judgeEngine: 'decision',
      decisionJudge: { shadow: 'judge-only', shadowRate: 1, decisionModelId: 'liquid/d1.3-ultra' },
      sampling: { estimator: 'ppi' },
      libraryGold: { profile: 'suporte-real', sampling: 'random' },
    },
    contestants: contestants.map((c) => ({ ...c, modelId: c.modelId, label: c.label })),
    stages,
    scoreboard: {},
    judgeScoreByContestant: { a: 87.5, b: 75 },
    totalCostUsd: 0.02,
    costByRole: {
      competitor: { calls: 8, usd: 0.008, tokensIn: 3200, tokensOut: 1600 },
      judge: { calls: 8, usd: 0.012, tokensIn: 3200, tokensOut: 800 },
    },
    costAccuracy: { exact: 16, estimated: 0, unknown: 0 },
    judgeAudit,
    ppi,
    judgeDiagnostics: {
      ...oldJudgeDiag(),
      contract: { hash: 'b'.repeat(64), modelIds: ['fake/judge-1'], pinnedAt: OLD_SAVED_AT },
    },
    startedAt: OLD_SAVED_AT,
    finishedAt: OLD_FINISHED_AT,
  } as unknown as RunRecord;
}
