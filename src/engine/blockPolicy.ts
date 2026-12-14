// F5 — ORQUESTRADOR EM BLOCOS: costura pura para executar as etapas em blocos e
// decidir, entre um bloco e o próximo, se a run continua ou para (early-stop) e
// quais competidores são eliminados (`drop`) dos blocos seguintes.
//
// Fonte única: `web/src/engine/blockPolicy.ts` é SHIM (re-export). As tasks E2
// (gate sequencial, via o adaptador do trainer) e E6 (compare/vary com parada)
// registram as políticas reais em `resolveBlockPolicy`; sem config de parada
// devolve `single-block`, que preserva o comportamento de `main` byte a byte
// (um bloco com todas as etapas e nenhum evento novo).
//
// E6 (`compare`/`vary` com `rigor`/`sampling.looks`): os blocos são as paradas
// pré-registradas da E2 (`planLooks` + `buildSequentialLayout`), com o mesmo α
// cumulativo da fronteira conjunta. Em cada parada (não na última), a política
// encerra quando:
//   1. o líder se separa de TODOS os rivais (teste pareado bilateral com max-T
//      entre os rivais, ao α_k da parada — ver `uncertainty.ts`); ou
//   2. por FUTILIDADE quando o limite superior de 95% do ganho do líder contra
//      algum rival, projetado para o teto de cenários, fica abaixo do mínimo
//      detectável no teto (os empatados não podem mais se separar); não gasta α.
// Sem `rigor` (e sem `looks` explícito) a política é `single-block`, idêntica à
// de `main`; `rigor: 'rapido'` tem 1 parada e também cai em `single-block`.
//
// Os blocos são listas de ÍNDICES de etapa (o `StageSpec` não tem id tipado), e
// a união dos blocos tem de particionar `0..stageCount-1` exatamente uma vez.
//
// Um `stop` marca as etapas não executadas com `StageRecord.skipped =
// 'early-stop'` — estado PRÓPRIO, diferente de `incomplete` (não é falha nem
// corte por orçamento) e fora do placar/médias/finais. Um `drop` marca as
// células das etapas seguintes em `StageRecord.skippedContestants[id] =
// 'eliminated'`; a etapa continua valendo para os demais.

import { GATE_ALPHA } from './bestOfK.js';
import { buildSequentialLayout, type LookPlan, type LookStop } from './training/sequentialPolicy.js';
import {
  SEPARATION_MC_B,
  SEPARATION_MC_B_MAX,
  SEPARATION_SEED,
  analyzeLeaderSeparation,
  assessSeparationFutility,
  pickLeaderId,
} from './uncertainty.js';
import type { PairScore } from '../stats.js';
import type { RunConfig, StageRecord, Verdict } from '../types.js';

/** Decisão de uma política depois de um bloco. */
export type BlockAction = 'continue' | 'stop';

export interface BlockDecision {
  action: BlockAction;
  /** Ids de competidor que NÃO rodam nos blocos seguintes (eliminação). */
  drop?: string[];
  /**
   * E6 — motivo da parada antecipada (auditoria/testes): separação do líder em
   * relação a todos os rivais, ou futilidade no teto de cenários. O
   * orquestrador lê só `action`/`drop`; o campo é aditivo.
   */
  reason?: 'separation' | 'futility';
}

/**
 * Evidência entregue a `afterBlock`: notas por CENÁRIO (índice da etapa) e por
 * competidor das etapas COMPLETAS até aqui. `scoreByScenario` usa a mesma escala
 * do judge-score (resolve=1, parcial=0.5, nao=0); `verdictByScenario` traz o
 * veredito ternário bruto para os testes pareados das políticas (E2/E6).
 */
