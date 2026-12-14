// P1 — FONTE `demos`: EXEMPLOS REAIS OTIMIZADOS.
//
// Em vez de anexar exemplos por regra fixa (a técnica `fewshot` de hoje pega os
// mais curtos do pool rotulado), esta fonte procura o CONJUNTO de exemplos reais
// que mais melhora a métrica:
//
//   • RESERVATÓRIO: no máximo 10% dos cenários de SELEÇÃO (mínimo 5), sorteado
//     UMA VEZ por sessão com estratificação por rótulo e por fatia
//     (`dimensionTags`, senão `tier` — a mesma chave de `scenarioSliceKey`).
//     Todos os candidatos tiram seus conjuntos dele; por isso o número de
//     cenários que saem da avaliação (leave-demos-out, IMPL-061) nunca passa do
//     tamanho do reservatório — mesmo somando o bloco que o campeão já trazia
//     (o reservatório é o MESMO em todas as iterações da sessão).
//   • TRÊS ESTRATÉGIAS divididas nas vagas da iteração (`slots`):
//       `sorteio`         — sorteio estratificado dentro do reservatório;
//       `acertos`         — só itens que o campeão acertou na run anterior;
//       `acertos+erro`    — o mesmo, mais 1 item que o campeão errou (com a
//                           resposta certa do conjunto rotulado).
//     Sem campeão/run anterior (iteração 0) as duas últimas degradam para
//     `sorteio` — não há como saber acerto/erro ainda.
//   • MONTAGEM: cada candidato é o prompt do CAMPEÃO (ou a base, na iteração 0)
//     + um bloco de 3 a 5 exemplos montado pelas MESMAS funções da técnica
//     `fewshot`: `selectFewShotDemos` + `applyFewShotDemos` (logo o teto
//     `FEWSHOT_MAX_CHARS` e o formato `<exemplos_reais>` são os existentes).
//   • VAZAMENTO: o pool rotulado vem do trainer (`labeledScenarios`), que já
//     exclui o holdout e itens sem âncora humana. Na iteração 0 com lista
//     exata e holdout forte o trainer ainda não entrega o pool (os cenários
//     congelam depois da run 0); a fonte recalcula o MESMO split determinístico
//     (`splitHoldout` — fonte única) e usa só a fatia de TREINO. O holdout
//     nunca vira exemplo, e a exclusão do treinador (`selectionSplitView` →
//     `demoQuestionsOf`) tira a pergunta-exemplo da seleção de TODOS.
//   • RACIOCÍNIO: quando a fonte vem de perfil (não está listada em
//     `training.candidates.sources`) e o competidor roda com esforço diferente
//     de `off` (`targetReasoningActive`/`modelCaps`), a fonte fica de fora e o
//     plano avisa. Listar `demos` explicitamente em `training.candidates.sources`
//     força.
//   • DETERMINISMO: reservatório e conjuntos derivam de `input.seed` (seed da
//     sessão) — mesma seed, mesmos exemplos; o reservatório NÃO depende da
//     iteração.
//   • CONTROLE: quando `techniques` não está na lista explícita de fontes, esta
//     fonte devolve também a régua (`original` na iteração 0 / `carry` nas
//     demais) — sem ela `pickWinner` promove sem comparação. A régua sai com
//     `source: ''` (não grava `candidateSource`), como o controle da
//     `techniques`. Com `['techniques', 'demos']` o controle é da `techniques`;
//     com `['demos', 'failures']` é desta fonte (a primeira não-`techniques`).
//
// A costura `CandidateSource` (F4) é o que faz tudo isso valer sem editar o
// trainer: os candidatos têm `source: 'demos'` e `meta` com a estratégia e os
// ids dos exemplos; a origem vira `Contestant.candidateSource`/
// `Contestant.candidateMeta`.

import { HOLDOUT_RATIO_DEFAULT, splitHoldout } from '../../../holdout.js';
import {
  FEWSHOT_MAX_DEMOS,
  FEWSHOT_MIN_DEMOS,
  applyFewShotDemos,
  fewShotDemosOf,
  selectFewShotDemos,
  targetReasoningActive,
  type FewShotDemo,
  type LabeledScenario,
  type TargetModelInfo,
} from '../../../techniques.js';
import {
  fewShotDemosFit,
  humanReferenceIndex,
  questionKey,
  trainingLabeledPool,
} from '../../trainingPolicy.js';
import { mulberry32, seedFromId } from '../../duelCore.js';
import { composePrompt, targetFragment } from '../../promptGroup.js';
import { scenarioLabelKey, scenarioSliceKey } from '../../scenarioSample.js';
import type { CandidateChampion, CandidateDraft, CandidateSource, CandidateSourceInput } from '../types.js';
import type { ReasoningLevel, RunRecord, StageRecord, StageSpec, TrainingConfig, Verdict } from '../../../types.js';

/** Id registrado da fonte (`training.candidates.sources`). */
export const DEMOS_SOURCE_ID = 'demos';

