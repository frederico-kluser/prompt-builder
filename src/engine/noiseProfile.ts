// F3 — Ruído MEDIDO (controle × controle e histórico de sessões).
//
// O planejador de poder (`src/stats.ts`) saía da tabela σd = 0,5 quando não
// havia `--pilot-run`/`--pilot-session`. A mediana medida nas sessões desta
// máquina foi 0,25 (A9 do ROADMAP) e o mesmo prompt troca ~6,4% dos vereditos
// entre duas execuções (A6). Este módulo é o núcleo PURO que transforma:
//
//   • dois vetores de NOTA do mesmo prompt nos mesmos cenários (execução A e B)
//     em σd com limite superior de confiança, taxa de troca com IC de Wilson e
//     n efetivo;
//   • o histórico das sessões gravadas (régua × variantes) no mesmo σd, quando
//     ainda não existe perfil gravado pelo comando `noise`.
//
// `noiseProfileKey(config)` é a identidade do perfil: hash de (modelo sob
// teste, temperatura, esforço, contrato do juiz, hash do conjunto de
// cenários). Mudou o modelo, a temperatura ou o contrato do juiz (motor,
// modelo de decisão, bandas, painel, passes, esforço de julgamento…): a chave
// muda e o perfil antigo NÃO é usado. O hash do conjunto de cenários usa a
// definição dos cenários (pinados/seed/library) e, quando o datagen vai gerar,
// o PLANO de geração (tema, briefing, n, idiomas, modelo gerador).
//
// Puro (sem fs/node:*): o I/O mora em `src/storage.ts` e no comando
// `src/cli/commands/noise.ts`. Deve continuar importável pelo Node e pelo
// bundle do navegador.

import { wilson } from './calibration.js';
import { canonicalJson, sha256Hex } from './hash.js';
import { decisionJudgeContractText } from '../decisionJudge.js';
import { JUDGE_CONTRACT_TEXT } from '../refJudge.js';
import { reasoningLevelForRole } from '../modelCaps.js';
import { composePrompt, targetFragment } from './promptGroup.js';
import { JUDGE_TEMPERATURE } from './judgeRetry.js';
import {
  DEFAULT_SIGMA_D,
  MIN_PAIRS,
  VERDICT_SCORE,
  upperSigmaFromSample,
  type PairScore,
} from '../stats.js';
import type {
  ReasoningLevel,
  RunConfig,
  RunRecord,
  StageRecord,
  StageSpec,
} from '../types.js';

/** Formato do arquivo `<data-dir>/noise/<chave>.json`. */
export const NOISE_PROFILE_FORMAT = 'noise-profile@1';
/** Piso de pares efetivos — o mesmo do piloto (`MIN_PAIRS` = 5). */
export const MIN_NOISE_PAIRS = MIN_PAIRS;

/** Componentes da identidade de um perfil de ruído. */
export interface NoiseKeyParts {
  /** Modelo sob teste (o prompt de controle que rodou duas vezes). */
  modelId: string;
  /** Temperatura efetiva do competidor (default 0). */
  temperature: number;
  /** Esforço efetivo do competidor (`null` = default do modelo). */
  effort: string | null;
  /** Hash do contrato do juiz (motor + modelos + bandas + prompts + temperatura). */
  judgeContractHash: string;
  /** Hash do conjunto de cenários (ou do plano de geração quando é datagen). */
  scenarioSetHash: string;
}

/** Identidade + chave (hex sha256) do perfil. */
export interface NoiseKey extends NoiseKeyParts {
  key: string;
}

/** Intervalo de Wilson 95% da taxa de troca. */
export interface NoiseSwapInterval {
  low: number;
  high: number;
}

