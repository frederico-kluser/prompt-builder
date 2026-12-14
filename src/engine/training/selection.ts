// F4 — VISÃO DE SELEÇÃO e GATE puras, compartilhadas pelo trainer e pelas
// políticas de seleção (`fixed-n` hoje; `sequential`/`race` nas E2/E3).
//
// A visão de seleção é a regra de HOJE do trainer, movida para cá para que a
// política e o laço usem a MESMA função (sem uma segunda cópia divergir):
//   • iteração 0: a run cobre todos os cenários; o split de holdout sai das
//     specs da run (`splitHoldout`), a fatia de holdout sai da visão de
//     seleção (`trainOnlyView`) e perguntas usadas como demo saem para TODOS
//     os competidores (`selectionView` — leave-demos-out);
//   • iterações > 0: a run já é pinada no treino; só o leave-demos-out age.
//
// O GATE é `buildRankEntries` + `pickWinner` com as guardas de contaminação e
// segurança de hoje. A política `fixed-n` chama `evaluateSelectionGate` na fase
// `final` (run completa, com finais/duelos) e reproduz o `pickWinner` de antes
// byte a byte. A E2/E3 podem chamar o mesmo helper numa parada intermediária
// passando só os estágios já revelados (`visibleSelectionStages`).

import {
  contaminationInputFromRun,
  judgeScoreFromVerdicts,
  pickWinner,
  safetyInputFromRun,
  type PickResult,
  type RankEntry,
} from '../../rank.js';
import {
  HOLDOUT_RATIO_DEFAULT,
  selectionView,
  type HoldoutStrength,
} from '../../holdout.js';
import {
  resolveHoldoutPlan,
  type HoldoutRoles,
  type ResolvedHoldoutPlan,
} from '../holdoutPlan.js';
import { demoQuestionsOf, questionKey } from '../trainingPolicy.js';
import { buildBlockEvidence, type BlockEvidence, type BlockStageLike } from '../blockPolicy.js';
import { VERDICT_SCORE, stageScoresByContestant, type PairScore } from '../../stats.js';
import type { Contestant, HoldoutPlanConfig, MultiplicityMethod, StageSpec } from '../../types.js';
import type {
  SelectionDecision,
  SelectionEvidence,
  SelectionPlan,
} from './types.js';

// ---------------------------------------------------------------------------
// Runner mínimo (o que o gate/ranking lê de uma run ou de uma visão dela)
// ---------------------------------------------------------------------------

export interface SelectionRunLike {
  stages: readonly BlockStageLike[];
  contestants: readonly Contestant[];
  judgeScoreByContestant?: Record<string, number>;
}

/** Judge-score 0–100 do contestant na run (agregado do orchestrator; fallback pelos vereditos). */
export function judgeScoreOf(run: SelectionRunLike, contestantId: string): number {
  const agg = run.judgeScoreByContestant?.[contestantId];
  if (agg !== undefined) return agg;
  // E4 — cenário com `sampling.repeats` > 1: a nota é a MÉDIA por cenário
  // (`meanScoreByContestant`), um valor por cenário; sem ela (records antigos,
  // agente, m=1), cai no veredito categórico de sempre — byte a byte.
  const mediaDe = (s: SelectionRunLike['stages'][number]): number | undefined =>
    s.referenceJudge?.meanScoreByContestant?.[contestantId] ??
    s.judge?.meanScoreByContestant?.[contestantId];
  if (run.stages.some((s) => typeof mediaDe(s) === 'number')) {
    const notas = run.stages
      .map((s) => {
        const media = mediaDe(s);
        if (typeof media === 'number' && Number.isFinite(media)) return media;
        const v =
          s.referenceJudge?.verdictByContestant?.[contestantId] ??
          s.judge?.verdictByContestant?.[contestantId];
        return v === undefined ? undefined : VERDICT_SCORE[v];
      })
      .filter((x): x is number => typeof x === 'number' && Number.isFinite(x));
    return notas.length > 0 ? (notas.reduce((a, b) => a + b, 0) / notas.length) * 100 : 0;
  }
  return judgeScoreFromVerdicts(
    run.stages.map(
      (s) =>
        s.referenceJudge?.verdictByContestant?.[contestantId] ??
        s.judge?.verdictByContestant?.[contestantId],
    ),
  );
}

