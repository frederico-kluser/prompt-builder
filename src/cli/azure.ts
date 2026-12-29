// Perfil local do CLI. As tarifas são estimativas por token, sem consulta à
// assinatura. A chave só chega ao adaptador de transporte, nunca ao record.
import type { OpenRouterModel, RunConfig, RunMode } from '../types.js';
import type { LoadedCatalog } from './context.js';
import { decisionTuringSchema, turingState } from '../engine/decisionTuring.js';
import { CliError, EXIT } from './output.js';

export const AZURE_EFFORT = 'high';
export const AZURE_SCOPE = 'azure:' + AZURE_EFFORT;
export const SONNET = 'azure/claude-sonnet-5-6';
// O perfil de saída integra o id da configuração, o journal e o lock.
export const SONNET_TEXTO = SONNET + ':json-texto';
export const DECISION = 'azure/microsoft-decision-1.1';
const PINNED = 'local/fixed-reference';

export function azureCatalog(includeReferences = false): LoadedCatalog {
  const models: OpenRouterModel[] = [
    {
      id: SONNET,
      name: 'Azure · Claude Sonnet 5.6',
      pricing: { prompt: 2e-6, completion: 10e-6 },
      supportedParameters: ['reasoning', 'reasoning_effort', 'structured_outputs'],
      reasoning: { limitIncludesReasoning: true, mandatory: true, supportedEfforts: [AZURE_EFFORT], defaultEffort: AZURE_EFFORT },
    },
    {
      id: DECISION,
      name: 'Azure · Microsoft Decision 1.1 (Global Standard)',
      pricing: { prompt: 0.042e-6, completion: 0 },
      supportedParameters: [],
    },
  ];
  // Referência já fornecida em cada cenário. O transporte recusa qualquer
  // tentativa de despachar uma chamada com esse id.
  if (includeReferences) {
    models.push({ ...models[0], id: SONNET_TEXTO, name: models[0].name + ' · JSON texto' });
    models.push({ id: PINNED, name: 'Gabarito do cenário', pricing: { prompt: 0, completion: 0 }, supportedParameters: [] });
  }
  return { models, catalogSource: 'azure', catalogScope: 'public', fetchedAt: Date.now() };
}

export type AzureCredentials = { key: string; endpoint: string };

export function azureCredentials(env: NodeJS.ProcessEnv = process.env): AzureCredentials | CliError {
  const key = env.AZURE_OPENCODE_API_KEY?.trim() || env.AZURE_API_KEY?.trim();
  const endpoint = env.AZURE_ENDPOINT?.trim().replace(/\/+$/, '');
  if (endpoint && !/^https:\/\/[a-z0-9][a-z0-9-]*\.services\.ai\.azure\.com$/i.test(endpoint)) {
    throw new CliError('AZURE_ENDPOINT deve ser a raiz HTTPS do recurso Foundry.', EXIT.CONFIG, undefined, {
      code: 'config.azure_endpoint',
      hint: 'Use https://<recurso>.services.ai.azure.com sem caminho, porta ou parâmetros.',
    });
  }
  if (!key || !endpoint) {
    return new CliError('O perfil Azure exige AZURE_ENDPOINT e AZURE_OPENCODE_API_KEY ou AZURE_API_KEY.', EXIT.AUTH, undefined, {
      code: 'auth.azure_missing',
      hint: 'Configure a raiz HTTPS do recurso e a chave nas variáveis de ambiente.',
    });
  }
  return { key, endpoint };
}

function invalid(reason: string): never {
  throw new CliError('--azure ' + reason, EXIT.CONFIG, undefined, { code: 'config.azure', hint: 'Veja prompt-builder docs azure.' });
}

export function checkAzureFlags(values: Record<string, unknown>, mode: RunMode): void {
  if (mode === 'compare' || typeof values.config !== 'string') {
    throw new CliError('Use vary ou train com --azure --config <arena.json> --budget <USD>.', EXIT.USAGE);
  }
  if (typeof values.budget !== 'string' || !Number.isFinite(Number(values.budget)) || Number(values.budget) <= 0) {
    throw new CliError('--azure exige teto numérico em --budget <USD>.', EXIT.USAGE, undefined, { code: 'usage.budget_required' });
  }
  if (values.key !== undefined) invalid('lê a chave exclusivamente do ambiente. Remova --key.');
  const pinned = ['model', 'models', 'contestant', 'datagen', 'judge', 'reference', 'rewriter', 'allow-pii',
    'semantic-dedup', 'auditable', 'temperature', 'max-price-in', 'max-price-out'];
  const conflicts = Object.keys(values).filter(k => pinned.includes(k) || k.startsWith('judge-') || k.startsWith('effort-'));
  if (conflicts.length || (values['pii-mode'] && values['pii-mode'] !== 'synthetic')) {
    invalid('fixa modelos, esforço, julgamento e modo sintético. Remova as opções conflitantes.');
  }
}

