// W2 · SPA: rigor, plano e júri (ROADMAP §6/§7 W2) — testes de contrato.
//
// O que este arquivo prova (critérios e cenários da task):
//  • PARIDADE do plano: a SPA resolve o MESMO `resolveRigor` do `--dry-run` do
//    CLI (`src/engine/rigor.ts`, shim), com o mesmo custo (`attachRigorCost`).
//  • Segmentado "Rigor" + plano ao lado nas DUAS superfícies (guiado e página
//    completa), com cenários, P(validar), menor ganho certificável, custo
//    mínimo/máximo e origem do ruído — texto do motor, sem recálculo no front.
//  • Biblioteca de 120 itens + `rigoroso`: plano mostra 120 cenários e o menor
//    ganho certificável (shortfall).
//  • Seletor de júri: só snapshots do catálogo de decisões; aviso de ZDR e de
//    limite de requisições em modelos gratuitos; agregação unânime/maioria.
//  • Júri inválido (alias móvel, < 2 ou repetido) NÃO envia.
//  • Confirmação de custo: lista o júri (chamadas multiplicadas), a sombra e as
//    repetições, e mostra a faixa F6 com a taxa de escalada usada.
//  • Importar/exportar `arena-config@1` preserva os campos novos.
//  • Sessão encerrada sem ganho → texto do motor (`sessionOutcomeText`);
//    run com empate estatístico → `runUncertainty`/`separationHeadline`.
//  • Campo pendente (não liberado) não ganha controle na tela.

import { describe, expect, it, vi } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

import { parseArenaConfig as parseCliArena } from '../src/configFile';
import { arenaConfigToRunConfig } from '../src/arenaConfig';
import { applyRigorPlan, formatRigorPlan, resolveRigor, type RigorPlan } from '../src/engine/rigor';
import { attachRigorCost } from '../src/estimate';
import { estimateLaunchCost } from '../src/engine/costConfirmation';
import { parseModelsPayload } from '../src/openrouter';
import { sessionOutcomeText } from '../src/engine/sessionDecision';
import { PENDING_FEATURES } from '../src/engine/featureGate';
import { parseArenaConfig as parseWebArena } from '../web/src/engine/configFile';
import {
  ARENA_FIELD_HANDLING,
  applyArenaConfigToForm,
  defaultArenaFormState,
  exportArenaConfig,
  jsonOnlyActiveValue,
  juryProblem,
  targetDeltaPpProblem,
  type ArenaFormState,
} from '../web/src/arenaForm';
import { rigorPlanForForm } from '../web/src/rigorPlan';
import { reasoningFromTuning, stageFormPlan } from '../web/src/newRunRules';

const ROOT = process.cwd();
const read = (rel: string) => readFileSync(join(ROOT, rel), 'utf8');
const WEB_REACT = join(ROOT, 'web', 'node_modules', 'react', 'index.js');
const WEB_REACT_DOM_SERVER = join(ROOT, 'web', 'node_modules', 'react-dom', 'server.node.js');
const temWebDeps = existsSync(WEB_REACT) && existsSync(WEB_REACT_DOM_SERVER);

/* ---------------------------------------------------------------- stubs UI */

vi.mock('@/lib/utils', () => ({ cn: (...a: unknown[]) => a.filter(Boolean).join(' ') }));
vi.mock('@/components/motion-ui/ui-theme', () => ({
  useMotionUITransition: () => ({}),
  useMotionUITheme: () => ({ motionMode: 'off' }),
}));
vi.mock('@/components/motion-ui/stagger-reveal', () => ({
  StaggerReveal: (p: { children?: unknown }) => p.children,
  StaggerRevealHeadline: (p: { children?: unknown }) => p.children,
  StaggerRevealItem: (p: { children?: unknown }) => p.children,
}));
vi.mock('@/components/motion-ui/segmented-toggle', async () => {
  const { createElement } = await import(pathToFileURL(WEB_REACT).href);
  return {
    SegmentedToggle: (p: { ariaLabel?: string; children?: unknown }) =>
      createElement('div', { role: 'group', 'aria-label': p.ariaLabel }, p.children),
    SegmentedToggleOption: (p: { value?: string; children?: unknown }) =>
      createElement('button', { type: 'button', 'data-value': p.value }, p.children),
  };
});
vi.mock('@/components/motion-ui/smooth-tabs', async () => {
  const { createElement } = await import(pathToFileURL(WEB_REACT).href);
  return {
    SmoothTabs: (p: { children?: unknown }) => createElement('div', null, p.children),
    SmoothTabsList: (p: { ariaLabel?: string; children?: unknown }) =>
      createElement('div', { role: 'tablist', 'aria-label': p.ariaLabel }, p.children),
    SmoothTabsTab: (p: { value?: string; children?: unknown }) =>
      createElement('button', { type: 'button', role: 'tab', 'data-passo': p.value }, p.children),
    SmoothTabsPanels: (p: { children?: unknown }) => createElement('div', null, p.children),
    SmoothTabsPanel: (p: { value?: string; children?: unknown }) =>
      createElement('section', { role: 'tabpanel', 'data-painel': p.value }, p.children),
  };
});
vi.mock('@/components/motion-ui/multi-state-button', async () => {
  const { createElement } = await import(pathToFileURL(WEB_REACT).href);
  return {
    MultiStateButton: (p: Record<string, unknown>) =>
      createElement('button', { type: p.type ?? 'button', 'aria-label': p['aria-label'], 'data-iniciar': '' }, p.children),
  };
});
vi.mock('@/components/motion-ui/progress-bar', async () => {
  const { createElement } = await import(pathToFileURL(WEB_REACT).href);
  return {
    ProgressBar: (p: { 'aria-label'?: string; value?: number; label?: unknown; valueLabel?: unknown }) =>
      createElement('div', { role: 'progressbar', 'aria-label': p['aria-label'] }, p.label, p.valueLabel),
  };
});
vi.mock('@/components/motion-ui/sparkline', () => ({ Sparkline: () => null }));
vi.mock('@/components/motion-ui/accordion', () => ({
  Accordion: (p: { children?: unknown }) => p.children,
  AccordionItem: (p: { children?: unknown }) => p.children,
  AccordionTrigger: (p: { children?: unknown }) => p.children,
  AccordionPanel: (p: { children?: unknown }) => p.children,
}));
vi.mock('@/components/ui/button', async () => {
  const { createElement } = await import(pathToFileURL(WEB_REACT).href);
  return {
    Button: (p: Record<string, unknown>) =>
      createElement('button', { type: p.type ?? 'button', 'aria-label': p['aria-label'], 'aria-expanded': p['aria-expanded'] }, p.children),
  };
});
vi.mock('@/components/ui/input', async () => {
  const { createElement } = await import(pathToFileURL(WEB_REACT).href);
  return {
    Input: (p: Record<string, unknown>) =>
      createElement('input', { type: p.type ?? 'text', 'aria-label': p['aria-label'], defaultValue: p.value }),
  };
});
vi.mock('@/components/ui/switch', async () => {
  const { createElement } = await import(pathToFileURL(WEB_REACT).href);
  return {
    Switch: (p: Record<string, unknown>) =>
      createElement('input', { type: 'checkbox', role: 'switch', 'aria-label': p['aria-label'] }),
  };
});
vi.mock('@/components/ui/textarea', async () => {
  const { createElement } = await import(pathToFileURL(WEB_REACT).href);
  return {
    Textarea: (p: Record<string, unknown>) =>
      createElement('textarea', { 'aria-label': p['aria-label'], defaultValue: p.value }),
  };
});
vi.mock('../web/src/components/Modal', async () => {
  const { createElement } = await import(pathToFileURL(WEB_REACT).href);
  return { Modal: (p: { children?: unknown }) => createElement('div', { 'data-modal': '' }, p.children) };
});
async function routerStub() {
  const { createElement } = await import(pathToFileURL(WEB_REACT).href);
  return {
    Link: (p: { to?: string; children?: unknown }) => createElement('a', { href: p.to }, p.children),
    useNavigate: () => () => undefined,
    useLocation: () => ({ pathname: '/new', search: '', hash: '', state: null, key: '' }),
  };
}
vi.mock('../web/node_modules/react-router-dom/dist/main.js', routerStub);
vi.mock('../web/node_modules/react-router-dom/dist/index.js', routerStub);
vi.mock('react-router-dom', routerStub);

