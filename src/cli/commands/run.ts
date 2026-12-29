// `compare` | `vary` | `train` — monta o RunConfig (por flags ou por
// arena-config@1), faz o pre-voo de orcamento e executa ate o fim.

import { promises as fs } from 'node:fs';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { runToCompletion } from '../../orchestrator.js';
import { trainToCompletion } from '../../trainer.js';
import { prepareOptsFor } from '../../prepareRun.js';
import { subscribe, subscribeSession } from '../../events.js';
import { loadRun, loadSession, resolveNoiseCalibration } from '../../storage.js';
import { attachRigorCost, formatShadowSummary, makeCallEstimator } from '../../estimate.js';
import { agentExecFields, agentExecRefusalMessage, parseRunConfig } from '../../runConfigSchema.js';
import { parseArenaConfig, type ArenaConfigFile } from '../../configFile.js';
import { checkRunPii, describeRunPii } from '../../engine/pii.js';
import { arenaConfigToRunConfig, libraryRefFrom } from '../../arenaConfig.js';
import { getProfile, listItems, readHoldoutSplit } from '../../library.js';
import {
  curatedKofN,
  curationStatus,
  curationWarnings,
  hasGabarito,
  labelIssue,
  requireApprovedIssue,
  toStageSpec,
  type LibraryItem,
} from '../../engine/libraryCore.js';
import {
  isHoldoutPlanError,
  resolveHoldoutPlan,
  type ResolvedHoldoutPlan,
} from '../../engine/holdoutPlan.js';
import {
  formatGateSummary,
  formatPowerPlan,
  formatSignificance,
  planPower,
  type PowerPlan,
} from '../../stats.js';
import { holdoutSkipReasonText } from '../../holdout.js';
import { holdoutSkipReasonOf, sessionOutcomeText } from '../../engine/sessionDecision.js';
import { TRAINING_DEFAULT_STAGES } from '../../engine/trainingPolicy.js';
import { JEV_ENGINE_REMOVED_MESSAGE } from '../../engine/judgeEngine.js';
// E1 — planejador de rigor: perfil/alvo → cenários, paradas, variantes, P(validar).
import {
  applyRigorPlan,
  formatRigorPlan,
  isRigorProfile,
  resolveRigor,
  rigorActive,
  type RigorPlan,
} from '../../engine/rigor.js';
// E2 — `--looks`/`--spending`: validação de uso (exit 2) e o mesmo contrato do arquivo.
import { isSpendingScheme, looksListIssue } from '../../engine/training/sequentialPolicy.js';
// E4 — `--repeats` (train/vary): 1..5 ou `auto`; plano/recusas em engine/repeats.
import { formatRepeatsPlanLines, planRepeats, type RepeatsPlan } from '../../engine/repeats.js';
import { resolveJudgeSpecFlag, resolveJudgeSpecRefsInConfig } from '../judgeSpecIo.js';
import { resolveJudgePolicyFlag, resolveJudgePolicyRefsInConfig } from '../judgePolicyIo.js';
import {
  MAX_SCENARIOS_MAX,
  MAX_SCENARIOS_MIN,
  STAGE_COUNT_MAX,
  configuredMaxScenarios,
  librarySelectionIssues,
  scenarioSampleIssues,
  stageCountMessage,
} from '../../engine/stageCount.js';
import { sampleScenarioItems } from '../../engine/scenarioSample.js';
// E5 — ouro parcial (PPI++): isenção da âncora só com `ppi` e o bloco do
// record/`--json`.
import {
  checkGoldSampling,
  filterAnchorIssuesForPpi,
  ppiRequested,
  type PpiGoldStageLike,
} from '../../engine/ppi.js';
import {
  FEATURE_PENDING_CODE,
  FEATURE_PENDING_HINT,
  featurePendingMessage,
  pendingFeatureIssues,
  type PendingFeatureIssue,
} from '../../engine/featureGate.js';
import { CliError, DEFAULT_HINT, EXIT, failAndExit, fmtUsd, renderSpend, toCliError, type Output } from '../output.js';
import { fatalGatewayErrorFromRecord } from '../../openrouter.js';
import { AZURE_SCOPE, azureArena, azureCatalog, azureCredentials, checkAzureFlags, pinAzureConfig } from '../azure.js';
import { installAzureGateway } from '../azureGateway.js';
import { pinTuringConfig, turingArena, turingFile } from '../turing.js';
import { effectiveRoleTimeouts } from '../../roleLimits.js';
import {
  assertNoUnknownConfigKeys,
  closestMatch,
  buildContext,
  checkKey,
  isAgentContext,
  loadCatalog,
  parse,
  readJsonFile,
  resolveHome,
  tryResolveKey,
  type CliContext,
  type NetworkContext,
} from '../context.js';
import {
  budgetUsdOf,
  runPreflight,
  type BudgetChoice,
  type PreflightDeps,
  type PreflightGuard,
  type PreflightReport,
} from '../preflight.js';
import {
  acquireRunLock,
  claimIdempotency,
  configHash,
  dropIdempotency,
  idempotencyConflictError,
  idempotencyFile,
  idempotencyOwnerAlive,
  inspectRunLock,
  readIdempotency,
  runLockedError,
  startHeartbeat,
  updateIdempotency,
  validateIdempotencyKey,
  type IdempotencyRecord,
  type RunLock,
} from '../runLock.js';
import {
  openMachineLedger,
  readDailySnapshot,
  resolveDailyCap,
  type FileSpendLedger,
  type MachineBudgetLedger,
} from '../spendLedger.js';
import { pruneSpendState } from '../spendGuards.js';
import { seedFromId, sortStandings, winnerFromStandings } from '../../engine/duelCore.js';
import { emitCurationWarning, emitRunEvent, emitSessionEventNdjson, truncationFields } from '../ndjson.js';
import { ROLE_LABEL } from '../../budget.js';
import { forceExitNow, installGracefulStop } from '../runControl.js';
import { launchDetached, runAsDetachedChild, takeDetachedJobId, type DetachedBodyHooks } from '../detach.js';
import { REASONING_LEVELS } from '../../reasoning.js';
import { retentionSweep } from '../records.js';
import { recordRunCompletedTelemetry } from './telemetry.js';
import type {
  CostRole,
  PpiBlock,
  RunConfig,
  RunMode,
  RunRecord,
  SessionRecord,
  ReasoningLevel,
  RigorProfile,
  TrainingConfig,
} from '../../types.js';

const OPTIONS = {
  azure: { type: 'boolean' },
  'azure-texto-json': { type: 'boolean' },
  turing: { type: 'string' },
  'azure-turing': { type: 'string' },
  config: { type: 'string', short: 'c' },
  theme: { type: 'string' },
  models: { type: 'string' },
  model: { type: 'string' },
  contestant: { type: 'string' },
  datagen: { type: 'string' },
  judge: { type: 'string', multiple: true },
  reference: { type: 'string' },
  rewriter: { type: 'string' },
  stages: { type: 'string' },
  iterations: { type: 'string' },
  techniques: { type: 'string' },
  'base-prompt': { type: 'string' },
  'base-prompt-file': { type: 'string' },
  'scenario-brief': { type: 'string' },
  // IMPL-056: idiomas do datagen (opt-in, lista por vírgula). Sem a flag, 100% pt-BR.
  languages: { type: 'string' },
  // IMPL-115: modo ECONÔMICO do juiz — `barato1,barato2:forte`.
  'judge-cascade': { type: 'string' },
  // Juiz de decisão (DEFAULT): `decision` = modelo de decisão tipada (com
  // cascata para os `--judge`) | `llm` = painel de juízes puro. Ver
  // `src/decisionJudge.ts`.
  'judge-engine': { type: 'string' },
  // Modelo de decisão do juiz (default `liquid/d1.3-ultra`, snapshot fixado).
  'judge-decision-model': { type: 'string' },
  // J3: definição versionada do juiz (`builtin@1` ou arquivo judge-spec@1).
  'judge-spec': { type: 'string' },
  // J6: júri de modelos de decisão — ids separados por vírgula (2 a 5, sem
  // alias `~`; o primeiro é o principal) e agregação (`unanimous` | `majority`).
  'judge-panel': { type: 'string' },
  'judge-aggregation': { type: 'string' },
  // J7: política de bandas — `default` | `calibrated` | arquivo
  // `judge-bench-policy@1` (gerado por `judge bench fit`).
  'judge-policy': { type: 'string' },
  // REMOVIDA (o JEV saiu do produto): só existe para falhar com a solução
  // (`--judge-decision-model`) em vez do genérico "flag desconhecida".
  'jev-judge-model': { type: 'string' },
  // IMPL-063: dedup SEMÂNTICO dos cenários gerados (embeddings; custo no datagen).
  'semantic-dedup': { type: 'boolean' },
  'effort-competitor': { type: 'string' },
  'effort-judge': { type: 'string' },
  'effort-datagen': { type: 'string' },
  'effort-rewriter': { type: 'string' },
  temperature: { type: 'string' },
  'max-output-tokens': { type: 'string' },
  'judge-passes': { type: 'string' },
  finalists: { type: 'string' },
  'no-duels': { type: 'boolean' },
  'timeout-ms': { type: 'string' },
  'min-gain': { type: 'string' },
  'holdout-ratio': { type: 'string' },
  // E4 — repetições por cenário em train/vary: `1..5` ou `auto` (só chat; o
  // compare usa `repeats` no config, 1..3 — a flag é recusada lá).
  repeats: { type: 'string' },
  // D4 — holdout pinado/por data: `--holdout-by hash|date` (liberada; ver
  // `training.holdout` em agent-docs/rigor.md).
  'holdout-by': { type: 'string' },
  // Reflexao GEPA: deterministic (default) | llm (meta-modelo) | off (F2 §7.5).
  reflection: { type: 'string' },
  budget: { type: 'string' },
  'on-budget': { type: 'string' },
  'max-price-in': { type: 'string' },
  'max-price-out': { type: 'string' },
  'dry-run': { type: 'boolean' },
  yes: { type: 'boolean', short: 'y' },
  force: { type: 'boolean' },
  // IMPL-031 (anti-gasto-N×): repetir a MESMA key anexa à run existente (não
  // gasta de novo); `--allow-concurrent` libera réplica intencional da mesma
  // config (sem o lock `run.locked`).
  'idempotency-key': { type: 'string' },
  'allow-concurrent': { type: 'boolean' },
  // LGPD (IMPL-042): 'synthetic' recusa dado de aparência real; `--allow-pii`
  // = revisei o dado apontado e pode seguir pseudonimizado (modo 'redact').
  'pii-mode': { type: 'string' },
  'allow-pii': { type: 'boolean' },
  // IMPL-090: item de biblioteca não aprovado recusa a run (exit 3) — opt-in.
  'require-approved': { type: 'boolean' },
  // IMPL-030: roda num processo destacado; acompanhe por `runs status/wait/cancel`.
  detach: { type: 'boolean' },
  // IMPL-075: modo AUDITÁVEL — juiz, duelo e gabarito com provedor travado
  // (`allow_fallbacks:false`, `require_parameters:true`); vale sobre o --config.
  auditable: { type: 'boolean' },
  // ── F2: FLAGS OCULTAS (reservadas; fora do --help e do `config example`) ──
  // Preenchem os campos reservados da F2 e caem na MESMA recusa
  // (`config.feature_pending`, exit 3) até a task dona liberar. Ver
  // `src/engine/featureGate.ts` (tabela PENDING_FEATURES) e a receita de
  // liberação no topo daquele arquivo.
  rigor: { type: 'string' },
  'max-scenarios': { type: 'string' },
  'target-delta': { type: 'string' },
  looks: { type: 'string' },
  spending: { type: 'string' },
  candidates: { type: 'string' },
  'technique-stats': { type: 'string' },
} as const;
/** Spec das flags de compare/vary/train — o docs-lint roda os exemplos da doc nela (IMPL-119). */
export { OPTIONS as RUN_OPTIONS };

/** `--pii-mode` validado (uso errado = exit 2, nada gasto). */
export function piiModeFlag(v: unknown): 'redact' | 'synthetic' | undefined {
  if (v === undefined) return undefined;
  if (v === 'redact' || v === 'synthetic') return v;
  throw new CliError('--pii-mode deve ser "redact" ou "synthetic".', EXIT.USAGE, { flag: '--pii-mode', value: v }, {
    code: 'usage.invalid_flag_value',
    hint: 'Use `--pii-mode redact` (pseudonimiza no envio) ou `--pii-mode synthetic` (só dado sintético).',
  });
}

/** `--judge-engine` validado (uso errado = exit 2, nada gasto). Ausente = `decision` (default). */
function judgeEngineFlag(v: unknown): 'decision' | 'llm' | undefined {
  if (v === undefined) return undefined;
  if (v === 'decision' || v === 'llm') return v;
  if (v === 'jev') {
    throw new CliError(`--judge-engine ${JEV_ENGINE_REMOVED_MESSAGE}`, EXIT.USAGE, { flag: '--judge-engine', value: v }, {
      code: 'usage.removed_flag_value',
      hint: 'Troque por `--judge-engine decision` (ou omita: é o default) e, para outro modelo, `--judge-decision-model <id>`.',
    });
  }
  throw new CliError('--judge-engine deve ser "decision" ou "llm".', EXIT.USAGE, { flag: '--judge-engine', value: v }, {
    code: 'usage.invalid_flag_value',
    hint: '`decision` (default) = modelo de decisão tipada (liquid/d1.3-ultra) com cascata para os juízes; `llm` = painel de juízes puro.',
  });
}

/**
 * `--judge-decision-model <id>` (modelo de decisão do juiz). A flag antiga
 * `--jev-judge-model` foi REMOVIDA com o JEV: falha alto (exit 2, nada gasto)
 * com a troca exata — nunca é aceita nem ignorada em silêncio.
 */
function judgeDecisionModelFlag(values: Record<string, unknown>): string | undefined {
  if (values['jev-judge-model'] !== undefined) {
    throw new CliError(
      'a flag --jev-judge-model foi removida (o JEV saiu do produto) — Solução: use --judge-decision-model <id> ' +
        '(default liquid/d1.3-ultra; `prompt-builder decisions models` lista os modelos de decisão).',
      EXIT.USAGE,
      { flag: '--jev-judge-model', value: values['jev-judge-model'] },
      {
        code: 'usage.removed_flag',
        hint: 'Troque `--jev-judge-model <id>` por `--judge-decision-model <id>` (ou omita para o default liquid/d1.3-ultra).',
      },
    );
  }
  const v = values['judge-decision-model'];
  return typeof v === 'string' && v.trim() ? v.trim() : undefined;
}

/**
 * `--judge-cascade barato1,barato2:forte` (IMPL-115) validado — uso errado =
 * exit 2, nada gasto. Os 3 modelos distintos (o forte não pode ser barato).
 */
function judgeCascadeFlag(v: unknown): { cheap: string[]; strong: string } | undefined {
  if (typeof v !== 'string' || !v.trim()) return undefined;
  const [baratos, forte, ...resto] = v.split(':').map((x) => x.trim());
  const cheap = (baratos ?? '')
    .split(',')
    .map((x) => x.trim())
    .filter(Boolean);
  if (resto.length > 0 || !forte || cheap.length !== 2 || new Set([...cheap, forte]).size !== 3) {
    throw new CliError(
      '--judge-cascade deve ser `barato1,barato2:forte` (3 modelos distintos).',
      EXIT.USAGE,
      { flag: '--judge-cascade', value: v },
      {
        code: 'usage.invalid_flag_value',
        // Exemplo SEM modelos com expiração anunciada (skill-install#14): o
        // antigo `google/gemini-2.5-flash-lite` sai do catálogo em 2026-10-20.
        hint: 'Ex.: `--judge-cascade google/gemini-3.8-flash,openai/gpt-5-nano:anthropic/claude-sonnet-4.5`.',
      },
    );
  }
  return { cheap, strong: forte };
}

function n(v: unknown, campo: string): number | undefined {
  if (typeof v !== 'string' || !v.trim()) return undefined;
  const x = Number(v);
  if (!Number.isFinite(x)) {
    throw new CliError(`${campo} deve ser um número.`, EXIT.USAGE, { flag: campo, value: v }, { code: 'usage.invalid_number' });
  }
  return x;
}