/** Placement médio do contestant nos estágios COM duelo (undefined se nenhum duelo). */
function meanPlacementOf(run: SelectionRunLike, contestantId: string): number | undefined {
  const placements = run.stages
    .map((s) => s.duels?.placementByContestant?.[contestantId])
    .filter((p): p is number => p !== undefined);
  if (!placements.length) return undefined;
  return placements.reduce((sum, p) => sum + p, 0) / placements.length;
}

/**
 * Entradas do ranking de seleção (port do evolve.mjs do prompt-arena).
 * `controlId` é a RÉGUA desta iteração ('original' na 0, 'carry' nas demais):
 * ela não disputa o título, então o `promptLen` é zerado — o desempate por
 * tamanho só vale entre candidatas.
 * IMPL-071 (R-20:REC-6): e, dentre as candidatas, só vale entre as com o
 * contrato never-break v2 VERDE (variante gerada pelo reescritor que passou
 * pelo gate de 3 camadas com `contracts` ativo). Sem isso o desempate "o mais
 * curto vence" premiava quem APAGA texto — inclusive cláusulas defensivas que
 * o gate substring não protege.
 * Exportado pelo trainer para os testes de contrato (`test/trainer-size-floor.test.ts`).
 */
export function buildRankEntries(
  run: SelectionRunLike,
  controlId: string,
  opts: { contractsActive?: boolean } = {},
): RankEntry[] {
  return run.contestants.map((c) => {
    const isControl = c.id === controlId;
    let errored = 0;
    for (const s of run.stages) {
      for (const r of s.responses ?? []) {
        if (r.contestantId === c.id && r.status === 'error') errored++;
      }
    }
    const contratoVerde = !isControl && Boolean(opts.contractsActive) && Boolean(c.techniqueId);
    return {
      id: c.id,
      label: c.label,
      isControl,
      judgeScore: judgeScoreOf(run, c.id),
      meanPlacement: meanPlacementOf(run, c.id),
      errored,
      promptLen: contratoVerde ? (c.systemPrompt ?? '').length : 0,
    };
  });
}

// ---------------------------------------------------------------------------
// Visão de SELEÇÃO (holdout + leave-demos-out) — a regra única dos dois lados
// ---------------------------------------------------------------------------

export interface SelectionSplitOptions {
  iteration: number;
  /**
   * Cenários pinados de treino já decididos (i>0). `undefined` na iteração 0
   * faz o split de holdout ser calculado aqui, a partir das specs da run.
   */
  pinnedStages?: readonly StageSpec[];
  /** Fatia de holdout já decidida (i>0). `undefined` na iteração 0 = calcular. */
  holdoutStages?: readonly StageSpec[];
  /** `config.holdoutRatio` (default = `HOLDOUT_RATIO_DEFAULT`; 0 desliga). */
  holdoutRatio?: number;
  /** D4 — `training.holdout` (pinned/by:'date'/maxLooks/strict). */
  holdout?: HoldoutPlanConfig;
  /**
   * D4 — mapa id→papel lido de `library/<profile>/holdout-split.json` (split
   * pinado). Ausente = primeira sessão pinada (alocação determinística).
   */
  holdoutRoles?: HoldoutRoles;
}

export interface SelectionSplitResult<R extends SelectionRunLike> {
  /** Visão de seleção (holdout e demos fora; `judgeScoreByContestant` recomputado). */
  view: R;
  /** Cenários de treino pinados (na i=0, o resultado do split; nas demais, os que vieram). */
  pinnedStages?: StageSpec[];
  /** Holdout DEPOIS de remover as perguntas usadas como demo (pode encolher em qualquer iteração). */
  holdoutStages: StageSpec[];
  /** Perguntas usadas como demo em algum prompt da run (leave-demos-out). */
  demoQuestions: Set<string>;
  /** Quantos cenários de holdout saíram por serem demo nesta chamada. */
  holdoutDemoRemoved: number;
  /** Split da iteração 0 (quando calculado aqui): reservados e força. */
  split?: { reserved: StageSpec[]; strength: HoldoutStrength };
  /** D4 — plano completo resolvido na iteração 0 (papéis/avisos para o trainer). */
  holdoutPlan?: ResolvedHoldoutPlan<StageSpec>;
}

/**
 * Monta a visão de SELEÇÃO da iteração — a MESMA regra do trainer de hoje:
 *   • i=0 sem `pinnedStages`: split de holdout (`splitHoldout`); se a fatia for
 *     fraca (<10), tudo treina e `split.strength` diz `confirmacao-fraca`;
 *   • tira da fatia de holdout as perguntas usadas como demo;
 *   • se a i=0 tem holdout forte, a visão de treino é `trainOnlyView`; e se há
 *     demos, `selectionView` remove as perguntas de demo para TODOS;
 *   • i>0: a run já é de treino; só o leave-demos-out pode filtrar.
 */
