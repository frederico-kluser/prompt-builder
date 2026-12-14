// F5 — costura pura do orquestrador em blocos (`src/engine/blockPolicy.ts`):
// plano/validação, evidência por bloco, stop/drop e estado de retomada.
// Também cobre a regra de "skipped/eliminated fora do placar/médias/integridade"
// nas fontes únicas que a leem (`verdictAggregate`, `verdictIntegrity`).

import { describe, expect, it } from 'vitest';
import {
  SINGLE_BLOCK_ID,
  blockResumeState,
  buildBlockEvidence,
  normalizeBlockDrop,
  resolveBlockPlan,
  resolveBlockPolicy,
  singleBlockPolicy,
  stageIsComplete,
  validateBlockPlan,
  verdictScore,
  type BlockPolicy,
  type BlockStageLike,
} from '../src/engine/blockPolicy.js';
import * as webBlockPolicy from '../web/src/engine/blockPolicy.js';
import { lowConfidenceReviewItems, stageCountsInJudgeScore } from '../src/engine/verdictAggregate.js';
import { assessVerdictIntegrity } from '../src/engine/verdictIntegrity.js';
import type { RunConfig, StageRecord, Verdict } from '../src/types.js';

const cfg = { mode: 'compare' } as unknown as RunConfig;

describe('F5 — BlockPolicy/plano', () => {
  it('single-block: um bloco com todas as etapas; resolveBlockPolicy devolve single-block', () => {
    expect(SINGLE_BLOCK_ID).toBe('single-block');
    expect(singleBlockPolicy.plan(10)).toEqual([[0, 1, 2, 3, 4, 5, 6, 7, 8, 9]]);
    expect(singleBlockPolicy.plan(0)).toEqual([]);
    expect(singleBlockPolicy.afterBlock(buildBlockEvidence({
      blockIndex: 0, blocksTotal: 1, blockStages: [], stages: [], contestantIds: [],
    }))).toEqual({ action: 'continue' });
    const p = resolveBlockPolicy(cfg);
    expect(p.id).toBe('single-block');
    expect(p.plan(3)).toEqual([[0, 1, 2]]);
    expect(resolveBlockPlan(p, 3)).toEqual([[0, 1, 2]]);
  });

  it('validateBlockPlan: partição exata é válida; buraco/repetição/fora/faixa/vazio são recusados', () => {
    expect(validateBlockPlan([[0, 1], [2, 3], [4]], 5)).toEqual([]);
    expect(validateBlockPlan([], 0)).toEqual([]);
    expect(validateBlockPlan([[]], 0)).toHaveLength(1);
    expect(validateBlockPlan([], 3)).toHaveLength(1);
    expect(validateBlockPlan([[0, 1], [3]], 4).join(' ')).toMatch(/etapa 2 não está/);
    expect(validateBlockPlan([[0, 1], [1]], 2).join(' ')).toMatch(/etapa 1 repetida/);
    expect(validateBlockPlan([[0, 5]], 2).join(' ')).toMatch(/fora de 0\.\.1/);
    expect(validateBlockPlan([[], [0]], 1).join(' ')).toMatch(/vazio/);
    expect(validateBlockPlan('x', 1).join(' ')).toMatch(/não é uma lista/);
    expect(validateBlockPlan([], -1).join(' ')).toMatch(/stageCount inválido/);
  });

  it('resolveBlockPlan: plano inválido da política é erro claro (nunca roda pela metade)', () => {
    const ruim: BlockPolicy = {
      id: 'ruim',
      plan: () => [[0, 2]],
      afterBlock: () => ({ action: 'continue' }),
    };
    expect(() => resolveBlockPlan(ruim, 3)).toThrow(/Política de blocos "ruim".*etapa 1 não está/);
    const bom: BlockPolicy = {
      id: 'tres',
      plan: () => [[0, 1], [2, 3], [4, 5]],
      afterBlock: () => ({ action: 'continue' }),
    };
    expect(resolveBlockPlan(bom, 6)).toEqual([[0, 1], [2, 3], [4, 5]]);
  });
});

