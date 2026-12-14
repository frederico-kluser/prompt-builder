// P1 — EXEMPLOS REAIS OTIMIZADOS (fonte `demos`).
//
// Cobre os critérios de aceite e os cenários de teste da task P1 (ROADMAP §7):
//   • reservatório ≤ 10% dos cenários de seleção (mínimo 5), estratificado por
//     rótulo × fatia (`dimensionTags`, senão `tier`), sorteado uma vez por
//     sessão; 3 estratégias divididas nas vagas; cada candidato = campeão/base
//     + bloco de 3–5 exemplos montado pelas MESMAS funções da técnica `fewshot`
//     (`selectFewShotDemos` + `applyFewShotDemos`), com `FEWSHOT_MAX_CHARS`;
//   • vazamento: holdout nunca em exemplo; a pergunta usada como exemplo sai da
//     seleção de TODOS os competidores (`selectionSplitView`/`demoQuestionsOf`);
//     o total de cenários retirados nunca passa do reservatório;
//   • `fewShotDemosFit` falso ⇒ nenhum candidato + aviso;
//   • esforço ≠ `off` com `demos` vindo de perfil ⇒ fonte desligada com motivo;
//     listar `demos` em `training.candidates.sources` força;
//   • mesma seed ⇒ mesmo reservatório e mesmos conjuntos; sem `demos` na config
//     a sessão segue idêntica (o registro continua resolve só `techniques`);
//   • banco V1 estendido: efeito de exemplos de +20 pp / n = 50 — `demos`
//     descobre mais vezes que `fewshot` sozinha; sob H0 promoção falsa ≤ 5% +
//     margem de Monte Carlo (números em `test/fixtures/optimizer-bench-baseline.json`).
//
// Testes diretos (`planDemosSource`/`propose`) + sessões REAIS de
// `trainToCompletion` contra o gateway falso plantado (sem rede/LLM real).

import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DEMOS_SOURCE_ID,
  DEMOS_STRATEGY_IDS,
  demosReservoirSize,
  demosSource,
  demosSourceGate,
  planDemosSource,
} from '../src/engine/training/sources/demos.js';
import {
  demosBenchCellKey,
  demosBenchGrid,
  DEMOS_BENCH_EFFECTS_PP,
  DEMOS_BENCH_FULL_SESSIONS,
  DEMOS_BENCH_NS,
  DEMOS_BENCH_REDUCED_SESSIONS,
  DEMOS_BENCH_ARMS,
  GOLDEN_DEMO_MARK,
  baselineFromDemosResult,
  falsePromotionLimit,
  plantedDemoScenarios,
  runDemosBench,
  type DemosBenchCellMetrics,
  type DemosBenchResult,
} from './optimizerBenchHarness.js';
import {
  contestantsFromDrafts,
  registeredCandidateSourceIds,
  resetTrainingRegistry,
  resolveCandidateSources,
  selectionSplitView,
  type SelectionRunLike,
} from '../src/engine/training/index.js';
import {
  FEWSHOT_MAX_CHARS,
  FEWSHOT_MAX_DEMOS,
  FEWSHOT_MIN_DEMOS,
  applyFewShotDemos,
  fewShotDemosOf,
  selectFewShotDemos,
  type FewShotDemo,
  type LabeledScenario,
} from '../src/techniques.js';
import { questionKey } from '../src/engine/trainingPolicy.js';
import { createPlantedLlm, plantedTechniqueMap } from './plantedLlm.js';
import { goldenTrainingConfig, runGoldenRaw } from './support/trainerGolden.js';
import type { CandidateSourceInput } from '../src/engine/training/types.js';
import type { OpenRouterGateway } from '../src/openrouter.js';
import type { RunRecord, StageSpec, TrainingConfig } from '../src/types.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const BASELINE_PATH = join(ROOT, 'test', 'fixtures', 'optimizer-bench-baseline.json');

const BASE_PROMPT = 'Classifique o caso e responda apenas com o rótulo.';
const CHAMPION_PROMPT = 'CAMPEÃO: classifique o caso e responda apenas com o rótulo esperado.';

afterEach(() => {
  resetTrainingRegistry();
  vi.restoreAllMocks();
});

// ---------------------------------------------------------------------------
// Helpers: cenários rotulados, config, input e run anterior
// ---------------------------------------------------------------------------

/** Cenários de teste: 2 rótulos × 2 fatias (`dimensionTags`), ids `e<i>`. */
function buildScenarios(n: number, opts: { long?: boolean } = {}): StageSpec[] {
  return Array.from({ length: n }, (_, i) => {
    const label = i % 2 === 0 ? 'alfa' : 'beta';
    const slice = i % 4 < 2 ? 'fatura' : 'suporte';
    // `long` = ~430 chars/questão: 3 demos cabem em FEWSHOT_MAX_CHARS (1600) e a
    // 4ª/5ª estouram — força a truncagem pela regra da técnica.
    const question = opts.long
      ? `Cenário e${i}: ${'detalhe '.repeat(45)}classifique o caso [${slice}] e responda "${label}".`
      : `Cenário e${i}: classifique o caso [${slice}] e responda "${label}".`;
    return {
      question,
      productContext: `contexto do cenário e${i}`,
      maxTokens: 16,
      reference: label,
      expected: label,
      labelSet: ['alfa', 'beta'],
      dimensionTags: [slice],
    };
  });
}

function labeledFrom(scenarios: readonly StageSpec[]): LabeledScenario[] {
  return scenarios.map((s) => ({
    question: s.question,
    response: s.reference,
    label: typeof s.expected === 'string' ? s.expected : undefined,
  }));
}

function demoConfig(scenarios: readonly StageSpec[], over: Partial<TrainingConfig> = {}): TrainingConfig {
  return {
    mode: 'training',
    theme: 'teste da fonte demos',
    stages: scenarios.length,
    customStages: [...scenarios],
    datagenModelId: 'fake/gen',
    judgeModelIds: ['fake/judge'],
    referenceModelId: 'fake/ref',
    referenceJudging: true,
    contestantModelId: 'fake/a',
    optimizerModelId: 'fake/opt',
    basePrompt: BASE_PROMPT,
    promptOptimization: true,
    techniqueIds: ['cot'],
    iterations: 3,
    patience: 2,
    holdoutRatio: 0,
    duels: false,
    judgeEngine: 'llm',
    timeoutMs: 5_000,
    ...over,
  } as TrainingConfig;
}

function makeInput(scenarios: readonly StageSpec[], over: Partial<CandidateSourceInput> = {}): CandidateSourceInput {
  const config = over.config ?? demoConfig(scenarios);
  return {
    iteration: 0,
    iterations: 3,
    slots: 4,
    seed: 8,
    includeOriginal: false,
    labeledScenarios: labeledFrom(scenarios),
    trainScenarios: [...scenarios],
    config,
    apiKey: 'sk-or-v1-fake-demos-000000000000',
    gateway: {} as OpenRouterGateway,
    catalog: [],
    ...over,
  };
}

