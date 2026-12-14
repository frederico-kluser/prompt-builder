// Confirmação de custo ANTES de rodar (IMPL-020, R-10:REC-3 / Q5c).
//
// Padrão de UX para produto que gasta crédito do usuário: mostrar uma FAIXA
// low–high (não se sabe quantos tokens de saída virão) e DECOMPOR os drivers do
// custo (competidores, juiz, finais, gabaritos…), em vez de um número mágico.
// O limiar de US$ 1 é de engenharia (proporcional aos ~US$ 3/iteração medidos
// no dry-run) — é o ponto a partir do qual a run exige um "sim" explícito.
//
// Puro e isomórfico: a SPA usa no formulário (faixa do rodapé + diálogo) e no
// `api.ts` (portão que recusa iniciar sem confirmação); o estimador é o MESMO
// `estimateRunCost` que alimenta as portas de orçamento do motor — a faixa que o
// usuário confirma é a mesma conta que o ledger usa para parar a run.

import {
  estimateInputFromConfig,
  estimateRunCost,
  type CostEstimate,
  type EstimateInput,
  type ShadowCostEstimate,
} from '../estimate.js';
import { HOLDOUT_RATIO_DEFAULT, splitHoldout } from '../holdout.js';
import {
  assertHoldoutSpecs,
  exactHoldoutSpecs,
  isHoldoutPlanError,
  holdoutPolicy,
  resolveHoldoutPlan,
  type HoldoutRoles,
  type ResolvedHoldoutPlan,
} from './holdoutPlan.js';
import type { CostRole, OpenRouterModel, RunConfig } from '../types.js';
import { COST_ROLES } from '../types.js';

/** Acima disto (faixa ALTA), iniciar exige confirmação explícita. */
export const COST_CONFIRM_THRESHOLD_USD = 1;

/** Rótulos PT-BR dos drivers, na linguagem da tela (não a do log). */
export const COST_DRIVER_LABEL: Record<CostRole, string> = {
  datagen: 'geração de cenários',
  gabarito: 'gabaritos',
  competitor: 'respostas dos participantes',
  judge: 'julgamento',
  duel: 'finais (duelos)',
  rewriter: 'reescrita das variantes',
  agent: 'execução de agentes',
};

export interface CostDriver {
  role: CostRole;
  label: string;
  /** USD no teto de tokens (a ponta ALTA da faixa), já multiplicado pelas iterações. */
  usd: number;
  /** Chamadas planejadas deste papel (teto: o treino pode convergir antes). */
  calls: number;
  /** Fração do total (0..1). */
  share: number;
}

export interface LaunchCostEstimate {
  low: number;
  high: number;
  /** Drivers com custo ou chamada, do mais caro para o mais barato. Soma == high. */
  drivers: CostDriver[];
  /** Modelos sem preço no catálogo — contados como ZERO; a faixa não é confiável. */
  unpricedModelIds: string[];
  /**
   * Modelos NO catálogo com preço variável/desconhecido ("-1", roteadores —
   * IMPL-018/043): fora da soma (neutros), então a faixa é PARCIAL. Contam para
   * o portão como os sem preço: custo que não dá para limitar pede um "sim".
   */
  unknownPriceModelIds: string[];
  assumptions: CostEstimate['assumptions'];
  /**
   * J8 — sombra do juiz em LINHA PRÓPRIA (só quando `judging.decision.shadow`
   * !== `off`): mesmas células/chamadas/custo do `CostEstimate`. O custo JÁ
   * está somado em `low`/`high` e nos drivers (`judge`/`gabarito`); esta linha
   * é o recorte da auditoria, nunca um papel de custo novo. W2: o diálogo de
   * confirmação a mostra sem recalcular no front.
   */
  shadow?: ShadowCostEstimate;
  thresholdUsd: number;
  /** true = iniciar exige confirmação (faixa alta > limiar, ou custo desconhecido). */
  requiresConfirmation: boolean;
  /** Teto configurado (`config.budgetUsd`), quando há. */
  budgetUsd?: number;
  /** Teto abaixo do PISO da faixa: a run quase certamente para antes do fim. */
  budgetBelowLow: boolean;
  /** Teto abaixo do TETO da faixa: a run pode parar antes do fim. */
  budgetBelowHigh: boolean;
}

