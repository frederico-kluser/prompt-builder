// `prompt-builder noise -c <arena.json> --scenarios N --budget <usd>` (F3).
//
// Mede o ruído do prompt de CONTROLE: o mesmo prompt roda DUAS vezes nos
// MESMOS N cenários (duas execuções independentes, respostas novas, sem cache
// de vereditos) e grava `<data-dir>/noise/<chave>.json`. A chave é o hash de
// (modelo sob teste, temperatura, esforço, contrato do juiz, hash do conjunto
// de cenários) — mudou qualquer um, o perfil antigo deixa de ser usado pelo
// `estimate` e pelos `--dry-run`.
//
// Como as duas execuções acontecem: UMA run `compare` com dois contestants
// idênticos (`noise-a`/`noise-b`, mesmo modelo, mesmo prompt de controle,
// mesma temperatura/esforço), julgados contra a MESMA referência/esperado por
// cenário. Assim os N cenários (pinados, biblioteca/seed ou gerados pelo
// datagen) são compartilhados pelas duas execuções, o orçamento é UM só e a
// parada por orçamento interrompe as duas juntas — nunca sobra perfil com dado
// parcial.
//
// O comando passa pelo MESMO pré-voo dos comandos de run (`runPreflight`:
// catálogo, modelo desconhecido, preço, orçamento, teto diário, lock da config,
// key/saldo) e pelo MESMO `--dry-run` (custo + nº de chamadas + recusas
// idênticas) e pelas MESMAS guardas anti-gasto (`openSpendGuards`).
//
// O σd gravado é o LIMITE SUPERIOR de confiança (95%) do desvio-padrão das
// diferenças pareadas; a taxa de troca sai com IC95% de Wilson. Sem perfil, o
// `estimate` e os `--dry-run` derivam σd do histórico de sessões gravadas com
// a mesma chave (origem `history`) e, por último, caem na tabela (`fallback`).

import { sha256Hex } from '../../engine/hash.js';
import {
  MIN_NOISE_PAIRS,
  makeNoiseKey,
  makeNoiseProfile,
  measureNoiseFromPairs,
  noiseKeyPartsForConfig,
  noisePairsFromRunRecord,
  noiseProfileKeyForConfig,
  noiseSubjectOfConfig,
  type NoiseKeyParts,
  type NoiseProfile,
  type NoiseSubject,
} from '../../engine/noiseProfile.js';
import { estimateLaunchCost } from '../../engine/costConfirmation.js';
import { STAGE_COUNT_MAX } from '../../engine/stageCount.js';
import { runToCompletion } from '../../orchestrator.js';
import { saveNoiseProfile } from '../../storage.js';
import type { Contestant, OpenRouterModel, RunConfig, RunRecord, StageSpec } from '../../types.js';
import {
  assertNoPositionals,
  buildContext,
  checkKey,
  isAgentContext,
  loadCatalog,
  parse,
  readJsonFile,
  tryResolveKey,
  type CliContext,
} from '../context.js';
import { CliError, EXIT, failAndExit, fmtUsd, renderSpend } from '../output.js';
import {
  budgetUsdOf,
  runPreflight,
  type PreflightDeps,
  type PreflightGuard,
  type PreflightReport,
} from '../preflight.js';
import { configHash, inspectRunLock, runLockedError } from '../runLock.js';
import { openSpendGuards, type SpendGuards } from '../spendGuards.js';
import { readDailySnapshot, resolveDailyCap } from '../spendLedger.js';
import { forceExitNow, installGracefulStop } from '../runControl.js';
import { configFromJson, piiModeFlag, resolveBudget } from './run.js';

const NOISE_OPTIONS = {
  config: { type: 'string', short: 'c' },
  scenarios: { type: 'string' },
  budget: { type: 'string' },
  yes: { type: 'boolean', short: 'y' },
  force: { type: 'boolean' },
  'dry-run': { type: 'boolean' },
  'allow-concurrent': { type: 'boolean' },
  'allow-pii': { type: 'boolean' },
  'pii-mode': { type: 'string' },
} as const;

const USAGE = 'prompt-builder noise -c <arena.json> --scenarios N --budget <usd> [--dry-run]';
const NOISE_IDS: readonly [string, string] = ['noise-a', 'noise-b'];

// ---------------------------------------------------------------------------
// Erros estáveis
// ---------------------------------------------------------------------------

