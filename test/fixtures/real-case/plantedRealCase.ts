// Modelo FALSO do primeiro caso real (V2 do ROADMAP) — sobre o transporte falso
// de `test/fakeOpenRouter.ts`. NUNCA toca a rede.
//
// A fixture `biblioteca-sintetica.csv` (300 itens, sintéticos) é importada para
// a biblioteca e aprovada como o dono faria. Cada pergunta carrega
// `PLANTADO-C<id>`; o competidor falso lê o id e sabe qual é o rótulo esperado,
// acertando com probabilidade:
//
//     baseAccuracy + efeito(pp) da marca da técnica-alvo presente no prompt
//
// — a mesma regra declarada do banco plantado da V1 (`test/plantedLlm.ts`),
// adaptada a rótulos múltiplos (sim/nao/parcial) e ao caminho real do `train`
// (reescritor + competidor + gabarito). O reescritor devolve o prompt base
// limpo + a marca da técnica pedida + uma tag única `[VAR:tecnica#n]`:
//
//   • a tag única garante que dois contestants nunca tenham system prompt
//     idêntico (o replay casa competidor por `(user, contestant.id)`; prompts
//     iguais entre contestants fariam o replay ambíguo — medido no probe);
//   • a marca da técnica-alvo é o que o `efeito` (em pp) mede: com efeito 0,
//     todas as variantes são nulas; com +30 pp, a variante `cot` vence.
//
// Gabarito: o cenário tem `expected` + `labelSet`, então o veredito é
// determinístico (ground-truth) e nenhum juiz LLM é chamado. O orquestrador
// ainda gera `reference` (falta `reference` no item) — por isso o fake também
// responde ao papel `reference`; qualquer chamada a juiz/datagen LANÇA, para
// um caminho inesperado (júri/duelo) aparecer como defeito do teste.
//
// Medido em 2026-12-14: com `effort: off` nos papéis, a faixa do `--dry-run`
// fica [US$ 1,99; US$ 6,62] e o custo real com respostas curtas cai abaixo do
// piso (o harness registra `abaixo`, não falha); com `expected`+`labelSet` o
// custo real inclui 300 gabaritos, ~2,5 mil competidores e 6 reescritas.

import { createHash } from 'node:crypto';
import { mulberry32 } from '../../../src/stats.js';
import { countTextTokens } from '../../../src/openrouter.js';
import {
  catalogItem,
  fakeOpenRouter,
  type FakeChatReply,
  type FakeOpenRouter,
  type FakeRequest,
} from '../../fakeOpenRouter.js';

/** Rótulos da fixture (ciclo por índice: sim, nao, parcial). */
export const REAL_CASE_LABELS = ['sim', 'nao', 'parcial'] as const;

/** Técnicas do caso real (K = 3, o mesmo K do laboratório F1 / ROADMAP §1). */
export const REAL_CASE_TECHNIQUES = ['persona', 'constraints', 'cot'] as const;
export const REAL_CASE_TARGET_TECHNIQUE = 'cot';

/** Modelos falsos: criadores conhecidos para o snapshot ZDR sintético dos testes. */
export const REAL_CASE_MODELS = {
  contestant: 'mistralai/caso-a',
  optimizer: 'mistralai/caso-opt',
  reference: 'mistralai/caso-ref',
  datagen: 'mistralai/caso-gen',
  judge: 'anthropic/caso-judge',
} as const;

/** Tag de endpoint ZDR esperada por modelo no snapshot sintético (`saude`). */
export const REAL_CASE_ZDR_TAGS: Record<string, string> = {
  [REAL_CASE_MODELS.contestant]: 'mistral/eu',
  [REAL_CASE_MODELS.optimizer]: 'mistral/eu',
  [REAL_CASE_MODELS.reference]: 'mistral/eu',
  [REAL_CASE_MODELS.datagen]: 'mistral/eu',
  [REAL_CASE_MODELS.judge]: 'amazon-bedrock/us',
};

/** Prompt-base do caso real (sem marcas; o reescritor acrescenta a técnica). */
export const REAL_CASE_BASE_PROMPT =
  'Você é um classificador de solicitações de suporte. Leia o caso apresentado e responda somente com um dos rótulos permitidos (sim, nao ou parcial), sem explicação, sem preâmbulo e sem markdown.';

