// ARTEFATO DE REPRODUÇÃO/AUDITORIA de runs (§8.8 do PLANO-PARIDADE).
//
// Dois recursos de operação compartilham a mesma matéria-prima — o `RunRecord`
// salvo em disco — e por isso moram juntos aqui, longe do CLI:
//
//   • `runs reproduce` — reconstrói o config equivalente ao da run salva e a
//     linha de comando EXATA para re-rodá-la;
//   • `runs export`    — emite UM artefato auto-contido (`prompt-builder-run@1`)
//     com config, cenários+gabaritos, system prompts e vereditos do juiz: tudo
//     que se precisa para auditar/reproduzir sem o disco original.
//
// Tudo aqui é PURO (recebe o record, devolve estrutura) — os testes
// (`test/cli-ops.test.ts`) cobrem sem tocar em filesystem.
//
// ⚠️ DOIS DIALETOS DE CONFIG, UM ARTEFATO CADA:
//   • `config` (RunConfig)      — a fonte de verdade LOSSLESS. É o que
//     `parseRunConfig` valida (critério de aceite) e o que o `--config` do CLI
//     re-executa quando o arquivo não tem `format`. Guarda tudo que o
//     arena-config@1 não expressa (budgetUsd, maxPricePerMTok, temperature,
//     customStages com `expected`, `agent`, contratos sem prompt base…).
//   • `arenaConfig` (arena-config@1) — a mesma config no dialeto declarativo
//     documentado (`docs config`), para leitura humana e interoperabilidade.
//     É o "arena-config@1 equivalente" da tarefa; a conversão de volta
//     (arenaConfigToRunConfig) é SEMPRE validada pelos testes.
// A vista arena tem mapeamento inerentemente lossy (ex.: `scenarios` vira
// `scenarioSeed`, não `customStages`) — quem re-rodar com fidelidade total deve
// salvar o `config`, não o `arenaConfig`.

import type {
  Contestant,
  JudgeAuditAggregate,
  PpiBlock,
  RigorPlan,
  RunConfig,
  RunMode,
  RunRecord,
  StageSpec,
  Verdict,
} from './types.js';
import {
  ARENA_CONFIG_FORMAT,
  type ArenaConfigFile,
  type ArenaConfigScenario,
} from './configFile.js';
import { exportableRunRecord } from './engine/runSidecar.js';
import { formatUncertaintyLines, runUncertainty, type RunUncertainty } from './engine/uncertainty.js';
import { auditLabelSuspects, type LabelAuditReport } from './engine/labelAudit.js';
import { formatPpiBlockLines, formatShadowMatrixLines, shadowSummaryText } from './engine/sessionReport.js';

// ----------------------------------------------------------------------------
// runs export — artefato auto-contido
// ----------------------------------------------------------------------------

/** Valor do campo `format` do artefato exportado. */
export const RUN_ARTIFACT_FORMAT = 'prompt-builder-run@1';

/** Contestante resumido: identidade + o system prompt que realmente competiu. */
export interface RunArtifactContestant {
  id: string;
  label: string;
  modelId: string;
  systemPrompt?: string;
  techniqueId?: string;
  isOriginal?: boolean;
}

/** Vereditos de UMA etapa (por contestant), para auditoria sem o disco. */
export interface RunArtifactJudgeStage {
  stageIndex: number;
  /** F5 — etapa não executada por parada antecipada da política de blocos. */
  skipped?: 'early-stop';
  /** F5 — competidores eliminados (`drop`) antes desta etapa: sem célula aqui. */
  eliminatedContestantIds?: string[];
  /** Veredito ternário por contestant (pointwise vs gabarito quando houver). */
  verdictByContestant?: Record<string, Verdict>;
  /** Consenso do juiz: melhor -> pior (quando houve julgamento listwise). */
  rankedContestantIds?: string[];
}

