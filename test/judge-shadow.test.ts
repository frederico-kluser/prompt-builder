// J8 — AUDITORIA CONTÍNUA DO JUIZ (sombra): núcleo PURO.
//
// Cobre a amostragem estável por hash (cenário × competidor), a comparação com
// o rótulo esperado, o intervalo de Wilson, a matriz de confusão, a precisão
// por banda, a taxa de escalada, o AC2 de Gwet, o acordo por membro/consenso do
// júri e a separação de erros `judge` × `pipeline`.

import { describe, expect, it } from 'vitest';
import {
  aggregateShadowAudit,
  buildShadowCell,
  emptyConfusion,
  expectedReferenceText,
  expectedVerdictOf,
  gwetAc2,
  normalizeShadowMode,
  normalizeShadowRate,
  planShadowStage,
  shadowCellSelected,
  shadowConfigOf,
  shadowScenarioKey,
  shadowStageAudit,
  shadowUniform,
  wilsonInterval,
} from '../src/engine/judgeShadow.js';
import type { JudgeAuditCell, StageSpec, Verdict } from '../src/types.js';

const stage = (i: number, over: Partial<StageSpec> = {}): StageSpec => ({
  question: `CEN-${i} Classifique o ticket.`,
  productContext: 'Suporte de e-commerce.',
  maxTokens: 200,
  expected: 'ok',
  labelSet: ['ok', 'falha'],
  ...over,
});

const resp = (id: string, text: string) => ({
  contestantId: id,
  modelId: `m/${id}`,
  text,
  latencyMs: 0,
  tokensIn: 0,
  tokensOut: 0,
  costUsd: 0,
  status: 'ok' as const,
});

// ---------------------------------------------------------------------------
// Config e amostragem
// ---------------------------------------------------------------------------

describe('J8 (1) — modo, taxa e amostragem estável por hash de cenário × competidor', () => {
  it('normaliza modo/taxa: ausente ou inválido = off/1; fora de 0..1 é clampado', () => {
    expect(normalizeShadowMode(undefined)).toBe('off');
    expect(normalizeShadowMode('off')).toBe('off');
    expect(normalizeShadowMode('judge-only')).toBe('judge-only');
    expect(normalizeShadowMode('pipeline')).toBe('pipeline');
    expect(normalizeShadowMode('outro')).toBe('off');
    expect(normalizeShadowRate(undefined)).toBe(1);
    expect(normalizeShadowRate(Number.NaN)).toBe(1);
    expect(normalizeShadowRate(-2)).toBe(0);
    expect(normalizeShadowRate(3)).toBe(1);
    expect(normalizeShadowRate(0.25)).toBe(0.25);
    expect(shadowConfigOf(undefined)).toEqual({ mode: 'off', rate: 1 });
    expect(shadowConfigOf({ shadow: 'pipeline', shadowRate: 0.5 })).toEqual({ mode: 'pipeline', rate: 0.5 });
  });

  it('a chave do cenário é estável e muda com pergunta, contexto, expected ou labelSet', () => {
    const a = shadowScenarioKey(stage(0));
    expect(shadowScenarioKey(stage(0))).toBe(a);
    expect(shadowScenarioKey(stage(0, { question: 'Outra pergunta' }))).not.toBe(a);
    expect(shadowScenarioKey(stage(0, { productContext: 'Outro contexto' }))).not.toBe(a);
    expect(shadowScenarioKey(stage(0, { expected: 'falha' }))).not.toBe(a);
    expect(shadowScenarioKey(stage(0, { labelSet: ['ok', 'falha', 'outro'] }))).not.toBe(a);
  });

  it('rate 1 = todas; rate 0 = nenhuma; rate 0.25 cobre cerca de 1/4 e repete a MESMA escolha', () => {
    const key = shadowScenarioKey(stage(0));
    expect(shadowCellSelected({ scenarioKey: key, contestantId: 'c1', rate: 1 })).toBe(true);
    expect(shadowCellSelected({ scenarioKey: key, contestantId: 'c1', rate: 0 })).toBe(false);
    let marcadas = 0;
    const primeira: boolean[] = [];
    for (let s = 0; s < 20; s++) {
      for (let c = 0; c < 4; c++) {
        const sel = shadowCellSelected({
          scenarioKey: shadowScenarioKey(stage(s)),
          contestantId: `competidor-${c}`,
          rate: 0.25,
        });
        primeira.push(sel);
        if (sel) marcadas += 1;
      }
    }
    // 80 células × 0,25 = 20 esperadas (hash uniforme; margem folgada).
    expect(marcadas).toBeGreaterThan(8);
    expect(marcadas).toBeLessThan(34);
    // Reexecução: exatamente as MESMAS células.
    const segunda: boolean[] = [];
    for (let s = 0; s < 20; s++) {
      for (let c = 0; c < 4; c++) {
        segunda.push(
          shadowCellSelected({
            scenarioKey: shadowScenarioKey(stage(s)),
            contestantId: `competidor-${c}`,
            rate: 0.25,
          }),
        );
      }
    }
    expect(segunda).toEqual(primeira);
    // O uniforme é determinístico e fica em [0,1).
    const u = shadowUniform(key, 'c1');
    expect(u).toBeGreaterThanOrEqual(0);
    expect(u).toBeLessThan(1);
    expect(shadowUniform(key, 'c1')).toBe(u);
  });
});

