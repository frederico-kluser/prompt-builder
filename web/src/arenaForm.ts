// Paridade arena-config@1 × formulário Nova Run (IMPL-045, R-11b:REC-4).
//
// Antes, `applyArenaConfig` (NewRun.tsx) validava o arquivo inteiro mas só
// restaurava parte dele: `repeats`, `training.reflection/paretoPool/halving` e
// `prompt.group/promptId` passavam pela validação e SUMIAM sem aviso — a run
// rodava com uma config diferente da importada (nota/custo mudavam sem sinal).
//
// Este módulo PURO (sem React) é a fonte única da tradução nos dois sentidos:
//   • `applyArenaConfigToForm` — arquivo → estado do formulário, devolvendo um
//     aviso NOMEANDO cada campo que não entra na run (não aplicável ao modo,
//     ignorado na SPA, descontinuado, desconhecido, ajustado ou em conflito);
//   • `exportArenaConfig` — estado → arquivo (botão "Exportar JSON");
//   • `ARENA_FIELD_HANDLING` — TODO campo do schema é `ui` (tem controle) ou
//     `json-only` (lista visível "só pelo arquivo"). `test/arena-form-parity`
//     deriva a lista de campos do próprio zod e falha se algum ficar de fora.

import {
  ARENA_CONFIG_FORMAT,
  arenaConfigSchema,
  type ArenaConfigFile,
  type ArenaConfigLibraryRef,
  type ArenaConfigScenario,
} from './engine/configFile';
import { AREA_LIVRE, type PiiMode } from './lgpd';
import { HOLDOUT_RATIO_DEFAULT } from './engine/holdout';
import { GATE_ALPHA } from './engine/rank';
import { SCENARIO_COUNT_ABSOLUTE_MAX, STAGE_COUNT_MAX } from '../../src/engine/stageCount.js';
import {
  minAchievableGateP,
  minPairsForPromotion,
  selectionScenariosFor,
  TRAINING_DEFAULT_STAGES as ENGINE_TRAINING_DEFAULT_STAGES,
  TRAINING_MIN_STAGES_RECOMMENDED,
} from '../../src/engine/trainingPolicy.js';
import type {
  HoldoutPlanConfig,
  JudgePolicyRef,
  JudgeSpecRef,
  ManualVariant,
  PromptContracts,
  ReasoningLevel,
  RigorProfile,
  RunConfig,
  RunMode,
  ScenarioPack,
  StageSpec,
} from './api';
import { juryPanelIssues } from './engine/judgeJury';
import { validatePromptGroup, type PromptGroup } from '../../src/engine/promptGroup.js';
import type { ModelTuning } from './components/ModelSelector';

// Defaults da Nova Run — fonte única (o NewRun inicializa o estado daqui).
//
// MODELOS PREFERIDOS DO DONO (2026-09-27): cada papel tem a sua LISTA por
// ordem de preferência; o default é o início da lista (juízes = 2 primeiros,
// compare = os 3 competidores, papéis de 1 só modelo = o 1º). Os seletores
// continuam livres — isto é só o que vem pré-escolhido.
export const PREFERRED_JUDGES = [
  'google/gemini-3.8-flash',
  'meta/muse-spark-1.3',
  'xiaomi/mimo-v2.6-pro',
  'z-ai/glm-5.3-flash',
  'deepseek/deepseek-v4.1-flash',
];
export const PREFERRED_DATAGENS = ['xiaomi/mimo-v2.6-pro', 'z-ai/glm-5.3-flash', 'deepseek/deepseek-v4.1-flash'];
export const PREFERRED_COMPETITORS = ['deepseek/deepseek-v4.1-flash', 'z-ai/glm-5.3-flash', 'xiaomi/mimo-v2.6-pro'];
export const PREFERRED_CONTESTANTS = ['xiaomi/mimo-v2.6-pro', 'deepseek/deepseek-v4.1-flash', 'z-ai/glm-5.3-flash'];

/** Juízes default = os 2 primeiros da lista (painel de maioria simples). */
export const DEFAULT_JUDGES = PREFERRED_JUDGES.slice(0, 2);
/** Competidores do compare = os 3 da lista. */
export const DEFAULT_COMPETITORS = [...PREFERRED_COMPETITORS];
/** Modelo sob teste (variation/training) = o 1º da lista. */
export const DEFAULT_CONTESTANT = PREFERRED_CONTESTANTS[0];
/**
 * Gerador de cenários: nos modos de prompt, o 1º da lista de gerador (pode ser
 * o próprio modelo sob teste — não há conflito). No COMPARE o gerador não pode
 * ser competidor (`runConfigSchema`) e os 3 da lista são exatamente os 3
 * competidores, então cai no 1º livre do universo preferido (decisão do dono
 * 2026-09-27): `meta/muse-spark-1.3`.
 */
export const DEFAULT_DATAGEN = PREFERRED_DATAGENS[0];
export const DEFAULT_DATAGEN_COMPARE = 'meta/muse-spark-1.3';
export const DEFAULT_TECHNIQUES = ['persona', 'cot', 'constraints', 'format'];
export const DEFAULT_THEME =
  'Assistente virtual de uma clínica de diagnósticos que orienta os pacientes no preparo para exames médicos e ' +
  'laboratoriais: tempo de jejum, suspensão de medicamentos, ingestão de água, restrições alimentares, preparo ' +
  'intestinal, documentos necessários, horários de coleta e reagendamento. As respostas devem ser claras, objetivas ' +
  'e seguras, orientando a confirmar com a clínica ou com o médico quando a dúvida envolver decisão clínica.';
export const DEFAULT_MAX_OUTPUT_TOKENS = 500;
/** Nº de finalistas que disputam os duelos no fim (0 = sem finais). */
export const DEFAULT_FINALISTS = 3;

/** Faixas dos inputs da tela (min/max nativos): fora delas o submit morre calado. */
const LIMITS_RANGE = {
  maxOutputTokens: { min: 50, max: Infinity },
  timeoutMs: { min: 1000, max: 300000 },
  concurrency: { min: 1, max: 32 },
} as const;

// Linha do editor de configs do compare-llms. A identidade do concorrente é a
// TRIPLA modelo+temperatura+reasoning. temperature como texto: '' = padrão.
export interface ConfigRow {
  modelId: string;
  temperature: string;
  reasoningLevel: '' | ReasoningLevel;
}

/** Recorte do estado da Nova Run que o arena-config descreve (sem React). */
export interface ArenaFormState {
  mode: RunMode;
  theme: string;
  scenarioBrief: string;
  /**
   * IMPL-056: idiomas do datagen como TEXTO da tela ("pt-BR, en"); '' = só
   * pt-BR (o default do motor). `parseLanguages` valida e vira `languages`.
   */
  languages: string;
  stages: number;
  pack: ScenarioPack | null;
  customStages: StageSpec[] | null;
  basePrompt: string;
  taskDescription: string;
  promptImported: boolean;
  datagen: string[];
  judge: string[];
  referenceModel: string[];
  contestantModel: string[];
  competitors: string[];
  compareAxis: 'models' | 'configs';
  competitorConfigs: ConfigRow[];
  rewriterModel: string[];
  tuning: Record<string, ModelTuning>;
  optimize: boolean;
  techniques: string[];
  manualVariants: ManualVariant[];
  iterations: number;
  /** IMPL-002: '' = margem AUTOMÁTICA (max(1; 50/n), resolvida no gate); número = fixa. */
  minGain: string;
  holdoutRatio: number;
  feedbackDriven: boolean;
  duelsOn: boolean;
  finalists: number;
  twoPassJudge: boolean;
  /**
   * Motor do juiz (Juízes › Motor do juiz): `decision` (DEFAULT — modelo de
   * decisão tipada, com cascata para o painel LLM) ou `llm` (painel puro).
   */
  judgeEngine: 'decision' | 'llm';
  /**
   * Config do juiz de decisão (`judging.decision`): modelo de decisão + bandas.
   * `null` = defaults do motor (`liquid/d1.3-ultra`, auto 0,90 / hitl 0,50).
   */
  decisionJudge:
    | {
        model?: string;
        autoBand?: number;
        hitlBand?: number;
        rubricQuestions?: boolean;
        spec?: JudgeSpecRef;
        /** J7: política de bandas inline (o `{ path }` é do CLI). */
        policy?: JudgePolicyRef;
        /** J6/W2: júri de 2–5 snapshots (o 1º é o principal) e a agregação. */
        panel?: string[];
        aggregation?: 'unanimous' | 'majority';
        /** J8: sombra do juiz (`off` default | `judge-only` | `pipeline`) e taxa 0–1. */
        shadow?: 'off' | 'judge-only' | 'pipeline';
        shadowRate?: number;
      }
    | null;
  maxOutputTokens: string;
  timeoutMs: number;
  concurrency: number;
  complianceArea: string;
  includeRessalvas: boolean;
  /** LGPD (IMPL-040): 'redact' (default) pseudonimiza; 'synthetic' recusa PII. */
  piiMode: PiiMode;
  // --- só pelo arquivo (sem controle na tela; ver ARENA_FIELD_HANDLING) ---
  /** judging.reference — null = default do modo/eixo. */
  refJudgingChoice: boolean | null;
  promptContracts?: PromptContracts;
  promptGroup?: PromptGroup;
  promptId?: string;
  repeats?: 1 | 2 | 3;
  reflection?: 'off' | 'deterministic' | 'llm';
  paretoPool?: number;
  /**
   * D2/W1 — `sampling.maxScenarios` (teto de cenários ancorados, 51..5000):
   * aplicado pelo CLI; o formulário o emite no export quando a lista ancorada
   * passa de 50 (ou quando veio do arquivo) e o recomenda acima do limite da
   * aba. `undefined` = sem teto explícito (não herda de um import anterior).
   */
  samplingMaxScenarios?: number;
  /**
   * D2/W1 — referência à biblioteca (`scenarios.from: 'library'`): a SPA não
   * tem filesystem para resolvê-la, então o formulário NÃO a executa — mostra
   * a recomendação do terminal e o export devolve a referência intacta.
   * `undefined` = sem biblioteca.
   */
  library?: ArenaConfigLibraryRef;
  /**
   * E2 — `sampling.looks` (paradas pré-registradas: lista crescente de cenários
   * de seleção | 'auto' | 'off') e `sampling.spending` ('obf' | 'pocock'), só
   * no treino. O CLI e o motor da aba aplicam; a tela ainda não tem controle —
   * round-trip pelo estado como `samplingMaxScenarios`. Ausente = sem o campo.
   */
  samplingLooks?: number[] | 'auto' | 'off';
  samplingSpending?: 'obf' | 'pocock';
  /**
   * E4 — `sampling.repeats` (1..5 | 'auto'), só em train/vary; json-only
   * aplicado (a tela não tem controle): o CLI e o motor da aba resolvem o
   * `'auto'`, e o export/import preserva o campo. O compare usa `repeats`.
   */
  samplingRepeats?: number | 'auto';
  /**
   * D4 — `training.holdout` (pinned/by:'date'/maxLooks/strict), só-JSON
   * aplicado: o CLI aplica split pinado e livro-razão; a SPA (sem filesystem)
   * usa o split de hoje e grava `pinned: false` no record. Round-trip pelo estado.
   */
  trainingHoldout?: HoldoutPlanConfig;
  /**
   * E1/W2 — `rigor` (`rapido` | `padrao` | `rigoroso` | `exaustivo`) e
   * `sampling.targetDeltaPp` (1..50): o segmentado "Rigor" das duas superfícies
   * escreve aqui; o plano é resolvido pelo motor (`src/engine/rigor.ts`) via
   * shim. `undefined` = sem perfil (a tela mostra "Rápido", comportamento de
   * hoje: o config não ganha `rigor`).
   */
  rigor?: RigorProfile;
  samplingTargetDeltaPp?: number;
}