export interface BlockEvidence {
  /** Índice 0-based do bloco que acabou de terminar. */
  blockIndex: number;
  blocksTotal: number;
  /** Índices das etapas deste bloco. */
  blockStages: number[];
  /** Índices de todas as etapas completas até aqui (ordem crescente). */
  completedStages: number[];
  /** Veredito por cenário (índice da etapa) e competidor — só etapas completas. */
  verdictByScenario: Record<number, Record<string, Verdict>>;
  /** Nota 0..1 por cenário e competidor (resolve=1, parcial=0.5, nao=0). */
  scoreByScenario: Record<number, Record<string, number>>;
  /** Média das notas 0..1 por competidor nas etapas completas (só com nota). */
  scoreByContestant: Record<string, number>;
  /** Quantos cenários completos cada competidor tem observado. */
  scenariosByContestant: Record<string, number>;
  /** Competidores já eliminados em blocos anteriores (não rodam mais). */
  eliminatedContestantIds: string[];
  /** Custo medido da run até o fim deste bloco. */
  spentUsd: number;
  /**
   * TODOS os stages da run até aqui, na ordem do record (o mesmo array lido
   * pelo orquestrador). F4/E2 reconstroem a partir dele `buildRankEntries`,
   * contaminação e segurança a cada bloco sem esperar o record final; stages
   * de blocos futuros ainda não executados aparecem com `spec` e sem `judge`.
   */
  stages: BlockStageLike[];
}

export interface BlockPolicy {
  id: string;
  /** Lista de blocos (índices de etapa), particionando `0..stageCount-1`. */
  plan(stageCount: number): number[][];
  /** Chamado DEPOIS de cada bloco, com as notas das etapas completas até aqui. */
  afterBlock(evidence: BlockEvidence): BlockDecision;
}

export const SINGLE_BLOCK_ID = 'single-block';

/**
 * Política de hoje: um único bloco com todas as etapas. `afterBlock` nunca para
 * nem elimina, então nenhum evento `block.*` é emitido (o orquestrador só emite
 * eventos de bloco quando há mais de um bloco).
 */
export const singleBlockPolicy: BlockPolicy = {
  id: SINGLE_BLOCK_ID,
  plan: (stageCount: number): number[][] => {
    if (!Number.isInteger(stageCount) || stageCount < 0) return [];
    return stageCount === 0 ? [] : [Array.from({ length: stageCount }, (_, i) => i)];
  },
  afterBlock: () => ({ action: 'continue' }),
};

// ---------------------------------------------------------------------------
// E6 — política de parada de compare/vary (rigor → paradas da E2)
// ---------------------------------------------------------------------------

/** Id da política de parada de compare/vary (blocos = paradas pré-registradas). */
export const COMPARE_STOP_POLICY_ID = 'compare-separation';

/** Config lida por `compareBlockPolicy` (subconjunto de `RunConfig`). */
export interface CompareStopConfig {
  mode?: string;
  rigor?: RunConfig['rigor'];
  sampling?: RunConfig['sampling'];
}

interface CompareStopState {
  plan: LookPlan;
  blocks: number[][];
  stageCount: number;
}

/** Opções internas (injeção de teste; a config do usuário não expõe). */
export interface CompareBlockPolicyOptions {
  /** B do max-T da parada (default: o `mcB` da parada, com teto de 20.000). */
  separationIterations?: number;
  /** Seed do max-T da parada (default: fixa, soma o índice da parada). */
  separationSeed?: number;
  /** Força o `alphaLast` da futilidade (default: α da última parada do plano). */
  alphaLast?: number;
}

/**
 * `true` quando compare/vary pedem paradas: `sampling.looks` explícito (auto ou
 * lista; `'off'` desliga) ou perfil de rigor confirmatório (`padrao`+). Com
 * `rigor: 'rapido'` (1 parada) a política é `single-block` — comportamento de
 * `main` byte a byte. `sampling.looks`/`spending` continuam sendo do treino nos
 * parsers; em compare/vary as paradas vêm do perfil (`rigor`).
 */
export function wantsCompareStops(config: CompareStopConfig): boolean {
  if (config.mode === 'training') return false;
  if (config.sampling?.looks !== undefined) return config.sampling.looks !== 'off';
  return config.rigor !== undefined && config.rigor !== 'rapido';
}

