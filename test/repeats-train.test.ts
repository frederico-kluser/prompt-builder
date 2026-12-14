// E4 — REPETIÇÕES POR CENÁRIO EM `train` E `vary` (ROADMAP.md §7 E4).
//
// Aqui ficam os contratos PUROS (planejador `'auto'` pelo ruído da F3 + custo,
// agregação das m respostas: média por cenário + `verdictsByRep` na forma do
// agente, e a recusa de `sampling.repeats` no compare/agente). Os cenários de
// integração (dry-run, gate com 50 pares, orçamento, runs show) vivem nos
// blocos seguintes deste mesmo arquivo.

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  AUTO_MIN_WITHIN_SHARE,
  AUTO_TARGET_STD_REDUCTION,
  REPEATS_PLAN_SCHEMA,
  SAMPLING_REPEATS_AGENT_CODE,
  SAMPLING_REPEATS_COMPARE_CODE,
  aggregateJudgeResults,
  aggregateReferenceJudgeReps,
  aggregateRepVerdicts,
  clampSamplingRepeats,
  formatRepeatsPlanLines,
  isSamplingRepeats,
  meanVerdictScore,
  planRepeats,
  predictedPairedStd,
  predictedStdReduction,
  resolveRepeatsVariance,
  responsesOfRep,
  samplingRepeatsConfigIssue,
  samplingRepeatsValueIssue,
} from '../src/engine/repeats.js';
import { createLabSession } from '../src/engine/gateLab/index.js';
import {
  CostCalibration,
  estimateInputFromConfig,
  estimateRunCost,
} from '../src/estimate.js';
import { estimateLaunchCost } from '../src/engine/costConfirmation.js';
import { createGateway, parseModelsPayload, setDefaultGateway } from '../src/openrouter.js';
import { getDataDir, loadRun, setDataDir } from '../src/storage.js';
import { trainToCompletion } from '../src/trainer.js';
import { runToCompletion } from '../src/orchestrator.js';
import { runToCompletion as runToCompletionWeb } from '../web/src/engine/orchestrator.js';
import { catalogItem, fakeOpenRouter, noSleep, type FakeOpenRouter } from './fakeOpenRouter.js';
import { candidateOf, pointwiseReply, questionOf } from './judgeReplies.js';
import { parseArenaConfig } from '../src/configFile.js';
import { parseArenaConfig as parseArenaConfigWeb } from '../web/src/engine/configFile.js';
import { parseRunConfig } from '../src/runConfigSchema.js';
import { evaluateSelectionGate } from '../src/engine/training/selection.js';
import {
  rehydrateRunFromSidecar,
  serializeRunCellLines,
  stripRunForSidecar,
} from '../src/engine/runSidecar.js';
import { stageScoresByContestant } from '../src/stats.js';
import { runPreflight, type PreflightDeps } from '../src/cli/preflight.js';
import type {
  CompetitorResponse,
  Contestant,
  JudgeResult,
  ReferenceJudgeResult,
  RunConfig,
  StageRecord,
  StageSpec,
  Verdict,
} from '../src/types.js';

// O espelho SPA usa IndexedDB; fora do navegador o storage web é no-op.
vi.mock('../web/src/engine/storage', () => ({
  saveRun: async () => undefined,
  saveSession: async () => undefined,
  loadRun: async () => null,
  loadSession: async () => null,
  listRuns: async () => [],
  listSessions: async () => [],
}));

const refJudge = (
  verdicts: Record<string, Verdict | undefined>,
  extra: Partial<ReferenceJudgeResult> = {},
): ReferenceJudgeResult => {
  const verdictByContestant: Record<string, Verdict> = {};
  const explanationByContestant: Record<string, string> = {};
  for (const [id, v] of Object.entries(verdicts)) {
    if (v !== undefined) {
      verdictByContestant[id] = v;
      explanationByContestant[id] = `explicação ${id}`;
    }
  }
  return {
    verdictByContestant,
    explanationByContestant,
    verdictSourceByContestant: Object.fromEntries(Object.keys(verdictByContestant).map((id) => [id, 'judge'])),
    judgeModelId: 'juiz/x',
    ...extra,
  };
};

// ---------------------------------------------------------------------------
// 1. Contrato do campo e recusas
// ---------------------------------------------------------------------------

describe('E4 — campo sampling.repeats: valores e recusas', () => {
  it('aceita inteiros 1..5 e "auto"; recusa o resto', () => {
    for (const v of [1, 2, 3, 4, 5, 'auto']) expect(isSamplingRepeats(v)).toBe(true);
    for (const v of [0, 6, -1, 2.5, '3', 'off', null, undefined, {}]) {
      expect(isSamplingRepeats(v)).toBe(false);
      expect(samplingRepeatsValueIssue(v)).toMatch(/1.*5.*auto/);
    }
    expect(clampSamplingRepeats(9)).toBe(5);
    expect(clampSamplingRepeats(0)).toBe(1);
    expect(clampSamplingRepeats('auto')).toBe(1);
    expect(clampSamplingRepeats('lixo')).toBe(1);
  });

  it('compare com sampling.repeats é recusado exit 3 citando o repeats do compare', () => {
    const issue = samplingRepeatsConfigIssue({ mode: 'compare', repeats: 3 });
    expect(issue?.code).toBe(SAMPLING_REPEATS_COMPARE_CODE);
    expect(issue?.message).toContain('repeats');
    expect(issue?.message).toContain('compare');
    expect(issue?.message).toMatch(/1\.\.3/);
    // Mesmo valor 1 (no-op) é recusado no compare: o campo é de train/vary.
    expect(samplingRepeatsConfigIssue({ mode: 'compare', repeats: 1 })?.code).toBe(
      SAMPLING_REPEATS_COMPARE_CODE,
    );
    // Sem o campo não há recusa — compare de main segue intacto.
    expect(samplingRepeatsConfigIssue({ mode: 'compare' })).toBeUndefined();
  });

  it('agente com sampling.repeats pedindo repetição é recusado (use agent.repetitions)', () => {
    const issue = samplingRepeatsConfigIssue({ mode: 'training', repeats: 3, agent: { executor: 'pi' } });
    expect(issue?.code).toBe(SAMPLING_REPEATS_AGENT_CODE);
    expect(issue?.message).toContain('agent.repetitions');
    // `repeats: 1` é no-op: aceito com agente (não pede repetição nenhuma).
    expect(
      samplingRepeatsConfigIssue({ mode: 'training', repeats: 1, agent: { executor: 'pi' } }),
    ).toBeUndefined();
    // Sem agente, train/vary aceitam 1..5 e 'auto'.
    for (const mode of ['training', 'variation']) {
      expect(samplingRepeatsConfigIssue({ mode, repeats: 4 })).toBeUndefined();
      expect(samplingRepeatsConfigIssue({ mode, repeats: 'auto' })).toBeUndefined();
    }
  });
});

// ---------------------------------------------------------------------------
// 2. Planejador `'auto'`: ruído dentro × entre cenários + custo
// ---------------------------------------------------------------------------

