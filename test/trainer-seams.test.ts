// F4 — COSTURAS DO TREINADOR (fontes de candidatos e política de seleção).
//
// Cobre os critérios e cenários da task:
//   1. DOURADO: sessão de 3 iterações × 10 cenários × seed fixa, com o gateway
//      falso plantado — record da sessão, runs (seleção + reavaliação) e
//      sequência de eventos IDÊNTICOS ao artefato capturado ANTES da costura
//      (`test/fixtures/trainer-seams-golden.json`), no Node e no web;
//   2. fonte de brinquedo registrada SÓ NO TESTE devolve 2 rascunhos ⇒ os 2
//      entram como competidores com a ORIGEM gravada (`candidateSource`/
//      `candidateMeta`), sem tocar em `trainer.ts`; o input traz campeão,
//      lições, itens rotulados de treino, vagas e seed;
//   3. política de brinquedo que nunca promove ⇒ sessão termina por paciência,
//      como hoje;
//   4. `BudgetExceeded` dentro de `propose` sobe como CONTROLE: sessão parcial
//      (`aborted`/`budget`, exit 7), nunca "concluída" nem `session.error`;
//   5. blocos da política executam pela costura do orquestrador (F5), com
//      evidência por bloco, `drop` do competidor e decisão final pós-finais.
//
// Testes existentes (`training-session-sim`, `training-gates-behaviour`,
// `trainer-holdout-integrity`, …) seguem sem edição — ver o relatório da task.

import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  GOLDEN_EFFECT_PP,
  GOLDEN_ITERATIONS,
  GOLDEN_SALT,
  GOLDEN_SESSION_ID,
  GOLDEN_STAGES,
  diffGolden,
  goldenLlm,
  goldenTrainingConfig,
  runGoldenRaw,
  runGoldenSession,
  type GoldenArtifact,
} from './support/trainerGolden.js';
import {
  FIXED_N_POLICY_ID,
  TECHNIQUES_SOURCE_ID,
  contestantsFromDrafts,
  evaluateSelectionLookGate,
  evaluateSelectionGate,
  fixedNPolicy,
  registerCandidateSource,
  registerSelectionPolicy,
  registeredCandidateSourceIds,
  registeredSelectionPolicyIds,
  resetTrainingRegistry,
  resolveCandidateSources,
  resolveSelectionPolicy,
  selectionEvidenceFinal,
  slotsForSources,
  techniquesSource,
  unregisterCandidateSource,
  unregisterSelectionPolicy,
  type CandidateDraft,
  type CandidateSource,
  type CandidateSourceInput,
  type SelectionDecision,
  type SelectionEvidence,
  type SelectionPolicy,
} from '../src/engine/training/index.js';
import * as webTraining from '../web/src/engine/training.js';
import { BudgetExceeded } from '../src/budget.js';
import { EXIT } from '../src/cli/output.js';
import { exitFor } from '../src/cli/commands/run.js';
import { createGateway, getGateway, setDefaultGateway } from '../src/openrouter.js';
import { seedFromId } from '../src/engine/duelCore.js';
import { catalogItem, noSleep } from './fakeOpenRouter.js';
import { createPlantedLlm, PLANTED_MODELS, PLANTED_TECHNIQUES, plantedTechniqueMap } from './plantedLlm.js';
import type { Contestant, StageRecord, TrainingConfig } from '../src/types.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const FIXTURE = JSON.parse(
  readFileSync(join(ROOT, 'test', 'fixtures', 'trainer-seams-golden.json'), 'utf8'),
) as {
  versao: number;
  artefato: GoldenArtifact;
};

/** Config de brinquedo: a dourada, com os ajustes do cenário. */
function toyConfig(over: Partial<TrainingConfig> = {}): TrainingConfig {
  return { ...goldenTrainingConfig(), holdoutRatio: 0, duels: false, ...over } as TrainingConfig;
}

const sleep = (): Promise<void> => new Promise((r) => setTimeout(r, 0));

afterEach(() => {
  // Todo teste que registra fonte/política de brinquedo limpa o registro.
  resetTrainingRegistry();
});

// ===========================================================================
// 1. DOURADO antes × depois (Node e web, mesmo artefato)
// ===========================================================================

