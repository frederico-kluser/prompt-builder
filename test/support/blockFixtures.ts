// Fixtures determinísticas da F5 (orquestrador em blocos) — usadas pelo teste
// dourado (`test/orchestrator-blocks.test.ts`) e pelos cenários de stop/drop/
// orçamento. Não é arquivo de teste (sem `.test.`): helper compartilhado.
//
// Zero rede/LLM real: `fakeOpenRouter` servido por `createGateway`. Tudo é
// determinístico por `runId` fixo (seed dos duelos/desempates) e por respostas
// fixas do fake; os campos voláteis (datas, latências) são normalizados antes
// da comparação dourada.

import { catalogItem, fakeOpenRouter, noSleep, type FakeOpenRouter, type FakeRequest } from '../fakeOpenRouter.js';
import { candidateOf, duelReply, pointwiseReply } from '../judgeReplies.js';
import { createGateway, setDefaultGateway, type FetchLike } from '../../src/openrouter.js';
import { setJudgeRandomSource } from '../../src/engine/judgeGuard.js';
import { resetJudgeContractMemory } from '../../src/engine/judgeCalibration.js';
import type { Contestant, RunConfig, RunRecord, StageSpec } from '../../src/types.js';
import { prepareOptsFor } from '../../src/prepareRun.js';

export const BLOCK_KEY = 'sk-or-v1-fake-key-blocks-00000000000000';

export const FAKE_MODELS = ['fake/gen', 'fake/ref', 'fake/judge', 'fake/opt', 'fake/a', 'fake/b', 'fake/c'];

/** Custo fixo por chamada (não depende da ordem de chegada das paralelas). */
const FIXED_COST = { prompt_tokens: 100, completion_tokens: 20, cost: 0.0001 };

/** Cenários determinísticos — 5 (piso de n efetivo do `assessVerdictIntegrity`). */
export function blockScenarios(n: number, opts: { reference?: boolean } = {}): StageSpec[] {
  return Array.from({ length: n }, (_, i) => ({
    question: `CEN-${i} Qual o prazo para trocar um produto comprado online?`,
    productContext: `Politica ${i}: trocas em ate 30 dias corridos com nota fiscal.`,
    maxTokens: 300,
    rubric: 'Deve citar 30 dias e a nota fiscal.',
    ...(opts.reference ? { reference: `Gabarito ${i}: 30 dias e nota fiscal.` } : {}),
  }));
}

/** Fake determinístico dos 3 modos: datagen, gabarito, reescritor, competidor, juiz e duelo. */
export function blockFake(opts: { scenarios?: StageSpec[]; cost?: number } = {}): FakeOpenRouter {
  const cenarios = opts.scenarios ?? blockScenarios(5);
  const cost = opts.cost ?? FIXED_COST.cost;
  return fakeOpenRouter({
    catalog: FAKE_MODELS.map((id) => catalogItem(id, 1e-6, 1e-6)),
    chat: (req: FakeRequest) => {
      const usage = { ...FIXED_COST, cost };
      if (req.model === 'fake/gen') {
        return { text: JSON.stringify({ stages: cenarios }), usage };
      }
      if (req.model === 'fake/ref') {
        return { text: `Gabarito: ${req.user.slice(0, 40)}`, usage };
      }
      if (req.model === 'fake/opt') {
        const tecnica = /tecnica id="([^"]+)"/.exec(req.user)?.[1] ?? 'x';
        return {
          text:
            `Voce e um atendente cordial e preciso (${tecnica}). Responda com base no contexto do produto, ` +
            'cite prazos e regras exatamente como aparecem e recuse o que estiver fora do escopo.',
          usage,
        };
      }
      if (req.stream) {
        return { text: `Resposta de ${req.model}: ${req.user.slice(0, 24)}`, usage };
      }
      if (req.system.includes('DUELO')) {
        return { text: duelReply(req, 'A', 'A melhor'), usage };
      }
      const cand = candidateOf(req) ?? '';
      const verdict = cand.includes('fake/a') ? 'resolve' : cand.includes('fake/b') ? 'parcial' : 'nao';
      return { text: pointwiseReply(req, verdict, 'confere'), usage };
    },
  });
}

/**
 * Fake com chamadas SEGURADAS até `release()`: usado para cancelar a run no
 * meio de um bloco / das finais de forma determinística. `hold` recebe o
 * pedido e devolve true para segurá-lo (antes de responder).
 */