/** Decisão do portão: faixa alta acima do limiar OU custo que não dá para limitar. */
export function requiresCostConfirmation(
  high: number,
  unpricedModelIds: readonly string[] = [],
  thresholdUsd = COST_CONFIRM_THRESHOLD_USD,
): boolean {
  return high > thresholdUsd || unpricedModelIds.length > 0;
}

/**
 * POR QUE a confirmação foi pedida — o texto do diálogo depende disso. Com só
 * preço desconhecido a faixa pode caber no limiar, e dizer "pode custar mais de
 * US$ 1" seria falso: o que falta é poder LIMITAR o custo, não um custo alto.
 * `null` = não precisa confirmar.
 *
 * web-code#7: `unknown` = modelo NO catálogo com preço VARIÁVEL (roteador,
 * "-1"): fica fora da soma, então a faixa é parcial. O portão já o contava
 * (`requiresConfirmation`), mas o motivo não — o diálogo abria dizendo "pode
 * custar mais de US$ 1" ao lado de uma faixa de centavos.
 */
export type CostConfirmationReason = 'threshold' | 'unpriced' | 'unknown' | 'both';

export function costConfirmationReason(
  e: Pick<LaunchCostEstimate, 'high' | 'thresholdUsd' | 'unpricedModelIds'> &
    Partial<Pick<LaunchCostEstimate, 'unknownPriceModelIds'>>,
): CostConfirmationReason | null {
  const acima = e.high > e.thresholdUsd;
  const semPreco = e.unpricedModelIds.length > 0;
  const variavel = (e.unknownPriceModelIds?.length ?? 0) > 0;
  if (acima && (semPreco || variavel)) return 'both';
  if (acima) return 'threshold';
  if (semPreco) return 'unpriced';
  if (variavel) return 'unknown';
  return null;
}

/**
 * Cenários que o treino reserva para o holdout (mesmo split do trainer). Zero
 * fora de training, com `holdoutRatio: 0` ou quando a fatia ficaria abaixo do
 * piso (o trainer descarta o holdout inteiro nesse caso).
 *
 * D4: usa o MESMO planejador dos outros três lugares (`resolveHoldoutPlan`).
 * Com `training.holdout` (pinned/by:'date'/quase-duplicatas) o número pode
 * diferir do split posicional; sem o campo, é `splitHoldout` byte a byte.
 * `roles` = mapa id→papel lido de `holdout-split.json` (para splits pinados já
 * existentes; ausente = primeira sessão, alocação determinística).
 */
export function plannedHoldoutStages(config: RunConfig, opts: { roles?: HoldoutRoles } = {}): number {
  if (config.mode !== 'training' || config.holdoutRatio === 0) return 0;
  const holdout = (config as { holdout?: RunConfig['holdout'] }).holdout;
  if (holdout !== undefined) {
    try {
      const plan = plannedHoldoutPlan(config, opts.roles);
      if (plan) return plan.holdout.length;
    } catch (err) {
      if (isHoldoutPlanError(err)) throw err;
      throw err;
    }
  }
  const pinned = config.customStages?.length ?? 0;
  const seed = config.scenarioSeed?.length ?? 0;
  const planned = pinned > 0 ? pinned : Math.max(config.stages, seed);
  // web-code#17: o MESMO default do trainer (0,3 — IMPL-050), não 0,2.
  return splitHoldout(Array.from({ length: planned }, (_, i) => i), config.holdoutRatio ?? HOLDOUT_RATIO_DEFAULT)
    .holdout.length;
}

/**
 * Plano completo de holdout estimado a partir do config (D4). Devolve
 * `undefined` fora de training/`holdoutRatio: 0`. Cobre pinned/by:'date' (as
 * specs exatas vêm de `customStages`/`scenarioSeed`) e o split posicional com
 * quase-duplicatas quando `training.holdout` está presente.
 */
