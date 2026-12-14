// Arquivo de CONFIGURAÇÃO do assistente Nova Run (formato 'arena-config@1'): um
// JSON gerado por uma IA externa que o usuário importa na UI para preencher TUDO
// de uma vez (modo, modelos, effort, cenários pinados, prompt, toggles).
//
// Espelho de `web/src/engine/configFile.ts` — mantenha os dois em sincronia.
// O arquivo descreve o ESTADO DO ASSISTENTE (Nova Run), nao um RunConfig; a
// traducao para RunConfig vive em `arenaConfig.ts`.
//
// A validação (zod) NUNCA lança exceção: qualquer problema vira uma mensagem de
// erro em PT-BR legível, para a UI exibir num banner sem derrubar nada.

import { z } from 'zod';
import { checkImportPii, type PiiImportCheck } from './engine/pii.js';
import { getTechnique } from './techniques.js';
import { stageLabelIssues } from './engine/groundTruth.js';
import { validatePromptGroup } from './engine/promptGroup.js';
import type { ReasoningLevel } from './types.js';
import type { AgentLimits, AgentTaskEnv, AgentTaskMetadata, AgentTaskSolution } from './agent/types.js';
// IMPL-098: as peças do agentTask@2 são FONTE ÚNICA em `agent/taskSchema.ts`
// (solution/env/metadata e a regra do testsDir) — nada de terceira cópia.
import {
  agentTaskEnvSchema,
  agentTaskMetadataSchema,
  agentTaskSolutionSchema,
  testsDirProblem,
} from './agent/taskSchema.js';
import { promptContractsSchema } from './engine/contracts.js';
// Motor do juiz (nomes + recusa do `jev` removido): fonte única em src/engine/judgeEngine.ts.
import { JUDGE_ENGINES, judgeEngineValueMessage } from './engine/judgeEngine.js';
// J6 — júri de modelos de decisão: schema único do painel/agregação
// (2–5 ids de snapshot distintos, sem alias `~`; `unanimous` default | `majority`).
import { juryAggregationSchema, juryPanelSchema } from './engine/judgeJury.js';
// J3 — definição versionada do juiz (`judging.decision.spec`): schema de
// referência reaproveitado do módulo puro (validação semântica + caminhos).
import {
  judgePolicyRefArenaSchema,
  judgePolicyRefRunSchema,
  judgeSpecRefArenaSchema,
  judgeSpecRefRunSchema,
} from './engine/judgeSpec/index.js';
import {
  MAX_SCENARIOS_MAX,
  MAX_SCENARIOS_MIN,
  SCENARIO_COUNT_ABSOLUTE_MAX,
  SCENARIO_SAMPLE_SIZE_MAX,
  SCENARIO_SAMPLE_SIZE_MIN,
  arenaStageCountIssues,
  stageCountMessage,
  type StageCountIssue,
} from './engine/stageCount.js';
import {
  CANDIDATES_PER_ITERATION,
  TRAINING_DEFAULT_STAGES,
  candidatesPerIterationIssue,
} from './engine/trainingPolicy.js';
// E2 — paradas pré-registradas (`sampling.looks`/`spending`): schema e recusa
// de modo único (compare/vary ainda não têm parada — E6).
import {
  looksSchema,
  samplingConfigIssue,
  spendingSchema,
} from './engine/training/sequentialPolicy.js';
// E4 — repetições por cenário em train/vary (`sampling.repeats`): schema e
// recusa compare/agente únicos em src/engine/repeats.ts.
import { samplingRepeatsConfigIssue, samplingRepeatsSchema } from './engine/repeats.js';
// E1 — perfil de rigor e ganho-alvo (`rigor`, `sampling.targetDeltaPp`): schema
// único no módulo puro do planejador.
import { rigorProfileSchema, targetDeltaPpSchema } from './engine/rigor.js';
// D4 — holdout pinado/por data: validação pura em src/engine/holdoutPlan.ts.
import { holdoutArenaIssue } from './engine/holdoutPlan.js';
// E5 — ouro parcial (PPI++): `sampling.estimator` (compare/vary; train recusa)
// e a isenção da âncora acima de 50 SÓ com `ppi`.
import { estimatorIssue, filterAnchorIssuesForPpi } from './engine/ppi.js';
import type { PromptContracts } from './engine/contracts.js';
import {
  FEATURE_PENDING_CODE,
  featurePendingMessage,
  pendingFeatureIssues,
  type PendingFeatureIssue,
} from './engine/featureGate.js';
import type {
  HoldoutPlanConfig,
  JudgePolicyRef,
  JudgeSpecRef,
  RigorProfile,
  SamplingConfig,
  ScenarioSampleConfig,
  TrainingCandidatesConfig,
} from './types.js';

/** Valor do campo `format` — versão do contrato do arquivo de configuração. */
export const ARENA_CONFIG_FORMAT = 'arena-config@1';

/** Valor do campo `format` do arquivo de configuração do MODO AGENTE (v1). */
export const ARENA_AGENT_CONFIG_FORMAT = 'arena-agent-config@1';

/**
 * IMPL-098 — `arena-agent-config@2`: o `agentTask` ganha `solution`,
 * `regression[]`, `testsDir`, `env` e `metadata` (e `verify[].critical`). O
 * @1 continua LEGÍVEL: os campos novos são aditivos e opcionais na run — um
 * arquivo que passa em `agents task validate` passa também em `agents run`.
 */
export const ARENA_AGENT_CONFIG_FORMAT_V2 = 'arena-agent-config@2';

/** Formatos do arquivo de agente que o parser aceita (o mais novo por último). */
export const ARENA_AGENT_CONFIG_FORMATS = [ARENA_AGENT_CONFIG_FORMAT, ARENA_AGENT_CONFIG_FORMAT_V2] as const;
export type ArenaAgentConfigFormat = (typeof ARENA_AGENT_CONFIG_FORMATS)[number];

/**
 * Anexos de configuração que documentam chaves do `arena-config@1` fora de
 * `agent-docs/config.md` (que está no teto de 20.480 bytes e não cresce —
 * contrato comum, regra 24). O teste `test/cli-docs-skill-init.test.ts` confere
 * que toda chave aceita pelo `arenaConfigSchema` aparece em `config.md` ou nos
 * anexos listados aqui; cada anexo também respeita o teto de 20 KiB por doc.
 *
 * A F2 nasce com a lista VAZIA: campo reservado não entra no schema nem na
 * doc. A D2 cria `agent-docs/rigor.md` (rigor, sampling, scenarios.sample,
 * training) e a J3, `agent-docs/judge.md` (judging.decision) — e cada uma
 * acrescenta o próprio arquivo aqui (receita de liberação em featureGate.ts).
 */
export const CONFIG_DOC_ANNEXES: readonly string[] = [
  // P4 — alocação adaptativa de técnicas (`training.candidates.allocation` /
  // `techniqueStats`): anexo próprio (`rigor.md` está no teto de 20 KiB).
  'agent-docs/allocation.md',
  'agent-docs/judge.md',
  // J8 — sombra do juiz (auditoria contínua): anexo próprio (`judge.md` fica
  // com espaço para J7; o teto de 20 KiB por agent-doc continua valendo).
  'agent-docs/judge-audit.md',
  // J7 — bandas calibradas por modelo/definição (`judging.decision.policy`) e
  // `judge bench fit`: anexo próprio para manter `judge.md` abaixo de 20 KiB.
  'agent-docs/judge-policy.md',
  'agent-docs/rigor.md',
  // D4 — holdout pinado/livro-razão/split por data (anexo próprio: `rigor.md`
  // está no teto de 20 KiB com D2/F3/E2/E3).
  'agent-docs/holdout.md',
  // E1 — perfis de rigor e planejador (`rigor`, `sampling.targetDeltaPp`):
  // anexo próprio para não estourar o teto do `rigor.md`.
  'agent-docs/rigor-profiles.md',
  // E6 — incerteza e parada em compare/vary (`runs show`/`runs winner`
  // --require-separation): anexo próprio (não cresce `rigor.md`, no teto).
  'agent-docs/uncertainty.md',
  // E5 — ouro parcial (`sampling.estimator: 'ppi'`, PPI++): anexo próprio
  // (`rigor.md` está no teto de 20 KiB).
  'agent-docs/ppi.md',
];

/** `format` é de um arquivo de config de AGENTE (qualquer versão aceita)? */
export function isArenaAgentConfigFormat(format: unknown): format is ArenaAgentConfigFormat {
  return (ARENA_AGENT_CONFIG_FORMATS as readonly unknown[]).includes(format);
}

// ----------------------------------------------------------------------------
// ⚠️ ESPELHO ASSIMÉTRICO — arquivo `arena-agent-config@1` NO BACKEND.
//
// O espelho `web/src/engine/configFile.ts` NÃO conhece este formato. Isto é de
// PROPÓSITO, não um buraco para "consertar": o modo agente spawna um executável
// num workspace isolado (child_process, filesystem, git) — o navegador não tem
// nada disso. Se a SPA estática validasse `arena-agent-config@1`, ela aceitaria
// (com sucesso) uma configuração que NUNCA conseguirá executar — o pior tipo de
// erro, porque só aparece depois. Portanto não exista espelho do modo agente em
// `web/src/engine/`; o frontend só roda chat (ver src/agent/types.ts, §25).
// ----------------------------------------------------------------------------