describe('F4 — dourado antes × depois (3 iterações, 10 cenários, seed fixa)', () => {
  let node: GoldenArtifact;
  let web: GoldenArtifact;

  beforeAll(async () => {
    node = await runGoldenSession('node');
    web = await runGoldenSession('web');
  });

  it('Node reproduz o artefato capturado ANTES da costura (sessão, runs e eventos)', () => {
    expect(FIXTURE.artefato.sessao).toBeDefined();
    expect(diffGolden(FIXTURE.artefato, node)).toEqual([]);
    // A sessão exercita os dois desfechos que interessam: promoção com
    // reavaliação limpa na iteração 0 e paciência nas duas seguintes.
    const sessao = node.sessao as Record<string, any>;
    expect(sessao.status).toBe('finished');
    expect(sessao.bestPromptByIteration).toHaveLength(GOLDEN_ITERATIONS);
    expect(sessao.bestPromptByIteration[0].gate.decision).toBe('promoted');
    expect(sessao.bestPromptByIteration[0].gate.reeval.confirmed).toBe(true);
    expect(sessao.bestPromptByIteration[1].gate.decision).toBe('held');
    expect(sessao.convergenceReason).toBe('patience');
    expect(sessao.reevalRunIds).toHaveLength(1);
    expect(node.runs).toHaveLength(4); // 3 seleções + 1 reavaliação limpa
    const tipos = (node.eventos as { type: string }[]).map((e) => e.type);
    expect(tipos).toEqual([
      'session.started',
      'iteration.started',
      'iteration.finished',
      'iteration.promoted',
      'iteration.started',
      'iteration.finished',
      'iteration.started',
      'iteration.finished',
      'session.converged',
      'session.finished',
    ]);
  });

  it('SPA (motor web) produz o MESMO artefato do Node', () => {
    expect(diffGolden(node, web)).toEqual([]);
    expect(diffGolden(FIXTURE.artefato, web)).toEqual([]);
  });

  it('sem fontes/políticas novas, o comportamento é o de hoje (defaults do registro)', () => {
    const cfg = goldenTrainingConfig();
    expect(resolveCandidateSources(cfg).map((s) => s.id)).toEqual([TECHNIQUES_SOURCE_ID]);
    expect(resolveSelectionPolicy(cfg).id).toBe(FIXED_N_POLICY_ID);
    const plan = fixedNPolicy.plan({
      iteration: 0,
      iterations: GOLDEN_ITERATIONS,
      stageCount: GOLDEN_STAGES,
      candidateIds: [],
      controlId: 'original',
      config: cfg,
    });
    expect(plan.blocks).toEqual([Array.from({ length: GOLDEN_STAGES }, (_, i) => i)]);
    // O dourado acima prova que o record/eventos não mudaram com essa costura.
    expect(GOLDEN_SALT).toBeTruthy();
    expect(GOLDEN_SESSION_ID).toMatch(/^[0-9a-f-]{36}$/);
  });
});

// ===========================================================================
// 2. Fonte de brinquedo registrada só no teste (sem tocar em trainer.ts)
// ===========================================================================