export function defaultArenaFormState(): ArenaFormState {
  return {
    mode: 'compare',
    theme: DEFAULT_THEME,
    scenarioBrief: '',
    languages: '',
    stages: 5,
    pack: null,
    customStages: null,
    basePrompt: '',
    taskDescription: '',
    promptImported: false,
    datagen: [DEFAULT_DATAGEN_COMPARE], // mode: 'compare' neste default
    judge: [...DEFAULT_JUDGES],
    referenceModel: [],
    contestantModel: [DEFAULT_CONTESTANT],
    competitors: [...DEFAULT_COMPETITORS],
    compareAxis: 'models',
    competitorConfigs: [
      { modelId: '', temperature: '', reasoningLevel: '' },
      { modelId: '', temperature: '', reasoningLevel: '' },
    ],
    rewriterModel: [],
    tuning: {},
    optimize: true,
    techniques: [...DEFAULT_TECHNIQUES],
    manualVariants: [
      { label: 'Variante 1', systemPrompt: '' },
      { label: 'Variante 2', systemPrompt: '' },
    ],
    iterations: 3,
    minGain: '',
    // web-code#17: o default canônico do trainer (0,3 — IMPL-050); 0,2 aqui
    // mandava a SPA reservar menos holdout que o CLI e a documentação.
    holdoutRatio: HOLDOUT_RATIO_DEFAULT,
    feedbackDriven: true,
    duelsOn: true,
    finalists: DEFAULT_FINALISTS,
    twoPassJudge: false,
    // Juiz de decisão é o DEFAULT em todos os modos (o painel LLM vira escalada).
    judgeEngine: 'decision',
    decisionJudge: null,
    maxOutputTokens: String(DEFAULT_MAX_OUTPUT_TOKENS),
    timeoutMs: 60000,
    concurrency: 8,
    complianceArea: AREA_LIVRE,
    includeRessalvas: true,
    piiMode: 'redact',
    refJudgingChoice: null,
  };
}

// ----------------------------------------------------------------------------
// Tabela de paridade: TODO campo-folha do schema tem uma entrada aqui.
// ----------------------------------------------------------------------------

// D2/W1 — a biblioteca de cenários é resolvida SÓ no CLI (`pb library`): o
// formulário aceita a referência e o round-trip, mas não a executa — a seção
// Cenários mostra a recomendação do terminal com o config exportado.
const LIBRARY_NOTE =
  'biblioteca de cenários (resolvida no terminal, `pb library`): a SPA não tem filesystem — o formulário recomenda o terminal e o export devolve a referência';
const SINGLE: RunMode[] = ['variation', 'training'];
const COMPARE: RunMode[] = ['compare'];
const TRAINING: RunMode[] = ['training'];

export type ArenaFieldHandling =
  | {
      kind: 'ui';
      /** Onde o campo aparece na tela. */
      control: string;
      /** Modos em que o campo entra na run (ausente = todos). */
      modes?: RunMode[];
      /** Sinônimo legado de outro campo (o export escreve o canônico). */
      aliasOf?: string;
      /**
       * Só entra na run com `variation.optimize` igual a este valor (o
       * buildConfig manda técnicas/reescritor OU variantes manuais, nunca os dois).
       */
      whenOptimize?: boolean;
    }
  | {
      kind: 'json-only';
      /** `aplicado` = vai para a run; `ignorado` = aceito pelo schema, fora da run (com aviso). */
      status: 'aplicado' | 'ignorado';
      note: string;
      modes?: RunMode[];
      aliasOf?: string;
      /** Idem ao `whenOptimize` do ramo `ui`. */
      whenOptimize?: boolean;
      /** Descontinuado: pode sumir do schema sem derrubar a guarda de itens órfãos. */
      discontinued?: boolean;
      /**
       * Consumido no import e NUNCA exportado (ex.: `allowPii` — a revisão vale
       * só para o dado DAQUELE arquivo). Fora do round-trip de propósito.
       */
      oneShot?: boolean;
    };