/** Cenário pinado no arquivo de configuração (vira `scenarioSeed` da run). */
export interface ArenaConfigScenario {
  id?: string;
  question: string; // min 1
  productContext?: string; // default ''
  /** A UI preenche os ausentes com `limits.maxOutputTokens`. */
  maxTokens?: number; // int positivo <= 16000
  rubric?: string; // default ''
  /** Gabarito (opcional — a engine gera se ausente). */
  reference?: string;
  /**
   * Rótulo esperado (ground-truth, F1/P0.5): veredito determinístico sem juiz
   * LLM. `string` | alternativas | par campo→valor (resposta JSON).
   */
  expected?: string | string[] | Record<string, string | number | boolean>;
  /**
   * TODOS os rótulos válidos do cenário (IMPL-003). Obrigatório quando
   * `expected` é rótulo curto (≤5 palavras) — sem ele o arquivo é recusado.
   */
  labelSet?: string[];
  /**
   * D4 — data ISO-8601 do caso real (espelho do item da biblioteca). O split
   * por data (`training.holdout.by: 'date'`) usa este campo; cenário sem data
   * recusa o split por data com os ids.
   */
  observedAt?: string;
}

/**
 * Referência à BIBLIOTECA de cenários persistente (F1/P0.1). Em vez de pinar
 * cenários no arquivo, o config aponta um banco curado estável — é o que torna
 * a evolução comparável entre sessões. Resolvido pelo CLI (`pb library`); a
 * SPA client-side usa `scenarios: [...]` (sem filesystem).
 */
export interface ArenaConfigLibraryRef {
  from: 'library';
  /** Perfil da biblioteca (`<data-dir>/library/<profile>/`). */
  profile: string;
  /** Subset de ids (ausente = todos os itens do perfil). */
  ids?: string[];
  /**
   * Amostragem determinística da biblioteca (`scenarios.sample`, D2):
   * `{ size, stratifyBy?, seed? }`. Determinística e estratificada; aplicada
   * pelo CLI quando a biblioteca tem mais itens que `size`.
   */
  sample?: ScenarioSampleConfig;
}

/** Contratos never-break do prompt base (F2/P0.3) — vivem no perfil do prompt. IMPL-011: + judgeDiff/canaries (3 camadas). */
export type ArenaConfigContracts = PromptContracts;

/** Contrato do arquivo de configuração importável do assistente Nova Run. */
export interface ArenaConfigFile {
  format: 'arena-config@1';
  mode: 'compare' | 'variation' | 'training';
  theme: string; // min 1
  /** Briefing detalhado para guiar o datagen (max 4000). */
  scenarioBrief?: string;
  /**
   * Idiomas permitidos no datagen (IMPL-056) — opt-in; ausente = 100% pt-BR.
   * Aplicado pelo CLI; a SPA avisa no import e gera só pt-BR.
   */
  languages?: string[];
  /** Nº de cenários (1..5000; teto por origem em `engine/stageCount.ts`). */
  stages?: number;
  /** Cenários pinados (viram scenarioSeed) OU referência à biblioteca (F1). */
  scenarios?: ArenaConfigScenario[] | ArenaConfigLibraryRef;
  /**
   * text = basePrompt (multi-prompt: o texto ATUAL do fragmento-alvo);
   * generateFrom = taskDescription p/ o botão "gerar base" da UI.
   * `group` + `promptId` = coordinate ascent (F2/P0.4): o grupo de fragmentos
   * da feature e qual deles esta sessao evolui (irmaos congelados).
   */
  prompt?: {
    text: string;
    generateFrom?: string;
    contracts?: ArenaConfigContracts;
    group?: { id: string; label?: string; text: string }[];
    promptId?: string;
  };
  models: {
    datagen: string;
    judges: string[]; // min 1
    reference?: string; // default na prática: judges[0]
    contestant?: string; // obrigatório em variation/training
    competitors?: string[]; // compare eixo "modelos distintos" (>=2)
    competitorConfigs?: { model: string; temperature?: number; reasoning?: ReasoningLevel }[]; // compare eixo "configs" (2..12)
    rewriter?: string; // otimizador; default na prática: datagen
  };
  effort?: {
    competitor?: ReasoningLevel;
    judge?: ReasoningLevel;
    rewriter?: ReasoningLevel;
    datagen?: ReasoningLevel;
  };
  // ── F2: campos RESERVADOS (opcionais; recusados até a task dona liberar) ──
  /** Perfil de rigor (E1): `rapido` | `padrao` | `rigoroso` | `exaustivo`. */
  rigor?: RigorProfile;
  /** Amostragem/paradas (D2/E1/E2/E4/E5). */
  sampling?: SamplingConfig;
  variation?: {
    optimize?: boolean; // default true
    techniques?: string[]; // ids validados contra getTechnique — id desconhecido = ERRO
    manualVariants?: { label: string; systemPrompt: string }[];
  };
  training?: {
    iterations?: number; // int 2..10
    minGain?: number; // 0..100
    holdoutRatio?: number; // 0..0.5
    feedbackDriven?: boolean;
    /** Reflexao GEPA: 'deterministic' (default) | 'llm' | 'off' (F2, §7.5). */
    /** Reflexao GEPA: 'deterministic' (default) | 'llm' | 'off' (F2, §7.5). */
    reflection?: 'off' | 'deterministic' | 'llm';
    /** Pool Pareto (F4.1): >1 = população de prompts em vez do campeão único. */
    paretoPool?: number;
    /** IMPL-062: pai ∝ cobertura (matriz candidato × cenário) — só com fatias múltiplas e n ≥ 20. */
    paretoCoverageSampling?: boolean;
    /** IMPL-060: teto do dossiê de lições em TOKENS (200..4000; default 4000). */
    maxLessonTokens?: number;
    /** IMPL-060: gabarito no dossiê de lições (default OFF — risco de exploração do juiz). */
    lessonsIncludeReference?: boolean;
    /** IMPL-065: piso de itens CURADOS (âncora humana) para declarar campeão (default 20, calibrar). */
    minCuratedItems?: number;
    // `halving` foi descontinuado (IMPL-012): arquivo antigo que o traga ainda
    // é aceito — o zod descarta a chave e `parseArenaConfig` devolve um aviso.
    /** Aceito aqui por compat; o lugar canônico é a raiz do arquivo. */
    duels?: boolean;
    /** Aceito aqui por compat; o lugar canônico é a raiz do arquivo. */
    finalists?: number; // int 0..12
    /** Candidatos do treino: `sources` (P1/P2), `perIteration` (E3), `allocation`/`techniqueStats` (P4). */
    candidates?: TrainingCandidatesConfig;
    /** Holdout pinado (F2 reservado; D4). */
    holdout?: HoldoutPlanConfig;
  };
  /** Liga/desliga a fase de finais (duelos). Default: true onde há gabarito. */
  duels?: boolean;
  /** Repetições por cenário (1–3, só compare) — mede instabilidade estocástica (F2 §7.9). */
  repeats?: 1 | 2 | 3;
  /** Nº de finalistas que duelam entre si em cada cenário (0 = sem finais). Default 3. */
  finalists?: number; // int 0..12
  /** `auditable` (IMPL-075): juiz, duelo e gabarito com provedor travado, sem fallback e `require_parameters`. */
  judging?: {
    reference?: boolean;
    passes?: 1 | 2;
    auditable?: boolean;
    /**
     * Motor de julgamento: `decision` (DEFAULT — modelo de decisão tipada,
     * default `liquid/d1.3-ultra`, com cascata para os `models.judges`) ou
     * `llm` (painel puro). Ver `src/decisionJudge.ts`.
     */
    engine?: 'decision' | 'llm';
    /** Config do juiz de decisão (modelo de decisão + bandas de ação). */
    decision?: {
      model?: string;
      autoBand?: number;
      hitlBand?: number;
      rubricQuestions?: boolean;
      // ── J6: júri de modelos de decisão (liberado; schema em judgeJury.ts) ──
      /** Júri de 2 a 5 ids de snapshot distintos, sem alias `~`/`-latest`; o primeiro é o principal. */
      panel?: string[];
      /** Agregação do júri: `unanimous` (default) ou `majority` (J6). */
      aggregation?: 'unanimous' | 'majority';
      /** Definição versionada do juiz (J3). */
      spec?: JudgeSpecRef;
      // ── J7: política de bandas calibradas (liberada) ──
      /** Política de bandas: `default` | `calibrated` | `{ path }` | objeto `judge-bench-policy@1` (J7). */
      policy?: JudgePolicyRef;
      /** Sombra do juiz: `off` (default), `judge-only` ou `pipeline` (J8). */
      shadow?: 'off' | 'judge-only' | 'pipeline';
      /** Fração de células na sombra, 0..1 (default 1; J8). */
      shadowRate?: number;
    };
  };
  limits?: { maxOutputTokens?: number; timeoutMs?: number; concurrency?: number }; // int positivos
  compliance?: { area: string; includeRessalvas: boolean };
  /** Dado pessoal (IMPL-042): 'synthetic' = "só sintético" (recusa dado de aparência real). */
  piiMode?: 'redact' | 'synthetic';
  /**
   * Revisei o dado pessoal apontado na importação e pode seguir (modo 'redact':
   * identificadores pseudonimizados no envio; nomes NÃO cobertos). Explícito no
   * arquivo ou via `parseArenaConfig(json, { allowPii: true })` (CLI `--allow-pii`,
   * botão "Revisei" da SPA) — que o grava aqui para a run herdar a revisão.
   */
  allowPii?: boolean;
  /**
   * IMPL-063 (left#4): dedup SEMÂNTICO dos cenários gerados — `semantic: true`
   * liga embeddings (mesmo gateway/ledger, custo no papel datagen). Ausente =
   * só a passe exata do par. Aplicado pelo CLI/servidor; a SPA avisa no import.
   */
  scenarioDedup?: { semantic?: boolean; embedModelId?: string; cosineThreshold?: number; echoThreshold?: number };
  /**
   * IMPL-115 (left#4): modo ECONÔMICO do julgamento — 2 juízes baratos em
   * paralelo e o forte só nos vereditos em dúvida. 3 modelos distintos.
   * Aplicado pelo CLI/servidor; a SPA avisa no import.
   */
  judgeCascade?: { cheap: string[]; strong: string };
}