/** Run anterior mínima: veredito do campeão por cenário (`wrong` = errou). */
function previousRunFor(
  scenarios: readonly StageSpec[],
  wrong: ReadonlySet<number>,
  opts: { championId?: string; championPrompt?: string; omit?: ReadonlySet<number> } = {},
): RunRecord {
  const championId = opts.championId ?? 'v0';
  const championPrompt = opts.championPrompt ?? CHAMPION_PROMPT;
  const stages = scenarios
    .map((spec, i) => ({ spec, i }))
    .filter(({ i }) => !opts.omit?.has(i))
    .map(({ spec, i }) => ({
      index: i,
      spec,
      responses: [
        {
          contestantId: championId,
          modelId: 'fake/a',
          text: wrong.has(i) ? 'beta' : 'alfa',
          latencyMs: 1,
          tokensIn: 1,
          tokensOut: 1,
          costUsd: 0,
          status: 'ok',
        },
      ],
      startedAt: '2026-01-01T00:00:00.000Z',
      referenceJudge: {
        verdictByContestant: { [championId]: wrong.has(i) ? 'nao' : 'resolve' },
        explanationByContestant: { [championId]: 'teste' },
      },
    }));
  return {
    id: 'run-anterior',
    status: 'finished',
    contestants: [{ id: championId, label: 'Campeão', modelId: 'fake/a', systemPrompt: championPrompt }],
    stages,
  } as unknown as RunRecord;
}

/** Mapeia `e<índice>` de volta ao cenário e ao par rotulado. */
function scenariosFromIds(scenarios: readonly StageSpec[], ids: readonly string[]): StageSpec[] {
  return ids.map((id) => {
    const i = Number(id.slice(1));
    return scenarios[i]!;
  });
}

function expectedPromptFromIds(base: string, scenarios: readonly StageSpec[], ids: readonly string[]): string {
  const subset = scenariosFromIds(scenarios, ids).map((s) => ({
    question: s.question,
    response: s.reference,
    ...(typeof s.expected === 'string' ? { label: s.expected } : {}),
  }));
  return applyFewShotDemos(base, selectFewShotDemos(subset));
}

function demosOfPrompt(prompt: string): FewShotDemo[] {
  return fewShotDemosOf(prompt);
}

// ===========================================================================
// 1. Reservatório, estratificação e estratégias (cenário 1 + critérios)
// ===========================================================================