/** Resultado da medição controle × controle (pares com nota nos dois lados). */
export interface NoiseMeasurement {
  /** Pares nominais (cenários executados), antes de excluir ausentes. */
  pairsNominal: number;
  /** n efetivo: pares com observação nos dois lados. */
  pairs: number;
  excludedPairs: number;
  /** Pares cujo veredito/nota MUDOU entre as duas execuções. */
  swaps: number;
  /** `swaps / pairs` (0 quando n = 0). */
  swapRate: number;
  /** IC95% de Wilson para a taxa de troca. */
  swapWilson: NoiseSwapInterval;
  /** Média das diferenças (B − A), escala 0–1. */
  meanDiff: number;
  meanDiffPp: number;
  /** Desvio-padrão amostral das diferenças (ponto). */
  sigmaPoint: number;
  /** σd conservador: limite superior de confiança (95%) do desvio-padrão. */
  sigmaD: number;
  /** true quando há ≥ {@link MIN_NOISE_PAIRS} pares efetivos. */
  usable: boolean;
}

/** Perfil gravado por `prompt-builder noise` em `<data-dir>/noise/<chave>.json`. */
export interface NoiseProfile extends NoiseKeyParts {
  format: typeof NOISE_PROFILE_FORMAT;
  key: string;
  createdAt: string;
  source: 'measured';
  /** Cenários (N) usados nas duas execuções. */
  scenarios: number;
  pairsNominal: number;
  /** n efetivo: pares com veredito nos dois lados (alias explícito de `pairs`). */
  n: number;
  /** Alias legado/explícito de `n` (mesma convenção de `PairCoverage`). */
  nEfetivo: number;
  pairs: number;
  excludedPairs: number;
  swaps: number;
  swapRate: number;
  swapWilson: NoiseSwapInterval;
  meanDiffPp: number;
  sigmaPoint: number;
  sigmaD: number;
  /** Run gravada que produziu a medição (rastreabilidade). */
  runId?: string;
  /** Hash do prompt de controle (informativo; não entra na chave). */
  controlPromptHash?: string;
}

/** O que o prompt de controle recebeu (para o comando `noise`). */
export interface NoiseSubject {
  modelId: string;
  temperature: number;
  effort: ReasoningLevel | null;
  controlPrompt?: string;
}

/** Evidência de histórico (régua × variantes em sessões gravadas). */
export interface NoiseHistoryEvidence {
  pairs: number;
  sigmaPoint: number;
  sigmaD: number;
  meanDiffPp: number;
  date?: string;
  /** Sessões e runs com ao menos um par efetivo. */
  sessions: number;
  runs: number;
}

export interface NoiseHistoryEntry {
  id: string;
  date?: string;
  runs: readonly RunRecord[];
}

export interface NoiseKeyOptions {
  /** Sobrescreve `config.stages` (ex.: `noise --scenarios N`). */
  stages?: number;
  /** Cenários efetivamente usados (subconjunto/lista pinada do comando `noise`). */
  scenarios?: readonly StageSpec[];
}

// ---------------------------------------------------------------------------
// Chave: modelo × temperatura × esforço × contrato do juiz × cenários
// ---------------------------------------------------------------------------

function normalizeParts(parts: NoiseKeyParts): NoiseKeyParts {
  return {
    modelId: String(parts.modelId ?? '').trim(),
    temperature: Number.isFinite(parts.temperature) ? parts.temperature : 0,
    effort: parts.effort ?? null,
    judgeContractHash: String(parts.judgeContractHash ?? ''),
    scenarioSetHash: String(parts.scenarioSetHash ?? ''),
  };
}

/** Chave estável (hex) da identidade do perfil. */
export function makeNoiseKey(parts: NoiseKeyParts): NoiseKey {
  const norm = normalizeParts(parts);
  return { ...norm, key: sha256Hex(canonicalJson(norm)) };
}

/**
 * Contrato do juiz EM VIGOR para o config: motor (`decision` default ou
 * `llm`), painel de juízes (ordenado), texto do contrato, decisão configurada
 * (modelo/bandas/decomposição), passes, referência, cascata, modo auditável e
 * esforço/temperatura de cada papel de julgamento. É a parte do perfil que
 * invalida o ruído antigo quando o JUIZ muda — não só quando o competidor muda.
 */