function usageError(message: string, details: Record<string, unknown>, hint: string): CliError {
  return new CliError(message, EXIT.USAGE, details, { code: 'usage.invalid_flag_value', hint });
}

/** Menos de 5 pares efetivos = o MESMO código do piloto recusado (`estimate.pilot_unusable`). */
function pairsUnusableError(
  message: string,
  details: Record<string, unknown>,
  hint = 'Rode `prompt-builder noise` com pelo menos 5 cenários julgados nos dois lados.',
): CliError {
  return new CliError(message, EXIT.CONFIG, details, { code: 'estimate.pilot_unusable', hint });
}

function parseScenarioCount(raw: unknown): number | undefined {
  if (raw === undefined) return undefined;
  const s = typeof raw === 'string' ? raw.trim() : '';
  const n = Number(s);
  if (!s || !Number.isInteger(n) || n < 1) {
    throw usageError(
      `--scenarios deve ser um inteiro positivo (recebi "${String(raw)}").`,
      { flag: '--scenarios', value: raw },
      'Use `--scenarios 20` (o perfil precisa de pelo menos 5 pares efetivos).',
    );
  }
  return n;
}

// ---------------------------------------------------------------------------
// Planejamento dos cenários e do config da run de ruído
// ---------------------------------------------------------------------------

type ScenarioPlanMode = 'pinned' | 'seed' | 'datagen';

interface ScenarioPlan {
  target: number;
  mode: ScenarioPlanMode;
  /** Cenários que viram `customStages`/`pinnedStages` da run (pinados ou seed recortado). */
  pinned?: StageSpec[];
  /** Cenários que entram no hash da chave (a definição ORIGINAL, sem placeholders). */
  scenariosForHash?: StageSpec[];
}

/**
 * Quantos cenários rodar e de onde vêm:
 * - `customStages` (inclusive biblioteca já resolvida): usa os N primeiros (N
 *   não pode passar do que a config tem);
 * - `scenarioSeed`: N ≤ seed usa os N primeiros; N maior deixa o datagen
 *   completar até N;
 * - sem cenários pinados: o datagen gera N (o plano entra no hash da chave).
 */
function planNoiseScenarios(config: RunConfig, requested: number | undefined): ScenarioPlan {
  const custom = config.customStages ?? [];
  const seed = config.scenarioSeed ?? [];
  if (custom.length > 0) {
    const target = requested ?? custom.length;
    if (target > custom.length) {
      throw usageError(
        `A config tem ${custom.length} cenário(s) pinado(s); --scenarios ${target} pede mais do que existem.`,
        { requested: target, available: custom.length },
        `Use --scenarios ${custom.length} (ou menos) ou acrescente cenários ao config.`,
      );
    }
    const selected = custom.slice(0, target);
    return { target, mode: 'pinned', pinned: selected, scenariosForHash: selected };
  }
  if (seed.length > 0) {
    const defaultTarget = Math.max(config.stages ?? seed.length, seed.length);
    const target = requested ?? defaultTarget;
    if (target < seed.length) {
      const selected = seed.slice(0, target);
      return { target, mode: 'pinned', pinned: selected, scenariosForHash: selected };
    }
    return { target, mode: 'seed' };
  }
  const target = requested ?? Math.max(1, config.stages ?? 1);
  return { target, mode: 'datagen' };
}

/** Cenários que o orquestrador usará como pinados (seed inteiro ou recorte). */
function pinnedStagesForRun(config: RunConfig, plan: ScenarioPlan): StageSpec[] | undefined {
  if (plan.pinned) return plan.pinned;
  if (plan.mode === 'seed') {
    const seed = config.scenarioSeed ?? [];
    if (seed.length >= plan.target) return seed;
  }
  return undefined;
}

/** `prompt.text` do arena-config num compare (o parser de compare o descarta). */
function rawComparePrompt(raw: unknown, config: RunConfig): string | undefined {
  if (config.mode !== 'compare') return undefined;
  const r = raw as { prompt?: { text?: unknown } } | null;
  return typeof r?.prompt?.text === 'string' && r.prompt.text.trim() ? r.prompt.text.trim() : undefined;
}