export interface RunArtifact {
  format: typeof RUN_ARTIFACT_FORMAT;
  exportedAt: string;
  /** O record inteiro — custo, placar, lineage, tudo. */
  record: RunRecord;
  /** Specs das etapas executadas (com gabaritos `reference`). */
  stages: StageSpec[];
  /** System prompts dos contestants (o "o que" foi medido). */
  contestants: RunArtifactContestant[];
  judge: {
    judgeModelIds: string[];
    verdictsPorEtapa: RunArtifactJudgeStage[];
  };
  /** F5 — bloco após o qual a política parou (ausente = não houve parada). */
  stoppedAfterBlock?: number;
  /** F5 — competidores eliminados por `drop` (ordem de eliminação). */
  eliminatedContestantIds?: string[];
  /**
   * E6 — incerteza do judge-score por competidor (IC95, n efetivo), grupo de
   * empate estatístico (`tieGroup`), `separated`, `P(melhor)` e os testes
   * líder × rivais (max-T bilateral). É o MESMO bloco do `runs show --json` e a
   * fonte única que o relatório (V3) consome — nunca recalculado no renderizador.
   * Aditivo: records sem `rigor` seguem com o bloco calculado do record.
   */
  uncertainty: RunUncertainty;
  /**
   * Auditoria EXPLÍCITA (IMPL-057/IMPL-112, left#10): o record já traz tudo,
   * mas enterrado — quem audita sem o disco lê aqui a linha do contrato do
   * juiz (comparado com a última run; hash de 12 chars no `detail`) e as filas
   * de revisão HUMANA do gabarito (saturação 100%/0% e needs-human-review).
   * `judgeContract: null` = run sem diagnóstico do juiz (listwise/antiga).
   */
  audit: RunArtifactAudit;
}

/**
 * Bloco `audit` do artefato (IMPL-057/IMPL-112 + V3).
 *
 * V3: a auditoria da RUN sai explícita e autossuficiente no artefato — o que o
 * `runs show` mostra em texto/JSON: incerteza por competidor (E6), sombra do
 * juiz com resumo e matriz (J8), PPI++ (E5) e rótulos suspeitos (D5). Os campos
 * antigos (`judgeContract`/`itemReviewQueue`/`needsHumanReview`) seguem iguais.
 */
export interface RunArtifactAudit {
  judgeContract: {
    hash: string;
    modelIds: string[];
    /** `null` = record anterior à auditoria entre runs (sem comparação gravada). */
    changed: boolean | null;
    line: string | null;
    detail: string | null;
    previousHash: string | null;
  } | null;
  itemReviewQueue: NonNullable<RunRecord['itemSaturation']>['reviewQueue'];
  needsHumanReview: NonNullable<RunRecord['needsHumanReview']>;
  /** E6 — incerteza por competidor (a MESMA de `RunArtifact.uncertainty`). */
  uncertainty: RunUncertainty;
  /** E6 — linhas de texto do bloco de incerteza (as mesmas do `runs show`). */
  uncertaintyLines: string[];
  /** J8 — auditoria da sombra do juiz (ausente = `null`). */
  judgeAudit: JudgeAuditAggregate | null;
  /** J8 — resumo + matriz da sombra em texto (a leitura do `runs show`). */
  judgeAuditLines: string[];
  /** E5 — bloco PPI++ (ouro parcial), quando a run pediu `sampling.estimator: 'ppi'`. */
  ppi: PpiBlock | null;
  /** E5 — linhas do PPI++ (clássica × corrigida, λ, n/N, acerto do juiz). */
  ppiLines: string[];
  /** D5 — auditoria de rótulos suspeitos (`null` sem cenário com `expected`). */
  labelAudit: LabelAuditReport | null;
}

/** O bloco `audit` do artefato — puro, a partir do record. */
export function runArtifactAudit(record: RunRecord): RunArtifactAudit {
  const diag = record.judgeDiagnostics;
  const a = diag?.contractAudit;
  const labelOf = (id: string): string => record.contestants.find((c) => c.id === id)?.label ?? id;
  const uncertainty = runUncertainty(record);
  const ja = record.judgeAudit;
  const judgeAuditLines = ja
    ? [
        shadowSummaryText({ ...ja, runs: 1 }),
        'matriz (rótulo esperado × veredito da sombra):',
        ...formatShadowMatrixLines(ja.confusion).map((l) => `  ${l}`),
      ]
    : [];
  const ppi = record.ppi ?? null;
  return {
    judgeContract: diag
      ? {
          hash: diag.contract.hash,
          modelIds: [...diag.contract.modelIds],
          changed: a ? a.changed : null,
          line: a?.line ?? null,
          detail: a?.detail ?? null,
          previousHash: a?.previousHash ?? null,
        }
      : null,
    itemReviewQueue: record.itemSaturation?.reviewQueue ?? [],
    needsHumanReview: record.needsHumanReview ?? [],
    uncertainty,
    uncertaintyLines: formatUncertaintyLines(uncertainty, labelOf),
    judgeAudit: ja ?? null,
    judgeAuditLines,
    ppi,
    ppiLines: ppi ? formatPpiBlockLines(ppi, labelOf) : [],
    labelAudit: auditLabelSuspects(record),
  };
}

