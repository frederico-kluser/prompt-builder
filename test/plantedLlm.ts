// Modelo FALSO plantado (V1 do ROADMAP — Banco do otimizador com efeito
// plantado). NÃO é arquivo de teste (sem `.test.`): é o helper compartilhado
// pelo `scripts/optimizer-bench.ts` (`npm run optimizer:bench`) e por
// `test/optimizer-bench.test.ts`.
//
// Sobre o transporte falso (`test/fakeOpenRouter.ts`), o competidor e o
// reescritor seguem uma regra CONHECIDA:
//
//   • competidor: responde o rótulo certo com probabilidade
//         base(cenário) + Σ efeito(pp) das marcas presentes no prompt
//     sorteada por PRNG semeado em (seed, cenário, hash do prompt, repetição);
//   • reescritor: devolve o prompt base SEM as marcas conhecidas + a marca da
//     técnica pedida (mapa técnica → marca configurável). No modo `identity`
//     devolve o prompt base verbatim (não há como o banco "descobrir" algo).
//
// Assim dá para medir se o `train` acha um ganho que EXISTE (efeito > 0) e se
// inventa um que NÃO existe (efeito 0). O benchmark NÃO calibra o modelo com
// dados reais: a regra é declarada e o que se testa é o laço do treino.

import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { mulberry32 } from '../src/stats.js';
import { FEWSHOT_MIN_DEMOS, fewShotDemosOf } from '../src/techniques.js';
import type { StageSpec } from '../src/types.js';
import { catalogItem, fakeOpenRouter, type FakeChatReply, type FakeOpenRouter, type FakeRequest } from './fakeOpenRouter.js';

// ---------------------------------------------------------------------------
// Contrato do cenário plantado
// ---------------------------------------------------------------------------

/** Rótulos do cenário: o competidor devolve um deles (exato => resolve/nao). */
export const PLANTED_LABELS = { expected: 'alfa', wrong: 'beta' } as const;

/** Prefixo do id do cenário na pergunta/contexto (o competidor lê daqui). */
export const PLANTED_SCENARIO_PREFIX = 'PLANTADO-C';

/** Prompt base do otimizador — sem marcas, sem placeholders e sem tags. */
export const PLANTED_BASE_PROMPT =
  'Você é um classificador de mensagens de suporte. Leia o caso apresentado e responda somente com um dos rótulos permitidos, sem explicação, sem preâmbulo e sem markdown.';

/** Técnicas avaliadas em TODA iteração (K = 4, o mínimo recomendado pelo laço). */
export const PLANTED_TECHNIQUES = ['cot', 'constraints', 'format', 'persona'] as const;
export type PlantedTechnique = (typeof PLANTED_TECHNIQUES)[number];

/** Técnica que recebe o efeito plantado nas células do banco. */
export const PLANTED_TARGET_TECHNIQUE: PlantedTechnique = 'cot';

/** Texto literal de cada marca: o reescritor insere; o competidor detecta. */
const MARKER_TEXTS: Record<PlantedTechnique, string> = {
  cot: '[MARCA:cot] Pense passo a passo antes de responder e só então escreva o rótulo final.',
  constraints: '[MARCA:constraints] Respeite estritamente os limites do contexto ao responder.',
  format: '[MARCA:format] Responda em uma única linha, apenas com o rótulo solicitado.',
  persona: '[MARCA:persona] Assuma o papel de um classificador objetivo e experiente.',
};

/** Modelos falsos do harness (o papel de cada um é o mesmo do produto). */
export const PLANTED_MODELS = {
  contestant: 'fake/a',
  optimizer: 'fake/opt',
  judge: 'fake/judge',
  reference: 'fake/ref',
  datagen: 'fake/gen',
} as const;

export type PlantedRewriterMode = 'map' | 'identity';

/** Marca de uma técnica: texto literal + efeito em pontos percentuais. */
export interface PlantedMarker {
  text: string;
  effectPp: number;
}