export const ARENA_FIELD_HANDLING: Record<string, ArenaFieldHandling> = {
  format: { kind: 'json-only', status: 'aplicado', note: "discriminador de versão do arquivo (sempre 'arena-config@1')" },
  mode: { kind: 'ui', control: 'seletor de modo (topo)' },
  theme: { kind: 'ui', control: 'Cenários › Tema' },
  scenarioBrief: { kind: 'ui', control: 'Cenários › Briefing' },
  // IMPL-056: idiomas do datagen (opt-in). Antes era só-JSON `ignorado` (a SPA
  // gerava só pt-BR); o motor do navegador já o aplica — agora a tela também.
  languages: { kind: 'ui', control: 'Avançado › Idiomas dos cenários' },
  stages: { kind: 'ui', control: 'Cenários › Nº de cenários' },
  'scenarios[].id': { kind: 'ui', control: 'Cenários › lista importada' },
  'scenarios[].question': { kind: 'ui', control: 'Cenários › lista importada' },
  'scenarios[].productContext': { kind: 'ui', control: 'Cenários › lista importada' },
  'scenarios[].maxTokens': { kind: 'ui', control: 'Cenários › lista importada' },
  'scenarios[].rubric': { kind: 'ui', control: 'Cenários › lista importada' },
  'scenarios[].reference': { kind: 'ui', control: 'Cenários › lista importada' },
  'scenarios[].expected': { kind: 'ui', control: 'Cenários › lista importada' },
  'scenarios[].labelSet': { kind: 'ui', control: 'Cenários › lista importada' },
  // D4 — data do caso real (split por data): aplicada pelo CLI; a lista
  // importada da tela não preserva o campo (o pacote de cenários não o tem).
  'scenarios[].observedAt': {
    kind: 'json-only',
    status: 'ignorado',
    note: 'observedAt (data do caso real) — aplicado pelo CLI no split por data; a tela não repassa',
  },
  // Biblioteca de cenários (D2/W1): aplicada no estado para round-trip e para
  // a recomendação do terminal; o motor do navegador nunca a executa.
  'scenarios.from': { kind: 'json-only', status: 'aplicado', note: LIBRARY_NOTE },
  'scenarios.profile': { kind: 'json-only', status: 'aplicado', note: LIBRARY_NOTE },
  'scenarios.ids': { kind: 'json-only', status: 'aplicado', note: LIBRARY_NOTE },
  // D2 — amostragem determinística da biblioteca (`scenarios.sample`).
  'scenarios.sample.size': { kind: 'json-only', status: 'aplicado', note: LIBRARY_NOTE },
  'scenarios.sample.stratifyBy': { kind: 'json-only', status: 'aplicado', note: LIBRARY_NOTE },
  'scenarios.sample.seed': { kind: 'json-only', status: 'aplicado', note: LIBRARY_NOTE },
  'prompt.text': { kind: 'ui', control: 'Sujeitos › Prompt base', modes: SINGLE },
  'prompt.generateFrom': { kind: 'ui', control: 'Sujeitos › Gerar prompt base', modes: SINGLE },
  'prompt.contracts.neverBreak': { kind: 'json-only', status: 'aplicado', note: 'contratos never-break do prompt base', modes: SINGLE, whenOptimize: true },
  'prompt.contracts.placeholders': { kind: 'json-only', status: 'aplicado', note: 'placeholders que o reescritor preserva', modes: SINGLE, whenOptimize: true },
  'prompt.contracts.minLengthRatio': { kind: 'json-only', status: 'aplicado', note: 'razão mínima de tamanho da reescrita', modes: SINGLE, whenOptimize: true },
  // Camadas 2 e 3 do contrato never-break (IMPL-011).
  'prompt.contracts.judgeDiff': { kind: 'json-only', status: 'aplicado', note: 'juiz LLM do diff base × reescrita (camada 2)', modes: SINGLE, whenOptimize: true },
  ...Object.fromEntries(
    (['id', 'kind', 'input', 'pattern', 'forbid', 'json', 'requiredKeys', 'fill', 'maxTokens'] as const).map((k) => [
      `prompt.contracts.canaries[].${k}`,
      { kind: 'json-only', status: 'aplicado', note: 'canários comportamentais do contrato (camada 3)', modes: SINGLE, whenOptimize: true } as const,
    ]),
  ),
  'prompt.group[].id': { kind: 'json-only', status: 'aplicado', note: 'multi-prompt: grupo de fragmentos (irmãos congelados)', modes: SINGLE },
  'prompt.group[].label': { kind: 'json-only', status: 'aplicado', note: 'multi-prompt: rótulo do fragmento', modes: SINGLE },
  'prompt.group[].text': { kind: 'json-only', status: 'aplicado', note: 'multi-prompt: texto do fragmento', modes: SINGLE },
  'prompt.promptId': { kind: 'json-only', status: 'aplicado', note: 'multi-prompt: fragmento que esta run evolui', modes: SINGLE },
  'models.datagen': { kind: 'ui', control: 'Cenários › Gerador' },
  'models.judges': { kind: 'ui', control: 'Juízes' },
  'models.reference': { kind: 'ui', control: 'Avançado › Gabarito' },
  'models.contestant': { kind: 'ui', control: 'Sujeitos › Modelo sob teste', modes: SINGLE },
  'models.competitors': { kind: 'ui', control: 'Sujeitos › Competidores', modes: COMPARE },
  'models.competitorConfigs[].model': { kind: 'ui', control: 'Avançado › Configs', modes: COMPARE },
  'models.competitorConfigs[].temperature': { kind: 'ui', control: 'Avançado › Configs', modes: COMPARE },
  'models.competitorConfigs[].reasoning': { kind: 'ui', control: 'Avançado › Configs', modes: COMPARE },
  'models.rewriter': { kind: 'ui', control: 'Avançado › Reescritor', modes: SINGLE, whenOptimize: true },
  'effort.competitor': { kind: 'ui', control: 'ajuste (chip) do modelo sob teste/competidores' },
  'effort.judge': { kind: 'ui', control: 'ajuste (chip) do juiz' },
  'effort.rewriter': { kind: 'ui', control: 'ajuste (chip) do reescritor', modes: SINGLE, whenOptimize: true },
  'effort.datagen': { kind: 'ui', control: 'ajuste (chip) do gerador' },
  'variation.optimize': { kind: 'ui', control: 'Sujeitos › Otimizar com técnicas', modes: SINGLE },
  'variation.techniques': { kind: 'ui', control: 'Sujeitos › Técnicas', modes: SINGLE, whenOptimize: true },
  'variation.manualVariants[].label': { kind: 'ui', control: 'Sujeitos › Variantes manuais', modes: SINGLE, whenOptimize: false },
  'variation.manualVariants[].systemPrompt': { kind: 'ui', control: 'Sujeitos › Variantes manuais', modes: SINGLE, whenOptimize: false },
  'training.iterations': { kind: 'ui', control: 'Sujeitos › Iterações', modes: TRAINING },
  'training.minGain': { kind: 'ui', control: 'Avançado › Ganho mínimo', modes: TRAINING },
  'training.holdoutRatio': { kind: 'ui', control: 'Avançado › Holdout', modes: TRAINING },
  'training.feedbackDriven': { kind: 'ui', control: 'Avançado › Lições das falhas', modes: TRAINING },
  'training.reflection': { kind: 'json-only', status: 'aplicado', note: "reflexão GEPA ('deterministic' | 'llm' | 'off')", modes: TRAINING },
  'training.paretoPool': { kind: 'json-only', status: 'aplicado', note: 'pool Pareto (>1 = população de prompts)', modes: TRAINING },
  // IMPL-060/062/065/075 (w2 trainer-features): aceitos pelo schema e aplicados
  // pelo CLI/servidor (`train --config`); a tela ainda não os repassa — ficam
  // `ignorado` (com aviso no import) até ganharem controle/patch próprio.
  'training.paretoCoverageSampling': { kind: 'json-only', status: 'ignorado', note: 'pai ∝ cobertura no pool Pareto (n ≥ 20) — aplicado pelo CLI; a tela não repassa' },
  'training.maxLessonTokens': { kind: 'json-only', status: 'ignorado', note: 'teto do dossiê de lições em tokens (200–4000) — aplicado pelo CLI; a tela não repassa' },
  'training.lessonsIncludeReference': { kind: 'json-only', status: 'ignorado', note: 'gabarito no dossiê de lições (default off) — aplicado pelo CLI; a tela não repassa' },
  'training.minCuratedItems': { kind: 'json-only', status: 'ignorado', note: 'piso de itens curados p/ declarar campeão (default 20) — aplicado pelo CLI; a tela não repassa' },
  // D4 — `training.holdout` (F2 liberado): split pinado/por data e livro-razão.
  'training.holdout.pinned': {
    kind: 'json-only',
    status: 'aplicado',
    note: 'holdout pinado por id (exige cenários com id; split em library/<profile>/holdout-split.json) — a SPA usa o split de hoje com pinned:false',
    modes: TRAINING,
  },
  'training.holdout.by': {
    kind: 'json-only',
    status: 'aplicado',
    note: "critério do split: 'hash' (default) ou 'date' (observedAt mais recente) — só no treino",
    modes: TRAINING,
  },
  'training.holdout.maxLooks': {
    kind: 'json-only',
    status: 'aplicado',
    note: 'consultas ao holdout antes de marcar reuso (default 5; livro-razão por perfil) — só no treino',
    modes: TRAINING,
  },
  'training.holdout.strict': {
    kind: 'json-only',
    status: 'aplicado',
    note: 'p exigido = 0,05 / maxLooks na decisão de validado (default false; o teste do holdout segue α=0,05) — só no treino',
    modes: TRAINING,
  },
  // P1/P2 — fontes de candidatos do treino (`techniques` default | `demos` | `failures`):
  // aceitas pelo schema e aplicadas pelo CLI/servidor (`train --config`); a tela
  // ainda não repassa (json-only `ignorado`, com aviso no import) até a W2.
  'training.candidates.sources': { kind: 'json-only', status: 'ignorado', note: 'fontes de candidatos (`techniques` default | `demos` | `failures`; P1/P2) — aplicado pelo CLI; a tela não repassa' },
  // E3 — candidatos por iteração (1..24; >6 liga a corrida de candidatos):
  // aceito pelo schema e aplicado pelo CLI/servidor; a tela ainda não repassa.
  'training.candidates.perIteration': { kind: 'json-only', status: 'ignorado', note: 'candidatos por iteração (1..24; acima de 6 liga a corrida E3) — aplicado pelo CLI; a tela não repassa' },
  // P4 — alocação adaptativa de técnicas (Thompson Beta(1+sucessos,1+fracassos)
  // com exploração mínima; `rotation` default = rodízio de main) e o arquivo
  // opcional `technique-stats@1` por chave modelo+perfil. Aceitos pelo schema
  // e aplicados pelo CLI/servidor; a tela ainda não repassa.
  'training.candidates.allocation': { kind: 'json-only', status: 'ignorado', note: 'alocação das vagas (`rotation` default | `adaptive`; P4) — aplicado pelo CLI; a tela não repassa' },
  'training.candidates.techniqueStats.path': { kind: 'json-only', status: 'ignorado', note: 'arquivo `technique-stats@1` por modelo+perfil (estado entre sessões; P4) — aplicado pelo CLI; a tela não repassa' },
  // IMPL-012 remove o sequential halving: o campo segue aceito por compat, mas
  // NÃO vai para a run — o import avisa em vez de engolir.
  'training.halving': { kind: 'json-only', status: 'ignorado', note: 'sequential halving descontinuado (IMPL-012)', modes: TRAINING, discontinued: true },
  'training.duels': { kind: 'ui', control: 'Avançado › Finalistas (duelos)', aliasOf: 'duels' },
  'training.finalists': { kind: 'ui', control: 'Avançado › Finalistas', aliasOf: 'finalists' },
  'training.repeats': { kind: 'json-only', status: 'aplicado', note: 'sinônimo legado de `repeats`', modes: COMPARE, aliasOf: 'repeats' },
  duels: { kind: 'ui', control: 'Avançado › Finalistas (0 desliga)' },
  repeats: { kind: 'json-only', status: 'aplicado', note: 'repetições por cenário (1–3): mede instabilidade e multiplica o custo', modes: COMPARE },
  // E1/W2 — perfil de rigor e ganho-alvo: o segmentado "Rigor" + plano ao lado
  // (`GuidedSetup.RigorPlanPanel`, usado nas duas superfícies) escreve aqui; o
  // plano (`src/engine/rigor.ts`) resolve cenários/paradas/juiz/P(validar).
  rigor: { kind: 'ui', control: 'Rigor › Perfil (Rápido | Padrão | Rigoroso | Exaustivo)' },
  'sampling.targetDeltaPp': { kind: 'ui', control: 'Rigor › Ganho-alvo (p.p.)' },
  // E4 — `sampling.repeats` (só treino/vary): json-only aplicado, round-trip
  // pelo estado (`samplingRepeats`); o compare usa `repeats` (raiz).
  'sampling.repeats': {
    kind: 'json-only',
    status: 'aplicado',
    note: "repetições por cenário em treino/vary (1–5 | 'auto'): multiplica as chamadas e a nota é a média por cenário — só-JSON; `'auto'` escolhe m pelo ruído",
    modes: ['variation', 'training'],
  },
  // D2/W1 — teto de cenários ancorados (51..5000): o export o emite quando a
  // lista ancorada passa de 50 (o CLI exige o campo) e o round-trip o preserva.
  'sampling.maxScenarios': {
    kind: 'json-only',
    status: 'aplicado',
    note: 'teto de cenários ancorados (51–5000): emitido no export quando a lista ancorada passa de 50',
  },
  // E2 — paradas pré-registradas do treino: aplicadas pelo CLI e pelo motor da
  // aba; a tela ainda não tem controle (round-trip pelo estado).
  'sampling.looks': {
    kind: 'json-only',
    status: 'aplicado',
    note: 'paradas do gate sequencial (auto | off | lista crescente de cenários de seleção; 1ª ≥20) — só no treino',
    modes: TRAINING,
  },
  'sampling.spending': {
    kind: 'json-only',
    status: 'aplicado',
    note: "gasto de α entre paradas ('obf' default | 'pocock') — só no treino e só com sampling.looks",
    modes: TRAINING,
  },
  // E5 — `sampling.estimator` (`classic` default | `ppi` com ouro parcial, só
  // compare/vary): aplicado pelo CLI; a tela não repassa (json-only ignorado).
  'sampling.estimator': {
    kind: 'json-only',
    status: 'ignorado',
    note: "estimador do placar ('classic' default | 'ppi' com ouro parcial, só compare/vary) — aplicado pelo CLI; a tela não repassa",
    modes: ['compare', 'variation'],
  },
  finalists: { kind: 'ui', control: 'Avançado › Finalistas' },
  'judging.reference': { kind: 'json-only', status: 'aplicado', note: 'força ligar/desligar o julgamento por gabarito (sem ele: default do modo)' },
  'judging.passes': { kind: 'ui', control: 'Avançado › Juiz em 2 ordens' },
  // Juiz de decisão (motor de julgamento): o segmentado da seção Juízes decide
  // o motor (default `decision`); modelo de decisão e bandas vêm do arquivo
  // JSON (round-trip pelo estado, aplicados na run pelo CLI e pela SPA).
  'judging.engine': { kind: 'ui', control: 'Avançado › Motor do juiz (Decisão | LLM)' },
  'judging.decision.model': { kind: 'json-only', status: 'aplicado', note: 'modelo de decisão do juiz (default `liquid/d1.3-ultra`, snapshot fixado)' },
  'judging.decision.autoBand': { kind: 'json-only', status: 'aplicado', note: 'limiar da banda `auto` do juiz de decisão (0–1; default 0,90)' },
  'judging.decision.hitlBand': { kind: 'json-only', status: 'aplicado', note: 'limiar da banda `hitl` do juiz de decisão (0–1; default 0,50)' },
  'judging.decision.rubricQuestions': { kind: 'json-only', status: 'aplicado', note: 'decompõe a rubrica em perguntas por critério no juiz de decisão (default true)' },
  // J6/W2 — júri de modelos de decisão: seletor na seção Juízes (só snapshots
  // do catálogo `output_modalities=decisions`; 2–5, o 1º é o principal) e
  // agregação `unanimous` | `majority`.
  'judging.decision.panel': { kind: 'ui', control: 'Juízes › Júri (modelos de decisão)' },
  'judging.decision.aggregation': { kind: 'ui', control: 'Juízes › Agregação do júri' },
  // J8 — sombra do juiz (auditoria contínua): json-only aplicado; o buildConfig
  // repassa o bloco `judging.decision` inteiro (o perfil exaustivo também a
  // liga via plano). Sem controle na tela, mas a run e o export a carregam.
  'judging.decision.shadow': {
    kind: 'json-only',
    status: 'aplicado',
    note: "sombra do juiz (`off` default | `judge-only` | `pipeline`) — o perfil exaustivo a liga via plano; a tela não tem controle (arquivo JSON)",
  },
  'judging.decision.shadowRate': {
    kind: 'json-only',
    status: 'aplicado',
    note: 'taxa de células na sombra do juiz (0–1; default 1) — arquivo JSON; o diálogo de custo mostra a linha da sombra',
  },
  // J3 — definição versionada do juiz: o objeto inline (ou nome embutido)
  // segue na run pela aba; `{ path }` só o CLI lê (avisado e descartado no import).
  'judging.decision.spec': { kind: 'json-only', status: 'aplicado', note: 'definição versionada do juiz (`builtin@1` ou objeto judge-spec@1 inline; `{ path }` é lido pelo CLI)' },
  'judging.decision.spec.path': { kind: 'json-only', status: 'ignorado', note: '`{ path }` da definição do juiz é lido pelo CLI; na aba use o objeto judge-spec@1 inline' },
  // J7 — política de bandas calibradas: o objeto inline (ou `default`/
  // `calibrated`) segue na run pela aba; `{ path }` só o CLI lê (avisado e
  // descartado no import, como a spec).
  'judging.decision.policy': { kind: 'json-only', status: 'aplicado', note: 'política de bandas (`default` | `calibrated` | objeto judge-bench-policy@1 inline; `{ path }` é lido pelo CLI)' },
  'judging.decision.policy.path': { kind: 'json-only', status: 'ignorado', note: '`{ path }` da política de bandas é lido pelo CLI; na aba use o objeto judge-bench-policy@1 inline' },
  // O JEV saiu do produto: `judging.jev` não está mais no schema. O import da
  // tela avisa com a troca exata (CLI, MCP e API recusam com `config.removed_key`).
  'judging.jev': {
    kind: 'json-only',
    status: 'ignorado',
    discontinued: true,
    note: 'o JEV saiu do produto — Solução: renomeie para `judging.decision` (mesmos campos; default liquid/d1.3-ultra)',
  },
  'judging.auditable': { kind: 'json-only', status: 'ignorado', note: 'modo auditável (juiz + duelo + gabarito com provedor travado) — aplicado pelo CLI; a tela não repassa' },
  'limits.maxOutputTokens': { kind: 'ui', control: 'Avançado › Máx. tokens por resposta' },
  'limits.timeoutMs': { kind: 'ui', control: 'Avançado › Timeout' },
  // web-code#13: só REGISTRADO na run — nenhum motor limita chamadas por ele (o
  // paralelismo é do limitador global adaptativo do gateway; AGENTS.md proíbe
  // cap local). O controle fica pelo round-trip do arena-config, com a cópia honesta.
  'limits.concurrency': { kind: 'ui', control: 'Avançado › Concorrência (só registrada; o paralelismo é do limitador global)' },
  'compliance.area': { kind: 'ui', control: 'Avançado › Conformidade (área)' },
  'compliance.includeRessalvas': { kind: 'ui', control: 'Avançado › Conformidade (ressalvas)' },
  // LGPD (IMPL-040).
  piiMode: { kind: 'ui', control: 'Avançado › Dados pessoais (só sintético)' },
  allowPii: {
    kind: 'json-only',
    status: 'aplicado',
    note: 'revisão de PII do arquivo (dados sintéticos) — vale só para o dado deste arquivo; não é exportado',
    oneShot: true,
  },
  // IMPL-063/IMPL-115 (left#4, onda 3): aceitos pelo schema e aplicados pelo
  // CLI/servidor (`--config`); a tela ainda não os repassa — `ignorado` com
  // aviso no import, como o `judging.auditable`, até ganharem controle próprio.
  'scenarioDedup.semantic': { kind: 'json-only', status: 'ignorado', note: 'dedup semântico dos cenários gerados (embeddings) — aplicado pelo CLI; a tela não repassa' },
  'scenarioDedup.embedModelId': { kind: 'json-only', status: 'ignorado', note: 'modelo de embeddings do dedup — aplicado pelo CLI; a tela não repassa' },
  'scenarioDedup.cosineThreshold': { kind: 'json-only', status: 'ignorado', note: 'limiar de cosseno do dedup (0.5–1) — aplicado pelo CLI; a tela não repassa' },
  'scenarioDedup.echoThreshold': { kind: 'json-only', status: 'ignorado', note: 'limiar do eco de template (0.5–1) — aplicado pelo CLI; a tela não repassa' },
  'judgeCascade.cheap': { kind: 'json-only', status: 'ignorado', note: 'modo econômico: os 2 juízes baratos — aplicado pelo CLI; a tela não repassa' },
  'judgeCascade.strong': { kind: 'json-only', status: 'ignorado', note: 'modo econômico: o juiz forte da escalada — aplicado pelo CLI; a tela não repassa' },
};

