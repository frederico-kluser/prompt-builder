// P2 — NÚCLEO PURO DO PROPONENTE DE FALHAS (`src/engine/training/failureClusters.ts`).
//
// Cobre o cenário 1 do ROADMAP (30 falhas: 18 de B → C, 8 de A → B, 4 dispersas
// ⇒ 2 grupos grandes em ordem de tamanho), o agrupamento sem rótulo (categoria
// de lição × fatia), a memória de lições com contadores (cenário 3: ajudou 1,
// atrapalhou 3 ⇒ sai do dossiê), `behaviorDelta`, as guardas do dossiê
// (holdout fora, `lessonsIncludeReference`, `maxLessonTokens`) e a validação da
// reescrita do proponente (formato de saída, rótulos válidos, idioma, contrato).

import { describe, expect, it } from 'vitest';
import type { StageSpec, Verdict } from '../src/types.js';
import {
  CLUSTER_ARROW,
  DEFAULT_FAILURE_LESSON_TOKENS,
  DEFAULT_MIN_CLUSTER_SIZE,
  FAILURES_PROPONENT_SYSTEM_PROMPT,
  answeredLabelOf,
  attachBehaviorDeltas,
  baseContestantIdOf,
  behaviorDeltaByContestant,
  behaviorDeltaOf,
  buildFailureDossier,
  buildFailuresProponentPrompt,
  clusterFailures,
  declaredRestrictionsOf,
  detectFormatRequirements,
  detectLanguage,
  emptyLessonMemory,
  extractFailures,
  lessonBalance,
  lessonRetained,
  mergeLessonMemory,
  parseProponentReply,
  recordLessonOutcomes,
  renderFailureDossier,
  renderLessonMemory,
  retainedLessons,
  selectDossierLessons,
  validateProponentPrompt,
  type DeclaredRestrictions,
  type FailureCase,
  type FailureCluster,
  type FailureRunLike,
  type FailureStageLike,
  type LessonMemoryState,
  type LessonRecord,
} from '../src/engine/training/failureClusters.js';

// ---------------------------------------------------------------------------
// Fixtures puras
// ---------------------------------------------------------------------------

const BASE_PROMPT =
  'Você é um classificador de mensagens de suporte. Leia o caso apresentado e responda somente ' +
  'com um dos rótulos permitidos, sem explicação, sem preâmbulo e sem markdown.';
const LABELS = ['A', 'B', 'C'];

function spec(question: string, over: Partial<StageSpec> = {}): StageSpec {
  return {
    question,
    productContext: `contexto de ${question}`,
    maxTokens: 16,
    expected: 'B',
    labelSet: [...LABELS],
    ...over,
  };
}

function failureStage(
  index: number,
  stageSpec: StageSpec,
  response: string,
  opts: { verdict?: Verdict | null; championId?: string; explanation?: string; incomplete?: boolean; skipped?: string } = {},
): FailureStageLike {
  const championId = opts.championId ?? 'v0';
  // `verdict: null` = veredito AUSENTE (juiz/competidor falhou); default = 'nao'.
  const verdict: Verdict | undefined = opts.verdict === null ? undefined : (opts.verdict ?? 'nao');
  return {
    index,
    spec: stageSpec,
    ...(opts.incomplete ? { incomplete: true } : {}),
    ...(opts.skipped ? { skipped: opts.skipped } : {}),
    responses: [{ contestantId: championId, text: response, status: 'ok' }],
    referenceJudge: {
      verdictByContestant: verdict === undefined ? {} : { [championId]: verdict },
      explanationByContestant: { [championId]: opts.explanation ?? `explicação do juiz para ${index}` },
    },
  };
}

function runDe(stages: FailureStageLike[], contestants: Array<{ id: string; isOriginal?: boolean; candidateMeta?: Record<string, unknown> }>, iteration?: number): FailureRunLike & {
  contestants: Array<{ id: string; isOriginal?: boolean; candidateMeta?: Record<string, unknown> }>;
} {
  return { stages, contestants, ...(iteration !== undefined ? { iteration } : {}) };
}

/** 30 falhas: 18 de `B → C`, 8 de `A → B` e 4 dispersas (4 pares de 1). */
function runCenario1(): FailureRunLike {
  const stages: FailureStageLike[] = [];
  let i = 0;
  for (let k = 0; k < 18; k += 1) {
    stages.push(failureStage(i, spec(`pergunta B→C ${k}`, { expected: 'B' }), 'C', { explanation: `explicação B→C ${k}` }));
    i += 1;
  }
  for (let k = 0; k < 8; k += 1) {
    stages.push(failureStage(i, spec(`pergunta A→B ${k}`, { expected: 'A' }), 'B'));
    i += 1;
  }
  // 4 dispersas: C→A, A→C, C→B, B→A (cada par com 1 falha).
  stages.push(failureStage(i++, spec('dispersa C→A', { expected: 'C' }), 'A'));
  stages.push(failureStage(i++, spec('dispersa A→C', { expected: 'A' }), 'C'));
  stages.push(failureStage(i++, spec('dispersa C→B', { expected: 'C' }), 'B'));
  stages.push(failureStage(i++, spec('dispersa B→A', { expected: 'B' }), 'A'));
  return { stages };
}

