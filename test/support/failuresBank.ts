// BANCO P2 — EFEITO PLANTADO ESPECÍFICO DE UM GRUPO DE FALHAS (ROADMAP §7 P2).
//
// Extensão ADITIVA do banco da V1 (`test/plantedLlm.ts` + `optimizerBenchHarness.ts`)
// para medir a fonte `failures`: aqui o efeito NÃO está numa técnica — ele está
// num GRUPO DE FALHAS (um par esperado→respondido). O modelo falso segue a regra
// declarada:
//
//   • cenários em dois grupos de confusão:
//       A (alvo, ~2/3): esperado `alfa`, resposta errada `beta` — par `alfa → beta`;
//       B (isca, ~1/3): esperado `gama`, resposta errada `delta` — par `gama → delta`;
//   • competidor: p = base(cenário) + Σ efeito(pp) das MARCAS DE GRUPO presentes
//     no system prompt e que casam com o grupo do cenário; o sorteio `u` é
//     COMPARTILHADO por cenário (seed × id do cenário), então trocar o prompt
//     sem mudar o efeito NÃO muda o veredito — é isso que permite
//     `behaviorDelta` medir mudança de comportamento de verdade (e não ruído de
//     hash). A marca do grupo A tem o efeito plantado; a do grupo B tem o
//     efeito-isca (default 0);
//   • proponente: imagem do nosso proponente de falhas. No modo normal devolve
//     o prompt atual + rótulos válidos + a marca do par do grupo alvo (modo
//     cirúrgico) ou uma reescrita estrutural com as marcas de todos os pares do
//     dossiê (modo amplo). Modos especiais: `sem-formato` (cirúrgico devolve
//     prompt sem o formato exigido — deve ser descartado antes de avaliar) e
//     `contamina` (o amplo copia um caso do dossiê — deve ser retido por
//     `contamination` no gate);
//   • reescritor de técnicas: o rewriter do variator; devolve o prompt base
//     (campeão) + marca da técnica — marcas de técnica têm efeito 0 neste banco,
//     então técnicas sozinhas não acham o efeito de grupo; se o campeão já traz
//     uma marca de grupo, ela é preservada.
//
// Compartilhado por `test/training-failures.test.ts` e pela gravação da seção
// aditiva `falhas` de `test/fixtures/optimizer-bench-baseline.json`. NÃO altera
// os arquivos da V1 (o banco da V1 continua exatamente o mesmo).

import { mulberry32 } from '../../src/stats.js';
import type { OpenRouterGateway } from '../../src/openrouter.js';
import { sessionConfirmationText } from '../../src/engine/sessionDecision.js';
import {
  attachBehaviorDeltas,
  baseContestantIdOf,
  behaviorDeltaByContestant,
  labelMentionedIn,
} from '../../src/engine/training/failureClusters.js';
import type { RunRecord, SessionRecord, StageSpec, TrainingConfig } from '../../src/types.js';
import { catalogItem, fakeOpenRouter, noSleep, type FakeChatReply, type FakeRequest } from '../fakeOpenRouter.js';
import type { PlantedLlm } from '../plantedLlm.js';
import { runGoldenRaw } from './trainerGolden.js';

// ---------------------------------------------------------------------------
// Contrato do cenário plantado P2
// ---------------------------------------------------------------------------

export const FAILURES_BANK_PREFIX = 'P2FALHA-C';
export const FAILURES_BANK_LABELS = ['alfa', 'beta', 'gama', 'delta'] as const;
export const FAILURES_BANK_PAIR_A = { expected: 'alfa', answered: 'beta' } as const;
export const FAILURES_BANK_PAIR_B = { expected: 'gama', answered: 'delta' } as const;
export const FAILURES_BANK_TARGET_MARKER = '[MARCA:falha:alfa→beta]';
export const FAILURES_BANK_DECOY_MARKER = '[MARCA:falha:gama→delta]';
export const FAILURES_BANK_BASE_PROMPT =
  'Você é um classificador de mensagens de suporte. Leia o caso apresentado e responda somente com um dos rótulos permitidos, sem explicação, sem preâmbulo e sem markdown.';
export const FAILURES_BANK_MODELS = {
  contestant: 'fake/a',
  optimizer: 'fake/opt',
  judge: 'fake/judge',
  reference: 'fake/ref',
  datagen: 'fake/gen',
} as const;