/** A lista visível "só pelo arquivo JSON" (Avançado). */
export const ARENA_JSON_ONLY_FIELDS = Object.entries(ARENA_FIELD_HANDLING)
  .filter(([, h]) => h.kind === 'json-only')
  .map(([path, h]) => ({ path, ...(h as Extract<ArenaFieldHandling, { kind: 'json-only' }>) }));

// ----------------------------------------------------------------------------
// Campos-folha do schema (derivados do PRÓPRIO zod)
// ----------------------------------------------------------------------------

interface ZodDefLike {
  type: string;
  shape?: Record<string, unknown>;
  innerType?: unknown;
  element?: unknown;
  options?: unknown[];
  in?: unknown;
}

function defOf(schema: unknown): ZodDefLike {
  return (schema as { _zod: { def: ZodDefLike } })._zod.def;
}

function unwrap(schema: unknown): unknown {
  let s = schema;
  for (;;) {
    const d = defOf(s);
    if (['optional', 'default', 'nullable', 'prefault', 'readonly', 'catch', 'nonoptional'].includes(d.type)) s = d.innerType;
    else if (d.type === 'pipe') s = d.in;
    else return s;
  }
}

/**
 * Caminhos-folha do schema: objetos são percorridos (`a.b`), listas de objetos
 * viram `a[].campo`, uniões com ramo objeto/lista de objetos contribuem com os
 * dois ramos (`scenarios[].question` + `scenarios.from`); o resto é folha.
 */
export function arenaSchemaFieldPaths(schema: unknown = arenaConfigSchema): string[] {
  const out = new Set<string>();
  const walk = (s: unknown, path: string): void => {
    const d = defOf(unwrap(s));
    if (d.type === 'object') {
      for (const [k, v] of Object.entries(d.shape ?? {})) walk(v, path ? `${path}.${k}` : k);
      return;
    }
    if (d.type === 'array' && defOf(unwrap(d.element)).type === 'object') return walk(d.element, `${path}[]`);
    if (d.type === 'union') {
      const estruturados = (d.options ?? []).filter((o) => {
        const od = defOf(unwrap(o));
        return od.type === 'object' || (od.type === 'array' && defOf(unwrap(od.element)).type === 'object');
      });
      if (estruturados.length) {
        for (const o of estruturados) walk(o, path);
        if (estruturados.length < (d.options ?? []).length) out.add(path);
        return;
      }
    }
    out.add(path);
  };
  walk(schema, '');
  return [...out].sort();
}

/** Campos do schema SEM controle na tela e SEM entrada só-JSON (a guarda exige []). */
export function unclassifiedArenaFields(paths: string[] = arenaSchemaFieldPaths()): string[] {
  return paths.filter((p) => !(p in ARENA_FIELD_HANDLING));
}

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === 'object' && !Array.isArray(v);

/** Caminhos-folha PRESENTES num objeto (mesma notação de `arenaSchemaFieldPaths`). */
export function presentArenaFieldPaths(value: unknown, leaves: Set<string> = new Set(arenaSchemaFieldPaths())): string[] {
  const out = new Set<string>();
  const walk = (v: unknown, path: string): void => {
    if (v === undefined) return;
    if (path && leaves.has(path)) {
      out.add(path);
      return;
    }
    if (Array.isArray(v)) {
      for (const item of v) walk(item, `${path}[]`);
      return;
    }
    if (isPlainObject(v)) {
      for (const [k, sub] of Object.entries(v)) walk(sub, path ? `${path}.${k}` : k);
      return;
    }
    out.add(path);
  };
  walk(value, '');
  return [...out].sort();
}

/**
 * Chaves do JSON cru que o zod DESCARTOU (z.object remove chave desconhecida em
 * silêncio). Ex.: `training.halvng` (typo) ou um campo que saiu do schema.
 */
export function unknownArenaFields(raw: unknown, parsed: unknown, path = ''): string[] {
  if (Array.isArray(raw) && Array.isArray(parsed)) {
    return raw.flatMap((item, i) => unknownArenaFields(item, parsed[i], `${path}[${i}]`));
  }
  if (!isPlainObject(raw) || !isPlainObject(parsed)) return [];
  const out: string[] = [];
  for (const [k, v] of Object.entries(raw)) {
    const sub = path ? `${path}.${k}` : k;
    if (v === undefined) continue;
    if (!(k in parsed)) out.push(sub);
    else out.push(...unknownArenaFields(v, parsed[k], sub));
  }
  return out;
}

// ----------------------------------------------------------------------------
// Import: arquivo → estado (com aviso nomeando o que não entra na run)
// ----------------------------------------------------------------------------

export interface ArenaFieldWarning {
  path: string;
  message: string;
}

export function formatArenaWarning(w: ArenaFieldWarning): string {
  return `${w.path}: ${w.message}`;
}

const MODE_LABEL: Record<RunMode, string> = {
  compare: 'comparar',
  variation: 'testar prompts',
  training: 'treinar',
};

function clampLimit(
  key: keyof typeof LIMITS_RANGE,
  value: number,
  warnings: ArenaFieldWarning[],
): number {
  const { min, max } = LIMITS_RANGE[key];
  const v = Math.max(min, Math.min(max, Math.round(value)));
  if (v !== value) {
    warnings.push({
      path: `limits.${key}`,
      message: `${value} fora da faixa da tela (${min}–${max === Infinity ? '∞' : max}); ajustado para ${v}`,
    });
  }
  return v;
}

/**
 * Aplica uma arena-config ao estado da tela. Campos de UI AUSENTES no arquivo
 * não pisam o estado atual; campos só-JSON (sem controle na tela) espelham o
 * ÚLTIMO arquivo — ausente = desligado —, senão um valor invisível de um import
 * anterior vazaria para a run seguinte. Nunca lança.
 */
