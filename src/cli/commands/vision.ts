// `prompt-builder vision …` — o BENCHMARK DE VISÃO no terminal.
//
// Mede duas habilidades numa imagem 1080p de UI real (renderizada por nós):
//   • `map`    — listar TODOS os elementos clicáveis com posição;
//   • `action` — dado um pedido, devolver a ação e onde clicar.
//
// A verdade é o DOM do cenário (caixa + rótulo), não um juiz LLM: o placar é
// determinístico e o dataset é versionado/pinado por hash. Este arquivo só tem
// o que é de terminal — flags, orçamento, guardas de gasto, SIGINT e contrato
// de saída (stdout = payload, stderr = narração).

import { promises as fs } from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { configureGateway, getGateway, APPROX_IMAGE_TOKENS } from '../../openrouter.js';
import { makeCallEstimator } from '../../estimate.js';
import { REASONING_LEVELS } from '../../reasoning.js';
import { isBudgetSignal } from '../../budget.js';
import {
  VISION_BENCHMARKS,
  VISION_GRID_PROMPT_VERSION,
  VISION_PROMPT_VERSION,
  VISION_COORD_SPACES,
  VISION_FAMILIES,
  VISION_GRID_VARIANTS,
  VISION_MATRIX_GRIDS,
  VISION_MATRIX_PROMPT_VERSION,
  VISION_RESOLUTIONS,
  VISION_TASKS,
  SOM_BENCHMARK_FORMAT,
  SOM_DISCOVERY_FORMAT,
  SOM_SLOTS,
  SOM_SCENE_SPLITS,
  buildDiscoveryBenchmark,
  buildSomBenchmark,
  type VisionBenchmark,
  type VisionCoordSpace,
  type VisionDataset,
  type VisionFamily,
  type VisionGridVariant,
  type VisionMatrixGrid,
  type VisionRunConfig,
  type VisionRunRecord,
  type VisionTaskKind,
} from '../../engine/vision/index.js';
import { datasetHash, VisionDatasetError } from '../../engine/vision/dataset.js';
import {
  loadVisionDataset,
  selectVisionScenes,
  sceneSource,
  verifyVisionDataset,
  visionDataDir,
  type LoadedVisionDataset,
} from '../../vision/dataset.js';
import { listVisionRuns, loadVisionRun, saveVisionRun, summarizeVisionRun } from '../../vision/store.js';
import { modelsWithoutImageInput } from '../../engine/vision/models.js';
import { planVisionRun, runVision } from '../../vision/runner.js';
import { renderVisionReportHtml, renderVisionReportMarkdown, renderVisionSummary } from '../../vision/report.js';
import type { OpenRouterModel, ReasoningLevel } from '../../types.js';
import {
  assertKnownSubcommand,
  buildContext,
  isAgentContext,
  limitList,
  loadCatalog,
  parse,
  parseListLimit,
  resolveKey,
  tryResolveKey,
  type CliContext,
} from '../context.js';
import { CliError, EXIT, failAndExit, isCliError, type Output } from '../output.js';
import { budgetRequiredError, budgetUsdOf, toRefusal, type BudgetChoice } from '../preflight.js';
import { openSpendGuards, spendGuardRefusals, type SpendGuards } from '../spendGuards.js';
import { forceExitNow, installGracefulStop } from '../runControl.js';

export const VISION_SUBCOMMANDS = ['run', 'list', 'show', 'report', 'dataset', 'som'] as const;

const RUN_OPTIONS = {
  models: { type: 'string', short: 'm' },
  tasks: { type: 'string' },
  benchmark: { type: 'string' },
  provider: { type: 'string' },
  resolutions: { type: 'string' },
  'grid-variants': { type: 'string' },
  'matrix-grids': { type: 'string' },
  families: { type: 'string' },
  scenes: { type: 'string' },
  limit: { type: 'string' },
  'coord-space': { type: 'string' },
  temperature: { type: 'string' },
  'max-tokens': { type: 'string' },
  reasoning: { type: 'string' },
  timeout: { type: 'string' },
  retries: { type: 'string' },
  'dataset-dir': { type: 'string' },
  budget: { type: 'string' },
  'dry-run': { type: 'boolean' },
  'allow-concurrent': { type: 'boolean' },
} as const;

const LIST_OPTIONS = { limit: { type: 'string' }, all: { type: 'boolean' } } as const;

const DATASET_OPTIONS = { 'dataset-dir': { type: 'string' } } as const;

const REPORT_OPTIONS = {
  'dataset-dir': { type: 'string' },
  out: { type: 'string', short: 'o' },
  html: { type: 'string' },
} as const;

const SOM_OPTIONS = {
  out: { type: 'string', short: 'o' },
  'dataset-dir': { type: 'string' },
  task: { type: 'string' },
  scenes: { type: 'string' },
  slots: { type: 'string' },
  'decoy-ratio': { type: 'string' },
  models: { type: 'string', short: 'm' },
  repeats: { type: 'string' },
  budget: { type: 'string' },
} as const;

// ---------------------------------------------------------------------------
// Helpers de flag
// ---------------------------------------------------------------------------

function listaDe(valor: unknown, flag: string): string[] {
  if (typeof valor !== 'string' || !valor.trim()) return [];
  const itens = valor
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  if (itens.length === 0) throw new CliError(`${flag} veio vazio.`, EXIT.USAGE, { flag });
  return [...new Set(itens)];
}

function modelosDe(valor: unknown): string[] {
  const modelos = listaDe(valor, '--models');
  if (modelos.length === 0) {
    throw new CliError('Falta --models (um ou mais ids do OpenRouter, separados por vírgula).', EXIT.USAGE, undefined, {
      code: 'usage.missing_models',
      hint: 'Ex.: `prompt-builder vision run --models anthropic/claude-opus-5.5,google/gemini-3-pro --budget 1`.',
    });
  }
  return modelos;
}

function benchmarkDe(valor: unknown): VisionBenchmark {
  if (valor === undefined || valor === '') return 'grounding';
  if (typeof valor === 'string' && (VISION_BENCHMARKS as readonly string[]).includes(valor)) {
    return valor as VisionBenchmark;
  }
  throw new CliError(`--benchmark inválido: ${String(valor)}.`, EXIT.USAGE, { accepted: VISION_BENCHMARKS }, {
    code: 'usage.invalid_flag_value',
    hint: `Bancos: ${VISION_BENCHMARKS.join(', ')}.`,
  });
}