function list(v: unknown): string[] | undefined {
  if (typeof v !== 'string' || !v.trim()) return undefined;
  return v
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

/**
 * E2 — `--looks`: `'auto'`, `'off'` ou lista crescente de cenários de seleção
 * (`--looks 50,100,200`). Uso inválido (ex.: `--looks 50,40`) = exit 2, nada
 * gasto — a mesma regra do arquivo (`looksListIssue`).
 */
export function looksFlag(v: unknown): number[] | 'auto' | 'off' | undefined {
  if (v === undefined) return undefined;
  // Testes/chamadores diretos podem passar o valor já tipado (array/auto/off).
  if (Array.isArray(v)) {
    const issue = looksListIssue(v);
    if (issue) {
      throw new CliError(`--looks inválido: ${issue}.`, EXIT.USAGE, { flag: '--looks', value: v }, {
        code: 'usage.invalid_flag_value',
        hint: "Use uma lista estritamente crescente de cenários (ex.: --looks 50,100,200) ou 'auto'/'off'.",
      });
    }
    return [...v];
  }
  if (v === 'auto' || v === 'off') return v;
  const bruto = typeof v === 'string' ? v.trim() : '';
  if (bruto === 'auto' || bruto === 'off') return bruto;
  const partes = bruto.split(',').map((s) => s.trim()).filter(Boolean);
  const nums = partes.map(Number);
  if (partes.length === 0 || nums.some((x) => !Number.isFinite(x) || !Number.isInteger(x))) {
    throw new CliError(
      `--looks deve ser 'auto', 'off' ou uma lista crescente de cenários (inteiros >= 1).`,
      EXIT.USAGE,
      { flag: '--looks', value: v },
      {
        code: 'usage.invalid_flag_value',
        hint: "Ex.: --looks auto, --looks off ou --looks 50,100,200 (cenários de SELEÇÃO acumulados).",
      },
    );
  }
  const issue = looksListIssue(nums);
  if (issue) {
    throw new CliError(`--looks inválido: ${issue}.`, EXIT.USAGE, { flag: '--looks', value: v }, {
      code: 'usage.invalid_flag_value',
      hint: "Use uma lista estritamente crescente de cenários (ex.: --looks 50,100,200) ou 'auto'/'off'.",
    });
  }
  return nums;
}

/** E2 — `--spending`: `'obf'` (default) ou `'pocock'`; outro valor = exit 2. */
export function spendingFlag(v: unknown): 'obf' | 'pocock' | undefined {
  if (v === undefined) return undefined;
  if (isSpendingScheme(v)) return v;
  throw new CliError(`--spending deve ser 'obf' ou 'pocock'.`, EXIT.USAGE, { flag: '--spending', value: v }, {
    code: 'usage.invalid_flag_value',
    hint: "Use --spending obf (default, conservadora no começo) ou --spending pocock (α_k igual em cada parada).",
  });
}

/**
 * E4 — `--repeats <1..5|auto>`: repetições por cenário em `train` e `vary`.
 * Uso inválido (não inteiro 1..5, nem `auto`) = exit 2, nada gasto. No compare
 * a flag é recusada com dica para o `repeats` (1..3) do config.
 */
export function repeatsFlag(v: unknown): number | 'auto' | undefined {
  if (v === undefined) return undefined;
  if (v === 'auto') return 'auto';
  const bruto = typeof v === 'string' ? v.trim() : '';
  const x = bruto === '' ? Number.NaN : Number(bruto);
  if (!Number.isFinite(x) || !Number.isInteger(x) || x < 1 || x > 5) {
    throw new CliError('--repeats deve ser um inteiro entre 1 e 5 ou "auto".', EXIT.USAGE, {
      flag: '--repeats',
      value: v,
    }, {
      code: 'usage.invalid_flag_value',
      hint: 'Ex.: --repeats 3 (cada cenário responde 3×; a nota do cenário é a média) ou --repeats auto.',
    });
  }
  return x;
}

/**
 * E1 — `--rigor <perfil>`: `rapido` | `padrao` | `rigoroso` | `exaustivo`;
 * outro valor = exit 2, nada gasto.
 */
export function rigorFlag(v: unknown): RigorProfile | undefined {
  if (v === undefined) return undefined;
  if (isRigorProfile(v)) return v;
  throw new CliError(
    "--rigor deve ser 'rapido', 'padrao', 'rigoroso' ou 'exaustivo'.",
    EXIT.USAGE,
    { flag: '--rigor', value: v },
    {
      code: 'usage.invalid_flag_value',
      hint: "Ex.: --rigor rigoroso (10 pp/400 cenários) ou --rigor padrao (15 pp/200); veja `prompt-builder estimate -c <arq>`.",
    },
  );
}

/**
 * E1 — `--target-delta <p.p.>`: ganho-alvo (1..50 p.p.) que vence o alvo do
 * perfil; valor inválido = exit 2, nada gasto.
 */
export function targetDeltaFlag(v: unknown): number | undefined {
  if (v === undefined) return undefined;
  const bruto = typeof v === 'string' ? v.trim() : '';
  const x = bruto === '' ? Number.NaN : Number(bruto);
  if (!Number.isFinite(x) || x < 1 || x > 50) {
    throw new CliError('--target-delta deve ser um número de 1 a 50 (p.p.).', EXIT.USAGE, { flag: '--target-delta', value: v }, {
      code: 'usage.invalid_flag_value',
      hint: 'Ex.: --target-delta 10 (menor ganho que você quer certificar, em pontos percentuais).',
    });
  }
  return x;
}

/**
 * P4 — `--technique-stats <arquivo>`: caminho do state `technique-stats@1`
 * (opcional entre sessões, por chave modelo+perfil); vazio/ausente = sem
 * arquivo. Valor vazio = exit 2, nada gasto.
 */
export function techniqueStatsFlag(v: unknown): string | undefined {
  if (v === undefined) return undefined;
  const caminho = typeof v === 'string' ? v.trim() : '';
  if (!caminho) {
    throw new CliError('--technique-stats precisa de um caminho de arquivo.', EXIT.USAGE, {
      flag: '--technique-stats',
      value: v,
    }, {
      code: 'usage.invalid_flag_value',
      hint: 'Ex.: --technique-stats ./tecnicas-stats.json (arquivo technique-stats@1 por modelo+perfil).',
    });
  }
  return caminho;
}

/**
 * E3 — `--candidates <N>`: variantes por iteração (inteiro 1..24). Acima de 6
 * liga a corrida de candidatos (exige `sampling.looks` ≠ 'off'); uso inválido
 * (não inteiro, fora da faixa) = exit 2, nada gasto.
 */
export function candidatesFlag(v: unknown): number | undefined {
  if (v === undefined) return undefined;
  const bruto = typeof v === 'string' ? v.trim() : '';
  const x = bruto === '' ? Number.NaN : Number(bruto);
  if (!Number.isFinite(x) || !Number.isInteger(x) || x < 1 || x > 24) {
    throw new CliError('--candidates deve ser um inteiro entre 1 e 24.', EXIT.USAGE, { flag: '--candidates', value: v }, {
      code: 'usage.invalid_flag_value',
      hint: 'Ex.: --candidates 12 (acima de 6 liga a corrida de candidatos; exige sampling.looks ≠ off).',
    });
  }
  return x;
}

/**
 * `--holdout-by hash|date` (D4): validação de uso (exit 2, nada gasto). A
 * flag é visível no `--help` (liberada pela receita do §6, regra 22).
 */
export function holdoutByFlag(v: unknown): 'hash' | 'date' | undefined {
  if (v === undefined) return undefined;
  if (v === 'hash' || v === 'date') return v;
  throw new CliError("--holdout-by deve ser 'hash' ou 'date'.", EXIT.USAGE, { flag: '--holdout-by', value: v }, {
    code: 'usage.invalid_flag_value',
    hint: "Use --holdout-by hash (default: split intercalado por posição) ou --holdout-by date (holdout = itens com observedAt mais recente).",
  });
}

/**
 * F2 — flags do roadmap → campos equivalentes no RunConfig. As flags ainda
 * RESERVADAS caem na recusa do gate (`pendingFeatureIssues`, antes do zod);
 * as já liberadas (`--max-scenarios` D2, `--judge-panel`/`--judge-aggregation`
 * J6, ...) seguem pelo schema normal com a MESMA validação do arquivo.
 */
export function pendingFlagFields(values: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const rigor = rigorFlag(values.rigor);
  if (rigor !== undefined) out.rigor = rigor;

  const sampling: Record<string, unknown> = {};
  if (values['max-scenarios'] !== undefined) {
    const x = Number(values['max-scenarios']);
    sampling.maxScenarios = Number.isFinite(x) ? x : values['max-scenarios'];
  }
  const targetDelta = targetDeltaFlag(values['target-delta']);
  if (targetDelta !== undefined) sampling.targetDeltaPp = targetDelta;
  if (values.looks !== undefined) sampling.looks = looksFlag(values.looks);
  if (values.spending !== undefined) sampling.spending = spendingFlag(values.spending);
  const repeats = repeatsFlag(values.repeats);
  if (repeats !== undefined) sampling.repeats = repeats;
  if (Object.keys(sampling).length > 0) out.sampling = sampling;

  const decisionJudge: Record<string, unknown> = {};
  if (values['judge-panel'] !== undefined) {
    decisionJudge.panel = list(values['judge-panel']) ?? [values['judge-panel']];
  }
  if (values['judge-aggregation'] !== undefined) decisionJudge.aggregation = values['judge-aggregation'];
  if (values['judge-spec'] !== undefined) decisionJudge.spec = values['judge-spec'];
  if (Object.keys(decisionJudge).length > 0) out.decisionJudge = decisionJudge;

  if (values['holdout-by'] !== undefined) out.holdout = { by: values['holdout-by'] };
  if (values.candidates !== undefined) {
    out.candidates = {
      ...((out.candidates as Record<string, unknown> | undefined) ?? {}),
      perIteration: candidatesFlag(values.candidates),
    };
  }
  if (values['technique-stats'] !== undefined) {
    const caminho = techniqueStatsFlag(values['technique-stats']);
    out.candidates = {
      ...((out.candidates as Record<string, unknown> | undefined) ?? {}),
      ...(caminho !== undefined ? { techniqueStats: { path: caminho } } : {}),
    };
  }
  return out;
}

/**
 * F2 — erro do CLI para campo reservado presente (o MESMO código/dica no
 * `config validate`, no `--config`, nas flags e no MCP via `configFromJson`).
 */
export function featurePendingCliError(issues: readonly PendingFeatureIssue[], message?: string): CliError {
  return new CliError(message ?? featurePendingMessage(issues), EXIT.CONFIG, { pending: issues }, {
    code: FEATURE_PENDING_CODE,
    hint: FEATURE_PENDING_HINT,
  });
}

/**
 * `--effort-*`: valor fora dos 7 degraus é USO (exit 2) citando a flag —
 * cli#20: antes seguia para o schema e voltava como `config.invalid` com a
 * dica "valide o arquivo", sem arquivo nenhum na história.
 */
function effort(v: unknown, flag: string): ReasoningLevel | undefined {
  if (typeof v !== 'string' || !v.trim()) return undefined;
  const nivel = v.trim();
  if ((REASONING_LEVELS as readonly string[]).includes(nivel)) return nivel as ReasoningLevel;
  const sugestao = closestMatch(nivel, REASONING_LEVELS);
  throw new CliError(
    `${flag} "${nivel}" inválido: use ${REASONING_LEVELS.join('|')}.`,
    EXIT.USAGE,
    { flag, value: nivel, accepted: [...REASONING_LEVELS] },
    {
      code: 'usage.invalid_flag_value',
      hint: `${sugestao ? `Quis dizer \`${flag} ${sugestao}\`? ` : ''}O que cada modelo aceita: \`prompt-builder models show <id>\`.`,
    },
  );
}

/**
 * Orcamento. `none` = sem teto. **Ausente e sem TTY = recusa**: um agente
 * autonomo rodando sem teto por omissao e exatamente o risco que se quer
 * evitar; melhor um erro claro antes de gastar do que uma fatura surpresa.
 * A recusa em si (`usage.budget_required`) e do pre-voo (`../preflight.ts`):
 * assim o `--dry-run` a reporta com a estimativa em vez de morrer antes dela.
 * Valor malformado continua erro de uso imediato.
 */
export function resolveBudget(values: Record<string, unknown>, warn: (m: string) => void): BudgetChoice {
  const raw = values.budget;
  if (typeof raw === 'string' && raw.trim()) {
    if (raw.trim().toLowerCase() === 'none') return { kind: 'none' };
    const v = Number(raw);
    if (!Number.isFinite(v) || v <= 0) {
      throw new CliError('--budget deve ser um valor em USD maior que zero, ou "none".', EXIT.USAGE, { value: raw }, {
        code: 'usage.invalid_budget',
        hint: 'Use `--budget 5` (teto de US$ 5) ou `--budget none` (sem teto, assumindo o custo).',
      });
    }
    return { kind: 'usd', usd: v };
  }
  if (isAgentContext()) return { kind: 'missing' };
  warn('Sem --budget: rodando SEM teto de gasto.');
  return { kind: 'unset' };
}

/**
 * `scenarios.from: 'library'` do arena-config@1: resolve os itens da
 * biblioteca em customStages e RECUSA (exit 3) itens sem gabarito ou com
 * rótulo curto sem labelSet. Exportado para `config validate` e `estimate`
 * (misc.ts) — revisão IMPL-003: antes só o `readConfigFile` conferia, e
 * `config validate` dizia "válido" para um arquivo que `vary --config` recusa.
 */
/**
 * IMPL-090 (R-22:REC-7) — curadoria dos itens de biblioteca que a run usa:
 * `k de n` curados (aprovado E com o `contentHash` do conteúdo atual) e o
 * aviso AGREGADO dos não aprovados. Sem bloqueio por default (bloqueio total =
 * curadoria nunca acontece com mantenedor solo).
 */
export interface LibraryCuration {
  profile: string;
  curated: number;
  total: number;
  /** `"k de n itens curados"` (o texto do resultado). */
  curatedKofN: string;
  unapproved: Array<{ id: string; state: string }>;
  /** Aviso agregado (um só, nunca um por item) — vira `run.warning`. */
  warnings: string[];
}

export interface ResolveLibraryOptions {
  /** `--require-approved`: QUALQUER item não aprovado recusa (exit 3). */
  requireApproved?: boolean;
  /** Recebe a curadoria dos itens selecionados (só quando a config usa a biblioteca). */
  onCuration?: (c: LibraryCuration) => void;
}

/**
 * Holdout com item não aprovado (IMPL-090 crit. 3): a confirmação final não
 * pode se apoiar em cenário que ninguém revisou. Vale quando o perfil USA
 * curadoria (algum item selecionado tem `state`) — sem curadoria nenhuma,
 * recusar travaria toda sessão de mantenedor solo; aí só avisa. O split é o
 * MESMO do trainer (`splitHoldout` sobre os cenários na ordem da seleção).
 */
function holdoutCurationIssue(
  selecionados: LibraryItem[],
  plan: ResolvedHoldoutPlan<LibraryItem>,
): { issue: string; holdoutIds: string[]; enforced: boolean } | null {
  if (plan.strength !== 'holdout') return null;
  const issue = requireApprovedIssue(plan.holdout);
  if (!issue) return null;
  return {
    issue,
    holdoutIds: plan.holdout.map((i) => i.id),
    enforced: selecionados.some((i) => typeof i.state === 'string'),
  };
}