/**
 * Config EFETIVA da run de ruído: compare com DOIS contestants idênticos
 * (duas execuções do controle), sem finais (só o julgamento pointwise por
 * cenário importa), `repeats: 1` e julgamento por referência ligado.
 *
 * Quando TODOS os cenários têm `expected` (rótulo determinístico), injeta um
 * `reference` marcador e DESLIGA `referenceJudging`: o `refJudge` decide pelo
 * ground-truth antes de qualquer LLM, não gera gabarito nem chama juiz — e a
 * estimativa do pré-voo (2 chamadas de competidor por cenário) fecha EXATA com
 * as chamadas reais. Nos demais casos gera/usa a referência normalmente.
 */
function buildNoiseRunConfig(
  config: RunConfig,
  plan: ScenarioPlan,
  budgetUsd: number | undefined,
): { config: RunConfig; pinned?: StageSpec[] } {
  const subject = noiseSubjectOfConfig(config);
  const pinned = pinnedStagesForRun(config, plan);
  const allLabeled = Boolean(pinned && pinned.length > 0 && pinned.every((s) => s.expected !== undefined));
  const stagesForRun = allLabeled
    ? pinned!.map((s) =>
        s.reference?.trim()
          ? s
          : { ...s, reference: 'Veredito determinístico pelo rótulo esperado (ground-truth).' },
      )
    : pinned;

  const base: Record<string, unknown> = {
    mode: 'compare',
    theme: config.theme,
    stages: plan.target,
    datagenModelId: config.datagenModelId,
    judgeModelIds: [...config.judgeModelIds],
    competitorModelIds: [subject.modelId, subject.modelId],
    referenceJudging: !allLabeled,
    duels: false,
    finalists: 0,
    repeats: 1,
    concurrency: config.concurrency,
    timeoutMs: config.timeoutMs,
    maxOutputTokens: config.maxOutputTokens,
    ...(config.referenceModelId ? { referenceModelId: config.referenceModelId } : {}),
    ...(config.judgeEngine ? { judgeEngine: config.judgeEngine } : {}),
    ...(config.decisionJudge ? { decisionJudge: config.decisionJudge } : {}),
    ...(config.judgePasses ? { judgePasses: config.judgePasses } : {}),
    ...(config.judgeCascade ? { judgeCascade: config.judgeCascade } : {}),
    ...(config.reasoning ? { reasoning: config.reasoning } : {}),
    ...(config.scenarioBrief ? { scenarioBrief: config.scenarioBrief } : {}),
    ...(config.languages ? { languages: [...config.languages] } : {}),
    ...(config.scenarioDedup ? { scenarioDedup: config.scenarioDedup } : {}),
    ...(config.maxPricePerMTok ? { maxPricePerMTok: config.maxPricePerMTok } : {}),
    ...(config.auditable ? { auditable: true } : {}),
    ...(config.compliance ? { compliance: config.compliance } : {}),
    ...(config.piiMode ? { piiMode: config.piiMode } : {}),
    ...(config.allowPii ? { allowPii: true } : {}),
    ...(config.secondReferenceModelId ? { secondReferenceModelId: config.secondReferenceModelId } : {}),
    ...(config.validateReferences ? { validateReferences: true } : {}),
    ...(config.budgetUsd !== undefined ? { budgetUsd: config.budgetUsd } : {}),
    ...(budgetUsd !== undefined ? { budgetUsd } : {}),
  };
  if (stagesForRun) base.customStages = stagesForRun;
  else if (config.scenarioSeed?.length) base.scenarioSeed = config.scenarioSeed;
  return { config: base as unknown as RunConfig, ...(stagesForRun ? { pinned: stagesForRun } : {}) };
}

function noiseContestants(subject: NoiseSubject, controlPrompt: string | undefined): [Contestant, Contestant] {
  const prompt = controlPrompt ?? subject.controlPrompt;
  const base: Contestant = {
    id: NOISE_IDS[0],
    label: 'controle A',
    modelId: subject.modelId,
    ...(prompt ? { systemPrompt: prompt } : {}),
    isOriginal: true,
    temperature: subject.temperature,
    ...(subject.effort ? { reasoningLevel: subject.effort } : {}),
  };
  return [base, { ...base, id: NOISE_IDS[1], label: 'controle B', isOriginal: false }];
}

// ---------------------------------------------------------------------------
// Pré-voo / narração
// ---------------------------------------------------------------------------