function resolutionsDe(valor: unknown): string[] | undefined {
  const bruto = listaDe(valor, '--resolutions');
  if (bruto.length === 0) return undefined;
  const invalidas = bruto.filter((r) => !(VISION_RESOLUTIONS as readonly string[]).includes(r));
  if (invalidas.length > 0) {
    throw new CliError(`--resolutions inválido: ${invalidas.join(', ')}.`, EXIT.USAGE, { accepted: VISION_RESOLUTIONS }, {
      code: 'usage.invalid_flag_value',
      hint: `Escalas: ${VISION_RESOLUTIONS.join(', ')}.`,
    });
  }
  return bruto;
}

function gridVariantsDe(valor: unknown): VisionGridVariant[] | undefined {
  const bruto = listaDe(valor, '--grid-variants');
  if (bruto.length === 0) return undefined;
  const invalidas = bruto.filter((v) => !(VISION_GRID_VARIANTS as readonly string[]).includes(v));
  if (invalidas.length > 0) {
    throw new CliError(`--grid-variants inválido: ${invalidas.join(', ')}.`, EXIT.USAGE, { accepted: VISION_GRID_VARIANTS }, {
      code: 'usage.invalid_flag_value',
      hint: `Variantes: ${VISION_GRID_VARIANTS.join(', ')}.`,
    });
  }
  return bruto as VisionGridVariant[];
}

function matrixGridsDe(valor: unknown): VisionMatrixGrid[] | undefined {
  const bruto = listaDe(valor, '--matrix-grids');
  if (bruto.length === 0) return undefined;
  const invalidas = bruto.filter((v) => !(VISION_MATRIX_GRIDS as readonly string[]).includes(v));
  if (invalidas.length > 0) {
    throw new CliError(`--matrix-grids inválido: ${invalidas.join(', ')}.`, EXIT.USAGE, { accepted: VISION_MATRIX_GRIDS }, {
      code: 'usage.invalid_flag_value',
      hint: `Grades da matriz: ${VISION_MATRIX_GRIDS.join(', ')}.`,
    });
  }
  return bruto as VisionMatrixGrid[];
}

function tarefasDe(valor: unknown): VisionTaskKind[] {
  const bruto = listaDe(valor, '--tasks');
  if (bruto.length === 0) return [...VISION_TASKS];
  const invalidas = bruto.filter((t) => !(VISION_TASKS as readonly string[]).includes(t));
  if (invalidas.length > 0) {
    throw new CliError(`--tasks inválido: ${invalidas.join(', ')}.`, EXIT.USAGE, { accepted: VISION_TASKS }, {
      code: 'usage.invalid_flag_value',
      hint: `Use --tasks ${VISION_TASKS.join(',')} (padrão: todos).`,
    });
  }
  return bruto as VisionTaskKind[];
}

function familiasDe(valor: unknown): VisionFamily[] | null {
  const bruto = listaDe(valor, '--families');
  if (bruto.length === 0) return null;
  const invalidas = bruto.filter((f) => !(VISION_FAMILIES as readonly string[]).includes(f));
  if (invalidas.length > 0) {
    throw new CliError(`--families inválido: ${invalidas.join(', ')}.`, EXIT.USAGE, { accepted: VISION_FAMILIES }, {
      code: 'usage.invalid_flag_value',
      hint: `Famílias: ${VISION_FAMILIES.join(', ')}.`,
    });
  }
  return bruto as VisionFamily[];
}

function coordSpaceDe(valor: unknown): VisionCoordSpace {
  if (valor === undefined || valor === '') return 'pixels';
  if (typeof valor === 'string' && (VISION_COORD_SPACES as readonly string[]).includes(valor)) {
    return valor as VisionCoordSpace;
  }
  throw new CliError(`--coord-space inválido: ${String(valor)}.`, EXIT.USAGE, { accepted: VISION_COORD_SPACES }, {
    code: 'usage.invalid_flag_value',
    hint: 'Use `--coord-space pixels` (padrão) ou `normalized` (0–1000, melhor para modelos com grounding nativo).',
  });
}

function inteiroDe(valor: unknown, flag: string, min: number, max: number, padrao: number): number {
  if (valor === undefined || valor === '') return padrao;
  const n = Number(valor);
  if (!Number.isInteger(n) || n < min || n > max) {
    throw new CliError(`${flag} deve ser um inteiro entre ${min} e ${max} (recebi "${String(valor)}").`, EXIT.USAGE, {
      flag,
      value: valor,
    });
  }
  return n;
}

function numeroDe(valor: unknown, flag: string, min: number, max: number, padrao: number): number {
  if (valor === undefined || valor === '') return padrao;
  const n = Number(valor);
  if (!Number.isFinite(n) || n < min || n > max) {
    throw new CliError(`${flag} deve ser um número entre ${min} e ${max} (recebi "${String(valor)}").`, EXIT.USAGE, {
      flag,
      value: valor,
    });
  }
  return n;
}

function reasoningDe(valor: unknown): ReasoningLevel | undefined {
  if (valor === undefined || valor === '') return undefined;
  if (typeof valor === 'string' && (REASONING_LEVELS as readonly string[]).includes(valor)) {
    return valor as ReasoningLevel;
  }
  throw new CliError(`--reasoning inválido: ${String(valor)}.`, EXIT.USAGE, { accepted: REASONING_LEVELS }, {
    code: 'usage.invalid_flag_value',
    hint: `Níveis: ${REASONING_LEVELS.join(', ')}.`,
  });
}

function resolveBudget(valor: unknown, warn: (m: string) => void): BudgetChoice {
  if (typeof valor === 'string' && valor.trim()) {
    if (valor.trim().toLowerCase() === 'none') return { kind: 'none' };
    const v = Number(valor);
    if (!Number.isFinite(v) || v <= 0) {
      throw new CliError('--budget deve ser um valor em USD maior que zero, ou "none".', EXIT.USAGE, { value: valor }, {
        code: 'usage.invalid_budget',
        hint: 'Use `--budget 1` (teto de US$ 1) ou `--budget none` (sem teto, assumindo o custo).',
      });
    }
    return { kind: 'usd', usd: v };
  }
  if (isAgentContext()) return { kind: 'missing' };
  warn('Sem --budget: rodando SEM teto de gasto.');
  return { kind: 'unset' };
}