/* ------------------------------------------------------------ catálogo/test */

const CATALOGO = [
  { id: 'fake/a', name: 'fake/a', context_length: 128_000, pricing: { prompt: '0.000001', completion: '0.000002' }, supported_parameters: ['temperature', 'max_tokens'] },
  { id: 'fake/b', name: 'fake/b', context_length: 128_000, pricing: { prompt: '0.000002', completion: '0.000004' }, supported_parameters: ['temperature', 'max_tokens'] },
  { id: 'fake/c', name: 'fake/c', context_length: 128_000, pricing: { prompt: '0.0000015', completion: '0.000003' }, supported_parameters: ['temperature', 'max_tokens'] },
  { id: 'fake/judge', name: 'fake/judge', context_length: 128_000, pricing: { prompt: '0.000003', completion: '0.000015' }, supported_parameters: ['temperature', 'max_tokens'] },
  { id: 'fake/judge2', name: 'fake/judge2', context_length: 128_000, pricing: { prompt: '0.000002', completion: '0.000010' }, supported_parameters: ['temperature', 'max_tokens'] },
  { id: 'fake/ref', name: 'fake/ref', context_length: 128_000, pricing: { prompt: '0.000001', completion: '0.000002' }, supported_parameters: ['temperature', 'max_tokens'] },
  { id: 'fake/gen', name: 'fake/gen', context_length: 128_000, pricing: { prompt: '0.000001', completion: '0.000002' }, supported_parameters: ['temperature', 'max_tokens'] },
  { id: 'fake/rw', name: 'fake/rw', context_length: 128_000, pricing: { prompt: '0.000002', completion: '0.000004' }, supported_parameters: ['temperature', 'max_tokens'] },
  // Modelos de decisão (o catálogo `output_modalities=decisions`): snapshots +
  // um alias móvel + um gratuito.
  { id: 'liquid/d1.3-ultra', name: 'Liquid d1.3 Ultra', context_length: 128_000, pricing: { prompt: '0.000000042', completion: '0' }, supported_parameters: ['temperature'] },
  { id: 'liquid/d1.2', name: 'Liquid d1.2', context_length: 128_000, pricing: { prompt: '0.00000005', completion: '0' }, supported_parameters: ['temperature'] },
  { id: 'liquid/d1.1', name: 'Liquid d1.1', context_length: 128_000, pricing: { prompt: '0.00000003', completion: '0' }, supported_parameters: ['temperature'] },
  { id: 'liquid/free:free', name: 'Liquid Free', context_length: 128_000, pricing: { prompt: '0', completion: '0' }, supported_parameters: ['temperature'] },
  { id: '~moved/liquid-latest', name: 'Alias móvel', context_length: 128_000, pricing: { prompt: '0.000000042', completion: '0' }, supported_parameters: ['temperature'] },
];
const MODELS = parseModelsPayload({ data: CATALOGO });

const cenarios = (n: number, opts: { rotulados?: boolean } = {}) =>
  Array.from({ length: n }, (_, i) => ({
    id: `c${i + 1}`,
    question: `Pergunta ${i + 1}: como faço o preparo do exame?`,
    productContext: 'Clínica; jejum de 8h.',
    maxTokens: 300,
    rubric: 'Deve citar o jejum.',
    reference: 'Não: apenas água durante o jejum.',
    ...(opts.rotulados ? { expected: 'nao', labelSet: ['nao', 'sim'] } : {}),
  }));

const comparing = (extra: Record<string, unknown> = {}) => ({
  format: 'arena-config@1',
  mode: 'compare',
  theme: 'Preparo para exames',
  stages: 120,
  scenarios: cenarios(120),
  rigor: 'rigoroso',
  sampling: { maxScenarios: 120 },
  models: {
    datagen: 'fake/gen',
    judges: ['fake/judge', 'fake/judge2'],
    reference: 'fake/ref',
    competitors: ['fake/a', 'fake/b', 'fake/c'],
  },
  duels: true,
  finalists: 3,
  judging: { reference: true, passes: 1, engine: 'decision' },
  limits: { maxOutputTokens: 300, timeoutMs: 60000, concurrency: 8 },
  compliance: { area: 'livre', includeRessalvas: true },
  ...extra,
});