export function blockFakeHeld(opts: {
  scenarios?: StageSpec[];
  cost?: number;
  hold: (req: FakeRequest, n: number) => boolean;
}): { fake: FakeOpenRouter; release: () => void } {
  const cenarios = opts.scenarios ?? blockScenarios(5);
  const cost = opts.cost ?? FIXED_COST.cost;
  const segurando: Array<() => void> = [];
  let liberado = false;
  let nChat = 0;
  const fake = fakeOpenRouter({
    catalog: FAKE_MODELS.map((id) => catalogItem(id, 1e-6, 1e-6)),
    chat: async (req: FakeRequest) => {
      const n = nChat++;
      if (!liberado && opts.hold(req, n)) {
        await new Promise<void>((resolve) => segurando.push(resolve));
      }
      const usage = { ...FIXED_COST, cost };
      if (req.model === 'fake/gen') return { text: JSON.stringify({ stages: cenarios }), usage };
      if (req.model === 'fake/ref') return { text: `Gabarito: ${req.user.slice(0, 40)}`, usage };
      if (req.model === 'fake/opt') {
        const tecnica = /tecnica id="([^"]+)"/.exec(req.user)?.[1] ?? 'x';
        return {
          text:
            `Voce e um atendente cordial e preciso (${tecnica}). Responda com base no contexto do produto, ` +
            'cite prazos e regras exatamente como aparecem e recuse o que estiver fora do escopo.',
          usage,
        };
      }
      if (req.stream) return { text: `Resposta de ${req.model}: ${req.user.slice(0, 24)}`, usage };
      if (req.system.includes('DUELO')) return { text: duelReply(req, 'A', 'A melhor'), usage };
      const cand = candidateOf(req) ?? '';
      const verdict = cand.includes('fake/a') ? 'resolve' : cand.includes('fake/b') ? 'parcial' : 'nao';
      return { text: pointwiseReply(req, verdict, 'confere'), usage };
    },
  });
  return {
    fake,
    release: () => {
      liberado = true;
      for (const r of segurando.splice(0)) r();
    },
  };
}

/** `fetch` que rejeita na hora quando o AbortSignal da run é abortado (como o undici/browser). */
export function abortableFetch(fake: FakeOpenRouter): FetchLike {
  return (url, init) => {
    const signal = init?.signal;
    if (!signal) return fake.fetch(url, init);
    return new Promise<Response>((resolve, reject) => {
      const onAbort = (): void => reject(signal.reason ?? new DOMException('The operation was aborted.', 'AbortError'));
      if (signal.aborted) return onAbort();
      signal.addEventListener('abort', onAbort, { once: true });
      fake.fetch(url, init).then(
        (r) => {
          signal.removeEventListener('abort', onAbort);
          resolve(r);
        },
        (e: unknown) => {
          signal.removeEventListener('abort', onAbort);
          reject(e);
        },
      );
    });
  };
}

export const COMPARE_CONFIG = {
  mode: 'compare',
  theme: 'suporte ao cliente',
  stages: 5,
  datagenModelId: 'fake/gen',
  judgeModelIds: ['fake/judge'],
  referenceModelId: 'fake/ref',
  referenceJudging: true,
  competitorModelIds: ['fake/a', 'fake/b'],
  finalists: 2,
  judgeEngine: 'llm',
  timeoutMs: 5_000,
} as const;

export const VARIATION_CONFIG = {
  mode: 'variation',
  theme: 'suporte ao cliente',
  stages: 5,
  datagenModelId: 'fake/gen',
  judgeModelIds: ['fake/judge'],
  referenceModelId: 'fake/ref',
  referenceJudging: true,
  contestantModelId: 'fake/a',
  basePrompt: 'Voce e um atendente de suporte. Responda com base no contexto do produto.',
  techniqueIds: ['persona', 'constraints'],
  promptOptimization: true,
  optimizerModelId: 'fake/opt',
  finalists: 3,
  judgeEngine: 'llm',
  timeoutMs: 5_000,
} as const;

export const TRAINING_CONFIG = {
  mode: 'training',
  theme: 'suporte ao cliente',
  stages: 5,
  datagenModelId: 'fake/gen',
  judgeModelIds: ['fake/judge'],
  referenceModelId: 'fake/ref',
  referenceJudging: true,
  contestantModelId: 'fake/a',
  basePrompt: 'Voce e um atendente de suporte. Responda com base no contexto do produto.',
  techniqueIds: ['persona', 'constraints'],
  promptOptimization: true,
  optimizerModelId: 'fake/opt',
  finalists: 2,
  judgeEngine: 'llm',
  timeoutMs: 5_000,
} as const;