function datasetRaiz(values: Record<string, unknown>): string {
  const dir = values['dataset-dir'];
  return typeof dir === 'string' && dir.trim() ? dir : visionDataDir();
}

/**
 * Concorrentes por omissão do benchmark de ELEMENTOS (SOMs com imagem no
 * catálogo). O `liquid/d1.3-ultra` (modelo de decisão default do produto)
 * entra no lugar do Jev, e o `liquid/d1.2` no do `liquid/d1.1` (fora do
 * catálogo de decisões em 2026-12). O `nace-ai/drex-max` (sai do catálogo em
 * 2026-12-19) dá lugar ao `baseten/bison-1` (texto+imagem, snapshot, ZDR).
 */
export const SOM_DEFAULT_MODELS = [
  'liquid/d1.3-ultra',
  'cloudflare/clef-omni',
  'perplexity/pplx-decider-v1.2',
  'perplexity/pplx-decider-flash-v1.2',
  'openai/gpt-6-luna-decisions',
  'liquid/d1.2',
  'morph/reflex',
  'baseten/bison-1',
] as const;

/** `jev-config@1` aceita no máximo 8 competidores por run. */
export const SOM_MAX_MODELS = 8;

/**
 * `vision som` — gera um `jev-config@1` que mede "TODOS os controles desta tela?"
 * num modelo de DECISÃO: cada caso é um bloco de `slots` candidatos (controles
 * reais + rótulos provados ausentes) com uma pergunta `noul` por candidato.
 * Precisão/recall/F1 do conjunto saem do record; acurácia por pergunta também.
 */