// ----------------------------------------------------------------------------
// Modo agente — contrato do arquivo `arena-agent-config@1` (backend/local).
// Tradução para RunConfig: `arenaAgentConfigToRunConfig` em arenaConfig.ts.
// ----------------------------------------------------------------------------

/** `limits` do agente no arquivo — espelha `AgentLimits`, com `maxCostUsd` na
 * prática obrigatório (o schema exige via superRefine; sem teto não há estimativa). */
export interface ArenaAgentConfigLimits extends AgentLimits {
  /** Teto de gasto DA EXECUÇÃO (USD). OBRIGATÓRIO em modo agente (§20.1). */
  maxCostUsd: number;
}

/** Um check do arquivo (`verify[]` / `regression[]`). */
export interface ArenaAgentTaskCheck {
  label?: string;
  cmd: string;
  expectExit?: number;
  timeoutMs?: number;
  weight?: number;
  kind?: 'fail_to_pass' | 'pass_to_pass';
  /** IMPL-098: check crítico (decide sozinho na validação da tarefa). */
  critical?: boolean;
}

/** Nó `scenario[].agentTask` do arquivo — espelha `AgentTaskSpec` (src/agent/types.ts). */
export interface ArenaAgentTaskConfig {
  repo?: { kind: 'git'; url?: string; path?: string; ref: string; shallow?: boolean };
  setup?: { cmd: string; timeoutMs?: number }[];
  files?: { path: string; content: string }[];
  verify?: ArenaAgentTaskCheck[];
  /** IMPL-098 (@2): regressão (PASS_TO_PASS) — entra no oráculo da run como `pass_to_pass`. */
  regression?: ArenaAgentTaskCheck[];
  /** IMPL-098 (@2): solução de referência (obrigatória só em `agents task validate`). */
  solution?: AgentTaskSolution;
  /** IMPL-098 (@2): diretório de testes, RELATIVO ao arquivo — copiado para o verificador DEPOIS do agente. */
  testsDir?: string;
  /** IMPL-098 (@2): ambiente fixado por digest (`path`, se houver, absoluto). */
  env?: AgentTaskEnv;
  /** IMPL-098 (@2): proveniência/curadoria. */
  metadata?: AgentTaskMetadata;
  forbiddenPaths?: string[];
  rebuild?: { cmd?: string; lockfiles?: string[]; protect?: string[]; timeoutMs?: number };
  detectors?: 'off' | 'warn' | 'fail';
  contextFiles?: boolean;
  limits?: ArenaAgentConfigLimits;
}

/** Nó `agent` do arquivo — espelha `AgentRunnerConfig` (src/agent/types.ts). */
export interface ArenaAgentConfigAgent {
  executor: 'pi';
  executorVersion: string;
  install?: 'system' | 'isolated';
  provider?: string;
  promptMode?: 'replace' | 'append' | 'none';
  thinking?: ReasoningLevel;
  tools?: string[];
  repetitions?: number; // int 1..10
  maxParallel?: number; // int 1..32
  limits: ArenaAgentConfigLimits;
  isolation?: {
    kind?: 'worktree' | 'clone' | 'container';
    keepWorkspace?: boolean;
    /** Tag ou digest; o `docker run` usa SEMPRE o digest sha256 (IMPL-036). */
    image?: string;
    /** Runtime OCI opt-in (ex.: `runsc` = gVisor) — alto risco, fora do default. */
    runtime?: string;
  };
}

/** Contrato do arquivo de configuração do MODO AGENTE (`arena-agent-config@1|@2`). */
export interface ArenaAgentConfigFile {
  format: ArenaAgentConfigFormat;
  mode: 'compare' | 'variation' | 'training';
  theme: string; // min 1
  scenarioBrief?: string;
  agent: ArenaAgentConfigAgent;
  models: {
    datagen: string;
    judges: string[]; // min 1
    reference?: string;
    /** Ids dos modelos que rodam COMO AGENTES no eixo de competidores (compare). */
    competitors: string[]; // >= 2 quando mode compare
  };
  scenarios: {
    question: string;
    productContext?: string;
    rubric?: string;
    agentTask?: ArenaAgentTaskConfig;
    limits?: ArenaAgentConfigLimits;
  }[];
  judging?: {
    reference?: boolean;
    passes?: 1 | 2;
    dossierTokens?: number;
    /** Motor de julgamento das etapas de CHAT: `decision` (DEFAULT) ou `llm`. */
    engine?: 'decision' | 'llm';
    /** Config do juiz de decisão (modelo de decisão + bandas de ação). */
    decision?: {
      model?: string;
      autoBand?: number;
      hitlBand?: number;
      rubricQuestions?: boolean;
      /** J6: júri de 2 a 5 ids de snapshot (primeiro = principal) + agregação. */
      panel?: string[];
      aggregation?: 'unanimous' | 'majority';
      /** J3: definição versionada do juiz. */
      spec?: JudgeSpecRef;
      /** J7: política de bandas (`default` | `calibrated` | objeto `judge-bench-policy@1` inline). */
      policy?: JudgePolicyRef;
    };
  };
  duels?: boolean;
  finalists?: number; // int 0..12
}

// ----------------------------------------------------------------------------
// parse (validação zod do shape inteiro; nunca lança exceção)
// ----------------------------------------------------------------------------

const reasoningLevelSchema = z.enum(
  ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'],
  "deve ser 'off', 'minimal', 'low', 'medium', 'high', 'xhigh' ou 'max'",
);

// Mensagens inline já citam o nome do campo — o prefixo 'cenário N:' é
// acrescentado em descreverIssues a partir do path do issue.
const scenarioSchema = z.object({
  id: z.string('id deve ser texto').min(1, 'id não pode ser vazio').optional(),
  question: z.string('question obrigatória').min(1, 'question obrigatória'),
  productContext: z.string('productContext deve ser texto').default(''),
  maxTokens: z
    .number('maxTokens deve ser número inteiro')
    .int('maxTokens deve ser número inteiro')
    .positive('maxTokens deve ser maior que zero')
    .max(16000, 'maxTokens não pode passar de 16000')
    .optional(),
  rubric: z.string('rubric deve ser texto').default(''),
  reference: z.string('reference deve ser texto').optional(),
  // Rotulo esperado (ground-truth, F1/P0.5): veredito deterministico sem LLM.
  expected: z
    .union([
      z.string().min(1),
      z.array(z.string().min(1)).min(1),
      z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])),
    ])
    .optional(),
  // Todos os rotulos validos (IMPL-003): obrigatorio com `expected` curto —
  // a regra (`labelSetIssue`) roda no superRefine da config.
  labelSet: z
    .array(z.string('labelSet deve ser lista de textos').min(1, 'rótulo vazio em labelSet'), 'labelSet deve ser uma lista de rótulos')
    .min(1, 'labelSet não pode ser vazio')
    .max(200, 'labelSet não pode passar de 200 rótulos')
    .optional(),
  // D4 — data do caso real (split `training.holdout.by: 'date'`).
  observedAt: z.string('observedAt deve ser texto').optional(),
});

// Referencia a biblioteca de cenarios persistente (`scenarios.from: 'library'`).
const scenarioSampleSchema = z.object(
  {
    size: z
      .number('sample.size obrigatório (inteiro 1..5000)')
      .int('sample.size deve ser número inteiro')
      .min(SCENARIO_SAMPLE_SIZE_MIN, `sample.size deve ser ao menos ${SCENARIO_SAMPLE_SIZE_MIN}`)
      .max(SCENARIO_SAMPLE_SIZE_MAX, `sample.size não pode passar de ${SCENARIO_SAMPLE_SIZE_MAX}`),
    stratifyBy: z
      .enum(['label', 'dimensionTags', 'tier'], "sample.stratifyBy deve ser 'label', 'dimensionTags' ou 'tier'")
      .optional(),
    seed: z.number('sample.seed deve ser número inteiro').int('sample.seed deve ser número inteiro').optional(),
  },
  'sample deve ser { size, stratifyBy?, seed? }',
);