export async function resolveArenaLibrary(
  file: ArenaConfigFile,
  config: RunConfig,
  opts: ResolveLibraryOptions = {},
): Promise<RunConfig> {
  // F1/P0.1: `scenarios.from: 'library'` — o config aponta o banco curado
  // estável em <data-dir>/library/. Resolvido AQUI (fs é assíncrono): os
  // itens viram customStages e os SEM GABARITO são RECUSADOS (paridade com o
  // 409 do prompt-arena — sem âncora não há evolução comparável).
  const lib = libraryRefFrom(file);
  if (lib) {
    const itens = await listItems(lib.profile);
    const disponiveis = lib.ids?.length ? itens.filter((i) => lib.ids!.includes(i.id)) : itens;
    if (!disponiveis.length) {
      throw new CliError(
        `Biblioteca "${lib.profile}" sem itens${lib.ids?.length ? ` para os ids ${lib.ids.join(', ')}` : ''}. Rode \`prompt-builder library add/seed --profile ${lib.profile}\`.`,
        EXIT.CONFIG,
      );
    }
    const maxScenarios = configuredMaxScenarios(config.sampling);
    // E5 — ouro parcial (PPI++): só compare/vary (parsers já recusam no treino).
    // Com `ppi` as DUAS regras que barram entrada sem ouro caem: itens sem
    // `reference`/`expected` são aceitos (julgados contra gabarito de IA) e a
    // âncora obrigatória acima de 50 cai. O resto (teto, curadoria, holdout,
    // labelSet) continua.
    const ppi = ppiRequested(config.mode, config.sampling);
    // D2 — `scenarios.sample`: amostragem determinística/estratificada ANTES
    // das checagens de âncora/curadoria — só o que vai RODAR precisa estar
    // ancorado. Sem `sample`, a seleção inteira segue como hoje.
    let selecionados: LibraryItem[];
    if (lib.sample !== undefined) {
      const sampleIssues = scenarioSampleIssues(lib.sample, maxScenarios);
      if (sampleIssues.length > 0) {
        throw new CliError(stageCountMessage(sampleIssues), EXIT.CONFIG, { issues: sampleIssues }, {
          code: sampleIssues[0]!.code,
          ...(sampleIssues[0]!.hint ? { hint: sampleIssues[0]!.hint } : {}),
        });
      }
      const size = lib.sample.size;
      if (typeof size !== 'number') {
        throw new CliError(
          'scenarios.sample.size é obrigatório (inteiro 1..5000) quando `scenarios.sample` existe.',
          EXIT.CONFIG,
          { sample: lib.sample },
          { code: 'config.invalid' },
        );
      }
      try {
        const amostra = sampleScenarioItems(disponiveis, {
          size,
          ...(lib.sample.stratifyBy !== undefined
            ? { stratifyBy: lib.sample.stratifyBy as 'label' | 'dimensionTags' | 'tier' }
            : {}),
          ...(typeof lib.sample.seed === 'number' ? { seed: lib.sample.seed } : {}),
        });
        selecionados = amostra.selected;
      } catch (err) {
        throw new CliError(`scenarios.sample inválido: ${(err as Error).message}`, EXIT.CONFIG, { sample: lib.sample }, {
          code: 'config.invalid',
        });
      }
    } else {
      selecionados = disponiveis;
    }
    // E1 — perfil confirmatório + `sampling.maxScenarios`: o teto explícito
    // vence o perfil e a seleção é cortada ao teto (o planejador avisa o
    // shortfall e o que deixou de ser certificável). Sem rigor, D2 recusa como
    // antes (`librarySelectionIssues`).
    const perfilRigor = config.rigor;
    if (
      maxScenarios !== undefined &&
      selecionados.length > maxScenarios &&
      (perfilRigor === 'padrao' || perfilRigor === 'rigoroso' || perfilRigor === 'exaustivo')
    ) {
      selecionados = selecionados.slice(0, maxScenarios);
    }
    const semGabarito = selecionados.filter((i) => !hasGabarito(i));
    if (!ppi && semGabarito.length) {
      const ids = semGabarito.map((i) => i.id);
      throw new CliError(
        `Evolve recusa itens SEM gabarito (reference ou expected) — paridade com o 409 do prompt-arena: ${ids.join(', ')}. ` +
          `Corrija com \`prompt-builder library verify --profile ${lib.profile}\`.`,
        EXIT.CONFIG,
        { ids },
        {
          code: 'config.scenarios_not_anchored',
          hint: 'Acima de 50 cenários, todos precisam de âncora; `prompt-builder library verify --profile <id>` lista os sem gabarito.',
        },
      );
    }
    // IMPL-003: os itens viram customStages DEPOIS do parseRunConfig da
    // tradução — sem esta checagem um item antigo de rótulo curto sem
    // labelSet escaparia da regra do schema.
    const semLabelSet = selecionados
      .map((i) => ({ id: i.id, erro: labelIssue(i) }))
      .filter((x): x is { id: string; erro: string } => x.erro !== null);
    if (semLabelSet.length) {
      throw new CliError(
        `Itens com rótulo esperado sem labelSet válido: ${semLabelSet
          .map((x) => `${x.id} (${x.erro})`)
          .join('; ')}. Corrija com \`prompt-builder library verify --profile ${lib.profile}\`.`,
        EXIT.CONFIG,
      );
    }
    // D2 — teto por origem: biblioteca sem `sampling.maxScenarios` segue a
    // seleção inteira (até o teto absoluto de 5000); com o campo, a seleção
    // não pode excedê-lo (use `scenarios.sample` para reduzir).
    const capIssues = filterAnchorIssuesForPpi(
      config.mode,
      config.sampling,
      librarySelectionIssues({
        selected: selecionados,
        ...(maxScenarios !== undefined ? { maxScenarios } : {}),
      }),
    );
    if (capIssues.length > 0) {
      throw new CliError(stageCountMessage(capIssues), EXIT.CONFIG, { issues: capIssues }, {
        code: capIssues[0]!.code,
        ...(capIssues[0]!.hint ? { hint: capIssues[0]!.hint } : {}),
      });
    }
    // D4 — split de holdout pelo MESMO resolvedor dos outros três lugares
    // (`resolveHoldoutPlan`): lê o papel dos itens no split pinado do perfil
    // (se houver), valida pinned/data (recusa exit 3 com os ids) e devolve os
    // avisos de quase-duplicata para a narração da run.
    config.libraryProfile = lib.profile;
    let holdoutPlan: ResolvedHoldoutPlan<LibraryItem> | undefined;
    if (config.mode === 'training') {
      try {
        const splitExistente =
          config.holdout?.pinned === true ? await readHoldoutSplit(lib.profile) : undefined;
        if (splitExistente?.error) {
          throw new CliError(
            `${splitExistente.error} (perfil "${lib.profile}").`,
            EXIT.CONFIG,
            { profile: lib.profile },
            {
              code: 'library.holdout_split_invalid',
              hint:
                `Corrija/remova library/${lib.profile}/holdout-split.json ou rode ` +
                `\`prompt-builder library holdout rotate --profile ${lib.profile}\`.`,
            },
          );
        }
        holdoutPlan = resolveHoldoutPlan(selecionados, config, splitExistente?.split?.roles);
      } catch (err) {
        if (isHoldoutPlanError(err)) {
          throw new CliError(err.message, EXIT.CONFIG, { ids: err.ids, profile: lib.profile }, {
            code: err.code,
          });
        }
        throw err;
      }
    }
    // IMPL-090: curadoria (k de n) + recusas opt-in/holdout ANTES de gastar.
    const status = curationStatus(selecionados);
    const curation: LibraryCuration = {
      profile: lib.profile,
      curated: status.curated,
      total: status.total,
      curatedKofN: curatedKofN(selecionados),
      unapproved: status.unapproved,
      warnings: curationWarnings(selecionados),
    };
    // D4 — avisos do plano de holdout (quase-duplicatas de fronteira, etc.).
    for (const w of holdoutPlan?.warnings ?? []) curation.warnings.push(w);
    if (opts.requireApproved) {
      const issue = requireApprovedIssue(selecionados);
      if (issue) {
        throw new CliError(`--require-approved: ${issue}.`, EXIT.CONFIG, { curation }, {
          code: 'library.unapproved_items',
          hint:
            'Aprove os itens na curadoria (estado `aprovado` com o contentHash do conteúdo atual) ou rode sem ' +
            '--require-approved — a run relata `k de n` curados e avisa, sem bloquear.',
        });
      }
    }
    const holdout = holdoutPlan ? holdoutCurationIssue(selecionados, holdoutPlan) : null;
    if (holdout?.enforced) {
      throw new CliError(`Holdout com item não aprovado — a confirmação final exige 100% aprovados: ${holdout.issue}.`, EXIT.CONFIG, {
        curation,
        holdoutIds: holdout.holdoutIds,
      }, {
        code: 'library.unapproved_holdout',
        hint:
          'Aprove os itens do holdout (details.holdoutIds) ou selecione só itens aprovados (`scenarios.ids`); ' +
          '`training.holdoutRatio: 0` roda sem holdout — e o campeão sai NÃO validado.',
      });
    }
    if (holdout) {
      curation.warnings.push(
        `o holdout usa ${holdout.holdoutIds.length} cenário(s) sem curadoria — a confirmação final não se apoia em item revisado.`,
      );
    }
    opts.onCuration?.(curation);
    config.customStages = selecionados.map((i) => toStageSpec(i));
    config.stages = selecionados.length;
    if (ppi) {
      // E5 — ouro parcial:
      //   • o veredito do juiz nos itens COM ouro (`expected`) vem da sombra
      //     `pipeline` (J8) taxa 1 — o MESMO procedimento (gabarito de IA +
      //     juiz) aplicado aos itens sem ouro;
      //   • itens sem ouro são julgados contra gabarito de IA como um cenário
      //     gerado → liga `referenceJudging` se o modo não o trazia;
      //   • grava a proveniência do ouro do perfil em `libraryGold` (o
      //     orquestrador confere se os `expected` são exatamente os sorteados).
      // A sombra só é LIGADA quando o ouro é uma amostra aleatória válida
      // (`gold sample` + todos os sorteados na seleção rotulados): com ouro
      // convenience o estimador está desligado e não há por que pagar sombra.
      const perfil = await getProfile(lib.profile);
      const goldSelecionado = selecionados.some((i) => i.expected !== undefined);
      // Perfil com ouro e sem `goldSampling` declarado = ouro escolhido à mão
      // (`convenience`): o estimador fica DESLIGADO com aviso explícito.
      const samplingDeclarada =
        perfil?.goldSampling ?? (goldSelecionado ? ('convenience' as const) : undefined);
      const goldCheck = checkGoldSampling(
        selecionados.map((i) => ({
          ...(i.id ? { id: i.id } : {}),
          ...(i.expected !== undefined ? { expected: i.expected } : {}),
        })),
        perfil
          ? {
              ...(samplingDeclarada !== undefined ? { sampling: samplingDeclarada } : {}),
              ...(perfil.goldSample?.ids ? { sampledIds: [...perfil.goldSample.ids] } : {}),
            }
          : undefined,
      );
      if (goldCheck.ok) {
        config.decisionJudge = {
          ...(config.decisionJudge ?? {}),
          shadow: 'pipeline',
          shadowRate: 1,
        };
      }
      if (semGabarito.length > 0) config.referenceJudging = true;
      config.libraryGold = {
        profile: lib.profile,
        ...(samplingDeclarada !== undefined ? { sampling: samplingDeclarada } : {}),
        ...(perfil?.goldSample?.ids ? { sampledIds: [...perfil.goldSample.ids] } : {}),
      };
    }
    // D2 — reimportação: acima de 50 a biblioteca rodou a seleção inteira SEM
    // `sampling.maxScenarios`; o record grava o teto efetivo (= seleção) para
    // `runs export`/`reproduce` devolverem um config que reimporta.
    if (selecionados.length > STAGE_COUNT_MAX && config.sampling?.maxScenarios === undefined) {
      config.sampling = {
        ...(config.sampling ?? {}),
        maxScenarios: Math.min(MAX_SCENARIOS_MAX, Math.max(MAX_SCENARIOS_MIN, selecionados.length)),
      };
    }
  }
  return config;
}

/**
 * Lê e valida `--config` (arena-config@1 ou RunConfig cru). Todo problema de
 * config sai como `CliError(EXIT.CONFIG)` = exit 3 — exportado para o teste
 * de contrato do exit code (IMPL-003).
 */
export async function readConfigFile(
  file: string,
  pii: { allowPii?: boolean; piiMode?: 'redact' | 'synthetic' } = {},
  opts: ConfigFromJsonOptions = {},
): Promise<RunConfig> {
  // J3: `{ path }` de `judging.decision.spec` é relativo ao ARQUIVO de config.
  let input = await readJsonFile(file);
  if (opts.azure) input = azureArena(input, opts.azureTextoJson);
  if (opts.turing) input = turingArena(input);
  return configFromJson(input, pii, { ...opts, baseDir: path.dirname(path.resolve(file)) });
}

export interface ConfigFromJsonOptions {
  azure?: boolean;
  azureTextoJson?: boolean;
  turing?: boolean;
  /**
   * Só LÊ/estima (nada executa): aceita config de modo agente. Default false —
   * quem vai RODAR a config recusa `agent`/`agentTask` (ver `agentExecFields`).
   */
  inspectOnly?: boolean;
  /** IMPL-090: `--require-approved` e o relato de curadoria (ver `resolveArenaLibrary`). */
  library?: ResolveLibraryOptions;
  /** J3: diretório-base para resolver `{ path }` da definição do juiz (o do `--config`). */
  baseDir?: string;
  /**
   * D2 — `--max-scenarios <N>` com `--config`: sobrescreve `sampling.maxScenarios`
   * no JSON cru ANTES do parse (senão a flag seria ignorada em silêncio e uma
   * lista inline de 200 sem o campo no arquivo não passaria).
   */
  maxScenarios?: number;
  /** E2 — `--looks`/`--spending` com `--config`: sobrescrevem `sampling.*` no JSON cru antes do parse. */
  looks?: number[] | 'auto' | 'off';
  spending?: 'obf' | 'pocock';
  /** E4 — `--repeats` com `--config`: sobrescreve `sampling.repeats` antes do parse. */
  repeats?: number | 'auto';
  /** E3 — `--candidates <N>` com `--config`: sobrescreve `candidates.perIteration` no JSON cru antes do parse. */
  candidatesPerIteration?: number;
  /** D4 — `--holdout-by` com `--config`: sobrescreve `training.holdout.by` antes do parse. */
  holdoutBy?: 'hash' | 'date';
  /** E1 — `--rigor <perfil>` com `--config`: sobrescreve `rigor` antes do parse. */
  rigor?: RigorProfile;
  /** E1 — `--target-delta <p.p.>` com `--config`: sobrescreve `sampling.targetDeltaPp`. */
  targetDeltaPp?: number;
  /**
   * P4 — `--technique-stats <arquivo>` com `--config`: sobrescreve
   * `training.candidates.techniqueStats.path` (arena) ou
   * `candidates.techniqueStats.path` (RunConfig cru) antes do parse.
   */
  techniqueStatsPath?: string;
}

/**
 * O MESMO caminho do `--config`, a partir do JSON já lido: dialeto, schema,
 * fail-closed de chave desconhecida (IMPL-093), avisos de chave descontinuada
 * e a biblioteca (`scenarios.from: 'library'`). Exportado para o servidor MCP
 * — antes ele refazia só o parse e perdia a biblioteca e o fail-closed.
 */
export async function configFromJson(
  input: unknown,
  pii: { allowPii?: boolean; piiMode?: 'redact' | 'synthetic' } = {},
  opts: ConfigFromJsonOptions = {},
): Promise<RunConfig> {
  // Modo agente EXECUTA comando nesta máquina (setup[]/verify[]): pelo
  // `--config` de compare/vary/train (e pelo MCP, que usa este caminho) ele
  // pulava o portão de config executável do `agents run` (IMPL-099). A recusa
  // olha o JSON cru ANTES do parse (a mensagem não depende de a config agente
  // ser válida — arena-agent-config@1 também cai aqui) e o resultado depois.
  if (!opts.inspectOnly) refuseAgentExec(input);
  const config = await configFromJsonUnchecked(input, pii, opts.library, opts.baseDir, {
    ...(opts.maxScenarios !== undefined ? { maxScenarios: opts.maxScenarios } : {}),
    ...(opts.targetDeltaPp !== undefined ? { targetDeltaPp: opts.targetDeltaPp } : {}),
    ...(opts.looks !== undefined ? { looks: opts.looks } : {}),
    ...(opts.spending !== undefined ? { spending: opts.spending } : {}),
    ...(opts.repeats !== undefined ? { repeats: opts.repeats } : {}),
  }, opts.holdoutBy, opts.candidatesPerIteration, opts.rigor, opts.techniqueStatsPath);
  if (!opts.inspectOnly) refuseAgentExec(config);
  return config;
}

/**
 * E1 — `rigor` confirmatório + `sampling.maxScenarios`: o teto explícito vence
 * o perfil, mas a lista pinada acima do teto ainda faria o schema/D2 recusar
 * antes de o planejador cortar. Aqui a lista (inline) é cortada ANTES do parse
 * e `stages` acompanha; a biblioteca é cortada em `resolveArenaLibrary`. Sem
 * `rigor`, o comportamento (e as recusas) da D2 ficam idênticos.
 */
function preTrimScenariosForRigor(json: unknown, rigorOverride?: RigorProfile): unknown {
  if (!json || typeof json !== 'object' || Array.isArray(json)) return json;
  const cru = json as Record<string, unknown>;
  const rigor = (rigorOverride ?? cru.rigor) as RigorProfile | undefined;
  const confirmatorio = rigor === 'padrao' || rigor === 'rigoroso' || rigor === 'exaustivo';
  if (!confirmatorio) return json;
  const max = configuredMaxScenarios(cru.sampling);
  if (max === undefined) return json;
  const isArena = typeof cru.format === 'string';
  const listKey = isArena ? 'scenarios' : 'customStages';
  const lista = cru[listKey];
  if (Array.isArray(lista) && lista.length > max) {
    const next: Record<string, unknown> = { ...cru, [listKey]: lista.slice(0, max) };
    const rawStages = typeof next.stages === 'number' && Number.isFinite(next.stages) ? next.stages : undefined;
    if (rawStages !== undefined && rawStages > max) next.stages = max;
    return next;
  }
  if (!isArena) {
    const seed = cru.scenarioSeed;
    const rawStages = typeof cru.stages === 'number' && Number.isFinite(cru.stages) ? cru.stages : undefined;
    if (Array.isArray(seed) && rawStages !== undefined && seed.length >= rawStages && seed.length > max) {
      return { ...cru, scenarioSeed: seed.slice(0, max), stages: Math.min(rawStages, max) };
    }
  }
  return json;
}

function refuseAgentExec(config: unknown): void {
  const campos = agentExecFields(config);
  if (campos.length === 0) return;
  throw new CliError(agentExecRefusalMessage(campos), EXIT.CONFIG, { fields: campos }, {
    code: 'config.agent_requires_agents_run',
    hint: 'Use `prompt-builder agents run --config <arena-agent-config@1>` — o portão revisa e pina o SHA-256 do que vai executar.',
  });
}

/**
 * P4 — resolve o caminho de `training.candidates.techniqueStats` (arena) ou
 * `candidates.techniqueStats` (RunConfig cru) relativo ao ARQUIVO de config.
 * Caminho absoluto fica intocado; sem `baseDir` (MCP/API) o trainer resolve
 * contra o cwd. O arquivo é opcional: não se valida existência aqui (ausente =
 * primeira sessão; inválido/outro modelo = ignorado com aviso no treino).
 */