export const TRAINING_CONTESTANTS: Contestant[] = [
  {
    id: 'carry',
    label: 'Campeao',
    modelId: 'fake/a',
    systemPrompt: 'Voce e um atendente de suporte. Responda com base no contexto do produto.',
    isOriginal: true,
  },
  {
    id: 'v1',
    label: 'Variante 1',
    modelId: 'fake/b',
    systemPrompt: 'Voce e um atendente cordial e preciso (persona). Responda com base no contexto do produto.',
  },
];

export const GOLDEN_RUN_IDS = {
  compare: '00000000-0000-4000-8000-0000000f5c01',
  variation: '00000000-0000-4000-8000-0000000f5c02',
  training: '00000000-0000-4000-8000-0000000f5c03',
} as const;

export interface GoldenModeSpec {
  mode: 'compare' | 'variation' | 'training';
  config: RunConfig;
  prepare?: ReturnType<typeof prepareOptsFor>;
  pinnedStages?: StageSpec[];
  contestants?: Contestant[];
}

export function goldenModeSpec(mode: 'compare' | 'variation' | 'training'): GoldenModeSpec {
  const runId = GOLDEN_RUN_IDS[mode];
  if (mode === 'compare') {
    return { mode, config: COMPARE_CONFIG as unknown as RunConfig };
  }
  if (mode === 'variation') {
    const config = VARIATION_CONFIG as unknown as RunConfig;
    return { mode, config, prepare: prepareOptsFor(config, BLOCK_KEY, { runId }) };
  }
  const pinnedStages = blockScenarios(5);
  return {
    mode,
    config: TRAINING_CONFIG as unknown as RunConfig,
    pinnedStages,
    contestants: TRAINING_CONTESTANTS,
  };
}

/** Roda uma execução dourada (Node ou web) e devolve record + eventos normalizados. */
export interface NormalizedGolden {
  record: unknown;
  events: unknown[];
  eventTypes: string[];
}

export function normalizeGolden(record: RunRecord, events: readonly unknown[]): NormalizedGolden {
  const cleanRecord = scrub(record);
  const cleanEvents = scrub(events);
  const eventTypes = (cleanEvents as Array<{ type?: string }>).map((e) => e?.type ?? '?');
  return { record: cleanRecord, events: cleanEvents, eventTypes };
}

/**
 * Ordena CANONICAMENTE os eventos para o dourado: as etapas de um mesmo bloco
 * rodam em paralelo (como em `main`), então a ordem relativa entre eventos de
 * etapas irmãs varia com o agendador. A causalidade é preservada por grupos:
 * abertura (run/variants/generating/datagen/gabarito/generated) → execução por
 * etapa (competidor → judging → judged → spend) → finais → run.finished.
 * Eventos de um mesmo grupo são ordenados por chaves lógicas (stageIndex,
 * contestantId, done); nenhum evento é descartado.
 */
export function canonicalEvents(events: readonly unknown[]): unknown[] {
  const arr = events as Array<Record<string, unknown>>;
  const afterStage = new Map<number, number>();
  let ultimaEtapaJulgada = -1;
  arr.forEach((e, i) => {
    if (e.type === 'stage.judged' && typeof e.stageIndex === 'number') ultimaEtapaJulgada = e.stageIndex;
    if (e.type === 'run.spend') afterStage.set(i, ultimaEtapaJulgada);
  });
  const chave = (e: Record<string, unknown>, i: number): Array<string | number> => {
    const t = String(e.type ?? '');
    const si = typeof e.stageIndex === 'number' ? e.stageIndex : -1;
    switch (t) {
      case 'run.started':
        return [0];
      case 'variants.generating':
        return [1, 0];
      case 'variants.generated':
        return [1, 1];
      case 'stage.generating':
        return [2, si];
      case 'datagen.report':
        return [3];
      case 'stage.gabarito':
        return [4, Number(e.done ?? 0)];
      case 'stage.generated':
        return [5, si];
      case 'competitor.finished': {
        const resp = (e.response ?? {}) as { contestantId?: string };
        return [6, si, '0', String(resp.contestantId ?? '')];
      }
      case 'stage.judging':
        return [6, si, '1'];
      case 'stage.judged':
        return [6, si, '2'];
      case 'run.spend':
        return [6, afterStage.get(i) ?? -1, '3'];
      case 'stage.failed':
      case 'stage.incomplete':
        return [6, si, '2.5', t];
      case 'judge.truncated':
        return [6, si, '2.6', String(e.phase ?? '')];
      case 'finals.started':
        return [7, 0];
      case 'duel.progress':
        return [8, Number(e.done ?? 0)];
      case 'stage.dueled':
        return [9, si];
      case 'judge.contract.changed':
        return [7, 1];
      case 'run.finished':
      case 'run.error':
        return [10];
      default:
        return [9.5, t, si];
    }
  };
  return arr
    .map((e, i) => ({ e, i, k: chave(e, i) }))
    .sort((a, b) => {
      for (let j = 0; j < Math.max(a.k.length, b.k.length); j++) {
        const x = a.k[j];
        const y = b.k[j];
        if (x === y) continue;
        if (x === undefined) return -1;
        if (y === undefined) return 1;
        if (typeof x === 'number' && typeof y === 'number') return x - y;
        return String(x).localeCompare(String(y));
      }
      return a.i - b.i;
    })
    .map((x) => x.e);
}