export function plannedHoldoutPlan(
  config: RunConfig,
  roles?: HoldoutRoles,
): ResolvedHoldoutPlan | undefined {
  if (config.mode !== 'training' || config.holdoutRatio === 0) return undefined;
  const exatas = exactHoldoutSpecs(config);
  if (exatas) {
    return resolveHoldoutPlan(exatas, config, roles);
  }
  // Sem lista exata: pinned/by:'date' recusam (precisam de id/data); sem eles,
  // o split é por posição e quem chama cai no `splitHoldout` de hoje.
  const policy = holdoutPolicy(config);
  if (policy.pinned || policy.by === 'date') {
    assertHoldoutSpecs(undefined, config);
  }
  return undefined;
}

/**
 * Ids do holdout estimados a partir do config (D4) — o MESMO conjunto que o
 * pré-voo de curadoria e o treinador veem quando as specs exatas têm id
 * (biblioteca/`customStages`/`scenarioSeed`). Vazio sem lista exata.
 */
export function plannedHoldoutIds(config: RunConfig, roles?: HoldoutRoles): string[] {
  const plan = plannedHoldoutPlan(config, roles);
  if (!plan) return [];
  return plan.holdout
    .map((s) => (s as { id?: string }).id)
    .filter((id): id is string => typeof id === 'string' && id.length > 0);
}

/** Chamadas por papel em UMA iteração (mesma contabilidade de `estimateRunCost`). */
function callsPerIteration(input: EstimateInput, a: CostEstimate['assumptions']): Record<CostRole, number> {
  const judges = input.judgeModelIds.length;
  // E4: `a.repeats` é o multiplicador efetivo (repeats do compare ou
  // `sampling.repeats` resolvido em train/vary). "Etapas executadas" =
  // cenários × m: competidor e juiz/duelo dos cenários sem rótulo multiplicam;
  // gabarito segue 1×/cenário.
  const m = Math.max(1, Math.floor(a.repeats));
  const exec = a.stages * a.repeats;
  // F6: cenário com `expected` não chama juiz nem duelo LLM (ground-truth +
  // oráculo). A fração não rotulada estima também a re-avaliação e o holdout
  // (o recorte exato do minibatch/split não muda o teto por papel).
  const labeled = Math.min(a.stages, Math.max(0, Math.floor(input.labeledStages ?? 0)));
  const unlabeledBase = Math.max(0, a.stages - labeled);
  const unlabeledFraction = a.stages > 0 ? unlabeledBase / a.stages : 0;
  const execUnlabeled = unlabeledBase * m;
  const refStages = Math.min(a.stages, Math.max(0, input.referenceStages ?? a.stages));
  const duelUnlabeled = Math.max(0, refStages - Math.min(labeled, refStages)) * m;
  // IMPL-013: a re-avaliação limpa do treino executa 2 contestants × minibatch
  // (candidato + régua) — chamadas que o `usd` do papel JÁ paga em
  // `estimateRunCost`; sem contá-las aqui o driver mostrava chamadas a menos
  // do que o custo dele cobria (a contabilidade tem de fechar com a faixa).
  const reeval = input.mode === 'training' ? Math.max(0, Math.floor(a.reevalStages ?? 0)) : 0;
  const reevalUnlabeled = Math.round(reeval * unlabeledFraction);
  // A reavaliação limpa do treino roda com as mesmas m repetições por cenário.
  const reevalComp = reeval * 2 * m;
  const reevalJudge =
    (input.referenceJudging ? reevalUnlabeled * 2 : reevalUnlabeled * input.judgePasses) * m;
  return {
    datagen: a.datagenBatches,
    gabarito: input.referenceJudging ? a.stages : 0,
    rewriter: input.optimizerModelId ? (input.variantsPerIteration ?? 0) : 0,
    competitor: exec * input.contestantModelIds.length + reevalComp,
    judge:
      (input.referenceJudging ? execUnlabeled * a.contestants * judges : execUnlabeled * input.judgePasses * judges) +
      reevalJudge * judges,
    duel: input.referenceJudging ? duelUnlabeled * a.duelPairs * 2 : 0,
    agent: input.agentRuns ?? 0,
  };
}