export function selectionSplitView<R extends SelectionRunLike>(
  run: R,
  opts: SelectionSplitOptions,
): SelectionSplitResult<R> {
  const specs = run.stages
    .map((s) => s.spec)
    .filter((s): s is StageSpec => Boolean(s));
  let pinned: StageSpec[] | undefined = opts.pinnedStages ? [...opts.pinnedStages] : undefined;
  let holdout: StageSpec[] = opts.holdoutStages ? [...opts.holdoutStages] : [];
  let split: { reserved: StageSpec[]; strength: HoldoutStrength } | undefined;
  let holdoutPlan: ResolvedHoldoutPlan<StageSpec> | undefined;
  if (opts.iteration === 0 && pinned === undefined) {
    const ratio = opts.holdoutRatio ?? HOLDOUT_RATIO_DEFAULT;
    if (ratio !== 0) {
      // D4 — fonte ÚNICA do split: sem `training.holdout` é `splitHoldout` como
      // hoje, byte a byte; com pinned/by:'date' usa os papéis do split file.
      const plan = resolveHoldoutPlan(
        specs,
        {
          holdoutRatio: ratio,
          ...(opts.holdout !== undefined ? { holdout: opts.holdout } : {}),
        },
        opts.holdoutRoles,
      );
      pinned = plan.selection;
      holdout = plan.holdout;
      split = { reserved: plan.reserved, strength: plan.strength };
      holdoutPlan = plan;
    } else {
      pinned = specs;
      holdout = [];
    }
  }

  const demoQuestions = demoQuestionsOf(run.contestants.map((c) => c.systemPrompt));
  let holdoutOut = holdout;
  let holdoutDemoRemoved = 0;
  if (demoQuestions.size && holdoutOut.some((s) => demoQuestions.has(questionKey(s.question)))) {
    const antes = holdoutOut.length;
    holdoutOut = holdoutOut.filter((s) => !demoQuestions.has(questionKey(s.question)));
    holdoutDemoRemoved = antes - holdoutOut.length;
  }

  // A i=0 com holdout forte é a ÚNICA em que a visão de treino exclui cenários
  // (a run 0 cobriu todos; a UI e a run gravada seguem mostrando tudo).
  const holdoutFiltered = opts.iteration === 0 && holdoutOut.length > 0;
  const pinnedSet = new Set<unknown>(pinned ?? []);
  let view: R = run;
  if (holdoutFiltered || demoQuestions.size > 0) {
    view = selectionView(run, (spec) => {
      if (holdoutFiltered && !pinnedSet.has(spec)) return false;
      if (
        demoQuestions.size > 0 &&
        spec &&
        typeof spec === 'object' &&
        demoQuestions.has(questionKey((spec as StageSpec).question))
      ) {
        return false;
      }
      return true;
    });
  }

  return {
    view,
    ...(pinned !== undefined ? { pinnedStages: pinned } : {}),
    holdoutStages: holdoutOut,
    demoQuestions,
    holdoutDemoRemoved,
    ...(split ? { split } : {}),
    ...(holdoutPlan ? { holdoutPlan } : {}),
  };
}

// ---------------------------------------------------------------------------
// GATE de promoção (a mesma chamada de hoje: buildRankEntries + pickWinner)
// ---------------------------------------------------------------------------

export interface SelectionGateInput {
  stages: readonly BlockStageLike[];
  contestants: readonly Contestant[];
  iteration: number;
  controlId: string;
  /** Configuração da sessão (lê `holdoutRatio`/`contracts` e o `minGain` da iteração). */
  config: { holdoutRatio?: number; contracts?: unknown; holdout?: HoldoutPlanConfig };
  pinnedStages?: readonly StageSpec[];
  holdoutStages?: readonly StageSpec[];
  /** D4 — papéis do split pinado (i=0; ausente = primeira sessão). */
  holdoutRoles?: HoldoutRoles;
  minGain?: number;
  contractsActive?: boolean;
  /** Candidatos fora da disputa (eliminados por `drop`/corrida) — a régua nunca sai. */
  excludeContestantIds?: readonly string[];
  /**
   * E2: α do gate (default = GATE_ALPHA 0,05). A parada sequencial usa o α_k
   * do gasto cumulativo; `fixed-n` não passa o campo (comportamento de hoje).
   */
  alpha?: number;
  /** E2: B do Monte Carlo dimensionado por parada (`B ≥ 20/α_k`). */
  iterations?: number;
  /** E2: semente do Monte Carlo da parada (determinística por parada). */
  seed?: number;
}