async function cmdSom(argv: string[]): Promise<number> {
  const parsed = parse(argv, { ...SOM_OPTIONS });
  const ctx = buildContext(parsed);
  const root = datasetRaiz(ctx.values);
  const out = typeof ctx.values.out === 'string' && ctx.values.out.trim() ? path.resolve(ctx.values.out) : null;
  if (!out) {
    throw new CliError('Falta --out: o arquivo jev-config@1 a gerar.', EXIT.USAGE, undefined, {
      code: 'usage.missing_out',
      hint: 'Ex.: `prompt-builder vision som --out .work/vision-som.json --models liquid/d1.3-ultra,cloudflare/clef-omni --budget 2`.',
    });
  }
  const verify = await verifyVisionDataset(root);
  if (!verify.ok) {
    throw new CliError(`dataset de visão inválido: ${verify.issues[0] ?? 'ver issues'}`, EXIT.CONFIG, verify, {
      code: 'vision.dataset_invalid',
      hint: 'Rode `prompt-builder vision dataset verify`.',
    });
  }
  const carregado = await loadVisionDataset(root);
  const slots = inteiroDe(ctx.values.slots, '--slots', 1, 32, SOM_SLOTS);
  const decoyRatio = inteiroDe(ctx.values['decoy-ratio'], '--decoy-ratio', 1, 3, 1);
  const pedidas = listaDe(ctx.values.scenes, '--scenes');
  const sceneIds = pedidas.length ? pedidas : undefined;
  const models = listaDe(ctx.values.models, '--models');
  if (models.length > SOM_MAX_MODELS) {
    throw new CliError(`--models aceita no máximo ${SOM_MAX_MODELS} (o schema do jev-config limita os competidores).`, EXIT.USAGE, {
      models,
      max: SOM_MAX_MODELS,
    }, { code: 'usage.too_many_models', hint: 'Divida em duas runs com o mesmo controle no início (ele é a base das comparações pareadas).' });
  }
  const repeats = inteiroDe(ctx.values.repeats, '--repeats', 1, 10, 2);
  const budgetUsd = Number(ctx.values.budget ?? 2);
  if (!Number.isFinite(budgetUsd) || budgetUsd <= 0) {
    throw new CliError('--budget deve ser > 0 (USD).', EXIT.USAGE, { budget: ctx.values.budget });
  }

  // Imagens: só probes 1280×720 (cabem em todos os adaptadores) — bytes conferidos por sha256.
  const imageFor = async (sceneId: string): Promise<string> => {
    const scene = carregado.dataset.scenes.find((s) => s.id === sceneId);
    const ref = scene?.probes?.resolutions?.find((r) => r.id === '1280x720');
    if (!scene || !ref) {
      throw new CliError(`cenário "${sceneId}" sem probe 1280×720 — gere o dataset (npm run vision:build).`, EXIT.CONFIG, { sceneId });
    }
    const bytes = await fs.readFile(path.join(root, ref.file));
    const sha = createHash('sha256').update(bytes).digest('hex');
    if (sha !== ref.sha256 || bytes.byteLength !== ref.bytes) {
      throw new CliError(`imagem do cenário "${sceneId}" diverge do manifesto (sha256/tamanho).`, EXIT.CONFIG, { sceneId });
    }
    return `data:image/png;base64,${bytes.toString('base64')}`;
  };
  const sceneText: Record<string, string> = {};
  for (const scene of carregado.dataset.scenes) {
    if (sceneIds && !sceneIds.includes(scene.id)) continue;
    sceneText[scene.id] = normalizeHtmlForDecoys(await sceneSource(root, scene));
  }
  const images = new Map<string, string>();
  for (const sceneId of Object.keys(sceneText)) images.set(sceneId, await imageFor(sceneId));
  const imageOf = (sceneId: string): string => {
    const url = images.get(sceneId);
    if (!url) throw new CliError(`sem imagem carregada para "${sceneId}".`, EXIT.CONFIG, { sceneId });
    return url;
  };

  const taskFlag = typeof ctx.values.task === 'string' && ctx.values.task ? ctx.values.task : 'discovery';
  if (taskFlag !== 'discovery' && taskFlag !== 'elements') {
    throw new CliError(`--task inválido: ${taskFlag}.`, EXIT.USAGE, { accepted: ['discovery', 'elements'] }, {
      code: 'usage.invalid_flag_value',
      hint: 'discovery = sem candidatos (só imagem); elements = conjunto de candidatos com rótulos.',
    });
  }

  const config = {
    format: 'jev-config@1',
    mode: 'compare',
    theme: taskFlag === 'discovery' ? 'UI discovery: what exists on this screen?' : 'UI elements: is every candidate control on this screen?',
    language: 'en',
    budgetUsd,
    models: { decision: models.length ? models : [...SOM_DEFAULT_MODELS] },
    repeats,
    fit: false,
    compare: { primary: 'accuracy' },
    piiMode: 'synthetic',
  };
  let provenance: Record<string, unknown>;

  if (taskFlag === 'discovery') {
    const bench = buildDiscoveryBenchmark(carregado.dataset, {
      imageFor: imageOf,
      ...(sceneIds ? { sceneIds } : {}),
    });
    Object.assign(config, {
      spec: {
        questions: Object.fromEntries(
          bench.questions.map((q) => [q.id, { type: q.type, instructions: q.instructions, criteria: q.criteria }]),
        ),
      },
      cases: bench.cases,
    });
    await fs.writeFile(out, `${JSON.stringify(config, null, 2)}\n`, { flag: 'wx' });
    provenance = {
      format: SOM_DISCOVERY_FORMAT,
      task: 'discovery',
      datasetHash: bench.datasetHash,
      sceneSplits: SOM_SCENE_SPLITS,
      counts: bench.counts,
      models: config.models.decision,
      repeats,
      gold: bench.gold,
      questions: bench.questions.map((q) => q.id),
    };
    await fs.writeFile(`${out}.provenance.json`, `${JSON.stringify(provenance, null, 2)}\n`, { flag: 'wx' });
    if (ctx.out.isText) {
      ctx.out.line(`benchmark de DESCOBERTA (só imagem, sem candidatos) → ${out}`);
      ctx.out.line(
        `${bench.counts.cases} caso(s) (${bench.counts.train} treino · ${bench.counts.holdout} holdout) · ` +
          `${bench.counts.questions} perguntas/pedido (10 tipos + 6 regiões + 1)`,
      );
      ctx.out.line(`modelos (${config.models.decision.length}): ${config.models.decision.join(', ')}`);
      ctx.out.line(`depois: prompt-builder decisions run -c "${out}" --budget ${budgetUsd} --dry-run`);
    }
    ctx.out.result(true, 'vision.som.build', {
      out,
      provenance: `${out}.provenance.json`,
      task: 'discovery',
      datasetHash: bench.datasetHash,
      counts: bench.counts,
      models: config.models.decision,
      repeats,
      budgetUsd,
    });
    return EXIT.OK;
  }

  const bench = buildSomBenchmark(carregado.dataset, {
    sceneText,
    imageFor: imageOf,
    slots,
    decoyRatio,
    ...(sceneIds ? { sceneIds } : {}),
  });
  Object.assign(config, {
    spec: {
      // `spec.questions` é RECORD (mapa id → pergunta), não array.
      questions: Object.fromEntries(
        bench.questions.map((q) => [q.id, { type: q.type, instructions: q.instructions, criteria: q.criteria }]),
      ),
    },
    cases: bench.cases,
  });
  await fs.writeFile(out, `${JSON.stringify(config, null, 2)}\n`, { flag: 'wx' });
  // Proveniência SEM Base64: permite recalcular precisão/recall por cena.
  provenance = {
    format: SOM_BENCHMARK_FORMAT,
    task: 'elements',
    datasetHash: bench.datasetHash,
    slots: bench.slots,
    sceneSplits: SOM_SCENE_SPLITS,
    counts: bench.counts,
    models: config.models.decision,
    repeats,
    cases: bench.caseSlots.map(({ caseId, slots: block }) => {
      const item = bench.cases.find((c) => c.id === caseId)!;
      return {
        id: caseId,
        split: item.split,
        tags: item.tags,
        slots: block.map((cand, i) => ({ qid: `s${i + 1}`, kind: cand.kind, ref: cand.ref, description: cand.description })),
      };
    }),
  };
  await fs.writeFile(`${out}.provenance.json`, `${JSON.stringify(provenance, null, 2)}\n`, { flag: 'wx' });

  if (ctx.out.isText) {
    ctx.out.line(`benchmark de elementos → ${out}`);
    ctx.out.line(
      `${bench.counts.cases} caso(s) (${bench.counts.train} treino · ${bench.counts.holdout} holdout) · ` +
        `${bench.counts.positives} controle(s) reais · ${bench.counts.negatives} ausente(s) · ${bench.slots} perguntas/pedido`,
    );
    ctx.out.line(
      `modelos (${config.models.decision.length}): ${config.models.decision.join(', ')}`,
    );
    ctx.out.line(`depois: prompt-builder decisions run -c "${out}" --budget ${budgetUsd} --dry-run`);
  }
  ctx.out.result(true, 'vision.som.build', {
    out,
    provenance: `${out}.provenance.json`,
    datasetHash: bench.datasetHash,
    counts: bench.counts,
    slots: bench.slots,
    models: config.models.decision,
    repeats,
    budgetUsd,
  });
  return EXIT.OK;
}

/** HTML do cenário normalizado, só para PROVAR que o rótulo decoy não está na tela. */
function normalizeHtmlForDecoys(html: string): string {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/\s+/gu, ' ');
}

function datasetCliError(err: unknown): CliError {  if (err instanceof VisionDatasetError) {
    return new CliError(err.message, EXIT.CONFIG, { issues: err.issues }, {
      code: 'vision.dataset_invalid',
      hint: 'Rode `prompt-builder vision dataset verify` para a lista completa; o dataset viaja no pacote (`src/data/vision`).',
    });
  }
  return err as CliError;
}