export function noiseJudgeContractHash(config: RunConfig): string {
  const engine = config.judgeEngine === 'llm' ? 'llm' : 'decision';
  const contractText =
    engine === 'decision' ? decisionJudgeContractText(config.decisionJudge) : JUDGE_CONTRACT_TEXT;
  const cascade = config.judgeCascade
    ? {
        cheap: [...config.judgeCascade.cheap].map((x) => x.trim()).filter(Boolean).sort(),
        strong: config.judgeCascade.strong.trim(),
      }
    : null;
  const judges = [...new Set((config.judgeModelIds ?? []).map((x) => x.trim()).filter(Boolean))].sort();
  const payload = {
    engine,
    judges,
    contractText,
    decisionJudge: config.decisionJudge ?? null,
    passes: config.judgePasses ?? 1,
    referenceModelId: config.referenceModelId?.trim() || null,
    referenceJudging:
      config.referenceJudging ?? (config.mode !== 'compare' || Boolean(config.competitorConfigs?.length)),
    cascade,
    auditable: config.auditable ?? false,
    judgeReasoning: reasoningLevelForRole(config.reasoning, 'judge'),
    duelReasoning: reasoningLevelForRole(config.reasoning, 'duel'),
    gabReasoning: reasoningLevelForRole(config.reasoning, 'gab'),
    judgeTemperature: JUDGE_TEMPERATURE,
    secondReferenceModelId: config.secondReferenceModelId?.trim() || null,
    validateReferences: config.validateReferences ?? false,
  };
  return sha256Hex(canonicalJson(payload));
}

/**
 * Identidade de UM cenário para o hash do conjunto: o que define a tarefa e a
 * régua, sem campos de proveniência/operação (`origin`, `observedAt`,
 * `humanApproval`, `referenceValidation`). `reference` entra quando veio da
 * config (não a gerada pelo pipeline — esta não está no config na hora do
 * `estimate`).
 */
function scenarioIdentity(s: StageSpec): Record<string, unknown> {
  return {
    question: s.question,
    productContext: s.productContext,
    maxTokens: s.maxTokens,
    ...(s.rubric !== undefined ? { rubric: s.rubric } : {}),
    ...(s.reference !== undefined ? { reference: s.reference } : {}),
    ...(s.expected !== undefined ? { expected: s.expected } : {}),
    ...(s.labelSet !== undefined ? { labelSet: s.labelSet } : {}),
    ...(s.agentTask !== undefined ? { agentTask: s.agentTask } : {}),
    ...(s.tier !== undefined ? { tier: s.tier } : {}),
    ...(s.dimensionTags !== undefined ? { dimensionTags: s.dimensionTags } : {}),
    ...(s.language !== undefined ? { language: s.language } : {}),
    ...(s.persona !== undefined ? { persona: s.persona } : {}),
    ...(s.difficultyEstimate !== undefined ? { difficultyEstimate: s.difficultyEstimate } : {}),
    ...(s.invarianceGroup !== undefined ? { invarianceGroup: s.invarianceGroup } : {}),
    ...(s.adversarialCategory !== undefined ? { adversarialCategory: s.adversarialCategory } : {}),
    ...(s.turnLabel !== undefined ? { turnLabel: s.turnLabel } : {}),
    ...(s.basePromptHash !== undefined ? { basePromptHash: s.basePromptHash } : {}),
  };
}

/** Hash canônico de uma lista de cenários. */
export function scenariosHashOf(stages: readonly StageSpec[]): string {
  return sha256Hex(canonicalJson(stages.map(scenarioIdentity)));
}

/**
 * Hash do conjunto de cenários de um config:
 * - `customStages`/cenários resolvidos da biblioteca → hash dos cenários;
 * - `scenarioSeed` que cobre o alvo → hash do seed inteiro (o orquestrador usa
 *   o seed inteiro quando `seed.length >= stages`);
 * - `scenarioSeed` parcial ou datagen → hash do PLANO (seed + quantos gerar +
 *   tema/briefing/idiomas/gerador), que é o que o `estimate` consegue conhecer
 *   antes da geração;
 * - `options.scenarios`/`options.stages` permitem ao comando `noise` fixar o
 *   recorte exato que rodou.
 */