/** Fração máxima dos cenários de seleção que o reservatório pode consumir. */
export const DEMOS_RESERVOIR_MAX_FRACTION = 0.1;
/** Piso do reservatório — o mesmo piso de 5 demos da técnica `fewshot`. */
export const DEMOS_RESERVOIR_MIN = 5;

/**
 * Estratégias da fonte, na ordem em que são distribuídas nas vagas. Os ids são
 * gravados em `candidateMeta.strategy` (e a estratégia pedida/efetiva fica no
 * plano); `acertos`/`acertos+erro` degradam para `sorteio` quando não há
 * campeão/run anterior ou itens suficientes.
 */
export const DEMOS_STRATEGY_IDS = ['sorteio', 'acertos', 'acertos+erro'] as const;
export type DemosStrategy = (typeof DEMOS_STRATEGY_IDS)[number];

/** Estratégia registrada no controle da fonte (`original`/`carry`). */
export const DEMOS_CONTROL_STRATEGY = 'controle' as const;

/** Motivo pelo qual a fonte não devolveu candidatos (vai para o plano). */
export type DemosPlanReason =
  | 'reasoning-active'
  | 'slots-zero'
  | 'no-selection'
  | 'fewshot-fit'
  | 'no-labeled-pool'
  | 'insufficient-demos'
  | 'no-valid-candidate';

/** Resultado da trava de ativação (perfil de rigor × raciocínio × lista explícita). */
export interface DemosSourceGate {
  /** A fonte pode propor? (false = desligada pela trava de raciocínio). */
  enabled: boolean;
  /** `demos` está listado explicitamente em `training.candidates.sources`. */
  explicit: boolean;
  /** `demos` listado explicitamente apesar de raciocínio ativo (força). */
  forced: boolean;
  /** A fonte veio de perfil/seletor (não listada pelo usuário). */
  profileDriven: boolean;
  /** O competidor roda em modo de raciocínio (`targetReasoningActive`). */
  reasoningActive: boolean;
  /** Esforço do competidor configurado (quando explícito). */
  reasoningLevel?: ReasoningLevel;
  /** Motivo/degradê quando desligada. */
  reason?: 'reasoning-active';
  /** Aviso PT-BR para o plano/log (desligada ou forçada). */
  warning?: string;
}

/** Um candidato planejado (resumo auditável; o prompt montado fica em `propose`). */
export interface DemosCandidatePlan {
  strategy: DemosStrategy;
  /** Estratégia pedida pela divisão das vagas (pode degradar para `sorteio`). */
  strategyRequested: DemosStrategy;
  /** Ids dos exemplos EFETIVAMENTE no bloco `<exemplos_reais>` (após teto/troca). */
  exampleIds: string[];
  /** Ids do subconjunto sorteado ANTES de `selectFewShotDemos` (auditoria/truncagem). */
  requestedExampleIds: string[];
  /** Item que o campeão errou (só na estratégia `acertos+erro`). */
  failedExampleId?: string;
  label: string;
}

/** Estrato do reservatório (para o plano mostrar a estratificação por rótulo × fatia). */
export interface DemosReservoirStratum {
  key: string;
  label: string;
  slice: string;
  population: number;
  selected: number;
}

/**
 * Plano da fonte para uma iteração/sessão. É o que a E1 (planejador de rigor)
 * deve mostrar: `reservoirSize` e `removedFromSelection` dizem quantos cenários
 * saem da avaliação; `warning`/`reason` explicam a fonte desligada.
 */
export interface DemosSourcePlan {
  source: typeof DEMOS_SOURCE_ID;
  /** true = a fonte devolve candidatos nesta iteração. */
  enabled: boolean;
  explicit: boolean;
  forced: boolean;
  profileDriven: boolean;
  reasoningActive: boolean;
  reasoningLevel?: ReasoningLevel;
  reason?: DemosPlanReason;
  warning?: string;
  /** Cenários de SELEÇÃO considerados (treino pinado; na iteração 0, split de treino). */
  selectionScenarios: number;
  /** Teto do reservatório: ≤ 10% da seleção, mínimo 5 (limitado ao pool rotulado). */
  reservoirSize: number;
  /** Ids dos exemplos no reservatório sorteado uma vez por sessão. */
  reservoirIds: string[];
  reservoirStrata: DemosReservoirStratum[];
  /**
   * Quantos cenários de seleção saem da avaliação (leave-demos-out) por causa
   * dos exemplos usados nesta iteração — nunca passa do reservatório.
   */
  removedFromSelection: number;
  candidates: DemosCandidatePlan[];
}

/** Cenário elegível a exemplo, já com id estável (`e<índice na seleção>`). */
interface DemoEntry {
  id: string;
  question: string;
  response?: string;
  label?: string;
  labelKey: string;
  sliceKey: string;
  stratumKey: string;
  /** Índice do cenário na lista de seleção (quando reconhecido). */
  selectionIndex?: number;
}

type ChampionCorrectness = 'correct' | 'wrong' | 'unknown';