export function applyArenaConfigToForm(
  prev: ArenaFormState,
  config: ArenaConfigFile,
  opts: { raw?: unknown; now?: string } = {},
): { state: ArenaFormState; warnings: ArenaFieldWarning[] } {
  const warnings: ArenaFieldWarning[] = [];
  const s: ArenaFormState = { ...prev };
  const mode = config.mode;
  const leaves = new Set(arenaSchemaFieldPaths());
  const present = presentArenaFieldPaths(config, leaves);
  const aplicavel = (path: string): boolean => {
    const h = ARENA_FIELD_HANDLING[path];
    return !h?.modes || h.modes.includes(mode);
  };
  // `variation.optimize` ausente no arquivo = o da tela (o import não o pisa).
  const optimizeEfetivo = config.variation?.optimize ?? prev.optimize;

  // 1) Aviso por campo presente que NÃO entra nesta run (tabela de paridade).
  // Subcampos de lista (`x[].y`) viram UM aviso para a lista; ignorados com o
  // mesmo motivo (a referência à biblioteca) também.
  const avisados = new Set<string>();
  for (const path of present) {
    const h = ARENA_FIELD_HANDLING[path];
    if (!h) continue; // impossível com a guarda verde; o teste cobre
    const raiz = path.replace(/\[\]\..*$/, '');
    if (h.kind === 'json-only' && h.status === 'ignorado') {
      if (avisados.has(h.note)) continue;
      warnings.push({ path, message: `ignorado — ${h.note}` });
      avisados.add(h.note);
    } else if (!aplicavel(path) && !avisados.has(raiz)) {
      warnings.push({
        path: raiz,
        message:
          h.kind === 'ui'
            ? `não se aplica ao modo ${MODE_LABEL[mode]} — mantido no formulário, fora desta run`
            : `não se aplica ao modo ${MODE_LABEL[mode]} — ignorado`,
      });
      avisados.add(raiz);
    } else if (
      aplicavel(path) &&
      mode !== 'compare' &&
      h.whenOptimize !== undefined &&
      h.whenOptimize !== optimizeEfetivo &&
      !avisados.has(raiz)
    ) {
      // Técnicas/reescritor/contratos só valem com optimize ligado; variantes
      // manuais só com ele desligado — o outro lado era aceito e sumia calado.
      warnings.push({
        path: raiz,
        message: `só entra na run com variation.optimize ${h.whenOptimize ? 'ligado' : 'desligado'} — mantido no formulário, fora desta run`,
      });
      avisados.add(raiz);
    }
  }
  // 2) Chaves que o zod descartou (desconhecidas/typo/campo removido do schema).
  if (opts.raw !== undefined) {
    for (const path of unknownArenaFields(opts.raw, config)) {
      // Descontinuado que saiu do schema (ex.: training.halving, IMPL-012): o
      // zod o descarta, mas o aviso nomeia o MOTIVO, não "desconhecido".
      const h = ARENA_FIELD_HANDLING[path];
      warnings.push(
        h?.kind === 'json-only' && h.discontinued
          ? { path, message: `ignorado — ${h.note}` }
          : { path, message: 'campo desconhecido — ignorado' },
      );
    }
  }

  s.mode = mode;
  s.theme = config.theme;
  if (config.scenarioBrief !== undefined) s.scenarioBrief = config.scenarioBrief;
  if (config.languages !== undefined) s.languages = formatLanguages(config.languages);
  if (config.stages !== undefined) s.stages = config.stages;
  // D2/W1: `sampling.maxScenarios` (só-JSON aplicado) espelha o arquivo —
  // ausente = sem teto explícito (não herda de um import anterior).
  s.samplingMaxScenarios = config.sampling?.maxScenarios;
  // E2: `sampling.looks`/`spending` (só-JSON aplicados; ausente = limpa). Fora
  // do treino são campo de escopo de modo: o aviso já saiu acima e não entram
  // no estado (o export não os emitiria num arquivo compare/variation).
  s.samplingLooks = mode === 'training' ? config.sampling?.looks : undefined;
  s.samplingSpending = mode === 'training' ? config.sampling?.spending : undefined;
  // E4: `sampling.repeats` (só-JSON aplicado; ausente = limpa). O compare usa
  // `repeats` na raiz — o parser já recusa `sampling.repeats` ali.
  s.samplingRepeats = mode !== 'compare' ? config.sampling?.repeats : undefined;
  // D4: `training.holdout` (só-JSON aplicado; ausente = limpa). Fora do treino
  // é campo de escopo de modo: o aviso já saiu acima e não entra no estado.
  s.trainingHoldout =
    mode === 'training' && config.training?.holdout !== undefined
      ? { ...config.training.holdout }
      : undefined;
  // E1/W2: perfil de rigor e ganho-alvo são campos de UI (o segmentado da
  // tela): ausentes no arquivo NÃO pisam o estado atual.
  if (config.rigor !== undefined) s.rigor = config.rigor;
  if (config.sampling?.targetDeltaPp !== undefined) s.samplingTargetDeltaPp = config.sampling.targetDeltaPp;
  // Cenários pinados: viram seed no MESMO estado do pacote de cenários.
  if (Array.isArray(config.scenarios)) {
    s.library = undefined;
    const tokensFallback = config.limits?.maxOutputTokens ?? DEFAULT_MAX_OUTPUT_TOKENS;
    s.customStages = null;
    s.pack = {
      format: 'prompt-builder-pack@1',
      theme: config.theme,
      exportedAt: opts.now ?? new Date().toISOString(),
      prompt: { text: config.prompt?.text ?? '', source: 'base' },
      scenarios: config.scenarios.map((sc, i) => ({
        id: sc.id ?? `import-${i + 1}`,
        question: sc.question,
        productContext: sc.productContext ?? '',
        maxTokens: sc.maxTokens ?? tokensFallback,
        rubric: sc.rubric ?? '',
        ...(sc.reference !== undefined ? { reference: sc.reference } : {}),
        ...(sc.expected !== undefined ? { expected: sc.expected } : {}),
        // IMPL-003: sem o labelSet o verificador estrito perde a lista de rótulos.
        ...(sc.labelSet !== undefined ? { labelSet: [...sc.labelSet] } : {}),
        origin: 'import' as const,
      })),
    };
  } else if (config.scenarios && typeof config.scenarios === 'object' && config.scenarios.from === 'library') {
    // D2/W1 — referência à biblioteca: o estado guarda a referência (round-trip
    // + recomendação do terminal); nada de `pack`/`customStages` herdados.
    s.library = {
      from: 'library',
      profile: config.scenarios.profile,
      ...(config.scenarios.ids ? { ids: [...config.scenarios.ids] } : {}),
      ...(config.scenarios.sample ? { sample: { ...config.scenarios.sample } } : {}),
    };
    s.pack = null;
    s.customStages = null;
  } else {
    s.library = undefined;
  }
  if (config.prompt?.text !== undefined) {
    s.basePrompt = config.prompt.text;
    s.promptImported = !!config.prompt.text.trim();
  }
  if (config.prompt?.generateFrom !== undefined) s.taskDescription = config.prompt.generateFrom;

  s.datagen = [config.models.datagen];
  s.judge = [...config.models.judges];
  if (config.models.reference !== undefined) s.referenceModel = config.models.reference ? [config.models.reference] : [];
  if (config.models.contestant !== undefined) s.contestantModel = config.models.contestant ? [config.models.contestant] : [];
  if (config.models.competitors) {
    s.competitors = [...config.models.competitors];
    s.compareAxis = 'models';
  }
  if (config.models.competitorConfigs) {
    s.competitorConfigs = config.models.competitorConfigs.map((c) => ({
      modelId: c.model,
      temperature: c.temperature !== undefined ? String(c.temperature) : '',
      reasoningLevel: c.reasoning ?? '',
    }));
    s.compareAxis = 'configs';
  }
  if (config.models.rewriter !== undefined) s.rewriterModel = config.models.rewriter ? [config.models.rewriter] : [];

  // O esforço do arquivo é por PAPEL; na tela ele mora no MODELO. Dois papéis no
  // mesmo modelo com níveis diferentes não cabem num chip só: o último vence e o
  // perdedor é NOMEADO no aviso (antes sumia calado).
  const tuned: Record<string, ModelTuning> = {};
  const origem: Record<string, string> = {};
  const putEffort = (ids: string[], effort: ReasoningLevel | undefined, path: string) => {
    if (!effort) return;
    for (const id of ids) {
      if (!id) continue;
      const antes = tuned[id]?.effort;
      if (antes && antes !== effort && origem[id]) {
        warnings.push({
          path: origem[id],
          message: `'${antes}' substituído por '${effort}' (${path}) no modelo ${id} — na tela o esforço é por modelo`,
        });
      }
      tuned[id] = { ...tuned[id], effort };
      origem[id] = path;
    }
  };
  if (config.effort?.competitor && mode === 'compare' && config.models.competitorConfigs) {
    // Eixo configs: o esforço é por LINHA (`competitorConfigs[].reasoning`).
    warnings.push({
      path: 'effort.competitor',
      message: 'ignorado — com competitorConfigs o esforço vai em cada config (reasoning)',
    });
  } else {
    putEffort(
      mode === 'compare' ? config.models.competitors ?? s.competitors : s.contestantModel,
      config.effort?.competitor,
      'effort.competitor',
    );
  }
  putEffort([config.models.datagen], config.effort?.datagen, 'effort.datagen');
  putEffort(config.models.judges, config.effort?.judge, 'effort.judge');
  putEffort(s.rewriterModel, config.effort?.rewriter, 'effort.rewriter');
  for (const c of config.models.competitorConfigs ?? []) {
    if (c.reasoning !== undefined && origem[c.model] && tuned[c.model]?.effort !== c.reasoning) {
      warnings.push({
        path: origem[c.model],
        message: `'${tuned[c.model]?.effort}' substituído pelo reasoning '${c.reasoning}' da config de ${c.model} — na tela o esforço é por modelo`,
      });
      delete origem[c.model];
    }
    tuned[c.model] = {
      ...tuned[c.model],
      ...(c.reasoning !== undefined ? { effort: c.reasoning } : {}),
      ...(c.temperature !== undefined ? { temperature: String(c.temperature) } : {}),
    };
  }
  if (Object.keys(tuned).length) s.tuning = { ...prev.tuning, ...tuned };

  if (config.variation?.optimize !== undefined) s.optimize = config.variation.optimize;
  if (config.variation?.techniques) s.techniques = [...config.variation.techniques];
  if (config.variation?.manualVariants) s.manualVariants = config.variation.manualVariants.map((v) => ({ ...v }));
  if (config.training?.iterations !== undefined) s.iterations = config.training.iterations;
  if (config.training?.minGain !== undefined) s.minGain = String(config.training.minGain);
  if (config.training?.holdoutRatio !== undefined) s.holdoutRatio = config.training.holdoutRatio;
  if (config.training?.feedbackDriven !== undefined) s.feedbackDriven = config.training.feedbackDriven;

  // duels/finalists/repeats: a raiz é o lugar canônico; o bloco training é
  // compat. Os dois presentes e divergentes = o de training perde, com aviso.
  const alias = <T>(root: T | undefined, legado: T | undefined, nome: string): T | undefined => {
    if (root !== undefined && legado !== undefined && root !== legado) {
      warnings.push({ path: `training.${nome}`, message: `ignorado — a raiz \`${nome}\` (${String(root)}) tem precedência` });
    }
    return root ?? legado;
  };
  const duelsFlag = alias(config.duels, config.training?.duels, 'duels');
  if (duelsFlag !== undefined) s.duelsOn = duelsFlag;
  const finalistsCfg = alias(config.finalists, config.training?.finalists, 'finalists');
  if (finalistsCfg !== undefined) s.finalists = finalistsCfg;
  if (config.judging?.passes !== undefined) s.twoPassJudge = config.judging.passes === 2;
  // Juiz de decisão: `judging.engine` é UI (ausente NÃO pisa o estado).
  // `judging.decision` mistura UI (júri/agregação) e só-JSON aplicado
  // (modelo/bandas/spec/policy/sombra): os só-JSON espelham o ÚLTIMO arquivo
  // (ausente = limpa — senão o spec/policy/sombra invisível de um import
  // anterior vazaria para a run seguinte); o júri, que a tela mostra, só é
  // pisado quando o arquivo o traz.
  if (config.judging?.engine !== undefined) s.judgeEngine = config.judging.engine;
  {
    const prevDj = prev.decisionJudge;
    const raw0 = config.judging?.decision;
    // J3/J7: `{ path }` é lido pelo CLI — a aba não tem fs; avisa e mantém o
    // resto da config do juiz. Objeto inline e nome embutido seguem no estado.
    const raw = { ...(raw0 ?? {}) } as Record<string, unknown>;
    const spec = raw.spec;
    if (
      spec &&
      typeof spec === 'object' &&
      !Array.isArray(spec) &&
      'path' in (spec as Record<string, unknown>) &&
      !('format' in (spec as Record<string, unknown>))
    ) {
      warnings.push({
        path: 'judging.decision.spec',
        message: 'ignorado — `{ path }` da definição do juiz é lido pelo CLI; na aba use o objeto judge-spec@1 inline',
      });
      delete raw.spec;
    }
    // J7: mesma regra para a política de bandas — `{ path }` só o CLI lê.
    const policy = raw.policy;
    if (
      policy &&
      typeof policy === 'object' &&
      !Array.isArray(policy) &&
      'path' in (policy as Record<string, unknown>) &&
      !('format' in (policy as Record<string, unknown>))
    ) {
      warnings.push({
        path: 'judging.decision.policy',
        message: 'ignorado — `{ path }` da política de bandas é lido pelo CLI; na aba use o objeto judge-bench-policy@1 inline',
      });
      delete raw.policy;
    }
    const nextDj: NonNullable<ArenaFormState['decisionJudge']> = {};
    if (typeof raw.model === 'string' && raw.model.trim()) nextDj.model = raw.model.trim();
    if (typeof raw.autoBand === 'number') nextDj.autoBand = raw.autoBand;
    if (typeof raw.hitlBand === 'number') nextDj.hitlBand = raw.hitlBand;
    if (typeof raw.rubricQuestions === 'boolean') nextDj.rubricQuestions = raw.rubricQuestions;
    if (raw.spec !== undefined) nextDj.spec = raw.spec as JudgeSpecRef;
    if (raw.policy !== undefined) nextDj.policy = raw.policy as JudgePolicyRef;
    if (raw.shadow !== undefined) nextDj.shadow = raw.shadow as NonNullable<ArenaFormState['decisionJudge']>['shadow'];
    if (typeof raw.shadowRate === 'number') nextDj.shadowRate = raw.shadowRate;
    // UI: ausente no arquivo não pisa o valor atual.
    if (Array.isArray(raw0?.panel)) nextDj.panel = [...raw0.panel];
    else if (prevDj?.panel !== undefined) nextDj.panel = [...prevDj.panel];
    if (raw0?.aggregation !== undefined) nextDj.aggregation = raw0.aggregation;
    else if (prevDj?.aggregation !== undefined) nextDj.aggregation = prevDj.aggregation;
    s.decisionJudge = Object.keys(nextDj).length > 0 ? nextDj : null;
  }
  // Clamp na entrada: os inputs têm min/max nativos e um valor fora da faixa
  // faz o browser abortar o submit SEM mensagem — ajustar sim, mas avisando.
  if (config.limits?.maxOutputTokens !== undefined)
    s.maxOutputTokens = String(clampLimit('maxOutputTokens', config.limits.maxOutputTokens, warnings));
  if (config.limits?.timeoutMs !== undefined) s.timeoutMs = clampLimit('timeoutMs', config.limits.timeoutMs, warnings);
  if (config.limits?.concurrency !== undefined)
    s.concurrency = clampLimit('concurrency', config.limits.concurrency, warnings);
  if (config.compliance) {
    s.complianceArea = config.compliance.area;
    s.includeRessalvas = config.compliance.includeRessalvas;
  }
  if (config.piiMode !== undefined) s.piiMode = config.piiMode;

  // Só-JSON: espelham o arquivo (ausente/não aplicável = desligado).
  s.refJudgingChoice = config.judging?.reference ?? null;
  const single = mode !== 'compare';
  s.promptContracts = single ? config.prompt?.contracts : undefined;
  s.promptGroup = single && config.prompt?.group ? { prompts: config.prompt.group.map((p) => ({ ...p })) } : undefined;
  s.promptId = single ? config.prompt?.promptId : undefined;
  // Grupo inválido (o schema já recusa; defesa p/ quem chama sem o parse) NÃO
  // entra: `composePrompt` descartaria a variante e a run não mediria nada.
  if (s.promptGroup) {
    const grupo = validatePromptGroup(s.promptGroup, s.promptId);
    if (!grupo.ok) {
      warnings.push({ path: 'prompt.group', message: `ignorado — ${grupo.error}` });
      s.promptGroup = undefined;
      s.promptId = undefined;
    }
  } else if (s.promptId !== undefined) {
    // promptId sozinho não escolhe fragmento nenhum (o motor só o lê com grupo).
    warnings.push({ path: 'prompt.promptId', message: 'ignorado — sem prompt.group não há fragmento a escolher' });
    s.promptId = undefined;
  }
  const repeats = alias(config.repeats, (config.training as { repeats?: 1 | 2 | 3 } | undefined)?.repeats, 'repeats');
  s.repeats = mode === 'compare' ? repeats : undefined;
  s.reflection = mode === 'training' ? config.training?.reflection : undefined;
  if (s.reflection === 'off') {
    // 'off' = sem lições (== feedbackDriven false, ver types.ts). Vira o toggle
    // da tela, que é quem o usuário vê — senão a tela mostraria "Lições das
    // falhas" ligado numa run sem lições.
    if (config.training?.feedbackDriven === true) {
      warnings.push({
        path: 'training.feedbackDriven',
        message: "ignorado — training.reflection 'off' desliga as lições das falhas",
      });
    }
    s.feedbackDriven = false;
    s.reflection = undefined;
  }
  s.paretoPool = mode === 'training' ? config.training?.paretoPool : undefined;
  // Tira chaves `undefined` (o estado fica igual ao de quem nunca importou).
  for (const k of [
    'promptContracts',
    'promptGroup',
    'promptId',
    'repeats',
    'reflection',
    'paretoPool',
    'samplingMaxScenarios',
    'samplingTargetDeltaPp',
    'samplingLooks',
    'samplingSpending',
    'samplingRepeats',
    'rigor',
    'trainingHoldout',
    'library',
  ] as const) {
    if (s[k] === undefined) delete s[k];
  }
  return { state: s, warnings };
}