function stage(over: Partial<StageRecord> & { index: number }): StageRecord {
  return {
    index: over.index,
    spec: { question: `Q${over.index}`, productContext: 'ctx', maxTokens: 100, reference: 'ref' },
    responses: [],
    startedAt: '2026-01-01T00:00:00.000Z',
    ...over,
  } as StageRecord;
}

function ref(verdicts: Record<string, Verdict>): StageRecord['referenceJudge'] {
  return {
    verdictByContestant: verdicts,
    explanationByContestant: {},
    verdictSourceByContestant: Object.fromEntries(Object.keys(verdicts).map((id) => [id, 'judge'])),
    judgeModelId: 'j',
  };
}

describe('F5 — etapa completa, evidência e drop', () => {
  it('stageIsComplete: só etapa executada e julgada (sem erro/incomplete/skipped)', () => {
    expect(stageIsComplete(stage({ index: 0, judge: { rankedContestantIds: [] } as never }))).toBe(true);
    expect(stageIsComplete(stage({ index: 0 }))).toBe(false);
    expect(stageIsComplete(stage({ index: 0, judge: {} as never, incomplete: true }))).toBe(false);
    expect(stageIsComplete(stage({ index: 0, judge: {} as never, skipped: 'early-stop' }))).toBe(false);
    expect(stageIsComplete(stage({ index: 0, judge: {} as never, error: 'x' }))).toBe(false);
    expect(stageIsComplete(stage({ index: 0, spec: undefined, judge: {} as never }))).toBe(false);
    expect(stageIsComplete(undefined)).toBe(false);
  });

  it('buildBlockEvidence: notas por cenário/competidor das etapas COMPLETAS, com escala 0..1', () => {
    const stages: StageRecord[] = [
      stage({ index: 0, referenceJudge: ref({ a: 'resolve', b: 'parcial' }), judge: {} as never }),
      stage({ index: 1, referenceJudge: ref({ a: 'parcial', b: 'nao' }), judge: {} as never }),
      stage({ index: 2, judge: {} as never, referenceJudge: ref({ a: 'nao' }) }),
      // fora da evidência: cortada, pulada e com erro
      stage({ index: 3, incomplete: true, referenceJudge: ref({ a: 'resolve' }) }),
      stage({ index: 4, skipped: 'early-stop', referenceJudge: ref({ a: 'resolve' }) }),
      stage({ index: 5, error: 'falha', referenceJudge: ref({ a: 'resolve' }) }),
      // etapa completa sem veredito para b (competidor eliminado)
      stage({ index: 6, referenceJudge: ref({ a: 'resolve' }), judge: {} as never, skippedContestants: { b: 'eliminated' } }),
    ];
    const ev = buildBlockEvidence({
      blockIndex: 0,
      blocksTotal: 3,
      blockStages: [0, 1],
      stages,
      contestantIds: ['a', 'b'],
      eliminatedContestantIds: ['x'],
      spentUsd: 0.25,
    });
    expect(ev.blockIndex).toBe(0);
    expect(ev.blocksTotal).toBe(3);
    expect(ev.blockStages).toEqual([0, 1]);
    expect(ev.completedStages).toEqual([0, 1, 2, 6]);
    expect(ev.verdictByScenario).toEqual({
      0: { a: 'resolve', b: 'parcial' },
      1: { a: 'parcial', b: 'nao' },
      2: { a: 'nao' },
      6: { a: 'resolve' },
    });
    expect(ev.scoreByScenario[0]).toEqual({ a: 1, b: 0.5 });
    expect(ev.scoreByScenario[1]).toEqual({ a: 0.5, b: 0 });
    expect(ev.scenariosByContestant).toEqual({ a: 4, b: 2 });
    // a: (1 + 0.5 + 0 + 1)/4 = 0.625; b: (0.5 + 0)/2 = 0.25
    expect(ev.scoreByContestant).toEqual({ a: 0.625, b: 0.25 });
    expect(ev.eliminatedContestantIds).toEqual(['x']);
    expect(ev.spentUsd).toBe(0.25);
    expect(ev.stages).toHaveLength(stages.length);
    expect(ev.stages.map((s) => s.index)).toEqual([0, 1, 2, 3, 4, 5, 6]);
    expect(verdictScore('resolve')).toBe(1);
    expect(verdictScore('parcial')).toBe(0.5);
    expect(verdictScore('nao')).toBe(0);
  });

  it('normalizeBlockDrop: só ids conhecidos, sem repetir e sem re-eliminar; ordem preservada', () => {
    const known = ['a', 'b', 'c'];
    expect(normalizeBlockDrop(['b', 'x', 'b', 'a'], known, new Set(['a']))).toEqual(['b']);
    expect(normalizeBlockDrop('b', known, new Set())).toEqual([]);
    expect(normalizeBlockDrop(undefined, known, new Set())).toEqual([]);
  });
});