describe('P1 — reservatório (≤10%, mínimo 5), estratificação e 3 estratégias', () => {
  const scenarios = buildScenarios(100);

  it('demosReservoirSize: ≤10% da seleção, mínimo 5, nunca passa do todo', () => {
    expect(demosReservoirSize(100)).toBe(10);
    expect(demosReservoirSize(50)).toBe(5);
    expect(demosReservoirSize(35)).toBe(5);
    expect(demosReservoirSize(13)).toBe(5);
    expect(demosReservoirSize(10)).toBe(5);
    expect(demosReservoirSize(4)).toBe(4);
    expect(demosReservoirSize(0)).toBe(0);
    for (const n of [13, 20, 35, 50, 100, 250, 400]) {
      const r = demosReservoirSize(n);
      expect(r).toBeLessThanOrEqual(Math.max(5, Math.floor(n * 0.1)));
      expect(r).toBeLessThanOrEqual(n);
    }
  });

  it('cenário 1 — 100 cenários de seleção, 4 vagas: reservatório 10, 4 candidatos com 3–5 exemplos do reservatório', async () => {
    // `sources` inclui `techniques` para a régua ser dela: a fonte devolve SÓ os
    // 4 candidatos `demos` (nada de controle duplicado).
    const config = demoConfig(scenarios, { candidates: { sources: ['techniques', 'demos'] } });
    const input = makeInput(scenarios, { config, slots: 4, iteration: 0, seed: 8 });
    const plan = planDemosSource(input);
    const drafts = await demosSource.propose(input);

    expect(plan.enabled).toBe(true);
    expect(plan.selectionScenarios).toBe(100);
    expect(plan.reservoirSize).toBe(10);
    expect(plan.reservoirIds).toHaveLength(10);
    expect(plan.reservoirStrata.reduce((s, x) => s + x.selected, 0)).toBe(10);
    // 2 rótulos × 2 fatias = 4 estratos (25 cada): cobertura de todos + cotas Hamilton.
    expect(plan.reservoirStrata).toHaveLength(4);
    expect(plan.reservoirStrata.every((s) => s.population === 25 && s.selected >= 2 && s.selected <= 3)).toBe(true);
    expect(new Set(plan.reservoirStrata.map((s) => s.label))).toEqual(new Set(['alfa', 'beta']));
    expect(new Set(plan.reservoirStrata.map((s) => s.slice))).toEqual(new Set(['fatura', 'suporte']));
    // Todos os ids do reservatório são cenários de seleção (e<índice>).
    expect(plan.reservoirIds.every((id) => Number.isInteger(Number(id.slice(1))) && Number(id.slice(1)) < 100)).toBe(true);

    expect(drafts).toHaveLength(4);
    const reservoir = new Set(plan.reservoirIds);
    for (const d of drafts) {
      expect(d.source).toBe(DEMOS_SOURCE_ID);
      const meta = d.meta as { strategy: string; exampleIds: string[]; requestedExampleIds: string[] };
      expect(meta.strategy).toBe('sorteio'); // i=0 sem campeão: estratégias degradam
      expect(meta.exampleIds.length).toBeGreaterThanOrEqual(FEWSHOT_MIN_DEMOS);
      expect(meta.exampleIds.length).toBeLessThanOrEqual(FEWSHOT_MAX_DEMOS);
      expect(meta.exampleIds.every((id) => reservoir.has(id))).toBe(true);
      expect(meta.requestedExampleIds.every((id) => reservoir.has(id))).toBe(true);
      const demos = demosOfPrompt(d.systemPrompt);
      expect(demos.length).toBe(meta.exampleIds.length);
      expect(demos.length).toBeGreaterThanOrEqual(FEWSHOT_MIN_DEMOS);
      expect(demos.length).toBeLessThanOrEqual(FEWSHOT_MAX_DEMOS);
      // Montado pela MESMA função da técnica fewshot: base + bloco canônico.
      expect(d.systemPrompt).toBe(expectedPromptFromIds(BASE_PROMPT, scenarios, meta.requestedExampleIds));
    }
    // O número que sai da avaliação é a UNIÃO dos exemplos usados — ≤ reservatório.
    const usados = new Set(drafts.flatMap((d) => (d.meta as { exampleIds: string[] }).exampleIds));
    expect(plan.removedFromSelection).toBe(usados.size);
    expect(plan.removedFromSelection).toBeLessThanOrEqual(plan.reservoirSize);
  });

  it('cenário 1b — com campeão/run anterior: 4 vagas trazem as 3 estratégias e cada uma respeita a regra', async () => {
    const wrong = new Set([7, 68, 10]); // e7 e e68 estão no reservatório do seed 8
    const previousRun = previousRunFor(scenarios, wrong);
    const config = demoConfig(scenarios, { candidates: { sources: ['techniques', 'demos'] } });
    const input = makeInput(scenarios, {
      config,
      slots: 4,
      iteration: 1,
      seed: 8,
      champion: { contestantId: 'v0', systemPrompt: CHAMPION_PROMPT, label: 'Campeão' },
      basePrompt: CHAMPION_PROMPT,
      previousRun,
    });
    const plan = planDemosSource(input);
    const drafts = await demosSource.propose(input);
    expect(plan.reservoirIds).toContain('e7');
    expect(drafts).toHaveLength(4);

    const metas = drafts.map((d) => d.meta as { strategy: string; exampleIds: string[]; failedExampleId?: string });
    expect(new Set(metas.map((m) => m.strategy))).toEqual(new Set(DEMOS_STRATEGY_IDS));
    expect(metas.map((m) => m.strategy)).toEqual(['sorteio', 'acertos', 'acertos+erro', 'sorteio']);

    for (const [idx, d] of drafts.entries()) {
      const meta = metas[idx]!;
      const ids = meta.exampleIds;
      const wrongIds = ids.filter((id) => wrong.has(Number(id.slice(1))));
      if (meta.strategy === 'acertos') {
        expect(wrongIds).toEqual([]);
        expect(ids.length).toBeGreaterThanOrEqual(FEWSHOT_MIN_DEMOS);
      }
      if (meta.strategy === 'acertos+erro') {
        expect(wrongIds).toHaveLength(1);
        expect(meta.failedExampleId).toBe(wrongIds[0]);
        expect(ids).toContain(meta.failedExampleId);
        // O item errado entra com a resposta CERTA do pool rotulado.
        const failed = scenariosFromIds(scenarios, [meta.failedExampleId!])[0]!;
        const demo = demosOfPrompt(d.systemPrompt).find((x) => x.question === failed.question);
        expect(demo?.response).toBe(failed.reference);
      }
      // O candidato é o campeão + bloco (não a base), e o bloco é o da técnica.
      expect(d.systemPrompt).toBe(expectedPromptFromIds(CHAMPION_PROMPT, scenarios, meta.requestedExampleIds));
      expect(d.parentContestantId).toBe('v0');
    }
    expect(plan.removedFromSelection).toBeLessThanOrEqual(plan.reservoirSize);
  });

  it('campeão que rodou como `carry` na run anterior (id antigo) ainda é reconhecido pelo prompt', async () => {
    const wrong = new Set([7, 68]);
    const previousRun = previousRunFor(scenarios, wrong, { championId: 'carry', championPrompt: CHAMPION_PROMPT });
    // champion.contestantId aponta para a iteração em que foi promovido ('v0'),
    // mas na run anterior ele rodou como 'carry', com o mesmo prompt.
    const config = demoConfig(scenarios, { candidates: { sources: ['techniques', 'demos'] } });
    const input = makeInput(scenarios, {
      config,
      slots: 3,
      iteration: 2,
      seed: 8,
      champion: { contestantId: 'v0', systemPrompt: CHAMPION_PROMPT, label: 'Campeão' },
      previousRun,
    });
    const drafts = await demosSource.propose(input);
    const strat = drafts.map((d) => (d.meta as { strategy: string }).strategy);
    expect(strat).toContain('acertos+erro');
    const comErro = drafts[strat.indexOf('acertos+erro')]!;
    const meta = comErro.meta as { exampleIds: string[]; failedExampleId?: string };
    expect(meta.failedExampleId).toBeDefined();
    expect(wrong.has(Number(meta.failedExampleId!.slice(1)))).toBe(true);
  });

  it('sem campeão/run anterior, `acertos`/`acertos+erro` degradam para `sorteio` (não inventam acerto)', async () => {
    const config = demoConfig(scenarios, { candidates: { sources: ['techniques', 'demos'] } });
    const input = makeInput(scenarios, { config, slots: 6, iteration: 0, seed: 8 });
    const plan = planDemosSource(input);
    const drafts = await demosSource.propose(input);
    expect(drafts).toHaveLength(6);
    expect(plan.candidates.map((c) => c.strategyRequested)).toEqual([
      'sorteio',
      'acertos',
      'acertos+erro',
      'sorteio',
      'acertos',
      'acertos+erro',
    ]);
    expect(plan.candidates.every((c) => c.strategy === 'sorteio')).toBe(true);
    expect(drafts.every((d) => (d.meta as { strategy: string }).strategy === 'sorteio')).toBe(true);
  });

  it('fonte `demos` sozinha devolve a régua (`original` na 0, `carry` depois) com source vazio (não grava candidateSource)', async () => {
    const config = demoConfig(scenarios, { candidates: { sources: ['demos'] } });
    // i=0 com base e includeOriginal=true.
    const i0 = makeInput(scenarios, { config, slots: 2, iteration: 0, includeOriginal: true });
    const d0 = await demosSource.propose(i0);
    const original = d0.find((d) => d.id === 'original');
    expect(original).toBeDefined();
    expect(original!.source).toBe('');
    expect(original!.isOriginal).toBe(true);
    expect(original!.systemPrompt).toBe(BASE_PROMPT);
    // i>0 com campeão => `carry` (mesmo rótulo da techniques), sem duplicar `original`.
    const i1 = makeInput(scenarios, {
      config,
      slots: 2,
      iteration: 1,
      includeOriginal: true,
      champion: { contestantId: 'v0', systemPrompt: CHAMPION_PROMPT, label: 'Campeão' },
      previousRun: previousRunFor(scenarios, new Set()),
    });
    const d1 = await demosSource.propose(i1);
    const carry = d1.find((d) => d.id === 'carry');
    expect(carry).toBeDefined();
    expect(carry!.source).toBe('');
    expect(carry!.systemPrompt).toBe(CHAMPION_PROMPT);
    expect(carry!.parentContestantId).toBe('v0');
    expect(d1.find((d) => d.id === 'original')).toBeUndefined();
    expect(d1.filter((d) => d.source === DEMOS_SOURCE_ID)).toHaveLength(2);

    // Com `techniques` na lista, a régua é dela: a fonte não devolve controle.
    const combinado = makeInput(scenarios, {
      config: demoConfig(scenarios, { candidates: { sources: ['techniques', 'demos'] } }),
      slots: 2,
      iteration: 0,
      includeOriginal: true,
    });
    const dc = await demosSource.propose(combinado);
    expect(dc.map((d) => d.id)).not.toContain('original');
    expect(dc).toHaveLength(2);
  });

  it('candidatos do `contestantsFromDrafts` gravam candidateSource/candidateMeta (source, estratégia, ids)', async () => {
    const config = demoConfig(scenarios, { candidates: { sources: ['demos'] } });
    const input = makeInput(scenarios, {
      config,
      slots: 2,
      iteration: 1,
      champion: { contestantId: 'v0', systemPrompt: CHAMPION_PROMPT, label: 'Campeão' },
      previousRun: previousRunFor(scenarios, new Set([7, 68])),
    });
    const drafts = await demosSource.propose(input);
    const contestants = contestantsFromDrafts([drafts], [demosSource], { modelId: 'fake/a' });
    const demos = contestants.filter((c) => c.candidateSource === DEMOS_SOURCE_ID);
    expect(demos).toHaveLength(2);
    for (const c of demos) {
      expect(c.candidateMeta).toMatchObject({
        source: DEMOS_SOURCE_ID,
        strategy: expect.any(String),
        exampleIds: expect.any(Array),
      });
      expect((c.candidateMeta as { exampleIds: string[] }).exampleIds.length).toBeGreaterThanOrEqual(FEWSHOT_MIN_DEMOS);
      expect(c.techniqueId).toBeUndefined();
      expect(c.isOriginal).toBeUndefined();
    }
    // A régua (carry) não vira candidato `demos` nem grava candidateSource.
    const carry = contestants.find((c) => c.id === 'carry')!;
    expect(carry.candidateSource).toBeUndefined();
    expect(carry.candidateMeta).toBeUndefined();
  });

  it('campeão que já trazia demos: candidatos trocam o bloco, a régua mantém, e os retirados incluem os antigos', async () => {
    const config = demoConfig(scenarios, { candidates: { sources: ['demos'] } });
    const reservoirIds = planDemosSource(makeInput(scenarios, { config, slots: 2, iteration: 0, seed: 8 })).reservoirIds;
    const oldIds = reservoirIds.slice(0, 3);
    const oldDemos = selectFewShotDemos(
      scenariosFromIds(scenarios, oldIds).map((s) => ({
        question: s.question,
        response: s.reference,
        label: String(s.expected),
      })),
    );
    const championPrompt = applyFewShotDemos(CHAMPION_PROMPT, oldDemos);
    expect(demosOfPrompt(championPrompt).length).toBe(3);

    const input = makeInput(scenarios, {
      config,
      slots: 2,
      iteration: 1,
      seed: 8,
      champion: { contestantId: 'v0', systemPrompt: championPrompt, label: 'Campeão' },
      previousRun: previousRunFor(scenarios, new Set([7, 68]), { championPrompt }),
    });
    const plan = planDemosSource(input);
    const drafts = await demosSource.propose(input);
    // A régua (`carry`) mantém o prompt do campeão, com os exemplos antigos.
    const carry = drafts.find((d) => d.id === 'carry')!;
    expect(carry.systemPrompt).toBe(championPrompt);
    expect(carry.source).toBe('');
    // Os candidatos TROCAM o bloco (applyFewShotDemos remove o antigo e anexa o novo).
    const demos = drafts.filter((d) => d.source === DEMOS_SOURCE_ID);
    expect(demos).toHaveLength(2);
    for (const d of demos) {
      const meta = d.meta as { exampleIds: string[]; requestedExampleIds: string[] };
      expect(d.systemPrompt).toBe(expectedPromptFromIds(CHAMPION_PROMPT, scenarios, meta.requestedExampleIds));
      expect(fewShotDemosOf(d.systemPrompt).length).toBe(meta.exampleIds.length);
      // Um único bloco `<exemplos_reais>` (o antigo foi removido, não duplicado).
      expect(d.systemPrompt.match(/<exemplos_reais>/g)).toHaveLength(1);
    }
    // O plano conta os exemplos ANTIGOS do campeão (a régua os leva para a run)
    // e os novos — todos do mesmo reservatório.
    expect(plan.removedFromSelection).toBeGreaterThanOrEqual(oldIds.length);
    expect(plan.removedFromSelection).toBeLessThanOrEqual(plan.reservoirSize);
  });
});