// ----------------------------------------------------------------------------
// Export: estado → arquivo (o que se aplica ao modo atual)
// ----------------------------------------------------------------------------

function effortOf(tuning: Record<string, ModelTuning>, id?: string): ReasoningLevel | undefined {
  const e = id ? tuning[id]?.effort : undefined;
  return e ? e : undefined;
}

function toArenaScenario(sc: StageSpec & { id?: string }): ArenaConfigScenario {
  return {
    ...(sc.id !== undefined ? { id: sc.id } : {}),
    question: sc.question,
    productContext: sc.productContext ?? '',
    maxTokens: sc.maxTokens,
    rubric: sc.rubric ?? '',
    ...(sc.reference !== undefined ? { reference: sc.reference } : {}),
    ...(sc.expected !== undefined ? { expected: sc.expected } : {}),
    ...(sc.labelSet !== undefined ? { labelSet: [...sc.labelSet] } : {}),
  };
}

/**
 * Serializa o estado da tela como arena-config@1 — só o que se aplica ao modo
 * atual (é o arquivo que reproduz ESTA run). `omitted` nomeia o que a tela tem e
 * o formato não representa (o chamador avisa; nada some calado).
 */
export function exportArenaConfig(s: ArenaFormState): { config: ArenaConfigFile; omitted: ArenaFieldWarning[] } {
  const omitted: ArenaFieldWarning[] = [];
  const single = s.mode !== 'compare';
  const maxTok = parseFloat(s.maxOutputTokens);

  const models: ArenaConfigFile['models'] = {
    datagen: s.datagen[0] ?? DEFAULT_DATAGEN,
    judges: [...s.judge],
    ...(s.referenceModel[0] ? { reference: s.referenceModel[0] } : {}),
  };
  const effort: NonNullable<ArenaConfigFile['effort']> = {};
  if (single) {
    if (s.contestantModel[0]) models.contestant = s.contestantModel[0];
    // Reescritor só existe com optimize ligado (mesma regra do buildConfig).
    if (s.optimize && s.rewriterModel[0]) models.rewriter = s.rewriterModel[0];
    const ce = effortOf(s.tuning, s.contestantModel[0]);
    if (ce) effort.competitor = ce;
    const re = s.optimize ? effortOf(s.tuning, s.rewriterModel[0]) : undefined;
    if (re) effort.rewriter = re;
    if (s.contestantModel[0] && s.tuning[s.contestantModel[0]]?.temperature?.trim()) {
      omitted.push({
        path: 'temperatura do modelo sob teste',
        message: 'o arena-config não tem campo para ela — ajuste de novo após importar',
      });
    }
  } else if (s.compareAxis === 'configs') {
    models.competitorConfigs = s.competitorConfigs
      .filter((r) => r.modelId)
      .map((r) => {
        const t = parseFloat(r.temperature);
        return {
          model: r.modelId,
          ...(Number.isFinite(t) ? { temperature: t } : {}),
          ...(r.reasoningLevel ? { reasoning: r.reasoningLevel } : {}),
        };
      });
  } else {
    // Ajuste uniforme cabe em effort.competitor; ajuste POR competidor (ou
    // temperatura) só cabe em competitorConfigs — a mesma promoção do buildConfig.
    const efforts = new Set(s.competitors.map((id) => effortOf(s.tuning, id) ?? ''));
    const temTemp = s.competitors.some((id) => s.tuning[id]?.temperature?.trim());
    const [unico] = [...efforts];
    if (!temTemp && efforts.size === 1) {
      models.competitors = [...s.competitors];
      if (unico) effort.competitor = unico as ReasoningLevel;
    } else {
      models.competitorConfigs = s.competitors.map((id) => {
        const t = parseFloat(s.tuning[id]?.temperature ?? '');
        const e = effortOf(s.tuning, id);
        return { model: id, ...(Number.isFinite(t) ? { temperature: t } : {}), ...(e ? { reasoning: e } : {}) };
      });
    }
  }
  const je = effortOf(s.tuning, s.judge[0]);
  if (je) effort.judge = je;
  const de = effortOf(s.tuning, s.datagen[0]);
  if (de) effort.datagen = de;
  const refE = effortOf(s.tuning, s.referenceModel[0]);
  if (refE && refE !== je) {
    omitted.push({
      path: 'esforço do gabarito',
      message: 'o arena-config não tem effort.reference — o gabarito segue o esforço do juiz',
    });
  }

  // D2/W1: a biblioteca tem precedência (a SPA não a resolve; a referência volta
  // intacta no export para o terminal rodar o MESMO config).
  const library = s.library ?? null;
  const scenarios = library ? null : (s.pack?.scenarios ?? s.customStages ?? null);
  // Etapas cruas SUBSTITUEM o gerador; no arquivo elas voltam como seed de
  // pacote. Com `stages` = nº de etapas o seed cobre o alvo e o datagen não
  // gera nada — sem isto o `stages` velho da tela (default 5) fazia a run
  // reimportada gerar cenários a mais (e custar mais) sem aviso.
  // D2/W1: o teto da lista fixa é o ABSOLUTO da fonte única (não mais 50):
  // uma biblioteca de 300 itens ancorados exporta os 300.
  const stages = library
    ? s.stages
    : !s.pack && s.customStages?.length
      ? Math.min(SCENARIO_COUNT_ABSOLUTE_MAX, s.customStages.length)
      : s.stages;
  // D2: lista ancorada inline acima do teto sintético (50) exige
  // `sampling.maxScenarios` no CLI; o arquivo que já trazia o campo o preserva
  // (round-trip). A biblioteca não precisa do campo para passar de 50.
  const anchoredCount = scenarios?.length ?? 0;
  const maxScenarios =
    s.samplingMaxScenarios ??
    (anchoredCount > STAGE_COUNT_MAX
      ? Math.min(SCENARIO_COUNT_ABSOLUTE_MAX, anchoredCount)
      : undefined);
  // E2/E4/W2: um único objeto `sampling` no export (maxScenarios + alvo +
  // paradas + repetições do treino/vary).
  const sampling: Record<string, unknown> = {
    ...(maxScenarios !== undefined ? { maxScenarios } : {}),
    ...(s.samplingTargetDeltaPp !== undefined ? { targetDeltaPp: s.samplingTargetDeltaPp } : {}),
    ...(s.mode === 'training' && s.samplingLooks !== undefined ? { looks: s.samplingLooks } : {}),
    ...(s.mode === 'training' && s.samplingSpending !== undefined ? { spending: s.samplingSpending } : {}),
    ...(s.mode !== 'compare' && s.samplingRepeats !== undefined ? { repeats: s.samplingRepeats } : {}),
  };

  // IMPL-056: idiomas válidos vão para o arquivo; texto inválido na tela é
  // NOMEADO (o arquivo sairia recusado pelo próprio import).
  const idiomas = parseLanguages(s.languages);
  if (!idiomas.ok) {
    omitted.push({
      path: 'languages',
      message: `"${s.languages.trim()}" não é uma lista de idiomas válida — ficou fora do arquivo (corrija em Avançado › Idiomas dos cenários)`,
    });
  }

  const config: ArenaConfigFile = {
    format: ARENA_CONFIG_FORMAT,
    mode: s.mode,
    theme: s.theme,
    ...(s.scenarioBrief ? { scenarioBrief: s.scenarioBrief } : {}),
    ...(idiomas.ok && idiomas.languages ? { languages: idiomas.languages } : {}),
    stages,
    ...(library
      ? {
          scenarios: {
            from: 'library' as const,
            profile: library.profile,
            ...(library.ids ? { ids: [...library.ids] } : {}),
            ...(library.sample ? { sample: { ...library.sample } } : {}),
          },
        }
      : scenarios?.length
        ? { scenarios: scenarios.map(toArenaScenario) }
        : {}),
    ...(s.rigor !== undefined ? { rigor: s.rigor } : {}),
    ...(Object.keys(sampling).length > 0 ? { sampling } : {}),
    models,
    ...(Object.keys(effort).length ? { effort } : {}),
    duels: s.duelsOn,
    finalists: s.finalists,
    judging: {
      ...(s.refJudgingChoice !== null ? { reference: s.refJudgingChoice } : {}),
      passes: s.twoPassJudge ? 2 : 1,
      // Juiz de decisão: o motor vai SEMPRE explícito (default `decision`) e a
      // config do modelo/bandas segue quando o usuário a ajustou.
      engine: s.judgeEngine,
      ...(s.decisionJudge ? { decision: { ...s.decisionJudge } } : {}),
    },
    limits: {
      ...(Number.isFinite(maxTok) && maxTok > 0 ? { maxOutputTokens: Math.round(maxTok) } : {}),
      timeoutMs: s.timeoutMs,
      concurrency: s.concurrency,
    },
    compliance: { area: s.complianceArea, includeRessalvas: s.includeRessalvas },
    // 'redact' é o default: só o modo estrito vai para o arquivo.
    ...(s.piiMode === 'synthetic' ? { piiMode: 'synthetic' as const } : {}),
  };

  if (single) {
    if (s.basePrompt.trim()) {
      config.prompt = {
        text: s.basePrompt,
        ...(s.taskDescription ? { generateFrom: s.taskDescription } : {}),
        ...(s.promptContracts && s.optimize ? { contracts: s.promptContracts } : {}),
        ...(s.promptGroup ? { group: s.promptGroup.prompts.map((p) => ({ ...p })) } : {}),
        ...(s.promptId !== undefined ? { promptId: s.promptId } : {}),
      };
    } else if (s.taskDescription || s.promptContracts || s.promptGroup || s.promptId) {
      omitted.push({
        path: 'prompt',
        message: 'sem prompt base o arquivo não aceita o bloco prompt (prompt.text é obrigatório) — descrição, contratos e grupo ficaram de fora',
      });
    }
    config.variation = s.optimize
      ? { optimize: true, techniques: [...s.techniques] }
      : { optimize: false, manualVariants: s.manualVariants.filter((v) => v.systemPrompt.trim()).map((v) => ({ ...v })) };
    if (s.mode === 'training') {
      config.training = {
        iterations: s.iterations,
        // '' = automática (IMPL-002): o campo fica de fora e o gate resolve.
        ...(s.minGain.trim() !== '' && Number.isFinite(Number(s.minGain))
          ? { minGain: Math.max(0, Math.min(100, Number(s.minGain))) }
          : {}),
        holdoutRatio: s.holdoutRatio,
        feedbackDriven: s.feedbackDriven,
        ...(s.reflection !== undefined ? { reflection: s.reflection } : {}),
        ...(s.paretoPool !== undefined ? { paretoPool: s.paretoPool } : {}),
        ...(s.trainingHoldout !== undefined ? { holdout: { ...s.trainingHoldout } } : {}),
      };
    }
  } else if (s.repeats !== undefined) {
    config.repeats = s.repeats;
  }
  return { config, omitted };
}