/**
 * Estimativa de lançamento: faixa + drivers + decisão de confirmação.
 *
 * `estimateRunCost` devolve `byRole` POR ITERAÇÃO (com o holdout somado por
 * fora); aqui os drivers saem TOTAIS — `(porIteração × iterações) + holdout` —
 * para que a soma dos drivers feche com a ponta alta da faixa.
 */
export function estimateLaunchCost(
  config: RunConfig,
  models: OpenRouterModel[],
  opts: { thresholdUsd?: number; holdoutRoles?: HoldoutRoles; holdoutStages?: number } = {},
): LaunchCostEstimate {
  const thresholdUsd = opts.thresholdUsd ?? COST_CONFIRM_THRESHOLD_USD;
  const holdoutStages =
    opts.holdoutStages !== undefined
      ? opts.holdoutStages
      : plannedHoldoutStages(config, opts.holdoutRoles ? { roles: opts.holdoutRoles } : {});
  const input = estimateInputFromConfig(config, { holdoutStages });
  const est = estimateRunCost(input, models);
  // Sem o holdout, para separar a parte que NÃO se repete por iteração.
  // E4: com `sampling.repeats: 'auto'` usa o MESMO m já resolvido no `est`
  // (senão o teto poderia escolher outro m e a diferença viraria "holdout").
  const inputResolvido =
    input.mode !== 'compare' && input.samplingRepeats !== undefined
      ? { ...input, samplingRepeats: est.assumptions.repeats }
      : input;
  const semHoldout =
    holdoutStages > 0 ? estimateRunCost({ ...inputResolvido, holdoutStages: 0 }, models) : est;
  const iterations = est.assumptions.iterations;
  const porIter = callsPerIteration(input, est.assumptions);
  const judges = input.judgeModelIds.length;
  // F6: o holdout também é ground-truth nos cenários rotulados (fração).
  const labeled = Math.min(est.assumptions.stages, Math.max(0, Math.floor(input.labeledStages ?? 0)));
  const holdoutUnlabeled =
    est.assumptions.stages > 0
      ? Math.round(holdoutStages * ((est.assumptions.stages - labeled) / est.assumptions.stages))
      : 0;

  const drivers: CostDriver[] = [];
  // E4: holdout do treino também repete m vezes por cenário.
  const mHoldout = Math.max(1, Math.floor(est.assumptions.repeats));
  for (const role of COST_ROLES) {
    const holdoutUsd = est.byRole[role] - semHoldout.byRole[role];
    const usd = semHoldout.byRole[role] * iterations + holdoutUsd;
    let calls = porIter[role] * iterations;
    if (holdoutStages > 0 && role === 'competitor') calls += holdoutStages * 2 * mHoldout;
    if (holdoutStages > 0 && role === 'judge') calls += holdoutUnlabeled * 2 * judges * mHoldout;
    if (usd <= 0 && calls <= 0) continue;
    drivers.push({ role, label: COST_DRIVER_LABEL[role], usd, calls, share: 0 });
  }
  const total = drivers.reduce((s, d) => s + d.usd, 0);
  for (const d of drivers) d.share = total > 0 ? d.usd / total : 0;
  drivers.sort((a, b) => b.usd - a.usd || b.calls - a.calls);

  const budgetUsd = config.budgetUsd;
  return {
    low: est.low,
    high: est.high,
    drivers,
    unpricedModelIds: est.unpricedModelIds,
    unknownPriceModelIds: est.unknownPriceModelIds,
    assumptions: est.assumptions,
    ...(est.shadow ? { shadow: est.shadow } : {}),
    thresholdUsd,
    requiresConfirmation: requiresCostConfirmation(
      est.high,
      [...est.unpricedModelIds, ...est.unknownPriceModelIds],
      thresholdUsd,
    ),
    ...(budgetUsd !== undefined ? { budgetUsd } : {}),
    budgetBelowLow: budgetUsd !== undefined && budgetUsd < est.low,
    budgetBelowHigh: budgetUsd !== undefined && budgetUsd < est.high,
  };
}