// ===========================================================================
// 2. Vazamento: holdout nunca em exemplo e exemplo fora da seleção de TODOS
// ===========================================================================

describe('P1 — vazamento (cenário 2 + critério de holdout)', () => {
  const scenarios = buildScenarios(100);

  it('cenário 2 — exemplo `e7` no candidato A: a pergunta sai da seleção de TODOS os competidores', async () => {
    const config = demoConfig(scenarios, { candidates: { sources: ['techniques', 'demos'] } });
    const input = makeInput(scenarios, { config, slots: 4, iteration: 0, seed: 8 });
    const drafts = await demosSource.propose(input);
    const comE7 = drafts.find((d) => (d.meta as { exampleIds: string[] }).exampleIds.includes('e7'));
    expect(comE7, 'seed 8 deveria pôr e7 no reservatório/conjunto').toBeDefined();
    const semE7 = drafts.find((d) => !(d.meta as { exampleIds: string[] }).exampleIds.includes('e7'))!;
    expect(semE7).toBeDefined();

    // Run sintética com TODOS os competidores: A carrega e7, B não, e a régua.
    const runLike = {
      stages: scenarios.map((spec, i) => ({
        index: i,
        spec,
        responses: [
          { contestantId: 'A', status: 'ok' },
          { contestantId: 'B', status: 'ok' },
        ],
        referenceJudge: {
          verdictByContestant: { A: 'resolve', B: 'resolve' },
          explanationByContestant: {},
        },
      })),
      contestants: [
        { id: 'A', label: 'A', modelId: 'fake/a', systemPrompt: comE7!.systemPrompt },
        { id: 'B', label: 'B', modelId: 'fake/a', systemPrompt: semE7.systemPrompt },
        { id: 'original', label: 'Original', modelId: 'fake/a', systemPrompt: BASE_PROMPT },
      ],
    };
    const split = selectionSplitView(runLike as unknown as SelectionRunLike, {
      iteration: 0,
      pinnedStages: scenarios,
      holdoutStages: [],
    });
    const e7q = questionKey(scenarios[7]!.question);
    expect(split.demoQuestions.has(e7q)).toBe(true);
    // A pergunta-exemplo NÃO aparece na visão de seleção — para NENHUM competidor.
    expect(split.view.stages.some((s) => questionKey(s.spec?.question) === e7q)).toBe(false);
    expect(split.view.stages).toHaveLength(100 - split.demoQuestions.size);
    // E o veredito de e7 não entra em nenhuma nota/competidor da visão.
    expect(split.view.judgeScoreByContestant).toBeDefined();
  });

  it('sessão real com holdout: holdout nunca em exemplo; exemplos fora da seleção; retirados ≤ reservatório', async () => {
    const n = 35;
    const all = plantedDemoScenarios(n);
    const cfg = goldenTrainingConfig();
    const config: TrainingConfig = {
      ...cfg,
      stages: n,
      customStages: all,
      iterations: 2,
      holdoutRatio: 0.3,
      duels: false,
      candidates: { sources: ['demos'] },
      techniqueIds: ['cot'],
    } as TrainingConfig;
    const llm = createPlantedLlm({
      techniques: plantedTechniqueMap(0),
      seed: 'p1-leak-session',
      demoEffect: { mark: GOLDEN_DEMO_MARK, effectPp: 20, minDemos: FEWSHOT_MIN_DEMOS },
    });
    const { record, runs } = await runGoldenRaw('node', { config, llm, fixedSessionId: '33333333-4444-4555-8666-777777777777' });
    expect(record.status, record.error).toBe('finished');
    // `record.runIds` também guarda a run do holdout; as iterações de seleção
    // são as de `bestPromptByIteration` (uma por iteração executada).
    const selectionRunIds = record.bestPromptByIteration.map((s) => s.runId);
    expect(selectionRunIds).toHaveLength(2);
    const selectionRuns = selectionRunIds.map((id) => runs.find((r) => r.id === id)!);
    expect(selectionRuns.every(Boolean)).toBe(true);

    const pinned = record.pinnedStages ?? [];
    expect(pinned.length).toBeGreaterThan(0);
    const pinnedKeys = new Set(pinned.map((s) => questionKey(s.question)));
    const holdout = all.filter((s) => !pinnedKeys.has(questionKey(s.question)));
    const holdoutKeys = new Set(holdout.map((s) => questionKey(s.question)));
    expect(holdout.length).toBeGreaterThanOrEqual(10); // holdout forte (n=35)
    expect(pinnedKeys.size + holdoutKeys.size).toBe(n);

    // Reservatório: ≤ 10% da seleção, mínimo 5 (aqui seleção=25 => 5).
    const maxReservoir = Math.min(pinned.length, Math.max(5, Math.floor(pinned.length / 10)));
    expect(maxReservoir).toBe(5);

    const allDemoQuestions = new Set<string>();
    for (const [iteration, run] of selectionRuns.entries()) {
      const demosContestants = run.contestants.filter((c) => c.candidateSource === DEMOS_SOURCE_ID);
      expect(demosContestants.length).toBeGreaterThanOrEqual(3);
      // Controle presente e sem origem de candidato (régua).
      const expectedControl = iteration === 0 ? 'original' : 'carry';
      const control = run.contestants.find((c) => c.id === expectedControl);
      expect(control, `run ${iteration} sem controle ${expectedControl}`).toBeDefined();
      expect(control!.candidateSource).toBeUndefined();

      const runDemoQuestions = new Set<string>();
      for (const c of demosContestants) {
        const meta = c.candidateMeta as { strategy: string; exampleIds: string[] };
        expect(meta.strategy).toBeTruthy();
        expect(meta.exampleIds.length).toBeGreaterThanOrEqual(FEWSHOT_MIN_DEMOS);
        expect(meta.exampleIds.length).toBeLessThanOrEqual(FEWSHOT_MAX_DEMOS);
        const demos = demosOfPrompt(c.systemPrompt ?? '');
        expect(demos.length).toBe(meta.exampleIds.length);
        // Cada id `e<i>` corresponde a um cenário de TREINO pinado (nunca holdout).
        for (const id of meta.exampleIds) {
          const idx = Number(id.slice(1));
          const spec = pinned[idx];
          expect(spec, `id ${id} fora dos cenários de treino`).toBeDefined();
          expect(holdoutKeys.has(questionKey(spec!.question))).toBe(false);
        }
        for (const d of demos) {
          const q = questionKey(d.question);
          expect(holdoutKeys.has(q), `holdout usado como exemplo: ${q}`).toBe(false);
          expect(pinnedKeys.has(q), `exemplo fora do treino: ${q}`).toBe(true);
          runDemoQuestions.add(q);
          allDemoQuestions.add(q);
        }
      }
      // O total retirado da avaliação nunca passa do reservatório (nesta sessão, 5).
      expect(runDemoQuestions.size).toBeLessThanOrEqual(maxReservoir);

      // Visão de SELEÇÃO (a mesma do trainer): toda pergunta-exemplo sai para TODOS.
      const split = selectionSplitView(run as unknown as SelectionRunLike, {
        iteration,
        pinnedStages: pinned,
        holdoutStages: holdout,
        holdoutRatio: 0.3,
      });
      for (const q of runDemoQuestions) expect(split.demoQuestions.has(q)).toBe(true);
      expect(split.view.stages.some((s) => runDemoQuestions.has(questionKey(s.spec?.question)))).toBe(false);
      expect(split.view.stages.every((s) => pinnedKeys.has(questionKey(s.spec?.question)))).toBe(true);
      // Holdout não encolheu por demo (exemplos são do treino).
      expect(split.holdoutDemoRemoved).toBe(0);
    }
    // Reservatório é o MESMO na sessão inteira (sorteado uma vez): união ≤ 5.
    expect(allDemoQuestions.size).toBeLessThanOrEqual(maxReservoir);
  });
});