describe('F4 — fonte de brinquedo registrada no teste entra no laço', () => {
  const entradas: CandidateSourceInput[] = [];
  const toySource: CandidateSource = {
    id: 'toy',
    propose(input) {
      entradas.push(input);
      return Promise.resolve([
        {
          id: 'toy-a',
          label: 'Toy A',
          systemPrompt: 'Você é um classificador. Responda apenas com o rótulo "alfa".',
          source: 'toy',
          meta: { strategy: 'sorteio', exampleIds: ['e1', 'e2'] },
        },
        {
          label: 'Toy B',
          systemPrompt: 'Responda somente com o rótulo "beta".',
        },
      ]);
    },
  };

  it('os 2 rascunhos entram como competidores, com a origem gravada', async () => {
    registerCandidateSource(toySource, { select: () => true });
    expect(resolveCandidateSources(toyConfig()).map((s) => s.id)).toEqual(['toy']);

    const llm = createPlantedLlm({ techniques: plantedTechniqueMap(0, 'cot'), seed: 'f4-toy-source' });
    const config = toyConfig({ iterations: 2 });
    const { record, runs, events } = await runGoldenRaw('node', { config, llm });

    expect(record.status, record.error).toBe('finished');
    expect(record.runIds).toHaveLength(2);
    // Os dois rascunhos estão nos competidores da iteração 0, com id explícito
    // (`toy-a`) e automático (`c0`), origem e metadados preservados.
    const c0 = runs[0].contestants;
    expect(c0.map((c) => c.id)).toEqual(['toy-a', 'c0']);
    expect(c0.map((c) => c.label)).toEqual(['Toy A', 'Toy B']);
    expect(c0.every((c) => c.candidateSource === 'toy')).toBe(true);
    expect(c0[0].candidateMeta).toEqual({ strategy: 'sorteio', exampleIds: ['e1', 'e2'] });
    expect(c0[1].candidateMeta).toBeUndefined();
    // Nenhuma variante do reescritor: a fonte substituiu a `techniques`.
    expect(llm.rewriterCalls()).toBe(0);
    expect(llm.competitorCalls()).toBe(40); // 2 competidores × 10 cenários × 2 iterações
    // A promoção é fixada pelo default `fixed-n` (sem régua, a melhor vence).
    expect(record.bestPromptByIteration[0].gate).toBeUndefined();
    expect(['toy-a', 'c0']).toContain(record.bestPromptByIteration[0].winnerContestantId);
    expect(runs).toHaveLength(2);
    expect((events as { type: string }[]).map((e) => e.type)).toContain('iteration.promoted');
  });

  it('o input da fonte traz campeão, lições, itens rotulados de TREINO, vagas e seed', async () => {
    registerCandidateSource(toySource, { select: () => true });
    entradas.length = 0;
    const llm = createPlantedLlm({ techniques: plantedTechniqueMap(0, 'cot'), seed: 'f4-toy-input' });
    const config = toyConfig({ iterations: 2 });
    await runGoldenRaw('node', { config, llm });

    expect(entradas).toHaveLength(2);
    const [it0, it1] = entradas;
    const esperadoSeed = seedFromId(`techniques:${GOLDEN_SESSION_ID}`);
    for (const entrada of [it0, it1]) {
      expect(entrada.slots).toBe(6); // variantsCapFor(cfg) = TECHNIQUES_PER_ITERATION.max
      expect(entrada.seed).toBe(esperadoSeed);
      expect(entrada.iterations).toBe(2);
      expect(typeof entrada.basePrompt).toBe('string');
      expect(entrada.includeOriginal).toBe(true);
      expect(Array.isArray(entrada.labeledScenarios)).toBe(true);
      expect(entrada.config.mode).toBe('training');
      expect(entrada.apiKey).toBeTruthy();
      expect(entrada.gateway).toBeDefined();
      expect(entrada.catalog.length).toBeGreaterThan(0);
    }
    // Iteração 0: sem campeão/lições/run anterior; treino ainda não congelou.
    expect(it0.iteration).toBe(0);
    expect(it0.champion).toBeUndefined();
    expect(it0.lessons).toBeUndefined();
    expect(it0.previousRun).toBeUndefined();
    expect(it0.trainScenarios).toEqual([]);
    expect(it0.basePrompt).toBe(goldenTrainingConfig().basePrompt);
    // Iteração 1: campeão promovido, run anterior (visão de seleção), lições e
    // os 10 cenários de TREINO pinados.
    expect(it1.iteration).toBe(1);
    expect(it1.champion?.contestantId).toBeTruthy();
    expect(['toy-a', 'c0']).toContain(it1.champion!.contestantId);
    expect(it1.basePrompt).toBe(it1.champion!.systemPrompt);
    expect(it1.lessons).toBeDefined();
    expect(it1.previousRun?.id).toBeTruthy();
    expect(it1.trainScenarios).toHaveLength(GOLDEN_STAGES);
  });

  it('a injeção direta por opts também funciona (sem registro)', async () => {
    const llm = createPlantedLlm({ techniques: plantedTechniqueMap(0, 'cot'), seed: 'f4-toy-direct' });
    const gateway = createGateway({ fetch: llm.fake.fetch, sleep: noSleep });
    let gatewayVisto: unknown;
    const injetada: CandidateSource = {
      id: 'injetada',
      propose(input) {
        gatewayVisto = input.gateway;
        return Promise.resolve([
          { id: 'inj-a', label: 'Inj A', systemPrompt: 'Responda "alfa".' },
          { id: 'inj-b', label: 'Inj B', systemPrompt: 'Responda "beta".' },
        ]);
      },
    };
    let policyChamada = 0;
    const politicaInjetada: SelectionPolicy = {
      ...fixedNPolicy,
      id: 'fixed-n-injetada',
      decide(evidence) {
        policyChamada += 1;
        return fixedNPolicy.decide(evidence);
      },
    };
    const { record, runs } = await runGoldenRaw('node', {
      config: toyConfig({ iterations: 1 }),
      llm,
      candidateSources: [injetada],
      selectionPolicy: politicaInjetada,
      gateway,
    });
    expect(record.status).toBe('finished');
    expect(runs[0].contestants.map((c) => c.id)).toEqual(['inj-a', 'inj-b']);
    expect(runs[0].contestants.every((c) => c.candidateSource === 'injetada')).toBe(true);
    expect(gatewayVisto).toBe(gateway);
    expect(policyChamada).toBe(1);
    expect(llm.rewriterCalls()).toBe(0);
  });
});