/** Config de `planLooks` para compare/vary (paradas sobre TODOS os cenários). */
function compareLooksConfig(config: CompareStopConfig): {
  sampling: { looks: NonNullable<RunConfig['sampling']>['looks']; spending: 'obf' | 'pocock' };
  rigor?: RunConfig['rigor'];
} {
  const explicit = config.sampling?.looks;
  const looks = explicit !== undefined ? explicit : 'auto';
  const spending = config.sampling?.spending === 'pocock' ? 'pocock' : 'obf';
  return {
    sampling: { looks, spending },
    ...(config.rigor !== undefined ? { rigor: config.rigor } : {}),
  };
}

/** Competidores ativos (não eliminados) que aparecem na evidência do bloco. */
function activeContestantIds(evidence: BlockEvidence): string[] {
  const out: string[] = [];
  const add = (id: unknown): void => {
    if (typeof id === 'string' && id.length > 0 && !out.includes(id)) out.push(id);
  };
  for (const id of Object.keys(evidence.scoreByContestant ?? {})) add(id);
  for (const byId of Object.values(evidence.scoreByScenario ?? {})) {
    for (const id of Object.keys(byId ?? {})) add(id);
  }
  // Competidor sem veredito também é ativo: se não aparece na nota, não pode ser
  // ignorado na decisão de "separado de todos" (ficaria um rival invisível).
  for (const st of evidence.stages ?? []) {
    for (const r of st.responses ?? []) add((r as { contestantId?: unknown }).contestantId);
  }
  const eliminados = new Set(evidence.eliminatedContestantIds ?? []);
  return out.filter((id) => !eliminados.has(id));
}

/** Cenários (etapas completas) alinhados: nota 0..1 por competidor; ausente = null. */
function blockScoresById(
  evidence: BlockEvidence,
  ids: readonly string[],
): { scenarioIndices: number[]; scoresById: Record<string, PairScore[]> } {
  const scenarioIndices = [...evidence.completedStages].sort((a, b) => a - b);
  const scoresById: Record<string, PairScore[]> = {};
  for (const id of ids) {
    scoresById[id] = scenarioIndices.map((idx) => evidence.scoreByScenario[idx]?.[id] ?? null);
  }
  return { scenarioIndices, scoresById };
}

/** α da última parada (o teste do teto de cenários); sem parada, α = 0,05. */
function lastStopAlpha(stops: readonly LookStop[]): number {
  for (let i = stops.length - 1; i >= 0; i -= 1) {
    const a = stops[i]?.alpha;
    if (typeof a === 'number' && a > 0) return a;
  }
  return GATE_ALPHA;
}

/**
 * Cenários restantes até o teto: etapas dos blocos depois do atual que AINDA
 * podem ser avaliadas (exclui etapa já com erro/incomplete/early-stop/julgada).
 */
function remainingScenarios(
  state: CompareStopState | null,
  evidence: BlockEvidence,
  stageCount: number,
): number {
  const byIndex = new Map<number, BlockStageLike>();
  for (const st of evidence.stages ?? []) byIndex.set(st.index, st);
  let indices: number[] = [];
  if (state) {
    for (let bi = evidence.blockIndex + 1; bi < state.blocks.length; bi += 1) {
      indices.push(...(state.blocks[bi] ?? []));
    }
  } else {
    const last = Math.max(
      ...(evidence.blockStages ?? []),
      ...(evidence.completedStages ?? []),
      -1,
    );
    for (let i = last + 1; i < stageCount; i += 1) indices.push(i);
  }
  let n = 0;
  for (const idx of indices) {
    const st = byIndex.get(idx);
    if (!st) {
      n += 1;
      continue;
    }
    if (st.error || st.incomplete || st.skipped || st.judge) continue;
    n += 1;
  }
  return n;
}

/**
 * Decisão de UMA parada de compare/vary. Devolve `continue` no último bloco
 * (a run termina naturalmente; nada a pular e o record não ganha
 * `stoppedAfterBlock`); nos blocos intermediários, `stop` com `reason`.
 */