function resolveTechniqueStatsPathInConfig(json: unknown, baseDir?: string): unknown {
  if (!baseDir || !json || typeof json !== 'object' || Array.isArray(json)) return json;
  const cru = json as Record<string, unknown>;
  const objeto = (v: unknown): Record<string, unknown> | undefined =>
    v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
  const aplicar = (
    candidates: Record<string, unknown> | undefined,
  ): { candidates?: Record<string, unknown>; changed: boolean } => {
    const stats = objeto(candidates?.techniqueStats);
    const p = stats?.path;
    if (typeof p !== 'string' || !p.trim() || path.isAbsolute(p)) return { candidates, changed: false };
    return {
      candidates: {
        ...(candidates ?? {}),
        techniqueStats: { ...(stats ?? {}), path: path.resolve(baseDir, p.trim()) },
      },
      changed: true,
    };
  };
  if (typeof cru.format === 'string') {
    const training = objeto(cru.training);
    if (!training) return json;
    const r = aplicar(objeto(training.candidates));
    if (!r.changed) return json;
    return { ...cru, training: { ...training, candidates: r.candidates } };
  }
  const r = aplicar(objeto(cru.candidates));
  if (!r.changed) return json;
  return { ...cru, candidates: r.candidates };
}

async function configFromJsonUnchecked(
  input: unknown,
  pii: { allowPii?: boolean; piiMode?: 'redact' | 'synthetic' },
  library: ResolveLibraryOptions = {},
  baseDir?: string,
  samplingPatch: {
    maxScenarios?: number;
    targetDeltaPp?: number;
    looks?: number[] | 'auto' | 'off';
    spending?: 'obf' | 'pocock';
    repeats?: number | 'auto';
  } = {},
  holdoutBy?: 'hash' | 'date',
  candidatesPerIteration?: number,
  rigorOverride?: RigorProfile,
  techniqueStatsPath?: string,
): Promise<RunConfig> {
  let json = input;

  // Detecta o dialeto pela chave `format`: arena-config@1 (declarativo, o que o
  // agent-docs/config.md documenta — `docs config`) vs RunConfig cru.
  // As flags de dado pessoal valem sobre o arquivo (o dialeto cru e o arena).
  if (pii.piiMode && json && typeof json === 'object') {
    json = { ...(json as Record<string, unknown>), piiMode: pii.piiMode };
  }
  // E1 — rigor confirmatório + maxScenarios: corta a lista pinada acima do teto
  // ANTES do parse (o planejador registra o corte/shortfall; o teto explícito
  // vence o perfil). Sem rigor, nada muda.
  json = preTrimScenariosForRigor(json, rigorOverride);
  // D2/E2 — `--max-scenarios`/`--looks`/`--spending` sobre o arquivo: injetam
  // o campo no JSON cru (antes do parse) para valerem igual ao escrito no arquivo.
  if (
    Object.keys(samplingPatch).length > 0 &&
    json &&
    typeof json === 'object' &&
    !Array.isArray(json)
  ) {
    const cru = json as Record<string, unknown>;
    const sampling = cru.sampling;
    if (sampling === undefined || (sampling && typeof sampling === 'object' && !Array.isArray(sampling))) {
      json = {
        ...cru,
        sampling: { ...((sampling as Record<string, unknown> | undefined) ?? {}), ...samplingPatch },
      };
    }
  }
  // E1 — `--rigor` sobre o arquivo: o campo vive na raiz nos dois dialetos.
  if (rigorOverride !== undefined && json && typeof json === 'object' && !Array.isArray(json)) {
    json = { ...(json as Record<string, unknown>), rigor: rigorOverride };
  }
  // D4 — `--holdout-by` sobre o arquivo: injeta `training.holdout.by` (arena) ou
  // `holdout.by` (RunConfig cru) ANTES do parse, como as flags de amostragem.
  if (holdoutBy && json && typeof json === 'object' && !Array.isArray(json)) {
    const cru = json as Record<string, unknown>;
    const objeto = (v: unknown): Record<string, unknown> =>
      v && typeof v === 'object' && !Array.isArray(v) ? { ...(v as Record<string, unknown>) } : {};
    if (typeof cru.format === 'string') {
      const training = objeto(cru.training);
      json = { ...cru, training: { ...training, holdout: { ...objeto(training.holdout), by: holdoutBy } } };
    } else {
      json = { ...cru, holdout: { ...objeto(cru.holdout), by: holdoutBy } };
    }
  }
  // E3 — `--candidates <N>` sobre o arquivo: injeta `training.candidates.perIteration`
  // (arena) ou `candidates.perIteration` (RunConfig cru) ANTES do parse.
  if (candidatesPerIteration !== undefined && json && typeof json === 'object' && !Array.isArray(json)) {
    const cru = json as Record<string, unknown>;
    const objeto = (v: unknown): Record<string, unknown> =>
      v && typeof v === 'object' && !Array.isArray(v) ? { ...(v as Record<string, unknown>) } : {};
    if (typeof cru.format === 'string') {
      const training = objeto(cru.training);
      json = {
        ...cru,
        training: {
          ...training,
          candidates: { ...objeto(training.candidates), perIteration: candidatesPerIteration },
        },
      };
    } else {
      json = { ...cru, candidates: { ...objeto(cru.candidates), perIteration: candidatesPerIteration } };
    }
  }
  // P4 — `--technique-stats <arquivo>` sobre o arquivo: injeta
  // `training.candidates.techniqueStats` (arena) ou `candidates.techniqueStats`
  // (RunConfig cru) ANTES do parse, como `--candidates`. O caminho da FLAG é
  // relativo ao cwd (resolvido aqui); o caminho do ARQUIVO é relativo ao
  // próprio arquivo de config (resolvido logo abaixo, como o `{ path }` do juiz).
  if (techniqueStatsPath !== undefined && json && typeof json === 'object' && !Array.isArray(json)) {
    const cru = json as Record<string, unknown>;
    const objeto = (v: unknown): Record<string, unknown> =>
      v && typeof v === 'object' && !Array.isArray(v) ? { ...(v as Record<string, unknown>) } : {};
    const caminhoAbs = path.resolve(techniqueStatsPath);
    if (typeof cru.format === 'string') {
      const training = objeto(cru.training);
      const candidates = objeto(training.candidates);
      json = {
        ...cru,
        training: {
          ...training,
          candidates: { ...candidates, techniqueStats: { ...objeto(candidates.techniqueStats), path: caminhoAbs } },
        },
      };
    } else {
      const candidates = objeto(cru.candidates);
      json = {
        ...cru,
        candidates: { ...candidates, techniqueStats: { ...objeto(candidates.techniqueStats), path: caminhoAbs } },
      };
    }
  }
  // P4 — `{ path }` de `training.candidates.techniqueStats` relativo ao arquivo
  // de config (o caminho da flag já chegou absoluto e fica intocado).
  json = resolveTechniqueStatsPathInConfig(json, baseDir);
  // J3: `{ path }` da definição versionada do juiz → objeto judge-spec@1 lido
  // e validado AQUI (o motor é puro; a SPA/API recebem o objeto inline).
  json = await resolveJudgeSpecRefsInConfig(json, baseDir ? { baseDir } : {});
  // J7: `{ path }` da política de bandas → objeto judge-bench-policy@1.
  json = await resolveJudgePolicyRefsInConfig(json, baseDir ? { baseDir } : {});
  const formato = (json as Record<string, unknown>)?.format;
  if (typeof formato === 'string') {
    const parsed = parseArenaConfig(json, { allowPii: pii.allowPii });
    if (!parsed.ok) {
      // F2: campo reservado recusa ANTES do zod com `config.feature_pending`.
      if (parsed.code === FEATURE_PENDING_CODE) {
        throw featurePendingCliError(parsed.pending ?? [], parsed.error);
      }
      throw new CliError(
        parsed.error,
        EXIT.CONFIG,
        parsed.stageIssues
          ? { issues: parsed.stageIssues }
          : parsed.holdoutIds
            ? { ids: parsed.holdoutIds }
            : undefined,
        {
        ...(parsed.code ? { code: parsed.code } : {}),
        ...(parsed.hint ? { hint: parsed.hint } : {}),
        },
      );
    }
    // IMPL-093: chave que o parser descartaria em silêncio é ERRO (fail-closed).
    assertNoUnknownConfigKeys(json, parsed.config);
    // Chave descontinuada (ex.: training.halving, IMPL-012): narração no stderr.
    for (const w of parsed.warnings ?? []) process.stderr.write(`! ${w}\n`);
    // E2: `sampling.looks`/`spending` num arquivo compare/variation é ignorado
    // (campos de escopo de modo, como os do bloco `training`): avisa em vez de
    // deixar o usuário achar que as paradas valeram ali.
    if (
      parsed.config.mode !== 'training' &&
      (parsed.config.sampling?.looks !== undefined || parsed.config.sampling?.spending !== undefined)
    ) {
      process.stderr.write(
        `! sampling.looks/sampling.spending não se aplicam ao modo ${parsed.config.mode} — ignorado (paradas pré-registradas são do treino)\n`,
      );
    }
    const conv = arenaConfigToRunConfig(parsed.config);
    if (!conv.ok) {
      if (conv.code === FEATURE_PENDING_CODE) throw featurePendingCliError(conv.pending ?? [], conv.error);
      throw new CliError(conv.error, EXIT.CONFIG, undefined, {
        ...(conv.code ? { code: conv.code } : {}),
        ...(conv.hint ? { hint: conv.hint } : {}),
      });
    }
  return resolveArenaLibrary(parsed.config, conv.config, library);
  }
  // RunConfig cru também é importação: o schema recusa dado pessoal de
  // aparência real nomeando o campo, até a revisão explícita (`--allow-pii`).
  const cru = pii.allowPii && json && typeof json === 'object' ? { ...(json as object), allowPii: true } : json;
  const parsed = parseRunConfig(cru);
  if (!parsed.ok) {
    if (parsed.code === FEATURE_PENDING_CODE) throw featurePendingCliError(parsed.pending ?? [], parsed.error);
    throw new CliError(parsed.error, EXIT.CONFIG, parsed.stageIssues ? { ...(parsed.details ?? {}), issues: parsed.stageIssues } : parsed.holdoutIds ? { ...(parsed.details ?? {}), ids: parsed.holdoutIds } : parsed.details, {
      ...(parsed.code ? { code: parsed.code } : {}),
      ...(parsed.hint ? { hint: parsed.hint } : {}),
    });
  }
  // IMPL-093: chave que o parser descartaria em silêncio é ERRO (fail-closed).
  assertNoUnknownConfigKeys(cru, parsed.config);
  return parsed.config;
}

/** Flags → RunConfig validado. Exportado para o teste de contrato das flags (IMPL-056). */
export async function buildFromFlags(
  mode: RunMode,
  values: Record<string, unknown>,
): Promise<RunConfig> {
  const theme = typeof values.theme === 'string' ? values.theme.trim() : '';
  if (!theme) {
    throw new CliError('--theme é obrigatório (ou use --config <arquivo>).', EXIT.USAGE, { flag: '--theme' }, {
      code: 'usage.missing_flag',
      hint: 'Passe `--theme "<tema>"` com os modelos, ou `--config <arquivo.json>` (`prompt-builder config example` gera um).',
    });
  }

  const judges = (values.judge as string[] | undefined) ?? [];
  if (judges.length === 0) {
    throw new CliError('--judge é obrigatório (pode repetir para vários juízes).', EXIT.USAGE, { flag: '--judge' }, {
      code: 'usage.missing_flag',
      hint: 'Passe `--judge <id>` (repita para vários); o juiz não pode ser um competidor.',
    });
  }

  const reasoning: Record<string, ReasoningLevel> = {};
  const ec = effort(values['effort-competitor'], '--effort-competitor');
  if (ec) reasoning.competitor = ec;
  const ej = effort(values['effort-judge'], '--effort-judge');
  if (ej) reasoning.judge = ej;
  const ed = effort(values['effort-datagen'], '--effort-datagen');
  if (ed) reasoning.datagen = ed;
  const er = effort(values['effort-rewriter'], '--effort-rewriter');
  if (er) reasoning.rewriter = er;

  let basePrompt: string | undefined;
  if (typeof values['base-prompt-file'] === 'string') {
    basePrompt = await fs.readFile(values['base-prompt-file'], 'utf-8');
  } else if (typeof values['base-prompt'] === 'string') {
    basePrompt = values['base-prompt'];
  }

  const maxPriceIn = n(values['max-price-in'], '--max-price-in');
  const maxPriceOut = n(values['max-price-out'], '--max-price-out');

  // F2: flags ocultas → campos reservados (o gate recusa antes do zod).
  const reserved = pendingFlagFields(values);
  // D4 — `--holdout-by` validado (uso errado = exit 2, nada gasto).
  holdoutByFlag(values['holdout-by']);
  // D2: `--max-scenarios` liberada — mesma validação numérica das outras flags
  // (valor fora da faixa 51..5000 cai no schema, exit 3 com o campo citado).
  const maxScenariosFlag = n(values['max-scenarios'], '--max-scenarios');
  const samplingCandidate = {
    ...((reserved.sampling as Record<string, unknown> | undefined) ?? {}),
    ...(maxScenariosFlag !== undefined ? { maxScenarios: maxScenariosFlag } : {}),
  };
  const decisionModel = judgeDecisionModelFlag(values);
  // J3: `--judge-spec` aceita nome embutido (`builtin@1`) ou ARQUIVO
  // (`minha.json`, relativo ao cwd), lido e validado aqui (o motor é puro).
  const specFlagRaw = typeof values['judge-spec'] === 'string' ? values['judge-spec'] : undefined;
  const specFlag = specFlagRaw !== undefined ? await resolveJudgeSpecFlag(specFlagRaw) : undefined;
  // J7: `--judge-policy` aceita `default`, `calibrated` ou ARQUIVO de política.
  const policyFlagRaw = typeof values['judge-policy'] === 'string' ? values['judge-policy'] : undefined;
  const policyFlag = policyFlagRaw !== undefined ? await resolveJudgePolicyFlag(policyFlagRaw) : undefined;
  const reservedJudge = (reserved.decisionJudge ?? {}) as Record<string, unknown>;
  const decisionJudge: Record<string, unknown> = {
    ...(decisionModel ? { decisionModelId: decisionModel } : {}),
    ...reservedJudge,
    ...(specFlag !== undefined ? { spec: specFlag } : {}),
    ...(policyFlag !== undefined ? { policy: policyFlag } : {}),
  };

  const common: Record<string, unknown> = {
    theme,
    // web-live#5: no treino o default é o que deixa o gate CONSEGUIR promover
    // (com 5 cenários um único empate já segura) — ver trainingPromotionPower.
    stages: n(values.stages, '--stages') ?? (mode === 'training' ? TRAINING_DEFAULT_STAGES : 5),
    datagenModelId:
      (typeof values.datagen === 'string' && values.datagen.trim()) || judges[0],
    judgeModelIds: judges,
    ...(typeof values.reference === 'string' ? { referenceModelId: values.reference } : {}),
    ...(typeof values['scenario-brief'] === 'string'
      ? { scenarioBrief: values['scenario-brief'] }
      : {}),
    ...(list(values.languages) ? { languages: list(values.languages) } : {}),
    ...(judgeCascadeFlag(values['judge-cascade']) ? { judgeCascade: judgeCascadeFlag(values['judge-cascade']) } : {}),
    // Juiz de decisão (default): ausente = `decision`; `--judge-engine llm` volta ao painel.
    ...(judgeEngineFlag(values['judge-engine']) ? { judgeEngine: judgeEngineFlag(values['judge-engine']) } : {}),
    ...(Object.keys(decisionJudge).length > 0 ? { decisionJudge } : {}),
    // F2: campos reservados preenchidos por flags ocultas (gate antes do zod).
    ...(reserved.rigor !== undefined ? { rigor: reserved.rigor } : {}),
    ...(Object.keys(samplingCandidate).length > 0 ? { sampling: samplingCandidate } : {}),
    ...(reserved.holdout !== undefined ? { holdout: reserved.holdout } : {}),
    ...(reserved.candidates !== undefined ? { candidates: reserved.candidates } : {}),
    ...(values['semantic-dedup'] === true ? { scenarioDedup: { semantic: true } } : {}),
    ...(Object.keys(reasoning).length ? { reasoning } : {}),
    ...(piiModeFlag(values['pii-mode']) ? { piiMode: piiModeFlag(values['pii-mode']) } : {}),
    ...(values['allow-pii'] === true ? { allowPii: true } : {}),
    maxOutputTokens: n(values['max-output-tokens'], '--max-output-tokens') ?? 1000,
    judgePasses: (n(values['judge-passes'], '--judge-passes') === 2 ? 2 : 1) as 1 | 2,
    finalists: n(values.finalists, '--finalists') ?? 3,
    ...(values['no-duels'] === true ? { duels: false } : {}),
    ...(n(values['timeout-ms'], '--timeout-ms') !== undefined
      ? { timeoutMs: n(values['timeout-ms'], '--timeout-ms') }
      : {}),
    ...(maxPriceIn !== undefined || maxPriceOut !== undefined
      ? {
          maxPricePerMTok: {
            ...(maxPriceIn !== undefined ? { prompt: maxPriceIn } : {}),
            ...(maxPriceOut !== undefined ? { completion: maxPriceOut } : {}),
          },
        }
      : {}),
  };

  let candidate: Record<string, unknown>;
  if (mode === 'compare') {
    const models = list(values.models);
    if (!models || models.length < 2) {
      throw new CliError('--models precisa de ao menos 2 ids separados por vírgula.', EXIT.USAGE, { flag: '--models' }, {
        code: 'usage.missing_flag',
        hint: 'Ex.: `--models openai/gpt-5-mini,anthropic/claude-haiku-4.5` (ids de `prompt-builder models list --json`).',
      });
    }
    candidate = { mode, ...common, competitorModelIds: models };
  } else {
    const contestant =
      (typeof values.contestant === 'string' && values.contestant.trim()) ||
      (typeof values.model === 'string' && values.model.trim());
    if (!contestant) {
      throw new CliError('--model (o modelo sob teste) é obrigatório.', EXIT.USAGE, { flag: '--model' }, {
        code: 'usage.missing_flag',
        hint: 'Passe `--model <id>` (ids de `prompt-builder models list --json`).',
      });
    }
    const techniques = list(values.techniques);
    candidate = {
      mode,
      ...common,
      contestantModelId: contestant,
      ...(basePrompt?.trim() ? { basePrompt } : {}),
      promptOptimization: true,
      techniqueIds: techniques ?? [],
      ...(typeof values.rewriter === 'string' ? { optimizerModelId: values.rewriter } : {}),
      ...(n(values.temperature, '--temperature') !== undefined
        ? { temperature: n(values.temperature, '--temperature') }
        : {}),
      ...(mode === 'training'
        ? {
            iterations: n(values.iterations, '--iterations') ?? 3,
            ...(n(values['min-gain'], '--min-gain') !== undefined
              ? { minGain: n(values['min-gain'], '--min-gain') }
              : {}),
            ...(n(values['holdout-ratio'], '--holdout-ratio') !== undefined
              ? { holdoutRatio: n(values['holdout-ratio'], '--holdout-ratio') }
              : {}),
            ...(values.reflection === 'llm' ||
            values.reflection === 'deterministic' ||
            values.reflection === 'off'
              ? { reflection: values.reflection }
              : {}),
          }
        : {}),
    };
  }

  const parsed = parseRunConfig(candidate);
  if (!parsed.ok) {
    if (parsed.code === FEATURE_PENDING_CODE) throw featurePendingCliError(parsed.pending ?? [], parsed.error);
    // cli#20: a config veio das FLAGS — a dica padrão ("valide o arquivo")
    // mandava validar um arquivo que não existe.
    throw new CliError(parsed.error, EXIT.CONFIG, parsed.stageIssues ? { ...(parsed.details ?? {}), issues: parsed.stageIssues } : parsed.holdoutIds ? { ...(parsed.details ?? {}), ids: parsed.holdoutIds } : parsed.details, {
      ...(parsed.code ? { code: parsed.code } : {}),
      hint:
        parsed.hint ??
        'A config veio das flags (não de um arquivo): corrija a flag citada no erro, ou use `--config <arquivo.json>` ' +
          '(`prompt-builder config example -o arena.json` gera um; `config validate` confere).',
    });
  }
  return parsed.config;
}