// ===========================================================================
// 3. fewShotDemosFit falso (cenário 3)
// ===========================================================================

describe('P1 — seleção pequena demais para exemplos (cenário 3)', () => {
  it('cenário 3 — fewShotDemosFit falso: propose devolve [] e avisa; plano traz o motivo', async () => {
    const pequenos = buildScenarios(12); // 12 − 5 < piso recomendado do gate
    const config = demoConfig(pequenos, { candidates: { sources: ['demos'] } });
    const input = makeInput(pequenos, { config, slots: 4, iteration: 0 });

    const avisos: string[] = [];
    vi.spyOn(console, 'warn').mockImplementation((...args: unknown[]) => {
      avisos.push(args.map(String).join(' '));
    });
    const plan = planDemosSource(input);
    const drafts = await demosSource.propose(input);

    expect(plan.enabled).toBe(false);
    expect(plan.reason).toBe('fewshot-fit');
    expect(plan.warning).toContain('fewShotDemosFit');
    expect(plan.candidates).toEqual([]);
    expect(drafts).toEqual([]);
    expect(avisos.some((a) => a.includes('[demos]') && a.includes('fewShotDemosFit'))).toBe(true);
  });

  it('limiar: 13 cenários (13 − 5 = piso) já comporta demos', async () => {
    const ok = buildScenarios(13);
    const config = demoConfig(ok, { candidates: { sources: ['techniques', 'demos'] } });
    const input = makeInput(ok, { config, slots: 4, iteration: 0 });
    const plan = planDemosSource(input);
    expect(plan.enabled).toBe(true);
    expect(plan.reservoirSize).toBe(5); // min(13, max(5, 1)) = 5
    const drafts = await demosSource.propose(input);
    expect(drafts.length).toBeGreaterThan(0);
    expect(drafts.every((d) => demosOfPrompt(d.systemPrompt).length >= FEWSHOT_MIN_DEMOS)).toBe(true);
  });
});