// ===========================================================================
// 3. Política de brinquedo que nunca promove (termina por paciência)
// ===========================================================================

describe('F4 — política de brinquedo que nunca promove termina por paciência', () => {
  const vistos: SelectionEvidence[] = [];
  const nuncaPromove: SelectionPolicy = {
    id: 'toy-nunca',
    plan: ({ stageCount }) => ({
      blocks: stageCount > 0 ? [Array.from({ length: stageCount }, (_, i) => i)] : [],
    }),
    decide(evidence) {
      vistos.push(evidence);
      return { action: 'stop', reason: 'toy-nunca-promove' };
    },
  };

  it('3 iterações sem promoção ⇒ convergiu por paciência (como hoje)', async () => {
    registerSelectionPolicy(nuncaPromove, { select: () => true });
    expect(resolveSelectionPolicy(toyConfig()).id).toBe('toy-nunca');
    vistos.length = 0;
    const llm = goldenLlm();
    const config = toyConfig({ iterations: 3 });
    const { record, runs } = await runGoldenRaw('node', { config, llm });

    expect(record.status, record.error).toBe('finished');
    // Paciência 2: sem NENHUMA promoção, encerra depois de 2 iterações seguidas
    // sem promoção (índices 0 e 1) — como hoje.
    expect(record.runIds).toHaveLength(2);
    expect(record.bestPromptByIteration).toHaveLength(2);
    // Nunca promoveu: o campeão é a régua (original) e não há gate na linhagem.
    expect(record.bestPromptByIteration.map((b) => b.winnerContestantId)).toEqual(['original', 'carry']);
    expect(record.bestPromptByIteration.every((b) => b.gate === undefined)).toBe(true);
    expect(record.convergedAtIteration).toBe(1);
    expect(record.convergenceReason).toBe('patience');
    expect(runs.map((r) => r.status)).toEqual(['finished', 'finished']);
    // A política foi chamada na fase FINAL, uma vez por iteração (bloco único).
    expect(vistos).toHaveLength(2);
    expect(vistos.every((e) => e.phase === 'final')).toBe(true);
    expect(vistos[0].iteration).toBe(0);
    expect(vistos[0].controlId).toBe('original');
    expect(vistos[1].controlId).toBe('carry');
    // O reescritor rodou em toda iteração (fonte default `techniques` intacta).
    expect(llm.rewriterCalls()).toBe(8); // 4 técnicas × 2 iterações
  });
});

// ===========================================================================
// 4. BudgetExceeded dentro de propose sobe como CONTROLE (exit 7, parcial)
// ===========================================================================