export interface SelectionGateResult {
  /** Visão de seleção usada (stages/com judge-score recomputado). */
  split: SelectionSplitResult<SelectionRunLike>;
  controlId: string;
  entries: RankEntry[];
  scoresById: Record<string, PairScore[]>;
  pick: PickResult;
}

/**
 * Roda o gate de promoção sobre uma run (ou uma visão dela). Reproduz o fluxo
 * atual do trainer: visão de seleção → `scoresById` → `buildRankEntries` →
 * `pickWinner` com contaminação e segurança. `excludeContestantIds` mantém a
 * régua e tira candidatos eliminados (para a corrida da E3).
 */
export function evaluateSelectionGate(input: SelectionGateInput): SelectionGateResult {
  const runLike: SelectionRunLike = { stages: input.stages, contestants: input.contestants };
  const split = selectionSplitView(
    runLike,
    {
      iteration: input.iteration,
      pinnedStages: input.pinnedStages,
      holdoutStages: input.holdoutStages,
      holdoutRatio: input.config.holdoutRatio,
      ...(input.config.holdout !== undefined ? { holdout: input.config.holdout } : {}),
      ...(input.holdoutRoles !== undefined ? { holdoutRoles: input.holdoutRoles } : {}),
    },
  );
  const view = split.view;
  const exclude = new Set(input.excludeContestantIds ?? []);
  const elegiveis = exclude.size
    ? view.contestants.filter((c) => !exclude.has(c.id) || c.id === input.controlId)
    : view.contestants;
  const runForEntries: SelectionRunLike = {
    stages: view.stages,
    contestants: elegiveis,
    ...(view.judgeScoreByContestant ? { judgeScoreByContestant: view.judgeScoreByContestant } : {}),
  };
  const scoresById = stageScoresByContestant(
    view.stages,
    view.contestants.map((c) => c.id),
  );
  const entries = buildRankEntries(runForEntries, input.controlId, {
    contractsActive: input.contractsActive === true,
  });
  const pick = pickWinner(entries, {
    ...(input.minGain !== undefined ? { minGain: input.minGain } : {}),
    scoresById,
    contamination: contaminationInputFromRun(view, input.controlId),
    safety: safetyInputFromRun(view),
    ...(input.alpha !== undefined ? { alpha: input.alpha } : {}),
    ...(input.iterations !== undefined ? { iterations: input.iterations } : {}),
    ...(input.seed !== undefined ? { seed: input.seed } : {}),
  });
  return { split, controlId: input.controlId, entries, scoresById, pick };
}

// ---------------------------------------------------------------------------
// Evidência das políticas (bloco → orquestrador F5; final → trainer)
// ---------------------------------------------------------------------------

export interface SelectionEvidenceContext {
  iteration: number;
  controlId: string;
  /** Config completa da sessão (as políticas podem ler sampling/rigor/candidates). */
  config: SelectionEvidence['config'];
  minGain?: number;
  contractsActive: boolean;
  contestants: readonly Contestant[];
  plan: SelectionPlan;
  decisions: readonly SelectionDecision[];
  pinnedStages?: readonly StageSpec[];
  holdoutStages?: readonly StageSpec[];
  /** D4 — papéis do split pinado (i=0; repassados ao `selectionSplitView`). */
  holdoutRoles?: HoldoutRoles;
}

function contextFields(ctx: SelectionEvidenceContext): Pick<
  SelectionEvidence,
  | 'iteration'
  | 'controlId'
  | 'config'
  | 'minGain'
  | 'contractsActive'
  | 'plan'
  | 'decisions'
  | 'pinnedStages'
  | 'holdoutStages'
  | 'holdoutRoles'
> {
  return {
    iteration: ctx.iteration,
    controlId: ctx.controlId,
    config: ctx.config,
    ...(ctx.minGain !== undefined ? { minGain: ctx.minGain } : {}),
    contractsActive: ctx.contractsActive,
    plan: ctx.plan,
    decisions: [...ctx.decisions],
    ...(ctx.pinnedStages !== undefined ? { pinnedStages: [...ctx.pinnedStages] } : {}),
    ...(ctx.holdoutStages !== undefined ? { holdoutStages: [...ctx.holdoutStages] } : {}),
    ...(ctx.holdoutRoles !== undefined ? { holdoutRoles: { ...ctx.holdoutRoles } } : {}),
  };
}