export function decideCompareStop(
  evidence: BlockEvidence,
  state: CompareStopState | null,
  stageCount: number,
  opts: CompareBlockPolicyOptions = {},
): BlockDecision {
  if (evidence.blockIndex >= evidence.blocksTotal - 1) return { action: 'continue' };
  const stops = state?.plan.stops ?? [];
  const stop = stops[evidence.blockIndex];
  const ids = activeContestantIds(evidence);
  if (ids.length === 0) return { action: 'continue' };
  const { scoresById } = blockScoresById(evidence, ids);
  const leaderId = pickLeaderId(ids, scoresById);
  if (leaderId === null) return { action: 'continue' };
  const rivals = ids.filter((id) => id !== leaderId);
  if (rivals.length === 0) return { action: 'continue' };

  // 1) SEPARAÇÃO DO LÍDER — teste pareado bilateral com max-T entre os rivais,
  // ao α_k pré-registrado da parada. Parada "só futilidade" (α_k inalcançável
  // com o B máximo) não tenta rejeitar.
  if (!stop?.futilityOnly) {
    const suggested = stop?.mcB && stop.mcB > 0 ? stop.mcB : SEPARATION_MC_B;
    const iterations = Math.min(SEPARATION_MC_B_MAX, Math.max(SEPARATION_MC_B, suggested));
    const sep = analyzeLeaderSeparation({
      ids,
      scoresById,
      leaderId,
      alpha: stop?.alpha ?? GATE_ALPHA,
      iterations: opts.separationIterations ?? iterations,
      seed: opts.separationSeed ?? SEPARATION_SEED + (stop?.index ?? evidence.blockIndex),
    });
    if (sep.separated) return { action: 'stop', reason: 'separation' };
  }

  // 2) FUTILIDADE — o limite superior de 95% do ganho do líder contra algum
  // rival, projetado para o teto de cenários, fica abaixo do mínimo detectável
  // no teto: os empatados não podem mais se separar (não gasta α).
  const futureScenarios = remainingScenarios(state, evidence, stageCount);
  const alphaLast = opts.alphaLast ?? lastStopAlpha(stops);
  const fut = assessSeparationFutility({
    scoresById,
    leaderId,
    rivalIds: rivals,
    futureScenarios,
    alphaLast,
  });
  if (fut.futile) return { action: 'stop', reason: 'futility' };
  return { action: 'continue' };
}

/**
 * Política de compare/vary com paradas da E2. `plan(stageCount)` resolve as
 * paradas sobre TODOS os cenários (compare/vary não têm holdout) e guarda o
 * plano para `afterBlock`; plano inválido é erro claro (nunca roda pela metade).
 */
export function compareBlockPolicy(
  config: CompareStopConfig,
  opts: CompareBlockPolicyOptions = {},
): BlockPolicy {
  const looksCfg = compareLooksConfig(config);
  let state: CompareStopState | null = null;
  return {
    id: COMPARE_STOP_POLICY_ID,
    plan(stageCount: number): number[][] {
      if (!Number.isInteger(stageCount) || stageCount < 0) return [];
      if (stageCount === 0) {
        state = null;
        return [];
      }
      const layout = buildSequentialLayout(stageCount, 1, looksCfg);
      if (layout.plan.issues.length > 0) {
        throw new Error(`sampling.looks inválido: ${layout.plan.issues.join('; ')}`);
      }
      state = { plan: layout.plan, blocks: layout.blocks.map((b) => [...b]), stageCount };
      return state.blocks.map((b) => [...b]);
    },
    afterBlock(evidence: BlockEvidence): BlockDecision {
      return decideCompareStop(evidence, state, state?.stageCount ?? evidence.stages.length, opts);
    },
  };
}