// ---------------------------------------------------------------------------
// Referência = rótulo e comparação
// ---------------------------------------------------------------------------

describe('J8 (2) — referência igual ao rótulo esperado e veredito de matchExpected', () => {
  it('expectedReferenceText: string, alternativas e objeto JSON', () => {
    expect(expectedReferenceText('ok')).toBe('ok');
    expect(expectedReferenceText(['nao', 'não'])).toBe('nao | não');
    expect(expectedReferenceText({ horario: '7h-11h', aberto: true })).toBe('{"horario":"7h-11h","aberto":true}');
  });

  it('expectedVerdictOf usa o MESMO matchExpected do julgamento real', () => {
    const s = stage(0);
    expect(expectedVerdictOf(s, 'ok')).toBe('resolve');
    expect(expectedVerdictOf(s, 'falha')).toBe('nao');
    expect(expectedVerdictOf(s, 'A resposta é ok.')).toBe('parcial');
    expect(expectedVerdictOf(stage(0, { expected: ['nao', 'não'], labelSet: ['nao', 'não', 'sim'] }), 'não')).toBe(
      'resolve',
    );
  });

  it('planShadowStage: só cenário com expected e só resposta com veredito real ground-truth', () => {
    // Sem expected: NENHUM plano (a sombra nunca é chamada).
    expect(
      planShadowStage({
        stageIndex: 0,
        stage: stage(0, { expected: undefined, labelSet: undefined }),
        responses: [resp('a', 'ok')],
        verdictSources: { a: 'ground-truth' },
        rate: 1,
      }),
    ).toBeUndefined();

    const plano = planShadowStage({
      stageIndex: 0,
      stage: stage(0),
      responses: [resp('a', 'ok'), resp('b', 'falha'), resp('c', 'ok'), resp('a', 'ok')],
      verdictSources: { a: 'ground-truth', b: 'ground-truth', c: 'judge' },
      rate: 1,
    })!;
    expect(plano.scenarioKey).toBe(shadowScenarioKey(stage(0)));
    expect(plano.eligibleContestantIds).toEqual(['a', 'b']);
    expect(plano.cells.map((c) => [c.contestantId, c.expected])).toEqual([
      ['a', 'resolve'],
      ['b', 'nao'],
    ]);
    // rate 0: elegível continua contado, mas nenhuma célula amostrada.
    const zero = planShadowStage({
      stageIndex: 0,
      stage: stage(0),
      responses: [resp('a', 'ok')],
      verdictSources: { a: 'ground-truth' },
      rate: 0,
    })!;
    expect(zero.eligibleContestantIds).toEqual(['a']);
    expect(zero.cells).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Estatística
// ---------------------------------------------------------------------------

describe('J8 (3) — Wilson, AC2 de Gwet, matriz, banda, escalada e membros', () => {
  it('Wilson: 72/80 e 9/10 batem com a fórmula; n = 0 devolve null', () => {
    expect(wilsonInterval(72, 80)).toEqual({ low: 0.8149, high: 0.9485, level: 0.95, n: 80 });
    expect(wilsonInterval(9, 10)).toEqual({ low: 0.5958, high: 0.9821, level: 0.95, n: 10 });
    expect(wilsonInterval(0, 0)).toBeNull();
    const p = wilsonInterval(8, 10)!;
    expect(p.low).toBeLessThan(0.8);
    expect(p.high).toBeGreaterThan(0.8);
  });

  it('AC2 de Gwet: acordo perfeito = 1; tabela conhecida = 27/43; falha fica fora', () => {
    expect(
      gwetAc2([
        { expected: 'resolve', shadow: 'resolve' },
        { expected: 'parcial', shadow: 'parcial' },
        { expected: 'nao', shadow: 'nao' },
      ]),
    ).toEqual({ value: 1, n: 3 });
    expect(
      gwetAc2([
        { expected: 'resolve', shadow: 'resolve' },
        { expected: 'resolve', shadow: 'parcial' },
        { expected: 'parcial', shadow: 'parcial' },
        { expected: 'nao', shadow: 'nao' },
      ]),
    ).toEqual({ value: 0.6279, n: 4 });
    expect(gwetAc2([{ expected: 'resolve' }, { expected: 'nao' }])).toEqual({
      value: null,
      n: 0,
    });
  });

  it('buildShadowCell: judge-only x pipeline, erro atribuído à origem e acordo por membro', () => {
    const ok = buildShadowCell({
      stageIndex: 2,
      contestantId: 'a',
      expected: 'resolve',
      mode: 'judge-only',
      shadow: 'resolve',
      band: 'auto',
    });
    expect(ok).toMatchObject({ agrees: true, band: 'auto' });
    expect(ok.errorSource).toBeUndefined();

    const erroJuiz = buildShadowCell({
      stageIndex: 2,
      contestantId: 'b',
      expected: 'resolve',
      mode: 'judge-only',
      shadow: 'parcial',
      band: 'hitl',
    });
    expect(erroJuiz).toMatchObject({ agrees: false, errorSource: 'judge', escalated: true });

    const erroPipeline = buildShadowCell({
      stageIndex: 2,
      contestantId: 'c',
      expected: 'resolve',
      mode: 'pipeline',
      band: 'auto',
      failure: 'gabarito_failed',
      gabaritoMatched: false,
    });
    expect(erroPipeline).toMatchObject({
      agrees: false,
      errorSource: 'pipeline',
      failure: 'gabarito_failed',
      gabaritoMatched: false,
    });

    const comJuri = buildShadowCell({
      stageIndex: 2,
      contestantId: 'd',
      expected: 'resolve',
      mode: 'judge-only',
      shadow: 'resolve',
      band: 'auto',
      members: [
        { modelId: 'm/1', verdict: 'resolve', band: 'auto' },
        { modelId: 'm/2', verdict: 'parcial', band: 'abstain' },
        { modelId: 'm/3', failure: 'lgpd', motivo: 'sem ZDR' },
      ],
    });
    expect(comJuri.members).toEqual([
      { modelId: 'm/1', verdict: 'resolve', band: 'auto', agrees: true },
      { modelId: 'm/2', verdict: 'parcial', band: 'abstain', agrees: false },
      { modelId: 'm/3', failure: 'lgpd', agrees: false },
    ]);
  });

  it('agregado: n, acordo+Wilson, matriz (com failed), precisão por banda, escalada, AC2, erros e membros', () => {
    const cells: JudgeAuditCell[] = [
      buildShadowCell({
        stageIndex: 0,
        contestantId: 'a',
        expected: 'resolve',
        mode: 'judge-only',
        shadow: 'resolve',
        band: 'auto',
        members: [
          { modelId: 'm/1', verdict: 'resolve', band: 'auto' },
          { modelId: 'm/2', verdict: 'resolve', band: 'auto' },
        ],
      }),
      buildShadowCell({
        stageIndex: 0,
        contestantId: 'b',
        expected: 'resolve',
        mode: 'judge-only',
        shadow: 'parcial',
        band: 'hitl',
        members: [
          { modelId: 'm/1', verdict: 'parcial', band: 'hitl' },
          { modelId: 'm/2', verdict: 'parcial', band: 'hitl' },
        ],
      }),
      buildShadowCell({
        stageIndex: 1,
        contestantId: 'a',
        expected: 'nao',
        mode: 'judge-only',
        shadow: 'nao',
        band: 'auto',
        members: [
          { modelId: 'm/1', verdict: 'nao', band: 'auto' },
          { modelId: 'm/3', failure: 'lgpd' },
        ],
      }),
      buildShadowCell({
        stageIndex: 1,
        contestantId: 'b',
        expected: 'nao',
        mode: 'judge-only',
        band: 'failed',
        failure: 'refusal',
        members: [{ modelId: 'm/1', failure: 'refusal' }],
      }),
    ];
    const audit = aggregateShadowAudit({
      mode: 'judge-only',
      rate: 0.5,
      cells,
      eligibleCells: 8,
      eligibleStages: 2,
      stagesAudited: 2,
      costUsd: 0.012,
      costByRole: { judge: 0.012, gabarito: 0 },
      calls: { judge: 7, gabarito: 0 },
      truncated: false,
    });
    expect(audit).toMatchObject({
      mode: 'judge-only',
      rate: 0.5,
      eligibleCells: 8,
      eligibleStages: 2,
      n: 4,
      scored: 3,
      correct: 2,
      agreement: 0.5,
      escalated: 2, // hitl + failed
      escalationRate: 0.5,
      ac2N: 3,
      errors: { judge: 2, pipeline: 0 },
      gabaritoMismatchStages: 0,
      costUsd: 0.012,
      costByRole: { judge: 0.012, gabarito: 0 },
      calls: { judge: 7, gabarito: 0, total: 7 },
      stagesAudited: 2,
      truncated: false,
    });
    expect(audit.wilson).toEqual({ low: 0.15, high: 0.85, level: 0.95, n: 4 });
    expect(audit.confusion).toEqual({
      resolve: { resolve: 1, parcial: 1, nao: 0, failed: 0 },
      parcial: { resolve: 0, parcial: 0, nao: 0, failed: 0 },
      nao: { resolve: 0, parcial: 0, nao: 1, failed: 1 },
    });
    expect(Object.keys(audit.confusion)).toEqual(Object.keys(emptyConfusion()));
    expect(audit.precisionByBand.auto).toEqual({ n: 2, correct: 2, precision: 1 });
    expect(audit.precisionByBand.hitl).toEqual({ n: 1, correct: 0, precision: 0 });
    expect(audit.precisionByBand.failed).toEqual({ n: 1, correct: 0, precision: 0 });
    expect(audit.precisionByBand.llm).toEqual({ n: 0, correct: 0, precision: null });
    expect(audit.byMode['judge-only']).toEqual({ n: 4, correct: 2, errors: 2, agreement: 0.5 });
    expect(audit.byMode.pipeline).toEqual({ n: 0, correct: 0, errors: 0, agreement: null });
    // Júri: membro efetivo; `m/3` (LGPD) não entra; `m/1` falhou numa célula.
    expect(audit.byMember?.['m/1']).toMatchObject({ n: 4, voted: 3, correct: 2, agreement: 0.5 });
    expect(audit.byMember?.['m/2']).toMatchObject({ n: 2, voted: 2, correct: 1, agreement: 0.5 });
    expect(audit.byMember?.['m/3']).toBeUndefined();
  });

  it('pipeline: erros saem como `pipeline` e etapas com gabarito errado são contadas', () => {
    const cells = [
      buildShadowCell({
        stageIndex: 0,
        contestantId: 'a',
        expected: 'resolve',
        mode: 'pipeline',
        shadow: 'nao',
        band: 'auto',
        gabaritoMatched: false,
      }),
      buildShadowCell({
        stageIndex: 0,
        contestantId: 'b',
        expected: 'resolve',
        mode: 'pipeline',
        shadow: 'nao',
        band: 'auto',
        gabaritoMatched: false,
      }),
      buildShadowCell({
        stageIndex: 1,
        contestantId: 'a',
        expected: 'resolve',
        mode: 'pipeline',
        shadow: 'resolve',
        band: 'auto',
        gabaritoMatched: true,
      }),
    ];
    const audit = aggregateShadowAudit({
      mode: 'pipeline',
      rate: 1,
      cells,
      eligibleCells: 3,
      eligibleStages: 2,
      stagesAudited: 2,
      costUsd: 0.03,
      costByRole: { judge: 0.02, gabarito: 0.01 },
      calls: { judge: 3, gabarito: 2 },
      truncated: false,
    });
    expect(audit.errors).toEqual({ judge: 0, pipeline: 2 });
    expect(audit.byMode.pipeline).toEqual({ n: 3, correct: 1, errors: 2, agreement: 0.3333 });
    expect(audit.byMode['judge-only']).toEqual({ n: 0, correct: 0, errors: 0, agreement: null });
    expect(audit.gabaritoMismatchStages).toBe(1);
    expect(audit.calls).toEqual({ judge: 3, gabarito: 2, total: 5 });
  });

  it('shadowStageAudit fecha n/correct/custo/chamadas e truncamento da etapa', () => {
    const cells = [buildShadowCell({ stageIndex: 0, contestantId: 'a', expected: 'resolve', mode: 'judge-only', shadow: 'resolve', band: 'auto' })];
    expect(
      shadowStageAudit({ mode: 'judge-only', sampled: 3, cells, costUsd: 0.01, calls: 2, gabaritoMatched: undefined }),
    ).toMatchObject({ mode: 'judge-only', sampled: 3, n: 1, correct: 1, costUsd: 0.01, calls: 2 });
    expect(
      shadowStageAudit({ mode: 'pipeline', sampled: 3, cells: [], costUsd: 0, calls: 0, truncated: true, gabaritoMatched: false }),
    ).toMatchObject({ truncated: true, n: 0, gabaritoMatched: false });
  });
});