/**
 * P1 — efeito plantado que SÓ aparece com EXEMPLOS: a marca precisa estar
 * dentro do bloco `<exemplos_reais>` (parseado pela MESMA `fewShotDemosOf` da
 * técnica `fewshot`) e o bloco precisa ter ao menos `minDemos` demos. Sem
 * bloco, ou com a marca fora dos exemplos (ex.: no texto do prompt), o efeito
 * é ZERO — é o que separa "exemplos reais" de "instrução decorada".
 */
export interface PlantedDemoEffect {
  mark: string;
  effectPp: number;
  /** Mínimo de demos no bloco para o efeito valer (default FEWSHOT_MIN_DEMOS = 3). */
  minDemos?: number;
}

/** O efeito de exemplos se aplica ao prompt? (bloco parseável + marca numa demo) */
export function demoEffectApplies(prompt: string, effect: PlantedDemoEffect): boolean {
  const demos = fewShotDemosOf(prompt);
  if (demos.length < (effect.minDemos ?? FEWSHOT_MIN_DEMOS)) return false;
  return demos.some((d) => d.question.includes(effect.mark) || d.response.includes(effect.mark));
}

/** Mapa técnica → marca (configurável por célula). */
export type PlantedTechniqueMap = Record<string, PlantedMarker>;

/** Id do cenário `index` (0-based) — é o que aparece na pergunta. */
export function plantedScenarioId(index: number): string {
  return `${PLANTED_SCENARIO_PREFIX}${String(index).padStart(2, '0')}`;
}

/**
 * Mapa padrão do banco: as 4 técnicas com marca própria; só `targetTechnique`
 * recebe `effectPp` (as demais ficam com efeito 0 — são as variantes nulas).
 * `effectPp = 0` devolve o "mapa sem nenhuma técnica útil".
 */
export function plantedTechniqueMap(
  effectPp: number,
  targetTechnique: string = PLANTED_TARGET_TECHNIQUE,
): PlantedTechniqueMap {
  const out: PlantedTechniqueMap = {};
  for (const id of PLANTED_TECHNIQUES) {
    out[id] = { text: MARKER_TEXTS[id], effectPp: id === targetTechnique ? effectPp : 0 };
  }
  return out;
}

/** Marca visível de uma técnica do mapa (undefined se a técnica não tem marca). */
export function plantedMarkerOf(
  techniques: PlantedTechniqueMap,
  techniqueId: string,
): PlantedMarker | undefined {
  return techniques[techniqueId];
}

/** Cenários plantados: `expected` + `labelSet` + `reference` => juiz determinístico. */
export function plantedScenarios(n: number): StageSpec[] {
  return Array.from({ length: n }, (_, i) => {
    const id = plantedScenarioId(i);
    return {
      question:
        `Cenário ${id}: classifique a mensagem do cliente e responda apenas com o rótulo ` +
        `"${PLANTED_LABELS.expected}" ou "${PLANTED_LABELS.wrong}".`,
      productContext: `Caso sintético ${id} — contexto plantado do benchmark do otimizador.`,
      maxTokens: 16,
      reference: PLANTED_LABELS.expected,
      expected: PLANTED_LABELS.expected,
      labelSet: [PLANTED_LABELS.expected, PLANTED_LABELS.wrong],
    };
  });
}

/**
 * Acerto base do cenário (sem marcas): 45%, 50%, 55% ciclando — dificuldade
 * variada e balanceada em torno de 50%, para o efeito plantar não estourar 1.
 */
export function plantedBaseAccuracy(scenarioIndex: number): number {
  return 0.45 + 0.05 * (scenarioIndex % 3);
}

// ---------------------------------------------------------------------------
// Reescritor plantado
// ---------------------------------------------------------------------------

/** Remove do prompt as linhas das marcas conhecidas (o reescritor troca a marca). */
function stripKnownMarkers(prompt: string, techniques: PlantedTechniqueMap): string {
  let out = prompt;
  for (const marker of Object.values(techniques)) {
    if (!marker?.text) continue;
    out = out.split(marker.text).join('');
  }
  return out
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{2,}/g, '\n')
    .trim();
}

/**
 * Reescrita plantada: `mode: 'map'` devolve o prompt base SEM as marcas
 * conhecidas + a marca da técnica pedida (técnica fora do mapa => sem marca);
 * `mode: 'identity'` devolve o prompt base verbatim (reescritor que não mexe).
 */
