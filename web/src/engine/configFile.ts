// Arquivo de CONFIGURAÇÃO do assistente Nova Run (formato 'arena-config@1'): um
// JSON gerado por uma IA externa que o usuário importa na UI para preencher TUDO
// de uma vez (modo, modelos, effort, cenários pinados, prompt, toggles).
//
// CLIENT-ONLY de propósito: o arquivo espelha o ESTADO DO ASSISTENTE (NewRun) —
// é a própria UI que o traduz para RunConfig; ele nunca vai ao backend (no modo
// SPA estática sequer há backend). Por isso mora em web/src/engine, e não em src/.
//
// A validação (zod) NUNCA lança exceção: qualquer problema vira uma mensagem de
// erro em PT-BR legível, para a UI exibir num banner sem derrubar nada.

import { z } from 'zod';
import { checkImportPii, type PiiImportCheck } from '../../../src/engine/pii.js';
import { getTechnique } from './techniques';
import { stageLabelIssues } from '../../../src/engine/groundTruth.js';
import { validatePromptGroup } from '../../../src/engine/promptGroup.js';
import type { ReasoningLevel } from './types';
// Schema/tipo de `contracts` são FONTE ÚNICA (src/engine/contracts.ts): o
// mesmo nos dois configFile e na API — um campo novo não some em silêncio aqui.
import { promptContractsSchema } from '../../../src/engine/contracts.js';
// Motor do juiz (nomes + recusa do `jev` removido): fonte única em src/engine/judgeEngine.ts.
import { JUDGE_ENGINES, judgeEngineValueMessage } from '../../../src/engine/judgeEngine.js';
// J6 — júri de modelos de decisão: schema único do painel/agregação (fonte
// única em src/engine/judgeJury.ts, o mesmo dos parsers do Node).
import { juryAggregationSchema, juryPanelSchema } from '../../../src/engine/judgeJury.js';
// J3 — definição versionada do juiz: schema de referência do módulo puro
// (aceita nome embutido, `{ path }` e objeto inline; a SPA aplica só o objeto).
import { judgePolicyRefArenaSchema, judgeSpecRefArenaSchema } from '../../../src/engine/judgeSpec/index.js';
// D2/W1 — teto por origem/coerência, amostragem da biblioteca e limite da aba:
// fonte única em src/engine/stageCount.ts. Acima de `SPA_STAGE_COUNT_MAX` (200,
// medido na W1) o config continua válido para o CLI; o formulário recomenda o
// terminal e o motor do navegador recusa antes de qualquer chamada.
import {
  MAX_SCENARIOS_MAX,
  MAX_SCENARIOS_MIN,
  SCENARIO_COUNT_ABSOLUTE_MAX,
  SCENARIO_SAMPLE_SIZE_MAX,
  SCENARIO_SAMPLE_SIZE_MIN,
  SPA_STAGE_COUNT_MAX,
  arenaStageCountIssues,
  arenaScenarioPlan,
  stageCountMessage,
  spaStageLimitMessage,
} from '../../../src/engine/stageCount.js';
import {
  CANDIDATES_PER_ITERATION,
  TRAINING_DEFAULT_STAGES,
  candidatesPerIterationIssue,
} from '../../../src/engine/trainingPolicy.js';
// E2 — paradas pré-registradas (`sampling.looks`/`spending`): schema e recusa
// de modo única em src/engine/training/sequentialPolicy.ts (mesma do Node).
import {
  looksSchema,
  samplingConfigIssue,
  spendingSchema,
} from '../../../src/engine/training/sequentialPolicy.js';
// E4 — `sampling.repeats`: schema e recusa compare/agente únicos em
// src/engine/repeats.ts (mesma do Node).
import { samplingRepeatsConfigIssue, samplingRepeatsSchema } from '../../../src/engine/repeats.js';
// E1 — perfil de rigor e ganho-alvo (`rigor`, `sampling.targetDeltaPp`).
import { rigorProfileSchema, targetDeltaPpSchema } from '../../../src/engine/rigor.js';
// D4 — holdout pinado/por data: validação pura em src/engine/holdoutPlan.ts.
import { holdoutArenaIssue } from './holdoutPlan';
// E5 — ouro parcial (PPI++): `sampling.estimator` (compare/vary; train recusa)
// e a isenção da âncora acima de 50 SÓ com `ppi` (mesma fonte do Node).
import { estimatorIssue, filterAnchorIssuesForPpi } from '../../../src/engine/ppi.js';
import type { PromptContracts } from '../../../src/engine/contracts.js';
import {
  FEATURE_PENDING_CODE,
  featurePendingMessage,
  pendingFeatureIssues,
  type PendingFeatureIssue,
} from './featureGate';
import type {
  HoldoutPlanConfig,
  JudgePolicyRef,
  JudgeSpecRef,
  RigorProfile,
  SamplingConfig,
  ScenarioSampleConfig,
  TrainingCandidatesConfig,
} from './types';

/** Valor do campo `format` — versão do contrato do arquivo de configuração. */
export const ARENA_CONFIG_FORMAT = 'arena-config@1';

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
   * Rotulo esperado (ground-truth, F1/P0.5): veredito deterministico sem juiz
   * LLM. `string` | alternativas | par campo->valor (resposta JSON).
   */
  expected?: string | string[] | Record<string, string | number | boolean>;
  /**
   * TODOS os rótulos válidos do cenário (IMPL-003). Obrigatório quando
   * `expected` é rótulo curto (≤5 palavras) — sem ele o arquivo é recusado.
   */
  labelSet?: string[];
}

