// P2 — FONTE `failures`: o proponente vê as falhas do campeão, agrupadas, e
// propõe mudanças dirigidas (ROADMAP §7 P2).
//
// O QUE A FONTE DEVOLVE POR ITERAÇÃO:
//   • até `slots − 1` candidatos CIRÚRGICOS — um por grupo de falhas (os
//     maiores primeiro), cada um com 3 casos do grupo e a instrução de edição
//     mínima;
//   • 1 candidato AMPLO — reescreve a ESTRUTURA do prompt mantendo as
//     restrições declaradas; o dossiê traz 2 casos de treino de cada um dos 3
//     pares/grupos mais confundidos;
//   • os CONTROLES (`original`/`carry`) SÓ quando esta fonte é a dona da régua
//     (ver `failuresOwnsControl`): `sources` explícito sem `techniques` e com
//     `failures` como primeira fonte não-`techniques`. Com `techniques` na
//     lista (ou `demos` antes), o controle vem da outra fonte — nunca duplica
//     id `original`/`carry`.
//
// A lógica pura (agrupamento, dossiê, memória de lições, restrições,
// validação e prompts) mora em `../failureClusters.ts`; aqui ficam só a cola da
// sessão (memória por seed, chamada do proponente pelo gateway injetado,
// descarte de candidato inválido, tratamento de timeout/controle e montagem
// dos rascunhos com a origem gravada).
//
// ⚠️ Papel de custo = `rewriter`; timeout efetivo = `roleTimeoutMs('rewriter',
// cfg.timeoutMs, cfg.reasoning?.rewriter)`. `BudgetExceeded`/`RunCancelled`
// SOBEM como controle (`isControlSignal`); timeout/erro comum do proponente
// faz SÓ aquele candidato falhar — a iteração segue com os demais.

import { isFatalGatewayError } from '../../../openrouter.js';
import { roleTimeoutMs } from '../../../roleLimits.js';
import { isControlSignal } from '../../../budget.js';
import { MAX_TOKENS_REWRITER } from '../../callCaps.js';
import { composePrompt, siblingsContext, targetFragment } from '../../promptGroup.js';
import {
  buildFailureDossier,
  buildFailuresProponentPrompt,
  clusterFailures,
  declaredRestrictionsOf,
  emptyLessonMemory,
  FAILURES_PROPONENT_SYSTEM_PROMPT,
  lessonRetained,
  mergeLessonMemory,
  parseProponentReply,
  recordLessonOutcomes,
  selectDossierLessons,
  validateProponentPrompt,
  type DeclaredRestrictions,
  type FailureCluster,
  type FailurePending,
  type LessonMemoryState,
} from '../failureClusters.js';
import type { CandidateDraft, CandidateSource, CandidateSourceInput } from '../types.js';
import type { StageSpec, TrainingConfig } from '../../../types.js';

/** Id da fonte no registro (`training.candidates.sources`). */
export const FAILURES_SOURCE_ID = 'failures';
/** Quantos grupos/pares entram no dossiê do candidato amplo ("os 3 mais confundidos"). */
export const FAILURES_BROAD_TOP_PAIRS = 3;
/** Casos por grupo no dossiê amplo (2 de treino por par). */
export const FAILURES_BROAD_CASES_PER_GROUP = 2;
/** Casos do grupo no dossiê cirúrgico (3 casos do grupo). */
export const FAILURES_SURGICAL_CASES = 3;
/** Teto de sessões com memória viva neste processo (limpeza FIFO). */
const MAX_SESSION_MEMORIES = 64;

// ---------------------------------------------------------------------------
// Memória de lições por sessão (chaveada pela seed determinística da sessão)
// ---------------------------------------------------------------------------

const SESSION_MEMORIES = new Map<number, LessonMemoryState>();

function getMemory(seed: number): LessonMemoryState {
  return SESSION_MEMORIES.get(seed) ?? emptyLessonMemory();
}

function putMemory(seed: number, state: LessonMemoryState): void {
  if (!SESSION_MEMORIES.has(seed) && SESSION_MEMORIES.size >= MAX_SESSION_MEMORIES) {
    const oldest = SESSION_MEMORIES.keys().next().value;
    if (oldest !== undefined) SESSION_MEMORIES.delete(oldest);
  }
  SESSION_MEMORIES.set(seed, state);
}

/** Limpa TODA a memória de lições (testes/limpeza entre sessões). */
export function resetFailureLessonMemory(): void {
  SESSION_MEMORIES.clear();
}