/** I/O real do pre-voo: catalogo (publico sem key), `GET /key`, narracao no stderr. */
function preflightDeps(ctx: CliContext): PreflightDeps {
  return {
    loadCatalog: (apiKey) => loadCatalog(ctx, apiKey),
    checkKey,
    info: (m) => ctx.out.info(m),
    warn: (m) => ctx.out.warn(m),
  };
}


// ---------------------------------------------------------------------------
// E5 — ouro parcial (PPI++): checagem do ouro no config e narração do bloco
// ---------------------------------------------------------------------------

/** Confere a origem do ouro no config JÁ resolvido (biblioteca) — `libraryGold`. */
function ppiGoldCheck(config: RunConfig) {
  const stages: PpiGoldStageLike[] = (config.customStages ?? []).map((s) => ({
    ...(s.id !== undefined ? { id: s.id } : {}),
    ...(s.expected !== undefined ? { expected: s.expected } : {}),
  }));
  return checkGoldSampling(stages, config.libraryGold ? { ...config.libraryGold } : undefined);
}

/**
 * Aviso explícito quando o PPI++ foi pedido mas o ouro NÃO é uma amostra
 * aleatória (convenience, fora do sorteio, sorteio incompleto) — o estimador é
 * desligado e a run segue com a clássica; o motivo também vai em `record.ppi`.
 */
function warnPpiConfig(config: RunConfig, out: Output): void {
  if (!ppiRequested(config.mode, config.sampling)) return;
  const check = ppiGoldCheck(config);
  if (!check.ok && check.reason) out.warn(`ouro parcial (PPI++): ${check.reason}`);
}

/** Linhas de texto do bloco `ppi` (o `--json` leva o objeto inteiro). */
function formatPpiBlock(ppi: PpiBlock): string[] {
  const linhas: string[] = [];
  const cabecalho =
    ppi.status === 'ok'
      ? 'PPI++ (ouro parcial)'
      : ppi.status === 'classic_only'
        ? 'PPI++ DESLIGADO — só a clássica'
        : 'PPI++ DESLIGADO';
  linhas.push(
    `${cabecalho} · ouro ${ppi.goldSampling} · n=${ppi.n}/${ppi.N} · acerto do juiz ${
      ppi.judgeAccuracy === null ? 'n/a' : `${(ppi.judgeAccuracy * 100).toFixed(1)}%`
    } (mín. ${(ppi.minJudgeAccuracy * 100).toFixed(0)}% · n mín. ${ppi.minLabeled})`,
  );
  if (ppi.reason) linhas.push(`  motivo: ${ppi.reason}`);
  for (const c of ppi.contestants) {
    const rotulo = c.id.padEnd(24);
    if (typeof c.corrected === 'number' && c.correctedInterval) {
      linhas.push(
        `  ${rotulo} clássica ${c.classic.toFixed(1)} [${c.classicInterval.low.toFixed(1)}–${c.classicInterval.high.toFixed(1)}]` +
          ` · corrigida ${c.corrected.toFixed(1)} [${c.correctedInterval.low.toFixed(1)}–${c.correctedInterval.high.toFixed(1)}]` +
          ` · λ ${(c.lambda ?? 0).toFixed(3)} · n=${c.n}/${c.N} · ganho de amostra ${((c.sampleGain ?? 0) * 100).toFixed(1)}%`,
      );
    } else {
      linhas.push(
        `  ${rotulo} clássica ${c.classic.toFixed(1)} [${c.classicInterval.low.toFixed(1)}–${c.classicInterval.high.toFixed(1)}]` +
          ` · n=${c.n}/${c.N}`,
      );
    }
  }
  for (const p of ppi.pairs ?? []) {
    if (typeof p.corrected === 'number' && p.correctedInterval) {
      linhas.push(
        `  Δ (${p.a} − ${p.b}): clássica ${p.classic.toFixed(1)} pp · corrigida ${p.corrected.toFixed(1)} pp` +
          ` [${p.correctedInterval.low.toFixed(1)}–${p.correctedInterval.high.toFixed(1)}] · λ ${(p.lambda ?? 0).toFixed(3)}`,
      );
    }
  }
  return linhas;
}

/** Narracao do dry-run em texto (payload no stdout, como antes). */
function renderDryRun(
  out: Output,
  config: RunConfig,
  rep: PreflightReport,
  power?: PowerPlan,
  rigor?: RigorPlan,
): void {
  if (!out.isText) return;
  out.line(JSON.stringify(config, null, 2));
  out.line();
  out.line(`Custo estimado: ${fmtUsd(rep.estimate.low)} – ${fmtUsd(rep.estimate.high)}`);
  // J8 — sombra do juiz em LINHA PRÓPRIA (chamadas + custo). Só aparece quando
  // `judging.decision.shadow` está ligado; sem sombra o dry-run é o de main.
  if (rep.estimate.shadow) {
    out.line(`Sombra:         ${formatShadowSummary(rep.estimate.shadow, fmtUsd)}`);
  }
  // E5 — ouro parcial em LINHA PRÓPRIA (só quando `sampling.estimator: 'ppi'`);
  // sem ppi o dry-run é o de main. O n/N efetivo sai no record; aqui é o plano.
  if (ppiRequested(config.mode, config.sampling)) {
    const check = ppiGoldCheck(config);
    out.line(
      `Ouro parcial:   PPI++ ${check.ok ? 'habilitado' : 'DESLIGADO'} · ouro ${check.sampling} · n=${check.goldIds.length}` +
        (check.reason ? ` — ${check.reason}` : ''),
    );
  }
  if (power) {
    // F3: só entra no dry-run quando há σd medido/histórico — sem perfil e sem
    // histórico a saída segue a de main, byte a byte.
    out.line('Poder:');
    for (const l of formatPowerPlan(power)) out.line(`  ${l}`);
  }
  if (rigor) {
    // E1: o plano em TEXTO (o mesmo objeto vai no payload JSON em `rigor`).
    out.line('Rigor (perfil e plano):');
    for (const l of formatRigorPlan(rigor)) out.line(`  ${l}`);
  }
  {
    // E4 — `sampling.repeats` em train/vary: a CONTA do plano (m escolhido,
    // ruído dentro × entre cenários, redução prevista e custo/teto). Ausente
    // sem o campo (dry-run idêntico ao de main).
    const planRepeats = rep.estimate.assumptions.repeatsPlan;
    if (planRepeats) {
      out.line('Repetições por cenário:');
      for (const l of formatRepeatsPlanLines(planRepeats)) out.line(`  ${l}`);
    }
  }
  // extra#2: timeout EFETIVO por papel (juiz/gabarito/datagen/reescritor têm piso).
  const t = effectiveRoleTimeouts(config);
  out.line(
    `Timeouts:       competidor ${t.competitor / 1000}s · juiz ${t.judge / 1000}s · duelo ${t.duel / 1000}s · ` +
      `gabarito ${t.gabarito / 1000}s · datagen ${t.datagen / 1000}s · reescritor ${t.rewriter / 1000}s`,
  );
  const c = rep.checks;
  out.line(
    'Pré-voo:        ' +
      (c.catalog ? `catálogo ${c.catalog.models} modelos (${c.catalog.source}, ${c.catalog.scope})` : 'catálogo indisponível') +
      ` · key ${c.key === 'ok' ? 'ok' : c.key === 'missing' ? 'ausente' : c.key === 'unchecked' ? (c.catalog?.source === 'azure' ? 'não verificada' : 'não verificada (rede)') : 'inválida'}` +
      (typeof c.creditRemainingUsd === 'number' ? ` · saldo ${fmtUsd(c.creditRemainingUsd)}` : ''),
  );
  if (c.daily) {
    out.line(
      'Máquina:        ' +
        (c.daily.capUsd === null
          ? `sem teto diário · ${fmtUsd(c.daily.spentUsd)} gastos hoje (UTC)`
          : `teto diário ${fmtUsd(c.daily.capUsd)} (${c.daily.source}) · restam ${fmtUsd(c.daily.remainingUsd ?? 0)} hoje (UTC)`) +
        (c.lock ? ` · lock ${c.lock === 'free' ? 'livre' : c.lock === 'held' ? 'OCUPADO' : 'ignorado (--allow-concurrent)'}` : ''),
    );
  }
  for (const r of rep.wouldRefuse) out.line(`  RECUSARIA  ${r.code} — ${r.message.split('\n')[0]}`);
  for (const r of rep.requires) out.line(`  REQUER     ${r.code} — ${r.message}`);
  if (!rep.wouldRefuse.length) {
    out.line(
      rep.requires.length
        ? 'Nenhuma recusa de configuração; a execução real ainda exige o que está em REQUER.'
        : 'Pré-voo aprovado: a execução real não recusaria.',
    );
  }
}

/**
 * Codigo de saida do desfecho. Distingue os tres finais que um agente precisa
 * tratar diferente: terminou (0), parou por orcamento com resultado parcial (7)
 * e foi interrompido pelo usuario (130).
 */
export function exitFor(
  stoppedReason: 'budget' | 'cancelled' | undefined,
  budgetExhausted?: boolean,
  status?: string,
): number {
  if (stoppedReason === 'cancelled') return EXIT.SIGINT;
  if (budgetExhausted || stoppedReason === 'budget') return EXIT.BUDGET;
  // IMPL-004: terminou, mas a evidencia nao sustenta conclusao.
  if (status === 'inconclusive') return EXIT.INCONCLUSIVE;
  return EXIT.OK;
}

export function relatorioFinal(out: Output, record: RunRecord): void {
  if (!out.isText) return;
  out.line();
  for (const l of renderSpend(record.costByRole, record.totalCostUsd, record.budgetUsd, record.costAccuracy, record.costLedger)) {
    out.line(l);
  }
  if (record.budgetExhausted) {
    out.line(`Parou em   ${record.stoppedAtPhase ?? '?'} — orçamento esgotado`);
  }
  if (record.status === 'inconclusive') {
    // IMPL-004: o resultado existe, mas nao sustenta conclusao — dizer o porque.
    out.warn('run INCONCLUSIVA — o resultado não sustenta conclusão:');
    for (const motivo of record.verdictIntegrity?.reasons ?? []) out.warn(`  ${motivo}`);
  }
  // IMPL-010: bloqueio (moderação/guardrail do gateway) NÃO é erro de key nem
  // falha do prompt — sai numa linha própria, separado de recusa e de erro.
  const desfechos = record.competitorOutcomeCounts;
  if (desfechos && desfechos.blocked + desfechos.refused + desfechos.error > 0) {
    out.line(
      `Respostas  ${desfechos.blocked} bloqueadas (moderação) · ${desfechos.refused} recusadas pelo modelo · ` +
        `${desfechos.error} com erro`,
    );
  }
  // IMPL-014: truncamento no teto de tokens — etapas cortadas saem do placar.
  const trunc = truncationFields(record);
  const etapasTruncadas = record.stages.filter((s) => s.incompleteReason === 'truncation').length;
  const gabaritosTruncados = record.stages.filter((s) => s.gabaritoCall?.truncated).length;
  if (trunc.truncationCounts && trunc.truncationCounts.truncated > 0) {
    // Quebra por papel: o teto a subir depende de QUEM foi cortado.
    const papeis = Object.entries(trunc.truncationByRole ?? {})
      .filter(([, c]) => c && c.truncated > 0)
      .map(([role, c]) => `${ROLE_LABEL[role as CostRole] ?? role} ${c!.truncated}/${c!.calls}`)
      .join(', ');
    out.line(
      `Truncadas  ${trunc.truncationCounts.truncated} de ${trunc.truncationCounts.calls} chamadas ` +
        `(${((trunc.truncationRate ?? 0) * 100).toFixed(1)}%)${papeis ? ` [${papeis}]` : ''} · ` +
        `${etapasTruncadas} etapa(s) fora do placar` +
        (gabaritosTruncados > 0 ? ` · ${gabaritosTruncados} gabarito(s) descartado(s)` : ''),
    );
    // IMPL-015: papel x esforco — a celula concreta a ajustar (! = acima de 1%).
    const celulas = (trunc.truncationByRoleEffort ?? [])
      .filter((c) => c.truncated > 0)
      .map(
        (c) =>
          `${ROLE_LABEL[c.role] ?? c.role}@${c.effort} ${c.truncated}/${c.calls} ` +
          `(${(c.rate * 100).toFixed(1)}%)${c.alert ? ' !' : ''}`,
      );
    if (celulas.length > 0) out.line(`Por esforço  ${celulas.join(', ')}`);
  }

  // Qual REGUA foi usada precisa ficar explicito: standings (finais) e
  // judge-score nao sao intercambiaveis.
  if (record.standings?.length) {
    out.line();
    out.line('Classificação (duelos das finais, por taxa de vitória):');
    // cli#1: judge-score ao lado de cada finalista e o empate dito em TEXTO —
    // antes só a tabela empatada aparecia e o 0 × 100 do judge-score sumia.
    const js = record.judgeScoreByContestant ?? {};
    const w = winnerFromStandings(record);
    const ordem = sortStandings(record.standings, record.judgeScoreByContestant, seedFromId(record.id));
    for (const s of ordem) {
      // IMPL-007: taxa de vitória = (V + ½E) / disputados — rótulo honesto do placar.
      const taxa = `${Math.round(s.winRate * 100)}%`.padStart(4);
      const nota = typeof js[s.id] === 'number' ? js[s.id].toFixed(1) : '—';
      out.line(
        `  ${s.label.padEnd(24)} taxa de vitória ${taxa}  (${s.wins}V ${s.ties}E ${s.losses}D) · judge ${nota}`,
      );
    }
    if (w.tie) {
      const labelDe = (id: string): string => record.standings!.find((s) => s.id === id)?.label ?? id;
      out.line(
        `  empate na taxa de vitória: ${w.tiedIds.map(labelDe).join(', ')} — ` +
          (w.unresolved
            ? 'empate também no desempate (vencedor pelo sorteio cego, não pelos dados)'
            : `desempate por ${w.tieBreak === 'wins' ? 'nº de vitórias' : 'judge-score'}`),
      );
    }
  } else if (record.judgeScoreByContestant) {
    out.line();
    out.line('Ranking por judge-score (sem finais):');
    const ord = Object.entries(record.judgeScoreByContestant).sort((a, b) => b[1] - a[1]);
    for (const [id, score] of ord) {
      const label = record.contestants.find((c) => c.id === id)?.label ?? id;
      out.line(`  ${label.padEnd(24)} ${score.toFixed(1)}`);
    }
  }
  // E5 — ouro parcial (PPI++): bloco à parte (não entra no ranking/placar).
  if (record.ppi) {
    out.line();
    out.line('Ouro parcial (PPI++):');
    for (const l of formatPpiBlock(record.ppi)) out.line(`  ${l}`);
  }
}

/** Nome do comando digitado (rotulo do envelope) por modo de run. */
const COMMAND_BY_MODE: Record<RunMode, string> = {
  compare: 'compare',
  variation: 'vary',
  training: 'train',
};