export function scenarioSetHashForConfig(config: RunConfig, options: NoiseKeyOptions = {}): string {
  if (options.scenarios && options.scenarios.length > 0) return scenariosHashOf(options.scenarios);
  const custom = config.customStages ?? [];
  if (custom.length > 0) return scenariosHashOf(custom);
  const target = Math.max(1, Math.floor(options.stages ?? config.stages ?? 1));
  const seed = config.scenarioSeed ?? [];
  const plan = {
    theme: config.theme,
    scenarioBrief: config.scenarioBrief ?? null,
    stages: target,
    languages: [...(config.languages ?? [])],
    datagenModelId: config.datagenModelId ?? null,
  };
  if (seed.length === 0) return sha256Hex(canonicalJson({ plan }));
  if (seed.length >= target) return scenariosHashOf(seed);
  return sha256Hex(canonicalJson({ seed: scenariosHashOf(seed), generate: target - seed.length, plan }));
}

/**
 * Quem é o "modelo sob teste" e qual o prompt de controle do config:
 * - compare: 1º competidor (e `basePrompt` se o RunConfig cru trouxer);
 * - variation/training: `contestantModelId` + `basePrompt` (composto com o
 *   grupo multi-prompt quando houver).
 */
export function noiseSubjectOfConfig(config: RunConfig): NoiseSubject {
  if (config.mode === 'compare') {
    const first = config.competitorConfigs?.[0];
    const modelId = first?.modelId ?? config.competitorModelIds?.[0] ?? '';
    const temperature =
      first?.temperature ?? (config as { temperature?: number }).temperature ?? 0;
    const effort = first?.reasoningLevel ?? config.reasoning?.competitor ?? null;
    const controlPrompt = (config as { basePrompt?: string }).basePrompt?.trim() || undefined;
    return {
      modelId: modelId.trim(),
      temperature: Number.isFinite(temperature) ? temperature : 0,
      effort,
      ...(controlPrompt ? { controlPrompt } : {}),
    };
  }
  const base = config.basePrompt?.trim() ?? '';
  let controlPrompt: string | undefined;
  if (config.promptGroup) {
    const alvo = targetFragment(config.promptGroup, config.promptId)?.text?.trim() ?? '';
    const texto = base || alvo;
    controlPrompt = texto ? composePrompt(config.promptGroup, config.promptId, texto).trim() || undefined : undefined;
  } else {
    controlPrompt = base || undefined;
  }
  const temperature = config.temperature ?? 0;
  return {
    modelId: (config.contestantModelId ?? '').trim(),
    temperature: Number.isFinite(temperature) ? temperature : 0,
    effort: config.reasoning?.competitor ?? null,
    ...(controlPrompt ? { controlPrompt } : {}),
  };
}

/** Componentes da chave do perfil para um config (+ recorte opcional de cenários). */
export function noiseKeyPartsForConfig(config: RunConfig, options: NoiseKeyOptions = {}): NoiseKeyParts {
  const subject = noiseSubjectOfConfig(config);
  return normalizeParts({
    modelId: subject.modelId,
    temperature: subject.temperature,
    effort: subject.effort,
    judgeContractHash: noiseJudgeContractHash(config),
    scenarioSetHash: scenarioSetHashForConfig(config, options),
  });
}

/** Chave hex do perfil de ruído que corresponde a este config. */
export function noiseProfileKeyForConfig(config: RunConfig, options: NoiseKeyOptions = {}): string {
  return makeNoiseKey(noiseKeyPartsForConfig(config, options)).key;
}

/** O perfil gravado diz respeito a estes componentes de chave? */
export function noiseProfileMatchesParts(profile: NoiseProfile, parts: NoiseKeyParts): boolean {
  const norm = normalizeParts(parts);
  // Campos ausentes/neutros são curinga: o NOME do arquivo (`noise/<chave>.json`)
  // já é a identidade (a chave É o hash dos 5 componentes). Perfis gerados pelo
  // comando trazem todos os metadados e portanto são conferidos campo a campo;
  // um fixture manual mínimo (só σd/pares) continua utilizável.
  const confere = (presente: string | number | null | undefined, esperado: string | number | null): boolean => {
    if (presente === undefined || presente === '') return true;
    if (typeof presente === 'number' && !Number.isFinite(presente)) return true;
    if (presente === null && esperado !== null) return true;
    return presente === esperado;
  };
  return (
    confere(profile.modelId, norm.modelId) &&
    confere(profile.temperature, norm.temperature) &&
    confere(profile.effort ?? null, norm.effort ?? null) &&
    confere(profile.judgeContractHash, norm.judgeContractHash) &&
    confere(profile.scenarioSetHash, norm.scenarioSetHash)
  );
}