// ---------------------------------------------------------------------------
// 1. Agrupamento (cenário 1 do ROADMAP)
// ---------------------------------------------------------------------------

describe('P2 — agrupamento das falhas do campeão no treino', () => {
  it('cenário 1 — 30 falhas (18 B→C, 8 A→B, 4 dispersas): 2 grupos grandes em ordem de tamanho', () => {
    const clusters = clusterFailures({ run: runCenario1(), championId: 'v0' });
    expect(clusters.map((c) => c.key)).toEqual([
      `par:B${CLUSTER_ARROW}C`,
      `par:A${CLUSTER_ARROW}B`,
    ]);
    expect(clusters.map((c) => c.size)).toEqual([18, 8]);
    expect(clusters[0].kind).toBe('par');
    expect(clusters[0].expected).toBe('B');
    expect(clusters[0].answered).toBe('C');
    expect(clusters[0].cases).toHaveLength(18);
    // Casos na ordem das etapas.
    expect(clusters[0].cases.map((c) => c.stageIndex)).toEqual(Array.from({ length: 18 }, (_, k) => k));
    // As 4 dispersas (1 falha cada) ficam fora dos "maiores grupos" (minSize 2).
    expect(clusters).toHaveLength(2);
    const todas = clusterFailures({ run: runCenario1(), championId: 'v0' }, { minSize: 1 });
    expect(todas).toHaveLength(6);
    expect(todas.map((c) => c.size)).toEqual([18, 8, 1, 1, 1, 1]);
    expect(DEFAULT_MIN_CLUSTER_SIZE).toBe(2);
    expect(clusters[0].lesson).toContain('"B"');
    expect(clusters[0].lesson).toContain('"C"');
  });

  it('sem rótulo fechado: agrupa por categoria de lição (veredito) × fatia (dimensionTags, senão tier)', () => {
    const stages: FailureStageLike[] = [
      // 4 falhas totais na fatia faturamento (dimensionTags).
      failureStage(0, spec('f1', { expected: 'resposta aberta', labelSet: undefined, dimensionTags: ['faturamento'] }), 'texto', { verdict: 'nao' }),
      failureStage(1, spec('f2', { labelSet: undefined, dimensionTags: ['faturamento'] }), 'texto', { verdict: 'nao' }),
      failureStage(2, spec('f3', { labelSet: undefined, dimensionTags: ['faturamento'] }), 'texto', { verdict: 'nao' }),
      failureStage(3, spec('f4', { labelSet: undefined, dimensionTags: ['faturamento'] }), 'texto', { verdict: 'nao' }),
      // 2 parciais na fatia onboarding (tier).
      failureStage(4, spec('f5', { labelSet: undefined, tier: 'onboarding', expected: 'resposta longa' }), 'texto', { verdict: 'parcial' }),
      failureStage(5, spec('f6', { labelSet: undefined, tier: 'onboarding', expected: 'resposta longa' }), 'texto', { verdict: 'parcial' }),
      // 1 total em onboarding: grupo de 1 → fora do default (minSize 2).
      failureStage(6, spec('f7', { labelSet: undefined, tier: 'onboarding' }), 'texto', { verdict: 'nao' }),
    ];
    const clusters = clusterFailures({ run: { stages }, championId: 'v0' });
    expect(clusters.map((c) => c.key)).toEqual(['licao:nao|faturamento', 'licao:parcial|onboarding']);
    expect(clusters.map((c) => c.size)).toEqual([4, 2]);
    expect(clusters[0].kind).toBe('licao');
    expect(clusters[0].lessonCategory).toBe('nao');
    expect(clusters[0].slice).toBe('faturamento');
    expect(clusters[0].label).toBe('falha nao · faturamento');
    // `expected` presente mas SEM `labelSet` NÃO é rótulo fechado: não vira par.
    expect(clusters.some((c) => c.kind === 'par')).toBe(false);
    // `dimensionTags` (ordenadas) vencem `tier`.
    const multi = clusterFailures(
      {
        run: {
          stages: [
            failureStage(0, spec('m1', { labelSet: undefined, dimensionTags: ['zeta', 'alfa'], tier: 'ignorado' }), 'x'),
            failureStage(1, spec('m2', { labelSet: undefined, dimensionTags: ['alfa', 'zeta'], tier: 'ignorado' }), 'x'),
          ],
        },
        championId: 'v0',
      },
      { minSize: 1 },
    );
    expect(multi[0].slice).toBe('alfa+zeta');
  });

  it('veredito ausente/etapa incompleta NÃO é falha do campeão; `resolve` também não', () => {
    const stages: FailureStageLike[] = [
      failureStage(0, spec('ok'), 'B', { verdict: 'resolve' }),
      failureStage(1, spec('sem veredito'), 'C', { verdict: null }),
      failureStage(2, spec('incompleta'), 'C', { verdict: 'nao', incomplete: true }),
      failureStage(3, spec('pulada'), 'C', { verdict: 'nao', skipped: 'early-stop' }),
      failureStage(4, spec('falha de verdade', { expected: 'B' }), 'C', { verdict: 'nao' }),
    ];
    const falhas = extractFailures({ run: { stages }, championId: 'v0' });
    expect(falhas.map((f) => f.question)).toEqual(['falha de verdade']);
    expect(falhas[0].pair).toEqual({ expected: 'B', answered: 'C' });
  });

  it('answeredLabelOf extrai o rótulo respondido de forma determinística (inclusive JSON/primeira linha/∅)', () => {
    const labels = ['alfa', 'beta', 'gama'];
    expect(answeredLabelOf('beta', labels)).toBe('beta');
    expect(answeredLabelOf('Resposta: Beta.', labels)).toBe('beta');
    expect(answeredLabelOf('A resposta é gama.', labels)).toBe('gama');
    expect(answeredLabelOf('beta\ngama', labels)).toBe('beta');
    expect(answeredLabelOf('   ', labels)).toBe('∅');
    expect(answeredLabelOf('não sei', labels)).toBe('não sei');
    // Com JSON estrito: o campo "label" vira a primeira linha após o prefixo.
    expect(answeredLabelOf('{"resultado": {"label": "gama"}}', labels)).toBe('gama');
    // Acentos/caixa normalizados: "Gama" casa "gama".
    expect(answeredLabelOf('GAMA!', labels)).toBe('gama');
  });

  it('ordem é determinística (mesma entrada ⇒ mesmo resultado; empate por chave)', () => {
    const a = clusterFailures({ run: runCenario1(), championId: 'v0' }, { minSize: 1 });
    const b = clusterFailures({ run: runCenario1(), championId: 'v0' }, { minSize: 1 });
    expect(a).toEqual(b);
    // Empate de tamanho: desempata pela chave (par:A… antes de par:B…).
    const stages = [
      failureStage(0, spec('x1', { expected: 'B' }), 'C'),
      failureStage(1, spec('x2', { expected: 'A' }), 'C'),
    ];
    const empate = clusterFailures({ run: { stages }, championId: 'v0' }, { minSize: 1 });
    expect(empate.map((c) => c.key)).toEqual([`par:A${CLUSTER_ARROW}C`, `par:B${CLUSTER_ARROW}C`]);
  });
});