const libraryRefSchema = z.object(
  {
    from: z.literal('library', "from deve ser 'library'"),
    profile: z.string('profile obrigatório').min(1, 'profile obrigatório'),
    ids: z.array(z.string().min(1)).optional(),
    // D2: amostragem determinística da biblioteca.
    sample: scenarioSampleSchema.optional(),
  },
  'library deve ser { from: "library", profile, ids?, sample? }',
);

// D2 — `sampling.maxScenarios` (51..5000): teto de cenários ancorados.
// E2 — `sampling.looks` (paradas: lista crescente | 'auto' | 'off') e
// `sampling.spending` ('obf' | 'pocock'); só no modo training.
const samplingSchema = z.object(
  {
    maxScenarios: z
      .number('sampling.maxScenarios deve ser número inteiro')
      .int('sampling.maxScenarios deve ser número inteiro')
      .min(MAX_SCENARIOS_MIN, `sampling.maxScenarios deve ser ao menos ${MAX_SCENARIOS_MIN}`)
      .max(MAX_SCENARIOS_MAX, `sampling.maxScenarios não pode passar de ${MAX_SCENARIOS_MAX}`)
      .optional(),
    // E1: ganho-alvo em p.p. (1..50) — vence o alvo do perfil de rigor. O
    // planejador (`src/engine/rigor.ts`) traduz perfil+alvo em cenários/paradas.
    targetDeltaPp: targetDeltaPpSchema.optional(),
    looks: looksSchema.optional(),
    spending: spendingSchema.optional(),
    repeats: samplingRepeatsSchema.optional(),
    estimator: z
      .enum(['classic', 'ppi'], "sampling.estimator deve ser 'classic' ou 'ppi'")
      .optional(),
  },
  'sampling deve ser um objeto com { maxScenarios?, targetDeltaPp?, looks?, spending?, repeats?, estimator? }',
);

// D4 — `training.holdout` (F2 liberado): split pinado/por data e livro-razão.
const holdoutPlanSchema = z.object(
  {
    pinned: z.boolean('pinned deve ser boolean').optional(),
    by: z.enum(['hash', 'date'], "by deve ser 'hash' ou 'date'").optional(),
    maxLooks: z
      .number('maxLooks deve ser número inteiro')
      .int('maxLooks deve ser número inteiro')
      .min(1, 'maxLooks deve ser ao menos 1')
      .max(100, 'maxLooks não pode passar de 100')
      .optional(),
    strict: z.boolean('strict deve ser boolean').optional(),
  },
  'holdout deve ser um objeto com { pinned?, by?, maxLooks?, strict? }',
);

// P1/P2 — `training.candidates.sources` (F2 liberado): fontes de candidatos do
// treino. `techniques` é o default de hoje; `demos` (P1) e `failures` (P2) são
// opt-in. E3 liberou `perIteration` (1..24; >6 exige a corrida ligada —
// `sampling.looks` ≠ 'off', regra em `candidatesPerIterationIssue`).
// P4 liberou `allocation` (`'rotation'` default | `'adaptive'`, Thompson com
// exploração mínima) e `techniqueStats` (`{ path }`, estado opcional entre
// sessões por chave modelo+perfil; ver `agent-docs/allocation.md`).
const trainingCandidatesSchema = z.object(
  {
    perIteration: z
      .number('perIteration deve ser número inteiro')
      .int('perIteration deve ser número inteiro')
      .min(CANDIDATES_PER_ITERATION.min, `deve ser ao menos ${CANDIDATES_PER_ITERATION.min}`)
      .max(CANDIDATES_PER_ITERATION.max, `não pode passar de ${CANDIDATES_PER_ITERATION.max}`)
      .optional(),
    sources: z
      .array(
        z.enum(
          ['techniques', 'demos', 'failures'],
          "cada fonte deve ser 'techniques', 'demos' ou 'failures'",
        ),
        'sources deve ser uma lista de fontes de candidatos',
      )
      .min(1, 'sources precisa de ao menos 1 fonte')
      .optional(),
    allocation: z
      .enum(['rotation', 'adaptive'], "allocation deve ser 'rotation' ou 'adaptive'")
      .optional(),
    techniqueStats: z
      .object(
        {
          path: z.string('techniqueStats.path deve ser texto').min(1, 'techniqueStats.path não pode ser vazio'),
        },
        'techniqueStats deve ser { path }',
      )
      .optional(),
  },
  'candidates deve ser um objeto { perIteration?, sources?, allocation?, techniqueStats? }',
);

// Fonte única (IMPL-011): neverBreak/placeholders/minLengthRatio + judgeDiff/canaries.
const contractsSchema = promptContractsSchema;

const modelsSchema = z.object(
  {
    datagen: z.string('obrigatório').min(1, 'obrigatório'),
    judges: z
      .array(z.string('ids de juiz devem ser texto').min(1, 'id de juiz não pode ser vazio'), 'deve ser uma lista de ids de modelo')
      .min(1, 'informe ao menos 1 juiz'),
    // Default na prática: judges[0] (preenchido pela UI).
    reference: z.string('deve ser texto').min(1, 'não pode ser vazio').optional(),
    contestant: z.string('deve ser texto').min(1, 'não pode ser vazio').optional(),
    competitors: z
      .array(z.string().min(1, 'id de competidor não pode ser vazio'), 'deve ser uma lista de ids de modelo')
      .min(2, 'informe ao menos 2 competidores')
      .optional(),
    competitorConfigs: z
      .array(
        z.object(
          {
            model: z.string('model obrigatório').min(1, 'model obrigatório'),
            temperature: z.number('temperature deve ser número').optional(),
            reasoning: reasoningLevelSchema.optional(),
          },
          'cada item deve ser { model, temperature?, reasoning? }',
        ),
        'deve ser uma lista de configurações',
      )
      .min(2, 'informe ao menos 2 configurações')
      .max(12, 'não pode passar de 12 configurações')
      .optional(),
    // Default na prática: datagen (preenchido pela UI).
    rewriter: z.string('deve ser texto').min(1, 'não pode ser vazio').optional(),
  },
  'models deve ser um objeto com { datagen, judges }',
);

/**
 * Schema zod do `arena-config@1`. Exportado para o `config schema` publicar o
 * JSON Schema correspondente (IMPL-093): o validador real é este, não uma
 * reimpressão que pudesse divergir.
 */
