// Regras PURAS do formulário de Nova Run (pages/NewRun.tsx + GuidedSetup).
//
// O componente é grande e cheio de estado; o que decide O QUE a run manda
// (esforço por papel, nº de cenários, papéis separados) mora aqui, sem React,
// para ser testado direto (test/newrun-rules.test.ts) — as duas superfícies
// (guiada e completa) leem o MESMO estado e chamam as MESMAS regras.

import {
  roleConflictMessage,
  roleSeparationIssues,
  type ReasoningConfig,
  type ReasoningLevel,
  type RunMode,
  type StageSpec,
} from './api';
import { PREFERRED_JUDGES } from './arenaForm';
import type { ModelTuning } from './components/ModelSelector';
import type { ArenaConfigLibraryRef } from './engine/configFile';
import { TRAINING_DEFAULT_STAGES } from '../../src/engine/trainingPolicy.js';
// D2/W1 — teto por origem, âncora e limite da aba: FONTE ÚNICA em
// src/engine/stageCount.ts (a mesma do CLI, do schema e dos motores).
import {
  SCENARIO_COUNT_ABSOLUTE_MAX,
  SPA_STAGE_COUNT_MAX,
  STAGE_COUNT_MAX,
  arenaScenarioPlan,
  arenaStageCountIssues,
  spaTerminalConfigFile,
  spaTerminalCommand,
  stageCountMessage,
  type StageCountIssue,
} from '../../src/engine/stageCount.js';

/* ----------------------------------------------------- esforço por papel */

/** Esforço ajustado no modelo ('' / ausente = padrão do provedor, não envia). */
export function effortOfTuning(tuning: Record<string, ModelTuning>, modelId?: string): ReasoningLevel | undefined {
  const level = modelId ? tuning[modelId]?.effort : undefined;
  return level ? level : undefined;
}

/**
 * `reasoning` da run a partir do ajuste de CADA modelo no seu papel (o esforço
 * mora no modelo, não num campo global). Esforço POR PAPEL de juízo (IMPL-079):
 * o do gabarito vai em `gab` e nunca vaza para o juiz nem para o duelo — antes
 * o form mandava `judge = juiz ?? gabarito`, então gabarito 'low' puxava juiz e
 * duelo para 'low', e juiz 'minimal' + gabarito 'high' mandava o gabarito em
 * 'minimal'. Gabarito vazio = o 1º juiz escreve, e o engine cai em `judge`.
 * `duel` fica sem campo: cai em `judge` e depois no default do papel ('low').
 */
export function reasoningFromTuning(p: {
  tuning: Record<string, ModelTuning>;
  /** variation/training: o esforço do modelo sob teste vale para todas as variantes. */
  isSingle: boolean;
  contestant?: string;
  judge?: string;
  reference?: string;
  datagen?: string;
  rewriter?: string;
}): ReasoningConfig {
  const r: ReasoningConfig = {};
  const competitor = p.isSingle ? effortOfTuning(p.tuning, p.contestant) : undefined;
  if (competitor) r.competitor = competitor;
  const judge = effortOfTuning(p.tuning, p.judge);
  if (judge) r.judge = judge;
  const gab = effortOfTuning(p.tuning, p.reference);
  if (gab) r.gab = gab;
  const datagen = effortOfTuning(p.tuning, p.datagen);
  if (datagen) r.datagen = datagen;
  const rewriter = effortOfTuning(p.tuning, p.rewriter);
  if (rewriter) r.rewriter = rewriter;
  return r;
}

/* ------------------------------------------------------------- cenários */

/** Faixa aceita no nº de cenários a gerar — teto SINTÉTICO (D2, datagen). */
export const STAGES_MIN = 1;
export const STAGES_MAX = STAGE_COUNT_MAX;
/** Teto do campo quando há cenário ancorado/importado (D2: absoluto 5.000). */
export const STAGES_ANCHORED_MAX = SCENARIO_COUNT_ABSOLUTE_MAX;

/**
 * Nº de cenários EFETIVO (inteiro em 1–50, ou 1–5.000 quando o campo é
 * ancorado — D2). O input numérico aceita qualquer coisa enquanto se digita (o
 * clamp é no envio): 0, 2.5 ou 100 chegavam CRUS ao engine — 0 cenários
 * terminava a run 'inconclusive' e 2.5 virava "alvo: 2.5" no pedido ao gerador.
 * Clamp num lugar só: envio, estimativa e textos concordam. Sem `anchored`, é o
 * teto SINTÉTICO de 50 (o comportamento de sempre).
 */
export function clampStages(stages: number, opts: { anchored?: boolean } = {}): number {
  const max = opts.anchored ? STAGES_ANCHORED_MAX : STAGES_MAX;
  const n = Math.round(stages);
  if (!Number.isFinite(n)) return STAGES_MIN;
  return Math.max(STAGES_MIN, Math.min(max, n));
}