function object(v: unknown): Record<string, unknown> {
  if (v === undefined) return {};
  if (!v || typeof v !== 'object' || Array.isArray(v)) invalid('requer um objeto válido de configuração.');
  return v as Record<string, unknown>;
}

/** Preenche o perfil ANTES do parser regular, preservando a validação de
 * campos desconhecidos, o controle de execução e a varredura de PII. */
export function azureArena(json: unknown, jsonTexto = false): unknown {
  const arena = object(json);
  if (arena.format !== 'arena-config@1' || !['training', 'variation'].includes(String(arena.mode))) {
    invalid('requer arena-config@1 com mode variation ou training.');
  }
  if (!Array.isArray(arena.scenarios) || !arena.scenarios.length) invalid('requer uma lista de cenários fixos.');
  if (arena.models !== undefined || arena.effort !== undefined) invalid('define os modelos e esforço. Omita models e effort.');
  if (arena.allowPii || (arena.piiMode && arena.piiMode !== 'synthetic')) invalid('requer cenários sintéticos.');
  const judging = object(arena.judging);
  const decision = object(judging.decision);
  if (decision.model !== undefined) invalid('define o juiz. Omita judging.decision.model.');
  return {
    stages: arena.scenarios.length,
    duels: false,
    ...arena,
    piiMode: 'synthetic',
    limits: { maxOutputTokens: 12_288, timeoutMs: 300_000, ...object(arena.limits) },
    models: { contestant: jsonTexto ? SONNET_TEXTO : SONNET, datagen: SONNET, rewriter: SONNET, reference: PINNED, judges: [DECISION] },
    effort: { competitor: AZURE_EFFORT, datagen: AZURE_EFFORT, rewriter: AZURE_EFFORT },
    judging: { engine: 'decision', reference: true, ...judging, decision: { model: DECISION, ...decision } },
  };
}

/** Depois do planejador: nem o rigor pode completar a lista com casos gerados. */
export function pinAzureConfig(cfg: RunConfig, turingInput?: unknown): RunConfig {
  if (cfg.reasoning?.competitor !== AZURE_EFFORT || cfg.reasoning.rewriter !== AZURE_EFFORT || cfg.reasoning.datagen !== AZURE_EFFORT) {
    invalid('exige effort high para todas as chamadas ao Sonnet.');
  }
  const stages = cfg.customStages ?? cfg.scenarioSeed ?? [];
  if (stages.length !== cfg.stages || !stages.length || stages.some(s => s.expected !== undefined)) {
    invalid('exige cenários sem expected e stages igual ao número de cenários.');
  }
  if (turingInput === undefined && stages.some(s => !s.reference?.trim())) {
    invalid('exige reference em cada cenário na avaliação padrão.');
  }
  if (cfg.mode === 'compare' || cfg.judgeEngine !== 'decision' || !cfg.referenceJudging || cfg.duels !== false ||
      cfg.judgeCascade || cfg.decisionJudge?.panel || cfg.decisionJudge?.shadow || cfg.scenarioDedup?.semantic ||
      cfg.auditable || cfg.sampling?.estimator === 'ppi') {
    invalid('usa Decision por referência, sem painel, duelos, sombra, roteamento auditável, PPI ou embeddings.');
  }
  if (cfg.contracts?.neverBreak?.length && cfg.contracts.judgeDiff !== false) {
    invalid('não tem juiz de chat para o diff do contrato. Use judgeDiff false e canários.');
  }
  // Casos sintéticos são úteis para seleção e holdout. Não são provas de
  // revisão humana, mesmo com reference escrita antes de iniciar o processo.
  const { scenarioSeed: _seed, ...rest } = cfg;
  if (turingInput === undefined) return { ...rest, customStages: stages.map(s => ({ ...s, origin: 'ai' })) };
  const parsed = decisionTuringSchema.safeParse(turingInput);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    invalid('recusou o contrato --azure-turing em ' + issue.path.join('.') + '. Verifique o formato decision-turing@1.');
  }
  stages.forEach((stage, i) => {
    try { turingState(stage.question, ''); }
    catch (err) { invalid('recusou scenarios[' + i + ']. ' + (err as Error).message); }
  });
  // A régua pointwise exige referência não vazia. Um marcador constante
  // ocupa o slot local e impede que gabaritos entrem nas lições do treino.
  return {
    ...rest,
    customStages: stages.map(({ rubric: _rubric, ...stage }) => ({
      ...stage, origin: 'ai', reference: 'Avaliação pelo contrato Turing.',
    })),
    decisionJudge: { decisionModelId: DECISION, rubricQuestions: false, turing: parsed.data },
  };
}