export const arenaConfigSchema = z
  .object(
    {
      format: z.literal(ARENA_CONFIG_FORMAT),
      mode: z.enum(['compare', 'variation', 'training'], "deve ser 'compare', 'variation' ou 'training'"),
      theme: z.string('obrigatório').min(1, 'obrigatório'),
      scenarioBrief: z
        .string('deve ser texto')
        .max(4000, 'não pode passar de 4000 caracteres')
        .optional(),
      languages: z
        .array(
          z
            .string('idioma deve ser texto')
            .trim()
            .regex(/^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})*$/, 'idioma deve ser uma tag BCP 47 (ex.: pt-BR, en)'),
          'languages deve ser uma lista de idiomas',
        )
        .min(1, 'languages não pode ser vazia')
        .max(10, 'no máximo 10 idiomas')
        .optional(),
      stages: z
        .number('deve ser número inteiro')
        .int('deve ser número inteiro')
        .min(1, 'deve ser ao menos 1')
        .max(SCENARIO_COUNT_ABSOLUTE_MAX, `não pode passar de ${SCENARIO_COUNT_ABSOLUTE_MAX}`)
        .optional(),
      scenarios: z
        .union(
          [
            z
              .array(scenarioSchema, 'deve ser uma lista de cenários')
              .max(SCENARIO_COUNT_ABSOLUTE_MAX, `não pode passar de ${SCENARIO_COUNT_ABSOLUTE_MAX} cenários`),
            libraryRefSchema,
          ],
          "scenarios deve ser uma lista de cenários OU { from: 'library', profile, ids?, sample? }",
        )
        .optional(),
      prompt: z
        .object(
          {
            text: z.string('prompt.text obrigatório').min(1, 'prompt.text obrigatório'),
            generateFrom: z.string('generateFrom deve ser texto').optional(),
            contracts: contractsSchema.optional(),
            group: z
              .array(
                z.object({
                  id: z.string('id obrigatório').min(1, 'id obrigatório'),
                  label: z.string().optional(),
                  text: z.string('text obrigatório').min(1, 'text obrigatório'),
                }),
              )
              .optional(),
            promptId: z.string().min(1).optional(),
          },
          'prompt deve ser um objeto com { text }',
        )
        .optional(),
      models: modelsSchema,
      // E1: perfil de rigor (`rapido` | `padrao` | `rigoroso` | `exaustivo`).
      // Ausente = nada muda (comportamento de `main`); com ele o planejador
      // (`src/engine/rigor.ts`) resolve cenários/paradas/juiz e a chance de o
      // ganho-alvo sair validado.
      rigor: rigorProfileSchema.optional(),
      // D2: teto de cenários ancorados (51..5000). O teto sintético segue 50.
      sampling: samplingSchema.optional(),
      effort: z
        .object(
          {
            competitor: reasoningLevelSchema.optional(),
            judge: reasoningLevelSchema.optional(),
            rewriter: reasoningLevelSchema.optional(),
            datagen: reasoningLevelSchema.optional(),
          },
          'effort deve ser um objeto com níveis de reasoning por papel',
        )
        .optional(),
      variation: z
        .object(
          {
            optimize: z.boolean('deve ser boolean').default(true),
            techniques: z
              .array(z.string().min(1, 'id de técnica não pode ser vazio'), 'deve ser uma lista de ids de técnica')
              .optional(),
            manualVariants: z
              .array(
                z.object(
                  {
                    label: z.string('label obrigatório').min(1, 'label obrigatório'),
                    systemPrompt: z.string('systemPrompt obrigatório').min(1, 'systemPrompt obrigatório'),
                  },
                  'cada variante manual deve ser { label, systemPrompt }',
                ),
                'deve ser uma lista de variantes',
              )
              .optional(),
          },
          'variation deve ser um objeto',
        )
        .optional(),
      training: z
        .object(
          {
            // Opcional no arquivo (default 3 na UI); se presente, 2..10.
            iterations: z
              .number('deve ser número inteiro')
              .int('deve ser número inteiro')
              .min(2, 'deve ser ao menos 2')
              .max(10, 'não pode passar de 10')
              .optional(),
            minGain: z.number('deve ser número').min(0, 'mínimo 0').max(100, 'máximo 100').optional(),
            holdoutRatio: z.number('deve ser número').min(0, 'mínimo 0').max(0.5, 'máximo 0.5').optional(),
            feedbackDriven: z.boolean('deve ser boolean').optional(),
            reflection: z
              .enum(['off', 'deterministic', 'llm'], "deve ser 'off', 'deterministic' ou 'llm'")
              .optional(),
            paretoPool: z.number().int().min(0).max(8).optional(),
            // IMPL-062/IMPL-060/IMPL-065 — campos do LAÇO (o runConfigSchema os aceita
            // também; antes o zod os stripava e o CLI rodava sempre o default).
            paretoCoverageSampling: z.boolean('deve ser boolean').optional(),
            maxLessonTokens: z
              .number('deve ser número inteiro')
              .int('deve ser número inteiro')
              .min(200, 'mínimo 200')
              .max(4000, 'máximo 4000')
              .optional(),
            lessonsIncludeReference: z.boolean('deve ser boolean').optional(),
            minCuratedItems: z
              .number('deve ser número inteiro')
              .int('deve ser número inteiro')
              .min(0, 'mínimo 0')
              .max(1000, 'máximo 1000')
              .optional(),
            // `halving`: descontinuado (IMPL-012) — fora do schema de propósito; o
            // zod descarta a chave (qualquer valor) e o aviso sai de
            // `deprecationWarnings`, então arquivo antigo nunca quebra.
            // Compat: `duels`/`finalists` valem para todos os modos e moram na
            // raiz; aceitos aqui para não invalidar arquivos antigos.
            duels: z.boolean('deve ser boolean').optional(),
            // P1/P2 — fontes de candidatos do treino (`techniques` default | `demos` | `failures`).
            candidates: trainingCandidatesSchema.optional(),
            // D4 — holdout pinado / por data / livro-razão (F2 liberado).
            holdout: holdoutPlanSchema.optional(),
      repeats: z.union([z.literal(1), z.literal(2), z.literal(3)], 'deve ser 1, 2 ou 3').optional(),
            finalists: z
              .number('deve ser número inteiro')
              .int('deve ser número inteiro')
              .min(0, 'mínimo 0')
              .max(12, 'máximo 12')
              .optional(),
          },
          'training deve ser um objeto',
        )
        .optional(),
      duels: z.boolean('deve ser boolean').optional(),
      repeats: z.union([z.literal(1), z.literal(2), z.literal(3)], 'deve ser 1, 2 ou 3').optional(),
      finalists: z
        .number('deve ser número inteiro')
        .int('deve ser número inteiro')
        .min(0, 'mínimo 0')
        .max(12, 'máximo 12')
        .optional(),
      judging: z
        .object(
          {
            reference: z.boolean('deve ser boolean').optional(),
            passes: z.union([z.literal(1), z.literal(2)], 'deve ser 1 ou 2').optional(),
            // IMPL-075: modo auditável (juiz + duelo + gabarito com provedor travado).
            auditable: z.boolean('deve ser boolean').optional(),
            // Juiz de decisão (default): motor de julgamento + config do modelo de
            // decisão (default liquid/d1.3-ultra). `jev`/`judging.jev` saíram: o
            // valor falha com solução e a chave cai na recusa de chave removida.
            engine: z.enum(JUDGE_ENGINES, { error: (iss) => judgeEngineValueMessage(iss.input) }).optional(),
            decision: z
              .object(
                {
                  model: z.string('deve ser texto').min(1, 'não pode ser vazio').optional(),
                  autoBand: z.number('deve ser número').min(0, 'mínimo 0').max(1, 'máximo 1').optional(),
                  hitlBand: z.number('deve ser número').min(0, 'mínimo 0').max(1, 'máximo 1').optional(),
                  rubricQuestions: z.boolean('deve ser boolean').optional(),
                  // J6: júri de 2 a 5 modelos de decisão (primeiro = principal)
                  // e agregação (`unanimous` default | `majority`).
                  panel: juryPanelSchema.optional(),
                  aggregation: juryAggregationSchema.optional(),
                  // J3: definição versionada do juiz — nome embutido, { path }
                  // (lido pelo CLI) ou objeto judge-spec@1 inline.
                  spec: judgeSpecRefArenaSchema.optional(),
                  // J7: política de bandas — `default` | `calibrated` | { path }
                  // (lido pelo CLI) | objeto judge-bench-policy@1 inline.
                  policy: judgePolicyRefArenaSchema.optional(),
                  // J8: sombra do juiz (off default | judge-only | pipeline) e
                  // taxa 0..1 (default 1) — auditoria contínua, nunca no placar.
                  shadow: z
                    .enum(['off', 'judge-only', 'pipeline'], "deve ser 'off', 'judge-only' ou 'pipeline'")
                    .optional(),
                  shadowRate: z
                    .number('deve ser número')
                    .min(0, 'mínimo 0')
                    .max(1, 'máximo 1')
                    .optional(),
                },
                'judging.decision deve ser um objeto',
              )
              .optional(),
          },
          'judging deve ser um objeto',
        )
        .optional(),
      limits: z
        .object(
          {
            // LIVRE de propósito (sem teto aqui): o teto real de max_tokens é o
            // da janela do modelo escolhido — o arquivo não deve adivinhá-lo.
            maxOutputTokens: z
              .number('deve ser número inteiro')
              .int('deve ser número inteiro')
              .positive('deve ser maior que zero')
              .optional(),
            timeoutMs: z
              .number('deve ser número inteiro')
              .int('deve ser número inteiro')
              .positive('deve ser maior que zero')
              .optional(),
            concurrency: z
              .number('deve ser número inteiro')
              .int('deve ser número inteiro')
              .positive('deve ser maior que zero')
              .optional(),
          },
          'limits deve ser um objeto',
        )
        .optional(),
      compliance: z
        .object(
          {
            area: z.string('obrigatório').min(1, 'obrigatório'),
            includeRessalvas: z.boolean('includeRessalvas deve ser boolean'),
          },
          'compliance deve ser um objeto com { area, includeRessalvas }',
        )
        .optional(),
      piiMode: z.enum(['redact', 'synthetic'], "piiMode deve ser 'redact' ou 'synthetic'").optional(),
      allowPii: z.boolean('allowPii deve ser true ou false').optional(),
      // IMPL-063/IMPL-115 (left#4): antes só o RunConfig cru e as flags
      // (`--semantic-dedup`, `--judge-cascade`) os expressavam.
      scenarioDedup: z
        .object(
          {
            semantic: z.boolean('deve ser boolean').optional(),
            embedModelId: z.string('deve ser texto').min(1, 'não pode ser vazio').optional(),
            cosineThreshold: z.number('deve ser número').min(0.5, 'mínimo 0.5').max(1, 'máximo 1').optional(),
            echoThreshold: z.number('deve ser número').min(0.5, 'mínimo 0.5').max(1, 'máximo 1').optional(),
          },
          'scenarioDedup deve ser um objeto',
        )
        .optional(),
      judgeCascade: z
        .object(
          {
            cheap: z
              .array(z.string('ids de juiz devem ser texto').min(1, 'id de juiz não pode ser vazio'), 'deve ser uma lista de ids de modelo')
              .length(2, 'informe exatamente 2 juízes baratos'),
            strong: z.string('obrigatório').min(1, 'obrigatório'),
          },
          'judgeCascade deve ser { cheap: [2 ids], strong }',
        )
        .optional(),
    },
    'O arquivo deve ser um objeto de configuração',
  )
  .superRefine((cfg, ctx) => {
    const { mode, models, variation } = cfg;

    // IMPL-115: o forte não pode ser um dos baratos (nem os baratos iguais).
    if (cfg.judgeCascade && new Set([...cfg.judgeCascade.cheap, cfg.judgeCascade.strong]).size !== 3) {
      ctx.addIssue({
        code: 'custom',
        path: ['judgeCascade'],
        message: 'os 2 baratos e o forte precisam ser modelos distintos',
      });
    }

    // Rótulo esperado curto sem `labelSet` = erro de config (IMPL-003,
    // R-03b:DEC-4): sem o conjunto de rótulos o verificador estrito não
    // reconhece a resposta que lista/hesita entre rótulos. Fica aqui (e não no
    // item do array) para a mensagem sair nomeando o cenário, não o union.
    if (Array.isArray(cfg.scenarios)) {
      for (const { index, message } of stageLabelIssues(cfg.scenarios)) {
        ctx.addIssue({ code: 'custom', path: ['scenarios', index, 'labelSet'], message });
      }
    }

    // compare: o eixo de competidores é XOR — modelos distintos OU configs.
    if (mode === 'compare') {
      const temLista = (models.competitors?.length ?? 0) > 0;
      const temConfigs = (models.competitorConfigs?.length ?? 0) > 0;
      if (temLista && temConfigs) {
        ctx.addIssue({
          code: 'custom',
          path: ['models'],
          message: "compare: use 'competitors' OU 'competitorConfigs', nunca os dois",
        });
      } else if (!temLista && !temConfigs) {
        ctx.addIssue({
          code: 'custom',
          path: ['models'],
          message: "compare: informe 'competitors' (>=2) ou 'competitorConfigs' (2..12)",
        });
      }
    }

    // variation/training: o modelo sob teste é obrigatório.
    if (mode !== 'compare' && !models.contestant) {
      ctx.addIssue({
        code: 'custom',
        path: ['models', 'contestant'],
        message: mode === 'variation' ? 'obrigatório no modo variação' : 'obrigatório no modo treino',
      });
    }

    // competitorConfigs: a identidade do contestant é a TRIPLA
    // modelo+temperatura+reasoning — repetir a tripla criaria dois
    // contestants indistinguíveis no placar.
    if (models.competitorConfigs) {
      const vistas = new Set<string>();
      for (const c of models.competitorConfigs) {
        const chave = `${c.model}${c.temperature ?? ''}${c.reasoning ?? ''}`;
        if (vistas.has(chave)) {
          ctx.addIssue({
            code: 'custom',
            path: ['models', 'competitorConfigs'],
            message: `configuração duplicada para '${c.model}' (mesmo modelo, temperatura e reasoning)`,
          });
          break;
        }
        vistas.add(chave);
      }
    }

    if (variation) {
      // Otimização desligada => as variantes vêm verbatim do arquivo (mínimo 2).
      if (variation.optimize === false && (variation.manualVariants?.length ?? 0) < 2) {
        ctx.addIssue({
          code: 'custom',
          path: ['variation', 'manualVariants'],
          message: 'com optimize desligado, informe ao menos 2 variantes manuais',
        });
      }
      // Id de técnica desconhecido é ERRO (citando o id) — ignorar em silêncio
      // daria a falsa impressão de que a técnica foi aplicada.
      for (const id of variation.techniques ?? []) {
        if (!getTechnique(id)) {
          ctx.addIssue({
            code: 'custom',
            path: ['variation', 'techniques'],
            message: `técnica desconhecida: '${id}'`,
          });
        }
      }
    }
    // Multi-prompt (F2/P0.4): a MESMA regra do runConfigSchema — grupo com >1
    // prompt exige promptId, e o id precisa existir no grupo. Sem ela a SPA
    // aceitava o arquivo e `composePrompt` descartava a variante: todo
    // contestant recebia o mesmo prompt e a run paga não media nada (IMPL-045).
    if (cfg.prompt?.group) {
      const grupo = validatePromptGroup({ prompts: cfg.prompt.group }, cfg.prompt.promptId);
      if (!grupo.ok) {
        ctx.addIssue({ code: 'custom', path: ['prompt', 'group'], message: grupo.error! });
      }
    }
  });