/** Marcas das técnicas (efeito 0 neste banco; o rewriter de técnicas as usa). */
const TECHNIQUE_MARKERS: Record<string, string> = {
  cot: '[MARCA:cot] Pense passo a passo antes de responder e só então escreva o rótulo final.',
  constraints: '[MARCA:constraints] Respeite estritamente os limites do contexto ao responder.',
  format: '[MARCA:format] Responda em uma única linha, apenas com o rótulo solicitado.',
  persona: '[MARCA:persona] Assuma o papel de um classificador objetivo e experiente.',
};
export const FAILURES_BANK_TECHNIQUES = ['cot', 'constraints', 'format', 'persona'] as const;

/** Id do cenário `index` (0-based) — aparece na pergunta e no contexto. */
export function failuresBankScenarioId(index: number): string {
  return `${FAILURES_BANK_PREFIX}${String(index).padStart(2, '0')}`;
}

/** Grupo de confusão do cenário: A (alvo) em ~2/3 dos índices; B (isca) no resto. */
export function failuresBankGroupOf(index: number): 'A' | 'B' {
  return index % 3 === 0 ? 'B' : 'A';
}

/** Rótulo esperado e resposta errada do cenário. */
export function failuresBankPairOf(index: number): { expected: string; wrong: string; group: 'A' | 'B' } {
  const group = failuresBankGroupOf(index);
  return group === 'A'
    ? { expected: FAILURES_BANK_PAIR_A.expected, wrong: FAILURES_BANK_PAIR_A.answered, group }
    : { expected: FAILURES_BANK_PAIR_B.expected, wrong: FAILURES_BANK_PAIR_B.answered, group };
}

/** Cenários do banco P2: rótulo fechado (`expected` + `labelSet`), idioma pt-BR. */
export function failuresBankScenarios(n: number): StageSpec[] {
  return Array.from({ length: n }, (_, i) => {
    const id = failuresBankScenarioId(i);
    const { expected, wrong, group } = failuresBankPairOf(i);
    return {
      question:
        `Cenário ${id}: classifique a mensagem do cliente e responda apenas com o rótulo ` +
        `"${expected}" ou "${wrong}".`,
      productContext: `Caso sintético ${id} — contexto plantado do grupo ${group} para o banco P2.`,
      maxTokens: 16,
      // O gabarito textual (= rótulo esperado) evita a fase 1.5 de gabarito
      // gerado por IA — o veredito continua saindo do ground-truth (`expected`).
      reference: expected,
      expected,
      labelSet: [...FAILURES_BANK_LABELS],
      language: 'pt-BR',
    };
  });
}

/** Acerto base do cenário (sem marcas): 45%, 50%, 55% ciclando. */
export function failuresBankBaseAccuracy(index: number): number {
  return 0.45 + 0.05 * (index % 3);
}

/** Hash FNV-1a de 32 bits (determinístico, sem Node). */
function hash32(text: string): number {
  let h = 2166136261;
  for (let i = 0; i < text.length; i += 1) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

/** Sorteio `u` COMPARTILHADO do cenário: depende só de (seed, id do cenário). */
export function failuresBankDraw(seed: string | number, scenarioIndex: number): number {
  return mulberry32(hash32(`${String(seed)}|${failuresBankScenarioId(scenarioIndex)}`))();
}

/** Marca de grupo do par esperado→respondido (o que o proponente insere no prompt). */
export function failuresBankMarkerFor(expected: string, answered: string): string {
  return (
    `[MARCA:falha:${expected}→${answered}] Quando o rótulo esperado for "${expected}", ` +
    `responda apenas com "${expected}"; nunca responda "${answered}".`
  );
}

/** Marcador de um par no prompt (a busca do competidor usa o texto literal). */
export function failuresBankPairMarker(pair: { expected: string; answered: string }): string {
  return failuresBankMarkerFor(pair.expected, pair.answered);
}

// ---------------------------------------------------------------------------
// Regra do competidor (pura; exportada para teste direto)
// ---------------------------------------------------------------------------

export interface FailuresBankCompetitorInput {
  scenarioIndex: number;
  prompt: string;
  seed?: string | number;
  /** Efeito (p.p.) da marca do grupo A (`alfa → beta`). */
  effectPp?: number;
  /** Efeito (p.p.) da marca do grupo B (`gama → delta`). Default 0. */
  decoyEffectPp?: number;
}

/** Resposta e probabilidade do competidor plantado P2 para um cenário. */
export function failuresBankCompetitor(input: FailuresBankCompetitorInput): {
  text: string;
  p: number;
  expected: string;
  wrong: string;
  group: 'A' | 'B';
  base: number;
} {
  const idx = input.scenarioIndex;
  const { expected, wrong, group } = failuresBankPairOf(idx);
  const base = failuresBankBaseAccuracy(idx);
  let effect = 0;
  if (group === 'A' && input.prompt.includes(FAILURES_BANK_TARGET_MARKER)) effect += input.effectPp ?? 0;
  if (group === 'B' && input.prompt.includes(FAILURES_BANK_DECOY_MARKER)) effect += input.decoyEffectPp ?? 0;
  const p = Math.max(0, Math.min(1, base + effect / 100));
  const u = failuresBankDraw(input.seed ?? 'p2', idx);
  return { text: u < p ? expected : wrong, p, expected, wrong, group, base };
}

// ---------------------------------------------------------------------------
// Gateway falso P2 (proponente de falhas + reescritor de técnicas + competidor)
// ---------------------------------------------------------------------------

export type FailuresBankMode = 'normal' | 'sem-formato' | 'contamina';

export interface FailuresBankLlmOptions {
  /** Efeito (p.p.) da marca do grupo A no competidor. */
  effectPp?: number;
  /** Efeito (p.p.) do grupo B (default 0). */
  decoyEffectPp?: number;
  /** Salt determinístico do competidor (por sessão). */
  seed?: string | number;
  /** Modo do proponente (normal | sem-formato | contamina). */
  mode?: FailuresBankMode;
}

export interface FailuresBankLlm extends PlantedLlm {
  /** Prompts de usuário enviados ao proponente de falhas (auditoria de vazamento). */
  proponentUsers(): string[];
  proponentCalls(): number;
  rewriterCalls(): number;
  competitorCalls(): number;
  requests(): FakeRequest[];
  options: Required<Pick<FailuresBankLlmOptions, 'effectPp' | 'decoyEffectPp' | 'mode'>> & { seed: string | number };
}

function techniqueOfRewriteRequest(user: string): string {
  const m = /<tecnica id="([^"]+)"/.exec(user);
  if (!m) throw new Error('failuresBank: payload do reescritor sem <tecnica id="…">');
  return m[1];
}