/** Texto literal de cada marca: o reescritor insere; o competidor detecta. */
export const REAL_CASE_MARKERS: Record<string, string> = {
  cot: '[MARCA:cot] Pense passo a passo antes de responder e só então escreva o rótulo final.',
  constraints: '[MARCA:constraints] Respeite estritamente os limites do contexto ao responder.',
  format: '[MARCA:format] Responda em uma única linha, apenas com o rótulo solicitado.',
  persona: '[MARCA:persona] Assuma o papel de um classificador objetivo e experiente.',
};

/** Preço por token do catálogo falso (o mesmo usado pela estimativa). */
export const REAL_CASE_PRICES = { prompt: 1e-6, completion: 2e-6 } as const;

const hashString = (s: string): string => createHash('sha256').update(s).digest('hex');

function scenarioIndexOf(userPrompt: string): number {
  const m = /PLANTADO-C(\d{2,})/.exec(userPrompt);
  if (!m) throw new Error('plantedRealCase: pedido sem o cenário PLANTADO-C… no user');
  return Number(m[1]);
}

function techniqueOfRewrite(userPrompt: string): string {
  const m = /<tecnica id="([^"]+)"/.exec(userPrompt);
  if (!m) throw new Error('plantedRealCase: payload do reescritor sem <tecnica id="…">');
  return m[1];
}

function basePromptOfRewrite(userPrompt: string): string {
  const open = '<prompt_base>\n';
  const close = '\n</prompt_base>';
  const start = userPrompt.indexOf(open);
  const end = userPrompt.lastIndexOf(close);
  if (start < 0 || end < start + open.length) throw new Error('plantedRealCase: payload do reescritor sem <prompt_base>');
  return userPrompt.slice(start + open.length, end);
}

function expectedOfIndex(expectedByIndex: readonly string[], index: number): string {
  const e = expectedByIndex[index];
  if (typeof e !== 'string' || !e.trim()) {
    throw new Error(`plantedRealCase: cenário ${index} sem rótulo esperado na fixture`);
  }
  return e;
}

export interface PlantedRealCaseOptions {
  /** Rótulo esperado por índice de cenário (na ordem da biblioteca). */
  expectedByIndex: readonly string[];
  /** Efeito (pp) da marca da técnica-alvo no acerto do competidor. 0 = H0. */
  effectPp?: number;
  /** Acerto base do competidor (sem marcas). */
  baseAccuracy?: number;
  /** Salt do PRNG (mesma seed ⇒ mesmas respostas). */
  seed?: number | string;
  /** Técnica que recebe o efeito (default `cot`). */
  targetTechnique?: string;
  /** `map` (default) = reescritor com marcas + tag única; `identity` = prompt limpo sem marca. */
  rewriterMode?: 'map' | 'identity';
  /** Tamanho (em tokens) da referência devolvida pelo gabarito falso. */
  referenceTokens?: number;
  /** Rótulos válidos (default REAL_CASE_LABELS). */
  labels?: readonly string[];
}

export interface PlantedRealCaseCounts {
  rewriter: number;
  competitor: number;
  reference: number;
  total: number;
  callsByModel: Record<string, number>;
}

export interface PlantedRealCase {
  fake: FakeOpenRouter;
  models: typeof REAL_CASE_MODELS;
  /** Contadores de chamadas (é o que o teste usa para provar "zero gasto" / papéis). */
  counts(): PlantedRealCaseCounts;
  /** Técnica que o reescritor aplicou (para inspeção). */
  rewrite(basePrompt: string, techniqueId: string): string;
}

/**
 * Cria o gateway falso plantado do caso real. `expectedByIndex` deve vir da
 * MESMA fonte da biblioteca importada (o teste lê o CSV da fixture).
 */