interface SelectionResolution {
  specs: StageSpec[];
  source: 'pinned' | 'exact' | 'none';
}

interface InternalCandidate extends DemosCandidatePlan {
  label: string;
  prompt: string;
  promptFragment?: string;
}

// ---------------------------------------------------------------------------
// Ativação / trava de raciocínio
// ---------------------------------------------------------------------------

/**
 * Trava de ativação da fonte. O perfil de rigor liga a fonte por seletor (ela
 * NÃO precisa estar em `training.candidates.sources`); nesse caso, com o
 * competidor em modo de raciocínio (`targetReasoningActive`: esforço ≠ `off`,
 * `reasoning.mandatory` do catálogo ou default do provedor), os exemplos tendem
 * a degradar — a fonte fica de fora com o motivo. Listar `demos` explicitamente
 * em `training.candidates.sources` força.
 */
export function demosSourceGate(
  config: TrainingConfig,
  opts: { targetModel?: TargetModelInfo } = {},
): DemosSourceGate {
  const explicit = Array.isArray(config.candidates?.sources) && config.candidates.sources.includes(DEMOS_SOURCE_ID);
  const level = config.reasoning?.competitor;
  const reasoningActive = targetReasoningActive({
    modelId: config.contestantModelId ?? '',
    ...(level !== undefined ? { thinkLevel: level } : {}),
    ...(opts.targetModel ? { catalogModel: opts.targetModel } : {}),
  });
  const levelTxt = level !== undefined ? ` (esforço "${level}")` : '';
  const base = {
    explicit,
    profileDriven: !explicit,
    reasoningActive,
    ...(level !== undefined ? { reasoningLevel: level } : {}),
  };
  if (reasoningActive && !explicit) {
    return {
      ...base,
      enabled: false,
      forced: false,
      reason: 'reasoning-active',
      warning:
        `fonte "${DEMOS_SOURCE_ID}" desligada: o competidor roda com raciocínio ativo${levelTxt} e demos veio de perfil ` +
        `(não de training.candidates.sources); liste "${DEMOS_SOURCE_ID}" explicitamente em training.candidates.sources para forçar.`,
    };
  }
  if (reasoningActive && explicit) {
    return {
      ...base,
      enabled: true,
      forced: true,
      warning:
        `fonte "${DEMOS_SOURCE_ID}" forçada por training.candidates.sources apesar de raciocínio ativo${levelTxt}: ` +
        'os exemplos podem piorar o resultado neste modelo.',
    };
  }
  return { ...base, enabled: true, forced: false };
}

// ---------------------------------------------------------------------------
// Cenários de seleção, pool rotulado e reservatório
// ---------------------------------------------------------------------------

/** Lista EXATA de cenários da config (a mesma regra do `labeledIt0` do trainer). */
function exactConfigScenarios(config: TrainingConfig): StageSpec[] | undefined {
  if (config.customStages?.length) return config.customStages;
  if ((config.scenarioSeed?.length ?? 0) >= config.stages) return config.scenarioSeed;
  return undefined;
}

/**
 * Cenários de SELEÇÃO desta iteração:
 *   • i>0: `trainScenarios` (já pinados pelo trainer, holdout fora);
 *   • i=0 / chamada direta: a lista exata da config, com o MESMO `splitHoldout`
 *     determinístico do trainer — só a fatia de TREINO entra. (Na iteração 0
 *     com holdout forte o trainer não entrega `labeledScenarios`, então a fonte
 *     refaz esse split em vez de ficar de fora: o holdout nunca vira exemplo.)
 */
function resolveSelection(input: CandidateSourceInput): SelectionResolution {
  if (input.trainScenarios.length > 0) return { specs: input.trainScenarios, source: 'pinned' };
  const exact = exactConfigScenarios(input.config);
  if (exact && exact.length > 0) {
    const ratio = input.config.holdoutRatio ?? HOLDOUT_RATIO_DEFAULT;
    return { specs: splitHoldout(exact, ratio).train, source: 'exact' };
  }
  return { specs: [], source: 'none' };
}

/** Pool rotulado de TREINO: o do trainer quando veio; senão, a mesma fonte única. */
function resolveLabeled(input: CandidateSourceInput, selection: SelectionResolution): LabeledScenario[] {
  if (input.labeledScenarios.length > 0) return input.labeledScenarios;
  if (selection.specs.length === 0) return [];
  // `humanReferenceIndex` + `trainingLabeledPool` são as MESMAS funções do
  // trainer (linhas do `labeledIt0`): a âncora humana e o fewShotDemosFit não
  // mudam de regra aqui.
  const humanRefs = humanReferenceIndex(input.config.customStages, input.config.scenarioSeed);
  return trainingLabeledPool(selection.specs, humanRefs);
}