function configDe(values: Record<string, unknown>, budget: BudgetChoice): VisionRunConfig {
  const models = modelosDe(values.models);
  const scenes = listaDe(values.scenes, '--scenes');
  const benchmark = benchmarkDe(values.benchmark);
  const tarefasPedidas = values.tasks === undefined || values.tasks === '' ? null : tarefasDe(values.tasks);
  if (benchmark === 'resolution' && tarefasPedidas && !tarefasPedidas.includes('map')) {
    throw new CliError('--benchmark resolution mede o modo mapa; tire --tasks ou use --tasks map.', EXIT.USAGE, {
      benchmark,
      tasks: tarefasPedidas,
    }, { code: 'usage.invalid_flag_value', hint: 'O banco de resolução só tem células de mapa.' });
  }
  if (benchmark === 'grid' && tarefasPedidas && !tarefasPedidas.includes('action')) {
    throw new CliError('--benchmark grid mede o modo ação; tire --tasks ou use --tasks action.', EXIT.USAGE, {
      benchmark,
      tasks: tarefasPedidas,
    }, { code: 'usage.invalid_flag_value', hint: 'O banco de grade só tem células de ação.' });
  }
  if (benchmark === 'matrix' && tarefasPedidas && !tarefasPedidas.includes('action')) {
    throw new CliError('--benchmark matrix mede o modo ação; tire --tasks ou use --tasks action.', EXIT.USAGE, {
      benchmark,
      tasks: tarefasPedidas,
    }, { code: 'usage.invalid_flag_value', hint: 'A matriz resolução × grade só tem células de ação.' });
  }
  const tasks: VisionTaskKind[] =
    benchmark === 'resolution'
      ? ['map']
      : benchmark === 'grid' || benchmark === 'matrix'
        ? ['action']
        : (tarefasPedidas ?? [...VISION_TASKS]);
  const resolutions = resolutionsDe(values.resolutions);
  const gridVariants = gridVariantsDe(values['grid-variants']);
  const matrixGrids = matrixGridsDe(values['matrix-grids']);
  return {
    models,
    benchmark,
    ...(typeof values.provider === 'string' && values.provider.trim() ? { provider: values.provider.trim() } : {}),
    tasks,
    ...(resolutions ? { resolutions } : {}),
    ...(gridVariants ? { gridVariants } : {}),
    ...(matrixGrids ? { matrixGrids } : {}),
    families: familiasDe(values.families),
    scenes: scenes.length > 0 ? scenes : null,
    limit: values.limit === undefined || values.limit === '' ? null : inteiroDe(values.limit, '--limit', 1, 10_000, 0),
    coordSpace: coordSpaceDe(values['coord-space']),
    temperature: numeroDe(values.temperature, '--temperature', 0, 2, 0),
    maxTokens: inteiroDe(values['max-tokens'], '--max-tokens', 256, 65_536, 4096),
    ...(reasoningDe(values.reasoning) ? { reasoning: reasoningDe(values.reasoning)! } : {}),
    timeoutMs: inteiroDe(values.timeout, '--timeout', 1_000, 3_600_000, 180_000),
    retries: inteiroDe(values.retries, '--retries', 0, 3, 0),
    ...(budgetUsdOf(budget) !== undefined ? { budgetUsd: budgetUsdOf(budget)! } : {}),
  };
}

function exitFor(record: VisionRunRecord, cancelado: boolean): number {
  if (cancelado) return EXIT.SIGINT;
  if (record.budget?.exhausted) return EXIT.BUDGET;
  return EXIT.OK;
}

/** Resumo curto e serializável (o payload das superfícies). */
function resumoRun(record: VisionRunRecord): Record<string, unknown> {
  return {
    ...summarizeVisionRun(record),
    benchmark: record.benchmark ?? 'grounding',
    variants: record.contestants[0]?.variants?.map((v) => v.variant) ?? [],
    statusDetail: record.status,
    datasetHash: record.dataset.hash,
    promptVersion: record.promptVersion,
    skipped: record.totals.skipped,
    errors: record.totals.errors,
    tokensIn: record.totals.tokensIn,
    tokensOut: record.totals.tokensOut,
    contestants: record.contestants,
    warnings: record.warnings,
    next: `prompt-builder vision report ${record.id}`,
  };
}

async function carregarDataset(root: string): Promise<LoadedVisionDataset> {
  try {
    return await loadVisionDataset(root);
  } catch (err) {
    throw datasetCliError(err);
  }
}

// ---------------------------------------------------------------------------
// run
// ---------------------------------------------------------------------------