/** Cópia da memória de lições de uma sessão (diagnóstico/testes). */
export function failureLessonMemoryOf(seed: number): LessonMemoryState | undefined {
  const state = SESSION_MEMORIES.get(seed);
  return state ? (JSON.parse(JSON.stringify(state)) as LessonMemoryState) : undefined;
}

/**
 * Instala uma memória de lições para a sessão `seed` (testes de cenário e
 * diagnóstico). A próxima chamada de `propose` parte dela; na iteração 0 a
 * sessão começa limpa (o install só vale para iterações > 0).
 */
export function installFailureLessonMemory(seed: number, state: LessonMemoryState): void {
  putMemory(seed, JSON.parse(JSON.stringify(state)) as LessonMemoryState);
}

// ---------------------------------------------------------------------------
// Dono do controle (régua) — regra compartilhada com a fonte `demos` (P1)
// ---------------------------------------------------------------------------

/**
 * `true` quando a fonte `failures` deve emitir `original`/`carry`:
 *   • `candidates.sources` explícito SEM `techniques` E com `failures` como
 *     primeira fonte não-`techniques`.
 * Com `techniques` na lista (ou `demos` antes de `failures`), NÃO emite: o
 * controle vem da outra fonte e ids `original`/`carry` nunca duplicam. Sem
 * lista explícita (seletor de perfil), quem assume a régua é a `demos`
 * (mesma convenção da P1); `failures` não tem seletor de perfil.
 */
export function failuresOwnsControl(config: Pick<TrainingConfig, 'candidates'> | undefined): boolean {
  const ids = config?.candidates?.sources;
  if (!Array.isArray(ids) || ids.length === 0) return false;
  if (ids.includes('techniques')) return false;
  const primeiraNaoTechniques = ids.find((id) => id !== 'techniques');
  return primeiraNaoTechniques === FAILURES_SOURCE_ID;
}

/** Monta o rascunho do controle com `source: ''` (não grava `candidateSource`). */
function controlDraft(
  id: string,
  label: string,
  promptText: string,
  cfg: TrainingConfig,
  opts: { original?: boolean; parentContestantId?: string } = {},
): CandidateDraft | undefined {
  const text = promptText.trim();
  if (!text) return undefined;
  const comp = composeForConfig(text, cfg);
  return {
    id,
    label,
    systemPrompt: comp.systemPrompt,
    ...(comp.promptFragment !== undefined ? { promptFragment: comp.promptFragment } : {}),
    // `source: ''` faz `contestantsFromDrafts` (`d.source ?? …`) resolver '' e
    // omitir `candidateSource`: o controle não é candidato de nenhuma fonte.
    source: '',
    ...(opts.original ? { isOriginal: true } : {}),
    ...(opts.parentContestantId ? { parentContestantId: opts.parentContestantId } : {}),
    ...(cfg.agent ? { runner: 'agent' as const } : {}),
  };
}

function composeForConfig(text: string, cfg: TrainingConfig): { systemPrompt: string; promptFragment?: string } {
  return cfg.promptGroup
    ? { systemPrompt: composePrompt(cfg.promptGroup, cfg.promptId, text), promptFragment: text }
    : { systemPrompt: text };
}