/** Teto do reservatório: ≤ 10% dos cenários de seleção, mínimo 5, limitado ao disponível. */
export function demosReservoirSize(selectionScenarios: number): number {
  const n = Math.max(0, Math.floor(Number.isFinite(selectionScenarios) ? selectionScenarios : 0));
  if (n === 0) return 0;
  // +1e-9 evita o erro de ponto flutuante em 70×0,1 = 7,000000000000001.
  const teto = Math.floor(n * DEMOS_RESERVOIR_MAX_FRACTION + 1e-9);
  return Math.min(n, Math.max(DEMOS_RESERVOIR_MIN, teto));
}

/** Constrói as entradas elegíveis (só itens com pergunta + resposta/rótulo). */
function buildEntries(
  selection: SelectionResolution,
  labeled: readonly LabeledScenario[],
): DemoEntry[] {
  const byKey = new Map<string, { spec: StageSpec; index: number }>();
  selection.specs.forEach((spec, index) => {
    const key = questionKey(spec.question);
    if (!byKey.has(key)) byKey.set(key, { spec, index });
  });
  const usados = new Set<string>();
  const out: DemoEntry[] = [];
  labeled.forEach((item, i) => {
    const question = item?.question?.trim();
    const response = item?.response?.trim();
    const label = item?.label?.trim();
    if (!question || (!response && !label)) return;
    const found = byKey.get(questionKey(question));
    let index = found?.index ?? i;
    let id = `e${index}`;
    // Duas linhas com a mesma pergunta (raro): id seguinte livre, sem colidir.
    while (usados.has(id)) {
      index += 1;
      id = `e${index}`;
    }
    usados.add(id);
    const labelKey = scenarioLabelKey({ expected: label });
    const sliceKey = scenarioSliceKey({
      ...(found?.spec.dimensionTags !== undefined ? { dimensionTags: found.spec.dimensionTags } : {}),
      ...(found?.spec.tier !== undefined ? { tier: found.spec.tier } : {}),
    });
    out.push({
      id,
      question,
      ...(response ? { response } : {}),
      ...(label ? { label } : {}),
      labelKey,
      sliceKey,
      stratumKey: `${labelKey}\u0000${sliceKey}`,
      ...(found ? { selectionIndex: found.index } : {}),
    });
  });
  return out;
}

function shuffleSeeded<T>(items: readonly T[], key: string): T[] {
  const out = [...items];
  const rng = mulberry32(seedFromId(key));
  for (let i = out.length - 1; i > 0; i -= 1) {
    const j = Math.floor(rng() * (i + 1));
    [out[i], out[j]] = [out[j]!, out[i]!];
  }
  return out;
}