/** O que o resultado diz sobre a --idempotency-key (IMPL-031). */
interface IdempotencyInfo {
  key: string;
  /** true = esta invocacao NAO rodou nada: devolveu a run existente (gasto novo = 0). */
  reused: boolean;
  /** true = a run ainda rodava e esta invocacao esperou por ela. */
  attached?: boolean;
}

/** Campos extras do resultado vindos das camadas anti-gasto-N×. */
export interface OutcomeExtras {
  idempotency?: IdempotencyInfo;
  /** A run parou (ou foi barrada) pelo teto DIARIO da maquina, nao pelo `--budget`. */
  dailyCapReached?: boolean;
  /** IMPL-090: k de n itens de biblioteca curados (só com `scenarios.from: 'library'`). */
  curation?: LibraryCuration;
}

function extrasData(x: OutcomeExtras): Record<string, unknown> {
  return {
    ...(x.idempotency ? { idempotency: x.idempotency } : {}),
    ...(x.dailyCapReached ? { dailyCapReached: true } : {}),
    ...(x.curation ? { curatedKofN: x.curation.curatedKofN, curation: curationPayload(x.curation) } : {}),
  };
}

/** A curadoria no resultado: a lista de não aprovados vai com teto (o stream é de agente). */
function curationPayload(c: LibraryCuration): Record<string, unknown> {
  return {
    profile: c.profile,
    curated: c.curated,
    total: c.total,
    unapproved: c.unapproved.slice(0, 50),
    ...(c.unapproved.length > 50 ? { unapprovedTruncated: c.unapproved.length - 50 } : {}),
    warnings: c.warnings,
  };
}

/**
 * cli#3 — run/sessao derrubada por key RECUSADA ou SEM CREDITO sai pelo MESMO
 * classificador do gateway (exit 4 `auth.failed` / 5 `credit.insufficient`),
 * com o resumo da run em `details`. Antes todo `status: 'error'` virava exit 1
 * `run.failed` (kind internal) — o agente trocava a key boa ou repetia a run
 * sem credito. `undefined` = outra falha (segue o `run.failed` de sempre).
 */
export function fatalGatewayOutcome(
  rec: { error?: string; errorKind?: string; errorHttpStatus?: number },
  details: Record<string, unknown>,
): CliError | undefined {
  const gw = fatalGatewayErrorFromRecord(rec);
  if (!gw) return undefined;
  const base = toCliError(gw);
  const baseDetails = base.details && typeof base.details === 'object' ? (base.details as Record<string, unknown>) : {};
  return new CliError(base.message, base.code, { ...baseDetails, ...details }, {
    code: base.errorCode,
    ...(base.hint ? { hint: base.hint } : {}),
  });
}

/**
 * Desfecho de uma run compare/vary — o MESMO para a run recem-rodada e para a
 * reaproveitada por --idempotency-key (o agente nao distingue pelo formato, so
 * por `idempotency.reused`).
 */
export function runOutcome(out: Output, record: RunRecord, x: OutcomeExtras): number {
  // IMPL-014: o alerta de truncamento (> 2% das chamadas) vai SEMPRE para o
  // stderr (narração), em qualquer formato; no payload ele sai em `truncationAlert`.
  const camposTrunc = truncationFields(record);
  if (camposTrunc.truncationAlert) out.warn(camposTrunc.truncationAlert);
  // IMPL-015: alerta por celula papel x esforco (> 1%) — payload em `truncationCellAlert`.
  if (camposTrunc.truncationCellAlert) out.warn(camposTrunc.truncationCellAlert);
  // Falha vira o envelope de erro (com o resumo em `details`), nunca um
  // `result` ok:false seguido de um segundo objeto — dois JSONs no stdout.
  if (record.status === 'error') {
    const detalhes = {
      runId: record.id,
      status: record.status,
      totalCostUsd: record.totalCostUsd,
      stoppedAtPhase: record.stoppedAtPhase ?? null,
      ...extrasData(x),
    };
    throw (
      fatalGatewayOutcome(record, detalhes) ??
      new CliError(record.error ?? 'run falhou', EXIT.ERROR, detalhes, {
        code: 'run.failed',
        hint: `Veja o record em \`prompt-builder runs show ${record.id} --json\`.`,
      })
    );
  }
  // ok:true com exit != 0 so para PARCIAL (7/130): `stoppedReason` diz qual.
  const resumo = {
    runId: record.id,
    status: record.status,
    totalCostUsd: record.totalCostUsd,
    // IMPL-017: spent/committed/pending — pendente = abort/timeout sem custo medido.
    ...(record.costLedger ? { costLedger: record.costLedger } : {}),
    budgetExhausted: Boolean(record.budgetExhausted),
    stoppedReason: record.stoppedReason ?? null,
    stoppedAtPhase: record.stoppedAtPhase,
    standings: record.standings,
    judgeScoreByContestant: record.judgeScoreByContestant,
    // E5 — bloco do estimador com ouro parcial (só com `sampling.estimator: 'ppi'`).
    ...(record.ppi ? { ppi: record.ppi } : {}),
    // IMPL-010: blocked (defesa do gateway) / refused (modelo) / error (infra).
    competitorOutcomeCounts: record.competitorOutcomeCounts,
    // IMPL-014: truncationRate (+ truncationAlert acima de 2%) — mesmo formato do NDJSON.
    ...truncationFields(record),
    // IMPL-004: falhas por papel e, se inconclusiva, o porquê.
    failureCountByRole: record.failureCountByRole,
    inconclusiveReasons: record.verdictIntegrity?.reasons,
    // IMPL-081: run RETOMADA — replays do journal (US$ 0) e o gasto anterior.
    ...(record.resume ? { resume: record.resume } : {}),
    // E1: plano de rigor resolvido (ausente sem `rigor`; record de `main`).
    ...(record.plan ? { rigor: record.plan } : {}),
    ...extrasData(x),
  };
  const exit = exitFor(record.stoppedReason, record.budgetExhausted, record.status);
  // IMPL-004 × IMPL-028: inconclusiva (6) sai pelo envelope único de erro, com
  // o resultado inteiro em `details` — há resultado, mas ele não sustenta conclusão.
  if (exit === EXIT.INCONCLUSIVE) {
    throw new CliError(
      `Run ${record.id} inconclusiva: ${(record.verdictIntegrity?.reasons ?? []).join('; ') || 'o resultado não sustenta conclusão'}.`,
      exit,
      resumo,
      {
        code: 'run.inconclusive',
        hint: `Não promova com base nela; leia o record com \`prompt-builder runs show ${record.id} --json\` (verdictIntegrity, failureCountByRole).`,
      },
    );
  }
  out.result(true, record.config.mode, resumo);
  return exit;
}

/** Desfecho de uma sessao de treino (recem-rodada ou reaproveitada). */
export function sessionOutcome(out: Output, record: SessionRecord, sessionId: string, x: OutcomeExtras): number {
  const campeao = record.bestPromptByIteration.at(-1);

  if (out.isText) {
    out.line();
    // D6 — sessão retomada: tentativa, gasto anterior e teto da continuação.
    if (record.resume) {
      const r = record.resume;
      out.line(
        `Retomada   tentativa ${r.attempt} · gasto das tentativas anteriores ${fmtUsd(r.priorSpentUsd)}` +
          (r.budgetUsd !== undefined ? ` · teto da continuação ${fmtUsd(r.budgetUsd)}` : ' · sem teto novo'),
      );
    }
    for (const l of renderSpend(record.costByRole, record.totalCostUsd, record.budgetUsd, record.costAccuracy, record.costLedger)) {
      out.line(l);
    }
    if (record.budgetExhausted) {
      out.line(
        `Parou em   iteração ${(record.stoppedAtIteration ?? 0) + 1} — orçamento esgotado`,
      );
    }
    if (record.holdout) {
      out.line(
        `Holdout    controle ${record.holdout.controlScore.toFixed(1)} → campeão ` +
          `${record.holdout.championScore.toFixed(1)} (${record.holdout.gain >= 0 ? '+' : ''}${record.holdout.gain.toFixed(1)}pp)`,
      );
    }
    if (record.significance) {
      // IMPL-001: relatório mostra o p BILATERAL (o unilateral é o do gate).
      out.line(`Significância  ${formatSignificance(record.significance)}`);
    }
    // E1: sessão sem promoção com plano → "sem ganho detectável acima de X pp"
    // (P≥80%) ou "sem poder para concluir" (com o n que faltaria). A frase sai
    // do MESMO helper de `sessions show`/UI (`sessionOutcomeText`).
    const textoResultado = sessionOutcomeText(record);
    if (textoResultado) out.line(`Resultado  ${textoResultado}`);
    if (record.holdoutSkipped) {
      out.line();
      // Sem o holdout o campeao esta NAO validado contra sobreajuste — omitir
      // isso transformaria a feature de orcamento numa regressao de qualidade.
      // cli#9: o MOTIVO real (piso de cenários ≠ orçamento ≠ cancelamento).
      const motivo = holdoutSkipReasonOf(record);
      out.warn(
        `campeão NÃO validado em holdout (${motivo ? holdoutSkipReasonText(motivo) : 'pulado'}) — ` +
          'pode estar sobreajustado aos cenários de treino.',
      );
    }
    // IMPL-065: sem âncora humana suficiente a sessão NÃO declara campeão — a
    // recusa sai citando os itens curados e o piso (stderr), e o prompt é
    // rotulado como o melhor do bootstrap.
    const naoDeclarado = record.championDeclaration?.declared === false;
    if (naoDeclarado) {
      out.line();
      out.warn(record.championDeclaration!.message);
    }
    if (campeao) {
      out.line();
      out.line(naoDeclarado ? '--- melhor prompt do bootstrap (campeão NÃO declarado) ---' : '--- prompt campeão ---');
      out.line(campeao.systemPrompt);
    }
  }

  if (record.status === 'error') {
    const detalhes = {
      sessionId,
      status: record.status,
      totalCostUsd: record.totalCostUsd,
      iterationsDone: record.bestPromptByIteration.length,
      ...extrasData(x),
    };
    // Sessão: só a MENSAGEM sobrevive (o treino repassa a da run) — o
    // reconhecimento cai no início canônico da mensagem do gateway.
    throw (
      fatalGatewayOutcome(record, detalhes) ??
      new CliError(record.error ?? 'treino falhou', EXIT.ERROR, detalhes, {
        code: 'session.failed',
        hint: `Veja a sessão em \`prompt-builder sessions show ${sessionId} --json\`.`,
      })
    );
  }
  out.result(true, 'train', {
    sessionId,
    status: record.status,
    totalCostUsd: record.totalCostUsd,
    ...(record.costLedger ? { costLedger: record.costLedger } : {}), // IMPL-017
    iterationsDone: record.bestPromptByIteration.length,
    budgetExhausted: Boolean(record.budgetExhausted),
    stoppedReason: record.stoppedReason ?? null,
    holdoutSkipped: Boolean(record.holdoutSkipped),
    // cli#9: por que não houve holdout (null = houve).
    holdoutSkipReason: holdoutSkipReasonOf(record) ?? null,
    championPrompt: campeao?.systemPrompt,
    // IMPL-065: campeão só DECLARADO sob âncora humana (itens curados ≥ piso);
    // `declared:false` = o prompt acima é o melhor do bootstrap, não campeão.
    championDeclaration: record.championDeclaration ?? null,
    holdout: record.holdout,
    significance: record.significance,
    // E1: plano de rigor + desfecho (ausentes em sessões sem `rigor`).
    ...(record.plan ? { rigor: record.plan } : {}),
    ...(record.outcome ? { outcome: record.outcome } : {}),
    ...(sessionOutcomeText(record) ? { outcomeText: sessionOutcomeText(record) } : {}),
    // D6 — carimbo da retomada (tentativa, gasto anterior, teto da continuação).
    ...(record.resume ? { resume: record.resume } : {}),
    ...extrasData(x),
  });
  return exitFor(record.stoppedReason, record.budgetExhausted);
}

// --- IMPL-031: anexar à run dona da --idempotency-key -----------------------

/** Intervalo de leitura do record da run dona enquanto ela roda (em outro processo). */
const ATTACH_POLL_MS = 400;

function esperar(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    signal.addEventListener(
      'abort',
      () => {
        clearTimeout(t);
        resolve();
      },
      { once: true },
    );
  });
}

function orphanError(key: string, rec: IdempotencyRecord, status: string | null): CliError {
  const id = rec.runId ?? rec.sessionId;
  return new CliError(
    `A execução dona da --idempotency-key "${key}" (pid ${rec.pid}@${rec.host}) morreu sem concluir` +
      (id ? ` a ${rec.sessionId ? 'sessão' : 'run'} ${id}` : ' (antes de criar a run)') +
      '. Reusar a key devolve SEMPRE o mesmo desfecho: nada foi rodado de novo.',
    EXIT.ERROR,
    { idempotencyKey: key, runId: rec.runId, sessionId: rec.sessionId, pid: rec.pid, host: rec.host, status },
    {
      code: 'run.orphaned',
      hint:
        (id ? `O parcial está em \`prompt-builder ${rec.sessionId ? 'sessions' : 'runs'} show ${id} --json\`. ` : '') +
        'Para rodar de novo (gastando de novo), use OUTRA --idempotency-key.',
    },
  );
}

/**
 * Reuso pela --idempotency-key: a run dona ja terminou → devolve o desfecho
 * dela; ainda roda (outro processo) → espera, lendo o record do disco, e
 * devolve quando terminar. NADA e gasto aqui: nem pre-voo, nem rede, nem key.
 * `'released'` = o dono desistiu antes de rodar (ex.: lock recusado) e apagou
 * o registro — o chamador segue como invocacao nova.
 *
 * `mode` e o mode EFETIVO da config (o do arquivo, nunca o verbo digitado).
 * Como a key esta presa ao hash da config — que inclui o mode —, ele e o mesmo
 * da execucao dona; o id gravado no registro, quando ja existe, desempata.
 */
async function attachToExisting(
  out: Output,
  dataDir: string,
  mode: RunMode,
  key: string,
  hash: string,
): Promise<number | 'released'> {
  const ac = new AbortController();
  const onSigint = (): void => ac.abort('SIGINT');
  process.on('SIGINT', onSigint);
  let anunciado = false;
  try {
    for (;;) {
      const rec = readIdempotency(dataDir, key);
      if (!rec) return 'released';
      if (rec.configHash !== hash) throw idempotencyConflictError(key, rec, hash);
      const ehSessao = rec.sessionId ? true : rec.runId ? false : mode === 'training';
      const id = ehSessao ? rec.sessionId : rec.runId;

      const terminal = async (): Promise<RunRecord | SessionRecord | null> => {
        if (!id) return null;
        const r = ehSessao ? await loadSession(id) : await loadRun(id);
        // Qualquer status != 'running' e terminal (inclui os que vierem a
        // existir, como 'inconclusive') — sem lista solta de status.
        return r && r.status !== 'running' ? r : null;
      };

      let fim = await terminal();
      if (!fim && !idempotencyOwnerAlive(dataDir, rec)) {
        // O registro pode ter sido desfeito/trocado entre a leitura e o stat
        // (o dono desistiu antes de rodar): reavalia do zero, sem veredito.
        const again = readIdempotency(dataDir, key);
        if (!again || again.token !== rec.token) continue;
        // O dono pode ter gravado o fim logo antes de sair: uma ultima leitura.
        fim = await terminal();
        if (!fim) {
          const r = id ? (ehSessao ? await loadSession(id) : await loadRun(id)) : null;
          throw orphanError(key, rec, r?.status ?? null);
        }
      }
      if (fim) {
        const info: IdempotencyInfo = { key, reused: true, attached: anunciado };
        out.info(
          `${ehSessao ? 'sessão' : 'run'} ${fim.id} reaproveitada pela --idempotency-key "${key}" — ` +
            'nada foi gasto por esta invocação.',
        );
        if (ehSessao) return sessionOutcome(out, fim as SessionRecord, fim.id, { idempotency: info });
        relatorioFinal(out, fim as RunRecord);
        return runOutcome(out, fim as RunRecord, { idempotency: info });
      }

      if (!anunciado) {
        anunciado = true;
        out.event('attached', {
          command: COMMAND_BY_MODE[mode],
          idempotencyKey: key,
          ...(ehSessao ? { sessionId: id } : { runId: id }),
          ownerPid: rec.pid,
        });
        out.info(
          `anexando à ${ehSessao ? 'sessão' : 'run'} ${id ?? '(iniciando)'} da --idempotency-key "${key}" ` +
            `(pid ${rec.pid}) — esperando ela terminar; nada será gasto por esta invocação.`,
        );
      }
      await esperar(ATTACH_POLL_MS, ac.signal);
      if (ac.signal.aborted) {
        throw new CliError(
          'Espera interrompida (Ctrl-C). A run dona da key segue rodando no outro processo.',
          EXIT.SIGINT,
          { idempotencyKey: key, ...(ehSessao ? { sessionId: id } : { runId: id }) },
          {
            code: 'control.cancelled',
            hint: 'Repita o comando com a mesma --idempotency-key para se anexar de novo.',
          },
        );
      }
    }
  } finally {
    process.off('SIGINT', onSigint);
  }
}

// --- o comando ------------------------------------------------------------------