/**
 * Monta o artefato auto-contido de uma run. Puro: `exportedAt` é injetável para
 * teste determinístico.
 */
export function buildRunArtifact(record: RunRecord, exportedAt = new Date().toISOString()): RunArtifact {
  // F5: etapa `skipped: 'early-stop'` NÃO foi executada — fica fora da lista de
  // specs executadas; as `skippedContestants` (células eliminadas) aparecem por
  // etapa em `verdictsPorEtapa`.
  const stages = record.stages
    .filter((s) => !s.skipped)
    .map((s) => s.spec)
    .filter((s): s is StageSpec => s !== undefined);

  const contestants: RunArtifactContestant[] = record.contestants.map((c: Contestant) => ({
    id: c.id,
    label: c.label,
    modelId: c.modelId,
    ...(c.systemPrompt !== undefined ? { systemPrompt: c.systemPrompt } : {}),
    ...(c.techniqueId !== undefined ? { techniqueId: c.techniqueId } : {}),
    ...(c.isOriginal !== undefined ? { isOriginal: c.isOriginal } : {}),
  }));

  const verdictsPorEtapa: RunArtifactJudgeStage[] = record.stages.map((s) => {
    // Preferir o veredito pointwise vs gabarito (o que de fato virou judge-score
    // em variation/training); cair para o consenso listwise em etapa sem gabarito.
    const verdictByContestant =
      s.referenceJudge?.verdictByContestant ?? s.judge?.verdictByContestant;
    const eliminados = Object.entries(s.skippedContestants ?? {})
      .filter(([, motivo]) => motivo === 'eliminated')
      .map(([id]) => id);
    return {
      stageIndex: s.index,
      ...(s.skipped ? { skipped: s.skipped } : {}),
      ...(eliminados.length > 0 ? { eliminatedContestantIds: eliminados } : {}),
      ...(verdictByContestant ? { verdictByContestant } : {}),
      ...(s.judge?.rankedContestantIds?.length
        ? { rankedContestantIds: s.judge.rankedContestantIds }
        : {}),
    };
  });

  // O bloco `audit` já calcula a incerteza (E6) uma vez; o topo reusa o MESMO objeto.
  const audit = runArtifactAudit(record);
  return {
    format: RUN_ARTIFACT_FORMAT,
    exportedAt,
    // D3: artefato auto-contido — `record` com os textos embutidos e SEM o
    // marcador do sidecar (`responsesSidecar`) nem `specIndex` (specs já vêm
    // reidratadas). Em run pequena `exportableRunRecord` devolve o mesmo objeto.
    record: exportableRunRecord(record),
    stages,
    contestants,
    judge: {
      judgeModelIds: [...record.config.judgeModelIds],
      verdictsPorEtapa,
    },
    ...(record.stoppedAfterBlock !== undefined ? { stoppedAfterBlock: record.stoppedAfterBlock } : {}),
    ...(record.eliminatedContestants?.length
      ? { eliminatedContestantIds: [...record.eliminatedContestants] }
      : {}),
    // E6 — bloco de incerteza (determinístico: seeds fixas), calculado do record.
    uncertainty: audit.uncertainty,
    audit,
  };
}

// ----------------------------------------------------------------------------
// runs reproduce — config reconstruído + comando sugerido
// ----------------------------------------------------------------------------

/** Nome do comando do CLI por modo de run. */
export function commandForMode(mode: RunMode): 'compare' | 'vary' | 'train' {
  return mode === 'compare' ? 'compare' : mode === 'variation' ? 'vary' : 'train';
}

/** Nome de arquivo sugerido para o config exportado pela reprodução. */
export function configFileForRun(runId: string): string {
  return `run-${runId}.config.json`;
}

/** Linha de comando EXATA para re-rodar (o `--budget` é obrigatório fora de TTY). */
export function suggestedReproduceCommand(
  mode: RunMode,
  configFile: string,
  budgetUsd: number | undefined,
): string {
  const budget = budgetUsd !== undefined ? String(budgetUsd) : 'none';
  return `prompt-builder ${commandForMode(mode)} --config ${configFile} --budget ${budget}`;
}