// ===========================================================================
// 4. Modelo de raciocínio: perfil desliga com aviso; lista explícita força
// ===========================================================================

describe('P1 — trava de raciocínio (cenário 4)', () => {
  const scenarios = buildScenarios(100);

  it('cenário 4 — esforço `high` e demos vindo de perfil: fonte desligada, com motivo no plano', async () => {
    const config = demoConfig(scenarios, {
      rigor: 'rigoroso',
      reasoning: { competitor: 'high' },
      // sem `candidates.sources`: a fonte veio de perfil/seletor
    });
    const input = makeInput(scenarios, { config, slots: 4, iteration: 0 });
    const gate = demosSourceGate(config);
    expect(gate.profileDriven).toBe(true);
    expect(gate.explicit).toBe(false);
    expect(gate.reasoningActive).toBe(true);
    expect(gate.enabled).toBe(false);
    expect(gate.reason).toBe('reasoning-active');
    expect(gate.warning).toContain('raciocínio');
    expect(gate.warning).toContain('training.candidates.sources');

    const avisos: string[] = [];
    vi.spyOn(console, 'warn').mockImplementation((...args: unknown[]) => {
      avisos.push(args.map(String).join(' '));
    });
    const plan = planDemosSource(input);
    expect(plan.enabled).toBe(false);
    expect(plan.reason).toBe('reasoning-active');
    expect(plan.reasoningLevel).toBe('high');
    expect(plan.candidates).toEqual([]);
    expect(await demosSource.propose(input)).toEqual([]);
    expect(avisos.some((a) => a.includes('[demos]') && a.includes('raciocínio'))).toBe(true);
  });

  it('listar `demos` explicitamente em training.candidates.sources força, mesmo com esforço `high`', async () => {
    const config = demoConfig(scenarios, {
      rigor: 'rigoroso',
      reasoning: { competitor: 'high' },
      candidates: { sources: ['techniques', 'demos'] },
    });
    const gate = demosSourceGate(config);
    expect(gate.explicit).toBe(true);
    expect(gate.reasoningActive).toBe(true);
    expect(gate.enabled).toBe(true);
    expect(gate.forced).toBe(true);
    expect(gate.warning).toContain('forçada');

    const input = makeInput(scenarios, { config, slots: 4, iteration: 0 });
    const plan = planDemosSource(input);
    expect(plan.enabled).toBe(true);
    expect(plan.forced).toBe(true);
    const drafts = await demosSource.propose(input);
    expect(drafts).toHaveLength(4);
  });

  it('esforço `off` (e perfil) mantém a fonte ligada sem aviso; catálogo `mandatory` conta como raciocínio ativo', () => {
    const off = demoConfig(scenarios, { rigor: 'rigoroso', reasoning: { competitor: 'off' } });
    const gOff = demosSourceGate(off);
    expect(gOff.enabled).toBe(true);
    expect(gOff.forced).toBe(false);
    expect(gOff.reasoningActive).toBe(false);
    expect(gOff.warning).toBeUndefined();

    const alto = demoConfig(scenarios, { reasoning: { competitor: 'high' } });
    const mandatory = { supportedParameters: ['reasoning'], reasoning: { mandatory: true, supportedEfforts: ['high'] } };
    const gMand = demosSourceGate(alto, { targetModel: mandatory });
    expect(gMand.reasoningActive).toBe(true);
    expect(gMand.enabled).toBe(false);
    expect(gMand.reason).toBe('reasoning-active');
    // Explicitar força mesmo com o catálogo mandando raciocinar.
    const gForced = demosSourceGate(
      demoConfig(scenarios, { reasoning: { competitor: 'high' }, candidates: { sources: ['demos'] } }),
      { targetModel: mandatory },
    );
    expect(gForced.enabled).toBe(true);
    expect(gForced.forced).toBe(true);
  });
});

// ===========================================================================
// 5. Truncagem por FEWSHOT_MAX_CHARS (cenário 5)
// ===========================================================================

describe('P1 — truncagem em FEWSHOT_MAX_CHARS (cenário 5)', () => {
  it('cenário 5 — exemplos que somam mais que o teto são truncados pela regra existente', async () => {
    const longos = buildScenarios(100, { long: true });
    const config = demoConfig(longos, { candidates: { sources: ['techniques', 'demos'] } });
    const input = makeInput(longos, { config, slots: 4, iteration: 0, seed: 8 });
    const drafts = await demosSource.propose(input);

    const comTruncagem = drafts
      .map((d) => d.meta as { exampleIds: string[]; requestedExampleIds: string[] })
      .filter((m) => m.exampleIds.length < m.requestedExampleIds.length);
    expect(comTruncagem.length, 'algum candidato deveria ter sido truncado por chars').toBeGreaterThan(0);

    for (const [idx, d] of drafts.entries()) {
      const meta = drafts[idx]!.meta as { exampleIds: string[]; requestedExampleIds: string[] };
      const demos = demosOfPrompt(d.systemPrompt);
      expect(demos.length).toBe(meta.exampleIds.length);
      expect(demos.length).toBeGreaterThanOrEqual(FEWSHOT_MIN_DEMOS);
      expect(demos.length).toBeLessThanOrEqual(FEWSHOT_MAX_DEMOS);
      // O prompt é EXATAMENTE base + selectFewShotDemos(subconjunto pedido):
      // a truncagem é a da técnica `fewshot`, não uma regra nova.
      expect(d.systemPrompt).toBe(expectedPromptFromIds(BASE_PROMPT, longos, meta.requestedExampleIds));
      // A regra de chars: as demos somam ≤ teto (a 1ª pode ser maior, por definição).
      const chars = demos.reduce((s, x) => s + x.question.length + x.response.length, 0);
      if (demos.length > 1) expect(chars).toBeLessThanOrEqual(FEWSHOT_MAX_CHARS + 1);
    }
    // Uma demonstração direta da truncagem: 5 exemplos de ~430 chars ⇒ 3 demos.
    const cinco = longos.slice(0, 5).map((s) => ({ question: s.question, response: s.reference, label: String(s.expected) }));
    const selecionadas = selectFewShotDemos(cinco);
    expect(selecionadas.length).toBeGreaterThanOrEqual(FEWSHOT_MIN_DEMOS);
    expect(selecionadas.length).toBeLessThan(5);
    const bloco = applyFewShotDemos(BASE_PROMPT, selecionadas);
    expect(fewShotDemosOf(bloco).length).toBe(selecionadas.length);
  });
});