/** Valor atual de um campo só-JSON aplicado (para a lista visível), ou undefined. */
export function jsonOnlyActiveValue(s: ArenaFormState, path: string): unknown {
  switch (path) {
    case 'judging.reference':
      return s.refJudgingChoice ?? undefined;
    case 'repeats':
      return s.repeats;
    case 'training.reflection':
      return s.reflection;
    case 'training.paretoPool':
      return s.paretoPool;
    case 'prompt.promptId':
      return s.promptId;
    case 'prompt.contracts.neverBreak':
      return s.promptContracts?.neverBreak;
    case 'prompt.contracts.placeholders':
      return s.promptContracts?.placeholders;
    case 'prompt.contracts.minLengthRatio':
      return s.promptContracts?.minLengthRatio;
    case 'prompt.contracts.judgeDiff':
      return s.promptContracts?.judgeDiff;
    case 'prompt.contracts.canaries[].id':
      return s.promptContracts?.canaries?.map((c, i) => c.id ?? `${c.kind}#${i + 1}`);
    case 'prompt.group[].id':
      return s.promptGroup?.prompts.map((p) => p.id);
    // D2/W1 — teto ancorado e referência à biblioteca (só-JSON aplicados).
    case 'rigor':
      return s.rigor;
    case 'sampling.maxScenarios':
      return s.samplingMaxScenarios;
    case 'sampling.targetDeltaPp':
      return s.samplingTargetDeltaPp;
    case 'sampling.looks':
      return s.samplingLooks;
    case 'sampling.spending':
      return s.samplingSpending;
    // E4 — `sampling.repeats` (só-JSON aplicado em treino/vary).
    case 'sampling.repeats':
      return s.samplingRepeats;
    // J8 — sombra do juiz (só-JSON aplicado; o valor vive em `decisionJudge`).
    case 'judging.decision.shadow':
      return s.decisionJudge?.shadow;
    case 'judging.decision.shadowRate':
      return s.decisionJudge?.shadowRate;
    case 'training.holdout.pinned':
      return s.trainingHoldout?.pinned;
    case 'training.holdout.by':
      return s.trainingHoldout?.by;
    case 'training.holdout.maxLooks':
      return s.trainingHoldout?.maxLooks;
    case 'training.holdout.strict':
      return s.trainingHoldout?.strict;
    case 'scenarios.from':
      return s.library?.from;
    case 'scenarios.profile':
      return s.library?.profile;
    case 'scenarios.ids':
      return s.library?.ids;
    case 'scenarios.sample.size':
      return s.library?.sample?.size;
    case 'scenarios.sample.stratifyBy':
      return s.library?.sample?.stratifyBy;
    case 'scenarios.sample.seed':
      return s.library?.sample?.seed;
    default:
      return undefined;
  }
}

/**
 * O que os campos só-JSON APLICADOS acrescentam ao RunConfig (o buildConfig do
 * NewRun espalha isto). Antes do IMPL-045 eles eram validados e nunca enviados.
 * `judging.reference` fica de fora: o NewRun resolve o default por modo/eixo.
 */
export function jsonOnlyRunPatch(
  s: Pick<ArenaFormState, 'mode' | 'promptContracts' | 'promptGroup' | 'promptId' | 'repeats' | 'reflection' | 'paretoPool'>,
): Pick<RunConfig, 'contracts' | 'promptGroup' | 'promptId' | 'repeats' | 'reflection' | 'paretoPool'> {
  const out: Pick<RunConfig, 'contracts' | 'promptGroup' | 'promptId' | 'repeats' | 'reflection' | 'paretoPool'> = {};
  if (s.mode === 'compare') {
    // Repetir o mesmo cenário só é medido no compare (o orchestrator ignora fora dele).
    if (s.repeats !== undefined && s.repeats > 1) out.repeats = s.repeats;
    return out;
  }
  if (s.promptContracts) out.contracts = s.promptContracts;
  // Só grupo VÁLIDO vai para a run: o Node o recusaria (runConfigSchema) e a
  // SPA, sem esta guarda, evoluía o fragmento errado (ou nenhum) calada.
  if (s.promptGroup && validatePromptGroup(s.promptGroup, s.promptId).ok) {
    out.promptGroup = s.promptGroup;
    if (s.promptId !== undefined) out.promptId = s.promptId;
  }
  if (s.mode === 'training') {
    if (s.reflection !== undefined) out.reflection = s.reflection;
    if (s.paretoPool !== undefined) out.paretoPool = s.paretoPool;
  }
  return out;
}