/**
 * Reconstrói o RunConfig equivalente ao da run salva.
 *
 * Cópia profunda do `record.config` SEM whitelist de campos: um whitelist aqui
 * seria o terceiro silenciador de campo novo do repo (irmão de
 * `normalizeRunRecord` e `variationConfigFrom`, ver AGENTS.md) — cada campo que
 * faltasse sumiria da reprodução em silêncio. O que se normaliza é só chaves com
 * valor `undefined`, que não sobrevivem ao JSON e sujariam a comparação
 * "campo ausente => campo ausente" de quem audita o artefato.
 */
export function rebuildRunConfig(record: RunRecord): RunConfig {
  const clone = structuredClone(record.config) as unknown as Record<string, unknown>;
  for (const key of Object.keys(clone)) {
    if (clone[key] === undefined) delete clone[key];
  }
  return clone as unknown as RunConfig;
}

function stageSpecToScenario(spec: StageSpec): ArenaConfigScenario {
  return {
    // D2: o id estável do item (biblioteca) sobrevive à vista arena — é o que
    // aparece na recusa `config.scenarios_not_anchored` e ajuda o round-trip.
    ...((spec as { id?: string }).id ? { id: (spec as { id?: string }).id } : {}),
    question: spec.question,
    productContext: spec.productContext,
    maxTokens: spec.maxTokens,
    ...(spec.rubric ? { rubric: spec.rubric } : {}),
    ...(spec.reference ? { reference: spec.reference } : {}),
    ...(spec.expected !== undefined ? { expected: spec.expected } : {}),
    ...(spec.labelSet !== undefined ? { labelSet: spec.labelSet } : {}),
  };
}

/**
 * Vista `arena-config@1` do config — o dialeto declarativo que o assistente
 * Nova Run e `docs config` documentam. Lossy por construção (ver cabeçalho do
 * arquivo); o `config` (RunConfig) segue sendo a fonte de verdade.
 */