/**
 * Evidência de um bloco (chamada DENTRO do laço de blocos do orquestrador F5):
 * os campos de notas vêm do `BlockEvidence` da F5; o contexto da iteração vem
 * do trainer. Os estágios brutos (`block.stages`, com responses/duels/security)
 * permitem às políticas rodarem as guardas do gate por parada (E2).
 */
export function selectionEvidenceFromBlock(
  block: BlockEvidence,
  ctx: SelectionEvidenceContext,
): SelectionEvidence {
  return {
    phase: 'block',
    blockIndex: block.blockIndex,
    blocksTotal: block.blocksTotal,
    blockStages: [...block.blockStages],
    completedStages: [...block.completedStages],
    stages: block.stages,
    contestants: ctx.contestants,
    verdictByScenario: block.verdictByScenario,
    scoreByScenario: block.scoreByScenario,
    scoreByContestant: block.scoreByContestant,
    scenariosByContestant: block.scenariosByContestant,
    eliminatedContestantIds: [...block.eliminatedContestantIds],
    spentUsd: block.spentUsd,
    ...contextFields(ctx),
  };
}

/**
 * Evidência da RUN DE SELEÇÃO COMPLETA (fase `final`, depois das finais e dos
 * agregados): usa `run.stages`/`run.contestants` inteiros e o plano da iteração.
 * É a chamada que decide a promoção — a política `fixed-n` roda aqui o
 * `pickWinner` de hoje.
 */
export function selectionEvidenceFinal(
  run: SelectionRunLike,
  ctx: SelectionEvidenceContext & {
    spentUsd?: number;
    eliminatedContestantIds?: readonly string[];
  },
): SelectionEvidence {
  const blocks = ctx.plan.blocks;
  const blocksTotal = Math.max(1, blocks.length);
  const lastIdx = blocksTotal - 1;
  const lastBlock = blocks[lastIdx] ?? [];
  const base = buildBlockEvidence({
    blockIndex: lastIdx,
    blocksTotal,
    blockStages: lastBlock,
    stages: run.stages,
    contestantIds: run.contestants.map((c) => c.id),
    eliminatedContestantIds: ctx.eliminatedContestantIds ?? [],
    spentUsd: ctx.spentUsd ?? 0,
  });
  return {
    phase: 'final',
    blockIndex: base.blockIndex,
    blocksTotal: base.blocksTotal,
    blockStages: [...base.blockStages],
    completedStages: [...base.completedStages],
    stages: run.stages,
    contestants: run.contestants,
    verdictByScenario: base.verdictByScenario,
    scoreByScenario: base.scoreByScenario,
    scoreByContestant: base.scoreByContestant,
    scenariosByContestant: base.scenariosByContestant,
    eliminatedContestantIds: [...base.eliminatedContestantIds],
    spentUsd: base.spentUsd,
    ...contextFields(ctx),
  };
}

/**
 * Estágios JÁ REVELADOS para uma decisão de parada (E2): na fase `block` só os
 * completos (`completedStages`); na `final`, todos. As guardas de contaminação/
 * segurança de uma parada devem olhar só o que já foi revelado.
 */
export function visibleSelectionStages(evidence: SelectionEvidence): BlockStageLike[] {
  if (evidence.phase === 'final') return [...evidence.stages];
  const completos = new Set(evidence.completedStages);
  return evidence.stages.filter((s) => completos.has(s.index));
}

export interface SelectionLookOptions {
  /** Estágios já revelados (default: `visibleSelectionStages(evidence)`). */
  revealedStages?: readonly BlockStageLike[];
  /** Candidatos fora da disputa (corrida/eliminação). */
  excludeContestantIds?: readonly string[];
  /** Sobrescreve `contractsActive` da evidência. */
  contractsActive?: boolean;
  /** E2: α_k da parada (default = GATE_ALPHA 0,05). */
  alpha?: number;
  /** E2: B do Monte Carlo dimensionado para a parada. */
  iterations?: number;
  /** E2: semente do Monte Carlo da parada. */
  seed?: number;
  /**
   * E3: correção de multiplicidade do teste da parada — `max-t` (default, o de
   * hoje) ou `holm`. A corrida usa `holm` com `alpha` reduzido
   * (`α_k · m / K_orig`) para implementar Bonferroni com o K ORIGINAL após a
   * primeira eliminação (ver `racePolicy.ts`). Sem o campo, comportamento de hoje.
   */
  multiplicity?: MultiplicityMethod;
}