// ----------------------------------------------------------------------------
// W2 — plano de rigor da SPA (o MESMO `resolveRigor` do `--dry-run` do CLI)
// ----------------------------------------------------------------------------

/** Faixa de `sampling.targetDeltaPp` (fonte: `targetDeltaPpSchema` do motor). */
export const TARGET_DELTA_PP_MIN = 1;
export const TARGET_DELTA_PP_MAX = 50;

/** Pendência do ganho-alvo digitado na tela (null = ok/vazio). */
export function targetDeltaPpProblem(value: number | undefined): string | null {
  if (value === undefined) return null;
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return 'Ganho-alvo: informe um número em pontos percentuais (1 a 50) ou deixe vazio para usar o do perfil.';
  }
  if (value < TARGET_DELTA_PP_MIN || value > TARGET_DELTA_PP_MAX) {
    return `Ganho-alvo: use um valor entre ${TARGET_DELTA_PP_MIN} e ${TARGET_DELTA_PP_MAX} p.p. (ou deixe vazio para usar o do perfil).`;
  }
  return null;
}

/**
 * Pendência do júri de modelos de decisão (J6), ou null. A regra é a do motor
 * (`juryPanelIssues`): 2–5 ids distintos, sem alias móvel (`~`/`-latest`).
 * A SPA não envia júri inválido — o `problems()` do NewRun chama isto antes do
 * submit (o parser do arquivo também recusa).
 */
export function juryProblem(s: Pick<ArenaFormState, 'decisionJudge'>): string | null {
  const panel = s.decisionJudge?.panel;
  if (!panel || panel.length === 0) return null;
  const issues = juryPanelIssues(panel);
  if (issues.length === 0) return null;
  return `Júri do juiz de decisão: ${issues.map((i) => i.message).join(' ')}`;
}

/**
 * Pendência do grupo multi-prompt (a MESMA regra do runConfigSchema do Node),
 * ou null. O import já recusa grupo inválido; o problems() do NewRun chama isto
 * antes do submit como última guarda — run paga que não mede nada não sai.
 */
export function promptGroupProblem(
  s: Pick<ArenaFormState, 'mode' | 'promptGroup' | 'promptId'>,
): string | null {
  if (s.mode === 'compare' || !s.promptGroup) return null;
  const r = validatePromptGroup(s.promptGroup, s.promptId);
  return r.ok ? null : `Grupo multi-prompt do arquivo inválido — ${r.error} Reimporte o JSON corrigido.`;
}

// ----------------------------------------------------------------------------
// Idiomas dos cenários (IMPL-056) — texto da tela ⇄ `languages` da run
// ----------------------------------------------------------------------------

/**
 * Tag de idioma curta (BCP 47: 'pt-BR', 'en', 'es-419') — a MESMA regex do
 * `languages` no runConfigSchema do Node e no arena-config@1 (web/src/engine/
 * configFile.ts); test/newrun-form-2.test.ts confere que as três concordam.
 */
const LANGUAGE_TAG = /^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})*$/;
/** Teto de idiomas por run (o `.max(10)` dos dois schemas). */
export const MAX_LANGUAGES = 10;

/**
 * Texto da tela ("pt-BR, en") → `languages` da run. Vazio = sem opt-in (o
 * motor gera só pt-BR). Separador: vírgula (a MESMA regra do `--languages` do
 * CLI) ou ponto e vírgula; repetição (sem caixa) sai. Espaço NÃO separa: "pt
 * BR" viraria ['pt', 'BR'] — duas tags válidas e erradas ('br' é bretão). Nunca
 * corrige calado: tag inválida é erro.
 */
export function parseLanguages(
  text: string,
): { ok: true; languages?: string[] } | { ok: false; error: string } {
  const vistos = new Set<string>();
  const itens: string[] = [];
  for (const t of text.split(/[,;]/)) {
    const tag = t.trim();
    if (!tag || vistos.has(tag.toLowerCase())) continue;
    vistos.add(tag.toLowerCase());
    itens.push(tag);
  }
  if (itens.length === 0) return { ok: true };
  const ruins = itens.filter((t) => !LANGUAGE_TAG.test(t));
  if (ruins.length) {
    return {
      ok: false,
      error: `Idiomas dos cenários: ${ruins.map((r) => `"${r}"`).join(', ')} ${ruins.length === 1 ? 'não é tag' : 'não são tags'} de idioma — use BCP 47 separado por vírgula, ex.: pt-BR, en.`,
    };
  }
  if (itens.length > MAX_LANGUAGES) {
    return { ok: false, error: `Idiomas dos cenários: no máximo ${MAX_LANGUAGES} (hoje ${itens.length}).` };
  }
  return { ok: true, languages: itens };
}

/** `languages` → texto da tela (o inverso de {@link parseLanguages}). */
export function formatLanguages(languages: readonly string[]): string {
  return languages.join(', ');
}

// ----------------------------------------------------------------------------
// Poder do gate de promoção do treino (web-live#5)
// ----------------------------------------------------------------------------
//
// FONTE ÚNICA: `src/engine/trainingPolicy.ts` (a mesma regra do pré-voo/
// estimate do CLI e do log do trainer). Na onda 2 isto nasceu como cópia local
// porque o helper do motor ainda não existia; na integração virou re-export —
// os nomes da tela ficam, a conta é uma só (test/newrun-form-2.test.ts a amarra
// ao `bestOfKTest` REAL).
//
// A conta: o gate da melhor de K (IMPL-002, src/engine/bestOfK.ts) é um max-T
// por troca de sinais EXATA sobre os n cenários de treino. O menor p possível
// é 1/2ⁿ — a variante vence a régua em TODOS os cenários, sem nenhum empate (um
// cenário empatado em todas as variantes não muda o T e dobra o peso da
// identidade). Com 5 cenários (o default antigo) isso dá 1/32 = 0,031: um
// único empate ou derrota já leva o p a 0,0625 > α — medido na auditoria
// (web-live#5): duas rodadas com a variante +50 p.p. à frente em todos os
// cenários e 0 promoções. Com 4, nem vencendo tudo.

/** Cenários do treino quando o usuário escolhe o modo (antes: 5 — ver acima). */
export const TRAINING_DEFAULT_STAGES = ENGINE_TRAINING_DEFAULT_STAGES;
/**
 * Abaixo disto o gate costuma segurar a promoção por UMA derrota: com 8
 * cenários de treino uma derrota (ou dois empates) ainda passa em α = 0,05.
 */
export const TRAINING_RECOMMENDED_STAGES = TRAINING_MIN_STAGES_RECOMMENDED;

/**
 * Cenários que o GATE vê no treino: a seleção sem a fatia de holdout — que só
 * existe com o piso cumprido (`splitHoldout`: abaixo dele, tudo treina).
 */
export const trainingGateScenarios: (stages: number, holdoutRatio: number) => number = selectionScenariosFor;

/** Menor p ajustado que o gate consegue dar com n cenários de treino: 1/2ⁿ. */
export const minAchievablePAdjusted: (n: number) => number = minAchievableGateP;

/**
 * Menor nº de PARES de seleção com que ALGUMA promoção é possível (1/2ⁿ ≤ α) —
 * reexport da régua do motor com o MESMO nome. Revisão w2: aqui ela se chamava
 * `minScenariosForPromotion`, homônimo de outra função do motor (cenários
 * CONFIGURADOS com folga de empates, depois do holdout) — fácil pegar o piso
 * errado. Um nome, um significado.
 */
export { minPairsForPromotion };

/** Nº de cenários que o modo treino subiu sozinho (de → para). */
export interface AutoStages {
  from: number;
  to: number;
}

/**
 * Nº de cenários ao TROCAR de modo (web-live#5). Entrar no treino com menos de
 * {@link TRAINING_DEFAULT_STAGES} sobe para ele (e lembra de onde veio); sair
 * do treino devolve o valor anterior SE o usuário não mexeu no que foi subido.
 * Qualquer outra troca não toca no nº. Puro: o NewRun guarda o `auto` num ref.
 */
export function stagesForModeChange(p: {
  from: RunMode;
  to: RunMode;
  stages: number;
  auto: AutoStages | null;
}): { stages: number; auto: AutoStages | null } {
  if (p.to === 'training' && p.from !== 'training') {
    return p.stages < TRAINING_DEFAULT_STAGES
      ? { stages: TRAINING_DEFAULT_STAGES, auto: { from: p.stages, to: TRAINING_DEFAULT_STAGES } }
      : { stages: p.stages, auto: null };
  }
  if (p.from === 'training' && p.to !== 'training') {
    return { stages: p.auto && p.stages === p.auto.to ? p.auto.from : p.stages, auto: null };
  }
  return { stages: p.stages, auto: p.auto };
}

/** Aviso de poder do treino: `blocking` = nenhuma variante pode ser promovida. */
export interface TrainingPowerNotice {
  blocking: boolean;
  /** Cenários que o gate vê (treino, sem o holdout). */
  gateScenarios: number;
  text: string;
}

/**
 * O que dizer (e se trava) sobre o poder do treino com `stages` cenários no
 * total. null = poder suficiente. `blocking` vira pendência: sessão paga que
 * não consegue promover nada não sai; o resto é aviso (a sessão roda).
 */
export function trainingPowerNotice(stages: number, holdoutRatio: number): TrainingPowerNotice | null {
  const n = trainingGateScenarios(stages, holdoutRatio);
  const pMin = minAchievablePAdjusted(n);
  const holdout = Math.max(0, Math.floor(stages)) - n;
  const deTreino = holdout > 0 ? ` de treino (${holdout} ficam no teste cego)` : '';
  // Número em PT-BR (vírgula decimal): 0,0625 — a tela inteira fala português.
  const fmtP = (p: number) => String(Number(p.toFixed(4))).replace('.', ',');
  const alfa = fmtP(GATE_ALPHA);
  if (pMin > GATE_ALPHA) {
    return {
      blocking: true,
      gateScenarios: n,
      text:
        `Com ${n} cenário${n === 1 ? '' : 's'}${deTreino} o treino não consegue promover nenhuma variante: ` +
        `o menor p ajustado possível é ${fmtP(pMin)} (> ${alfa}). Use ao menos ${minPairsForPromotion()} — ` +
        `o recomendado é ${TRAINING_DEFAULT_STAGES}.`,
    };
  }
  if (n < TRAINING_RECOMMENDED_STAGES) {
    return {
      blocking: false,
      gateScenarios: n,
      text:
        n <= minPairsForPromotion()
          ? `Com ${n} cenários${deTreino} a variante só é promovida se vencer em TODOS: um único empate ou derrota ` +
            `já segura a promoção (p ajustado mínimo ${fmtP(pMin)}, precisa ≤ ${alfa}). Use ${TRAINING_DEFAULT_STAGES} ou mais.`
          : `Com ${n} cenários${deTreino} uma única derrota da variante costuma bastar para segurar a promoção ` +
            `(teste de significância, p ajustado ≤ ${alfa}). Use ${TRAINING_DEFAULT_STAGES} ou mais.`,
    };
  }
  return null;
}