export function runConfigToArenaConfig(config: RunConfig): ArenaConfigFile {
  const models: ArenaConfigFile['models'] = {
    datagen: config.datagenModelId,
    judges: [...config.judgeModelIds],
    ...(config.referenceModelId ? { reference: config.referenceModelId } : {}),
    ...(config.optimizerModelId ? { rewriter: config.optimizerModelId } : {}),
  };
  if (config.mode === 'compare') {
    if (config.competitorConfigs?.length) {
      models.competitorConfigs = config.competitorConfigs.map((c) => ({
        model: c.modelId,
        ...(c.temperature !== undefined ? { temperature: c.temperature } : {}),
        ...(c.reasoningLevel ? { reasoning: c.reasoningLevel } : {}),
      }));
    } else {
      models.competitors = [...(config.competitorModelIds ?? [])];
    }
  } else {
    models.contestant = config.contestantModelId;
  }

  const arena: ArenaConfigFile = {
    format: ARENA_CONFIG_FORMAT,
    mode: config.mode,
    theme: config.theme,
    models,
  };

  if (config.scenarioBrief) arena.scenarioBrief = config.scenarioBrief;
  // IMPL-056: sem isto a política de idioma da run sumia na vista arena.
  if (config.languages?.length) arena.languages = [...config.languages];
  // E1: perfil de rigor sobrevive ao round-trip (`runs reproduce`/export).
  if (config.rigor !== undefined) arena.rigor = config.rigor;
  arena.stages = config.stages;

  // Cenários pinados: `customStages` (o que de fato rodou) tem prioridade sobre
  // `scenarioSeed`. Na volta viram `scenarioSeed` — ver o aviso do cabeçalho.
  const pinados = config.customStages?.length ? config.customStages : config.scenarioSeed;
  if (pinados?.length) arena.scenarios = pinados.map(stageSpecToScenario);

  // Prompt base + contratos never-break (no arena-config os contratos vivem no
  // perfil do prompt, que exige `prompt.text`). Sem prompt base a vista arena
  // não os expressa — o `config` (fonte de verdade) os preserva.
  const basePrompt = config.mode === 'compare' ? undefined : config.basePrompt;
  if (basePrompt?.trim()) {
    arena.prompt = {
      text: basePrompt.trim(),
      ...(config.contracts ? { contracts: config.contracts } : {}),
    };
  }

  const effort: NonNullable<ArenaConfigFile['effort']> = {};
  if (config.reasoning?.competitor) effort.competitor = config.reasoning.competitor;
  if (config.reasoning?.judge) effort.judge = config.reasoning.judge;
  if (config.reasoning?.rewriter) effort.rewriter = config.reasoning.rewriter;
  if (config.reasoning?.datagen) effort.datagen = config.reasoning.datagen;
  if (Object.keys(effort).length) arena.effort = effort;

  if (config.mode !== 'compare') {
    const optimize = config.promptOptimization !== false;
    arena.variation = {
      optimize,
      ...(optimize
        ? config.techniqueIds?.length
          ? { techniques: [...config.techniqueIds] }
          : {}
        : config.manualVariants?.length
          ? { manualVariants: config.manualVariants.map((v) => ({ ...v })) }
          : {}),
    };
  }

  if (config.mode === 'training') {
    // E3/P1/P2: candidatos por iteração/fontes; D4: holdout pinado/por data.
    // Só campos LIBERADOS entram na vista arena (os reservados da F2 ficam fora).
    const cand: NonNullable<ArenaConfigFile['training']>['candidates'] = {};
    if (config.candidates?.perIteration !== undefined) cand.perIteration = config.candidates.perIteration;
    if (config.candidates?.sources !== undefined) cand.sources = [...config.candidates.sources];
    arena.training = {
      ...(config.iterations !== undefined ? { iterations: config.iterations } : {}),
      ...(config.minGain !== undefined ? { minGain: config.minGain } : {}),
      ...(config.holdoutRatio !== undefined ? { holdoutRatio: config.holdoutRatio } : {}),
      ...(config.feedbackDriven !== undefined ? { feedbackDriven: config.feedbackDriven } : {}),
      ...(Object.keys(cand).length > 0 ? { candidates: cand } : {}),
      ...(config.holdout !== undefined ? { holdout: { ...config.holdout } } : {}),
    };
  }

  const judging: NonNullable<ArenaConfigFile['judging']> = {};
  if (config.referenceJudging !== undefined) judging.reference = config.referenceJudging;
  if (config.judgePasses !== undefined) judging.passes = config.judgePasses;
  // Juiz de decisão: sem isto a vista arena perdia o motor/modelo do juiz no
  // round-trip (`runs reproduce` → re-rodar). Ausente no config = default `decision`.
  if (config.judgeEngine !== undefined) judging.engine = config.judgeEngine;
  if (config.decisionJudge) {
    const d: NonNullable<NonNullable<ArenaConfigFile['judging']>['decision']> = {};
    if (config.decisionJudge.decisionModelId) d.model = config.decisionJudge.decisionModelId;
    if (config.decisionJudge.autoBand !== undefined) d.autoBand = config.decisionJudge.autoBand;
    if (config.decisionJudge.hitlBand !== undefined) d.hitlBand = config.decisionJudge.hitlBand;
    if (config.decisionJudge.rubricQuestions !== undefined) d.rubricQuestions = config.decisionJudge.rubricQuestions;
    // J6: júri/agregação também sobrevivem ao round-trip (`runs reproduce`,
    // `config export`): sem isto a vista arena perderia o painel da run.
    if (config.decisionJudge.panel !== undefined) d.panel = [...config.decisionJudge.panel];
    if (config.decisionJudge.aggregation !== undefined) d.aggregation = config.decisionJudge.aggregation;
    // J8: sombra do juiz sobrevive ao round-trip (`runs reproduce`,
    // `config export`); sem isto a vista arena perderia a auditoria da run.
    if (config.decisionJudge.shadow !== undefined) d.shadow = config.decisionJudge.shadow;
    if (config.decisionJudge.shadowRate !== undefined) d.shadowRate = config.decisionJudge.shadowRate;
    // J3: sem a definição versionada (nome embutido ou corpo inline) a vista
    // arena perderia qual spec a run usou. O `config` (fonte de verdade) já a
    // preserva; aqui a vista legível a acompanha — `{ path }` não sobrevive
    // (o CLI resolve antes do record, então o que chega é o objeto).
    if (config.decisionJudge.spec !== undefined) d.spec = config.decisionJudge.spec;
    // J7: a política de bandas resolvida sobrevive ao round-trip (`runs
    // reproduce`, `config export`) — sem isto a vista arena perderia as bandas
    // calibradas e a run reproduzida usaria 0,90/0,50 em silêncio.
    if (config.decisionJudge.policy !== undefined) d.policy = config.decisionJudge.policy;
    if (Object.keys(d).length) judging.decision = d;
  }
  if (Object.keys(judging).length) arena.judging = judging;

  const limits: NonNullable<ArenaConfigFile['limits']> = {};
  if (config.maxOutputTokens !== undefined) limits.maxOutputTokens = config.maxOutputTokens;
  if (config.timeoutMs !== undefined) limits.timeoutMs = config.timeoutMs;
  if (config.concurrency !== undefined) limits.concurrency = config.concurrency;
  if (Object.keys(limits).length) arena.limits = limits;

  if (config.duels !== undefined) arena.duels = config.duels;
  if (config.finalists !== undefined) arena.finalists = config.finalists;
  // IMPL-063/IMPL-115 (left#4): o arena-config@1 agora os expressa.
  if (config.scenarioDedup) arena.scenarioDedup = { ...config.scenarioDedup };
  if (config.judgeCascade) arena.judgeCascade = { cheap: [...config.judgeCascade.cheap], strong: config.judgeCascade.strong };
  if (config.compliance) arena.compliance = { ...config.compliance };
  // LGPD (IMPL-042): sem isto uma run "só sintético" reproduzida pelo dialeto
  // arena voltava ao "redigir" (e a revisão `allowPii` se perdia).
  if (config.piiMode) arena.piiMode = config.piiMode;
  if (config.allowPii) arena.allowPii = true;
  // D2/E1/E2 — `sampling`: sem isto a vista arena de uma run ancorada acima de
  // 50 não reimporta (o parser exige o campo) e o plano de rigor perde
  // alvo/paradas. Só campos LIBERADOS vão; os reservados da F2 ficam fora.
  {
    const sampling: NonNullable<ArenaConfigFile['sampling']> = {};
    if (config.sampling?.maxScenarios !== undefined) sampling.maxScenarios = config.sampling.maxScenarios;
    if (config.sampling?.targetDeltaPp !== undefined) sampling.targetDeltaPp = config.sampling.targetDeltaPp;
    if (config.sampling?.looks !== undefined) sampling.looks = config.sampling.looks;
    if (config.sampling?.spending !== undefined) sampling.spending = config.sampling.spending;
    // E4/E5 (V3): repetições por cenário e estimador PPI++ também sobrevivem
    // ao round-trip `runs reproduce`/`config export` (o parser de arena aceita
    // os dois; `libraryGold` é interno do RunConfig cru e não vai na vista).
    if (config.sampling?.repeats !== undefined) sampling.repeats = config.sampling.repeats;
    if (config.sampling?.estimator !== undefined) sampling.estimator = config.sampling.estimator;
    if (Object.keys(sampling).length > 0) arena.sampling = sampling;
  }

  return arena;
}

export interface ReproduceArtifact {
  runId: string;
  /** RunConfig lossless — o que se salva em arquivo para re-rodar com fidelidade. */
  config: RunConfig;
  /** A mesma config no dialeto arena-config@1 (leitura humana/interop; lossy). */
  arenaConfig: ArenaConfigFile;
  suggestedCommand: string;
  /** E1 — plano de rigor gravado no record (ausente em records sem `rigor`). */
  plan?: RigorPlan;
}

/**
 * Monta o payload do `runs reproduce`: config reconstruído + comando sugerido.
 * Puro — o CLI só imprime.
 */
export function buildReproduceArtifact(record: RunRecord): ReproduceArtifact {
  const config = rebuildRunConfig(record);
  // O teto vale para a run inteira: prioriza o do config (o que a run declarou);
  // `record.budgetUsd` cobre records antigos que o guardavam só no envelope.
  const budgetUsd = config.budgetUsd ?? record.budgetUsd;
  return {
    runId: record.id,
    config,
    arenaConfig: runConfigToArenaConfig(config),
    ...(record.plan ? { plan: record.plan } : {}),
    suggestedCommand: suggestedReproduceCommand(
      config.mode,
      configFileForRun(record.id),
      budgetUsd,
    ),
  };
}