// Converte os issues do zod numa frase PT-BR com o caminho do campo —
// ex.: 'models.judges: informe ao menos 1 juiz' / 'cenário 2: question
// obrigatória'. Limita a 3 para não inundar a UI.
function descreverIssues(error: z.ZodError): string {
  const partes = error.issues.slice(0, 3).map((iss) => {
    const [head, idx] = iss.path;
    if (head === 'scenarios' && typeof idx === 'number') {
      return `cenário ${idx + 1}: ${iss.message}`;
    }
    const caminho = iss.path.map(String).join('.');
    return caminho ? `${caminho}: ${iss.message}` : iss.message;
  });
  const restantes = error.issues.length - partes.length;
  return restantes > 0 ? `${partes.join('; ')} (+${restantes} erros)` : partes.join('; ');
}

/**
 * Valida um JSON lido de arquivo como ArenaConfigFile. Nunca lança: qualquer
 * problema (não-objeto, format divergente, campo inválido, regra cruzada) vira
 * `{ ok: false, error }` com mensagem legível em PT-BR.
 */
export function parseArenaConfig(
  json: unknown,
  opts: { allowPii?: boolean } = {},
):
  | { ok: true; config: ArenaConfigFile; warnings?: string[] }
  | {
      ok: false;
      error: string;
      pii?: PiiImportCheck;
      /** `config.feature_pending` quando o arquivo traz campo reservado pela F2. */
      code?: string;
      /** Recusas de campos reservados (caminho + task dona), para o envelope do CLI. */
      pending?: PendingFeatureIssue[];
      /** D2 — recusas de teto/âncora de cenários (código estável + ids). */
      stageIssues?: StageCountIssue[];
      /** D4 — recusa de `training.holdout` com os ids envolvidos (pinar/data). */
      holdoutIds?: string[];
      /** D2 — sugestão de correção para o envelope do CLI/MCP. */
      hint?: string;
    } {
  // O discriminador `format` é checado à mão ANTES do zod, para garantir a
  // mensagem exata quando o arquivo não é uma configuração (ou é de outra versão).
  const formato =
    json && typeof json === 'object' ? (json as Record<string, unknown>).format : undefined;
  if (formato !== ARENA_CONFIG_FORMAT) {
    const desc = typeof formato === 'string' && formato.trim() ? formato : 'desconhecido';
    return {
      ok: false,
      error: `Arquivo não é uma configuração do prompt-builder (formato ${desc})`,
    };
  }
  // F2: campo RESERVADO pelo roadmap recusa ANTES do zod (`config.feature_pending`,
  // exit 3), citando o caminho e a task dona. Não vai para o schema (a guarda
  // arena-form-parity exige campo do schema classificado em ARENA_FIELD_HANDLING
  // e a F2 não pode editar `web/src/arenaForm.ts`); por isso a tabela de
  // pendências é consultada aqui.
  const pending = pendingFeatureIssues(json, { dialect: 'arena' });
  if (pending.length > 0) {
    return {
      ok: false,
      error: featurePendingMessage(pending),
      code: FEATURE_PENDING_CODE,
      pending,
    };
  }
  const result = arenaConfigSchema.safeParse(json);
  if (!result.success) return { ok: false, error: descreverIssues(result.error) };
  // E2: `sampling.looks`/`spending` são do gate sequencial do treino; em
  // compare/vary ainda não há parada — recusar é melhor que engolir o campo.
  const samplingIssue = samplingConfigIssue(result.data.mode, result.data.sampling);
  if (samplingIssue) {
    return {
      ok: false,
      error: samplingIssue.message,
      code: samplingIssue.code,
      ...(samplingIssue.hint ? { hint: samplingIssue.hint } : {}),
    };
  }
  // E5 — `sampling.estimator: 'ppi'` só em compare/vary; no treino o gate usa
  // só itens com ouro (a clássica). Recusa ANTES do zod-extra para o `code`
  // estável (`config.estimator_training_only`, exit 3).
  const estimatorErr = estimatorIssue(result.data.mode, result.data.sampling);
  if (estimatorErr) {
    return { ok: false, error: estimatorErr.message, code: estimatorErr.code, hint: estimatorErr.hint };
  }
  // E4 — `sampling.repeats`: só em train/vary; no compare é recusado citando
  // o `repeats` (1..3) que já existe lá. Os dois juntos nunca valem.
  const repeatsIssue = samplingRepeatsConfigIssue({
    mode: result.data.mode,
    repeats: result.data.sampling?.repeats,
  });
  if (repeatsIssue) {
    return {
      ok: false,
      error: repeatsIssue.message,
      code: repeatsIssue.code,
      hint: repeatsIssue.hint,
    };
  }
  // E3: `training.candidates.perIteration` acima de 6 só com a corrida ligada
  // (portão de evidência + `sampling.looks` ≠ 'off'); sem `looks`, a corrida
  // usa `'auto'`. A faixa 1..24 é do zod; a regra semântica é a mesma do
  // RunConfig cru (`candidatesPerIterationIssue`).
  const candidatesIssue = candidatesPerIterationIssue(
    result.data.mode,
    result.data.training?.candidates,
    result.data.sampling,
  );
  if (candidatesIssue) {
    return {
      ok: false,
      error: candidatesIssue.message,
      code: candidatesIssue.code,
      ...(candidatesIssue.hint ? { hint: candidatesIssue.hint } : {}),
    };
  }
  // D4 — `training.holdout`: só no treino; pinned/by:'date' exigem cenários com
  // id/data (biblioteca adia a checagem para `resolveArenaLibrary`).
  const holdoutIssue = holdoutArenaIssue(result.data);
  if (holdoutIssue) {
    return {
      ok: false,
      error: holdoutIssue.message,
      code: holdoutIssue.code,
      ...(holdoutIssue.ids.length ? { holdoutIds: holdoutIssue.ids } : {}),
    };
  }
  // LGPD (IMPL-042): dado pessoal de aparência real BLOQUEIA a importação com
  // aviso nomeando o campo — nunca corrige em silêncio. `allowPii` = o usuário
  // revisou e confirmou (os identificadores seguem pseudonimizados no envio).
  if (!opts.allowPii && result.data.allowPii !== true) {
    const pii = checkImportPii(result.data);
    if (!pii.ok) return { ok: false, error: pii.message!, pii };
  }
  // D2 — teto por origem e âncora obrigatória acima de 50, com os ids do
  // arquivo. Vale para lista inline e `scenarios.sample`; a seleção da
  // biblioteca é checada depois de resolvida (`resolveArenaLibrary`).
  // E5 — com `sampling.estimator: 'ppi'` a âncora acima de 50 cai (itens sem
  // ouro são julgados contra gabarito de IA); os tetos continuam.
  const stageIssues = filterAnchorIssuesForPpi(
    result.data.mode,
    result.data.sampling,
    arenaStageCountIssues(result.data, {
      defaultStages: 5,
      trainingDefaultStages: TRAINING_DEFAULT_STAGES,
    }),
  );
  if (stageIssues.length > 0) {
    return {
      ok: false,
      error: stageCountMessage(stageIssues),
      code: stageIssues[0]!.code,
      stageIssues,
      ...(stageIssues[0]!.hint ? { hint: stageIssues[0]!.hint } : {}),
    };
  }
  const config = opts.allowPii ? { ...result.data, allowPii: true } : result.data;
  const warnings = deprecationWarnings(json);
  return warnings.length ? { ok: true, config, warnings } : { ok: true, config };
}