export function rewritePlantedPrompt(
  basePrompt: string,
  techniqueId: string,
  opts: { mode?: PlantedRewriterMode; techniques: PlantedTechniqueMap },
): string {
  if ((opts.mode ?? 'map') === 'identity') return basePrompt;
  const limpo = stripKnownMarkers(basePrompt, opts.techniques);
  const marcador = opts.techniques[techniqueId];
  if (!marcador?.text) return limpo;
  return limpo ? `${limpo}\n${marcador.text}` : marcador.text;
}

/** Técnica pedida no payload do reescritor (`<tecnica id="…">`). */
function techniqueOfRewriteRequest(userPrompt: string): string {
  const m = /<tecnica id="([^"]+)"/.exec(userPrompt);
  if (!m) throw new Error('plantedLlm: payload do reescritor sem <tecnica id="…">');
  return m[1];
}

/** Prompt base enviado ao reescritor (`<prompt_base>…</prompt_base>`). */
function basePromptOfRewriteRequest(userPrompt: string): string {
  const open = '<prompt_base>\n';
  const close = '\n</prompt_base>';
  const start = userPrompt.indexOf(open);
  const end = userPrompt.lastIndexOf(close);
  if (start < 0 || end < start + open.length) {
    throw new Error('plantedLlm: payload do reescritor sem <prompt_base>');
  }
  return userPrompt.slice(start + open.length, end);
}

// ---------------------------------------------------------------------------
// Competidor plantado
// ---------------------------------------------------------------------------

export interface PlantedCompetitorOptions {
  /** Mapa técnica → marca; o efeito de cada marca presente no prompt soma em pp. */
  techniques: PlantedTechniqueMap;
  /** P1: efeito que só vale quando a marca está no bloco `<exemplos_reais>`. */
  demoEffect?: PlantedDemoEffect;
  /** Acerto base por cenário (0..1). Default: {@link plantedBaseAccuracy}. */
  baseAccuracy?: (scenarioIndex: number, scenarioId: string) => number;
  /** Salt do PRNG (seed do benchmark × célula × sessão). */
  seed?: number | string;
  /** Rótulos devolvidos (default alfa/beta). */
  labels?: { expected: string; wrong: string };
}

export interface PlantedAnswer {
  /** Texto devolvido pelo "modelo" (rótulo certo ou errado). */
  text: string;
  /** Probabilidade de acerto usada no sorteio (base + efeitos das marcas). */
  p: number;
  /** true = sorteou o rótulo certo. */
  success: boolean;
  /** N-ésima avaliação deste par (cenário, prompt) dentro da sessão (0-based). */
  repetition: number;
  /** P1: true = o efeito de exemplos entrou no cálculo de `p` (só quando configurado). */
  demoEffectApplied?: boolean;
}

