// W2 — PLANO DE RIGOR da SPA (módulo CARREGADO SOB DEMANDA).
//
// O planejador é o MESMO do `--dry-run` do CLI (`src/engine/rigor.ts`, shim
// `./engine/rigor`) e o custo usa o MESMO estimador (`attachRigorCost`), mas o
// motor de rigor + o estimador são um bloco pesado (gateLab/simulação, stats,
// custo): importá-los estaticamente no `NewRun` somava centenas de KB ao chunk
// de entrada (`left#15` ≤ 1,20 MB). Por isso este módulo é importado
// DINAMICAMENTE pelo efeito do formulário — o plano continua sendo o do motor, e
// a SPA não recalcula nada.
//
// O teste de paridade (`test/web-w2.test.ts`) confere o plano daqui contra o
// do `arenaConfigToRunConfig` + `resolveRigor` do CLI para a mesma arena-config.

import { attachRigorCost } from './engine/estimate';
import { applyRigorPlan, formatRigorPlan, resolveRigor, type RigorNoiseInput, type RigorPlan, type RigorResolveOptions } from './engine/rigor';
import {
  DEFAULT_DATAGEN,
  DEFAULT_MAX_OUTPUT_TOKENS,
  jsonOnlyRunPatch,
  parseLanguages,
  TARGET_DELTA_PP_MAX,
  TARGET_DELTA_PP_MIN,
  type ArenaFormState,
} from './arenaForm';
import { AREA_LIVRE } from './lgpd';
import type { OpenRouterModel, ReasoningConfig, ReasoningLevel, RunConfig } from './api';

export { formatRigorPlan };

/** Entrada do plano de rigor do formulário (tudo o que o NewRun já derivou). */
export interface FormRigorPlanInput {
  state: ArenaFormState;
  /** Nº de cenários que a run usaria (NewRun: `plannedStages`). */
  plannedStages: number;
  /** `sampling.maxScenarios` efetivo do `stageFormPlan` (round-trip/auto). */
  maxScenarios?: number;
  /**
   * Biblioteca (`scenarios.from: 'library'`): nº de itens ancorados que o CLI
   * resolveria — a SPA não lê o filesystem, então usa o total planejado.
   */
  libraryAnchored?: number;
  /** `referenceJudging` efetivo (default por modo/eixo). */
  referenceJudging: boolean;
  /** Catálogo de modelos para o custo do plano (ausente = plano sem custo). */
  models?: readonly OpenRouterModel[];
  /** `reasoning` por papel (`reasoningFromTuning` do NewRun). */
  reasoning?: ReasoningConfig;
  /** Teto de gasto efetivo (`budgetUsd`). */
  budgetUsd?: number;
  /** Teto diário da máquina (só o CLI tem; para o aviso do plano). */
  dailyCapUsd?: number;
  /** Ruído medido (o CLI lê perfis/histórico; a SPA usa o padrão do laboratório). */
  noise?: RigorNoiseInput | null;
  /** Tabela de pendências/portões (injetável em teste, como no motor). */
  pending?: RigorResolveOptions['pending'];
  evidence?: RigorResolveOptions['evidence'];
}

export interface FormRigorPlan {
  /**
   * Plano resolvido pelo motor: o MESMO objeto do `--dry-run`/`estimate`
   * (`cost` anexado quando `models` foi informado).
   */
  plan: RigorPlan;
  /** Config que o plano descreve (já com `applyRigorPlan`). */
  config: RunConfig;
  /**
   * `true` = o perfil/alvo veio do estado (`rigor`/`sampling.targetDeltaPp`).
   * `false` = a tela mostra o plano do perfil "rápido" (comportamento de hoje);
   * o config/arquivo NÃO ganha `rigor`.
   */
  explicit: boolean;
  /** Linhas PT-BR do plano — as MESMAS de `formatRigorPlan` (`--dry-run`). */
  lines: string[];
}

/**
 * Resolve o plano de rigor a partir do ESTADO DO FORMULÁRIO — o mesmo caminho
 * para o guiado e para a página completa, e o MESMO `resolveRigor` do CLI. A
 * SPA não recalcula nada: cenários, P(validar), menor ganho certificável,
 * paradas, ruído e custo mínimo/máximo saem do plano do motor.
 *
 * A config montada aqui espelha o `buildConfig()` do NewRun para os campos que
 * o planejador/estimador leem.
 */