describe('F5 — retomada (blockResumeState)', () => {
  const completed = (i: number): StageRecord => stage({ index: i, referenceJudge: ref({ a: 'resolve' }), judge: {} as never });

  it('restaura blocos completos em prefixo; bloco pela metade é reexecutado inteiro', () => {
    const prev: StageRecord[] = [
      completed(0), completed(1),
      completed(2), stage({ index: 3, incomplete: true, incompleteReason: 'cancelled' }),
      stage({ index: 4 }), stage({ index: 5 }),
    ];
    const blocks = [[0, 1], [2, 3], [4, 5]];
    const st = blockResumeState({ stages: prev }, blocks);
    expect(st.completedStageIndices).toEqual([0, 1]); // bloco 1 pela metade NÃO restaura a etapa 2
    expect(st.skippedStageIndices).toEqual([]);
    expect(st.stoppedAfterBlock).toBeUndefined();
    expect(st.eliminatedContestantIds).toEqual([]);
  });

  it('parada gravada: blocos após stoppedAfterBlock ficam skipped e eliminações sobrevivem', () => {
    const prev: StageRecord[] = [
      completed(0), completed(1),
      stage({ index: 2, skipped: 'early-stop' }),
      stage({ index: 3, skipped: 'early-stop' }),
      stage({ index: 4, skipped: 'early-stop' }),
      stage({ index: 5, skipped: 'early-stop' }),
    ];
    prev[0].skippedContestants = { b: 'eliminated' };
    const blocks = [[0, 1], [2, 3], [4, 5]];
    const st = blockResumeState({ stages: prev, stoppedAfterBlock: 0, eliminatedContestants: ['c'] }, blocks);
    expect(st.completedStageIndices).toEqual([0, 1]);
    expect(st.skippedStageIndices).toEqual([2, 3, 4, 5]);
    expect(st.stoppedAfterBlock).toBe(0);
    expect(st.eliminatedContestantIds).toEqual(['c', 'b']);
  });

  it('sem o campo stoppedAfterBlock, infere a parada pelo primeiro bloco skipped', () => {
    const prev: StageRecord[] = [
      completed(0), completed(1),
      stage({ index: 2, skipped: 'early-stop' }),
      stage({ index: 3, skipped: 'early-stop' }),
    ];
    const st = blockResumeState({ stages: prev }, [[0, 1], [2, 3]]);
    expect(st.stoppedAfterBlock).toBe(0);
    expect(st.skippedStageIndices).toEqual([2, 3]);
  });

  it('conta de etapas rodadas/labels de eliminação: completa só depois do juiz', () => {
    const st: BlockStageLike = stage({ index: 0, referenceJudge: ref({ a: 'resolve' }) });
    expect(stageIsComplete(st)).toBe(false); // referência sem `judge` não é etapa completa
    expect(stageIsComplete({ ...st, judge: {} as never })).toBe(true);
  });
});