/** Tudo que a run recem-criada carrega das camadas anti-gasto-N× (IMPL-031). */
interface SpendGuards {
  root: MachineBudgetLedger;
  machine: FileSpendLedger;
  lock: RunLock | null;
  claim: IdempotencyRecord | null;
  dataDir: string;
}

export async function cmdRun(mode: RunMode, argv: string[]): Promise<number> {
  // IMPL-030: filho de um `--detach` — adota o job e roda o comando de sempre.
  const jobId = takeDetachedJobId();
  if (jobId) {
    const home = resolveHome(parse(argv, OPTIONS).values);
    return runAsDetachedChild(jobId, mode === 'training' ? 'training' : 'benchmark', home, (hooks) =>
      runCommand(mode, argv, hooks),
    );
  }
  return runCommand(mode, argv);
}

async function runCommand(mode: RunMode, argv: string[], detached?: DetachedBodyHooks): Promise<number> {
  const parsed = parse(argv, OPTIONS);
  // Key OPCIONAL aqui (IMPL-029): o pre-voo checa a config contra o catalogo
  // publico antes e so exige a key no fim — e o dry-run roda sem ela.
  const base = buildContext(parsed);
  const { out, values, dataDir } = base;
  const azure = values.azure === true;
  if (azure) checkAzureFlags(values, mode);
  else if (values['azure-texto-json']) {
    throw new CliError('--azure-texto-json exige --azure.', EXIT.USAGE);
  }
  const turing = turingFile(values, mode);
  // F2: flag RESERVADA recusa ANTES de ler config ou gastar — vale também com
  // `--config` (onde `buildFromFlags` não roda) e no `--dry-run`.
  const flagIssues = pendingFeatureIssues(pendingFlagFields(values), { dialect: 'run' });
  if (flagIssues.length > 0) throw featurePendingCliError(flagIssues);
  // D2 — `--max-scenarios` liberada: valida o número (uso errado = exit 2) e,
  // com `--config`, sobrescreve `sampling.maxScenarios` no arquivo (ver
  // `readConfigFile`); sem `--config`, `buildFromFlags` a consome.
  const maxScenariosFlag = n(values['max-scenarios'], '--max-scenarios');
  // E2 — `--looks`/`--spending` liberadas: validação de uso (exit 2) e, com
  // `--config`, sobrescrevem `sampling.looks`/`spending` no arquivo.
  const looksOverride = looksFlag(values.looks);
  const spendingOverride = spendingFlag(values.spending);
  // E3 — `--candidates <N>` liberada: validação de uso e, com `--config`,
  // sobrescreve `candidates.perIteration` no arquivo antes do parse.
  const candidatesOverride = candidatesFlag(values.candidates);
  // D4 — `--holdout-by` liberada: validação de uso e, com `--config`, injeta
  // `training.holdout.by` no arquivo antes do parse.
  const holdoutByOverride = holdoutByFlag(values['holdout-by']);
  // E1 — `--rigor`/`--target-delta` liberadas: validação de uso (exit 2) e, com
  // `--config`, sobrescrevem `rigor`/`sampling.targetDeltaPp` no arquivo.
  const rigorOverride = rigorFlag(values.rigor);
  const targetDeltaOverride = targetDeltaFlag(values['target-delta']);
  // E4 — `--repeats <1..5|auto>` (train/vary): validação de uso (exit 2) e,
  // com `--config`, sobrescreve `sampling.repeats` no arquivo antes do parse.
  const repeatsOverride = repeatsFlag(values.repeats);
  // P4 — `--technique-stats <arquivo>`: validação de uso e, com `--config`,
  // sobrescreve `training.candidates.techniqueStats.path` antes do parse.
  const techniqueStatsOverride = techniqueStatsFlag(values['technique-stats']);
  // `--looks`/`--spending`/`--candidates`/`--technique-stats` são do treino; sem
  // `--config` o modo é o do comando.
  if (
    mode !== 'training' &&
    typeof values.config !== 'string' &&
    (looksOverride !== undefined ||
      spendingOverride !== undefined ||
      candidatesOverride !== undefined ||
      techniqueStatsOverride !== undefined)
  ) {
    throw new CliError(
      `--looks/--spending/--candidates/--technique-stats só valem no treino: compare e vary não têm paradas, corrida de candidatos nem alocação de técnicas.`,
      EXIT.USAGE,
      {
        flags: [
          looksOverride !== undefined ? '--looks' : '',
          spendingOverride !== undefined ? '--spending' : '',
          candidatesOverride !== undefined ? '--candidates' : '',
          techniqueStatsOverride !== undefined ? '--technique-stats' : '',
        ].filter(Boolean),
      },
      {
        code: 'usage.flag_not_applicable',
        hint: 'Use --looks/--spending/--candidates/--technique-stats em `train`, ou remova as flags.',
      },
    );
  }
  // O JEV saiu do produto: o valor `--judge-engine jev` e a flag
  // `--jev-judge-model` falham ANTES de ler config ou gastar — com ou sem
  // `--config` (nunca são aceitos nem ignorados em silêncio).
  judgeEngineFlag(values['judge-engine']);
  judgeDecisionModelFlag(values);
  // E4 — `--repeats` no compare é recusada ANTES de ler config (o compare usa
  // `repeats` 1..3 no arquivo; a flag é de train/vary).
  if (mode === 'compare' && typeof values.config !== 'string' && repeatsOverride !== undefined) {
    throw new CliError(
      '--repeats é de train/vary: no compare use "repeats": 1..3 no config (sem flag).',
      EXIT.USAGE,
      { flags: ['--repeats'], mode },
      {
        code: 'usage.flag_not_applicable',
        hint: 'No compare escreva "repeats": 2|3 no arena-config/RunConfig; em train/vary use --repeats 1..5|auto.',
      },
    );
  }
  // `command` = o VERBO digitado: so rotula os envelopes de antes da run
  // (pre-voo, 2º Ctrl-C). O que roda — e o `result` — segue o mode do ARQUIVO.
  const command = COMMAND_BY_MODE[mode];
  const dryRun = values['dry-run'] === true;
  const allowConcurrent = values['allow-concurrent'] === true;
  const idemKey = values['idempotency-key'] !== undefined ? validateIdempotencyKey(values['idempotency-key']) : null;

  // IMPL-090: curadoria dos itens de biblioteca (k de n) — relatada, e
  // `--require-approved` recusa antes de qualquer gasto (dry-run idem).
  let curation: LibraryCuration | undefined;
  const requireApproved = values['require-approved'] === true;
  let config =
    typeof values.config === 'string'
      ? await readConfigFile(
          values.config,
          {
            allowPii: values['allow-pii'] === true,
            piiMode: piiModeFlag(values['pii-mode']),
          },
          {
            azure,
            turing: turing !== undefined,
            azureTextoJson: values['azure-texto-json'] === true,
            library: { requireApproved, onCuration: (c) => (curation = c) },
            ...(maxScenariosFlag !== undefined ? { maxScenarios: maxScenariosFlag } : {}),
            ...(looksOverride !== undefined ? { looks: looksOverride } : {}),
            ...(spendingOverride !== undefined ? { spending: spendingOverride } : {}),
            ...(candidatesOverride !== undefined ? { candidatesPerIteration: candidatesOverride } : {}),
            ...(holdoutByOverride !== undefined ? { holdoutBy: holdoutByOverride } : {}),
            ...(rigorOverride !== undefined ? { rigor: rigorOverride } : {}),
            ...(targetDeltaOverride !== undefined ? { targetDeltaPp: targetDeltaOverride } : {}),
            ...(repeatsOverride !== undefined ? { repeats: repeatsOverride } : {}),
            ...(techniqueStatsOverride !== undefined ? { techniqueStatsPath: techniqueStatsOverride } : {}),
          },
        )
      : await buildFromFlags(mode, values);
  // E2 — `--looks`/`--spending` com `--config`: o modo EFETIVO é o do arquivo.
  // Arquivo compare/variation com as flags (as paradas são do treino) = exit 2.
  if (config.mode !== 'training' && (looksOverride !== undefined || spendingOverride !== undefined)) {
    throw new CliError(
      `--looks/--spending só valem no treino: a config é de ${config.mode}, que ainda não tem paradas pré-registradas.`,
      EXIT.USAGE,
      {
        flags: [
          looksOverride !== undefined ? '--looks' : '',
          spendingOverride !== undefined ? '--spending' : '',
        ].filter(Boolean),
        mode: config.mode,
      },
      {
        code: 'usage.flag_not_applicable',
        hint: 'Use as flags no `train`, ou remova-as; no arquivo de treino elas vão em `sampling`.',
      },
    );
  }
  if (config.mode !== 'training' && candidatesOverride !== undefined) {
    throw new CliError(
      `--candidates só vale no treino: a config é de ${config.mode}, que não tem corrida de candidatos.`,
      EXIT.USAGE,
      { flags: ['--candidates'], mode: config.mode },
      {
        code: 'usage.flag_not_applicable',
        hint: 'Use --candidates no `train`, ou remova a flag; no arquivo de treino ela vai em `training.candidates.perIteration`.',
      },
    );
  }
  // E4 — `--repeats` com `--config`: o modo EFETIVO é o do arquivo. Compare
  // recusa a flag citando o `repeats` do compare; train/vary aceitam.
  if (config.mode === 'compare' && repeatsOverride !== undefined) {
    throw new CliError(
      `--repeats é de train/vary: a config é de compare, que usa o campo "repeats" (1..3) no arquivo.`,
      EXIT.USAGE,
      { flags: ['--repeats'], mode: config.mode },
      {
        code: 'usage.flag_not_applicable',
        hint: 'No compare use "repeats": 2|3 no arquivo; em train/vary use --repeats 1..5|auto ou sampling.repeats.',
      },
    );
  }
  if (config.mode !== 'training' && techniqueStatsOverride !== undefined) {
    throw new CliError(
      `--technique-stats só vale no treino: a config é de ${config.mode}, que não tem alocação de técnicas.`,
      EXIT.USAGE,
      { flags: ['--technique-stats'], mode: config.mode },
      {
        code: 'usage.flag_not_applicable',
        hint: 'Use --technique-stats no `train`, ou remova a flag; no arquivo de treino ela vai em `training.candidates.techniqueStats`.',
      },
    );
  }
  if (requireApproved && !curation) {
    throw new CliError('--require-approved: esta config não usa a biblioteca — não há curadoria para exigir.', EXIT.USAGE, undefined, {
      code: 'usage.require_approved_without_library',
      hint: 'Use `scenarios: { from: "library", profile: "<id>" }` no arena-config@1, ou tire a flag.',
    });
  }
  // E1 — PERFIL DE RIGOR: resolve o plano ANTES do orçamento/pré-voo. O patch
  // resolvido (cenários, paradas, variantes, holdout pinado, alvo) vira a config
  // EFETIVA: o pré-voo, o record e o `runs reproduce` veem o mesmo plano. Sem
  // `rigor`/`sampling.targetDeltaPp`, nada muda (config e saída de `main`).
  let rigorPlan: RigorPlan | undefined;
  let noiseResPre: Awaited<ReturnType<typeof resolveNoiseCalibration>> | undefined;
  if (rigorActive(config)) {
    noiseResPre = await resolveNoiseCalibration(config);
    for (const w of noiseResPre.warnings) out.warn(w);
    if (noiseResPre.error) {
      throw new CliError(noiseResPre.error.message, EXIT.CONFIG, noiseResPre.error.details, {
        code: 'estimate.pilot_unusable',
        hint: noiseResPre.error.hint,
      });
    }
    const calRigor = noiseResPre.calibration;
    const rigorNoise = calRigor
      ? {
          sigmaD: calRigor.sigmaD,
          source: calRigor.source,
          ...(calRigor.date ? { date: calRigor.date } : {}),
          ...(calRigor.n !== undefined ? { pairs: calRigor.n } : {}),
          ...(calRigor.key ? { key: calRigor.key } : {}),
        }
      : undefined;
    rigorPlan = resolveRigor(config, rigorNoise);
    if (rigorPlan.issues.length > 0) {
      const issue = rigorPlan.issues[0]!;
      throw new CliError(stageCountMessage(rigorPlan.issues), EXIT.CONFIG, {
        issues: rigorPlan.issues,
        rigor: { profile: rigorPlan.profile, requestedScenarios: rigorPlan.scenarios.requested },
      }, {
        code: issue.code,
        ...(issue.hint ? { hint: issue.hint } : {}),
      });
    }
    config = applyRigorPlan(config, rigorPlan);
  }
  if (turing !== undefined) {
    config = pinTuringConfig(config, await readJsonFile(turing));
    out.info('Turing · uma decisão por resposta completa.');
  }
  if (azure) config = pinAzureConfig(config);
  if (curation) {
    // Aviso AGREGADO (um só): stderr + uma linha `run.warning` no NDJSON.
    for (const w of curation.warnings) out.warn(w);
    emitCurationWarning(out, curation);
  }

  // E5 — ouro parcial (PPI++): ouro convenience/sem sorteio desliga o estimador
  // com aviso EXPLÍCITO (o motivo também vai em `record.ppi.reason`).
  warnPpiConfig(config, out);

  // LGPD (IMPL-042): o que sai pseudonimizado no envio é dito, nunca silencioso
  // (stderr: narração; o record guarda o mesmo relatório em `piiReport`).
  const piiNota = describeRunPii(checkRunPii(config));
  if (piiNota) out.warn(piiNota);

  if (config.mode !== mode && typeof values.config === 'string') {
    out.warn(`o arquivo declara mode "${config.mode}"; usando o do arquivo.`);
  }
  // Mode EFETIVO (IMPL-031, revisão): run × sessão, runId e o registro da
  // --idempotency-key seguem o que vai RODAR, nunca o verbo. Com o verbo, um
  // `train --config compare.json` assinava o bus com runId null (NDJSON sem
  // nenhum evento) e gravava a key sem id — o reuso virava um run.orphaned
  // falso e o agente pagava de novo com key nova.
  const efetivo: RunMode = config.mode;
  const commandEfetivo = COMMAND_BY_MODE[efetivo];

  // E4 — `sampling.repeats` em train/vary: o planejador `'auto'` usa o ruído
  // da F3 (perfil medido/histórico) e o custo/teto do pré-voo. Numeric ainda
  // ganha a conta do plano com o mesmo ruído; `'auto'` é resolvido para o m
  // efetivo depois do pré-voo e vai NÚMERO para o record/execução.
  let repeatsNoise:
    | {
        sigmaD: number;
        source: 'measured' | 'history' | 'pilot' | 'fallback' | 'default';
        date?: string;
        n?: number;
        key?: string;
      }
    | undefined;
  if (config.mode !== 'compare' && config.sampling?.repeats !== undefined) {
    if (!noiseResPre) {
      noiseResPre = await resolveNoiseCalibration(config);
      if (!rigorActive(config)) for (const w of noiseResPre.warnings) out.warn(w);
    }
    if (noiseResPre.error) {
      if (config.sampling.repeats === 'auto') {
        throw new CliError(noiseResPre.error.message, EXIT.CONFIG, noiseResPre.error.details, {
          code: 'estimate.pilot_unusable',
          hint: noiseResPre.error.hint,
        });
      }
    } else if (noiseResPre.calibration) {
      const cal = noiseResPre.calibration;
      repeatsNoise = {
        sigmaD: cal.sigmaD,
        source: cal.source,
        ...(cal.date ? { date: cal.date } : {}),
        ...(cal.n !== undefined ? { n: cal.n } : {}),
        ...(cal.key ? { key: cal.key } : {}),
      };
    }
  }

  const budget = resolveBudget(values, (m) => out.warn(m));
  const budgetUsd = budgetUsdOf(budget);
  let configComOrcamento: RunConfig = {
    ...config,
    ...(budgetUsd !== undefined ? { budgetUsd } : {}),
    // IMPL-075: `--auditable` liga o modo (nunca desliga o do arquivo).
    ...(values.auditable === true ? { auditable: true } : {}),
  };
  const hash = configHash(configComOrcamento);

  // IMPL-031 — IDEMPOTENCIA ANTES DE TUDO: a key ja usada com a MESMA config
  // anexa/devolve a run existente sem pre-voo, sem rede e sem key (nada vai ser
  // gasto). Com config diferente e erro de uso — nunca reuso de outro
  // experimento. O dry-run diz o que a real faria (reusar), com paridade.
  if (idemKey) {
    const existente = readIdempotency(dataDir, idemKey);
    if (existente) {
      if (existente.configHash !== hash) throw idempotencyConflictError(idemKey, existente, hash);
      if (dryRun) {
        const id = existente.runId ?? existente.sessionId;
        out.line(`A execução real REUSARIA ${existente.sessionId ? 'a sessão' : 'a run'} ${id ?? '(iniciando)'} — nada seria gasto.`);
        if (rigorPlan && out.isText) {
          out.line('Rigor (perfil e plano):');
          for (const l of formatRigorPlan(rigorPlan)) out.line(`  ${l}`);
        }
        out.result(true, `${mode}.dry-run`, {
          config: configComOrcamento,
          dryRun: true,
          wouldRefuse: [],
          requires: [],
          ...(rigorPlan ? { rigor: rigorPlan } : {}),
          idempotency: {
            key: idemKey,
            wouldReuse: true,
            runId: existente.runId,
            sessionId: existente.sessionId,
          },
        });
        return EXIT.OK;
      }
      const r = await attachToExisting(out, dataDir, efetivo, idemKey, hash);
      if (r !== 'released') return r;
    }
  }

  const cap = resolveDailyCap(dataDir);
  const guard: PreflightGuard = {
    ...(allowConcurrent
      ? {}
      : {
          lockRefusal: () => {
            const insp = inspectRunLock(dataDir, hash);
            return insp && !insp.stale ? runLockedError(insp) : null;
          },
        }),
    daily: () => readDailySnapshot(dataDir, cap),
  };
  const credentials = azure ? azureCredentials() : undefined;
  // O motor só usa o marcador para particionar o cache e o limitador.
  const apiKey = azure ? (credentials instanceof CliError ? null : AZURE_SCOPE) : await tryResolveKey(values);
  const input = {
    config: configComOrcamento,
    ...(repeatsNoise !== undefined ? { repeatsNoise } : {}),
    budget,
    apiKey,
    // Filho do `--detach` (IMPL-030): o pai já fez o pré-voo e, num TTY, o
    // humano aceitou a confirmação que o filho (sem TTY) transformaria em
    // recusa. As demais checagens (lock, teto diário, catálogo) rodam de novo.
    yes: values.yes === true || detached !== undefined,
    force: values.force === true,
    agentContext: isAgentContext(),
  };
  const deps: PreflightDeps = { ...preflightDeps(base), guard };
  if (azure) {
    deps.loadCatalog = async () => azureCatalog(true);
    deps.localCredentials = credentials instanceof CliError ? { missing: credentials } : {};
    out.info('Azure · Sonnet 5.6 high e Decision 1.1. Custo estimado pelo catálogo Global Standard. Saldo não consultado.');
  }

  // --dry-run: o pre-voo INTEIRO, sem gastar (so leituras gratuitas: catalogo
  // publico e, com key, GET /key; lock e teto diario so leem o disco). Recusa
  // sai com o MESMO error.code/exit da execucao real (paridade por construcao —
  // ver ../preflight.ts); sem recusa, exit 0 com `wouldRefuse: []` e o que
  // falta em `requires`.
  if (dryRun) {
    const rep = await runPreflight(input, deps, 'dry-run');
    // E4 — `sampling.repeats: 'auto'`: o pré-voo resolveu m pelo ruído da F3 e
    // pelo custo/teto; o config EFETIVO (dry-run e execução) leva o número.
    if (configComOrcamento.mode !== 'compare' && configComOrcamento.sampling?.repeats === 'auto') {
      const m = Math.max(1, Math.floor(rep.estimate.assumptions.repeats || 1));
      configComOrcamento = {
        ...configComOrcamento,
        sampling: { ...(configComOrcamento.sampling ?? {}), repeats: m },
      };
    }
    // F3: perfil `noise` (measured) → histórico (history) → tabela. Sem perfil
    // e sem histórico, `power` fica com σd da tabela e NÃO entra na saída (a
    // saída é a de hoje); com σd medido/histórico, entra com origem e data.
    const noise = noiseResPre ?? (await resolveNoiseCalibration(configComOrcamento));
    if (!noiseResPre) for (const w of noise.warnings) out.warn(w);
    if (noise.error) {
      throw new CliError(noise.error.message, EXIT.CONFIG, noise.error.details, {
        code: 'estimate.pilot_unusable',
        hint: noise.error.hint,
      });
    }
    const cal = noise.calibration;
    const power = planPower({
      n: configComOrcamento.stages,
      ...(cal?.source === 'measured'
        ? { measured: { sigmaD: cal.sigmaD, ...(cal.n !== undefined ? { n: cal.n } : {}), ...(cal.date ? { date: cal.date } : {}), ...(cal.key ? { key: cal.key } : {}) } }
        : {}),
      ...(cal?.source === 'history'
        ? { history: { sigmaD: cal.sigmaD, ...(cal.n !== undefined ? { n: cal.n } : {}), ...(cal.date ? { date: cal.date } : {}), ...(cal.key ? { key: cal.key } : {}) } }
        : {}),
    });
    const calibrated = power.sigmaSource === 'measured' || power.sigmaSource === 'history';
    // E1 — custo MÍNIMO (para na 1ª parada) × MÁXIMO (teto do perfil) + aviso
    // do teto diário da máquina (subir é `limits set --daily`, decisão humana).
    const planoComCusto = rigorPlan
      ? attachRigorCost(rigorPlan, configComOrcamento, rep.catalog?.models ?? [], { dailyCapUsd: cap.capUsd })
      : undefined;
    renderDryRun(out, configComOrcamento, rep, calibrated ? power : undefined, planoComCusto);
    const resumo = {
      dryRun: true,
      estimate: rep.estimate,
      ...(planoComCusto ? { rigor: planoComCusto } : {}),
      // J8: a linha da sombra também no payload (chamadas + custo em recorte próprio).
      ...(rep.estimate.shadow ? { shadow: rep.estimate.shadow } : {}),
      ...(calibrated ? { power } : {}),
      // extra#2: timeouts efetivos por papel (ms) — o piso do papel sobre `timeoutMs`.
      roleTimeoutsMs: effectiveRoleTimeouts(configComOrcamento),
      wouldRefuse: rep.wouldRefuse,
      requires: rep.requires,
      warnings: rep.warnings,
      checks: rep.checks,
      ...(idemKey ? { idempotency: { key: idemKey, wouldReuse: false } } : {}),
      // IMPL-090: o dry-run já diz quantos itens da biblioteca são curados.
      ...(curation ? { curatedKofN: curation.curatedKofN, curation: curationPayload(curation) } : {}),
    };
    const primeira = rep.wouldRefuse[0];
    if (primeira) {
      // Mesmo code/exit/mensagem da recusa real; `details` traz o relatorio
      // inteiro (todas as recusas, na ordem, + a estimativa).
      throw new CliError(primeira.message, primeira.exit, resumo, {
        code: primeira.code,
        hint:
          (primeira.hint ?? DEFAULT_HINT[primeira.kind]) +
          (rep.wouldRefuse.length > 1
            ? ` (${rep.wouldRefuse.length} recusas no total: veja details.wouldRefuse.)`
            : ''),
      });
    }
    out.result(true, `${mode}.dry-run`, { config: configComOrcamento, ...resumo });
    return EXIT.OK;
  }

  // Execucao real: a mesma sequencia; a primeira recusa e lancada.
  const rep = await runPreflight(input, deps, 'real');
  // E4 — `'auto'` vira número no config EFETIVO (o record guarda `m`); a conta
  // do plano vai para a narração (stderr), nunca para o stdout do NDJSON.
  if (configComOrcamento.mode !== 'compare' && configComOrcamento.sampling?.repeats === 'auto') {
    const m = Math.max(1, Math.floor(rep.estimate.assumptions.repeats || 1));
    configComOrcamento = {
      ...configComOrcamento,
      sampling: { ...(configComOrcamento.sampling ?? {}), repeats: m },
    };
    for (const l of formatRepeatsPlanLines(rep.estimate.assumptions.repeatsPlan)) out.info(l);
  }

  // IMPL-030: `--detach` — pré-voo feito (mesmos códigos do foreground, nada
  // gasto); o FILHO destacado registra a key, toma o lock e roda a run.
  if (values.detach === true && !detached) {
    return launchDetached(base, {
      command,
      kind: efetivo === 'training' ? 'training' : 'benchmark',
      argv,
      budgetUsd,
      commandPrefix: [command],
    });
  }
  const ctx: NetworkContext = {
    ...base,
    // Sem key ou sem catalogo o pre-voo real ja lancou (auth.key_missing /
    // network.catalog_unavailable).
    apiKey: apiKey as string,
    models: rep.catalog!.models,
    catalogSource: rep.catalog!.catalogSource,
  };

  // IMPL-031 — registra a key (atomico: de dois processos com a mesma key,
  // exatamente um vence; o outro se ANEXA a ele) e so depois toma o lock da
  // config. Lock recusado desfaz o registro: a run nem comecou.
  const runId: string | null = efetivo === 'training' ? null : randomUUID();
  let claim: IdempotencyRecord | null = null;
  if (idemKey) {
    for (let tentativa = 0; tentativa < 5 && !claim; tentativa++) {
      claim = claimIdempotency(dataDir, { key: idemKey, configHash: hash, command: commandEfetivo, runId, sessionId: null });
      if (claim) break;
      const existente = readIdempotency(dataDir, idemKey);
      if (!existente) continue;
      if (existente.configHash !== hash) throw idempotencyConflictError(idemKey, existente, hash);
      const r = await attachToExisting(out, dataDir, efetivo, idemKey, hash);
      if (r !== 'released') return r;
    }
    if (!claim) {
      throw new CliError(
        `Não consegui registrar a --idempotency-key "${idemKey}" (disputa com outros processos).`,
        EXIT.ERROR,
        { idempotencyKey: idemKey, file: idempotencyFile(dataDir, idemKey) },
        { code: 'run.idempotency_unavailable', hint: 'Repita o comando com a mesma key.' },
      );
    }
  }
  let lock: RunLock | null = null;
  try {
    if (!allowConcurrent) {
      lock = acquireRunLock(dataDir, { command: commandEfetivo, configHash: hash, runId, idempotencyKey: idemKey });
    }
  } catch (err) {
    if (claim) dropIdempotency(dataDir, claim);
    throw err;
  }
  // Heartbeat do registro da key: quem se anexa decide "dono vivo" por ele.
  const stopClaimHeartbeat = claim ? startHeartbeat(() => [idempotencyFile(dataDir, idemKey as string)]) : () => undefined;

  // Ctrl-C: o primeiro aborta com elegancia (a run finaliza, salva e imprime o
  // parcial); o segundo mata na hora.
  const ac = new AbortController();
  const sairInterrompido = (code: number): void =>
    failAndExit(
      out,
      command,
      new CliError('Interrompido: saída imediata, sem esperar a run fechar.', code, undefined, {
        code: 'control.interrupted',
      }),
    );
  let interrupts = 0;
  const onSigint = (): void => {
    interrupts += 1;
    if (interrupts === 1) {
      out.warn('interrompendo… (Ctrl-C de novo para sair na hora)');
      ac.abort('SIGINT');
      return;
    }
    // Saida imediata: grava o parcial do que ja esta em disco (IMPL-030) e
    // termina no envelope — o NDJSON nao fica sem `result` (IMPL-028).
    void forceExitNow(EXIT.SIGINT, sairInterrompido);
  };
  process.on('SIGINT', onSigint);
  // IMPL-030: SIGTERM (host cortando o shell, `kill`, `runs cancel`) = parada
  // graciosa com graça de ~10 s; o record nunca fica 'running'.
  const stopGraceful = installGracefulStop(ac, { warn: (m) => out.warn(m), exit: sairInterrompido });

  // Raiz do ledger da run que TAMBEM reserva no ledger em arquivo da maquina
  // (teto diario somando processos). Vai como `parentLedger`: o teto da run
  // continua na raiz, com a mesma semantica de antes. Antes, o GC do estado
  // no disco (dias velhos do ledger, keys vencidas) — revisao do IMPL-031.
  pruneSpendState(dataDir);
  // IMPL-100: TTL de retenção (90 dias por default, `PB_RETENTION_DAYS`; 0
  // desliga) no pré-voo de cada run real — no máximo 1 varredura/hora/processo,
  // nunca lança (falha de um item vira aviso no stderr).
  await retentionSweep(out);
  const { root, machine } = openMachineLedger({
    dataDir,
    label: `${commandEfetivo}${runId ? ` run ${runId}` : ''}`,
    budgetUsd: configComOrcamento.budgetUsd,
    signal: ac.signal,
    estimateCall: makeCallEstimator(rep.catalog!.models, { maxPricePerMTok: configComOrcamento.maxPricePerMTok }),
    warn: (m) => out.warn(m),
    cap,
  });
  const guards: SpendGuards = { root, machine, lock, claim, dataDir };
  let restoreGateway: (() => void) | undefined;
  try {
    if (credentials instanceof CliError) throw credentials;
    if (credentials) restoreGateway = installAzureGateway(credentials, configComOrcamento.concurrency);
    // E1 — o plano resolvido vai para o record (custo anexado com o catálogo do
    // pré-voo); sem rigor, `planFinal` é undefined e o record é o de `main`.
    const planFinal = rigorPlan
      ? attachRigorCost(rigorPlan, configComOrcamento, rep.catalog?.models ?? [], { dailyCapUsd: cap.capUsd })
      : undefined;
    // `runId` nulo <=> mode efetivo 'training' (sessao: o id nasce no onSession).
    if (runId === null) return await runTraining(ctx, configComOrcamento, ac.signal, guards, curation, detached, planFinal);
    return await runSingle(ctx, configComOrcamento, ac.signal, runId, guards, curation, detached, planFinal);
  } finally {
    restoreGateway?.();
    process.off('SIGINT', onSigint);
    stopGraceful();
    stopClaimHeartbeat();
    lock?.release();
    machine.close();
  }
}