/** Aviso de `training.halving`, descontinuado no IMPL-012 (lido e ignorado, nunca erro). */
export const HALVING_DEPRECATED_WARNING =
  'training.halving foi descontinuado e será ignorado: a triagem cobrava uma run completa, ' +
  'não eliminava nenhuma variante e descartava as respostas (IMPL-012). Remova a chave do arquivo.';

/**
 * Chaves descontinuadas presentes no JSON CRU (o zod já as descartou do
 * `config`). Vazio = nada a avisar; o chamador narra os avisos (stderr no CLI).
 */
function deprecationWarnings(json: unknown): string[] {
  const training = (json as { training?: unknown }).training;
  if (training && typeof training === 'object' && 'halving' in training) {
    return [HALVING_DEPRECATED_WARNING];
  }
  return [];
}

/**
 * Resumo de 1 linha da configuração, para o banner de confirmação da UI —
 * ex.: 'treino · 3 iterações · 6 cenários (4 importados) · 2 técnicas · juiz gpt-x'.
 */
export function arenaConfigSummary(config: ArenaConfigFile): string {
  const partes: string[] = [];
  partes.push(
    config.mode === 'training' ? 'treino' : config.mode === 'variation' ? 'variação' : 'comparação',
  );

  if (config.mode === 'training') {
    // iterations ausente => default 3 (aplicado pela UI).
    const n = config.training?.iterations ?? 3;
    partes.push(`${n} ${n === 1 ? 'iteração' : 'iterações'}`);
  }
  if (config.mode === 'compare') {
    partes.push(
      config.models.competitorConfigs
        ? `${config.models.competitorConfigs.length} configs`
        : `${config.models.competitors?.length ?? 0} modelos`,
    );
  }

  // Cenários: total pedido (stages) + quantos vêm pinados do arquivo, ou a
  // referência à biblioteca (F1) quando o config aponta um banco curado.
  const pinados = Array.isArray(config.scenarios) ? config.scenarios.length : 0;
  const lib = !Array.isArray(config.scenarios) && config.scenarios ? config.scenarios : undefined;
  if (lib) {
    const detalhes = [
      ...(lib.ids?.length ? [`${lib.ids.length} selecionados`] : []),
      ...(lib.sample?.size ? [`amostra ${lib.sample.size}`] : []),
    ];
    partes.push(`cenários da biblioteca "${lib.profile}"${detalhes.length ? ` (${detalhes.join(', ')})` : ''}`);
  } else if (config.stages && pinados) partes.push(`${config.stages} cenários (${pinados} importados)`);
  else if (config.stages) partes.push(`${config.stages} cenários`);
  else if (pinados) partes.push(`${pinados} ${pinados === 1 ? 'cenário importado' : 'cenários importados'}`);

  if (config.mode !== 'compare' && config.variation?.optimize === false) {
    const n = config.variation.manualVariants?.length ?? 0;
    partes.push(`${n} ${n === 1 ? 'variante manual' : 'variantes manuais'}`);
  } else {
    const tecnicas = config.variation?.techniques?.length ?? 0;
    if (tecnicas) partes.push(`${tecnicas} ${tecnicas === 1 ? 'técnica' : 'técnicas'}`);
  }

  const juizes = config.models.judges;
  partes.push(juizes.length === 1 ? `juiz ${juizes[0]}` : `${juizes.length} juízes`);
  return partes.join(' · ');
}

// ----------------------------------------------------------------------------
// Modo agente — schema zod + parse do `arena-agent-config@1`
// ----------------------------------------------------------------------------

// `limits` do agente: `maxCostUsd` obrigatório por construção.
const agentLimitsSchema = z
  .object(
    {
      maxTurns: z.number('deve ser número inteiro').int('deve ser número inteiro').positive('deve ser maior que zero').optional(),
      maxCostUsd: z.number('obrigatório').positive('deve ser maior que zero'),
      timeoutMs: z.number('deve ser número inteiro').int('deve ser número inteiro').positive('deve ser maior que zero').optional(),
      maxOutputBytes: z.number('deve ser número inteiro').int('deve ser número inteiro').positive('deve ser maior que zero').optional(),
      maxDiffBytes: z.number('deve ser número inteiro').int('deve ser número inteiro').positive('deve ser maior que zero').optional(),
    },
    'agent.limits deve ser um objeto com maxCostUsd obrigatório',
  );

/** Um check do arquivo (`verify[]`/`regression[]`) — mesmas regras nos dois. */
function agentCheckSchema(campo: 'verify' | 'regression') {
  return z.object(
    {
      label: z.string('label deve ser texto').optional(),
      cmd: z.string('cmd obrigatório').min(1, 'cmd obrigatório'),
      expectExit: z.number('deve ser número inteiro').int('deve ser número inteiro').optional(),
      timeoutMs: z.number('deve ser número inteiro').int('deve ser número inteiro').positive('deve ser maior que zero').optional(),
      weight: z.number('deve ser número').positive('deve ser maior que zero').optional(),
      // IMPL-039: F2P (default) × P2P (regressão: quebrar = falha).
      kind: z
        .enum(['fail_to_pass', 'pass_to_pass'], 'kind deve ser "fail_to_pass" ou "pass_to_pass"')
        .optional(),
      // IMPL-098: check crítico (a validação da tarefa o trata como barreira).
      critical: z.boolean('critical deve ser boolean').optional(),
    },
    `cada ${campo} deve ser { cmd }`,
  );
}