const VOLATILE_KEYS = new Set([
  'startedAt',
  'finishedAt',
  'resumedAt',
  'capturedAt',
  'latencyMs',
  'latencyTotalMs',
  'generationTimeMs',
  'checkedAt',
  'observedAt',
  'now',
]);

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/;

/** Remove/estabiliza os campos voláteis (datas, latências) para comparação dourada. */
export function scrub<T>(value: T): T {
  if (Array.isArray(value)) return value.map((v) => scrub(v)) as unknown as T;
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (VOLATILE_KEYS.has(k)) continue;
      if (typeof v === 'string' && ISO_DATE_RE.test(v)) {
        out[k] = '<iso>';
        continue;
      }
      out[k] = scrub(v);
    }
    return out as T;
  }
  return value;
}

/** PRNG semeado (mulberry32) para o guardião do juiz — canários/marcadores determinísticos. */
function seededRandom(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Injeta o fake no gateway padrão e a fonte de aleatoriedade semeada dos
 * juízes (canários/marcadores/shuffles) e executa `fn`. Sem isto o dourado
 * varia a cada execução pelos canários sorteados por `judgeRandom()`.
 */
export async function withFakeGateway<T>(
  fetch: FetchLike,
  fn: () => Promise<T>,
  opts: { seed?: number } = {},
): Promise<T> {
  const anterior = setDefaultGateway(createGateway({ fetch, sleep: noSleep }));
  const randomAnterior = setJudgeRandomSource(seededRandom(opts.seed ?? 0x5f5f5f));
  resetJudgeContractMemory();
  try {
    return await fn();
  } finally {
    setJudgeRandomSource(randomAnterior);
    setDefaultGateway(anterior);
  }
}

/** Args de start para cada modo (Node e web usam os mesmos opts). */
export function goldenStartOpts(
  spec: GoldenModeSpec,
  runId: string,
): {
  runId: string;
  prepare?: (ctx?: unknown) => Promise<Contestant[]>;
  pinnedStages?: StageSpec[];
  contestants?: Contestant[];
} {
  const base: {
    runId: string;
    prepare?: (ctx?: unknown) => Promise<Contestant[]>;
    pinnedStages?: StageSpec[];
    contestants?: Contestant[];
  } = { runId };
  if (spec.prepare) base.prepare = spec.prepare.prepare as (ctx?: unknown) => Promise<Contestant[]>;
  if (spec.pinnedStages) base.pinnedStages = spec.pinnedStages;
  if (spec.contestants) base.contestants = spec.contestants;
  return base;
}

// ---------------------------------------------------------------------------
// Cenários de bloco (stop / drop / budget / cancelamento / finais / resume)
// ---------------------------------------------------------------------------

/** Config base de um compare pinado com N cenários (sem datagen/gabarito: zero G1). */
export function blocksConfig(n: number, overrides: Record<string, unknown> = {}): RunConfig {
  return {
    mode: 'compare',
    theme: 'suporte',
    stages: n,
    datagenModelId: 'fake/gen',
    judgeModelIds: ['fake/judge'],
    referenceModelId: 'fake/ref',
    referenceJudging: true,
    competitorModelIds: ['fake/a', 'fake/b'],
    customStages: blockScenarios(n, { reference: true }),
    finalists: 2,
    judgeEngine: 'llm',
    timeoutMs: 5_000,
    ...overrides,
  } as unknown as RunConfig;
}