/**
 * Referencia a BIBLIOTECA de cenarios persistente (F1/P0.1). Resolucao com fs
 * vive no CLI (`pb library`); a SPA aceita o campo mas usa `scenarios: [...]`.
 */
export interface ArenaConfigLibraryRef {
  from: 'library';
  profile: string;
  ids?: string[];
  /** Amostragem determinística da biblioteca (`scenarios.sample`, D2). */
  sample?: ScenarioSampleConfig;
}

/** Contratos never-break do prompt base (F2/P0.3) — perfil do prompt. IMPL-011: + judgeDiff/canaries (3 camadas). */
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
  /** Nº de cenários (1..5000; acima de `SPA_STAGE_COUNT_MAX` a SPA recomenda o terminal). */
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
    /** Pool Pareto (F4.1): >1 = populacao de prompts em vez do campeao único. */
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
     * `llm` (painel puro). Espelho de src/configFile.ts.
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
      // ── F2: campos RESERVADOS (opcionais; recusados até a task dona liberar) ──
      /** Política de bandas calibradas (J7). */
      policy?: JudgePolicyRef;
      /** Sombra do juiz (J8). */
      shadow?: 'off' | 'judge-only' | 'pipeline';
      /** Fração de células na sombra, 0..1 (J8). */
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
    // D2: amostragem determinística da biblioteca (resolvida pelo CLI).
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
// P4 liberou `allocation` ('rotation' default | 'adaptive') e `techniqueStats`
// ({ path }, estado opcional entre sessões por chave modelo+perfil).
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

// Exportado para a guarda de paridade schema × formulário (web/src/arenaForm.ts,
// IMPL-045): a lista de campos sai do PRÓPRIO schema, não de uma cópia à mão.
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
      rigor: rigorProfileSchema.optional(),
      // D2: teto de cenários ancorados (51..5000). Acima do limite da aba a
      // SPA aceita o arquivo e recomenda o terminal (W1).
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
                  // J3: nome embutido, `{ path }` (lido pelo CLI) ou objeto judge-spec@1.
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
      /** Recusas de campos reservados (caminho + task dona). */
      pending?: PendingFeatureIssue[];
      /** Recusa D2 de contagem/âncora (`config.synthetic_stage_cap`, `config.scenarios_not_anchored`, `config.scenarios_cap`). */
      /** D4 — recusa de `training.holdout` com os ids envolvidos (pinar/data). */
      holdoutIds?: string[];
      /** E2 — sugestão de correção para o envelope do CLI/MCP. */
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
  // F2: campo RESERVADO recusa ANTES do zod (`config.feature_pending`), citando
  // caminho e task dona — espelho de src/configFile.ts (fonte única do gate).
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
  // E5 — `sampling.estimator: 'ppi'` só em compare/vary (no treino o gate usa
  // só itens com ouro). Mesmo `code` do CLI (`config.estimator_training_only`).
  const estimatorErr = estimatorIssue(result.data.mode, result.data.sampling);
  if (estimatorErr) {
    return { ok: false, error: estimatorErr.message, code: estimatorErr.code, hint: estimatorErr.hint };
  }
  // E4 — `sampling.repeats` em compare é recusado citando o `repeats` do
  // compare; train/vary aceitam (1..5 | 'auto').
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
  // (portão de evidência + `sampling.looks` ≠ 'off'); mesma regra do Node.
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
  // id/data (biblioteca adia a checagem para o CLI).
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
  // D2/W1 — teto por origem e âncora pela FONTE ÚNICA (`src/engine/stageCount.ts`):
  // sintético para em 50 (`config.synthetic_stage_cap`); lista inline/biblioteca
  // ancorada até `sampling.maxScenarios` (absoluto 5.000) e, acima de 50, todo
  // cenário precisa de âncora (`config.scenarios_not_anchored`). São as MESMAS
  // recusas do CLI — o arquivo que o formulário recusa o terminal também recusa.
  const plano = arenaScenarioPlan(result.data, {
    defaultStages: 5,
    trainingDefaultStages: TRAINING_DEFAULT_STAGES,
  });
  // E5 — com `sampling.estimator: 'ppi'` a âncora acima de 50 cai (os itens
  // sem ouro são julgados contra gabarito de IA); os tetos continuam.
  const issues = filterAnchorIssuesForPpi(
    result.data.mode,
    result.data.sampling,
    arenaStageCountIssues(result.data, {
      defaultStages: 5,
      trainingDefaultStages: TRAINING_DEFAULT_STAGES,
    }),
  );
  if (issues.length > 0) {
    return { ok: false, error: stageCountMessage(issues), code: issues[0]!.code };
  }
  const config = opts.allowPii ? { ...result.data, allowPii: true } : result.data;
  const warnings = deprecationWarnings(json);
  // W1 — passou do limite da aba (200 cenários, medido): o config é ACEITO no
  // formulário (que mostra a recomendação do terminal com comando + config
  // exportado); a recusa efetiva é do motor do navegador, antes de qualquer
  // chamada. O aviso já leva o comando do terminal.
  if (plano.count > SPA_STAGE_COUNT_MAX) {
    warnings.push(spaStageLimitMessage(plano.count, { mode: result.data.mode }));
  }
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
    partes.push(`cenários da biblioteca "${lib.profile}"${lib.ids?.length ? ` (${lib.ids.length} selecionados)` : ''}`);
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