/**
 * Política efetiva de uma run:
 *   • treino: `single-block` (o trainer injeta a política de seleção da E2/F4);
 *   • compare/vary com `rigor` confirmatório ou `sampling.looks` explícito:
 *     `compare-separation` (paradas da E2 + separação/futilidade);
 *   • demais casos: `single-block` (comportamento de `main` byte a byte).
 */
export function resolveBlockPolicy(config: RunConfig): BlockPolicy {
  if (!wantsCompareStops(config)) return singleBlockPolicy;
  return compareBlockPolicy(config);
}

/**
 * Valida um plano de blocos contra o nº de etapas. Devolve a lista de problemas
 * (vazia = plano válido): todo índice em `0..stageCount-1` tem de aparecer
 * exatamente uma vez; bloco vazio não é permitido; `stageCount = 0` exige plano
 * vazio.
 */
export function validateBlockPlan(plan: unknown, stageCount: number): string[] {
  const issues: string[] = [];
  if (!Number.isInteger(stageCount) || stageCount < 0) {
    return [`stageCount inválido: ${String(stageCount)} (esperado inteiro >= 0)`];
  }
  if (!Array.isArray(plan)) return ['plano de blocos não é uma lista'];
  const vistos = new Map<number, number>();
  if (stageCount === 0) {
    if (plan.length > 0) issues.push(`stageCount 0 exige plano vazio (recebeu ${plan.length} bloco(s))`);
    return issues;
  }
  if (plan.length === 0) return ['plano de blocos vazio (a run tem etapas para executar)'];
  plan.forEach((bloco, bi) => {
    if (!Array.isArray(bloco)) {
      issues.push(`bloco ${bi} não é uma lista de índices`);
      return;
    }
    if (bloco.length === 0) issues.push(`bloco ${bi} está vazio`);
    for (const idx of bloco) {
      if (!Number.isInteger(idx) || (idx as number) < 0 || (idx as number) >= stageCount) {
        issues.push(`bloco ${bi}: índice ${String(idx)} fora de 0..${stageCount - 1}`);
        continue;
      }
      const n = idx as number;
      if (vistos.has(n)) issues.push(`etapa ${n} repetida (blocos ${vistos.get(n)} e ${bi})`);
      else vistos.set(n, bi);
    }
  });
  for (let i = 0; i < stageCount; i++) {
    if (!vistos.has(i)) issues.push(`etapa ${i} não está em nenhum bloco`);
  }
  return issues;
}

/** Resolve e valida o plano da política; plano inválido é erro claro (nunca roda pela metade). */
export function resolveBlockPlan(policy: BlockPolicy, stageCount: number): number[][] {
  const plan = policy.plan(stageCount);
  const issues = validateBlockPlan(plan, stageCount);
  if (issues.length > 0) {
    throw new Error(
      `Política de blocos "${policy.id}" devolveu plano inválido para ${stageCount} etapa(s): ${issues.join('; ')}`,
    );
  }
  return plan.map((b) => [...b]);
}

/** O que basta de um `StageRecord` para as contas puras daqui (e para as políticas F4/E2). */
export type BlockStageLike = Pick<
  StageRecord,
  | 'index'
  | 'spec'
  | 'responses'
  | 'security'
  | 'duels'
  | 'error'
  | 'incomplete'
  | 'skipped'
  | 'skippedContestants'
  | 'judge'
  | 'referenceJudge'
>;

/**
 * Etapa COMPLETA: foi executada e julgada (tem `judge`), sem erro, sem corte
 * (`incomplete`) e sem parada antecipada (`skipped`). É a régua única de
 * "conta no placar/médias/finais" e de "bloco já executado" na retomada.
 *
 * Uma etapa cujo `judge` saiu `inconclusive` (juiz falhou) também conta como
 * executada: quem decide a integridade da run é `assessVerdictIntegrity`.
 */
export function stageIsComplete(stage: BlockStageLike | null | undefined): boolean {
  if (!stage) return false;
  return Boolean(stage.spec) && !stage.error && !stage.incomplete && !stage.skipped && Boolean(stage.judge);
}