/** Visão de seleção REVELADA de uma parada: split sobre a run inteira + estágios já revelados. */
export interface RevealedSelectionView {
  /** Split de holdout/leave-demos-out calculado sobre a RUN INTEIRA (specs já existem). */
  split: SelectionSplitResult<SelectionRunLike>;
  /** Só os estágios de SELEÇÃO já revelados (fora do holdout e das demos). */
  stages: BlockStageLike[];
}

/**
 * E2 — o que já foi revelado da SELEÇÃO: o split de holdout sai da run inteira
 * (as specs existem mesmo antes de a etapa rodar), e a interseção com o que
 * está revelado (`revealedStages`, default `visibleSelectionStages`) forma a
 * amostra que o gate da parada pode olhar. Nada de cenário futuro no teste e
 * nada de holdout na seleção.
 */
export function revealedSelectionStages(
  evidence: SelectionEvidence,
  revealedStages: readonly BlockStageLike[] = visibleSelectionStages(evidence),
): RevealedSelectionView {
  const runLike: SelectionRunLike = { stages: evidence.stages, contestants: evidence.contestants };
  const split = selectionSplitView(runLike, {
    iteration: evidence.iteration,
    pinnedStages: evidence.pinnedStages,
    holdoutStages: evidence.holdoutStages,
    holdoutRatio: evidence.config.holdoutRatio,
    ...(evidence.config.holdout !== undefined ? { holdout: evidence.config.holdout } : {}),
    ...(evidence.holdoutRoles !== undefined ? { holdoutRoles: evidence.holdoutRoles } : {}),
  });
  const revelados = new Set(revealedStages.map((s) => s.index));
  return { split, stages: split.view.stages.filter((s) => revelados.has(s.index)) };
}

/**
 * GATE DE UMA PARADA (fase `block`) para as políticas sequenciais (E2) e de
 * corrida (E3): calcula o split de holdout sobre a RUN INTEIRA (as specs já
 * existem no record mesmo antes de a etapa ser revelada), mas avalia o
 * `pickWinner` SÓ sobre os estágios já revelados (`completedStages` ou o
 * subconjunto pedido). As guardas de contaminação/segurança também olham só o
 * que foi revelado — nada de cenário futuro no corpus protegido.
 */
export function evaluateSelectionLookGate(
  evidence: SelectionEvidence,
  opts: SelectionLookOptions = {},
): SelectionGateResult {
  const { split, stages: stagesRevelados } = revealedSelectionStages(evidence, opts.revealedStages);
  // Recalcula o judge-score e os agregados só sobre o que foi revelado.
  const reveladoRun: SelectionRunLike = { stages: stagesRevelados, contestants: evidence.contestants };
  const view = selectionView(reveladoRun, () => true);
  const exclude = new Set(opts.excludeContestantIds ?? []);
  const elegiveis = exclude.size
    ? view.contestants.filter((c) => !exclude.has(c.id) || c.id === evidence.controlId)
    : view.contestants;
  const runForEntries: SelectionRunLike = {
    stages: view.stages,
    contestants: elegiveis,
    ...(view.judgeScoreByContestant ? { judgeScoreByContestant: view.judgeScoreByContestant } : {}),
  };
  const scoresById = stageScoresByContestant(
    view.stages,
    view.contestants.map((c) => c.id),
  );
  const entries = buildRankEntries(runForEntries, evidence.controlId, {
    contractsActive: opts.contractsActive ?? evidence.contractsActive,
  });
  const pick = pickWinner(entries, {
    ...(evidence.minGain !== undefined ? { minGain: evidence.minGain } : {}),
    scoresById,
    contamination: contaminationInputFromRun(view, evidence.controlId),
    safety: safetyInputFromRun(view),
    ...(opts.alpha !== undefined ? { alpha: opts.alpha } : {}),
    ...(opts.iterations !== undefined ? { iterations: opts.iterations } : {}),
    ...(opts.seed !== undefined ? { seed: opts.seed } : {}),
    ...(opts.multiplicity !== undefined ? { multiplicity: opts.multiplicity } : {}),
  });
  return { split, controlId: evidence.controlId, entries, scoresById, pick };
}