/**
 * Pendência do campo de cenários (null = ok). O clamp não corrige calado: avisa.
 * Acima do teto SINTÉTICO (50), a recusa usa a MENSAGEM DO MOTOR (D2:
 * `config.synthetic_stage_cap`) — "datagen pedindo 60" recusa com o teto do
 * sintético, não com um "1 e 50" genérico. `anchored: true` libera até 5.000
 * (lista/pacote ancorado); a âncora e o `sampling.maxScenarios` são checados
 * por `stageFormPlan` (as MESMAS funções do CLI).
 */
export function stagesProblem(stages: number, opts: { anchored?: boolean } = {}): string | null {
  const max = opts.anchored ? STAGES_ANCHORED_MAX : STAGES_MAX;
  if (Number.isInteger(stages) && !opts.anchored && stages > STAGES_MAX) {
    return stageCountMessage(arenaStageCountIssues({ stages }));
  }
  return Number.isInteger(stages) && stages >= STAGES_MIN && stages <= max
    ? null
    : `Cenários: informe um número inteiro entre ${STAGES_MIN} e ${max}.`;
}

/** Entrada do planejamento de cenários do formulário (puro, sem React). */
export interface StageFormInput {
  mode: RunMode;
  /** Valor CRU do campo "Quantos" (sem clamp). */
  stages: number;
  /** Cenários prontos: lista fixa (`customStages`) ou seed do pacote (`pack`). */
  imported: readonly StageSpec[];
  /** `true` quando `imported` é lista FIXA (etapas cruas) — o campo não vale. */
  importedFixed?: boolean;
  /** Referência à biblioteca (`scenarios.from: 'library'`): só o terminal resolve. */
  library?: ArenaConfigLibraryRef | null;
  /** `sampling.maxScenarios` vindo do arquivo (round-trip). */
  samplingMaxScenarios?: number;
  /** Teto de gasto informado (US$) — entra no comando do terminal quando existe. */
  budgetUsd?: number;
}

/** Recomendação de rodar pelo terminal (acima do limite da aba ou biblioteca). */
export interface StageTerminalRecommendation {
  /** Quantos cenários o config pede. */
  count: number;
  /** Limite medido da aba (`SPA_STAGE_COUNT_MAX`). */
  limit: number;
  /** `limit` = passou do limite da aba; `library` = a SPA não resolve biblioteca. */
  reason: 'limit' | 'library';
  /** Comando pronto (fonte única `spaTerminalCommand`). */
  command: string;
  /** Nome do arquivo que o «Exportar JSON» baixa (o `--config` do comando). */
  configFile: string;
  /** Texto curto da recomendação (PT-BR). */
  message: string;
}

/** Planejamento de cenários do formulário — lê a MESMA fonte única do CLI. */
export interface StageFormPlan {
  /** Quantos cenários a run teria (ou a biblioteca pede). */
  planned: number;
  kind: 'synthetic' | 'inline' | 'library';
  /** Recusas da fonte única D2 (teto sintético, âncora, maxScenarios, absoluto). */
  issues: StageCountIssue[];
  /** Recomendação do terminal (null = roda na aba). */
  terminal: StageTerminalRecommendation | null;
  /** O campo "Quantos" pode passar de 50 (cenário ancorado/importado)? */
  anchoredField: boolean;
  /** Teto efetivo do campo "Quantos" (50 sintético; 5.000 ancorado). */
  fieldMax: number;
  /** `sampling.maxScenarios` efetivo que o export vai emitir (undefined = sem campo). */
  maxScenarios?: number;
}

/**
 * Traduz o estado de cenários do formulário para o MESMO contrato da fonte
 * única (`aria/arena-config@1`): distingue sintético (datagen), lista inline
 * ancorada e biblioteca, e devolve as recusas D2 + o teto do campo + a
 * recomendação do terminal (acima de `SPA_STAGE_COUNT_MAX` — limite medido — ou
 * quando o config aponta para a biblioteca, que a SPA não resolve).
 */