/** Nota 0..1 do veredito ternário — mesma escala do judge-score (rank.ts). */
export function verdictScore(verdict: Verdict): number {
  return verdict === 'resolve' ? 1 : verdict === 'parcial' ? 0.5 : 0;
}

export interface BlockEvidenceInput {
  blockIndex: number;
  blocksTotal: number;
  blockStages: readonly number[];
  stages: readonly BlockStageLike[];
  contestantIds: readonly string[];
  eliminatedContestantIds?: readonly string[];
  spentUsd?: number;
}

/**
 * Monta a evidência de `afterBlock` a partir do record (etapas completas até
 * aqui). Pura: não lê I/O nem muta o record.
 */
export function buildBlockEvidence(input: BlockEvidenceInput): BlockEvidence {
  const conhecidos = new Set(input.contestantIds);
  const completas = input.stages
    .filter((s) => stageIsComplete(s))
    .slice()
    .sort((a, b) => a.index - b.index);

  const verdictByScenario: Record<number, Record<string, Verdict>> = {};
  const scoreByScenario: Record<number, Record<string, number>> = {};
  const somaPorCompetidor: Record<string, number> = {};
  const contagemPorCompetidor: Record<string, number> = {};

  for (const st of completas) {
    const base = st.referenceJudge?.verdictByContestant ?? st.judge?.verdictByContestant ?? {};
    // E4 — cenário com repetições (train/vary): a NOTA é a média das reps; o
    // veredito categórico segue no `verdictByScenario` só como diagnóstico.
    const medias = st.referenceJudge?.meanScoreByContestant ?? st.judge?.meanScoreByContestant ?? {};
    const vereditos: Record<string, Verdict> = {};
    const notas: Record<string, number> = {};
    for (const [id, v] of Object.entries(base)) {
      if (!conhecidos.has(id)) continue;
      vereditos[id] = v;
      const media = medias[id];
      const nota = typeof media === 'number' && Number.isFinite(media) ? media : verdictScore(v);
      notas[id] = nota;
      somaPorCompetidor[id] = (somaPorCompetidor[id] ?? 0) + nota;
      contagemPorCompetidor[id] = (contagemPorCompetidor[id] ?? 0) + 1;
    }
    verdictByScenario[st.index] = vereditos;
    scoreByScenario[st.index] = notas;
  }

  const scoreByContestant: Record<string, number> = {};
  const scenariosByContestant: Record<string, number> = {};
  for (const id of input.contestantIds) {
    const n = contagemPorCompetidor[id] ?? 0;
    scenariosByContestant[id] = n;
    if (n > 0) scoreByContestant[id] = Number((somaPorCompetidor[id] / n).toFixed(6));
  }

  return {
    blockIndex: input.blockIndex,
    blocksTotal: input.blocksTotal,
    blockStages: [...input.blockStages],
    completedStages: completas.map((s) => s.index),
    verdictByScenario,
    scoreByScenario,
    scoreByContestant,
    scenariosByContestant,
    eliminatedContestantIds: [...new Set(input.eliminatedContestantIds ?? [])],
    spentUsd: input.spentUsd ?? 0,
    stages: [...input.stages],
  };
}

/**
 * Normaliza `drop` de uma decisão: só ids conhecidos, sem repetição e sem
 * re-eliminar quem já saiu; a ordem é preservada. `undefined`/inválido = [].
 */
export function normalizeBlockDrop(
  drop: unknown,
  contestantIds: readonly string[],
  eliminated: ReadonlySet<string>,
): string[] {
  if (!Array.isArray(drop)) return [];
  const conhecidos = new Set(contestantIds);
  const out: string[] = [];
  for (const raw of drop) {
    if (typeof raw !== 'string' || !conhecidos.has(raw) || eliminated.has(raw) || out.includes(raw)) continue;
    out.push(raw);
  }
  return out;
}

// ---------------------------------------------------------------------------
// RETOMADA (`runs resume`): o que aproveitar da tentativa anterior
// ---------------------------------------------------------------------------