async function cmdRun(argv: string[]): Promise<number> {
  const parsed = parse(argv, RUN_OPTIONS);
  const ctx = buildContext(parsed);
  const { out, values } = ctx;
  const budget = resolveBudget(values.budget, (m) => out.warn(m));
  const config = configDe(values, budget);
  if ((config.benchmark === 'resolution' || config.benchmark === 'grid' || config.benchmark === 'matrix') && !config.provider) {
    out.warn('sem --provider: o provedor pode variar entre células; para comparar modelos, fixe um provedor (ex.: --provider DeepInfra).');
  }
  const root = datasetRaiz(values);
  const carregado = await carregarDataset(root);
  const dataset = carregado.dataset;
  const selecao = selectVisionScenes(dataset, {
    families: config.families,
    scenes: config.scenes,
    limit: config.limit,
  });
  if (selecao.unknownSceneIds.length > 0) {
    throw new CliError(
      `--scenes inclui cenário(s) que não existem: ${selecao.unknownSceneIds.join(', ')}.`,
      EXIT.CONFIG,
      { unknown: selecao.unknownSceneIds, available: dataset.scenes.map((s) => s.id) },
      {
        code: 'vision.dataset_scope',
        hint: '`prompt-builder vision dataset list` mostra os ids disponíveis.',
      },
    );
  }
  if (selecao.scenes.length === 0) {
    throw new CliError('a seleção não casou com nenhum cenário do dataset.', EXIT.CONFIG, {
      filters: { families: config.families, scenes: config.scenes, limit: config.limit },
    }, { code: 'vision.dataset_scope', hint: '`vision dataset list` mostra famílias e ids disponíveis.' });
  }
  const plano = planVisionRun(dataset, config);
  if (plano.cells === 0) {
    throw new CliError('o plano ficou vazio (nenhuma célula para rodar).', EXIT.CONFIG, {
      tasks: config.tasks,
      scenes: selecao.scenes.map((s) => s.id),
    }, {
      code: 'vision.empty_plan',
      hint: 'Cenários sem tarefas de ação + `--tasks action` não geram células; use `--tasks map` ou outro recorte.',
    });
  }
  // Identidade do experimento (hash do lock) + o TETO. O orçamento tem de
  // estar aqui: `openSpendGuards` abre a raiz da máquina com o teto da run, e
  // é dela que o ledger da visão faz `fork()`.
  const guardConfig = {
    dataset: datasetHash(dataset),
    scenes: selecao.scenes.map((s) => s.id),
    models: config.models,
    tasks: config.tasks,
    coordSpace: config.coordSpace,
    benchmark: config.benchmark ?? 'grounding',
    ...(config.provider ? { provider: config.provider } : {}),
    promptVersion:
      config.benchmark === 'grid'
        ? VISION_GRID_PROMPT_VERSION
        : config.benchmark === 'matrix'
          ? VISION_MATRIX_PROMPT_VERSION
          : VISION_PROMPT_VERSION,
    ...(config.resolutions ? { resolutions: config.resolutions } : {}),
    ...(config.gridVariants ? { gridVariants: config.gridVariants } : {}),
    ...(config.matrixGrids ? { matrixGrids: config.matrixGrids } : {}),
    ...(config.budgetUsd !== undefined ? { budgetUsd: config.budgetUsd } : {}),
  };

  if (values['dry-run'] === true) {
    const apiKey = await tryResolveKey(values);
    let catalog: OpenRouterModel[] = [];
    try {
      catalog = (await loadCatalog(ctx, apiKey)).models;
    } catch (err) {
      out.warn(`catálogo indisponível no dry-run (${isCliError(err) ? err.message : String(err)}); estimativa fica ausente.`);
    }
    const semVisao = modelsWithoutImageInput(config.models, catalog);
    const recusas = [];
    if (budget.kind === 'missing') recusas.push(toRefusal(budgetRequiredError()));
    if (semVisao.length > 0) {
      recusas.push(
        toRefusal(
          new CliError(`modelo(s) sem entrada de imagem no catálogo: ${semVisao.join(', ')}.`, EXIT.CONFIG, { models: semVisao }, {
            code: 'vision.model_without_image',
            hint: 'Escolha um VLM (o catálogo expõe `architecture.input_modalities`); nada foi gasto.',
          }),
        ),
      );
    }
    recusas.push(
      ...spendGuardRefusals({
        dataDir: ctx.dataDir,
        config: guardConfig,
        lock: values['allow-concurrent'] !== true,
      }).map(toRefusal),
    );
    let estimativaUsd: number | null = null;
    if (catalog.length > 0) {
      const estimador = makeCallEstimator(catalog);
      const promptTokens = 900 + APPROX_IMAGE_TOKENS;
      // mark-grid = 2 chamadas por célula; o resto é 1. A estimativa é pelo
      // teto de saída (o custo real por célula vem do `usage`).
      const gridVariants = config.gridVariants ?? [...VISION_GRID_VARIANTS];
      const markExtra =
        config.benchmark === 'grid' && gridVariants.includes('mark-grid')
          ? plano.actionCells * config.models.length
          : 0;
      const chamadasEstimadas = plano.cells + markExtra;
      estimativaUsd = 0;
      for (const modelId of config.models) {
        estimativaUsd += estimador(modelId, promptTokens, config.maxTokens) * chamadasEstimadas / config.models.length;
      }
    }
    const resumo = {
      dryRun: true,
      dataset: { version: dataset.version, hash: crop(datasetHash(dataset)), scenes: selecao.scenes.map((s) => s.id) },
      benchmark: plano.benchmark,
      variants: plano.variants,
      ...(config.provider ? { provider: config.provider } : {}),
      tasks: config.tasks,
      models: config.models,
      cells: plano.cells,
      mapCells: plano.mapCells * config.models.length,
      actionCells: plano.actionCells * config.models.length,
      coordSpace: config.coordSpace,
      families: selecao.scenes.reduce<Record<string, number>>((acc, s) => {
        acc[s.family] = (acc[s.family] ?? 0) + 1;
        return acc;
      }, {}),
      estimateUsd: estimativaUsd,
      wouldRefuse: recusas,
      requires: apiKey ? [] : [{ code: 'auth.key_missing', what: 'key' }],
    };
    if (out.isText) {
      out.line(`visão · dataset ${dataset.version} · ${selecao.scenes.length} cenário(s) · ${plano.cells} célula(s) · ${config.models.length} modelo(s)`);
      out.line(`banco: ${plano.benchmark}${plano.variants.length > 0 ? ` (${plano.variants.join(', ')})` : ''} · tarefas: ${config.tasks.join('+')} · coordenadas: ${config.coordSpace}`);
      out.line(`estimativa pelo teto: ${estimativaUsd === null ? 'indisponível (sem catálogo)' : usd(estimativaUsd)}`);
      for (const r of recusas) out.line(`  RECUSARIA  ${r.code} — ${r.message.split('\n')[0]}`);
      for (const r of resumo.requires) out.line(`  REQUER     ${r.code}`);
    }
    const primeira = recusas[0];
    if (primeira) throw new CliError(primeira.message, primeira.exit, resumo, { code: primeira.code, hint: primeira.hint ?? undefined });
    out.result(true, 'vision.run.dry-run', resumo);
    return EXIT.OK;
  }

  if (budget.kind === 'missing') throw budgetRequiredError();
  const apiKey = await resolveKey(values);
  // Pin de provedor: `auditable` desliga fallback e congela a ordem. Sem isso,
  // a mesma célula pode cair em provedores diferentes e o benchmark mede o
  // roteamento, não o modelo.
  if (config.provider) {
    configureGateway({ auditableProviderOrder: [config.provider], auditableQuantizations: [] });
  }
  const catalogo = await loadCatalog(ctx, apiKey);
  const semVisao = modelsWithoutImageInput(config.models, catalogo.models);
  if (semVisao.length > 0) {
    throw new CliError(`modelo(s) sem entrada de imagem no catálogo: ${semVisao.join(', ')}.`, EXIT.CONFIG, {
      models: semVisao,
    }, {
      code: 'vision.model_without_image',
      hint: 'Escolha um VLM (o catálogo expõe `architecture.input_modalities`); nada foi gasto.',
    });
  }

  const ac = new AbortController();
  const guards: SpendGuards = openSpendGuards({
    dataDir: ctx.dataDir,
    config: guardConfig,
    command: 'vision run',
    models: catalogo.models,
    signal: ac.signal,
    lock: values['allow-concurrent'] !== true,
    warn: (m) => out.warn(m),
  });
  const sairInterrompido = (code: number): void =>
    failAndExit(out, 'vision.run', new CliError('Interrompido: saída imediata, sem esperar a run fechar.', code, undefined, {
      code: 'control.interrupted',
    }));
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
  const total = plano.cells;
  let feitas = 0;
  let record: VisionRunRecord;
  try {
    record = await runVision({
      dataset,
      datasetRoot: root,
      config,
      apiKey,
      signal: ac.signal,
      gateway: getGateway(),
      parentLedger: guards.parentLedger,
      catalog: catalogo.models,
      now: () => new Date(),
      onCell: (cell) => {
        feitas += 1;
        out.event('vision.cell', {
          done: feitas,
          total,
          cell: cell.cellId,
          model: cell.modelId,
          status: cell.status,
          score: cell.kind === 'map' ? cell.score?.f1 : cell.score ? (cell.score.pass ? 1 : 0) : undefined,
        });
      },
    });
    await saveVisionRun(record);
  } finally {
    process.off('SIGINT', onSigint);
    stopGraceful();
    guards.close();
  }
  const payload = resumoRun(record);
  if (out.isText) {
    out.line(renderVisionSummary(record));
    out.line('');
    out.line(`relatório: prompt-builder vision report ${record.id} --html vision-${record.id}.html`);
  }
  const code = exitFor(record, ac.signal.aborted);
  if (record.status === 'error') {
    throw new CliError(record.error ?? 'todas as células falharam', EXIT.ERROR, payload, {
      code: 'vision.run_failed',
      hint: 'Confira a modalidade de entrada dos modelos e a key; `vision show <id>` traz as células.',
    });
  }
  out.result(true, 'vision.run', payload);
  return code;
}