export function stageFormPlan(input: StageFormInput): StageFormPlan {
  const imported = input.imported ?? [];
  const library = input.library ?? null;
  const requested = Number.isFinite(input.stages) ? Math.round(input.stages) : STAGES_MIN;
  // Lista fixa manda no total; seed é completado pelo datagen até `stages`.
  // O campo "Quantos" só tem teto ANCORADO (5.000) quando o que vai rodar é
  // ancorado: lista fixa, biblioteca, ou seed que já cobre o total pedido. Um
  // seed parcial (ex.: 3 itens + stages 60) ainda completa com datagen → teto
  // sintético (50) e recusa `config.synthetic_stage_cap`.
  const anchoredField =
    Boolean(library) || (imported.length > 0 && (Boolean(input.importedFixed) || imported.length >= Math.max(STAGES_MIN, requested)));
  const fieldMax = anchoredField ? STAGES_ANCHORED_MAX : STAGES_MAX;
  const planned = library
    ? Math.max(STAGES_MIN, requested)
    : input.importedFixed && imported.length > 0
      ? imported.length
      : Math.max(Math.max(STAGES_MIN, requested), imported.length);
  // Teto explícito (round-trip) ou automático para lista ancorada > 50 — o
  // export emite `sampling.maxScenarios` para o CLI aceitar a lista inline.
  const anchoredList =
    !library && imported.length > 0 && (Boolean(input.importedFixed) || imported.length >= planned);
  const autoMax =
    anchoredList && imported.length > STAGE_COUNT_MAX
      ? Math.min(SCENARIO_COUNT_ABSOLUTE_MAX, imported.length)
      : undefined;
  const maxScenarios = input.samplingMaxScenarios ?? autoMax;
  const file = {
    mode: input.mode,
    stages: planned,
    ...(library ? { scenarios: library } : imported.length ? { scenarios: imported } : {}),
    ...(maxScenarios !== undefined ? { sampling: { maxScenarios } } : {}),
  };
  const plan = arenaScenarioPlan(file, { defaultStages: 5, trainingDefaultStages: TRAINING_DEFAULT_STAGES });
  const issues = arenaStageCountIssues(file, {
    defaultStages: 5,
    trainingDefaultStages: TRAINING_DEFAULT_STAGES,
  });
  const count = plan.count;
  let terminal: StageTerminalRecommendation | null = null;
  if (issues.length === 0) {
    const configFile = spaTerminalConfigFile(input.mode);
    const command = spaTerminalCommand({ mode: input.mode, configFile, budgetUsd: input.budgetUsd });
    if (library) {
      terminal = {
        count,
        limit: SPA_STAGE_COUNT_MAX,
        reason: 'library',
        command,
        configFile,
        message:
          `A biblioteca de cenários (${library.profile}${library.sample?.size ? `, amostra de ${library.sample.size}` : ''}) só é resolvida no terminal — a SPA não a executa. ` +
          `Exporte o config e rode: \`${command}\`.`,
      };
    } else if (count > SPA_STAGE_COUNT_MAX) {
      terminal = {
        count,
        limit: SPA_STAGE_COUNT_MAX,
        reason: 'limit',
        command,
        configFile,
        message:
          `${count} cenários passam do limite da aba (${SPA_STAGE_COUNT_MAX}). ` +
          `Exporte o config e rode pelo terminal: \`${command}\` ` +
          `(fora de TTY o --budget é obrigatório; ex.: --budget 5).`,
      };
    }
  }
  return {
    planned: count,
    kind: plan.kind,
    issues,
    terminal,
    anchoredField,
    fieldMax,
    ...(maxScenarios !== undefined ? { maxScenarios } : {}),
  };
}

/* -------------------------------------------- papéis separados (IMPL-048) */

/**
 * Gabarito default dos modos de prompt: o 1º da lista preferida de juízes que
 * NÃO julga nem compete (papéis distintos). Sem candidato livre = undefined (o
 * form mostra a pendência e o usuário escolhe).
 */
export function defaultReferenceFor(judges: readonly string[], competing: readonly string[]): string | undefined {
  const ocupados = new Set([...judges, ...competing]);
  return PREFERRED_JUDGES.find((id) => !ocupados.has(id));
}

/**
 * Pendências de papel do formulário, na linguagem da tela — a regra é a do
 * schema/portão (`roleSeparationIssues`, src/engine/roleSeparation.ts).
 */
export function referenceProblemTexts(p: {
  mode: RunMode;
  reference?: string;
  judges: readonly string[];
  competitors: readonly string[];
  contestant?: string;
}): string[] {
  const issues = roleSeparationIssues({
    mode: p.mode,
    referenceModelId: p.reference,
    judgeModelIds: p.judges,
    competitorModelIds: p.mode === 'compare' ? p.competitors : undefined,
    contestantModelId: p.contestant,
  });
  return issues.map((c) => {
    if (c.kind === 'reference-missing')
      return 'Escolha o modelo do gabarito — em teste e treino ele é obrigatório e diferente dos juízes e do modelo sob teste.';
    if (c.kind === 'reference-is-judge')
      return `O gabarito (${c.ref}) não pode ser também juiz: o mesmo modelo escreveria a régua e julgaria contra ela.`;
    if (c.kind === 'reference-is-competitor')
      return `O gabarito (${c.ref}) não pode ser também ${p.mode === 'compare' ? 'competidor' : 'o modelo sob teste'}: quem escreve a régua não compete contra ela.`;
    // 2º gabarito (IMPL-055): o formulário não o escolhe hoje, mas a regra é a mesma.
    return roleConflictMessage(c);
  });
}