export interface BlockResumePlan {
  /** Índices de etapa cujos blocos JÁ ESTÃO COMPLETOS: não reexecutar. */
  completedStageIndices: number[];
  /** Índices de etapa que já tinham `skipped: 'early-stop'` (parada gravada). */
  skippedStageIndices: number[];
  /** Competidores já eliminados por `drop` na tentativa anterior. */
  eliminatedContestantIds: string[];
  /** Bloco após o qual a política já havia parado (0-based). */
  stoppedAfterBlock?: number;
}

export interface BlockResumeInput {
  stages: readonly BlockStageLike[];
  stoppedAfterBlock?: number;
  /** Record-level `eliminatedContestants` (drop depois do último bloco, sem célula depois). */
  eliminatedContestants?: readonly string[];
}

/**
 * Extrai o estado de retomada do record anterior:
 *   • blocos cujas TODAS as etapas estão completas são restaurados (não
 *     reexecutados); um bloco parcialmente executado é reexecutado inteiro
 *     (o grupo competidores+julgamento é atômico);
 *   • `stoppedAfterBlock` gravado é respeitado (blocos seguintes continuam
 *     `skipped: 'early-stop'`, sem rodar de novo);
 *   • eliminações (`skippedContestants`) sobrevivem para os blocos seguintes.
 */
export function blockResumeState(
  previous: BlockResumeInput,
  blocks: readonly (readonly number[])[],
): BlockResumePlan {
  const porIndice = new Map<number, BlockStageLike>();
  for (const s of previous.stages) porIndice.set(s.index, s);

  const completedStageIndices: number[] = [];
  let prefixoCompleto = true;
  for (const bloco of blocks) {
    // Só aproveita blocos em sequência: não restaura um bloco posterior se um
    // anterior ficou pela metade (a execução é sequencial e o mundo mudou).
    if (!prefixoCompleto) break;
    const completo = bloco.length > 0 && bloco.every((i) => stageIsComplete(porIndice.get(i)));
    if (completo) completedStageIndices.push(...bloco);
    else prefixoCompleto = false;
  }
  const completosSet = new Set(completedStageIndices);

  let stoppedAfterBlock: number | undefined;
  if (typeof previous.stoppedAfterBlock === 'number' && Number.isInteger(previous.stoppedAfterBlock)) {
    stoppedAfterBlock = previous.stoppedAfterBlock;
  } else {
    // Record sem o campo (defensivo): infere pelo primeiro bloco que contém
    // etapa marcada como `early-stop`.
    const saltos = previous.stages.filter((s) => s.skipped === 'early-stop').map((s) => s.index);
    if (saltos.length > 0) {
      const bi = blocks.findIndex((b) => b.some((i) => saltos.includes(i)));
      if (bi >= 0) stoppedAfterBlock = bi - 1;
    }
  }

  const skippedStageIndices = new Set<number>();
  for (const s of previous.stages) {
    if (s.skipped === 'early-stop' && !completosSet.has(s.index)) skippedStageIndices.add(s.index);
  }
  if (stoppedAfterBlock !== undefined) {
    blocks.forEach((b, bi) => {
      if (bi > stoppedAfterBlock!) for (const i of b) if (!completosSet.has(i)) skippedStageIndices.add(i);
    });
  }

  const eliminated: string[] = [...new Set(previous.eliminatedContestants ?? [])];
  for (const s of previous.stages) {
    for (const [id, motivo] of Object.entries(s.skippedContestants ?? {})) {
      if (motivo === 'eliminated' && !eliminated.includes(id)) eliminated.push(id);
    }
  }

  return {
    completedStageIndices: [...new Set(completedStageIndices)].sort((a, b) => a - b),
    skippedStageIndices: [...skippedStageIndices].sort((a, b) => a - b),
    eliminatedContestantIds: eliminated,
    ...(stoppedAfterBlock !== undefined ? { stoppedAfterBlock } : {}),
  };
}