// ---------------------------------------------------------------------------
// Medição: pares de notas → σd (limite superior), troca (Wilson), n efetivo
// ---------------------------------------------------------------------------

const isObs = (v: PairScore): v is number => typeof v === 'number' && Number.isFinite(v);

/**
 * Mede ruído a partir de dois vetores de nota (execução A e execução B do
 * MESMO prompt nos MESMOS cenários). Pares com observação ausente em qualquer
 * lado saem dos dois (n efetivo, nunca imputação — mesma regra do
 * `pairDiffs`). σd = limite superior de confiança (95%) do desvio-padrão
 * amostral das diferenças, a mesma conta de `sigmaFromPilot`.
 */
export function measureNoiseFromPairs(
  first: readonly PairScore[],
  second: readonly PairScore[],
): NoiseMeasurement {
  const nNominal = Math.min(first.length, second.length);
  const diffs: number[] = [];
  let swaps = 0;
  for (let i = 0; i < nNominal; i += 1) {
    const a = first[i];
    const b = second[i];
    if (!isObs(a) || !isObs(b)) continue;
    const d = b - a;
    diffs.push(d);
    if (d !== 0) swaps += 1;
  }
  const n = diffs.length;
  const swapRate = n > 0 ? swaps / n : 0;
  const w = wilson(swaps, n).ci95;
  const swapWilson: NoiseSwapInterval = w ? { low: w.low, high: w.high } : { low: 0, high: 1 };
  const meanDiff = n > 0 ? diffs.reduce((s, x) => s + x, 0) / n : 0;
  const variance = n >= 2 ? diffs.reduce((s, x) => s + (x - meanDiff) ** 2, 0) / (n - 1) : 0;
  const sigmaPoint = n >= 2 ? Math.sqrt(variance) : 0;
  const upper = upperSigmaFromSample(sigmaPoint, n);
  return {
    pairsNominal: nNominal,
    pairs: n,
    excludedPairs: nNominal - n,
    swaps,
    swapRate,
    swapWilson,
    meanDiff,
    meanDiffPp: meanDiff * 100,
    sigmaPoint,
    sigmaD: upper ?? DEFAULT_SIGMA_D,
    usable: n >= MIN_NOISE_PAIRS && upper !== undefined,
  };
}

/** Monta o perfil gravável a partir da chave e da medição. */
export function makeNoiseProfile(args: {
  keyParts: NoiseKeyParts;
  measurement: NoiseMeasurement;
  createdAt: string;
  scenarios: number;
  runId?: string;
  controlPromptHash?: string;
}): NoiseProfile {
  const keyed = makeNoiseKey(args.keyParts);
  const m = args.measurement;
  return {
    format: NOISE_PROFILE_FORMAT,
    key: keyed.key,
    createdAt: args.createdAt,
    source: 'measured',
    modelId: keyed.modelId,
    temperature: keyed.temperature,
    effort: keyed.effort,
    judgeContractHash: keyed.judgeContractHash,
    scenarioSetHash: keyed.scenarioSetHash,
    scenarios: Math.max(0, Math.floor(args.scenarios)),
    pairsNominal: m.pairsNominal,
    n: m.pairs,
    nEfetivo: m.pairs,
    pairs: m.pairs,
    excludedPairs: m.excludedPairs,
    swaps: m.swaps,
    swapRate: m.swapRate,
    swapWilson: m.swapWilson,
    meanDiffPp: m.meanDiffPp,
    sigmaPoint: m.sigmaPoint,
    sigmaD: m.sigmaD,
    ...(args.runId ? { runId: args.runId } : {}),
    ...(args.controlPromptHash ? { controlPromptHash: args.controlPromptHash } : {}),
  };
}

/**
 * Lê um JSON cru como perfil `noise-profile@1`. Devolve `undefined` quando a
 * forma não é a esperada (o chamador decide entre recusar ou ignorar; o
 * resolvedor do CLI recusa como `estimate.pilot_unusable`).
 */