function hashString(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

/**
 * Sorteio do competidor SEM estado (função pura): o mesmo (seed, cenário,
 * hash do prompt, repetição) dá sempre o mesmo resultado. Usada pelo handler e
 * exportada para os testes diretos da regra.
 */
export function plantedCompetitorDraw(input: {
  scenarioIndex: number;
  scenarioId: string;
  prompt: string;
  repetition: number;
  techniques: PlantedTechniqueMap;
  baseAccuracy?: (scenarioIndex: number, scenarioId: string) => number;
  seed?: number | string;
  labels?: { expected: string; wrong: string };
  promptHash?: string;
}): PlantedAnswer {
  const labels = input.labels ?? PLANTED_LABELS;
  const baseFn = input.baseAccuracy ?? plantedBaseAccuracy;
  const base = baseFn(input.scenarioIndex, input.scenarioId);
  let efeito = 0;
  for (const marker of Object.values(input.techniques)) {
    if (marker?.text && input.prompt.includes(marker.text)) efeito += marker.effectPp;
  }
  let demoEffectApplied: boolean | undefined;
  if (input.demoEffect) {
    demoEffectApplied = demoEffectApplies(input.prompt, input.demoEffect);
    if (demoEffectApplied) efeito += input.demoEffect.effectPp;
  }
  const p = Math.max(0, Math.min(1, base + efeito / 100));
  const promptHash = input.promptHash ?? hashString(input.prompt);
  const seed = createHash('sha256')
    .update(`${String(input.seed ?? 0)}|${input.scenarioId}|${promptHash}|${input.repetition}`)
    .digest();
  const u = mulberry32(seed.readUInt32BE(0))();
  const success = u < p;
  return {
    text: success ? labels.expected : labels.wrong,
    p,
    success,
    repetition: input.repetition,
    ...(demoEffectApplied !== undefined ? { demoEffectApplied } : {}),
  };
}

function scenarioIndexOfCompetitorRequest(userPrompt: string): number {
  const m = /PLANTADO-C(\d{2,})/.exec(userPrompt);
  if (!m) throw new Error('plantedLlm: pedido do competidor sem cenário PLANTADO-C… no user');
  return Number(m[1]);
}

// ---------------------------------------------------------------------------
// Gateway falso plantado
// ---------------------------------------------------------------------------

export interface PlantedLlmOptions extends PlantedCompetitorOptions {
  /** 'map' (default) = reescreve com a marca da técnica; 'identity' = base verbatim. */
  rewriterMode?: PlantedRewriterMode;
}

export interface PlantedLlm {
  fake: FakeOpenRouter;
  /** Modelos falsos usados (para configurar o TrainingConfig). */
  models: typeof PLANTED_MODELS;
  /** Mapa técnica → marca em vigor. */
  techniques: PlantedTechniqueMap;
  /** Reescrita plantada (mesma do handler do gateway). */
  rewrite(basePrompt: string, techniqueId: string): string;
  /** Sorteio do competidor (incrementa a repetição do par cenário × prompt). */
  answer(scenarioIndex: number, prompt: string): PlantedAnswer;
  /** Quantas vezes o par (cenário, prompt) já foi avaliado nesta sessão. */
  repetitionOf(scenarioIndex: number, prompt: string): number;
  rewriterCalls(): number;
  competitorCalls(): number;
  totalCalls(): number;
}

/**
 * Cria um gateway falso plantado: `GET /models` devolve o catálogo mínimo (sem
 * `reasoning`, para `cot`/`fewshot` não serem filtradas), o modelo `optimizer`
 * responde como reescritor e o `contestant` como competidor. Qualquer outro
 * pedido de chat LANÇA — o banco só mede reescritor + competidor; um pedido
 * inesperado (juiz/gabarito/duelo) é defeito de configuração do harness.
 */
export function createPlantedLlm(options: PlantedLlmOptions): PlantedLlm {
  const models = PLANTED_MODELS;
  const techniques = options.techniques;
  const rewriterMode = options.rewriterMode ?? 'map';
  const labels = options.labels ?? PLANTED_LABELS;
  const promptHashCache = new Map<string, string>();
  const repetitions = new Map<string, number>();
  const promptHash = (prompt: string): string => {
    const hit = promptHashCache.get(prompt);
    if (hit !== undefined) return hit;
    const h = hashString(prompt);
    promptHashCache.set(prompt, h);
    return h;
  };
  let rewriterCalls = 0;
  let competitorCalls = 0;

  const pairKey = (scenarioIndex: number, prompt: string): string =>
    `${plantedScenarioId(scenarioIndex)}|${promptHash(prompt)}`;

  const answer = (scenarioIndex: number, prompt: string): PlantedAnswer => {
    const key = pairKey(scenarioIndex, prompt);
    const repetition = repetitions.get(key) ?? 0;
    repetitions.set(key, repetition + 1);
    return plantedCompetitorDraw({
      scenarioIndex,
      scenarioId: plantedScenarioId(scenarioIndex),
      prompt,
      promptHash: promptHash(prompt),
      repetition,
      techniques,
      ...(options.demoEffect ? { demoEffect: options.demoEffect } : {}),
      baseAccuracy: options.baseAccuracy,
      seed: options.seed,
      labels,
    });
  };

  const rewrite = (basePrompt: string, techniqueId: string): string =>
    rewritePlantedPrompt(basePrompt, techniqueId, { mode: rewriterMode, techniques });

  const chat = (req: FakeRequest): FakeChatReply => {
    if (req.model === models.optimizer) {
      rewriterCalls += 1;
      const tecnica = techniqueOfRewriteRequest(req.user);
      const base = basePromptOfRewriteRequest(req.user);
      return { text: rewrite(base, tecnica) };
    }
    if (req.model === models.contestant) {
      competitorCalls += 1;
      const scenarioIndex = scenarioIndexOfCompetitorRequest(req.user);
      const { text } = answer(scenarioIndex, req.system);
      return { text };
    }
    throw new Error(
      `plantedLlm: pedido inesperado ao gateway (model=${req.model || '?'}, path=${req.path}) — ` +
        'o banco plantado só espera competidor e reescritor (juiz/gabarito/duelo devem ser dispensados).',
    );
  };

  const catalog = Object.values(models).map((id) => catalogItem(id, 1e-6, 2e-6));
  const fake = fakeOpenRouter({ catalog, chat });

  return {
    fake,
    models,
    techniques,
    rewrite,
    answer,
    repetitionOf: (scenarioIndex, prompt) => repetitions.get(pairKey(scenarioIndex, prompt)) ?? 0,
    rewriterCalls: () => rewriterCalls,
    competitorCalls: () => competitorCalls,
    totalCalls: () => rewriterCalls + competitorCalls,
  };
}

// ---------------------------------------------------------------------------
// Determinismo byte a byte: UUIDs determinísticos
// ---------------------------------------------------------------------------
// `trainToCompletion`/`runToCompletion` criam `sessionId`/`runId` com
// `randomUUID()`. O `sessionId` NÃO é só um nome: ele semeia o minibatch da
// re-avaliação limpa (`pickReevalMinibatch(seedFromId('reeval:'+sessionId+':'+i))`)
// e a rotação de técnicas (>6). Com UUID aleatório, duas execuções com a mesma
// seed sorteiam minibatches diferentes e o resultado deixa de ser reprodutível.
//
// O harness troca `randomUUID` por um gerador determinístico (derivado do salt
// da sessão) e ressincroniza os exports ESM do builtin (`syncBuiltinESMExports`),
// restaurando no `finally`. Cada sessão ganha ids próprios (sem colisão de
// arquivo no data-dir temporário) e reproduzíveis com a mesma seed.

type CryptoModule = typeof import('node:crypto');
type ModuleBuiltin = typeof import('node:module');

/**
 * Executa `fn` com `crypto.randomUUID` determinístico. Os ids saem no formato
 * `8-4-4-4-16` em hex (só `[0-9a-f-]`, válidos pelo `RECORD_ID_RE` do
 * `pathSafety.ts`, únicos por contador e reproduzíveis pela salt). O contador
 * zera a cada chamada e o salt escolhe a sequência — a mesma seed gera os
 * mesmos ids, byte a byte. A forma não precisa ser RFC-4122: o id só precisa
 * ser único, seguro para nome de arquivo e estável entre execuções.
 */
export async function withDeterministicUuids<T>(salt: string, fn: () => Promise<T>): Promise<T> {
  const require = createRequire(import.meta.url);
  const crypto = require('node:crypto') as CryptoModule;
  const moduleBuiltin = require('node:module') as ModuleBuiltin;
  const original = crypto.randomUUID;
  const base = createHash('sha256').update(`pb-uuid:${salt}`).digest();
  let counter = 0;
  const nextUuid = (): string => {
    counter += 1;
    const a = base.readUInt32BE(0).toString(16).padStart(8, '0');
    const b = base.readUInt16BE(4).toString(16).padStart(4, '0');
    const c = (((base.readUInt16BE(6) & 0x0fff) | 0x4000) >>> 0).toString(16).padStart(4, '0');
    const d = (((counter & 0x3fff) | 0x8000) >>> 0).toString(16).padStart(4, '0');
    const e = `${counter.toString(16).padStart(8, '0')}${base.readUInt32BE(8).toString(16).padStart(4, '0')}`;
    return `${a}-${b}-${c}-${d}-${e}`;
  };
  crypto.randomUUID = nextUuid as CryptoModule['randomUUID'];
  moduleBuiltin.syncBuiltinESMExports();
  try {
    return await fn();
  } finally {
    crypto.randomUUID = original;
    moduleBuiltin.syncBuiltinESMExports();
  }
}