async function runSingle(
  ctx: NetworkContext,
  config: RunConfig,
  signal: AbortSignal,
  runId: string,
  guards: SpendGuards,
  curation: LibraryCuration | undefined,
  detached?: DetachedBodyHooks,
  rigor?: RigorPlan,
): Promise<number> {
  const { out } = ctx;
  // Id proprio + assinatura ANTES de comecar: sem isso ha corrida com o
  // primeiro evento emitido pelo loop.
  const unsub = subscribe(runId, (e) => emitRunEvent(out, e, { verbose: ctx.verbose }));
  out.event('start', {
    command: config.mode,
    runId,
    ...(guards.claim ? { idempotencyKey: guards.claim.key } : {}),
  });
  out.info(`run ${runId} — ${config.mode}`);
  detached?.onRunId(runId);

  let record: RunRecord;
  try {
    record = await runToCompletion(config, ctx.apiKey, {
      ...prepareOptsFor(config, ctx.apiKey, { runId, ctx: { signal } }),
      parentLedger: guards.root,
      ...(rigor ? { plan: rigor } : {}),
    });
  } finally {
    unsub();
  }

  relatorioFinal(out, record);
  await recordRunCompletedTelemetry({ runId: record.id, status: record.status }, ctx.dataDir); // IMPL-120 (no-op sem opt-in)
  return runOutcome(out, record, {
    ...(guards.claim ? { idempotency: { key: guards.claim.key, reused: false } } : {}),
    dailyCapReached: guards.machine.capHit,
    ...(curation ? { curation } : {}),
  });
}

async function runTraining(
  ctx: NetworkContext,
  config: RunConfig,
  signal: AbortSignal,
  guards: SpendGuards,
  curation: LibraryCuration | undefined,
  detached?: DetachedBodyHooks,
  rigor?: RigorPlan,
): Promise<number> {
  const { out } = ctx;
  const cfg = config as TrainingConfig;
  let unsubSession = (): void => undefined;
  const unsubRuns: (() => void)[] = [];
  let sessionId = '';

  const record: SessionRecord = await trainToCompletion(cfg, ctx.apiKey, {
    signal,
    parentLedger: guards.root,
    ...(rigor ? { rigorPlan: rigor } : {}),
    onSession: (id) => {
      sessionId = id;
      detached?.onSessionId(id);
      // O id da sessao so nasce aqui: grava no lock e no registro da key
      // (quem se anexar le a sessao por ele).
      guards.lock?.update({ sessionId: id });
      if (guards.claim) {
        guards.claim = { ...guards.claim, sessionId: id };
        updateIdempotency(guards.dataDir, guards.claim);
      }
      guards.machine.setLabel(`train sessão ${id}`);
      out.event('start', {
        command: 'train',
        sessionId: id,
        ...(guards.claim ? { idempotencyKey: guards.claim.key } : {}),
      });
      out.info(`sessão ${id} — até ${cfg.iterations} iterações`);
      unsubSession = subscribeSession(id, (e) => {
        emitSessionEventNdjson(out, e);
        // Assina o bus de CADA iteracao assim que ela e anunciada — em NDJSON
        // as linhas de run levam sessionId + runId para o stream nao ficar
        // ambiguo com os dois niveis intercalados.
        if (e.type === 'iteration.started') {
          unsubRuns.push(
            subscribe(e.runId, (re) =>
              emitRunEvent(out, re, {
                verbose: ctx.verbose,
                sessionId: id,
                // cli#7: `budget` da iteração leva o acumulado da SESSÃO.
                totalSpentUsd: () => guards.root.spentUsd,
              }),
            ),
          );
        }
        if (e.type === 'iteration.promoted' && out.isText) {
          // IMPL-002: bruto (máximo entre K) e corrigido lado a lado com o p ajustado.
          out.info(
            `  iteração ${e.iteration + 1}: promovido — ${formatGateSummary({
              gainPp: e.gain,
              gainCorrectedPp: e.gainCorrected,
              pAdjusted: e.pAdjusted,
              k: e.k,
              method: e.method,
              minGain: e.minGain,
            })}`,
          );
        }
      });
    },
  });

  unsubSession();
  for (const u of unsubRuns) u();

  await recordRunCompletedTelemetry({ sessionId: sessionId || record.id, status: record.status }, ctx.dataDir); // IMPL-120
  return sessionOutcome(out, record, sessionId || record.id, {
    ...(guards.claim ? { idempotency: { key: guards.claim.key, reused: false } } : {}),
    dailyCapReached: guards.machine.capHit,
    ...(curation ? { curation } : {}),
  });
}