/* ------------------------------------------- plano: CLI × SPA (a mesma conta) */

/** Lado CLI do `--dry-run`: arena-config → RunConfig → resolveRigor + custo. */
function planoDoCli(file: unknown): RigorPlan {
  const parsed = parseCliArena(file);
  if (!parsed.ok) throw new Error(`CLI: ${parsed.error}`);
  const conv = arenaConfigToRunConfig(parsed.config);
  if (!conv.ok) throw new Error(`CLI→RunConfig: ${conv.error}`);
  const base = resolveRigor(conv.config as never, undefined);
  const resolvido = applyRigorPlan(conv.config as never, base);
  return attachRigorCost(base, resolvido as never, MODELS as never, {});
}

/** Lado SPA: arena-config → estado do formulário → `rigorPlanForForm`. */
function planoDaSpa(file: unknown, stateOut?: { state: ArenaFormState }): RigorPlan {
  const parsed = parseWebArena(file);
  if (!parsed.ok) throw new Error(`SPA: ${parsed.error}`);
  const { state } = applyArenaConfigToForm(defaultArenaFormState(), parsed.config, { raw: file });
  if (stateOut) stateOut.state = state;
  const rawStages = state.customStages?.length ? state.customStages : null;
  const imported = rawStages ?? state.pack?.scenarios ?? [];
  const plan = stageFormPlan({
    mode: state.mode,
    stages: state.stages,
    imported,
    importedFixed: !!rawStages,
    library: state.library ?? null,
    samplingMaxScenarios: state.samplingMaxScenarios,
  });
  const referenceJudging = state.refJudgingChoice ?? (state.mode !== 'compare' || state.compareAxis === 'configs');
  return rigorPlanForForm({
    state,
    plannedStages: plan.planned,
    ...(plan.maxScenarios !== undefined ? { maxScenarios: plan.maxScenarios } : {}),
    ...(state.library ? { libraryAnchored: plan.planned } : {}),
    referenceJudging,
    models: MODELS as never,
    reasoning: reasoningFromTuning({
      tuning: state.tuning,
      isSingle: state.mode !== 'compare',
      contestant: state.contestantModel[0],
      judge: state.judge[0],
      reference: state.referenceModel[0],
      datagen: state.datagen[0],
      rewriter: state.rewriterModel[0],
    }),
  }).plan;
}

/** Render REAL (react-dom/server) dos componentes da SPA. */
async function render(el: (React: typeof import('react')) => unknown): Promise<string> {
  const React = await import(pathToFileURL(WEB_REACT).href);
  const { renderToStaticMarkup } = await import(pathToFileURL(WEB_REACT_DOM_SERVER).href);
  return renderToStaticMarkup(el(React as never) as never);
}