function crop(hash: string): string {
  return `${hash.slice(0, 16)}…`;
}

function usd(v: number): string {
  return v === 0 ? '$0' : `$${v.toFixed(v < 0.01 ? 5 : 4)}`;
}

// ---------------------------------------------------------------------------
// list / show / report
// ---------------------------------------------------------------------------

async function cmdList(argv: string[]): Promise<number> {
  const parsed = parse(argv, LIST_OPTIONS);
  const ctx = buildContext(parsed);
  const cap = parseListLimit(ctx.values);
  const runs = limitList(await listVisionRuns(), cap, ctx.out, 'runs de visão');
  if (ctx.out.isText) {
    if (runs.length === 0) ctx.out.line('nenhuma run de visão ainda — comece com `vision run`.');
    for (const r of runs) {
      ctx.out.line(
        `${r.id}  ${r.status}  ${r.datasetVersion}  ${r.benchmark ?? 'grounding'}${r.provider ? `/${r.provider}` : ''}  ` +
          `${r.scenes} cenário(s)  ${r.calls} chamada(s)  ${usd(r.costUsd)}`,
      );
      ctx.out.line(`  melhor: ${r.bestModel ?? '—'} (${(r.bestScore * 100).toFixed(1)}%)`);
    }
  }
  ctx.out.result(true, 'vision.list', { runs });
  return EXIT.OK;
}

async function cmdShow(argv: string[]): Promise<number> {
  const parsed = parse(argv, LIST_OPTIONS);
  const ctx = buildContext(parsed);
  const id = parsed.positionals[0];
  if (!id) {
    throw new CliError('Uso: prompt-builder vision show <id>', EXIT.USAGE, undefined, {
      code: 'usage.missing_id',
      hint: '`prompt-builder vision list` mostra os ids.',
    });
  }
  const record = await loadVisionRun(id);
  if (!record) {
    throw new CliError(`run de visão não encontrada: ${id}`, EXIT.CONFIG, { id }, {
      code: 'vision.run_not_found',
      hint: '`prompt-builder vision list` mostra os ids existentes.',
    });
  }
  if (ctx.out.isText) {
    ctx.out.line(renderVisionSummary(record));
    ctx.out.line('');
    const problemas = record.cells.filter((c) => c.status !== 'ok');
    if (problemas.length > 0) {
      for (const c of problemas.slice(0, 20)) {
        ctx.out.line(`  ${c.status} ${c.cellId} (${c.modelId})${c.error ? ` — ${c.error}` : ''}`);
      }
    }
  }
  ctx.out.result(true, 'vision.show', { record });
  return EXIT.OK;
}

async function cmdReport(argv: string[]): Promise<number> {
  const parsed = parse(argv, REPORT_OPTIONS);
  const ctx = buildContext(parsed);
  const id = parsed.positionals[0];
  if (!id) {
    throw new CliError('Uso: prompt-builder vision report <id> [--html <arquivo>] [--out <arquivo.md>]', EXIT.USAGE, undefined, {
      code: 'usage.missing_id',
      hint: '`prompt-builder vision list` mostra os ids.',
    });
  }
  const record = await loadVisionRun(id);
  if (!record) {
    throw new CliError(`run de visão não encontrada: ${id}`, EXIT.CONFIG, { id }, {
      code: 'vision.run_not_found',
      hint: '`prompt-builder vision list` mostra os ids existentes.',
    });
  }
  const markdown = renderVisionReportMarkdown(record);
  const html = renderVisionReportHtml(record);
  const outPath = typeof ctx.values.out === 'string' ? ctx.values.out : undefined;
  const htmlPath = typeof ctx.values.html === 'string' ? ctx.values.html : undefined;
  if (outPath) await fs.writeFile(outPath, markdown, 'utf8');
  if (htmlPath) await fs.writeFile(htmlPath, html, 'utf8');
  if (ctx.out.isText) {
    if (!outPath) ctx.out.raw(`${markdown}\n`);
    return EXIT.OK;
  }
  ctx.out.result(true, 'vision.report', {
    ...(outPath ? { outPath } : {}),
    ...(htmlPath ? { htmlPath } : {}),
    ...(outPath ? {} : { markdown }),
  });
  return EXIT.OK;
}