describe('E4 — plano de repetições (auto pelo ruído da F3 e custo)', () => {
  it('ruído padrão (§1: troca 6,4%) com 50 cenários escolhe m=4 e explica a conta', () => {
    const plan = planRepeats({ mode: 'training', scenarios: 50, repeats: 'auto' });
    expect(plan.schema).toBe(REPEATS_PLAN_SCHEMA);
    expect(plan.source).toBe('auto');
    expect(plan.m).toBe(4);
    expect(plan.pairs).toBe(50);
    expect(plan.observations).toBe(200);
    expect(plan.variance.within).toBeCloseTo(0.064, 4);
    expect(plan.variance.between).toBeCloseTo(0.016, 4);
    expect(plan.variance.withinShare).toBeCloseTo(0.8, 3);
    // m=4 reduz o desvio em 36,8% (alvo 35%); m=3 fica abaixo do alvo.
    expect(plan.variance.stdReduction).toBeGreaterThanOrEqual(AUTO_TARGET_STD_REDUCTION);
    expect(plan.variance.stdReduction).toBeCloseTo(0.3675, 3);
    expect(predictedStdReduction(3, 0.064, 0.016)).toBeLessThan(AUTO_TARGET_STD_REDUCTION);
    const lines = formatRepeatsPlanLines(plan).join('\n');
    expect(lines).toContain('m=4');
    expect(lines).toMatch(/redução prevista do desvio da diferença pareada: 36,8%/);
    expect(lines).toMatch(/repetição ≠ cenário/);
  });

  it('cenário 4: ruído DENTRO do cenário desprezível → m=1 e explica', () => {
    const plan = planRepeats({
      mode: 'training',
      scenarios: 50,
      repeats: 'auto',
      noise: { sigmaD: 0, source: 'measured', n: 40 },
    });
    expect(plan.m).toBe(1);
    expect(plan.observations).toBe(50);
    expect(plan.notes.join(' ')).toMatch(/desprezível/);
    expect(plan.warnings).toEqual([]);
    const lines = formatRepeatsPlanLines(plan).join('\n');
    expect(lines).toMatch(/m=1/);
    expect(lines).toMatch(/desprezível/);
    expect(lines).toMatch(/repetir não reduz a dispersão/);
    // Ruído minúsculo em termos absolutos (σd = 0,001 ⇒ 1e-6) também é desprezível.
    expect(planRepeats({ mode: 'training', scenarios: 50, repeats: 'auto', noise: { sigmaD: 0.001 } }).m).toBe(1);
    // Entre cenários dominando (> 95% da variância) ⇒ repetir não paga: m=1.
    expect(
      planRepeats({
        mode: 'training',
        scenarios: 50,
        repeats: 'auto',
        noise: { sigmaD: 0.1, betweenVariance: 1 },
      }).m,
    ).toBe(1);
    expect(resolveRepeatsVariance({ sigmaD: 0.1, betweenVariance: 1 }).withinShare).toBeLessThan(
      AUTO_MIN_WITHIN_SHARE,
    );
  });

  it('ruído medido (F3) entra na conta: σd maior → mais repetições', () => {
    const planoPadrao = planRepeats({ mode: 'training', scenarios: 50, repeats: 'auto' });
    // σd = 0,5 (troca 25%) com 20% entre: m=4 ainda atinge o alvo com folga.
    const planoRuidoso = planRepeats({
      mode: 'training',
      scenarios: 50,
      repeats: 'auto',
      noise: { sigmaD: 0.5, source: 'measured', n: 30, date: '2026-12-14T00:00:00Z' },
    });
    expect(planoRuidoso.m).toBeLessThanOrEqual(4);
    expect(planoRuidoso.variance.origin).toContain('perfil `noise` medido');
    expect(planoRuidoso.variance.origin).toContain('n=30');
    expect(planoRuidoso.variance.within).toBeCloseTo(0.25, 4);
    expect(planoRuidoso.variance.stdReduction).toBeCloseTo(planoPadrao.variance.stdReduction, 3);
  });

  it('custo/teto limita m: se o m do ruído não cabe, desce e avisa', () => {
    // base US$ 1,00; cada rep custa US$ 0,20; teto US$ 1,30 ⇒ só cabe m=2.
    const plan = planRepeats({
      mode: 'training',
      scenarios: 50,
      repeats: 'auto',
      cost: { baseUsd: 1, perRepeatUsd: 0.2, budgetUsd: 1.3 },
    });
    expect(plan.m).toBe(2);
    expect(plan.cost?.extraUsd).toBeCloseTo(0.2, 6);
    expect(plan.cost?.fitsBudget).toBe(true);
    expect(plan.warnings.join(' ')).toMatch(/m reduzido de 4 para 2/);
    const lines = formatRepeatsPlanLines(plan).join('\n');
    expect(lines).toMatch(/custo:.*\$0\.20\/repetição × 1 = \$0\.20/);
    expect(lines).toMatch(/teto \$1\.30.*cabe/);
    // Com teto folgado, o custo aparece e cabe.
    const folgado = planRepeats({
      mode: 'training',
      scenarios: 50,
      repeats: 'auto',
      cost: { baseUsd: 1, perRepeatUsd: 0.2, budgetUsd: 10 },
    });
    expect(folgado.m).toBe(4);
    expect(folgado.cost?.fitsBudget).toBe(true);
    expect(folgado.cost?.extraUsd).toBeCloseTo(0.6, 6);
    // Custo zero por repetição (modelo grátis) não corta m.
    const gratis = planRepeats({
      mode: 'training',
      scenarios: 50,
      repeats: 'auto',
      cost: { baseUsd: 0, perRepeatUsd: 0, budgetUsd: 0 },
    });
    expect(gratis.m).toBe(4);
  });

  it('explícito: m é respeitado e m=1 é no-op documentado', () => {
    const p3 = planRepeats({ mode: 'variation', scenarios: 12, repeats: 3 });
    expect(p3.m).toBe(3);
    expect(p3.source).toBe('explicit');
    expect(p3.observations).toBe(36);
    expect(p3.pairs).toBe(12);
    const p1 = planRepeats({ mode: 'training', scenarios: 12, repeats: 1 });
    expect(p1.m).toBe(1);
    expect(p1.notes.join(' ')).toMatch(/sem repetição/);
    // Sem o campo: default m=1 e NENHUMA linha de plano (record/output de main).
    const d = planRepeats({ mode: 'training', scenarios: 12 });
    expect(d.m).toBe(1);
    expect(d.source).toBe('default');
    expect(formatRepeatsPlanLines(d)).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// 3. Agregação: média por cenário + verdictsByRep na forma do agente
// ---------------------------------------------------------------------------

describe('E4 — agregação das repetições (cenários 1 e 2)', () => {
  it('cenário 1: m=3 com resolve/nao/resolve → nota 0,667 e TRÊS entradas em verdictsByRep', () => {
    const agg = aggregateRepVerdicts({ a: ['resolve', 'nao', 'resolve'] });
    expect(agg.verdictsByRep.a).toEqual(['resolve', 'nao', 'resolve']);
    expect(agg.verdictsByRep.a).toHaveLength(3);
    expect(agg.meanScoreByContestant.a).toBeCloseTo(0.667, 3);
    expect(agg.meanScoreByContestant.a).toBeCloseTo(2 / 3, 5);
    // Veredito categórico agregado (compat): mediana inferior/maioria = resolve.
    expect(agg.verdictByContestant.a).toBe('resolve');
    expect(agg.repIncomplete).toEqual({});
    expect(agg.verdictErrorByContestant).toEqual({});
    // A média é exatamente a de VERDICT_SCORE das reps (nunca soma/n×m).
    expect(meanVerdictScore(['resolve', 'nao', 'resolve'])).toBeCloseTo(2 / 3, 5);
  });

  it('cenário 2: uma rep com erro de infra → média das válidas, cenário MARCADO; todas inválidas → sem nota', () => {
    const parcial = aggregateRepVerdicts(
      { a: ['resolve', undefined, 'resolve'] },
      {
        errorsByRep: {
          a: [
            undefined,
            { kind: 'competitor_error', message: 'erro de infraestrutura' },
            undefined,
          ],
        },
      },
    );
    expect(parcial.verdictsByRep.a).toEqual(['resolve', 'resolve']);
    expect(parcial.meanScoreByContestant.a).toBe(1);
    expect(parcial.repIncomplete.a).toBe(1); // cenário marcado (1 rep sem veredito)
    expect(parcial.verdictByContestant.a).toBe('resolve');
    // O erro de UMA rep não transforma o cenário em "sem veredito".
    expect(parcial.verdictErrorByContestant).toEqual({});

    // outra mistura: válidas parcial + nao (uma rep com erro) → média 0,25.
    const media = aggregateRepVerdicts(
      { a: ['parcial', undefined, 'nao'] },
      { errorsByRep: { a: [undefined, { kind: 'judge_failed', message: 'juiz caiu' }, undefined] } },
    );
    expect(media.meanScoreByContestant.a).toBeCloseTo(0.25, 6);
    expect(media.verdictsByRep.a).toEqual(['parcial', 'nao']);
    expect(media.repIncomplete.a).toBe(1);
    expect(media.verdictByContestant.a).toBe('nao');

    // TODAS inválidas: sem verdictsByRep, sem média, com motivo e repIncomplete=3.
    const todas = aggregateRepVerdicts(
      { a: [undefined, undefined, undefined] },
      {
        errorsByRep: {
          a: [
            { kind: 'competitor_error', message: 'timeout' },
            { kind: 'judge_failed', message: 'juiz caiu' },
            { kind: 'competitor_error', message: 'timeout' },
          ],
        },
      },
    );
    expect(todas.verdictsByRep).toEqual({});
    expect(todas.meanScoreByContestant).toEqual({});
    expect(todas.verdictByContestant).toEqual({});
    expect(todas.repIncomplete.a).toBe(3);
    expect(todas.verdictErrorByContestant.a?.kind).toBe('competitor_error');
  });

  it('agrega ReferenceJudgeResult das m reps preservando a forma do agente', () => {
    const rep0 = refJudge(
      { a: 'resolve', b: 'nao' },
      {
        decisionByContestant: {
          a: { verdict: 'resolve', band: 'auto', motivo: 'm0', source: 'decision' },
          b: { verdict: 'nao', band: 'hitl', motivo: 'm0b', source: 'decision' },
        },
      },
    );
    const rep1 = refJudge(
      { a: 'nao', b: 'nao' },
      {
        verdictErrorByContestant: { b: { kind: 'competitor_error', message: 'infra' } },
        decisionByContestant: {
          a: { verdict: 'nao', band: 'abstain', motivo: 'm1', source: 'decision' },
        },
      },
    );
    const rep2 = refJudge(
      { a: 'resolve', b: 'parcial' },
      {
        verdictSourceByContestant: { a: 'ground-truth', b: 'judge' },
        decisionByContestant: {
          a: { verdict: 'resolve', band: 'auto', motivo: 'm2', source: 'decision' },
          b: { verdict: 'parcial', band: 'auto', motivo: 'm2b', source: 'decision' },
        },
      },
    );
    // rep1 sem veredito para b (erro de infra); b tem 2 válidas (nao, parcial).
    const bRep1 = rep1.verdictByContestant;
    delete bRep1.b;
    delete rep1.explanationByContestant.b;
    delete rep1.verdictSourceByContestant?.b;
    const agg = aggregateReferenceJudgeReps([rep0, rep1, rep2], ['a', 'b']);
    expect(agg.verdictsByRep?.a).toEqual(['resolve', 'nao', 'resolve']);
    expect(agg.meanScoreByContestant?.a).toBeCloseTo(2 / 3, 5);
    expect(agg.verdictByContestant.a).toBe('resolve');
    // b: rep1 sem veredito (erro de infra) → 2 válidas (nao, parcial) = média 0,25
    // e cenário MARCADO com repIncomplete=1; não vira "sem veredito".
    expect(agg.verdictsByRep?.b).toEqual(['nao', 'parcial']);
    expect(agg.meanScoreByContestant?.b).toBeCloseTo(0.25, 6);
    expect(agg.verdictByContestant.b).toBe('nao');
    expect(agg.repIncomplete).toEqual({ b: 1 });
    // Célula de decisão representativa = PIOR banda entre as reps (histórico de
    // escalada da F6 não subestima): a = abstain; b = hitl.
    expect(agg.decisionByContestant?.a?.band).toBe('abstain');
    expect(agg.decisionByContestant?.b?.band).toBe('hitl');
    // Explicação/origem vêm da rep que votou o agregado (a: rep0 'resolve').
    expect(agg.explanationByContestant.a).toBe('explicação a');
    expect(agg.verdictSourceByContestant?.a).toBe('judge');
  });

  it('agrega listwise (fallback sem gabarito): ranking por média + verdictsByRep', () => {
    const j = (v: Record<string, Verdict>, ranked: string[]): JudgeResult => ({
      rankedContestantIds: ranked,
      acceptableByContestant: Object.fromEntries(Object.entries(v).map(([id, x]) => [id, x !== 'nao'])),
      verdictByContestant: v,
      judges: [],
      blindMap: {},
      rawJudgeText: '',
    });
    const agg = aggregateJudgeResults(
      [j({ a: 'resolve', b: 'nao' }, ['a', 'b']), j({ a: 'nao', b: 'parcial' }, ['b', 'a'])],
      ['a', 'b'],
    );
    expect(agg.verdictsByRep?.a).toEqual(['resolve', 'nao']);
    expect(agg.meanScoreByContestant?.a).toBeCloseTo(0.5, 6);
    expect(agg.meanScoreByContestant?.b).toBeCloseTo(0.25, 6);
    expect(agg.rankedContestantIds).toEqual(['a', 'b']);
    expect(agg.meanScoreByContestant).toBeDefined();
  });

  it('responsesOfRep separa as m respostas por repetição', () => {
    const r = (contestantId: string, rep?: number): CompetitorResponse => ({
      contestantId,
      modelId: 'm',
      text: `${contestantId}#${rep ?? 0}`,
      latencyMs: 1,
      tokensIn: 1,
      tokensOut: 1,
      costUsd: 0,
      status: 'ok',
      ...(rep !== undefined ? { rep } : {}),
    });
    const responses = [r('a', 0), r('b', 0), r('a', 1), r('b', 1), r('a', 2), r('b', 2)];
    expect(responsesOfRep(responses, 1, ['a', 'b']).map((x) => x.text)).toEqual(['a#1', 'b#1']);
    // Sem `rep` (m=1) responde como rep 0.
    expect(responsesOfRep([r('a'), r('b')], 0, ['a', 'b']).map((x) => x.text)).toEqual(['a#0', 'b#0']);
  });
});

// ---------------------------------------------------------------------------
// 4. Laboratório: m=4 reduz o desvio da diferença pareada em ≥ 35%
// ---------------------------------------------------------------------------

describe('E4 — laboratório (gateLab): 50 cenários e ruído padrão', () => {
  it('m=4 reduz o desvio da diferença pareada em 35% ou mais', () => {
    // Sessão com 50 cenários, K=1 candidata NULA (mesmo latente do controle) e
    // o ruído padrão do §1 (troca 6,4%, base 79%). Repetição = nova execução de
    // ruído do MESMO latente (é o que `sampling.repeats` faz no orquestrador).
    const session = createLabSession({
      n: 50,
      K: 1,
      effectVariants: 0,
      holdoutRatio: 0,
      baseAccuracy: 0.79,
      retestFlip: 0.064,
      verdicts: 'binary',
      seed: 0xe4,
    });
    const indices = session.selectionScenarios;
    expect(indices).toHaveLength(50);
    const diffsAt = (m: number): number[] => {
      // A média das m execuções por cenário é a "nota do cenário"; a diferença
      // pareada é (candidata − controle) POR CENÁRIO (nunca n×m).
      const acc = new Map<number, { c: number; k: number[] }>();
      for (const i of indices) acc.set(i, { c: 0, k: [] });
      for (let r = 0; r < m; r += 1) {
        for (const rev of session.reveal(indices)) {
          const slot = acc.get(rev.scenario)!;
          slot.c += rev.control as number;
          slot.k.push((rev.candidates[0] as number) ?? 0);
        }
      }
      return indices.map((i) => {
        const slot = acc.get(i)!;
        const controle = slot.c / m;
        const cand = slot.k.reduce((s, x) => s + x, 0) / m;
        return cand - controle;
      });
    };
    const sd = (xs: number[]): number => {
      const media = xs.reduce((s, x) => s + x, 0) / xs.length;
      const v = xs.reduce((s, x) => s + (x - media) ** 2, 0) / (xs.length - 1);
      return Math.sqrt(v);
    };
    const sd1 = sd(diffsAt(1));
    const sd4 = sd(diffsAt(4));
    // Ruído padrão: σd ≈ √0,064 ≈ 0,235–0,26; repetir 4× corta o desvio ~50%.
    expect(sd1).toBeGreaterThan(0.15);
    const reducao = 1 - sd4 / sd1;
    expect(reducao).toBeGreaterThanOrEqual(0.35);
    // A conta do planejador também prevê ≥ 35% (com 50 cenários o desvio
    // amostral do medido é grande; o critério é a redução medida ≥ 35%).
    const prevista = predictedStdReduction(4, 0.064, 0.016);
    expect(prevista).toBeGreaterThanOrEqual(0.35);
    // E o desvio previsto em m=1 bate com o ruído padrão (√(dentro+entre)).
    expect(predictedPairedStd(1, 0.064, 0.016)).toBeCloseTo(Math.sqrt(0.08), 4);
  });
});

// ---------------------------------------------------------------------------
// 5. Configuração: liberação do campo, recusa no compare e no agente
// ---------------------------------------------------------------------------

const ARENA_COMPARE = {
  format: 'arena-config@1',
  mode: 'compare',
  theme: 'suporte',
  stages: 3,
  models: { datagen: 'a/datagen', judges: ['a/judge'], competitors: ['a/c1', 'a/c2'] },
};

const RUN_COMPARE = {
  mode: 'compare',
  theme: 'suporte',
  stages: 3,
  datagenModelId: 'a/datagen',
  judgeModelIds: ['a/judge'],
  competitorModelIds: ['a/c1', 'a/c2'],
};

const RUN_VARIATION = {
  mode: 'variation',
  theme: 'suporte',
  stages: 2,
  datagenModelId: 'a/datagen',
  judgeModelIds: ['a/judge'],
  referenceModelId: 'a/ref',
  contestantModelId: 'a/c',
  techniqueIds: ['persona', 'cot'],
  customStages: [
    { question: 'q0', productContext: 'ctx', maxTokens: 100, reference: 'r0' },
    { question: 'q1', productContext: 'ctx', maxTokens: 100, reference: 'r1' },
  ],
};

describe('E4 — sampling.repeats é LIBERADO (schema) e recusado onde não vale', () => {
  it('cenário 6: compare com sampling.repeats é recusado exit 3 citando o repeats do compare', () => {
    for (const [lado, parse] of [
      ['Node', parseArenaConfig],
      ['web', parseArenaConfigWeb],
    ] as const) {
      const arena = parse({ ...ARENA_COMPARE, sampling: { repeats: 3 } });
      expect(arena.ok, lado).toBe(false);
      if (!arena.ok) {
        expect(arena.code, lado).toBe('config.sampling_repeats_compare');
        expect(arena.error, lado).toContain('repeats');
        expect(arena.error, lado).toMatch(/compare/);
      }
    }
    const cru = parseRunConfig({ ...RUN_COMPARE, sampling: { repeats: 3 } });
    expect(cru.ok).toBe(false);
    if (!cru.ok) {
      expect(cru.code).toBe('config.sampling_repeats_compare');
      expect(cru.error).toContain('repeats');
    }
    // Os dois juntos nunca valem (compare.repeats + sampling.repeats): mesma recusa.
    const ambos = parseRunConfig({
      ...RUN_COMPARE,
      repeats: 2,
      sampling: { repeats: 3 },
    });
    expect(ambos.ok).toBe(false);
    if (!ambos.ok) expect(ambos.code).toBe('config.sampling_repeats_compare');
  });

  it('agente + sampling.repeats (≠1) é recusado; `repeats: 1` é no-op aceito', () => {
    const agente = {
      executor: 'pi',
      executorVersion: '0.0.0-fake',
      limits: { maxCostUsd: 0.05 },
    };
    const base = {
      mode: 'training',
      theme: 'suporte',
      stages: 2,
      datagenModelId: 'a/datagen',
      judgeModelIds: ['a/judge'],
      referenceModelId: 'a/ref',
      contestantModelId: 'a/c',
      iterations: 2,
      techniqueIds: ['persona', 'cot'],
      agent: agente,
    };
    const com3 = parseRunConfig({ ...base, sampling: { repeats: 3 } });
    expect(com3.ok).toBe(false);
    if (!com3.ok) {
      expect(com3.code).toBe('config.sampling_repeats_agent');
      expect(com3.error).toContain('agent.repetitions');
    }
    const comAuto = parseRunConfig({ ...base, sampling: { repeats: 'auto' } });
    expect(comAuto.ok).toBe(false);
    if (!comAuto.ok) expect(comAuto.code).toBe('config.sampling_repeats_agent');
    const com1 = parseRunConfig({ ...base, sampling: { repeats: 1 } });
    expect(com1.ok, com1.ok ? '' : com1.error).toBe(true);
  });

  it('train/vary aceitam 1..5 e auto (schema + arena-config); RunConfig preserva o campo', () => {
    const r = parseRunConfig({ ...RUN_VARIATION, sampling: { repeats: 'auto' } });
    expect(r.ok, r.ok ? '' : r.error).toBe(true);
    if (r.ok) expect(r.config.sampling?.repeats).toBe('auto');
    for (const repeats of [1, 3, 5] as const) {
      const p = parseRunConfig({ ...RUN_VARIATION, sampling: { repeats } });
      expect(p.ok, p.ok ? '' : p.error).toBe(true);
    }
    // Fora da faixa / valor inválido: erro de schema (exit 3), não pendência.
    for (const ruins of [0, 6, '3', 'off']) {
      const p = parseRunConfig({ ...RUN_VARIATION, sampling: { repeats: ruins } });
      expect(p.ok).toBe(false);
      if (!p.ok) expect(p.code).not.toBe('config.feature_pending');
    }
    const arena = parseArenaConfig({
      format: 'arena-config@1',
      mode: 'variation',
      theme: 'suporte',
      stages: 2,
      prompt: { text: 'Base.' },
      models: { datagen: 'a/datagen', judges: ['a/judge'], reference: 'a/ref', contestant: 'a/c' },
      variation: { techniques: ['cot', 'persona'] },
      scenarios: RUN_VARIATION.customStages.map((s) => ({ ...s, id: s.question, reference: s.reference })),
      sampling: { repeats: 3 },
    });
    expect(arena.ok, arena.ok ? '' : arena.error).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// 6. Estimativa e `--dry-run` (cenário 5)
// ---------------------------------------------------------------------------

const CATALOGO = [
  { id: 'fake/a', name: 'fake/a', context_length: 128_000, pricing: { prompt: '0.000001', completion: '0.000002' }, supported_parameters: ['temperature'] },
  { id: 'fake/ref', name: 'fake/ref', context_length: 128_000, pricing: { prompt: '0.000001', completion: '0.000002' }, supported_parameters: ['temperature'] },
  { id: 'fake/judge', name: 'fake/judge', context_length: 128_000, pricing: { prompt: '0.000003', completion: '0.000015' }, supported_parameters: ['temperature'] },
  { id: 'fake/opt', name: 'fake/opt', context_length: 128_000, pricing: { prompt: '0.000002', completion: '0.000004' }, supported_parameters: ['temperature'] },
];
const MODELS = parseModelsPayload({ data: CATALOGO });
const OPTS_EST = { calibration: new CostCalibration(), decisionHistory: [] as unknown[] };

const stageSpec = (i: number, over: Partial<StageSpec> = {}): StageSpec => ({
  question: `Pergunta ${i}: como faço a troca?`,
  productContext: 'Loja; troca em 30 dias com nota.',
  maxTokens: 200,
  reference: `Gabarito ${i}: 30 dias com nota.`,
  ...over,
});

const ROTULADO: Partial<StageSpec> = { expected: 'ok', labelSet: ['ok', 'falha'] };

function variacaoConfig(over: Partial<RunConfig> = {}): RunConfig {
  return {
    mode: 'variation',
    theme: 'suporte',
    stages: 4,
    customStages: Array.from({ length: 4 }, (_, i) => stageSpec(i, ROTULADO)),
    datagenModelId: 'fake/opt',
    judgeModelIds: ['fake/judge'],
    referenceModelId: 'fake/ref',
    referenceJudging: true,
    contestantModelId: 'fake/a',
    basePrompt: 'Você é um atendente cordial.',
    techniqueIds: ['persona', 'cot'],
    promptOptimization: true,
    optimizerModelId: 'fake/opt',
    finalists: 2,
    duels: false,
    judgeEngine: 'llm',
    ...over,
  } as RunConfig;
}

describe('E4 — cenário 5: estimativa multiplica competidor/juiz sem rótulo por m; gabarito 1×', () => {
  it('m=3 com cenários ROTULADOS: competidor triplica, juiz fica ZERO, gabarito 1× por cenário', () => {
    const m1 = estimateRunCost(estimateInputFromConfig(variacaoConfig()), MODELS, OPTS_EST);
    const m3 = estimateRunCost(
      estimateInputFromConfig(variacaoConfig({ sampling: { repeats: 3 } })),
      MODELS,
      OPTS_EST,
    );
    expect(m1.byRole.judge).toBe(0);
    expect(m3.byRole.judge).toBe(0);
    expect(m3.byRole.duel).toBe(0);
    expect(m1.byRole.gabarito).toBeGreaterThan(0);
    expect(m3.byRole.gabarito).toBeCloseTo(m1.byRole.gabarito, 10); // gabarito continua 1×
    expect(m3.byRole.competitor).toBeCloseTo(3 * m1.byRole.competitor, 8); // competidor 3×
    expect(m3.byRole.rewriter).toBeCloseTo(m1.byRole.rewriter, 10); // rewriter 1×
    expect(m3.byRole.datagen).toBeCloseTo(m1.byRole.datagen, 10);
    expect(m3.assumptions.repeats).toBe(3);
    expect(m3.assumptions.repeatsPlan?.m).toBe(3);
    expect(m3.assumptions.repeatsPlan?.pairs).toBe(4);
    expect(m3.assumptions.repeatsPlan?.observations).toBe(12);
    expect(m3.point).toBeGreaterThan(m1.point);
  });

  it('m=3 sem rótulo: competidor E juiz/duelo triplicam; gabarito 1×', () => {
    const semRotulo = (repeats?: number) =>
      variacaoConfig({
        duels: true,
        finalists: 2,
        customStages: Array.from({ length: 4 }, (_, i) => stageSpec(i)),
        ...(repeats !== undefined ? { sampling: { repeats } } : {}),
      });
    const m1 = estimateRunCost(estimateInputFromConfig(semRotulo()), MODELS, OPTS_EST);
    const m3 = estimateRunCost(estimateInputFromConfig(semRotulo(3)), MODELS, OPTS_EST);
    expect(m1.byRole.judge).toBeGreaterThan(0);
    expect(m3.byRole.judge).toBeCloseTo(3 * m1.byRole.judge, 8);
    expect(m3.byRole.competitor).toBeCloseTo(3 * m1.byRole.competitor, 8);
    expect(m3.byRole.gabarito).toBeCloseTo(m1.byRole.gabarito, 10);
  });

  it('reavaliação/holdout do treino também multiplicam por m (gabarito 1×)', () => {
    const treino = (repeats?: number): RunConfig =>
      ({
        ...variacaoConfig({
          mode: 'training',
          iterations: 1,
          basePrompt: 'Base.',
          holdoutRatio: 0.3,
          duels: false,
          finalists: 0,
          customStages: Array.from({ length: 10 }, (_, i) => stageSpec(i)),
        }),
        ...(repeats !== undefined ? { sampling: { repeats } } : {}),
      }) as RunConfig;
    const m1 = estimateRunCost(estimateInputFromConfig(treino(), { holdoutStages: 3 }), MODELS, OPTS_EST);
    const m3 = estimateRunCost(
      estimateInputFromConfig(treino(3), { holdoutStages: 3 }),
      MODELS,
      OPTS_EST,
    );
    expect(m1.byRole.judge).toBeGreaterThan(0);
    expect(m3.byRole.judge).toBeCloseTo(3 * m1.byRole.judge, 8);
    expect(m3.byRole.competitor).toBeCloseTo(3 * m1.byRole.competitor, 8);
    expect(m3.byRole.gabarito).toBeCloseTo(m1.byRole.gabarito, 10);
  });

  it('`--dry-run` (pré-voo): m=3 rotulado → competidor 3×, juiz 0, gabarito 1×; plano no estimate', async () => {
    const deps: PreflightDeps = {
      loadCatalog: async () => ({
        models: MODELS,
        catalogSource: 'disk' as const,
        catalogScope: 'key' as const,
        fetchedAt: Date.now(),
      }),
      checkKey: async () => ({ limitRemainingUsd: 1000 }),
      info: () => undefined,
      warn: () => undefined,
    };
    const cfgBase = variacaoConfig({ customStages: Array.from({ length: 4 }, (_, i) => stageSpec(i, ROTULADO)), budgetUsd: 100 });
    const input = (c: RunConfig) => ({
      config: c,
      budget: { kind: 'usd' as const, usd: 100 },
      apiKey: 'sk-or-v1-fake-key-para-teste-0000000000',
      yes: true,
      force: false,
      agentContext: false,
    });
    const semRep = await runPreflight(input(cfgBase), deps, 'dry-run');
    const comRep = await runPreflight(
      input({ ...cfgBase, sampling: { repeats: 3 } }),
      deps,
      'dry-run',
    );
    expect(semRep.estimate.byRole.judge).toBe(0);
    expect(comRep.estimate.byRole.judge).toBe(0);
    expect(comRep.estimate.byRole.gabarito).toBeCloseTo(semRep.estimate.byRole.gabarito, 8);
    expect(comRep.estimate.byRole.competitor).toBeCloseTo(3 * semRep.estimate.byRole.competitor, 6);
    expect(comRep.estimate.assumptions.repeats).toBe(3);
    expect(comRep.estimate.assumptions.repeatsPlan?.m).toBe(3);
    expect(comRep.wouldRefuse).toEqual([]);
  });

  it('auto no pré-voo: ruído desprezível (σd=0) → m=1; ruído padrão → m=4', async () => {
    const deps: PreflightDeps = {
      loadCatalog: async () => ({
        models: MODELS,
        catalogSource: 'disk' as const,
        catalogScope: 'key' as const,
        fetchedAt: Date.now(),
      }),
      checkKey: async () => ({ limitRemainingUsd: 1000 }),
      info: () => undefined,
      warn: () => undefined,
    };
    const base = {
      ...variacaoConfig({
        customStages: Array.from({ length: 10 }, (_, i) => stageSpec(i, ROTULADO)),
        budgetUsd: 100,
        sampling: { repeats: 'auto' as const },
      }),
    };
    const input = (repeatsNoise: { sigmaD: number; source: 'measured' }) => ({
      config: base,
      repeatsNoise,
      budget: { kind: 'usd' as const, usd: 100 },
      apiKey: 'sk-or-v1-fake-key-para-teste-0000000000',
      yes: true,
      force: false,
      agentContext: false,
    });
    const zero = await runPreflight(input({ sigmaD: 0, source: 'measured' }), deps, 'dry-run');
    expect(zero.estimate.assumptions.repeats).toBe(1);
    expect(zero.estimate.assumptions.repeatsPlan?.m).toBe(1);
    expect(zero.estimate.assumptions.repeatsPlan?.notes.join(' ')).toMatch(/desprezível/);
    const padrao = await runPreflight(input({ sigmaD: Math.sqrt(0.064), source: 'measured' }), deps, 'dry-run');
    expect(padrao.estimate.assumptions.repeats).toBe(4);
    expect(padrao.estimate.assumptions.repeatsPlan?.m).toBe(4);
  });

  it('diálogo de custo (SPA/API): drivers de competidor ×3, gabarito 1× e plano nas premissas', () => {
    const rotulado = Array.from({ length: 4 }, (_, i) => stageSpec(i, ROTULADO));
    const base = estimateLaunchCost(variacaoConfig({ customStages: rotulado }), MODELS);
    const com3 = estimateLaunchCost(
      variacaoConfig({ customStages: rotulado, sampling: { repeats: 3 } }),
      MODELS,
    );
    const driver = (e: ReturnType<typeof estimateLaunchCost>, role: string) =>
      e.drivers.find((d) => d.role === role);
    expect(driver(com3, 'competitor')!.calls).toBe(3 * driver(base, 'competitor')!.calls);
    expect(driver(com3, 'gabarito')!.calls).toBe(driver(base, 'gabarito')!.calls);
    expect(driver(com3, 'judge')).toBeUndefined(); // rotulado: zero juiz
    expect(com3.assumptions.repeats).toBe(3);
    expect(com3.assumptions.repeatsPlan?.m).toBe(3);
    expect(com3.high).toBeGreaterThan(base.high);
  });
});

// ---------------------------------------------------------------------------
// 7. Gate com 50 cenários × m=4: n = 50 pares (nunca 200)
// ---------------------------------------------------------------------------

describe('E4 — cenário 3: gate com 50 cenários e m=4 usa 50 pares', () => {
  it('o p do gate usa n cenários (nunca n×m) e a nota é a média por cenário', () => {
    const contestants: Contestant[] = [
      { id: 'original', label: 'Original', modelId: 'fake/a', systemPrompt: 'base', isOriginal: true },
      { id: 'v1', label: 'V1', modelId: 'fake/a', systemPrompt: 'novo' },
    ];
    const stages: StageRecord[] = Array.from({ length: 50 }, (_, i) => {
      const spec = stageSpec(i);
      return {
        index: i,
        spec,
        responses: [],
        startedAt: '2026-12-14T00:00:00.000Z',
        referenceJudge: {
          verdictByContestant: { original: 'nao', v1: 'resolve' },
          explanationByContestant: { original: 'x', v1: 'y' },
          verdictSourceByContestant: { original: 'judge', v1: 'judge' },
          verdictsByRep: {
            original: ['nao', 'nao', 'nao', 'nao'],
            v1: ['resolve', 'resolve', 'resolve', 'resolve'],
          },
          meanScoreByContestant: { original: 0, v1: 1 },
          judgeModelId: 'juiz/x',
        },
      };
    });
    // Só a média por cenário alimenta o pareamento/gate.
    const scores = stageScoresByContestant(stages, ['original', 'v1']);
    expect(scores.original).toHaveLength(50);
    expect(scores.v1).toHaveLength(50);
    expect(scores.v1.every((s) => s === 1)).toBe(true);
    expect(scores.original.every((s) => s === 0)).toBe(true);

    const gate = evaluateSelectionGate({
      stages,
      contestants,
      iteration: 1,
      controlId: 'original',
      config: { holdoutRatio: 0 },
      minGain: 5,
      alpha: 0.05,
      iterations: 5_000,
      seed: 1,
    });
    expect(gate.pick.gate?.pairing.nEfetivo).toBe(50);
    expect(gate.pick.gate?.test.nScenarios).toBe(50);
    expect(gate.pick.gate?.decision).toBe('promoted');
    expect(gate.pick.isWinner).toBe(true);
    expect(gate.scoresById.v1).toHaveLength(50);
    expect(gate.scoresById.original).toHaveLength(50);
  });

  it('diferença média de 0,667 por cenário propaga a média (não a contagem de reps)', () => {
    const contestants: Contestant[] = [
      { id: 'original', label: 'Original', modelId: 'fake/a', systemPrompt: 'base', isOriginal: true },
      { id: 'v1', label: 'V1', modelId: 'fake/a', systemPrompt: 'novo' },
    ];
    const stages: StageRecord[] = Array.from({ length: 50 }, (_, i) => ({
      index: i,
      spec: stageSpec(i),
      responses: [],
      startedAt: '2026-12-14T00:00:00.000Z',
      referenceJudge: {
        verdictByContestant: { original: 'nao', v1: 'resolve' },
        explanationByContestant: { original: 'x', v1: 'y' },
        verdictsByRep: {
          original: ['nao', 'nao', 'parcial', 'nao'],
          v1: ['resolve', 'resolve', 'parcial', 'resolve'],
        },
        meanScoreByContestant: {
          original: Number(((0 + 0 + 0.5 + 0) / 4).toFixed(6)),
          v1: Number(((1 + 1 + 0.5 + 1) / 4).toFixed(6)),
        },
        judgeModelId: 'juiz/x',
      },
    }));
    const scores = stageScoresByContestant(stages, ['original', 'v1']);
    expect(scores.original[0]).toBe(0.125);
    expect(scores.v1[0]).toBe(0.875);
    const gate = evaluateSelectionGate({
      stages,
      contestants,
      iteration: 1,
      controlId: 'original',
      config: { holdoutRatio: 0 },
      minGain: 5,
      iterations: 5_000,
      seed: 1,
    });
    expect(gate.pick.gate?.pairing.nEfetivo).toBe(50);
    expect(gate.pick.gate?.gainPp).toBeCloseTo(75, 6); // 0,875 − 0,125 = 75 p.p.
  });
});

// ---------------------------------------------------------------------------
// 8. Orquestrador (gateway falso): m respostas por cenário, média, orçamento
// ---------------------------------------------------------------------------

describe('E4 — orquestrador: record com m respostas por cenário', () => {
  const KEY = 'sk-or-v1-fake-key-para-teste-0000000000';
  let dir = '';
  let dataDirAnterior = '';
  let prevGw: ReturnType<typeof setDefaultGateway>;

  beforeAll(() => {
    dataDirAnterior = getDataDir();
    dir = mkdtempSync(join(tmpdir(), 'pb-e4-orch-'));
    setDataDir(dir);
  });
  afterAll(() => {
    setDataDir(dataDirAnterior);
    rmSync(dir, { recursive: true, force: true });
  });
  afterEach(() => {
    if (prevGw) setDefaultGateway(prevGw);
  });

  function gatewayE4(opts: { custoCompetidor?: number; custoGeral?: number; estavel?: boolean } = {}) {
    const counts = new Map<string, number>();
    const fake = fakeOpenRouter({
      catalog: ['fake/a', 'fake/ref', 'fake/judge', 'fake/gen', 'fake/opt'].map((id) =>
        catalogItem(id, 1e-9, 1e-9),
      ),
      chat: (req) => {
        if (req.model === 'fake/a') {
          const k = `${req.system}\u0000${req.user}`;
          const n = counts.get(k) ?? 0;
          counts.set(k, n + 1);
          const rotulo = req.system === 'PROMPT_A' ? 'A' : 'B';
          return {
            text: `resp ${rotulo} r${n}`,
            ...(opts.custoCompetidor !== undefined
              ? { usage: { cost: opts.custoCompetidor, prompt_tokens: 10, completion_tokens: 10 } }
              : {}),
          };
        }
        if (req.model === 'fake/judge') {
          const cand = candidateOf(req) ?? '';
          const par = Number(/Pergunta (\d+)/.exec(questionOf(req))?.[1] ?? 0) % 2 === 0;
          const veredito: Verdict = opts.estavel
            ? cand.includes('A')
              ? par
                ? 'resolve'
                : 'nao'
              : par
                ? 'nao'
                : 'resolve'
            : cand.includes('A')
              ? cand.includes('r1')
                ? 'nao'
                : 'resolve'
              : 'parcial';
          return {
            text: pointwiseReply(req, veredito),
            ...(opts.custoGeral !== undefined
              ? { usage: { cost: opts.custoGeral, prompt_tokens: 10, completion_tokens: 10 } }
              : {}),
          };
        }
        return {
          text: 'Referência: 30 dias com nota fiscal.',
          ...(opts.custoGeral !== undefined
            ? { usage: { cost: opts.custoGeral, prompt_tokens: 10, completion_tokens: 10 } }
            : {}),
        };
      },
    });
    return { fake, counts };
  }

  const CONTESTANTS_E4: Contestant[] = [
    { id: 'original', label: 'Original', modelId: 'fake/a', systemPrompt: 'PROMPT_A', isOriginal: true },
    { id: 'v1', label: 'V1', modelId: 'fake/a', systemPrompt: 'PROMPT_B' },
  ];

  function configE4(repeats?: number, over: Partial<RunConfig> = {}): RunConfig {
    return {
      mode: 'variation',
      theme: 'suporte',
      stages: 5,
      customStages: Array.from({ length: 5 }, (_, i) => stageSpec(i, { reference: undefined })),
      datagenModelId: 'fake/gen',
      judgeModelIds: ['fake/judge'],
      referenceModelId: 'fake/ref',
      referenceJudging: true,
      contestantModelId: 'fake/a',
      judgeEngine: 'llm',
      duels: false,
      finalists: 0,
      budgetUsd: 10,
      timeoutMs: 5_000,
      ...(repeats !== undefined ? { sampling: { repeats } } : {}),
      ...over,
    } as RunConfig;
  }

  it('cenário 1: m=3 → 3 respostas por cenário (rep 0..2), verdictsByRep do agente, nota 0,667 = média', async () => {
    const { fake } = gatewayE4();
    prevGw = setDefaultGateway(createGateway({ fetch: fake.fetch, sleep: noSleep }));
    const rec = await runToCompletion(configE4(3), KEY, { contestants: CONTESTANTS_E4 });
    expect(rec.status, rec.error).toBe('finished');
    // O record guarda UMA etapa por cenário (nunca n×m) com as m respostas.
    expect(rec.stages).toHaveLength(5);
    expect(rec.config.sampling?.repeats).toBe(3);
    for (const st of rec.stages) {
      expect(st.responses).toHaveLength(6); // 2 contestants × 3 reps
      expect(st.responses.filter((r) => r.contestantId === 'original').map((r) => r.rep)).toEqual([0, 1, 2]);
      expect(st.responses.filter((r) => r.contestantId === 'v1').map((r) => r.rep)).toEqual([0, 1, 2]);
      const rj = st.referenceJudge!;
      expect(rj.verdictsByRep?.original).toEqual(['resolve', 'nao', 'resolve']);
      expect(rj.verdictsByRep?.v1).toEqual(['parcial', 'parcial', 'parcial']);
      expect(rj.meanScoreByContestant?.original).toBeCloseTo(2 / 3, 5);
      expect(rj.meanScoreByContestant?.v1).toBeCloseTo(0.5, 6);
      expect(rj.verdictByContestant.original).toBe('resolve'); // agregado (compat)
      expect(rj.verdictByContestant.v1).toBe('parcial');
      expect(rj.repIncomplete).toBeUndefined(); // todas as reps válidas
      // Judge sintetizado ordena pela MÉDIA (0,667 > 0,5).
      expect(st.judge?.rankedContestantIds).toEqual(['original', 'v1']);
    }
    // Judge-score = média das médias por cenário (nunca n×m).
    expect(rec.judgeScoreByContestant?.original).toBeCloseTo((2 / 3) * 100, 3);
    expect(rec.judgeScoreByContestant?.v1).toBeCloseTo(50, 3);
    // Chamadas: 5 cenários × 2 contestants × 3 reps = 30 competidor e 30 juiz;
    // gabarito continua 1× por cenário (5).
    const chamadas = (model: string) => fake.requests.filter((r) => r.model === model && r.method === 'POST').length;
    expect(chamadas('fake/a')).toBe(30);
    expect(chamadas('fake/judge')).toBe(30);
    expect(chamadas('fake/ref')).toBe(5);
    // m explícito não anexa plano de `auto`; o plano vem do --dry-run/estimate.
    expect(rec.repeatsPlan).toBeUndefined();
  });

  it('m=1 (campo ausente ou repeats:1): record sem rep/verdictsByRep/mean — idêntico ao de antes', async () => {
    for (const repeats of [undefined, 1] as const) {
      const { fake } = gatewayE4();
      prevGw = setDefaultGateway(createGateway({ fetch: fake.fetch, sleep: noSleep }));
      const rec = await runToCompletion(configE4(repeats), KEY, { contestants: CONTESTANTS_E4 });
      expect(rec.status, rec.error).toBe('finished');
      for (const st of rec.stages) {
        expect(st.responses).toHaveLength(2); // 1 por contestant
        expect(st.responses.some((r) => r.rep !== undefined)).toBe(false);
        expect(st.referenceJudge?.verdictsByRep).toBeUndefined();
        expect(st.referenceJudge?.repIncomplete).toBeUndefined();
        expect(st.referenceJudge?.meanScoreByContestant).toBeUndefined();
        expect(st.judge?.rankedContestantIds).toEqual(['original', 'v1']);
      }
      expect(rec.repeatsPlan).toBeUndefined();
      expect(rec.config.sampling?.repeats).toBe(repeats);
      const chamadas = (model: string) => fake.requests.filter((r) => r.model === model && r.method === 'POST').length;
      expect(chamadas('fake/a')).toBe(10);
      expect(chamadas('fake/judge')).toBe(10);
      expect(chamadas('fake/ref')).toBe(5);
    }
  });

  it('orçamento estourado NO MEIO das repetições corta a etapa inteira (incomplete), sem média parcial', async () => {
    const { fake } = gatewayE4({ custoCompetidor: 0.002, custoGeral: 0 });
    prevGw = setDefaultGateway(createGateway({ fetch: fake.fetch, sleep: noSleep }));
    const cfg = configE4(3, {
      stages: 1,
      customStages: [stageSpec(0, { reference: undefined })],
      budgetUsd: 0.001,
    });
    const rec = await runToCompletion(cfg, KEY, { contestants: CONTESTANTS_E4 });
    expect(rec.status).toBe('aborted');
    expect(rec.stoppedReason).toBe('budget');
    const st = rec.stages[0]!;
    expect(st.incomplete).toBe(true);
    expect(st.incompleteReason).toBe('budget');
    // Nada de veredito/média parcial: a etapa inteira fica fora do placar.
    expect(st.referenceJudge).toBeUndefined();
    expect(st.judge).toBeUndefined();
    expect(st.responses.length).toBeLessThan(6);
    expect(rec.judgeScoreByContestant).toBeUndefined();
    // Nenhuma chamada de juiz partiu de etapa cortada.
    expect(fake.requests.filter((r) => r.model === 'fake/judge' && r.method === 'POST')).toHaveLength(0);
  });

  it('espelho SPA (web orchestrator): m=3 gera o mesmo record/agregado; m=1 sem campos novos', async () => {
    const { fake } = gatewayE4();
    prevGw = setDefaultGateway(createGateway({ fetch: fake.fetch, sleep: noSleep }));
    const rec = (await runToCompletionWeb(configE4(3) as never, KEY, {
      contestants: CONTESTANTS_E4 as never,
    })) as unknown as {
      status: string;
      error?: string;
      stages: StageRecord[];
      judgeScoreByContestant?: Record<string, number>;
    };
    expect(rec.status, rec.error).toBe('finished');
    expect(rec.stages).toHaveLength(5);
    for (const st of rec.stages) {
      expect(st.responses).toHaveLength(6);
      expect(st.responses.filter((r) => r.contestantId === 'original').map((r) => r.rep)).toEqual([0, 1, 2]);
      expect(st.referenceJudge?.verdictsByRep?.original).toEqual(['resolve', 'nao', 'resolve']);
      expect(st.referenceJudge?.meanScoreByContestant?.original).toBeCloseTo(2 / 3, 5);
    }
    expect(rec.judgeScoreByContestant?.original).toBeCloseTo((2 / 3) * 100, 3);
    expect(rec.judgeScoreByContestant?.v1).toBeCloseTo(50, 3);

    const { fake: fake1 } = gatewayE4();
    prevGw = setDefaultGateway(createGateway({ fetch: fake1.fetch, sleep: noSleep }));
    const m1 = (await runToCompletionWeb(configE4() as never, KEY, {
      contestants: CONTESTANTS_E4 as never,
    })) as unknown as { stages: StageRecord[] };
    for (const st of m1.stages) {
      expect(st.responses).toHaveLength(2);
      expect(st.referenceJudge?.verdictsByRep).toBeUndefined();
      expect(st.referenceJudge?.meanScoreByContestant).toBeUndefined();
    }
  });

  it("'auto' sem CLI (direct/SPA): resolve m=4 pelo ruído padrão, grava o m no config e o plano no record", async () => {
    const { fake } = gatewayE4();
    prevGw = setDefaultGateway(createGateway({ fetch: fake.fetch, sleep: noSleep }));
    const rec = await runToCompletion(configE4('auto' as unknown as number), KEY, {
      contestants: CONTESTANTS_E4,
    });
    expect(rec.status, rec.error).toBe('finished');
    expect(rec.repeatsPlan?.m).toBe(4);
    expect(rec.repeatsPlan?.schema).toBe('repeats-plan@1');
    expect(rec.config.sampling?.repeats).toBe(4); // 'auto' resolvido no record
    for (const st of rec.stages) {
      expect(st.responses).toHaveLength(8); // 2 contestants × 4 reps
      expect(st.responses.filter((r) => r.contestantId === 'original').map((r) => r.rep)).toEqual([0, 1, 2, 3]);
      expect(st.referenceJudge?.meanScoreByContestant?.original).toBeCloseTo(0.75, 5); // 3 resolve + 1 nao
      expect(st.referenceJudge?.verdictsByRep?.original).toEqual(['resolve', 'nao', 'resolve', 'resolve']);
    }
    const chamadas = (model: string) => fake.requests.filter((r) => r.model === model && r.method === 'POST').length;
    expect(chamadas('fake/a')).toBe(40); // 5 cenários × 2 × 4
    expect(chamadas('fake/judge')).toBe(40);
    expect(chamadas('fake/ref')).toBe(5); // gabarito 1× por cenário
  });

  it('sidecar (>200 etapas) guarda as m respostas por célula (rep na chave) e reidrata os textos', () => {
    const total = 201;
    const stages: StageRecord[] = Array.from({ length: total }, (_, i) => ({
      index: i,
      spec: stageSpec(i),
      responses: ['original', 'v1'].flatMap((cid) =>
        [0, 1].map((rep) => ({
          contestantId: cid,
          modelId: 'fake/a',
          text: `texto-${cid}-s${i}-r${rep}`,
          rep,
          latencyMs: 1,
          tokensIn: 1,
          tokensOut: 1,
          costUsd: 0,
          status: 'ok' as const,
        })),
      ),
      startedAt: '2026-12-14T00:00:00.000Z',
    }));
    const record = {
      id: 'run-e4-sidecar',
      status: 'finished',
      config: configE4(2),
      mode: 'variation',
      contestants: CONTESTANTS_E4,
      stages,
      scoreboard: { original: 0, v1: 0 },
      totalCostUsd: 0,
      startedAt: '2026-12-14T00:00:00.000Z',
      finishedAt: '2026-12-14T00:00:01.000Z',
    } as unknown as Parameters<typeof stripRunForSidecar>[0];
    const out = stripRunForSidecar(record, { file: 'run-e4-sidecar.responses.ndjson' });
    expect(out.stripped).toBe(true);
    // 201 etapas × 2 contestants × 2 reps = 804 células (rep>0 com `rep`).
    expect(out.lines).toHaveLength(total * 2 * 2);
    expect(out.lines.filter((l) => l.rep === 1)).toHaveLength(total * 2);
    expect(out.lines.some((l) => l.rep === 0)).toBe(false); // rep 0 é implícita (compat)
    const ndjson = serializeRunCellLines(out.lines);
    const re = rehydrateRunFromSidecar(out.record, { ndjson });
    expect(re.status).toBe('ok');
    const st0 = re.record.stages[0]!;
    expect(st0.responses.map((r) => r.text)).toEqual([
      'texto-original-s0-r0',
      'texto-original-s0-r1',
      'texto-v1-s0-r0',
      'texto-v1-s0-r1',
    ]);
    const st200 = re.record.stages[200]!;
    expect(st200.responses.map((r) => r.text)).toContain('texto-v1-s200-r1');
  });

  it('runs show (CLI real) mostra ICC, design effect e n efetivo das repetições', async () => {
    // Reps perfeitamente correlatas dentro do cenário e meios diferentes entre
    // cenários ⇒ ICC=1, DE=3 e nEfetivo = n cenários (5), nunca 15.
    const { fake } = gatewayE4({ estavel: true });
    prevGw = setDefaultGateway(createGateway({ fetch: fake.fetch, sleep: noSleep }));
    const rec = await runToCompletion(configE4(3), KEY, { contestants: CONTESTANTS_E4 });
    expect(rec.status, rec.error).toBe('finished');
    const { spawnSync } = await import('node:child_process');
    const raiz = join(process.cwd());
    const r = spawnSync(
      join(raiz, 'node_modules', '.bin', 'tsx'),
      [join(raiz, 'src', 'cli', 'index.ts'), 'runs', 'show', rec.id, '--json'],
      {
        cwd: raiz,
        env: { ...process.env, PROMPT_BUILDER_HOME: dir, OPENROUTER_BASE_URL: 'http://127.0.0.1:9/api/v1' },
        encoding: 'utf-8',
        input: '',
        timeout: 60_000,
      },
    );
    expect(r.status, r.stderr.slice(0, 600)).toBe(0);
    const payload = JSON.parse(r.stdout.trim().split('\n').at(-1)!) as {
      ok: boolean;
      data: {
        repetition: {
          repeats: number;
          contestants: Array<{
            contestantId: string;
            diagnostics: { scenarios: number; repsPerScenario: number; observations: number; icc: number | null; nEfetivo: number };
          }>;
        } | null;
      };
    };
    expect(payload.ok).toBe(true);
    expect(payload.data.repetition?.repeats).toBe(3);
    const original = payload.data.repetition!.contestants.find((c) => c.contestantId === 'original')!;
    expect(original.diagnostics.scenarios).toBe(5);
    expect(original.diagnostics.repsPerScenario).toBe(3);
    expect(original.diagnostics.observations).toBe(15);
    expect(original.diagnostics.icc).toBe(1);
    expect(original.diagnostics.nEfetivo).toBe(5); // n = cenários, nunca 15 observações
  });

  it('treino real com m=2: iteração, reavaliação e holdout herdam sampling.repeats e a média por cenário', async () => {
    const fake = fakeOpenRouter({
      catalog: ['fake/ref', 'fake/judge', 'fake/a', 'fake/opt', 'fake/gen'].map((id) =>
        catalogItem(id, 1e-6, 2e-6),
      ),
      chat: (req) => {
        if (req.model === 'fake/opt') {
          return { text: 'MELHOR prompt: responda com base no contexto e cite prazos.' };
        }
        if (req.model === 'fake/a') {
          return { text: `resposta de ${req.system.includes('MELHOR') ? 'MELHOR' : 'BASE'} para ${req.user.slice(0, 20)}` };
        }
        if (req.model === 'fake/judge') {
          const cand = candidateOf(req) ?? '';
          return { text: pointwiseReply(req, cand.includes('MELHOR') ? 'resolve' : 'nao') };
        }
        return { text: 'Gabarito.' };
      },
    });
    prevGw = setDefaultGateway(createGateway({ fetch: fake.fetch, sleep: noSleep }));
    const cenarios: StageSpec[] = Array.from({ length: 20 }, (_, i) =>
      stageSpec(i, { reference: `Ref ${i}` }),
    );
    const cfg = {
      mode: 'training',
      theme: 'suporte',
      stages: 20,
      customStages: cenarios,
      datagenModelId: 'fake/gen',
      judgeModelIds: ['fake/judge'],
      referenceModelId: 'fake/ref',
      referenceJudging: true,
      contestantModelId: 'fake/a',
      basePrompt: 'BASE prompt.',
      techniqueIds: ['persona', 'cot'],
      promptOptimization: true,
      optimizerModelId: 'fake/opt',
      iterations: 1,
      holdoutRatio: 0.3,
      duels: false,
      finalists: 0,
      feedbackDriven: false,
      judgeEngine: 'llm',
      budgetUsd: 50,
      timeoutMs: 5_000,
      sampling: { repeats: 2 },
    } as unknown as Parameters<typeof trainToCompletion>[0];
    const sess = await trainToCompletion(cfg, KEY, {});
    expect(sess.status, sess.error).toBe('finished');
    // Cache de vereditos DESLIGADO nas repetições: mesmo com o competidor
    // devolvendo o MESMO texto nas m reps (e a sessão tendo cache), cada rep
    // recebe chamada própria de juiz — 20×3×2 (iteração) + 5×2×2 (reeval) +
    // 10×2×2 (holdout) = 180 chamadas.
    const chamadasJuiz = fake.requests.filter((r) => r.model === 'fake/judge' && r.method === 'POST').length;
    expect(chamadasJuiz).toBe(180);
    // Iteração + holdout em runIds; reavaliação limpa em reevalRunIds.
    expect(sess.runIds.length).toBeGreaterThanOrEqual(2);
    expect(sess.reevalRunIds?.length).toBe(1);
    const runs = [
      ...(await Promise.all(sess.runIds.map((id) => loadRun(id)))),
      ...(await Promise.all((sess.reevalRunIds ?? []).map((id) => loadRun(id)))),
    ].filter(Boolean);
    for (const r of runs) {
      expect(r!.config.sampling?.repeats).toBe(2);
      for (const st of r!.stages) {
        expect(st.responses.length % 2).toBe(0);
        expect(st.responses.every((x) => x.rep === 0 || x.rep === 1)).toBe(true);
        expect(st.referenceJudge?.meanScoreByContestant).toBeDefined();
      }
    }
    // O holdout pareado usou n = 10 cenários (pares), nunca 20 observações.
    const holdout = runs.find((r) => r!.stages.some((s) => (s.spec?.question ?? '').includes('Pergunta')))!;
    expect(holdout).toBeDefined();
    expect(sess.holdout?.n).toBe(10);
  });
});