export function parseNoiseProfile(raw: unknown, opts: { key?: string } = {}): NoiseProfile | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const p = raw as Record<string, unknown>;
  if (p.format !== undefined && p.format !== NOISE_PROFILE_FORMAT) return undefined;
  const str = (k: string): string | undefined =>
    typeof p[k] === 'string' && (p[k] as string).trim() ? (p[k] as string) : undefined;
  const num = (k: string): number | undefined =>
    typeof p[k] === 'number' && Number.isFinite(p[k]) ? (p[k] as number) : undefined;
  const wilsonRaw = p.swapWilson as { low?: unknown; high?: unknown } | undefined;
  const low = typeof wilsonRaw?.low === 'number' && Number.isFinite(wilsonRaw.low) ? wilsonRaw.low : undefined;
  const high = typeof wilsonRaw?.high === 'number' && Number.isFinite(wilsonRaw.high) ? wilsonRaw.high : undefined;
  const key = str('key') ?? opts.key ?? '';
  const createdAt = str('createdAt') ?? str('date') ?? str('measuredAt') ?? '';
  const modelId = str('modelId') ?? '';
  const judgeContractHash = str('judgeContractHash') ?? '';
  const scenarioSetHash = str('scenarioSetHash') ?? '';
  const temperature = num('temperature') ?? Number.NaN; // ausente = curinga (ver matches)
  const pairs = num('pairs') ?? num('n') ?? num('nEfetivo') ?? num('pares');
  const scenarios = num('scenarios') ?? pairs;
  const swaps = num('swaps') ?? num('trocas') ?? 0;
  const swapRate = num('swapRate') ?? (pairs && pairs > 0 ? swaps / pairs : 0);
  const sigmaD = num('sigmaD');
  if (
    pairs === undefined ||
    pairs < 0 ||
    scenarios === undefined ||
    sigmaD === undefined ||
    !(sigmaD >= 0 && sigmaD <= 1)
  ) {
    return undefined;
  }
  const effort = typeof p.effort === 'string' && p.effort.trim() ? p.effort.trim() : null;
  const pairsNominal = num('pairsNominal') ?? pairs;
  const excludedPairs = num('excludedPairs') ?? Math.max(0, pairsNominal - pairs);
  const sigmaPoint = num('sigmaPoint') ?? sigmaD;
  const meanDiffPp = num('meanDiffPp') ?? 0;
  const runId = str('runId');
  const controlPromptHash = str('controlPromptHash');
  return {
    format: NOISE_PROFILE_FORMAT,
    key,
    createdAt,
    source: 'measured',
    modelId,
    temperature,
    effort,
    judgeContractHash,
    scenarioSetHash,
    scenarios,
    pairsNominal,
    n: pairs,
    nEfetivo: pairs,
    pairs,
    excludedPairs,
    swaps,
    swapRate,
    swapWilson: { low: low ?? 0, high: high ?? 1 },
    meanDiffPp,
    sigmaPoint,
    sigmaD,
    ...(runId ? { runId } : {}),
    ...(controlPromptHash ? { controlPromptHash } : {}),
  };
}

// ---------------------------------------------------------------------------
// Extração de notas de um RunRecord / histórico de sessões
// ---------------------------------------------------------------------------

/** Nota 0–1 do veredito (a mesma escala de `VERDICT_SCORE`); `undefined` = sem veredito. */
function scoreOfVerdict(v: unknown): number | undefined {
  if (typeof v !== 'string') return undefined;
  const s = (VERDICT_SCORE as Record<string, number>)[v];
  return typeof s === 'number' && Number.isFinite(s) ? s : undefined;
}

/** Notas por contestant de uma etapa (pointwise ou listwise; `undefined` = sem veredito). */
export function stageScoresOf(stage: StageRecord): Record<string, number | undefined> | undefined {
  const verdicts = stage.referenceJudge?.verdictByContestant ?? stage.judge?.verdictByContestant;
  if (!verdicts) return undefined;
  const out: Record<string, number | undefined> = {};
  for (const [id, v] of Object.entries(verdicts)) out[id] = scoreOfVerdict(v);
  return out;
}

export interface NoisePairScores {
  first: PairScore[];
  second: PairScore[];
  nominal: number;
}