// ---------------------------------------------------------------------------
// 2. behaviorDelta — divergência de veredito contra a base da iteração
// ---------------------------------------------------------------------------

describe('P2 — behaviorDelta (cenários em que o veredito difere do da base)', () => {
  const stages: FailureStageLike[] = [
    failureStage(0, spec('q0'), 'x', { verdict: 'resolve', championId: 'original' }),
    failureStage(1, spec('q1'), 'x', { verdict: 'nao', championId: 'original' }),
    failureStage(2, spec('q2'), 'x', { verdict: 'resolve', championId: 'original' }),
  ];
  // c0 difere em q1 (resolve×nao) e q2 (nao×resolve); c1 idêntico; c2 sem veredito em q2.
  stages[0].referenceJudge!.verdictByContestant = { original: 'resolve', c0: 'resolve', c1: 'resolve' };
  stages[1].referenceJudge!.verdictByContestant = { original: 'nao', c0: 'resolve', c1: 'nao', c2: 'resolve' };
  stages[2].referenceJudge!.verdictByContestant = { original: 'resolve', c0: 'nao', c1: 'resolve' };

  it('conta só cenários com veredito NOS DOIS lados e nunca imputa ausente', () => {
    expect(behaviorDeltaOf(stages, 'c0', 'original')).toBe(2);
    expect(behaviorDeltaOf(stages, 'c1', 'original')).toBe(0);
    expect(behaviorDeltaOf(stages, 'c2', 'original')).toBe(1); // q1 difere; q2 ausente fica fora
    expect(behaviorDeltaOf(stages, 'original', 'original')).toBe(0);
  });

  it('resolução da base: `original` na iteração 0, `carry` nas demais; mapa por competidor', () => {
    const runIter0 = runDe(stages, [{ id: 'original', isOriginal: true }, { id: 'c0' }], 0);
    const runIter1 = runDe(stages, [{ id: 'carry' }, { id: 'original', isOriginal: true }, { id: 'c0' }], 1);
    expect(baseContestantIdOf(runIter0)).toBe('original');
    expect(baseContestantIdOf(runIter1)).toBe('carry');
    expect(behaviorDeltaByContestant(runIter1, 'original')).toEqual({ carry: 0, original: 0, c0: 2 });
  });

  it('attachBehaviorDeltas devolve cópia com candidateMeta.behaviorDelta sem mutar o original', () => {
    const run = runDe(stages, [{ id: 'original', isOriginal: true }, { id: 'c0', candidateMeta: { strategy: 'amplo' } }], 0);
    const comDelta = attachBehaviorDeltas(run);
    expect(comDelta.contestants.find((c) => c.id === 'c0')?.candidateMeta).toEqual({ strategy: 'amplo', behaviorDelta: 2 });
    expect(comDelta.contestants.find((c) => c.id === 'original')?.candidateMeta).toEqual({ behaviorDelta: 0 });
    // Original intacto.
    expect(run.contestants.find((c) => c.id === 'c0')?.candidateMeta).toEqual({ strategy: 'amplo' });
    expect(run.contestants.find((c) => c.id === 'original')?.candidateMeta).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// 3. Memória de lições com contadores (cenário 3 do ROADMAP)
// ---------------------------------------------------------------------------

describe('P2 — memória de lições com contadores (ACE-like, determinística)', () => {
  const lesson = (key: string, text = `lição ${key}`, helped = 0, hurt = 0): LessonRecord => ({ key, text, helped, hurt });

  it('cenário 3 — lição que atrapalhou 3 vezes e ajudou 1 sai do dossiê seguinte', () => {
    let mem: LessonMemoryState = emptyLessonMemory();
    mem = mergeLessonMemory(mem, [
      { key: 'par:B → C', text: 'lição B→C' },
      { key: 'par:A → B', text: 'lição A→B' },
    ]);
    // 4 iterações testando B→C: ajudou 1 (promovido), atrapalhou 3.
    mem = recordLessonOutcomes(mem, [{ id: 'f-s1', lessonKeys: ['par:B → C'] }], 'f-s1');
    for (let i = 0; i < 3; i += 1) {
      mem = recordLessonOutcomes(mem, [{ id: 'f-s1', lessonKeys: ['par:B → C'] }], 'outro');
    }
    // A→B: ajudou 1, atrapalhou 1 ⇒ saldo 0 (fica).
    mem = recordLessonOutcomes(mem, [{ id: 'f-s2', lessonKeys: ['par:A → B'] }], 'f-s2');
    mem = recordLessonOutcomes(mem, [{ id: 'f-s2', lessonKeys: ['par:A → B'] }], 'outro');
    expect(mem.lessons['par:B → C']).toMatchObject({ helped: 1, hurt: 3 });
    expect(mem.lessons['par:A → B']).toMatchObject({ helped: 1, hurt: 1 });
    expect(lessonBalance(mem.lessons['par:B → C'])).toBe(-2);
    expect(lessonRetained(mem.lessons['par:B → C'])).toBe(false);
    expect(lessonRetained(mem.lessons['par:A → B'])).toBe(true);
    // O dossiê seguinte só leva as retidas.
    expect(retainedLessons(mem).map((l) => l.key)).toEqual(['par:A → B']);
    const dossie = selectDossierLessons(mem);
    expect(dossie.map((l) => l.key)).toEqual(['par:A → B']);
    expect(renderLessonMemory(dossie)).not.toContain('lição B→C');
    expect(renderLessonMemory(dossie)).toContain('[ajudou 1, atrapalhou 1]');
  });

  it('uma lição é creditada NO MÁXIMO UMA VEZ por iteração: ajudou se ALGUM candidato que a carrega foi promovido', () => {
    let mem = mergeLessonMemory(emptyLessonMemory(), [
      { key: 'L1', text: 'L1' },
      { key: 'L2', text: 'L2' },
    ]);
    // L1 está em 2 candidatos (um promovido, outro não); L2 só no não promovido.
    mem = recordLessonOutcomes(
      mem,
      [
        { id: 'c-promovido', lessonKeys: ['L1'] },
        { id: 'c-perdedor', lessonKeys: ['L1', 'L2'] },
      ],
      'c-promovido',
    );
    expect(mem.lessons.L1).toMatchObject({ helped: 1, hurt: 0 });
    expect(mem.lessons.L2).toMatchObject({ helped: 0, hurt: 1 });
    // Gate segurou (ninguém promovido): todas as lições testadas atrapalharam.
    mem = recordLessonOutcomes(mem, [{ id: 'a', lessonKeys: ['L1'] }, { id: 'b', lessonKeys: ['L2'] }], 'carry');
    expect(mem.lessons.L1).toMatchObject({ helped: 1, hurt: 1 });
    expect(mem.lessons.L2).toMatchObject({ helped: 0, hurt: 2 });
    // pending é limpo.
    expect(mem.pending).toBeUndefined();
  });

  it('merge é determinístico e preserva contadores; junção/render ordenam por saldo/ajuda/chave', () => {
    let mem = mergeLessonMemory(emptyLessonMemory(), [
      { key: 'z', text: 'lição z' },
      { key: 'a', text: 'lição a' },
      { key: 'm', text: 'lição m' },
    ]);
    expect(Object.keys(mem.lessons)).toEqual(['a', 'm', 'z']);
    mem = recordLessonOutcomes(mem, [{ id: 'x', lessonKeys: ['z'] }], 'x');
    const merged = mergeLessonMemory(mem, [
      { key: 'z', text: 'lição z atualizada' },
      { key: 'novo', text: 'lição nova' },
    ]);
    expect(merged.lessons.z).toMatchObject({ helped: 1, hurt: 0, text: 'lição z atualizada' });
    expect(merged.lessons.novo).toMatchObject({ helped: 0, hurt: 0 });
    const ordenadas = retainedLessons(merged);
    // z (saldo 1) primeiro; os de saldo 0 por chave.
    expect(ordenadas.map((l) => l.key)).toEqual(['z', 'a', 'm', 'novo']);
    // selectDossierLessons respeita maxChars e mantém a ordem.
    const primeira = renderLessonMemory([ordenadas[0]]);
    expect(selectDossierLessons(merged, { maxChars: primeira.length - 1 })).toEqual([]);
    expect(selectDossierLessons(merged, { maxChars: primeira.length })).toEqual([ordenadas[0]]);
    // Determinismo: mesma entrada ⇒ mesmo JSON.
    expect(JSON.stringify(merged)).toBe(JSON.stringify(mergeLessonMemory(mem, [
      { key: 'novo', text: 'lição nova' },
      { key: 'z', text: 'lição z atualizada' },
    ])));
  });

  it('lição com saldo 0 fica; só saldo NEGATIVO sai (e `dossierLessonsOf` é alias de select)', () => {
    const mem: LessonMemoryState = {
      lessons: {
        zero: lesson('zero', 'zero', 2, 2),
        positivo: lesson('positivo', 'positivo', 3, 1),
        negativo: lesson('negativo', 'negativo', 1, 2),
      },
    };
    expect(retainedLessons(mem).map((l) => l.key)).toEqual(['positivo', 'zero']);
    const dossie = selectDossierLessons(mem);
    expect(dossie.map((l) => l.key)).toEqual(['positivo', 'zero']);
  });
});

// ---------------------------------------------------------------------------
// 4. Dossiê: 2 casos/grupo no amplo, 3 no cirúrgico, guardas
// ---------------------------------------------------------------------------

function clustersDeCenario1(): FailureCluster[] {
  return clusterFailures({ run: runCenario1(), championId: 'v0' });
}

describe('P2 — dossiê de falhas e guardas', () => {
  it('amplo: 2 casos de cada um dos 3 maiores grupos; cirúrgico: 3 casos do grupo alvo', () => {
    const clusters = clustersDeCenario1();
    const amplo = buildFailureDossier({ mode: 'amplo', groups: clusters, casesPerGroup: 2 });
    expect(amplo.groups).toHaveLength(2);
    expect(amplo.groups.map((g) => g.cases.length)).toEqual([2, 2]);
    expect(amplo.caseIds).toHaveLength(4);
    const textoAmplo = renderFailureDossier(amplo);
    expect(textoAmplo).toContain('<dossie_pares>');
    expect(textoAmplo).toContain('<par_confundido');
    expect(textoAmplo).toContain('esperado="B" respondido="C"');
    const cirurgico = buildFailureDossier({ mode: 'cirurgico', groups: [clusters[0]], casesPerGroup: 3 });
    expect(cirurgico.groups).toHaveLength(1);
    expect(cirurgico.groups[0].cases).toHaveLength(3);
    const textoCirc = renderFailureDossier(cirurgico);
    expect(textoCirc).toContain('<grupo_alvo');
    expect(textoCirc).not.toContain('<dossie_pares>');
    expect((textoCirc.match(/<caso /g) ?? []).length).toBe(3);
    // Dossiê amplo com 3 grupos: 2 casos de cada.
    const extra: FailureCluster = {
      ...clusters[0],
      key: 'par:C → A',
      label: `C${CLUSTER_ARROW}A`,
      expected: 'C',
      answered: 'A',
      cases: clusters[0].cases.slice(0, 2).map((c, i) => ({ ...c, stageIndex: 100 + i })),
    };
    const tres = buildFailureDossier({ mode: 'amplo', groups: [clusters[0], clusters[1], extra], casesPerGroup: 2 });
    expect(tres.groups).toHaveLength(3);
    expect(tres.caseIds).toHaveLength(6);
  });

  it('`lessonsIncludeReference`: o GABARITO (`reference`) só entra com a flag; o `expected` é a definição da falha e sempre aparece', () => {
    const stages = [
      failureStage(0, spec('q0', { expected: 'B', reference: 'GABARITO-SECRETO-QUALQUER-COISA' }), 'C'),
      failureStage(1, spec('q1', { expected: 'B', reference: 'GABARITO-SECRETO-QUALQUER-COISA' }), 'C'),
    ];
    const clusters = clusterFailures({ run: { stages }, championId: 'v0' });
    const semRef = buildFailureDossier({ mode: 'cirurgico', groups: [clusters[0]], casesPerGroup: 2, includeReference: false });
    const tSem = renderFailureDossier(semRef);
    expect(tSem).not.toContain('GABARITO-SECRETO');
    expect(tSem).toContain('<esperado>B</esperado>');
    const comRef = buildFailureDossier({ mode: 'cirurgico', groups: [clusters[0]], casesPerGroup: 2, includeReference: true });
    const tCom = renderFailureDossier(comRef);
    expect(tCom).toContain('<gabarito>GABARITO-SECRETO-QUALQUER-COISA</gabarito>');
    expect(tCom).toContain('<esperado>B</esperado>');
  });

  it('`maxLessonTokens` limita o material do dossiê (chars = tokens × 4) e marca a truncagem', () => {
    const gigante = 'x'.repeat(4000);
    const stages = [
      failureStage(0, spec('q0', { expected: 'B', reference: gigante }), gigante, { explanation: gigante }),
      failureStage(1, spec('q1', { expected: 'B', reference: gigante }), gigante, { explanation: gigante }),
      failureStage(2, spec('q2', { expected: 'B', reference: gigante }), gigante, { explanation: gigante }),
    ];
    const clusters = clusterFailures({ run: { stages }, championId: 'v0' });
    const dossie = buildFailureDossier({
      mode: 'amplo',
      groups: clusters,
      casesPerGroup: 2,
      includeReference: true,
      maxLessonTokens: 400, // 1600 chars
    });
    const texto = renderFailureDossier(dossie);
    expect(dossie.maxChars).toBe(1600);
    expect(dossie.chars).toBeLessThanOrEqual(1600);
    expect(texto.length).toBeLessThanOrEqual(1600);
    expect(texto.length).toBe(dossie.chars);
    expect(dossie.truncated).toBe(true);
    // Teto minúsculo (200 tokens = 800 chars) com vários casos: a truncagem dura
    // corta o material e o RENDER devolve exatamente o mesmo texto (≤ teto).
    const varios = buildFailureDossier({
      mode: 'amplo',
      groups: clusters,
      casesPerGroup: 2,
      includeReference: true,
      maxLessonTokens: 200,
    });
    expect(varios.maxChars).toBe(800);
    expect(varios.chars).toBeLessThanOrEqual(800);
    expect(varios.rendered.length).toBe(varios.chars);
    expect(renderFailureDossier(varios).length).toBe(varios.chars);
    expect(varios.truncated).toBe(true);
    // Com folga e conteúdo curto, o dossiê não trunca.
    const pequenas = [
      failureStage(0, spec('curta 0', { expected: 'B', reference: 'gabarito curto 0' }), 'C', { explanation: 'explicação curta 0' }),
      failureStage(1, spec('curta 1', { expected: 'B', reference: 'gabarito curto 1' }), 'C', { explanation: 'explicação curta 1' }),
    ];
    const clusterCurto = clusterFailures({ run: { stages: pequenas }, championId: 'v0' });
    const folgado = buildFailureDossier({
      mode: 'amplo',
      groups: clusterCurto,
      casesPerGroup: 2,
      includeReference: true,
      maxLessonTokens: DEFAULT_FAILURE_LESSON_TOKENS,
    });
    expect(folgado.truncated).toBe(false);
    expect(folgado.chars).toBe(renderFailureDossier(folgado).length);
    expect(renderFailureDossier(folgado)).toContain('<gabarito>gabarito curto 0</gabarito>');
    expect(folgado.chars).toBeLessThanOrEqual(4000 * 4);
  });

  it('holdout NUNCA entra: `trainScenarios` restringe as etapas usadas no agrupamento/dossiê', () => {
    const specs = [
      spec('treino 0', { expected: 'B' }),
      spec('treino 1', { expected: 'B' }),
      spec('HOLDOUT 2', { expected: 'B' }),
      spec('HOLDOUT 3', { expected: 'B' }),
    ];
    const stages = specs.map((s, i) => failureStage(i, s, 'C'));
    const treino = [specs[0], specs[1]];
    const clusters = clusterFailures({ run: { stages }, championId: 'v0', trainScenarios: treino });
    expect(clusters).toHaveLength(1);
    expect(clusters[0].size).toBe(2);
    expect(clusters[0].cases.map((c) => c.question)).toEqual(['treino 0', 'treino 1']);
    const dossie = buildFailureDossier({ mode: 'amplo', groups: clusters, casesPerGroup: 2 });
    const texto = renderFailureDossier(dossie);
    expect(texto).not.toContain('HOLDOUT');
    // Sem `trainScenarios`, a run é a visão de treino que o chamador entregou.
    expect(clusterFailures({ run: { stages }, championId: 'v0' })[0].size).toBe(4);
  });

  it('prompt do proponente: modo, restrições, dossiê e prompt atual; resposta passa por stripFences', () => {
    const clusters = clustersDeCenario1();
    const restrictions = declaredRestrictionsOf({
      basePrompt: BASE_PROMPT,
      scenarios: [spec('q', { expected: 'B', labelSet: LABELS })],
    });
    const dossier = buildFailureDossier({ mode: 'cirurgico', groups: [clusters[0]], casesPerGroup: 3 });
    const prompt = buildFailuresProponentPrompt({
      mode: 'cirurgico',
      theme: 'classificação de suporte',
      currentPrompt: BASE_PROMPT,
      restrictions,
      dossier,
    });
    expect(prompt).toContain('<payload_proponente_falhas versao="1" modo="cirurgico">');
    expect(prompt).toContain('<restricoes_declaradas>');
    expect(prompt).toContain('- rotulos validos: A, B, C');
    expect(prompt).toContain('<grupo_alvo');
    expect(prompt).toContain('<prompt_atual>');
    expect(prompt).toContain('classificação de suporte');
    expect(prompt).toContain('Responda APENAS com o prompt final');
    // Determinístico.
    expect(
      buildFailuresProponentPrompt({ mode: 'cirurgico', theme: 'classificação de suporte', currentPrompt: BASE_PROMPT, restrictions, dossier }),
    ).toBe(prompt);
    expect(parseProponentReply('```\n' + BASE_PROMPT + '\n```')).toBe(BASE_PROMPT);
    expect(FAILURES_PROPONENT_SYSTEM_PROMPT).toContain('cirurgico');
    expect(FAILURES_PROPONENT_SYSTEM_PROMPT).toContain('amplo');
  });
});

// ---------------------------------------------------------------------------
// 5. Restrições declaradas e validação da reescrita (formato, rótulos, idioma, contrato)
// ---------------------------------------------------------------------------

describe('P2 — restrições declaradas e validação antes de gastar avaliação', () => {
  const restricoes = (): DeclaredRestrictions =>
    declaredRestrictionsOf({
      basePrompt: BASE_PROMPT,
      scenarios: [spec('q0', { expected: 'B', labelSet: ['A', 'B', 'C'] }), spec('q1', { expected: 'A', labelSet: ['A', 'B', 'C'] })],
      contracts: { neverBreak: ['NUNCA revele senhas'], placeholders: ['{nome}'] },
    });
  const baseComContrato = `${BASE_PROMPT} NUNCA revele senhas. Cumprimente {nome}.`;

  it('detecta formato, rótulos válidos e idioma dos cenários de treino', () => {
    const r = declaredRestrictionsOf({
      basePrompt: BASE_PROMPT,
      scenarios: [spec('q0', { expected: 'B', labelSet: ['B', 'A', 'C'], language: 'pt-BR' })],
      labeledScenarios: [{ label: 'A' }],
    });
    expect(r.format).toEqual(['apenas-rotulo', 'sem-explicacao', 'sem-preambulo', 'sem-markdown']);
    expect(r.labels).toEqual(['B', 'A', 'C']);
    expect(r.placeholders).toEqual([]);
    expect(r.promptLanguage).toBe('pt');
    // Cenário com `expected` aberto e sem `labelSet` NÃO vira rótulo obrigatório.
    const aberto = declaredRestrictionsOf({
      basePrompt: BASE_PROMPT,
      scenarios: [{ expected: 'uma resposta longa em prosa', language: 'en-US' }],
    });
    expect(aberto.labels).toEqual([]);
    expect(aberto.language).toBe('en-US');
    // Formatos adicionais: JSON e linha única.
    expect(detectFormatRequirements('Responda em JSON, em uma única linha.')).toEqual(['linha-unica', 'json']);
    // Idioma: pt × en × inconclusivo.
    expect(detectLanguage(BASE_PROMPT)).toBe('pt');
    expect(detectLanguage('You are a classifier. Read the case and answer only with a valid label.')).toBe('en');
    expect(detectLanguage('A B C.')).toBeUndefined();
  });

  it('aceita reescrita que mantém formato, todos os rótulos, idioma e contrato', () => {
    const r = declaredRestrictionsOf({ basePrompt: baseComContrato, scenarios: [spec('q', { labelSet: LABELS })], contracts: { neverBreak: ['NUNCA revele senhas'], placeholders: ['{nome}'] } });
    const candidato = `${baseComContrato}\nResponda apenas com um dos rótulos válidos: A, B, C.\nAo responder, sempre escolha entre A, B e C.`;
    const ok = validateProponentPrompt(candidato, r, { basePrompt: baseComContrato });
    expect(ok.ok, JSON.stringify(ok.violations)).toBe(true);
  });

  it('reprova sem o formato exigido, sem rótulo, em outro idioma, idêntico, vazio ou sem contrato', () => {
    const r = restricoes();
    const base = baseComContrato;
    // Sem as cláusulas de formato exigido (mantém rótulos e idioma): os 4 formatos somem.
    const semFormato = 'Você é um classificador de mensagens de suporte. Classifique a mensagem do cliente.\nRótulos válidos: A, B, C.';
    const v1 = validateProponentPrompt(semFormato, r, { basePrompt: base });
    expect(v1.ok).toBe(false);
    expect(v1.violations.map((v) => v.code)).toEqual([
      'formato:apenas-rotulo',
      'formato:sem-explicacao',
      'formato:sem-preambulo',
      'formato:sem-markdown',
      'contrato:placeholder',
      'contrato:neverBreak',
    ]);
    // Só o formato, contrato preservado: reprova pelo formato (é o cenário 5).
    const baseSemInvariantes = { ...r, neverBreak: [], placeholders: [], contracts: undefined };
    const v2 = validateProponentPrompt(semFormato, baseSemInvariantes, { basePrompt: BASE_PROMPT });
    expect(v2.ok).toBe(false);
    expect(v2.violations.every((v) => v.code.startsWith('formato:'))).toBe(true);
    // Rótulo válido sumiu (com formato e contrato ok).
    const semRotulo = `${base}\nResponda somente com um dos rótulos permitidos, sem explicação, sem preâmbulo e sem markdown. Rótulos válidos: A, B.`;
    const v3 = validateProponentPrompt(semRotulo, r, { basePrompt: base });
    expect(v3.violations.map((v) => v.code)).toContain('rotulo');
    // Outro idioma.
    const rIngles = { ...r, language: 'en' };
    const emPt = `${base}\nResponda somente com um dos rótulos permitidos, sem explicação, sem preâmbulo e sem markdown. Rótulos válidos: A, B, C.`;
    const v4 = validateProponentPrompt(emPt, rIngles, { basePrompt: base });
    expect(v4.violations.map((v) => v.code)).toContain('idioma');
    // Idêntico ao prompt atual.
    const v5 = validateProponentPrompt(base, { ...r, labels: [] }, { basePrompt: base });
    expect(v5.violations.map((v) => v.code)).toContain('sem-alteracao');
    // Vazio.
    expect(validateProponentPrompt('   ', r).violations[0].code).toBe('vazio');
  });

  it('detectFormatRequirements reconhece JSON, linha única, preâmbulo e markdown', () => {
    expect(detectFormatRequirements('Responda em JSON válido.')).toEqual(['json']);
    expect(detectFormatRequirements('Responda em uma única linha, sem preâmbulo.')).toEqual(['sem-preambulo', 'linha-unica']);
    expect(detectFormatRequirements('Não use markdown. Responda sem explicação.')).toEqual(['sem-explicacao', 'sem-markdown']);
  });
});

// ---------------------------------------------------------------------------
// 6. Lição determinística por cluster
// ---------------------------------------------------------------------------

describe('P2 — lição determinística derivada do grupo', () => {
  it('mesmo grupo ⇒ mesma lição; grupos diferentes ⇒ lições diferentes', () => {
    const clusters = clustersDeCenario1();
    expect(clusters[0].lesson).toContain('"B"');
    expect(clusters[0].lesson).toContain('"C"');
    expect(clusters[0].lesson).toContain('18 falha(s)');
    expect(clusters[1].lesson).toContain('"A"');
    expect(clusters[0].lesson).not.toBe(clusters[1].lesson);
    // `lessonLabelOfCluster` não é exportado; a chave/label são estáveis.
    expect(clusters[0].key).toBe('par:B → C');
    expect(clusters[0].label).toBe('B → C');
    const caseDeFalha: FailureCase = clusters[0].cases[0];
    expect(caseDeFalha.verdict).toBe('nao');
    expect(caseDeFalha.lessonCategory).toBe('nao');
    expect(caseDeFalha.closedLabel).toBe(true);
  });
});