function basePromptOfRewriteRequest(user: string): string {
  const open = '<prompt_base>\n';
  const close = '\n</prompt_base>';
  const start = user.indexOf(open);
  const end = user.lastIndexOf(close);
  if (start < 0 || end < start + open.length) throw new Error('failuresBank: payload do reescritor sem <prompt_base>');
  return user.slice(start + open.length, end);
}

function scenarioIndexOfCompetitorRequest(user: string): number {
  const m = /P2FALHA-C(\d{2,})/.exec(user);
  if (!m) throw new Error('failuresBank: pedido do competidor sem cenário P2FALHA-C… no user');
  return Number(m[1]);
}

/** Prompt atual dentro do payload do proponente (`<prompt_atual>…</prompt_atual>`). */
function promptAtualOf(user: string): string {
  const open = '<prompt_atual>\n';
  const close = '\n</prompt_atual>';
  const start = user.lastIndexOf(open);
  const end = user.indexOf(close, start + open.length);
  if (start < 0 || end < 0) return '';
  return user.slice(start + open.length, end);
}

/** Rótulos válidos declarados no payload do proponente. */
function labelsOfProponentPrompt(user: string): string[] {
  const m = /- rotulos validos:\s*([^\n(]+)/.exec(user);
  if (!m) return [];
  const raw = m[1].trim();
  if (!raw || raw.startsWith('(')) return [];
  return raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

function fold(text: string): string {
  return text
    .toLowerCase()
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .replace(/\s+/g, ' ');
}

function unescapeXml(text: string): string {
  return text.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
}

function pairsInDossier(user: string): Array<{ expected: string; answered: string }> {
  const out: Array<{ expected: string; answered: string }> = [];
  const re = /<(?:par_confundido|grupo_alvo)[^>]*\besperado="([^"]*)"[^>]*\brespondido="([^"]*)"/g;
  for (const m of user.matchAll(re)) {
    if (m[1] && m[2] && !out.some((p) => p.expected === m[1] && p.answered === m[2])) {
      out.push({ expected: m[1], answered: m[2] });
    }
  }
  return out;
}

function firstEntradaOf(user: string): string {
  const m = /<entrada>([\s\S]*?)<\/entrada>/.exec(user);
  return m ? unescapeXml(m[1]).trim() : '';
}

function labelsLineFor(base: string, labels: readonly string[]): string {
  if (labels.length === 0) return '';
  // Token a token (não substring): o rótulo "A" não pode "existir" dentro de
  // "classificador". Sem a linha, os rótulos válidos não estariam no prompt.
  const faltando = labels.filter((l) => !labelMentionedIn(base, l));
  if (faltando.length === 0) return '';
  return `Rótulos válidos: ${labels.join(', ')}.`;
}

/**
 * Resposta do proponente falso (exportada para teste direto). Cada modo:
 *   • normal: prompt atual + rótulos + marca(s) do(s) par(es) do dossiê;
 *     no amplo, uma reescrita estrutural (cabeçalho de diretrizes) com todas as
 *     marcas dos pares listados;
 *   • sem-formato: no cirúrgico, devolve um prompt SEM as cláusulas de formato
 *     exigido (mas com os rótulos) — a fonte deve descartá-lo antes de avaliar;
 *   • contamina: no cirúrgico, devolve o prompt sem marca (não é o melhor); no
 *     amplo, copia o texto de um caso de treino para dentro do prompt junto com
 *     as marcas — o gate deve reter por contaminação.
 */
export function failuresBankProponentReply(user: string, mode: FailuresBankMode = 'normal'): string {
  const modo = /modo="(cirurgico|amplo)"/.exec(user)?.[1] === 'amplo' ? 'amplo' : 'cirurgico';
  const base = promptAtualOf(user);
  const labels = labelsOfProponentPrompt(user);
  const labelsLine = labelsLineFor(base, labels);
  const pairs = pairsInDossier(user);
  const markers = pairs.map((p) => failuresBankMarkerFor(p.expected, p.answered)).join('\n');

  if (mode === 'sem-formato' && modo === 'cirurgico') {
    return `Você é um classificador de mensagens de suporte. Classifique a mensagem do cliente.\n${labelsLine}`.trim();
  }
  if (mode === 'contamina') {
    if (modo === 'cirurgico') {
      return [base, labelsLine].filter(Boolean).join('\n');
    }
    const entrada = firstEntradaOf(user);
    // Reescrita estrutural (muda o prompt mesmo sem pares/casos) + o caso copiado.
    return [
      'DIRETRIZES REESTRUTURADAS — siga as regras abaixo na ordem.',
      base,
      labelsLine,
      markers,
      entrada ? `Exemplo de caso de treino: ${entrada}` : '',
      'Mantenha exatamente o formato de saída exigido e responda apenas com um rótulo válido.',
    ]
      .filter(Boolean)
      .join('\n');
  }
  if (modo === 'cirurgico') {
    return [base, labelsLine, markers].filter(Boolean).join('\n');
  }
  // Amplo: reescreve a ESTRUTURA (cabeçalho + diretrizes) mantendo as restrições.
  return [
    'DIRETRIZES REESTRUTURADAS — siga as regras abaixo na ordem.',
    base,
    labelsLine,
    markers,
    'Mantenha exatamente o formato de saída exigido e responda apenas com um rótulo válido.',
  ]
    .filter(Boolean)
    .join('\n');
}

/** Reescreve um prompt de técnica como o rewriter do V1 (marca da técnica, efeito 0). */
export function failuresBankRewriteTechnique(basePrompt: string, techniqueId: string): string {
  const marker = TECHNIQUE_MARKERS[techniqueId];
  if (!marker) return basePrompt;
  return basePrompt ? `${basePrompt}\n${marker}` : marker;
}

/** Cria o gateway falso P2 (mesmo contrato do `createPlantedLlm`, mais auditoria). */
export function createFailuresBankLlm(options: FailuresBankLlmOptions = {}): FailuresBankLlm {
  const effectPp = options.effectPp ?? 30;
  const decoyEffectPp = options.decoyEffectPp ?? 0;
  const mode = options.mode ?? 'normal';
  const seed = options.seed ?? 'p2';
  const models = FAILURES_BANK_MODELS;
  const proponentUsers: string[] = [];
  let rewriterCalls = 0;
  let proponentCalls = 0;
  let competitorCalls = 0;

  const chat = (req: FakeRequest): FakeChatReply => {
    if (req.model === models.optimizer) {
      if (req.user.includes('<payload_proponente_falhas')) {
        proponentCalls += 1;
        proponentUsers.push(req.user);
        return { text: failuresBankProponentReply(req.user, mode) };
      }
      rewriterCalls += 1;
      const tecnica = techniqueOfRewriteRequest(req.user);
      const base = basePromptOfRewriteRequest(req.user);
      return { text: failuresBankRewriteTechnique(base, tecnica) };
    }
    if (req.model === models.contestant) {
      competitorCalls += 1;
      const scenarioIndex = scenarioIndexOfCompetitorRequest(req.user);
      const { text } = failuresBankCompetitor({
        scenarioIndex,
        prompt: req.system,
        seed,
        effectPp,
        decoyEffectPp,
      });
      return { text };
    }
    throw new Error(
      `failuresBank: pedido inesperado ao gateway (model=${req.model || '?'}, path=${req.path}) — ` +
        'o banco P2 só espera competidor, proponente de falhas e reescritor de técnicas.',
    );
  };

  const catalog = Object.values(models).map((id) => catalogItem(id, 1e-6, 2e-6));
  const fake = fakeOpenRouter({ catalog, chat });

  const llm: FailuresBankLlm = {
    fake,
    models,
    techniques: {},
    rewrite: (base, techniqueId) => failuresBankRewriteTechnique(base, techniqueId),
    answer: (scenarioIndex, prompt) => {
      const r = failuresBankCompetitor({ scenarioIndex, prompt, seed, effectPp, decoyEffectPp });
      return { text: r.text, p: r.p, success: r.text === r.expected, repetition: 0 };
    },
    repetitionOf: () => 0,
    rewriterCalls: () => rewriterCalls,
    proponentCalls: () => proponentCalls,
    competitorCalls: () => competitorCalls,
    totalCalls: () => rewriterCalls + proponentCalls + competitorCalls,
    proponentUsers: () => [...proponentUsers],
    requests: () => fake.requests,
    options: { effectPp, decoyEffectPp, mode, seed },
  };
  return llm;
}

// ---------------------------------------------------------------------------
// Config e sessão
// ---------------------------------------------------------------------------

export const FAILURES_BANK_DEFAULT = {
  seed: 20261214,
  n: 50,
  effectPp: 30,
  h0EffectPp: 0,
  sessions: 20,
  h0Sessions: 20,
  iterations: 2,
  holdoutRatio: 0.3,
} as const;

export type FailuresBankSourceKind = 'failures' | 'techniques';

export interface FailuresBankConfigOptions {
  n?: number;
  source: FailuresBankSourceKind;
  iterations?: number;
}

/** Config de treino do banco P2 (mesma forma da V1, com `candidates.sources`). */
export function failuresBankConfig(opts: FailuresBankConfigOptions): TrainingConfig {
  const n = opts.n ?? FAILURES_BANK_DEFAULT.n;
  return {
    mode: 'training',
    theme: 'classificacao P2 — efeito plantado de grupo de falhas',
    stages: n,
    customStages: failuresBankScenarios(n),
    datagenModelId: FAILURES_BANK_MODELS.datagen,
    judgeModelIds: [FAILURES_BANK_MODELS.judge],
    referenceModelId: FAILURES_BANK_MODELS.reference,
    referenceJudging: true,
    contestantModelId: FAILURES_BANK_MODELS.contestant,
    optimizerModelId: FAILURES_BANK_MODELS.optimizer,
    basePrompt: FAILURES_BANK_BASE_PROMPT,
    promptOptimization: true,
    techniqueIds: [...FAILURES_BANK_TECHNIQUES],
    iterations: opts.iterations ?? FAILURES_BANK_DEFAULT.iterations,
    patience: 2,
    holdoutRatio: FAILURES_BANK_DEFAULT.holdoutRatio,
    duels: false,
    judgeEngine: 'llm',
    timeoutMs: 5_000,
    candidates: { sources: [opts.source] },
  } as unknown as TrainingConfig;
}

/** Id de sessão determinístico (uuid hex válido) por braço × índice. */
export function failuresBankSessionId(arm: 'falhas' | 'tecnicas' | 'h0', sessionIndex: number): string {
  const armCode = arm === 'falhas' ? 1 : arm === 'tecnicas' ? 2 : 3;
  const tail = String(armCode * 10_000 + sessionIndex).padStart(12, '0');
  return `00000000-0000-4000-8000-${tail}`;
}

export interface FailuresBankRunOptions {
  arm: 'falhas' | 'tecnicas' | 'h0';
  sessionIndex: number;
  n?: number;
  effectPp?: number;
  iterations?: number;
  mode?: FailuresBankMode;
  seed?: number;
  /** Gateway alternativo para a fonte (ex.: timeout curto em `rewriters`). */
  gateway?: OpenRouterGateway;
  /** LLM falso pronto (para testes que precisam montar um gateway em cima dele). */
  llm?: FailuresBankLlm;
}

export interface FailuresBankSession {
  arm: 'falhas' | 'tecnicas' | 'h0';
  sessionIndex: number;
  record: SessionRecord;
  /** Runs de SELEÇÃO (na ordem das iterações; sem reavaliação). */
  runs: RunRecord[];
  /** Runs com `candidateMeta.behaviorDelta` anexado (costura pronta p/ record). */
  runsWithDelta: RunRecord[];
  llm: FailuresBankLlm;
  usefulMark?: string;
}

/** Roda UMA sessão do banco P2 (gateway falso, sem rede). */
export async function runFailuresBankSession(opts: FailuresBankRunOptions): Promise<FailuresBankSession> {
  const n = opts.n ?? FAILURES_BANK_DEFAULT.n;
  const source: FailuresBankSourceKind = opts.arm === 'tecnicas' ? 'techniques' : 'failures';
  const effectPp = opts.effectPp ?? (opts.arm === 'h0' ? FAILURES_BANK_DEFAULT.h0EffectPp : FAILURES_BANK_DEFAULT.effectPp);
  const cfg = failuresBankConfig({ n, source, ...(opts.iterations !== undefined ? { iterations: opts.iterations } : {}) });
  const llm =
    opts.llm ??
    createFailuresBankLlm({
      effectPp,
      decoyEffectPp: 0,
      seed: `${opsSeed(opts.seed)}|${opts.arm}|${String(opts.sessionIndex).padStart(4, '0')}`,
      mode: opts.mode ?? 'normal',
    });
  const usefulMark = opts.llm
    ? opts.llm.options.effectPp > 0
      ? usefulMarkFor(opts.llm)
      : undefined
    : effectPp > 0
      ? FAILURES_BANK_TARGET_MARKER
      : undefined;
  const raw = await runGoldenRaw('node', {
    config: cfg,
    llm,
    fixedSessionId: failuresBankSessionId(opts.arm, opts.sessionIndex),
    ...(opts.gateway ? { gateway: opts.gateway } : {}),
  });
  const runIds = new Set(raw.record.runIds ?? []);
  // `record.runIds` inclui a run de HOLDOUT (controle×campeão) no fim; as runs
  // de SELEÇÃO são as que não têm os ids reservados do holdout. A reavaliação
  // limpa fica em `reevalRunIds` (fora de `runIds`), então não entra aqui.
  const isHoldoutRun = (r: RunRecord): boolean =>
    r.contestants.some((c) => c.id === 'holdout-control' || c.id === 'holdout-champion');
  const runs = raw.runs.filter((r) => runIds.has(r.id) && !isHoldoutRun(r));
  const runsWithDelta = runs.map((r) => attachBehaviorDeltas(r));
  return {
    arm: opts.arm,
    sessionIndex: opts.sessionIndex,
    record: raw.record,
    runs,
    runsWithDelta,
    llm,
    ...(usefulMark ? { usefulMark } : {}),
  };
}

/** A marca útil do banco é sempre a do grupo A (`alfa → beta`, efeito plantado). */
function usefulMarkFor(_llm: FailuresBankLlm): string {
  return FAILURES_BANK_TARGET_MARKER;
}

function opsSeed(seed: number | undefined): number {
  return seed ?? FAILURES_BANK_DEFAULT.seed;
}

// ---------------------------------------------------------------------------
// Métricas (por sessão e agregadas)
// ---------------------------------------------------------------------------

export interface FailuresBankDeltas {
  /** behaviorDelta dos candidatos amplos (fonte failures, strategy 'amplo'). */
  amplo: number[];
  /** behaviorDelta dos candidatos cirúrgicos (fonte failures, strategy 'cirurgico'). */
  cirurgico: number[];
  /** behaviorDelta dos candidatos de técnica (fonte techniques / rewriter). */
  tecnicas: number[];
}

export interface FailuresBankSessionSample {
  record: SessionRecord;
  runs: RunRecord[];
  chamadas: number;
  chamadasProponente: number;
  chamadasReescritor: number;
  chamadasCompetidor: number;
  promocaoCerta: boolean;
  promocaoFalsa: boolean;
  campeaoFinalCerto: boolean;
  validadoHoldout: boolean;
  iteracoesExecutadas: number;
  deltas: FailuresBankDeltas;
}

/**
 * Extrai as métricas de UMA sessão do banco P2.
 *   • `promocaoCerta`: alguma promoção cujo prompt final carrega a marca útil;
 *   • `promocaoFalsa`: alguma promoção SEM a marca útil (sob H0, toda promoção);
 *   • `campeaoFinalCerto`: o campeão final carrega a marca útil;
 *   • `behaviorDelta` por classe de candidato, contra a BASE da iteração
 *     (`original` na 0; `carry` nas demais) — a régua do gate.
 */
export function sampleFromFailuresSession(session: FailuresBankSession): FailuresBankSessionSample {
  const { record, runs, llm, usefulMark } = session;
  const summaries = record.bestPromptByIteration ?? [];
  let promocaoCerta = false;
  let promocaoFalsa = false;
  for (const s of summaries) {
    if (s.gate?.decision !== 'promoted') continue;
    const temMarca = Boolean(usefulMark && s.systemPrompt.includes(usefulMark));
    if (temMarca) promocaoCerta = true;
    else promocaoFalsa = true;
  }
  const campeao = summaries.length ? summaries[summaries.length - 1].systemPrompt : '';
  const campeaoFinalCerto = Boolean(usefulMark && campeao.includes(usefulMark));
  const deltas: FailuresBankDeltas = { amplo: [], cirurgico: [], tecnicas: [] };
  for (const run of runs) {
    const baseId = baseContestantIdOf(run);
    if (!baseId) continue;
    const byId = behaviorDeltaByContestant(run, baseId);
    for (const c of run.contestants) {
      if (c.id === baseId || c.isOriginal) continue;
      const d = byId[c.id];
      if (typeof d !== 'number') continue;
      const strategy = c.candidateMeta?.strategy;
      if (c.candidateSource === 'failures' && strategy === 'amplo') deltas.amplo.push(d);
      else if (c.candidateSource === 'failures' && strategy === 'cirurgico') deltas.cirurgico.push(d);
      else if (c.techniqueId) deltas.tecnicas.push(d);
    }
  }
  return {
    record,
    runs,
    chamadas: llm.totalCalls(),
    chamadasProponente: llm.proponentCalls(),
    chamadasReescritor: llm.rewriterCalls(),
    chamadasCompetidor: llm.competitorCalls(),
    promocaoCerta,
    promocaoFalsa,
    campeaoFinalCerto,
    validadoHoldout: sessionConfirmationText(record).includes('validado em holdout'),
    iteracoesExecutadas: summaries.length,
    deltas,
  };
}

export interface FailuresBankDeltaStats {
  n: number;
  mediana: number | null;
  media: number | null;
}

export interface FailuresBankArmMetrics {
  arm: 'falhas' | 'tecnicas' | 'h0';
  sessoes: number;
  descoberta: number;
  promocaoCerta: number;
  promocaoFalsa: number;
  campeaoFinalCerto: number;
  validadoHoldout: number;
  iteracoesExecutadas: number;
  chamadas: number;
  chamadasProponente: number;
  chamadasReescritor: number;
  chamadasCompetidor: number;
  behaviorDelta: {
    amplo: FailuresBankDeltaStats;
    cirurgico: FailuresBankDeltaStats;
    tecnicas: FailuresBankDeltaStats;
  };
  leitura: string;
}

function round4(x: number): number {
  return Math.round((x + Number.EPSILON) * 10_000) / 10_000;
}

function medianOf(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const s = [...values].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 === 1 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

function deltaStats(values: readonly number[]): FailuresBankDeltaStats {
  if (values.length === 0) return { n: 0, mediana: null, media: null };
  const media = values.reduce((a, b) => a + b, 0) / values.length;
  return { n: values.length, mediana: medianOf(values), media: round4(media) };
}

/** Agrega as métricas de um braço do banco P2. */
export function aggregateFailuresArm(
  arm: 'falhas' | 'tecnicas' | 'h0',
  samples: readonly FailuresBankSessionSample[],
): FailuresBankArmMetrics {
  const total = samples.length;
  const rate = (pred: (s: FailuresBankSessionSample) => boolean): number => (total === 0 ? 0 : samples.filter(pred).length / total);
  const mean = (pick: (s: FailuresBankSessionSample) => number): number =>
    total === 0 ? 0 : samples.reduce((acc, s) => acc + pick(s), 0) / total;
  const descoberta = rate((s) => s.promocaoCerta);
  const falsePromotion = rate((s) => s.promocaoFalsa);
  const amplo = deltaStats(samples.flatMap((s) => s.deltas.amplo));
  const cirurgico = deltaStats(samples.flatMap((s) => s.deltas.cirurgico));
  const tecnicas = deltaStats(samples.flatMap((s) => s.deltas.tecnicas));
  const leitura = (() => {
    if (arm === 'h0') {
      return falsePromotion <= 0.05
        ? `H0: promoção falsa ${(falsePromotion * 100).toFixed(1)}% dentro de 5%`
        : `H0: promoção falsa ${(falsePromotion * 100).toFixed(1)}% ACIMA de 5%`;
    }
    const med = (x: FailuresBankDeltaStats): string => (x.mediana === null ? '—' : String(x.mediana));
    return (
      `descoberta ${(descoberta * 100).toFixed(1)}%; behaviorDelta mediano: amplo ${med(amplo)}, ` +
      `cirúrgico ${med(cirurgico)}, técnicas ${med(tecnicas)}`
    );
  })();
  return {
    arm,
    sessoes: total,
    descoberta: round4(descoberta),
    promocaoCerta: round4(descoberta),
    promocaoFalsa: round4(falsePromotion),
    campeaoFinalCerto: round4(rate((s) => s.campeaoFinalCerto)),
    validadoHoldout: round4(rate((s) => s.validadoHoldout)),
    iteracoesExecutadas: round4(mean((s) => s.iteracoesExecutadas)),
    chamadas: round4(mean((s) => s.chamadas)),
    chamadasProponente: round4(mean((s) => s.chamadasProponente)),
    chamadasReescritor: round4(mean((s) => s.chamadasReescritor)),
    chamadasCompetidor: round4(mean((s) => s.chamadasCompetidor)),
    behaviorDelta: { amplo, cirurgico, tecnicas },
    leitura,
  };
}

// ---------------------------------------------------------------------------
// Grade do banco P2 (3 braços) + linha de base aditiva
// ---------------------------------------------------------------------------

export interface FailuresBenchOptions {
  sessions?: number;
  h0Sessions?: number;
  n?: number;
  effectPp?: number;
  iterations?: number;
  seed?: number;
}

export interface FailuresBenchResult {
  versao: number;
  seed: number;
  n: number;
  effectPp: number;
  iterations: number;
  sessoesPorBraco: number;
  sessoesH0: number;
  bracos: {
    falhas: FailuresBankArmMetrics;
    tecnicas: FailuresBankArmMetrics;
    h0: FailuresBankArmMetrics;
  };
  leitura: string;
}

async function runArm(
  arm: 'falhas' | 'tecnicas' | 'h0',
  sessions: number,
  opts: FailuresBenchOptions,
): Promise<FailuresBankArmMetrics> {
  const samples: FailuresBankSessionSample[] = [];
  for (let i = 0; i < sessions; i += 1) {
    const session = await runFailuresBankSession({
      arm,
      sessionIndex: i,
      ...(opts.n !== undefined ? { n: opts.n } : {}),
      ...(opts.effectPp !== undefined ? { effectPp: arm === 'h0' ? 0 : opts.effectPp } : {}),
      ...(opts.iterations !== undefined ? { iterations: opts.iterations } : {}),
      ...(opts.seed !== undefined ? { seed: opts.seed } : {}),
    });
    samples.push(sampleFromFailuresSession(session));
  }
  return aggregateFailuresArm(arm, samples);
}

/**
 * Roda os três braços do banco P2: `falhas` (fonte failures com efeito de grupo),
 * `tecnicas` (técnicas sozinhas, mesmo efeito plantado) e `h0` (fonte failures
 * com efeito 0). Determinístico pela seed; sem rede.
 */
export async function runFailuresBench(opts: FailuresBenchOptions = {}): Promise<FailuresBenchResult> {
  const sessions = Math.max(1, Math.floor(opts.sessions ?? FAILURES_BANK_DEFAULT.sessions));
  const h0Sessions = Math.max(1, Math.floor(opts.h0Sessions ?? FAILURES_BANK_DEFAULT.h0Sessions));
  const seed = opts.seed ?? FAILURES_BANK_DEFAULT.seed;
  const n = opts.n ?? FAILURES_BANK_DEFAULT.n;
  const effectPp = opts.effectPp ?? FAILURES_BANK_DEFAULT.effectPp;
  const iterations = opts.iterations ?? FAILURES_BANK_DEFAULT.iterations;
  const armOpts: FailuresBenchOptions = { n, effectPp, iterations, seed };
  const falhas = await runArm('falhas', sessions, armOpts);
  const tecnicas = await runArm('tecnicas', sessions, armOpts);
  const h0 = await runArm('h0', h0Sessions, armOpts);
  const leitura = (() => {
    const ganho = falhas.descoberta > tecnicas.descoberta;
    const deltaAmplo = falhas.behaviorDelta.amplo.mediana ?? -1;
    const deltaTec = tecnicas.behaviorDelta.tecnicas.mediana ?? 0;
    const deltaOk = deltaAmplo > deltaTec;
    const h0Ok = h0.promocaoFalsa <= 0.05;
    return (
      `fonte failures descobre ${(falhas.descoberta * 100).toFixed(1)}% vs técnicas ${(tecnicas.descoberta * 100).toFixed(1)}% ` +
      `(${ganho ? 'OK' : 'FALHA'}); behaviorDelta mediano amplo ${deltaAmplo} > técnicas ${deltaTec} (${deltaOk ? 'OK' : 'FALHA'}); ` +
      `H0 promoção falsa ${(h0.promocaoFalsa * 100).toFixed(1)}% (${h0Ok ? 'OK' : 'FALHA'})`
    );
  })();
  return {
    versao: 1,
    seed,
    n,
    effectPp,
    iterations,
    sessoesPorBraco: sessions,
    sessoesH0: h0Sessions,
    bracos: { falhas, tecnicas, h0 },
    leitura,
  };
}

/** Serialização estável do resultado do banco P2 (para o fixture e o teste). */
export function serializeFailuresBench(result: FailuresBenchResult): string {
  return JSON.stringify(result, null, 2);
}