/** Alocação Hamilton (maiores restos) + sorteio por estrato — mesma regra da D2. */
function stratifiedPick<T>(
  items: readonly T[],
  k: number,
  stratumOf: (item: T) => string,
  key: string,
): { picked: T[]; strata: { key: string; population: number; selected: number }[] } {
  const want = Math.max(0, Math.min(Math.floor(k), items.length));
  if (want === 0) return { picked: [], strata: [] };
  const grupos = new Map<string, T[]>();
  for (const item of items) {
    const s = stratumOf(item);
    const g = grupos.get(s);
    if (g) g.push(item);
    else grupos.set(s, [item]);
  }
  const chaves = [...grupos.keys()].sort();
  const total = items.length;
  const cotas = new Map<string, number>();
  const restos: { key: string; resto: number; n: number }[] = [];
  let atribuidos = 0;
  for (const kk of chaves) {
    const n = grupos.get(kk)!.length;
    const exato = (want * n) / total;
    const base = Math.floor(exato);
    cotas.set(kk, base);
    atribuidos += base;
    restos.push({ key: kk, resto: exato - base, n });
  }
  let sobra = want - atribuidos;
  restos.sort((a, b) => (b.resto !== a.resto ? b.resto - a.resto : a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  for (let i = 0; sobra > 0 && i < restos.length; i += 1) {
    const r = restos[i]!;
    const q = cotas.get(r.key) ?? 0;
    if (q < r.n) {
      cotas.set(r.key, q + 1);
      sobra -= 1;
    }
  }
  if (sobra > 0) {
    for (const kk of chaves) {
      while (sobra > 0 && (cotas.get(kk) ?? 0) < grupos.get(kk)!.length) {
        cotas.set(kk, (cotas.get(kk) ?? 0) + 1);
        sobra -= 1;
      }
    }
  }
  const escolhidos: T[] = [];
  const strata: { key: string; population: number; selected: number }[] = [];
  for (const kk of chaves) {
    const g = grupos.get(kk)!;
    const q = cotas.get(kk) ?? 0;
    const embaralhado = shuffleSeeded(g, `${key}\u0000${kk}`);
    escolhidos.push(...embaralhado.slice(0, q));
    strata.push({ key: kk, population: g.length, selected: q });
  }
  return { picked: shuffleSeeded(escolhidos, `${key}\u0000selecao`), strata };
}

/**
 * Reservatório da sessão (seed + pool): NÃO depende da iteração. Mesma seed e
 * mesmo pool de treino ⇒ mesmos ids e mesma ordem; por isso o reservatório é
 * "sorteado uma vez por sessão".
 */
function buildReservoir(
  entries: readonly DemoEntry[],
  reservoirSize: number,
  seed: number,
): { reservoir: DemoEntry[]; strata: { key: string; population: number; selected: number }[] } {
  const { picked, strata } = stratifiedPick(
    entries,
    reservoirSize,
    (e) => e.stratumKey,
    `${seed}|demos|reservatorio`,
  );
  return { reservoir: picked, strata };
}

// ---------------------------------------------------------------------------
// Acerto/erro do campeão na run anterior
// ---------------------------------------------------------------------------

function findChampionInRun(run: RunRecord, champion: CandidateChampion): string | undefined {
  if (run.contestants.some((c) => c.id === champion.contestantId)) return champion.contestantId;
  // Com paciência, o campeão anterior roda como `carry` (ou `original` na 0) e
  // o `champion.contestantId` pode apontar para o id da iteração em que foi
  // promovido. O prompt é a identidade estável entre as iterações.
  const mesmoPrompt = run.contestants.find(
    (c) => (c.promptFragment ?? c.systemPrompt ?? '') === champion.systemPrompt,
  );
  if (mesmoPrompt) return mesmoPrompt.id;
  return undefined;
}

/** Veredito do campeão por pergunta-exemplo: `resolve` = acertou; resto = errou. */
function championCorrectness(
  input: CandidateSourceInput,
  entries: readonly DemoEntry[],
): Map<string, ChampionCorrectness> {
  const out = new Map<string, ChampionCorrectness>();
  const run = input.previousRun;
  const champion = input.champion;
  if (!run || !champion) return out;
  const championId = findChampionInRun(run, champion);
  if (!championId) return out;
  const porPergunta = new Map<string, StageRecord>();
  for (const stage of run.stages) {
    const spec = stage.spec;
    if (spec?.question) porPergunta.set(questionKey(spec.question), stage);
  }
  for (const entry of entries) {
    const stage = porPergunta.get(questionKey(entry.question));
    if (!stage || stage.incomplete) continue;
    const verdict: Verdict | undefined =
      stage.referenceJudge?.verdictByContestant?.[championId] ??
      stage.judge?.verdictByContestant?.[championId];
    if (verdict === undefined) continue;
    out.set(entry.id, verdict === 'resolve' ? 'correct' : 'wrong');
  }
  return out;
}

// ---------------------------------------------------------------------------
// Montagem dos candidatos (mesmas funções da técnica `fewshot`)
// ---------------------------------------------------------------------------

function toLabeled(entry: DemoEntry): LabeledScenario {
  return {
    question: entry.question,
    ...(entry.response ? { response: entry.response } : {}),
    ...(entry.label ? { label: entry.label } : {}),
  };
}

function entryLength(entry: DemoEntry): number {
  return entry.question.length + (entry.response?.length ?? 0);
}

interface StrategyPick {
  strategy: DemosStrategy;
  entries: DemoEntry[];
  failedExampleId?: string;
}

/**
 * Sorteia o subconjunto de exemplos de UMA estratégia. `acertos`/`acertos+erro`
 * degradam para `sorteio` quando não há campeão/run anterior ou itens
 * suficientes — a estratégia EFETIVA é a que vai para o meta.
 */
function pickStrategy(
  requested: DemosStrategy,
  k: number,
  reservoir: readonly DemoEntry[],
  correctness: ReadonlyMap<string, ChampionCorrectness>,
  key: string,
): StrategyPick | undefined {
  const sortear = (degradeKey: string): StrategyPick | undefined => {
    const picked = stratifiedPick(
      reservoir,
      Math.min(k, reservoir.length),
      (e) => e.stratumKey,
      `${key}|${degradeKey}`,
    ).picked;
    return picked.length >= FEWSHOT_MIN_DEMOS ? { strategy: 'sorteio', entries: picked } : undefined;
  };

  if (requested === 'sorteio') return sortear('sorteio');

  const correct = reservoir.filter((e) => correctness.get(e.id) === 'correct');

  if (requested === 'acertos') {
    if (correct.length >= FEWSHOT_MIN_DEMOS) {
      const picked = stratifiedPick(
        correct,
        Math.min(k, correct.length),
        (e) => e.stratumKey,
        `${key}|acertos`,
      ).picked;
      if (picked.length >= FEWSHOT_MIN_DEMOS) return { strategy: 'acertos', entries: picked };
    }
    return sortear('sorteio-degrade');
  }

  // `acertos+erro`: 1 item que o campeão errou (com a resposta certa do pool) +
  // os demais acertos. Escolhe o erro mais curto (menos chance de o teto de
  // chars do `selectFewShotDemos` descartá-lo); empate resolvido pela seed.
  const wrong = reservoir.filter((e) => correctness.get(e.id) === 'wrong');
  if (wrong.length > 0 && correct.length >= FEWSHOT_MIN_DEMOS - 1) {
    const kk = Math.min(Math.max(k, FEWSHOT_MIN_DEMOS), correct.length + 1);
    const embaralhados = shuffleSeeded(wrong, `${key}|erro`);
    const failure = [...embaralhados].sort((a, b) => entryLength(a) - entryLength(b))[0]!;
    const acertos = stratifiedPick(
      correct,
      kk - 1,
      (e) => e.stratumKey,
      `${key}|acertos+erro`,
    ).picked;
    const entries = [failure, ...acertos];
    if (entries.length >= FEWSHOT_MIN_DEMOS) {
      return { strategy: 'acertos+erro', entries, failedExampleId: failure.id };
    }
  }
  return sortear('sorteio-degrade');
}

function baseFragmentFor(input: CandidateSourceInput): string {
  const champ = input.champion?.systemPrompt;
  if (champ !== undefined && champ.length > 0) return champ;
  if (input.basePrompt !== undefined && input.basePrompt.length > 0) return input.basePrompt;
  if (input.config.promptGroup) {
    const alvo = targetFragment(input.config.promptGroup, input.config.promptId);
    if (alvo?.text) return alvo.text;
  }
  return input.config.basePrompt ?? '';
}

function originalFragmentFor(input: CandidateSourceInput): string {
  if (input.config.promptGroup) {
    const alvo = targetFragment(input.config.promptGroup, input.config.promptId);
    if (alvo?.text) return alvo.text;
  }
  return input.basePrompt ?? input.config.basePrompt ?? '';
}

/** Compõe o prompt multi-prompt quando há grupo; devolve também o fragmento. */
function composeFor(
  config: TrainingConfig,
  fragment: string,
): { systemPrompt: string; promptFragment?: string } {
  if (config.promptGroup) {
    return {
      systemPrompt: composePrompt(config.promptGroup, config.promptId, fragment),
      promptFragment: fragment,
    };
  }
  return { systemPrompt: fragment };
}

/** A fonte devolve a régua? Só quando `techniques` não está na lista explícita. */
function demosOwnsControl(config: TrainingConfig): boolean {
  const src = config.candidates?.sources;
  if (!Array.isArray(src) || src.length === 0) return true; // perfil/seletor sem lista explícita
  if (src.includes('techniques')) return false;
  const naoTechniques = src.filter((s) => s !== 'techniques');
  return naoTechniques.length === 0 || naoTechniques[0] === DEMOS_SOURCE_ID;
}

/** Controle da iteração (`original` na 0, `carry` depois) — sai com `source: ''`. */
function buildControl(input: CandidateSourceInput, ownsControl: boolean): CandidateDraft | undefined {
  if (!ownsControl) return undefined;
  if (input.iteration === 0) {
    if (!input.includeOriginal) return undefined;
    const frag = originalFragmentFor(input);
    if (!frag.trim()) return undefined;
    return {
      id: 'original',
      label: 'Original (controle)',
      ...composeFor(input.config, frag),
      isOriginal: true,
      // `source: ''` (falsy) => `contestantsFromDrafts` não grava candidateSource:
      // a régua não é um candidato da fonte (mesmo contrato da `techniques`).
      source: '',
    };
  }
  const champ = input.champion;
  if (!champ || !champ.systemPrompt.trim()) return undefined;
  return {
    id: 'carry',
    label: `Melhor it.${input.iteration}`,
    ...composeFor(input.config, champ.systemPrompt),
    parentContestantId: champ.contestantId,
    source: '',
  };
}

interface ComputedDemos {
  plan: DemosSourcePlan;
  drafts: CandidateDraft[];
}

function basePlan(gate: DemosSourceGate): DemosSourcePlan {
  return {
    source: DEMOS_SOURCE_ID,
    enabled: false,
    explicit: gate.explicit,
    forced: gate.forced,
    profileDriven: gate.profileDriven,
    reasoningActive: gate.reasoningActive,
    ...(gate.reasoningLevel !== undefined ? { reasoningLevel: gate.reasoningLevel } : {}),
    ...(gate.reason !== undefined ? { reason: gate.reason } : {}),
    ...(gate.warning !== undefined ? { warning: gate.warning } : {}),
    selectionScenarios: 0,
    reservoirSize: 0,
    reservoirIds: [],
    reservoirStrata: [],
    removedFromSelection: 0,
    candidates: [],
  };
}

/**
 * Núcleo único de `planDemosSource`/`propose`: mesma decisão, mesmos números e
 * mesmos conjuntos nos dois caminhos.
 */
function computeDemos(input: CandidateSourceInput): ComputedDemos {
  const gate = demosSourceGate(input.config, input.targetModel ? { targetModel: input.targetModel } : {});
  const plan = basePlan(gate);
  if (!gate.enabled) return { plan, drafts: [] };

  const slots = Math.max(0, Math.floor(input.slots));
  if (slots === 0) {
    return { plan: { ...plan, reason: 'slots-zero', warning: 'fonte "demos" sem vagas nesta iteração (slots=0).' }, drafts: [] };
  }

  const selection = resolveSelection(input);
  const labeled = resolveLabeled(input, selection);
  const selectionScenarios = selection.specs.length > 0 ? selection.specs.length : labeled.length;
  plan.selectionScenarios = selectionScenarios;

  if (selectionScenarios === 0) {
    return {
      plan: {
        ...plan,
        reason: 'no-selection',
        warning: 'fonte "demos" sem cenários de seleção disponíveis (lista exata/pinada ausente): nenhum candidato.',
      },
      drafts: [],
    };
  }
  if (!fewShotDemosFit(selectionScenarios)) {
    return {
      plan: {
        ...plan,
        reason: 'fewshot-fit',
        warning:
          `fonte "demos" sem candidatos: seleção com ${selectionScenarios} cenário(s) não comporta demos ` +
          `(fewShotDemosFit: seleção − ${FEWSHOT_MAX_DEMOS} precisa ficar acima do piso recomendado do gate).`,
      },
      drafts: [],
    };
  }

  const entries = buildEntries(selection, labeled);
  if (entries.length === 0) {
    return {
      plan: {
        ...plan,
        reason: 'no-labeled-pool',
        warning:
          'fonte "demos" sem candidatos: nenhum cenário rotulado de TREINO disponível para exemplos ' +
          '(âncora humana ausente ou holdout ainda não congelado).',
      },
      drafts: [],
    };
  }
  if (entries.length < FEWSHOT_MIN_DEMOS) {
    return {
      plan: {
        ...plan,
        reason: 'insufficient-demos',
        warning: `fonte "demos" sem candidatos: só ${entries.length} exemplo(s) rotulado(s) (< ${FEWSHOT_MIN_DEMOS}).`,
      },
      drafts: [],
    };
  }

  const reservoirSize = demosReservoirSize(selectionScenarios);
  const { reservoir, strata } = buildReservoir(entries, reservoirSize, input.seed);
  const entryById = new Map(entries.map((e) => [e.id, e]));
  plan.reservoirSize = reservoir.length;
  plan.reservoirIds = reservoir.map((e) => e.id);
  plan.reservoirStrata = strata.map((s) => {
    const [label, slice] = s.key.split('\u0000');
    return { key: s.key, label: label ?? '', slice: slice ?? '', population: s.population, selected: s.selected };
  });
  if (reservoir.length < FEWSHOT_MIN_DEMOS) {
    return {
      plan: {
        ...plan,
        reason: 'insufficient-demos',
        warning: `fonte "demos" sem candidatos: reservatório com ${reservoir.length} exemplo(s) (< ${FEWSHOT_MIN_DEMOS}).`,
      },
      drafts: [],
    };
  }

  const correctness = championCorrectness(input, entries);
  const baseFragment = baseFragmentFor(input);
  const internal: InternalCandidate[] = [];
  const seenPrompts = new Set<string>();

  for (let s = 0; s < slots; s += 1) {
    const strategyRequested = DEMOS_STRATEGY_IDS[s % DEMOS_STRATEGY_IDS.length]!;
    // 3..5 exemplos por candidato, variando por vaga e por iteração (mesma seed
    // ⇒ mesma escolha); o teto de chars pode reduzir o bloco efetivo.
    const kRequested =
      FEWSHOT_MIN_DEMOS +
      ((Math.max(0, input.iteration) + s) % (FEWSHOT_MAX_DEMOS - FEWSHOT_MIN_DEMOS + 1));
    const key = `${input.seed}|demos|${input.iteration}|${s}|${strategyRequested}`;
    const pick = pickStrategy(strategyRequested, kRequested, reservoir, correctness, key);
    if (!pick) continue;

    const labeledSubset = pick.entries.map(toLabeled);
    const demos: FewShotDemo[] = selectFewShotDemos(labeledSubset);
    if (demos.length < FEWSHOT_MIN_DEMOS) continue;

    // Mapeia as demos EFETIVAS de volta para os ids do reservatório (o
    // `selectFewShotDemos` pode reordenar/truncar por rótulo e por chars).
    const questionToEntry = new Map(pick.entries.map((e) => [questionKey(e.question), e]));
    const actualEntries: DemoEntry[] = [];
    for (const demo of demos) {
      const e = questionToEntry.get(questionKey(demo.question));
      if (e) actualEntries.push(e);
    }
    if (actualEntries.length < FEWSHOT_MIN_DEMOS) continue;

    let strategy: DemosStrategy = pick.strategy;
    let failedExampleId = pick.failedExampleId;
    if (strategy === 'acertos+erro') {
      if (!failedExampleId || !actualEntries.some((e) => e.id === failedExampleId)) {
        // O teto de chars/eixo de rótulo descartou o erro: a estratégia vira a
        // dos acertos (ou sorteio, se sobrou item sem acerto conhecido).
        const allCorrect = actualEntries.every((e) => correctness.get(e.id) === 'correct');
        strategy = allCorrect ? 'acertos' : 'sorteio';
        failedExampleId = undefined;
      }
    }

    const fragmentComDemos = applyFewShotDemos(baseFragment, demos);
    const composed = composeFor(input.config, fragmentComDemos);
    if (seenPrompts.has(composed.systemPrompt)) continue; // não paga duas vezes o mesmo prompt
    seenPrompts.add(composed.systemPrompt);

    const label = `Demos (${strategy}) #${s + 1}`;
    const candidate: InternalCandidate = {
      strategy,
      strategyRequested,
      exampleIds: actualEntries.map((e) => e.id),
      requestedExampleIds: pick.entries.map((e) => e.id),
      ...(failedExampleId ? { failedExampleId } : {}),
      label,
      prompt: composed.systemPrompt,
      ...(composed.promptFragment !== undefined ? { promptFragment: composed.promptFragment } : {}),
    };
    internal.push(candidate);
  }

  if (internal.length === 0) {
    return {
      plan: {
        ...plan,
        reason: 'no-valid-candidate',
        warning:
          'fonte "demos" sem candidatos válidos: os exemplos sorteados não formaram um bloco de ' +
          `${FEWSHOT_MIN_DEMOS}–${FEWSHOT_MAX_DEMOS} demos dentro do teto de chars.`,
      },
      drafts: [],
    };
  }

  // Cenários que saem da avaliação = perguntas-exemplo efetivamente usadas.
  const selectionKeys = new Set(selection.specs.map((s) => questionKey(s.question)));
  const usedQuestions = new Set<string>();
  for (const c of internal) {
    for (const id of c.exampleIds) {
      const e = entryById.get(id);
      if (e) usedQuestions.add(questionKey(e.question));
    }
  }
  // A régua `carry` mantém o prompt do campeão, que pode já trazer o bloco
  // `<exemplos_reais>` da iteração anterior: essas perguntas também saem da
  // seleção (leave-demos-out para TODOS). Na sessão `demos` o reservatório é o
  // mesmo, então a união continua ≤ reservatório.
  for (const demo of fewShotDemosOf(input.champion?.systemPrompt ?? '')) {
    usedQuestions.add(questionKey(demo.question));
  }
  const removedFromSelection =
    selectionKeys.size > 0 ? [...usedQuestions].filter((q) => selectionKeys.has(q)).length : usedQuestions.size;

  const drafts: CandidateDraft[] = [];
  const control = buildControl(input, demosOwnsControl(input.config));
  if (control) drafts.push(control);
  for (const c of internal) {
    drafts.push({
      label: c.label,
      systemPrompt: c.prompt,
      ...(c.promptFragment !== undefined ? { promptFragment: c.promptFragment } : {}),
      ...(input.champion ? { parentContestantId: input.champion.contestantId } : {}),
      source: DEMOS_SOURCE_ID,
      meta: {
        source: DEMOS_SOURCE_ID,
        strategy: c.strategy,
        strategyRequested: c.strategyRequested,
        exampleIds: c.exampleIds,
        requestedExampleIds: c.requestedExampleIds,
        ...(c.failedExampleId ? { failedExampleId: c.failedExampleId } : {}),
        reservoirSize: reservoir.length,
        removedFromSelection,
      },
    });
  }

  return {
    plan: {
      ...plan,
      enabled: true,
      removedFromSelection,
      candidates: internal.map((c) => ({
        strategy: c.strategy,
        strategyRequested: c.strategyRequested,
        exampleIds: c.exampleIds,
        requestedExampleIds: c.requestedExampleIds,
        ...(c.failedExampleId ? { failedExampleId: c.failedExampleId } : {}),
        label: c.label,
      })),
    },
    drafts,
  };
}

/**
 * Plano da fonte (puro, sem efeito colateral): o que a E1/`--dry-run` mostra —
 * reservatório (tamanho e ids), estratégias por vaga, cenários retirados da
 * avaliação e motivo quando a fonte fica de fora. NÃO emite aviso: quem chama
 * decide exibir o `warning`.
 */
export function planDemosSource(input: CandidateSourceInput): DemosSourcePlan {
  return computeDemos(input).plan;
}

/**
 * Fonte `demos`. Devolve até `slots` candidatos (um por vaga, estratégia
 * ciclada) — campeão/base + bloco de 3–5 exemplos reais — e, quando a
 * `techniques` não está na lista explícita, a régua (`original`/`carry`) com
 * `source: ''`. Sem candidatos (trava de raciocínio, seleção pequena, sem pool)
 * devolve `[]` e avisa no stderr (o motivo também está em `planDemosSource`).
 */
export const demosSource: CandidateSource = {
  id: DEMOS_SOURCE_ID,
  async propose(input: CandidateSourceInput): Promise<CandidateDraft[]> {
    const { plan, drafts } = computeDemos(input);
    // Avisos do motor vão para o stderr (console.warn); stdout do CLI é payload.
    if (plan.warning && (!plan.enabled || plan.forced)) console.warn(`[demos] ${plan.warning}`);
    return drafts;
  },
};