const agentTaskSchema = z
  .object(
    {
      repo: z
        .object(
          {
            kind: z.literal('git'),
            url: z.string('url deve ser texto').min(1, 'url não pode ser vazia').optional(),
            path: z.string('path deve ser texto').min(1, 'path não pode ser vazio').optional(),
            ref: z.string('ref obrigatório').min(1, 'ref obrigatório'),
            shallow: z.boolean('shallow deve ser boolean').optional(),
          },
          'repo deve ser um objeto { kind: "git" }',
        )
        .optional(),
      setup: z
        .array(
          z.object(
            {
              cmd: z.string('cmd obrigatório').min(1, 'cmd obrigatório'),
              timeoutMs: z.number('deve ser número inteiro').int('deve ser número inteiro').positive('deve ser maior que zero').optional(),
            },
            'cada setup deve ser { cmd }',
          ),
          'setup deve ser uma lista',
        )
        .optional(),
      files: z
        .array(
          z.object(
            {
              path: z.string('path obrigatório').min(1, 'path obrigatório'),
              content: z.string('content deve ser texto'),
            },
            'cada arquivo deve ser { path, content }',
          ),
          'files deve ser uma lista',
        )
        .optional(),
      verify: z.array(agentCheckSchema('verify'), 'verify deve ser uma lista').optional(),
      // --- IMPL-098 (arena-agent-config@2) — aditivos, opcionais na run ------
      // regression[]: PASS_TO_PASS (a run os roda como `pass_to_pass`).
      regression: z.array(agentCheckSchema('regression'), 'regression deve ser uma lista').optional(),
      // solution: só a validação (`agents task validate`) a exige.
      solution: agentTaskSolutionSchema.optional(),
      // testsDir: relativo ao arquivo e contido nele (o CLI resolve p/ absoluto).
      testsDir: z
        .string('testsDir deve ser texto')
        .min(1, 'testsDir não pode ser vazio')
        .superRefine((v, ctx) => {
          const problema = testsDirProblem(v);
          if (problema) ctx.addIssue({ code: 'custom', message: `testsDir ${problema}` });
        })
        .optional(),
      // env: digest pinado; `path` relativo é REJEITADO (reprodutibilidade).
      env: agentTaskEnvSchema.optional(),
      metadata: agentTaskMetadataSchema.optional(),
      forbiddenPaths: z.array(z.string('caminho deve ser texto'), 'deve ser uma lista de caminhos').optional(),
      // IMPL-039: rebuild de dependências do lockfile do seed antes do verify[].
      rebuild: z
        .object(
          {
            cmd: z.string('cmd deve ser texto').min(1, 'cmd não pode ser vazio').optional(),
            lockfiles: z.array(z.string('caminho deve ser texto'), 'lockfiles deve ser uma lista').optional(),
            protect: z.array(z.string('caminho deve ser texto'), 'protect deve ser uma lista').optional(),
            timeoutMs: z.number('deve ser número inteiro').int('deve ser número inteiro').positive('deve ser maior que zero').optional(),
          },
          'rebuild deve ser um objeto',
        )
        .optional(),
      detectors: z.enum(['off', 'warn', 'fail'], 'detectors deve ser "off", "warn" ou "fail"').optional(),
      contextFiles: z.boolean('contextFiles deve ser boolean').optional(),
      limits: agentLimitsSchema.optional(),
    },
    'agentTask deve ser um objeto',
  );

const agentConfigSchema = z
  .object(
    {
      executor: z.literal('pi'),
      executorVersion: z.string('executorVersion obrigatório').min(1, 'executorVersion obrigatório'),
      install: z.enum(['system', 'isolated'], "deve ser 'system' ou 'isolated'").optional(),
      provider: z.string('provider deve ser texto').min(1, 'provider não pode ser vazio').optional(),
      promptMode: z.enum(['replace', 'append', 'none'], "deve ser 'replace', 'append' ou 'none'").optional(),
      thinking: reasoningLevelSchema.optional(),
      tools: z.array(z.string('ferramenta deve ser texto'), 'deve ser uma lista de ferramentas').optional(),
      repetitions: z
        .number('deve ser número inteiro')
        .int('deve ser número inteiro')
        .min(1, 'mínimo 1')
        .max(10, 'máximo 10')
        .optional(),
      maxParallel: z
        .number('deve ser número inteiro')
        .int('deve ser número inteiro')
        .min(1, 'mínimo 1')
        .max(32, 'máximo 32')
        .optional(),
      limits: agentLimitsSchema,
      isolation: z
        .object(
          {
            kind: z.enum(['worktree', 'clone', 'container'], "deve ser 'worktree', 'clone' ou 'container'").optional(),
            keepWorkspace: z.boolean('keepWorkspace deve ser boolean').optional(),
            image: z.string('image deve ser texto').optional(),
            // Runtime OCI opt-in (gVisor = 'runsc'); mesmo formato que o daemon
            // registra (RUNTIME_NAME_RE em src/agent/container.ts).
            runtime: z
              .string('runtime deve ser texto')
              .regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/, 'runtime deve ser um nome de runtime Docker (ex.: runsc)')
              .optional(),
          },
          'isolation deve ser um objeto',
        )
        .optional(),
    },
    'agent deve ser um objeto',
  );

const agentScenarioSchema = z
  .object(
    {
      question: z.string('question obrigatória').min(1, 'question obrigatória'),
      productContext: z.string('productContext deve ser texto').optional(),
      rubric: z.string('rubric deve ser texto').optional(),
      agentTask: agentTaskSchema.optional(),
      limits: agentLimitsSchema.optional(),
    },
    'cada cenário deve ser um objeto',
  );

const arenaAgentConfigSchema = z
  .object(
    {
      format: z.enum(ARENA_AGENT_CONFIG_FORMATS),
      mode: z.enum(['compare', 'variation', 'training'], "deve ser 'compare', 'variation' ou 'training'"),
      theme: z.string('obrigatório').min(1, 'obrigatório'),
      scenarioBrief: z.string('deve ser texto').max(4000, 'não pode passar de 4000 caracteres').optional(),
      agent: agentConfigSchema,
      models: z
        .object(
          {
            datagen: z.string('obrigatório').min(1, 'obrigatório'),
            judges: z
              .array(z.string('ids de juiz devem ser texto').min(1, 'id de juiz não pode ser vazio'), 'deve ser uma lista de ids de modelo')
              .min(1, 'informe ao menos 1 juiz'),
            reference: z.string('deve ser texto').min(1, 'não pode ser vazio').optional(),
            competitors: z
              .array(z.string('id de competidor não pode ser vazio').min(1, 'id de competidor não pode ser vazio'), 'deve ser uma lista de ids de modelo')
              .min(2, 'informe ao menos 2 competidores'),
          },
          'models deve ser um objeto',
        ),
      scenarios: z.array(agentScenarioSchema, 'deve ser uma lista de cenários').min(1, 'informe ao menos 1 cenário'),
      judging: z
        .object(
          {
            reference: z.boolean('deve ser boolean').optional(),
            passes: z.union([z.literal(1), z.literal(2)], 'deve ser 1 ou 2').optional(),
            dossierTokens: z
              .number('deve ser número inteiro')
              .int('deve ser número inteiro')
              .min(1000, 'mínimo 1000')
              .max(200000, 'máximo 200000')
              .optional(),
            // Juiz de decisão (default): motor de julgamento das etapas de chat.
            engine: z.enum(JUDGE_ENGINES, { error: (iss) => judgeEngineValueMessage(iss.input) }).optional(),
            decision: z
              .object(
                {
                  model: z.string('deve ser texto').min(1, 'não pode ser vazio').optional(),
                  autoBand: z.number('deve ser número').min(0, 'mínimo 0').max(1, 'máximo 1').optional(),
                  hitlBand: z.number('deve ser número').min(0, 'mínimo 0').max(1, 'máximo 1').optional(),
                  rubricQuestions: z.boolean('deve ser boolean').optional(),
                  // J6: júri de 2 a 5 modelos de decisão + agregação.
                  panel: juryPanelSchema.optional(),
                  aggregation: juryAggregationSchema.optional(),
                  // J3: definição versionada do juiz (objeto judge-spec@1 ou
                  // nome embutido; `{ path }` é lido pelo CLI, não pelo loader do agente).
                  spec: judgeSpecRefRunSchema.optional(),
                  // J7: política de bandas — objeto inline (o loader do agente
                  // não lê arquivo; `{ path }` é resolvido pelo CLI).
                  policy: judgePolicyRefRunSchema.optional(),
                  // J8: sombra do juiz (auditoria contínua; mesma forma do arena).
                  shadow: z
                    .enum(['off', 'judge-only', 'pipeline'], "deve ser 'off', 'judge-only' ou 'pipeline'")
                    .optional(),
                  shadowRate: z
                    .number('deve ser número')
                    .min(0, 'mínimo 0')
                    .max(1, 'máximo 1')
                    .optional(),
                },
                'judging.decision deve ser um objeto',
              )
              .optional(),
          },
          'judging deve ser um objeto',
        )
        .optional(),
      duels: z.boolean('deve ser boolean').optional(),
      repeats: z.union([z.literal(1), z.literal(2), z.literal(3)], 'deve ser 1, 2 ou 3').optional(),
      finalists: z
        .number('deve ser número inteiro')
        .int('deve ser número inteiro')
        .min(0, 'mínimo 0')
        .max(12, 'máximo 12')
        .optional(),
    },
    'O arquivo deve ser um objeto de configuração de agente',
  );

/**
 * Valida um JSON lido de arquivo como ArenaAgentConfigFile (`arena-agent-config@1`
 * ou `@2` — IMPL-098: o @1 continua legível). Nunca lança. Valida o `format`
 * ANTES do zod, para a mensagem exata de "não é uma configuração" quando o
 * arquivo é outro (ou de outra versão).
 */
export function parseArenaAgentConfig(
  json: unknown,
): { ok: true; config: ArenaAgentConfigFile } | { ok: false; error: string } {
  const formato =
    json && typeof json === 'object' ? (json as Record<string, unknown>).format : undefined;
  if (!isArenaAgentConfigFormat(formato)) {
    const desc = typeof formato === 'string' && formato.trim() ? formato : 'desconhecido';
    return {
      ok: false,
      error: `Arquivo não é uma configuração do prompt-builder (formato ${desc})`,
    };
  }
  const result = arenaAgentConfigSchema.safeParse(json);
  if (!result.success) return { ok: false, error: descreverIssues(result.error)  };
  return { ok: true, config: result.data };
}