function controlDraftsOf(input: CandidateSourceInput, cfg: TrainingConfig): CandidateDraft[] {
  if (!failuresOwnsControl(cfg)) return [];
  const out: CandidateDraft[] = [];
  if (input.includeOriginal && typeof cfg.basePrompt === 'string') {
    const original = controlDraft('original', 'Original (controle)', cfg.basePrompt, cfg, { original: true });
    if (original) out.push(original);
  }
  if (input.iteration > 0 && input.champion?.systemPrompt) {
    const carry = controlDraft('carry', `Melhor it.${input.iteration}`, input.champion.systemPrompt, cfg, {
      parentContestantId: input.champion.contestantId,
    });
    if (carry) out.push(carry);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Prompt atual e cenários de treino
// ---------------------------------------------------------------------------

/** Texto do prompt que será reescrito (fragmento, quando multi-prompt). */
function currentPromptOf(input: CandidateSourceInput, cfg: TrainingConfig): string {
  const fromInput = typeof input.basePrompt === 'string' ? input.basePrompt.trim() : '';
  if (fromInput) return fromInput;
  const fromChampion = input.champion?.systemPrompt?.trim() ?? '';
  if (fromChampion) return fromChampion;
  if (cfg.promptGroup) return (targetFragment(cfg.promptGroup, cfg.promptId)?.text ?? '').trim();
  return '';
}

/**
 * Cenários de TREINO disponíveis para extrair rótulos/idioma: os pinados
 * (`trainScenarios`); quando ausentes, as specs da visão de seleção anterior
 * (`previousRun` já sem holdout). NUNCA `config.customStages` (contém a fatia
 * cega do split).
 */
function trainingScenariosOf(input: CandidateSourceInput): StageSpec[] {
  const pinned = (input.trainScenarios ?? []).filter(Boolean);
  if (pinned.length > 0) return pinned;
  return (input.previousRun?.stages ?? [])
    .map((s) => s.spec)
    .filter((s): s is StageSpec => Boolean(s));
}

// ---------------------------------------------------------------------------
// Chamada do proponente (papel `rewriter`, gateway injetado)
// ---------------------------------------------------------------------------

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

async function callProponent(
  input: CandidateSourceInput,
  modelId: string,
  userPrompt: string,
): Promise<{ text: string }> {
  const cfg = input.config;
  // Gateway INJETADO na entrada da fonte (F4): nunca o singleton global — é o
  // que permite testar `propose` direto sem tocar em `setDefaultGateway`.
  return input.gateway.chatCompletion({
    apiKey: input.apiKey,
    modelId,
    messages: [
      { role: 'system', content: FAILURES_PROPONENT_SYSTEM_PROMPT },
      { role: 'user', content: userPrompt },
    ],
    temperature: 0.4,
    // O papel do proponente é `rewriter`; o piso/roleTimeoutMs valem igual ao
    // reescritor (config.timeoutMs nunca encurta abaixo do piso do papel).
    timeoutMs: roleTimeoutMs('rewriter', cfg.timeoutMs, cfg.reasoning?.rewriter),
    maxTokens: MAX_TOKENS_REWRITER,
    reasoningLevel: cfg.reasoning?.rewriter,
    role: 'rewriter',
    signal: input.ctx?.signal,
    sink: input.ctx?.sink,
    maxPricePerMTok: cfg.maxPricePerMTok,
  });
}

// ---------------------------------------------------------------------------
// Requisição de candidato (antes/depois da chamada)
// ---------------------------------------------------------------------------

interface ProponentRequest {
  id: string;
  label: string;
  mode: 'cirurgico' | 'amplo';
  user: string;
  /** Chaves de lição carregadas por este candidato (crédito do gate). */
  lessonKeys: string[];
  meta: Record<string, unknown>;
}

function uniqueKeys(keys: readonly string[]): string[] {
  const out: string[] = [];
  for (const k of keys) if (typeof k === 'string' && k && !out.includes(k)) out.push(k);
  return out;
}

function pairsMeta(clusters: readonly FailureCluster[]): Array<Record<string, unknown>> {
  return clusters.map((c) => ({
    key: c.key,
    kind: c.kind,
    size: c.size,
    ...(c.kind === 'par' ? { expected: c.expected, answered: c.answered } : { lessonCategory: c.lessonCategory, slice: c.slice }),
  }));
}

/**
 * Monta as requisições do proponente: cirúrgicos (até `slots − 1`) + 1 amplo.
 * O dossiê do cirúrgico tem 3 casos do grupo e a lição do grupo; o do amplo
 * tem 2 casos de cada um dos 3 maiores grupos, as lições retidas com contadores
 * e as lições GEPA da iteração (`input.lessons`), sempre dentro de
 * `maxLessonTokens` e com `lessonsIncludeReference` respeitado.
 */
function buildRequests(
  input: CandidateSourceInput,
  cfg: TrainingConfig,
  currentPrompt: string,
  clusters: readonly FailureCluster[],
  memory: LessonMemoryState,
  restrictions: DeclaredRestrictions,
): ProponentRequest[] {
  const slots = Math.max(0, Math.floor(input.slots ?? 0));
  if (slots < 1) return [];
  // Só grupos cuja lição está RETIDA (saldo ≥ 0) viram candidato — lição com
  // saldo negativo sai do dossiê seguinte.
  const eligible = clusters.filter((c) => {
    const lesson = memory.lessons[c.key];
    return !lesson || lessonRetained(lesson);
  });
  const includeReference = cfg.lessonsIncludeReference === true;
  const maxLessonTokens = cfg.maxLessonTokens;
  const theme = cfg.theme ?? '';
  const frozenSiblings = cfg.promptGroup ? siblingsContext(cfg.promptGroup, cfg.promptId) : '';
  const out: ProponentRequest[] = [];

  const surgicalSlots = Math.max(0, slots - 1);
  const surgical = eligible.slice(0, Math.min(surgicalSlots, eligible.length));
  surgical.forEach((cluster, i) => {
    const lesson = memory.lessons[cluster.key];
    const dossier = buildFailureDossier({
      mode: 'cirurgico',
      groups: [cluster],
      casesPerGroup: FAILURES_SURGICAL_CASES,
      lessons: lesson ? [lesson] : [],
      includeReference,
      ...(maxLessonTokens !== undefined ? { maxLessonTokens } : {}),
    });
    const user = buildFailuresProponentPrompt({
      mode: 'cirurgico',
      theme,
      currentPrompt,
      restrictions,
      dossier,
      ...(frozenSiblings ? { frozenSiblings } : {}),
    });
    out.push({
      id: `f-s${i + 1}`,
      label: `Falhas: ${cluster.label}`,
      mode: 'cirurgico',
      user,
      lessonKeys: [cluster.key],
      meta: {
        strategy: 'cirurgico',
        origin: 'cirurgico',
        group: cluster.key,
        groupLabel: cluster.label,
        groupKind: cluster.kind,
        size: cluster.size,
        ...(cluster.kind === 'par'
          ? { expected: cluster.expected, answered: cluster.answered }
          : { lessonCategory: cluster.lessonCategory, slice: cluster.slice }),
        cases: dossier.caseIds.length,
        caseIndices: dossier.caseIds,
        lessonKeys: [cluster.key],
      },
    });
  });

  // Candidato AMPLO: SEMPRE 1 por iteração (mesmo sem falhas no treino — cai
  // no cenário 4: só a reescrita estrutural).
  const topGroups = eligible.slice(0, FAILURES_BROAD_TOP_PAIRS);
  const retained = selectDossierLessons(memory);
  const dossier = buildFailureDossier({
    mode: 'amplo',
    groups: topGroups,
    casesPerGroup: FAILURES_BROAD_CASES_PER_GROUP,
    lessons: retained,
    gepaLessons: input.lessons ?? '',
    includeReference,
    ...(maxLessonTokens !== undefined ? { maxLessonTokens } : {}),
  });
  const user = buildFailuresProponentPrompt({
    mode: 'amplo',
    theme,
    currentPrompt,
    restrictions,
    dossier,
    ...(frozenSiblings ? { frozenSiblings } : {}),
  });
  const lessonKeys = uniqueKeys([...dossier.groups.map((g) => g.cluster.key), ...dossier.lessons.map((l) => l.key)]);
  out.push({
    id: 'f-amplo',
    label: 'Reescrita ampla (falhas)',
    mode: 'amplo',
    user,
    lessonKeys,
    meta: {
      strategy: 'amplo',
      origin: 'amplo',
      groups: topGroups.map((c) => c.key),
      pairs: pairsMeta(topGroups),
      cases: dossier.caseIds.length,
      caseIndices: dossier.caseIds,
      lessonKeys,
    },
  });
  return out;
}

// ---------------------------------------------------------------------------
// propose
// ---------------------------------------------------------------------------

async function proposeFailures(input: CandidateSourceInput): Promise<CandidateDraft[]> {
  const cfg = input.config;
  const seed = input.seed;
  // Iteração 0: sessão nova — memória limpa (a seed é única por sessão).
  if (input.iteration === 0) SESSION_MEMORIES.delete(seed);
  let memory = getMemory(seed);

  // 1) Crédito do gate da iteração anterior: o campeão corrente é quem venceu
  //    (ou a régua, quando nada foi promovido). Uma lição creditada por
  //    iteração: ajudou se algum candidato que a carregava foi promovido.
  if (input.iteration > 0 && memory.pending) {
    memory = recordLessonOutcomes(memory, memory.pending, input.champion?.contestantId);
    putMemory(seed, memory);
  }

  // 2) Controles (quando esta fonte é a dona da régua). Sempre antes dos
  //    candidatos, na ordem `original` → `carry`, como a fonte `techniques`.
  const drafts = controlDraftsOf(input, cfg);

  const promptOptimization = cfg.promptOptimization !== false;
  const optimizerModelId = cfg.optimizerModelId ?? cfg.datagenModelId;
  if (!promptOptimization || !optimizerModelId) {
    // Sem geração por LLM (toggle OFF ou sem modelo): nenhum candidato novo;
    // pendências antigas não são creditadas (nada foi avaliado nesta rodada).
    putMemory(seed, { ...memory, pending: undefined });
    return drafts;
  }

  // 3) Agrupa as falhas do CAMPEÃO no TREINO (previousRun = visão de seleção).
  const trainScenarios = trainingScenariosOf(input);
  const pinned = (input.trainScenarios ?? []).filter(Boolean);
  const championId = input.champion?.contestantId;
  const clusters: FailureCluster[] =
    championId && input.previousRun
      ? clusterFailures({
          run: input.previousRun,
          championId,
          ...(pinned.length > 0 ? { trainScenarios: pinned } : {}),
        })
      : [];

  // 4) Lições novas do grupo entram na memória (contadores preservados) e a
  //    memória atualizada é a base do dossiê e do crédito da próxima iteração.
  memory = mergeLessonMemory(
    memory,
    clusters.map((c) => ({ key: c.key, text: c.lesson })),
  );
  putMemory(seed, memory);

  // 5) Monta e dispara as chamadas do proponente em paralelo (o limitador
  //    global do gateway cuida da concorrência; sem cap local).
  const currentPrompt = currentPromptOf(input, cfg);
  // Restrições declaradas (formato/rótulos/idioma/contrato): mesma leitura no
  // prompt do proponente e na validação da reescrita.
  const restrictions = declaredRestrictionsOf({
    basePrompt: currentPrompt,
    scenarios: trainScenarios,
    labeledScenarios: input.labeledScenarios,
    contracts: cfg.contracts,
  });
  const requests = buildRequests(input, cfg, currentPrompt, clusters, memory, restrictions);
  if (requests.length === 0) {
    putMemory(seed, { ...memory, pending: undefined });
    return drafts;
  }

  const settled = await Promise.allSettled(requests.map((req) => callProponent(input, optimizerModelId, req.user)));

  // 6) Sinais de CONTROLE (BudgetExceeded/RunCancelled) e erros FATAIS de
  //    gateway (auth/sem crédito) SOBEM: degradar viraria sessão "concluída"
  //    com candidatos faltando. Os demais (timeout, 5xx, saída vazia) derrubam
  //    SÓ aquele candidato — a iteração segue com os demais.
  let controlErr: unknown;
  let fatalErr: unknown;
  for (const r of settled) {
    if (r.status !== 'rejected') continue;
    if (isControlSignal(r.reason)) controlErr = controlErr ?? r.reason;
    else if (isFatalGatewayError(r.reason)) fatalErr = fatalErr ?? r.reason;
  }
  if (controlErr !== undefined) throw controlErr;
  if (fatalErr !== undefined) throw fatalErr;

  const draftsOut = [...drafts];
  const pending: FailurePending[] = [];
  settled.forEach((result, idx) => {
    const req = requests[idx];
    if (result.status === 'rejected') {
      console.warn(
        `[failures] candidato ${req.id} (${req.mode}) falhou no proponente: ${errorMessage(result.reason)} — ` +
          'iteracao segue com os demais',
      );
      return;
    }
    const text = parseProponentReply(result.value?.text);
    // Validação ANTES de gastar avaliação: formato exigido, rótulos válidos,
    // idioma e contrato never-break/placeholders. Candidato inválido é
    // descartado aqui (nunca vira competidor, não consome chamada de avaliação).
    const check = validateProponentPrompt(text, restrictions, { basePrompt: currentPrompt });
    if (!check.ok) {
      console.warn(
        `[failures] candidato ${req.id} (${req.mode}) DESCARTADO antes de avaliar: ` +
          `${check.violations.map((v) => v.code).join(', ')} — ${check.violations[0]?.detail ?? ''}`,
      );
      return;
    }
    const comp = composeForConfig(text, cfg);
    const draft: CandidateDraft = {
      id: req.id,
      label: req.label,
      systemPrompt: comp.systemPrompt,
      ...(comp.promptFragment !== undefined ? { promptFragment: comp.promptFragment } : {}),
      source: FAILURES_SOURCE_ID,
      ...(input.champion ? { parentContestantId: input.champion.contestantId } : {}),
      ...(cfg.agent ? { runner: 'agent' as const } : {}),
      meta: { ...req.meta, mode: req.mode },
    };
    draftsOut.push(draft);
    pending.push({ id: req.id, lessonKeys: req.lessonKeys });
  });

  putMemory(seed, { ...memory, ...(pending.length > 0 ? { pending } : { pending: undefined }) });
  return draftsOut;
}

/** Fonte `failures`: candidatos cirúrgicos por grupo + 1 reescrita ampla. */
export const failuresSource: CandidateSource = {
  id: FAILURES_SOURCE_ID,
  propose: proposeFailures,
};