function texto(html: string): string {
  return html.replace(/<[^>]+>/g, ' ').replace(/&[a-z#0-9]+;/gi, ' ').replace(/\s+/g, ' ');
}

/* =========================================================== critério: paridade */

describe('W2 — paridade plano CLI × SPA (mesmo resolveRigor/custo do --dry-run)', () => {
  it('compare: 120 ancorados + rigoroso → o plano da SPA é IGUAL ao do CLI', () => {
    const file = comparing();
    const cli = planoDoCli(file);
    const spa = planoDaSpa(file);
    expect(spa).toEqual(cli);
    expect(spa.scenarios.total).toBe(120);
    expect(spa.targetDeltaPp).toBe(10);
    expect(spa.probability?.pValidated).not.toBeNull();
    expect(spa.certifiableDeltaPp).not.toBeNull();
    expect(spa.cost?.minUsd).toBeGreaterThan(0);
    expect(spa.cost?.maxUsd).toBeGreaterThanOrEqual(spa.cost!.minUsd);
    expect(spa.noise.origin).toMatch(/padrão do laboratório/);
  });

  it('variation e training: os planos também batem com o CLI (paradas, variantes, holdout pinado)', () => {
    const base = comparing();
    const variation = {
      ...base,
      mode: 'variation',
      rigor: 'padrao',
      prompt: { text: 'Você é o assistente da clínica.', generateFrom: 'assistente de preparo' },
      models: { datagen: 'fake/gen', judges: ['fake/judge'], reference: 'fake/ref', contestant: 'fake/a', rewriter: 'fake/rw' },
      effort: { competitor: 'low', judge: 'high', datagen: 'medium', rewriter: 'medium' },
      variation: { optimize: true, techniques: ['persona', 'cot', 'format'] },
    };
    const training = {
      ...variation,
      mode: 'training',
      rigor: 'rigoroso',
      training: {
        iterations: 3,
        minGain: 2,
        holdoutRatio: 0.3,
        feedbackDriven: true,
        holdout: { pinned: true, by: 'hash', maxLooks: 5, strict: false },
      },
    };
    expect(planoDaSpa(variation)).toEqual(planoDoCli(variation));
    expect(planoDaSpa(training)).toEqual(planoDoCli(training));
  });
});

/* ======================================= cenário 1: biblioteca 120 + rigoroso */

describe('W2 — cenário 1: biblioteca de 120 itens + rigoroso → 120 cenários e o menor ganho certificável', () => {
  const fileBiblioteca = {
    format: 'arena-config@1',
    mode: 'compare',
    theme: 'Preparo para exames',
    stages: 120,
    scenarios: { from: 'library', profile: 'clinica', sample: { size: 120 } },
    rigor: 'rigoroso',
    models: {
      datagen: 'fake/gen',
      judges: ['fake/judge'],
      reference: 'fake/ref',
      competitors: ['fake/a', 'fake/b', 'fake/c'],
    },
    duels: true,
    finalists: 3,
    judging: { reference: true, passes: 1, engine: 'decision' },
    limits: { maxOutputTokens: 300, timeoutMs: 60000, concurrency: 8 },
    compliance: { area: 'livre', includeRessalvas: true },
  };
  const plan = planoDaSpa(fileBiblioteca);
  const linhas = formatRigorPlan(plan);

  it('o plano usa os 120 itens disponíveis (não os 400 do perfil) e diz o que dá para certificar', () => {
    expect(plan.scenarios.total).toBe(120);
    expect(plan.scenarios.available).toBe(120);
    expect(plan.scenarios.requested).toBe(400);
    expect(plan.shortfall).not.toBeNull();
    expect(plan.shortfall!.certifiableDeltaPp).not.toBeNull();
    expect(plan.certifiableDeltaPp).toBe(plan.shortfall!.certifiableDeltaPp);
    const juntas = linhas.join('\n');
    expect(juntas).toContain('cenários: 120 (seleção 84 + holdout 36)');
    expect(juntas).toMatch(/menor ganho certificável: \d+(,\d+)? pp ou mais/);
    expect(juntas).toMatch(/certifica ganhos de \d+(,\d+)? pp ou mais/);
    expect(juntas).toContain('custo do plano:');
    expect(juntas).toContain('origem: padrão do laboratório');
  });

  it.skipIf(!temWebDeps)('o painel renderiza o plano do motor: cenários, P(validar), menor ganho, custo e ruído', async () => {
    const { RigorPlanPanel } = await import('../web/src/components/GuidedSetup');
    const html = await render((R) =>
      R.createElement(RigorPlanPanel, {
        rigor: 'rigoroso',
        onRigorChange: () => undefined,
        plan,
        linhas: formatRigorPlan(plan),
        calculating: false,
      }),
    );
    const t = texto(html);
    expect(t).toContain('cenários: 120');
    expect(t).toContain('menor ganho certificável');
    expect(t).toContain('P(validar) para +10 pp');
    expect(t).toContain('custo do plano:');
    expect(t).toContain('origem: padrão do laboratório');
    // O segmentado tem os 4 perfis e a tela diz a origem do cálculo.
    for (const rotulo of ['Rápido', 'Padrão', 'Rigoroso', 'Exaustivo']) expect(t).toContain(rotulo);
    expect(html).toContain('aria-label="Rigor"');
    expect(html).toContain('data-rigor-plan');
  });
});

/* ======================================= painel: pendência, ruído e menor ganho */

describe('W2 — o plano mostra o que é pendente (sem oferecer controle) e o que o motor aplica', () => {
  it('perfil com chave pendente: a linha diz "pendente (task)" e o plano não a aplica', () => {
    const { state } = applyArenaConfigToForm(defaultArenaFormState(), (() => {
      const p = parseWebArena(comparing());
      if (!p.ok) throw new Error(p.error);
      return p.config;
    })());
    const res = rigorPlanForForm({
      state,
      plannedStages: 120,
      maxScenarios: 120,
      referenceJudging: true,
      pending: { 'judging.decision.panel': { task: 'J6' } },
      evidence: { race: { task: 'E3', satisfied: false }, jury: { task: 'J5', satisfied: false } },
    });
    expect(res.plan.pending.some((p) => p.id === 'jury' && p.task === 'J6')).toBe(true);
    expect(res.plan.judge.mode).toBe('single');
    expect(formatRigorPlan(res.plan).join('\n')).toContain('pendente (J6)');
  });

  it('nenhum campo pendente do contrato ganhou controle de UI (só-JSON ou fora da tela)', () => {
    // Chaves que o roadmap ainda reserva (ou que a tela não controla): não são `ui`.
    for (const path of [
      'sampling.repeats',
      'sampling.estimator',
      'sampling.looks',
      'sampling.spending',
      'sampling.maxScenarios',
      'training.candidates.allocation',
      'training.candidates.techniqueStats.path',
      'judging.decision.policy',
      'judging.decision.shadow',
      'judging.decision.shadowRate',
      'training.holdout.pinned',
    ]) {
      expect(ARENA_FIELD_HANDLING[path]?.kind, path).toBe('json-only');
    }
    // Qualquer chave ainda em PENDING_FEATURES (se houver) também não é `ui`.
    for (const path of Object.keys(PENDING_FEATURES)) {
      expect(ARENA_FIELD_HANDLING[path]?.kind, path).not.toBe('ui');
    }
    // E os campos promovidos pela W2 SÃO controles de UI.
    expect(ARENA_FIELD_HANDLING.rigor?.kind).toBe('ui');
    expect(ARENA_FIELD_HANDLING['sampling.targetDeltaPp']?.kind).toBe('ui');
    expect(ARENA_FIELD_HANDLING['judging.decision.panel']?.kind).toBe('ui');
    expect(ARENA_FIELD_HANDLING['judging.decision.aggregation']?.kind).toBe('ui');
  });

  it('ganho-alvo fora de 1..50 é pendência (não vira config/plano calado)', () => {
    expect(targetDeltaPpProblem(undefined)).toBeNull();
    expect(targetDeltaPpProblem(10)).toBeNull();
    expect(targetDeltaPpProblem(0)).toMatch(/entre 1 e 50 p\.p\./);
    expect(targetDeltaPpProblem(51)).toMatch(/entre 1 e 50 p\.p\./);
    expect(targetDeltaPpProblem(Number.NaN)).toMatch(/informe um número/);
  });

  it.skipIf(!temWebDeps)('rigoroso sobre cenário sintético: o plano recusa pelo teto (texto do motor) e não simula', async () => {
    const file = {
      mode: 'variation',
      format: 'arena-config@1',
      theme: 'Preparo para exames',
      stages: 5,
      rigor: 'rigoroso',
      prompt: { text: 'Você é o assistente da clínica.' },
      models: { datagen: 'fake/gen', judges: ['fake/judge'], reference: 'fake/ref', contestant: 'fake/a' },
      variation: { optimize: true, techniques: ['persona', 'cot'] },
      duels: true,
      finalists: 3,
      judging: { reference: true, passes: 1, engine: 'decision' },
      limits: { maxOutputTokens: 300, timeoutMs: 60000, concurrency: 8 },
      compliance: { area: 'livre', includeRessalvas: true },
    };
    const plan = planoDaSpa(file);
    expect(plan.issues.length).toBeGreaterThan(0);
    expect(plan.issues[0]!.code).toBe('config.synthetic_stage_cap');
    expect(plan.probability?.pValidated ?? null).toBeNull();
    const { RigorPlanPanel } = await import('../web/src/components/GuidedSetup');
    const html = await render((R) =>
      R.createElement(RigorPlanPanel, {
        rigor: 'rigoroso',
        onRigorChange: () => undefined,
        plan,
        linhas: formatRigorPlan(plan),
        calculating: false,
      }),
    );
    const t = texto(html);
    expect(t).toContain('Teto sintético de 50 cenários');
    expect(t).toMatch(/use cenários ancorados/);
  });
});

/* =================================================== cenário 3: import/export */

describe('W2 — cenário 3: importar e reimportar arena-config@1 preserva o estado (campos novos)', () => {
  const file = comparing({
    stages: 20,
    scenarios: cenarios(20),
    rigor: 'rigoroso',
    sampling: { targetDeltaPp: 12 },
    judging: {
      reference: true,
      passes: 1,
      engine: 'decision',
      decision: {
        model: 'liquid/d1.2',
        autoBand: 0.86,
        hitlBand: 0.44,
        rubricQuestions: false,
        panel: ['liquid/d1.3-ultra', 'liquid/d1.2', 'liquid/d1.1'],
        aggregation: 'majority',
        shadow: 'judge-only',
        shadowRate: 0.5,
      },
    },
  });

  it('arquivo → tela → arquivo: mesmo estado e os campos novos no export', () => {
    const parsed = parseWebArena(file);
    if (!parsed.ok) throw new Error(parsed.error);
    const NOW = '2026-12-14T12:00:00.000Z';
    const { state, warnings } = applyArenaConfigToForm(defaultArenaFormState(), parsed.config, {
      raw: file,
      now: NOW,
    });
    expect(warnings).toEqual([]);
    expect(state.rigor).toBe('rigoroso');
    expect(state.samplingTargetDeltaPp).toBe(12);
    expect(state.decisionJudge?.panel).toEqual(['liquid/d1.3-ultra', 'liquid/d1.2', 'liquid/d1.1']);
    expect(state.decisionJudge?.aggregation).toBe('majority');
    expect(state.decisionJudge?.shadow).toBe('judge-only');
    expect(state.decisionJudge?.shadowRate).toBe(0.5);

    const { config, omitted } = exportArenaConfig(state);
    expect(omitted).toEqual([]);
    expect(config.rigor).toBe('rigoroso');
    expect(config.sampling?.targetDeltaPp).toBe(12);
    expect(config.judging?.decision?.panel).toEqual(['liquid/d1.3-ultra', 'liquid/d1.2', 'liquid/d1.1']);
    expect(config.judging?.decision?.aggregation).toBe('majority');
    expect(config.judging?.decision?.shadow).toBe('judge-only');
    expect(config.judging?.decision?.shadowRate).toBe(0.5);

    // Reimporta o que foi exportado: estado idêntico (round-trip).
    const reread = parseWebArena(JSON.parse(JSON.stringify(config)));
    if (!reread.ok) throw new Error(reread.error);
    const again = applyArenaConfigToForm(defaultArenaFormState(), reread.config, {
      raw: JSON.parse(JSON.stringify(config)),
      now: NOW,
    });
    expect(again.warnings).toEqual([]);
    expect(again.state).toEqual(state);
    // E os campos só-JSON ficam visíveis como "ativos" no Avançado.
    expect(jsonOnlyActiveValue(state, 'judging.decision.shadow')).toBe('judge-only');
    expect(jsonOnlyActiveValue(state, 'judging.decision.shadowRate')).toBe(0.5);
  });

  it('um import novo sem `judging.decision` não herda sombra/modelo do anterior; o júri visível permanece', () => {
    const parsed = parseWebArena(file);
    if (!parsed.ok) throw new Error(parsed.error);
    const primeiro = applyArenaConfigToForm(defaultArenaFormState(), parsed.config, { raw: file }).state;
    const segundoFile = {
      format: 'arena-config@1',
      mode: 'compare',
      theme: 'Outro tema',
      stages: 5,
      models: {
        datagen: 'fake/gen',
        judges: ['fake/judge'],
        reference: 'fake/ref',
        competitors: ['fake/a', 'fake/b'],
      },
    };
    const segundoParsed = parseWebArena(segundoFile);
    if (!segundoParsed.ok) throw new Error(segundoParsed.error);
    const depois = applyArenaConfigToForm(primeiro, segundoParsed.config, { raw: segundoFile }).state;
    // Só-JSON invisível não vaza para a próxima run…
    expect(depois.decisionJudge?.shadow).toBeUndefined();
    expect(depois.decisionJudge?.shadowRate).toBeUndefined();
    expect(depois.decisionJudge?.model).toBeUndefined();
    // …mas o júri/agregação são campos de UI: ausentes no arquivo, ficam.
    expect(depois.decisionJudge?.panel).toEqual(['liquid/d1.3-ultra', 'liquid/d1.2', 'liquid/d1.1']);
    expect(depois.decisionJudge?.aggregation).toBe('majority');
    // Rigor também é UI: ausente no arquivo não pisa o escolhido.
    expect(depois.rigor).toBe('rigoroso');
    expect(depois.samplingTargetDeltaPp).toBe(12);
  });
});

/* ============================================ júri: validação e seletor (W2) */

describe('W2 — júri: só snapshots, 2–5 membros, avisos de grátis/ZDR e agregação', () => {
  it('júri inválido (< 2, alias ou repetido) é recusado pela regra do motor — não envia', () => {
    expect(juryProblem({ decisionJudge: null })).toBeNull();
    expect(juryProblem({ decisionJudge: { panel: [] } })).toBeNull();
    expect(juryProblem({ decisionJudge: { panel: ['liquid/d1.3-ultra', 'liquid/d1.2'] } })).toBeNull();
    expect(juryProblem({ decisionJudge: { panel: ['liquid/d1.3-ultra'] } })).toMatch(/2 a 5 modelos/);
    expect(juryProblem({ decisionJudge: { panel: ['~moved/liquid-latest', 'liquid/d1.2'] } })).toMatch(/alias móvel/);
    expect(juryProblem({ decisionJudge: { panel: ['liquid/d2-latest', 'liquid/d1.2'] } })).toMatch(/alias móvel/);
    expect(juryProblem({ decisionJudge: { panel: ['liquid/d1.2', 'liquid/d1.2'] } })).toMatch(/mais de uma vez/);
    // O parser do arquivo recusa o mesmo júri (alias e <2) — "não envia" também no import.
    for (const panel of [['liquid/d1.3-ultra'], ['~moved/liquid-latest', 'liquid/d1.2']]) {
      const r = parseWebArena(comparing({ judging: { engine: 'decision', decision: { panel } } }));
      expect(r.ok, JSON.stringify(panel)).toBe(false);
    }
    // A Nova Run monta a pendência e o submit não envia com pendência.
    const src = read('web/src/pages/NewRun.tsx');
    expect(src).toMatch(/juryProblem\(\{ decisionJudge \}\)/);
    expect(src).toMatch(/if \(faltas\.length\)/);
  });

  it.skipIf(!temWebDeps)('seletor: lista só snapshots, avisa grátis e ZDR, e oferece a agregação', async () => {
    const { JuryPicker } = await import('../web/src/components/GuidedSetup');
    const html = await render((R) =>
      R.createElement(JuryPicker, {
        panel: ['liquid/free:free', 'liquid/d1.2'],
        onPanelChange: () => undefined,
        aggregation: 'majority',
        onAggregationChange: () => undefined,
        decisionModels: MODELS as never,
        defaultOpen: true,
      }),
    );
    const t = texto(html);
    // Só snapshots: o alias móvel do catálogo fica FORA da lista e é citado no aviso.
    expect(t).not.toContain('~moved/liquid-latest');
    expect(t).toContain('alias');
    expect(t).toContain('só aceita snapshots');
    expect(t).toContain('liquid/d1.3-ultra');
    expect(t).toContain('liquid/free:free');
    // Cenário 4: modelo gratuito no júri → aviso do limite de requisições.
    expect(t).toContain('Modelo gratuito no júri');
    expect(t).toMatch(/limite de requisições/);
    // Aviso de ZDR (área sensível remove membro sem rota; allowlist no pré-voo).
    expect(t).toMatch(/rota ZDR/);
    expect(t).toContain('LGPD');
    // Agregação unanimous/majority (a selecionada está marcada; as duas opções existem).
    expect(t).toContain('Agregação do júri');
    expect(t).toContain('Unânime');
    expect(t).toContain('Maioria');
    expect(html).toContain('aria-label="Agregação do júri"');
    expect(html).toContain('data-jury');
    // Membros e principal nomeados.
    expect(t).toContain('1º');
    expect(t).toContain('principal');
    expect(t).toContain('maioria');
  });

  it.skipIf(!temWebDeps)('júri válido de 3: o seletor mostra os 3 membros e a agregação escolhida', async () => {
    const { JuryPicker } = await import('../web/src/components/GuidedSetup');
    const html = await render((R) =>
      R.createElement(JuryPicker, {
        panel: ['liquid/d1.3-ultra', 'liquid/d1.2', 'liquid/d1.1'],
        onPanelChange: () => undefined,
        aggregation: 'unanimous',
        onAggregationChange: () => undefined,
        decisionModels: MODELS as never,
      }),
    );
    const t = texto(html);
    expect(t).toContain('3 membros');
    expect(t).toContain('unânime');
    expect(t).not.toContain('Modelo gratuito no júri');
    expect(t).toContain('liquid/d1.1');
  });
});

/* ===================================== cenário 2: diálogo de custo (júri/sombra) */

describe('W2 — cenário 2: confirmação de custo lista júri (chamadas multiplicadas), sombra e repetições', () => {
  it.skipIf(!temWebDeps)('júri de 3 + sombra ligada + repetições: faixa, chamadas multiplicadas, sombra e escalada', async () => {
    const cfg = {
      mode: 'compare',
      theme: 'x',
      stages: 40,
      // Metade rotulada (dá células para a sombra) e metade sem rótulo (paga
      // decisão/ escalada do júri) — o total passa do limiar de confirmação.
      customStages: [
        ...cenarios(20, { rotulados: true }),
        ...cenarios(20).map((s, i) => ({ ...s, id: `u${i + 1}`, question: `Pergunta sem rótulo ${i + 1}?` })),
      ],
      datagenModelId: 'fake/gen',
      judgeModelIds: ['fake/judge'],
      competitorModelIds: ['fake/a', 'fake/b'],
      referenceJudging: true,
      referenceModelId: 'fake/ref',
      finalists: 2,
      judgeEngine: 'decision',
      repeats: 2,
      decisionJudge: {
        panel: ['liquid/d1.3-ultra', 'liquid/d1.2', 'liquid/d1.1'],
        aggregation: 'majority',
        shadow: 'judge-only',
        shadowRate: 0.5,
      },
      limits: { maxOutputTokens: 300, timeoutMs: 60_000, concurrency: 8 },
    };
    const est = estimateLaunchCost(cfg as never, MODELS as never, {});
    expect(est.requiresConfirmation).toBe(true);
    expect(est.shadow?.mode).toBe('judge-only');
    expect(est.shadow?.cells).toBeGreaterThan(0);
    expect(est.assumptions.repeats).toBe(2);

    const { CostConfirmDialog } = await import('../web/src/components/CostConfirmDialog');
    const html = await render((R) =>
      R.createElement(CostConfirmDialog, {
        estimate: est as never,
        mode: 'compare',
        juryPanel: cfg.decisionJudge.panel,
        juryAggregation: cfg.decisionJudge.aggregation,
        judgeEngine: 'decision',
        onConfirm: () => undefined,
        onClose: () => undefined,
      }),
    );
    const t = texto(html);
    // Faixa F6 e composição com repetições e júri.
    expect(t).toContain('US$');
    expect(t).toContain('2 repetições');
    expect(t).toContain('júri de 3 modelo(s) de decisão');
    // Júri: chamadas de decisão multiplicadas (o motor conta 3× por célula).
    expect(t).toContain('Júri de 3');
    expect(t).toMatch(/×3 as chamadas de decisão/);
    expect(t).toMatch(/\d+ chamada\(s\) de decisão planejada\(s\) no total/);
    // Linha da sombra, com o resumo do motor (modo, taxa, células, chamadas, custo).
    expect(t).toContain('sombra do juiz');
    expect(t).toContain('judge-only');
    expect(t).toMatch(/célula\(s\) em \d+ etapa\(s\)/);
    expect(t).toMatch(/\d+ chamada\(s\) de decisão/);
    expect(t).toMatch(/custo US\$/);
    expect(html).toContain('data-cost-shadow');
    // Faixa F6 com a taxa de escalada usada (origem + n).
    expect(t).toContain('Escalada ao painel LLM');
    expect(t).toContain('prior');
    expect(t).toContain('p = 1,00');
    // Repetições explicadas.
    expect(t).toContain('Repetições');
    expect(t).toMatch(/nota do cenário é a média/);
  });
});

/* ======================================================= cenário 5: sessão/run */

describe('W2 — cenário 5: sessão sem ganho e empate estatístico com o texto do motor', () => {
  it('sessão encerrada sem ganho: a tela usa `sessionOutcomeText` (texto do motor), sem recálculo', () => {
    const plano = {
      schema: 'rigor-plan@1',
      active: true,
      profile: 'rigoroso',
      label: 'confirmatorio',
      targetDeltaPp: 10,
      probability: { pValidated: 0.85, targetPower: 0.8, targetDeltaPp: 10 },
      shortfall: null,
    } as unknown as RigorPlan;
    expect(sessionOutcomeText({ plan: plano, outcome: 'no-detectable-gain', promoted: false })).toBe(
      'sem ganho detectável acima de 10 pp (poder 80%)',
    );
    const tv = read('web/src/pages/TrainingView.tsx');
    expect(tv).toMatch(/sessionOutcomeText\(session\)/);
    expect(tv).toContain('data-testid="session-outcome"');
    // A tela não recalcula P(validar) nem chama o planejador.
    expect(tv).not.toMatch(/resolveRigor|pValidated/);
  });

  it.skipIf(!temWebDeps)('run com empate estatístico: a tela usa `runUncertainty`/`separationHeadline` do motor', async () => {
    const { runUncertainty, separationHeadline } = await import('../src/engine/uncertainty.js');
    const cs = [
      { id: 'a', label: 'Modelo A', modelId: 'fake/a' },
      { id: 'b', label: 'Modelo B', modelId: 'fake/b' },
    ];
    const stages = Array.from({ length: 6 }, (_, i) => ({
      index: i,
      spec: { question: `Pergunta ${i + 1}?`, productContext: 'ctx', maxTokens: 100, reference: 'gabarito' },
      responses: [],
      referenceJudge: {
        verdictByContestant: { a: 'resolve', b: 'resolve' },
        explanationByContestant: {},
        judgeModelId: 'fake/judge',
      },
    }));
    const record = {
      id: 'run-empate',
      status: 'finished',
      mode: 'compare',
      config: { stages: 6, theme: 'tema' },
      contestants: cs,
      stages,
      judgeScoreByContestant: { a: 100, b: 100 },
      totalCostUsd: 0.01,
    };
    const u = runUncertainty(record as never);
    expect(u.tieGroup).toEqual(expect.arrayContaining(['a', 'b']));
    expect(u.separated).toBe(false);
    const headline = separationHeadline(u, (id) => (id === 'a' ? 'Modelo A' : 'Modelo B'));
    expect(headline).toContain('empate estatístico');
    expect(headline).toContain('não se separa dos rivais');

    const { RunNarrative } = await import('../web/src/components/RunNarrative');
    const html = await render((R) => R.createElement(RunNarrative, { record: record as never, duelProgress: null }));
    const t = texto(html);
    expect(t).toContain('empate estatístico');
    expect(t).toContain('não se separa dos rivais');
    expect(html).toContain('data-run-separation');
    expect(html).toContain('data-run-uncertainty');
    // As linhas de IC95/P(melhor) vêm do formatador do motor (a SPA não recalcula).
    expect(t).toContain('IC95');
    expect(t).toContain('P(melhor)');
    // E a fonte usa o shim do motor, não uma cópia local.
    const narr = read('web/src/components/RunNarrative.tsx');
    expect(narr).toMatch(/from '\.\.\/engine\/uncertainty'/);
    expect(narr).toMatch(/runUncertainty\(/);
    expect(narr).toMatch(/separationHeadline\(/);
  });
});

/* ==================================== guiado × completa: mesmo arena-config@1 */

describe('W2 — guiado e página completa produzem o mesmo arena-config@1', () => {
  it.skipIf(!temWebDeps)('as duas superfícies compartilham o painel de rigor, o estado e o export', async () => {
    const { GuidedSetup } = await import('../web/src/components/GuidedSetup');
    const { RigorPlanPanel: _painel } = await import('../web/src/components/GuidedSetup');
    void _painel;
    // Plano do "Rápido" (barato) para render das duas superfícies.
    const file = comparing({ rigor: 'rapido', scenarios: cenarios(5), stages: 5, sampling: {} });
    const plano = planoDaSpa(file);
    const guided = await render((R) =>
      R.createElement(GuidedSetup, {
        step: 'revisao',
        onStepChange: () => undefined,
        mode: 'compare',
        setMode: () => undefined,
        theme: 'tema',
        setTheme: () => undefined,
        basePrompt: '',
        setBasePrompt: () => undefined,
        stages: 5,
        plannedStages: 5,
        setStages: () => undefined,
        importedCount: 0,
        importedRefs: 0,
        importedFixed: false,
        precisaGerar: true,
        referenceJudging: false,
        trainingPower: null,
        budget: '',
        setBudget: () => undefined,
        competitors: ['fake/a', 'fake/b'],
        setCompetitors: () => undefined,
        contestantModel: ['fake/a'],
        setContestantModel: () => undefined,
        datagen: ['fake/gen'],
        setDatagen: () => undefined,
        judge: ['fake/judge'],
        setJudge: () => undefined,
        referenceModel: [],
        setReferenceModel: () => undefined,
        duelsOn: true,
        setDuelsOn: () => undefined,
        finalists: 3,
        setFinalists: () => undefined,
        models: MODELS as never,
        modelsLoading: false,
        tuning: {},
        onTuningChange: () => undefined,
        problems: [],
        estimate: null,
        onOpenClassic: () => undefined,
        rigor: 'rapido',
        setRigor: () => undefined,
        samplingTargetDeltaPp: undefined,
        setSamplingTargetDeltaPp: () => undefined,
        rigorPlan: plano,
        rigorLinhas: formatRigorPlan(plano),
        rigorCalculating: false,
        juryPanel: ['liquid/d1.3-ultra', 'liquid/d1.2'],
        juryAggregation: 'majority',
        judgeEngine: 'decision',
      } as never),
    );
    const tg = texto(guided);
    expect(tg).toContain('Plano do rigor');
    expect(tg).toContain('cenários: 5');
    expect(tg).toContain('Júri do juiz de decisão');
    expect(tg).toContain('Júri de 2 (maioria): liquid/d1.3-ultra + liquid/d1.2');
    expect(guided).toContain('aria-label="Rigor"');

    // A página completa renderiza o MESMO RigorPlanPanel ligado aos MESMOS
    // setters; o seletor de júri é um diálogo do topo (comum às duas
    // superfícies), fora do caminho de Tab do formulário.
    const src = read('web/src/pages/NewRun.tsx');
    expect(src).toMatch(/<RigorPlanPanel[\s\S]{0,400}?rigor=\{rigor\}[\s\S]{0,400}?onRigorChange=\{setRigor\}/);
    expect(src).toMatch(/<GuidedSetup[\s\S]{0,3000}?setRigor=\{setRigor\}/);
    expect(src).toMatch(/<JuryPicker[\s\S]{0,400}?onPanelChange=\{setJuryPanel\}/);
    expect(src).toMatch(/<JuryPicker[\s\S]{0,600}?onAggregationChange=\{setJuryAggregation\}/);
    expect(src).toMatch(/onClick=\{\(\) => setJuryOpen\(true\)\}/);
    // O seletor NÃO vive inline no caminho do formulário (orçamento de Tab).
    expect(src).not.toMatch(/onJuryPanelChange/);
    expect(src).not.toMatch(/onJuryAggregationChange/);
    // Um único serializer do estado (o MESMO arena-config@1 nas duas superfícies).
    expect(src).toMatch(/exportArenaConfig\(snapshot\(\)\)/);
    expect(src).toMatch(/snapshot\(\): ArenaFormState/);
    // Pendência de rigor leva ao campo que a resolve: Avançado (completa) /
    // Revisão (guiado) — nunca a um passo que não mostra o painel.
    expect(src).toMatch(/section: 'avancado', step: 'revisao'/);
  });

  it('o mesmo estado exporta o mesmo arquivo (independe de como foi preenchido) e o guiado não perde campos', () => {
    const file = comparing({
      stages: 20,
      scenarios: cenarios(20),
      rigor: 'rigoroso',
      sampling: { targetDeltaPp: 12 },
      judging: {
        reference: true,
        passes: 1,
        engine: 'decision',
        decision: { panel: ['liquid/d1.3-ultra', 'liquid/d1.2'], aggregation: 'majority' },
      },
    });
    const parsed = parseWebArena(file);
    if (!parsed.ok) throw new Error(parsed.error);
    const base = applyArenaConfigToForm(defaultArenaFormState(), parsed.config, { raw: file }).state;
    // "Guiado" e "completo" escrevem os mesmos campos do MESMO estado.
    const viaGuiado: ArenaFormState = {
      ...base,
      rigor: 'rigoroso',
      samplingTargetDeltaPp: 12,
      decisionJudge: { ...base.decisionJudge, panel: ['liquid/d1.3-ultra', 'liquid/d1.2'], aggregation: 'majority' },
    };
    const viaCompleto: ArenaFormState = {
      ...base,
      decisionJudge: { ...base.decisionJudge, panel: ['liquid/d1.3-ultra', 'liquid/d1.2'], aggregation: 'majority' },
      samplingTargetDeltaPp: 12,
      rigor: 'rigoroso',
    };
    const a = exportArenaConfig(viaGuiado).config;
    const b = exportArenaConfig(viaCompleto).config;
    expect(a).toEqual(b);
    expect(a.rigor).toBe('rigoroso');
    expect(a.sampling?.targetDeltaPp).toBe(12);
    expect(a.judging?.decision?.panel).toEqual(['liquid/d1.3-ultra', 'liquid/d1.2']);
    expect(a.judging?.decision?.aggregation).toBe('majority');
  });

  it.skipIf(!temWebDeps)('NewRun (completo) renderiza o painel de rigor e o júri com a mesma fonte do guiado', async () => {
    const g = globalThis as { localStorage?: unknown };
    const anterior = g.localStorage;
    g.localStorage = {
      getItem: (k: string) => (k === 'pb.formStyle' ? 'complete' : null),
      setItem: () => undefined,
    };
    try {
      const { NewRun } = await import('../web/src/pages/NewRun');
      const html = await render((R) => R.createElement(NewRun));
      const t = texto(html);
      expect(html).toContain('id="sec-cenarios"');
      expect(html).toContain('aria-label="Rigor"');
      expect(html).toContain('data-rigor-plan');
      // O resumo não interativo fica em Cenários (fora do caminho de Tab) e o
      // painel completo em Avançado › Rigor.
      expect(html).toContain('data-rigor-summary');
      expect(t).toContain('Avançado › Rigor');
      // O júri é um item do roving do topo (1 parada de Tab, comum às duas
      // superfícies) + o diálogo (o stub do Modal renderiza o conteúdo).
      expect(html).toContain('aria-label="Júri do juiz de decisão"');
      expect(html).toContain('data-jury');
      expect(t).toContain('Júri do juiz de decisão');
      // O stub do Modal renderiza o conteúdo aberto: a lista de snapshots e a
      // agregação estão no diálogo (no browser real, só quando aberto; no SSR
      // o efeito não roda, então o catálogo ainda está carregando).
      expect(t).toContain('Fechar júri');
      expect(t).toContain('Carregando o catálogo de modelos de decisão');
      expect(t).toMatch(/rota ZDR/);
      expect(t).toContain('Júri de modelos de decisão: sem júri (juiz único)');
      // Sem perfil escolhido, o segmentado mostra "Rápido" (comportamento de
      // hoje) — exibição, não grava `rigor` no arquivo exportado.
      expect(t).toContain('Exploratório: usa a configuração atual');
    } finally {
      g.localStorage = anterior;
    }
  });
});