// ===========================================================================
// 6. Determinismo por seed (cenário 6) e sessão sem demos
// ===========================================================================

describe('P1 — determinismo por seed (cenário 6) e sessão sem demos', () => {
  const scenarios = buildScenarios(100);

  it('mesma seed ⇒ mesmo reservatório e mesmos conjuntos; outra seed ⇒ outro reservatório', async () => {
    const config = demoConfig(scenarios, { candidates: { sources: ['techniques', 'demos'] } });
    const a = makeInput(scenarios, { config, slots: 4, iteration: 0, seed: 8 });
    const b = makeInput(scenarios, { config, slots: 4, iteration: 0, seed: 8 });
    const c = makeInput(scenarios, { config, slots: 4, iteration: 0, seed: 9 });
    const pa = planDemosSource(a);
    const pb = planDemosSource(b);
    const pc = planDemosSource(c);
    expect(pa.reservoirIds).toEqual(pb.reservoirIds);
    expect(pa.candidates).toEqual(pb.candidates);
    expect(await demosSource.propose(a)).toEqual(await demosSource.propose(b));
    expect(pc.reservoirIds).not.toEqual(pa.reservoirIds);
    // O reservatório NÃO depende da iteração (sorteado uma vez por sessão).
    const i1 = makeInput(scenarios, {
      config,
      slots: 4,
      iteration: 1,
      seed: 8,
      champion: { contestantId: 'v0', systemPrompt: CHAMPION_PROMPT, label: 'Campeão' },
      previousRun: previousRunFor(scenarios, new Set([7])),
    });
    expect(planDemosSource(i1).reservoirIds).toEqual(pa.reservoirIds);
  });

  it('duas sessões com o mesmo id/salt produzem os mesmos candidatos demos (prompts e meta)', async () => {
    const n = 35;
    const config: TrainingConfig = {
      ...goldenTrainingConfig(),
      stages: n,
      customStages: plantedDemoScenarios(n),
      iterations: 2,
      holdoutRatio: 0.3,
      duels: false,
      candidates: { sources: ['demos'] },
      techniqueIds: ['cot'],
    } as TrainingConfig;
    const mk = () => createPlantedLlm({ techniques: plantedTechniqueMap(0), seed: 'p1-determinismo' });
    const run = async () =>
      runGoldenRaw('node', { config, llm: mk(), fixedSessionId: '44444444-5555-4666-8777-888888888888' });
    const a = await run();
    const b = await run();
    const demosOf = (runs: RunRecord[]) =>
      runs.map((r) =>
        r.contestants
          .filter((c) => c.candidateSource === DEMOS_SOURCE_ID)
          .map((c) => ({ prompt: c.systemPrompt, meta: c.candidateMeta })),
      );
    expect(demosOf(a.runs)).toEqual(demosOf(b.runs));
    expect(demosOf(a.runs).flat().length).toBeGreaterThan(0);
  });

  it('sem `demos` na config a resolução continua só com `techniques` (comportamento de antes)', () => {
    expect(resolveCandidateSources(undefined).map((s) => s.id)).toEqual(['techniques']);
    expect(resolveCandidateSources({} as never).map((s) => s.id)).toEqual(['techniques']);
    expect(
      resolveCandidateSources({ candidates: { sources: ['techniques'] } } as never).map((s) => s.id),
    ).toEqual(['techniques']);
    // O registro tem a nova fonte, mas o default NÃO a escolhe.
    expect(registeredCandidateSourceIds()).toEqual(expect.arrayContaining(['techniques', DEMOS_SOURCE_ID]));
    expect(resolveCandidateSources({ candidates: { sources: ['demos'] } } as never).map((s) => s.id)).toEqual(['demos']);
    expect(
      resolveCandidateSources({ candidates: { sources: ['techniques', 'demos'] } } as never).map((s) => s.id),
    ).toEqual(['techniques', 'demos']);
  });
});

// ===========================================================================
// 7. Integração real: fonte + técnicas no laço (sem tocar o trainer)
// ===========================================================================

describe('P1 — sessão real: fonte `demos` + `techniques` sem conflito de régua', () => {
  it('com sources [techniques, demos] as vagas se dividem, não há id duplicado e a origem fica gravada', async () => {
    const n = 35;
    const config: TrainingConfig = {
      ...goldenTrainingConfig(),
      stages: n,
      customStages: plantedDemoScenarios(n),
      iterations: 2,
      holdoutRatio: 0.3,
      duels: false,
      candidates: { sources: ['techniques', 'demos'] },
      techniqueIds: ['cot', 'format'],
    } as TrainingConfig;
    const llm = createPlantedLlm({ techniques: plantedTechniqueMap(0), seed: 'p1-combinado' });
    const { record, runs } = await runGoldenRaw('node', { config, llm, fixedSessionId: '55555555-6666-4777-8888-999999999999' });
    expect(record.status, record.error).toBe('finished');
    const run0 = runs.find((r) => r.id === record.runIds[0])!;
    expect(run0).toBeDefined();
    // Controle da iteração 0 vem da `techniques` (sem candidateSource).
    const ids = run0.contestants.map((c) => c.id);
    expect(new Set(ids).size).toBe(ids.length); // sem id duplicado (original/carry)
    expect(ids[0]).toBe('original');
    expect(run0.contestants[0]!.candidateSource).toBeUndefined();
    // Técnicas (2 variantes) + 3 candidatos demos (slotsForSources(6, 2) = [3, 3]).
    const demos = run0.contestants.filter((c) => c.candidateSource === DEMOS_SOURCE_ID);
    expect(demos).toHaveLength(3);
    for (const c of demos) {
      expect((c.candidateMeta as { exampleIds: string[] }).exampleIds.length).toBeGreaterThanOrEqual(FEWSHOT_MIN_DEMOS);
      expect(demosOfPrompt(c.systemPrompt ?? '').length).toBe((c.candidateMeta as { exampleIds: string[] }).exampleIds.length);
    }
    // Variantes da `techniques` seguem sem candidateSource (o techniqueId é a origem).
    const tecnicas = run0.contestants.filter((c) => c.techniqueId !== undefined);
    expect(tecnicas.length).toBeGreaterThan(0);
    expect(tecnicas.every((c) => c.candidateSource === undefined)).toBe(true);
    expect(llm.rewriterCalls()).toBeGreaterThan(0);
  });

  it('o motor web (shim do registro) usa a MESMA fonte `demos`', async () => {
    const n = 35;
    const config: TrainingConfig = {
      ...goldenTrainingConfig(),
      stages: n,
      customStages: plantedDemoScenarios(n),
      iterations: 2,
      holdoutRatio: 0.3,
      duels: false,
      candidates: { sources: ['demos'] },
      techniqueIds: ['cot'],
    } as TrainingConfig;
    const llm = createPlantedLlm({ techniques: plantedTechniqueMap(0), seed: 'p1-web' });
    const { record, runs } = await runGoldenRaw('web', {
      config,
      llm,
      fixedSessionId: '66666666-7777-4888-8999-aaaaaaaaaaaa',
    });
    expect(record.status, record.error).toBe('finished');
    const demos = runs.flatMap((r) => r.contestants).filter((c) => c.candidateSource === DEMOS_SOURCE_ID);
    expect(demos.length).toBeGreaterThan(0);
    expect(
      demos.every(
        (c) =>
          Array.isArray((c.candidateMeta as { exampleIds?: unknown }).exampleIds) &&
          ((c.candidateMeta as { exampleIds: string[] }).exampleIds.length ?? 0) >= FEWSHOT_MIN_DEMOS,
      ),
    ).toBe(true);
  });
});