/**
 * Extrai os vetores de nota das DUAS execuções do controle a partir do record
 * da run de ruído (contestants `ids[0]` e `ids[1]`). Etapas com erro, cortadas
 * por orçamento/cancelamento ou puladas ficam fora; cenário sem veredito num
 * dos lados vira `null` e sai do n efetivo no `measureNoiseFromPairs`.
 */
export function noisePairsFromRunRecord(
  record: Pick<RunRecord, 'stages'>,
  ids: readonly [string, string],
): NoisePairScores {
  const sorted = [...record.stages].sort((a, b) => a.index - b.index);
  const first: PairScore[] = [];
  const second: PairScore[] = [];
  let nominal = 0;
  for (const st of sorted) {
    if (st.error || st.incomplete || (st as { skipped?: unknown }).skipped) continue;
    nominal += 1;
    const scores = stageScoresOf(st);
    first.push(scores?.[ids[0]] ?? null);
    second.push(scores?.[ids[1]] ?? null);
  }
  return { first, second, nominal };
}

/** Control (régua) de um record de treino/vary: `original`, `carry` ou `isOriginal`. */
export function controlContestantIdOf(record: Pick<RunRecord, 'contestants'>): string | undefined {
  const ids = (record.contestants ?? []).map((c) => c.id);
  if (ids.length === 0) return undefined;
  return (
    ids.find((id) => id === 'original') ??
    ids.find((id) => id === 'carry') ??
    record.contestants?.find((c) => c.isOriginal)?.id ??
    ids[0]
  );
}

/**
 * Deriva σd do histórico de sessões gravadas: em cada run de iteração, pares
 * (variante − régua) por cenário com veredito nos dois lados. Devolve
 * `undefined` quando nenhum par existe; o chamador exige
 * {@link MIN_NOISE_PAIRS} para usar a evidência.
 */
export function noiseHistoryFromEntries(entries: readonly NoiseHistoryEntry[]): NoiseHistoryEvidence | undefined {
  const diffs: number[] = [];
  let sessions = 0;
  let runs = 0;
  let latestMs = -Infinity;
  let latestIso: string | undefined;

  for (const entry of entries) {
    let entryDiffs = 0;
    for (const run of entry.runs) {
      const ids = (run.contestants ?? []).map((c) => c.id);
      if (ids.length < 2) continue;
      const control = controlContestantIdOf(run);
      if (!control) continue;
      const variants = ids.filter((id) => id !== control);
      if (variants.length === 0) continue;
      let runDiffs = 0;
      const sorted = [...(run.stages ?? [])].sort((a, b) => a.index - b.index);
      for (const st of sorted) {
        if (st.error || st.incomplete || (st as { skipped?: unknown }).skipped) continue;
        const scores = stageScoresOf(st);
        if (!scores) continue;
        const controlScore = scores[control];
        if (controlScore === undefined) continue;
        for (const variant of variants) {
          const variantScore = scores[variant];
          if (variantScore === undefined) continue;
          diffs.push(variantScore - controlScore);
          runDiffs += 1;
        }
      }
      if (runDiffs > 0) {
        runs += 1;
        entryDiffs += runDiffs;
      }
    }
    if (entryDiffs > 0) {
      sessions += 1;
      const t = entry.date ? Date.parse(entry.date) : Number.NaN;
      if (Number.isFinite(t) && t > latestMs) {
        latestMs = t;
        latestIso = entry.date;
      } else if (entry.date && latestIso === undefined) {
        latestIso = entry.date;
      }
    }
  }

  if (diffs.length === 0) return undefined;
  const n = diffs.length;
  const mean = diffs.reduce((s, x) => s + x, 0) / n;
  const variance = n >= 2 ? diffs.reduce((s, x) => s + (x - mean) ** 2, 0) / (n - 1) : 0;
  const sigmaPoint = n >= 2 ? Math.sqrt(variance) : 0;
  const upper = upperSigmaFromSample(sigmaPoint, n);
  return {
    pairs: n,
    sigmaPoint,
    sigmaD: upper ?? DEFAULT_SIGMA_D,
    meanDiffPp: mean * 100,
    ...(latestIso !== undefined ? { date: latestIso } : {}),
    sessions,
    runs,
  };
}