export function rigorPlanForForm(input: FormRigorPlanInput): FormRigorPlan {
  const s = input.state;
  const single = s.mode !== 'compare';
  const rawStages = s.customStages?.length ? s.customStages : null;
  const seedCount = !rawStages && s.pack ? s.pack.scenarios.length : 0;
  const languagesParsed = parseLanguages(s.languages);
  const finalistsNum = Math.max(0, Math.min(12, Math.round(s.finalists)));
  const semFinais = !s.duelsOn || finalistsNum === 0;
  const maxTok = parseFloat(s.maxOutputTokens);
  const maxTokens = Number.isFinite(maxTok) && maxTok >= 50 ? Math.round(maxTok) : DEFAULT_MAX_OUTPUT_TOKENS;
  const effortOfId = (id?: string): ReasoningLevel | undefined => {
    const e = id ? s.tuning[id]?.effort : undefined;
    return e ? e : undefined;
  };
  const tempOfId = (id?: string): number | undefined => {
    const t = parseFloat((id ? s.tuning[id]?.temperature : undefined) ?? '');
    return Number.isFinite(t) ? Math.max(0, Math.min(2, t)) : undefined;
  };
  const targetOk =
    typeof s.samplingTargetDeltaPp === 'number' &&
    Number.isFinite(s.samplingTargetDeltaPp) &&
    s.samplingTargetDeltaPp >= TARGET_DELTA_PP_MIN &&
    s.samplingTargetDeltaPp <= TARGET_DELTA_PP_MAX;
  const explicit = s.rigor !== undefined || targetOk;

  const decisionJudge: RunConfig['decisionJudge'] = s.decisionJudge
    ? {
        ...(s.decisionJudge.model ? { decisionModelId: s.decisionJudge.model } : {}),
        ...(s.decisionJudge.autoBand !== undefined ? { autoBand: s.decisionJudge.autoBand } : {}),
        ...(s.decisionJudge.hitlBand !== undefined ? { hitlBand: s.decisionJudge.hitlBand } : {}),
        ...(s.decisionJudge.rubricQuestions !== undefined
          ? { rubricQuestions: s.decisionJudge.rubricQuestions }
          : {}),
        ...(s.decisionJudge.spec !== undefined ? { spec: s.decisionJudge.spec } : {}),
        ...(s.decisionJudge.policy !== undefined ? { policy: s.decisionJudge.policy } : {}),
        ...(s.decisionJudge.panel !== undefined ? { panel: [...s.decisionJudge.panel] } : {}),
        ...(s.decisionJudge.aggregation !== undefined ? { aggregation: s.decisionJudge.aggregation } : {}),
        ...(s.decisionJudge.shadow !== undefined ? { shadow: s.decisionJudge.shadow } : {}),
        ...(s.decisionJudge.shadowRate !== undefined ? { shadowRate: s.decisionJudge.shadowRate } : {}),
      }
    : undefined;
  const sampling: NonNullable<RunConfig['sampling']> = {
    ...(input.maxScenarios !== undefined ? { maxScenarios: input.maxScenarios } : {}),
    ...(targetOk ? { targetDeltaPp: s.samplingTargetDeltaPp } : {}),
    ...(s.mode === 'training' && s.samplingLooks !== undefined ? { looks: s.samplingLooks } : {}),
    ...(s.mode === 'training' && s.samplingSpending !== undefined ? { spending: s.samplingSpending } : {}),
    ...(s.mode !== 'compare' && s.samplingRepeats !== undefined ? { repeats: s.samplingRepeats } : {}),
  };
  const reasoning = input.reasoning ?? {};
  const common = {
    theme: s.theme.trim(),
    stages: Math.max(1, Math.round(input.plannedStages)),
    datagenModelId: s.datagen[0] ?? DEFAULT_DATAGEN,
    judgeModelIds: [...s.judge],
    concurrency: Math.max(1, Math.min(32, Math.round(s.concurrency))),
    timeoutMs: Math.max(1000, Math.min(300000, Math.round(s.timeoutMs))),
    maxOutputTokens: maxTokens,
    ...(rawStages ? { customStages: rawStages } : {}),
    ...(Object.keys(sampling).length ? { sampling } : {}),
    ...(s.complianceArea !== AREA_LIVRE
      ? { compliance: { area: s.complianceArea, includeRessalvas: s.includeRessalvas } }
      : {}),
    ...(s.piiMode === 'synthetic' ? { piiMode: s.piiMode } : {}),
    ...(s.scenarioBrief.trim() ? { scenarioBrief: s.scenarioBrief.trim() } : {}),
    ...(languagesParsed.ok && languagesParsed.languages ? { languages: languagesParsed.languages } : {}),
    ...(seedCount > 0 && s.pack
      ? { scenarioSeed: s.pack.scenarios.map(({ id, ...spec }) => ({ ...(id ? { id } : {}), ...spec })) }
      : {}),
    referenceJudging: input.referenceJudging,
    finalists: finalistsNum,
    ...(semFinais ? { duels: false } : {}),
    judgePasses: (s.twoPassJudge ? 2 : 1) as 1 | 2,
    judgeEngine: s.judgeEngine,
    ...(decisionJudge ? { decisionJudge } : {}),
    ...(s.referenceModel[0] ? { referenceModelId: s.referenceModel[0] } : {}),
    ...(Object.keys(reasoning).length ? { reasoning } : {}),
    ...(single && tempOfId(s.contestantModel[0]) !== undefined ? { temperature: tempOfId(s.contestantModel[0]) } : {}),
    ...jsonOnlyRunPatch(s),
    ...(s.mode === 'training' && s.trainingHoldout !== undefined ? { holdout: { ...s.trainingHoldout } } : {}),
    ...(input.budgetUsd !== undefined ? { budgetUsd: input.budgetUsd } : {}),
    ...(s.rigor !== undefined ? { rigor: s.rigor } : {}),
  };
  let config: RunConfig;
  if (s.mode === 'compare') {
    if (s.compareAxis === 'configs') {
      config = {
        mode: s.mode,
        ...common,
        competitorConfigs: s.competitorConfigs
          .filter((r) => r.modelId)
          .map((r) => {
            const t = parseFloat(r.temperature);
            return {
              modelId: r.modelId,
              ...(Number.isFinite(t) ? { temperature: Math.max(0, Math.min(2, t)) } : {}),
              ...(r.reasoningLevel ? { reasoningLevel: r.reasoningLevel } : {}),
            };
          }),
      };
    } else if (s.competitors.some((id) => effortOfId(id) || tempOfId(id) !== undefined)) {
      config = {
        mode: s.mode,
        ...common,
        competitorAnchor: false,
        competitorConfigs: s.competitors.map((id) => {
          const t = tempOfId(id);
          const e = effortOfId(id);
          return {
            modelId: id,
            ...(t !== undefined ? { temperature: t } : {}),
            ...(e ? { reasoningLevel: e } : {}),
          };
        }),
      };
    } else {
      config = { mode: s.mode, ...common, competitorModelIds: [...s.competitors] };
    }
  } else {
    config = {
      mode: s.mode,
      ...common,
      contestantModelId: s.contestantModel[0] ?? '',
      basePrompt: s.basePrompt.trim() || undefined,
      promptOptimization: s.optimize,
      techniqueIds: s.optimize ? [...s.techniques] : undefined,
      manualVariants: s.optimize ? undefined : s.manualVariants.filter((v) => v.systemPrompt.trim()),
      ...(s.optimize && s.rewriterModel[0] ? { optimizerModelId: s.rewriterModel[0] } : {}),
      ...(s.mode === 'training'
        ? {
            iterations: Math.max(2, Math.min(10, Math.round(s.iterations))),
            ...(s.minGain.trim() !== '' && Number.isFinite(Number(s.minGain))
              ? { minGain: Math.max(0, Math.min(100, Number(s.minGain))) }
              : {}),
            holdoutRatio: Math.max(0, Math.min(0.5, s.holdoutRatio)),
            feedbackDriven: s.feedbackDriven,
          }
        : {}),
    };
  }

  // Sem perfil/alvo explícito a tela ainda mostra o plano do "rápido" (o
  // comportamento de hoje); o config exportado/rodado NÃO ganha `rigor`.
  const planConfig: RunConfig = explicit ? config : ({ ...config, rigor: 'rapido' } as RunConfig);
  const datasetSize = s.library ? Math.max(1, Math.round(input.libraryAnchored ?? input.plannedStages)) : undefined;
  const rawPlan = resolveRigor(planConfig as never, input.noise ?? undefined, datasetSize, {
    ...(input.pending ? { pending: input.pending } : {}),
    ...(input.evidence ? { evidence: input.evidence } : {}),
  });
  const resolvedConfig = applyRigorPlan(planConfig as never, rawPlan) as unknown as RunConfig;
  const plan =
    input.models && input.models.length > 0
      ? attachRigorCost(rawPlan, resolvedConfig as never, input.models as never, {
          ...(input.dailyCapUsd !== undefined ? { dailyCapUsd: input.dailyCapUsd } : {}),
        })
      : rawPlan;
  return { plan, config: resolvedConfig, explicit, lines: formatRigorPlan(plan) };
}