describe('F4 — BudgetExceeded em propose sobe como controle (sessão parcial)', () => {
  let chamadas = 0;
  const fonteSemOrcamento: CandidateSource = {
    id: 'toy-sem-orcamento',
    propose() {
      chamadas += 1;
      throw new BudgetExceeded(1.25, 0.5, 'rewriter');
    },
  };

  it('sessão termina aborted/budget (exit 7), nunca concluída nem session.error', async () => {
    registerCandidateSource(fonteSemOrcamento, { select: () => true });
    chamadas = 0;
    const llm = createPlantedLlm({ techniques: plantedTechniqueMap(0, 'cot'), seed: 'f4-toy-budget' });
    const { record, events } = await runGoldenRaw('node', {
      // holdoutRatio default (0.3): a sessão parou antes de congelar os cenários.
      config: { ...goldenTrainingConfig(), iterations: 2, duels: false } as TrainingConfig,
      llm,
    });

    expect(chamadas).toBe(1);
    expect(record.status).toBe('aborted');
    expect(record.error).toBeUndefined();
    expect(record.stoppedReason).toBe('budget');
    expect(record.budgetExhausted).toBe(true);
    expect(record.runIds).toEqual([]); // nenhuma run iniciada
    expect(record.finishedAt).toBeTruthy();
    // A sessão NÃO é "concluída": saída parcial (7) e motivo de holdout gravado.
    expect(exitFor(record.stoppedReason, record.budgetExhausted)).toBe(EXIT.BUDGET);
    expect(EXIT.BUDGET).toBe(7);
    expect(record.holdoutSkipReason).toBe('budget');
    expect(record.holdoutSkipped).toBe(true);
    const tipos = (events as { type: string }[]).map((e) => e.type);
    expect(tipos).toEqual(['session.started', 'session.finished']);
    expect(tipos).not.toContain('session.error');
    expect(llm.totalCalls()).toBe(0); // nada pago
  });

  it('o mesmo controle vale no motor web (mirror): parcial, sem session.error', async () => {
    registerCandidateSource(fonteSemOrcamento, { select: () => true });
    chamadas = 0;
    const llm = createPlantedLlm({ techniques: plantedTechniqueMap(0, 'cot'), seed: 'f4-toy-budget-web' });
    const { record, events } = await runGoldenRaw('web', {
      config: { ...goldenTrainingConfig(), iterations: 2, duels: false } as TrainingConfig,
      llm,
    });
    expect(chamadas).toBe(1);
    expect(record.status).toBe('aborted');
    expect(record.error).toBeUndefined();
    expect(record.stoppedReason).toBe('budget');
    expect(record.budgetExhausted).toBe(true);
    expect(record.runIds).toEqual([]);
    expect(exitFor(record.stoppedReason, record.budgetExhausted)).toBe(EXIT.BUDGET);
    const tipos = (events as { type: string }[]).map((e) => e.type);
    expect(tipos).toEqual(['session.started', 'session.finished']);
    expect(tipos).not.toContain('session.error');
  });
});

// ===========================================================================
// 5. Blocos da política pela costura do orquestrador (F5) + drop
// ===========================================================================

describe('F4 — blocos da política usam a costura do orquestrador (F5)', () => {
  it('decide por bloco (fase block), aplica drop e decide a promoção na fase final', async () => {
    const vistos: SelectionEvidence[] = [];
    // `BlockEvidence.stages` referencia os estágios VIVOS do record: guardamos
    // o retrato (quem já tem juiz) no instante da decisão, não depois da run.
    const flagsPorFase: { phase: string; flags: boolean[] }[] = [];
    const politicaBlocos: SelectionPolicy = {
      id: 'toy-blocos',
      plan: ({ stageCount }) => ({
        blocks: [
          Array.from({ length: 5 }, (_, i) => i),
          Array.from({ length: Math.max(0, stageCount - 5) }, (_, i) => i + 5),
        ],
      }),
      decide(evidence) {
        vistos.push(evidence);
        flagsPorFase.push({ phase: evidence.phase, flags: evidence.stages.map((s) => Boolean(s.judge)) });
        if (evidence.phase === 'block') return { action: 'continue', drop: ['v3'] };
        return { action: 'stop', reason: 'toy-blocos-final' };
      },
    };
    registerSelectionPolicy(politicaBlocos, { select: () => true });
    const llm = goldenLlm();
    const config = toyConfig({ iterations: 1 });
    const { record, runs } = await runGoldenRaw('node', { config, llm });

    expect(record.status, record.error).toBe('finished');
    expect(record.runIds).toHaveLength(1);
    const run = runs[0];
    // `drop` do 1º bloco: v3 não tem célula nas etapas do 2º bloco.
    expect(run.eliminatedContestants).toContain('v3');
    for (let idx = 5; idx < GOLDEN_STAGES; idx += 1) {
      expect(run.stages[idx].skippedContestants?.v3).toBe('eliminated');
    }
    for (let idx = 0; idx < 5; idx += 1) {
      expect(run.stages[idx].skippedContestants?.v3).toBeUndefined();
    }
    // A política viu 2 chamadas: uma por bloco? Não — o último bloco é adiado
    // para a fase final (pós-finais), então: 1 block + 1 final.
    expect(vistos.map((e) => e.phase)).toEqual(['block', 'final']);
    const bloco = vistos[0];
    expect(bloco.blockIndex).toBe(0);
    expect(bloco.blocksTotal).toBe(2);
    expect(bloco.blockStages).toEqual([0, 1, 2, 3, 4]);
    expect(bloco.completedStages).toEqual([0, 1, 2, 3, 4]);
    // Evidência do bloco traz os estágios BRUTOS (F5) — inclusive os futuros
    // com spec e sem veredito — e as notas das etapas completas.
    expect(bloco.stages).toHaveLength(GOLDEN_STAGES);
    expect(flagsPorFase[0]).toEqual({
      phase: 'block',
      flags: [true, true, true, true, true, false, false, false, false, false],
    });
    expect(bloco.verdictByScenario[0]).toBeDefined();
    expect(bloco.verdictByScenario[9]).toBeUndefined();
    expect(bloco.eliminatedContestantIds).toEqual([]);
    const final = vistos[1];
    expect(final.phase).toBe('final');
    expect(final.decisions).toHaveLength(1);
    expect(final.decisions[0].drop).toEqual(['v3']);
    expect(final.eliminatedContestantIds).toContain('v3');
    expect(final.blockIndex).toBe(1);
    expect(final.stages).toHaveLength(GOLDEN_STAGES);
    expect(flagsPorFase[1]).toEqual({ phase: 'final', flags: Array(GOLDEN_STAGES).fill(true) });
    // Helper de parada (E2/E3): gate só com os estágios REVELADOS do bloco 0.
    const look = evaluateSelectionLookGate(bloco, { excludeContestantIds: ['v3'] });
    expect(look.entries.map((e) => e.id)).toEqual(['original', 'v0', 'v1', 'v2']);
    expect(look.split.holdoutStages).toEqual([]);
    // A política parou (sem gate): o campeão é a régua.
    expect(record.bestPromptByIteration[0].gate).toBeUndefined();
    expect(record.bestPromptByIteration[0].winnerContestantId).toBe('original');
    expect(llm.rewriterCalls()).toBe(4);
  });
});