export function createPlantedRealCase(opts: PlantedRealCaseOptions): PlantedRealCase {
  const labels = opts.labels ?? REAL_CASE_LABELS;
  const effectPp = opts.effectPp ?? 0;
  const baseAccuracy = opts.baseAccuracy ?? 0.55;
  const seed = opts.seed ?? 20261214;
  const targetTechnique = opts.targetTechnique ?? REAL_CASE_TARGET_TECHNIQUE;
  const rewriterMode = opts.rewriterMode ?? 'map';
  const referenceTokens = Math.max(0, Math.floor(opts.referenceTokens ?? 24));

  const models = REAL_CASE_MODELS;
  const prices = REAL_CASE_PRICES;
  const repetitions = new Map<string, number>();
  const promptHashes = new Map<string, string>();
  const callsByModel: Record<string, number> = {};
  let rewriter = 0;
  let competitor = 0;
  let reference = 0;

  const promptHash = (s: string): string => {
    const hit = promptHashes.get(s);
    if (hit !== undefined) return hit;
    const h = hashString(s);
    promptHashes.set(s, h);
    return h;
  };

  const usageFor = (req: FakeRequest, text: string) => {
    const prompt_tokens = countTextTokens(`${req.system}\n${req.user}`);
    const completion_tokens = countTextTokens(text);
    return {
      prompt_tokens,
      completion_tokens,
      cost: prompt_tokens * prices.prompt + completion_tokens * prices.completion,
    };
  };

  const fillerTo = (targetTokens: number): string => {
    if (targetTokens <= 0) return '';
    const palavra = 'contexto ';
    let out = '';
    while (countTextTokens(out) < targetTokens) out += palavra;
    return out;
  };

  const rewrite = (basePrompt: string, techniqueId: string): string => {
    const limpo = basePrompt
      .split('\n')
      .filter((line) => !line.startsWith('[MARCA:') && !line.startsWith('[VAR:'))
      .join('\n')
      .trim();
    if (rewriterMode === 'identity') return limpo;
    const marker = REAL_CASE_MARKERS[techniqueId] ?? '';
    // O contador é incrementado ANTES de montar a tag: cada variante é única.
    const n = rewriter;
    return [`${limpo}${marker ? `\n${marker}` : ''}`, `[VAR:${techniqueId}#${n}]`].join('\n');
  };

  const fake = fakeOpenRouter({
    catalog: Object.values(models).map((id) => catalogItem(id, prices.prompt, prices.completion)),
    chat: (req: FakeRequest): FakeChatReply => {
      callsByModel[req.model] = (callsByModel[req.model] ?? 0) + 1;

      if (req.model === models.optimizer) {
        rewriter += 1;
        const tecnica = techniqueOfRewrite(req.user);
        const base = basePromptOfRewrite(req.user);
        const text = rewrite(base, tecnica);
        return { text, usage: usageFor(req, text) };
      }

      if (req.model === models.contestant) {
        competitor += 1;
        const index = scenarioIndexOf(req.user);
        const expected = expectedOfIndex(opts.expectedByIndex, index);
        const markerPresent = Boolean(REAL_CASE_MARKERS[targetTechnique] && req.system.includes(REAL_CASE_MARKERS[targetTechnique]!));
        const p = Math.max(0, Math.min(1, baseAccuracy + (markerPresent ? effectPp / 100 : 0)));
        const key = `${index}|${promptHash(req.system)}`;
        const repetition = repetitions.get(key) ?? 0;
        repetitions.set(key, repetition + 1);
        const digest = createHash('sha256').update(`${String(seed)}|${index}|${promptHash(req.system)}|${repetition}`).digest();
        const u = mulberry32(digest.readUInt32BE(0))();
        const success = u < p;
        const text = success ? expected : (labels.find((l) => l !== expected) ?? 'nao');
        return { text, usage: usageFor(req, text) };
      }

      if (req.model === models.reference) {
        reference += 1;
        const index = scenarioIndexOf(req.user);
        const expected = expectedOfIndex(opts.expectedByIndex, index);
        const head = `Referência sintética do caso ${index}: o rótulo esperado é ${expected}.`;
        const extra = fillerTo(Math.max(0, referenceTokens - countTextTokens(head)));
        const text = `${head}${extra ? ` ${extra.trim()}` : ''}`;
        return { text, usage: usageFor(req, text) };
      }

      throw new Error(
        `plantedRealCase: pedido inesperado ao gateway (model=${req.model || '?'}) — ` +
          'o caso real só espera competidor, reescritor e gabarito (juiz/duelo/decidir não devem ser chamados).',
      );
    },
  });

  return {
    fake,
    models,
    rewrite,
    counts: () => ({
      rewriter,
      competitor,
      reference,
      total: rewriter + competitor + reference,
      callsByModel: { ...callsByModel },
    }),
  };
}