function noiseGuard(dataDir: string, config: RunConfig, allowConcurrent: boolean): PreflightGuard {
  const cap = resolveDailyCap(dataDir);
  const hash = configHash(config);
  return {
    ...(!allowConcurrent
      ? {
          lockRefusal: () => {
            const insp = inspectRunLock(dataDir, hash);
            return insp && !insp.stale ? runLockedError(insp) : null;
          },
        }
      : {}),
    daily: () => readDailySnapshot(dataDir, cap),
  };
}

function preflightDeps(ctx: CliContext): PreflightDeps {
  return {
    loadCatalog: (apiKey) => loadCatalog(ctx, apiKey),
    checkKey,
    info: (m) => ctx.out.info(m),
    warn: (m) => ctx.out.warn(m),
  };
}

interface NoiseCallSummary {
  calls: number;
  drivers: Array<{ role: string; label: string; calls: number; usd: number }>;
}

function summarizeCalls(config: RunConfig, models: OpenRouterModel[]): NoiseCallSummary {
  const launch = estimateLaunchCost(config, models);
  return {
    calls: launch.drivers.reduce((s, d) => s + d.calls, 0),
    drivers: launch.drivers.map((d) => ({ role: d.role, label: d.label, calls: d.calls, usd: d.usd })),
  };
}