// ===========================================================================
// 6. Registro, helpers puros e shim web
// ===========================================================================

describe('F4 — registro de fontes/políticas e helpers puros', () => {
  it('registro começa com techniques + fixed-n; selectores e ids resolvem', () => {
    // As tasks seguintes (P1 `demos`, E2 `sequential`, …) acrescentam built-ins
    // ao registro de fábrica: os default da F4 continuam presentes; o que não
    // pode desaparecer é `techniques` e `fixed-n` (fallback).
    expect(registeredCandidateSourceIds()).toEqual(expect.arrayContaining([TECHNIQUES_SOURCE_ID]));
    expect(registeredSelectionPolicyIds()).toEqual(expect.arrayContaining([FIXED_N_POLICY_ID]));
    expect(resolveCandidateSources(undefined).map((s) => s.id)).toEqual(['techniques']);
    expect(resolveSelectionPolicy(undefined).id).toBe('fixed-n');
    // Lista explícita de fontes (default do contrato) e id desconhecido.
    expect(resolveCandidateSources({ candidates: { sources: ['techniques'] } }).map((s) => s.id)).toEqual([
      'techniques',
    ]);
    expect(resolveCandidateSources({ candidates: { sources: ['nao-existe'] } as never }).map((s) => s.id)).toEqual([
      'techniques',
    ]);

    const brinquedo: CandidateSource = { id: 'brinquedo', propose: async () => [] };
    registerCandidateSource(brinquedo, { select: (cfg) => cfg?.sampling?.looks === 'auto' });
    expect(resolveCandidateSources({ sampling: { looks: 'auto' } }).map((s) => s.id)).toEqual(['brinquedo']);
    expect(resolveCandidateSources({ sampling: { looks: 'off' } }).map((s) => s.id)).toEqual(['techniques']);
    expect(unregisterCandidateSource('brinquedo')).toBe(true);
    expect(unregisterCandidateSource('brinquedo')).toBe(false);
    expect(resolveCandidateSources({ sampling: { looks: 'auto' } }).map((s) => s.id)).toEqual(['techniques']);

    const pol: SelectionPolicy = {
      id: 'pol-brinquedo',
      plan: () => ({ blocks: [] }),
      decide: () => ({ action: 'stop' }),
    };
    registerSelectionPolicy(pol, { select: (cfg) => cfg?.sampling?.looks !== undefined && cfg.sampling.looks !== 'off' });
    expect(resolveSelectionPolicy({ sampling: { looks: 'auto' } }).id).toBe('pol-brinquedo');
    expect(resolveSelectionPolicy({ sampling: { looks: 'off' } }).id).toBe('fixed-n');
    expect(unregisterSelectionPolicy('pol-brinquedo')).toBe(true);
    // Sem o brinquedo, `looks: 'off'` volta ao fallback `fixed-n` (o `auto`
    // pode ser de outra política built-in, ex.: `sequential` da E2).
    expect(resolveSelectionPolicy({ sampling: { looks: 'off' } }).id).toBe('fixed-n');
    expect(resolveSelectionPolicy(undefined).id).toBe('fixed-n');
  });

  it('vagas entre fontes e ids/origem dos rascunhos', () => {
    expect(slotsForSources(6, 1)).toEqual([6]);
    expect(slotsForSources(6, 2)).toEqual([3, 3]);
    expect(slotsForSources(7, 2)).toEqual([4, 3]);
    expect(slotsForSources(6, 0)).toEqual([]);
    expect(slotsForSources(0, 2)).toEqual([0, 0]);

    const fontes = [{ id: 'techniques' }, { id: 'demos' }] as CandidateSource[];
    const drafts: CandidateDraft[][] = [
      [{ id: 'original', label: 'Original', systemPrompt: 'base' }],
      [
        { label: 'D1', systemPrompt: 'p1', techniqueId: 't1' },
        { label: 'D2', systemPrompt: 'p2', meta: { strategy: 'x' } },
      ],
    ];
    const out = contestantsFromDrafts(drafts, fontes, { modelId: 'm' });
    expect(out.map((c) => c.id)).toEqual(['original', 'c0', 'c1']);
    expect(out.map((c) => c.candidateSource)).toEqual([undefined, 'demos', 'demos']);
    expect(out[0].modelId).toBe('m');
    expect(out[2].candidateMeta).toEqual({ strategy: 'x' });
    // Id duplicado é erro claro (nunca sobrescreve competidor em silêncio).
    expect(() =>
      contestantsFromDrafts(
        [[{ id: 'x', label: 'A', systemPrompt: 'a' }, { id: 'x', label: 'B', systemPrompt: 'b' }]],
        [fontes[0]],
        { modelId: 'm' },
      ),
    ).toThrow(/id duplicado/);
    // Runner de agente estampado quando o rascunho não traz.
    const agente = contestantsFromDrafts([[{ label: 'A', systemPrompt: 'a' }]], [fontes[0]], {
      modelId: 'm',
      runner: 'agent',
    });
    expect(agente[0].runner).toBe('agent');
  });

  it('fixed-n: plano de bloco único, fase block continua e fase final promove/segura', () => {
    const cfg = goldenTrainingConfig();
    expect(
      fixedNPolicy.plan({
        iteration: 0,
        iterations: 3,
        stageCount: 0,
        candidateIds: [],
        controlId: 'original',
        config: cfg,
      }).blocks,
    ).toEqual([]);
    expect(
      fixedNPolicy.plan({
        iteration: 0,
        iterations: 3,
        stageCount: 4,
        candidateIds: [],
        controlId: 'original',
        config: cfg,
      }).blocks,
    ).toEqual([[0, 1, 2, 3]]);
    const plano = fixedNPolicy.plan({
      iteration: 1,
      iterations: 3,
      stageCount: 6,
      candidateIds: ['carry', 'v0'],
      controlId: 'carry',
      config: cfg,
    });

    const contestants: Contestant[] = [
      { id: 'carry', label: 'Carry', modelId: 'm', systemPrompt: 'base' },
      { id: 'v0', label: 'V0', modelId: 'm', systemPrompt: 'prompt v0' },
    ];
    const stage = (i: number, verdicts: Record<string, 'resolve' | 'parcial' | 'nao'>): StageRecord => ({
      index: i,
      spec: { question: `Q${i}`, productContext: 'ctx', maxTokens: 20, reference: 'r' },
      responses: [],
      referenceJudge: { verdictByContestant: verdicts, explanationByContestant: {} } as never,
      judge: {} as never,
    });
    // v0 vence todas: promove com gate.
    const stagesVitoria = Array.from({ length: 6 }, (_, i) => stage(i, { carry: 'nao', v0: 'resolve' }));
    const evVitoria = selectionEvidenceFinal(
      { stages: stagesVitoria, contestants },
      {
        iteration: 1,
        controlId: 'carry',
        config: cfg,
        contractsActive: false,
        contestants,
        plan: plano,
        decisions: [],
        pinnedStages: stagesVitoria.map((s) => s.spec!),
        holdoutStages: [],
      },
    );
    const d1 = fixedNPolicy.decide(evVitoria);
    expect(d1.action).toBe('promote');
    expect(d1.candidateId).toBe('v0');
    expect(d1.bestId).toBe('v0');
    expect(d1.gate?.decision).toBe('promoted');
    // A evidência de bloco nunca promove (a decisão é da fase final).
    expect(fixedNPolicy.decide({ ...evVitoria, phase: 'block' })).toEqual({ action: 'continue' });

    // Empate total (tudo parcial): o gate segura no minGain.
    const stagesEmpate = Array.from({ length: 6 }, (_, i) => stage(i, { carry: 'parcial', v0: 'parcial' }));
    const evEmpate = selectionEvidenceFinal(
      { stages: stagesEmpate, contestants },
      {
        iteration: 1,
        controlId: 'carry',
        config: cfg,
        contractsActive: false,
        contestants,
        plan: plano,
        decisions: [],
        pinnedStages: stagesEmpate.map((s) => s.spec!),
        holdoutStages: [],
      },
    );
    const d2 = fixedNPolicy.decide(evEmpate);
    expect(d2.action).toBe('stop');
    expect(d2.candidateId).toBeUndefined();
    expect(d2.bestId).toBe('v0');
    expect(d2.gate?.decision).toBe('held');

    // `evaluateSelectionGate` com candidato excluído (corrida/eliminação).
    const gate = evaluateSelectionGate({
      stages: stagesVitoria,
      contestants,
      iteration: 1,
      controlId: 'carry',
      config: cfg,
      contractsActive: false,
      pinnedStages: stagesVitoria.map((s) => s.spec!),
      holdoutStages: [],
      excludeContestantIds: ['v0'],
    });
    expect(gate.entries.map((e) => e.id)).toEqual(['carry']);
    expect(gate.pick.isWinner).toBe(false);
  });

  it('fonte techniques: embrulha rodízio + reescritor atuais e devolve os mesmos rascunhos', async () => {
    const llm = createPlantedLlm({ techniques: plantedTechniqueMap(0, 'cot'), seed: 'f4-source-unit' });
    const prev = setDefaultGateway(createGateway({ fetch: llm.fake.fetch, sleep: noSleep }));
    try {
      const cfg = goldenTrainingConfig();
      const catalog = Object.values(PLANTED_MODELS).map((id) => catalogItem(id, 1e-6, 2e-6) as never);
      const drafts = await techniquesSource.propose({
        iteration: 0,
        iterations: 3,
        slots: 6,
        seed: seedFromId(`techniques:${GOLDEN_SESSION_ID}`),
        basePrompt: cfg.basePrompt,
        includeOriginal: true,
        labeledScenarios: [],
        trainScenarios: [],
        config: cfg,
        apiKey: 'sk-or-v1-fake-key-0000000000000000',
        gateway: getGateway(),
        catalog,
      });
      expect(drafts.map((d) => d.id)).toEqual(['original', 'v0', 'v1', 'v2', 'v3']);
      expect(drafts[0].isOriginal).toBe(true);
      expect(drafts.slice(1).map((d) => d.techniqueId)).toEqual([...PLANTED_TECHNIQUES]);
      // A fonte NÃO grava origem própria (o techniqueId já é a origem — dourado).
      expect(drafts.every((d) => d.source === undefined)).toBe(true);
      expect(llm.rewriterCalls()).toBe(4);
    } finally {
      setDefaultGateway(prev);
    }
  });

  it('o shim do web re-exporta o MESMO objeto/fonte única', () => {
    expect(webTraining.fixedNPolicy).toBe(fixedNPolicy);
    expect(webTraining.techniquesSource).toBe(techniquesSource);
    expect(webTraining.resolveSelectionPolicy).toBe(resolveSelectionPolicy);
    expect(webTraining.resolveCandidateSources).toBe(resolveCandidateSources);
    expect(webTraining.contestantsFromDrafts).toBe(contestantsFromDrafts);
    expect(webTraining.evaluateSelectionGate).toBe(evaluateSelectionGate);
    expect(webTraining.evaluateSelectionLookGate).toBe(evaluateSelectionLookGate);
  });
});