// ===========================================================================
// 8. Banco da V1 estendido: efeito de exemplos +20 pp / n = 50 (critérios)
// ===========================================================================

interface ExemplosBaseline {
  versao: number;
  seed: number;
  grade: { arm: string[]; n: number[]; efeitoPp: number[]; sessoesPorCelula: number; sessoesReduzido: number };
  marcaExemplo: string;
  celulas: (DemosBenchCellMetrics & { leitura: string })[];
  reduzido: (DemosBenchCellMetrics & { leitura: string })[];
  leitura: string;
}

function findBenchCell(
  cells: readonly (DemosBenchCellMetrics & { leitura?: string })[],
  arm: string,
  n: number,
  effectPp: number,
): DemosBenchCellMetrics & { leitura?: string } {
  const c = cells.find((x) => x.arm === arm && x.n === n && x.effectPp === effectPp);
  if (!c) throw new Error(`célula ${arm}-n${n}-e${effectPp} ausente da linha de base`);
  return c;
}

describe('P1 — banco V1 estendido (efeito de exemplos, n=50, +20 pp) e linha de base', () => {
  let baseline: ExemplosBaseline;
  let reduced: DemosBenchResult;

  beforeAll(async () => {
    baseline = (JSON.parse(readFileSync(BASELINE_PATH, 'utf-8')) as { exemplos: ExemplosBaseline }).exemplos;
    reduced = await runDemosBench({
      sessionsPerCell: DEMOS_BENCH_REDUCED_SESSIONS,
      reducedSessions: DEMOS_BENCH_REDUCED_SESSIONS,
    });
  }, 180_000);

  it('linha de base registra a grade de exemplos (200/célula + prefixo de 4) e a leitura', () => {
    expect(baseline.versao).toBe(1);
    expect(baseline.marcaExemplo).toBe(GOLDEN_DEMO_MARK);
    expect(baseline.grade).toEqual({
      arm: [...DEMOS_BENCH_ARMS],
      n: [...DEMOS_BENCH_NS],
      efeitoPp: [...DEMOS_BENCH_EFFECTS_PP],
      sessoesPorCelula: DEMOS_BENCH_FULL_SESSIONS,
      sessoesReduzido: DEMOS_BENCH_REDUCED_SESSIONS,
    });
    expect(baseline.celulas.map(demosBenchCellKey).sort()).toEqual(demosBenchGrid().map(demosBenchCellKey).sort());
    expect(baseline.reduzido.map(demosBenchCellKey).sort()).toEqual(demosBenchGrid().map(demosBenchCellKey).sort());
    expect(baseline.celulas.every((c) => c.sessions === DEMOS_BENCH_FULL_SESSIONS)).toBe(true);
    expect(baseline.reduzido.every((c) => c.sessions === DEMOS_BENCH_REDUCED_SESSIONS)).toBe(true);
    expect(baseline.leitura).toContain('demos descobre');
    expect(baseline.leitura).toContain('H0 ok');
  });

  it('critério de aceite — +20 pp / n=50: `demos` descobre mais que `fewshot` sozinha', () => {
    const demos20 = findBenchCell(baseline.celulas, 'demos', 50, 20);
    const fewshot20 = findBenchCell(baseline.celulas, 'fewshot', 50, 20);
    expect(demos20.descoberta).toBeGreaterThan(fewshot20.descoberta);
    expect(demos20.descoberta).toBeGreaterThan(0);
    expect(fewshot20.descoberta).toBe(0);
    // A leitura determinística da célula registra o resultado.
    expect(demos20.leitura).toBeDefined();
    expect(baseline.leitura).toContain(
      `demos descobre ${(demos20.descoberta * 100).toFixed(1)}% vs fewshot ${(fewshot20.descoberta * 100).toFixed(1)}%`,
    );
  });

  it('critério de aceite — sob H0 (0 pp) a promoção falsa de `demos` fica em ≤ 5% + margem de Monte Carlo', () => {
    const demos0 = findBenchCell(baseline.celulas, 'demos', 50, 0);
    const limite = falsePromotionLimit(demos0.sessions);
    expect(demos0.descoberta).toBe(0);
    expect(demos0.promocaoFalsa).toBeLessThanOrEqual(limite);
    expect(demos0.leitura).toContain('dentro do limite');
  });

  it('o prefixo reduzido (4 sessões/célula) reproduz a linha de base byte a byte', () => {
    const calc = baselineFromDemosResult(reduced) as {
      celulas: unknown[];
      reduzido: unknown[];
      leitura: string;
    };
    // Mesmas células e mesmos números do prefixo gravado (o `leitura` de cada
    // célula usa `sessions` da grade reduzida; a top-level usa a grade completa).
    expect(calc.reduzido).toEqual(baseline.reduzido);
    expect(reduced.cells.every((c) => c.sessions === DEMOS_BENCH_REDUCED_SESSIONS)).toBe(true);
  });

  it('mesma seed ⇒ mesmo resultado serializado (determinismo do banco)', async () => {
    const cells = [{ arm: 'fewshot' as const, n: 50, effectPp: 20 }];
    const a = await runDemosBench({ sessionsPerCell: 2, reducedSessions: 1, cells });
    const b = await runDemosBench({ sessionsPerCell: 2, reducedSessions: 1, cells });
    expect(JSON.stringify(a)).toBe(JSON.stringify(b));
    expect(JSON.stringify(a)).not.toContain('startedAt');
  }, 60_000);
});