function renderNoiseDryRunText(
  out: CliContext['out'],
  info: {
    key: string;
    modelId: string;
    temperature: number;
    effort: string | null;
    scenarios: number;
    source: ScenarioPlanMode;
    rep: PreflightReport;
    calls: NoiseCallSummary;
  },
): void {
  if (!out.isText) return;
  const { rep, calls } = info;
  out.line(
    `Ruído (controle × controle): ${info.scenarios} cenário(s) · modelo ${info.modelId} · ` +
      `temperatura ${info.temperature} · esforço ${info.effort ?? 'default do modelo'} · origem dos cenários: ${info.source}`,
  );
  out.line(`Chave do perfil: ${info.key}`);
  out.line(`Custo estimado: ${fmtUsd(rep.estimate.low)} – ${fmtUsd(rep.estimate.high)}`);
  const porPapel = calls.drivers
    .filter((d) => d.calls > 0)
    .map((d) => `${d.label} ${d.calls}`)
    .join(' · ');
  out.line(`Chamadas planejadas: ${calls.calls}${porPapel ? ` (${porPapel})` : ''}`);
  const c = rep.checks;
  out.line(
    'Pré-voo:        ' +
      (c.catalog ? `catálogo ${c.catalog.models} modelos (${c.catalog.source}, ${c.catalog.scope})` : 'catálogo indisponível') +
      ` · key ${c.key === 'ok' ? 'ok' : c.key === 'missing' ? 'ausente' : c.key === 'unchecked' ? 'não verificada (rede)' : 'inválida'}` +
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

/** Falha terminal da run de ruído → o erro/exit que o CLI devolve (nada gravado). */
function terminalNoiseError(record: RunRecord): CliError | undefined {
  const runInfo = {
    runId: record.id,
    status: record.status,
    totalCostUsd: record.totalCostUsd,
    budgetUsd: record.budgetUsd,
    stoppedAtPhase: record.stoppedAtPhase ?? null,
  };
  if (record.budgetExhausted || record.stoppedReason === 'budget') {
    return new CliError(
      'Orçamento esgotado antes de completar a medição de ruído — nenhum perfil foi gravado (nada parcial).',
      EXIT.BUDGET,
      runInfo,
      {
        code: 'control.budget_exhausted',
        hint: 'Suba --budget (ou use `--budget none`) e repita; `--dry-run` mostra o custo e o nº de chamadas.',
      },
    );
  }
  if (record.status === 'aborted' || record.stoppedReason === 'cancelled') {
    return new CliError('Medição de ruído interrompida — nenhum perfil foi gravado.', EXIT.SIGINT, runInfo, {
      code: 'control.interrupted',
    });
  }
  if (record.status === 'error') {
    return new CliError(
      `A run de ruído falhou: ${record.error ?? 'erro desconhecido'}. Nenhum perfil foi gravado.`,
      EXIT.ERROR,
      { ...runInfo, error: record.error ?? null },
      { code: 'noise.run_failed', hint: 'Veja `prompt-builder runs show <id> --json` e repita.' },
    );
  }
  if (record.status === 'inconclusive') {
    return new CliError(
      'A run de ruído terminou inconclusiva (vereditos perdidos > 10% ou < 5 cenários julgados) — nenhum perfil foi gravado.',
      EXIT.INCONCLUSIVE,
      {
        ...runInfo,
        reasons: record.verdictIntegrity?.reasons ?? [],
        judgedScenarios: record.verdictIntegrity?.judgedScenariosByContestant ?? {},
      },
      {
        code: 'run.inconclusive',
        hint: 'Leia `prompt-builder runs show <id> --json` (falhas do gateway/modelo) e repita.',
      },
    );
  }
  if (record.status !== 'finished') {
    return new CliError(
      `A run de ruído terminou com status "${record.status}" — nenhum perfil foi gravado.`,
      EXIT.ERROR,
      runInfo,
      { code: 'noise.run_failed' },
    );
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// Comando
// ---------------------------------------------------------------------------

export async function cmdNoise(argv: string[]): Promise<number> {
  const parsed = parse(argv, NOISE_OPTIONS);
  assertNoPositionals('noise', parsed.positionals, USAGE);
  const base = buildContext(parsed);
  const { out, values } = base;

  const file = values.config;
  if (typeof file !== 'string' || !file.trim()) {
    throw new CliError(`Uso: ${USAGE}`, EXIT.USAGE, undefined, {
      code: 'usage.missing_flag',
      hint: 'Passe `--config <arena.json>` (`prompt-builder config example -o arena.json` gera um).',
    });
  }
  const allowPii = values['allow-pii'] === true;
  const piiMode = piiModeFlag(values['pii-mode']);
  const rawJson = await readJsonFile(file);
  // Mesmo caminho do `compare/vary/train --config`: schema, fail-closed de
  // chave desconhecida, PII e biblioteca (`scenarios.from: 'library'`).
  const config = await configFromJson(rawJson, { allowPii, piiMode }, {});

  const requested = parseScenarioCount(values.scenarios);
  const plan = planNoiseScenarios(config, requested);
  if (plan.mode !== 'pinned' && plan.target > STAGE_COUNT_MAX) {
    throw usageError(
      `--scenarios ${plan.target} excede o teto atual de ${STAGE_COUNT_MAX} cenários sintéticos por run.`,
      { requested: plan.target, max: STAGE_COUNT_MAX },
      `Use --scenarios até ${STAGE_COUNT_MAX} (cenários ancorados/importados em biblioteca seguem o teto do config).`,
    );
  }
  if (plan.target < MIN_NOISE_PAIRS) {
    throw pairsUnusableError(
      `A medição de ruído precisa de pelo menos ${MIN_NOISE_PAIRS} pares efetivos (pedido: ${plan.target}).`,
      { requested: plan.target, minPairs: MIN_NOISE_PAIRS },
    );
  }

  const subject = noiseSubjectOfConfig(config);
  if (!subject.modelId) {
    throw new CliError('A config não traz modelo sob teste para a medição de ruído.', EXIT.CONFIG, undefined, {
      code: 'noise.model_missing',
      hint: 'Use um config com `models.contestant` (vary/train) ou `models.competitors[0]` (compare).',
    });
  }
  if (config.agent) {
    throw new CliError('`noise` mede o ruído do prompt de controle em modo chat — config de agente não é suportada.', EXIT.CONFIG, undefined, {
      code: 'noise.agent_unsupported',
      hint: 'Use um arena-config de chat (compare/vary/train).',
    });
  }
  if (config.mode === 'compare') {
    const ids = config.competitorConfigs?.map((c) => c.modelId) ?? config.competitorModelIds ?? [];
    const distintos = [...new Set(ids.map((x) => x.trim()).filter(Boolean))];
    if (distintos.length > 1) {
      out.warn(
        `config de compare tem ${distintos.length} modelos; o \`noise\` mede o modelo sob teste do 1º competidor ` +
          `(\`${subject.modelId}\`) — os demais não entram nesta medição.`,
      );
    }
  }
  const controlPrompt = rawComparePrompt(rawJson, config) ?? subject.controlPrompt;

  // Chave: modelo × temperatura × esforço × contrato do juiz × conjunto de
  // cenários. Usa a definição ORIGINAL dos cenários (sem placeholders).
  const keyOptions = {
    stages: plan.target,
    ...(plan.scenariosForHash ? { scenarios: plan.scenariosForHash } : {}),
  };
  const keyParts: NoiseKeyParts = noiseKeyPartsForConfig(config, keyOptions);
  const estimateKey = noiseProfileKeyForConfig(config);
  const noiseKey = makeNoiseKey(keyParts);
  if (estimateKey !== noiseKey.key) {
    out.warn(
      'o conjunto de cenários desta medição difere do que `estimate -c <config>` enxerga ' +
        '(ex.: --scenarios menor que o config) — o perfil não será reconhecido por aquele estimate; ' +
        'ajuste `stages`/`scenarios` do config para os mesmos N.',
    );
  }

  const budget = resolveBudget(values, (m) => out.warn(m));
  const budgetUsd = budgetUsdOf(budget);
  const dryRun = values['dry-run'] === true;
  const allowConcurrent = values['allow-concurrent'] === true;
  const { config: runConfig, pinned } = buildNoiseRunConfig(config, plan, budgetUsd);
  const configComOrcamento: RunConfig = {
    ...runConfig,
    ...(budgetUsd !== undefined ? { budgetUsd } : {}),
  };
  const hash = configHash(configComOrcamento);

  const guard = noiseGuard(base.dataDir, configComOrcamento, allowConcurrent);
  const apiKey = await tryResolveKey(values);
  const input = {
    config: configComOrcamento,
    budget,
    apiKey,
    yes: values.yes === true,
    force: values.force === true,
    agentContext: isAgentContext(),
  };
  const deps: PreflightDeps = { ...preflightDeps(base), guard };

  const noiseInfo = {
    key: noiseKey.key,
    modelId: subject.modelId,
    temperature: subject.temperature,
    effort: subject.effort,
    judgeContractHash: keyParts.judgeContractHash,
    scenarioSetHash: keyParts.scenarioSetHash,
    scenarios: plan.target,
    scenarioSource: plan.mode,
    controlPromptHash: controlPrompt ? sha256Hex(controlPrompt) : null,
  };

  // --dry-run: MESMO pré-voo, sem gastar; mostra custo, nº de chamadas e chave.
  if (dryRun) {
    const rep = await runPreflight(input, deps, 'dry-run');
    const calls = summarizeCalls(configComOrcamento, rep.catalog?.models ?? []);
    renderNoiseDryRunText(out, {
      key: noiseKey.key,
      modelId: subject.modelId,
      temperature: subject.temperature,
      effort: subject.effort,
      scenarios: plan.target,
      source: plan.mode,
      rep,
      calls,
    });
    const resumo = {
      dryRun: true,
      noise: noiseInfo,
      config: configComOrcamento,
      estimate: rep.estimate,
      calls: calls.calls,
      drivers: calls.drivers,
      wouldRefuse: rep.wouldRefuse,
      requires: rep.requires,
      warnings: rep.warnings,
      checks: rep.checks,
      ...(plan.scenariosForHash ? { pinnedScenarios: plan.scenariosForHash.length } : {}),
    };
    const primeira = rep.wouldRefuse[0];
    if (primeira) {
      throw new CliError(primeira.message, primeira.exit, resumo, {
        code: primeira.code,
        hint:
          (primeira.hint ?? undefined) ??
          (rep.wouldRefuse.length > 1
            ? `${rep.wouldRefuse.length} recusas no total: veja details.wouldRefuse.`
            : undefined),
      });
    }
    out.result(true, 'noise.dry-run', resumo as unknown as Record<string, unknown>);
    return EXIT.OK;
  }

  // Execução real: pré-voo (mesmas recusas, na mesma ordem) → guardas → run.
  const rep = await runPreflight(input, deps, 'real');
  const ac = new AbortController();
  const sairInterrompido = (code: number): void =>
    failAndExit(
      out,
      'noise',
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
    void forceExitNow(EXIT.SIGINT, sairInterrompido);
  };
  process.on('SIGINT', onSigint);
  const stopGraceful = installGracefulStop(ac, { warn: (m) => out.warn(m), exit: sairInterrompido });
  let guards: SpendGuards | undefined;
  let record: RunRecord | undefined;
  try {
    guards = openSpendGuards({
      dataDir: base.dataDir,
      config: configComOrcamento,
      command: 'noise',
      models: rep.catalog?.models ?? [],
      signal: ac.signal,
      lock: !allowConcurrent,
      warn: (m) => out.warn(m),
    });
    const contestants = noiseContestants(subject, controlPrompt);
    out.info(
      `ruído: ${plan.target} cenário(s) × 2 execuções do controle (${subject.modelId}, temp ${subject.temperature}` +
        `${subject.effort ? `, esforço ${subject.effort}` : ''})`,
    );
    record = await runToCompletion(configComOrcamento, apiKey as string, {
      contestants,
      ...(pinned ? { pinnedStages: pinned } : {}),
      parentLedger: guards.parentLedger,
      signal: ac.signal,
    });
  } finally {
    process.off('SIGINT', onSigint);
    stopGraceful();
    guards?.close();
  }

  // Nada parcial: orçamento/cancelamento/erro/inconclusiva NÃO gravam perfil.
  if (!record) {
    throw new CliError('A run de ruído não produziu record — nenhum perfil foi gravado.', EXIT.ERROR, undefined, {
      code: 'noise.run_failed',
    });
  }
  const ran = record;
  const falha = terminalNoiseError(ran);
  // Orçamento/cancelamento/erro vêm primeiro (nada é gravado). `inconclusiva`
  // é avaliada DEPOIS dos pares: se a run ficou inconclusiva porque sobrou
  // menos de 5 pares efetivos, o motivo é o mesmo do piloto recusado
  // (`estimate.pilot_unusable`, exit 3), não um 6 genérico.
  if (falha && falha.errorCode !== 'run.inconclusive') throw falha;

  const pairs = noisePairsFromRunRecord(ran, NOISE_IDS);
  const measurement = measureNoiseFromPairs(pairs.first, pairs.second);
  if (!measurement.usable || measurement.pairs < MIN_NOISE_PAIRS) {
    throw pairsUnusableError(
      `A medição de ruído teve ${measurement.pairs} par(es) efetivo(s) (mínimo ${MIN_NOISE_PAIRS}) — nenhum perfil foi gravado.`,
      {
        runId: ran.id,
        requested: plan.target,
        pairsNominal: measurement.pairsNominal,
        pairs: measurement.pairs,
        excludedPairs: measurement.excludedPairs,
        minPairs: MIN_NOISE_PAIRS,
        key: noiseKey.key,
      },
      'Verifique falhas de competidor/juiz com `prompt-builder runs show <id> --json` e repita.',
    );
  }
  if (falha) throw falha;
  if (measurement.excludedPairs > 0) {
    out.warn(
      `${measurement.excludedPairs} par(es) sem veredito nos dois lados ficaram fora do n efetivo ` +
        `(${measurement.pairs} de ${measurement.pairsNominal}).`,
    );
  }

  const profile: NoiseProfile = makeNoiseProfile({
    keyParts,
    measurement,
    createdAt: new Date().toISOString(),
    scenarios: plan.target,
    runId: ran.id,
    ...(controlPrompt ? { controlPromptHash: sha256Hex(controlPrompt) } : {}),
  });
  const profilePath = await saveNoiseProfile(profile);

  if (out.isText) {
    out.line();
    out.line(`Perfil de ruído gravado em ${profilePath}`);
    out.line(`  chave      ${profile.key}`);
    out.line(`  modelo     ${profile.modelId} · temperatura ${profile.temperature} · esforço ${profile.effort ?? 'default'}`);
    out.line(`  pares      ${profile.pairs} efetivo(s) de ${profile.pairsNominal} (${profile.excludedPairs} excluído(s))`);
    out.line(
      `  troca      ${(profile.swapRate * 100).toFixed(1)}% (${profile.swaps} de ${profile.pairs}; ` +
        `IC95% Wilson [${(profile.swapWilson.low * 100).toFixed(1)}%; ${(profile.swapWilson.high * 100).toFixed(1)}%])`,
    );
    out.line(
      `  σd         ${profile.sigmaD.toFixed(3)} (limite superior do IC; ponto ${profile.sigmaPoint.toFixed(3)}; Δ médio ${profile.meanDiffPp.toFixed(1)} p.p.)`,
    );
    out.line(`  run        ${profile.runId ?? ran.id}`);
    for (const l of renderSpend(ran.costByRole, ran.totalCostUsd, ran.budgetUsd, ran.costAccuracy, ran.costLedger)) {
      out.line(l);
    }
  }

  out.result(true, 'noise', {
    dryRun: false,
    noise: noiseInfo,
    profile,
    profilePath,
    runId: ran.id,
    costUsd: ran.totalCostUsd,
    estimate: rep.estimate,
  } as unknown as Record<string, unknown>);
  return EXIT.OK;
}