describe('F5 — skipped/eliminated fora do placar, médias e integridade', () => {
  it('stageCountsInJudgeScore e lowConfidence ignoram etapa skipped', () => {
    const skipped = stage({ index: 0, skipped: 'early-stop', referenceJudge: ref({ a: 'resolve' }) });
    const ok = stage({ index: 1, referenceJudge: ref({ a: 'resolve' }) });
    expect(stageCountsInJudgeScore(skipped)).toBe(false);
    expect(stageCountsInJudgeScore(ok)).toBe(true);
    const conf: StageRecord[] = [
      { ...skipped, referenceJudge: { ...ref({ a: 'resolve' }), confidenceByContestant: { a: 'baixa' } } },
      { ...ok, referenceJudge: { ...ref({ a: 'resolve' }), confidenceByContestant: { a: 'baixa' } } },
    ];
    expect(lowConfidenceReviewItems(conf).map((i) => i.stageIndex)).toEqual([1]);
  });

  it('assessVerdictIntegrity: etapa skipped fica fora; célula eliminada não vira falha nem derruba o n', () => {
    const stages: StageRecord[] = [
      // 4 etapas completas: a e b julgados; nas etapas 2 e 3, b foi eliminado
      stage({ index: 0, referenceJudge: ref({ a: 'resolve', b: 'parcial' }), judge: {} as never }),
      stage({ index: 1, referenceJudge: ref({ a: 'resolve', b: 'parcial' }), judge: {} as never }),
      stage({ index: 2, referenceJudge: ref({ a: 'resolve' }), judge: {} as never, skippedContestants: { b: 'eliminated' } }),
      stage({ index: 3, referenceJudge: ref({ a: 'resolve' }), judge: {} as never, skippedContestants: { b: 'eliminated' } }),
      // 8 etapas skipped (parada): com referência + juiz "velhos" para provar que são ignoradas
      ...Array.from({ length: 8 }, (_, k) => stage({ index: 4 + k, skipped: 'early-stop', referenceJudge: ref({ a: 'nao' }), judge: {} as never })),
    ];
    const contestants = [
      { id: 'a', runner: 'chat' as const },
      { id: 'b', runner: 'chat' as const },
    ];
    const semPiso = assessVerdictIntegrity({ stages, contestants, referenceJudging: true }, { minJudgedScenarios: 0 });
    expect(semPiso.failureCountByRole).toEqual({ gabarito: 0, competitor: 0, judge: 0 });
    expect(semPiso.integrity.judgedScenariosByContestant).toEqual({ a: 4, b: 2 });
    expect(semPiso.inconclusive).toBe(false);
    // Sem o override do piso (run sem stop/eliminação), b tem n=2 < 5.
    const comPiso = assessVerdictIntegrity({ stages, contestants, referenceJudging: true });
    expect(comPiso.inconclusive).toBe(true);
    expect(comPiso.integrity.reasons.join(' ')).toMatch(/b \(2\)/);
  });

  it('assessVerdictIntegrity: falha real (>10%) continua valendo mesmo com stop', () => {
    const stages = Array.from({ length: 6 }, (_, i) =>
      stage({
        index: i,
        judge: {
          rankedContestantIds: [],
          acceptableByContestant: {},
          verdictByContestant: {},
          verdictErrorByContestant: { a: { kind: 'judge_failed', message: 'falhou' } },
          judges: [],
          blindMap: {},
          rawJudgeText: 'falhou',
          inconclusive: true,
        } as never,
      }),
    );
    const r = assessVerdictIntegrity(
      { stages, contestants: [{ id: 'a', runner: 'chat' }], referenceJudging: false },
      { minJudgedScenarios: 0 },
    );
    expect(r.inconclusive).toBe(true);
    expect(r.integrity.reasons.join(' ')).toMatch(/papel judge/);
  });
});

describe('F5 — shim web é o MESMO objeto de src/engine/blockPolicy', () => {
  it('re-exporta as funções canônicas sem cópia', () => {
    expect(webBlockPolicy.resolveBlockPlan).toBe(resolveBlockPlan);
    expect(webBlockPolicy.resolveBlockPolicy).toBe(resolveBlockPolicy);
    expect(webBlockPolicy.blockResumeState).toBe(blockResumeState);
    expect(webBlockPolicy.buildBlockEvidence).toBe(buildBlockEvidence);
    expect(webBlockPolicy.singleBlockPolicy).toBe(singleBlockPolicy);
    expect(webBlockPolicy.normalizeBlockDrop).toBe(normalizeBlockDrop);
    expect(webBlockPolicy.stageIsComplete).toBe(stageIsComplete);
  });
});