// ---------------------------------------------------------------------------
// dataset
// ---------------------------------------------------------------------------

async function cmdDataset(argv: string[]): Promise<number> {
  const sub = argv[0];
  const rest = argv.slice(1);
  if (sub && !sub.startsWith('-')) {
    assertKnownSubcommand('vision dataset', sub, ['list', 'show', 'verify'], {
      usage: 'vision dataset list|show <cena>|verify',
    });
  }
  const parsed = parse(rest, { ...DATASET_OPTIONS, ...LIST_OPTIONS, code: { type: 'boolean' } });
  const ctx = buildContext(parsed);
  const root = datasetRaiz(ctx.values);
  if (sub === 'verify') {
    const v = await verifyVisionDataset(root);
    if (ctx.out.isText) {
      if (v.ok) ctx.out.line(`dataset íntegro — ${v.checked} arquivo(s) conferido(s) · hash ${v.hash ? crop(v.hash) : '—'}`);
      else for (const i of v.issues) ctx.out.line(`  ${i}`);
    }
    if (!v.ok) {
      throw new CliError(`dataset de visão inválido: ${v.issues[0] ?? 'ver issues'}`, EXIT.CONFIG, v, {
        code: 'vision.dataset_invalid',
        hint: 'Rode `npm run vision:build` no repositório para regenerar as imagens e o manifesto.',
      });
    }
    ctx.out.result(true, 'vision.dataset.verify', v as unknown as Record<string, unknown>);
    return EXIT.OK;
  }
  const carregado = await carregarDataset(root);
  if (sub === 'show') {
    const id = parsed.positionals[0];
    if (!id) {
      throw new CliError('Uso: prompt-builder vision dataset show <cena>', EXIT.USAGE, undefined, {
        code: 'usage.missing_id',
        hint: '`vision dataset list` mostra os ids.',
      });
    }
    const scene = carregado.dataset.scenes.find((s) => s.id === id);
    if (!scene) {
      throw new CliError(`cenário não encontrado: ${id}`, EXIT.CONFIG, { id }, {
        code: 'vision.scene_not_found',
        hint: '`vision dataset list` mostra os ids.',
      });
    }
    const code = ctx.values.code === true ? await sceneSource(root, scene) : undefined;
    if (ctx.out.isText) {
      ctx.out.line(`${scene.id} — ${scene.title} (${scene.family}, ${scene.theme})`);
      ctx.out.line(
        `${scene.elements.length} elemento(s) · ${scene.tasks.length} tarefa(s) de ação · imagem ${scene.image.file}` +
          ` · ${scene.probes?.resolutions?.length ?? 0} resolução(ões) · ${scene.probes?.overlays?.length ?? 0} overlay(s)`,
      );
      for (const r of scene.probes?.resolutions ?? []) ctx.out.line(`  [resolução] ${r.id} — ${r.file}`);
      for (const ov of scene.probes?.overlays ?? []) {
        ctx.out.line(`  [grade] ${ov.id} — ${ov.image.file}${ov.cells ? ` · ${ov.cells.length} recorte(s)` : ''}`);
      }
      for (const el of scene.elements) {
        ctx.out.line(
          `  ${el.id} ${el.type} · ${el.label ?? `icon:${el.iconDescription ?? '?'}`} @ (${el.bbox.x},${el.bbox.y} ${el.bbox.w}×${el.bbox.h})`,
        );
      }
      for (const t of scene.tasks) {
        ctx.out.line(`  [ação] ${t.id}: "${t.instruction}" → ${t.expect.action}${t.expect.targetId ? ` @ ${t.expect.targetId}` : ''}`);
      }
    }
    ctx.out.result(true, 'vision.dataset.show', { scene, ...(code ? { code } : {}) });
    return EXIT.OK;
  }
  // list (default)
  const resumo = {
    version: carregado.dataset.version,
    generator: carregado.dataset.generator,
    createdAt: carregado.dataset.createdAt,
    hash: datasetHash(carregado.dataset),
    scenes: carregado.dataset.scenes.map((s) => ({
      id: s.id,
      family: s.family,
      title: s.title,
      elements: s.elements.length,
      tasks: s.tasks.length,
      image: s.image.file,
      bytes: s.image.bytes,
    })),
    assets: carregado.dataset.assets,
  };
  if (ctx.out.isText) {
    ctx.out.line(`dataset de visão ${resumo.version} — ${resumo.scenes.length} cenário(s) · hash ${crop(resumo.hash)}`);
    for (const s of resumo.scenes) {
      ctx.out.line(`  ${s.id.padEnd(28)} ${s.family.padEnd(10)} ${String(s.elements).padStart(2)} elemento(s) · ${s.tasks} tarefa(s)`);
    }
  }
  ctx.out.result(true, 'vision.dataset.list', resumo);
  return EXIT.OK;
}

// ---------------------------------------------------------------------------
// dispatch
// ---------------------------------------------------------------------------

export async function cmdVision(argv: string[]): Promise<number> {
  const sub = argv[0];
  const rest = argv.slice(1);
  if (sub && !sub.startsWith('-')) {
    assertKnownSubcommand('vision', sub, VISION_SUBCOMMANDS, {
      usage: `vision ${VISION_SUBCOMMANDS.join('|')} (ver \`prompt-builder vision --help\`)`,
      aliases: { ls: 'list', get: 'show', runs: 'list', benchmark: 'run' },
    });
  }
  switch (sub) {
    case 'run':
      return cmdRun(rest);
    case 'list':
      return cmdList(rest);
    case 'show':
      return cmdShow(rest);
    case 'report':
      return cmdReport(rest);
    case 'dataset':
      return cmdDataset(rest);
    case 'som':
      return cmdSom(rest);
    default:
      throw new CliError(
        sub ? `Subcomando desconhecido: "vision ${sub}".` : 'Uso: prompt-builder vision <subcomando> — veja `prompt-builder vision --help`.',
        EXIT.USAGE,
        { subcommands: VISION_SUBCOMMANDS },
        { code: 'usage.unknown_command', hint: `Subcomandos: ${VISION_SUBCOMMANDS.join(', ')}.` },
      );
  }
}

/** Reexport para o dispatch (e para o teste de ajuda não importar o motor). */
export type { VisionDataset };
